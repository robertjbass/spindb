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
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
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

// InnoDB's page format, from its fil0types.h, fsp0fsp.h and page0types.h.
const PAGE_TYPE = 24
const PAGE_TYPE_INDEX = 17855
const SPACE_FLAGS = 54
const ENCRYPTED = 1 << 13
const EXTENT_LIST = 150
const RECORD_FORMAT = 42
const PAGE_LEVEL = 64
const INDEX_ID = 66
const INFIMUM = 99
const SUPREMUM = 112
const OWN_NAME = 'mysql.ibd'

/**
 * The tablespace files that MySQL's data dictionary (`mysql.ibd`) lists, or
 * null when it cannot be read this way: it is encrypted, or not in the format
 * of MySQL 8.0 to 9.x.
 *
 * They come from the unique index on `tablespace_files (file_name, id)`. Its
 * pages are read record by record along the chain that InnoDB follows, so what
 * a dropped table leaves in free space or on a freed page is never seen.
 */
export function dictionaryFileNames(dictionary: Buffer): string[] | null {
  if (dictionary.length < SPACE_FLAGS + 4) return null
  const flags = dictionary.readUInt32BE(SPACE_FLAGS)
  const sizeCode = (flags >> 6) & 0xf
  const pageSize = sizeCode === 0 ? 16384 : 512 << sizeCode
  if (flags & ENCRYPTED || pageSize < 4096 || pageSize > 65536) return null
  const extentPages = Math.max(64, (1024 * 1024) / pageSize)
  const extentBytes = 24 + extentPages / 4

  // Two bits for every page, kept in the first page of each `pageSize` pages.
  const isFree = (page: number): boolean => {
    const inGroup = page % pageSize
    const bit = (inGroup % extentPages) * 2
    const extent =
      (page - inGroup) * pageSize +
      EXTENT_LIST +
      Math.floor(inGroup / extentPages) * extentBytes
    return (dictionary[extent + 24 + (bit >> 3)] & (1 << (bit & 7))) !== 0
  }

  const indexes = new Map<string, string[]>()
  const pages = Math.floor(dictionary.length / pageSize)
  for (let number = 0; number < pages; number++) {
    const start = number * pageSize
    const page = dictionary.subarray(start, start + pageSize)
    if (
      page.readUInt16BE(PAGE_TYPE) !== PAGE_TYPE_INDEX ||
      page.readUInt16BE(PAGE_LEVEL) !== 0 ||
      (page.readUInt16BE(RECORD_FORMAT) & 0x8000) === 0 ||
      isFree(number)
    ) {
      continue
    }
    const index = page.toString('hex', INDEX_ID, INDEX_ID + 8)
    const names = indexes.get(index) ?? []
    indexes.set(index, names)

    // Every record holds the distance to the next one, modulo 64 KiB. The
    // chain ends at the supremum; the page's record count bounds a damaged one.
    let at = INFIMUM
    let left = page.readUInt16BE(RECORD_FORMAT) & 0x7fff
    for (;;) {
      at = (at + page.readUInt16BE(at - 2)) % 65536
      if (at === SUPREMUM) break
      if (at < SUPREMUM || at >= pageSize || --left < 0) return null
      if (page[at - 5] & 0x20) continue // deleted
      const low = page[at - 6]
      const length = low < 128 ? low : ((low & 0x3f) << 8) | page[at - 7]
      names.push(page.toString('utf8', at, Math.min(at + length, pageSize)))
    }
  }
  return [...indexes.values()].find((names) => names.includes(OWN_NAME)) ?? null
}

const LOG_BLOCK = 512
const LOG_FILE_HEADER = 4 * LOG_BLOCK
const LOG_BLOCK_START = 12

/**
 * The redo log in the order it is written: `#innodb_redo/#ib_redoN` from
 * 8.0.30 on, `ib_logfileN` (a ring) before.
 */
