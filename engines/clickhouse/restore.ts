/**
 * ClickHouse restore module
 * Supports SQL-based restores using clickhouse client
 */

import { spawn } from 'child_process'
import { open } from 'fs/promises'
import { createInterface } from 'readline'
import { existsSync, statSync, createReadStream } from 'fs'
import { Readable } from 'stream'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import { logDebug, logWarning } from '../../core/error-handler'
import {
  requireClickHousePath,
  validateClickHouseIdentifier,
} from './cli-utils'
import { BACKUP_HEADER, referencedNames } from './backup'
import { Engine, type BackupFormat, type RestoreResult } from '../../types'

/**
 * SQL keywords that indicate a ClickHouse SQL backup
 */
const CLICKHOUSE_SQL_KEYWORDS = [
  'CREATE TABLE',
  'CREATE DATABASE',
  'INSERT INTO',
  'ALTER TABLE',
  'DROP TABLE',
  'SELECT',
  'ATTACH',
  'DETACH',
]

type ClickHouseLocalAuth = {
  user?: string
  password?: string
}

function buildClickHouseEnv(auth?: ClickHouseLocalAuth): NodeJS.ProcessEnv {
  const env = { ...process.env }
  if (auth?.user) {
    env.CLICKHOUSE_USER = auth.user
  } else {
    delete env.CLICKHOUSE_USER
  }
  if (auth?.password) {
    env.CLICKHOUSE_PASSWORD = auth.password
  } else {
    delete env.CLICKHOUSE_PASSWORD
  }
  return env
}

async function loadLocalClickHouseAuth(
  containerName: string,
): Promise<ClickHouseLocalAuth> {
  const savedCreds = await loadCredentials(
    containerName,
    Engine.ClickHouse,
    getDefaultUsername(Engine.ClickHouse),
  )

  if (!savedCreds) {
    return {}
  }

  return {
    user: savedCreds.username,
    password: savedCreds.password,
  }
}

/**
 * Check if file content looks like ClickHouse SQL
 * Only reads first 8KB to avoid loading large files into memory
 */
async function looksLikeClickHouseSql(filePath: string): Promise<boolean> {
  try {
    // Read only first 8KB - enough for several lines of SQL statements
    // Using 8KB (vs 4KB for Redis/Valkey) since SQL statements can be longer
    const HEADER_SIZE = 8192
    const buffer = Buffer.alloc(HEADER_SIZE)

    const fd = await open(filePath, 'r')
    let bytesRead: number
    try {
      const result = await fd.read(buffer, 0, HEADER_SIZE, 0)
      bytesRead = result.bytesRead
    } finally {
      await fd.close()
    }

    const content = buffer.toString('utf-8', 0, bytesRead)
    const lines = content.split(/\r?\n/)

    let sqlStatementsFound = 0
    const linesToCheck = 20
    let checkedLines = 0

    for (const line of lines) {
      // Stop after checking linesToCheck lines
      if (checkedLines >= linesToCheck) break

      const trimmed = line.trim().toUpperCase()

      // Skip empty lines and comments (don't count toward linesToCheck)
      if (!trimmed || trimmed.startsWith('--')) continue

      checkedLines++

      // Check for SQL keywords
      for (const keyword of CLICKHOUSE_SQL_KEYWORDS) {
        if (trimmed.startsWith(keyword)) {
          sqlStatementsFound++
          break
        }
      }

      // Early success if we found 2 or more SQL statements
      if (sqlStatementsFound >= 2) {
        return true
      }
    }

    return sqlStatementsFound > 0
  } catch {
    return false
  }
}

/**
 * Detect backup format from file
 * Supports:
 * - SQL: DDL + INSERT statements
 */
export async function detectBackupFormat(
  filePath: string,
): Promise<BackupFormat> {
  if (!existsSync(filePath)) {
    throw new Error(`Backup file not found: ${filePath}`)
  }

  const stats = statSync(filePath)

  if (stats.isDirectory()) {
    return {
      format: 'unknown',
      description: 'Directory found - ClickHouse restore expects a single file',
      restoreCommand: 'ClickHouse requires a single .sql file for restore',
    }
  }

  // Check file extension first for .sql files
  if (filePath.endsWith('.sql')) {
    return {
      format: 'sql',
      description: 'ClickHouse SQL backup',
      restoreCommand:
        'Execute SQL statements via clickhouse client (spindb restore handles this)',
    }
  }

  // Content-based detection
  if (await looksLikeClickHouseSql(filePath)) {
    return {
      format: 'sql',
      description: 'ClickHouse SQL backup (detected by content)',
      restoreCommand:
        'Execute SQL statements via clickhouse client (spindb restore handles this)',
    }
  }

  return {
    format: 'unknown',
    description: 'Unknown backup format',
    restoreCommand: 'Use .sql file with ClickHouse SQL statements',
  }
}

