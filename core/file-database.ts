/**
 * Copying, replacing and moving the backing file of a SQLite or DuckDB database.
 *
 * Neither engine keeps everything in that one file. SQLite in WAL mode holds
 * committed writes in `<file>-wal` until a checkpoint, and DuckDB holds them in
 * `<file>.wal`. A plain copy of the main file therefore loses recent rows
 * without any error, and a log left beside a replaced file can be applied to
 * data it does not belong to. Every copy of a user's database file goes through
 * here.
 */

import { chmodSync, existsSync, realpathSync, rmSync, statSync } from 'fs'
import { copyFile, mkdtemp, rename, rm } from 'fs/promises'
import { execFile } from 'child_process'
import { devNull } from 'os'
import { basename, dirname, join } from 'path'
import { promisify } from 'util'
import { Engine } from '../types'
import { logDebug } from './error-handler'

const execFileAsync = promisify(execFile)

export type FileDatabaseEngine = Engine.SQLite | Engine.DuckDB

const DUCKDB_COPY_ATTEMPTS = 3

/**
 * Write-ahead-log siblings of a file-based database's backing file. SQLite in
 * WAL mode keeps un-checkpointed writes in `<file>-wal` (with `<file>-shm` as
 * the shared-memory index), or the undo data of an open transaction in
 * `<file>-journal` in its other modes; DuckDB keeps them in `<file>.wal`.
 */
export function walSiblings(
  engine: FileDatabaseEngine,
  filePath: string,
): string[] {
  return engine === Engine.SQLite
    ? [`${filePath}-wal`, `${filePath}-shm`, `${filePath}-journal`]
    : [`${filePath}.wal`]
}

/** Bytes in a database's write-ahead log, or null when it is absent or empty. */
export function walSize(walPath: string): number | null {
  try {
    const { size } = statSync(walPath)
    return size > 0 ? size : null
  } catch {
    return null
  }
}

/**
 * Does this error mean "another process has the file open"?
 *
 * Windows locks an open database file exclusively, so `fs.copyFile` on a DuckDB
 * file a writer still holds fails with EBUSY. POSIX has no such restriction,
 * which is why the same branch succeeds on macOS and Linux. EPERM/EACCES are
 * only read as a lock ON WINDOWS: on POSIX they mean a genuine permission
 * problem and must keep surfacing as one.
 */
export function isFileLockedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EBUSY') return true
  if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
    return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return /\bEBUSY\b|resource busy or locked|being used by another process/i.test(
    message,
  )
}

/** Size and modification time, to notice a file that was written to. */
function fileState(filePath: string): string {
  const { size, mtimeNs } = statSync(filePath, { bigint: true })
  return `${size}:${mtimeNs}`
}

async function snapshotSqlite(options: {
  binary: string
  source: string
  workDir: string
}): Promise<string> {
  const { binary, source, workDir } = options
  // The online backup API reads through the WAL and stays consistent while an
  // app keeps writing. `.backup` parses its own argument and cannot take every
  // path, so it gets a plain name in a folder we chose. The empty init file
  // keeps a user's ~/.sqliterc out of it.
  const snapshot = join(workDir, 'snapshot')
  try {
    await execFileAsync(
      binary,
      // The open read transaction pins one version of the data: without it the
      // backup starts over whenever another process writes, and can stall.
      [
        '-init',
        devNull,
        '-readonly',
        source,
        'BEGIN; SELECT count(*) FROM sqlite_schema;',
        '.backup snapshot',
      ],
      { cwd: workDir },
    )
    return snapshot
  } catch (error) {
    // A WAL-mode database that was closed cleanly has no log, and some sqlite3
    // builds cannot open one read-only. Its main file is then complete, so a
    // plain copy is enough as long as nobody wrote to it meanwhile.
    const cannotOpen = /unable to open database file/i.test(String(error))
    if (!cannotOpen || walSize(`${source}-wal`) !== null) throw error
    const state = fileDatabaseState(Engine.SQLite, source)
    await copyFile(source, snapshot)
    if (fileDatabaseState(Engine.SQLite, source) !== state) throw error
    return snapshot
  }
}

