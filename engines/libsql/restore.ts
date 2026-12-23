/**
 * libSQL restore module
 * Supports SQL dumps, copies of sqld's data directory and plain SQLite files
 */

import { existsSync } from 'fs'
import { cp, readFile, rename, rm, stat } from 'fs/promises'
import { join, resolve } from 'path'
import { configManager } from '../../core/config-manager'
import { logDebug } from '../../core/error-handler'
import { platformService } from '../../core/platform-service'
import {
  loadCredentials,
  getDefaultUsername,
} from '../../core/credential-manager'
import { libsqlQuery } from './api-client'
import { isSqliteFile, makeStagingDir, stageSqliteFile } from './import-sqlite'
import {
  Engine,
  type BackupFormat,
  type RestoreResult,
  type LibSQLFormat,
} from '../../types'

/**
 * Split SQL content into individual statements, respecting quoted strings
 * and comments. Avoids breaking on semicolons inside string literals.
 */
function splitSqlStatements(content: string): string[] {
  const statements: string[] = []
  let current = ''
  let inSingleQuote = false
  let inDoubleQuote = false
  let inLineComment = false
  let inBlockComment = false
  let i = 0

  while (i < content.length) {
    const ch = content[i]
    const next = content[i + 1]

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false
      }
      i++
      continue
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 2
        continue
      }
      i++
      continue
    }

    if (inSingleQuote) {
      current += ch
      if (ch === "'" && next === "'") {
        current += next
        i += 2
        continue
      }
      if (ch === "'") {
        inSingleQuote = false
      }
      i++
      continue
    }

    if (inDoubleQuote) {
      current += ch
      if (ch === '"' && next === '"') {
        current += next
        i += 2
        continue
      }
      if (ch === '"') {
        inDoubleQuote = false
      }
      i++
      continue
    }

    // Not inside any quote or comment
    if (ch === '-' && next === '-') {
      inLineComment = true
      i += 2
      continue
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true
      i += 2
      continue
    }

    if (ch === "'") {
      inSingleQuote = true
      current += ch
      i++
      continue
    }

    if (ch === '"') {
      inDoubleQuote = true
      current += ch
      i++
      continue
    }

    if (ch === ';') {
      const trimmed = current.trim()
      if (trimmed) {
        statements.push(trimmed)
      }
      current = ''
      i++
      continue
    }

    current += ch
    i++
  }

  const trimmed = current.trim()
  if (trimmed) {
    statements.push(trimmed)
  }

  return statements
}

/**
 * Detect the backup format from a file path
 */
export function detectBackupFormat(filePath: string): BackupFormat {
  if (filePath.endsWith('.sql')) {
    return {
      format: 'sql',
      description: 'SQL dump',
      restoreCommand: `spindb restore <container> ${filePath}`,
    }
  }

  if (filePath.endsWith('.db')) {
    return {
      format: 'binary',
      description: 'Binary database copy',
      restoreCommand: `spindb restore <container> ${filePath}`,
    }
  }

  // Default to binary format for unknown extensions
  return {
    format: 'binary',
    description: 'Binary database copy (assumed)',
    restoreCommand: `spindb restore <container> ${filePath}`,
  }
}

function keptDataPath(dataDir: string): string {
  return join(dataDir, 'data.db.before-restore')
}

/**
 * Finish undoing a restore that was cut off between its two renames. Without
 * this, sqld would create an empty database where the real one belongs.
 */
export async function recoverInterruptedRestore(
  dataDir: string,
): Promise<void> {
  const dbPath = join(dataDir, 'data.db')
  const kept = keptDataPath(dataDir)
  if (existsSync(dbPath) || !existsSync(kept)) return
  logDebug(`Restore was interrupted, putting ${kept} back`)
  await rename(kept, dbPath)
}

/** What a binary restore needs from the engine to swap the data in. */
export type LibsqlServerControl = {
  resolveSqld: () => Promise<string>
  isRunning: () => Promise<boolean>
  stop: () => Promise<void>
  start: () => Promise<void>
}

/**
 * Restore a libSQL backup
 */
export async function restoreBackup(
  backupPath: string,
  options: {
    containerName: string
    dataDir: string
    port?: number
    format?: LibSQLFormat
    server: LibsqlServerControl
  },
): Promise<RestoreResult> {
  if (!existsSync(backupPath)) {
    throw new Error(`Backup file not found: ${backupPath}`)
  }

  const format = options.format || detectBackupFormat(backupPath).format

  if (format === 'sql') {
    return restoreSqlBackup(backupPath, options)
  }

  return restoreBinaryBackup(backupPath, options)
}

/**
 * Replace the whole database with a binary backup: either a copy of sqld's
 * data.db directory (what `spindb backup` writes) or an ordinary SQLite file.
 * The new data is prepared beside the old, so the server is down only for the
 * swap, and the old data is kept as data.db.before-restore.
 */
