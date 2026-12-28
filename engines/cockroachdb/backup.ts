/**
 * CockroachDB backup module
 * Supports SQL-based backups using cockroach sql
 *
 * CockroachDB backup formats:
 * - SQL: DDL + INSERT statements (portable, human-readable)
 */

import { spawn } from 'child_process'
import { stat, mkdir, writeFile } from 'fs/promises'
import { existsSync } from 'fs'
import { dirname } from 'path'
import {
  requireCockroachPath,
  validateCockroachIdentifier,
  escapeCockroachIdentifier,
  buildLocalCockroachSqlArgs,
} from './cli-utils'
import type { ContainerConfig, BackupOptions, BackupResult } from '../../types'

/**
 * Execute a CockroachDB query and return the result
 */
async function execCockroachQuery(
  cockroachPath: string,
  containerName: string,
  port: number,
  database: string,
  query: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = buildLocalCockroachSqlArgs({
      containerName,
      port,
      database,
    })
    args.push('--execute', query, '--format=csv')

    const proc = spawn(cockroachPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''

    // Decode across chunks: one can end in the middle of a character.
    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')

    proc.stdout.on('data', (data: string) => {
      stdout += data
    })
    proc.stderr.on('data', (data: string) => {
      stderr += data
    })

    proc.on('error', reject)

    proc.on('close', (code) => {
      if (code === 0 || code === null) {
        resolve(stdout)
      } else {
        reject(new Error(stderr || `cockroach sql exited with code ${code}`))
      }
    })
  })
}

/** The rows of a CSV result, without its header. A value can hold line breaks. */
export function parseCsvRows(csv: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let value = ''
  let inQuotes = false
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i]
    if (inQuotes) {
      if (char !== '"') value += char
      else if (csv[i + 1] === '"') value += csv[++i]
      else inQuotes = false
    } else if (char === '"') {
      inQuotes = true
    } else if (char === ',' || char === '\n') {
      row.push(value)
      value = ''
      if (char === '\n') {
        rows.push(row)
        row = []
      }
    } else if (char !== '\r') {
      value += char
    }
  }
  if (value || row.length > 0) rows.push([...row, value])
  return rows.slice(1)
}

/**
 * CockroachDB writes the database's own name into views and functions. Leave it
 * out, so the backup can be restored under another name.
 */
export function withoutDatabaseName(
  statement: string,
  database: string,
): string {
  const names = [database, escapeCockroachIdentifier(database)]
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  const part = '(?:\\w+|"(?:[^"]|"")+")'
  return statement.replace(
    new RegExp(`'(?:[^']|'')*'|(?<![\\w".])(?:${names})\\.(?=${part}\\.)`, 'g'),
    (match) => (match.startsWith("'") ? match : ''),
  )
}

const ROWS_PER_INSERT = 100

/**
 * Create a SQL backup: the schema as CockroachDB prints it, with the rows in
 * the middle. Foreign keys, views and triggers come after the rows, so the
 * order of the tables does not matter. Anything that cannot be read fails the
 * backup: one that is missing data must not look like a good one.
 */
