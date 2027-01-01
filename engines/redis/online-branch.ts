/**
 * Online (live) branching for Redis and Valkey.
 *
 * The source keeps serving reads and writes the whole time: we take our own
 * BGSAVE, prove it started after the request, pin the finished RDB with a hard
 * link, and build a fresh target container around a copy of it. Any problem is
 * a refusal with a typed error; this path never stops the source and the
 * branch manager never falls back to the stop-and-copy path after it.
 *
 * Measured on staging (2026-12-17, Redis 7.2/8.4, Valkey 8.0/9.0):
 * - Adopting a save already in progress can miss writes acknowledged before
 *   the request, so the save must be ours and its counter must advance.
 * - With less than 2 x RSS + 128 MiB free in the container the fork's
 *   copy-on-write plus the branch's own load got the source OOM-killed.
 * - A target that starts with a copied `appendonly yes` and no AOF files
 *   starts EMPTY, so the first start runs with AOF off and AOF is switched on
 *   once the RDB is loaded (see completeLiveBranchStart).
 */

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  constants as fsConstants,
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  statfs,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, posix } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { paths } from '../../config/paths'
import {
  getDefaultUsername,
  loadCredentials,
} from '../../core/credential-manager'
import { logDebug, SpinDBError } from '../../core/error-handler'
import { isProcessAlive } from '../../core/process-liveness'
import { registerTempDump } from '../../core/temp-dump-cleanup'
import { Engine, type ContainerConfig } from '../../types'
import { RespClient, type RespReply } from './resp-client'

export type RespEngine = Engine.Redis | Engine.Valkey

export const LIVE_BRANCH_ERROR_CODES = {
  insufficientMemory: 'branch_live_insufficient_memory',
  memoryUnknown: 'branch_live_memory_unknown',
  insufficientDisk: 'branch_live_insufficient_disk',
  saveFailed: 'branch_live_save_failed',
  copyFailed: 'branch_live_copy_failed',
  busy: 'branch_live_busy',
  unsupportedConfig: 'branch_live_unsupported_config',
} as const

const MIB = 1024 * 1024
export const LIVE_BRANCH_MEMORY_MARGIN_BYTES = 128 * MIB
const DISK_MARGIN_BYTES = 64 * MIB
const POLL_INTERVAL_MS = 50
// A cgroup v1 limit at or above this is the kernel's "no limit" sentinel.
const CGROUP_V1_UNLIMITED = 2 ** 60

/** Written into the target container dir when the source ran with AOF on. */
export const LIVE_BRANCH_AOF_MARKER = '.spindb-live-branch-aof'

const NOT_STOPPED = 'The source was not stopped.'

const CONFIG_FILE: Record<RespEngine, string> = {
  [Engine.Redis]: 'redis.conf',
  [Engine.Valkey]: 'valkey.conf',
}

const LABEL: Record<RespEngine, string> = {
  [Engine.Redis]: 'Redis',
  [Engine.Valkey]: 'Valkey',
}

function refusal(code: string, message: string): SpinDBError {
  return new SpinDBError(code, `Live branch refused: ${message} ${NOT_STOPPED}`)
}

function formatMiB(bytes: number): string {
  return `${Math.round(bytes / MIB)} MiB`
}

export function replyText(reply: RespReply): string {
  if (Buffer.isBuffer(reply)) return reply.toString('utf8')
  if (reply === null) return ''
  return String(reply)
}

/** Parse an INFO reply into a flat key/value map. */
export function parseInfo(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf(':')
    if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1).trim()
  }
  return out
}

// ─── Memory preflight ──────────────────────────────────────────────

/** Reads a file, or returns null when it does not exist or cannot be read. */
export type TextFileReader = (path: string) => Promise<string | null>

async function readTextOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

/** Null only when the file does not exist; any other failure is an error. */
async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function statField(stat: string | null, field: string): number | null {
  if (!stat) return null
  const match = stat.match(new RegExp(`^${field}\\s+(\\d+)\\s*$`, 'm'))
  return match ? Number(match[1]) : null
}

function minOrNull(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.min(a, b)
}

async function cgroupV2Headroom(
  relative: string,
  read: TextFileReader,
): Promise<number | null> {
  // A limit on any ancestor applies too, so take the tightest one. anon in
  // cgroup v2 memory.stat is hierarchical.
  const parts = relative.split('/').filter(Boolean)
  let headroom: number | null = null
  for (let depth = parts.length; depth >= 0; depth--) {
    const dir = posix.join('/sys/fs/cgroup', ...parts.slice(0, depth))
    const max = (await read(`${dir}/memory.max`))?.trim()
    if (!max || max === 'max') continue
    const limit = Number(max)
    const anon = statField(await read(`${dir}/memory.stat`), 'anon')
    if (!Number.isFinite(limit) || anon === null) continue
    headroom = minOrNull(headroom, Math.max(0, limit - anon))
  }
  return headroom
}

