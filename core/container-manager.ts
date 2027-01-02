import { isTcpPortAccepting, removeStaleUnixSocket } from './readiness-poll'
import { existsSync } from 'fs'
import { isAbsolute, join, relative, sep } from 'path'
import {
  mkdir,
  readdir,
  readFile,
  writeFile,
  rm,
  cp,
  unlink,
  rename as fsRename,
} from 'fs/promises'
import { paths } from '../config/paths'
import { processManager } from './process-manager'
import { classifyKvPort, KvStopRefusedError } from './kv-shutdown'
import { portManager } from './port-manager'
import { isWindows } from './platform-service'
import { cloneDirectory, type CopyMethod } from './cow-copy'
import { logDebug, UnsupportedOperationError } from './error-handler'
import { classifyDatabasePresence } from './database-presence'
import { getEngineDefaults, getSupportedEngines } from '../config/defaults'
import { loadEngine } from '../engines/loader'
import { sqliteRegistry } from '../engines/sqlite/registry'
import { duckdbRegistry } from '../engines/duckdb/registry'

// Legacy file entries have no recorded runtime version. Keep their existing
// display fallback without persisting it as an inferred binary pin.
async function fileBasedEngineVersion(
  engine: Engine.SQLite | Engine.DuckDB,
): Promise<string> {
  const major = getEngineDefaults(engine).defaultVersion
  const dbEngine = await loadEngine(engine)
  return dbEngine.resolveFullVersion(major)
}
import type {
  ContainerConfig,
  SQLiteRegistryEntry,
  DuckDBRegistryEntry,
} from '../types'
import { Engine, isFileBasedEngine, isRemoteContainer } from '../types'

export type CreateOptions = {
  engine: Engine
  version: string
  port: number
  database: string
  /** Path to the engine binary (for system-installed engines like MySQL, MongoDB, Redis) */
  binaryPath?: string
  /** Soft memory budget (MB) for the engine's fixed structures. Persisted; applied per-engine at start. */
  memoryBudgetMb?: number
}

export type DeleteOptions = {
  force?: boolean
}

/**
 * Engines whose data directory cannot be duplicated into a second LIVE instance,
 * with the reason surfaced to the user.
 *
 * CouchDB 3.x is a cluster even when it is a single node, and its identity lives
 * INSIDE the data - `_nodes.couch` holds the node list and `_dbs.couch` holds the
 * shard map, which records the owning Erlang node name per shard range. A copy
 * therefore inherits the ORIGINAL's cluster: the two instances discover each
 * other over epmd (they run on one host), form one cluster, and the copy owns no
 * shards, so it proxies every read and write to the source. Observed directly:
 * a document written to the copy reads back on the original.
 *
 * That is silent - the copy starts, `/_up` returns 200, and reads look correct
 * because they are the parent's data - so refusing is safer than warning. Unlike
 * the port and `database_dir` (which patchCouchDBConfig rewrites on start), this
 * cannot be repaired by editing a config file: CouchDB has no supported in-place
 * node rename. The isolated path is to create a fresh node and REPLICATE into it.
 *
 * See https://github.com/robertjbass/spindb/issues/275.
 */
const DATA_DIR_COPY_UNSAFE: Partial<Record<Engine, string>> = {
  [Engine.CouchDB]:
    'CouchDB stores its cluster identity inside the data directory (_nodes and ' +
    'the _dbs shard map), so a copied instance joins the original cluster and ' +
    'forwards its reads and writes to the source - the copy is NOT isolated, ' +
    'and writing to it modifies the original. Create a new CouchDB container ' +
    'and replicate into it instead (POST /_replicate). ' +
    'Details: https://github.com/robertjbass/spindb/issues/275',
}

/**
 * Throw when an engine's data directory must not be duplicated. Exported so the
 * refusal is unit-testable without standing up a container.
 */
export function assertDataDirCopyable(engine: Engine, operation: string): void {
  const reason = DATA_DIR_COPY_UNSAFE[engine]
  if (!reason) return
  // Compose the prefix explicitly: passing a custom message to
  // UnsupportedOperationError REPLACES its default "<operation> is not supported
  // for <engine>" line, and the user needs to see which operation was refused.
  throw new UnsupportedOperationError(
    operation,
    engine,
    `${operation} is not supported for ${engine}. ${reason}`,
  )
}

