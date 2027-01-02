import {
  breaksAsArgument,
  psqlScript,
  withSqlFile,
} from '../../core/windows-sql'
import { join } from 'path'
import { spawn, exec, type SpawnOptions } from 'child_process'
import { promisify } from 'util'
import { existsSync } from 'fs'
import { readFile, writeFile } from 'fs/promises'
import { BaseEngine, type ListDatabasesOptions } from '../base-engine'
import { postgresqlBinaryManager } from './binary-manager'
import { processManager } from '../../core/process-manager'
import { configManager } from '../../core/config-manager'
import { containerManager } from '../../core/container-manager'
import {
  platformService,
  isWindows,
  getWindowsSpawnOptions,
} from '../../core/platform-service'
import { paths } from '../../config/paths'
import { defaults, getEngineDefaults } from '../../config/defaults'
import { BinaryVersionNotFoundError } from '../../core/version-resolver'
import { getBinaryUrl } from './binary-urls'
import { fetchAvailableVersions, getLatestVersion } from './hostdb-releases'
import {
  SUPPORTED_MAJOR_VERSIONS,
  POSTGRESQL_VERSION_MAP,
  isCronBuildRevision,
  normalizeVersion,
} from './version-maps'
import {
  assertCompatibleFormat,
  detectBackupFormat,
  restoreBackup,
} from './restore'
import {
  configurePostgresCron,
  hasPgCron,
  isPostgresCronOptedIn,
  persistPostgresSettings,
  waitForCronPause,
} from './cron-config'
import {
  DROP_RETRY_DELAY_MS,
  buildDropDatabaseSql,
  buildTerminateConnectionsSql,
  isDatabaseInUseError,
  isDatabaseMissingError,
  isDropForceUnsupportedError,
  maintenanceDatabaseFor,
  parsePostgresMajor,
  supportsDropForce,
} from './drop-database-sql'
import { createBackup } from './backup'
import { ensurePostgresLogDefaults } from './log-config'
import { assertLibrariesPresent } from '../../core/library-env'
import {
  copyOnlinePostgresContainer,
  refreshOnlineBranchPaths,
  retargetPostgresBranchCredentials,
} from './online-branch'
import {
  validateDumpCompatibility,
  type DumpCompatibilityResult,
} from './version-validator'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import {
  assertValidDatabaseName,
  assertValidUsername,
  SpinDBError,
  ErrorCodes,
  logDebug,
} from '../../core/error-handler'
import { parseCSVToQueryResult } from '../../core/query-parser'
import { Engine } from '../../types'
import type {
  Platform,
  Arch,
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
} from '../../types'

const execAsync = promisify(exec)

/**
 * Detect connection-pooler hostnames (e.g. Neon's `ep-xxx-pooler.<region>...`).
 * Parallel dump coordinates workers with synchronized snapshots
 * (SET TRANSACTION SNAPSHOT), which transaction-pooling proxies like PgBouncer
 * reject - so --jobs > 1 needs the direct endpoint. Exported for unit testing.
 */
export function isPoolerHost(hostname: string): boolean {
  return /-pooler\./i.test(hostname) || /^pgbouncer\./i.test(hostname)
}

/**
 * Build a Windows-safe psql command string for either a file or inline SQL.
 * This is exported for unit testing.
 */
