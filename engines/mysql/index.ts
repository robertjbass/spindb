/**
 * MySQL Engine implementation
 * Manages MySQL database containers using pre-built binaries from hostdb
 */

import { assertLibrariesPresent } from '../../core/library-env'
import { breaksAsArgument, withSqlFile } from '../../core/windows-sql'
import { normalizeRemoteDumpDefiners } from '../../core/mysql-import-definers'
import {
  copyStoredCode,
  storedCodeNotCopied,
} from '../../core/mysql-stored-code'
import { spawn, exec, execFile, type SpawnOptions } from 'child_process'
import { promisify } from 'util'
import { existsSync, createReadStream } from 'fs'
import { mkdir, writeFile, readFile, unlink, rm } from 'fs/promises'
import { join } from 'path'
import { BaseEngine, type ListDatabasesOptions } from '../base-engine'
import { paths } from '../../config/paths'
import { getEngineDefaults } from '../../config/defaults'
import { memoryBudgetArgs } from '../../core/memory-budget'
import {
  platformService,
  isWindows,
  getWindowsSpawnOptions,
} from '../../core/platform-service'
import { configManager } from '../../core/config-manager'
import { containerManager } from '../../core/container-manager'
import { processManager } from '../../core/process-manager'
import { newServerId } from '../mariadb/branch-isolation'
import {
  assertIsolatable,
  findExternalFile,
  isExternalFile,
  isolateCopiedDataDir,
} from './branch-isolation'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import {
  logDebug,
  logWarning,
  ErrorCodes,
  SpinDBError,
  assertValidDatabaseName,
  assertValidUsername,
} from '../../core/error-handler'
import { trackDumpProcess } from '../../core/temp-dump-cleanup'
import { mysqlBinaryManager } from './binary-manager'
import { getBinaryUrl } from './binary-urls'
import {
  fetchAvailableVersions,
  getLatestVersion,
  fetchDeprecatedVersions,
} from './hostdb-releases'
import { SUPPORTED_MAJOR_VERSIONS, FALLBACK_VERSION_MAP } from './version-maps'
import { resolveEngineVersion } from '../../core/version-resolver'
import {
  assertCompatibleFormat,
  detectBackupFormat as detectBackupFormatImpl,
  restoreBackup,
  parseConnectionString,
} from './restore'
import { createBackup } from './backup'
import {
  describeMysqlConversion,
  normalizeMariaDbDumpFile,
  normalizeMariaDbDumpForMysql,
  totalRewrites,
  type DumpNormalizationCounts,
} from './dump-normalize'
import { buildMariaDbRemoteDumpArgs } from '../mariadb/index'
import { findMariaDbClientPluginDir } from '../mariadb/client-plugins'
import { mariadbBinaryManager } from '../mariadb/binary-manager'
import {
  probeMysqlFamilyServer,
  type MysqlFamilyServer,
} from '../../core/server-handshake'
import { resolveBundledMysqlFamilyBinary } from '../../core/mysql-family-binary-resolver'
import { assertDataDirVersionMatches } from '../../core/mysql-family-datadir-version'
import { pollUntilReady } from '../../core/readiness-poll'
import {
  Engine,
  Platform,
  type Arch,
  type ContainerConfig,
  type ProgressCallback,
  type BackupFormat,
  type BackupOptions,
  type BackupResult,
  type RestoreResult,
  type DumpResult,
  type RemoteDumpOptions,
  type StatusResult,
  type QueryResult,
  type QueryOptions,
  type CreateUserOptions,
  type UserCredentials,
} from '../../types'
import { parseTSVToQueryResult } from '../../core/query-parser'

const execFileAsync = promisify(execFile)

const ENGINE = 'mysql'
const engineDef = getEngineDefaults(ENGINE)
// Wall-clock deadline that covers the former budget, which counted 60
// pings 0.5 s apart plus each ping's own time (36 s or more), so a slow cold
// start that used to succeed still does. It only matters on a start that is
// not answering.
const START_READY_TIMEOUT_MS = 60_000

type LocalMySqlAuth = {
  user: string
  password?: string
}

function buildMysqlEnv(password?: string): NodeJS.ProcessEnv {
  const env = { ...process.env }
  if (password !== undefined) {
    env.MYSQL_PWD = password
  } else {
    delete env.MYSQL_PWD
  }
  return env
}

/**
 * Build a Windows-safe mysql command string for either a file or inline SQL.
 * This is exported for unit testing.
 */