async function restoreBinaryBackup(
  backupPath: string,
  options: { dataDir: string; server: LibsqlServerControl },
): Promise<RestoreResult> {
  const { dataDir, server } = options
  const source = resolve(backupPath)
  const isDirectory = (await stat(source)).isDirectory()
  if (!isDirectory && !(await isSqliteFile(source))) {
    throw new Error(
      `"${source}" is not a SQLite database. Restore a SQLite file, a folder made by "spindb backup", or a .sql dump.`,
    )
  }

  const workDir = await makeStagingDir(dataDir)
  let keepWorkDir = false
  try {
    let staged = join(workDir, 'data.db')
    if (isDirectory) {
      // A folder that is not a backup would start as an empty database.
      const main = join(source, 'dbs', 'default', 'data')
      if (!existsSync(main) || !(await isSqliteFile(main))) {
        throw new Error(
          `"${source}" is not a libSQL backup: it has no database at dbs/default/data.`,
        )
      }
      await cp(source, staged, { recursive: true })
    } else {
      const sqlite3 =
        (await configManager.getBinaryPath('sqlite3')) ??
        (await platformService.findToolPath('sqlite3'))
      if (!sqlite3) {
        throw new Error(
          'Restoring a SQLite file needs the sqlite3 tool. Run: spindb engines download sqlite',
        )
      }
      staged = await stageSqliteFile({
        source,
        workDir,
        sqlite3,
        sqld: await server.resolveSqld(),
      })
    }
    const previousDataPath = await swapDataDir({ staged, workDir, ...options })
    return {
      format: 'binary',
      stdout: `Restored ${isDirectory ? 'binary backup' : 'SQLite file'} to ${join(dataDir, 'data.db')}.`,
      code: 0,
      ...(previousDataPath ? { previousDataPath } : {}),
    }
  } catch (error) {
    // It may hold the only copy of something the rollback could not put back.
    keepWorkDir = error instanceof RollbackError
    throw error
  } finally {
    if (!keepWorkDir) await rm(workDir, { recursive: true, force: true })
  }
}

class RollbackError extends Error {}

/** Put `staged` in place of data.db, or leave everything as it was. */
async function swapDataDir(options: {
  staged: string
  workDir: string
  dataDir: string
  server: LibsqlServerControl
}): Promise<string | undefined> {
  const { staged, workDir, dataDir, server } = options
  const dbPath = join(dataDir, 'data.db')
  const kept = keptDataPath(dataDir)
  const wasRunning = await server.isRunning()
  const hadData = existsSync(dbPath)

  // The old data goes straight to the name we report, so it can be found even
  // if this process dies halfway. An earlier safety copy waits in the staging
  // folder until the restore has worked.
  const olderCopy = join(workDir, 'older-copy')
  const undo: Array<() => Promise<void>> = []
  try {
    if (wasRunning) {
      undo.push(server.start)
      await server.stop()
    }
    if (hadData) {
      if (existsSync(kept)) {
        await rename(kept, olderCopy)
        undo.push(() => rename(olderCopy, kept))
      }
      await rename(dbPath, kept)
      undo.push(() => rename(kept, dbPath))
    }
    await rename(staged, dbPath)
    undo.push(async () => {
      // The server may be half up on the new data.
      if (wasRunning) await server.stop()
      await rename(dbPath, join(workDir, 'rejected'))
    })
    if (wasRunning) await server.start()
  } catch (error) {
    try {
      for (const step of undo.reverse()) await step()
    } catch (undoError) {
      throw new RollbackError(
        `The restore failed (${(error as Error).message}) and the previous data could not be put back (${(undoError as Error).message}). ` +
          `Nothing was deleted: look for it in ${kept} and ${workDir}.`,
        { cause: error },
      )
    }
    throw error
  }
  return hadData ? kept : undefined
}

/**
 * Restore from a SQL dump via the HTTP API
 * Requires the server to be running
 */
async function restoreSqlBackup(
  backupPath: string,
  options: { containerName: string; port?: number },
): Promise<RestoreResult> {
  const port = options.port
  if (!port) {
    throw new Error(
      'SQL restore requires a running container. Start the container first, then retry.',
    )
  }

  logDebug(`Restoring SQL backup via HTTP API on port ${port}`)

  // Load auth token if credentials are stored
  const username = getDefaultUsername(Engine.LibSQL)
  const creds = await loadCredentials(
    options.containerName,
    Engine.LibSQL,
    username,
  )
  const authToken = creds?.apiKey ?? undefined

  const content = await readFile(backupPath, 'utf-8')

  // Split into individual statements using a state machine that respects
  // quoted strings and comments (avoids breaking on semicolons inside literals)
  const statements = splitSqlStatements(content)

  let executed = 0
  const failures: Array<{ statement: string; error: string }> = []

  for (const stmt of statements) {
    // Skip transaction control statements - sqld handles transactions differently
    if (/^(BEGIN|COMMIT|ROLLBACK)\b/i.test(stmt)) continue

    try {
      await libsqlQuery(port, `${stmt};`, { authToken })
      executed++
    } catch (error) {
      const message = (error as Error).message
      const preview = stmt.length > 80 ? `${stmt.slice(0, 80)}...` : stmt
      failures.push({ statement: preview, error: message })
      logDebug(`Warning: statement failed during restore: ${message}`)
    }
  }

  let summary = `Restored ${executed} SQL statements from backup.`
  if (failures.length > 0) {
    summary += ` ${failures.length} statement(s) failed.`
    logDebug(
      `Restore failures:\n${failures.map((f) => `  ${f.statement}: ${f.error}`).join('\n')}`,
    )
  }

  return {
    format: 'sql',
    stdout: summary,
  }
}
