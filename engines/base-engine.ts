import { paths } from '../config/paths'
import type {
  ContainerConfig,
  ProgressCallback,
  BackupFormat,
  BackupOptions,
  BackupResult,
  RestoreResult,
  DumpResult,
  RemoteDumpOptions,
  StatusResult,
  QueryResult,
  QueryOptions,
  CreateUserOptions,
  UserCredentials,
} from '../types'
import { findSharedLink } from '../core/cow-copy'
import { UnsupportedOperationError } from '../core/error-handler'
import {
  type DatabasePresence,
  probeDatabasePresence,
} from '../core/database-presence'
import { stopPgweb } from '../core/pgweb-utils'
import type { ReleaseType } from 'hostdb'

export type CreateDatabaseAndListResult = {
  createError: Error | null
  databases: string[] | null
}

/**
 * Options for listDatabases. `signal` aborts the listing: engines that honor
 * it kill the client process and reject. Engines that do not honor it ignore
 * it, so callers must still bound the wait themselves.
 */
export type ListDatabasesOptions = {
  signal?: AbortSignal
}

/**
 * Base class for database engines
 * All engines (PostgreSQL, MySQL, SQLite) should extend this class
 */
export abstract class BaseEngine {
  abstract name: string
  abstract displayName: string
  abstract defaultPort: number
  abstract supportedVersions: string[]

  // Get the download URL for binaries
  abstract getBinaryUrl(version: string, platform: string, arch: string): string

  // Verify that the binaries are working correctly
  abstract verifyBinary(binPath: string): Promise<boolean>

  // Initialize a new data directory
  abstract initDataDir(
    containerName: string,
    version: string,
    options?: Record<string, unknown>,
  ): Promise<string>

  // Start the database server
  abstract start(
    container: ContainerConfig,
    onProgress?: ProgressCallback,
    options?: { disableScheduledJobs?: boolean },
  ): Promise<{ port: number; connectionString: string }>

  // Stop the database server
  abstract stop(container: ContainerConfig): Promise<void>

  // Get the status of the database server
  abstract status(container: ContainerConfig): Promise<StatusResult>

  // Detect the format of a backup file
  abstract detectBackupFormat(filePath: string): Promise<BackupFormat>

  /**
   * Throw if a backup of this format cannot be restored here. Called before a
   * restore removes anything.
   */
  assertCompatibleBackup(_format: BackupFormat): void {}

  // Restore a backup to the database
  async prepareRestore(_container: ContainerConfig): Promise<void> {}

  abstract restore(
    container: ContainerConfig,
    backupPath: string,
    options?: Record<string, unknown>,
  ): Promise<RestoreResult>

  // Get the connection string for a container
  abstract getConnectionString(
    container: ContainerConfig,
    database?: string,
  ): string

  /**
   * Get the path to the psql client if available
   * Default implementation throws; engines that can provide a bundled or
   * configured psql should override this method.
   */
  async getPsqlPath(): Promise<string> {
    throw new Error('psql not found')
  }

  /**
   * Get the path to the mysql client if available
   * Default implementation throws; engines that can provide a bundled or
   * configured mysql should override this method.
   */
  async getMysqlClientPath(): Promise<string> {
    throw new Error('mysql client not found')
  }

  /**
   * Get the path to the mariadb client if available
   * Default implementation throws; MariaDB engine overrides this method.
   */
  async getMariadbClientPath(): Promise<string> {
    throw new Error('mariadb client not found')
  }

  /**
   * Get the path to the mysqladmin client if available
   * Default implementation throws; engines that can provide a bundled or
   * configured mysqladmin should override this method.
   */
  async getMysqladminPath(): Promise<string> {
    throw new Error('mysqladmin not found')
  }

  /**
   * Get the path to the mongosh client if available
   * Default implementation throws; engines that can provide a bundled or
   * configured mongosh should override this method.
   */
  async getMongoshPath(): Promise<string> {
    throw new Error('mongosh not found')
  }

  /**
   * Get the path to the redis-cli client if available
   * Default implementation throws; engines that can provide a bundled or
   * configured redis-cli should override this method.
   */
  async getRedisCliPath(): Promise<string> {
    throw new Error('redis-cli not found')
  }

  /**
   * Get the path to the valkey-cli client if available
   * Default implementation throws; engines that can provide a bundled or
   * configured valkey-cli should override this method.
   */
  async getValkeyCliPath(): Promise<string> {
    throw new Error('valkey-cli not found')
  }

