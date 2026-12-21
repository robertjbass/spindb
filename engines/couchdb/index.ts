import { spawn, type SpawnOptions } from 'child_process'
import { existsSync, readdirSync } from 'fs'
import { mkdir, writeFile, readFile, unlink } from 'fs/promises'
import { join, dirname } from 'path'
import { BaseEngine } from '../base-engine'
import { paths } from '../../config/paths'
import { getEngineDefaults } from '../../config/defaults'
import { platformService, isWindows } from '../../core/platform-service'
import { configManager } from '../../core/config-manager'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import {
  logDebug,
  logWarning,
  assertValidUsername,
} from '../../core/error-handler'
import { processManager } from '../../core/process-manager'
import { portManager } from '../../core/port-manager'
import { couchdbBinaryManager } from './binary-manager'
import { getBinaryUrl } from './binary-urls'
import {
  normalizeVersion,
  SUPPORTED_MAJOR_VERSIONS,
  COUCHDB_VERSION_MAP,
} from './version-maps'
import { fetchAvailableVersions as fetchHostdbVersions } from './hostdb-releases'
import {
  detectBackupFormat as detectBackupFormatImpl,
  restoreBackup,
} from './restore'
import { createBackup } from './backup'
import {
  couchdbApiRequest,
  DEFAULT_ADMIN_PASSWORD,
  DEFAULT_ADMIN_USER,
} from './api-client'
import {
  Engine,
  type Platform,
  type Arch,
  type ContainerConfig,
  type ProgressCallback,
  type BackupFormat,
  type BackupOptions,
  type BackupResult,
  type RestoreResult,
  type DumpResult,
  type StatusResult,
  type QueryResult,
  type QueryOptions,
  type CreateUserOptions,
  type UserCredentials,
} from '../../types'
import { parseRESTAPIResult } from '../../core/query-parser'

const ENGINE = 'couchdb'
const engineDef = getEngineDefaults(ENGINE)

type LocalCouchDBAuth = {
  username: string
  password: string
}

/**
 * Get the correct extension for CouchDB binary.
 * On Windows, CouchDB uses a .cmd batch file, not .exe
 */
function getCouchDBExtension(): string {
  return isWindows() ? '.cmd' : ''
}

/**
 * Generate CouchDB local.ini configuration content
 * CouchDB 3.x requires at least one admin account to start
 */
export function generateCouchDBConfig(options: {
  port: number
  dataDir: string
  logDir: string
  bindAddress?: string
  adminUsername?: string
  adminPassword?: string
}): string {
  const bindAddress = options.bindAddress || '127.0.0.1'
  const adminUsername = options.adminUsername || DEFAULT_ADMIN_USER
  const adminPassword = options.adminPassword || DEFAULT_ADMIN_PASSWORD

  return `; SpinDB generated CouchDB configuration
[couchdb]
database_dir = ${options.dataDir}
view_index_dir = ${options.dataDir}

[chttpd]
port = ${options.port}
bind_address = ${bindAddress}
; Allow anonymous access for local development (no login required)
require_valid_user = false

[chttpd_auth]
; Allow anonymous access to Fauxton dashboard
require_valid_user = false

[log]
; Without an explicit writer CouchDB logs to stderr, and spindb spawns the
; server with stderr set to 'ignore' - so every line, including the reason a
; request failed, went to /dev/null. The writer below is what makes the file
; setting mean anything.
writer = file
file = ${options.logDir}/couchdb.log
; warning keeps errors and warnings but not the one notice line per HTTP
; request, which grows the never-rotated log with every document id and query.
level = warning

[admins]
; CouchDB 3.x requires admin account for privileged API operations
${adminUsername} = ${adminPassword}
`
}

/**
 * Re-point the absolute paths in an existing local.ini at THIS container.
 *
 * Replaces `database_dir` / `view_index_dir` (and the `[log] file`, matched on
 * the couchdb.log filename so no unrelated `file =` key is touched). Keys that
 * are missing - a hand-written config - are inserted under `[couchdb]`, adding
 * the section if it is absent, so the result is always self-consistent.
 */
function repointCouchDBPaths(
  config: string,
  dataDir: string,
  logDir?: string,
): string {
  let out = config
  for (const key of ['database_dir', 'view_index_dir']) {
    const line = `${key} = ${dataDir}`
    const existing = new RegExp(`^${key} = .*$`, 'm')
    if (existing.test(out)) {
      out = out.replace(existing, line)
    } else if (/^\[couchdb\]/m.test(out)) {
      out = out.replace(
        /^\[couchdb\][^\n]*\n?/m,
        (header) => `${header}${line}\n`,
      )
    } else {
      out = `[couchdb]\n${line}\n\n${out.trimStart()}`
    }
  }
  if (logDir !== undefined) {
    out = out.replace(
      /^file = .*couchdb\.log$/m,
      `file = ${logDir}/couchdb.log`,
    )
  }
  return out
}

/**
 * Guarantee the `[log]` section actually writes to the file it names.
 *
 * CouchDB's default log writer is stderr, and spindb spawns the server with
 * stderr set to 'ignore' - so a config that sets `[log] file` but never
 * `writer = file` throws every line away. Containers created before this fix
 * have exactly that config on disk, which is why a failing request (a 500 from
 * the query server, for one) left nothing behind to read. An existing `writer`
 * line is a deliberate choice and is left alone; the insert is idempotent.
 */
function ensureCouchDBLogWriter(config: string, logDir?: string): string {
  if (/^\s*writer\s*=/m.test(config)) return config
  if (/^\[log\]/m.test(config)) {
    return config.replace(
      /^\[log\][^\n]*\n?/m,
      (header) => `${header}writer = file\n`,
    )
  }
  if (logDir === undefined) return config
  return `${config.trimEnd()}\n\n[log]\nwriter = file\nfile = ${logDir}/couchdb.log\nlevel = warning\n`
}

/**
 * Move the `[log] level` SpinDB used to generate (`info`, which logs a notice
 * line for every HTTP request) to `warning`. Only that exact old default is
 * changed: any other level is a deliberate choice and is kept. Runs on every
 * start, so an existing container picks it up on its next start.
 */
export function quietCouchDBLogLevel(config: string): string {
  return config.replace(/^\[log\][^\n]*\n(?:(?!\[)[^\n]*\n?)*/m, (section) =>
    section.replace(/^level[ \t]*=[ \t]*info[ \t]*$/m, 'level = warning'),
  )
}

/** A resolved CouchDB query-server command, as the launcher's env vars want it. */
export type CouchDBQueryServer = {
  /** `COUCHDB_QUERY_SERVER_JAVASCRIPT`, or undefined to keep the launcher default. */
  javascript?: string
  /** `COUCHDB_QUERY_SERVER_COFFEESCRIPT`, or undefined to keep the launcher default. */
  coffeescript?: string
}

/**
 * Work out which JavaScript query server this CouchDB install can actually run.
 *
 * CouchDB runs `validate_doc_update` / map functions in an external query
 * server process, so any write to `_users` (whose `_design/_auth` has one) fails
 * with a 500 `internal_server_error` when that process cannot start. That is how
 * `spindb users create` broke on Linux.
 *
 * spindb used to set `COUCHDB_QUERY_SERVER_JAVASCRIPT` to the bare
 * `<binDir>/bin/couchjs` binary, which is wrong three times over: the launcher's
 * own default is a binary PLUS a script (`./bin/couchjs ./share/server/main.js`)
 * and the bare binary just prints usage and exits; the Linux hostdb tarballs
 * ship a `bin/couchjs` linked against a `libmozjs-78.so.0` they do not ship; and
 * the macOS 3.5.2 artifact has no `bin/couchjs` at all.
 *
 * CouchDB 3.5 bundles a self-contained QuickJS query server instead, at
 * `<binDir>/lib/couch_quickjs-<version>/priv/couchjs_mainjs` (coffee twin
 * `couchjs_coffee`), with no mozjs dependency. It is found by GLOBBING the lib
 * directory rather than by interpolating the container's version, so a build
 * whose bundled `couch_quickjs` version does not match the CouchDB version
 * cannot silently break it.
 *
 * When no QuickJS build is present, nothing is returned and the launcher's own
 * relative default applies (the launcher `cd`s to the install root first, so its
 * relative paths resolve correctly). The bare-binary value is never produced.
 */
/**
 * Order two `couch_quickjs-<version>` directory names NUMERICALLY.
 *
 * A lexical sort ranks `couch_quickjs-3.10.0` BELOW `couch_quickjs-3.9.0`, so
 * an install carrying both would pick the older build. Each version component
 * is compared as a number; a component that is not a plain integer (a `-rc1`
 * suffix, anything unparsable) sorts LAST, so a prerelease never outranks the
 * release it precedes.
 */
function compareQuickJSVersions(a: string, b: string): number {
  const parts = (dir: string) =>
    dir
      .slice('couch_quickjs-'.length)
      .split('.')
      .map((part) => (/^\d+$/.test(part) ? Number(part) : -1))

  const left = parts(a)
  const right = parts(b)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const l = left[i] ?? -1
    const r = right[i] ?? -1
    if (l !== r) return l - r
  }
  return 0
}