async function createSqlBackup(
  container: ContainerConfig,
  outputPath: string,
  database: string,
): Promise<BackupResult> {
  const { name, port, version } = container
  validateCockroachIdentifier(database, 'database')
  const cockroachPath = await requireCockroachPath(version)

  async function query(sql: string): Promise<string[][]> {
    return parseCsvRows(
      await execCockroachQuery(cockroachPath, name, port, database, sql),
    )
  }
  async function showAll(kind: string): Promise<string[]> {
    try {
      const rows = await query(`SHOW CREATE ALL ${kind}`)
      return rows.map(([statement]) => statement)
    } catch (error) {
      // Older versions have no triggers or routines to show.
      if (/syntax error/i.test(String(error))) return []
      throw error
    }
  }

  const types = await showAll('TYPES')
  const schemas = (await showAll('SCHEMAS')).filter(
    (statement) => !/^CREATE SCHEMA public;?$/i.test(statement),
  )
  const routines = await showAll('ROUTINES')
  const tables = await showAll('TABLES')
  const triggers = await showAll('TRIGGERS')
  const isView = (statement: string) =>
    /^CREATE (?:MATERIALIZED )?VIEW\b/i.test(statement)
  const isLate = (statement: string) => /^(?:ALTER\b|--)/i.test(statement)

  const columns = await query(
    `SELECT c.table_schema, c.table_name, c.column_name
     FROM information_schema.columns c
     JOIN information_schema.tables t
       ON t.table_catalog = c.table_catalog
      AND t.table_schema = c.table_schema
      AND t.table_name = c.table_name
     WHERE c.table_catalog = current_database()
       AND t.table_type = 'BASE TABLE'
       AND c.is_hidden = 'NO'
       AND c.is_generated = 'NEVER'
     ORDER BY c.table_schema, c.table_name, c.ordinal_position`,
  )
  const columnsByTable = new Map<string, string[]>()
  for (const [schema, table, column] of columns) {
    const key = `${escapeCockroachIdentifier(schema)}.${escapeCockroachIdentifier(table)}`
    const names = columnsByTable.get(key) ?? []
    names.push(escapeCockroachIdentifier(column))
    columnsByTable.set(key, names)
  }

  const data: string[] = []
  for (const [table, names] of columnsByTable) {
    // The server writes the literals, so NULL and 'NULL' stay different.
    const values = names.map((column) => `quote_nullable(${column}::STRING)`)
    const rows = await query(
      `SELECT concat_ws(', ', ${values.join(', ')}) FROM ${table}`,
    )
    for (let at = 0; at < rows.length; at += ROWS_PER_INSERT) {
      const tuples = rows
        .slice(at, at + ROWS_PER_INSERT)
        .map(([tuple]) => `(${tuple})`)
      data.push(
        `INSERT INTO ${table} (${names.join(', ')}) VALUES\n${tuples.join(',\n')};`,
      )
    }
  }

  const sequences = await query(
    `SELECT sequence_schema, sequence_name, minimum_value, maximum_value
     FROM information_schema.sequences
     WHERE sequence_catalog = current_database()`,
  )
  for (const [schema, sequence, min, max] of sequences) {
    const key = `${escapeCockroachIdentifier(schema)}.${escapeCockroachIdentifier(sequence)}`
    const [[last, isCalled]] = await query(
      `SELECT last_value, is_called FROM ${key}`,
    )
    // A sequence that was never used reports the value before its first one,
    // which setval refuses. CREATE SEQUENCE alone restores it.
    if (BigInt(last) < BigInt(min) || BigInt(last) > BigInt(max)) continue
    data.push(
      `SELECT setval('${key.replace(/'/g, "''")}', ${last}, ${/^t/i.test(isCalled)});`,
    )
  }

  const lines = [
    '-- CockroachDB backup generated by SpinDB',
    `-- Date: ${new Date().toISOString()}`,
    `-- Database: ${database}`,
    '',
    ...schemas,
    ...types,
    ...tables.filter((statement) => !isView(statement) && !isLate(statement)),
    ...(routines.length > 0
      ? [
          'SET check_function_bodies = false;',
          ...routines.map((routine) => withoutDatabaseName(routine, database)),
        ]
      : []),
    ...data,
    ...tables
      .filter(isView)
      .map((statement) => withoutDatabaseName(statement, database)),
    ...tables.filter(isLate),
    ...triggers.map((trigger) => withoutDatabaseName(trigger, database)),
    '',
  ]

  // Ensure output directory exists
  const outputDir = dirname(outputPath)
  if (!existsSync(outputDir)) {
    await mkdir(outputDir, { recursive: true })
  }

  // Write to file
  const content = lines.join('\n')
  await writeFile(outputPath, content, 'utf-8')

  const stats = await stat(outputPath)

  return {
    path: outputPath,
    format: 'sql',
    size: stats.size,
  }
}

/**
 * Create a backup
 *
 * @param container - Container configuration
 * @param outputPath - Path to write backup file
 * @param options - Backup options
 */
export async function createBackup(
  container: ContainerConfig,
  outputPath: string,
  options: BackupOptions,
): Promise<BackupResult> {
  const database = options.database || container.database || 'defaultdb'

  return createSqlBackup(container, outputPath, database)
}

/**
 * Create a backup for cloning purposes
 * Uses SQL format for reliability
 */
export async function createCloneBackup(
  container: ContainerConfig,
  outputPath: string,
): Promise<BackupResult> {
  return createSqlBackup(
    container,
    outputPath,
    container.database || 'defaultdb',
  )
}