async function cgroupV1Headroom(
  relative: string,
  read: TextFileReader,
): Promise<number | null> {
  // Without a cgroup namespace the listed path is the host's view, while the
  // container sees its own group mounted at the root, so try both.
  const candidates = [
    posix.join('/sys/fs/cgroup/memory', relative),
    '/sys/fs/cgroup/memory',
  ]
  for (const dir of candidates) {
    const raw = (await read(`${dir}/memory.limit_in_bytes`))?.trim()
    if (!raw) continue
    const memoryStat = await read(`${dir}/memory.stat`)
    // hierarchical_memory_limit is the tightest limit on the group and every
    // ancestor, so an unlimited child under a capped parent is still capped.
    const hierarchical = statField(memoryStat, 'hierarchical_memory_limit')
    const limit = Math.min(Number(raw), hierarchical ?? Infinity)
    if (!Number.isFinite(limit) || limit >= CGROUP_V1_UNLIMITED) return null
    const rss =
      statField(memoryStat, 'total_rss') ?? statField(memoryStat, 'rss')
    if (rss === null) continue
    return Math.max(0, limit - rss)
  }
  return null
}

export type MemoryHeadroom = {
  availableBytes: number
  source: string
}

/**
 * Free memory the source's fork and the branch can use: the tightest of the
 * source process's cgroup limit minus anonymous usage (v2, then v1) and the
 * host's MemAvailable. Null when nothing can be read (not Linux): the caller
 * then skips the check, because the OOM failure it prevents is Linux-only.
 */
export async function readMemoryHeadroom(options: {
  pid: number
  platform?: NodeJS.Platform
  read?: TextFileReader
}): Promise<MemoryHeadroom | null> {
  const platform = options.platform ?? process.platform
  const read = options.read ?? readTextOrNull
  if (platform !== 'linux') return null

  let cgroup: number | null = null
  let cgroupSource = ''
  const membership = await read(`/proc/${options.pid}/cgroup`)
  if (membership) {
    const v2 = membership.match(/^0::(.*)$/m)
    const v1 = membership.match(/^\d+:(?:[^:]*,)?memory(?:,[^:]*)?:(.*)$/m)
    if (v1) {
      cgroup = await cgroupV1Headroom(v1[1].trim(), read)
      cgroupSource = 'cgroup v1 limit minus rss'
    } else if (v2) {
      cgroup = await cgroupV2Headroom(v2[1].trim(), read)
      cgroupSource = 'cgroup memory.max minus anon'
    }
  }

  const meminfo = await read('/proc/meminfo')
  const availableKb = meminfo?.match(/^MemAvailable:\s+(\d+)\s+kB/m)
  const host = availableKb ? Number(availableKb[1]) * 1024 : null

  if (cgroup === null && host === null) return null
  if (cgroup !== null && (host === null || cgroup <= host)) {
    return { availableBytes: cgroup, source: cgroupSource }
  }
  return { availableBytes: host as number, source: 'host MemAvailable' }
}

export function requiredMemoryBytes(rssBytes: number): number {
  return 2 * rssBytes + LIVE_BRANCH_MEMORY_MARGIN_BYTES
}

/**
 * Throws branch_live_insufficient_memory unless free >= 2 x RSS + 128 MiB.
 * On Linux, where a fork can OOM-kill the source, unreadable headroom is a
 * refusal (branch_live_memory_unknown); elsewhere the check is skipped.
 */
export function assertMemoryHeadroom(options: {
  rssBytes: number
  headroom: MemoryHeadroom | null
  platform?: NodeJS.Platform
}): void {
  const { rssBytes, headroom } = options
  const platform = options.platform ?? process.platform
  if (!headroom) {
    if (platform !== 'linux') return
    throw new SpinDBError(
      LIVE_BRANCH_ERROR_CODES.memoryUnknown,
      `Live branch refused: free memory could not be read (cgroup and /proc/meminfo). ` +
        `${NOT_STOPPED} Check that /proc and /sys/fs/cgroup are readable, then retry.`,
      'error',
    )
  }
  const required = requiredMemoryBytes(rssBytes)
  if (headroom.availableBytes >= required) return
  throw new SpinDBError(
    LIVE_BRANCH_ERROR_CODES.insufficientMemory,
    `Live branch refused: not enough free memory. It needs ${formatMiB(required)} ` +
      `(2 x source RSS ${formatMiB(rssBytes)} + 128 MiB) and ${formatMiB(headroom.availableBytes)} ` +
      `is available (${headroom.source}). ${NOT_STOPPED} Free memory or move to a larger plan, then retry.`,
    'error',
    undefined,
    {
      requiredBytes: required,
      availableBytes: headroom.availableBytes,
      rssBytes,
    },
  )
}

// ─── Fresh BGSAVE ──────────────────────────────────────────────────

export type RespCommand = (args: string[]) => Promise<RespReply>

