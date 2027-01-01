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
import { join, resolve, sep } from 'node:path'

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

const PERSISTED_FILE = 'mysqld-auto.cnf'
/** Left by an interrupted `SET PERSIST`; mysqld prefers it when it is whole. */
const PERSISTED_BACKUP = `${PERSISTED_FILE}.backup`

async function readPersistedFile(dataDir: string): Promise<string> {
  const read = async (name: string) => {
    try {
      return await readFile(join(dataDir, name), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      throw error
    }
  }
  const backup = await read(PERSISTED_BACKUP)
  try {
    JSON.parse(backup)
    return backup
  } catch {
    return read(PERSISTED_FILE)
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

/** Whether an InnoDB file name leads outside the data directory. */
export function isExternalFile(file: string, dataDir: string): boolean {
  const path = resolve(dataDir, file)
  return !path.startsWith(resolve(dataDir) + sep)
}

/**
 * The InnoDB file names in the data dictionary (`mysql.ibd`), read from the
 * records of the unique index on `tablespace_files.file_name`. Such a record is
 * - the name's length: one byte, or two (low byte first) from 128 on
 * - flags: 0x20 is a deleted record, the low four bits are at most 8
 * - two bytes of position and type: the first is below 0x20, since a page holds
 *   at most 8191 records, and the type (the low three bits) is 0 for a row
 * - a two-byte pointer, the name, and an eight-byte tablespace id
 *
 * No byte of a name is below 0x20, so nothing inside a name passes as the
 * position and a name has exactly one possible length.
 */
export function dictionaryFileNames(dictionary: Buffer): string[] {
  const names: string[] = []
  const HEADER = 5
  const MAX_LENGTH = 512 * 3
  for (
    let dot = dictionary.indexOf('.ib');
    dot !== -1;
    dot = dictionary.indexOf('.ib', dot + 1)
  ) {
    const end = dot + 4
    // The high half of the id is zero, which rules out most other text.
    if (end + 8 > dictionary.length || dictionary.readUInt32BE(end) !== 0) {
      continue
    }
    let start = dot
    while (start > 0 && dictionary[start - 1] >= 0x20) start--
    // The pointer before the name can hold any byte, so the name may start
    // after the first byte found above, never before it.
    for (let at = start; at < dot && at < start + HEADER; at++) {
      const length = end - at
      const flags = at - HEADER
      if (flags < 2 || length > MAX_LENGTH) continue
      const isLength =
        length < 128
          ? dictionary[flags - 1] === length
          : dictionary[flags - 1] === (0x80 | (length >> 8)) &&
            dictionary[flags - 2] === (length & 0xff)
      const isRow =
        (dictionary[flags] & 0xd0) === 0 &&
        (dictionary[flags] & 0x0f) <= 8 &&
        dictionary[flags + 1] < 0x20 &&
        (dictionary[flags + 2] & 0x07) === 0
      if (!isLength || !isRow || dictionary[flags] & 0x20) continue
      names.push(dictionary.toString('utf8', at, end))
    }
  }
  return names
}

/**
 * An InnoDB file (`DATA DIRECTORY`, a general or undo tablespace) that a
 * STOPPED server keeps outside its data directory, or null. A copy would open
 * and change the original's file. A running server answers this itself
 * (information_schema.FILES), and its `mysql.ibd` can be behind.
 */
export async function findExternalFile(
  dataDir: string,
): Promise<string | null> {
  try {
    const dictionary = await readFile(join(dataDir, 'mysql.ibd'))
    return (
      dictionaryFileNames(dictionary).find((name) =>
        isExternalFile(name, dataDir),
      ) ?? null
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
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
  const path = join(dataDir, PERSISTED_FILE)
  // `wx` never writes through a file or link that is already there.
  const temporary = `${path}.${randomBytes(6).toString('hex')}`
  await rm(temporary, { force: true })
  await writeFile(temporary, updated, { mode: 0o640, flag: 'wx' })
  await rename(temporary, path)
  await rm(join(dataDir, PERSISTED_BACKUP), { force: true })
  await rm(join(dataDir, 'auto.cnf'), { force: true })
}
