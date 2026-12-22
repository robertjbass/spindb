import { existsSync } from 'fs'
import { chmod, readFile, readdir, stat, writeFile } from 'fs/promises'
import { join } from 'path'
import { exec } from 'child_process'
import { promisify } from 'util'
import { paths } from '../config/paths'
import { LockLostError, withFileLock } from './config-lock'
import { logDebug, logWarning } from './error-handler'
import { platformService } from './platform-service'
import { replaceFile } from './replace-file'
import {
  Engine,
  type SpinDBConfig,
  type BinaryConfig,
  type BinaryTool,
  type BinarySource,
  type SQLiteEngineRegistry,
  type DuckDBEngineRegistry,
} from '../types'

const execAsync = promisify(exec)

// Cache staleness threshold (7 days in milliseconds)
const CACHE_STALENESS_MS = 7 * 24 * 60 * 60 * 1000

// All tools organized by engine and category
const POSTGRESQL_SERVER_TOOLS: BinaryTool[] = ['postgres', 'pg_ctl', 'initdb']
const POSTGRESQL_CLIENT_TOOLS: BinaryTool[] = [
  'psql',
  'pg_dump',
  'pg_restore',
  'pg_basebackup',
]
const POSTGRESQL_TOOLS: BinaryTool[] = [
  ...POSTGRESQL_SERVER_TOOLS,
  ...POSTGRESQL_CLIENT_TOOLS,
]

const MYSQL_SERVER_TOOLS: BinaryTool[] = ['mysqld', 'mysqladmin']
const MYSQL_CLIENT_TOOLS: BinaryTool[] = ['mysql', 'mysqldump']
const MYSQL_TOOLS: BinaryTool[] = [...MYSQL_SERVER_TOOLS, ...MYSQL_CLIENT_TOOLS]

const MARIADB_SERVER_TOOLS: BinaryTool[] = ['mariadbd', 'mariadb-admin']
const MARIADB_CLIENT_TOOLS: BinaryTool[] = ['mariadb', 'mariadb-dump']
const MARIADB_TOOLS: BinaryTool[] = [
  ...MARIADB_SERVER_TOOLS,
  ...MARIADB_CLIENT_TOOLS,
]

const MONGODB_TOOLS: BinaryTool[] = [
  'mongod',
  'mongosh',
  'mongodump',
  'mongorestore',
]

const REDIS_TOOLS: BinaryTool[] = ['redis-server', 'redis-cli']

const VALKEY_TOOLS: BinaryTool[] = ['valkey-server', 'valkey-cli']

const QDRANT_TOOLS: BinaryTool[] = ['qdrant']

const MEILISEARCH_TOOLS: BinaryTool[] = ['meilisearch']

const FERRETDB_TOOLS: BinaryTool[] = ['ferretdb']
const DOCUMENTDB_TOOLS: BinaryTool[] = ['documentdb_gateway']

const SQLITE_TOOLS: BinaryTool[] = ['sqlite3']

const DUCKDB_TOOLS: BinaryTool[] = ['duckdb']

const COUCHDB_TOOLS: BinaryTool[] = ['couchdb']

const COCKROACHDB_TOOLS: BinaryTool[] = ['cockroach']

const SURREALDB_TOOLS: BinaryTool[] = ['surreal']

const QUESTDB_TOOLS: BinaryTool[] = ['questdb']

const TYPEDB_TOOLS: BinaryTool[] = ['typedb', 'typedb_console_bin']

const INFLUXDB_TOOLS: BinaryTool[] = ['influxdb3']

const WEAVIATE_TOOLS: BinaryTool[] = ['weaviate']

const TIGERBEETLE_TOOLS: BinaryTool[] = ['tigerbeetle']

const LIBSQL_TOOLS: BinaryTool[] = ['sqld']

const PGWEB_TOOLS: BinaryTool[] = ['pgweb']

const DBLAB_TOOLS: BinaryTool[] = ['dblab']

const ENHANCED_SHELLS: BinaryTool[] = [
  'pgcli',
  'mycli',
  'litecli',
  'iredis',
  'usql',
]

