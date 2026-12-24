/**
 * InfluxDB backup module
 * Supports SQL-based backup using InfluxDB's REST API to export data
 */

import { mkdir, readFile, stat, writeFile } from 'fs/promises'
import { existsSync } from 'fs'
import { dirname } from 'path'
import { paths } from '../../config/paths'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import { logDebug } from '../../core/error-handler'
import { influxdbApiRequest } from './api-client'
import {
  Engine,
  type ContainerConfig,
  type BackupOptions,
  type BackupResult,
} from '../../types'

const ADMIN_TOKEN_FILE = 'admin-token.json'

async function loadInfluxAuthToken(
  containerName: string,
  username = getDefaultUsername(Engine.InfluxDB),
): Promise<string | undefined> {
  const tokenPath = dirname(
    paths.getContainerPidPath(containerName, { engine: Engine.InfluxDB }),
  )
  const adminTokenPath = `${tokenPath}/${ADMIN_TOKEN_FILE}`

  try {
    const parsed = JSON.parse(await readFile(adminTokenPath, 'utf-8')) as {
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

type Query = (
  sql: string,
  database: string,
) => Promise<{ status: number; data: unknown }>

async function readRows(
  query: Query,
  database: string,
  sql: string,
  what: string,
): Promise<Array<Record<string, unknown>>> {
  const { status, data } = await query(sql, database)
  if (status !== 200 || !Array.isArray(data)) {
    throw new Error(`Could not read ${what}: ${JSON.stringify(data)}`)
  }
  return data as Array<Record<string, unknown>>
}

/** User tables have the 'iox' schema; the rest belong to the system. */
export async function listTables(
  query: Query,
  database: string,
): Promise<string[]> {
  const rows = await readRows(
    query,
    database,
    'SHOW TABLES',
    `the tables of "${database}"`,
  )
  const tables = rows
    .filter((row) => !row.table_schema || row.table_schema === 'iox')
    .map((row) => String(row.table_name ?? row.name ?? Object.values(row)[0]))
  if (tables.length === 0) return tables

  // For three days InfluxDB still lists a deleted table, under a new name. A
  // limited token may not read this, and then they stay in the list.
  const { status, data } = await query(
    `SELECT table_name FROM system.tables WHERE deleted AND database_name = '${database.replace(/'/g, "''")}'`,
    '_internal',
  )
  if (status !== 200 || !Array.isArray(data)) return tables
  const deleted = new Set(
    (data as Array<Record<string, unknown>>).map((row) => row.table_name),
  )
  return tables.filter((table) => !deleted.has(table))
}

/** Every table of a database as INSERT statements. Fails if one can't be read. */
export async function dumpTables(options: {
  database: string
  source?: string
  query: Query
}): Promise<string> {
  const { database, source, query } = options

  const tables = await listTables(query, database)
  logDebug(`Found ${tables.length} tables: ${tables.join(', ')}`)

  const quoteName = (name: string) => `"${name.replace(/"/g, '""')}"`
  const quoteText = (text: string) => `'${text.replace(/'/g, "''")}'`

  let sql = `-- InfluxDB SQL Backup\n-- Database: ${database}\n`
  if (source) sql += `-- Source: ${source}\n`
  sql += `-- Created: ${new Date().toISOString()}\n\n`

  for (const table of tables) {
    const types: Record<string, string> = {}
    for (const row of await readRows(
      query,
      database,
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = ${quoteText(table)}`,
      `the columns of table "${table}"`,
    )) {
      types[String(row.column_name)] = String(row.data_type)
    }

    // JSON numbers lose digits past 2^53, so whole numbers come as text.
    const isWhole = (column: string) => /^U?Int64$/.test(types[column] ?? '')
    const columns = Object.keys(types).map((column) =>
      isWhole(column)
        ? `CAST(${quoteName(column)} AS VARCHAR) AS ${quoteName(column)}`
        : quoteName(column),
    )
    const rows = await readRows(
      query,
      database,
      `SELECT ${columns.join(', ')} FROM ${quoteName(table)}`,
      `table "${table}"`,
    )
    if (rows.length === 0) continue

    // Tags have the type Dictionary(Int32, Utf8). SpinDB 0.84.1 and older read
    // the Table and Tags lines, newer ones the Columns line.
    const tags = Object.keys(types).filter((column) =>
      types[column].includes('Dictionary'),
    )
    sql += `-- Table: ${table}\n`
    if (tags.length > 0) sql += `-- Tags: ${tags.join(', ')}\n`
    sql += `-- Columns: ${JSON.stringify({ table, types })}\n`

    for (const row of rows) {
      const names = Object.keys(row)
      const values = names.map((name) => {
        const value = row[name]
        if (value === null || value === undefined) return 'NULL'
        if (typeof value !== 'string' || isWhole(name)) return String(value)
        return quoteText(value)
      })
      sql += `INSERT INTO ${quoteName(table)} (${names.map(quoteName).join(', ')}) VALUES (${values.join(', ')});\n`
    }
    sql += '\n'
  }
  return sql
}

/**
 * Create an SQL backup using InfluxDB's REST API
 * Queries all tables and exports data as SQL INSERT statements
 */
export async function createBackup(
  container: ContainerConfig,
  outputPath: string,
  options: BackupOptions,
): Promise<BackupResult> {
  const { port, name } = container
  const database = options.database || container.database
  const token = await loadInfluxAuthToken(name)

  // Ensure output directory exists
  const outputDir = dirname(outputPath)
  if (!existsSync(outputDir)) {
    await mkdir(outputDir, { recursive: true })
  }

  logDebug(
    `Creating InfluxDB SQL backup via REST API on port ${port} for database "${database}"`,
  )

  const sqlContent = await dumpTables({
    database,
    query: (q, db) =>
      influxdbApiRequest(
        port,
        'POST',
        '/api/v3/query_sql',
        { db, q, format: 'json' },
        30000,
        token,
      ),
  })

  // Write SQL content to file
  await writeFile(outputPath, sqlContent, 'utf-8')

  const stats = await stat(outputPath)

  return {
    path: outputPath,
    format: 'sql',
    size: stats.size,
  }
}