export class ContainerManager {
  async create(name: string, options: CreateOptions): Promise<ContainerConfig> {
    const { engine, version, port, database, binaryPath, memoryBudgetMb } =
      options

    // Validate container name
    if (!this.isValidName(name)) {
      throw new Error(
        'Container name must be alphanumeric with hyphens/underscores only',
      )
    }

    // Check if container already exists (for this engine)
    if (await this.exists(name, { engine })) {
      throw new Error(`Container "${name}" already exists for engine ${engine}`)
    }

    // Create container directory (engine-scoped)
    const containerPath = paths.getContainerPath(name, { engine })
    const dataPath = paths.getContainerDataPath(name, { engine })

    await mkdir(containerPath, { recursive: true })
    await mkdir(dataPath, { recursive: true })

    // Create container config
    const config: ContainerConfig = {
      name,
      engine,
      version,
      port,
      database,
      databases: [database],
      created: new Date().toISOString(),
      status: 'created',
      // Store binary path for system-installed engines (MySQL, MongoDB, Redis)
      // This ensures version consistency when starting the container
      ...(binaryPath && { binaryPath }),
      // Persist the memory budget so every start/wake re-applies it.
      ...(memoryBudgetMb ? { memoryBudgetMb } : {}),
    }

    await this.saveConfig(name, { engine }, config)

    return config
  }

  // If engine is not provided, searches all engine directories.
  // Automatically migrates old schemas to include databases array.
  async getConfig(
    name: string,
    options?: { engine?: string },
  ): Promise<ContainerConfig | null> {
    const { engine } = options || {}

    if (engine) {
      // File-based engines (SQLite, DuckDB) are tracked in a registry, not on
      // the filesystem as a container.json, so resolve their config from the
      // registry. Missing DuckDB here made getConfig(name, { engine: 'duckdb' })
      // fall through to the non-existent filesystem path and return null, which
      // broke `spindb branch` for DuckDB (branch-manager could not read back the
      // config it had just registered). SQLite worked only because it was
      // special-cased.
      if (engine === Engine.SQLite) {
        return this.getSqliteConfig(name)
      }
      if (engine === Engine.DuckDB) {
        return this.getDuckDBConfig(name)
      }

      // Look in specific engine directory
      const configPath = paths.getContainerConfigPath(name, { engine })
      if (!existsSync(configPath)) {
        return null
      }
      const content = await readFile(configPath, 'utf8')
      const config = JSON.parse(content) as ContainerConfig
      return this.migrateConfig(config)
    }

    // Search SQLite registry first
    const sqliteConfig = await this.getSqliteConfig(name)
    if (sqliteConfig) {
      return sqliteConfig
    }

    // Search DuckDB registry
    const duckdbConfig = await this.getDuckDBConfig(name)
    if (duckdbConfig) {
      return duckdbConfig
    }

    // Search all engine directories (excluding file-based engines which use registries)
    const engines = getSupportedEngines().filter(
      (e) => e !== 'sqlite' && e !== 'duckdb',
    )
    for (const eng of engines) {
      const configPath = paths.getContainerConfigPath(name, { engine: eng })
      if (existsSync(configPath)) {
        const content = await readFile(configPath, 'utf8')
        const config = JSON.parse(content) as ContainerConfig
        return this.migrateConfig(config)
      }
    }

    return null
  }

  // Convert a file-based registry entry to ContainerConfig format. Shared by
  // getConfig and list so branch lineage (branchParent/branchedAt/gitBranch) is
  // surfaced consistently. "running" status = the backing file exists.
  private async fileBasedEntryToConfig(
    entry: SQLiteRegistryEntry | DuckDBRegistryEntry,
    engine: Engine.SQLite | Engine.DuckDB,
  ): Promise<ContainerConfig> {
    const fileExists = existsSync(entry.filePath)
    return {
      name: entry.name,
      engine,
      version:
        ('version' in entry ? entry.version : undefined) ??
        (await fileBasedEngineVersion(engine)),
      port: 0,
      database: entry.filePath, // file-based: database field stores file path
      databases: [entry.filePath],
      created: entry.created,
      status: fileExists ? 'running' : 'stopped',
      ...(entry.branchParent ? { branchParent: entry.branchParent } : {}),
      ...(entry.branchedAt ? { branchedAt: entry.branchedAt } : {}),
      ...(entry.gitBranch ? { gitBranch: entry.gitBranch } : {}),
    }
  }

  private async getSqliteConfig(name: string): Promise<ContainerConfig | null> {
    const entry = await sqliteRegistry.get(name)
    if (!entry) {
      return null
    }
    return this.fileBasedEntryToConfig(entry, Engine.SQLite)
  }

  private async getDuckDBConfig(name: string): Promise<ContainerConfig | null> {
    const entry = await duckdbRegistry.get(name)
    if (!entry) {
      return null
    }
    return this.fileBasedEntryToConfig(entry, Engine.DuckDB)
  }

  // Migrates old container configs to include databases array.
  private async migrateConfig(
    config: ContainerConfig,
  ): Promise<ContainerConfig> {
    let needsSave = false

    // If databases array is missing, create it with the primary database
    if (!config.databases) {
      config.databases = [config.database]
      needsSave = true
    }

    // Ensure primary database is in the array
    if (!config.databases.includes(config.database)) {
      config.databases = [config.database, ...config.databases]
      needsSave = true
    }

    // Save if we made changes
    if (needsSave) {
      await this.saveConfig(config.name, { engine: config.engine }, config)
    }

    return config
  }

