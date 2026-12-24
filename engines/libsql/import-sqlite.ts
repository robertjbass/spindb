/**
 * Turn an ordinary SQLite file into a data directory sqld can serve, and prove
 * it on a throwaway sqld before anything touches the real database.
 */

import { execFile, spawn } from 'child_process'
import { generateKeyPairSync } from 'crypto'
import { closeSync, openSync } from 'fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from 'fs/promises'
import { createServer, type AddressInfo } from 'net'
import { devNull } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import { copyDatabaseFile } from '../../core/file-database'
import { Engine } from '../../types'
import { libsqlApiRequest, libsqlQuery } from './api-client'
import { createJwt } from './jwt'
import { buildSqldArgs } from './sqld-args'

const execFileAsync = promisify(execFile)

const SQLITE_MAGIC = 'SQLite format 3\0'
// sqld aborts on the first committed write to a database with any other page
// size (measured on 0.24.32 with 1024, 8192 and 65536).
const SQLD_PAGE_SIZE = 4096
const SQLD_READY_TIMEOUT_MS = 60_000
const SQLD_STOP_TIMEOUT_MS = 10_000
const QUERY_TIMEOUT_MS = 10 * 60_000

/** Holds the vector indexes of a remote copy, which only libSQL can create. */
export const VECTOR_INDEX_TABLE = '_spindb_vector_indexes'

export async function isSqliteFile(filePath: string): Promise<boolean> {
  const file = await open(filePath, 'r')
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(16), 0, 16, 0)
    return bytesRead === 16 && buffer.toString('latin1') === SQLITE_MAGIC
  } finally {
    await file.close()
  }
}

async function runSqlite(options: {
  sqlite3: string
  file: string
  args: string[]
  cwd: string
}): Promise<string> {
  const { sqlite3, file, args, cwd } = options
  // The empty init file keeps a user's ~/.sqliterc out of it.
  const { stdout } = await execFileAsync(
    sqlite3,
    ['-init', devNull, '-bail', file, ...args],
    { cwd, maxBuffer: 64 * 1024 * 1024 },
  )
  return stdout.trim()
}

type Contents = {
  objects: string
  tables: Array<{ name: string; rows: string }>
}

const OBJECT_COUNT_SQL =
  "SELECT count(*) FROM sqlite_master WHERE name NOT LIKE 'sqlite~_%' ESCAPE '~'"
const TABLE_NAMES_SQL =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY name"

function countSql(table: string): string {
  return `SELECT count(*) FROM "${table.replaceAll('"', '""')}"`
}

/** What the file holds, read with plain SQLite, to compare with sqld's view. */
async function readContents(options: {
  sqlite3: string
  file: string
  cwd: string
}): Promise<Contents> {
  const objects = await runSqlite({ ...options, args: [OBJECT_COUNT_SQL] })
  const json = await runSqlite({
    ...options,
    args: ['.mode json', TABLE_NAMES_SQL],
  })
  const names = json
    ? (JSON.parse(json) as Array<{ name: string }>).map(({ name }) => name)
    : []
  if (names.length === 0) return { objects, tables: [] }

  await writeFile(
    join(options.cwd, 'counts.sql'),
    names.map((name) => `${countSql(name)};\n`).join(''),
  )
  const counts = await runSqlite({ ...options, args: ['.read counts.sql'] })
  const rows = counts.split('\n')
  return {
    objects,
    tables: names.map((name, index) => ({ name, rows: rows[index] })),
  }
}

