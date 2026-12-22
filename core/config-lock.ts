import { randomBytes } from 'crypto'
import { mkdir, readFile, stat, unlink, writeFile } from 'fs/promises'
import { dirname } from 'path'
import { logDebug } from './error-handler'

// The lock is held for one small read and write, so one this old was left by a
// killed process. Age is used instead of the holder's PID because a container
// restart reuses PIDs while the SpinDB home survives on a volume.
const STALE_MS = 10_000
const RETRY_MS = 20
// Longer than STALE_MS, so a leftover lock is always taken over, never fatal.
const TIMEOUT_MS = 30_000

function isContention(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EEXIST') return true
  // Windows reports a lock file that is being deleted as a permission error.
  return (
    process.platform === 'win32' &&
    (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')
  )
}

async function removeStaleLock(lockPath: string): Promise<void> {
  try {
    const seen = await stat(lockPath)
    if (Math.abs(Date.now() - seen.mtimeMs) < STALE_MS) return
    const current = await stat(lockPath)
    if (current.ino !== seen.ino || current.mtimeMs !== seen.mtimeMs) return
    await unlink(lockPath)
    logDebug(`Removed stale config lock ${lockPath}`)
  } catch {
    // Released or taken over by another process in the meantime.
  }
}

/** Another process took the lock over because this one was paused too long. */
export class LockLostError extends Error {}

/**
 * Run `task` while holding an exclusive lock file shared by all processes.
 * `task` calls `assertHeld` right before it saves, so a process that was paused
 * past STALE_MS never writes over what the next holder saved.
 */
export async function withFileLock<T>(
  lockPath: string,
  task: (assertHeld: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const token = `${process.pid}-${randomBytes(6).toString('hex')}`
  const deadline = Date.now() + TIMEOUT_MS
  await mkdir(dirname(lockPath), { recursive: true })

  for (;;) {
    try {
      await writeFile(lockPath, token, { flag: 'wx' })
      break
    } catch (error) {
      if (!isContention(error)) throw error
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for the SpinDB config lock. If no other spindb command is running, remove ${lockPath} and try again.`,
      )
    }
    await removeStaleLock(lockPath)
    await new Promise((resolve) =>
      setTimeout(resolve, RETRY_MS + Math.random() * RETRY_MS),
    )
  }

  const isHeld = async () =>
    (await readFile(lockPath, 'utf8').catch(() => null)) === token
  try {
    return await task(async () => {
      if (!(await isHeld())) {
        throw new LockLostError(`Lost the lock ${lockPath}. Try again.`)
      }
    })
  } finally {
    // Only remove our own lock, never one that has since taken it over.
    if (await isHeld()) await unlink(lockPath).catch(() => {})
  }
}
