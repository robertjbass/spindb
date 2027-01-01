export type RemoteOrigin = 'external' | 'layerbase-cloud'

export type RemoteConnectionConfig = {
  host: string // e.g., 'ep-cool-123.us-east-2.aws.neon.tech'
  connectionString: string // Redacted (password replaced with ***)
  ssl?: boolean // Default true for non-localhost
  provider?: string // Auto-detected: 'neon', 'supabase', 'planetscale', etc.
  providerId?: string // Provider's identifier (e.g., cloud database UUID)
  origin?: RemoteOrigin // Distinguishes generic external links from Layerbase Cloud links
}

export type ContainerConfig = {
  name: string
  engine: Engine
  version: string
  port: number
  database: string
  databases?: string[]
  created: string
  status: 'created' | 'running' | 'stopped' | 'linked'
  clonedFrom?: string
  // Branching (`spindb branch`): the immediate source container this was
  // branched from. Distinct from `clonedFrom` (a full copy via `spindb clone`):
  // a branch is created with a copy-on-write reflink where the filesystem
  // supports it, and participates in the branch lineage tree.
  branchParent?: string
  // ISO timestamp of when this branch was created.
  branchedAt?: string
  // Git branch this DB branch is bound to, when managed by the git-hook
  // framework (`spindb branch init`). Unset for manually-created branches.
  gitBranch?: string
  // Path to the engine binary (for system-installed engines like MySQL, MongoDB, Redis)
  binaryPath?: string
  // FerretDB-specific: version of the postgresql-documentdb backend (e.g., "17-0.107.0")
  backendVersion?: string
  // FerretDB-specific: internal PostgreSQL backend port (e.g., 54320)
  backendPort?: number
  // Bind address for the database server (default: '127.0.0.1')
  // Set via `spindb start --bind <address>`. Persisted across restarts.
  bindAddress?: string
  // Authentication mode for engines that support it.
  // MongoDB: when true, passes --auth to mongod (requires credentials to connect)
  // FerretDB v2: when true, omits --no-auth (enables SCRAM authentication);
  //              when false/undefined, passes --no-auth (disables SCRAM)
  // Set via `spindb start --auth` or `spindb start --no-auth`. Persisted across restarts.
  authEnabled?: boolean
  // Soft memory budget (MB) for the engine's fixed structures. Each engine
  // translates it into its own server args (see core/memory-budget.ts): MySQL
  // turns off performance_schema + shrinks the buffer pool; MariaDB trims its
  // caches; libSQL caps SQLite's heap (engines/libsql/sqld-args.ts); others run
  // at defaults. Set via `spindb create --memory-budget-mb`,
  // persisted so it re-applies on every start. Unset = engine defaults.
  memoryBudgetMb?: number
  // MySQL and MariaDB branches and clones only: a server id of their own, so a
  // copy never shares its source's. MariaDB gets it on every start; MySQL keeps
  // it in mysqld-auto.cnf. Unset = the engine default.
  serverId?: number
  // Remote database linking (external databases not managed by SpinDB)
  remote?: RemoteConnectionConfig
}

/**
 * Check if a container is a linked remote database
 */
export function isRemoteContainer(config: ContainerConfig): boolean {
  return config.remote !== undefined
}

/**
 * Supported database engine names
 * Extendable for future engines (sqlite, etc.)
 */
export enum Engine {
  PostgreSQL = 'postgresql',
  MySQL = 'mysql',
  MariaDB = 'mariadb',
  SQLite = 'sqlite',
  DuckDB = 'duckdb',
  MongoDB = 'mongodb',
  FerretDB = 'ferretdb',
  DocumentDB = 'documentdb',
  Redis = 'redis',
  Valkey = 'valkey',
  ClickHouse = 'clickhouse',
  Qdrant = 'qdrant',
  Meilisearch = 'meilisearch',
  CouchDB = 'couchdb',
  CockroachDB = 'cockroachdb',
  SurrealDB = 'surrealdb',
  QuestDB = 'questdb',
  TypeDB = 'typedb',
  InfluxDB = 'influxdb',
  Weaviate = 'weaviate',
  TigerBeetle = 'tigerbeetle',
  LibSQL = 'libsql',
}