// Restore options for ClickHouse
export type RestoreOptions = {
  containerName: string
  port: number
  database?: string
  version?: string
  // Drop existing tables before restore
  clean?: boolean
}

/**
 * Execute a ClickHouse query and return the result
 */
async function executeQuery(
  clickhousePath: string,
  port: number,
  database: string,
  query: string,
  auth?: ClickHouseLocalAuth,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const args = [
      'client',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--database',
      database,
      // What the restore drops, it creates again.
      '--check_table_dependencies',
      '0',
      '--query',
      query,
    ]

    const proc = spawn(clickhousePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildClickHouseEnv(auth),
    })

    let stdout = ''
    let stderr = ''

    proc.stdout.on('data', (data: Buffer) => {
      stdout += data.toString()
    })

    proc.stderr.on('data', (data: Buffer) => {
      stderr += data.toString()
    })

    proc.on('close', (code) => {
      if (code === 0) {
        resolve(stdout.trim())
      } else {
        reject(new Error(`Query failed: ${stderr || `exit code ${code}`}`))
      }
    })

    proc.on('error', reject)
  })
}

/**
 * The names of what a SpinDB backup creates, from the `-- Table:` line it
 * writes above each statement. Empty for any other SQL file: guessing from its
 * statements could drop something the file does not create again.
 */
export async function namesInBackup(
  lines: AsyncIterable<string> | Iterable<string>,
): Promise<Set<string>> {
  const names = new Set<string>()
  let isFirst = true
  let announced: string | null = null
  for await (const line of lines) {
    if (isFirst && line !== BACKUP_HEADER) return names
    isFirst = false
    if (line.startsWith('-- Table: ')) {
      announced = line.slice('-- Table: '.length)
    } else if (announced !== null && line !== '') {
      if (line.startsWith('CREATE ')) names.add(announced)
      announced = null
    }
  }
  return names
}

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|::1)$/i

/**
 * Point `SOURCE(CLICKHOUSE(DB 'shop' ...))` at the database being restored.
 * A source on another server is left alone: its database is not the backup's.
 */
