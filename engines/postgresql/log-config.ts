import { existsSync } from 'fs'
import { chmod, readFile, stat, writeFile } from 'fs/promises'
import { join } from 'path'
import { replaceFile } from '../../core/replace-file'

/**
 * Server log defaults SpinDB applies to every PostgreSQL data directory.
 *
 * PostgreSQL's server log (`postgres.log`, started with `pg_ctl -l`) is never
 * rotated, so routine lines add up for as long as the database exists:
 * - `log_min_error_statement = panic`: a failing statement is no longer
 *   copied into the log after its error. The client that sent it already
 *   received the error, and the error line itself is still logged.
 * - `log_checkpoints = off`: two lines per checkpoint (PostgreSQL 15+ turns
 *   this on by default), every 5 minutes on an idle database.
 *
 * A key is applied only when neither postgresql.conf nor postgresql.auto.conf
 * sets it on an uncommented line, so an explicit choice (a hand edit or
 * `ALTER SYSTEM`) is always kept. initdb writes both keys commented out.
 */
export const POSTGRES_LOG_DEFAULTS: Readonly<Record<string, string>> = {
  log_min_error_statement: 'panic',
  log_checkpoints: 'off',
}

function escapeKey(key: string): string {
  return key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Whether `content` sets `key` on an uncommented line. */
export function setsPostgresKey(content: string, key: string): boolean {
  return new RegExp(`^\\s*${escapeKey(key)}\\s*=`, 'im').test(content)
}

/** Whether postgresql.conf or postgresql.auto.conf in `dataDir` sets `key`. */
export async function hasExplicitPostgresSetting(
  dataDir: string,
  key: string,
): Promise<boolean> {
  for (const file of ['postgresql.auto.conf', 'postgresql.conf']) {
    const path = join(dataDir, file)
    if (!existsSync(path)) continue
    if (setsPostgresKey(await readFile(path, 'utf8'), key)) return true
  }
  return false
}

/**
 * Add each default to postgresql.conf content that does not set it yet,
 * replacing initdb's commented line in place or appending at the end.
 */
export function applyPostgresLogDefaults(
  content: string,
  defaults: Readonly<Record<string, string>> = POSTGRES_LOG_DEFAULTS,
  alsoSet: ReadonlySet<string> = new Set(),
): string {
  let out = content
  for (const [key, value] of Object.entries(defaults)) {
    if (alsoSet.has(key) || setsPostgresKey(out, key)) continue
    const commented = new RegExp(`^\\s*#\\s*${escapeKey(key)}\\s*=.*$`, 'im')
    out = commented.test(out)
      ? out.replace(commented, `${key} = ${value}`)
      : `${out.trimEnd()}\n${key} = ${value}\n`
  }
  return out
}

/**
 * Write POSTGRES_LOG_DEFAULTS into a stopped data directory's postgresql.conf.
 * Runs before every start, so an existing database picks them up on its next
 * start. Leaves the file untouched when nothing changes.
 */
export async function ensurePostgresLogDefaults(
  dataDir: string,
): Promise<void> {
  const confPath = join(dataDir, 'postgresql.conf')
  if (!existsSync(confPath)) return
  const autoPath = join(dataDir, 'postgresql.auto.conf')
  const auto = existsSync(autoPath) ? await readFile(autoPath, 'utf8') : ''
  const alsoSet = new Set(
    Object.keys(POSTGRES_LOG_DEFAULTS).filter((key) =>
      setsPostgresKey(auto, key),
    ),
  )
  const original = await readFile(confPath, 'utf8')
  const updated = applyPostgresLogDefaults(
    original,
    POSTGRES_LOG_DEFAULTS,
    alsoSet,
  )
  if (updated === original) return
  const { mode } = await stat(confPath)
  // In one step: on a full disk, writing in place would leave it empty.
  await replaceFile(confPath, async (temporaryPath) => {
    // Never readable by others, not even until the chmod.
    await writeFile(temporaryPath, updated, { encoding: 'utf8', mode: 0o600 })
    await chmod(temporaryPath, mode & 0o777)
  })
}