export type SaveDeps = {
  command: RespCommand
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** One minute plus one second per 8 MiB of dataset. */
export function saveTimeoutMs(usedMemoryBytes: number): number {
  return 60_000 + Math.ceil(Math.max(0, usedMemoryBytes) / (8 * MIB)) * 1000
}

/**
 * Take a BGSAVE that provably started after this call and finished cleanly.
 *
 * A save already running may have forked before the request, so it is waited
 * out and never adopted. Freshness is proven by `rdb_saves` advancing past the
 * value read once the server was idle (`rdb_last_save_time` on servers without
 * it). A refused BGSAVE (fork failure), a failed save or a timeout throws
 * branch_live_save_failed.
 */
export async function runFreshBgsave(
  deps: SaveDeps,
  options: { timeoutMs: number },
): Promise<void> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => delay(ms).then(() => {}))
  const deadline = now() + options.timeoutMs
  const seconds = Math.round(options.timeoutMs / 1000)
  const persistence = async () =>
    parseInfo(replyText(await deps.command(['INFO', 'persistence'])))
  const failed = (detail: string) =>
    refusal(LIVE_BRANCH_ERROR_CODES.saveFailed, detail)

  let baseline: Record<string, string>
  let reply: string
  for (;;) {
    for (;;) {
      baseline = await persistence()
      if (baseline.rdb_bgsave_in_progress === '0') break
      if (now() >= deadline) {
        throw failed(
          `a background save that was already running did not finish within ${seconds}s.`,
        )
      }
      await sleep(POLL_INTERVAL_MS)
    }
    // Without rdb_saves the proof is rdb_last_save_time, which has one-second
    // resolution: start the save in a later second than the baseline save.
    if (baseline.rdb_saves === undefined) {
      const last = Number(baseline.rdb_last_save_time)
      while (Math.floor(now() / 1000) <= last) await sleep(POLL_INTERVAL_MS)
    }
    try {
      reply = replyText(await deps.command(['BGSAVE']))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Another save forked between the idle check and our command: wait it
      // out and take a fresh baseline.
      if (/in progress/i.test(message) && now() < deadline) {
        await sleep(POLL_INTERVAL_MS)
        continue
      }
      throw failed(`the server refused BGSAVE (${message}).`)
    }
    if (/started|scheduled/i.test(reply)) break
    throw failed(`unexpected BGSAVE reply "${reply}".`)
  }

  const baseSaves =
    baseline.rdb_saves === undefined ? null : Number(baseline.rdb_saves)
  const baseLast = Number(baseline.rdb_last_save_time)
  // "started" means the fork already happened; "scheduled" means it runs once
  // an AOF rewrite finishes.
  let sawRunning = /started/i.test(reply)
  for (;;) {
    const info = await persistence()
    const status = info.rdb_last_bgsave_status
    const advanced =
      baseSaves !== null
        ? Number(info.rdb_saves) > baseSaves
        : Number(info.rdb_last_save_time) > baseLast
    if (info.rdb_bgsave_in_progress === '1') {
      sawRunning = true
    } else if (advanced) {
      if (status === 'ok') return
      throw failed(
        `the background save failed (rdb_last_bgsave_status:${status}).`,
      )
    } else if (sawRunning) {
      throw failed(
        `the background save did not complete (rdb_last_bgsave_status:${status}).`,
      )
    }
    if (now() >= deadline) {
      throw failed(`the background save did not finish within ${seconds}s.`)
    }
    await sleep(POLL_INTERVAL_MS)
  }
}

// ─── Source connection ─────────────────────────────────────────────

function localHost(container: ContainerConfig): string {
  const bind = container.bindAddress?.trim().split(/\s+/)[0]
  if (!bind || bind === '0.0.0.0' || bind === '*' || bind === '::') {
    return '127.0.0.1'
  }
  return bind
}

export type RespConnection = { command: RespCommand; close: () => void }

async function connectLocal(
  engine: RespEngine,
  container: ContainerConfig,
): Promise<RespConnection> {
  const credentials = await loadCredentials(
    container.name,
    engine,
    getDefaultUsername(engine),
  )
  const client = await RespClient.connect({
    host: localHost(container),
    port: container.port,
    tls: false,
    username: credentials?.username,
    password: credentials?.password || undefined,
    connectTimeoutMs: 10_000,
    idleTimeoutMs: 120_000,
  })
  return {
    command: (args) => client.command(args),
    close: () => client.close(),
  }
}

async function configGet(command: RespCommand, key: string): Promise<string> {
  const reply = await command(['CONFIG', 'GET', key])
  if (!Array.isArray(reply) || reply.length < 2) return ''
  return replyText(reply[1])
}

// ─── Config file edits ─────────────────────────────────────────────

