/**
 * libSQL backup module
 * Supports binary (file copy) and SQL dump backup formats
 */

import { mkdir, stat, cp } from 'fs/promises'
import { existsSync, statSync } from 'fs'
import { join, dirname } from 'path'
import { logDebug } from '../../core/error-handler'
import { paths } from '../../config/paths'
import {
  loadCredentials,
  getDefaultUsername,
} from '../../core/credential-manager'
import { libsqlQuery } from './api-client'
import { VECTOR_INDEX_TABLE } from './import-sqlite'
import {
  Engine,
  type ContainerConfig,
  type BackupOptions,
  type BackupResult,
  type LibSQLFormat,
} from '../../types'
import { writeFile } from 'fs/promises'

/**
 * Create a backup of a libSQL database
 */
export async function createBackup(
  container: ContainerConfig,
  outputPath: string,
  options: BackupOptions,
): Promise<BackupResult> {
  const format = (options.format || 'binary') as LibSQLFormat

  // Ensure output directory exists
  const outputDir = dirname(outputPath)
  if (!existsSync(outputDir)) {
    await mkdir(outputDir, { recursive: true })
  }

  if (format === 'binary') {
    return createBinaryBackup(container, outputPath)
  }

  return createSqlBackup(container, outputPath)
}

/**
 * Create a binary backup by copying the database directory.
 * sqld's --db-path creates a directory tree (data.db/dbs/default/data is the
 * actual SQLite file, plus WAL, metastore, etc.). We copy the whole directory
 * to preserve all state needed for a clean restore.
 */
async function createBinaryBackup(
  container: ContainerConfig,
  outputPath: string,
): Promise<BackupResult> {
  const containerDir = paths.getContainerPath(container.name, {
    engine: 'libsql',
  })
  const dbDir = join(containerDir, 'data', 'data.db')

  if (!existsSync(dbDir)) {
    throw new Error(
      `Database directory not found: ${dbDir}. Is the container initialized?`,
    )
  }

  logDebug(`Creating binary backup of libSQL database: ${dbDir}`)

  // Copy the entire data.db directory tree
  await cp(dbDir, outputPath, { recursive: true })

  // Calculate total size of the backup
  let totalSize = 0
  const isDir = statSync(outputPath).isDirectory()
  if (isDir) {
    const { readdir } = await import('fs/promises')
    async function sumDir(dir: string): Promise<void> {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        const fullPath = join(dir, entry.name)
        if (entry.isDirectory()) {
          await sumDir(fullPath)
        } else {
          totalSize += (await stat(fullPath)).size
        }
      }
    }
    await sumDir(outputPath)
  } else {
    totalSize = (await stat(outputPath)).size
  }

  return {
    path: outputPath,
    format: 'binary',
    size: totalSize,
  }
}

/** SQLite keeps comments in the SQL of a table: leave them out, but not in quotes. */
function withoutComments(sql: string): string {
  return sql.replace(
    /("(?:[^"]|"")*"|'(?:[^']|'')*'|`[^`]*`|\[[^\]]*\])|\/\*[\s\S]*?\*\/|--[^\n]*/g,
    (_match, quoted?: string) => quoted ?? ' ',
  )
}

