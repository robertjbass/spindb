/**
 * QuestDB Restore Implementation
 *
 * Restores SQL backups to QuestDB using PostgreSQL wire protocol.
 * QuestDB is compatible with psql for executing SQL statements.
 */

import { createReadStream, existsSync } from 'fs'
import { open } from 'fs/promises'
import { spawn, spawnSync } from 'child_process'
import { configManager } from '../../core/config-manager'
import { logDebug } from '../../core/error-handler'
import { type BackupFormat, type RestoreResult } from '../../types'
import { loadLocalQuestAuth } from './auth'
import { listTables, queryRows } from './backup'

// Read only the first 8KB for format detection
const HEADER_SIZE = 8192

/**
 * Detect the backup format from file content
 */
export async function detectBackupFormat(
  filePath: string,
): Promise<BackupFormat> {
  // Check extension first
  const lowerPath = filePath.toLowerCase()
  if (lowerPath.endsWith('.sql')) {
    return {
      format: 'sql',
      description: 'SQL dump file',
      restoreCommand: 'psql',
    }
  }

  // Read file header for content-based detection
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

  // Check for SQL patterns
  for (const line of lines.slice(0, 20)) {
    const trimmed = line.trim().toUpperCase()
    if (
      trimmed.startsWith('CREATE TABLE') ||
      trimmed.startsWith('INSERT INTO') ||
      trimmed.startsWith('-- QUESTDB') ||
      trimmed.startsWith('-- TABLE:')
    ) {
      return {
        format: 'sql',
        description: 'SQL dump file',
        restoreCommand: 'psql',
      }
    }
  }

  return {
    format: 'unknown',
    description: 'Unknown format',
    restoreCommand: '',
  }
}

/**
 * Parse a QuestDB/PostgreSQL connection string
 */
export function parseConnectionString(connectionString: string): {
  host: string
  port: number
  database: string
  user: string
  password?: string
} {
  // Support both postgresql:// and questdb:// schemes
  let url: URL
  try {
    // Replace questdb:// with postgresql:// for URL parsing
    const normalized = connectionString.replace(
      /^questdb:\/\//,
      'postgresql://',
    )
    url = new URL(normalized)
  } catch {
    throw new Error(
      `Invalid connection string: ${connectionString}\n` +
        'Expected format: postgresql://user:password@host:port/database',
    )
  }

  return {
    host: url.hostname || '127.0.0.1',
    port: url.port ? parseInt(url.port, 10) : 8812,
    database: url.pathname.replace(/^\//, '') || 'qdb',
    user: url.username || 'admin',
    password: url.password || 'quest',
  }
}

/**
 * The tables a dump creates without dropping them first, or with `all` every
 * table it creates. Reads it in pieces: a dump can be larger than the longest
 * string Node can hold.
 */
export async function tablesInDump(
  chunks: AsyncIterable<string> | Iterable<string>,
  options: { all?: boolean } = {},
): Promise<string[]> {
  // Each table's name, or null when the dump drops it before creating it.
  const tables = new Map<string, string | null>()
  // The start of the current statement, without comments.
  let head = ''
  // The quote or comment being read: ' " - *
  let inside = ''
  let previous = ''

  function endStatement(): void {
    const match = head.match(
      /^\s*(CREATE|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:"([^"]+)"|'([^']+)'|([^\s("';,]+))/i,
    )
    head = ''
    if (!match) return
    const name = match[2] ?? match[3] ?? match[4]
    // QuestDB table names ignore case.
    const key = name.toLowerCase()
    if (tables.get(key) || (tables.has(key) && !options.all)) return
    tables.set(key, match[1].toUpperCase() === 'DROP' ? null : name)
  }

  for await (const chunk of chunks) {
    for (const char of chunk) {
      const pair = previous + char
      previous = char
      if (inside === '-') {
        if (char === '\n') inside = ''
        continue
      }
      if (inside === '*') {
        if (pair === '*/') {
          inside = ''
          previous = ''
        }
        continue
      }
      if (!inside && (pair === '--' || pair === '/*')) {
        inside = pair[1]
        previous = ''
        head = `${head.slice(0, -1)} `
        continue
      }
      if (inside) {
        if (char === inside) inside = ''
      } else if (char === "'" || char === '"') {
        inside = char
      } else if (char === ';') {
        endStatement()
        continue
      }
      if (head.length < 1000 && (head || char.trim())) head += char
    }
  }
  endStatement()
  return [...tables.values()].filter((name) => name !== null)
}

