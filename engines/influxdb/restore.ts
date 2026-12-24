/**
 * InfluxDB restore module
 * Supports SQL-based restore using InfluxDB's REST API
 */

import { open, readFile as readFileAsync } from 'fs/promises'
import { existsSync, statSync } from 'fs'
import { join } from 'path'
import { paths } from '../../config/paths'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import { logDebug } from '../../core/error-handler'
import { influxdbApiRequest } from './api-client'
import { Engine, type BackupFormat, type RestoreResult } from '../../types'

const ADMIN_TOKEN_FILE = 'admin-token.json'

async function loadInfluxAuthToken(
  containerName: string,
  username = getDefaultUsername(Engine.InfluxDB),
): Promise<string | undefined> {
  const adminTokenPath = join(
    paths.getContainerPath(containerName, { engine: Engine.InfluxDB }),
    ADMIN_TOKEN_FILE,
  )

  try {
    const parsed = JSON.parse(await readFileAsync(adminTokenPath, 'utf-8')) as {
      token?: unknown
    }
    if (typeof parsed.token === 'string' && parsed.token.length > 0) {
      return parsed.token
    }
  } catch {
    // Fall back to saved credentials
  }

  const savedCreds = await loadCredentials(
    containerName,
    Engine.InfluxDB,
    username,
  )
  return savedCreds?.apiKey
}

/**
 * Detect backup format from file
 * InfluxDB uses SQL dump files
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
      description: 'Directory found - InfluxDB uses single SQL dump files',
      restoreCommand: 'InfluxDB requires a single .sql file for restore',
    }
  }

  // Check file extension for .sql files
  if (filePath.endsWith('.sql')) {
    return {
      format: 'sql',
      description: 'InfluxDB SQL dump file',
      restoreCommand:
        'Restore via InfluxDB REST API (spindb restore handles this)',
    }
  }

  // Check file contents for SQL patterns
  try {
    const HEADER_SIZE = 4096
    const buffer = Buffer.alloc(HEADER_SIZE)
    const fd = await open(filePath, 'r')
    let bytesRead: number
    try {
      const result = await fd.read(buffer, 0, HEADER_SIZE, 0)
      bytesRead = result.bytesRead
    } finally {
      await fd.close().catch(() => {})
    }

    const content = buffer.toString('utf-8', 0, bytesRead)

    // Check for InfluxDB-specific marker first
    if (content.includes('-- InfluxDB SQL Backup')) {
      return {
        format: 'sql',
        description: 'InfluxDB SQL dump file (detected by content)',
        restoreCommand:
          'Restore via InfluxDB REST API (spindb restore handles this)',
      }
    }

    // Fall back to generic SQL markers with a warning
    if (content.includes('INSERT INTO') || content.includes('CREATE TABLE')) {
      logDebug(
        `Backup file "${filePath}" detected as SQL by generic markers (INSERT INTO / CREATE TABLE) — not the InfluxDB-specific header. Verify this is an InfluxDB backup.`,
      )
      return {
        format: 'sql',
        description:
          'SQL dump file (detected by generic markers, may not be InfluxDB-specific)',
        restoreCommand:
          'Restore via InfluxDB REST API (spindb restore handles this)',
      }
    }
  } catch (error) {
    logDebug(`Error reading backup file header: ${error}`)
  }

  return {
    format: 'unknown',
    description: 'Unknown backup format',
    restoreCommand: 'Use .sql file for restore',
  }
}

// Restore options for InfluxDB
export type RestoreOptions = {
  containerName: string
  port: number
  database: string
}

type SqlValue = { text: string; isText: boolean }

/** Read the INSERT statements of a backup, in order. */
export function* readInserts(
  sql: string,
): Generator<{ table: string; columns: string[]; values: SqlValue[] }> {
  let at = 0

  function fail(): never {
    const line = sql.slice(0, at).split('\n').length
    throw new Error(`Could not read the INSERT statement on line ${line}.`)
  }
  function skip(pattern: RegExp): string | null {
    pattern.lastIndex = at
    const match = pattern.exec(sql)
    if (!match) return null
    at = pattern.lastIndex
    return match[0]
  }
  function quoted(pattern: RegExp, quote: string): string | null {
    const raw = skip(pattern)
    return raw && raw.slice(1, -1).replaceAll(quote + quote, quote)
  }
  function list<T>(readItem: () => T | null): T[] {
    if (!skip(/\s*\(\s*/y)) fail()
    const items: T[] = []
    do items.push(readItem() ?? fail())
    while (skip(/\s*,\s*/y))
    if (!skip(/\s*\)/y)) fail()
    return items
  }
  const name = () => quoted(/"(?:[^"]|"")*"/y, '"')
  function value(): SqlValue | null {
    const text = quoted(/'(?:[^']|'')*'/y, "'")
    if (text !== null) return { text, isText: true }
    const bare = skip(/[^\s,()']+/y)
    return bare === null ? null : { text: bare, isText: false }
  }

  while (at < sql.length) {
    if (skip(/\s+/y) || skip(/--[^\n]*/y)) continue
    if (!skip(/INSERT INTO /iy)) fail()
    const table = name() ?? fail()
    const columns = list(name)
    if (!skip(/\s*VALUES/iy)) fail()
    const values = list(value)
    if (!skip(/\s*;/y) || values.length !== columns.length) fail()
    yield { table, columns, values }
  }
}