export function buildWindowsPsqlCommand(
  psqlPath: string,
  port: number,
  user: string,
  db: string,
  options: { file?: string; sql?: string },
): string {
  if (!options.file && !options.sql) {
    throw new Error('Either file or sql option must be provided')
  }

  let cmd = `"${psqlPath}" -h 127.0.0.1 -p ${port} -U ${user} -d ${db}`

  if (options.file) {
    cmd += ` -f "${options.file}"`
  } else if (options.sql) {
    // Escape double quotes in the SQL so the outer double quotes are preserved
    const escaped = options.sql.replace(/"/g, '\\"')
    cmd += ` -c "${escaped}"`
  }

  return cmd
}

export { isCronBuildRevision }

// Matches the version in a binary directory name, keeping an optional
// prerelease (alpha/beta/rc) and an optional legacy pg_cron build revision
// suffix.
export const POSTGRESQL_BIN_PATH_VERSION =
  /postgresql-(\d+(?:\.\d+)*(?:-(?:alpha|beta|rc)\.\d+)?(?:-cron\.\d+)?)/

/**
 * Newest installed same-major binary a container whose own binary is missing
 * may be healed onto. Legacy -cron.N build revisions are never candidates.
 * With requirePgCron (the database is opted into pg_cron), only binaries that
 * contain pg_cron qualify, so healing never strips an opted-in database's
 * scheduler.
 */
export function findHealableBinaryForMajor(
  majorVersion: string,
  platform: string,
  arch: string,
  options: { requirePgCron?: boolean } = {},
): { version: string; path: string } | null {
  const majorPrefix = `${majorVersion}.`
  return (
    paths
      .findInstalledBinaries('postgresql', platform, arch)
      .find(
        (entry) =>
          (entry.version.startsWith(majorPrefix) ||
            entry.version === majorVersion) &&
          !isCronBuildRevision(entry.version) &&
          (!options.requirePgCron || hasPgCron(entry.path)),
      ) ?? null
  )
}

export class PostgreSQLEngine extends BaseEngine {
  name = 'postgresql'
  displayName = 'PostgreSQL'
  defaultPort = getEngineDefaults('postgresql').defaultPort
  supportedVersions = SUPPORTED_MAJOR_VERSIONS

  async fetchAvailableVersions(): Promise<Record<string, string[]>> {
    return fetchAvailableVersions()
  }

  getPlatformInfo(): { platform: Platform; arch: Arch } {
    const info = platformService.getPlatformInfo()
    return {
      platform: info.platform,
      arch: info.arch,
    }
  }

  // Resolves version string to full version (e.g., '17' -> '17.10.0',
  // '18.6' -> '18.6.0'). Delegates to the shared resolver so create/start and
  // the binary download agree on what a version string means; a prefix that
  // resolves to nothing is returned unchanged so the download layer reports it.
  resolveFullVersion(version: string): string {
    return normalizeVersion(version)
  }

  async resolveFullVersionAsync(version: string): Promise<string> {
    // Check if already a full version
    if (/^\d+\.\d+/.test(version)) {
      return version
    }
    // Resolve from network/cache
    return getLatestVersion(version)
  }

  getBinaryPath(version: string): string {
    const fullVersion = this.resolveFullVersion(version)
    const { platform: p, arch: a } = this.getPlatformInfo()
    return paths.getBinaryPath({
      engine: 'postgresql',
      version: fullVersion,
      platform: p,
      arch: a,
    })
  }

  /**
   * Gets the binary path with self-healing fallback logic.
   *
   * If binaries for the exact version don't exist:
   * 1. Looks for any installed binaries with the same major version
   * 2. If found, uses those and optionally updates the container config
   * 3. If not found, downloads the current supported version for that major
   *
   * Legacy pg_cron build revisions (`-cron.N`) are excluded both ways: a
   * container pinned to one downloads its exact revision, and no other
   * container is healed onto one. A container opted into pg_cron is healed
   * only onto a binary that contains pg_cron (capability, not version name).
   *
   * @param version - The version from container config (e.g., "17.7.0")
   * @param containerName - Container name for config updates (optional)
   * @param onProgress - Progress callback for downloads
   * @returns Object with binPath and actualVersion (may differ from requested)
   */
  async getBinaryPathWithFallback(
    version: string,
    containerName?: string,
    onProgress?: ProgressCallback,
  ): Promise<{ binPath: string; actualVersion: string; wasHealed: boolean }> {
    const fullVersion = this.resolveFullVersion(version)
    const { platform: p, arch: a } = this.getPlatformInfo()

    // Check if exact version binaries exist
    const expectedPath = paths.getBinaryPath({
      engine: 'postgresql',
      version: fullVersion,
      platform: p,
      arch: a,
    })

    const ext = platformService.getExecutableExtension()
    const pgCtlPath = join(expectedPath, 'bin', `pg_ctl${ext}`)

    if (existsSync(pgCtlPath)) {
      return {
        binPath: expectedPath,
        actualVersion: fullVersion,
        wasHealed: false,
      }
    }

    // A pg_cron build revision is never swapped for another binary: an
    // opted-in database preloads pg_cron and cannot start without it. Download
    // the pinned revision itself and leave the container config alone.
    if (isCronBuildRevision(fullVersion)) {
      onProgress?.({
        stage: 'downloading',
        message: `Binaries for PostgreSQL ${fullVersion} not found, downloading...`,
      })
      const binPath = await this.ensureBinaries(fullVersion, onProgress)
      return { binPath, actualVersion: fullVersion, wasHealed: false }
    }

    // Binaries don't exist - try to find same major version
    const majorVersion = fullVersion.split('.')[0]

    const requirePgCron =
      containerName !== undefined &&
      (await isPostgresCronOptedIn(
        paths.getContainerDataPath(containerName, { engine: this.name }),
      ))
    const installed = findHealableBinaryForMajor(majorVersion, p, a, {
      requirePgCron,
    })

    if (installed) {
      // Found compatible binaries - verify they work
      const installedPgCtl = join(installed.path, 'bin', `pg_ctl${ext}`)
      if (existsSync(installedPgCtl)) {
        // Update container config if container name provided
        if (containerName) {
          await containerManager.updateConfig(containerName, {
            version: installed.version,
          })
        }
        return {
          binPath: installed.path,
          actualVersion: installed.version,
          wasHealed: true,
        }
      }
    }

    // An opted-in database gets its own pinned version back rather than the
    // newest build for the major, which may lack pg_cron. The pin is kept; if
    // the download still lacks pg_cron, start reports how to recover.
    // Falling back to the major default repins the database and disables
    // pg_cron, so it happens only when the registry has no such version. Any
    // other failure (network, timeout, full disk, read-only store) is rethrown
    // with the pin untouched so a retry can succeed.
    let pinnedNotFound: string | undefined
    if (requirePgCron) {
      try {
        onProgress?.({
          stage: 'downloading',
          message: `Binaries for PostgreSQL ${fullVersion} not found, downloading...`,
        })
        const binPath = await this.ensureBinaries(fullVersion, onProgress)
        return { binPath, actualVersion: fullVersion, wasHealed: false }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        if (!(error instanceof BinaryVersionNotFoundError)) {
          throw new Error(
            `Could not download PostgreSQL ${fullVersion}, the version this database is pinned to (it uses pg_cron): ${reason}. ` +
              `The database was left on ${fullVersion} with pg_cron unchanged. ` +
              `Fix the cause (network, disk space, or a writable SpinDB bin directory) and run the command again, ` +
              `or run \`spindb engines download postgresql ${fullVersion}\` first.`,
            { cause: error },
          )
        }
        pinnedNotFound = reason
        logDebug('Pinned PostgreSQL version is not in the registry', {
          version: fullVersion,
          error: reason,
        })
      }
    }

    // No compatible binaries found - download the current supported version
    const targetVersion = POSTGRESQL_VERSION_MAP[majorVersion]
    if (!targetVersion) {
      throw new Error(
        `PostgreSQL major version ${majorVersion} is not supported. ` +
          `Supported versions: ${SUPPORTED_MAJOR_VERSIONS.join(', ')}`,
      )
    }

    onProgress?.({
      stage: 'downloading',
      message: pinnedNotFound
        ? `PostgreSQL ${fullVersion} is not available from the registry (${pinnedNotFound}), downloading ${targetVersion}...`
        : `Binaries for PostgreSQL ${fullVersion} not found, downloading ${targetVersion}...`,
    })

    const binPath = await this.ensureBinaries(targetVersion, onProgress)

    // Update container config if container name provided
    if (containerName && targetVersion !== fullVersion) {
      await containerManager.updateConfig(containerName, {
        version: targetVersion,
      })
    }

    return {
      binPath,
      actualVersion: targetVersion,
      wasHealed: targetVersion !== fullVersion,
    }
  }

  getBinaryUrl(version: string, plat: Platform, arc: Arch): string {
    return getBinaryUrl(version, plat, arc)
  }

  async verifyBinary(binPath: string): Promise<boolean> {
    const { platform: p, arch: a } = this.getPlatformInfo()
    // Extract version from path like "postgresql-17.7.0-darwin-arm64", a
    // prerelease path like "postgresql-19.0.0-beta.1-darwin-arm64", or a
    // pg_cron build revision like "postgresql-18.6.0-cron.1-linux-x64".
    const match = binPath.match(POSTGRESQL_BIN_PATH_VERSION)
    if (!match) {
      throw new Error(
        `Could not extract PostgreSQL version from path: ${binPath}`,
      )
    }
    const version = match[1]
    return postgresqlBinaryManager.verify(version, p, a)
  }

  // Downloads binaries and registers all tools (server and client) in config.
  // hostdb bundles all PostgreSQL binaries for all platforms.
  async ensureBinaries(
    version: string,
    onProgress?: ProgressCallback,
  ): Promise<string> {
    const { platform: p, arch: a } = this.getPlatformInfo()
    const binPath = await postgresqlBinaryManager.ensureInstalled(
      version,
      p,
      a,
      onProgress,
    )

    // Register all binaries from downloaded package in config
    const ext = platformService.getExecutableExtension()

    // All PostgreSQL tools bundled in hostdb downloads
    const allTools = [
      // Server binaries
      'postgres',
      'pg_ctl',
      'initdb',
      // Client tools
      'psql',
      'pg_dump',
      'pg_restore',
      'pg_basebackup',
    ] as const

    for (const tool of allTools) {
      const toolPath = join(binPath, 'bin', `${tool}${ext}`)
      if (existsSync(toolPath)) {
        await configManager.setBinaryPath(tool, toolPath, 'bundled')
      }
    }

    return binPath
  }

  async isBinaryInstalled(version: string): Promise<boolean> {
    const { platform: p, arch: a } = this.getPlatformInfo()
    return postgresqlBinaryManager.isInstalled(version, p, a)
  }

  /**
   * PostgreSQL is startable on any same-major binaries, not only the exact
   * pinned patch: start() resolves through getBinaryPathWithFallback, which
   * self-heals onto an installed same-major version and repins the container.
   * Layerbase Cloud's shared binary store relies on that, so the pre-start
   * check must not demand the exact patch here.
   */
  async hasStartableBinaries(version: string): Promise<boolean> {
    return this.hasCompatibleBinaries(version)
  }

  /**
   * Check if any compatible binaries are installed for the given version.
   * Returns true if either the exact version OR any same-major-version binaries exist.
   * Backs hasStartableBinaries(), which is what the CLI asks before start.
   */
  hasCompatibleBinaries(version: string): boolean {
    const fullVersion = this.resolveFullVersion(version)
    const { platform: p, arch: a } = this.getPlatformInfo()

    // Check if exact version exists
    const expectedPath = paths.getBinaryPath({
      engine: 'postgresql',
      version: fullVersion,
      platform: p,
      arch: a,
    })

    const ext = platformService.getExecutableExtension()
    const pgCtlPath = join(expectedPath, 'bin', `pg_ctl${ext}`)

    if (existsSync(pgCtlPath)) {
      return true
    }

    if (isCronBuildRevision(fullVersion)) {
      return false
    }

    // Check if any same-major version exists
    const majorVersion = fullVersion.split('.')[0]
    return findHealableBinaryForMajor(majorVersion, p, a) !== null
  }

  supportsOnlineBranch = true

  override async assertFileCopyable(container: ContainerConfig): Promise<void> {
    await super.assertFileCopyable(container)
    const dataDir = paths.getContainerDataPath(container.name, {
      engine: this.name,
    })
    if (existsSync(join(dataDir, 'standby.signal'))) {
      throw new Error(
        `Cannot copy "${container.name}": it is a standby of another PostgreSQL server, and the copy would connect to that server and could take over its replication slot. Promote it first, or branch the primary. Nothing was changed.`,
      )
    }
  }

  async prepareBranchedDataDir(container: ContainerConfig): Promise<void> {
    await persistPostgresSettings(
      paths.getContainerDataPath(container.name, { engine: this.name }),
      {
        'cron.launch_active_jobs': 'off',
        // A copied subscription would take over the source's replication slot.
        max_logical_replication_workers: '0',
        // It would write its own WAL into the source's archive.
        archive_mode: 'off',
        archive_command: '',
      },
    )
    await retargetPostgresBranchCredentials(container)
  }

  async copyOnlineContainerData(
    source: ContainerConfig,
    options: { targetPath: string },
  ): Promise<void> {
    await copyOnlinePostgresContainer(source, options)
  }

  async initDataDir(
    containerName: string,
    version: string,
    options: Record<string, unknown> = {},
  ): Promise<string> {
    const binPath = this.getBinaryPath(version)
    const ext = platformService.getExecutableExtension()
    const initdbPath = join(binPath, 'bin', `initdb${ext}`)
    const dataDir = paths.getContainerDataPath(containerName, {
      engine: this.name,
    })

    await processManager.initdb(initdbPath, dataDir, {
      superuser: (options.superuser as string) || defaults.superuser,
    })

    // Configure max_connections after initdb creates postgresql.conf
    const maxConnections =
      (options.maxConnections as number) ||
      getEngineDefaults('postgresql').maxConnections
    await this.setConfigValue(
      dataDir,
      'max_connections',
      String(maxConnections),
    )

    return dataDir
  }

  getConfigPath(containerName: string): string {
    const dataDir = paths.getContainerDataPath(containerName, {
      engine: this.name,
    })
    return join(dataDir, 'postgresql.conf')
  }

  // Updates or appends a configuration value in postgresql.conf.
  async setConfigValue(
    dataDir: string,
    key: string,
    value: string,
  ): Promise<void> {
    const configPath = join(dataDir, 'postgresql.conf')
    let content = await readFile(configPath, 'utf8')

    // Match both commented (#key = ...) and uncommented (key = ...) lines
    const regex = new RegExp(`^#?\\s*${key}\\s*=.*$`, 'm')

    if (regex.test(content)) {
      // Update existing line (commented or not)
      content = content.replace(regex, `${key} = ${value}`)
    } else {
      // Append to end of file
      content = content.trimEnd() + `\n${key} = ${value}\n`
    }

    await writeFile(configPath, content, 'utf8')
  }

  async getConfigValue(dataDir: string, key: string): Promise<string | null> {
    const configPath = join(dataDir, 'postgresql.conf')
    const content = await readFile(configPath, 'utf8')

    // Match only uncommented lines
    const regex = new RegExp(`^${key}\\s*=\\s*(.+?)\\s*(?:#.*)?$`, 'm')
    const match = content.match(regex)

    if (match) {
      // Remove quotes if present
      return match[1].replace(/^['"]|['"]$/g, '')
    }
    return null
  }

  async start(
    container: ContainerConfig,
    onProgress?: ProgressCallback,
    options: { disableScheduledJobs?: boolean } = {},
  ): Promise<{ port: number; connectionString: string }> {
    const { name, version, port } = container

    // Check if already running (idempotent behavior)
    const alreadyRunning = await processManager.isRunning(name, {
      engine: this.name,
    })
    if (alreadyRunning) {
      if (options.disableScheduledJobs) {
        throw new Error(
          'Stop PostgreSQL before starting with scheduled jobs disabled.',
        )
      }
      return {
        port,
        connectionString: this.getConnectionString(container),
      }
    }

    // Get binary path with self-healing fallback
    const { binPath, actualVersion, wasHealed } =
      await this.getBinaryPathWithFallback(version, name, onProgress)

    if (wasHealed) {
      onProgress?.({
        stage: 'info',
        message: 'Container version updated to match available binaries',
      })
    }

    const ext = platformService.getExecutableExtension()
    const pgCtlPath = join(binPath, 'bin', `pg_ctl${ext}`)
    const dataDir = paths.getContainerDataPath(name, { engine: this.name })
    const logFile = paths.getContainerLogPath(name, { engine: this.name })

    // A system upgrade can remove a library that was there at the download.
    await assertLibrariesPresent(
      [join(binPath, 'bin', `postgres${ext}`)],
      this.displayName,
    )

    await refreshOnlineBranchPaths(dataDir)
    await configurePostgresCron({
      binPath,
      dataDir,
      database: container.database || 'postgres',
      version: actualVersion,
      onWarning: (message) => onProgress?.({ stage: 'info', message }),
    })

    try {
      await ensurePostgresLogDefaults(dataDir)
    } catch (error) {
      // Log settings are housekeeping: never block a start on them.
      logDebug('Could not apply PostgreSQL log defaults', {
        dataDir,
        error: String(error),
      })
    }

    onProgress?.({ stage: 'starting', message: 'Starting PostgreSQL...' })

    await processManager.start(pgCtlPath, dataDir, {
      port,
      logFile,
      bindAddress: container.bindAddress,
      disableScheduledJobs: options.disableScheduledJobs,
    })

    return {
      port,
      connectionString: this.getConnectionString(container),
    }
  }

  async stop(container: ContainerConfig): Promise<void> {
    const { name, version } = container

    // Get binary path with self-healing fallback (no progress callback for stop)
    const { binPath } = await this.getBinaryPathWithFallback(version, name)

    const ext = platformService.getExecutableExtension()
    const pgCtlPath = join(binPath, 'bin', `pg_ctl${ext}`)
    const dataDir = paths.getContainerDataPath(name, { engine: this.name })

    await processManager.stop(pgCtlPath, dataDir)

    // Kill pgweb if running for this container
    await this.stopPgweb(name)
  }

  async status(container: ContainerConfig): Promise<StatusResult> {
    const { name, version } = container

    // Get binary path with self-healing fallback (no progress callback for status)
    const { binPath } = await this.getBinaryPathWithFallback(version, name)

    const ext = platformService.getExecutableExtension()
    const pgCtlPath = join(binPath, 'bin', `pg_ctl${ext}`)
    const dataDir = paths.getContainerDataPath(name, { engine: this.name })

    return processManager.status(pgCtlPath, dataDir)
  }

  async detectBackupFormat(filePath: string): Promise<BackupFormat> {
    return detectBackupFormat(filePath)
  }

  assertCompatibleBackup(format: BackupFormat): void {
    assertCompatibleFormat(format)
  }

  async prepareRestore(container: ContainerConfig): Promise<void> {
    const credentials = await loadCredentials(
      container.name,
      Engine.PostgreSQL,
      getDefaultUsername(Engine.PostgreSQL),
    )
    const query = (sql: string) =>
      this.executeQuery(container, sql, {
        ...credentials,
        database: 'postgres',
      })
    const result = await query(
      "SELECT current_setting('cron.launch_active_jobs', true) AS enabled",
    )
    if (result.rows[0]?.enabled !== 'on') return
    // cron.launch_active_jobs is a SIGHUP setting, so the pause is persisted
    // and reloaded without a restart: --into-existing restores keep their live
    // connections, including those to other databases on this server.
    await query('ALTER SYSTEM SET cron.launch_active_jobs = off')
    await query('SELECT pg_reload_conf()')
    await waitForCronPause(query)
  }

  async restore(
    container: ContainerConfig,
    backupPath: string,
    options: Record<string, unknown> = {},
  ): Promise<RestoreResult> {
    const { version, port } = container
    const binPath = this.getBinaryPath(version)
    const database = (options.database as string) || container.name
    const savedCreds = await loadCredentials(
      container.name,
      Engine.PostgreSQL,
      getDefaultUsername(Engine.PostgreSQL),
    )

    await this.prepareRestore(container)

    // First create the database if it doesn't exist
    if (options.createDatabase !== false) {
      await this.createDatabase(container, database, savedCreds)
    }

    return restoreBackup(binPath, backupPath, {
      port,
      database,
      user: savedCreds?.username || defaults.superuser,
      password: savedCreds?.password,
      pgRestorePath: options.pgRestorePath as string, // Use custom path if provided
      containerVersion: version, // Pass container version for version-matched binary lookup
      ...(options as { format?: string }),
    })
  }

  getConnectionString(container: ContainerConfig, database?: string): string {
    const { port } = container
    const db = database || container.database || 'postgres'
    return `postgresql://${defaults.superuser}@127.0.0.1:${port}/${db}`
  }

  async getPsqlPath(): Promise<string> {
    const psqlPath = await configManager.getBinaryPath('psql')
    if (!psqlPath) {
      throw new Error(
        'psql not found. Download PostgreSQL binaries:\n' +
          '  spindb engines download postgresql',
      )
    }
    return psqlPath
  }

  async getPgRestorePath(): Promise<string> {
    const pgRestorePath = await configManager.getBinaryPath('pg_restore')
    if (!pgRestorePath) {
      throw new Error(
        'pg_restore not found. Download PostgreSQL binaries:\n' +
          '  spindb engines download postgresql',
      )
    }
    return pgRestorePath
  }

  async getPgDumpPath(): Promise<string> {
    const pgDumpPath = await configManager.getBinaryPath('pg_dump')
    if (!pgDumpPath) {
      throw new Error(
        'pg_dump not found. Download PostgreSQL binaries:\n' +
          '  spindb engines download postgresql',
      )
    }
    return pgDumpPath
  }

  /**
   * Get a compatible pg_dump path for dumping from a remote database
   *
   * This checks the remote database version and finds a compatible pg_dump:
   * 1. First checks if the current pg_dump is compatible
   * 2. If not, tries to find a direct path to a compatible version
   * 3. If that fails, tries to switch Homebrew links
   * 4. If all else fails, throws an error with install instructions
   */
  async getCompatiblePgDumpPath(connectionString: string): Promise<{
    path: string
    switched: boolean
    warnings: string[]
  }> {
    const warnings: string[] = []

    // Get current pg_dump path with version validation
    const { path, versionMismatch, cachedVersion, actualVersion } =
      await configManager.getBinaryPathWithVersionCheck('pg_dump')

    if (!path) {
      throw new SpinDBError(
        ErrorCodes.DEPENDENCY_MISSING,
        'pg_dump not found.',
        'fatal',
        'Download PostgreSQL binaries: spindb engines download postgresql',
      )
    }

    if (versionMismatch) {
      warnings.push(
        `pg_dump version changed on disk: ${cachedVersion} -> ${actualVersion}`,
      )
    }

    // Check compatibility with remote database
    let compatibility: DumpCompatibilityResult
    try {
      compatibility = await validateDumpCompatibility({
        connectionString,
        pgDumpPath: path,
      })
    } catch (error) {
      // Connection or version detection failed
      const e = error as Error
      throw new SpinDBError(
        ErrorCodes.CONNECTION_FAILED,
        `Failed to detect remote database version: ${e.message}`,
        'fatal',
        'Check your connection string and ensure the database is accessible.',
      )
    }

    if (compatibility.compatible) {
      return { path, switched: false, warnings }
    }

    if (
      compatibility.requiredAction === 'use_bundled' &&
      compatibility.alternativePath
    ) {
      warnings.push(
        `Using bundled PostgreSQL ${compatibility.targetMajor} pg_dump (remote DB is v${compatibility.remoteDbVersion.majorVersion})`,
      )
      return {
        path: compatibility.alternativePath,
        switched: false,
        warnings,
      }
    }

    // No bundled binary can read this server — tell the user to download one.
    throw new SpinDBError(
      ErrorCodes.VERSION_MISMATCH,
      compatibility.error ||
        `Your pg_dump version (${compatibility.localToolVersion.major}) cannot dump from PostgreSQL ${compatibility.remoteDbVersion.majorVersion}`,
      'fatal',
      `Download matching PostgreSQL client tools:\n` +
        `  spindb engines download postgresql ${compatibility.remoteDbVersion.majorVersion}`,
      { compatibility },
    )
  }

  async connect(container: ContainerConfig, database?: string): Promise<void> {
    const { port } = container
    const db = database || 'postgres'
    const psqlPath = await this.getPsqlPath()

    const spawnOptions: SpawnOptions = {
      stdio: 'inherit',
      ...getWindowsSpawnOptions(),
    }

    return new Promise((resolve, reject) => {
      const proc = spawn(
        psqlPath,
        [
          '-h',
          '127.0.0.1',
          '-p',
          String(port),
          '-U',
          defaults.superuser,
          '-d',
          db,
        ],
        spawnOptions,
      )

      proc.on('error', (err: NodeJS.ErrnoException) => {
        reject(err)
      })

      proc.on('close', () => resolve())
    })
  }

  async createDatabase(
    container: ContainerConfig,
    database: string,
    auth?: { username?: string; password?: string } | null,
  ): Promise<void> {
    assertValidDatabaseName(database)
    const { port } = container
    const psqlPath = await this.getPsqlPath()
    const user = auth?.username || defaults.superuser
    const sql = `CREATE DATABASE "${database}"`
    const args = [
      '-h',
      '127.0.0.1',
      '-p',
      String(port),
      '-U',
      user,
      '-d',
      'postgres',
      '-c',
      sql,
    ]

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(psqlPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: auth?.password
          ? { ...process.env, PGPASSWORD: auth.password }
          : process.env,
      })

      let stdout = ''
      let stderr = ''

      proc.stdout.on('data', (data: Buffer) => {
        stdout += data.toString()
      })
      proc.stderr.on('data', (data: Buffer) => {
        stderr += data.toString()
      })
      proc.on('error', reject)
      proc.on('close', (code) => {
        const output = `${stdout}\n${stderr}`.trim()
        if (code === 0 || output.includes('already exists')) {
          resolve()
          return
        }
        reject(
          new Error(output || `psql exited with code ${code ?? 'unknown'}`),
        )
      })
    })
  }

  /**
   * Run one admin statement against this server's maintenance database.
   *
   * spawn (not a shell command string) so nothing has to be quoted for cmd.exe
   * vs sh, and so the psql error text comes back on its own instead of buried
   * in exec's "Command failed: <the whole command line>" wrapper - a drop that
   * fails has to be able to say WHY.
   */
  private async runAdminStatement(
    container: ContainerConfig,
    sql: string,
    maintenanceDatabase: string,
  ): Promise<void> {
    const { port } = container
    const psqlPath = await this.getPsqlPath()

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(
        psqlPath,
        [
          '-h',
          '127.0.0.1',
          '-p',
          String(port),
          '-U',
          defaults.superuser,
          '-d',
          maintenanceDatabase,
          '-c',
          sql,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )

      let stdout = ''
      let stderr = ''
      proc.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString()
      })
      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString()
      })
      proc.on('error', reject)
      proc.on('close', (code) => {
        if (code === 0) {
          resolve()
          return
        }
        const output = `${stderr}\n${stdout}`.trim()
        reject(
          new Error(output || `psql exited with code ${code ?? 'unknown'}`),
        )
      })
    })
  }

  /**
   * Drop a database using PostgreSQL's native DROP DATABASE.
   *
   * PostgreSQL refuses the drop while any session is attached to the target
   * ("database <name> is being accessed by other users"). On 13+ that is
   * handled inside the statement with WITH (FORCE), which is the only version
   * of this that is not a race - terminating the backends first and then
   * dropping leaves a window for a pooler or the user's app to reconnect in,
   * and the drop fails again. Older servers get the two-step plus one retry.
   *
   * The connection issuing the drop always targets the maintenance database,
   * never the one being dropped.
   */
  async dropDatabase(
    container: ContainerConfig,
    database: string,
  ): Promise<void> {
    assertValidDatabaseName(database)

    const canForce = supportsDropForce(parsePostgresMajor(container.version))
    const maintenanceDatabase = maintenanceDatabaseFor(database)

    // Pre-13 only: clear the sessions in a separate statement first. On 13+
    // WITH (FORCE) does it atomically, so this round-trip is pure race.
    if (!canForce) {
      await this.terminateConnections(container, database)
    }

    const drop = (force: boolean) =>
      this.runAdminStatement(
        container,
        buildDropDatabaseSql(database, { force }),
        maintenanceDatabase,
      )

    try {
      await drop(canForce)
      return
    } catch (error) {
      const message = (error as Error).message ?? String(error)

      // Nothing to drop.
      if (isDatabaseMissingError(message)) return

      // The recorded container version claimed 13+ but the server answering is
      // older. Fall back to the two-step rather than reporting a syntax error.
      if (canForce && isDropForceUnsupportedError(message)) {
        await this.terminateConnections(container, database)
        await this.retryDropDatabase(container, database, false)
        return
      }

      // Something attached between our terminate and the drop (or FORCE lost a
      // race with a reconnecting pooler). Clear it and try once more.
      if (!isDatabaseInUseError(message)) throw error

      await new Promise((resolve) => setTimeout(resolve, DROP_RETRY_DELAY_MS))
      await this.terminateConnections(container, database)
      await this.retryDropDatabase(container, database, canForce)
    }
  }

  /** The single retry dropDatabase allows itself. */
  private async retryDropDatabase(
    container: ContainerConfig,
    database: string,
    force: boolean,
  ): Promise<void> {
    try {
      await this.runAdminStatement(
        container,
        buildDropDatabaseSql(database, { force }),
        maintenanceDatabaseFor(database),
      )
    } catch (error) {
      const message = (error as Error).message ?? String(error)
      if (isDatabaseMissingError(message)) return
      throw error
    }
  }

  /**
   * Rename a database using PostgreSQL's native ALTER DATABASE RENAME.
   * Terminates active connections first (PG requires zero connections to the target).
   */
  async renameDatabase(
    container: ContainerConfig,
    oldName: string,
    newName: string,
  ): Promise<void> {
    const systemDatabases = ['postgres', 'template0', 'template1']
    if (systemDatabases.includes(oldName)) {
      throw new Error(`Cannot rename system database: ${oldName}`)
    }
    if (systemDatabases.includes(newName)) {
      throw new Error(`Cannot rename to system database name: ${newName}`)
    }

    assertValidDatabaseName(oldName)
    assertValidDatabaseName(newName)
    const { port } = container
    const psqlPath = await this.getPsqlPath()

    // PostgreSQL requires no active connections to the database being renamed
    await this.terminateConnections(container, oldName)

    const sql = `ALTER DATABASE "${oldName}" RENAME TO "${newName}"`
    const args = [
      '-h',
      '127.0.0.1',
      '-p',
      String(port),
      '-U',
      defaults.superuser,
      '-d',
      'postgres',
      '-c',
      sql,
    ]

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(psqlPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      let stderr = ''
      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString()
      })

      proc.on('close', (code) => {
        if (code === 0) {
          resolve()
        } else {
          reject(new Error(`Failed to rename database: ${stderr.trim()}`))
        }
      })
      proc.on('error', reject)
    })
  }

  async getDatabaseSize(container: ContainerConfig): Promise<number | null> {
    const { port, database } = container
    const db = database || 'postgres'

    // Validate database name to prevent SQL injection
    assertValidDatabaseName(db)

    try {
      const psqlPath = await this.getPsqlPath()
      // Query pg_database_size for the specific database
      // On Windows, use escaped double quotes; on Unix, use single quotes
      const sql = `SELECT pg_database_size('${db}')`
      const cmd = isWindows()
        ? `"${psqlPath}" -h 127.0.0.1 -p ${port} -U ${defaults.superuser} -d postgres -t -A -c "${sql.replace(/'/g, "''")}"`
        : `"${psqlPath}" -h 127.0.0.1 -p ${port} -U ${defaults.superuser} -d postgres -t -A -c "${sql}"`
      const { stdout } = await execAsync(cmd)
      const size = parseInt(stdout.trim(), 10)
      return isNaN(size) ? null : size
    } catch {
      // Container not running or query failed
      return null
    }
  }

  /**
   * Dump a remote database to a file
   *
   * This method automatically detects the remote database version and uses
   * a compatible pg_dump binary. If the current pg_dump is incompatible,
   * it will try to find or switch to a compatible version.
   */
  async dumpFromConnectionString(
    connectionString: string,
    outputPath: string,
    options?: RemoteDumpOptions,
  ): Promise<DumpResult> {
    // Get compatible pg_dump path (may switch versions or use direct path)
    const { path: pgDumpPath, warnings } =
      await this.getCompatiblePgDumpPath(connectionString)

    const spawnOptions: SpawnOptions = {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...getWindowsSpawnOptions(),
    }

    const jobs = options?.jobs ?? 1
    if (jobs > 1) {
      // Parallel dump requires real server sessions for synchronized
      // snapshots; transaction poolers (Neon -pooler endpoints, PgBouncer)
      // break it. Fail with guidance instead of a cryptic pg_dump error.
      let hostname = ''
      try {
        hostname = new URL(connectionString).hostname
      } catch {
        // Unparseable strings get pg_dump's own error below
      }
      if (isPoolerHost(hostname)) {
        throw new Error(
          `--jobs requires a direct (non-pooler) connection: "${hostname}" looks like a connection pooler.\n` +
            '  Parallel pg_dump uses synchronized snapshots, which poolers reject.\n' +
            '  Use the direct endpoint (for Neon, remove "-pooler" from the host).',
        )
      }
    }

    return new Promise((resolve, reject) => {
      // jobs > 1 needs directory format (-Fd): pg_dump creates outputPath as a
      // directory and splits tables across `jobs` connections
      const args =
        jobs > 1
          ? [connectionString, '-Fd', '-j', String(jobs), '-f', outputPath]
          : [connectionString, '-Fc', '-f', outputPath]

      for (const table of options?.excludeTables ?? []) {
        args.push(`--exclude-table=${table}`)
      }
      for (const table of options?.excludeTableData ?? []) {
        args.push(`--exclude-table-data=${table}`)
      }

      const proc = spawn(pgDumpPath, args, spawnOptions)

      let stdout = ''
      let stderr = ''

      proc.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString()
      })

      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString()
      })

      proc.on('error', (err: NodeJS.ErrnoException) => {
        reject(err)
      })

      proc.on('close', (code) => {
        if (code === 0) {
          resolve({
            filePath: outputPath,
            stdout,
            stderr,
            code,
            warnings,
          })
        } else {
          // pg_dump failed
          const errorMessage = stderr || `pg_dump exited with code ${code}`
          reject(new Error(errorMessage))
        }
      })
    })
  }

  async backup(
    container: ContainerConfig,
    outputPath: string,
    options: BackupOptions,
  ): Promise<BackupResult> {
    return createBackup(container, outputPath, options)
  }

  async terminateConnections(
    container: ContainerConfig,
    database: string,
  ): Promise<void> {
    assertValidDatabaseName(database)

    // Terminate all connections to the database except our own, from the
    // maintenance database (a session cannot terminate itself out of the
    // database it is connected to).
    try {
      await this.runAdminStatement(
        container,
        buildTerminateConnectionsSql(database),
        maintenanceDatabaseFor(database),
      )
    } catch {
      // Ignore errors - connections may already be gone
    }
  }

  async runScript(
    container: ContainerConfig,
    options: {
      file?: string
      sql?: string
      database?: string
      quiet?: boolean
    },
  ): Promise<void> {
    if (options.sql && breaksAsArgument(options.sql)) {
      return withSqlFile(psqlScript(options.sql), (file) =>
        this.runScript(container, { ...options, sql: undefined, file }),
      )
    }

    const { port } = container
    const db = options.database || container.database || 'postgres'
    const psqlPath = await this.getPsqlPath()

    // On Windows, build a single command string and use exec to avoid
    // passing an args array with shell:true (DEP0190 and quoting issues).
    if (isWindows()) {
      const cmd = buildWindowsPsqlCommand(
        psqlPath,
        port,
        defaults.superuser,
        db,
        options,
      )
      try {
        const { stdout, stderr } = await execAsync(cmd)
        if (stdout && !options.quiet) process.stdout.write(stdout)
        if (stderr) process.stderr.write(stderr)
        return
      } catch (error) {
        const err = error as Error
        throw new Error(`psql failed: ${err.message}`)
      }
    }

    // Non-Windows: spawn directly with args (no shell)
    const args = [
      '-h',
      '127.0.0.1',
      '-p',
      String(port),
      '-U',
      defaults.superuser,
      '-d',
      db,
    ]

    if (options.file) {
      args.push('-f', options.file)
    } else if (options.sql) {
      args.push('-c', options.sql)
    } else {
      throw new Error('Either file or sql option must be provided')
    }

    const spawnOptions: SpawnOptions = {
      // quiet: drop psql's per-statement chatter (stdout) but keep its errors
      // (stderr), so a caller that owns stdout - `--json` - stays parseable
      // without losing the reason a statement failed.
      stdio: options.quiet ? ['inherit', 'ignore', 'inherit'] : 'inherit',
    }

    return new Promise((resolve, reject) => {
      const proc = spawn(psqlPath, args, spawnOptions)

      proc.on('error', (err: NodeJS.ErrnoException) => {
        reject(err)
      })

      proc.on('close', (code) => {
        if (code === 0) {
          resolve()
        } else {
          reject(new Error(`psql exited with code ${code}`))
        }
      })
    })
  }

  async executeQuery(
    container: ContainerConfig,
    query: string,
    options?: QueryOptions,
  ): Promise<QueryResult> {
    const { port } = container
    const db = options?.database || container.database || 'postgres'
    const psqlPath = await this.getPsqlPath()
    const host = options?.host ?? '127.0.0.1'
    const user = options?.username || defaults.superuser

    const useStdin = breaksAsArgument(query)

    // Use --csv for machine-readable output
    const args = [
      '-X', // Skip ~/.psqlrc to ensure deterministic CSV output
      '-h',
      host,
      '-p',
      String(port),
      '-U',
      user,
      '-d',
      db,
      '--csv',
      ...(useStdin ? ['-f', '-'] : ['-c', query]),
    ]

    // Pass password and SSL mode via env for remote containers
    const env = { ...process.env }
    if (useStdin) env.PGCLIENTENCODING = 'UTF8'
    if (options?.password) {
      env.PGPASSWORD = options.password
    }
    if (options?.ssl) {
      env.PGSSLMODE = 'require'
    }

    return new Promise((resolve, reject) => {
      const proc = spawn(psqlPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      })

      if (useStdin) proc.stdin?.end(psqlScript(query))

      let stdout = ''
      let stderr = ''

      proc.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString()
      })
      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString()
      })

      proc.on('error', (err: NodeJS.ErrnoException) => {
        reject(err)
      })

      proc.on('close', (code) => {
        if (code === 0) {
          resolve(parseCSVToQueryResult(stdout))
        } else {
          reject(new Error(stderr || `psql exited with code ${code}`))
        }
      })
    })
  }

  /**
   * List all user databases, excluding system databases (template0, template1, postgres).
   */
  async listDatabases(
    container: ContainerConfig,
    options?: ListDatabasesOptions,
  ): Promise<string[]> {
    const { port } = container
    const psqlPath = await this.getPsqlPath()

    // Query pg_database for all non-system databases
    const sql = `SELECT datname FROM pg_database WHERE datname NOT IN ('template0', 'template1', 'postgres') AND datistemplate = false ORDER BY datname`

    const args = [
      '-X', // Skip ~/.psqlrc
      '-h',
      '127.0.0.1',
      '-p',
      String(port),
      '-U',
      defaults.superuser,
      '-d',
      'postgres',
      '-t', // Tuples only (no headers)
      '-A', // Unaligned output
      '-c',
      sql,
    ]

    return new Promise((resolve, reject) => {
      const proc = spawn(psqlPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        signal: options?.signal,
      })

      let stdout = ''
      let stderr = ''

      proc.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString()
      })
      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString()
      })

      proc.on('error', (err: NodeJS.ErrnoException) => {
        reject(err)
      })

      proc.on('close', (code) => {
        if (code === 0) {
          const databases = stdout
            .trim()
            .split('\n')
            .map((db) => db.trim())
            .filter((db) => db.length > 0)
          resolve(databases)
        } else {
          reject(new Error(stderr || `psql exited with code ${code}`))
        }
      })
    })
  }

  async createUser(
    container: ContainerConfig,
    options: CreateUserOptions,
  ): Promise<UserCredentials> {
    const { username, password, database } = options
    assertValidUsername(username)
    const { port } = container
    const db = database || container.database
    if (!db) {
      throw new Error(
        'No target database specified. Provide a database name with --database or ensure the container has a default database.',
      )
    }
    assertValidDatabaseName(db)
    const psqlPath = await this.getPsqlPath()

    // Pass SQL via stdin (psql -f -) to avoid exposing passwords in process listings
    const psqlBaseArgs = [
      '-h',
      '127.0.0.1',
      '-p',
      String(port),
      '-U',
      defaults.superuser,
      '-d',
      'postgres',
      '-f',
      '-',
    ]

    const runPsqlViaStdin = (sql: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const proc = spawn(psqlPath, psqlBaseArgs, {
          stdio: ['pipe', 'pipe', 'pipe'],
          ...getWindowsSpawnOptions(),
        })

        let stderr = ''
        proc.stderr?.on('data', (data: Buffer) => {
          stderr += data.toString()
        })

        proc.on('error', reject)

        proc.on('close', (code) => {
          if (code === 0) resolve()
          else reject(new Error(stderr || `psql exited with code ${code}`))
        })

        proc.stdin?.write(sql)
        proc.stdin?.end()
      })

    // Escape username for safe identifier interpolation (defense-in-depth)
    const escapedIdent = username.replace(/"/g, '""')
    const escapedPass = password.replace(/'/g, "''")

    // Create the role with login and password
    const createRoleSql = `CREATE ROLE "${escapedIdent}" WITH LOGIN PASSWORD '${escapedPass}'`

    try {
      await runPsqlViaStdin(createRoleSql)
    } catch (error) {
      const err = error as Error
      if (err.message.includes('already exists')) {
        // User exists — update password instead
        const alterSql = `ALTER ROLE "${escapedIdent}" WITH PASSWORD '${escapedPass}'`
        await runPsqlViaStdin(alterSql)
      } else {
        throw error
      }
    }

    // Grant all privileges on the target database
    const grantSql = `GRANT ALL PRIVILEGES ON DATABASE "${db}" TO "${escapedIdent}"`
    await runPsqlViaStdin(grantSql)

    const connectionString = `postgresql://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${db}`

    return {
      username,
      password,
      connectionString,
      engine: container.engine,
      container: container.name,
      database: db,
    }
  }
}

export const postgresqlEngine = new PostgreSQLEngine()