function quoteConfigValue(value: string): string {
  return /[\s"'\\]/.test(value) ? JSON.stringify(value) : value
}

/** Replace every `key ...` line with one `key value` line, or append it. */
export function setConfigDirective(
  config: string,
  key: string,
  value: string,
): string {
  const line = `${key} ${quoteConfigValue(value)}`
  const pattern = new RegExp(`^[ \\t]*${key}[ \\t]+.*$`, 'gim')
  let replaced = false
  const next = config.replace(pattern, () => {
    if (replaced) return ''
    replaced = true
    return line
  })
  if (replaced) return next.replace(/\n{3,}/g, '\n\n')
  return `${config}${config.endsWith('\n') || !config ? '' : '\n'}${line}\n`
}

/**
 * The directive name of one config line, decoded the way Redis reads it
 * (sdssplitargs): a double-quoted name may use escapes such as `\x63`, a
 * single-quoted one only `\'`. Null for a blank line or a comment.
 */
export function configDirectiveName(line: string): string | null {
  const text = line.trimStart()
  if (!text || text.startsWith('#')) return null
  const quote = text[0]
  if (quote !== '"' && quote !== "'") return text.split(/\s/, 1)[0]
  let name = ''
  for (let i = 1; i < text.length; i++) {
    const ch = text[i]
    if (ch === quote) return name
    if (ch !== '\\' || i + 1 >= text.length) {
      name += ch
      continue
    }
    const next = text[++i]
    if (quote === "'") {
      name += next === "'" ? "'" : `\\${next}`
    } else if (
      next === 'x' &&
      /^[0-9a-f]{2}$/i.test(text.slice(i + 1, i + 3))
    ) {
      name += String.fromCharCode(Number.parseInt(text.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      const escapes: Record<string, string> = {
        n: '\n',
        r: '\r',
        t: '\t',
        b: '\b',
        a: '\x07',
      }
      name += escapes[next] ?? next
    }
  }
  return name
}

/** True when a Redis/Valkey config pulls in another file with `include`. */
export function configHasInclude(config: string): boolean {
  return config
    .split(/\r?\n/)
    .some((line) => configDirectiveName(line)?.toLowerCase() === 'include')
}

// ─── One live branch at a time ─────────────────────────────────────

export const LIVE_BRANCH_LOCK_FILE = '.live-resp-branch.lock'
/** How long a second live branch waits for the first before refusing. */
export const LIVE_BRANCH_LOCK_WAIT_MS = 10 * 60_000
/** A lock with no readable PID yet (mid-write) is stale after this. */
const LIVE_BRANCH_LOCK_EMPTY_GRACE_MS = 30_000
const LIVE_BRANCH_LOCK_POLL_MS = 500

export type LiveBranchLockDeps = {
  lockPath?: string
  pid?: number
  isAlive?: (pid: number) => boolean
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  waitMs?: number
}

async function staleLockIno(
  lockPath: string,
  options: { isAlive: (pid: number) => boolean; now: () => number },
): Promise<number | null> {
  let info
  let content
  try {
    info = await lstat(lockPath)
    content = await readFile(lockPath, 'utf8')
  } catch {
    return null
  }
  // A holder that is still alive is never stale, however long it runs: a
  // wrongly taken-over lock would let two live branches run at once.
  const age = options.now() - info.mtimeMs
  const pid = Number.parseInt(content.trim(), 10)
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return age > LIVE_BRANCH_LOCK_EMPTY_GRACE_MS ? info.ino : null
  }
  return options.isAlive(pid) ? null : info.ino
}

/**
 * Remove the lock when its holder is gone. Only one process may do this at a
 * time (the `.takeover` marker), so two waiters can never both judge the same
 * stale lock and one delete the lock the other has just taken. While the
 * marker is held nobody else removes the lock, so the file checked is the
 * file removed. True when the stale lock was removed.
 */
async function removeStaleLock(
  lockPath: string,
  options: { isAlive: (pid: number) => boolean; now: () => number },
): Promise<boolean> {
  const marker = `${lockPath}.takeover`
  try {
    await writeFile(marker, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
  } catch {
    // Another waiter is taking over, or one was killed mid-takeover (a
    // window of milliseconds). Never remove its marker: wait, and in the
    // second case refuse busy, which names the files to remove by hand.
    return false
  }
  try {
    const staleIno = await staleLockIno(lockPath, options)
    if (staleIno === null) return false
    const current = await lstat(lockPath).catch(() => null)
    if (current?.ino !== staleIno) return false
    await unlink(lockPath)
    logDebug(`Live branch: removed stale lock ${lockPath}`)
    return true
  } catch (error) {
    logDebug(`Live branch: could not remove stale lock ${lockPath}: ${error}`)
    return false
  } finally {
    await unlink(marker).catch(() => {})
  }
}

/**
 * Serialize live Redis/Valkey branches and resets within one SpinDB home (in
 * the cloud, one container and its shared memory limit). Each one checks free
 * memory, forks a save and then loads a full copy of the dataset into the
 * branch; two at once could both pass the memory check and together exhaust
 * the limit. Held from the memory check until the branch has started. A
 * second request waits, then refuses with `branch_live_busy`. A lock whose
 * process is gone is taken over. Returns the release function.
 */
export async function acquireLiveBranchLock(
  deps: LiveBranchLockDeps = {},
): Promise<() => Promise<void>> {
  const lockPath = deps.lockPath ?? join(paths.root, LIVE_BRANCH_LOCK_FILE)
  const pid = deps.pid ?? process.pid
  const isAlive = deps.isAlive ?? ((other: number) => isProcessAlive(other))
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => delay(ms))
  const deadline = now() + (deps.waitMs ?? LIVE_BRANCH_LOCK_WAIT_MS)
  await mkdir(dirname(lockPath), { recursive: true })
  for (;;) {
    try {
      await writeFile(lockPath, `${pid}\n`, { flag: 'wx', mode: 0o600 })
      return async () => {
        const holder = await readTextOrNull(lockPath)
        if (holder?.trim() === String(pid)) {
          await unlink(lockPath).catch(() => {})
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (await removeStaleLock(lockPath, { isAlive, now })) continue
    if (now() >= deadline) {
      throw refusal(
        LIVE_BRANCH_ERROR_CODES.busy,
        `another live Redis or Valkey branch is still running here. Try again when it finishes. If none is running, remove ${lockPath} and ${lockPath}.takeover.`,
      )
    }
    await sleep(LIVE_BRANCH_LOCK_POLL_MS)
  }
}

// ─── Copy ──────────────────────────────────────────────────────────

export type LiveBranchDeps = {
  connect?: (
    engine: RespEngine,
    container: ContainerConfig,
  ) => Promise<RespConnection>
  readFile?: TextFileReader
  platform?: NodeJS.Platform
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  copyFile?: (from: string, to: string) => Promise<void>
}

const PIN_PREFIX = '.spindb-branch-pin-'
const STALE_PIN_NAME = /^\.spindb-branch-pin-[0-9a-f]{12}\.rdb$/
export const STALE_PIN_AGE_MS = 60 * 60 * 1000

/**
 * Remove pins left in `dir` by an earlier live branch that was killed before
 * its cleanup ran. Only regular files named exactly like our pins and older
 * than `maxAgeMs` go; the active RDB and AOF never match the name.
 */
export async function removeStalePins(
  dir: string,
  options: { now?: number; maxAgeMs?: number } = {},
): Promise<string[]> {
  const now = options.now ?? Date.now()
  const maxAgeMs = options.maxAgeMs ?? STALE_PIN_AGE_MS
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    logDebug(`Live branch: could not list ${dir} for stale pins: ${error}`)
    return []
  }
  const removed: string[] = []
  for (const name of names) {
    if (!name.startsWith(PIN_PREFIX) || !STALE_PIN_NAME.test(name)) continue
    const path = join(dir, name)
    try {
      const info = await lstat(path)
      if (!info.isFile() || now - info.mtimeMs < maxAgeMs) continue
      await unlink(path)
      removed.push(path)
      logDebug(`Live branch: removed stale pin ${path}`)
    } catch (error) {
      logDebug(`Live branch: could not remove stale pin ${path}: ${error}`)
    }
  }
  return removed
}

async function fileSize(path: string): Promise<number | null> {
  try {
    return (await stat(path)).size
  } catch {
    return null
  }
}

async function freeBytes(path: string): Promise<number | null> {
  try {
    const info = await statfs(path)
    return info.bavail * info.bsize
  } catch {
    return null
  }
}

/**
 * Copy a running Redis or Valkey source into `targetPath` without stopping it.
 * On any failure the target is removed and the error is a typed refusal.
 */
export async function copyOnlineRespContainer(
  engine: RespEngine,
  source: ContainerConfig,
  options: { targetPath: string },
  deps: LiveBranchDeps = {},
): Promise<void> {
  const { targetPath } = options
  const label = LABEL[engine]
  const platform = deps.platform ?? process.platform
  const copy =
    deps.copyFile ??
    ((from: string, to: string) =>
      copyFile(from, to, fsConstants.COPYFILE_FICLONE))
  const sourcePath = paths.getContainerPath(source.name, { engine })
  const releaseTarget = registerTempDump(targetPath)
  let connection: RespConnection | undefined
  try {
    // The branch's first start forces `appendonly no` in its own config; an
    // included file read after that line could switch AOF back on, and a
    // branch that starts with AOF on and no AOF files starts EMPTY.
    const sourceConfig = await (deps.readFile ?? readTextOrNull)(
      join(sourcePath, CONFIG_FILE[engine]),
    )
    if (sourceConfig !== null && configHasInclude(sourceConfig)) {
      throw refusal(
        LIVE_BRANCH_ERROR_CODES.unsupportedConfig,
        `the ${label} configuration uses \`include\`, which could switch AOF back on and start the branch empty. Move the included settings into ${CONFIG_FILE[engine]}.`,
      )
    }
    try {
      connection = await (deps.connect ?? connectLocal)(engine, source)
    } catch (error) {
      throw refusal(
        LIVE_BRANCH_ERROR_CODES.saveFailed,
        `could not connect to the running ${label} source (${error instanceof Error ? error.message : String(error)}).`,
      )
    }
    const { command } = connection

    // 1. Memory preflight.
    const server = parseInfo(replyText(await command(['INFO', 'server'])))
    const memory = parseInfo(replyText(await command(['INFO', 'memory'])))
    const rss = Number(memory.used_memory_rss) || 0
    const used = Number(memory.used_memory) || 0
    const pid = Number(server.process_id)
    const headroom = Number.isSafeInteger(pid)
      ? await readMemoryHeadroom({ pid, platform, read: deps.readFile })
      : null
    if (!headroom && platform !== 'linux') {
      logDebug(`${label} live branch: memory headroom unknown, check skipped`)
    }
    assertMemoryHeadroom({ rssBytes: rss, headroom, platform })

    const dir = await configGet(command, 'dir')
    const dbfilename = (await configGet(command, 'dbfilename')) || 'dump.rdb'
    const appendonly = await configGet(command, 'appendonly')
    if (!dir) {
      throw refusal(
        LIVE_BRANCH_ERROR_CODES.saveFailed,
        `${label} did not report its data directory (CONFIG GET dir).`,
      )
    }
    const rdbPath = join(dir, basename(dbfilename))
    // A run killed before its cleanup can leave a pin holding a full RDB.
    await removeStalePins(dir)

    // A save that fails on a full disk leaves the source refusing writes
    // (MISCONF) until a later save succeeds, so check space before saving:
    // the save's temp file plus the branch copy. The last RDB can be far
    // smaller than the dataset has grown to, so take the larger of the two.
    const estimate = Math.max(
      (await fileSize(rdbPath)) ?? 0,
      Number(memory.used_memory_dataset) || used,
    )
    const neededDisk = 2 * estimate + DISK_MARGIN_BYTES
    for (const where of [dir, targetPath]) {
      const free = await freeBytes(where)
      if (free !== null && free < neededDisk) {
        throw refusal(
          LIVE_BRANCH_ERROR_CODES.insufficientDisk,
          `not enough free disk space. It needs ${formatMiB(neededDisk)} and ${formatMiB(free)} is free at ${where}.`,
        )
      }
    }

    // 2. Let the OOM killer pick the fork child, never the server.
    if (platform === 'linux') {
      const oom = await configGet(command, 'oom-score-adj')
      if (oom === 'no') {
        await command(['CONFIG', 'SET', 'oom-score-adj', 'yes'])
        logDebug(`${label} live branch: set oom-score-adj yes on the source`)
      }
    }

    // 3. Our own save, proven fresh.
    await runFreshBgsave(
      { command, now: deps.now, sleep: deps.sleep },
      { timeoutMs: saveTimeoutMs(used) },
    )

    // 4. Pin the finished RDB before a scheduled save can replace it.
    const pin = join(
      dir,
      `.spindb-branch-pin-${randomBytes(6).toString('hex')}.rdb`,
    )
    const releasePin = registerTempDump(pin)
    try {
      try {
        await link(rdbPath, pin)
      } catch (error) {
        throw refusal(
          LIVE_BRANCH_ERROR_CODES.copyFailed,
          `could not pin the saved snapshot (${error instanceof Error ? error.message : String(error)}).`,
        )
      }
      // 5. Target: container files except data, pid and log; RDB only.
      await copyContainerFiles(sourcePath, targetPath)
      const dataPath = join(targetPath, 'data')
      await mkdir(dataPath, { recursive: true, mode: 0o700 })
      await copy(pin, join(dataPath, basename(dbfilename)))
    } finally {
      await unlink(pin).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
          logDebug(`Failed to remove live branch pin ${pin}: ${error.message}`)
        }
      })
      releasePin()
    }

    const configPath = join(targetPath, CONFIG_FILE[engine])
    let config = existsSync(configPath)
      ? await readFile(configPath, 'utf8')
      : ''
    // First start loads the RDB; AOF is switched on after the load.
    config = setConfigDirective(config, 'appendonly', 'no')
    config = setConfigDirective(config, 'dbfilename', basename(dbfilename))
    await writeFile(configPath, config, { mode: 0o600 })
    if (appendonly === 'yes') {
      await writeFile(join(targetPath, LIVE_BRANCH_AOF_MARKER), 'yes\n', {
        mode: 0o600,
      })
    }
  } catch (error) {
    await rm(targetPath, { recursive: true, force: true })
    if (error instanceof SpinDBError) throw error
    throw refusal(
      LIVE_BRANCH_ERROR_CODES.copyFailed,
      `${error instanceof Error ? error.message : String(error)}.`,
    )
  } finally {
    connection?.close()
    releaseTarget()
  }
}

async function copyContainerFiles(
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  for (const entry of await readdir(sourcePath, { withFileTypes: true })) {
    const name = entry.name
    if (
      name === 'data' ||
      name.endsWith('.pid') ||
      name.endsWith('.log') ||
      name === LIVE_BRANCH_AOF_MARKER
    ) {
      continue
    }
    await copyEntry(join(sourcePath, name), join(targetPath, name))
  }
}

/**
 * Copy one container entry. A link to a file is copied as a real file, never
 * as the link: the branch later rewrites its config and credential files, and
 * writing through a copied link would change the SOURCE's files. A link to a
 * directory is refused rather than followed, since it could pull in a tree
 * outside the container that the disk check never counted.
 */
const LINKED_FILE_MAX_BYTES = MIB

async function copyEntry(from: string, to: string): Promise<void> {
  const info = await lstat(from)
  if (info.isDirectory()) {
    await mkdir(to, { mode: info.mode & 0o777 })
    for (const name of await readdir(from)) {
      await copyEntry(join(from, name), join(to, name))
    }
    return
  }
  if (info.isSymbolicLink()) {
    const target = await stat(from).catch(() => null)
    if (!target?.isFile()) {
      throw refusal(
        LIVE_BRANCH_ERROR_CODES.unsupportedConfig,
        `${from} is a link to a directory or a missing file. Branch with --offline, or replace the link with the files themselves.`,
      )
    }
    // Config and credential files are tiny; a large linked file would be
    // copied outside the disk check.
    if (target.size > LINKED_FILE_MAX_BYTES) {
      throw refusal(
        LIVE_BRANCH_ERROR_CODES.unsupportedConfig,
        `${from} links to a ${formatMiB(target.size)} file. Branch with --offline, or replace the link with the file itself.`,
      )
    }
  } else if (!info.isFile()) {
    return
  }
  await copyFile(from, to, fsConstants.COPYFILE_EXCL)
}

// ─── After the first start ─────────────────────────────────────────

/**
 * Switch AOF back on for a live branch whose source ran with it, once the
 * branch has loaded its RDB. Runs from the engine's start(), so a branch
 * created with --no-start gets it on its first start. The marker stays until
 * this succeeds, so a failed attempt is retried on the next start.
 */
export async function completeLiveBranchStart(
  engine: RespEngine,
  container: ContainerConfig,
  deps: Pick<LiveBranchDeps, 'connect' | 'now' | 'sleep'> = {},
): Promise<void> {
  const marker = join(
    paths.getContainerPath(container.name, { engine }),
    LIVE_BRANCH_AOF_MARKER,
  )
  if (!existsSync(marker)) return
  const label = LABEL[engine]
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => delay(ms).then(() => {}))
  const connection = await (deps.connect ?? connectLocal)(engine, container)
  try {
    const { command } = connection
    const memory = parseInfo(replyText(await command(['INFO', 'memory'])))
    const timeoutMs = saveTimeoutMs(Number(memory.used_memory) || 0)
    const deadline = now() + timeoutMs
    // start() gives up waiting for PONG after a minute; a large RDB can still
    // be loading, and CONFIG SET is refused (LOADING) until it is done.
    for (;;) {
      const p = parseInfo(replyText(await command(['INFO', 'persistence'])))
      if (p.loading === '0') break
      if (now() >= deadline) {
        throw new Error(
          `the snapshot was still loading after ${Math.round(timeoutMs / 1000)}s`,
        )
      }
      await sleep(POLL_INTERVAL_MS)
    }
    await command(['CONFIG', 'SET', 'appendonly', 'yes'])
    for (;;) {
      const p = parseInfo(replyText(await command(['INFO', 'persistence'])))
      if (
        p.aof_enabled === '1' &&
        p.aof_rewrite_in_progress === '0' &&
        p.aof_rewrite_scheduled === '0'
      ) {
        if (p.aof_last_bgrewrite_status !== 'ok') {
          throw new Error(
            `the AOF rewrite failed (aof_last_bgrewrite_status:${p.aof_last_bgrewrite_status})`,
          )
        }
        break
      }
      if (now() >= deadline) {
        throw new Error(
          `the AOF rewrite did not finish within ${Math.round(timeoutMs / 1000)}s`,
        )
      }
      await sleep(POLL_INTERVAL_MS)
    }
    // Persist appendonly yes only once the AOF holds the data: a config that
    // says yes with no AOF base would start the branch empty.
    await command(['CONFIG', 'REWRITE'])
    await rm(marker, { force: true })
  } catch (error) {
    throw new Error(
      `${label} branch "${container.name}" started, but re-enabling append-only persistence failed: ` +
        `${error instanceof Error ? error.message : String(error)}. It is running without AOF; restart it to retry.`,
    )
  } finally {
    connection.close()
  }
}

