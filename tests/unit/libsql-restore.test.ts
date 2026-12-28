/**
 * libSQL restore module unit tests
 */

import { rejects } from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { assert, assertEqual } from '../utils/assertions'
import {
  detectBackupFormat,
  recoverInterruptedRestore,
  restoreBackup,
} from '../../engines/libsql/restore'
import { classifyRestoreOutcome } from '../../core/restore-outcome'

describe('libSQL Restore Module', () => {
  describe('detectBackupFormat', () => {
    it('should detect .sql file as sql format', () => {
      const format = detectBackupFormat('/path/to/backup.sql')
      assertEqual(format.format, 'sql', 'Should detect as sql')
      assert(
        format.description.includes('SQL'),
        'Description should mention SQL',
      )
    })

    it('should detect .db file as binary format', () => {
      const format = detectBackupFormat('/path/to/backup.db')
      assertEqual(format.format, 'binary', 'Should detect as binary')
      assert(
        format.description.includes('Binary'),
        'Description should mention Binary',
      )
    })

    it('should default to binary for unknown extensions', () => {
      const format = detectBackupFormat('/path/to/backup.bak')
      assertEqual(format.format, 'binary', 'Should default to binary')
      assert(
        format.description.includes('assumed'),
        'Description should mention assumed',
      )
    })

    it('should default to binary for files with no extension', () => {
      const format = detectBackupFormat('/path/to/backup')
      assertEqual(format.format, 'binary', 'Should default to binary')
    })

    it('should include restore command in result', () => {
      const format = detectBackupFormat('/path/to/backup.sql')
      assert(
        format.restoreCommand !== undefined,
        'Should include restore command',
      )
      assert(
        format.restoreCommand!.includes('spindb restore'),
        'Restore command should include spindb restore',
      )
    })

    it('should include file path in restore command', () => {
      const filePath = '/path/to/backup.db'
      const format = detectBackupFormat(filePath)
      assert(
        format.restoreCommand!.includes(filePath),
        'Restore command should include file path',
      )
    })
  })

  describe('restoring a SQL dump', () => {
    // Stands in for sqld: refuses what `refuse` returns an error for.
    async function restoreSql(
      dump: string,
      refuse: (sql: string) => string | undefined,
    ) {
      const root = mkdtempSync(join(tmpdir(), 'spindb-libsql-sql-'))
      const file = join(root, 'dump.sql')
      writeFileSync(file, dump)
      const server = createServer((request, response) => {
        let body = ''
        request.on('data', (chunk) => (body += chunk))
        request.on('end', () => {
          const message = refuse(JSON.parse(body).requests[0].stmt.sql)
          const result = message
            ? { type: 'error', error: { message } }
            : { type: 'ok' }
          response.end(JSON.stringify({ baton: null, results: [result] }))
        })
      })
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      try {
        return await restoreBackup(file, {
          containerName: 'spindb-test-no-such-container',
          dataDir: root,
          port: (server.address() as AddressInfo).port,
          server: {
            resolveSqld: async () => 'unused',
            isRunning: async () => true,
            stop: async () => {},
            start: async () => {},
          },
        })
      } finally {
        server.close()
        rmSync(root, { recursive: true, force: true })
      }
    }

    it('reports a failed statement, without its values', async () => {
      const outcome = classifyRestoreOutcome(
        await restoreSql(
          `PRAGMA journal_mode=WAL;
           CREATE TABLE FATAL_LOG (v TEXT);
           INSERT INTO FATAL_LOG VALUES ('private value');
           INSERT INTO t VALUES ('kept');
           CREATE UNIQUE INDEX by_v ON FATAL_LOG (v);
           INSERT INTO sqlite_stat1 VALUES ('t', NULL, '1');`,
          (sql) => {
            if (sql.startsWith('PRAGMA')) return `unsupported statement: ${sql}`
            if (sql.includes('INDEX')) return 'SQLite error: out of memory'
            if (sql.includes('private')) return 'UNIQUE constraint failed: v'
            if (sql.includes('stat1')) return 'no such table: sqlite_stat1'
            return undefined
          },
        ),
      )
      assertEqual(outcome.failed, false, 'not a total failure')
      assertEqual(outcome.status, 'completed_with_errors', 'status')
      assertEqual(
        outcome.diagnostics.restoreErrors.join('\n'),
        'Statement 3 (INSERT INTO FATAL_LOG): libSQL query error: UNIQUE constraint failed: v\n' +
          'Statement 5 (CREATE UNIQUE INDEX by_v ON FATAL_LOG): libSQL query error: SQLite error: out of memory',
        'what failed',
      )
    })

    it('fails when not one statement worked', async () => {
      await rejects(
        restoreSql('PRAGMA user_version=1; CREATE TABLE t (v);', (sql) =>
          sql.startsWith('PRAGMA') ? undefined : 'database is locked',
        ),
        /Nothing was restored: all 1 statement\(s\) failed.*database is locked/,
      )
    })
  })

  describe('replacing the data directory', () => {
    // Folder backups need no sqld, so the swap can be tested on its own.
    async function runRestore(startError?: Error) {
      const root = mkdtempSync(join(tmpdir(), 'spindb-libsql-swap-'))
      const dataDir = join(root, 'data')
      const backup = join(root, 'backup')
      for (const [dir, content] of [
        [join(dataDir, 'data.db'), 'current'],
        [join(dataDir, 'data.db.before-restore'), 'older copy'],
        [backup, 'backup'],
      ]) {
        mkdirSync(join(dir, 'dbs', 'default'), { recursive: true })
        writeFileSync(join(dir, 'dbs', 'default', 'data'), 'SQLite format 3\0')
        writeFileSync(join(dir, 'content'), content)
      }
      const calls: string[] = []
      const restore = restoreBackup(backup, {
        containerName: 'unused',
        dataDir,
        server: {
          resolveSqld: async () => 'unused',
          isRunning: async () => true,
          stop: async () => void calls.push('stop'),
          start: async () => {
            calls.push('start')
            if (startError && calls.filter((c) => c === 'start').length === 1) {
              throw startError
            }
          },
        },
      })
      try {
        if (startError) await rejects(restore, startError)
        else await restore
        const read = (name: string) =>
          readFileSync(join(dataDir, name, 'content'), 'utf8')
        return {
          calls: calls.join(' '),
          entries: readdirSync(dataDir).sort().join(' '),
          current: read('data.db'),
          kept: read('data.db.before-restore'),
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }

    it('keeps the replaced data and restarts the server', async () => {
      const after = await runRestore()
      assertEqual(after.current, 'backup', 'new data')
      assertEqual(after.kept, 'current', 'replaced data')
      assertEqual(after.calls, 'stop start', 'server calls')
      assertEqual(after.entries, 'data.db data.db.before-restore', 'leftovers')
    })

    it('refuses a folder that is not a backup', async () => {
      const root = mkdtempSync(join(tmpdir(), 'spindb-libsql-swap-'))
      try {
        const unused = async () => assert(false, 'the server must not be used')
        await rejects(
          restoreBackup(root, {
            containerName: 'unused',
            dataDir: join(root, 'data'),
            server: {
              resolveSqld: async () => 'unused',
              isRunning: async () => true,
              stop: unused,
              start: unused,
            },
          }),
          /not a libSQL backup/,
        )
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('puts the data back after a restore that was cut off', async () => {
      const dataDir = mkdtempSync(join(tmpdir(), 'spindb-libsql-swap-'))
      try {
        const kept = join(dataDir, 'data.db.before-restore')
        mkdirSync(kept)
        await recoverInterruptedRestore(dataDir)
        assertEqual(readdirSync(dataDir).join(' '), 'data.db', 'put back')
        // After a finished restore both exist, and neither may move.
        mkdirSync(kept)
        await recoverInterruptedRestore(dataDir)
        assertEqual(readdirSync(dataDir).length, 2, 'left alone')
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })

    it('puts everything back when the server will not start on it', async () => {
      const after = await runRestore(new Error('no start'))
      assertEqual(after.current, 'current', 'current data')
      assertEqual(after.kept, 'older copy', 'earlier safety copy')
      assertEqual(after.calls, 'stop start stop start', 'server calls')
      assertEqual(after.entries, 'data.db data.db.before-restore', 'leftovers')
    })
  })
})
