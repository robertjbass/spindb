import { randomBytes } from 'crypto'
import { realpath, rename, rm } from 'fs/promises'

const WINDOWS_RETRIES = 20
const WINDOWS_RETRY_MS = 50

/**
 * Replace `target` in one step: `write` fills a temporary file beside it, which
 * is then renamed over it. A reader, or a write that fails partway, never
 * leaves a half-written target.
 */
export async function replaceFile(
  target: string,
  write: (temporaryPath: string) => Promise<void>,
): Promise<void> {
  // Follow a symlinked target instead of replacing the link.
  const destination = await realpath(target).catch(() => target)
  const temporary = `${destination}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`
  try {
    await write(temporary)
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(temporary, destination)
        return
      } catch (error) {
        // Windows refuses to replace a file another process has open.
        const code = (error as NodeJS.ErrnoException).code
        const retryable =
          process.platform === 'win32' &&
          (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')
        if (!retryable || attempt >= WINDOWS_RETRIES) throw error
        await new Promise((resolve) => setTimeout(resolve, WINDOWS_RETRY_MS))
      }
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}