  async saveConfig(
    name: string,
    options: { engine: string },
    config: ContainerConfig,
  ): Promise<void> {
    const { engine } = options
    const configPath = paths.getContainerConfigPath(name, { engine })
    await writeFile(configPath, JSON.stringify(config, null, 2))
  }

  async updateConfig(
    name: string,
    updates: Partial<ContainerConfig>,
  ): Promise<ContainerConfig> {
    const config = await this.getConfig(name)
    if (!config) {
      throw new Error(`Container "${name}" not found`)
    }

    const updatedConfig = { ...config, ...updates }
    await this.saveConfig(name, { engine: config.engine }, updatedConfig)
    return updatedConfig
  }

  async exists(name: string, options?: { engine?: string }): Promise<boolean> {
    const { engine } = options || {}

    if (engine) {
      // File-based engines (SQLite, DuckDB) use a registry, not the filesystem.
      if (engine === Engine.SQLite) {
        return sqliteRegistry.exists(name)
      }
      if (engine === Engine.DuckDB) {
        return duckdbRegistry.exists(name)
      }
      const configPath = paths.getContainerConfigPath(name, { engine })
      return existsSync(configPath)
    }

    // Check SQLite registry first
    if (await sqliteRegistry.exists(name)) {
      return true
    }

    // Check DuckDB registry
    if (await duckdbRegistry.exists(name)) {
      return true
    }

    // Check all engine directories (excluding file-based engines)
    const engines = getSupportedEngines().filter(
      (e) => e !== 'sqlite' && e !== 'duckdb',
    )
    for (const eng of engines) {
      const configPath = paths.getContainerConfigPath(name, { engine: eng })
      if (existsSync(configPath)) {
        return true
      }
    }

    return false
  }

  async list(): Promise<ContainerConfig[]> {
    const containers: ContainerConfig[] = []

    // List SQLite containers from registry
    const sqliteEntries = await sqliteRegistry.list()
    for (const entry of sqliteEntries) {
      containers.push(await this.fileBasedEntryToConfig(entry, Engine.SQLite))
    }

    // List DuckDB containers from registry
    const duckdbEntries = await duckdbRegistry.list()
    for (const entry of duckdbEntries) {
      containers.push(await this.fileBasedEntryToConfig(entry, Engine.DuckDB))
    }

    // List server-based containers (PostgreSQL, MySQL, etc.)
    const containersDir = paths.containers
    if (!existsSync(containersDir)) {
      return containers
    }

    const engines = getSupportedEngines().filter(
      (e) => e !== 'sqlite' && e !== 'duckdb',
    )

    // Collect all container check promises for parallel execution
    const containerChecks: Promise<ContainerConfig | null>[] = []

    for (const engine of engines) {
      const engineDir = paths.getEngineContainersPath(engine)
      if (!existsSync(engineDir)) {
        continue
      }

      const entries = await readdir(engineDir, { withFileTypes: true })

      for (const entry of entries) {
        if (entry.isDirectory()) {
          // Push async check as promise (don't await yet)
          containerChecks.push(
            (async () => {
              const config = await this.getConfig(entry.name, { engine })
              if (!config) return null
              // Remote containers keep their 'linked' status — no process check
              if (isRemoteContainer(config)) {
                return { ...config, status: 'linked' as const }
              }
              const running = await processManager.isRunning(entry.name, {
                engine,
              })
              return { ...config, status: running ? 'running' : 'stopped' }
            })(),
          )
        }
      }
    }

    // Execute all container checks in parallel
    const results = await Promise.all(containerChecks)
    containers.push(...results.filter((c): c is ContainerConfig => c !== null))

    return containers
  }

  /**
   * Server containers whose saved status is still "running" but whose
   * process is gone: what was running when the machine last shut down or
   * restarted (or what crashed). Only an explicit stop saves "stopped", and
   * list() reports the live status without saving it, so the saved value
   * survives until the next start or stop.
   */
  async listWasRunning(): Promise<ContainerConfig[]> {
    const wasRunning: ContainerConfig[] = []
    for (const c of await this.list()) {
      if (c.status !== 'stopped') continue
      if (isRemoteContainer(c) || isFileBasedEngine(c.engine)) continue
      const saved = await this.getConfig(c.name, { engine: c.engine })
      if (saved?.status === 'running') wasRunning.push(c)
    }
    return wasRunning
  }

