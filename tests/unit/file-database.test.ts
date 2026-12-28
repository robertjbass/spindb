/**
 * Deleting the original of a moved file-based database. Copies run the real
 * sqlite3 and duckdb binaries, so they are covered by
 * tests/integration/{sqlite,duckdb}.test.ts.
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs'
import fsPromises from 'fs/promises'
import { syncBuiltinESMExports } from 'module'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  copyDatabaseFile,
  fileDatabaseState,
  removeMovedOriginal,
} from '../../core/file-database'
import { Engine } from '../../types'

describe('removeMovedOriginal', () => {
  let dir: string
  let filePath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'spindb-file-database-'))
    filePath = join(dir, 'app.db')
    writeFileSync(filePath, 'main')
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  for (const [engine, suffix] of [
    [Engine.SQLite, '-wal'],
    [Engine.DuckDB, '.wal'],
  ] as const) {
    it(`${engine}: deletes an untouched original and its log`, () => {
      writeFileSync(filePath + suffix, 'log')
      const state = fileDatabaseState(engine, filePath)
      assert.equal(removeMovedOriginal({ engine, filePath, state }), true)
      assert.ok(!existsSync(filePath) && !existsSync(filePath + suffix))
    })

    it(`${engine}: keeps an original whose log grew during the move`, () => {
      const state = fileDatabaseState(engine, filePath)
      writeFileSync(filePath + suffix, 'new rows')
      assert.equal(removeMovedOriginal({ engine, filePath, state }), false)
      assert.ok(existsSync(filePath) && existsSync(filePath + suffix))
    })
  }
})

describe('copyDatabaseFile', () => {
  const realRename = fsPromises.rename
  let dir: string

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'spindb-file-database-')))
  })

  afterEach(() => {
    fsPromises.rename = realRename
    syncBuiltinESMExports()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps the log and says where it is when it cannot be put back', async () => {
    const source = join(dir, 'new.db')
    const target = join(dir, 'app.db')
    writeFileSync(source, 'new')
    writeFileSync(target, 'old')
    writeFileSync(`${target}.wal`, 'recent writes')
    fsPromises.rename = async (from, to) => {
      if (from === `${target}.wal`) return realRename(from, to)
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
    }
    syncBuiltinESMExports()

    let message = ''
    await assert.rejects(
      // Without a log at the source, the binary is never run.
      copyDatabaseFile({ engine: Engine.DuckDB, binary: '', source, target }),
      (error: Error) => {
        message = error.message
        return true
      },
    )
    assert.equal(readFileSync(target, 'utf8'), 'old')
    const saved = /move "([^"]+)" to "([^"]+)"/.exec(message)
    assert.ok(saved, message)
    assert.equal(readFileSync(saved[1], 'utf8'), 'recent writes')
    assert.ok(saved[2].endsWith('app.db.wal'))
  })
})