const ALL_TOOLS: BinaryTool[] = [
  ...POSTGRESQL_TOOLS,
  ...MYSQL_TOOLS,
  ...MARIADB_TOOLS,
  ...MONGODB_TOOLS,
  ...FERRETDB_TOOLS,
  ...DOCUMENTDB_TOOLS,
  ...REDIS_TOOLS,
  ...VALKEY_TOOLS,
  ...QDRANT_TOOLS,
  ...MEILISEARCH_TOOLS,
  ...COUCHDB_TOOLS,
  ...COCKROACHDB_TOOLS,
  ...SURREALDB_TOOLS,
  ...QUESTDB_TOOLS,
  ...TYPEDB_TOOLS,
  ...INFLUXDB_TOOLS,
  ...WEAVIATE_TOOLS,
  ...TIGERBEETLE_TOOLS,
  ...LIBSQL_TOOLS,
  ...PGWEB_TOOLS,
  ...DBLAB_TOOLS,
  ...SQLITE_TOOLS,
  ...DUCKDB_TOOLS,
  ...ENHANCED_SHELLS,
]

// Map engine names to their binary tools (for scanning ~/.spindb/bin/)
// SQLite is excluded because it uses system binaries, not hostdb downloads
const ENGINE_BINARY_MAP: Partial<Record<Engine, BinaryTool[]>> = {
  [Engine.PostgreSQL]: POSTGRESQL_TOOLS,
  [Engine.MySQL]: MYSQL_TOOLS,
  [Engine.MariaDB]: MARIADB_TOOLS,
  [Engine.MongoDB]: MONGODB_TOOLS,
  [Engine.FerretDB]: FERRETDB_TOOLS,
  [Engine.DocumentDB]: DOCUMENTDB_TOOLS,
  [Engine.Redis]: REDIS_TOOLS,
  [Engine.Valkey]: VALKEY_TOOLS,
  [Engine.Qdrant]: QDRANT_TOOLS,
  [Engine.Meilisearch]: MEILISEARCH_TOOLS,
  [Engine.CouchDB]: COUCHDB_TOOLS,
  [Engine.CockroachDB]: COCKROACHDB_TOOLS,
  [Engine.SurrealDB]: SURREALDB_TOOLS,
  [Engine.QuestDB]: QUESTDB_TOOLS,
  [Engine.TypeDB]: TYPEDB_TOOLS,
  [Engine.InfluxDB]: INFLUXDB_TOOLS,
  [Engine.Weaviate]: WEAVIATE_TOOLS,
  [Engine.TigerBeetle]: TIGERBEETLE_TOOLS,
  [Engine.LibSQL]: LIBSQL_TOOLS,
}

export class ConfigManager {
  private config: SpinDBConfig | null = null

  async load(): Promise<SpinDBConfig> {
    if (this.config) {
      return this.config
    }
    this.config = (await this.readFromDisk()) ?? (await this.update(() => {}))
    return this.config
  }