  async delete(name: string, options: DeleteOptions = {}): Promise<void> {
    const { force = false } = options

    // Get container config to find engine
    const config = await this.getConfig(name)
    if (!config) {
      throw new Error(`Container "${name}" not found`)
    }

    const { engine } = config

    // SQLite: delete file, remove from registry, and clean up container directory
    if (engine === Engine.SQLite) {
      const entry = await sqliteRegistry.get(name)
      if (entry && existsSync(entry.filePath)) {
        await unlink(entry.filePath)
      }
      await sqliteRegistry.remove(name)

      // Also remove the container directory (created by containerManager.create)
      const containerPath = paths.getContainerPath(name, { engine })
      if (existsSync(containerPath)) {
        await rm(containerPath, { recursive: true, force: true })
      }
      return
    }

    // DuckDB: delete file, remove from registry, and clean up container directory
    if (engine === Engine.DuckDB) {
      const entry = await duckdbRegistry.get(name)
      if (entry && existsSync(entry.filePath)) {
        await unlink(entry.filePath)
      }
      await duckdbRegistry.remove(name)

      // Also remove the container directory (created by containerManager.create)
      const containerPath = paths.getContainerPath(name, { engine })
      if (existsSync(containerPath)) {
        await rm(containerPath, { recursive: true, force: true })
      }
      return
    }

    // Remote containers: only remove local metadata (no process to stop)
    if (isRemoteContainer(config)) {
      const containerPath = paths.getContainerPath(name, { engine })
      await this.safeRemoveDirectory(containerPath)
      return
    }

    // Server databases: check if running first
    const running = await processManager.isRunning(name, { engine })
    if (running && !force) {
      throw new Error(
        `Container "${name}" is running. Stop it first or use --force`,
      )
    }

    // A missing PID file cannot establish that a MariaDB data directory is
    // idle. Keep the directory if the engine cannot prove a safe stop. A
    // socket left by a dead server that refuses connections is stale.
    const mariadbSocket = join(
      paths.getContainerPath(name, { engine }),
      'mysql.sock',
    )
    if (engine === Engine.MariaDB && !isWindows()) {
      await removeStaleUnixSocket({ path: mariadbSocket, pidAlive: running })
    }
    if (
      engine === Engine.MariaDB &&
      (running ||
        existsSync(mariadbSocket) ||
        (await isTcpPortAccepting({
          port: config.port,
          host: config.bindAddress,
        })))
    ) {
      if (!force)
        throw new Error(`Check and stop MariaDB "${name}" before deleting it.`)
      const engineImpl = await loadEngine(engine)
      await engineImpl.stop(config)
    }

    // Redis and Valkey: the pid file is not proof the server is gone (it can be
    // missing while the server runs, for example bound only to ::1). Deleting
    // the directory under a live server orphans it and loses its data, so
    // require that its own server no longer holds the port. With `force`, stop
    // it first through the engine's safe stop, which saves its snapshot and
    // refuses (throwing) rather than risk data; then check again.
    if (engine === Engine.Redis || engine === Engine.Valkey) {
      const classify = () =>
        classifyKvPort({
          port: config.port,
          bindAddress: config.bindAddress,
          dataDir: paths.getContainerDataPath(name, { engine }),
        })
      let portState = await classify()
      if (portState === 'maybe' && force) {
        const engineImpl = await loadEngine(engine)
        await engineImpl.stop(config)
        portState = await classify()
      }
      if (portState === 'maybe') {
        throw new KvStopRefusedError(
          `Container "${name}" was not deleted: its port ${config.port} is held by its own server or by a listener that could not be identified, so its server may still be running. Stop it (or the process holding the port) first, then delete it.`,
        )
      }
    }

    const containerPath = paths.getContainerPath(name, { engine })
    await this.safeRemoveDirectory(containerPath)
  }

