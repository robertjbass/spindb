/**
 * libSQL restore module
 * Supports SQL dumps, copies of sqld's data directory and plain SQLite files
 */

import { spawn } from 'child_process'
import { once } from 'events'
import { existsSync } from 'fs'
import { cp, open, readFile, rm, stat, writeFile } from 'fs/promises'
import { join, resolve } from 'path'
import { configManager } from '../../core/config-manager'
import {
  recoverInterruptedSwap,
  swapInstanceData,
  SwapRollbackError,
  type InstanceServer,
} from '../../core/instance-swap'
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
 * and comments. Avoids breaking on semicolons inside string literals, and
 * keeps the statements inside a trigger together.
 */
function splitSqlStatements(content: string): string[] {
  const statements: string[] = []
  let current = ''
  let inSingleQuote = false
  let inDoubleQuote = false
  let inLineComment = false
  let inBlockComment = false
  // Where the last statement inside the current trigger ended.
  let triggerFrom = 0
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
      // Each statement in a trigger ends with a semicolon, so its END is alone.
      if (
        /^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(current) &&
        !/^\s*END\s*$/i.test(current.slice(triggerFrom))
      ) {
        current += ch
        triggerFrom = current.length
        i++
        continue
      }
      triggerFrom = 0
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

/** See {@link recoverInterruptedSwap}. */
export async function recoverInterruptedRestore(
  dataDir: string,
): Promise<void> {
  await recoverInterruptedSwap({
    live: join(dataDir, 'data.db'),
    kept: keptDataPath(dataDir),
  })
}

/** What a binary restore needs from the engine to swap the data in. */
export type LibsqlServerControl = InstanceServer & {
  resolveSqld: () => Promise<string>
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

async function requireSqlite3(): Promise<string> {
  const sqlite3 =
    (await configManager.getBinaryPath('sqlite3')) ??
    (await platformService.findToolPath('sqlite3'))
  if (!sqlite3) {
    throw new Error(
      'Restoring a SQLite file needs the sqlite3 tool. Run: spindb engines download sqlite',
    )
  }
  return sqlite3
}

/** Load a SQL dump into a new SQLite file. */
export async function buildSqliteFile(
  sqlPath: string,
  outputPath: string,
): Promise<void> {
  const sqlite3 = await requireSqlite3()
  await writeFile(outputPath, '', { mode: 0o600 })
  const input = await open(sqlPath, 'r')
  try {
    // The dump comes from another server: -safe keeps it from running commands.
    const child = spawn(sqlite3, ['-safe', '-bail', outputPath], {
      stdio: [input.fd, 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    const [code] = (await once(child, 'close')) as [number | null]
    if (code !== 0) {
      throw new Error(
        `Could not build a SQLite file from the remote database: ${stderr.trim()}`,
      )
    }
  } finally {
    await input.close()
  }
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
      const sqlite3 = await requireSqlite3()
      staged = await stageSqliteFile({
        source,
        workDir,
        sqlite3,
        sqld: await server.resolveSqld(),
      })
    }
    const previousDataPath = await swapInstanceData({
      staged,
      workDir,
      live: join(dataDir, 'data.db'),
      kept: keptDataPath(dataDir),
      server,
    })
    return {
      format: 'binary',
      stdout: `Restored ${isDirectory ? 'binary backup' : 'SQLite file'} to ${join(dataDir, 'data.db')}.`,
      code: 0,
      ...(previousDataPath ? { previousDataPath } : {}),
    }
  } catch (error) {
    // It may hold the only copy of something the rollback could not put back.
    keepWorkDir = error instanceof SwapRollbackError
    throw error
  } finally {
    if (!keepWorkDir) await rm(workDir, { recursive: true, force: true })
  }
}

/** What a statement does and to what, never the values in it. */
function describeStatement(statement: string): string {
  const head = statement
    .split(/\(|\s(?:VALUES|SELECT|SET|WHERE|AS|DEFAULT|BEGIN)\b/i)[0]
    .replace(/'[^']*'?/g, "'...'")
    .replace(/\s+/g, ' ')
    .trim()
  return head.length > 120 ? `${head.slice(0, 120)}...` : head
}

/**
 * Settings and query planner statistics that a SQLite dump holds and sqld does
 * not accept. No data or object is missing without them.
 */
function isRefusedWithoutLoss(statement: string, error: string): boolean {
  if (/^(PRAGMA|ANALYZE|VACUUM)\b/i.test(statement)) {
    return error.includes('unsupported statement')
  }
  return (
    /^INSERT\s+INTO\s+["'`[]?sqlite_stat\d/i.test(statement) &&
    error.includes('no such table: sqlite_stat')
  )
}

const MAX_REPORTED_FAILURES = 200

/**
 * Restore from a SQL dump via the HTTP API
 * Requires the server to be running
 *
 * A failed statement does not stop the rest: the result is then `partial` and
 * names what failed. It throws when not one statement could be run.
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
  let failed = 0
  const failures: string[] = []

  for (const [index, stmt] of statements.entries()) {
    // Skip transaction control statements - sqld handles transactions differently
    if (/^(BEGIN|COMMIT|END|ROLLBACK)\b/i.test(stmt)) continue

    try {
      await libsqlQuery(port, `${stmt};`, { authToken })
      // A setting alone does not make a restore.
      if (!/^PRAGMA\b/i.test(stmt)) executed++
    } catch (error) {
      const message = (error as Error).message.replace(/\s+/g, ' ').trim()
      if (isRefusedWithoutLoss(stmt, message)) {
        logDebug(`Skipped during restore: ${describeStatement(stmt)}`)
        continue
      }
      failed++
      if (failures.length < MAX_REPORTED_FAILURES) {
        failures.push(
          `Statement ${index + 1} (${describeStatement(stmt)}): ${message}`,
        )
      }
    }
  }

  if (failed > 0 && executed === 0) {
    throw new Error(
      `Nothing was restored: all ${failed} statement(s) failed. ${failures[0]}`,
    )
  }

  const stdout = `Restored ${executed} SQL statements from backup.`
  if (failed === 0) return { format: 'sql', stdout, code: 0 }
  return {
    format: 'sql',
    stdout: `${stdout} ${failed} statement(s) failed.`,
    stderr: failures.join('\n'),
    code: 0,
    partial: true,
    diagnostics: {
      restoreErrors: failures,
      restoreErrorCount: failed,
      restoreWarnings: [],
      restoreWarningCount: 0,
      restoreIgnoredErrors: null,
      truncated: failed > failures.length,
    },
  }
}