async function redoLogFiles(dataDir: string): Promise<string[]> {
  for (const [folder, pattern] of [
    [join(dataDir, '#innodb_redo'), /^#ib_redo\d+$/],
    [dataDir, /^ib_logfile\d+$/],
  ] as const) {
    const entries = await readdir(folder).catch((): string[] => [])
    const files = entries.filter((name) => pattern.test(name))
    const fileNumber = (name: string) => Number(/\d+$/.exec(name)?.[0])
    if (files.length > 0)
      return files
        .sort((a, b) => fileNumber(a) - fileNumber(b))
        .map((name) => join(folder, name))
  }
  return []
}

/**
 * Whether a stopped server shut down cleanly: nothing was logged after the
 * newest checkpoint. That is what InnoDB looks for to decide on a recovery.
 * False when it cannot be told.
 */
export async function wasShutDownCleanly(dataDir: string): Promise<boolean> {
  let checkpoint = 0n
  const blockEnds = new Map<number, number>()
  for (const path of await redoLogFiles(dataDir)) {
    const log = await readFile(path)
    if (log.length < LOG_FILE_HEADER) return false
    for (const block of [1, 3]) {
      const position = log.readBigUInt64BE(block * LOG_BLOCK + 8)
      if (position > checkpoint) checkpoint = position
    }
    for (
      let block = LOG_FILE_HEADER;
      block + LOG_BLOCK <= log.length;
      block += LOG_BLOCK
    ) {
      const number = log.readUInt32BE(block) & 0x3fffffff
      blockEnds.set(number, log.readUInt16BE(block + 4) & 0x7fff)
    }
  }
  if (checkpoint === 0n) return false
  // A block's number comes from its log position, and wraps at 2^30.
  const number = (offset: bigint) =>
    Number((checkpoint / 512n + offset) % (1n << 30n)) + 1
  const end = blockEnds.get(number(0n)) ?? LOG_BLOCK_START
  return (
    end <= Math.max(Number(checkpoint % 512n), LOG_BLOCK_START) &&
    !blockEnds.has(number(1n))
  )
}

/** The records in a redo log file, or null when it is encrypted or compressed. */
function redoLogRecords(log: Buffer): Buffer | null {
  // Each block has a 12-byte header and a 4-byte trailer around its content.
  const content: Buffer[] = []
  for (
    let block = LOG_FILE_HEADER;
    block + LOG_BLOCK <= log.length;
    block += LOG_BLOCK
  ) {
    if (log.readUInt16BE(block + 4) & 0x8000) return null
    content.push(log.subarray(block + LOG_BLOCK_START, block + LOG_BLOCK - 4))
  }
  return Buffer.concat(content)
}

/** More than one record that names a file takes. */
const LONGEST_NAME_RECORD = 8192

/**
 * The tablespace files that redo log records name. Creating a file logs a
 * two-byte length, the name and a zero byte.
 */
function redoLogFileNames(records: Buffer): string[] {
  const names = new Set<string>()
  for (
    let dot = records.indexOf('.ib');
    dot !== -1;
    dot = records.indexOf('.ib', dot + 1)
  ) {
    const end = dot + 4
    if (records[end] !== 0) continue
    for (let at = dot - 1; at >= 2 && dot - at < 4096; at--) {
      if (records.readUInt16BE(at - 2) === end - at + 1) {
        names.add(records.toString('utf8', at, end))
      }
    }
  }
  return [...names]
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
  const path = join(dataDir, 'mysql.ibd')
  let dictionary: Buffer
  try {
    dictionary = await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const names = dictionaryFileNames(dictionary)
  const isOutside = (name: string) => isExternalFile(name, dataDir)
  const external = names?.find(isOutside)
  if (external) return external

  const clean = await wasShutDownCleanly(dataDir)
  const stopOnce =
    'Start the database and stop it normally once, then try again.'
  if (!names) {
    throw new Error(
      `Cannot tell whether this database keeps files outside its data directory, which a copy would share with the original: ${path} is encrypted, damaged or in an unknown format. ${clean ? 'Nothing was copied.' : stopOnce}`,
    )
  }
  if (clean) return null

  // After a crash the newest tables can be in the redo log only, and the copy
  // would open their files when it recovers. The whole log is read: a
  // checkpoint can fall between a file's creation and its dictionary entry.
  const refuse = (reason: string) =>
    new Error(
      `This database did not shut down cleanly, and its redo log ${reason}. A copy could change the original's files. ${stopOnce}`,
    )
  const check = (...records: Buffer[]) => {
    const file = redoLogFileNames(Buffer.concat(records)).find(isOutside)
    if (file) throw refuse(`names ${file}, which is outside its data directory`)
  }
  // A record can start in one file and end in the next, or in the first again.
  let first: Buffer | undefined
  let end = Buffer.alloc(0)
  for (const log of await redoLogFiles(dataDir)) {
    const records = redoLogRecords(await readFile(log))
    if (!records)
      throw refuse('is encrypted or compressed, so its files are not known')
    check(end, records)
    first ??= Buffer.from(records.subarray(0, LONGEST_NAME_RECORD))
    end = Buffer.from(records.subarray(-LONGEST_NAME_RECORD))
  }
  if (first) check(end, first)
  return null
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