// Icon display mode for engine icons in CLI output
export type IconMode = 'ascii' | 'nerd' | 'emoji'

// Supported operating systems (matches Node.js process.platform)
export enum Platform {
  Darwin = 'darwin',
  Linux = 'linux',
  Win32 = 'win32',
}

// Supported CPU architectures (matches Node.js process.arch)
export enum Arch {
  ARM64 = 'arm64',
  X64 = 'x64',
}

/**
 * Array of all supported engine values (type-safe, exhaustive)
 * When adding a new Engine enum value, TypeScript will error here until you add it
 */
export const ALL_ENGINES = [
  Engine.PostgreSQL,
  Engine.MySQL,
  Engine.MariaDB,
  Engine.SQLite,
  Engine.DuckDB,
  Engine.MongoDB,
  Engine.FerretDB,
  Engine.DocumentDB,
  Engine.Redis,
  Engine.Valkey,
  Engine.ClickHouse,
  Engine.Qdrant,
  Engine.Meilisearch,
  Engine.CouchDB,
  Engine.CockroachDB,
  Engine.SurrealDB,
  Engine.QuestDB,
  Engine.TypeDB,
  Engine.InfluxDB,
  Engine.Weaviate,
  Engine.TigerBeetle,
  Engine.LibSQL,
] as const

// File-based engines (no server process, data stored in user project directories)
export const FILE_BASED_ENGINES = new Set([Engine.SQLite, Engine.DuckDB])

/**
 * Check if an engine is file-based (SQLite, DuckDB)
 * File-based engines have no server process and store data in user project directories.
 */
export function isFileBasedEngine(engine: Engine): boolean {
  return FILE_BASED_ENGINES.has(engine)
}

// Engines whose RESTORE command itself creates the target database, so the
// generic restore flow must NOT pre-create it. TypeDB's `database import` is
// create-and-import (not import-into-existing): if the database already exists
// the import fails ("Database already exists. Error creating imported database").
// For these engines, restore still DROPs any existing database first, then the
// engine's own restore creates it fresh.
export const RESTORE_CREATES_DATABASE_ENGINES = new Set([Engine.TypeDB])

/**
 * Check if an engine's restore creates the target database itself (so the CLI
 * must skip its own createDatabase step). See RESTORE_CREATES_DATABASE_ENGINES.
 */
export function restoreCreatesDatabase(engine: Engine): boolean {
  return RESTORE_CREATES_DATABASE_ENGINES.has(engine)
}

/**
 * Engines whose backup holds the whole instance. A restore replaces all of it,
 * running or stopped, so there is no database to drop or create first.
 */
export const WHOLE_INSTANCE_RESTORE_ENGINES = new Set<Engine>([
  Engine.Qdrant,
  Engine.Meilisearch,
  Engine.Weaviate,
  Engine.TigerBeetle,
])

/**
 * Type helper for exhaustive switch statements
 * Use in the default case to ensure all enum values are handled
 *
 * @example
 * switch (engine) {
 *   case Engine.PostgreSQL: return 5432
 *   // ... other cases
 *   default:
 *     assertExhaustive(engine, `Unknown engine: ${engine}`)
 * }
 */
export function assertExhaustive(x: never, message?: string): never {
  throw new Error(message ?? `Unhandled case: ${x}`)
}

export const ALL_PLATFORMS = Object.values(Platform) as Platform[]

export const ALL_ARCHS = Object.values(Arch) as Arch[]

export function isValidPlatform(value: string): value is Platform {
  return ALL_PLATFORMS.includes(value as Platform)
}

export function isValidArch(value: string): value is Arch {
  return ALL_ARCHS.includes(value as Arch)
}

// Compile-time validation that ALL_ENGINES contains all Engine enum values
type _AssertAllEngines = typeof ALL_ENGINES extends readonly Engine[]
  ? (typeof ALL_ENGINES)[number] extends Engine
    ? Engine extends (typeof ALL_ENGINES)[number]
      ? true
      : ['Error: ALL_ENGINES is missing some Engine values']
    : never
  : never