// ─── Credentials ───────────────────────────────────────────────────

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/**
 * Point a credential URL that targets this machine at the branch's port. The
 * container's own bind address counts as this machine: saved URLs are built
 * from it, and the branch copies it from the source.
 */
export function retargetCredentialUrl(
  value: string,
  port: number,
  options: { bindAddress?: string } = {},
): string {
  const local = new Set([...LOOPBACK_HOSTS, '0.0.0.0', '[::]'])
  const bind = options.bindAddress
  if (bind) {
    local.add(bind)
    // URL hostnames keep IPv6 addresses in brackets.
    if (bind.includes(':') && !bind.startsWith('[')) local.add(`[${bind}]`)
  }
  const hostPort = value.match(/^(.+):\d+$/)
  if (hostPort && !value.includes('/') && local.has(hostPort[1])) {
    return `${hostPort[1]}:${port}`
  }
  try {
    const url = new URL(value)
    if (!local.has(url.hostname)) return value
    url.port = String(port)
    return url.toString()
  } catch {
    return value
  }
}

function decodeEnvValue(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw) as string
    } catch {
      return raw
    }
  }
  return raw
}

/** The config without the line that makes this server a replica of another. */
export function withoutReplicationSource(config: string): string {
  return config
    .split('\n')
    .filter(
      (line) =>
        !/^(?:replicaof|slaveof)$/i.test(configDirectiveName(line) ?? ''),
    )
    .join('\n')
}