/** Nanoseconds since 1970. InfluxDB writes UTC times without a time zone. */
export function toNanoseconds(time: string): bigint {
  const match =
    /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:?\d\d)?$/.exec(
      time,
    )
  const ms = match
    ? Date.parse(`${match[1]}T${match[2]}${match[4] ?? 'Z'}`)
    : NaN
  if (!match || Number.isNaN(ms)) {
    throw new Error(`Could not read the time "${time}" in the backup.`)
  }
  return BigInt(ms) * 1_000_000n + BigInt((match[3] ?? '').padEnd(9, '0'))
}

/**
 * Encode a SQL value as an InfluxDB line protocol field value.
 * - Booleans: unquoted (true/false)
 * - Integers: trailing 'i' (e.g. 123i) — only when the raw string has no
 *   decimal point or exponent, so "123.0" is preserved as a float
 * - Floats: unquoted numeric (e.g. 3.14)
 * - Strings: double-quoted with escaping
 */
export function encodeFieldValue(val: string): string {
  if (val === 'true' || val === 'false') {
    return val
  }

  const num = Number(val)
  if (!isNaN(num) && val !== '') {
    if (Number.isInteger(num) && !/[.eE]/.test(val)) {
      return `${num}i`
    }
    return `${num}`
  }

  const escaped = val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return `"${escaped}"`
}

/** A field with the type the column had. Older backups do not have the types. */
function encodeField({ text, isText }: SqlValue, type?: string): string {
  if (isText) return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  if (type === 'Float64') return text
  if (type === 'Int64') return `${text}i`
  if (type === 'UInt64') return `${text}u`
  return encodeFieldValue(text)
}

/** One row as `table,tag=value field=value time`, or null if it has no fields. */
export function toLineProtocol(
  row: { table: string; columns: string[]; values: SqlValue[] },
  types: Record<string, string>,
): string | null {
  const typeOf = (column: string) =>
    Object.hasOwn(types, column) ? types[column] : undefined
  const escape = (text: string) => text.replace(/[\\ ,=]/g, '\\$&')
  const tags: string[] = []
  const fields: string[] = []
  let time = ''

  for (const [index, column] of row.columns.entries()) {
    const value = row.values[index]
    if (!value.isText && value.text === 'NULL') continue
    if (column === 'time') {
      time = ` ${toNanoseconds(value.text)}`
    } else if (typeOf(column)?.includes('Dictionary')) {
      if (value.text) tags.push(`,${escape(column)}=${escape(value.text)}`)
    } else {
      fields.push(`${escape(column)}=${encodeField(value, typeOf(column))}`)
    }
  }
  if (fields.length === 0) return null
  const table = row.table.replace(/[\\ ,]/g, '\\$&')
  return `${table}${tags.join('')} ${fields.join(',')}${time}`
}

/**
 * Restore from SQL backup by parsing INSERT statements, converting to
 * line protocol, and writing via the write_lp endpoint.
 *
 * InfluxDB 3.x does not support INSERT via the query_sql endpoint —
 * data writes must go through /api/v3/write_lp.
 */