const _exhaustiveEnginesCheck: _AssertAllEngines = true

// Compile-time validation that ALL_PLATFORMS contains all Platform enum values
type _AssertAllPlatforms = typeof ALL_PLATFORMS extends Platform[]
  ? (typeof ALL_PLATFORMS)[number] extends Platform
    ? Platform extends (typeof ALL_PLATFORMS)[number]
      ? true
      : ['Error: ALL_PLATFORMS is missing some Platform values']
    : never
  : never
const _exhaustivePlatformsCheck: _AssertAllPlatforms = true

// Compile-time validation that ALL_ARCHS contains all Arch enum values
type _AssertAllArchs = typeof ALL_ARCHS extends Arch[]
  ? (typeof ALL_ARCHS)[number] extends Arch
    ? Arch extends (typeof ALL_ARCHS)[number]
      ? true
      : ['Error: ALL_ARCHS is missing some Arch values']
    : never
  : never
const _exhaustiveArchsCheck: _AssertAllArchs = true

export type ProgressCallback = (progress: {
  stage: string
  message: string
}) => void

export type InstalledBinary = {
  engine: Engine
  version: string
  platform: Platform
  arch: Arch
}

export type PortResult = {
  port: number
  isDefault: boolean
}

export type ProcessResult = {
  stdout: string
  stderr: string
  code?: number
}

export type StatusResult = {
  running: boolean
  message: string
}

export type BackupFormat = {
  format: string
  description: string
  restoreCommand: string
}

/**
 * What a restore tool reported about the objects it could not create.
 *
 * `pg_restore` keeps going after a failed object by default: a missing
 * extension, a role the dump references that the target does not have, a
 * column default calling a function that was never created. It prints one
 * `pg_restore: error:` line per failure, a final
 * `pg_restore: warning: errors ignored on restore: N` summary, and exits
 * non-zero - while having restored everything it COULD. A restore that lost 19
 * tables and one that lost nothing look the same from the exit code alone,
 * which is why this is parsed and surfaced rather than inferred.
 */
export type PgRestoreDiagnostics = {
  /** Unique error lines, in the order they appeared, capped. */
  restoreErrors: string[]
  /** Every error line that matched, duplicates included, before the cap. */
  restoreErrorCount: number
  /** Unique warning lines (never the ignored-errors summary), capped. */
  restoreWarnings: string[]
  /** Every warning line that matched, duplicates included, before the cap. */
  restoreWarningCount: number
  /** N from `pg_restore: warning: errors ignored on restore: N`, or null. */
  restoreIgnoredErrors: number | null
  /** True when the cap dropped lines from either array. */
  truncated: boolean
}

export type RestoreResult = {
  format: string
  stdout?: string
  stderr?: string
  code?: number
  /** Object-level errors parsed out of the restore tool's stderr. */
  diagnostics?: PgRestoreDiagnostics
  /**
   * The restore moved SOME data and then hit errors. Set by engines that
   * restore piecewise (InfluxDB table by table, libSQL statement by statement) so a partial result is
   * reported as such instead of being classified as an unexplained failure and
   * rolled back.
   */
  partial?: boolean
  /** Where a Redis or Valkey RDB restore kept the data file it replaced. */
  previousDataPath?: string
  /** What was rewritten in a dump file from another engine, and a summary. */
  conversion?: { rewrites: Record<string, number>; summary: string }
}

// Engine-specific backup format types
export type PostgreSQLFormat = 'sql' | 'custom'
export type MySQLFormat = 'sql' | 'compressed'
export type MariaDBFormat = 'sql' | 'compressed'
export type SQLiteFormat = 'sql' | 'binary'
export type DuckDBFormat = 'sql' | 'binary'
export type MongoDBFormat = 'bson' | 'archive' | 'archive-plain'
export type RedisFormat = 'text' | 'rdb'
export type ValkeyFormat = 'text' | 'rdb'
export type ClickHouseFormat = 'sql'
export type QdrantFormat = 'snapshot'
export type MeilisearchFormat = 'snapshot'
export type FerretDBFormat = 'bson' | 'archive' | 'archive-plain'
export type CouchDBFormat = 'json'
export type CockroachDBFormat = 'sql'
export type SurrealDBFormat = 'surql'
export type QuestDBFormat = 'sql'
export type TypeDBFormat = 'typeql'
export type InfluxDBFormat = 'sql'
export type WeaviateFormat = 'snapshot'
export type TigerBeetleFormat = 'binary'
export type LibSQLFormat = 'sql' | 'binary'