export function resolveCouchDBQueryServer(options: {
  binDir: string
  /** Injected for tests; defaults to `fs.existsSync`. */
  exists?: (path: string) => boolean
  /** Injected for tests; defaults to `fs.readdirSync`, empty on any error. */
  readDir?: (path: string) => string[]
}): CouchDBQueryServer {
  const exists = options.exists ?? existsSync
  const readDir = options.readDir ?? readdirSync

  // A missing or unreadable lib directory is "no QuickJS", never a throw: the
  // caller is `start()`, and an install-tree quirk must not abort a startup
  // that the launcher default can still handle.
  let libEntries: string[] = []
  try {
    libEntries = readDir(join(options.binDir, 'lib'))
  } catch {
    libEntries = []
  }

  const quickjsDirs = libEntries
    .filter((entry) => entry.startsWith('couch_quickjs-'))
    .sort((a, b) => compareQuickJSVersions(b, a))

  for (const dir of quickjsDirs) {
    const priv = join(options.binDir, 'lib', dir, 'priv')
    const main = ['couchjs_mainjs', 'couchjs_mainjs.exe']
      .map((name) => join(priv, name))
      .find((candidate) => exists(candidate))
    if (!main) continue
    const coffee = ['couchjs_coffee', 'couchjs_coffee.exe']
      .map((name) => join(priv, name))
      .find((candidate) => exists(candidate))
    return { javascript: main, coffeescript: coffee }
  }

  return {}
}

export function patchCouchDBConfig(
  existingConfig: string,
  options: {
    port: number
    bindAddress?: string
    adminUsername?: string
    adminPassword?: string
    /**
     * This container's data directory. When given, `database_dir` and
     * `view_index_dir` are re-asserted to it.
     *
     * REQUIRED for correctness on a BRANCH or a rename: generateCouchDBConfig
     * writes those keys as ABSOLUTE paths, and a branch is a byte copy of the
     * container dir - so without this the branch's local.ini still points at the
     * PARENT's data dir and two CouchDB nodes run against one set of files. That
     * surfaced as `read_beyond_eof` on the parent's `_dbs.couch` while querying
     * the branch, with the branch otherwise looking healthy (it starts, and /_up
     * returns 200). Re-asserting on every start also self-heals a container that
     * was already branched before this fix.
     */
    dataDir?: string
    /** This container's log directory; `[log] file` is re-pointed into it. */
    logDir?: string
  },
): string {
  let config = existingConfig
  config = config.replace(/^port = \d+/m, `port = ${options.port}`)
  config = ensureCouchDBLogWriter(config, options.logDir)
  config = quietCouchDBLogLevel(config)
  if (options.dataDir !== undefined) {
    config = repointCouchDBPaths(config, options.dataDir, options.logDir)
  }
  if (options.bindAddress !== undefined) {
    config = config.replace(
      /^bind_address = .+/m,
      `bind_address = ${options.bindAddress}`,
    )
  }
  if (options.adminUsername && options.adminPassword) {
    const managedAdminLine = `${options.adminUsername} = ${options.adminPassword}`
    const escapedUsername = options.adminUsername.replace(
      /[.*+?^${}()|[\]\\]/g,
      '\\$&',
    )
    const managedAdminPattern = new RegExp(`^${escapedUsername}\\s*=`, 'm')

    // An EXISTING admin entry is the source of truth and is PRESERVED. A
    // deployment (e.g. Layerbase Cloud) rotates the [admins] password
    // out-of-band, then restarts; re-asserting spindb's saved/default password
    // on every start would fight that. Worse, the previous section-matching
    // regex (`/\[admins\][\s\S]*?(?=\n\[|$)/m`) mis-parsed a trailing [admins]
    // section: with the `m` flag `$` matches end-of-LINE, so it captured only
    // the `[admins]` header and then APPENDED a second `admin =` line. CouchDB
    // then holds two conflicting admin passwords and, after a few failed logins
    // with the "wrong" one, returns 403 "Account is temporarily locked due to
    // multiple authentication failures". The admin is written once when the
    // config is first generated (generateCouchDBConfig); later starts must not
    // touch an entry that already exists - only add one if it is missing.
    if (!managedAdminPattern.test(config)) {
      if (/^\[admins\]/m.test(config)) {
        config = config.replace(
          /^\[admins\][^\n]*\n?/m,
          (header) => `${header}${managedAdminLine}\n`,
        )
      } else {
        config = `${config.trimEnd()}\n\n[admins]\n${managedAdminLine}\n`
      }
    }
  }
  return config
}

/**
 * Which readiness request CouchDB rejected, with its status and reason
 * (e.g. `GET /_up: 401 unauthorized (Name or password is incorrect.)`).
 * A 401 means the credentials were not accepted at that moment; a 403
 * "locked" means CouchDB's brute-force lockout tripped.
 */
function describeRejection(
  request: string,
  response: { status: number; data: unknown },
): string {
  const data = response.data as { error?: unknown; reason?: unknown } | null
  const error = typeof data?.error === 'string' ? ` ${data.error}` : ''
  const reason = typeof data?.reason === 'string' ? ` (${data.reason})` : ''
  return `${request}: ${response.status}${error}${reason}`
}

function readinessRejectedMessage(detail: string): string {
  return `CouchDB rejected the readiness check (${detail}). Verify the saved admin credentials before restarting.`
}

/**
 * Whether local.ini's `[admins]` section still holds `username` with a
 * plaintext password. CouchDB 3.5 hashes a newly added admin in the
 * background after the HTTP API is already serving, and writes the
 * `-pbkdf2...` hash back to local.ini when done; until then that admin's
 * logins get 401 "Name or password is incorrect". Hashed values start with
 * `-` (`-pbkdf2-`, `-pbkdf2:sha256-`, `-hashed-`).
 */
