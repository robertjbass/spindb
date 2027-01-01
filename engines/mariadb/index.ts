/**
 * MariaDB Engine implementation
 * Manages MariaDB database containers using pre-built binaries from hostdb
 */

import { breaksAsArgument, withSqlFile } from '../../core/windows-sql'
import { normalizeRemoteDumpDefiners } from '../../core/mysql-import-definers'
import {
  copyStoredCode,
  storedCodeNotCopied,
} from '../../core/mysql-stored-code'
import { spawn, exec, type SpawnOptions } from 'child_process'
import { existsSync, createReadStream } from 'fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { BaseEngine, type ListDatabasesOptions } from '../base-engine'
import { paths } from '../../config/paths'
import { getEngineDefaults } from '../../config/defaults'
import { memoryBudgetArgs } from '../../core/memory-budget'
import { prepareSecureFilePrivArg } from '../../core/mysql-family-secure-file-priv'
import { platformService, isWindows } from '../../core/platform-service'
import { configManager } from '../../core/config-manager'
import { containerManager } from '../../core/container-manager'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import {
  logDebug,
  StopRefusedError,
  assertValidDatabaseName,
  assertValidUsername,
} from '../../core/error-handler'
import {
  registerTempDump,
  trackDumpProcess,
} from '../../core/temp-dump-cleanup'
import { probeMysqlFamilyServer } from '../../core/server-handshake'
import { mariadbBinaryManager } from './binary-manager'
import { getBinaryUrl } from './binary-urls'
import { fetchAvailableVersions, getLatestVersion } from './hostdb-releases'
import { SUPPORTED_MAJOR_VERSIONS, normalizeVersion } from './version-maps'
import {
  assertCompatibleFormat,
  detectBackupFormat as detectBackupFormatImpl,
  restoreBackup,
  parseConnectionString,
} from './restore'
import { createBackup } from './backup'
import { buildMariaDbEnv } from './env'
import {
  findExternalTable,
  newServerId,
  removeReplicaConnections,
} from './branch-isolation'
import { acquireCopyLock, type CopyLock } from './copy-lock'
import { findMariaDbClientPluginDir } from './client-plugins'
import { normalizeMysqlDumpForMariaDb } from './dump-normalize'
import { normalizeMariaDbDumpFile } from '../mysql/dump-normalize'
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
import { getLibraryEnv, detectLibraryError } from '../../core/library-env'
import { assertDataDirVersionMatches } from '../../core/mysql-family-datadir-version'
import {
  isTcpPortAccepting,
  pollUntilReady,
  removeStaleUnixSocket,
} from '../../core/readiness-poll'

const ENGINE = 'mariadb'
const engineDef = getEngineDefaults(ENGINE)
// Wall-clock deadline that covers the former budget, which counted 60
// pings 0.5 s apart plus each ping's own time (36 s or more), so a slow cold
// start that used to succeed still does. It only matters on a start that is
// not answering.
const START_READY_TIMEOUT_MS = 60_000

type LocalMariaDbAuth = {
  user: string
  password?: string
}

async function runMariaDbBinary(
  binaryPath: string,
  args: string[],
  options: {
    password?: string
    timeout?: number
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(binaryPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildMariaDbEnv(options.password),
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    let timeoutId: NodeJS.Timeout | undefined
    let timeoutError: Error | null = null

    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      if (timeoutId) {
        clearTimeout(timeoutId)
      }
      if (error) {
        reject(error)
      } else {
        resolve({ stdout, stderr })
      }
    }

    if (options.timeout && options.timeout > 0) {
      timeoutId = setTimeout(() => {
        timeoutError = new Error(
          `mariadb command timed out after ${options.timeout}ms`,
        )
        proc.kill()
      }, options.timeout)
    }

    proc.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString()
    })
    proc.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString()
    })

    proc.on('error', (error) => {
      finish(error)
    })

    proc.on('close', (code) => {
      if (timeoutError) {
        finish(timeoutError)
        return
      }
      if (code === 0) {
        finish()
        return
      }
      finish(new Error(stderr || `mariadb exited with code ${code}`))
    })
  })
}