// Query command types
export type QueryResultRow = Record<string, unknown>

export type QueryResult = {
  columns: string[]
  rows: QueryResultRow[]
  rowCount: number
  executionTimeMs?: number
  commandTag?: string
}

export type QueryOptions = {
  // Request structured engine output instead of human-readable text. Set by
  // the CLI's `--json` flag. Today only TypeDB acts on it (HTTP conceptRows
  // vs console text); other engines ignore it.
  structured?: boolean
  database?: string
  namespace?: string // For SurrealDB namespace override
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' // For REST API engines
  body?: Record<string, unknown> // For REST API engines
  host?: string // For remote containers (overrides 127.0.0.1)
  password?: string // For remote containers
  username?: string // For remote containers
  ssl?: boolean // For remote containers
  scheme?: string // For remote containers (preserves original URI scheme, e.g. 'mongodb+srv')
}

// User management types
export type CreateUserOptions = {
  username: string
  password: string
  database?: string
}

export type UserCredentials = {
  username: string
  password: string
  connectionString: string
  engine: Engine
  container: string
  database?: string
  // Explicit auth database for engines where the auth user does not live in the
  // target database (MongoDB). When a caller provisions the user elsewhere - e.g.
  // a cloud that creates the root user in `admin` (MONGO_INITDB_ROOT) - it sets
  // this to tell backup/restore which database to authenticate against. When
  // unset, mongo backup/restore fall back to <database> then `admin`.
  authSource?: string
  apiKey?: string // Meilisearch, Qdrant, LibSQL (JWT token)
}

// Pull command types
export type PullOptions = {
  database?: string // Target database (defaults to container.database)
  fromUrl: string // Remote connection string
  asDatabase?: string // Clone mode: create new database with this name
  noBackup?: boolean // Skip backup (requires force)
  postScript?: string // Path to post-pull script
  excludeTables?: string[] // Skip these tables/collections entirely (schema + data)
  excludeTableData?: string[] // Keep schema but skip rows (PostgreSQL only)
  jobs?: number // Parallel dump/restore workers (PostgreSQL only, 1-8)
  dryRun?: boolean
  force?: boolean
  json?: boolean
}

// Options for dumping a remote database (spindb pull / remote backup)
export type RemoteDumpOptions = {
  excludeTables?: string[] // Skip these tables/collections entirely (schema + data)
  excludeTableData?: string[] // Keep schema but skip rows (PostgreSQL only)
  jobs?: number // Parallel dump workers; >1 switches pg_dump to directory format (-Fd)
  // Version of the container the dump is headed for. Engines that keep several
  // versions of a client tool installed use it to pick the one that matches
  // the target instead of whichever path happens to be registered globally.
  targetVersion?: string
}

export type PullResult = {
  success: boolean
  mode: 'replace' | 'clone'
  container: string // Container name
  port: number // Container port
  database: string // Target database that received remote data
  databaseUrl: string // Connection URL for target database
  backupDatabase?: string // Backup database (replace mode only)
  backupUrl?: string // Connection URL for backup database (replace mode only)
  source: string // Redacted remote URL
  excludedTables?: string[] // Tables/collections excluded entirely from the pull
  excludedTableData?: string[] // Tables whose rows were excluded (schema kept)
  warnings?: string[] // What the pull could not copy, or copied switched off
  message: string
}

// Union of all backup formats
export type BackupFormatType =
  | PostgreSQLFormat
  | MySQLFormat
  | MariaDBFormat
  | SQLiteFormat
  | DuckDBFormat
  | MongoDBFormat
  | FerretDBFormat
  | RedisFormat
  | ValkeyFormat
  | ClickHouseFormat
  | QdrantFormat
  | MeilisearchFormat
  | CouchDBFormat
  | CockroachDBFormat
  | SurrealDBFormat
  | QuestDBFormat
  | TypeDBFormat
  | InfluxDBFormat
  | WeaviateFormat
  | TigerBeetleFormat
  | LibSQLFormat