  // Removes a directory with retry logic for Windows EBUSY errors.
  // Windows may hold file handles after process termination.
  // Windows can hold file locks for 120+ seconds due to:
  // - Antivirus software scanning
  // - Windows Search indexer
  // - Memory-mapped files (SurrealDB's SurrealKV, QuestDB's columnar storage)
  // - Java JVM file handle cleanup (QuestDB)
  private async safeRemoveDirectory(dirPath: string): Promise<void> {
    const maxRetries = isWindows() ? 90 : 1 // 90 retries × 2s = 180 seconds max
    const retryDelay = 2000 // 2 seconds between retries

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        await rm(dirPath, { recursive: true, force: true })
        return // Success
      } catch (error) {
        const e = error as NodeJS.ErrnoException
        if (e.code === 'EBUSY' && attempt < maxRetries) {
          logDebug(
            `EBUSY on rmdir attempt ${attempt}/${maxRetries}, retrying in ${retryDelay}ms...`,
          )
          await new Promise((resolve) => setTimeout(resolve, retryDelay))
        } else {
          throw error
        }
      }
    }
  }

  /**
   * Duplicate a server-based container's data directory under a new name and
   * write a new container.json for it. Shared by `clone()` (full byte copy) and
   * the branch manager (copy-on-write reflink). The caller is responsible for
   * ensuring the source is in a copyable state (stopped, or a consistent
   * snapshot); this method does the mechanical copy + config rewrite only.
   *
   * File-based engines (SQLite/DuckDB) are NOT handled here — their data lives
   * in an external file tracked by a registry, so the branch manager copies the
   * file and registers a new entry directly.
   */
  async copyContainerData(options: {
    sourceName: string
    targetName: string
    /** 'cow' uses a copy-on-write reflink where the filesystem supports it; 'copy' is a full byte copy. */
    strategy: 'cow' | 'copy'
    /** Use the engine's consistent online backup instead of a filesystem copy. */
    online?: boolean
    /**
     * A point-in-time copy of the source's data directory that the caller
     * made. It is MOVED into the new container, so it must be on the same
     * filesystem; the source's other files are copied beside it.
     */
    dataCopy?: string
    /** Lineage to stamp on the new container (typically exactly one is set). */
    lineage: { clonedFrom?: string; branchParent?: string }
    /** Explicit port for the new container; when omitted, the next free port in the engine range is used. */
    port?: number
  }): Promise<{ config: ContainerConfig; method: CopyMethod }> {
    const { sourceName, targetName, strategy, lineage } = options

    // Validate target name
    if (!this.isValidName(targetName)) {
      throw new Error(
        'Container name must be alphanumeric with hyphens/underscores only',
      )
    }

    // Get source config
    const sourceConfig = await this.getConfig(sourceName)
    if (!sourceConfig) {
      throw new Error(`Source container "${sourceName}" not found`)
    }

    const { engine } = sourceConfig
    // Both branch and clone land here, and both produce a second live instance
    // off one data directory - which is exactly what CouchDB cannot survive.
    assertDataDirCopyable(engine, 'Copying a data directory')

    // Check target doesn't exist (for this engine)
    if (await this.exists(targetName, { engine })) {
      throw new Error(`Target container "${targetName}" already exists`)
    }

    // Duplicate the container directory: reflink for branches (instant where
    // the filesystem supports it), full byte copy for clones.
    const sourcePath = paths.getContainerPath(sourceName, { engine })
    const targetPath = paths.getContainerPath(targetName, { engine })

    // Copy the data directory, then write the new config. If anything fails —
    // the copy itself, reading the config back, or the engine fixup hook —
    // clean up the (possibly partial) target directory.
    let ownsOnlineTarget = false
    try {
      let method: CopyMethod = 'copy'
      if (options.dataCopy) {
        await mkdir(targetPath, { mode: 0o700 })
        ownsOnlineTarget = true
        await this.placeDataCopy({
          engine,
          sourceName,
          targetName,
          dataCopy: options.dataCopy,
        })
        method = 'reflink'
      } else if (options.online) {
        await mkdir(targetPath, { mode: 0o700 })
        ownsOnlineTarget = true
        await (
          await loadEngine(engine)
        ).copyOnlineContainerData(sourceConfig, {
          targetPath,
        })
      } else if (strategy === 'cow') {
        method = (await cloneDirectory(sourcePath, targetPath)).method
      } else {
        // Verbatim: cp otherwise rewrites a relative link to point at the source.
        await cp(sourcePath, targetPath, {
          recursive: true,
          verbatimSymlinks: true,
        })
      }

      // Copies a restore kept belong to the source, not to its copy.
      const targetData = paths.getContainerDataPath(targetName, { engine })
      const isRestoreWorkDir = (name: string) => name.startsWith('.restore-')
      const dataEntries = existsSync(targetData)
        ? await readdir(targetData)
        : []
      for (const kept of [
        join(targetPath, 'before-restore'),
        `${targetData}.before-restore`,
        `${targetData}.restoring`,
        ...(await readdir(targetPath))
          .filter(
            (name) =>
              name.includes('.interrupted-restore-') || isRestoreWorkDir(name),
          )
          .map((name) => join(targetPath, name)),
        ...dataEntries
          .filter(isRestoreWorkDir)
          .map((name) => join(targetData, name)),
      ]) {
        await rm(kept, { recursive: true, force: true })
      }

      // Update target config
      const config = await this.getConfig(targetName, { engine })
      if (!config) {
        throw new Error('Failed to read copied container config')
      }

      config.name = targetName
      config.created = new Date().toISOString()
      // A freshly copied container is not running yet, regardless of what the
      // source's persisted status said.
      config.status = 'stopped'

      // Reset lineage, then apply the requested lineage so branch and clone
      // metadata never leak into each other across repeated operations.
      delete config.clonedFrom
      delete config.branchParent
      delete config.branchedAt
      delete config.gitBranch
      if (lineage.clonedFrom) {
        config.clonedFrom = lineage.clonedFrom
      }
      if (lineage.branchParent) {
        config.branchParent = lineage.branchParent
        config.branchedAt = config.created
      }

      // Assign a port: an explicit one (stable-port git branches) or the next
      // free port in the engine's range (excluding ports used by containers).
      if (options.port !== undefined) {
        config.port = options.port
      } else {
        const engineDefaults = getEngineDefaults(engine)
        const { port } = await portManager.findAvailablePortExcludingContainers(
          {
            preferredPort: engineDefaults.defaultPort,
            portRange: engineDefaults.portRange,
            // Never reuse the source's port. Branching briefly stops a running
            // source to snapshot it; without this the source's now-free port
            // could be handed to the branch, which then fails to start once the
            // source restarts and reclaims it.
            excludePorts: [sourceConfig.port],
          },
        )
        config.port = port
      }

      await this.saveConfig(targetName, { engine }, config)

      // Let the engine fix up any identity/paths baked into the copied data
      // dir for the new name and port (e.g. ClickHouse regenerates config.xml).
      await (
        await loadEngine(engine)
      ).prepareBranchedDataDir(config, { sourceName })

      return { config, method }
    } catch (error) {
      // Clean up the copied directory on failure
      if (!(options.online || options.dataCopy) || ownsOnlineTarget) {
        await rm(targetPath, { recursive: true, force: true }).catch(() => {})
      }
      throw error
    }
  }

  private async placeDataCopy(options: {
    engine: Engine
    sourceName: string
    targetName: string
    dataCopy: string
  }): Promise<void> {
    const { engine, sourceName, targetName, dataCopy } = options
    const sourcePath = paths.getContainerPath(sourceName, { engine })
    const targetPath = paths.getContainerPath(targetName, { engine })
    const sourceData = paths.getContainerDataPath(sourceName, { engine })
    for (const entry of await readdir(sourcePath, { withFileTypes: true })) {
      const path = join(sourcePath, entry.name)
      if (path === sourceData || /\.(?:sock|pid|log)$/.test(entry.name))
        continue
      if (entry.isFile() || entry.isDirectory() || entry.isSymbolicLink())
        await cloneDirectory(path, join(targetPath, entry.name))
    }
    try {
      await fsRename(
        dataCopy,
        paths.getContainerDataPath(targetName, { engine }),
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      throw new Error(
        `The data copy "${dataCopy}" is on another filesystem than ${targetPath}. Make the copy on the same one, then try again.`,
      )
    }
  }

  async clone(
    sourceName: string,
    targetName: string,
  ): Promise<ContainerConfig> {
    // Get source config to determine the engine and verify it exists
    const sourceConfig = await this.getConfig(sourceName)
    if (!sourceConfig) {
      throw new Error(`Source container "${sourceName}" not found`)
    }

    // copyContainerData duplicates a server container's data directory.
    // File-based engines (SQLite/DuckDB) keep their data in an external file
    // tracked by a registry, which it doesn't handle — point users to branch,
    // which forks the backing file and registers a new entry.
    if (isFileBasedEngine(sourceConfig.engine)) {
      throw new Error(
        `Cloning file-based containers (${sourceConfig.engine}) is not supported. ` +
          `Use "spindb branch ${sourceName} ${targetName}" to fork it instead.`,
      )
    }

    // Clone requires a stopped source (use `spindb branch` for live sources).
    const running = await processManager.isRunning(sourceName, {
      engine: sourceConfig.engine,
    })
    if (running) {
      throw new Error(
        `Source container "${sourceName}" is running. Stop it first`,
      )
    }

    await (
      await loadEngine(sourceConfig.engine)
    ).assertFileCopyable(sourceConfig)
    const { config } = await this.copyContainerData({
      sourceName,
      targetName,
      strategy: 'copy',
      lineage: { clonedFrom: sourceName },
    })
    return config
  }

  async rename(oldName: string, newName: string): Promise<ContainerConfig> {
    // Validate new name
    if (!this.isValidName(newName)) {
      throw new Error(
        'Container name must be alphanumeric with hyphens/underscores only',
      )
    }

    // Get source config
    const sourceConfig = await this.getConfig(oldName)
    if (!sourceConfig) {
      throw new Error(`Container "${oldName}" not found`)
    }

    const { engine } = sourceConfig

    // Check target doesn't exist
    if (await this.exists(newName, { engine })) {
      throw new Error(`Container "${newName}" already exists`)
    }

    // SQLite: rename in registry and handle container directory
    if (engine === Engine.SQLite) {
      const entry = await sqliteRegistry.get(oldName)
      if (!entry) {
        throw new Error(`SQLite container "${oldName}" not found in registry`)
      }

      // Move container directory first (if it exists) - do filesystem ops before registry
      // This way if the move fails, registry is unchanged
      const oldContainerPath = paths.getContainerPath(oldName, { engine })
      const newContainerPath = paths.getContainerPath(newName, { engine })
      if (existsSync(oldContainerPath)) {
        await this.atomicMoveDirectory(oldContainerPath, newContainerPath)
      }

      // Now update registry - remove old entry and add new one with updated name.
      // Spread the existing entry so lineage fields (branchParent/branchedAt/
      // gitBranch) survive the rename instead of being dropped.
      await sqliteRegistry.remove(oldName)
      await sqliteRegistry.add({
        ...entry,
        name: newName,
      })

      // Return updated config
      return {
        ...sourceConfig,
        name: newName,
      }
    }

    // DuckDB: rename in registry and handle container directory
    if (engine === Engine.DuckDB) {
      const entry = await duckdbRegistry.get(oldName)
      if (!entry) {
        throw new Error(`DuckDB container "${oldName}" not found in registry`)
      }

      // Move container directory first (if it exists) - do filesystem ops before registry
      // This way if the move fails, registry is unchanged
      const oldContainerPath = paths.getContainerPath(oldName, { engine })
      const newContainerPath = paths.getContainerPath(newName, { engine })
      let filePath = entry.filePath
      if (existsSync(oldContainerPath)) {
        const relativeFilePath = relative(oldContainerPath, entry.filePath)
        await this.atomicMoveDirectory(oldContainerPath, newContainerPath)
        if (
          relativeFilePath !== '..' &&
          !relativeFilePath.startsWith(`..${sep}`) &&
          !isAbsolute(relativeFilePath)
        ) {
          filePath = join(newContainerPath, relativeFilePath)
        }
      }

      // Now update registry - remove old entry and add new one with updated name.
      // Spread the existing entry so lineage fields (branchParent/branchedAt/
      // gitBranch) survive the rename instead of being dropped.
      await duckdbRegistry.remove(oldName)
      await duckdbRegistry.add({
        ...entry,
        name: newName,
        filePath,
      })

      // Return updated config
      return {
        ...sourceConfig,
        name: newName,
        database: filePath,
        databases: [filePath],
      }
    }

    // Server databases: check container is not running
    const running = await processManager.isRunning(oldName, { engine })
    if (running) {
      throw new Error(`Container "${oldName}" is running. Stop it first`)
    }

    // Rename directory
    const oldPath = paths.getContainerPath(oldName, { engine })
    const newPath = paths.getContainerPath(newName, { engine })

    await this.atomicMoveDirectory(oldPath, newPath)

    // Update config with new name
    const config = await this.getConfig(newName, { engine })
    if (!config) {
      throw new Error('Failed to read renamed container config')
    }

    config.name = newName
    await this.saveConfig(newName, { engine }, config)

    // ClickHouse stores absolute paths in config.xml - regenerate with new paths
    if (engine === Engine.ClickHouse) {
      const clickhouseEngine = await loadEngine(Engine.ClickHouse)
      if ('regenerateConfig' in clickhouseEngine) {
        await (
          clickhouseEngine as {
            regenerateConfig: (name: string, port: number) => Promise<void>
          }
        ).regenerateConfig(newName, config.port)
      }
    }

    return config
  }

  // Moves a directory atomically when possible (same filesystem).
  // Falls back to copy+delete for cross-filesystem moves.
  // On Windows, retries on EBUSY errors (file handles held after process termination).
  // Windows can hold file locks for 120+ seconds due to:
  // - Antivirus software scanning
  // - Windows Search indexer
  // - Memory-mapped files (SurrealDB's SurrealKV, QuestDB's columnar storage)
  // - Java JVM file handle cleanup (QuestDB)
  private async atomicMoveDirectory(
    sourcePath: string,
    targetPath: string,
  ): Promise<void> {
    const maxRetries = isWindows() ? 90 : 1 // 90 retries × 2s = 180 seconds max
    const retryDelay = 2000 // 2 seconds between retries

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        // Try atomic rename first (only works on same filesystem)
        await fsRename(sourcePath, targetPath)
        return // Success
      } catch (error) {
        const e = error as NodeJS.ErrnoException
        if (e.code === 'EXDEV') {
          // Cross-filesystem move - fall back to copy+delete
          // Verbatim: cp otherwise rewrites a relative link to point at the source.
          await cp(sourcePath, targetPath, {
            recursive: true,
            verbatimSymlinks: true,
          })
          try {
            await rm(sourcePath, { recursive: true, force: true })
          } catch {
            // If delete fails after copy, we have duplicates
            // Try to clean up the target to avoid inconsistency
            await rm(targetPath, { recursive: true, force: true }).catch(
              () => {},
            )
            throw new Error(
              `Failed to complete move: source and target may both exist. ` +
                `Please manually remove one of: ${sourcePath} or ${targetPath}`,
            )
          }
          return // Success
        } else if (e.code === 'EBUSY' && attempt < maxRetries) {
          // Windows: file handles may still be held - retry after delay
          logDebug(
            `EBUSY on rename attempt ${attempt}/${maxRetries}, retrying in ${retryDelay}ms...`,
          )
          await new Promise((resolve) => setTimeout(resolve, retryDelay))
        } else {
          throw error
        }
      }
    }
  }

  isValidName(name: string): boolean {
    return /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name)
  }

  async addDatabase(containerName: string, database: string): Promise<void> {
    const config = await this.getConfig(containerName)
    if (!config) {
      throw new Error(`Container "${containerName}" not found`)
    }

    // Ensure databases array exists
    if (!config.databases) {
      config.databases = [config.database]
    }

    // Add if not already present
    if (!config.databases.includes(database)) {
      config.databases.push(database)
      await this.saveConfig(containerName, { engine: config.engine }, config)
    }
  }

  async removeDatabase(containerName: string, database: string): Promise<void> {
    const config = await this.getConfig(containerName)
    if (!config) {
      throw new Error(`Container "${containerName}" not found`)
    }

    // Don't remove the primary database from the array
    if (database === config.database) {
      throw new Error(
        `Cannot remove primary database "${database}" from tracking`,
      )
    }

    if (config.databases) {
      config.databases = config.databases.filter((db) => db !== database)
      await this.saveConfig(containerName, { engine: config.engine }, config)
    }
  }

  /**
   * Sync the databases array with the actual databases on the server.
   * Queries the database server for all user databases and updates the registry.
   *
   * @param containerName - The container to sync
   * @returns The updated list of databases
   * @throws Error if the container is not running or doesn't support listing databases
   */
  async syncDatabases(
    containerName: string,
    options?: SyncDatabasesOptions,
  ): Promise<string[]> {
    const { databases } = await this.syncDatabasesWithStatus(
      containerName,
      options,
    )
    return databases
  }

  /**
   * syncDatabases plus whether the server's listing lacked the primary
   * database. The registry list is unchanged either way (the primary stays
   * first, which backup and the menus rely on); `primaryMissing` is true only
   * when an engine with durable database existence listed successfully and
   * the primary was not in it.
   */
  async syncDatabasesWithStatus(
    containerName: string,
    options?: SyncDatabasesOptions,
  ): Promise<SyncDatabasesResult> {
    const config = await this.getConfig(containerName)
    if (!config) {
      throw new Error(`Container "${containerName}" not found`)
    }

    // File-based engines don't have multiple databases to sync
    if (isFileBasedEngine(config.engine)) {
      return {
        databases: config.databases || [config.database],
        primaryMissing: false,
      }
    }

    // Remote containers: return current registry (no local process to query)
    if (isRemoteContainer(config)) {
      return {
        databases: config.databases || [config.database],
        primaryMissing: false,
      }
    }

    // Container must be running to query databases
    const running = await processManager.isRunning(containerName, {
      engine: config.engine,
    })
    if (!running) {
      throw new Error(
        `Container "${containerName}" is not running. Start it first to sync databases.`,
      )
    }

    // Query the actual database server for all databases, unless the caller
    // just listed them in the same session that ensured the primary
    let actualDatabases: string[]
    try {
      if (options?.listed) {
        actualDatabases = options.listed
      } else {
        const engine = await loadEngine(config.engine)
        actualDatabases = await engine.listDatabases(config)
      }
    } catch (error) {
      // If the engine doesn't support listDatabases, return current registry
      if (error instanceof UnsupportedOperationError) {
        logDebug(
          `listDatabases not supported for ${config.engine}, skipping sync`,
        )
        return {
          databases: config.databases || [config.database],
          primaryMissing: false,
        }
      }
      throw error
    }

    const { databases, primaryMissing } = buildSyncedDatabaseList({
      engine: config.engine,
      primary: config.database,
      listed: actualDatabases,
    })

    // Update the registry
    config.databases = databases
    await this.saveConfig(containerName, { engine: config.engine }, config)

    return { databases, primaryMissing }
  }

  async getConnectionString(
    config: ContainerConfig,
    database?: string,
  ): Promise<string> {
    const engine = await loadEngine(config.engine)
    return engine.getConnectionString(config, database)
  }
}

