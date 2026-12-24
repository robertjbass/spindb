import { it } from 'node:test'
import assert from 'node:assert/strict'
import { defaultBackupFilename } from '../../core/backup-filename'
import { Engine } from '../../types'

it('never puts the path of a file-based database in the default name', () => {
  const name = (engine: Engine, database: string) =>
    defaultBackupFilename({
      ...{ containerName: 'mydb', engine, database },
      timestamp: '2026-12-24T164109',
    })
  assert.equal(
    name(Engine.SQLite, '/home/me/app.sqlite'),
    'mydb-backup-2026-12-24T164109',
  )
  assert.equal(
    name(Engine.DuckDB, 'C:\\data\\app.duckdb'),
    'mydb-backup-2026-12-24T164109',
  )
  assert.equal(
    name(Engine.PostgreSQL, 'shop'),
    'mydb-shop-backup-2026-12-24T164109',
  )
})
