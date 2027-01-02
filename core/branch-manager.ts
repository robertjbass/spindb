/**
 * Branch Manager
 *
 * Database branching, Neon/Vercel-style but local and engine-agnostic. A
 * "branch" is a copy-on-write fork of a container's data directory (instant and
 * near-zero-space on filesystems that support reflinks — APFS, Btrfs, XFS with
 * reflink, ZFS — and a full copy elsewhere) that records its parent so branches
 * form a lineage tree.
 *
 * PostgreSQL sources use an online physical backup. Other live server sources
 * use an auto stop -> snapshot -> restart cycle: a
 * running source is briefly stopped so its on-disk state is consistent, the
 * data dir is duplicated, and the source is restarted immediately to minimize
 * downtime. Online backup failures never fall back to stopping the source.
 *
 * The mechanical copy + config rewrite lives in
 * `containerManager.copyContainerData()` (shared with `clone()`); this module
 * owns the orchestration (stop/restart, lineage tree, reset, cascade delete)
 * and the file-based engine path (SQLite/DuckDB copy the backing file and
 * register a new entry rather than copying a server data dir).
 */

import { existsSync } from 'fs'
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
} from 'fs/promises'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { randomBytes } from 'crypto'
import { basename, join, extname, dirname, sep } from 'path'
import { paths } from '../config/paths'
import { containerManager, assertDataDirCopyable } from './container-manager'
import { processManager } from './process-manager'
import { startContainerWithRetry } from './start-with-retry'
import {
  cloneDirectory,
  findSameFile,
  findSharedLink,
  type CopyMethod,
} from './cow-copy'
import { logDebug, SpinDBError } from './error-handler'
import { isFileLockedError, walSiblings, walSize } from './file-database'
import { isZombieProcess } from './process-liveness'
import { getEngine } from '../engines'
import { sqliteRegistry } from '../engines/sqlite/registry'
import { duckdbRegistry } from '../engines/duckdb/registry'
import { acquireLiveBranchLock } from '../engines/redis/online-branch'
import type {
  ContainerConfig,
  DuckDBRegistryEntry,
  SQLiteRegistryEntry,
} from '../types'
import { Engine, isFileBasedEngine, isRemoteContainer } from '../types'

const execFileAsync = promisify(execFile)

/** Does this database have un-checkpointed writes sitting outside its main file? */
function hasPendingWal(engine: FileBasedEngine, filePath: string): boolean {
  const wal = engine === Engine.SQLite ? `${filePath}-wal` : `${filePath}.wal`
  return walSize(wal) !== null
}

function isMissingFileError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/**
 * The error a user can act on when the OS refuses to copy a database file
 * because a writer still holds it.
 */
function lockedSourceError(sourceName: string, sourceFile: string): Error {
  const platformNote =
    process.platform === 'win32'
      ? ' Windows locks an open database file exclusively, so it cannot be copied while a writer is connected (macOS and Linux allow it).'
      : ''
  return new Error(
    `Cannot branch "${sourceName}": another process has "${basename(
      sourceFile,
    )}" open, so its database file could not be copied.${platformNote} Close every connection to "${sourceName}" - or run CHECKPOINT in the session that holds it - then run the branch again.`,
  )
}

/**
 * A copy the OS refuses because a writer holds the file is retried a few times
 * before it is reported. The point is NOT to outwait a real connection (a
 * connected app holds its file for its whole session, and no bounded wait wins
 * that race) - it is to absorb the momentary holds a virus scanner or an
 * indexer takes on a file that was just written, which are the common spurious
 * cause on Windows. Three quick attempts cost half a second on the way to a
 * genuine failure.
 */
const LOCKED_COPY_ATTEMPTS = 3
const LOCKED_COPY_RETRY_MS = 300

/**
 * How many times a DuckDB file+WAL pair is re-taken when the holder checkpoints
 * midway through. The window is milliseconds wide and a second pass normally
 * finds nothing outstanding at all, so a small budget converts the race into a
 * clean copy instead of a failure.
 */
const WAL_PAIR_ATTEMPTS = 3

/** Why a reset failed (`errorCode` in `--json`). */
export const RESET_ERROR_CODES = {
  /** The branch is back as it was: its data, and running if it ran before. */
  failed: 'branch_reset_failed',
  /** The branch could not be put back. Nothing was deleted. */
  rollbackFailed: 'branch_reset_rollback_failed',
} as const

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function processHasExited(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error('The server process could not be identified')
  }
  try {
    process.kill(pid, 0)
    // An unreaped zombie has exited; only a non-init PID 1 leaves one behind.
    return isZombieProcess(pid)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
    throw error
  }
}

export type CreateBranchResult = {
  config: ContainerConfig
  /** 'reflink' when the branch was an instant copy-on-write clone, 'copy' for a full byte copy. */
  method: CopyMethod
  /** Whether the branch's server was started (always true for file-based engines). */
  started: boolean
  /**
   * True when a running server source was copied live, without being stopped.
   * False when it was stopped and restarted, was not running, `offline` was
   * set, or the engine is file-based.
   */
  online: boolean
  connectionString: string
  /** Non-fatal warning, e.g. the source failed to restart, or the branch failed to start. */
  warning?: string
}

/** A node in the branch lineage tree. */
export type BranchNode = {
  name: string
  engine: Engine
  status: ContainerConfig['status']
  port: number
  branchParent?: string
  branchedAt?: string
  gitBranch?: string
  children: BranchNode[]
}

type FileBasedEngine = Engine.SQLite | Engine.DuckDB

/**
 * Live branches of these engines fork a save and load a full copy of the
 * dataset, so they run one at a time (see acquireLiveBranchLock).
 */
function needsLiveBranchLock(engine: Engine): boolean {
  return engine === Engine.Redis || engine === Engine.Valkey
}

