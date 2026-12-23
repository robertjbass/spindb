/**
 * Deleting the original of a moved file-based database. Copies run the real
 * sqlite3 and duckdb binaries, so they are covered by
 * tests/integration/{sqlite,duckdb}.test.ts.
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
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
