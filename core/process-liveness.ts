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