function withSourceDatabase(
  statement: string,
  options: { from: string; to: string; port: number },
): string {
  const tokens = [
    ...statement.matchAll(
      /'(?:[^'\\]|\\.|'')*'|`(?:[^`\\]|\\.|``)*`|\w+|[^\s\w]/gs,
    ),
  ]
  const opening = ['SOURCE', '(', 'CLICKHOUSE', '(']
  let depth = 0
  let at = 0
  for (; at < tokens.length; at++) {
    // Deeper down, SOURCE could only be part of a column.
    if (
      depth === 0 &&
      opening.every((word, i) => tokens[at + i]?.[0].toUpperCase() === word)
    ) {
      break
    }
    if (tokens[at][0] === '(') depth++
    else if (tokens[at][0] === ')') depth--
  }

  // The settings are pairs of a name and a value.
  const settings = new Map<string, RegExpExecArray>()
  for (at += opening.length; at + 1 < tokens.length; at += 2) {
    if (tokens[at][0] === ')') break
    settings.set(tokens[at][0].toUpperCase(), tokens[at + 1])
  }
  const valueOf = (name: string) =>
    settings.get(name)?.[0].replace(/^(['`])(.*)\1$/s, '$2')
  const source = settings.get('DB')
  if (
    !source ||
    valueOf('DB') !== options.from ||
    !LOCAL_HOST.test(valueOf('HOST') ?? 'localhost') ||
    Number(valueOf('PORT') ?? options.port) !== options.port
  ) {
    return statement
  }
  return (
    statement.slice(0, source.index) +
    `'${options.to}'` +
    statement.slice(source.index + source[0].length)
  )
}

/**
 * The text of a backup, with the dictionaries of a SpinDB backup reading from
 * `database`. Only the statement below a `-- Table:` line is looked at, and
 * long lines are passed on in pieces, so rows are never held in memory.
 */
export async function* retargetDictionaries(
  chunks: AsyncIterable<string> | Iterable<string>,
  options: { database: string; port: number },
): AsyncGenerator<string> {
  let isFirst = true
  let from: string | null = null
  let isDone = false
  let isAnnounced = false
  // The start of a line that is still being read, and whether it was sent on.
  let held = ''
  let isPassing = false

  function readLine(line: string): string {
    if (isFirst) {
      isFirst = false
      isDone = line !== BACKUP_HEADER
    } else if (from === null && line.startsWith('-- Database: ')) {
      from = line.slice('-- Database: '.length)
      isDone = from === options.database
    } else if (line.startsWith('-- Table: ')) {
      isAnnounced = true
    } else if (isAnnounced && line !== '') {
      isAnnounced = false
      if (from !== null && line.startsWith('CREATE DICTIONARY ')) {
        return withSourceDatabase(line, {
          from,
          to: options.database,
          port: options.port,
        })
      }
    }
    return line
  }

  for await (const chunk of chunks) {
    let output = ''
    let start = 0
    while (!isDone) {
      const end = chunk.indexOf('\n', start)
      if (end === -1) break
      const text = chunk.slice(start, end)
      output += `${isPassing ? text : readLine(held + text)}\n`
      held = ''
      isPassing = false
      start = end + 1
    }
    const rest = chunk.slice(start)
    if (isDone || isPassing) {
      output += held + rest
      held = ''
    } else {
      held += rest
      // Not a SpinDB backup, whose first line can be all of its rows.
      if (isFirst && !BACKUP_HEADER.startsWith(held)) isDone = true
      const mayMatter =
        (isFirst && !isDone) ||
        isAnnounced ||
        held.length < 2 ||
        held.startsWith('--')
      if (!mayMatter) {
        output += held
        held = ''
        isPassing = true
      }
    }
    if (output) yield output
  }
  if (held) yield readLine(held)
}

/**
 * Make room for a clean restore. Drops what the backup creates again and keeps
 * the rest. A materialized view that is kept, and reads a restored table, would
 * copy the rows a second time, so it is detached until they are in. Returns
 * those views, already quoted.
 */
async function clearForRestore(
  run: (sql: string) => Promise<string>,
  database: string,
  backupPath: string,
): Promise<string[]> {
  validateClickHouseIdentifier(database, 'database')
  const input = createReadStream(backupPath)
  const restored = await namesInBackup(createInterface({ input }))
  input.destroy()

  // The hidden `.inner` table of a materialized view goes with its view.
  const found = (
    await run(
      `SELECT name, engine, create_table_query FROM system.tables
       WHERE database = '${database}' AND NOT is_temporary
         AND NOT startsWith(name, '.inner')
       ORDER BY endsWith(engine, 'View') DESC FORMAT JSONEachRow`,
    )
  )
    .split('\n')
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          name: string
          engine: string
          create_table_query: string
        },
    )

  const detached: string[] = []
  try {
    for (const { name, engine, create_table_query } of found) {
      const quoted = `\`${name.replace(/[\\`]/g, '\\$&')}\``
      if (restored.has(name)) {
        const kind = engine === 'Dictionary' ? 'DICTIONARY' : 'TABLE'
        await run(`DROP ${kind} IF EXISTS ${quoted}`)
      } else if (
        engine === 'MaterializedView' &&
        [...referencedNames(create_table_query, database)].some((source) =>
          restored.has(source),
        )
      ) {
        await run(`DETACH TABLE ${quoted}`)
        detached.push(quoted)
      }
    }
  } catch (error) {
    const problem = await attachViews(run, detached)
    if (problem) logWarning(problem)
    throw error
  }
  return detached
}

/** Returns what to tell the user if a view could not be started again. */
async function attachViews(
  run: (sql: string) => Promise<string>,
  views: string[],
): Promise<string | null> {
  const failed: string[] = []
  let reason: unknown
  for (const view of views) {
    try {
      await run(`ATTACH TABLE ${view}`)
    } catch (error) {
      failed.push(view)
      reason = error
    }
  }
  if (failed.length === 0) return null
  return `These views were paused for the restore and could not be started again: ${failed.join(', ')}. Run ATTACH TABLE for each of them. ${reason}`
}

/**
 * Restore from SQL backup
 * Streams SQL statements to clickhouse client
 */
async function restoreSqlBackup(
  backupPath: string,
  containerName: string,
  port: number,
  database: string,
  version?: string,
  clean: boolean = false,
): Promise<RestoreResult> {
  const clickhousePath = await requireClickHousePath(version)
  const auth = await loadLocalClickHouseAuth(containerName)

  const run = (sql: string) =>
    executeQuery(clickhousePath, port, database, sql, auth)
  const detached = clean ? await clearForRestore(run, database, backupPath) : []
  let result: RestoreResult
  try {
    result = await loadSqlBackup(
      clickhousePath,
      port,
      database,
      backupPath,
      auth,
    )
  } catch (error) {
    const problem = await attachViews(run, detached)
    if (problem) logWarning(problem)
    throw error
  }
  const problem = await attachViews(run, detached)
  if (problem) throw new Error(`The backup was restored. ${problem}`)
  return result
}

