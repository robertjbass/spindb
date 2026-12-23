import { existsSync } from 'fs'
import { copyFile, open, readFile, stat } from 'fs/promises'
import { basename, dirname } from 'path'
import { getLibraryEnv } from '../../core/library-env'
import { replaceFile } from '../../core/replace-file'
import { configDirectiveName, configHasInclude } from './online-branch'
import { IMPLICIT_RESP_USERNAMES } from './resp-client'

type RedisCliAuth = {
  username?: string
  password?: string
}

// The error codes a Redis-family server answers with. `redis-cli` reading
// commands from stdin EXITS 0 even when every one of them was refused - it
// prints the server's reply and moves on - so the reply text is the only
// verdict available, and a marker list that misses a code silently turns a
// failed restore into a reported success.
//
// `OOM` is why this list grew: `(error) OOM command not allowed when used
// memory > 'maxmemory'.` does not start with `ERR`, so a text restore into a
// Redis with a `maxmemory` set resolved with `code: 0` and an empty database.
// `MISCONF` (the server refusing writes after a failed background save) and
// `READONLY` (a replica) fail the same way, for the same reason.
const REDIS_ERROR_CODES = [
  'ERR',
  'OOM',
  'MISCONF',
  'READONLY',
  'NOAUTH',
  'WRONGPASS',
  'NOPERM',
  'WRONGTYPE',
  'NOSCRIPT',
  'EXECABORT',
  'LOADING',
  'BUSY',
  'MASTERDOWN',
  'NOREPLICAS',
  'UNKILLABLE',
  'CROSSSLOT',
  'CLUSTERDOWN',
  'TRYAGAIN',
  'MOVED',
  'ASK',
  'DENIED',
].join('|')

function getRedisCliErrorMarkers(): RegExp[] {
  return [
    // A reply LINE that is an error, with or without redis-cli's `(error) `
    // prefix (it prints the prefix interactively and bare when piped).
    new RegExp(`^(?:\\(error\\)\\s*)?(?:${REDIS_ERROR_CODES})\\b`, 'm'),
    // The original unanchored markers, kept exactly as they were so nothing
    // that used to be caught stops being caught.
    /\bNOAUTH\b/,
    /\bWRONGPASS\b/,
    /\bNOPERM\b/,
    /\bACL\b/,
  ]
}

// Decide whether a resolved username is a real ACL user worth passing to
// `redis-cli --user`. The placeholder usernames come from the same
// `IMPLICIT_RESP_USERNAMES` set the RESP client's `buildRespAuthArgs()` uses,
// so both auth paths stay aligned: `default` is Redis's implicit user and `h`
// is Heroku's legacy URL placeholder. That set is matched exactly, never
// trimmed or lowercased, so a real ACL user like `hasura` still gets `--user`.
// The extra trim-and-lowercase check below is the older, more forgiving
// `default` handling, kept so a stored ` DEFAULT ` keeps behaving as before.
export function shouldPassRedisCliUsername(
  username?: string,
): username is string {
  if (!username) {
    return false
  }

  if (IMPLICIT_RESP_USERNAMES.has(username)) {
    return false
  }

  const trimmed = username.trim()
  return trimmed.length > 0 && trimmed.toLowerCase() !== 'default'
}

export function buildRedisCliArgs(
  port: number,
  auth?: RedisCliAuth,
  database?: string,
): string[] {
  const args = ['-h', '127.0.0.1', '-p', String(port)]

  if (database !== undefined) {
    args.push('-n', database)
  }

  if (shouldPassRedisCliUsername(auth?.username)) {
    args.push('--user', auth.username)
  }

  return args
}

function getRedisCliLibraryEnv(
  redisCliPath?: string,
): Record<string, string> | undefined {
  if (!redisCliPath) {
    return undefined
  }

  const cliDir = dirname(redisCliPath)
  const baseDir = basename(cliDir) === 'bin' ? dirname(cliDir) : cliDir
  return getLibraryEnv(baseDir)
}

export function buildRedisCliEnv(
  auth?: RedisCliAuth,
  redisCliPath?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = {
    ...baseEnv,
    ...getRedisCliLibraryEnv(redisCliPath),
  }

  if (auth?.password) {
    env.REDISCLI_AUTH = auth.password
  } else {
    delete env.REDISCLI_AUTH
  }

  return env
}

export function hasRedisCliError(
  stdout: string,
  stderr: string,
  inspectStdout: boolean,
): boolean {
  const patterns = getRedisCliErrorMarkers()
  const stderrText = stderr.trim()
  if (patterns.some((pattern) => pattern.test(stderrText))) {
    return true
  }

  if (!inspectStdout) {
    return false
  }

  const stdoutText = stdout.trim()
  return patterns.some((pattern) => pattern.test(stdoutText))
}

export type { RedisCliAuth }

/** Whether a redis.conf or valkey.conf turns the append-only file on. */
export function isAppendOnlyEnabled(config: string): boolean {
  // Directive names are case-insensitive and the last one wins.
  const values = [
    ...config.matchAll(/^[ \t]*["']?appendonly["']?[ \t]+["']?(\w+)/gim),
  ]
  return values.at(-1)?.[1].toLowerCase() === 'yes'
}

