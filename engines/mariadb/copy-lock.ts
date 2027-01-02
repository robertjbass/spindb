/**
 * Hold a running MariaDB still while something else copies its data directory.
 *
 * `BACKUP STAGE BLOCK_COMMIT` is the lock mariadb-backup itself ends with:
 * reads go on, commits and DDL wait, and the non-transactional tables are
 * flushed and closed. InnoDB keeps writing pages in the background, so the
 * copy must still be ATOMIC (a filesystem snapshot); the lock does not make a
 * file-by-file copy safe.
 *
 * Commits never wait longer than `maxSeconds`, counted from the moment the
 * last stage is asked for:
 * - caller or SpinDB gone: the client reads end-of-file and disconnects;
 * - anything stalled, a statement under the lock included: a second client,
 *   armed before the last stage, lets the server kill the locking session at
 *   the deadline. It needs nothing from SpinDB or either client any more.
 * `release()` proves the same session still held the lock. If not, writes went
 * through during the copy and the copy must be thrown away.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { createInterface } from 'node:readline'
import { SpinDBError } from '../../core/error-handler'

export const COPY_LOCK_ERROR_CODES = {
  binaryLog: 'branch_live_binary_log',
  notLocked: 'branch_live_lock_failed',
  lost: 'branch_live_lock_lost',
  canceled: 'branch_live_hold_canceled',
} as const

export const COPY_LOCK_DEFAULT_SECONDS = 10
export const COPY_LOCK_MAX_SECONDS = 60

export type CopyLock = {
  /** How long the server took to grant the lock. */
  waitedMs: number
  /** Resolves when the limit has struck, or nothing enforces it any more. */
  expired: Promise<void>
  /**
   * Releases the lock. Throws when it had already ended. `heldMs` is the
   * longest any commit can have waited.
   */
  release: () => Promise<{ heldMs: number }>
}