export function hasUnhashedAdmin(
  iniContent: string,
  username: string,
): boolean {
  const section = iniContent.match(
    /^\[admins\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m,
  )
  if (!section) return false
  for (const line of section[1].split('\n')) {
    const match = line.match(/^\s*([^;=\s][^=]*?)\s*=\s*(.*?)\s*$/)
    if (match && match[1] === username) return !match[2].startsWith('-')
  }
  return false
}

/**
 * Generate container-specific vm.args with unique Erlang node name
 * Each CouchDB instance needs a unique node name to avoid conflicts
 */
function generateVmArgs(port: number, _containerDir: string): string {
  // Use port in node name to ensure uniqueness
  const nodeName = `couchdb_${port}@127.0.0.1`

  // Read base vm.args and replace the node name
  return `# SpinDB generated CouchDB vm.args
# Unique node name based on port to allow multiple instances
-name ${nodeName}

# All nodes must share the same magic cookie for distributed Erlang to work.
# -setcookie

# Which interfaces should the node listen on?
-kernel inet_dist_use_interface {127,0,0,1}

# Tell kernel and SASL not to log anything
-kernel error_logger silent
-sasl sasl_error_logger false

# Prevent overlapping partitions
-kernel prevent_overlapping_partitions false

# Erlang process limit
+P 1048576

# Increase the pool of dirty IO schedulers
+SDio 16

# Increase distribution buffer size
+zdbbl 32768

# Disable interactive shell
+Bd -noinput

# Set maximum SSL session lifetime
-ssl session_lifetime 300

# OS Mon Settings - disable all monitoring on Windows to avoid win32sysinfo issues
-os_mon start_cpu_sup false
-os_mon start_memsup false
-os_mon start_disksup false
`
}

/**
 * Generate Erlang sys.config to disable os_mon features before application starts.
 * On Windows, os_mon tries to use win32sysinfo which may crash if the port program
 * is missing or broken. Setting these in sys.config takes effect before os_mon starts.
 */
function generateSysConfig(): string {
  // Minimal Erlang sys.config - no comments, just config
  // os_mon settings must be set BEFORE the application starts
  return `[{os_mon,[{start_cpu_sup,false},{start_disksup,false},{start_memsup,false}]}].
`
}

/**
 * Parse a CouchDB connection string for remote operations
 */
function parseCouchDBConnectionString(connectionString: string): {
  baseUrl: string
  headers: Record<string, string>
  database?: string
} {
  let url: URL
  let scheme = 'http'

  // Handle couchdb:// scheme by converting to http://
  let normalized = connectionString.trim()
  if (normalized.startsWith('couchdb://')) {
    normalized = normalized.replace('couchdb://', 'http://')
  }

  // Ensure scheme is present
  if (!normalized.startsWith('http://') && !normalized.startsWith('https://')) {
    normalized = `http://${normalized}`
  }

  try {
    url = new URL(normalized)
    scheme = url.protocol.replace(':', '')
  } catch {
    throw new Error(
      `Invalid CouchDB connection string: ${connectionString}\n` +
        'Expected format: http://host:port or couchdb://host:port',
    )
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }

  // Handle basic auth if present
  if (url.username && url.password) {
    const auth = Buffer.from(`${url.username}:${url.password}`).toString(
      'base64',
    )
    headers['Authorization'] = `Basic ${auth}`
  }

  // Construct base URL without auth and query params
  const port = url.port || '5984'
  const baseUrl = `${scheme}://${url.hostname}:${port}`

  // Extract database from pathname
  const pathname = url.pathname || ''
  const database =
    pathname.length > 1 ? pathname.slice(1).split('/')[0] : undefined

  return { baseUrl, headers, database }
}

/**
 * Make an HTTP request to a remote CouchDB server
 */
async function remoteCouchDBRequest(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: Record<string, unknown>,
  timeoutMs = 30000,
): Promise<{ status: number; data: unknown }> {
  const url = `${baseUrl}${path}`

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs)

  const options: RequestInit = {
    method,
    headers,
    signal: controller.signal,
  }

  if (body) {
    options.body = JSON.stringify(body)
  }

  try {
    const response = await fetch(url, options)

    let data: unknown
    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('application/json')) {
      data = await response.json()
    } else {
      data = await response.text()
    }

    return { status: response.status, data }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(
        `Remote CouchDB request timed out after ${timeoutMs / 1000}s: ${method} ${path}`,
      )
    }
    throw error
  } finally {
    clearTimeout(timeoutId)
  }
}

export class CouchDBEngine extends BaseEngine {
  name = ENGINE
  displayName = 'CouchDB'
  defaultPort = engineDef.defaultPort
  supportedVersions = SUPPORTED_MAJOR_VERSIONS

  // Get platform info for binary operations
  getPlatformInfo(): { platform: Platform; arch: Arch } {
    return platformService.getPlatformInfo()
  }

  // Fetch available versions from hostdb
  async fetchAvailableVersions(): Promise<Record<string, string[]>> {
    return fetchHostdbVersions()
  }

  // Get binary download URL from hostdb
  getBinaryUrl(version: string, platform: Platform, arch: Arch): string {
    return getBinaryUrl(version, platform, arch)
  }

  // Resolves version string to full version (e.g., '3' -> '3.5.1')
  resolveFullVersion(version: string): string {
    if (/^\d+\.\d+\.\d+$/.test(version)) {
      return version
    }
    if (COUCHDB_VERSION_MAP[version]) {
      return COUCHDB_VERSION_MAP[version]
    }
    // Normalize to exactly 3 segments (e.g., "3" -> "3.0.0", "3.5" -> "3.5.0")
    const segments = version.split('.').slice(0, 3)
    while (segments.length < 3) {
      segments.push('0')
    }
    return segments.join('.')
  }

  // Get the path where binaries for a version would be installed
  getBinaryPath(version: string): string {
    const fullVersion = this.resolveFullVersion(version)
    const { platform: p, arch: a } = this.getPlatformInfo()
    return paths.getBinaryPath({
      engine: 'couchdb',
      version: fullVersion,
      platform: p,
      arch: a,
    })
  }

  // Verify that CouchDB binaries are available
  async verifyBinary(binPath: string): Promise<boolean> {
    // CouchDB has a startup script rather than a direct binary
    // On Windows it's .cmd, on Unix it's just 'couchdb'
    const serverPath = join(binPath, 'bin', `couchdb${getCouchDBExtension()}`)
    return existsSync(serverPath)
  }

  // Check if a specific CouchDB version is installed
  async isBinaryInstalled(version: string): Promise<boolean> {
    const { platform, arch } = this.getPlatformInfo()
    return couchdbBinaryManager.isInstalled(version, platform, arch)
  }

  /**
   * Ensure CouchDB binaries are available for a specific version
   */
  async ensureBinaries(
    version: string,
    onProgress?: ProgressCallback,
  ): Promise<string> {
    const { platform, arch } = this.getPlatformInfo()

    const binPath = await couchdbBinaryManager.ensureInstalled(
      version,
      platform,
      arch,
      onProgress,
    )

    // Register binaries in config
    const toolPath = join(binPath, 'bin', `couchdb${getCouchDBExtension()}`)
    if (existsSync(toolPath)) {
      await configManager.setBinaryPath('couchdb', toolPath, 'bundled')
    }

    return binPath
  }

  /**
   * Initialize a new CouchDB data directory
   */
  async initDataDir(
    containerName: string,
    _version: string,
    options: Record<string, unknown> = {},
  ): Promise<string> {
    const dataDir = paths.getContainerDataPath(containerName, {
      engine: ENGINE,
    })
    const containerDir = paths.getContainerPath(containerName, {
      engine: ENGINE,
    })
    const port = (options.port as number) || engineDef.defaultPort

    // Create directories
    if (!existsSync(dataDir)) {
      await mkdir(dataDir, { recursive: true })
      logDebug(`Created CouchDB data directory: ${dataDir}`)
    }

    const logDir = join(containerDir, 'log')
    if (!existsSync(logDir)) {
      await mkdir(logDir, { recursive: true })
    }

    // Generate local.ini config
    const configPath = join(containerDir, 'local.ini')
    const configContent = generateCouchDBConfig({
      port,
      dataDir,
      logDir,
    })
    await writeFile(configPath, configContent)
    logDebug(`Generated CouchDB config: ${configPath}`)

    // Generate container-specific vm.args with unique node name
    const vmArgsPath = join(containerDir, 'vm.args')
    const vmArgsContent = generateVmArgs(port, containerDir)
    await writeFile(vmArgsPath, vmArgsContent)
    logDebug(`Generated CouchDB vm.args: ${vmArgsPath}`)

    return dataDir
  }