/**
 * A file copy cannot be cut off from a master named in an included file:
 * the branch may share that file with the original, and a CONFIG REWRITE drops
 * any line that would override it.
 */
export async function assertNoConfigInclude(
  engine: RespEngine,
  source: ContainerConfig,
): Promise<void> {
  const file = CONFIG_FILE[engine]
  const config = await readIfExists(
    join(paths.getContainerPath(source.name, { engine }), file),
  )
  if (config !== null && configHasInclude(config)) {
    throw new SpinDBError(
      LIVE_BRANCH_ERROR_CODES.unsupportedConfig,
      `Cannot copy "${source.name}": its ${LABEL[engine]} configuration uses \`include\`, and an included file could make the copy a replica of another server. Move the included settings into ${file}. Nothing was changed.`,
    )
  }
}

/** Replace a copied link to a file with a real file, before anything is written. */
async function ownCopyOfFile(path: string): Promise<void> {
  const info = await lstat(path).catch(() => null)
  if (!info?.isSymbolicLink()) return
  const content = await readIfExists(path)
  await unlink(path)
  if (content !== null) await writeFile(path, content, { mode: 0o600 })
}

/**
 * The branch rewrites its configuration and credentials, and a file copy keeps
 * links as links: writing through one would change the ORIGINAL's file.
 */