/** The module of a virtual table (such as fts5), or null for other tables. */
function virtualTableModule(createSql: string): string | null {
  const match = withoutComments(createSql).match(
    /^CREATE\s+VIRTUAL\s+TABLE\s+(?:"(?:[^"]|"")*"|'(?:[^']|'')*'|`[^`]*`|\[[^\]]*\]|[^\s"'`[]+)\s+USING\s+["'`[]?(\w+)/i,
  )
  return match ? match[1].toLowerCase() : null
}

/**
 * Create a SQL dump backup via the HTTP API
 */
export async function createSqlBackup(
  container: Pick<ContainerConfig, 'name' | 'port'>,
  outputPath: string,
  remote?: { baseUrl: string; authToken?: string },
): Promise<BackupResult> {
  const { port, name } = container

  logDebug(
    `Creating SQL backup of libSQL database via HTTP API on port ${port}`,
  )

  // Load auth token if credentials are stored
  const username = getDefaultUsername(Engine.LibSQL)
  const access = remote ?? {
    authToken:
      (await loadCredentials(name, Engine.LibSQL, username))?.apiKey ??
      undefined,
  }

  // Get all table names
  const tablesResult = await libsqlQuery(
    port,
    "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_litestream\\_%' ESCAPE '\\' ORDER BY name",
    access,
  )

  // A remote copy becomes a SQLite file. Apps use this number to track their
  // migrations, and without a write sqlite3 leaves an empty file.
  const versionLines: string[] = []
  if (remote) {
    const version = await libsqlQuery(
      port,
      'SELECT user_version FROM pragma_user_version',
      access,
    )
    const value = version.rows[0]?.[0]
    versionLines.push(
      `PRAGMA user_version = ${value?.type === 'integer' ? Number(value.value) : 0};`,
    )
  }

  const lines: string[] = [
    '-- libSQL SQL dump',
    `-- Server port: ${port}`,
    `-- Date: ${new Date().toISOString()}`,
    '',
    ...versionLines,
    'BEGIN TRANSACTION;',
    '',
  ]

  const tables = tablesResult.rows.map((row) => ({
    name: String(row[0]?.type === 'text' ? row[0].value : row[0]),
    sql: String(row[1]?.type === 'text' ? row[1].value : row[1]),
  }))

  // Creating a vector index makes its helper tables and fills them again.
  const indexResult = await libsqlQuery(
    port,
    "SELECT name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name",
    access,
  )
  const indexes = indexResult.rows.map((row) => ({
    name: String(row[0]?.type === 'text' ? row[0].value : row[0]),
    sql: String(row[1]?.type === 'text' ? row[1].value : row[1]),
  }))
  const vectorIndexes = indexes.filter(({ sql }) =>
    /\blibsql_vector_idx\s*\(/i.test(withoutComments(sql)),
  )
  const vectorHelpers = new Set(['libsql_vector_meta_shadow'])
  for (const { name } of vectorIndexes) {
    vectorHelpers.add(`${name}_shadow`)
    vectorHelpers.add(`${name}_shadow_idx`)
  }

  // A virtual table keeps its data in shadow tables, which creating it makes
  // again. A full-text index finds its rows by rowid, so rowids must not change.
  // A primary key without an index is the rowid, and is copied as a column.
  const shadowTables = new Set<string>()
  const rowidTables = new Set<string>()
  if (tables.some(({ sql }) => virtualTableModule(sql))) {
    const list = await libsqlQuery(
      port,
      `SELECT l.name, l.type FROM pragma_table_list l
       WHERE l.schema = 'main' AND (l.type = 'shadow' OR (l.type = 'table' AND l.wr = 0
         AND NOT EXISTS (SELECT 1 FROM pragma_table_xinfo(l.name) c WHERE lower(c.name) = 'rowid')
         AND (EXISTS (SELECT 1 FROM pragma_index_list(l.name) i WHERE i.origin = 'pk')
           OR NOT EXISTS (SELECT 1 FROM pragma_table_xinfo(l.name) c WHERE c.pk > 0))))`,
      access,
    )
    for (const [name, type] of list.rows) {
      if (name?.type !== 'text' || type?.type !== 'text') continue
      if (type.value === 'shadow') shadowTables.add(name.value)
      else rowidTables.add(name.value)
    }
  }

  for (const { name: tableName, sql: createSql } of tables) {
    if (shadowTables.has(tableName) || vectorHelpers.has(tableName)) continue
    const module = virtualTableModule(createSql)
    const isFullText = module !== null && /^fts[345]$/.test(module)
    const options = isFullText ? withoutComments(createSql) : ''
    const hasDocsize = shadowTables.has(`${tableName}_docsize`)
    // Without its text, or a list of the rows it holds, a full-text table would
    // be copied with other search results.
    const reason = /\bcontent\s*=\s*(''|""|``|\[\]|[,)])/i.test(options)
      ? "does not keep its text (content='')"
      : /\bcontent\s*=/i.test(options) && !hasDocsize
        ? 'does not record which rows it holds'
        : null
    if (reason) {
      throw new Error(
        `The full-text table "${tableName}" ${reason}, so it cannot be written as SQL. ` +
          (remote
            ? 'Drop it on the source, copy the database, then create and fill it again.'
            : 'Use a binary backup instead: spindb backup --format binary'),
      )
    }
    const escapedName = tableName.replace(/"/g, '""')

    lines.push(`${createSql};`)
    lines.push('')

    // These only show what a full-text index holds.
    if (module === 'fts5vocab' || module === 'fts4aux') continue

    // Dump all rows
    // Generated columns are left out: they cannot be inserted.
    const columnResult = await libsqlQuery(
      port,
      `SELECT group_concat('"' || replace(name, '"', '""') || '"', ', ') FROM pragma_table_xinfo('${tableName.replace(/'/g, "''")}') WHERE hidden = 0`,
      access,
    )
    const columnList = columnResult.rows[0]?.[0]
    const rowid =
      isFullText || rowidTables.has(tableName) ? 'rowid AS "rowid", ' : ''
    // An index on another table (content='...') lists every row of that table,
    // also those it does not hold. The docsize table knows which it holds.
    const indexedOnly =
      isFullText && hasDocsize
        ? ` WHERE rowid IN (SELECT ${module === 'fts5' ? 'id' : 'docid'} FROM "${escapedName}_docsize")`
        : ''
    const dataResult = await libsqlQuery(
      port,
      `SELECT ${rowid}${columnList?.type === 'text' ? columnList.value : '*'} FROM "${escapedName}"${indexedOnly}`,
      access,
    )

    for (const dataRow of dataResult.rows) {
      const values = dataRow.map((val) => {
        if (val.type === 'null') return 'NULL'
        if (val.type === 'integer') return val.value
        if (val.type === 'float') return String(val.value)
        if (val.type === 'text')
          return `'${String(val.value).replace(/'/g, "''")}'`
        if (val.type === 'blob')
          return `X'${Buffer.from(val.base64, 'base64').toString('hex')}'`
        return 'NULL'
      })

      const columns = dataResult.cols.map(
        (c) => `"${c.name.replace(/"/g, '""')}"`,
      )
      lines.push(
        `INSERT INTO "${escapedName}" (${columns.join(', ')}) VALUES (${values.join(', ')});`,
      )
    }

    lines.push('')
  }

  // The last ID each AUTOINCREMENT table gave out. Without it, a restored table
  // could give out the ID of a deleted row again.
  const sequenceTable = await libsqlQuery(
    port,
    "SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'",
    access,
  )
  if (sequenceTable.rows.length > 0) {
    const sequences = await libsqlQuery(
      port,
      "SELECT quote(name), CAST(seq AS TEXT) FROM sqlite_sequence WHERE typeof(seq) = 'integer'",
      access,
    )
    for (const [name, seq] of sequences.rows) {
      if (name?.type !== 'text' || seq?.type !== 'text') continue
      lines.push(
        `DELETE FROM sqlite_sequence WHERE name = ${name.value};`,
        `INSERT INTO sqlite_sequence (name, seq) VALUES (${name.value}, ${seq.value});`,
      )
    }
  }

  for (const index of indexes) {
    if (vectorHelpers.has(index.name)) continue
    if (remote && vectorIndexes.includes(index)) continue
    lines.push(`${index.sql};`)
  }
  // sqlite3, which builds the file of a remote copy, cannot make these. The
  // restore creates them with libSQL.
  if (remote && vectorIndexes.length > 0) {
    lines.push(`CREATE TABLE ${VECTOR_INDEX_TABLE} (sql TEXT);`)
    for (const { sql } of vectorIndexes) {
      lines.push(
        `INSERT INTO ${VECTOR_INDEX_TABLE} VALUES ('${sql.replace(/'/g, "''")}');`,
      )
    }
  }

  // Get views
  const viewResult = await libsqlQuery(
    port,
    "SELECT sql FROM sqlite_master WHERE type='view' ORDER BY name",
    access,
  )
  for (const row of viewResult.rows) {
    const sql = String(row[0]?.type === 'text' ? row[0].value : row[0])
    lines.push(`${sql};`)
  }

  // Get triggers
  const triggerResult = await libsqlQuery(
    port,
    "SELECT sql FROM sqlite_master WHERE type='trigger' ORDER BY name",
    access,
  )
  for (const row of triggerResult.rows) {
    const sql = String(row[0]?.type === 'text' ? row[0].value : row[0])
    lines.push(`${sql};`)
  }

  lines.push('')
  lines.push('COMMIT;')
  lines.push('')

  const content = lines.join('\n')
  await writeFile(outputPath, content, { mode: 0o600 })

  const stats = await stat(outputPath)
  return {
    path: outputPath,
    format: 'sql',
    size: stats.size,
  }
}