  // Get the path to couchdb server
  async getCouchDBServerPath(version: string): Promise<string> {
    const { platform, arch } = this.getPlatformInfo()
    const fullVersion = normalizeVersion(version)
    const binPath = paths.getBinaryPath({
      engine: 'couchdb',
      version: fullVersion,
      platform,
      arch,
    })
    const serverPath = join(binPath, 'bin', `couchdb${getCouchDBExtension()}`)
    if (existsSync(serverPath)) {
      return serverPath
    }
    throw new Error(
      `CouchDB ${version} is not installed. Run: spindb engines download couchdb ${version}`,
    )
  }

  // Get the path to couchdb binary
  async getCouchDBPath(version?: string): Promise<string> {
    const cached = await configManager.getBinaryPath('couchdb')
    if (cached && existsSync(cached)) {
      return cached
    }

    if (version) {
      const { platform, arch } = this.getPlatformInfo()
      const fullVersion = normalizeVersion(version)
      const binPath = paths.getBinaryPath({
        engine: 'couchdb',
        version: fullVersion,
        platform,
        arch,
      })
      const couchdbPath = join(
        binPath,
        'bin',
        `couchdb${getCouchDBExtension()}`,
      )
      if (existsSync(couchdbPath)) {
        return couchdbPath
      }
    }

    throw new Error(
      'couchdb not found. Run: spindb engines download couchdb <version>',
    )
  }

  private async getLocalAdminAuth(
    containerName: string,
  ): Promise<LocalCouchDBAuth | null> {
    const savedCreds = await loadCredentials(
      containerName,
      Engine.CouchDB,
      getDefaultUsername(Engine.CouchDB),
    )

    return savedCreds
      ? {
          username: savedCreds.username,
          password: savedCreds.password,
        }
      : null
  }

  private async getRuntimeAdminAuth(
    containerName: string,
  ): Promise<LocalCouchDBAuth> {
    return (
      (await this.getLocalAdminAuth(containerName)) ?? {
        username: DEFAULT_ADMIN_USER,
        password: DEFAULT_ADMIN_PASSWORD,
      }
    )
  }

  private async requestLocal(
    container: ContainerConfig,
    method: string,
    path: string,
    body?: Record<string, unknown>,
    timeoutMs?: number,
    auth?: LocalCouchDBAuth | null,
  ): Promise<{ status: number; data: unknown }> {
    return couchdbApiRequest(
      container.port,
      method,
      path,
      body,
      timeoutMs,
      auth === null
        ? null
        : (auth ?? (await this.getRuntimeAdminAuth(container.name))),
    )
  }