function loadSqlBackup(
  clickhousePath: string,
  port: number,
  database: string,
  backupPath: string,
  auth?: ClickHouseLocalAuth,
): Promise<RestoreResult> {
  return new Promise<RestoreResult>((resolve, reject) => {
    const args = [
      'client',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--database',
      database,
      '--multiquery',
    ]

    const proc = spawn(clickhousePath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildClickHouseEnv(auth),
    })

    let stdout = ''
    let stderr = ''
    let streamError: Error | null = null

    proc.stdout.on('data', (data: Buffer) => {
      stdout += data.toString()
    })

    proc.stderr.on('data', (data: Buffer) => {
      stderr += data.toString()
    })

    proc.on('close', (code) => {
      // If there was a stream error, report it (include stderr for context)
      if (streamError) {
        const errorParts = [streamError.message]
        if (stderr && stderr.trim()) {
          errorParts.push(`ClickHouse stderr: ${stderr.trim()}`)
        }
        reject(new Error(errorParts.join('. ')))
        return
      }

      if (code === 0) {
        resolve({
          format: 'sql',
          stdout: stdout || 'SQL statements executed successfully',
          stderr: stderr || undefined,
          code: 0,
        })
      } else {
        reject(
          new Error(
            `clickhouse client exited with code ${code}${stderr ? `: ${stderr}` : ''}`,
          ),
        )
      }
    })

    proc.on('error', (error) => {
      reject(new Error(`Failed to spawn clickhouse client: ${error.message}`))
    })

    // Stream backup file to clickhouse client stdin
    const fileStream = Readable.from(
      retargetDictionaries(createReadStream(backupPath, 'utf-8'), {
        database,
        port,
      }),
    )

    // Handle stdin errors (e.g., EPIPE when client exits early due to SQL error)
    proc.stdin.on('error', (error: NodeJS.ErrnoException) => {
      // EPIPE means the client closed its stdin (likely exited due to error)
      // The actual error message will come from stderr in the 'close' handler
      if (error.code === 'EPIPE') {
        streamError = new Error(
          'ClickHouse client closed connection early (likely SQL syntax error)',
        )
      } else {
        streamError = new Error(
          `Failed to write to clickhouse client: ${error.message}`,
        )
      }
      fileStream.destroy()
    })

    fileStream.on('error', (error) => {
      streamError = new Error(`Failed to read backup file: ${error.message}`)
      fileStream.destroy()
      proc.stdin.end()
    })

    fileStream.pipe(proc.stdin)
  })
}

/**
 * Restore from backup
 * Supports:
 * - SQL: Execute statements via clickhouse client (ClickHouse must be running)
 */
export async function restoreBackup(
  backupPath: string,
  options: RestoreOptions,
): Promise<RestoreResult> {
  const {
    containerName,
    port,
    database = 'default',
    version,
    clean = false,
  } = options

  if (!existsSync(backupPath)) {
    throw new Error(`Backup file not found: ${backupPath}`)
  }

  // Detect backup format
  const format = await detectBackupFormat(backupPath)
  logDebug(`Detected backup format: ${format.format}`)

  if (format.format === 'sql') {
    return restoreSqlBackup(
      backupPath,
      containerName,
      port,
      database,
      version,
      clean,
    )
  }

  throw new Error(
    `Invalid backup format: ${format.format}. Use .sql file with ClickHouse SQL statements.`,
  )
}

/**
 * Parse ClickHouse connection string
 * Format: clickhouse://[user:password@]host[:port][/database]
 */
export function parseConnectionString(connectionString: string): {
  host: string
  port: number
  database: string
  user?: string
  password?: string
} {
  if (!connectionString || typeof connectionString !== 'string') {
    throw new Error(
      'Invalid ClickHouse connection string: expected a non-empty string',
    )
  }

  let url: URL
  try {
    url = new URL(connectionString)
  } catch (error) {
    // Mask credentials in error message if present
    const sanitized = connectionString.replace(
      /\/\/([^:]+):([^@]+)@/,
      '//***:***@',
    )
    throw new Error(
      `Invalid ClickHouse connection string: "${sanitized}". ` +
        `Expected format: clickhouse://[user:password@]host[:port][/database]`,
      { cause: error },
    )
  }

  // Validate protocol
  if (
    url.protocol !== 'clickhouse:' &&
    url.protocol !== 'http:' &&
    url.protocol !== 'https:'
  ) {
    throw new Error(
      `Invalid ClickHouse connection string: unsupported protocol "${url.protocol}". ` +
        `Expected "clickhouse://", "http://", or "https://"`,
    )
  }

  const host = url.hostname || '127.0.0.1'
  // Default port depends on protocol - 9000 for native, 8123 for HTTP
  const defaultPort =
    url.protocol === 'http:' || url.protocol === 'https:' ? 8123 : 9000
  const port = parseInt(url.port, 10) || defaultPort

  // Database is in pathname
  const database = url.pathname.replace(/^\//, '') || 'default'

  return {
    host,
    port,
    database,
    user: url.username || undefined,
    password: url.password || undefined,
  }
}