/**
 * Build the mariadb-dump argument list for a dump taken from a remote
 * connection string. Exported for unit testing: the flags are the whole
 * contract here, so the test asserts the built array rather than running
 * mariadb-dump.
 *
 * `--single-transaction` takes the dump inside one consistent REPEATABLE READ
 * snapshot of the InnoDB tables instead of reading each table at whatever
 * point in time it gets to it. Without it, a dump of a live source can copy
 * table A before a write and table B after it, which is how a restore ends up
 * with rows that reference rows that are not there.
 *
 * `compress` adds `--compress`, protocol compression for the client/server
 * connection. This builder only serves a dump taken from a connection string,
 * which in Layerbase Cloud means pulling a customer's source database across
 * the internet: row data compresses heavily, and an import that could not
 * finish inside its deadline at 250 KB/s is the reason the option is here. The
 * local backup path does not use this builder, so it does not pay the CPU cost
 * for nothing. mariadb-dump has no `--compression-algorithms`, which is why
 * this differs from the MySQL builder.
 *
 * The caller passes `compress` only for a source that probed as MariaDB, and
 * that restriction is deliberate: measured against a MySQL 8.4 source whose
 * auth plugin this client cannot load, `--compress` turns a one-second, fully
 * explained `Plugin caching_sha2_password could not be loaded` failure into a
 * process that never returns. A hang is far worse than a slow dump for a
 * caller on a deadline, so a non-MariaDB source stays uncompressed.
 *
 * `pluginDir` is what lets this client log in to a MySQL 8+ server with its
 * default `caching_sha2_password` method: see `client-plugins.ts`.
 *
 * The MySQL builder in `engines/mysql/index.ts` also passes
 * `--set-gtid-purged=OFF`, and other MySQL paths pass `--column-statistics`.
 * mariadb-dump rejects both outright, so the two builders stay separate and
 * this one must never grow either flag.
 */