/** Take the vector indexes that a remote copy left for libSQL out of the file. */
async function takeVectorIndexes(options: {
  sqlite3: string
  file: string
  cwd: string
}): Promise<string[]> {
  const found = await runSqlite({
    ...options,
    args: [
      `SELECT count(*) FROM sqlite_master WHERE name = '${VECTOR_INDEX_TABLE}'`,
    ],
  })
  if (found === '0') return []
  const json = await runSqlite({
    ...options,
    args: ['.mode json', `SELECT sql FROM ${VECTOR_INDEX_TABLE}`],
  })
  await runSqlite({ ...options, args: [`DROP TABLE ${VECTOR_INDEX_TABLE}`] })
  const indexes = json ? (JSON.parse(json) as Array<{ sql: string }>) : []
  return indexes
    .map(({ sql }) => sql)
    .filter((sql) => /^CREATE\s+INDEX\b/i.test(sql))
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/**
 * Serve `dbPath` with a private sqld (loopback, random port, one-off key) and
 * check that it holds `expected` and accepts writes. Then create the vector
 * indexes, which plain SQLite cannot.
 */
async function verifyWithSqld(options: {
  sqld: string
  dbPath: string
  workDir: string
  expected: Contents
  vectorIndexes: string[]
}): Promise<void> {
  const { sqld, dbPath, workDir, expected, vectorIndexes } = options
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const jwtKeyPath = join(workDir, 'verify-key.pem')
  await writeFile(
    jwtKeyPath,
    publicKey.export({ type: 'spki', format: 'pem' }) as string,
    { mode: 0o600 },
  )
  const authToken = createJwt(privateKey, 24 * 60 * 60)
  const port = await freePort()
  const logPath = join(workDir, 'verify.log')

  const logFd = openSync(logPath, 'a')
  const child = spawn(
    sqld,
    buildSqldArgs({ bindAddress: '127.0.0.1', port, dbPath, jwtKeyPath }),
    { cwd: workDir, stdio: ['ignore', 'ignore', logFd] },
  )
  closeSync(logFd)
  let exited = false
  const exit = new Promise<void>((resolve) => {
    const done = () => {
      exited = true
      resolve()
    }
    child.once('exit', done)
    child.once('error', done)
  })
  const killNow = () => child.kill('SIGKILL')
  process.once('exit', killNow)

  async function query(sql: string): Promise<string | undefined> {
    const { rows } = await libsqlQuery(port, sql, {
      authToken,
      timeoutMs: QUERY_TIMEOUT_MS,
    })
    const cell = rows[0]?.[0]
    return cell && 'value' in cell ? String(cell.value) : undefined
  }

  try {
    const deadline = Date.now() + SQLD_READY_TIMEOUT_MS
    let ready = false
    while (!ready && !exited && Date.now() < deadline) {
      try {
        ready =
          (await libsqlApiRequest(port, 'GET', '/health', 2000)).status === 200
      } catch {
        // Not listening yet.
      }
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (!ready) throw new Error('the server did not start')

    const objects = await query(OBJECT_COUNT_SQL)
    if (objects !== expected.objects) {
      throw new Error(
        `it has ${objects} tables, indexes, views and triggers instead of ${expected.objects}`,
      )
    }
    for (const { name, rows } of expected.tables) {
      const actual = await query(countSql(name))
      if (actual !== rows) {
        throw new Error(`table "${name}" has ${actual} rows instead of ${rows}`)
      }
    }

    // sqld can serve reads from a file it aborts on when a write commits, so a
    // rolled-back write proves nothing. Creating and dropping an empty table
    // commits twice and leaves the contents as they were.
    const probe = `"_spindb_write_check_${process.pid}_${Date.now()}"`
    await query(`CREATE TABLE ${probe} (a)`)
    await query(`DROP TABLE ${probe}`)
    for (const sql of vectorIndexes) await query(sql)
    await query('SELECT 1')
  } catch (error) {
    const log = await readFile(logPath, 'utf8').catch(() => '')
    throw new Error(
      `libSQL could not serve this database: ${(error as Error).message}. ` +
        'Nothing was changed.' +
        (exited && log ? `\nServer log: ${log.slice(-500).trim()}` : ''),
      { cause: error },
    )
  } finally {
    child.kill('SIGTERM')
    const timer = setTimeout(killNow, SQLD_STOP_TIMEOUT_MS)
    await exit
    clearTimeout(timer)
    process.off('exit', killNow)
  }
}

/** Build `<workDir>/data.db` from a SQLite file. The source is only read. */
export async function stageSqliteFile(options: {
  source: string
  workDir: string
  sqlite3: string
  sqld: string
}): Promise<string> {
  const { source, workDir, sqlite3, sqld } = options
  const copy = join(workDir, 'source.sqlite')
  // Includes rows an app has not checkpointed yet, and may run while it writes.
  await copyDatabaseFile({
    engine: Engine.SQLite,
    binary: sqlite3,
    source,
    target: copy,
  })
  await chmod(copy, 0o600)

  const integrity = await runSqlite({
    sqlite3,
    file: copy,
    cwd: workDir,
    args: ['PRAGMA integrity_check;'],
  })
  if (integrity !== 'ok') {
    throw new Error(
      `"${source}" is damaged, so it was not restored. SQLite reports:\n${integrity.slice(0, 500)}`,
    )
  }

  const pageSize = await runSqlite({
    sqlite3,
    file: copy,
    cwd: workDir,
    args: ['PRAGMA page_size;'],
  })
  let ready = copy
  if (pageSize !== String(SQLD_PAGE_SIZE)) {
    // VACUUM INTO, not VACUUM: only the former keeps the row ids of tables
    // without an INTEGER PRIMARY KEY.
    ready = join(workDir, 'rebuilt.sqlite')
    await runSqlite({
      sqlite3,
      file: copy,
      cwd: workDir,
      args: [
        `PRAGMA page_size = ${SQLD_PAGE_SIZE}; VACUUM INTO 'rebuilt.sqlite';`,
      ],
    })
    await rm(copy)
  }
  // One self-contained file, with no log of its own beside it.
  await runSqlite({
    sqlite3,
    file: ready,
    cwd: workDir,
    args: ['PRAGMA journal_mode = DELETE;'],
  })
  const file = { sqlite3, file: ready, cwd: workDir }
  const vectorIndexes = await takeVectorIndexes(file)
  const expected = await readContents(file)

  // sqld builds its replication log from the database file when there is none,
  // so the directory has to be fresh: an old log would not match the new file.
  const dbPath = join(workDir, 'data.db')
  await mkdir(join(dbPath, 'dbs', 'default'), { recursive: true })
  await rename(ready, join(dbPath, 'dbs', 'default', 'data'))
  await verifyWithSqld({ sqld, dbPath, workDir, expected, vectorIndexes })
  return dbPath
}

export async function makeStagingDir(dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true })
  // Inside the data directory, so the final rename stays on one filesystem.
  return mkdtemp(join(dataDir, '.restore-'))
}
