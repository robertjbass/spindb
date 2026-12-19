/**
 * Process liveness that treats a zombie as exited.
 *
 * `process.kill(pid, 0)` succeeds for a zombie: the process has exited but its
 * parent has not reaped it yet. In a container whose PID 1 never reaps
 * children (e.g. `sleep infinity`), an engine that SpinDB stopped stays a
 * zombie forever, so a plain signal-0 check would report it running and every
 * "wait for exit" loop would time out. On Linux, /proc/<pid>/status tells us.
 */

import { readFileSync } from 'fs'
import { readFile, realpath } from 'fs/promises'

export type ProcStatusReader = (pid: number) => string | null

function readProcStatus(pid: number): string | null {
  try {
    return readFileSync(`/proc/${pid}/status`, 'utf8')
  } catch {
    return null
  }
}

/** True when a /proc/<pid>/status body reports the zombie state (`State: Z`). */
export function isZombieStatus(status: string): boolean {
  return /^State:\s*Z\b/m.test(status)
}

/**
 * True when `pid` is a zombie. Linux only: elsewhere (and when /proc cannot be
 * read) this returns false, leaving the caller's signal-0 answer unchanged.
 */
export function isZombieProcess(
  pid: number,
  options: { platform?: NodeJS.Platform; readStatus?: ProcStatusReader } = {},
): boolean {
  const { platform = process.platform, readStatus = readProcStatus } = options
  if (platform !== 'linux') return false
  const status = readStatus(pid)
  return status !== null && isZombieStatus(status)
}

/**
 * True when `pid` exists, is signalable and is not a zombie. Any signal-0
 * failure (ESRCH, EPERM) reads as not alive, matching the previous checks.
 */
export function isProcessAlive(
  pid: number,
  options: { platform?: NodeJS.Platform; readStatus?: ProcStatusReader } = {},
): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  return !isZombieProcess(pid, options)
}

/**
 * The PID on the first line of `pidFile` when that process is alive (by
 * `isProcessAlive`), else null. A missing, unreadable or malformed file is
 * null too: it names no live process.
 */
export async function readLivePid(pidFile: string): Promise<number | null> {
  let content: string
  try {
    content = await readFile(pidFile, 'utf8')
  } catch {
    return null
  }
  const pid = Number(content.split('\n')[0].trim())
  if (!Number.isSafeInteger(pid) || pid <= 1) return null
  return isProcessAlive(pid) ? pid : null
}

/**
 * The live PID in `pidFile` when that process works in `ownerDir`, else null.
 * A PostgreSQL postmaster runs with its data directory as its working
 * directory, so after an unclean shutdown a reused PID (another instance of
 * the same user, or anything else) is never taken for this instance's backend
 * and never signaled. Linux checks /proc/<pid>/cwd; elsewhere, and when that
 * cwd is unreadable (another user's process), liveness alone.
 */
export async function readOwnedPid(
  pidFile: string,
  ownerDir: string,
): Promise<number | null> {
  const pid = await readLivePid(pidFile)
  if (pid === null || process.platform !== 'linux') return pid
  let cwd: string
  try {
    cwd = await realpath(`/proc/${pid}/cwd`)
  } catch (error) {
    // Another user's process: its cwd is unreadable, so identity cannot be
    // proven either way. Keep liveness: calling a live backend foreign would
    // remove its postmaster.pid, the lock that stops a second postmaster.
    const code = (error as NodeJS.ErrnoException).code
    return code === 'EACCES' || code === 'EPERM' ? pid : null
  }
  try {
    return cwd === (await realpath(ownerDir)) ? pid : null
  } catch {
    return null
  }
}