type FileEntryUpdate = Partial<{
  filePath: string
  version: string | undefined
  created: string
  lastVerified: string
  branchParent: string
  branchedAt: string
  gitBranch: string
}>

/**
 * The container folder that `folder` is, is inside of or contains, or null.
 * The previous data that a reset kept counts too.
 */
async function overlappingContainer(folder: string): Promise<string | null> {
  const inner = (await realpath(folder)) + sep
  const subfolders = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter((e) => e.isDirectory()).map((e) => join(dir, e.name))
  }
  const root = await realpath(paths.containers)
  // SQLite and DuckDB databases are files that only their registry knows.
  const databaseFiles: string[] = []
  for (const { filePath } of [
    ...(await sqliteRegistry.list()),
    ...(await duckdbRegistry.list()),
  ]) {
    if (!existsSync(filePath)) continue
    const file = await realpath(filePath)
    if (file.startsWith(inner)) return file
    databaseFiles.push(file)
  }
  for (const engineFolder of await subfolders(root)) {
    for (const entry of await subfolders(engineFolder)) {
      const kept = basename(entry) === RESET_BACKUPS
      for (const container of kept ? await subfolders(entry) : [entry]) {
        const outer = container + sep
        if (
          !existsSync(join(container, 'container.json')) &&
          !databaseFiles.some((file) => file.startsWith(outer))
        )
          continue
        if (inner.startsWith(outer) || outer.startsWith(inner)) return container
      }
    }
  }
  return null
}

const RESET_BACKUPS = '.reset-backups'

class BranchManager {
  /**
   * Create a branch of `source` named `name`.
   *
   * For server engines: if the source is running it is briefly stopped, its
   * data directory is copy-on-write cloned, and the source is restarted. The
   * branch is then started (unless `start: false`).
   *
   * For file-based engines (SQLite/DuckDB): the backing file is cloned and a
   * new registry entry is added.
   */
  async createBranch(options: {
    source: string
    name: string
    /** Start the branch after creating it. Default true. */
    start?: boolean
    /** Explicit port (stable-port git branches); otherwise the next free port is assigned. */
    port?: number
    /** Git branch this DB branch is bound to (git-hook framework). */
    gitBranch?: string
    /**
     * File-based engines only (SQLite/DuckDB): write the branch's backing file
     * to this exact path instead of the default container dir. Lets a caller
     * (e.g. layerbase-cloud) place the file where its server shim expects it.
     */
    path?: string
    /**
     * Force the stop, copy, restart path even when the engine supports
     * online branching. No effect on file-based engines.
     */
    offline?: boolean
    /** See assertDataCopyUsable. The source is never stopped. */
    dataCopy?: string
  }): Promise<CreateBranchResult> {
    const {
      source,
      name,
      start = true,
      port,
      gitBranch,
      path,
      offline = false,
      dataCopy,
    } = options

    if (!containerManager.isValidName(name)) {
      throw new Error(
        'Branch name must be alphanumeric with hyphens/underscores only',
      )
    }

    const sourceConfig = await containerManager.getConfig(source)
    if (!sourceConfig) {
      throw new Error(`Source container "${source}" not found`)
    }
    if (isRemoteContainer(sourceConfig)) {
      throw new Error(
        'Cannot branch a linked remote container. Use "spindb backup" to export data, then "spindb restore" to import it locally.',
      )
    }

    const { engine } = sourceConfig
    // Refuse here, not deeper in the copy: a live source is STOPPED before the
    // data directory is duplicated, so a late failure would take the user's
    // database down for nothing.
    assertDataDirCopyable(engine, 'Branching')

    if (await containerManager.exists(name, { engine })) {
      throw new Error(`Container "${name}" already exists`)
    }

    if (path && !isFileBasedEngine(engine)) {
      throw new Error(
        'The --path option is only supported for file-based engines (SQLite, DuckDB).',
      )
    }

    if (dataCopy !== undefined)
      await this.assertDataCopyUsable(sourceConfig, dataCopy, offline)

    if (isFileBasedEngine(engine)) {
      return this.createFileBasedBranch({
        source,
        name,
        engine: engine as FileBasedEngine,
        gitBranch,
        path,
      })
    }

    return this.createServerBranch({
      source,
      sourceConfig,
      name,
      start,
      port,
      gitBranch,
      offline,
      dataCopy,
    })
  }

  /**
   * `dataCopy` is a point-in-time copy of the source's data directory that the
   * caller took while `spindb branch hold` kept the source still. Refuses one
   * that cannot be used, before anything is created, stopped or removed.
   */
  private async assertDataCopyUsable(
    source: ContainerConfig,
    dataCopy: string,
    offline: boolean,
  ): Promise<void> {
    const { name, engine } = source
    const implementation = getEngine(engine)
    if (!implementation.supportsDataCopy) {
      throw new Error(`--data-copy is not supported for ${engine}.`)
    }
    if (offline) {
      throw new Error('--data-copy and --offline cannot be used together.')
    }
    const info = await lstat(dataCopy).catch(() => null)
    if (!info?.isDirectory()) {
      throw new Error(`The data copy "${dataCopy}" is not a folder.`)
    }
    const owner = await overlappingContainer(dataCopy)
    if (owner) {
      throw new Error(
        `The data copy "${dataCopy}" overlaps the folder of a database: ${owner}. Pass a separate copy: it is moved into the branch.`,
      )
    }
    const link = await findSharedLink(dataCopy)
    if (link) {
      throw new Error(
        `The data copy has a symbolic link that leads outside it: ${link}.`,
      )
    }
    const shared = await findSameFile(
      dataCopy,
      paths.getContainerPath(name, { engine }),
    )
    if (shared) {
      throw new Error(
        `The data copy is not separate: ${shared} is the same file as one of "${name}" (a hard link), so the branch would write to the original.`,
      )
    }
    await implementation.assertFileCopyable(source)
  }

