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
import { tmpdir } from 'os'
import { join } from 'path'
import { assert, assertEqual } from '../utils/assertions'
import { detectBackupFormat, restoreBackup } from '../../engines/libsql/restore'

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
        mkdirSync(dir, { recursive: true })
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

    it('puts everything back when the server will not start on it', async () => {
      const after = await runRestore(new Error('no start'))
      assertEqual(after.current, 'current', 'current data')
      assertEqual(after.kept, 'older copy', 'earlier safety copy')
      assertEqual(after.calls, 'stop start stop start', 'server calls')
      assertEqual(after.entries, 'data.db data.db.before-restore', 'leftovers')
    })
  })
})