export function buildMariaDbRemoteDumpArgs(options: {
  host: string
  port: string
  user: string
  database: string
  outputPath: string
  excludeTables?: string[]
  compress?: boolean
  pluginDir?: string
}): string[] {
  const {
    host,
    port,
    user,
    database,
    outputPath,
    excludeTables,
    compress,
    pluginDir,
  } = options

  return [
    '-h',
    host,
    '-P',
    port,
    '-u',
    user,
    '--single-transaction', // Consistent snapshot without locking the source
    // Only for a MariaDB source - see the note above on the MySQL hang
    ...(compress ? ['--compress'] : []),
    // Lets the client load the login plugins that ship beside it
    ...(pluginDir ? [`--plugin-dir=${pluginDir}`] : []),
    '--result-file',
    outputPath,
    // mariadb-dump requires db-qualified names; qualify bare names with the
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

export class MariaDBEngine extends BaseEngine {
  name = ENGINE
  displayName = 'MariaDB'
  defaultPort = engineDef.defaultPort
  supportedVersions = SUPPORTED_MAJOR_VERSIONS

  private async getLocalAdminAuth(
    containerName: string,
  ): Promise<LocalMariaDbAuth> {
    const savedCreds = await loadCredentials(
      containerName,
      Engine.MariaDB,
      getDefaultUsername(Engine.MariaDB),
    )

    return {
      user: savedCreds?.username || engineDef.superuser,
      password: savedCreds?.password,
    }
  }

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

  // Resolves a full version, major, or any version prefix ('11.8' ->
  // '11.8.8', '11' -> newest 11.x). Delegates to the shared resolver so
  // create/start and the binary download agree on what a version string means.
  resolveFullVersion(version: string): string {
    return normalizeVersion(version)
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
      engine: 'mariadb',
      version: fullVersion,
      platform: p,
      arch: a,
    })
  }

  getBinaryUrl(version: string, plat: Platform, arc: Arch): string {
    return getBinaryUrl(version, plat, arc)
  }

  async verifyBinary(binPath: string): Promise<boolean> {
    const { platform: p, arch: a } = this.getPlatformInfo()
    const parts = binPath.split('-')
    const version = parts[1]
    return mariadbBinaryManager.verify(version, p, a)
  }

  async ensureBinaries(
    version: string,
    onProgress?: ProgressCallback,
  ): Promise<string> {
    const { platform: p, arch: a } = this.getPlatformInfo()
    const binPath = await mariadbBinaryManager.ensureInstalled(
      version,
      p,
      a,
      onProgress,
    )

    // Register all MariaDB binaries from downloaded package
    // Using native names only (not mysql-named ones to avoid conflicts with MySQL engine)
    const ext = platformService.getExecutableExtension()
    const tools = [
      'mariadbd',
      'mariadb-admin',
      'mariadb',
      'mariadb-dump',
    ] as const

    for (const tool of tools) {
      const toolPath = join(binPath, 'bin', `${tool}${ext}`)
      if (existsSync(toolPath)) {
        await configManager.setBinaryPath(tool, toolPath, 'bundled')
      } else {
        logDebug(`Expected MariaDB binary not found`, { tool, toolPath })
      }
    }

    return binPath
  }

  async isBinaryInstalled(version: string): Promise<boolean> {
    const { platform: p, arch: a } = this.getPlatformInfo()
    return mariadbBinaryManager.isInstalled(version, p, a)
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

    // Try mariadb-install-db first, then mysql_install_db
    let installDb = join(binPath, 'scripts', `mariadb-install-db${ext}`)
    if (!existsSync(installDb)) {
      installDb = join(binPath, 'scripts', `mysql_install_db${ext}`)
    }
    if (!existsSync(installDb)) {
      installDb = join(binPath, 'bin', `mariadb-install-db${ext}`)
    }
    if (!existsSync(installDb)) {
      installDb = join(binPath, 'bin', `mysql_install_db${ext}`)
    }

    if (!existsSync(installDb)) {
      await cleanupOnFailure()
      throw new Error(
        `MariaDB initialization script not found in ${binPath}.\n` +
          'Re-download the MariaDB binaries: spindb engines download mariadb',
      )
    }

    // MariaDB initialization
    // Windows mariadb-install-db.exe has limited options support
    // Unix supports --auth-root-authentication-method=normal for passwordless root login
    if (isWindows()) {
      // Windows mariadb-install-db.exe only supports --datadir
      // It does NOT support --auth-root-authentication-method or --basedir options
      const cmd = `"${installDb}" --datadir="${dataDir}"`

      return new Promise((resolve, reject) => {
        exec(
          cmd,
          {
            timeout: 120000,
            env: { ...process.env, ...getLibraryEnv(binPath) },
          },
          async (error, stdout, stderr) => {
            if (error) {
              await cleanupOnFailure()
              const libError = detectLibraryError(
                stderr || stdout || error.message,
                'MariaDB',
              )
              reject(
                new Error(
                  libError ||
                    `MariaDB initialization failed with code ${error.code}: ${stderr || stdout || error.message}`,
                ),
              )
            } else {
              resolve(dataDir)
            }
          },
        )
      })
    }

    // Unix path (Linux/macOS)
    // --no-defaults: Prevent reading system my.cnf files that might have MySQL-specific options
    // --auth-root-authentication-method=normal: Allow passwordless root login for local dev
    // --user: Required for non-root, but when running as root we can skip it to avoid
    //         needing a dedicated 'mysql' user to exist on the system
    const isRunningAsRoot = process.getuid?.() === 0
    const args = [
      '--no-defaults',
      `--datadir=${dataDir}`,
      '--auth-root-authentication-method=normal',
      `--basedir=${binPath}`,
    ]

    // Only add --user when not running as root
    // When running as root, mariadb-install-db works without specifying a user
    if (!isRunningAsRoot && process.env.USER) {
      args.push(`--user=${process.env.USER}`)
    }

    // Every MariaDB server that starts deletes the temporary tables it finds in
    // its temp folder, so in a shared one another server can break this setup
    // ("Unknown table 'mysql.tmp_...'").
    const setupTemp = await mkdtemp(join(tmpdir(), 'spindb-mariadb-'))

    return new Promise<string>((resolve, reject) => {
      const proc = spawn(installDb, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...getLibraryEnv(binPath),
          TMPDIR: setupTemp,
        },
      })

      let stdout = ''
      let stderr = ''

      proc.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString()
      })
      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString()
      })

      proc.on('close', async (code) => {
        if (code === 0) {
          resolve(dataDir)
        } else {
          await cleanupOnFailure()
          const libError = detectLibraryError(stderr || stdout, 'MariaDB')
          reject(
            new Error(
              libError ||
                `MariaDB initialization failed with code ${code}: ${stderr || stdout}`,
            ),
          )
        }
      })

      proc.on('error', async (err) => {
        await cleanupOnFailure()
        reject(err)
      })
    }).finally(() => rm(setupTemp, { recursive: true, force: true }))
  }

  supportsDataCopy = true

  async holdForCopy(
    container: ContainerConfig,
    options: { maxSeconds: number },
  ): Promise<CopyLock> {
    const auth = await this.getLocalAdminAuth(container.name)
    return acquireCopyLock({
      client: await this.getMariadbClientPath(),
      args: [
        '--no-defaults',
        ...(isWindows()
          ? ['--host=127.0.0.1', `--port=${container.port}`]
          : [
              '--protocol=socket',
              `--socket=${this.socketPath(container.name)}`,
            ]),
        `--user=${auth.user}`,
      ],
      env: buildMariaDbEnv(auth.password),
      maxSeconds: options.maxSeconds,
    })
  }

  async assertFileCopyable(container: ContainerConfig): Promise<void> {
    await super.assertFileCopyable(container)
    const { name } = container
    const external = await findExternalTable(
      paths.getContainerDataPath(name, { engine: ENGINE }),
    )
    if (external) {
      throw new Error(
        `Cannot copy "${name}": the table in ${external} keeps its data outside the container's folder (DATA DIRECTORY), so the copy would share it with the original. Rebuild the table without DATA DIRECTORY, then try again. Nothing was changed.`,
      )
    }
  }

  async prepareBranchedDataDir(container: ContainerConfig): Promise<void> {
    await removeReplicaConnections(
      paths.getContainerDataPath(container.name, { engine: ENGINE }),
    )
    container.serverId = newServerId()
    await containerManager.saveConfig(
      container.name,
      { engine: ENGINE },
      container,
    )
  }

  async start(
    container: ContainerConfig,
    onProgress?: ProgressCallback,
  ): Promise<{ port: number; connectionString: string }> {
    const { name, port, version } = container

    await this.removeStaleSocket(name)
    const socketPresent = !isWindows() && existsSync(this.socketPath(name))
    if (socketPresent || (await this.livePid(name))) {
      if (!(await this.matchesInstance(container))) {
        throw new StopRefusedError(
          `Cannot identify the existing MariaDB instance for "${name}". Check its socket, PID file and saved administrator credentials before restarting.`,
        )
      }
      return {
        port,
        connectionString: this.getConnectionString(container),
      }
    }

    const dataDir = paths.getContainerDataPath(name, { engine: ENGINE })

    if (await isTcpPortAccepting({ port, host: container.bindAddress })) {
      throw new Error(`Port ${port} is already in use`)
    }

    // mariadbd upgrades a data directory in place when it is opened by a newer
    // major, and MariaDB has no cross-major downgrade. Refuse before spawning
    // when the pinned version and the data directory disagree on the line.
    await assertDataDirVersionMatches({
      engineLabel: 'MariaDB',
      containerName: name,
      configuredVersion: version,
      dataDir,
    })

    const binPath = this.getBinaryPath(version)
    const ext = platformService.getExecutableExtension()

    // Try mariadbd first, then mysqld
    let mysqld = join(binPath, 'bin', `mariadbd${ext}`)
    if (!existsSync(mysqld)) {
      mysqld = join(binPath, 'bin', `mysqld${ext}`)
    }

    if (!existsSync(mysqld)) {
      throw new Error(
        `MariaDB server binary not found in ${binPath}/bin/.\n` +
          'Re-download the MariaDB binaries: spindb engines download mariadb',
      )
    }

    const logFile = paths.getContainerLogPath(name, { engine: ENGINE })
    const pidFile = paths.getContainerPidPath(name, { engine: ENGINE })
    const { platform } = platformService.getPlatformInfo()

    onProgress?.({ stage: 'starting', message: 'Starting MariaDB...' })

    // --no-defaults: CRITICAL - prevents reading system my.cnf files that might contain
    // MySQL-specific options like mysqlx-bind-address which MariaDB doesn't support
    const args = [
      '--no-defaults',
      `--datadir=${dataDir}`,
      `--port=${port}`,
      `--pid-file=${pidFile}`,
      `--log-error=${logFile}`,
      `--bind-address=${container.bindAddress ?? '127.0.0.1'}`,
      `--max-connections=${engineDef.maxConnections}`,
      '--host-cache-size=0',
    ]
    if (container.serverId) args.push(`--server-id=${container.serverId}`)

    // Engine-agnostic memory budget (persisted on the container, set via
    // `spindb create --memory-budget-mb`). No-op when unset.
    args.push(...memoryBudgetArgs(container.engine, container.memoryBudgetMb))

    args.push(
      await prepareSecureFilePrivArg(
        paths.getContainerPath(name, { engine: ENGINE }),
      ),
    )

    if (platform !== Platform.Win32) {
      const socketFile = join(
        paths.getContainerPath(name, { engine: ENGINE }),
        'mysql.sock',
      )
      args.push(`--socket=${socketFile}`)
    }

    let proc: ReturnType<typeof spawn> | null = null

    const libraryEnv = getLibraryEnv(binPath)

    if (isWindows()) {
      proc = spawn(mysqld, args, {
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
        windowsHide: true,
        env: { ...process.env, ...libraryEnv },
      })

      proc.unref()
    } else {
      proc = spawn(mysqld, args, {
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
        env: { ...process.env, ...libraryEnv },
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
        // mariadbd writes its own PID file. A client answering this port
        // cannot establish that the spawned daemon opened this data directory.
        const ready = await pollUntilReady(
          () => this.matchesInstance(container),
          {
            timeoutMs: START_READY_TIMEOUT_MS,
            shouldStop: () =>
              settled || proc?.exitCode != null || proc?.signalCode != null,
          },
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
          return
        }

        // Check log file for library errors
        let libError: string | null = null
        try {
          const logContent = await readFile(logFile, 'utf-8')
          libError = detectLibraryError(logContent, 'MariaDB')
        } catch {
          // Log file might not exist
        }

        const reason =
          proc?.exitCode != null || proc?.signalCode != null
            ? `MariaDB exited during startup (${proc.exitCode ?? proc.signalCode}).`
            : 'MariaDB readiness could not be confirmed before timeout.'
        reject(new Error(libError || `${reason} Check ${logFile}.`))
      })()
    })
  }

  private socketPath(name: string): string {
    return join(paths.getContainerPath(name, { engine: ENGINE }), 'mysql.sock')
  }

  // A server that aborted during startup (for example on missing privilege
  // tables) or was killed leaves mysql.sock behind. With no live PID and the
  // socket refusing connections, nothing can be identified or lost, so the
  // file is unlinked as mariadbd itself would. A live PID or an answering
  // socket still requires a confirmed identity.
  private async removeStaleSocket(name: string): Promise<void> {
    if (isWindows()) return
    const path = this.socketPath(name)
    const removed = await removeStaleUnixSocket({
      path,
      pidAlive: (await this.livePid(name)) !== null,
    })
    if (removed) logDebug(`Removed stale MariaDB socket ${path}`)
  }

  private async livePid(name: string): Promise<number | null> {
    const pidFile = paths.getContainerPidPath(name, { engine: ENGINE })
    try {
      const pid = Number((await readFile(pidFile, 'utf8')).trim())
      return Number.isSafeInteger(pid) &&
        pid > 0 &&
        platformService.isProcessRunning(pid)
        ? pid
        : null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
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
      `mariadb${ext}`,
    )
    if (existsSync(bundled)) return bundled
    return this.getMariadbClientPath()
  }

  private async runInstanceCheck(
    container: ContainerConfig,
    shutdown: boolean,
  ): Promise<boolean> {
    const { name, port } = container
    const dataDir = paths.getContainerDataPath(name, { engine: ENGINE })
    const candidates = [dataDir, await realpath(dataDir)]
    // Compare bytes on Unix, where two differently cased paths can name
    // different databases. MariaDB uses forward slashes for Windows paths.
    const pathBytes = candidates.map((path) => {
      const normalized = isWindows()
        ? path.replaceAll('\\', '/').toLowerCase()
        : path
      return `X'${Buffer.from(normalized).toString('hex')}'`
    })
    const serverPath = isWindows()
      ? "REPLACE(@@datadir, CHAR(92), '/')"
      : '@@datadir'
    const actual = `TRIM(TRAILING '/' FROM ${serverPath})`
    const identity = `@@port = ${Number(port)} AND BINARY ${isWindows() ? `LOWER(${actual})` : actual} IN (${pathBytes.join(',')})`
    const sql = shutdown
      ? `BEGIN NOT ATOMIC IF ${identity} THEN SHUTDOWN; ELSE SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='MariaDB instance identity mismatch'; END IF; END`
      : `SELECT ${identity}`
    const client = await this.getContainerClientPath(container)
    const auth = await this.getLocalAdminAuth(name)
    const transport = isWindows()
      ? ['--protocol=TCP', '-h', '127.0.0.1', '-P', String(port)]
      : ['--protocol=SOCKET', `--socket=${this.socketPath(name)}`]
    const args = [
      '--no-defaults',
      ...transport,
      '--skip-reconnect',
      '--batch',
      '--skip-column-names',
      '--connect-timeout=2',
      '--delimiter=//',
    ]
    async function check(credentials: LocalMariaDbAuth): Promise<boolean> {
      const { stdout } = await runMariaDbBinary(
        client,
        [...args, '-u', credentials.user, '-e', sql],
        { password: credentials.password, timeout: 5000 },
      )
      return shutdown || stdout.trim() === '1'
    }
    try {
      return await check(auth)
    } catch (error) {
      // Cloud writes the intended password before configuring a new data
      // directory. Only its private Unix socket can use the bootstrap login.
      if (
        isWindows() ||
        !auth.password ||
        !(error instanceof Error) ||
        !/ERROR (?:1045|1698)\b/.test(error.message)
      )
        throw error
      return check({ user: 'root' })
    }
  }

  private async matchesInstance(container: ContainerConfig): Promise<boolean> {
    try {
      return await this.runInstanceCheck(container, false)
    } catch (error) {
      logDebug(`Cannot confirm MariaDB instance: ${error}`)
      return false
    }
  }

  async stop(container: ContainerConfig): Promise<void> {
    const { name, port } = container
    await this.removeStaleSocket(name)
    const pid = await this.livePid(name)
    if (
      !pid &&
      !existsSync(this.socketPath(name)) &&
      !(await isTcpPortAccepting({ port, host: container.bindAddress }))
    )
      return
    const refusal = `Cannot confirm a safe stop for MariaDB "${name}". Check its data directory, PID file, socket and saved administrator credentials before retrying.`
    if (!pid) throw new StopRefusedError(refusal)
    try {
      // The identity test and shutdown run on a single authenticated session.
      // A PID read from disk is only used to wait, never to signal a process.
      await this.runInstanceCheck(container, true)
    } catch (error) {
      // MariaDB can close the SQL session with ER_SERVER_SHUTDOWN as it
      // handles SHUTDOWN. Verify the exit below without sending another stop.
      if (
        !(error instanceof Error) ||
        !/^ERROR 1053 \(08S01\)/m.test(error.message)
      )
        throw new StopRefusedError(refusal, { cause: error })
    }
    if (
      !(await pollUntilReady(
        async () =>
          !platformService.isProcessRunning(pid) &&
          !existsSync(this.socketPath(name)) &&
          !(await isTcpPortAccepting({ port, host: container.bindAddress })),
        { timeoutMs: 10_000 },
      ))
    ) {
      throw new StopRefusedError(
        `MariaDB shutdown was requested for "${name}" but process exit could not be confirmed. Check the server log and PID before retrying.`,
      )
    }
  }

  async status(container: ContainerConfig): Promise<StatusResult> {
    const running = await this.matchesInstance(container)
    return {
      running,
      message: running
        ? 'MariaDB is running'
        : 'MariaDB instance could not be confirmed',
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
    })
  }

  getConnectionString(container: ContainerConfig, database?: string): string {
    const { port } = container
    const db = database || container.database || 'mysql'
    return `mysql://${engineDef.superuser}@127.0.0.1:${port}/${db}`
  }

  override async getMariadbClientPath(): Promise<string> {
    const configPath = await configManager.getBinaryPath('mariadb')
    if (configPath) return configPath

    throw new Error(
      'mariadb client not found. Ensure MariaDB binaries are downloaded:\n' +
        '  spindb engines download mariadb',
    )
  }

  override async getMysqladminPath(): Promise<string> {
    const cfg = await configManager.getBinaryPath('mariadb-admin')
    if (cfg) return cfg

    throw new Error(
      'mariadb-admin not found. Ensure MariaDB binaries are downloaded:\n' +
        '  spindb engines download mariadb',
    )
  }

  async connect(container: ContainerConfig, database?: string): Promise<void> {
    const { name, port } = container
    const db = database || container.database || 'mysql'

    const mysql = await this.getMariadbClientPath()
    const auth = await this.getLocalAdminAuth(name)

    const spawnOptions: SpawnOptions = {
      stdio: 'inherit',
      env: buildMariaDbEnv(auth.password),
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

    const mysql = await this.getMariadbClientPath()
    const auth = await this.getLocalAdminAuth(name)

    try {
      await runMariaDbBinary(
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
          password: auth.password,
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

    const mysql = await this.getMariadbClientPath()
    const auth = await this.getLocalAdminAuth(name)

    try {
      await runMariaDbBinary(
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
          password: auth.password,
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
      const mysql = await this.getMariadbClientPath()
      const auth = await this.getLocalAdminAuth(name)

      const { stdout } = await runMariaDbBinary(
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
          password: auth.password,
        },
      )
      const size = parseInt(stdout.trim(), 10)
      return isNaN(size) ? null : size
    } catch {
      return null
    }
  }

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
    return normalizeRemoteDumpDefiners(
      result.remoteSource?.flavor === 'mariadb'
        ? result
        : await this.normalizeMysqlSourceDump(result, options?.targetVersion),
    )
  }

  override async copyRemoteStoredCode(
    container: ContainerConfig,
    options: { fromUrl: string; database: string },
  ): Promise<string[]> {
    try {
      const source = parseConnectionString(options.fromUrl)
      const server = await probeMysqlFamilyServer({
        host: source.host,
        port: parseInt(source.port, 10) || engineDef.defaultPort,
      })
      const dumpPath = await this.getDumpPath()
      const pluginDir = findMariaDbClientPluginDir(dumpPath)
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
        targetClientPath: await this.getMariadbClientPath(),
        isMariaDbTarget: true,
        normalizeLine:
          server.flavor === 'mariadb'
            ? undefined
            : (line, state) =>
                normalizeMysqlDumpForMariaDb(line, container.version, state),
      })
    } catch (error) {
      return [storedCodeNotCopied(error)]
    }
  }

  /** Rewrite the collation names in a MySQL source's dump for this target. */
  private async normalizeMysqlSourceDump(
    result: DumpResult,
    targetVersion?: string,
  ): Promise<DumpResult> {
    const rawPath = `${result.filePath}.mysql`
    const unregister = registerTempDump(rawPath)
    try {
      await rename(result.filePath, rawPath)
      const counts = await normalizeMariaDbDumpFile({
        inputPath: rawPath,
        outputPath: result.filePath,
        normalizeLine: (line, state) =>
          normalizeMysqlDumpForMariaDb(line, targetVersion, state),
      })
      if (counts.collationsMapped === 0 || !result.remoteSource) return result

      return {
        ...result,
        warnings: [
          ...(result.warnings ?? []),
          `Converted the dump for MariaDB: ${counts.collationsMapped} MySQL 0900 collations mapped`,
        ],
        remoteSource: {
          ...result.remoteSource,
          rewrites: {
            ...result.remoteSource.rewrites,
            collationsMapped: counts.collationsMapped,
          },
        },
      }
    } finally {
      await rm(rawPath, { force: true })
      unregister()
    }
  }

  private async dumpForRemoteImport(
    connectionString: string,
    outputPath: string,
    options?: RemoteDumpOptions,
  ): Promise<DumpResult> {
    const dumpPath = await this.getDumpPath()

    const { host, port, user, password, database } =
      parseConnectionString(connectionString)

    // Wire compression pays for itself on a slow remote source, but only a
    // MariaDB server on the other end may have it: see the note on
    // buildMariaDbRemoteDumpArgs for the MySQL hang it otherwise causes. The
    // probe never throws and reports `unknown` when it cannot read a greeting,
    // which leaves the connection uncompressed, exactly as before.
    const source = await probeMysqlFamilyServer({
      host,
      port: parseInt(port, 10) || engineDef.defaultPort,
    })

    const args = buildMariaDbRemoteDumpArgs({
      host,
      port,
      user,
      database,
      outputPath,
      excludeTables: options?.excludeTables,
      compress: source.flavor === 'mariadb',
      pluginDir: findMariaDbClientPluginDir(dumpPath),
    })

    const spawnOptions: SpawnOptions = {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildMariaDbEnv(password),
    }

    return new Promise((resolve, reject) => {
      const proc = spawn(dumpPath, args, spawnOptions)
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
          resolve({
            filePath: outputPath,
            stdout,
            stderr,
            code,
            remoteSource: {
              flavor: source.flavor,
              serverVersion: source.version || undefined,
              dumpTool: 'mariadb-dump',
            },
          })
        } else {
          reject(new Error(stderr || `mariadb-dump exited with code ${code}`))
        }
      })
    })
  }

  private async getDumpPath(): Promise<string> {
    const configPath = await configManager.getBinaryPath('mariadb-dump')
    if (configPath) return configPath

    throw new Error(
      'mariadb-dump not found. Ensure MariaDB binaries are downloaded:\n' +
        '  spindb engines download mariadb',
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
    const mysql = await this.getMariadbClientPath()
    const auth = await this.getLocalAdminAuth(name)

    // Get all connection IDs for the target database and kill them
    // We need to do this in two steps since MariaDB doesn't support subqueries in KILL
    const getIdsArgs = [
      mysql,
      '-h',
      '127.0.0.1',
      '-P',
      String(port),
      '-u',
      auth.user,
      '-N',
      '-B',
      '-e',
      `SELECT ID FROM information_schema.PROCESSLIST WHERE DB = '${database}' AND ID != CONNECTION_ID()`,
    ]

    try {
      const { stdout } = await runMariaDbBinary(
        getIdsArgs[0],
        getIdsArgs.slice(1),
        {
          password: auth.password,
        },
      )
      const lines = stdout
        .trim()
        .split('\n')
        .filter((l) => l.trim())
      const ids = lines.map((l) => l.trim()).filter((l) => /^\d+$/.test(l))

      for (const id of ids) {
        const killArgs = [
          mysql,
          '-h',
          '127.0.0.1',
          '-P',
          String(port),
          '-u',
          auth.user,
          '-e',
          `KILL CONNECTION ${id}`,
        ]
        try {
          await runMariaDbBinary(killArgs[0], killArgs.slice(1), {
            password: auth.password,
          })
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

    const mysql = await this.getMariadbClientPath()
    const auth = await this.getLocalAdminAuth(name)

    const args = ['-h', '127.0.0.1', '-P', String(port), '-u', auth.user, db]
    if (isWindows()) args.push('--default-character-set=utf8mb4')

    if (options.sql) {
      args.push('-e', options.sql)

      const spawnOptions: SpawnOptions = {
        // quiet keeps result output off stdout (a caller owns it) while the
        // client's errors still reach stderr.
        stdio: options.quiet ? ['inherit', 'ignore', 'inherit'] : 'inherit',
        env: buildMariaDbEnv(auth.password),
      }

      return new Promise((resolve, reject) => {
        const proc = spawn(mysql, args, spawnOptions)

        proc.on('error', reject)
        proc.on('close', (code) => {
          if (code === 0) {
            resolve()
          } else {
            reject(new Error(`mariadb client exited with code ${code}`))
          }
        })
      })
    } else if (options.file) {
      const spawnOptions: SpawnOptions = {
        stdio: ['pipe', options.quiet ? 'ignore' : 'inherit', 'inherit'],
        env: buildMariaDbEnv(auth.password),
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
            reject(new Error(`mariadb client exited with code ${code}`))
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

    const mariadb = await this.getMariadbClientPath()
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
      args.push('--ssl')
    }

    // Pass password via env to avoid exposing it in process listings
    const env = buildMariaDbEnv(options?.password ?? localAuth?.password)

    return new Promise((resolve, reject) => {
      const proc = spawn(mariadb, args, {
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
          reject(new Error(stderr || `mariadb exited with code ${code}`))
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
    const mariadb = await this.getMariadbClientPath()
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
      const proc = spawn(mariadb, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildMariaDbEnv(auth.password),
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
          reject(new Error(stderr || `mariadb exited with code ${code}`))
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
    const db = database || container.database || 'mysql'
    assertValidDatabaseName(db)
    const mariadb = await this.getMariadbClientPath()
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
        const proc = spawn(mariadb, modeArgs, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: buildMariaDbEnv(auth.password),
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
    const sql = `CREATE USER IF NOT EXISTS '${username}'@'%' IDENTIFIED BY '${escapedPass}'; CREATE USER IF NOT EXISTS '${username}'@'localhost' IDENTIFIED BY '${escapedPass}'; ALTER USER '${username}'@'%' IDENTIFIED BY '${escapedPass}'; ALTER USER '${username}'@'localhost' IDENTIFIED BY '${escapedPass}'; GRANT ALL ON \`${db}\`.* TO '${username}'@'%'; GRANT ALL ON \`${db}\`.* TO '${username}'@'localhost'; FLUSH PRIVILEGES;`

    // Send SQL via stdin to avoid leaking password in process argv
    const args = ['-h', '127.0.0.1', '-P', String(port), '-u', auth.user]

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(mariadb, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildMariaDbEnv(auth.password),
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

export const mariadbEngine = new MariaDBEngine()