  /**
   * Get the path to the clickhouse client if available
   * Default implementation throws; engines that can provide a bundled or
   * configured clickhouse should override this method.
   */
  async getClickHouseClientPath(): Promise<string> {
    throw new Error('clickhouse client not found')
  }

  /**
   * Get the path to the cockroach binary if available
   * Default implementation throws; CockroachDB engine overrides this method.
   */
  async getCockroachPath(_version?: string): Promise<string> {
    throw new Error('cockroach not found')
  }

  /**
   * Get the path to the surreal binary if available
   * Default implementation throws; SurrealDB engine overrides this method.
   */
  async getSurrealPath(_version?: string): Promise<string> {
    throw new Error('surreal not found')
  }

  /**
   * Get the path to the typedb console binary if available
   * Default implementation throws; TypeDB engine overrides this method.
   */
  async getTypeDBConsolePath(_version?: string): Promise<string> {
    throw new Error('typedb_console_bin not found')
  }

  /**
   * Get the path to the influxdb3 binary if available
   * Default implementation throws; InfluxDB engine overrides this method.
   */
  async getInfluxDBPath(_version?: string): Promise<string> {
    throw new Error('influxdb3 not found')
  }

  /**
   * Get the path to the tigerbeetle binary if available
   * Default implementation throws; TigerBeetle engine overrides this method.
   */
  async getTigerBeetlePath(_version?: string): Promise<string> {
    throw new Error('tigerbeetle not found')
  }

  /**
   * Get the path to the sqlite3 client if available
   * Default implementation returns null; SQLite engine overrides this method.
   */
  async getSqlite3Path(_version?: string): Promise<string | null> {
    return null
  }

  /**
   * Get the path to the duckdb client if available
   * Default implementation returns null; DuckDB engine overrides this method.
   */
  async getDuckDBPath(_version?: string): Promise<string | null> {
    return null
  }

  // Open an interactive shell/CLI connection
  abstract connect(container: ContainerConfig, database?: string): Promise<void>

  // Create a new database within the container
  abstract createDatabase(
    container: ContainerConfig,
    database: string,
  ): Promise<void>

  /**
   * Optional: create a database and list the server's databases (same
   * filtering as listDatabases) in one client session. Engines whose client
   * launch dominates start implement it so start pays one launch for its
   * ensure and sync steps. A failed create is returned as `createError`, a
   * failed listing as `databases: null`; a failed session throws.
   */
  createDatabaseAndList?(
    container: ContainerConfig,
    database: string,
  ): Promise<CreateDatabaseAndListResult>

  // Drop a database within the container
  abstract dropDatabase(
    container: ContainerConfig,
    database: string,
  ): Promise<void>

  /** Remove the data of a database that a restore is about to replace. */
  async clearDatabase(
    container: ContainerConfig,
    database: string,
  ): Promise<void> {
    await this.dropDatabase(container, database)
  }

  /**
   * After a failed restore was undone, the tables that were not there before, on
   * an engine where clearDatabase() removes nothing. They are only named: another
   * program can have made them.
   */
  async findRestoreLeftovers(
    _container: ContainerConfig,
    _options: { database: string; copyPath: string },
  ): Promise<string[]> {
    return []
  }

  /**
   * Rename a database within the container.
   * Only engines with native rename support should override this (PostgreSQL, ClickHouse, CockroachDB, Meilisearch).
   * Other engines use backup/restore strategy handled at the CLI layer.
   */
  async renameDatabase(
    _container: ContainerConfig,
    _oldName: string,
    _newName: string,
  ): Promise<void> {
    throw new UnsupportedOperationError('renameDatabase', this.displayName)
  }

  // Check if binaries are installed
  abstract isBinaryInstalled(version: string): Promise<boolean>

  /**
   * Whether start() can run this pinned version with the binaries on disk.
   * `spindb start` and the interactive menu ask this before starting and
   * offer to download the pinned version when it is false.
   *
   * Default: the exact pinned version is installed. A different patch is not
   * startable: a container pinned to 10.11.16 is never started on 10.11.15.
   * Override only when start() itself can run other binaries for that
   * version (PostgreSQL self-heals onto same-major binaries).
   */
  async hasStartableBinaries(version: string): Promise<boolean> {
    return this.isBinaryInstalled(version)
  }

  // Ensure binaries are available, downloading if necessary
  abstract ensureBinaries(
    version: string,
    onProgress?: ProgressCallback,
  ): Promise<string>

