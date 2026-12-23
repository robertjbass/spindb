import { describe, it, before, after } from 'node:test'
import { mkdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  detectBackupFormat,
  parseConnectionString,
  restoreBackup,
} from '../../engines/redis/restore'
import {
  assertDumpRdbWillLoad,
  expectNewRdbFile,
  isAppendOnlyEnabled,
  isCompleteRdb,
} from '../../engines/redis/cli-common'
import { assert, assertEqual } from '../utils/assertions'

// Test fixtures
const RDB_MAGIC = Buffer.from([0x52, 0x45, 0x44, 0x49, 0x53]) // "REDIS"

let testDir: string

describe('Redis Restore', () => {
  before(async () => {
    testDir = join(tmpdir(), `spindb-redis-test-${Date.now()}`)
    await mkdir(testDir, { recursive: true })
  })

  after(async () => {
    try {
      await rm(testDir, { recursive: true, force: true })
    } catch {
      // Ignore errors (e.g., ENOENT if already cleaned up)
    }
  })

  describe('detectBackupFormat', () => {
    it('should detect valid RDB file by magic bytes', async () => {
      const filePath = join(testDir, 'valid.rdb')
      const content = Buffer.concat([RDB_MAGIC, Buffer.from('0009test-data')])
      await writeFile(filePath, content)

      const format = await detectBackupFormat(filePath)
      assertEqual(format.format, 'rdb', 'Format should be rdb')
      assert(
        format.description.includes('RDB snapshot'),
        'Description should mention RDB snapshot',
      )
    })

    it('should detect RDB file by extension as fallback', async () => {
      const filePath = join(testDir, 'extension.rdb')
      await writeFile(filePath, 'not-real-rdb-content')

      const format = await detectBackupFormat(filePath)
      assertEqual(format.format, 'rdb', 'Format should be rdb')
      assert(
        format.description.includes('extension'),
        'Description should mention detected by extension',
      )
    })

    it('should return unknown for non-RDB files', async () => {
      const filePath = join(testDir, 'invalid.txt')
      await writeFile(filePath, 'just some text content')

      const format = await detectBackupFormat(filePath)
      assertEqual(format.format, 'unknown', 'Format should be unknown')
    })

    it('should throw for non-existent file', async () => {
      let threw = false
      try {
        await detectBackupFormat('/nonexistent/path/file.rdb')
      } catch (error) {
        threw = true
        assert(
          (error as Error).message.includes('not found'),
          'Error should mention file not found',
        )
      }
      assert(threw, 'Should throw for non-existent file')
    })
  })

  describe('parseConnectionString', () => {
    it('should parse simple Redis URL', () => {
      const result = parseConnectionString('redis://127.0.0.1:6379/0')
      assertEqual(result.host, '127.0.0.1', 'Host should be 127.0.0.1')
      assertEqual(result.port, 6379, 'Port should be 6379')
      assertEqual(result.database, '0', 'Database should be 0')
      assertEqual(result.password, undefined, 'Password should be undefined')
    })

    it('should parse Redis URL with password', () => {
      const result = parseConnectionString(
        'redis://:mypassword@127.0.0.1:6379/0',
      )
      assertEqual(result.host, '127.0.0.1', 'Host should be 127.0.0.1')
      assertEqual(result.port, 6379, 'Port should be 6379')
      assertEqual(result.database, '0', 'Database should be 0')
      assertEqual(
        result.password,
        'mypassword',
        'Password should be mypassword',
      )
    })

    it('should parse Redis URL with username and password', () => {
      const result = parseConnectionString(
        'redis://user:mypassword@127.0.0.1:6379/0',
      )
      assertEqual(result.host, '127.0.0.1', 'Host should be 127.0.0.1')
      assertEqual(
        result.password,
        'mypassword',
        'Password should be mypassword',
      )
    })

    it('should parse Redis URL with different database', () => {
      const result = parseConnectionString('redis://127.0.0.1:6379/5')
      assertEqual(result.database, '5', 'Database should be 5')
    })

    it('should use default port when not specified', () => {
      const result = parseConnectionString('redis://127.0.0.1/0')
      assertEqual(result.port, 6379, 'Port should default to 6379')
    })

    it('should use default database when not specified', () => {
      const result = parseConnectionString('redis://127.0.0.1:6379')
      assertEqual(result.database, '0', 'Database should default to 0')
    })

    it('should use default host when not specified', () => {
      const result = parseConnectionString('redis:///0')
      assertEqual(result.host, '127.0.0.1', 'Host should default to 127.0.0.1')
    })

    it('should handle rediss:// protocol (TLS)', () => {
      const result = parseConnectionString('rediss://127.0.0.1:6379/0')
      assertEqual(result.host, '127.0.0.1', 'Host should be 127.0.0.1')
      assertEqual(result.port, 6379, 'Port should be 6379')
    })

    it('should throw for invalid database number', () => {
      let threw = false
      try {
        parseConnectionString('redis://127.0.0.1:6379/16')
      } catch (error) {
        threw = true
        assert(
          (error as Error).message.includes('0-15'),
          'Error should mention valid range 0-15',
        )
      }
      assert(threw, 'Should throw for database > 15')
    })

    it('should throw for negative database number', () => {
      let threw = false
      try {
        parseConnectionString('redis://127.0.0.1:6379/-1')
      } catch (error) {
        threw = true
        assert(
          (error as Error).message.includes('0-15'),
          'Error should mention valid range 0-15',
        )
      }
      assert(threw, 'Should throw for negative database')
    })

    it('should throw for non-redis protocol', () => {
      let threw = false
      try {
        parseConnectionString('postgresql://127.0.0.1:5432/mydb')
      } catch (error) {
        threw = true
        assert(
          (error as Error).message.includes('unsupported protocol'),
          'Error should mention unsupported protocol',
        )
      }
      assert(threw, 'Should throw for non-redis protocol')
    })

    it('should throw for invalid URL', () => {
      let threw = false
      try {
        parseConnectionString('not-a-url')
      } catch (error) {
        threw = true
        assert(
          (error as Error).message.includes('Invalid Redis connection string'),
          'Error should mention invalid connection string',
        )
      }
      assert(threw, 'Should throw for invalid URL')
    })

    it('should throw for empty string', () => {
      let threw = false
      try {
        parseConnectionString('')
      } catch {
        threw = true
      }
      assert(threw, 'Should throw for empty string')
    })

    it('should mask credentials in error messages', () => {
      let errorMessage = ''
      try {
        // Use invalid format that will fail parsing
        parseConnectionString('redis://user:secretpass@:invalid')
      } catch (error) {
        errorMessage = (error as Error).message
      }
      assert(
        !errorMessage.includes('secretpass'),
        'Error should not contain plain password',
      )
    })
  })

  describe('isAppendOnlyEnabled', () => {
    it('reads the last appendonly directive', () => {
      assertEqual(isAppendOnlyEnabled('appendonly yes\n'), true, 'enabled')
      assertEqual(
        isAppendOnlyEnabled('appendonly yes\nAppendOnly "no"\n'),
        false,
        'last one wins',
      )
      assertEqual(
        isAppendOnlyEnabled('# appendonly yes\nappendonlydir yes\n'),
        false,
        'comments and other directives are ignored',
      )
    })
  })

  describe('isCompleteRdb', () => {
    it('refuses a snapshot that was cut off', async () => {
      const whole = Buffer.concat([
        Buffer.from('REDIS0012'),
        Buffer.from([0xfe, 0x00, 0x00, 0x01, 0x61, 0x01, 0x62]),
        Buffer.from([0xff]),
        Buffer.alloc(8, 1),
      ])
      const wholePath = join(testDir, 'whole.rdb')
      const cutPath = join(testDir, 'cut.rdb')
      await writeFile(wholePath, whole)
      await writeFile(cutPath, whole.subarray(0, whole.length - 3))
      assertEqual(await isCompleteRdb(wholePath), true, 'whole file')
      assertEqual(await isCompleteRdb(cutPath), false, 'cut-off file')
    })
  })

  describe('restoreBackup with an RDB snapshot', () => {
    it('keeps the data it replaces, also when restoring that copy', async () => {
      const rdb = (byte: number) =>
        Buffer.concat([
          Buffer.from('REDIS0012'),
          Buffer.alloc(8, byte),
          Buffer.from([0xff]),
          Buffer.alloc(8, 1),
        ])
      const dataDir = join(testDir, 'data')
      await mkdir(dataDir)
      const dump = join(dataDir, 'dump.rdb')
      const safety = `${dump}.before-restore`
      const backup = join(testDir, 'backup.rdb')
      await writeFile(dump, rdb(2))
      await writeFile(backup, rdb(3))
      const options = { containerName: 'spindb-unit-no-such', dataDir }

      const result = await restoreBackup(backup, options)
      assertEqual(result.previousDataPath, safety, 'Path is reported')
      assert(rdb(3).equals(await readFile(dump)), 'Backup is in place')
      assert(rdb(2).equals(await readFile(safety)), 'Old bytes are kept')

      await restoreBackup(safety, options)
      assert(rdb(2).equals(await readFile(dump)), 'Old data is back')
      assert(rdb(3).equals(await readFile(safety)), 'Replaced data is kept')
    })
  })

  describe('assertDumpRdbWillLoad', () => {
    // Redis and Valkey share this check; only the config file name differs.
    async function check(configPath: string): Promise<string> {
      try {
        await assertDumpRdbWillLoad({
          containerName: 'cache',
          configPath,
          engineLabel: 'Valkey',
        })
        return 'ok'
      } catch (error) {
        return (error as Error).message
      }
    }

    it('refuses a config that loads another RDB file', async () => {
      const configPath = join(testDir, 'valkey.conf')
      const cases: Array<[string, string]> = [
        ['dbfilename dump.rdb\n', 'ok'],
        ['port 6379\n# dbfilename other.rdb\n', 'ok'],
        ['dbfilename other.rdb\nDBFILENAME "dump.rdb"\n', 'ok'],
        ['dbfilename dump.rdb\ndbfilename other.rdb\n', 'other.rdb'],
        ['dbfilename "my data.rdb"\r\n', 'my data.rdb'],
      ]
      for (const [config, expected] of cases) {
        await writeFile(configPath, config)
        const outcome = await check(configPath)
        assert(outcome.includes(expected), `${config}: ${outcome}`)
      }
    })

    it('fails on an unreadable config but accepts a missing one', async () => {
      assertEqual(await check(join(testDir, 'missing.conf')), 'ok', 'missing')
      // A directory cannot be read as a file on any platform, also as root.
      const unreadable = join(testDir, 'unreadable.conf')
      await mkdir(unreadable)
      const outcome = await check(unreadable)
      assert(outcome.includes('Could not read'), outcome)
    })
  })

  // Backup side of the same rule: only a file the engine really uses counts.
  describe('expectNewRdbFile', () => {
    async function passes(check: () => Promise<void>): Promise<boolean> {
      try {
        await check()
        return true
      } catch {
        return false
      }
    }

    it('accepts dump.rdb only when the save rewrote it', async () => {
      const dump = join(testDir, 'backup-dump.rdb')
      const missing = await expectNewRdbFile(dump, 'Redis')
      assertEqual(await passes(missing), false, 'never written')

      await writeFile(dump, 'same size')
      assertEqual(await passes(missing), true, 'first save')

      const stale = await expectNewRdbFile(dump, 'Redis')
      assertEqual(await passes(stale), false, 'old file left in place')

      // What BGSAVE does: write a temporary file, then rename it over.
      await writeFile(`${dump}.tmp`, 'size same')
      await rename(`${dump}.tmp`, dump)
      assertEqual(await passes(stale), true, 'rewritten by the save')
    })
  })
})