  /**
   * Start CouchDB server
   */
  async start(
    container: ContainerConfig,
    onProgress?: ProgressCallback,
  ): Promise<{ port: number; connectionString: string }> {
    const { name, port, version, binaryPath } = container
    const savedAdminAuth = await this.getLocalAdminAuth(name)

    // Check if already running
    const alreadyRunning = await processManager.isRunning(name, {
      engine: ENGINE,
    })
    if (alreadyRunning) {
      return {
        port,
        connectionString: this.getConnectionString(container),
      }
    }

    // Find couchdb binary
    let couchdbServer: string | null = null

    if (binaryPath && existsSync(binaryPath)) {
      const serverPath = join(
        binaryPath,
        'bin',
        `couchdb${getCouchDBExtension()}`,
      )
      if (existsSync(serverPath)) {
        couchdbServer = serverPath
        logDebug(`Using stored binary path: ${couchdbServer}`)
      }
    }

    if (!couchdbServer) {
      try {
        couchdbServer = await this.getCouchDBServerPath(version)
      } catch (error) {
        const originalMessage =
          error instanceof Error ? error.message : String(error)
        throw new Error(
          `CouchDB ${version} is not installed. Run: spindb engines download couchdb ${version}\n` +
            `  Original error: ${originalMessage}`,
        )
      }
    }

    logDebug(`Using couchdb for version ${version}: ${couchdbServer}`)

    const containerDir = paths.getContainerPath(name, { engine: ENGINE })
    const configPath = join(containerDir, 'local.ini')
    const dataDir = paths.getContainerDataPath(name, { engine: ENGINE })
    const logDir = join(containerDir, 'log')
    const logFile = join(logDir, 'couchdb.log')
    const pidFile = join(containerDir, 'couchdb.pid')

    // Check port availability
    const portWaitTimeout = isWindows() ? 60000 : 0
    const portCheckStart = Date.now()
    const portCheckInterval = 1000

    while (!(await portManager.isPortAvailable(port))) {
      if (Date.now() - portCheckStart >= portWaitTimeout) {
        throw new Error(`Port ${port} is already in use.`)
      }
      logDebug(`Waiting for port ${port} to become available...`)
      await new Promise((resolve) => setTimeout(resolve, portCheckInterval))
    }

    // Preserve existing config (user may have added [admins] credentials, etc.)
    // Only generate fresh config on first start
    const bindAddress = container.bindAddress ?? '127.0.0.1'
    if (existsSync(configPath)) {
      const existingConfig = await readFile(configPath, 'utf-8')
      const patchedConfig = patchCouchDBConfig(existingConfig, {
        port,
        bindAddress,
        adminUsername: savedAdminAuth?.username,
        adminPassword: savedAdminAuth?.password,
        // Always re-assert this container's own paths: a branched (or renamed)
        // container inherits the SOURCE's absolute database_dir and would
        // otherwise open the parent's files.
        dataDir,
        logDir,
      })
      await writeFile(configPath, patchedConfig)
    } else {
      const configContent = generateCouchDBConfig({
        port,
        dataDir,
        logDir,
        bindAddress,
        adminUsername: savedAdminAuth?.username,
        adminPassword: savedAdminAuth?.password,
      })
      await writeFile(configPath, configContent)
    }

    // Regenerate vm.args with unique node name for this port
    const vmArgsPath = join(containerDir, 'vm.args')
    const vmArgsContent = generateVmArgs(port, containerDir)
    await writeFile(vmArgsPath, vmArgsContent)

    onProgress?.({ stage: 'starting', message: 'Starting CouchDB...' })

    logDebug(`Starting couchdb with config: ${configPath}`)

    // Get the binary directory for default config paths
    const binDir = dirname(dirname(couchdbServer))
    const defaultIni = join(binDir, 'etc', 'default.ini')

    // CouchDB uses COUCHDB_INI_FILES to load config files in order
    // COUCHDB_ARGS_FILE specifies custom vm.args with unique node name
    // On Windows, CouchDB may need additional paths set
    // The JavaScript query server runs every validate_doc_update and map
    // function, so a wrong value here turns any write to _users into a 500.
    const queryServer = resolveCouchDBQueryServer({ binDir })
    if (queryServer.javascript) {
      logDebug(`Using CouchDB query server: ${queryServer.javascript}`)
    } else {
      logDebug(
        'No bundled QuickJS query server found; using the launcher default',
      )
    }

    const env: Record<string, string | undefined> = {
      ...process.env,
      COUCHDB_INI_FILES: `${defaultIni} ${configPath}`,
      COUCHDB_ARGS_FILE: vmArgsPath,
      // Set CouchDB binary directory for Windows
      COUCHDB_BINDIR: join(binDir, 'bin'),
    }

    if (queryServer.javascript) {
      env.COUCHDB_QUERY_SERVER_JAVASCRIPT = queryServer.javascript
    }
    if (queryServer.coffeescript) {
      env.COUCHDB_QUERY_SERVER_COFFEESCRIPT = queryServer.coffeescript
    }

    // On Windows, use sys.config to disable os_mon before it starts
    // The vm.args settings are too late - os_mon crashes during init
    // Erlang reads releases/sys.config at startup, so we modify that file
    if (isWindows()) {
      const sysConfigContent = generateSysConfig()

      // The CRITICAL location - Erlang release reads from releases/sys.config
      const releasesSysConfig = join(binDir, 'releases', 'sys.config')
      await writeFile(releasesSysConfig, sysConfigContent)

      // Copy vm.args to where Windows CouchDB expects it
      const expectedVmArgs = join(binDir, 'etc', 'vm.args')
      await writeFile(expectedVmArgs, vmArgsContent)

      // Also update releases/vm.args
      const releasesVmArgs = join(binDir, 'releases', 'vm.args')
      await writeFile(releasesVmArgs, vmArgsContent)

      // CRITICAL: Write config to binary's etc/local.ini
      // Windows CouchDB doesn't respect COUCHDB_INI_FILES env var and may not scan local.d/
      // Write directly to etc/local.ini which CouchDB definitely reads
      // Note: This means only one container can run per binary install (typical for local dev)
      const localIniPath = join(binDir, 'etc', 'local.ini')
      const localIniContent = await readFile(configPath, 'utf-8')
      await writeFile(localIniPath, localIniContent)
      logDebug(`Wrote config to ${localIniPath}`)

      // Modify the os_mon.app file directly to disable features
      // This sets the default env values in the application spec itself
      const osMonAppPath = join(
        binDir,
        'lib',
        'os_mon-2.9.1',
        'ebin',
        'os_mon.app',
      )
      try {
        const osMonApp = await readFile(osMonAppPath, 'utf8')
        // Replace the default env settings to disable all features
        const modifiedApp = osMonApp
          .replace('{start_cpu_sup, true}', '{start_cpu_sup, false}')
          .replace('{start_disksup, true}', '{start_disksup, false}')
          .replace('{start_memsup, true}', '{start_memsup, false}')
        await writeFile(osMonAppPath, modifiedApp)
        logDebug('Modified os_mon.app to disable features')
      } catch (err) {
        logDebug(`Failed to modify os_mon.app: ${err}`)
      }

      // Add os_mon priv/bin to PATH so win32sysinfo.exe can be found
      const osMonPrivBin = join(binDir, 'lib', 'os_mon-2.9.1', 'priv', 'bin')
      const existingPath = env.PATH || process.env.PATH || ''
      env.PATH = `${osMonPrivBin};${existingPath}`

      logDebug(`Wrote sys.config to ${releasesSysConfig}`)
      logDebug(`Wrote vm.args to ${releasesVmArgs}`)
      logDebug(`Added to PATH: ${osMonPrivBin}`)
    }

    // Spawn CouchDB process
    if (isWindows()) {
      return new Promise((resolve, reject) => {
        // On Windows, run from the CouchDB installation directory
        // The Erlang VM expects to find files relative to its installation
        const spawnOpts: SpawnOptions = {
          cwd: binDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
          windowsHide: true,
          env,
        }

        // On Windows, .cmd files must be executed via cmd.exe
        const proc = spawn('cmd.exe', ['/c', couchdbServer!], spawnOpts)
        let settled = false
        let stderrOutput = ''
        let stdoutOutput = ''

        proc.on('error', (err) => {
          if (settled) return
          settled = true
          reject(new Error(`Failed to spawn CouchDB server: ${err.message}`))
        })

        proc.on('exit', (code, signal) => {
          if (settled) return
          settled = true
          const reason = signal ? `signal ${signal}` : `code ${code}`
          reject(
            new Error(
              `CouchDB process exited unexpectedly (${reason}).\n` +
                `Stderr: ${stderrOutput || '(none)'}\n` +
                `Stdout: ${stdoutOutput || '(none)'}`,
            ),
          )
        })

        proc.stdout?.on('data', (data: Buffer) => {
          stdoutOutput += data.toString()
        })
        proc.stderr?.on('data', (data: Buffer) => {
          stderrOutput += data.toString()
        })

        proc.unref()

        setTimeout(async () => {
          if (settled) return

          if (!proc.pid) {
            settled = true
            reject(new Error('CouchDB server process failed to start (no PID)'))
            return
          }

          try {
            await writeFile(pidFile, String(proc.pid))
          } catch {
            // Non-fatal
          }

          const ready = await this.waitForReady({
            port,
            adminAuth: savedAdminAuth,
            // No configPath: where Windows CouchDB persists the admin hash is
            // unverified (not etc/local.ini, per CI), so skip the hash wait
            // here. The boot race this guards against was only seen on Linux.
          })
          if (settled) return

          if (ready === true) {
            settled = true
            resolve({
              port,
              connectionString: this.getConnectionString(container),
            })
          } else {
            settled = true

            if (proc.pid && platformService.isProcessRunning(proc.pid)) {
              try {
                await platformService.terminateProcess(proc.pid, true)
              } catch {
                // Ignore cleanup errors
              }
            }

            if (typeof ready === 'object') {
              reject(new Error(readinessRejectedMessage(ready.rejected)))
              return
            }
            reject(
              new Error(
                `CouchDB failed to start within timeout.\n` +
                  `Binary: ${couchdbServer}\n` +
                  `Config: ${configPath}\n` +
                  `Log file: ${logFile}`,
              ),
            )
          }
        }, 500)
      })
    }

    // macOS/Linux
    const proc = spawn(couchdbServer, [], {
      cwd: containerDir,
      stdio: ['ignore', 'ignore', 'ignore'],
      detached: true,
      env,
    })
    proc.unref()

    if (!proc.pid) {
      throw new Error('CouchDB server process failed to start (no PID)')
    }

    try {
      await writeFile(pidFile, String(proc.pid))
    } catch {
      // Non-fatal
    }

    const ready = await this.waitForReady({
      port,
      adminAuth: savedAdminAuth,
      configPath,
    })

    if (ready === true) {
      return {
        port,
        connectionString: this.getConnectionString(container),
      }
    }

    if (typeof ready === 'object') {
      // The launcher execs the Erlang VM, which shuts down slowly on SIGTERM.
      // Wait for it (stop() force-kills after a grace period and clears the
      // port and PID file) so the next start does not collide with it.
      await this.stop(container)
      throw new Error(readinessRejectedMessage(ready.rejected))
    }

    throw new Error(
      `CouchDB failed to start within timeout.\n` +
        `Binary: ${couchdbServer}\n` +
        `Config: ${configPath}\n` +
        `Log file: ${logFile}`,
    )
  }

