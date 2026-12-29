/**
 * ClickHouse backup module
 * Supports SQL-based backups using clickhouse client
 *
 * ClickHouse backup formats:
 * - SQL: DDL + INSERT statements (portable, human-readable)
 * - Native: ClickHouse native format (faster, compact)
 */

import { spawn } from 'child_process'
import { stat, mkdir, writeFile } from 'fs/promises'
import { existsSync, createWriteStream } from 'fs'
import { dirname } from 'path'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import { logDebug, logWarning } from '../../core/error-handler'
import {
  requireClickHousePath,
  validateClickHouseIdentifier,
  escapeClickHouseIdentifier,
} from './cli-utils'
import {
  Engine,
  type ContainerConfig,
  type BackupOptions,
  type BackupResult,
} from '../../types'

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
  container: ContainerConfig,
): Promise<ClickHouseLocalAuth> {
  const savedCreds = await loadCredentials(
    container.name,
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
 * Execute a ClickHouse query and return the result
 */
async function execClickHouseQuery(
  clickhousePath: string,
  port: number,
  database: string,
  query: string,
  auth?: ClickHouseLocalAuth,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      'client',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--database',
      database,
      '--query',
      query,
    ]

    const proc = spawn(clickhousePath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildClickHouseEnv(auth),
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
        reject(
          new Error(stderr || `clickhouse client exited with code ${code}`),
        )
      }
    })
  })
}

/**
 * Get list of tables in a database
 */
async function getTables(
  clickhousePath: string,
  port: number,
  database: string,
  auth?: ClickHouseLocalAuth,
): Promise<string[]> {
  // Validate database identifier to prevent SQL injection
  validateClickHouseIdentifier(database, 'database')
  // Escape single quotes for use in string literal (WHERE clause)
  const escapedDbLiteral = database.replace(/'/g, "''")

  const result = await execClickHouseQuery(
    clickhousePath,
    port,
    database,
    `SELECT name FROM system.tables WHERE database = '${escapedDbLiteral}' ORDER BY name`,
    auth,
  )
  return result
    .trim()
    .split('\n')
    .filter((t) => t.trim())
}

/**
 * Get CREATE TABLE statement for a table
 * Returns portable SQL without database prefix for cross-database restore
 */
async function getCreateTableStatement(
  clickhousePath: string,
  port: number,
  database: string,
  table: string,
  auth?: ClickHouseLocalAuth,
): Promise<string> {
  // Validate and escape identifiers to prevent SQL injection
  validateClickHouseIdentifier(database, 'database')
  validateClickHouseIdentifier(table, 'table')
  const escapedDb = escapeClickHouseIdentifier(database)
  const escapedTable = escapeClickHouseIdentifier(table)

  // Use TSVRaw format to get unescaped output (newlines as actual newlines, not \n)
  const result = await execClickHouseQuery(
    clickhousePath,
    port,
    database,
    `SHOW CREATE TABLE ${escapedDb}.${escapedTable} FORMAT TSVRaw`,
    auth,
  )

  // Strip database prefix from CREATE TABLE statement to make it portable
  // e.g., "CREATE TABLE testdb.test_user" → "CREATE TABLE test_user"
  // e.g., "CREATE TABLE `testdb`.`test_user`" → "CREATE TABLE `test_user`"
  // This allows the backup to be restored to any target database
  const createStmt = result.trim()
  // Escape regex metacharacters in database name for safe interpolation
  const escapedDatabase = database.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Match both quoted and unquoted database names: db.table or `db`.table or `db`.`table`
  const dbPrefixPattern = new RegExp(
    `(CREATE TABLE\\s+)\`?${escapedDatabase}\`?\\.`,
    'i',
  )
  return createStmt.replace(dbPrefixPattern, '$1')
}

// Engines that keep their rows in this database. The others read them from
// somewhere else, so writing them on a restore would store them twice.
const STORES_ROWS =
  /MergeTree$|Log$|^(?:Memory|Join|EmbeddedRocksDB|KeeperMap|File)$/

/**
 * ClickHouse writes the database's own name into views and dictionaries. Leave
 * it out, so the backup can be restored under another name. That includes the
 * dictionary in `dictGet('shop.d', ...)`: ClickHouse adds the new name there.
 */
export function withoutDatabaseName(
  statement: string,
  database: string,
): string {
  const name = database.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return statement.replace(
    new RegExp(
      `'(?:[^'\\\\]|\\\\.|'')*'|(?<![\\w\`.])(?:${name}|\`${name}\`)\\.(?=[\\w\`])`,
      'gs',
    ),
    (match, offset: number) => {
      if (!match.startsWith("'")) return ''
      const isDictionary = /\bdict\w*\(\s*$/i.test(statement.slice(0, offset))
      return isDictionary && match.startsWith(`'${database}.`)
        ? `'${match.slice(database.length + 2)}`
        : match
    },
  )
}

/** The first line of every ClickHouse backup. A restore looks for it. */
export const BACKUP_HEADER = '-- ClickHouse backup generated by SpinDB'

type Definition = { name: string; create_table_query: string }

/**
 * What a statement from `create_table_query` refers to in its own database.
 * ClickHouse writes the database name before every table there, also inside
 * `dictGet('shop.d', ...)`, which tells a table from a column or an alias with
 * the same name.
 */
export function referencedNames(
  statement: string,
  database: string,
): Set<string> {
  const unquote = (name: string) =>
    name.startsWith('`')
      ? name
          .slice(1, -1)
          .replace(/\\(.)|``/gs, (_, char?: string) => char ?? '`')
      : name
  const names = new Set<string>()
  const tokens = statement.matchAll(
    /'((?:[^'\\]|\\.|'')*)'|(?<![\w`.])(`(?:[^`\\]|\\.|``)*`|\w+)(?:\.(`(?:[^`\\]|\\.|``)*`|\w+))?/gs,
  )
  for (const token of tokens) {
    const [, literal, first, second] = token
    if (literal !== undefined) {
      // Any other text can look like a name without being one.
      const before = statement.slice(0, token.index)
      if (
        !literal.startsWith(`${database}.`) ||
        !/\b(?:dict|joinGet)\w*\(\s*$/i.test(before)
      ) {
        continue
      }
      names.add(literal.slice(database.length + 1))
    } else if (second && unquote(first) === database) {
      names.add(unquote(second))
    }
  }
  return names
}

