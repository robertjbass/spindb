/**
 * Keep a copied MySQL data directory from acting as its source.
 *
 * mysqld resumes the replica connections stored in its system tables and runs
 * scheduled events on every start, and a copy has the source's server id and
 * UUID. Both are switched off in `mysqld-auto.cnf`, the file behind
 * `SET PERSIST`, so they stay off after a restart until the owner changes them
 * with the same statement. SpinDB starts a copy with
 * `--persisted-globals-load=ON`, or an option file could turn that file off.
 * mysqld writes a new `auto.cnf` (the UUID) itself.
 */

import { randomBytes } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

type PersistedVariable = {
  Value: string
  Metadata: { Host: string; User: string; Timestamp: number }
}
type PersistedVariables = {
  Version: number
} & Record<string, number | Record<string, PersistedVariable>>

/**
 * Set persisted variables in the text of a `mysqld-auto.cnf` (empty for none
 * yet). `sections` names where mysqld 8.0 to 9.7 itself stores each one.
 */
export function setPersistedVariables(
  content: string,
  sections: Record<string, Record<string, string>>,
): string {
  let file: PersistedVariables | null = { Version: 2 }
  if (content.trim()) {
    try {
      file = JSON.parse(content) as PersistedVariables | null
    } catch {
      file = null
    }
  }
  if (file?.Version !== 2) {
    throw new Error(
      `mysqld-auto.cnf has format version ${String(file?.Version ?? 'unknown')}; SpinDB can only change version 2. Run "RESET PERSIST" on the source, then try again.`,
    )
  }
  for (const [section, values] of Object.entries(sections)) {
    const stored = (file[section] ?? {}) as Record<string, PersistedVariable>
    for (const [name, value] of Object.entries(values)) {
      stored[name] = {
        Value: value,
        Metadata: {
          Host: 'localhost',
          User: 'root',
          Timestamp: Date.now() * 1000,
        },
      }
    }
    file[section] = stored
  }
  return JSON.stringify(file)
}

async function readPersistedFile(dataDir: string): Promise<string> {
  try {
    return await readFile(join(dataDir, 'mysqld-auto.cnf'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

async function isolatedSettings(
  dataDir: string,
  serverId: number,
): Promise<string> {
  return setPersistedVariables(await readPersistedFile(dataDir), {
    mysql_static_variables: {
      server_id: String(serverId),
      // mysqld stores the two names of this setting together.
      skip_replica_start: 'ON',
      skip_slave_start: 'ON',
    },
    mysql_dynamic_variables: { event_scheduler: 'OFF' },
  })
}

/** Throws when a copy of this data directory could not be isolated. */
export async function assertIsolatable(dataDir: string): Promise<void> {
  await isolatedSettings(dataDir, 1)
}

export async function isolateCopiedDataDir(
  dataDir: string,
  serverId: number,
): Promise<void> {
  const updated = await isolatedSettings(dataDir, serverId)
  const path = join(dataDir, 'mysqld-auto.cnf')
  // `wx` never writes through a file or link that is already there.
  const temporary = `${path}.${randomBytes(6).toString('hex')}`
  await rm(temporary, { force: true })
  await writeFile(temporary, updated, { mode: 0o640, flag: 'wx' })
  await rename(temporary, path)
  await rm(join(dataDir, 'auto.cnf'), { force: true })
}