// Mapping from Engine to its corresponding backup format type
type EngineFormatMap = {
  [Engine.PostgreSQL]: PostgreSQLFormat
  [Engine.MySQL]: MySQLFormat
  [Engine.MariaDB]: MariaDBFormat
  [Engine.SQLite]: SQLiteFormat
  [Engine.DuckDB]: DuckDBFormat
  [Engine.MongoDB]: MongoDBFormat
  [Engine.FerretDB]: FerretDBFormat
  [Engine.DocumentDB]: MongoDBFormat
  [Engine.Redis]: RedisFormat
  [Engine.Valkey]: ValkeyFormat
  [Engine.ClickHouse]: ClickHouseFormat
  [Engine.Qdrant]: QdrantFormat
  [Engine.Meilisearch]: MeilisearchFormat
  [Engine.CouchDB]: CouchDBFormat
  [Engine.CockroachDB]: CockroachDBFormat
  [Engine.SurrealDB]: SurrealDBFormat
  [Engine.QuestDB]: QuestDBFormat
  [Engine.TypeDB]: TypeDBFormat
  [Engine.InfluxDB]: InfluxDBFormat
  [Engine.Weaviate]: WeaviateFormat
  [Engine.TigerBeetle]: TigerBeetleFormat
  [Engine.LibSQL]: LibSQLFormat
}

// Helper type to get format type for a specific engine
export type FormatForEngine<E extends Engine> = EngineFormatMap[E]

export type BackupOptions = {
  database: string
  format?: BackupFormatType
}

export type BackupResult = {
  path: string
  format: string
  size: number
}

/**
 * What a remote dump actually ran against, for engines that have to choose.
 *
 * The dump tool follows the SOURCE server, so on a family with more than one
 * client (MySQL and MariaDB share a wire protocol and a URL scheme) the tool
 * that ran is not implied by the container being restored into. Reported to
 * the user and carried into `--json` so a conversion is never silent.
 */
export type RemoteDumpSourceInfo = {
  flavor: string // e.g. 'mysql', 'mariadb', 'unknown'
  serverVersion?: string // What the source server announced
  dumpTool: string // e.g. 'mysqldump', 'mariadb-dump'
  dumpToolVersion?: string // Installed version the tool was taken from
  rewrites?: Record<string, number> // Per-rule counts of dump statements rewritten
}

export type DumpResult = {
  filePath: string
  stdout?: string
  stderr?: string
  code?: number
  warnings?: string[]
  remoteSource?: RemoteDumpSourceInfo
}

export type EngineInfo = {
  name: string
  displayName: string
  defaultPort: number
  supportedVersions: string[]
}

/**
 * CLI tools structure (matches hostdb databases.json)
 * Used to align SpinDB with hostdb's standardized engine metadata
 */
export type EngineCliTools = {
  server: string // e.g., 'redis-server', 'mongod', 'postgres'
  client: string // e.g., 'redis-cli', 'mongosh', 'psql'
  utilities: string[] // e.g., ['mongodump', 'mongorestore', 'pg_dump']
  enhanced?: string[] // e.g., ['iredis', 'pgcli', 'mycli']
}

/**
 * Connection configuration (matches hostdb databases.json)
 * Defines how to connect to each database engine
 */
export type EngineConnection = {
  runtime: 'server' | 'embedded' // server = process-based, embedded = file-based (SQLite)
  defaultPort: number | null // null for embedded databases
  scheme: string // e.g., 'postgresql', 'mysql', 'mongodb', 'redis'
  defaultDatabase: string // e.g., 'postgres', '', '0' (for Redis)
  defaultUser: string // e.g., 'postgres', 'root', ''
  queryLanguage: string // e.g., 'sql', 'javascript', 'redis'
}