  private async createServerBranch(opts: {
    source: string
    sourceConfig: ContainerConfig
    name: string
    start: boolean
    port?: number
    gitBranch?: string
    offline: boolean
    dataCopy?: string
  }): Promise<CreateBranchResult> {
    const { source, sourceConfig, offline, dataCopy } = opts
    const { engine } = sourceConfig

    // Use an engine-native online backup when available; otherwise stop first.
    const sourceWasRunning = await processManager.isRunning(source, { engine })
    if (dataCopy) {
      return this.copyAndStartServerBranch({
        ...opts,
        online: sourceWasRunning,
        sourceNeedsStop: false,
      })
    }
    const online =
      sourceWasRunning && !offline && getEngine(engine).supportsOnlineBranch
    const sourceNeedsStop = sourceWasRunning && !online
    if (!online) await getEngine(engine).assertFileCopyable(sourceConfig)
    const releaseLock =
      online && needsLiveBranchLock(engine)
        ? await acquireLiveBranchLock()
        : null
    try {
      return await this.copyAndStartServerBranch({
        ...opts,
        online,
        sourceNeedsStop,
      })
    } finally {
      await releaseLock?.()
    }
  }

  private async copyAndStartServerBranch(opts: {
    source: string
    sourceConfig: ContainerConfig
    name: string
    start: boolean
    port?: number
    gitBranch?: string
    online: boolean
    sourceNeedsStop: boolean
    dataCopy?: string
  }): Promise<CreateBranchResult> {
    const { source, sourceConfig, name, start, port, gitBranch } = opts
    const { online, sourceNeedsStop, dataCopy } = opts
    const { engine } = sourceConfig
    if (sourceNeedsStop) {
      await this.stopServerForCopy(sourceConfig)
    }

    let result: { config: ContainerConfig; method: CopyMethod }
    try {
      // Again after the clean stop: what is on disk is final only now.
      if (sourceNeedsStop) {
        await getEngine(engine).assertFileCopyable(sourceConfig)
      }
      result = await containerManager.copyContainerData({
        sourceName: source,
        targetName: name,
        strategy: 'cow',
        online: online && !dataCopy,
        dataCopy,
        lineage: { branchParent: source },
        port,
      })
    } catch (error) {
      // Bring the source back up before surfacing the failure.
      if (sourceNeedsStop) {
        await this.startServer(sourceConfig).catch((restartError) => {
          logDebug(
            `Failed to restart source "${source}" after failed branch: ${restartError}`,
          )
        })
      }
      throw error
    }

    // Data is cloned — restart the source immediately to minimize its downtime.
    let warning: string | undefined
    if (sourceNeedsStop) {
      try {
        await this.startServer(sourceConfig)
      } catch (error) {
        warning = `Source "${source}" failed to restart after branching: ${
          (error as Error).message
        }`
        logDebug(warning)
      }
    }

    if (gitBranch) {
      await containerManager.updateConfig(name, { gitBranch })
      result.config.gitBranch = gitBranch
    }

    let started = false
    if (start) {
      try {
        await this.startServer(result.config)
        result.config.status = 'running'
        started = true
      } catch (error) {
        const branchWarning = `Branch "${name}" was created but failed to start: ${
          (error as Error).message
        }`
        warning = warning ? `${warning}; ${branchWarning}` : branchWarning
        logDebug(branchWarning)
      }
    }

    const connectionString = getEngine(engine).getConnectionString(
      result.config,
    )
    return {
      config: result.config,
      method: result.method,
      started,
      online,
      connectionString,
      warning,
    }
  }