  /**
   * Change the config. Other spindb processes write the same file, so the
   * change is applied to a fresh copy read under a lock, never to the copy this
   * process loaded earlier: writing that back would drop their changes.
   * `change` must only touch the config it is given, and may run again if the
   * lock was lost. If it throws, nothing is written.
   */
  async update(change: (config: SpinDBConfig) => void): Promise<SpinDBConfig> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.updateOnce(change)
      } catch (error) {
        if (!(error instanceof LockLostError) || attempt >= 3) throw error
      }
    }
  }

  private async updateOnce(
    change: (config: SpinDBConfig) => void,
  ): Promise<SpinDBConfig> {
    return withFileLock(`${paths.config}.lock`, async (assertHeld) => {
      const config = (await this.readFromDisk()) ?? { binaries: {} }
      change(config)
      config.updatedAt = new Date().toISOString()
      const mode = await stat(paths.config).then(
        (info) => info.mode & 0o777,
        () => undefined,
      )
      await replaceFile(paths.config, async (temporaryPath) => {
        await writeFile(temporaryPath, JSON.stringify(config, null, 2))
        if (mode !== undefined) await chmod(temporaryPath, mode)
        await assertHeld()
      })
      this.config = config
      return config
    })
  }

  // Null when there is no usable config file, which means "start from defaults".
  private async readFromDisk(): Promise<SpinDBConfig | null> {
    let content: string
    try {
      content = await readFile(paths.config, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    try {
      const config = JSON.parse(content) as SpinDBConfig
      config.binaries ??= {}
      return config
    } catch (error) {
      logWarning('Config file corrupted, resetting to default', {
        configPath: paths.config,
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    }
  }

  async getBinaryPath(tool: BinaryTool): Promise<string | null> {
    const config = await this.load()

    const binaryConfig = config.binaries[tool]
    if (binaryConfig?.path) {
      if (existsSync(binaryConfig.path)) {
        return binaryConfig.path
      }
      // Path no longer valid, clear it
      await this.clearBinaryPath(tool)
    }

    // Try to detect from system
    const systemPath = await this.detectSystemBinary(tool)
    if (systemPath) {
      await this.setBinaryPath(tool, systemPath, 'system')
      return systemPath
    }

    return null
  }

  /**
   * Get binary path with version validation
   *
   * Unlike getBinaryPath(), this also verifies the cached version matches
   * the actual binary version. Use this for version-sensitive operations
   * like dump/restore where using the wrong version can cause failures.
   */
  async getBinaryPathWithVersionCheck(tool: BinaryTool): Promise<{
    path: string | null
    versionMismatch: boolean
    cachedVersion?: string
    actualVersion?: string
  }> {
    const config = await this.load()
    const binaryConfig = config.binaries[tool]

    if (!binaryConfig?.path) {
      // No cached path, try to detect
      const systemPath = await this.detectSystemBinary(tool)
      if (systemPath) {
        await this.setBinaryPath(tool, systemPath, 'system')
        return { path: systemPath, versionMismatch: false }
      }
      return { path: null, versionMismatch: false }
    }

    // Check if file exists
    if (!existsSync(binaryConfig.path)) {
      await this.clearBinaryPath(tool)
      return { path: null, versionMismatch: false }
    }

    // Validate version matches cached version
    if (binaryConfig.version) {
      try {
        const { stdout } = await execAsync(`"${binaryConfig.path}" --version`)
        const match = stdout.match(/(\d+\.\d+)/)
        const actualVersion = match ? match[1] : undefined

        if (actualVersion && actualVersion !== binaryConfig.version) {
          logWarning('Binary version mismatch detected', {
            tool,
            path: binaryConfig.path,
            cachedVersion: binaryConfig.version,
            actualVersion,
          })

          const cachedVersion = binaryConfig.version

          // Update cache with actual version
          await this.update((fresh) => {
            const entry = fresh.binaries[tool]
            if (entry?.path === binaryConfig.path) entry.version = actualVersion
          })

          return {
            path: binaryConfig.path,
            versionMismatch: true,
            cachedVersion,
            actualVersion,
          }
        }
      } catch (error) {
        logDebug('Version check failed', {
          tool,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return { path: binaryConfig.path, versionMismatch: false }
  }

  /**
   * Force refresh a specific binary's path and version
   *
   * Clears the existing cache entry and re-detects from system.
   * Use after package manager operations that may have changed binary versions.
   */
  async refreshBinaryWithVersion(
    tool: BinaryTool,
  ): Promise<BinaryConfig | null> {
    // Clear existing cache for this tool
    await this.clearBinaryPath(tool)

    // Re-detect from system
    const systemPath = await this.detectSystemBinary(tool)
    if (systemPath) {
      await this.setBinaryPath(tool, systemPath, 'system')
      const config = await this.load()
      return config.binaries[tool] || null
    }

    return null
  }

  async setBinaryPath(
    tool: BinaryTool,
    path: string,
    source: BinarySource,
  ): Promise<void> {
    // Get version if possible
    let version: string | undefined
    try {
      const { stdout } = await execAsync(`"${path}" --version`)
      const match = stdout.match(/\d+\.\d+/)
      if (match) {
        version = match[0]
      }
    } catch (error) {
      logDebug('Version detection failed', {
        tool,
        path,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    await this.update((config) => {
      config.binaries[tool] = { tool, path, source, version }
    })
  }

  async getBinaryConfig(tool: BinaryTool): Promise<BinaryConfig | null> {
    const config = await this.load()
    return config.binaries[tool] || null
  }

  async detectSystemBinary(tool: BinaryTool): Promise<string | null> {
    // Use platformService which handles cross-platform differences
    // (which vs where, .exe extension, platform-specific search paths)
    return platformService.findToolPath(tool)
  }

  async detectAllTools(): Promise<Map<BinaryTool, string>> {
    const found = new Map<BinaryTool, string>()

    for (const tool of ALL_TOOLS) {
      const path = await this.detectSystemBinary(tool)
      if (path) {
        found.set(tool, path)
      }
    }

    return found
  }

  async initialize(): Promise<{
    found: BinaryTool[]
    missing: BinaryTool[]
    postgresql: { found: BinaryTool[]; missing: BinaryTool[] }
    mysql: { found: BinaryTool[]; missing: BinaryTool[] }
    mariadb: { found: BinaryTool[]; missing: BinaryTool[] }
    mongodb: { found: BinaryTool[]; missing: BinaryTool[] }
    ferretdb: { found: BinaryTool[]; missing: BinaryTool[] }
    redis: { found: BinaryTool[]; missing: BinaryTool[] }
    valkey: { found: BinaryTool[]; missing: BinaryTool[] }
    meilisearch: { found: BinaryTool[]; missing: BinaryTool[] }
    typedb: { found: BinaryTool[]; missing: BinaryTool[] }
    influxdb: { found: BinaryTool[]; missing: BinaryTool[] }
    weaviate: { found: BinaryTool[]; missing: BinaryTool[] }
    enhanced: { found: BinaryTool[]; missing: BinaryTool[] }
  }> {
    // First, scan ~/.spindb/bin/ for downloaded (bundled) binaries
    // This ensures bundled binaries are registered before system detection
    await this.scanInstalledBinaries()

    const found: BinaryTool[] = []
    const missing: BinaryTool[] = []

    for (const tool of ALL_TOOLS) {
      const path = await this.getBinaryPath(tool)
      if (path) {
        found.push(tool)
      } else {
        missing.push(tool)
      }
    }

    return {
      found,
      missing,
      postgresql: {
        found: found.filter((t) => POSTGRESQL_TOOLS.includes(t)),
        missing: missing.filter((t) => POSTGRESQL_TOOLS.includes(t)),
      },
      mysql: {
        found: found.filter((t) => MYSQL_TOOLS.includes(t)),
        missing: missing.filter((t) => MYSQL_TOOLS.includes(t)),
      },
      mariadb: {
        found: found.filter((t) => MARIADB_TOOLS.includes(t)),
        missing: missing.filter((t) => MARIADB_TOOLS.includes(t)),
      },
      mongodb: {
        found: found.filter((t) => MONGODB_TOOLS.includes(t)),
        missing: missing.filter((t) => MONGODB_TOOLS.includes(t)),
      },
      ferretdb: {
        found: found.filter((t) => FERRETDB_TOOLS.includes(t)),
        missing: missing.filter((t) => FERRETDB_TOOLS.includes(t)),
      },
      redis: {
        found: found.filter((t) => REDIS_TOOLS.includes(t)),
        missing: missing.filter((t) => REDIS_TOOLS.includes(t)),
      },
      valkey: {
        found: found.filter((t) => VALKEY_TOOLS.includes(t)),
        missing: missing.filter((t) => VALKEY_TOOLS.includes(t)),
      },
      meilisearch: {
        found: found.filter((t) => MEILISEARCH_TOOLS.includes(t)),
        missing: missing.filter((t) => MEILISEARCH_TOOLS.includes(t)),
      },
      typedb: {
        found: found.filter((t) => TYPEDB_TOOLS.includes(t)),
        missing: missing.filter((t) => TYPEDB_TOOLS.includes(t)),
      },
      influxdb: {
        found: found.filter((t) => INFLUXDB_TOOLS.includes(t)),
        missing: missing.filter((t) => INFLUXDB_TOOLS.includes(t)),
      },
      weaviate: {
        found: found.filter((t) => WEAVIATE_TOOLS.includes(t)),
        missing: missing.filter((t) => WEAVIATE_TOOLS.includes(t)),
      },
      enhanced: {
        found: found.filter((t) => ENHANCED_SHELLS.includes(t)),
        missing: missing.filter((t) => ENHANCED_SHELLS.includes(t)),
      },
    }
  }

  async isStale(): Promise<boolean> {
    const config = await this.load()
    if (!config.updatedAt) {
      return true
    }

    const updatedAt = new Date(config.updatedAt).getTime()
    const now = Date.now()
    return now - updatedAt > CACHE_STALENESS_MS
  }

  async refreshIfStale(): Promise<boolean> {
    if (await this.isStale()) {
      await this.refreshAllBinaries()
      return true
    }
    return false
  }

  async refreshAllBinaries(): Promise<void> {
    await this.clearAllBinaries()
    await this.initialize()
  }

  async getConfig(): Promise<SpinDBConfig> {
    return this.load()
  }

  async clearBinaryPath(tool: BinaryTool): Promise<void> {
    await this.update((config) => {
      delete config.binaries[tool]
    })
  }

  async clearAllBinaries(): Promise<void> {
    await this.update((config) => {
      config.binaries = {}
    })
  }

  // SQLite Registry Methods
  async getSqliteRegistry(): Promise<SQLiteEngineRegistry> {
    const config = await this.load()
    return (
      config.registry?.sqlite ?? {
        version: 1,
        entries: [],
        ignoreFolders: {},
      }
    )
  }

  // `change` runs on the registry as it is on disk now, under the config lock.
  async updateSqliteRegistry<T>(
    change: (registry: SQLiteEngineRegistry) => T,
  ): Promise<T> {
    let result!: T
    await this.update((config) => {
      config.registry ??= {}
      config.registry.sqlite ??= { version: 1, entries: [], ignoreFolders: {} }
      result = change(config.registry.sqlite)
    })
    return result
  }

  // DuckDB Registry Methods
  async getDuckDBRegistry(): Promise<DuckDBEngineRegistry> {
    const config = await this.load()
    return (
      config.registry?.duckdb ?? {
        version: 1,
        entries: [],
        ignoreFolders: {},
      }
    )
  }

  // `change` runs on the registry as it is on disk now, under the config lock.
  async updateDuckDBRegistry<T>(
    change: (registry: DuckDBEngineRegistry) => T,
  ): Promise<T> {
    let result!: T
    await this.update((config) => {
      config.registry ??= {}
      config.registry.duckdb ??= { version: 1, entries: [], ignoreFolders: {} }
      result = change(config.registry.duckdb)
    })
    return result
  }

  /**
   * Scan ~/.spindb/bin/ for installed engine binaries and register any missing ones.
   * This ensures that binaries downloaded previously are available in the config
   * even if the config was cleared or is on a new machine with the same home dir.
   *
   * Directory format: {engine}-{version}-{platform}-{arch}
   * Example: postgresql-18.1.0-darwin-arm64
   */
  async scanInstalledBinaries(): Promise<{
    scanned: number
    registered: number
    engines: string[]
  }> {
    const binDir = paths.bin
    if (!existsSync(binDir)) {
      return { scanned: 0, registered: 0, engines: [] }
    }

    let scanned = 0
    let registered = 0
    const enginesFound: string[] = []

    try {
      const entries = await readdir(binDir, { withFileTypes: true })

      for (const entry of entries) {
        if (!entry.isDirectory()) continue

        // Parse directory name: {engine}-{version}-{platform}-{arch}
        // e.g., postgresql-18.1.0-darwin-arm64, mysql-9.5.0-darwin-arm64
        // Also handles prerelease versions like 18.1.0-beta1 or 8.0.0-rc1
        const match = entry.name.match(
          /^(\w+)-(\d+\.\d+\.\d+(?:-[\w.]+)?)-(\w+)-(\w+)$/,
        )
        if (!match) continue

        const [, engineName] = match

        // Validate engineName is a known engine before casting
        if (
          !Object.prototype.hasOwnProperty.call(ENGINE_BINARY_MAP, engineName)
        ) {
          continue
        }
        const engine = engineName as Engine
        const engineTools = ENGINE_BINARY_MAP[engine]!

        scanned++
        if (!enginesFound.includes(engine)) {
          enginesFound.push(engine)
        }

        const engineBinPath = join(binDir, entry.name, 'bin')
        if (!existsSync(engineBinPath)) continue

        const ext = platformService.getExecutableExtension()

        for (const tool of engineTools) {
          // Skip if already registered as bundled
          const existing = (await this.load()).binaries[tool]
          if (existing?.source === 'bundled' && existsSync(existing.path)) {
            continue
          }

          const toolPath = join(engineBinPath, `${tool}${ext}`)
          if (existsSync(toolPath)) {
            await this.setBinaryPath(tool, toolPath, 'bundled')
            registered++
            logDebug(`Registered binary from scan: ${tool}`, { path: toolPath })
          }
        }
      }
    } catch (error) {
      logWarning('Failed to scan installed binaries', {
        binDir,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    return { scanned, registered, engines: enginesFound }
  }
}

export const configManager = new ConfigManager()

// Export tool categories for use in commands
export {
  POSTGRESQL_TOOLS,
  POSTGRESQL_SERVER_TOOLS,
  POSTGRESQL_CLIENT_TOOLS,
  MYSQL_TOOLS,
  MYSQL_SERVER_TOOLS,
  MYSQL_CLIENT_TOOLS,
  MARIADB_TOOLS,
  MARIADB_SERVER_TOOLS,
  MARIADB_CLIENT_TOOLS,
  MONGODB_TOOLS,
  FERRETDB_TOOLS,
  DOCUMENTDB_TOOLS,
  REDIS_TOOLS,
  VALKEY_TOOLS,
  QDRANT_TOOLS,
  MEILISEARCH_TOOLS,
  COUCHDB_TOOLS,
  COCKROACHDB_TOOLS,
  SURREALDB_TOOLS,
  QUESTDB_TOOLS,
  TYPEDB_TOOLS,
  INFLUXDB_TOOLS,
  WEAVIATE_TOOLS,
  TIGERBEETLE_TOOLS,
  LIBSQL_TOOLS,
  PGWEB_TOOLS,
  DBLAB_TOOLS,
  SQLITE_TOOLS,
  DUCKDB_TOOLS,
  ENHANCED_SHELLS,
  ALL_TOOLS,
  ENGINE_BINARY_MAP,
}