/**
 * After a failed restore was undone from the copy at `copyPath`: remove the
 * tables that only the failed backup created. Returns the tables that are not in
 * the copy and are still there.
 */
export async function removeRestoreLeftovers(options: {
  containerName: string
  port: number
  database: string
  copyPath: string
  failedPath: string
}): Promise<string[]> {
  const { containerName, port, database, copyPath, failedPath } = options
  const server = {
    host: '127.0.0.1',
    port,
    database,
    ...(await loadLocalQuestAuth(containerName)),
  }
  const createdBy = async (path: string) =>
    new Set(
      (
        await tablesInDump(createReadStream(path, { encoding: 'utf8' }), {
          all: true,
        })
      ).map((name) => name.toLowerCase()),
    )
  const before = await createdBy(copyPath)
  // A pull can have deleted its dump already; then nothing is removed.
  const created = existsSync(failedPath)
    ? await createdBy(failedPath)
    : new Set<string>()
  const added = async () =>
    (await listTables(server)).filter(
      (table) => !before.has(table.toLowerCase()),
    )

  for (const table of await added()) {
    // Another program can have made it since the copy.
    if (!created.has(table.toLowerCase())) continue
    try {
      await queryRows(server, `DROP TABLE IF EXISTS "${table}"`)
    } catch (error) {
      logDebug(`Could not remove table "${table}": ${String(error)}`)
    }
  }
  return added()
}

export type RestoreOptions = {
  containerName: string
  port: number
  database: string
  version: string
  clean?: boolean
}

/**
 * Restore a backup to QuestDB
 */
export async function restoreBackup(
  backupPath: string,
  options: RestoreOptions,
): Promise<RestoreResult> {
  const { containerName, port, database, clean } = options
  const auth = await loadLocalQuestAuth(containerName)

  // Detect backup format
  const format = await detectBackupFormat(backupPath)
  if (format.format === 'unknown') {
    throw new Error(
      `Cannot detect backup format for: ${backupPath}\n` +
        'Supported formats: .sql (SQL dump)',
    )
  }

  logDebug(`Restoring ${format.format} backup to QuestDB database ${database}`)

  // Find psql binary
  let psqlPath = await configManager.getBinaryPath('psql')
  if (!psqlPath) {
    psqlPath = 'psql'
  }

  // Build restore command args
  // Use ON_ERROR_STOP to fail fast on any SQL error (otherwise psql continues silently)
  const args = [
    '-h',
    '127.0.0.1',
    '-p',
    String(port),
    '-U',
    auth.user,
    '-d',
    database,
    '-v',
    'ON_ERROR_STOP=1',
    '-f',
    backupPath,
  ]

  // For clean restore, drop existing tables before restoring
  if (clean) {
    logDebug('Clean restore requested - extracting table names from backup')

    const tables = await tablesInDump(
      createReadStream(backupPath, { encoding: 'utf8' }),
    )

    if (tables.length > 0) {
      logDebug(`Found ${tables.length} tables to drop: ${tables.join(', ')}`)

      // Execute DROP TABLE IF EXISTS for each table
      for (const table of tables) {
        const dropQuery = `DROP TABLE IF EXISTS "${table}";`
        logDebug(`Executing: ${dropQuery}`)

        const dropResult = spawnSync(
          psqlPath!,
          [
            '-h',
            '127.0.0.1',
            '-p',
            String(port),
            '-U',
            auth.user,
            '-d',
            database,
            '-c',
            dropQuery,
          ],
          {
            env: { ...process.env, PGPASSWORD: auth.password },
          },
        )

        if (dropResult.error || dropResult.status !== 0) {
          throw new Error(
            `Could not replace table "${table}": ${dropResult.error?.message ?? dropResult.stderr.toString().trim()}`,
          )
        }
      }
    } else {
      logDebug('No CREATE TABLE statements found in backup')
    }
  }

  return new Promise((resolve, reject) => {
    const proc = spawn(psqlPath!, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PGPASSWORD: auth.password },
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
        resolve({
          format: format.format,
          stdout,
          stderr,
          code: 0,
        })
      } else if (stderr.includes('already exists')) {
        // Treat "already exists" as non-fatal (table recreation during restore)
        resolve({
          format: format.format,
          stdout,
          stderr,
          code: code ?? 1,
        })
      } else {
        reject(new Error(`Restore failed: ${stderr || `exit code ${code}`}`))
      }
    })

    proc.on('error', (err) => {
      reject(new Error(`Failed to execute psql: ${err.message}`))
    })
  })
}