/** Put each definition after the ones it reads. The rest keep their order. */
export function orderByDependency<T extends Definition>(
  definitions: T[],
  database: string,
): T[] {
  const byName = new Map(definitions.map((item) => [item.name, item]))
  const ordered = new Set<T>()
  const visited = new Set<T>()

  function visit(item: T): void {
    if (visited.has(item)) return
    visited.add(item)
    for (const name of referencedNames(item.create_table_query, database)) {
      const needed = byName.get(name)
      if (needed) visit(needed)
    }
    ordered.add(item)
  }

  for (const item of definitions) visit(item)
  return [...ordered]
}

/**
 * A database as SQL (DDL + INSERT statements). `query` runs one statement in
 * `database`, on a local or a remote server. Views and dictionaries come after
 * the tables and rows they read. Anything that cannot be read is an error: a
 * dump that is missing data must not look like a good one.
 */
export async function dumpDatabaseAsSql(
  query: (sql: string) => Promise<string>,
  database: string,
): Promise<{ sql: string; tableCount: number }> {
  validateClickHouseIdentifier(database, 'database')

  const found = (
    await query(
      `SELECT name, engine, create_table_query, toString(uuid) AS uuid
       FROM system.tables
       WHERE database = '${database.replace(/'/g, "''")}' AND NOT is_temporary
       ORDER BY metadata_modification_time, name FORMAT JSONEachRow`,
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
          uuid: string
        },
    )
  // A materialized view without a TO table keeps its rows in a hidden
  // `.inner` table, which is created along with the view.
  const isInner = (name: string) => name.startsWith('.inner')
  const innerTables = new Set(
    found.map(({ name }) => name).filter((name) => isInner(name)),
  )
  const tables = found
    .filter(({ name }) => !isInner(name))
    .map((table) => ({
      ...table,
      statement: withoutDatabaseName(table.create_table_query, database),
    }))
  logDebug(`Found ${tables.length} tables to backup`)

  // A Buffer table holds its newest rows in memory. Write them to the table it
  // belongs to, which is where the backup reads them.
  for (const { name, engine } of tables) {
    if (engine === 'Buffer') {
      await query(`OPTIMIZE TABLE ${escapeClickHouseIdentifier(name)}`)
    }
  }

  async function rowsOf(table: string): Promise<string> {
    const name = escapeClickHouseIdentifier(table)
    const rows = await query(`SELECT * FROM ${name} FORMAT SQLInsert`)
    // Naming the table with a setting fails for a read-only user. A line break
    // in a value is escaped, so only a statement starts a line. A user's own
    // settings can change the name, the verb and whether columns are listed.
    return rows.replace(
      /^(?:INSERT|REPLACE) INTO (?:`(?:[^`\\]|\\.)*`|\S+) (?=\(|VALUES )/gm,
      () => `INSERT INTO ${name} `,
    )
  }

  const lines: string[] = [
    BACKUP_HEADER,
    `-- Date: ${new Date().toISOString()}`,
    `-- Database: ${database}`,
    '',
  ]
  // Views come last, so none copies rows while they load. A dictionary comes
  // after the tables, unless a column default reads it.
  const isView = (engine: string) => engine.endsWith('View')
  const isDictionary = (engine: string) => engine === 'Dictionary'
  for (const table of [
    ...orderByDependency(
      [
        ...tables.filter(
          ({ engine }) => !isView(engine) && !isDictionary(engine),
        ),
        ...tables.filter(({ engine }) => isDictionary(engine)),
      ],
      database,
    ),
    ...orderByDependency(
      tables.filter(({ engine }) => isView(engine)),
      database,
    ),
  ]) {
    lines.push(`-- Table: ${table.name}`, '', `${table.statement};`, '')
    const keepsOwnRows =
      table.engine === 'MaterializedView' &&
      (innerTables.has(`.inner_id.${table.uuid}`) ||
        innerTables.has(`.inner.${table.name}`))
    if (STORES_ROWS.test(table.engine) || keepsOwnRows) {
      const rows = (await rowsOf(table.name)).trim()
      if (rows && rows !== ';') lines.push(rows, '')
    }
  }

  return { sql: lines.join('\n'), tableCount: tables.length }
}

async function createSqlBackup(
  container: ContainerConfig,
  outputPath: string,
  database: string,
): Promise<BackupResult> {
  const { port, version } = container
  const clickhousePath = await requireClickHousePath(version)
  const auth = await loadLocalClickHouseAuth(container)
  const { sql } = await dumpDatabaseAsSql(
    (statement) =>
      execClickHouseQuery(clickhousePath, port, database, statement, auth),
    database,
  )

  // Ensure output directory exists
  const outputDir = dirname(outputPath)
  if (!existsSync(outputDir)) {
    await mkdir(outputDir, { recursive: true })
  }

  await writeFile(outputPath, sql, 'utf-8')

  const stats = await stat(outputPath)

  return {
    path: outputPath,
    format: 'sql',
    size: stats.size,
  }
}

/**
 * Create a native format backup (faster, more compact)
 *
 * TODO: Enable native backup format when restore support is implemented.
 * Native format is ~10x faster and more compact than SQL, but requires
 * parsing the binary format for restore. SQL format is currently preferred
 * for portability and ease of restore via clickhouse client --multiquery.
 *
 * ARCHITECTURAL NOTE: The current implementation mixes text markers
 * (-- TABLE:, -- CREATE:, -- DATA:) with binary Native format data in
 * the same stream. Before enabling this feature, refactor to use a
 * structured container format for deterministic parsing during restore:
 * - Tar archive with separate files per table (schema.sql + data.native)
 * - Or length-prefixed binary sections
 * - Or separate metadata JSON file alongside pure binary data
 *
 * To enable: export this function, add 'native' to BACKUP_FORMATS in
 * config/backup-formats.ts, and implement native restore in restore.ts.
 *
 * @internal Kept for future native backup support
 */
async function _createNativeBackup(
  container: ContainerConfig,
  outputPath: string,
  database: string,
): Promise<BackupResult> {
  const { port, version } = container

  const clickhousePath = await requireClickHousePath(version)
  const auth = await loadLocalClickHouseAuth(container)

  // Ensure output directory exists
  const outputDir = dirname(outputPath)
  if (!existsSync(outputDir)) {
    await mkdir(outputDir, { recursive: true })
  }

  // Get list of tables
  const tables = await getTables(clickhousePath, port, database, auth)
  logDebug(`Found ${tables.length} tables to backup`)

  // Create a combined backup with all tables
  const fileStream = createWriteStream(outputPath)

  // Write header
  const header = `-- ClickHouse native backup\n-- Database: ${database}\n-- Date: ${new Date().toISOString()}\n\n`
  fileStream.write(header)

  for (const table of tables) {
    // Write table marker
    fileStream.write(`\n-- TABLE: ${table}\n`)

    // Get CREATE TABLE
    try {
      const createStmt = await getCreateTableStatement(
        clickhousePath,
        port,
        database,
        table,
        auth,
      )
      fileStream.write(`-- CREATE:\n${createStmt};\n`)
    } catch (error) {
      logWarning(`Could not get CREATE TABLE for ${table}: ${error}`)
      continue
    }

    // Export data in Native format (binary, fast)
    fileStream.write(`-- DATA (Native format):\n`)

    // Validate and escape identifiers for SQL injection protection
    validateClickHouseIdentifier(table, 'table')
    const escapedDb = escapeClickHouseIdentifier(database)
    const escapedTable = escapeClickHouseIdentifier(table)

    await new Promise<void>((resolve, reject) => {
      const args = [
        'client',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--database',
        database,
        '--query',
        `SELECT * FROM ${escapedDb}.${escapedTable} FORMAT Native`,
      ]

      const proc = spawn(clickhousePath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildClickHouseEnv(auth),
      })

      let stderr = ''

      proc.stdout.pipe(fileStream, { end: false })

      proc.stderr.on('data', (data: Buffer) => {
        stderr += data.toString()
      })

      proc.on('error', reject)

      proc.on('close', (code) => {
        if (code === 0 || code === null) {
          resolve()
        } else {
          reject(
            new Error(stderr || `clickhouse client exited with code ${code}`),
          )
        }
      })
    })

    fileStream.write('\n-- END TABLE\n')
  }

  // Close file
  await new Promise<void>((resolve, reject) => {
    fileStream.end((err: Error | null) => {
      if (err) reject(err)
      else resolve()
    })
  })

  const stats = await stat(outputPath)

  return {
    path: outputPath,
    format: 'native',
    size: stats.size,
  }
}

/**
 * Create a backup
 *
 * Currently only supports SQL format (DDL + INSERT statements).
 * Native format support is planned but not yet implemented for restore.
 * See _createNativeBackup for the future native implementation.
 *
 * @param container - Container configuration
 * @param outputPath - Path to write backup file
 * @param options - Backup options (BackupOptions type)
 * @param options.format - Reserved for future use. Currently ignored; all backups
 *   use SQL format. When native format support is added, 'dump' will use
 *   _createNativeBackup for faster, more compact backups.
 */
export async function createBackup(
  container: ContainerConfig,
  outputPath: string,
  options: BackupOptions,
): Promise<BackupResult> {
  const database = options.database || container.database || 'default'

  // Log when a non-SQL format is requested but not yet supported
  if (options.format && options.format !== 'sql') {
    logDebug(
      `ClickHouse backup: format '${options.format}' requested but not yet supported. ` +
        `Using SQL format instead. See _createNativeBackup for future native support.`,
    )
  }

  // Currently only SQL format is supported
  // Native format (_createNativeBackup) will be enabled when restore support is added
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
  return createSqlBackup(container, outputPath, container.database || 'default')
}