  // Wait for CouchDB to be ready.
  //
  // CouchDB's chttpd HTTP listener binds and serves `GET /` before the rest of
  // the node (mem3 / fabric / cluster machinery) has finished bootstrapping.
  // On slow runners (notably GitHub Actions macOS x64) the gap is wide enough
  // that the very next operation — a GET against a user database — can hit the
  // half-initialized node and return a 5xx with `{"error":"no_majority"}`,
  // which then poisons follow-up restore/PUT logic.
  //
  // Three-stage gate:
  //   1. `GET /_up` returns `{"status":"ok"}` — chttpd is up.
  //   2. `GET /<nonexistent-db>` returns 404 — the routing layer can talk
  //      to mem3/fabric for reads.
  //   3. `PUT /<probe-db>` + `DELETE` succeed — the cluster writer
  //      machinery (shard-creation) is also bootstrapped. Without this
  //      third stage the reader can be ready while writes still 5xx, and
  //      any caller doing `PUT /<dbname>` (e.g. restore, tests) fails.
  private async waitForReady({
    port,
    adminAuth = null,
    configPath,
    timeoutMs = 30000,
  }: {
    port: number
    adminAuth?: LocalCouchDBAuth | null
    configPath?: string
    timeoutMs?: number
  }): Promise<boolean | { rejected: string }> {
    const startTime = Date.now()
    const checkInterval = 500
    // Upper bound on waiting for CouchDB to hash a new admin (normally well
    // under a second). Past it, log in anyway: if the hash never lands in
    // configPath, a real login beats a silent timeout.
    const maxHashWaitMs = 10000
    let hashWaitStart: number | null = null

    while (Date.now() - startTime < timeoutMs) {
      try {
        let upResponse = await couchdbApiRequest(
          port,
          'GET',
          '/_up',
          undefined,
          undefined,
          null,
        )

        // Cloud may rotate the admin password after boot. Only send saved
        // credentials when CouchDB explicitly requires authentication, and
        // stop on a rejection so a stale password cannot trigger a lockout.
        const challenged = upResponse.status === 401
        if (challenged && adminAuth) {
          // A just-added admin cannot log in until CouchDB has hashed it
          // (see hasUnhashedAdmin). Wait for the hash to land in local.ini
          // instead of sending a login that is bound to fail.
          const iniContent = configPath
            ? await readFile(configPath, 'utf8').catch(() => '')
            : ''
          const unhashed = hasUnhashedAdmin(iniContent, adminAuth.username)
          if (unhashed) hashWaitStart ??= Date.now()
          if (
            unhashed &&
            hashWaitStart !== null &&
            Date.now() - hashWaitStart < maxHashWaitMs
          ) {
            logDebug(
              `CouchDB admin "${adminAuth.username}" not hashed yet on port ${port}, waiting...`,
            )
            await new Promise((resolve) => setTimeout(resolve, checkInterval))
            continue
          }
          upResponse = await couchdbApiRequest(
            port,
            'GET',
            '/_up',
            undefined,
            undefined,
            adminAuth,
          )
          if (upResponse.status === 401 || upResponse.status === 403)
            return { rejected: describeRejection('GET /_up', upResponse) }
        }
        let upOk = false
        if (upResponse.status === 200) {
          const upData = upResponse.data as { status?: string } | null
          upOk = upData?.status === 'ok'
        }

        if (upOk) {
          // Read probe: nonexistent DB lookup must return 404, not 5xx.
          // Proves the routing + mem3/fabric layer is bootstrapped.
          const readProbe = await couchdbApiRequest(
            port,
            'GET',
            '/_spindb_readiness_probe',
            undefined,
            undefined,
            challenged ? adminAuth : null,
          )
          if (
            challenged &&
            (readProbe.status === 401 || readProbe.status === 403)
          )
            return {
              rejected: describeRejection('GET read probe', readProbe),
            }
          if (readProbe.status !== 404 && readProbe.status !== 401) {
            logDebug(
              `CouchDB _up ok but read probe returned ${readProbe.status} ` +
                `on port ${port}, waiting...`,
            )
            await new Promise((resolve) => setTimeout(resolve, checkInterval))
            continue
          }
          // Write probe: PUT + DELETE a synthetic DB. Until this round-trips
          // the node isn't safe for callers that create databases.
          // Underscore-prefixed names are reserved for system DBs and will
          // be rejected on PUT, so use a plain name.
          const probeDbPath = '/spindb_writeprobe'
          // Use the database's SAVED admin credentials (or anonymous when none
          // are stored) - NEVER couchdbApiRequest's admin:admin DEFAULT. Once
          // [admins] is rotated to a non-default password (Layerbase Cloud
          // patches it out-of-band, then restarts), an admin:admin PUT is a
          // FAILED auth for 'admin'. This probe retries every 500ms for up to
          // 30s, so ~60 failed auths pile up and trip CouchDB's brute-force
          // lockout (403 "Account is temporarily locked"), which then rejects
          // even the correct credentials and breaks a backup/restore run right
          // after create. The saved creds match the current [admins] password
          // (they are written together), so the PUT succeeds and never locks.
          const putResponse = await couchdbApiRequest(
            port,
            'PUT',
            probeDbPath,
            undefined,
            undefined,
            adminAuth,
          )
          if (
            challenged &&
            (putResponse.status === 401 || putResponse.status === 403)
          )
            return {
              rejected: describeRejection('PUT write probe', putResponse),
            }
          if (
            putResponse.status === 201 ||
            putResponse.status === 412 ||
            putResponse.status === 202 ||
            // 401/403: the node is up and auth-gating writes (creds managed
            // out-of-band, or none stored). It is serving - treat as ready
            // rather than retrying, which is exactly what caused the lockout.
            putResponse.status === 401 ||
            putResponse.status === 403
          ) {
            // Best-effort cleanup (only meaningful when the PUT created the
            // probe DB). If the DELETE fails, the next probe sees 412 (already
            // exists) and still treats the cluster as ready.
            if (putResponse.status === 201 || putResponse.status === 202)
              try {
                await couchdbApiRequest(
                  port,
                  'DELETE',
                  probeDbPath,
                  undefined,
                  undefined,
                  adminAuth,
                )
              } catch {
                /* probe cleanup is best-effort */
              }
            logDebug(`CouchDB ready (read + write) on port ${port}`)
            return true
          }
          logDebug(
            `CouchDB read probe ok but write probe PUT returned ` +
              `${putResponse.status} on port ${port}, waiting...`,
          )
        }
      } catch {
        // Connection failed, wait and retry
      }
      await new Promise((resolve) => setTimeout(resolve, checkInterval))
    }

    logDebug(`CouchDB did not become ready within ${timeoutMs}ms`)
    return false
  }

  /**
   * Stop CouchDB server
   */
  async stop(container: ContainerConfig): Promise<void> {
    const { name, port } = container
    const containerDir = paths.getContainerPath(name, { engine: ENGINE })
    const pidFile = join(containerDir, 'couchdb.pid')

    logDebug(`Stopping CouchDB container "${name}" on port ${port}`)

    let pid: number | null = null

    if (existsSync(pidFile)) {
      try {
        const content = await readFile(pidFile, 'utf8')
        pid = parseInt(content.trim(), 10)
      } catch {
        // Ignore
      }
    }

    if (pid && platformService.isProcessRunning(pid)) {
      logDebug(`Killing CouchDB process ${pid}`)
      try {
        if (isWindows()) {
          await platformService.terminateProcess(pid, true)
        } else {
          await platformService.terminateProcess(pid, false)
          await new Promise((resolve) => setTimeout(resolve, 2000))

          if (platformService.isProcessRunning(pid)) {
            logWarning(`Graceful termination failed, force killing ${pid}`)
            await platformService.terminateProcess(pid, true)
          }
        }
      } catch (error) {
        logDebug(`Process termination error: ${error}`)
      }
    }

    if (isWindows()) {
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }

    // Kill any processes still listening on the port
    const portPids = await platformService.findProcessByPort(port)
    for (const portPid of portPids) {
      if (platformService.isProcessRunning(portPid)) {
        logDebug(`Killing process ${portPid} still on port ${port}`)
        try {
          await platformService.terminateProcess(portPid, true)
        } catch {
          // Ignore
        }
      }
    }

    if (isWindows() && portPids.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }

    // Cleanup PID file
    if (existsSync(pidFile)) {
      try {
        await unlink(pidFile)
      } catch {
        // Ignore
      }
    }

    // Note: On Windows, we write to etc/local.ini which gets overwritten on each start
    // No cleanup needed as the file is shared and will be updated on next container start

    // Wait for port to be released on Windows
    if (isWindows()) {
      logDebug(`Waiting for port ${port} to be released...`)
      const portWaitStart = Date.now()
      const portWaitTimeout = 30000
      const checkInterval = 500

      while (Date.now() - portWaitStart < portWaitTimeout) {
        if (await portManager.isPortAvailable(port)) {
          logDebug('Port released successfully')
          break
        }
        await new Promise((resolve) => setTimeout(resolve, checkInterval))
      }
    }

    logDebug('CouchDB stopped')
  }