async function restoreSqlBackup(
  backupPath: string,
  options: RestoreOptions,
): Promise<RestoreResult> {
  const { containerName, port, database } = options
  const token = await loadInfluxAuthToken(containerName)

  logDebug(
    `Restoring SQL backup to InfluxDB on port ${port}, database ${database}`,
  )

  const content = await readFileAsync(backupPath, 'utf-8')

  const typesByTable = new Map<string, Record<string, string>>()
  // Backups from SpinDB 0.84.1 and older only say which columns are tags.
  for (const [, table, tags] of content.matchAll(
    /^-- Table: (.+?)\r?\n-- Tags: (.+?)\r?$/gm,
  )) {
    typesByTable.set(
      table,
      Object.fromEntries(
        tags.split(',').map((tag) => [tag.trim(), 'Dictionary']),
      ),
    )
  }
  for (const [, json] of content.matchAll(/^-- Columns: (\{.+\})\r?$/gm)) {
    const { table, types } = JSON.parse(json) as {
      table: string
      types: Record<string, string>
    }
    typesByTable.set(table, types)
  }

  const linesByTable = new Map<string, string[]>()
  for (const row of readInserts(content)) {
    const line = toLineProtocol(row, typesByTable.get(row.table) ?? {})
    if (!line) continue
    const lines = linesByTable.get(row.table) ?? []
    lines.push(line)
    linesByTable.set(row.table, lines)
  }

  logDebug(
    `Parsed ${[...linesByTable.values()].reduce((sum, l) => sum + l.length, 0)} records from ${linesByTable.size} tables`,
  )

  let totalRecords = 0
  const errors: string[] = []

  for (const [table, lines] of linesByTable) {
    const body = lines.join('\n')
    try {
      const response = await influxdbApiRequest(
        port,
        'POST',
        `/api/v3/write_lp?db=${encodeURIComponent(database)}&precision=nanosecond`,
        body,
        30000,
        token,
      )

      if (response.status < 300) {
        totalRecords += lines.length
      } else {
        errors.push(
          `Failed to write ${table}: ${JSON.stringify(response.data)}`,
        )
        logDebug(
          `write_lp error for ${table}: ${JSON.stringify(response.data)}`,
        )
      }
    } catch (error) {
      errors.push(
        `Error writing ${table}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const message =
    `Restored ${totalRecords} records from ${linesByTable.size} tables` +
    (errors.length > 0 ? `. ${errors.length} errors.` : '')

  return {
    format: 'sql',
    stdout: message,
    // The per-table failures belong on stderr: that is where every caller
    // looks for what went wrong, and it is what the restore classifier reports
    // as object errors.
    stderr: errors.join('\n'),
    code: errors.length > 0 ? 1 : 0,
    // Some tables landed and some did not. Saying so keeps the restore from
    // being read as an unexplained failure and rolled back, which would drop a
    // database holding most of the data.
    partial: errors.length > 0 && totalRecords > 0,
  }
}

/**
 * Restore from backup
 * Supports SQL format
 */
export async function restoreBackup(
  backupPath: string,
  options: RestoreOptions,
): Promise<RestoreResult> {
  if (!existsSync(backupPath)) {
    throw new Error(`Backup file not found: ${backupPath}`)
  }

  // Detect backup format
  const format = await detectBackupFormat(backupPath)
  logDebug(`Detected backup format: ${format.format}`)

  if (format.format === 'sql') {
    return restoreSqlBackup(backupPath, options)
  }

  throw new Error(
    `Invalid backup format: ${format.format}. Use .sql file for restore.`,
  )
}

/**
 * Parse InfluxDB connection string
 * Format: http://host[:port], https://host[:port], or influxdb://host[:port]
 *
 * The influxdb:// scheme is an alias for http://
 */
export function parseConnectionString(connectionString: string): {
  host: string
  port: number
  protocol: 'http' | 'https'
  database?: string
} {
  if (!connectionString || typeof connectionString !== 'string') {
    throw new Error(
      'Invalid InfluxDB connection string: expected a non-empty string',
    )
  }

  // Handle influxdb:// scheme
  let normalized = connectionString.trim()
  if (normalized.startsWith('influxdb://')) {
    normalized = normalized.replace('influxdb://', 'http://')
  }

  let url: URL
  try {
    url = new URL(normalized)
  } catch (error) {
    throw new Error(
      `Invalid InfluxDB connection string: "${connectionString}". ` +
        `Expected format: http://host[:port] or influxdb://host[:port]`,
      { cause: error },
    )
  }

  // Validate protocol
  let protocol: 'http' | 'https'
  if (url.protocol === 'http:') {
    protocol = 'http'
  } else if (url.protocol === 'https:') {
    protocol = 'https'
  } else {
    throw new Error(
      `Invalid InfluxDB connection string: unsupported protocol "${url.protocol}". ` +
        `Expected "http://", "https://", or "influxdb://"`,
    )
  }

  const host = url.hostname || '127.0.0.1'
  const port = parseInt(url.port, 10) || 8086
  const database = url.searchParams.get('db') || undefined

  return {
    host,
    port,
    protocol,
    database,
  }
}