  /**
   * Resolve a shorthand version (e.g. '17', '8.4') to the full pinned version
   * ('17.10.0', '8.4.9') the engine will actually use. Container creation
   * persists the resolved value so subsequent spindb upgrades don't silently
   * drift the container onto a different patch.
   *
   * Default impl returns the input unchanged. Engines with a version-maps
   * module should override to call its `normalizeVersion`.
   */
  resolveFullVersion(version: string): string {
    return version
  }

  /**
   * Fetch all available versions from remote source (grouped by major version)
   * Returns a map of major version -> array of full versions (sorted latest first)
   * Falls back to hardcoded versions if network fails
   */
  async fetchAvailableVersions(): Promise<Record<string, string[]>> {
    // Default implementation returns supported versions as single-item arrays
    const versions: Record<string, string[]> = {}
    for (const v of this.supportedVersions) {
      versions[v] = [v]
    }
    return versions
  }

  /**
   * Fetch the set of deprecated version strings from hostdb.
   * Deprecated versions are still available for download but not recommended
   * for new installations.
   */
  async fetchDeprecatedVersions(): Promise<Set<string>> {
    return new Set()
  }

  /**
   * Fetch the map of prerelease version strings to their release channel
   * (alpha/beta/rc) from hostdb. Prereleases are opt-in: they are downloadable
   * but never the default or "latest" pick.
   */
  async fetchPrereleaseVersions(): Promise<Map<string, ReleaseType>> {
    return new Map()
  }

  // Create a dump from a remote database using a connection string.
  // Engines that support table exclusion honor options.excludeTables /
  // options.excludeTableData; support is gated by the allowlists in
  // core/pull-manager.ts, so unsupported engines never receive them.
  abstract dumpFromConnectionString(
    connectionString: string,
    outputPath: string,
    options?: RemoteDumpOptions,
  ): Promise<DumpResult>

  /**
   * Copy the stored procedures, functions and scheduled events of a remote
   * source into a database that its remote dump was just restored into. For
   * engines whose remote dump leaves them out. Never throws: returns one
   * warning for everything that could not be copied.
   */
  async copyRemoteStoredCode(
    _container: ContainerConfig,
    _options: { fromUrl: string; database: string },
  ): Promise<string[]> {
    return []
  }

  /**
   * Get the size of a database in bytes
   * Returns null if the container is not running or size cannot be determined
   */
  abstract getDatabaseSize(container: ContainerConfig): Promise<number | null>

  /**
   * Create a backup of a database
   * @param container - The container configuration
   * @param outputPath - Path to write the backup file
   * @param options - Backup options including database name and format
   */
  abstract backup(
    container: ContainerConfig,
    outputPath: string,
    options: BackupOptions,
  ): Promise<BackupResult>

  /**
   * Run a SQL file or inline SQL statement against the database
   * @param container - The container configuration
   * @param options - Options including file path or SQL statement, and target database
   */
  abstract runScript(
    container: ContainerConfig,
    options: {
      file?: string
      sql?: string
      database?: string
      transactionType?: 'read' | 'write' | 'schema'
      /**
       * Keep the client's chatter off STDOUT. Its stderr still goes to stderr,
       * so a failing statement stays visible. Required by any caller that owns
       * stdout, such as `spindb restore --pre-sql ... --json`, where a stray
       * `CREATE FUNCTION` line from psql makes the JSON unparseable. Honored by
       * the SQL engines (PostgreSQL, MySQL, MariaDB); engines that ignore it
       * still print, which is why `--pre-sql` is limited to the engines that
       * honor it.
       */
      quiet?: boolean
    },
  ): Promise<void>

  /**
   * Terminate all active connections to a database.
   * Required before dropping a database that may have active connections.
   * Default implementation is a no-op - engines that need it should override.
   * @param container - The container configuration
   * @param database - The database name to terminate connections for
   */
  async terminateConnections(
    _container: ContainerConfig,
    _database: string,
  ): Promise<void> {
    // Default: no-op. Override in engines that support connection termination.
  }

  supportsOnlineBranch = false

  async copyOnlineContainerData(
    _source: ContainerConfig,
    _options: { targetPath: string },
  ): Promise<void> {
    throw new Error('This engine does not support online branching')
  }

  /**
   * The engine can be held still (holdForCopy) while the caller takes an
   * atomic copy of its data directory, and branch from that copy.
   */
  supportsDataCopy = false

