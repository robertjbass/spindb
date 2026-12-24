import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { platformService } from './platform-service'

/**
 * Windows hands psql, mysql and mariadb their arguments in an old code page, so
 * SQL with any character outside ASCII arrives broken. It has to go through
 * stdin or a file instead.
 */
export function breaksAsArgument(
  sql: string,
  platform: string = platformService.getPlatformInfo().platform,
): boolean {
  // eslint-disable-next-line no-control-regex
  return platform === 'win32' && /[^\x00-\x7f]/.test(sql)
}

/**
 * SQL for `psql -f` that behaves like `psql -c`: it stops at the first error,
 * and several statements succeed or fail together.
 */
export function psqlScript(sql: string): string {
  const stop = '\\set ON_ERROR_STOP on\n'
  if (!/;\s*\S/.test(sql)) return `${stop}${sql}\n`
  // QUIET keeps the added BEGIN and COMMIT out of the output.
  return `${stop}\\set QUIET on\nBEGIN;\n\\set QUIET off\n${sql}\n;\n\\set QUIET on\nCOMMIT;\n`
}

export async function withSqlFile<T>(
  sql: string,
  run: (file: string) => Promise<T>,
): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), 'spindb-sql-'))
  try {
    const file = join(folder, 'query.sql')
    await writeFile(file, sql, 'utf-8')
    return await run(file)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