async function ownCopyOfLinkedFiles(
  engine: RespEngine,
  containerPath: string,
): Promise<void> {
  await ownCopyOfFile(join(containerPath, CONFIG_FILE[engine]))
  const credentials = join(containerPath, 'credentials')
  const info = await lstat(credentials).catch(() => null)
  if (!info) return
  if (info.isSymbolicLink()) {
    const from = await realpath(credentials).catch(() => null)
    await unlink(credentials)
    if (!from) return
    await mkdir(credentials, { mode: 0o700 })
    for (const name of await readdir(from)) {
      if (!name.startsWith('.env.')) continue
      await writeFile(
        join(credentials, name),
        await readFile(join(from, name)),
        { mode: 0o600 },
      )
    }
    return
  }
  for (const name of await readdir(credentials)) {
    if (name.startsWith('.env.')) await ownCopyOfFile(join(credentials, name))
  }
}

/**
 * Make a copied container a server of its own: no file shared with the
 * original, and no master. As a replica it would replace its data with
 * whatever the original's master holds.
 */
export async function isolateRespBranch(
  engine: RespEngine,
  container: ContainerConfig,
): Promise<void> {
  const containerPath = paths.getContainerPath(container.name, { engine })
  await ownCopyOfLinkedFiles(engine, containerPath)
  const file = join(containerPath, CONFIG_FILE[engine])
  const config = await readIfExists(file)
  if (config !== null) {
    const next = withoutReplicationSource(config)
    if (next !== config) await writeFile(file, next)
  }
  await retargetRespBranchCredentials(engine, container)
}

/** Rewrite DB_URL / DB_PORT in a branch's copied credential files. */
export async function retargetRespBranchCredentials(
  engine: RespEngine,
  container: ContainerConfig,
): Promise<void> {
  const dir = join(
    paths.getContainerPath(container.name, { engine }),
    'credentials',
  )
  let files: string[]
  try {
    files = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const name of files) {
    if (!name.startsWith('.env.')) continue
    const file = join(dir, name)
    const content = await readFile(file, 'utf8')
    const next = content
      .split('\n')
      .map((line) => {
        const url = line.match(/^(\s*DB_URL\s*=\s*)(.*)$/)
        if (url) {
          const value = decodeEnvValue(url[2].trim())
          const updated = retargetCredentialUrl(value, container.port, {
            bindAddress: container.bindAddress,
          })
          if (updated === value) return line
          return `${url[1]}${/[\n\r=\\]/.test(updated) ? JSON.stringify(updated) : updated}`
        }
        if (/^\s*DB_PORT\s*=/.test(line)) return `DB_PORT=${container.port}`
        return line
      })
      .join('\n')
    if (next !== content) await writeFile(file, next, { mode: 0o600 })
  }
}