  async holdForCopy(
    _container: ContainerConfig,
    _options: { maxSeconds: number },
  ): Promise<{
    waitedMs: number
    /** Resolves when the hold ends at its limit. */
    expired: Promise<void>
    release: () => Promise<{ heldMs: number }>
  }> {
    throw new Error('This engine cannot be held still for a live copy')
  }

  /**
   * Refuse a file copy of this container that could not be made independent of
   * it. Called before a branch, reset or clone stops or removes anything.
   * Online copies have checks of their own.
   */
  async assertFileCopyable(container: ContainerConfig): Promise<void> {
    const { name, engine } = container
    const link = await findSharedLink(paths.getContainerPath(name, { engine }))
    if (link) {
      throw new Error(
        `Cannot copy "${name}": ${link} is a symbolic link to something outside the container's folder, or an absolute link, so the copy would share it with the original. Replace the link with the real files, then try again. Nothing was changed.`,
      )
    }
  }

  /**
   * Fix up a freshly branched/cloned data directory before its first start.
   *
   * Branching duplicates a container's data directory verbatim (usually via a
   * copy-on-write reflink). Most engines start happily from a byte-identical
   * copy, but some bake the container's name, port, or cluster identity into
   * on-disk state that must be rewritten for the new container:
   *   - ClickHouse: regenerate config.xml (it embeds absolute data/log/pid paths).
   *   - Weaviate: self-heals in start() — its RAFT identity check detects the
   *     new port and resets cluster state, so no override is needed here.
   * Default implementation is a no-op.
   *
   * @param container - the new container's config, with its final name and port
   * @param options.sourceName - the container it was branched/cloned from
   */
  async prepareBranchedDataDir(
    _container: ContainerConfig,
    _options: { sourceName: string },
  ): Promise<void> {
    // Default: no-op. Override in engines that bake identity into the data dir.
  }

  /**
   * Stop pgweb if running for this container.
   * Called from stop() in engines that support pgweb (PostgreSQL, CockroachDB, FerretDB).
   */
  protected async stopPgweb(containerName: string): Promise<void> {
    await stopPgweb(containerName, this.name)
  }

  /**
   * Execute a query and return results in a structured format.
   * @param container - The container configuration
   * @param query - The query to execute (SQL, JavaScript, Redis commands, or REST API request)
   * @param options - Query options including target database
   * @returns QueryResult with columns, rows, and row count
   */
  abstract executeQuery(
    container: ContainerConfig,
    query: string,
    options?: QueryOptions,
  ): Promise<QueryResult>

  /**
   * List all user databases on the server, excluding system databases.
   * Used to sync the registry with actual databases on the server.
   *
   * System databases excluded by default:
   * - PostgreSQL: template0, template1, postgres
   * - MySQL/MariaDB: information_schema, mysql, performance_schema, sys
   * - CockroachDB: defaultdb, postgres, system
   *
   * @param container - The container configuration
   * @param options - Optional abort signal (honored by the engines with
   *   durable database existence; see core/database-capabilities.ts)
   * @returns Array of database names (excluding system databases)
   * @throws Error if the engine doesn't support multiple databases or listing
   */
  async listDatabases(
    _container: ContainerConfig,
    _options?: ListDatabasesOptions,
  ): Promise<string[]> {
    throw new UnsupportedOperationError('listDatabases', this.displayName)
  }

  /**
   * Whether a database exists on the running server, built on listDatabases.
   * Never throws. Returns 'unknown' for engines without durable database
   * existence (see core/database-capabilities.ts), when the listing fails,
   * or when the listing cannot speak for the name (a filtered system
   * database). An empty database counts as present.
   */
  async databaseExists(
    container: ContainerConfig,
    name: string,
  ): Promise<DatabasePresence> {
    const { presence } = await probeDatabasePresence({
      engine: this,
      container,
      name,
    })
    return presence
  }

  /**
   * Create a database user with the given credentials.
   * Returns credentials including connection string.
   *
   * @param container - The container configuration
   * @param options - Username, password, and optional target database
   * @returns UserCredentials with connection info
   * @throws UnsupportedOperationError for engines that don't support users (SQLite, DuckDB, QuestDB)
   */
  async createUser(
    _container: ContainerConfig,
    _options: CreateUserOptions,
  ): Promise<UserCredentials> {
    throw new UnsupportedOperationError('createUser', this.displayName)
  }
}