  // Get CouchDB server status
  async status(container: ContainerConfig): Promise<StatusResult> {
    const { name, port } = container
    const containerDir = paths.getContainerPath(name, { engine: ENGINE })
    const pidFile = join(containerDir, 'couchdb.pid')

    // Try health check via REST API (no auth — credentials may have changed)
    // Any HTTP response (including 401) means CouchDB is running.
    // This matters when require_valid_user = true and anonymous GET / returns 401.
    try {
      const response = await couchdbApiRequest(
        port,
        'GET',
        '/',
        undefined,
        undefined,
        null,
      )
      if (response.status >= 200 && response.status < 500) {
        return { running: true, message: 'CouchDB is running' }
      }
    } catch {
      // Not responding, check PID
    }

    // Check PID file
    if (existsSync(pidFile)) {
      try {
        const content = await readFile(pidFile, 'utf8')
        const pid = parseInt(content.trim(), 10)
        if (!isNaN(pid) && pid > 0 && platformService.isProcessRunning(pid)) {
          return {
            running: true,
            message: `CouchDB is running (PID: ${pid})`,
          }
        }
      } catch {
        // Ignore
      }
    }

    return { running: false, message: 'CouchDB is not running' }
  }

  // Detect backup format
  async detectBackupFormat(filePath: string): Promise<BackupFormat> {
    return detectBackupFormatImpl(filePath)
  }

  /**
   * Restore a backup
   * CouchDB can restore while running (uses REST API)
   */
  async restore(
    container: ContainerConfig,
    backupPath: string,
    options: { database?: string; flush?: boolean } = {},
  ): Promise<RestoreResult> {
    return restoreBackup(backupPath, {
      containerName: container.name,
      port: container.port,
      database: options.database,
      flush: options.flush,
    })
  }

  /**
   * Get connection string
   * Format: http://127.0.0.1:PORT
   */
  getConnectionString(container: ContainerConfig, database?: string): string {
    const { port } = container
    const base = `http://127.0.0.1:${port}`
    return database ? `${base}/${database}` : base
  }

  // Open Fauxton web UI
  async connect(container: ContainerConfig, _database?: string): Promise<void> {
    const { port } = container
    const url = `http://127.0.0.1:${port}/_utils`

    console.log(`CouchDB REST API available at: http://127.0.0.1:${port}`)
    console.log(`CouchDB Fauxton UI: ${url}`)
    console.log('')
    console.log('Example commands:')
    console.log(`  curl http://127.0.0.1:${port}`)
    console.log(`  curl http://127.0.0.1:${port}/_all_dbs`)
  }

  /**
   * Create a new database
   */
  async createDatabase(
    container: ContainerConfig,
    database: string,
  ): Promise<void> {
    const response = await this.requestLocal(
      container,
      'PUT',
      `/${encodeURIComponent(database)}`,
    )

    if (response.status !== 201 && response.status !== 412) {
      // 412 means database already exists
      throw new Error(
        `Failed to create database: ${JSON.stringify(response.data)}`,
      )
    }

    logDebug(`Created CouchDB database: ${database}`)
  }

  /**
   * Drop a database
   */
  async dropDatabase(
    container: ContainerConfig,
    database: string,
  ): Promise<void> {
    const response = await this.requestLocal(
      container,
      'DELETE',
      `/${encodeURIComponent(database)}`,
    )

    // Accept 200 (OK) or 202 (Accepted) for async deletes
    if (response.status !== 200 && response.status !== 202) {
      throw new Error(
        `Failed to delete database: ${JSON.stringify(response.data)}`,
      )
    }

    logDebug(
      `Deleted CouchDB database: ${database} (status: ${response.status})`,
    )
  }

  /**
   * Get the size of the CouchDB instance
   */
  async getDatabaseSize(container: ContainerConfig): Promise<number | null> {
    try {
      // CouchDB doesn't directly expose total size, but we can sum up database sizes
      const dbsResponse = await this.requestLocal(container, 'GET', '/_all_dbs')
      if (dbsResponse.status !== 200) {
        return null
      }

      const dbs = dbsResponse.data as string[]
      let totalSize = 0

      for (const db of dbs) {
        if (db.startsWith('_')) continue // Skip system dbs
        const infoResponse = await this.requestLocal(
          container,
          'GET',
          `/${encodeURIComponent(db)}`,
        )
        if (infoResponse.status === 200) {
          const info = infoResponse.data as { sizes?: { file?: number } }
          totalSize += info.sizes?.file || 0
        }
      }

      return totalSize > 0 ? totalSize : null
    } catch {
      return null
    }
  }

  /**
   * Dump from a remote CouchDB connection
   */
  async dumpFromConnectionString(
    connectionString: string,
    outputPath: string,
  ): Promise<DumpResult> {
    const { baseUrl, headers, database } =
      parseCouchDBConnectionString(connectionString)

    logDebug(`Connecting to remote CouchDB at ${baseUrl}`)

    // Check connectivity
    const infoResponse = await remoteCouchDBRequest(
      baseUrl,
      'GET',
      '/',
      headers,
    )
    if (infoResponse.status !== 200) {
      throw new Error(
        `Failed to connect to CouchDB at ${baseUrl}: ${JSON.stringify(infoResponse.data)}`,
      )
    }

    const serverInfo = infoResponse.data as { version?: string }
    logDebug(`Connected to CouchDB ${serverInfo?.version || 'unknown'}`)

    // Get databases to backup
    let databasesToBackup: string[]

    if (database) {
      databasesToBackup = [database]
    } else {
      const dbsResponse = await remoteCouchDBRequest(
        baseUrl,
        'GET',
        '/_all_dbs',
        headers,
      )
      if (dbsResponse.status !== 200) {
        throw new Error(
          `Failed to list databases: ${JSON.stringify(dbsResponse.data)}`,
        )
      }
      const allDbs = dbsResponse.data as string[]
      databasesToBackup = allDbs.filter((db) => !db.startsWith('_'))
    }

    logDebug(`Backing up ${databasesToBackup.length} database(s)`)

    // Export documents from each database
    const backup = {
      version: serverInfo?.version || 'unknown',
      created: new Date().toISOString(),
      databases: [] as Array<{ name: string; docs: unknown[] }>,
    }

    for (const dbName of databasesToBackup) {
      logDebug(`Exporting database: ${dbName}`)

      const docsResponse = await remoteCouchDBRequest(
        baseUrl,
        'GET',
        `/${encodeURIComponent(dbName)}/_all_docs?include_docs=true`,
        headers,
        undefined,
        300000, // 5 minutes for large databases
      )

      if (docsResponse.status !== 200) {
        throw new Error(
          `Failed to export database ${dbName}: ${JSON.stringify(docsResponse.data)}`,
        )
      }

      const docsData = docsResponse.data as {
        rows?: Array<{ doc?: unknown }>
      }
      const docs =
        docsData.rows
          ?.map((row) => row.doc)
          .filter((doc): doc is unknown => doc !== undefined) || []

      // Filter out design documents
      const userDocs = docs.filter((doc) => {
        const d = doc as { _id?: string }
        return d._id && !d._id.startsWith('_design/')
      })

      backup.databases.push({
        name: dbName,
        docs: userDocs,
      })
    }

    // Write backup to file
    await mkdir(dirname(outputPath), { recursive: true })
    await writeFile(outputPath, JSON.stringify(backup, null, 2))

    return {
      filePath: outputPath,
      warnings:
        databasesToBackup.length === 0
          ? ['Remote CouchDB instance has no user databases']
          : undefined,
    }
  }

  // Create a backup
  async backup(
    container: ContainerConfig,
    outputPath: string,
    options: BackupOptions,
  ): Promise<BackupResult> {
    return createBackup(container, outputPath, options)
  }

