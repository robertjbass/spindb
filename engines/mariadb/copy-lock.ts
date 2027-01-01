/**
 * Hold a running MariaDB still while something else copies its data directory.
 *
 * `BACKUP STAGE BLOCK_COMMIT` is the lock mariadb-backup itself ends with:
 * reads go on, commits and DDL wait, and the non-transactional tables are
 * flushed and closed. InnoDB keeps writing pages in the background, so the
 * copy must still be ATOMIC (a filesystem snapshot); the lock does not make a
 * file-by-file copy safe.
 *
 * The lock belongs to one client session, so it always ends:
 * - caller or SpinDB gone: the client reads end-of-file and disconnects;
 * - SpinDB or the client stalled: `wait_timeout` on the session makes the
 *   SERVER drop it after `maxSeconds`.
 * `release()` proves the same session still held the lock. If not, writes went
 * through during the copy and the copy must be thrown away.
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { SpinDBError } from '../../core/error-handler'

export const COPY_LOCK_ERROR_CODES = {
  binaryLog: 'branch_live_binary_log',
  notLocked: 'branch_live_lock_failed',
  lost: 'branch_live_lock_lost',
} as const

export const COPY_LOCK_DEFAULT_SECONDS = 10
export const COPY_LOCK_MAX_SECONDS = 60

export type CopyLock = {
  /** How long the server took to grant the lock. */
  waitedMs: number
  /** Releases the lock. Throws when it had already ended. */
  release: () => Promise<{ heldMs: number }>
}

export async function acquireCopyLock(options: {
  client: string
  /** Connection arguments for an administrator on the local server. */
  args: string[]
  env: NodeJS.ProcessEnv
  maxSeconds: number
}): Promise<CopyLock> {
  const { client, args, env, maxSeconds } = options
  const proc = spawn(
    client,
    [
      ...args,
      '--batch',
      '--skip-column-names',
      '--unbuffered',
      // A new session would answer as if the lock were still there.
      '--skip-reconnect',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'], env },
  )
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
    proc.kill('SIGKILL')
    const detail = stderr.trim().split('\n')[0]
    throw new SpinDBError(code, detail ? `${message} (${detail})` : message)
  }

  const waitMs = maxSeconds * 1000
  const log = await ask(
    `SET SESSION lock_wait_timeout = ${maxSeconds}, SESSION wait_timeout = ${maxSeconds}; SELECT @@GLOBAL.log_bin;`,
    waitMs,
  )
  if (log === null)
    fail(COPY_LOCK_ERROR_CODES.notLocked, 'Could not connect to MariaDB')
  if (log !== '0') {
    fail(
      COPY_LOCK_ERROR_CODES.binaryLog,
      'The binary log is on, and a copy taken while MariaDB runs may not start without it. Branch with --offline, or turn the binary log off first',
    )
  }

  const asked = Date.now()
  const locked = await ask(
    [
      'BACKUP STAGE START;',
      'BACKUP STAGE FLUSH;',
      'BACKUP STAGE BLOCK_DDL;',
      'BACKUP STAGE BLOCK_COMMIT;',
      // Commits that were not on disk yet (innodb_flush_log_at_trx_commit).
      'FLUSH NO_WRITE_TO_BINLOG ENGINE LOGS;',
      "SELECT 'locked';",
    ].join(' '),
    // Two of the stages wait for other sessions, each at most lock_wait_timeout.
    2 * waitMs,
  )
  const granted = Date.now()
  if (locked !== 'locked') {
    fail(
      COPY_LOCK_ERROR_CODES.notLocked,
      'MariaDB did not grant the lock for a live copy. A long statement or transaction may be in the way; try again, or branch with --offline',
    )
  }

  return {
    waitedMs: granted - asked,
    release: async () => {
      const ended = await ask("BACKUP STAGE END; SELECT 'ended';", waitMs)
      const heldMs = Date.now() - granted
      if (ended !== 'ended') {
        fail(
          COPY_LOCK_ERROR_CODES.lost,
          `MariaDB ended the lock before it was released (limit ${maxSeconds} s). Discard the copy: writes went on while it was made`,
        )
      }
      proc.stdin.end()
      await closed
      return { heldMs }
    },
  }
}