/** The RDB file name a redis.conf or valkey.conf makes the engine load. */
export function configuredRdbName(config: string): string {
  let name = 'dump.rdb'
  for (const line of config.split(/\r?\n/)) {
    if (configDirectiveName(line)?.toLowerCase() !== 'dbfilename') continue
    const value = line
      .trim()
      .match(/^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)\s+(.+)$/)?.[1]
    // The value is quoted and escaped the same way as the directive name, and
    // the last directive wins.
    if (value) name = configDirectiveName(value) ?? name
  }
  return name
}

/**
 * Throw unless the engine would load `dump.rdb` on its next start with the
 * config at `configPath`. Called before an RDB restore changes anything.
 */
export async function assertDumpRdbWillLoad(options: {
  containerName: string
  configPath: string
  engineLabel: string
}): Promise<void> {
  const { containerName, configPath, engineLabel } = options
  const configName = basename(configPath)
  let config = ''
  try {
    config = await readFile(configPath, 'utf8')
  } catch (error) {
    // No config file means the engine's defaults, which load dump.rdb.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(
        `Could not read ${configPath} to check that ${engineLabel} would load this RDB snapshot, so nothing was changed: ${error instanceof Error ? error.message : String(error)}. Fix the file's permissions, then restore again.`,
      )
    }
  }
  if (configHasInclude(config)) {
    throw new Error(
      `"${containerName}" uses "include" in its ${configName}, which could turn appendonly on and make ${engineLabel} ignore this RDB snapshot. Move the included settings into ${configName}, then restore again.`,
    )
  }
  if (isAppendOnlyEnabled(config)) {
    throw new Error(
      `"${containerName}" has appendonly enabled, so ${engineLabel} would start from its append-only file and ignore this RDB snapshot. Set "appendonly no" in its ${configName}, then restore again.`,
    )
  }
  const rdbName = configuredRdbName(config)
  if (rdbName !== 'dump.rdb') {
    throw new Error(
      `"${containerName}" loads its data from "${rdbName}" (dbfilename in its ${configName}), but SpinDB restores to dump.rdb, so nothing was changed. While it is stopped: in its data folder, move any existing dump.rdb somewhere safe, rename "${rdbName}" to dump.rdb, set "dbfilename dump.rdb" in ${configName}, then restore again.`,
    )
  }
}

/**
 * Whether a Redis or Valkey RDB file has both its header and its end. Every RDB
 * since version 5 ends with an EOF byte (0xFF) and an 8-byte checksum, so a
 * file that was cut off is caught without reading all of it.
 */
export async function isCompleteRdb(filePath: string): Promise<boolean> {
  const file = await open(filePath, 'r')
  try {
    const { size } = await file.stat()
    if (size < 18) return false
    const header = Buffer.alloc(6)
    await file.read(header, 0, 6, 0)
    const magic = header.toString('latin1')
    if (!magic.startsWith('REDIS') && magic !== 'VALKEY') return false
    const end = Buffer.alloc(1)
    await file.read(end, 0, 1, size - 9)
    return end[0] === 0xff
  } finally {
    await file.close()
  }
}

/**
 * Swap a stopped database's dump.rdb for `backupPath`, keeping the old file as
 * dump.rdb.before-restore. Returns that path, or undefined when there was no
 * old file. The backup is staged first, so it may be the earlier safety copy
 * itself, and a failure at any step leaves dump.rdb as it was.
 */
export async function replaceRdbFile(
  backupPath: string,
  targetPath: string,
): Promise<string | undefined> {
  let previousDataPath: string | undefined
  await replaceFile(targetPath, async (stagedPath) => {
    await copyFile(backupPath, stagedPath)
    if (!existsSync(targetPath)) return
    const safetyPath = `${targetPath}.before-restore`
    try {
      await replaceFile(safetyPath, (path) => copyFile(targetPath, path))
    } catch (error) {
      throw new Error(
        `Could not keep a copy of the current data at ${safetyPath}, so nothing was restored: ${error instanceof Error ? error.message : String(error)}. Free up disk space or fix the folder permissions, then restore again.`,
      )
    }
    previousDataPath = safetyPath
  })
  return previousDataPath
}

/** How to find and go back to the data a whole-instance restore replaced. */
export function previousDataLines(
  containerName: string,
  previousDataPath: string,
): string[] {
  const dataPath = previousDataPath.replace(/\.before-restore$/, '')
  return [
    `Previous data kept at: ${previousDataPath}`,
    `To go back to it (for example if the database will not start): run spindb stop ${containerName}, put it back as ${dataPath}, then run spindb start ${containerName}`,
  ]
}

/**
 * Call before BGSAVE; call the returned function once the save has finished. It
 * throws unless that save wrote `rdbPath`. An engine set to another dbfilename
 * or dir writes elsewhere, and an old dump.rdb left here must never be handed
 * out as a new backup. The file is checked, not the config, because a running
 * engine can differ from its config file.
 */
export async function expectNewRdbFile(
  rdbPath: string,
  engineLabel: string,
): Promise<() => Promise<void>> {
  // Each save writes a new file and renames it into place.
  async function readVersion(): Promise<string | null> {
    try {
      const info = await stat(rdbPath, { bigint: true })
      return `${info.ino}:${info.size}:${info.mtimeNs}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
  const before = await readVersion()
  return async () => {
    const after = await readVersion()
    if (after !== null && after !== before) return
    throw new Error(
      `${engineLabel} saved its data, but not to ${rdbPath}, so no backup was written. Check "dbfilename" and "dir" in its config: SpinDB backs up dump.rdb in the container's data folder. If they are correct, try again.`,
    )
  }
}