// Binary tool types for all supported engines
export type BinaryTool =
  // PostgreSQL tools (server)
  | 'postgres'
  | 'pg_ctl'
  | 'initdb'
  // PostgreSQL tools (client)
  | 'psql'
  | 'pg_dump'
  | 'pg_restore'
  | 'pg_basebackup'
  // MySQL tools
  | 'mysql'
  | 'mysqldump'
  | 'mysqlpump'
  | 'mysqld'
  | 'mysqladmin'
  // MariaDB tools (native names only - no mysql-named binaries to avoid conflicts)
  | 'mariadb'
  | 'mariadb-dump'
  | 'mariadbd'
  | 'mariadb-admin'
  // SQLite tools
  | 'sqlite3'
  | 'sqldiff'
  | 'sqlite3_analyzer'
  | 'sqlite3_rsync'
  // DuckDB tools
  | 'duckdb'
  // MongoDB tools
  | 'mongod'
  | 'mongosh'
  | 'mongodump'
  | 'mongorestore'
  // Redis tools
  | 'redis-server'
  | 'redis-cli'
  // Valkey tools
  | 'valkey-server'
  | 'valkey-cli'
  // ClickHouse tools
  | 'clickhouse'
  // Qdrant tools
  | 'qdrant'
  // Meilisearch tools
  | 'meilisearch'
  // FerretDB tools
  | 'ferretdb'
  | 'documentdb_gateway'
  // CouchDB tools
  | 'couchdb'
  // CockroachDB tools
  | 'cockroach'
  // SurrealDB tools
  | 'surreal'
  // QuestDB tools
  | 'questdb'
  // TypeDB tools
  | 'typedb'
  | 'typedb_console_bin'
  // InfluxDB tools
  | 'influxdb3'
  // Weaviate tools
  | 'weaviate'
  // TigerBeetle tools
  | 'tigerbeetle'
  // LibSQL tools
  | 'sqld'
  // Web panels
  | 'pgweb'
  // TUI tools
  | 'dblab'
  // Enhanced shells (optional)
  | 'pgcli'
  | 'mycli'
  | 'litecli'
  | 'iredis'
  | 'usql'

// Source of a binary - bundled (downloaded by spindb) or system (found on PATH)
export type BinarySource = 'bundled' | 'system' | 'custom'

// Configuration for a single binary tool
export type BinaryConfig = {
  tool: BinaryTool
  path: string
  source: BinarySource
  version?: string
}

// User preferences for CLI display and behavior
export type SpinDBPreferences = {
  // Icon display mode (undefined = show first-time setup)
  iconMode?: IconMode
}