export function buildWindowsMysqlCommand(
  mysqlPath: string,
  port: number,
  user: string,
  db: string,
  options: { file?: string; sql?: string },
): string {
  if (!options.file && !options.sql) {
    throw new Error('Either file or sql option must be provided')
  }

  let cmd = `"${mysqlPath}" -h 127.0.0.1 -P ${port} -u ${user} ${db}`

  if (options.file) {
    // Redirection requires shell, so use < operator
    cmd += ` < "${options.file}"`
  } else if (options.sql) {
    const escaped = options.sql.replace(/"/g, '\\"')
    cmd += ` -e "${escaped}"`
  }

  return cmd
}

/**
 * Build a platform-safe mysql command string with SQL inline.
 * On Unix, uses single quotes to prevent shell interpretation of backticks.
 * On Windows, uses double quotes (backticks are literal in cmd.exe).
 * This is exported for unit testing.
 */
export function buildMysqlInlineCommand(
  mysqlPath: string,
  port: number,
  user: string,
  sql: string,
  options: { database?: string } = {},
): string {
  const dbArg = options.database ? ` ${options.database}` : ''

  if (isWindows()) {
    // Windows: use double quotes, escape inner double quotes
    const escaped = sql.replace(/"/g, '\\"')
    return `"${mysqlPath}" -h 127.0.0.1 -P ${port} -u ${user}${dbArg} -e "${escaped}"`
  } else {
    // Unix: use single quotes to prevent backtick interpretation
    // Escape any single quotes in the SQL by ending the string, adding escaped quote, starting new string
    const escaped = sql.replace(/'/g, "'\\''")
    return `"${mysqlPath}" -h 127.0.0.1 -P ${port} -u ${user}${dbArg} -e '${escaped}'`
  }
}

/**
 * Build the mysqldump argument list for a dump taken from a remote connection
 * string. Exported for unit testing: the flags are the whole contract here, so
 * the test asserts the built array rather than running mysqldump.
 *
 * Three flags matter beyond the connection details:
 * - `--set-gtid-purged=OFF` keeps `SET @@GLOBAL.GTID_PURGED` out of the dump.
 *   A GTID-enabled source (Aiven documents requiring this flag; managed MySQL
 *   generally) otherwise writes a statement only a superuser can replay, so
 *   the restore fails on the target.
 * - `--single-transaction` takes the dump inside one consistent InnoDB
 *   snapshot instead of locking the source tables while it reads them.
 * - `--column-statistics=0` stops mysqldump from reading
 *   `information_schema.COLUMN_STATISTICS`, a table that exists only in MySQL.
 *   The source of a remote dump is not always MySQL: converting a MariaDB
 *   database to MySQL runs this mysqldump against a MariaDB server, which has
 *   no such table, so the dump aborts before it writes anything. The flag only
 *   omits histogram statements, which are not restorable into a fresh target
 *   anyway, so nothing is lost when the source really is MySQL.
 *
 * `--compression-algorithms=zlib` compresses the dump on the wire. This
 * builder only serves a dump taken from a connection string, which in
 * Layerbase Cloud means pulling a customer's source database across the
 * internet: row data compresses heavily, and an import that could not finish
 * inside its deadline at 250 KB/s is the reason the flag is here. The local
 * backup path does not use this builder, so it does not pay the CPU cost for
 * nothing. Compression is negotiated during the handshake, so a server without
 * the capability keeps the connection uncompressed rather than failing. The
 * older `-C, --compress` does the same thing but has been deprecated since
 * MySQL 8.0.18 and prints a deprecation warning on stderr, which the restore
 * paths parse; every mysqldump spindb ships is 8.0.40 or newer, so the
 * non-deprecated form is always available. MariaDB's client has no
 * `--compression-algorithms` at all, which is why its builder passes
 * `--compress` instead.
 *
 * All four flags are mysqldump-only. `--set-gtid-purged` and
 * `--column-statistics` are both rejected outright by mariadb-dump, so MariaDB
 * builds its own arguments in `engines/mariadb/index.ts` and must never reuse
 * this builder. Every mysqldump spindb ships is 8.0.40 or newer (see
 * `engines/mysql/version-maps.ts`), well past the 8.0.2 that introduced
 * `--column-statistics`, so the flag needs no version guard.
 */
export function buildMysqlRemoteDumpArgs(options: {
  host: string
  port: string
  user: string
  database: string
  outputPath: string
  excludeTables?: string[]
}): string[] {
  const { host, port, user, database, outputPath, excludeTables } = options

  return [
    '-h',
    host,
    '-P',
    port,
    '-u',
    user,
    '--single-transaction', // Consistent snapshot without locking the source
    '--set-gtid-purged=OFF', // Allows restoring to different MySQL instances
    '--column-statistics=0', // Source may be MariaDB, which has no COLUMN_STATISTICS
    '--compression-algorithms=zlib', // Compress the dump on the wire; negotiated
    '--result-file',
    outputPath,
    // mysqldump requires db-qualified names; qualify bare names with the
    // database being dumped
    ...(excludeTables ?? []).map(
      (table) =>
        `--ignore-table=${table.includes('.') ? table : `${database}.${table}`}`,
    ),
    // Ends the options: a name from a URL may start with a dash
    '--',
    database,
  ]
}

export class MySQLEngine extends BaseEngine {
  name = ENGINE
  displayName = 'MySQL'
  defaultPort = engineDef.defaultPort
  supportedVersions = SUPPORTED_MAJOR_VERSIONS

  private async getLocalAdminAuth(
    containerName: string,
  ): Promise<LocalMySqlAuth> {
    const savedCreds = await loadCredentials(
      containerName,
      Engine.MySQL,
      getDefaultUsername(Engine.MySQL),
    )

    return {
      user: savedCreds?.username || engineDef.superuser,
      password: savedCreds?.password,
    }
  }

  // Prefer the client shipped beside the server this container runs: the
  // globally registered client can be missing or pruned from config.json.
  private async getContainerClientPath(
    container: ContainerConfig,
  ): Promise<string> {
    const ext = platformService.getExecutableExtension()
    const bundled = join(
      this.getBinaryPath(container.version),
      'bin',
      `mysql${ext}`,
    )
    if (existsSync(bundled)) return bundled
    return this.getMysqlClientPath()
  }

  private async pingLocalAdmin(container: ContainerConfig): Promise<void> {
    const { port } = container
    const mysql = await this.getContainerClientPath(container)
    const auth = await this.getLocalAdminAuth(container.name)

    await execFileAsync(
      mysql,
      [
        '-h',
        '127.0.0.1',
        '-P',
        String(port),
        '-u',
        auth.user,
        '-N',
        '-e',
        'SELECT 1',
      ],
      {
        env: buildMysqlEnv(auth.password),
      },
    )
  }

  private async shutdownLocalAdmin(container: ContainerConfig): Promise<void> {
    const { port } = container
    const mysql = await this.getContainerClientPath(container)
    const auth = await this.getLocalAdminAuth(container.name)

    await execFileAsync(
      mysql,
      [
        '-h',
        '127.0.0.1',
        '-P',
        String(port),
        '-u',
        auth.user,
        '-N',
        '-e',
        'SHUTDOWN',
      ],
      {
        env: buildMysqlEnv(auth.password),
        timeout: 5000,
      },
    )
  }

  async fetchAvailableVersions(): Promise<Record<string, string[]>> {
    return fetchAvailableVersions()
  }

  async fetchDeprecatedVersions(): Promise<Set<string>> {
    return fetchDeprecatedVersions()
  }

  getPlatformInfo(): { platform: Platform; arch: Arch } {
    const info = platformService.getPlatformInfo()
    return {
      platform: info.platform,
      arch: info.arch,
    }
  }

  // Resolves a full version, major, or any version prefix ('8' -> '8.4.11',
  // '8.0' -> '8.0.40'). Delegates to the shared resolver so create/start and
  // the binary download agree on what a version string means.
  resolveFullVersion(version: string): string {
    const resolved = resolveEngineVersion(this.name, version)
    if (resolved) return resolved

    const availableVersions = Object.keys(FALLBACK_VERSION_MAP).join(', ')
    logWarning(
      `Unknown MySQL version "${version}". Available versions: ${availableVersions}. ` +
        `Using it as-is, which may not exist.`,
    )
    return version
  }

  async resolveFullVersionAsync(version: string): Promise<string> {
    if (/^\d+\.\d+\.\d+/.test(version)) {
      return version
    }
    return getLatestVersion(version)
  }

  getBinaryPath(version: string): string {
    const fullVersion = this.resolveFullVersion(version)
    const { platform: p, arch: a } = this.getPlatformInfo()
    return paths.getBinaryPath({
      engine: 'mysql',
      version: fullVersion,
      platform: p,
      arch: a,
    })
  }

  getBinaryUrl(version: string, plat: Platform, arc: Arch): string {
    return getBinaryUrl(version, plat, arc)
  }

  /**
   * Verify MySQL binaries are installed and working.
   *
   * **Prefer passing `version` explicitly** - the fallback path extraction is fragile.
   *
   * When `version` is provided, verification uses it directly. Otherwise, the method
   * attempts to extract a semver-like pattern (`\d+\.\d+\.\d+`) from the basename of
   * `binPath` (e.g., "mysql-8.0.40-darwin-arm64" → "8.0.40"). This fallback can fail
   * if the path doesn't follow the expected naming convention, resulting in false negatives.
   *
   * Platform and architecture are derived internally via `getPlatformInfo()`.
   * Verification is delegated to `mysqlBinaryManager.verify(version, platform, arch)`.
   *
   * @param binPath - Path to the binary directory (used for fallback version extraction)
   * @param version - Explicit version string (e.g., "8.0.40", "9.5.0"). Always pass this
   *   when available to avoid relying on path-based extraction.
   * @returns `true` if binaries are verified, `false` if verification fails or version
   *   cannot be determined
   *
   * @example
   * // Preferred: pass version explicitly
   * await engine.verifyBinary('/path/to/mysql-8.0.40-darwin-arm64', '8.0.40')
   *
   * // Fallback: version extracted from path (less reliable)
   * await engine.verifyBinary('/path/to/mysql-8.0.40-darwin-arm64')
   */
  async verifyBinary(binPath: string, version?: string): Promise<boolean> {
    const { platform: p, arch: a } = this.getPlatformInfo()

    // Use explicit version if provided
    if (version) {
      return mysqlBinaryManager.verify(version, p, a)
    }

    // Fallback: extract version from path (less reliable)
    // Matches patterns like mysql-8.0.40-darwin-arm64 or mysql-9.0.0-linux-x64
    const basename = binPath.split('/').pop() || binPath.split('\\').pop() || ''
    const versionMatch = basename.match(/\b(\d+\.\d+\.\d+)\b/)
    if (!versionMatch) {
      logDebug(`Could not extract version from binary path: ${binPath}`)
      return false
    }
    logDebug(
      `Extracted version ${versionMatch[1]} from path (prefer explicit version)`,
    )
    return mysqlBinaryManager.verify(versionMatch[1], p, a)
  }

  async ensureBinaries(
    version: string,
    onProgress?: ProgressCallback,
  ): Promise<string> {
    const { platform: p, arch: a } = this.getPlatformInfo()
    const binPath = await mysqlBinaryManager.ensureInstalled(
      version,
      p,
      a,
      onProgress,
    )

    // Register all MySQL binaries from downloaded package
    const ext = platformService.getExecutableExtension()
    const tools = ['mysqld', 'mysqladmin', 'mysql', 'mysqldump'] as const

    for (const tool of tools) {
      const toolPath = join(binPath, 'bin', `${tool}${ext}`)
      if (existsSync(toolPath)) {
        await configManager.setBinaryPath(tool, toolPath, 'bundled')
      }
    }

    return binPath
  }

  async isBinaryInstalled(version: string): Promise<boolean> {
    const { platform: p, arch: a } = this.getPlatformInfo()
    return mysqlBinaryManager.isInstalled(version, p, a)
  }

  async initDataDir(
    containerName: string,
    version: string,
    _options: Record<string, unknown> = {},
  ): Promise<string> {
    const binPath = this.getBinaryPath(version)
    const ext = platformService.getExecutableExtension()
    const dataDir = paths.getContainerDataPath(containerName, {
      engine: ENGINE,
    })

    let createdDataDir = false

    if (!existsSync(dataDir)) {
      await mkdir(dataDir, { recursive: true })
      createdDataDir = true
    }

    const cleanupOnFailure = async () => {
      if (createdDataDir) {
        try {
          await rm(dataDir, { recursive: true, force: true })
          logDebug(`Cleaned up data directory after init failure: ${dataDir}`)
        } catch (cleanupErr) {
          logDebug(
            `Failed to clean up data directory: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
          )
        }
      }
    }

    // MySQL uses mysqld --initialize-insecure
    const mysqld = join(binPath, 'bin', `mysqld${ext}`)

    if (!existsSync(mysqld)) {
      await cleanupOnFailure()
      throw new Error(
        `MySQL server binary not found in ${binPath}/bin/.\n` +
          'Re-download the MySQL binaries: spindb engines download mysql',
      )
    }

    try {
      await assertLibrariesPresent([mysqld], 'MySQL')
    } catch (error) {
      await cleanupOnFailure()
      throw error
    }

    // MySQL initialization
    // --initialize-insecure creates root user without password (for local dev)
    const logFile = paths.getContainerLogPath(containerName, { engine: ENGINE })
    if (isWindows()) {
      // On Windows, use exec with properly quoted command
      const cmd = `"${mysqld}" --initialize-insecure --datadir="${dataDir}" --log-error="${logFile}"`

      return new Promise((resolve, reject) => {
        exec(cmd, { timeout: 120000 }, async (error, stdout, stderr) => {
          if (error) {
            await cleanupOnFailure()
            reject(
              new Error(
                `MySQL initialization failed with code ${error.code}: ${stderr || stdout || error.message}`,
              ),
            )
          } else {
            resolve(dataDir)
          }
        })
      })
    }

    // Unix path - use spawn without shell
    // --user: Required for non-root, but when running as root we can skip it to avoid
    //         needing a dedicated 'mysql' user to exist on the system
    const isRunningAsRoot = process.getuid?.() === 0
    const args = [
      '--initialize-insecure',
      `--datadir=${dataDir}`,
      `--basedir=${binPath}`,
      `--log-error=${logFile}`,
    ]

    // Only add --user when not running as root
    // When running as root, mysqld --initialize-insecure works without specifying a user
    if (!isRunningAsRoot && process.env.USER) {
      args.push(`--user=${process.env.USER}`)
    }

    // Timeout for initialization (same as Windows path)
    const INIT_TIMEOUT_MS = 120000

    return new Promise((resolve, reject) => {
      let settled = false
      let timeoutId: NodeJS.Timeout | null = null

      const proc = spawn(mysqld, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      let stdout = ''
      let stderr = ''

      // Set up timeout
      timeoutId = setTimeout(async () => {
        if (settled) return
        settled = true

        // Kill the process
        try {
          proc.kill('SIGKILL')
        } catch {
          // Ignore errors if process already exited
        }

        await cleanupOnFailure()
        reject(
          new Error(
            `MySQL initialization timed out after ${INIT_TIMEOUT_MS / 1000}s. Check logs at: ${logFile}`,
          ),
        )
      }, INIT_TIMEOUT_MS)

      proc.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString()
      })
      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString()
      })

      proc.on('close', async (code) => {
        if (settled) return
        settled = true

        if (timeoutId) {
          clearTimeout(timeoutId)
          timeoutId = null
        }

        if (code === 0) {
          resolve(dataDir)
        } else {
          await cleanupOnFailure()
          reject(
            new Error(
              `MySQL initialization failed with code ${code}: ${stderr || stdout}`,
            ),
          )
        }
      })

      proc.on('error', async (err) => {
        if (settled) return
        settled = true

        if (timeoutId) {
          clearTimeout(timeoutId)
          timeoutId = null
        }

        await cleanupOnFailure()
        reject(err)
      })
    })
  }

  override async assertFileCopyable(container: ContainerConfig): Promise<void> {
    await super.assertFileCopyable(container)
    await assertIsolatable(
      paths.getContainerDataPath(container.name, { engine: ENGINE }),
    )
    await this.assertNoExternalFile(container)
  }

  private async assertNoExternalFile(container: ContainerConfig) {
    const { name } = container
    const dataDir = paths.getContainerDataPath(name, { engine: ENGINE })
    const shared =
      "keeps its data outside the container's folder, so the copy would share it with the original"
    if (await processManager.isRunning(name, { engine: ENGINE })) {
      let files: string[] | null = null
      try {
        const { rows } = await this.executeQuery(
          container,
          'SELECT FILE_NAME AS file FROM information_schema.FILES',
          { database: 'mysql' },
        )
        files = rows.map((row) => String(row.file))
      } catch (error) {
        logDebug(`Could not list the files of "${name}": ${String(error)}`)
      }
      if (files) {
        const external = files.find((file) => isExternalFile(file, dataDir))
        if (!external) return
        throw new Error(
          `Cannot copy "${name}": ${external} ${shared}. Move that table or tablespace into the data folder, then try again. Nothing was changed.`,
        )
      }
    }
    const external = await findExternalFile(dataDir)
    if (external) {
      throw new Error(
        `Cannot copy "${name}": ${external} ${shared}. Start "${name}", move that table or tablespace into the data folder, then try again. Nothing was changed.`,
      )
    }
  }

  async prepareBranchedDataDir(container: ContainerConfig): Promise<void> {
    container.serverId = newServerId()
    await containerManager.saveConfig(
      container.name,
      { engine: ENGINE },
      container,
    )
    await isolateCopiedDataDir(
      paths.getContainerDataPath(container.name, { engine: ENGINE }),
      container.serverId,
    )
  }

  async start(
    container: ContainerConfig,
    onProgress?: ProgressCallback,
  ): Promise<{ port: number; connectionString: string }> {
    const { name, port, version } = container

    const alreadyRunning = await this.isRunning(name)
    if (alreadyRunning) {
      return {
        port,
        connectionString: this.getConnectionString(container),
      }
    }

    const dataDir = paths.getContainerDataPath(name, { engine: ENGINE })

    // Same hazard as MariaDB: a newer mysqld upgrades the data directory in
    // place on first boot. MySQL 8+ records no mysql_upgrade_info file, so
    // this is a no-op there and covers 5.7-era data directories.
    await assertDataDirVersionMatches({
      engineLabel: 'MySQL',
      containerName: name,
      configuredVersion: version,
      dataDir,
    })

    const binPath = this.getBinaryPath(version)
    const ext = platformService.getExecutableExtension()
    const mysqld = join(binPath, 'bin', `mysqld${ext}`)

    if (!existsSync(mysqld)) {
      throw new Error(
        `MySQL server binary not found in ${binPath}/bin/.\n` +
          'Re-download the MySQL binaries: spindb engines download mysql',
      )
    }

    await assertLibrariesPresent(
      [mysqld, await this.getContainerClientPath(container)],
      'MySQL',
    )

    const logFile = paths.getContainerLogPath(name, { engine: ENGINE })
    const pidFile = paths.getContainerPidPath(name, { engine: ENGINE })
    const { platform } = platformService.getPlatformInfo()

    onProgress?.({ stage: 'starting', message: 'Starting MySQL...' })

    const args = [
      `--datadir=${dataDir}`,
      `--port=${port}`,
      `--pid-file=${pidFile}`,
      `--log-error=${logFile}`,
      `--bind-address=${container.bindAddress ?? '127.0.0.1'}`,
      `--max-connections=${engineDef.maxConnections}`,
      '--host-cache-size=0',
    ]
    // The settings that keep a copy apart are in mysqld-auto.cnf, which an
    // option file can switch off. The command line wins over option files.
    // The scheduler starts before mysqld-auto.cnf switches it, so a due event
    // could run once; a saved ON (`SET PERSIST`) still wins over this.
    if (container.serverId) {
      args.push('--persisted-globals-load=ON', '--event-scheduler=OFF')
    }

    // Engine-agnostic memory budget (persisted on the container, set via
    // `spindb create --memory-budget-mb`). No-op when unset.
    args.push(...memoryBudgetArgs(container.engine, container.memoryBudgetMb))

    if (platform !== Platform.Win32) {
      const socketFile = join(
        paths.getContainerPath(name, { engine: ENGINE }),
        'mysql.sock',
      )
      args.push(`--socket=${socketFile}`)
    }

    let proc: ReturnType<typeof spawn> | null = null

    if (isWindows()) {
      proc = spawn(mysqld, args, {
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
        windowsHide: true,
      })

      proc.unref()
    } else {
      proc = spawn(mysqld, args, {
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
      })
      proc.unref()
    }

    return new Promise((resolve, reject) => {
      // Track whether we've already settled the promise to avoid race conditions
      let settled = false

      const errorHandler = (err: Error) => {
        if (settled) return
        settled = true
        if (proc) {
          proc.removeListener('error', errorHandler)
        }
        reject(err)
      }

      if (proc) {
        proc.on('error', errorHandler)
      }

      void (async () => {
        if (proc && proc.pid) {
          try {
            await writeFile(pidFile, String(proc.pid))
          } catch (error) {
            logDebug(`Could not write PID file: ${error}`)
          }
        }

        const ready = await pollUntilReady(
          async () => {
            await this.pingLocalAdmin(container)
            return true
          },
          { timeoutMs: START_READY_TIMEOUT_MS, shouldStop: () => settled },
        )
        if (settled) return
        settled = true
        if (proc) {
          proc.removeListener('error', errorHandler)
        }
        if (ready) {
          resolve({
            port,
            connectionString: this.getConnectionString(container),
          })
        } else {
          reject(new Error('MySQL failed to start within timeout'))
        }
      })()
    })
  }

  private async isRunning(containerName: string): Promise<boolean> {
    const pidFile = paths.getContainerPidPath(containerName, { engine: ENGINE })
    if (!existsSync(pidFile)) {
      return false
    }

    try {
      const pid = parseInt(await readFile(pidFile, 'utf8'), 10)
      return platformService.isProcessRunning(pid)
    } catch {
      return false
    }
  }

  async stop(container: ContainerConfig): Promise<void> {
    const { name, port } = container
    const pidFile = paths.getContainerPidPath(name, { engine: ENGINE })

    logDebug(`Stopping MySQL container "${name}" on port ${port}`)

    const pid = await this.getValidatedPid(pidFile)
    if (pid === null) {
      logDebug('No valid PID, checking if MySQL is responding on port')
      try {
        await this.pingLocalAdmin(container)
      } catch {
        logDebug('MySQL not responding, nothing to stop')
        return
      }

      logWarning(`MySQL responding on port ${port} but no valid PID file`)
      const gracefulSuccess = await this.gracefulShutdown(container)
      if (!gracefulSuccess) {
        throw new SpinDBError(
          ErrorCodes.PROCESS_STOP_TIMEOUT,
          `MySQL on port ${port} responded to ping but did not shut down cleanly`,
          'error',
          'Check credentials and stop the process manually if it is still running.',
        )
      }
      return
    }

    const gracefulSuccess = await this.gracefulShutdown(container, pid)
    if (gracefulSuccess) {
      await this.cleanupPidFile(pidFile)
      logDebug('MySQL stopped gracefully')
      return
    }

    await this.forceKillWithEscalation(pid, pidFile)
  }

  private async getValidatedPid(pidFile: string): Promise<number | null> {
    if (!existsSync(pidFile)) {
      logDebug('PID file does not exist')
      return null
    }

    try {
      const content = await readFile(pidFile, 'utf8')
      const pid = parseInt(content.trim(), 10)

      if (isNaN(pid) || pid <= 0) {
        logWarning(`PID file contains invalid value: "${content.trim()}"`)
        await this.cleanupPidFile(pidFile)
        return null
      }

      if (platformService.isProcessRunning(pid)) {
        logDebug(`Validated PID ${pid}`)
        return pid
      } else {
        logWarning(`PID file references non-existent process ${pid}`)
        await this.cleanupPidFile(pidFile)
        return null
      }
    } catch (error) {
      const e = error as NodeJS.ErrnoException
      if (e.code !== 'ENOENT') {
        logWarning(`Failed to read PID file: ${e.message}`)
      }
      return null
    }
  }

  private async gracefulShutdown(
    container: ContainerConfig,
    pid?: number,
    timeoutMs = 30000,
  ): Promise<boolean> {
    try {
      logDebug('Attempting authenticated MySQL shutdown')
      await this.shutdownLocalAdmin(container)
    } catch (error) {
      const e = error as Error
      logDebug(`Authenticated shutdown failed: ${e.message}`)
      if (pid) {
        try {
          await platformService.terminateProcess(pid, false)
        } catch (terminateError) {
          const termErr = terminateError as NodeJS.ErrnoException
          // ESRCH means process doesn't exist - it's already gone
          if (termErr.code === 'ESRCH') {
            logDebug(`Process ${pid} already terminated (ESRCH)`)
            return true
          }
          logDebug(`terminateProcess failed for PID ${pid}: ${termErr.message}`)
          return false
        }
      }
      return false
    }

    if (pid) {
      const startTime = Date.now()
      const checkIntervalMs = 200

      while (Date.now() - startTime < timeoutMs) {
        if (!platformService.isProcessRunning(pid)) {
          logDebug(`Process ${pid} terminated after graceful shutdown`)
          return true
        }
        await this.sleep(checkIntervalMs)
      }

      logDebug(`Graceful shutdown timed out after ${timeoutMs}ms`)
      return false
    }

    return true
  }

  private async forceKillWithEscalation(
    pid: number,
    pidFile: string,
  ): Promise<void> {
    logWarning(`Graceful shutdown failed, force killing process ${pid}`)

    try {
      await platformService.terminateProcess(pid, false)
      await this.sleep(2000)

      if (!platformService.isProcessRunning(pid)) {
        logDebug(`Process ${pid} terminated after graceful signal`)
        await this.cleanupPidFile(pidFile)
        return
      }
    } catch (error) {
      const e = error as NodeJS.ErrnoException
      if (e.code === 'ESRCH') {
        await this.cleanupPidFile(pidFile)
        return
      }
      logDebug(`Graceful termination failed: ${e.message}`)
    }

    const { platform } = platformService.getPlatformInfo()
    const killCmd = platform === Platform.Win32 ? 'taskkill /F' : 'kill -9'
    logWarning(`Escalating to force kill for process ${pid}`)
    try {
      await platformService.terminateProcess(pid, true)
      await this.sleep(1000)

      if (platformService.isProcessRunning(pid)) {
        throw new SpinDBError(
          ErrorCodes.PROCESS_STOP_TIMEOUT,
          `Failed to stop MySQL process ${pid} even with force kill`,
          'error',
          `Try manually killing the process: ${killCmd} ${pid}`,
        )
      }
      logDebug(`Process ${pid} terminated after force kill`)
      await this.cleanupPidFile(pidFile)
    } catch (error) {
      if (error instanceof SpinDBError) throw error
      const e = error as NodeJS.ErrnoException
      if (e.code === 'ESRCH') {
        await this.cleanupPidFile(pidFile)
        return
      }
      logDebug(`Force kill failed: ${e.message}`)
    }
  }

  private async cleanupPidFile(pidFile: string): Promise<void> {
    try {
      await unlink(pidFile)
      logDebug('PID file cleaned up')
    } catch (error) {
      const e = error as NodeJS.ErrnoException
      if (e.code !== 'ENOENT') {
        logDebug(`Failed to clean up PID file: ${e.message}`)
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  async status(container: ContainerConfig): Promise<StatusResult> {
    const { name } = container
    const pidFile = paths.getContainerPidPath(name, { engine: ENGINE })

    if (!existsSync(pidFile)) {
      return { running: false, message: 'MySQL is not running' }
    }

    try {
      await this.pingLocalAdmin(container)
      return { running: true, message: 'MySQL is running' }
    } catch {
      return { running: false, message: 'MySQL is not responding' }
    }
  }

  async detectBackupFormat(filePath: string): Promise<BackupFormat> {
    return detectBackupFormatImpl(filePath)
  }

  assertCompatibleBackup(format: BackupFormat): void {
    assertCompatibleFormat(format)
  }

  async restore(
    container: ContainerConfig,
    backupPath: string,
    options: Record<string, unknown> = {},
  ): Promise<RestoreResult> {
    const { name, port, version } = container
    const database = (options.database as string) || container.database
    const binPath = this.getBinaryPath(version)
    const auth = await this.getLocalAdminAuth(name)

    if (options.createDatabase !== false) {
      await this.createDatabase(container, database)
    }

    return restoreBackup(backupPath, {
      containerName: name,
      port,
      database,
      user: auth.user,
      password: auth.password,
      createDatabase: false,
      validateVersion: options.validateVersion !== false,
      binPath,
      containerVersion: version,
    })
  }

  getConnectionString(container: ContainerConfig, database?: string): string {
    const { port } = container
    const db = database || container.database || 'mysql'
    return `mysql://${engineDef.superuser}@127.0.0.1:${port}/${db}`
  }

  override async getMysqlClientPath(): Promise<string> {
    const configPath = await configManager.getBinaryPath('mysql')
    if (configPath) return configPath

    throw new Error(
      'mysql client not found. Ensure MySQL binaries are downloaded:\n' +
        '  spindb engines download mysql',
    )
  }

  override async getMysqladminPath(): Promise<string> {
    const cfg = await configManager.getBinaryPath('mysqladmin')
    if (cfg) return cfg

    throw new Error(
      'mysqladmin not found. Ensure MySQL binaries are downloaded:\n' +
        '  spindb engines download mysql',
    )
  }

  async connect(container: ContainerConfig, database?: string): Promise<void> {
    const { name, port } = container
    const db = database || container.database || 'mysql'

    const mysql = await this.getMysqlClientPath()
    const auth = await this.getLocalAdminAuth(name)

    const spawnOptions: SpawnOptions = {
      stdio: 'inherit',
      env: buildMysqlEnv(auth.password),
      ...getWindowsSpawnOptions(),
    }

    return new Promise((resolve, reject) => {
      const proc = spawn(
        mysql,
        ['-h', '127.0.0.1', '-P', String(port), '-u', auth.user, db],
        spawnOptions,
      )

      proc.on('error', reject)
      proc.on('close', () => resolve())
    })
  }

  async createDatabase(
    container: ContainerConfig,
    database: string,
  ): Promise<void> {
    assertValidDatabaseName(database)
    const { name, port } = container

    const mysql = await this.getMysqlClientPath()
    const auth = await this.getLocalAdminAuth(name)

    try {
      await execFileAsync(
        mysql,
        [
          '-h',
          '127.0.0.1',
          '-P',
          String(port),
          '-u',
          auth.user,
          '-e',
          `CREATE DATABASE IF NOT EXISTS \`${database}\``,
        ],
        {
          env: buildMysqlEnv(auth.password),
        },
      )
    } catch (error) {
      const err = error as Error
      if (!err.message.includes('database exists')) {
        throw error
      }
    }
  }

  async dropDatabase(
    container: ContainerConfig,
    database: string,
  ): Promise<void> {
    assertValidDatabaseName(database)
    const { name, port } = container

    const mysql = await this.getMysqlClientPath()
    const auth = await this.getLocalAdminAuth(name)

    try {
      await execFileAsync(
        mysql,
        [
          '-h',
          '127.0.0.1',
          '-P',
          String(port),
          '-u',
          auth.user,
          '-e',
          `DROP DATABASE IF EXISTS \`${database}\``,
        ],
        {
          env: buildMysqlEnv(auth.password),
        },
      )
    } catch (error) {
      const err = error as Error
      if (!err.message.includes("database doesn't exist")) {
        throw error
      }
    }
  }

  async getDatabaseSize(container: ContainerConfig): Promise<number | null> {
    const { name, port, database } = container
    const db = database || 'mysql'

    assertValidDatabaseName(db)

    try {
      const mysql = await this.getMysqlClientPath()
      const auth = await this.getLocalAdminAuth(name)

      const { stdout } = await execFileAsync(
        mysql,
        [
          '-h',
          '127.0.0.1',
          '-P',
          String(port),
          '-u',
          auth.user,
          '-N',
          '-e',
          `SELECT COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables WHERE table_schema = '${db}'`,
        ],
        {
          env: buildMysqlEnv(auth.password),
        },
      )
      const size = parseInt(stdout.trim(), 10)
      return isNaN(size) ? null : size
    } catch {
      return null
    }
  }

  /**
   * Dump a remote database reached through a `mysql://` URL.
   *
   * **The dump tool follows the SOURCE server, not this container.** That is
   * the rule PostgreSQL already follows (`validateDumpCompatibility` in
   * `engines/postgresql/version-validator.ts` swaps in a `pg_dump` that can
   * read the remote major). PostgreSQL only has to follow a version. The MySQL
   * family has to follow a flavor as well, because MySQL and MariaDB share a
   * wire protocol and a URL scheme: `mysql://host/db` says nothing about which
   * server is on the other end, and the two ship different, mutually
   * unusable dump tools.
   *
   * Guessing wrong is not a degraded dump, it is no dump at all. `mysqldump` 9
   * cannot even authenticate against a MariaDB server: MySQL 9 dropped the
   * `mysql_native_password` client plugin, MariaDB's root user still uses it,
   * and the dump dies on `Authentication plugin 'mysql_native_password' cannot
   * be loaded` before it reads a single table. No flag fixes that.
   *
   * So the source is probed first (`core/server-handshake.ts` reads the
   * greeting the server sends on connect, without writing anything or
   * authenticating), and a MariaDB source is dumped with `mariadb-dump` and
   * then normalized for this MySQL target. A MySQL source, or a source that
   * could not be probed, takes the unchanged `mysqldump` path.
   */
  async dumpFromConnectionString(
    connectionString: string,
    outputPath: string,
    options?: RemoteDumpOptions,
  ): Promise<DumpResult> {
    const result = await this.dumpForRemoteImport(
      connectionString,
      outputPath,
      options,
    )
    return normalizeRemoteDumpDefiners(result)
  }

  override async copyRemoteStoredCode(
    container: ContainerConfig,
    options: { fromUrl: string; database: string },
  ): Promise<string[]> {
    try {
      const source = parseConnectionString(options.fromUrl)
      const server = await probeMysqlFamilyServer({
        host: source.host,
        port: parseInt(source.port, 10) || 3306,
      })
      const isMariaDbSource = server.flavor === 'mariadb'
      const dumpPath = isMariaDbSource
        ? (await this.resolveMariaDbDumpPath(server)).path
        : await this.getDumpPath(container.version)
      const pluginDir = isMariaDbSource
        ? findMariaDbClientPluginDir(dumpPath)
        : undefined
      const auth = await this.getLocalAdminAuth(container.name)

      return await copyStoredCode({
        source,
        target: {
          host: '127.0.0.1',
          port: String(container.port),
          user: auth.user,
          password: auth.password,
          database: options.database,
        },
        dumpPath,
        sourceClientArgs: pluginDir ? [`--plugin-dir=${pluginDir}`] : [],
        dumpArgs: isMariaDbSource
          ? []
          : ['--set-gtid-purged=OFF', '--column-statistics=0'],
        targetClientPath: await this.getContainerClientPath(container),
        isMariaDbTarget: false,
        normalizeLine: normalizeMariaDbDumpForMysql,
      })
    } catch (error) {
      return [storedCodeNotCopied(error)]
    }
  }

  private async dumpForRemoteImport(
    connectionString: string,
    outputPath: string,
    options?: RemoteDumpOptions,
  ): Promise<DumpResult> {
    const { host, port, user, password, database } =
      parseConnectionString(connectionString)

    const source = await probeMysqlFamilyServer({
      host,
      port: parseInt(port, 10) || 3306,
    })

    if (source.flavor === 'mariadb') {
      return this.dumpFromMariaDbSource({
        source,
        host,
        port,
        user,
        password,
        database,
        outputPath,
        excludeTables: options?.excludeTables,
      })
    }

    const dumpPath = await this.getDumpPath(options?.targetVersion)

    const args = buildMysqlRemoteDumpArgs({
      host,
      port,
      user,
      database,
      outputPath,
      excludeTables: options?.excludeTables,
    })

    const { stdout, stderr } = await this.runDumpTool({
      toolPath: dumpPath,
      toolName: 'mysqldump',
      args,
      password,
    })

    logDebug('Remote dump taken with mysqldump', {
      host,
      sourceFlavor: source.flavor,
      sourceVersion: source.version,
      dumpPath,
    })

    return {
      filePath: outputPath,
      stdout,
      stderr,
      code: 0,
      remoteSource: {
        flavor: source.flavor,
        serverVersion: source.version || undefined,
        dumpTool: 'mysqldump',
      },
    }
  }

  /**
   * Dump a MariaDB source into a file this MySQL container can restore.
   *
   * Two steps, both of which are needed: take the dump with MariaDB's own
   * tool, then rewrite the MariaDB-only SQL it emits (see
   * `engines/mysql/dump-normalize.ts` for exactly which statements and why).
   */
  private async dumpFromMariaDbSource(options: {
    source: MysqlFamilyServer
    host: string
    port: string
    user: string
    password: string
    database: string
    outputPath: string
    excludeTables?: string[]
  }): Promise<DumpResult> {
    const {
      source,
      host,
      port,
      user,
      password,
      database,
      outputPath,
      excludeTables,
    } = options

    const tool = await this.resolveMariaDbDumpPath(source)
    // mariadb-dump writes through --result-file, so the raw dump lands beside
    // the requested path and is rewritten into it.
    const rawPath = `${outputPath}.mariadb`

    const warnings: string[] = [
      `Source is MariaDB ${source.version}; dumped with mariadb-dump ${tool.version} ` +
        '(mysqldump cannot authenticate against a MariaDB server)',
    ]
    if (tool.downloaded) {
      warnings.push(
        `Downloaded MariaDB ${tool.version} client tools to read the source`,
      )
    }

    let counts: DumpNormalizationCounts
    let stdout: string
    let stderr: string

    try {
      const dump = await this.runDumpTool({
        toolPath: tool.path,
        toolName: 'mariadb-dump',
        args: buildMariaDbRemoteDumpArgs({
          host,
          port,
          user,
          database,
          outputPath: rawPath,
          excludeTables,
          // The source is already known to be MariaDB, which is the one case
          // where mariadb-dump's --compress is safe.
          compress: true,
          pluginDir: findMariaDbClientPluginDir(tool.path),
        }),
        password,
      })
      stdout = dump.stdout
      stderr = dump.stderr

      counts = await normalizeMariaDbDumpFile({
        inputPath: rawPath,
        outputPath,
        forMysql: true,
      })
    } finally {
      await rm(rawPath, { force: true })
    }

    if (totalRewrites(counts) > 0) {
      warnings.push(describeMysqlConversion(counts))
    }
    warnings.push(
      'MariaDB-only objects (sequences, UUID/INET4/INET6/VECTOR columns) are not ' +
        'converted and will be reported by the server if the source uses them',
    )

    logDebug('Remote dump taken with mariadb-dump', {
      host,
      sourceVersion: source.version,
      dumpPath: tool.path,
      ...counts,
    })

    return {
      filePath: outputPath,
      stdout,
      stderr,
      code: 0,
      warnings,
      remoteSource: {
        flavor: 'mariadb',
        serverVersion: source.version,
        dumpTool: 'mariadb-dump',
        dumpToolVersion: tool.version,
        rewrites: {
          collationsMapped: counts.collationsMapped,
          sqlModeFlagsRemoved: counts.sqlModeFlagsRemoved,
          sandboxDirectivesDropped: counts.sandboxDirectivesDropped,
          generatedColumnsRecalculated: counts.generatedColumnsRecalculated,
        },
      },
    }
  }

  /**
   * Find a `mariadb-dump` able to read this source, downloading MariaDB's
   * client tools if none is installed.
   *
   * The source's own major.minor line is preferred, so an 11.8 server is read
   * by an 11.8 tool when one is on disk; otherwise the newest installed
   * MariaDB is used, and only a machine with no MariaDB at all downloads.
   */
  private async resolveMariaDbDumpPath(source: MysqlFamilyServer): Promise<{
    path: string
    version: string
    downloaded: boolean
  }> {
    const preferVersion =
      source.majorVersion !== null && source.minorVersion !== null
        ? `${source.majorVersion}.${source.minorVersion}`
        : undefined

    const installed = resolveBundledMysqlFamilyBinary({
      engine: 'mariadb',
      tool: 'mariadb-dump',
      preferVersion,
    })
    if (installed) return { ...installed, downloaded: false }

    const { platform: p, arch: a } = this.getPlatformInfo()
    const defaultVersion = getEngineDefaults('mariadb').defaultVersion

    try {
      await mariadbBinaryManager.ensureInstalled(defaultVersion, p, a)
    } catch (error) {
      throw new SpinDBError(
        ErrorCodes.DEPENDENCY_MISSING,
        `The source server is MariaDB ${source.version}, which needs mariadb-dump, ` +
          `and downloading MariaDB ${defaultVersion} failed: ${(error as Error).message}`,
        'fatal',
        'Download MariaDB client tools: spindb engines download mariadb',
      )
    }

    const downloaded = resolveBundledMysqlFamilyBinary({
      engine: 'mariadb',
      tool: 'mariadb-dump',
      preferVersion,
    })
    if (!downloaded) {
      throw new SpinDBError(
        ErrorCodes.DEPENDENCY_MISSING,
        `The source server is MariaDB ${source.version}, but no mariadb-dump is installed.`,
        'fatal',
        'Download MariaDB client tools: spindb engines download mariadb',
      )
    }

    return { ...downloaded, downloaded: true }
  }

  /**
   * Run a dump tool and collect its output. Shared by both source flavors so
   * the failure surface (and the password handling) is identical.
   */
  private async runDumpTool(options: {
    toolPath: string
    toolName: string
    args: string[]
    password?: string
  }): Promise<{ stdout: string; stderr: string }> {
    const { toolPath, toolName, args, password } = options

    const spawnOptions: SpawnOptions = {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: password ? { ...process.env, MYSQL_PWD: password } : process.env,
    }

    return new Promise((resolve, reject) => {
      const proc = spawn(toolPath, args, spawnOptions)
      // A termination during a long remote dump should take the client down
      // with it instead of leaving it writing to a file nobody will read.
      const untrack = trackDumpProcess(proc)

      let stdout = ''
      let stderr = ''

      proc.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString()
      })
      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString()
      })

      proc.on('error', (error) => {
        untrack()
        reject(error)
      })

      proc.on('close', (code) => {
        untrack()
        if (code === 0) {
          resolve({ stdout, stderr })
        } else {
          reject(new Error(stderr || `${toolName} exited with code ${code}`))
        }
      })
    })
  }

  /**
   * Resolve mysqldump, preferring the version the dump is headed for.
   *
   * `configManager.getBinaryPath('mysqldump')` keeps ONE path per tool name
   * with no version dimension, so on a machine with several MySQL versions
   * installed it returns whichever was registered first and still exists: a
   * 9.7.2 container was dumping through `mysql-9.6.0/bin/mysqldump`. The
   * bundled cache is asked first, exactly as the local backup path already
   * does, and the globally registered path stays the last resort.
   */
  private async getDumpPath(preferVersion?: string): Promise<string> {
    const bundled = resolveBundledMysqlFamilyBinary({
      engine: 'mysql',
      tool: 'mysqldump',
      preferVersion,
    })
    if (bundled) return bundled.path

    const configPath = await configManager.getBinaryPath('mysqldump')
    if (configPath) return configPath

    throw new Error(
      'mysqldump not found. Ensure MySQL binaries are downloaded:\n' +
        '  spindb engines download mysql',
    )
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
    const { name, port } = container
    const mysql = await this.getMysqlClientPath()
    const auth = await this.getLocalAdminAuth(name)

    // Get all connection IDs for the target database and kill them
    // We need to do this in two steps since MySQL doesn't support subqueries in KILL
    try {
      const { stdout } = await execFileAsync(
        mysql,
        [
          '-h',
          '127.0.0.1',
          '-P',
          String(port),
          '-u',
          auth.user,
          '-N',
          '-e',
          `SELECT ID FROM information_schema.PROCESSLIST WHERE DB = '${database}' AND ID != CONNECTION_ID()`,
        ],
        {
          env: buildMysqlEnv(auth.password),
        },
      )
      const lines = stdout
        .trim()
        .split('\n')
        .filter((l) => l.trim())
      // Skip header row if present
      const ids = lines
        .slice(1)
        .map((l) => l.trim())
        .filter((l) => /^\d+$/.test(l))

      for (const id of ids) {
        try {
          await execFileAsync(
            mysql,
            [
              '-h',
              '127.0.0.1',
              '-P',
              String(port),
              '-u',
              auth.user,
              '-e',
              `KILL CONNECTION ${id}`,
            ],
            {
              env: buildMysqlEnv(auth.password),
            },
          )
        } catch {
          // Connection may already be gone
        }
      }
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
      return withSqlFile(options.sql, (file) =>
        this.runScript(container, { ...options, sql: undefined, file }),
      )
    }

    const { name, port } = container
    const db = options.database || container.database || 'mysql'
    assertValidDatabaseName(db)

    const mysql = await this.getMysqlClientPath()
    const auth = await this.getLocalAdminAuth(name)

    const args = ['-h', '127.0.0.1', '-P', String(port), '-u', auth.user, db]
    if (isWindows()) args.push('--default-character-set=utf8mb4')

    if (options.sql) {
      args.push('-e', options.sql)

      const spawnOptions: SpawnOptions = {
        // quiet keeps result output off stdout (a caller owns it) while the
        // client's errors still reach stderr.
        stdio: options.quiet ? ['inherit', 'ignore', 'inherit'] : 'inherit',
        env: buildMysqlEnv(auth.password),
      }

      return new Promise((resolve, reject) => {
        const proc = spawn(mysql, args, spawnOptions)

        proc.on('error', reject)
        proc.on('close', (code) => {
          if (code === 0) {
            resolve()
          } else {
            reject(new Error(`mysql client exited with code ${code}`))
          }
        })
      })
    } else if (options.file) {
      const spawnOptions: SpawnOptions = {
        stdio: ['pipe', options.quiet ? 'ignore' : 'inherit', 'inherit'],
        env: buildMysqlEnv(auth.password),
      }

      return new Promise((resolve, reject) => {
        const fileStream = createReadStream(options.file!)
        const proc = spawn(mysql, args, spawnOptions)

        fileStream.pipe(proc.stdin!)

        fileStream.on('error', (err) => {
          proc.kill()
          reject(err)
        })

        proc.on('error', reject)
        proc.on('close', (code) => {
          if (code === 0) {
            resolve()
          } else {
            reject(new Error(`mysql client exited with code ${code}`))
          }
        })
      })
    } else {
      throw new Error('Either file or sql option must be provided')
    }
  }

  async executeQuery(
    container: ContainerConfig,
    query: string,
    options?: QueryOptions,
  ): Promise<QueryResult> {
    const { name, port } = container
    const db = options?.database || container.database || 'mysql'
    assertValidDatabaseName(db)

    const mysql = await this.getMysqlClientPath()
    const host = options?.host ?? '127.0.0.1'
    const localAuth =
      !options?.username &&
      !options?.password &&
      (host === '127.0.0.1' || host === 'localhost')
        ? await this.getLocalAdminAuth(name)
        : null
    const user = options?.username || localAuth?.user || engineDef.superuser

    const useStdin = breaksAsArgument(query)

    // Use -B (batch mode) for tab-separated output
    const args = [
      '-h',
      host,
      '-P',
      String(port),
      '-u',
      user,
      '-B',
      db,
      // On Windows the client otherwise answers in the console's code page.
      ...(isWindows() ? ['--default-character-set=utf8mb4'] : []),
      ...(useStdin ? [] : ['-e', query]),
    ]

    if (options?.ssl) {
      args.push('--ssl-mode=REQUIRED')
    }

    // Pass password via env to avoid exposing it in process listings
    const env = buildMysqlEnv(options?.password ?? localAuth?.password)

    return new Promise((resolve, reject) => {
      const proc = spawn(mysql, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      })

      if (useStdin) proc.stdin?.end(query)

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
          resolve(parseTSVToQueryResult(stdout))
        } else {
          reject(new Error(stderr || `mysql exited with code ${code}`))
        }
      })
    })
  }

  /**
   * List all user databases, excluding system databases
   * (information_schema, mysql, performance_schema, sys).
   */
  async listDatabases(
    container: ContainerConfig,
    options?: ListDatabasesOptions,
  ): Promise<string[]> {
    const { name, port } = container
    const mysql = await this.getMysqlClientPath()
    const auth = await this.getLocalAdminAuth(name)

    // Query for all non-system databases
    const sql = `SHOW DATABASES WHERE \`Database\` NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')`

    const args = [
      '-h',
      '127.0.0.1',
      '-P',
      String(port),
      '-u',
      auth.user,
      '-N', // Skip column names
      '-B', // Batch mode (no formatting)
      '-e',
      sql,
    ]

    return new Promise((resolve, reject) => {
      const proc = spawn(mysql, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildMysqlEnv(auth.password),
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

      proc.on('error', reject)

      proc.on('close', (code) => {
        if (code === 0) {
          const databases = stdout
            .trim()
            .split('\n')
            .map((db) => db.trim())
            .filter((db) => db.length > 0)
          resolve(databases)
        } else {
          reject(new Error(stderr || `mysql exited with code ${code}`))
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
    const { name, port } = container
    const db = database || container.database
    if (!db) {
      throw new Error(
        'No target database specified. Provide a database name with --database or ensure the container has a default database.',
      )
    }
    assertValidDatabaseName(db)
    const mysql = await this.getMysqlClientPath()
    const auth = await this.getLocalAdminAuth(name)

    // Check if NO_BACKSLASH_ESCAPES is enabled — if so, only escape single quotes
    let noBackslashEscapes = false
    try {
      const modeArgs = [
        '-h',
        '127.0.0.1',
        '-P',
        String(port),
        '-u',
        auth.user,
        '-N',
        '-B',
        '-e',
        'SELECT @@sql_mode',
      ]
      const modeResult = await new Promise<string>((resolve, reject) => {
        const proc = spawn(mysql, modeArgs, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: buildMysqlEnv(auth.password),
        })
        let stdout = ''
        proc.stdout?.on('data', (data: Buffer) => {
          stdout += data.toString()
        })
        proc.on('close', (code) => {
          if (code === 0) resolve(stdout.trim())
          else reject(new Error(`Failed to query sql_mode`))
        })
        proc.on('error', reject)
      })
      noBackslashEscapes = modeResult.includes('NO_BACKSLASH_ESCAPES')
    } catch {
      // Default to backslash-escaping if query fails
    }

    const escapedPass = noBackslashEscapes
      ? password.replace(/'/g, "''")
      : password.replace(/\\/g, '\\\\').replace(/'/g, "''")
    const escapedDb = db.replace(/`/g, '``')
    const escapedUser = noBackslashEscapes
      ? username.replace(/'/g, "''")
      : username.replace(/\\/g, '\\\\').replace(/'/g, "''")
    const sql = `CREATE USER IF NOT EXISTS '${escapedUser}'@'%' IDENTIFIED BY '${escapedPass}'; CREATE USER IF NOT EXISTS '${escapedUser}'@'localhost' IDENTIFIED BY '${escapedPass}'; ALTER USER '${escapedUser}'@'%' IDENTIFIED BY '${escapedPass}'; ALTER USER '${escapedUser}'@'localhost' IDENTIFIED BY '${escapedPass}'; GRANT ALL ON \`${escapedDb}\`.* TO '${escapedUser}'@'%'; GRANT ALL ON \`${escapedDb}\`.* TO '${escapedUser}'@'localhost'; FLUSH PRIVILEGES;`

    // Send SQL via stdin to avoid leaking password in process argv
    const args = ['-h', '127.0.0.1', '-P', String(port), '-u', auth.user]

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(mysql, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildMysqlEnv(auth.password),
      })

      let stderr = ''
      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString()
      })

      proc.on('close', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`Failed to create user: ${stderr}`))
      })
      proc.on('error', reject)

      proc.stdin?.write(sql)
      proc.stdin?.end()
    })

    const connectionString = `mysql://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${db}`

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

export const mysqlEngine = new MySQLEngine()