  // Run a command - CouchDB uses REST API, not command files
  async runScript(
    container: ContainerConfig,
    options: { file?: string; sql?: string; database?: string },
  ): Promise<void> {
    const { port } = container

    if (options.file) {
      throw new Error(
        'CouchDB does not support command files. Use the REST API directly.\n' +
          `Example: curl http://127.0.0.1:${port}/_all_dbs`,
      )
    }

    if (options.sql) {
      const command = options.sql.trim().toUpperCase()

      if (command === 'LIST DATABASES' || command === 'SHOW DATABASES') {
        const response = await this.requestLocal(container, 'GET', '/_all_dbs')
        console.log(JSON.stringify(response.data, null, 2))
        return
      }

      throw new Error(
        'CouchDB uses REST API for operations. Use curl or the CouchDB client libraries.\n' +
          `API endpoint: http://127.0.0.1:${port}`,
      )
    }

    throw new Error('Either file or sql option must be provided')
  }

  /**
   * Execute a query via REST API
   *
   * Query format: METHOD /path [JSON body]
   * Examples:
   *   GET /_all_dbs
   *   GET /mydb/_all_docs
   *   POST /mydb/_find {"selector": {"type": "user"}}
   */
  async executeQuery(
    container: ContainerConfig,
    query: string,
    options?: QueryOptions,
  ): Promise<QueryResult> {
    const { port } = container

    // Parse the query string: METHOD /path [body]
    // If options?.method is provided, query can be just the path
    const trimmed = query.trim()
    const spaceIdx = trimmed.indexOf(' ')

    let method: 'GET' | 'POST' | 'PUT' | 'DELETE'
    let rest: string

    if (options?.method) {
      // Method provided via options
      method = options.method as 'GET' | 'POST' | 'PUT' | 'DELETE'
      if (spaceIdx !== -1) {
        // Check if first token looks like a method (GET, POST, etc.)
        const firstToken = trimmed.substring(0, spaceIdx).toUpperCase()
        if (['GET', 'POST', 'PUT', 'DELETE'].includes(firstToken)) {
          // Query has method prefix, use rest after it
          rest = trimmed.substring(spaceIdx + 1).trim()
        } else {
          // Query is path + body, use entire trimmed
          rest = trimmed
        }
      } else {
        // Query is just the path
        rest = trimmed
      }
    } else {
      // No method in options, must parse from query
      if (spaceIdx === -1) {
        throw new Error(
          'Invalid query format. Expected: METHOD /path [body]\n' +
            'Example: GET /_all_dbs',
        )
      }
      method = trimmed.substring(0, spaceIdx).toUpperCase() as
        | 'GET'
        | 'POST'
        | 'PUT'
        | 'DELETE'
      rest = trimmed.substring(spaceIdx + 1).trim()
    }

    // Extract path and optional JSON body
    let path: string
    let body: Record<string, unknown> | undefined = options?.body

    const bodyStart = rest.indexOf('{')
    if (bodyStart !== -1 && !body) {
      path = rest.substring(0, bodyStart).trim()
      try {
        body = JSON.parse(rest.substring(bodyStart)) as Record<string, unknown>
      } catch {
        throw new Error('Invalid JSON body in query')
      }
    } else {
      path = rest
    }

    // Ensure path starts with /
    if (!path.startsWith('/')) {
      path = '/' + path
    }

    const auth = options?.password
      ? {
          username: options.username || DEFAULT_ADMIN_USER,
          password: options.password,
        }
      : await this.getRuntimeAdminAuth(container.name)

    const response = await couchdbApiRequest(
      port,
      method,
      path,
      body,
      30000,
      auth,
    )

    if (response.status >= 400) {
      throw new Error(
        `CouchDB API error (${response.status}): ${JSON.stringify(response.data)}`,
      )
    }

    return parseRESTAPIResult(JSON.stringify(response.data))
  }

  /**
   * List all user databases, excluding system databases (_users, _replicator, _global_changes).
   */
  async listDatabases(container: ContainerConfig): Promise<string[]> {
    const response = await this.requestLocal(container, 'GET', '/_all_dbs')

    if (response.status >= 400) {
      throw new Error(
        `CouchDB API error (${response.status}): ${JSON.stringify(response.data)}`,
      )
    }

    const allDatabases = response.data as string[]
    const systemDatabases = ['_users', '_replicator', '_global_changes']
    const databases = allDatabases.filter(
      (db) => !systemDatabases.includes(db) && !db.startsWith('_'),
    )

    return databases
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
        'No database specified. Use --database or create a database first.',
      )
    }

    // Ensure _users system database exists (CouchDB 3.x doesn't auto-create it)
    const usersDbResponse = await this.requestLocal(container, 'PUT', '/_users')
    if (usersDbResponse.status !== 201 && usersDbResponse.status !== 412) {
      throw new Error(
        `Failed to ensure _users database exists: ${JSON.stringify(usersDbResponse.data)}`,
      )
    }

    // Create user document in _users database
    const userDoc = {
      _id: `org.couchdb.user:${username}`,
      name: username,
      type: 'user',
      roles: [],
      password,
    }

    const createResponse = await this.requestLocal(
      container,
      'PUT',
      `/_users/org.couchdb.user:${encodeURIComponent(username)}`,
      userDoc as unknown as Record<string, unknown>,
    )

    if (createResponse.status !== 201 && createResponse.status !== 409) {
      throw new Error(
        `Failed to create user: ${JSON.stringify(createResponse.data)}`,
      )
    }

    if (createResponse.status === 409) {
      // User exists — fetch current doc revision and update password
      const getResponse = await this.requestLocal(
        container,
        'GET',
        `/_users/org.couchdb.user:${encodeURIComponent(username)}`,
      )

      if (getResponse.status !== 200 || !getResponse.data) {
        throw new Error(
          `Failed to fetch existing user "${username}" (status ${getResponse.status}): ${JSON.stringify(getResponse.data)}`,
        )
      }

      const existingDoc = getResponse.data as Record<string, unknown>
      const rev = existingDoc._rev as string
      if (!rev) {
        throw new Error(
          `User "${username}" already exists but document has no _rev field: ${JSON.stringify(getResponse.data)}`,
        )
      }
      const updateResponse = await this.requestLocal(
        container,
        'PUT',
        `/_users/org.couchdb.user:${encodeURIComponent(username)}`,
        { ...existingDoc, password, _rev: rev },
      )
      if (updateResponse.status !== 201) {
        throw new Error(
          `Failed to update user: ${JSON.stringify(updateResponse.data)}`,
        )
      }
    }

    // Ensure the target database exists before setting security
    const dbCreateResponse = await this.requestLocal(
      container,
      'PUT',
      `/${encodeURIComponent(db)}`,
    )
    // 201 = created, 412 = already exists — both are fine
    if (dbCreateResponse.status !== 201 && dbCreateResponse.status !== 412) {
      throw new Error(
        `Failed to ensure database "${db}" exists: ${JSON.stringify(dbCreateResponse.data)}`,
      )
    }

    // Grant access to the target database via _security document
    const secResponse = await this.requestLocal(
      container,
      'GET',
      `/${encodeURIComponent(db)}/_security`,
    )

    if (secResponse.status !== 200) {
      throw new Error(
        `Failed to read database security for "${db}": ${JSON.stringify(secResponse.data)}`,
      )
    }

    const security = (secResponse.data || {}) as Record<string, unknown>
    const members = (security.members || {}) as Record<string, unknown>
    const names = ((members.names || []) as string[]).slice()

    if (!names.includes(username)) {
      names.push(username)
    }

    const secPutResponse = await this.requestLocal(
      container,
      'PUT',
      `/${encodeURIComponent(db)}/_security`,
      {
        ...security,
        members: { ...members, names },
      },
    )

    if (secPutResponse.status !== 200 && secPutResponse.status !== 201) {
      throw new Error(
        `Failed to update database security for "${db}": ${JSON.stringify(secPutResponse.data)}`,
      )
    }

    logDebug(`Created CouchDB user: ${username}`)

    const connectionString = `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${encodeURIComponent(db)}`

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

export const couchdbEngine = new CouchDBEngine()