  /**
   * Copy a file-based database's backing file, WRITE-AHEAD LOG INCLUDED.
   *
   * A bare file clone is not a copy of the DATABASE whenever a writer has the
   * file open. SQLite in WAL mode parks every un-checkpointed write in a `-wal`
   * sibling and DuckDB parks them in a `.wal` sibling, so cloning the main file
   * alone produces a database that is valid, opens cleanly, answers queries -
   * and is missing everything written since the last checkpoint. For a table
   * created moments ago that is the whole table: a two-row SQLite table lived
   * entirely in the WAL, the clone's main file was a bare 4KB header, and the
   * branch answered "no such table". That is C-142, and it is silent: nothing
   * fails, the branch just has none of the parent's data.
   *
   * So the clone is only used when there is nothing outstanding. With a
   * non-empty WAL:
   *
   *   SQLite - `.backup`, the online backup API. It reads through the WAL and
   *     produces a consistent snapshot while the writer keeps serving, so it is
   *     correct even against a live database (the same reason the cloud's SQLite
   *     backup uses it instead of `cp`).
   *
   *   DuckDB - CHECKPOINT the source to fold its WAL into the file, then clone.
   *     DuckDB takes an exclusive lock on an open database, so this fails when
   *     another process holds it (a proxy serving the file). It is not fatal:
   *     the `.wal` sibling is copied alongside the main file so the data still
   *     travels, and the caller gets a warning saying the copy was taken from a
   *     database it could not quiesce. Two hazards live in that fallback and are
   *     handled below rather than hoped away:
   *
   *       - The copy itself can be REFUSED. On Windows an open DuckDB file is
   *         locked exclusively, so `fs.copyFile` fails with EBUSY where POSIX
   *         would have copied it happily. There is no correct way to invent the
   *         missing bytes, so this fails loudly with an actionable message and
   *         leaves nothing behind - never a half-made or empty branch.
   *
   *       - The holder can CHECKPOINT between the clone and the WAL copy. The
   *         writes that moved are then in neither half of what we took: not in
   *         the clone (taken before) and not in the WAL (truncated after). The
   *         WAL is therefore measured on both sides of the copy, and a WAL that
   *         shrank or vanished means a checkpoint ran, so the pair is thrown
   *         away and re-taken. A WAL that only GREW is safe: DuckDB writes the
   *         main file at checkpoint time only, so nothing moved behind the
   *         clone, and a prefix of an append-only WAL replays correctly.
   */
  private async copyDatabaseFile(opts: {
    engine: FileBasedEngine
    sourceName: string
    sourceFile: string
    targetFile: string
    version?: string
  }): Promise<{ method: CopyMethod; warning?: string }> {
    const { engine, sourceName, sourceFile, targetFile } = opts

    if (!hasPendingWal(engine, sourceFile)) {
      return { method: await this.cloneOrExplainLock(opts) }
    }

    if (engine === Engine.SQLite) {
      const sqlite3 = await getEngine(Engine.SQLite).getSqlite3Path()
      if (!sqlite3) {
        throw new Error(
          'Cannot branch this SQLite database: it has un-checkpointed WAL data and no sqlite3 binary is available to copy it safely. Run "spindb engines download sqlite" and try again.',
        )
      }
      // `.backup` is a dot-command, so its argument is parsed by the sqlite3
      // shell, not by us: a path containing a quote cannot be expressed. Write
      // to a generated, quote-free name relative to the target directory (passed
      // as cwd) and rename into place - which also means a failed backup never
      // leaves a half-written file at the target path.
      const targetDir = dirname(targetFile)
      const scratch = `.spindb-branch-${randomBytes(6).toString('hex')}.tmp`
      try {
        await execFileAsync(sqlite3, [sourceFile, `.backup '${scratch}'`], {
          cwd: targetDir,
        })
        await rename(join(targetDir, scratch), targetFile)
      } catch (error) {
        await rm(join(targetDir, scratch), { force: true }).catch(() => {})
        throw error
      }
      return { method: 'copy' }
    }

    const duckdb = await getEngine(Engine.DuckDB).getDuckDBPath(opts.version)
    if (opts.version && !duckdb) {
      throw new Error(
        `duckdb ${opts.version} not found. Ensure DuckDB binaries are downloaded:\n` +
          `  spindb engines download duckdb ${opts.version}`,
      )
    }
    const walPath = `${sourceFile}.wal`
    const targetWal = `${targetFile}.wal`

    for (let attempt = 1; attempt <= WAL_PAIR_ATTEMPTS; attempt++) {
      if (duckdb) {
        try {
          await execFileAsync(duckdb, [sourceFile, '-c', 'CHECKPOINT;'])
        } catch (error) {
          logDebug(`CHECKPOINT before branching ${sourceFile} failed: ${error}`)
        }
      }

      // Measured AFTER the checkpoint attempt: nothing outstanding means the
      // main file is complete on its own, whether our CHECKPOINT landed or the
      // holder's did.
      const walBefore = walSize(walPath)
      if (walBefore === null) {
        return { method: await this.cloneOrExplainLock(opts) }
      }

      const method = await this.cloneOrExplainLock(opts)
      let walCopied = true
      try {
        await copyFile(walPath, targetWal)
      } catch (error) {
        if (!isMissingFileError(error)) {
          await this.discardPartialCopy(engine, targetFile)
          if (isFileLockedError(error)) {
            throw lockedSourceError(sourceName, walPath)
          }
          throw error
        }
        // The WAL vanished mid-copy, which only happens when a checkpoint ran.
        walCopied = false
      }

      const walAfter = walSize(walPath)
      if (walCopied && walAfter !== null && walAfter >= walBefore) {
        return {
          method,
          warning: `Source "${basename(sourceFile)}" could not be checkpointed before branching (it is open elsewhere); its write-ahead log was copied alongside the database.`,
        }
      }

      // A checkpoint ran under us, so the file and the WAL we just took may not
      // describe the same state. Throw the pair away and take it again.
      await this.discardPartialCopy(engine, targetFile)
      logDebug(
        `Source "${sourceFile}" checkpointed while it was being branched; retaking the copy (attempt ${attempt} of ${WAL_PAIR_ATTEMPTS}).`,
      )
    }

    throw new Error(
      `Cannot branch "${sourceName}": "${basename(
        sourceFile,
      )}" kept checkpointing while it was being copied, so no consistent snapshot could be taken. Retry, or close the connections writing to it first.`,
    )
  }

