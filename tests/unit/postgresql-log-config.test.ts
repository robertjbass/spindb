import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  applyPostgresLogDefaults,
  ensurePostgresLogDefaults,
  hasExplicitPostgresSetting,
} from '../../engines/postgresql/log-config'

const INITDB_CONF = [
  '#log_min_error_statement = error\t# values in order of decreasing detail:',
  '#log_checkpoints = on',
  'max_connections = 100',
  '',
].join('\n')

describe('PostgreSQL log defaults', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'spindb-pg-log-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("replaces initdb's commented lines in place", () => {
    const out = applyPostgresLogDefaults(INITDB_CONF)
    assert.equal(
      out,
      [
        'log_min_error_statement = panic',
        'log_checkpoints = off',
        'max_connections = 100',
        '',
      ].join('\n'),
    )
  })

  it('appends a key the file does not mention and is idempotent', () => {
    const once = applyPostgresLogDefaults('max_connections = 100\n')
    assert.match(once, /^log_min_error_statement = panic$/m)
    assert.match(once, /^log_checkpoints = off$/m)
    assert.equal(applyPostgresLogDefaults(once), once)
  })

  it('keeps a value set in postgresql.conf', () => {
    const out = applyPostgresLogDefaults('log_checkpoints = on\n')
    assert.match(out, /^log_checkpoints = on$/m)
    assert.doesNotMatch(out, /log_checkpoints = off/)
  })

  it('keeps a value set with ALTER SYSTEM', async () => {
    await writeFile(join(dir, 'postgresql.conf'), INITDB_CONF)
    await writeFile(
      join(dir, 'postgresql.auto.conf'),
      "log_min_error_statement = 'error'\n",
    )
    await ensurePostgresLogDefaults(dir)
    const conf = await readFile(join(dir, 'postgresql.conf'), 'utf8')
    assert.match(conf, /^#log_min_error_statement = error/m)
    assert.match(conf, /^log_checkpoints = off$/m)
    assert.equal(
      await hasExplicitPostgresSetting(dir, 'log_min_error_statement'),
      true,
    )
  })

  it('does nothing without a postgresql.conf', async () => {
    await ensurePostgresLogDefaults(dir)
    assert.equal(
      await hasExplicitPostgresSetting(dir, 'log_checkpoints'),
      false,
    )
  })
})