// Global spindb configuration stored in ~/.spindb/config.json
export type SpinDBConfig = {
  // Binary paths for all engine tools (server and client)
  binaries: {
    // PostgreSQL server tools
    postgres?: BinaryConfig
    pg_ctl?: BinaryConfig
    initdb?: BinaryConfig
    // PostgreSQL client tools
    psql?: BinaryConfig
    pg_dump?: BinaryConfig
    pg_restore?: BinaryConfig
    pg_basebackup?: BinaryConfig
    // MySQL server tools
    mysqld?: BinaryConfig
    mysqladmin?: BinaryConfig
    // MySQL client tools
    mysql?: BinaryConfig
    mysqldump?: BinaryConfig
    mysqlpump?: BinaryConfig
    // MariaDB server tools (native names only - no mysql-named binaries to avoid conflicts)
    mariadbd?: BinaryConfig
    'mariadb-admin'?: BinaryConfig
    // MariaDB client tools
    mariadb?: BinaryConfig
    'mariadb-dump'?: BinaryConfig
    // SQLite tools
    sqlite3?: BinaryConfig
    sqldiff?: BinaryConfig
    sqlite3_analyzer?: BinaryConfig
    sqlite3_rsync?: BinaryConfig
    // DuckDB tools
    duckdb?: BinaryConfig
    // MongoDB server tools
    mongod?: BinaryConfig
    // MongoDB client tools
    mongosh?: BinaryConfig
    mongodump?: BinaryConfig
    mongorestore?: BinaryConfig
    // Redis server tools
    'redis-server'?: BinaryConfig
    // Redis client tools
    'redis-cli'?: BinaryConfig
    // Valkey server tools
    'valkey-server'?: BinaryConfig
    // Valkey client tools
    'valkey-cli'?: BinaryConfig
    // ClickHouse tools
    clickhouse?: BinaryConfig
    // Qdrant tools
    qdrant?: BinaryConfig
    // Meilisearch tools
    meilisearch?: BinaryConfig
    // FerretDB tools
    ferretdb?: BinaryConfig
    documentdb_gateway?: BinaryConfig
    // CouchDB tools
    couchdb?: BinaryConfig
    // CockroachDB tools
    cockroach?: BinaryConfig
    // SurrealDB tools
    surreal?: BinaryConfig
    // QuestDB tools
    questdb?: BinaryConfig
    // TypeDB tools
    typedb?: BinaryConfig
    typedb_console_bin?: BinaryConfig
    // InfluxDB tools
    influxdb3?: BinaryConfig
    // Weaviate tools
    weaviate?: BinaryConfig
    // TigerBeetle tools
    tigerbeetle?: BinaryConfig
    // LibSQL tools
    sqld?: BinaryConfig
    // Web panels
    pgweb?: BinaryConfig
    // TUI tools
    dblab?: BinaryConfig
    // Enhanced shells (optional)
    pgcli?: BinaryConfig
    mycli?: BinaryConfig
    litecli?: BinaryConfig
    iredis?: BinaryConfig
    usql?: BinaryConfig
  }
  // Engine registries (for file-based databases like SQLite)
  registry?: EngineRegistries
  // Default settings
  defaults?: {
    engine?: Engine
    version?: string
    port?: number
  }
  // Last updated timestamp
  updatedAt?: string
  // Self-update tracking
  update?: {
    lastCheck?: string // ISO timestamp of last npm registry check
    latestVersion?: string // Latest version found from registry
    autoCheckEnabled?: boolean // Default true, user can disable
  }
  // User preferences (icon mode, etc.)
  preferences?: SpinDBPreferences
}

/**
 * SQLite registry entry - tracks external database files
 * Unlike PostgreSQL/MySQL, SQLite databases are stored in user project directories
 */
export type SQLiteRegistryEntry = {
  name: string // Container name (used in spindb commands)
  filePath: string // Absolute path to .sqlite file
  created: string // ISO timestamp
  lastVerified?: string // ISO timestamp of last existence check
  branchParent?: string // Source container when created via `spindb branch`
  branchedAt?: string // ISO timestamp of branch creation
  gitBranch?: string // Git branch this DB branch is bound to (git-hook framework)
}

/**
 * SQLite engine registry stored in config.json under registry.sqlite
 * Includes entries and folder ignore list for CWD scanning
 */
export type SQLiteEngineRegistry = {
  version: 1
  entries: SQLiteRegistryEntry[]
  ignoreFolders: Record<string, true> // O(1) lookup for ignored folders
}

/**
 * DuckDB registry entry - tracks external database files
 * Unlike PostgreSQL/MySQL, DuckDB databases are stored in user project directories
 */
export type DuckDBRegistryEntry = {
  name: string // Container name (used in spindb commands)
  filePath: string // Absolute path to .duckdb file
  version?: string // Exact selected binary version; absent on legacy/imported files
  created: string // ISO timestamp
  lastVerified?: string // ISO timestamp of last existence check
  branchParent?: string // Source container when created via `spindb branch`
  branchedAt?: string // ISO timestamp of branch creation
  gitBranch?: string // Git branch this DB branch is bound to (git-hook framework)
}

/**
 * DuckDB engine registry stored in config.json under registry.duckdb
 * Includes entries and folder ignore list for CWD scanning
 */
export type DuckDBEngineRegistry = {
  version: 1
  entries: DuckDBRegistryEntry[]
  ignoreFolders: Record<string, true> // O(1) lookup for ignored folders
}

/**
 * Engine registries stored in config.json
 * SQLite and DuckDB use this (file-based databases)
 */
export type EngineRegistries = {
  sqlite?: SQLiteEngineRegistry
  duckdb?: DuckDBEngineRegistry
}