  /** Remove a copy we are abandoning, WAL siblings included. */
  private async discardPartialCopy(
    engine: FileBasedEngine,
    targetFile: string,
  ): Promise<void> {
    for (const stale of [targetFile, ...walSiblings(engine, targetFile)]) {
      await rm(stale, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * Clone a database file, turning "the OS will not let me copy this because a
   * writer holds it" into an error the user can act on. Retries a few times
   * first (see LOCKED_COPY_ATTEMPTS) and never leaves a partial target behind,
   * on the failing path or between attempts.
   */
  private async cloneOrExplainLock(opts: {
    sourceName: string
    sourceFile: string
    targetFile: string
  }): Promise<CopyMethod> {
    const { sourceName, sourceFile, targetFile } = opts
    let lastError: unknown
    for (let attempt = 1; attempt <= LOCKED_COPY_ATTEMPTS; attempt++) {
      try {
        return (await cloneDirectory(sourceFile, targetFile)).method
      } catch (error) {
        lastError = error
        await rm(targetFile, { recursive: true, force: true }).catch(() => {})
        if (!isFileLockedError(error) || attempt === LOCKED_COPY_ATTEMPTS) break
        await delay(LOCKED_COPY_RETRY_MS)
      }
    }
    if (isFileLockedError(lastError)) {
      throw lockedSourceError(sourceName, sourceFile)
    }
    throw lastError
  }

  private async createFileBasedBranch(opts: {
    source: string
    name: string
    engine: FileBasedEngine
    gitBranch?: string
    path?: string
  }): Promise<CreateBranchResult> {
    const { source, name, engine, gitBranch, path } = opts

    const sourceEntry = await this.fileRegistryGet(engine, source)
    if (!sourceEntry) {
      throw new Error(`Source container "${source}" not found in registry`)
    }
    if (!existsSync(sourceEntry.filePath)) {
      throw new Error(`Source database file not found: ${sourceEntry.filePath}`)
    }

    const ext =
      extname(sourceEntry.filePath) ||
      (engine === Engine.SQLite ? '.sqlite' : '.duckdb')
    // With an explicit path, write the branch file exactly there (the caller
    // owns the location — e.g. layerbase-cloud points pgsqlite/duckgres at it).
    // Otherwise fall back to the per-branch container dir.
    const targetFile =
      path ?? join(paths.getContainerPath(name, { engine }), `${name}${ext}`)
    const targetDir = dirname(targetFile)

    // With an explicit path the target dir may be shared and the file may
    // already exist (or even BE the source's file). Refuse up front rather than
    // clobber it — this also guarantees the failure-cleanup below only ever
    // removes a file this call created.
    if (path && existsSync(targetFile)) {
      throw new Error(
        `Cannot branch to "${targetFile}": a file already exists there. Choose a different --path or remove it first.`,
      )
    }

    await mkdir(targetDir, { recursive: true })

    let method: CopyMethod
    let warning: string | undefined
    try {
      ;({ method, warning } = await this.copyDatabaseFile({
        engine,
        sourceName: source,
        sourceFile: sourceEntry.filePath,
        targetFile,
        version: 'version' in sourceEntry ? sourceEntry.version : undefined,
      }))
      const now = new Date().toISOString()
      await this.addFileEntry(engine, {
        name,
        filePath: targetFile,
        ...('version' in sourceEntry && sourceEntry.version
          ? { version: sourceEntry.version }
          : {}),
        created: now,
        lastVerified: now,
        branchParent: source,
        branchedAt: now,
        ...(gitBranch ? { gitBranch } : {}),
      })
    } catch (error) {
      // Clean up the partial branch on failure. With an explicit path the
      // target dir may be shared (e.g. the home dir), so remove only the file
      // we wrote — never the directory. The default container dir is dedicated
      // to this branch, so it's safe to remove whole.
      if (path) {
        for (const stale of [targetFile, ...walSiblings(engine, targetFile)]) {
          await rm(stale, { force: true }).catch(() => {})
        }
      } else {
        await rm(targetDir, { recursive: true, force: true }).catch(() => {})
      }
      throw error
    }

    const config = await containerManager.getConfig(name, { engine })
    if (!config) {
      throw new Error('Failed to read branched container config')
    }
    const connectionString = getEngine(engine).getConnectionString(config)
    return {
      config,
      method,
      started: true,
      online: false,
      connectionString,
      warning,
    }
  }

  /**
   * Build the branch lineage forest. Every container is a node; branches nest
   * under their parent. Containers with no parent (or whose parent has been
   * deleted) are roots.
   */
  async getBranchTree(): Promise<BranchNode[]> {
    const all = await containerManager.list()
    const byName = new Map<string, BranchNode>()
    for (const c of all) {
      byName.set(c.name, {
        name: c.name,
        engine: c.engine,
        status: c.status,
        port: c.port,
        branchParent: c.branchParent,
        branchedAt: c.branchedAt,
        gitBranch: c.gitBranch,
        children: [],
      })
    }

    const roots: BranchNode[] = []
    for (const node of byName.values()) {
      const parent = node.branchParent
        ? byName.get(node.branchParent)
        : undefined
      if (parent) {
        parent.children.push(node)
      } else {
        roots.push(node)
      }
    }

    const sortRecursive = (nodes: BranchNode[]): void => {
      nodes.sort((a, b) => a.name.localeCompare(b.name))
      for (const node of nodes) sortRecursive(node.children)
    }
    sortRecursive(roots)
    return roots
  }

  /** Names of branches whose immediate parent is `name`. */
  async childrenOf(name: string): Promise<string[]> {
    const all = await containerManager.list()
    return all.filter((c) => c.branchParent === name).map((c) => c.name)
  }

  /**
   * Delete a branch. Refuses if the branch has children unless `cascade` is set,
   * in which case the whole subtree is deleted (deepest first).
   */
  async deleteBranch(
    name: string,
    options: { cascade?: boolean } = {},
  ): Promise<{ deleted: string[] }> {
    const config = await containerManager.getConfig(name)
    if (!config) {
      throw new Error(`Container "${name}" not found`)
    }

    const all = await containerManager.list()
    const children = all.filter((c) => c.branchParent === name)
    if (children.length > 0 && !options.cascade) {
      const childList = children.map((c) => `"${c.name}"`).join(', ')
      throw new Error(
        `Branch "${name}" has ${children.length} child branch(es): ${childList}. ` +
          `Use --cascade to delete them too, or delete/reset the children first.`,
      )
    }

    const deleted: string[] = []
    if (options.cascade) {
      for (const child of children) {
        const childResult = await this.deleteBranch(child.name, {
          cascade: true,
        })
        deleted.push(...childResult.deleted)
      }
    }

    // Stop a running server branch before removing it. NOTE: no copy guard here
    // on purpose - deletion copies nothing, and a user who branched CouchDB
    // before the refusal existed must still be able to clean that branch up.
    if (!isFileBasedEngine(config.engine) && !isRemoteContainer(config)) {
      const running = await processManager.isRunning(name, {
        engine: config.engine,
      })
      if (running) {
        await this.stopServer(config)
      }
    }

    await containerManager.delete(name, { force: true })
    deleted.push(name)
    return { deleted }
  }

  /**
   * Reset a branch: discard its divergence and re-fork from the parent's
   * current state. Destructive — the branch's data is replaced by a fresh copy
   * of the parent's data. The branch keeps its name, port, and git binding.
   */
  async resetBranch(
    name: string,
    options: {
      /** Force the stop, copy, restart path even when the engine supports online branching. */
      offline?: boolean
      /** See assertDataCopyUsable. The parent is never stopped. */
      dataCopy?: string
    } = {},
  ): Promise<CreateBranchResult> {
    const { offline = false, dataCopy } = options
    const branchConfig = await containerManager.getConfig(name)
    if (!branchConfig) {
      throw new Error(`Container "${name}" not found`)
    }
    // A reset re-copies the parent's data directory, so it carries the same
    // hazard as creating the branch did. Refuse BEFORE anything is touched: the
    // reset path stops BOTH the branch and the parent, and removes the branch's
    // data dir, so a late failure would take the user's database down and delete
    // data on its way to erroring.
    assertDataDirCopyable(branchConfig.engine, 'Resetting a branch')
    if (!branchConfig.branchParent) {
      throw new Error(`"${name}" is not a branch (no parent to reset from).`)
    }
    const parentName = branchConfig.branchParent
    const parentConfig = await containerManager.getConfig(parentName)
    if (!parentConfig) {
      throw new Error(
        `Parent container "${parentName}" of branch "${name}" no longer exists; cannot reset.`,
      )
    }

    const { engine } = branchConfig
    if (dataCopy !== undefined) {
      await this.assertDataCopyUsable(parentConfig, dataCopy, offline)
      return this.resetFromOnlineParent(branchConfig, parentConfig, dataCopy)
    }
    if (isFileBasedEngine(engine)) {
      return this.resetFileBasedBranch(branchConfig, parentConfig)
    }

    if (
      !offline &&
      getEngine(engine).supportsOnlineBranch &&
      (await processManager.isRunning(parentName, { engine }))
    ) {
      const releaseLock = needsLiveBranchLock(engine)
        ? await acquireLiveBranchLock()
        : null
      try {
        return await this.resetFromOnlineParent(branchConfig, parentConfig)
      } finally {
        await releaseLock?.()
      }
    }

    await getEngine(engine).assertFileCopyable(parentConfig)
    const branchWasRunning = await processManager.isRunning(name, { engine })
    if (branchWasRunning) {
      await this.stopServerForCopy(branchConfig)
    }
    const parentWasRunning = await processManager.isRunning(parentName, {
      engine,
    })
    if (parentWasRunning) {
      try {
        await this.stopServerForCopy(parentConfig)
        try {
          // Again after the clean stop: what is on disk is final only now.
          await getEngine(engine).assertFileCopyable(parentConfig)
        } catch (error) {
          await this.restartStoppedSource(parentConfig)
          throw error
        }
      } catch (error: unknown) {
        // The existing branch has not been copied or removed yet.
        if (branchWasRunning) {
          await this.restartStoppedSource(branchConfig)
        }
        throw error
      }
    }

    const warnings: string[] = []
    return this.replaceBranch({
      branch: branchConfig,
      wasRunning: branchWasRunning,
      online: false,
      warnings,
      install: async () => {
        const result = await containerManager.copyContainerData({
          sourceName: parentName,
          targetName: name,
          strategy: 'cow',
          lineage: { branchParent: parentName },
          port: branchConfig.port,
        })
        // copyContainerData clears git binding: re-apply it.
        if (branchConfig.gitBranch) {
          await containerManager.updateConfig(name, {
            gitBranch: branchConfig.gitBranch,
          })
          result.config.gitBranch = branchConfig.gitBranch
        }
        return result
      },
      afterInstall: async () => {
        if (!parentWasRunning) return
        await this.restartStoppedSource(parentConfig).catch(
          (error: unknown) => {
            warnings.push(
              `Parent "${parentName}" failed to restart after the copy: ${errorText(error)}`,
            )
          },
        )
      },
    })
  }

  /**
   * Put a fresh copy in a stopped branch's place and start it if the branch
   * ran. The previous folder is kept until then: whatever fails, it goes back.
   */
  private async replaceBranch(options: {
    branch: ContainerConfig
    wasRunning: boolean
    online: boolean
    /** Puts the copy at the branch's path. */
    install: () => Promise<{ config: ContainerConfig; method: CopyMethod }>
    /** Runs once the parent is no longer needed, on every path. Never throws. */
    afterInstall?: () => Promise<void>
    /** What went wrong beside the reset itself; `install` can add to it. */
    warnings?: string[]
  }): Promise<CreateBranchResult> {
    const { branch, wasRunning, online, install, warnings = [] } = options
    const { afterInstall } = options
    const { name, engine } = branch
    const branchPath = paths.getContainerPath(name, { engine })
    const keptRoot = join(dirname(branchPath), RESET_BACKUPS)
    const suffix = randomBytes(8).toString('hex')
    const previousPath = join(keptRoot, `${name}-${suffix}`)
    const failedPath = join(keptRoot, `${name}-failed-${suffix}`)

    let moved = false
    let result: { config: ContainerConfig; method: CopyMethod }
    try {
      try {
        await mkdir(keptRoot, { recursive: true })
        await rename(branchPath, previousPath)
        moved = true
        result = await install()
      } finally {
        await afterInstall?.()
      }
      if (wasRunning) {
        await this.startServer(result.config)
        result.config.status = 'running'
      }
    } catch (error: unknown) {
      const reason = [
        `Reset of "${name}" failed: ${errorText(error)}`,
        ...warnings,
      ].join('. ')
      try {
        if (moved) {
          if (existsSync(branchPath)) {
            // A start that failed can leave its server behind.
            if (await processManager.isRunning(name, { engine })) {
              await getEngine(engine).stop(branch)
              if (await processManager.isRunning(name, { engine })) {
                throw new Error('the server of the new copy did not stop')
              }
            }
            await rename(branchPath, failedPath)
          }
          await rename(previousPath, branchPath)
        }
        if (wasRunning) await this.restartStoppedSource(branch)
      } catch (rollbackError: unknown) {
        const where = existsSync(previousPath)
          ? `is in ${previousPath} and has to be moved back to ${branchPath}`
          : `is in ${branchPath}, but the branch is not running`
        throw new SpinDBError(
          RESET_ERROR_CODES.rollbackFailed,
          `${reason}. The branch could not be put back: ${errorText(rollbackError)}. Nothing was deleted: its previous data ${where}.`,
        )
      }
      let leftover = ''
      await rm(failedPath, { recursive: true, force: true }).catch(() => {
        leftover = ` The failed copy could not be removed from ${failedPath}.`
      })
      throw new SpinDBError(
        RESET_ERROR_CODES.failed,
        `${reason}. The branch is as it was before${wasRunning ? ', and running' : ''}.${leftover}`,
      )
    }

    try {
      await rm(previousPath, { recursive: true, force: true })
    } catch (error: unknown) {
      warnings.push(
        `Reset completed, but previous branch data remains at ${previousPath}: ${errorText(error)}`,
      )
    }
    return {
      config: result.config,
      method: result.method,
      started: wasRunning,
      online,
      warning: warnings.join('; ') || undefined,
      connectionString: getEngine(engine).getConnectionString(result.config),
    }
  }

  private async resetFromOnlineParent(
    branch: ContainerConfig,
    parent: ContainerConfig,
    dataCopy?: string,
  ): Promise<CreateBranchResult> {
    const { name, engine } = branch
    const pendingName = `reset_${randomBytes(8).toString('hex')}`
    const pendingPath = paths.getContainerPath(pendingName, { engine })
    // With a data copy the parent can be stopped.
    const online = await processManager.isRunning(parent.name, { engine })
    // Complete the replacement before touching the existing branch.
    const result = await containerManager.copyContainerData({
      sourceName: parent.name,
      targetName: pendingName,
      strategy: 'cow',
      online: !dataCopy,
      dataCopy,
      lineage: { branchParent: parent.name },
      port: branch.port,
    })
    try {
      result.config.name = name
      result.config.gitBranch = branch.gitBranch
      await containerManager.saveConfig(pendingName, { engine }, result.config)
      const wasRunning = await processManager.isRunning(name, { engine })
      if (wasRunning) await this.stopServerForCopy(branch)
      return await this.replaceBranch({
        branch,
        wasRunning,
        online,
        install: async () => {
          await rename(pendingPath, paths.getContainerPath(name, { engine }))
          return result
        },
      })
    } catch (error: unknown) {
      const kept =
        error instanceof SpinDBError &&
        error.code === RESET_ERROR_CODES.rollbackFailed
      if (!kept) await rm(pendingPath, { recursive: true, force: true })
      throw error
    }
  }

  private async resetFileBasedBranch(
    branchConfig: ContainerConfig,
    parentConfig: ContainerConfig,
  ): Promise<CreateBranchResult> {
    const engine = branchConfig.engine as FileBasedEngine
    const branchEntry = await this.fileRegistryGet(engine, branchConfig.name)
    const parentEntry = await this.fileRegistryGet(engine, parentConfig.name)
    if (!branchEntry || !parentEntry) {
      throw new Error(
        'Cannot reset: registry entry missing for branch or parent.',
      )
    }
    if (!existsSync(parentEntry.filePath)) {
      throw new Error(`Parent database file not found: ${parentEntry.filePath}`)
    }

    // Take the replacement copy FIRST, into a scratch file beside the branch.
    // A reset that cannot copy the parent (it is locked by a writer on Windows,
    // or it keeps checkpointing) must leave the branch exactly as it was - the
    // old order dropped the branch's file before the copy, so a failure left it
    // with no data at all.
    const scratchFile = `${branchEntry.filePath}.spindb-reset-${randomBytes(
      6,
    ).toString('hex')}`
    let method: CopyMethod
    let warning: string | undefined
    try {
      ;({ method, warning } = await this.copyDatabaseFile({
        engine,
        sourceName: parentConfig.name,
        sourceFile: parentEntry.filePath,
        targetFile: scratchFile,
        version: 'version' in parentEntry ? parentEntry.version : undefined,
      }))
    } catch (error) {
      await this.discardPartialCopy(engine, scratchFile)
      throw error
    }

    // Drop the branch's WAL siblings along with its file. A `-wal`/`.wal` left
    // beside the fresh copy is replayed on the next open, folding the branch's
    // OWN discarded writes back over the parent's data (C-142).
    const moved: Array<{ from: string; to: string }> = []
    const move = async (from: string, to: string) => {
      await rename(from, to)
      moved.push({ from, to })
    }
    const keptFile = `${scratchFile}-previous`
    const swap = [
      { from: branchEntry.filePath, to: keptFile },
      { from: scratchFile, to: branchEntry.filePath },
    ]
    try {
      for (const { from, to } of swap) {
        // The database leaves first and arrives last. A kill in between then
        // leaves it visibly missing, never in place without its log, which
        // would lose writes silently.
        const files = [from, ...walSiblings(engine, from)]
        if (from === scratchFile) files.reverse()
        for (const file of files) {
          // A branch can have lost its file; the new copy has to be there.
          if (file === scratchFile || existsSync(file)) {
            await move(file, `${to}${file.slice(from.length)}`)
          }
        }
      }
      const now = new Date().toISOString()
      await this.updateFileEntry(engine, branchConfig.name, {
        branchedAt: now,
        lastVerified: now,
        ...('version' in branchEntry || 'version' in parentEntry
          ? {
              version:
                'version' in parentEntry ? parentEntry.version : undefined,
            }
          : {}),
      })
    } catch (error: unknown) {
      const reason = `Reset of "${branchConfig.name}" failed: ${errorText(error)}`
      try {
        for (const { from, to } of moved.reverse()) await rename(to, from)
      } catch (rollbackError: unknown) {
        throw new SpinDBError(
          RESET_ERROR_CODES.rollbackFailed,
          `${reason}. The branch could not be put back: ${errorText(rollbackError)}. Nothing was deleted: its previous files are in ${dirname(keptFile)}, and those already moved start with "${basename(keptFile)}".`,
        )
      }
      await this.discardPartialCopy(engine, scratchFile)
      throw new SpinDBError(
        RESET_ERROR_CODES.failed,
        `${reason}. The branch is as it was before.`,
      )
    }
    await this.discardPartialCopy(engine, keptFile)

    const config = await containerManager.getConfig(branchConfig.name, {
      engine,
    })
    if (!config) {
      throw new Error('Failed to read reset container config')
    }
    const connectionString = getEngine(engine).getConnectionString(config)
    return {
      config,
      method,
      started: true,
      online: false,
      connectionString,
      warning,
    }
  }

  /** Rename a branch and repoint any children's `branchParent` to the new name. */
  async renameBranch(
    oldName: string,
    newName: string,
  ): Promise<ContainerConfig> {
    const config = await containerManager.rename(oldName, newName)

    const all = await containerManager.list()
    const children = all.filter((c) => c.branchParent === oldName)
    for (const child of children) {
      if (isFileBasedEngine(child.engine)) {
        await this.updateFileEntry(
          child.engine as FileBasedEngine,
          child.name,
          {
            branchParent: newName,
          },
        )
      } else {
        await containerManager.updateConfig(child.name, {
          branchParent: newName,
        })
      }
    }
    return config
  }

  /** Lineage info for a single branch: its parent and immediate children. */
  async getBranchInfo(name: string): Promise<{
    config: ContainerConfig
    parent?: string
    children: string[]
  }> {
    const config = await containerManager.getConfig(name)
    if (!config) {
      throw new Error(`Container "${name}" not found`)
    }
    const children = await this.childrenOf(name)
    return { config, parent: config.branchParent, children }
  }

  // ---- server lifecycle helpers ----

  private async restartStoppedSource(config: ContainerConfig): Promise<void> {
    // Recovery must preserve the published port rather than selecting another.
    await getEngine(config.engine).start(config)
    await containerManager.updateConfig(config.name, { status: 'running' })
  }

  private async stopServerForCopy(config: ContainerConfig): Promise<void> {
    const pid = await processManager.getPid(config.name, {
      engine: config.engine,
      strict: true,
    })
    try {
      await this.stopServer(config)
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error)
      try {
        if (!pid || !Number.isSafeInteger(pid) || pid <= 0) {
          throw new Error('The original server process could not be identified')
        }
        // A pg_ctl timeout does not cancel shutdown. Allow a late exit, but
        // never start over a process that is still shutting down.
        const deadline = Date.now() + 5_000
        while (!processHasExited(pid)) {
          if (Date.now() >= deadline) {
            throw new Error('The original server process has not exited')
          }
          await delay(100)
        }
        const currentPid = await processManager.getPid(config.name, {
          engine: config.engine,
          strict: true,
        })
        if (currentPid && !processHasExited(currentPid)) {
          throw new Error('A server process is still present')
        }
        await this.restartStoppedSource(config)
      } catch (recoveryError: unknown) {
        const recoveryDetail =
          recoveryError instanceof Error
            ? recoveryError.message
            : String(recoveryError)
        throw new Error(
          `Could not stop "${config.name}" for a consistent copy: ${detail}. Source recovery requires attention: ${recoveryDetail}. No copy was attempted. Check the source status and logs before retrying.`,
          { cause: error },
        )
      }
      throw new Error(
        `Could not stop "${config.name}" for a consistent copy: ${detail}. The source has been restarted on its original port; no copy was attempted.`,
        { cause: error },
      )
    }
  }

  private async stopServer(config: ContainerConfig): Promise<void> {
    const engine = getEngine(config.engine)
    await engine.stop(config)
    await containerManager.updateConfig(config.name, { status: 'stopped' })
  }

  private async startServer(config: ContainerConfig): Promise<void> {
    const engine = getEngine(config.engine)
    await startContainerWithRetry(engine, config)
    await containerManager.updateConfig(config.name, { status: 'running' })
  }

  // ---- file-based registry helpers ----

  private async fileRegistryGet(
    engine: FileBasedEngine,
    name: string,
  ): Promise<SQLiteRegistryEntry | DuckDBRegistryEntry | null> {
    return engine === Engine.SQLite
      ? sqliteRegistry.get(name)
      : duckdbRegistry.get(name)
  }

  private async updateFileEntry(
    engine: FileBasedEngine,
    name: string,
    updates: FileEntryUpdate,
  ): Promise<void> {
    if (engine === Engine.SQLite) {
      await sqliteRegistry.update(name, updates)
    } else {
      await duckdbRegistry.update(name, updates)
    }
  }

  private async addFileEntry(
    engine: FileBasedEngine,
    entry: {
      name: string
      filePath: string
      created: string
      version?: string
      lastVerified?: string
      branchParent?: string
      branchedAt?: string
      gitBranch?: string
    },
  ): Promise<void> {
    if (engine === Engine.SQLite) {
      await sqliteRegistry.add(entry)
    } else {
      await duckdbRegistry.add(entry)
    }
  }
}

export const branchManager = new BranchManager()