export const containerManager = new ContainerManager()

export type SyncDatabasesOptions = {
  // A listing the caller already took from the running server
  listed?: string[]
}

export type SyncDatabasesResult = {
  databases: string[]
  primaryMissing: boolean
}

/**
 * Registry list after a sync: primary first (always, even when the server no
 * longer lists it), then the rest alphabetically. `primaryMissing` reports a
 * listing that proves the primary absent; see classifyDatabasePresence.
 */
export function buildSyncedDatabaseList(options: {
  engine: Engine
  primary: string
  listed: readonly string[]
}): SyncDatabasesResult {
  const { engine, primary, listed } = options
  const primaryMissing =
    classifyDatabasePresence({ engine, name: primary, listed }) === false

  const databases = [
    primary,
    ...listed.filter((db) => db !== primary).sort((a, b) => a.localeCompare(b)),
  ]

  return { databases, primaryMissing }
}

/**
 * Update tracking after a database rename.
 * Shared by CLI commands and interactive menu handlers.
 */
export async function updateRenameTracking(
  containerName: string,
  oldName: string,
  newName: string,
  options: { shouldDrop: boolean; isPrimaryRename: boolean },
): Promise<void> {
  const { shouldDrop, isPrimaryRename } = options

  await containerManager.addDatabase(containerName, newName)

  if (
    shouldDrop &&
    oldName !== (await containerManager.getConfig(containerName))?.database
  ) {
    await containerManager.removeDatabase(containerName, oldName)
  }

  if (isPrimaryRename) {
    await containerManager.updateConfig(containerName, { database: newName })
    if (shouldDrop) {
      const updatedConfig = await containerManager.getConfig(containerName)
      if (updatedConfig?.databases?.includes(oldName)) {
        await containerManager.removeDatabase(containerName, oldName)
      }
    }
  }
}