export async function acquireCopyLock(options: {
  client: string
  /** Connection arguments for an administrator on the local server. */
  args: string[]
  env: NodeJS.ProcessEnv
  maxSeconds: number
}): Promise<CopyLock> {
  const { client, env, maxSeconds } = options
  const args = [
    ...options.args,
    '--batch',
    '--skip-column-names',
    '--unbuffered',
    // A new session would answer as if the lock were still there.
    '--skip-reconnect',
  ]
  const proc = spawn(client, args, { stdio: ['pipe', 'pipe', 'pipe'], env })
  let watchdog: ChildProcess | undefined
  let stderr = ''
  proc.stderr.on('data', (data: Buffer) => {
    stderr += data.toString()
  })
  proc.stdin.on('error', () => {
    // The client is gone; its exit below says why.
  })
  const closed = new Promise<null>((resolve) => {
    proc.on('error', (error) => {
      stderr ||= error.message
      resolve(null)
    })
    proc.on('close', () => resolve(null))
  })
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()

  async function nextLine(): Promise<string | null> {
    const { value, done } = await lines.next()
    return done ? null : String(value)
  }

  /** Send SQL and wait for its one line of output; null when none came. */
  async function ask(sql: string, timeoutMs: number): Promise<string | null> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs)
    })
    proc.stdin.write(`${sql}\n`)
    try {
      const answer = await Promise.race([nextLine(), late])
      // Output can end a moment before the client's error text arrives.
      if (answer === null) await Promise.race([closed, late])
      return answer
    } finally {
      clearTimeout(timer)
    }
  }

  function fail(code: string, message: string): never {
    // The watchdog stays: the server may still be running a statement.
    proc.kill('SIGKILL')
    const detail = stderr.trim().split('\n')[0]
    throw new SpinDBError(code, detail ? `${message} (${detail})` : message)
  }

  /** Resolves once it is armed, or null; then `expired` is when it has struck. */
  async function armWatchdog(session: string): Promise<{
    expired: Promise<void>
  } | null> {
    // Its own process group, so what stops SpinDB does not stop it. After the
    // first line it prints nothing: nobody may be reading any more.
    const dog = spawn(client, args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      env,
      detached: true,
    })
    watchdog = dog
    // Nor does it keep SpinDB from exiting.
    dog.unref()
    ;(dog.stdout as Socket).unref()
    dog.stdin.on('error', () => undefined)
    const expired = new Promise<void>((resolve) => {
      dog.on('error', () => resolve())
      dog.on('close', () => resolve())
    })
    // One block, so the server has all of it: the deadline holds even when this
    // client is stalled or killed right after it was armed.
    dog.stdin.end(
      `DELIMITER //\nBEGIN NOT ATOMIC SELECT 'armed'; DO SLEEP(${maxSeconds}); KILL CONNECTION ${session}; END//\n`,
    )
    const armed = once(dog.stdout, 'data').then(
      () => true,
      () => false,
    )
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), waitMs)
    })
    const ready = await Promise.race([
      armed,
      late,
      expired.then(() => false),
      // The locking session: there is nothing left to guard.
      closed.then(() => false),
    ])
    clearTimeout(timer)
    if (ready) return { expired }
    dog.kill('SIGKILL')
    return null
  }

  const waitMs = maxSeconds * 1000
  const [session, log] =
    (
      await ask(
        `SET SESSION lock_wait_timeout = ${maxSeconds}, SESSION wait_timeout = ${4 * maxSeconds}; SELECT CONNECTION_ID(), @@GLOBAL.log_bin;`,
        waitMs,
      )
    )?.split('\t') ?? []
  if (!session || !/^\d+$/.test(session))
    fail(COPY_LOCK_ERROR_CODES.notLocked, 'Could not connect to MariaDB')
  if (log !== '0') {
    fail(
      COPY_LOCK_ERROR_CODES.binaryLog,
      'The binary log is on, and a copy taken while MariaDB runs may not start without it. Branch with --offline, or turn the binary log off first',
    )
  }

  const notGranted =
    'MariaDB did not grant the lock for a live copy. A long statement or transaction may be in the way; try again, or branch with --offline'
  const asked = Date.now()
  const prepared = await ask(
    [
      'BACKUP STAGE START;',
      'BACKUP STAGE FLUSH;',
      'BACKUP STAGE BLOCK_DDL;',
      // Commits go on here, so little is left to write under the lock.
      'FLUSH NO_WRITE_TO_BINLOG ENGINE LOGS;',
      "SELECT 'prepared';",
    ].join(' '),
    // Two of the stages wait for other sessions, each at most lock_wait_timeout.
    3 * waitMs,
  )
  if (prepared !== 'prepared') fail(COPY_LOCK_ERROR_CODES.notLocked, notGranted)
  const guard = await armWatchdog(session)
  if (!guard) fail(COPY_LOCK_ERROR_CODES.notLocked, notGranted)

  const blocking = Date.now()
  const locked = await ask(
    [
      'BACKUP STAGE BLOCK_COMMIT;',
      // Commits that were not on disk yet (innodb_flush_log_at_trx_commit).
      'FLUSH NO_WRITE_TO_BINLOG ENGINE LOGS;',
      "SELECT 'locked';",
    ].join(' '),
    // The watchdog ends it first.
    waitMs + 5000,
  )
  if (locked !== 'locked') fail(COPY_LOCK_ERROR_CODES.notLocked, notGranted)

  return {
    waitedMs: Date.now() - asked,
    expired: guard.expired,
    release: async () => {
      const ended = await ask("BACKUP STAGE END; SELECT 'ended';", waitMs)
      const heldMs = Date.now() - blocking
      if (ended !== 'ended') {
        fail(
          COPY_LOCK_ERROR_CODES.lost,
          `MariaDB ended the lock before it was released (limit ${maxSeconds} s). Discard the copy: writes went on while it was made`,
        )
      }
      watchdog?.kill('SIGKILL')
      proc.stdin.end()
      await closed
      return { heldMs }
    },
  }
}