async function snapshotDuckdb(options: {
  binary: string
  source: string
  workDir: string
}): Promise<string> {
  const { binary, source, workDir } = options
  const wal = `${source}.wal`
  const copy = join(workDir, 'snapshot')
  const copyWal = `${copy}.wal`

  for (let attempt = 1; attempt <= DUCKDB_COPY_ATTEMPTS; attempt++) {
    // DuckDB writes the main file only at a checkpoint, so a main file that did
    // not change across both copies means the pair belongs together. A log that
    // only grew is fine: the part we have is a complete prefix.
    const before = fileState(source)
    const walBefore = walSize(wal)
    await copyFile(source, copy)
    await rm(copyWal, { force: true })
    if (walBefore !== null) {
      try {
        await copyFile(wal, copyWal)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        continue // A checkpoint removed the log while we were copying.
      }
    }
    const walAfter = walSize(wal)
    const walIntact = walBefore === null || (walAfter ?? 0) >= walBefore
    if (fileState(source) !== before || !walIntact) {
      logDebug(`${source} was checkpointed during copy ${attempt}, retrying`)
      continue
    }
    // Fold the log into the copy, so the result is one complete file.
    if (walBefore !== null) {
      await execFileAsync(binary, [copy, '-c', 'CHECKPOINT;'])
      if (walSize(copyWal) !== null) {
        throw new Error(
          `DuckDB could not fold the write-ahead log of ${source}`,
        )
      }
    }
    return copy
  }
  throw new Error(
    `"${basename(source)}" kept changing while it was being copied. ` +
      'Close the connections writing to it, then try again.',
  )
}

/**
 * Write a complete, single-file copy of a database to `target`, including
 * writes still in its log. The source may be in use and is never changed. An
 * existing target is replaced in one step, and only after the copy succeeded.
 */
export async function copyDatabaseFile(options: {
  engine: FileDatabaseEngine
  /** sqlite3, or the DuckDB CLI of the version that wrote the file. */
  binary: string
  source: string
  target: string
}): Promise<void> {
  const { engine, binary } = options
  // The logs are named after the real file, not after a symlink to it.
  const source = realpathSync(options.source)
  const target = existsSync(options.target)
    ? realpathSync(options.target)
    : options.target
  if (source === target) {
    throw new Error(`"${source}" cannot be copied onto itself.`)
  }

  // Beside the target, so the final rename stays on one filesystem.
  const workDir = await mkdtemp(join(dirname(target), '.spindb-copy-'))
  let holdsOnlyLog = false
  try {
    const snapshot =
      engine === Engine.SQLite
        ? await snapshotSqlite({ binary, source, workDir })
        : await snapshotDuckdb({ binary, source, workDir })
    chmodSync(
      snapshot,
      statSync(existsSync(target) ? target : source).mode & 0o777,
    )
    // The old database's log must not be applied to the new file, but it has to
    // survive if the new file cannot be put in place.
    const setAside: Array<{ from: string; to: string }> = []
    try {
      for (const sibling of walSiblings(engine, target)) {
        if (!existsSync(sibling)) continue
        const to = join(workDir, `old-${basename(sibling)}`)
        await rename(sibling, to)
        setAside.push({ from: sibling, to })
      }
      await rename(snapshot, target)
    } catch (error) {
      const notPutBack: string[] = []
      for (const { from, to } of setAside) {
        try {
          await rename(to, from)
        } catch (undoError) {
          notPutBack.push(`"${to}" to "${from}" (${String(undoError)})`)
        }
      }
      if (notPutBack.length === 0) throw error
      holdsOnlyLog = true
      throw new Error(
        `"${target}" could not be replaced (${String(error)}), and its log, ` +
          'which can hold recent writes, could not be put back. Nothing was ' +
          `deleted. Before opening the database, move ${notPutBack.join(' and ')}.`,
        { cause: error },
      )
    }
  } catch (error) {
    if (holdsOnlyLog || !isFileLockedError(error)) throw error
    throw new Error(
      `Another process has "${basename(source)}" or "${basename(target)}" ` +
        'open, so the database could not be copied. Close every connection to ' +
        'it, then try again.',
      { cause: error },
    )
  } finally {
    if (!holdsOnlyLog) await rm(workDir, { recursive: true, force: true })
  }
}

/** Changes whenever something is written to a database's file or its log. */
export function fileDatabaseState(
  engine: FileDatabaseEngine,
  filePath: string,
): string {
  const file = realpathSync(filePath)
  // The first sibling is the log. The others never hold the only copy of a
  // committed write.
  const [log] = walSiblings(engine, file)
  return `${fileState(file)}|${existsSync(log) ? fileState(log) : ''}`
}

/**
 * Delete the original of a moved database, unless it was written to since
 * `state` was read: those writes are not in the copy. Returns whether it was
 * deleted. For a symlink only the link is removed.
 */
export function removeMovedOriginal(options: {
  engine: FileDatabaseEngine
  filePath: string
  state: string
}): boolean {
  const { engine, filePath, state } = options
  if (fileDatabaseState(engine, filePath) !== state) return false
  rmSync(filePath, { force: true })
  for (const sibling of walSiblings(engine, filePath)) {
    rmSync(sibling, { force: true })
  }
  return true
}

export function originalKeptMessage(filePath: string): string {
  return (
    `${filePath} was written to during the move, so it was kept. ` +
    'Those changes are not in the new file.'
  )
}
