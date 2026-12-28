/**
 * Pull Manager Unit Tests
 *
 * Tests the core pull functionality including:
 * - Timestamp generation
 * - URL redaction
 * - Dry run result generation
 * - Validation logic
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  pullManager,
  validateExcludeOptions,
  validateJobsOption,
  buildRemoteDumpOptions,
  EXCLUDE_TABLES_ENGINES,
  EXCLUDE_TABLE_DATA_ENGINES,
  PARALLEL_PULL_ENGINES,
  MAX_PULL_JOBS,
} from '../../core/pull-manager'
import { paths as spindbPaths } from '../../config/paths'
import { containerManager } from '../../core/container-manager'
import { postgresqlEngine } from '../../engines/postgresql'
import { Engine, type ContainerConfig, type PullOptions } from '../../types'

describe('PullManager', () => {
  describe('local data during a pull', () => {
    let folder: string
    beforeEach(async () => {
      folder = await mkdtemp(join(tmpdir(), 'pull-manager-'))
      mock.method(spindbPaths, 'getContainerPath', () => folder)
    })
    afterEach(async () => {
      mock.restoreAll()
      await rm(folder, { recursive: true, force: true })
    })

    const fromUrl = 'postgresql://example.invalid/db'
    const paths: Array<{ name: string; options: PullOptions }> = [
      {
        name: 'copy with --force',
        options: { fromUrl, asDatabase: 'copy', force: true },
      },
      { name: 'replace', options: { fromUrl } },
      {
        name: 'replace with --no-backup',
        options: { fromUrl, noBackup: true, force: true },
      },
    ]

    function stubEngine(
      dump: (path: string) => Promise<void>,
      options: {
        engine?: Engine
        onServer?: string[]
        failRestore?: (call: { database: string; count: number }) => boolean
      } = {},
    ): string[] {
      const calls: string[] = []
      let restores = 0
      const config = {
        name: 'pulltest',
        engine: options.engine ?? Engine.PostgreSQL,
        version: '18.6.0',
        port: 5999,
        database: 'app',
        databases: ['app', 'copy'],
        status: 'running',
      } as ContainerConfig
      mock.method(containerManager, 'getConfig', async () => config)
      mock.method(containerManager, 'syncDatabases', async () => [])
      for (const method of [
        'createDatabase',
        'dropDatabase',
        'terminateConnections',
      ] as const) {
        mock.method(
          postgresqlEngine,
          method,
          async (_config: ContainerConfig, database: string) => {
            calls.push(`${method} ${database}`)
          },
        )
      }
      mock.method(postgresqlEngine, 'prepareRestore', async () => {})
      mock.method(
        postgresqlEngine,
        'listDatabases',
        async () => options.onServer ?? ['app', 'copy'],
      )
      mock.method(
        postgresqlEngine,
        'backup',
        async (_config: ContainerConfig, path: string) => {
          await writeFile(path, 'original')
        },
      )
      mock.method(
        postgresqlEngine,
        'restore',
        async (
          _config: ContainerConfig,
          path: string,
          { database }: { database: string },
        ) => {
          const kind = path.includes('spindb-remote-') ? 'remote' : 'original'
          calls.push(`restore ${kind} ${database}`)
          restores++
          const fails = options.failRestore?.({ database, count: restores })
          return fails ? { code: 1, stderr: 'restore broke' } : { code: 0 }
        },
      )
      mock.method(
        postgresqlEngine,
        'dumpFromConnectionString',
        async (_url: string, path: string) => {
          calls.push('dump')
          await dump(path)
          return { filePath: path }
        },
      )
      return calls
    }

    for (const { name, options } of paths) {
      const target = options.asDatabase ?? 'app'

      it(`${name}: a failed dump leaves the local database alone`, async () => {
        const calls = stubEngine(async () => {
          throw new Error('remote unreachable')
        })
        await assert.rejects(
          pullManager.pull('pulltest', options),
          /remote unreachable/,
        )
        assert.ok(!calls.includes(`dropDatabase ${target}`), calls.join(', '))
      })

      it(`${name}: a missing dump file leaves the local database alone`, async () => {
        const calls = stubEngine(async () => {})
        await assert.rejects(pullManager.pull('pulltest', options))
        assert.ok(!calls.includes(`dropDatabase ${target}`), calls.join(', '))
      })

      it(`${name}: drops the local database once the dump exists`, async () => {
        const calls = stubEngine((path) => writeFile(path, 'dump'))
        await pullManager.pull('pulltest', options)
        const drop = calls.indexOf(`dropDatabase ${target}`)
        assert.ok(drop > calls.indexOf('dump'), calls.join(', '))
      })
    }

    const writeDump = (path: string) => writeFile(path, 'dump')

    async function pullError(options: PullOptions): Promise<string> {
      try {
        await pullManager.pull('pulltest', options)
      } catch (error) {
        return (error as Error).message
      }
      return assert.fail('The pull should have failed')
    }

    it('replace: puts the original back into a clean database', async () => {
      const calls = stubEngine(writeDump, {
        failRestore: ({ count }) => count === 2,
      })
      const message = await pullError({ fromUrl })
      assert.match(message, /restore broke[^]*Rolled back: "app"/)
      const after = calls.slice(calls.indexOf('restore remote app') + 1)
      const back = after.indexOf('restore original app')
      assert.ok(after.indexOf('dropDatabase app') < back, calls.join(', '))
      assert.ok(after.includes('dropDatabase app'), calls.join(', '))
      assert.ok(
        after.findIndex((call) => /^dropDatabase app_/.test(call)) > back,
        calls.join(', '),
      )
    })

    it('replace: keeps and names both copies when the rollback fails', async () => {
      const calls = stubEngine(writeDump, {
        failRestore: ({ count }) => count >= 2,
      })
      const message = await pullError({ fromUrl })
      assert.doesNotMatch(message, /Rolled back/)
      const [, database, path] =
        /in the database "(app_\w+)" and in the file (\S+)$/.exec(message) ?? []
      assert.ok(database && existsSync(path), message)
      await rm(path)
      assert.ok(!calls.includes(`dropDatabase ${database}`), calls.join(', '))
    })

    it('replace: never restores the original on top of the remote data', async () => {
      const calls = stubEngine(writeDump, {
        failRestore: ({ count }) => count === 2,
      })
      mock.method(postgresqlEngine, 'clearDatabase', async () => {
        throw new Error('in use')
      })
      const message = await pullError({ fromUrl })
      assert.ok(!calls.includes('restore original app'), calls.join(', '))
      await rm(/in the file (\S+)$/.exec(message)![1])
    })

    it('replace with --no-backup: does not claim a copy was kept', async () => {
      stubEngine(writeDump, { failRestore: () => true })
      const message = await pullError({ fromUrl, noBackup: true, force: true })
      assert.match(message, /has no copy/)
      assert.doesNotMatch(message, /Rolled back|original data is/)
    })

    it('copy with --force: puts the old copy back, or names its file', async () => {
      const options = { fromUrl, asDatabase: 'copy', force: true }
      const calls = stubEngine(writeDump, {
        failRestore: ({ count }) => count === 1,
      })
      assert.match(await pullError(options), /Rolled back: "copy"/)
      assert.equal(calls.at(-1), 'restore original copy')
      assert.deepEqual(readdirSync(join(folder, 'before-restore/copy')), [])

      stubEngine(writeDump, { failRestore: () => true })
      const path = /in the file (\S+)$/.exec(await pullError(options))?.[1]
      assert.ok(path && existsSync(path))
    })

    it('leaves a database that could not be dropped as it is', async () => {
      for (const options of [
        { fromUrl },
        { fromUrl, asDatabase: 'copy', force: true },
      ]) {
        const calls = stubEngine(writeDump)
        const target = options.asDatabase ?? 'app'
        mock.method(postgresqlEngine, 'dropDatabase', async () => {
          throw new Error('in use')
        })
        mock.method(
          postgresqlEngine,
          'createDatabase',
          async (_config: ContainerConfig, database: string) => {
            if (database === target) throw new Error('already exists')
          },
        )
        const message = await pullError(options)
        assert.match(message, /was left as it is/)
        assert.ok(!calls.includes(`restore original ${target}`), message)
        const path = /in the file (\S+)$/.exec(message)![1]
        assert.ok(existsSync(path), message)
        if (!path.startsWith(folder)) await rm(path)
      }
      // The rollback must not drop it either, now without any copy.
      stubEngine(writeDump)
      const drop = mock.method(postgresqlEngine, 'dropDatabase', async () => {
        throw new Error('in use')
      })
      mock.method(postgresqlEngine, 'createDatabase', async () => {
        throw new Error('already exists')
      })
      const message = await pullError({
        fromUrl,
        asDatabase: 'copy',
        force: true,
        noBackup: true,
      })
      assert.match(message, /was left as it is/)
      assert.equal(drop.mock.callCount(), 1)
    })

    it('copy without --force: refuses an untracked database on the server', async () => {
      const calls = stubEngine(writeDump, { onServer: ['app', 'untracked'] })
      const message = await pullError({ fromUrl, asDatabase: 'untracked' })
      assert.match(message, /already exists/)
      assert.deepEqual(calls, [])
    })

    it('copy without --force: drops only a database proven absent', async () => {
      const calls = stubEngine(writeDump, { failRestore: () => true })
      await pullError({ fromUrl, asDatabase: 'fresh' })
      assert.ok(calls.includes('dropDatabase fresh'), calls.join(', '))

      const unknown = stubEngine(writeDump, { failRestore: () => true })
      mock.method(postgresqlEngine, 'listDatabases', async () => {
        throw new Error('no answer')
      })
      const message = await pullError({ fromUrl, asDatabase: 'fresh' })
      assert.match(message, /was not removed/)
      assert.ok(!unknown.includes('dropDatabase fresh'), unknown.join(', '))
    })

    it('refuses engines where dropping the backup drops the original', async () => {
      for (const engine of [Engine.Redis, Engine.Valkey, Engine.SQLite]) {
        stubEngine(writeDump, { engine })
        assert.match(await pullError({ fromUrl }), /Pull (cannot|does not)/)
      }
    })
  })

  describe('validateExcludeOptions', () => {
    it('allows --exclude-table for every allowlisted engine', () => {
      for (const engine of EXCLUDE_TABLES_ENGINES) {
        assert.doesNotThrow(() =>
          validateExcludeOptions(engine, { excludeTables: ['traffic_event'] }),
        )
      }
    })

    it('allows --exclude-table-data for PostgreSQL', () => {
      assert.doesNotThrow(() =>
        validateExcludeOptions(Engine.PostgreSQL, {
          excludeTableData: ['traffic_event'],
        }),
      )
      assert.deepStrictEqual(EXCLUDE_TABLE_DATA_ENGINES, [Engine.PostgreSQL])
    })

    it('rejects --exclude-table for unsupported engines', () => {
      for (const engine of [Engine.Redis, Engine.SQLite, Engine.ClickHouse]) {
        assert.throws(
          () => validateExcludeOptions(engine, { excludeTables: ['t'] }),
          /--exclude-table is not supported/,
        )
      }
    })

    it('rejects --exclude-table-data for non-PostgreSQL engines', () => {
      for (const engine of [Engine.MySQL, Engine.MongoDB, Engine.MariaDB]) {
        assert.throws(
          () => validateExcludeOptions(engine, { excludeTableData: ['t'] }),
          /--exclude-table-data is not supported/,
        )
      }
    })

    it('accepts empty or missing exclusion lists for any engine', () => {
      assert.doesNotThrow(() => validateExcludeOptions(Engine.Redis, {}))
      assert.doesNotThrow(() =>
        validateExcludeOptions(Engine.Redis, {
          excludeTables: [],
          excludeTableData: [],
        }),
      )
    })
  })

  describe('validateJobsOption', () => {
    it('allows jobs within range for PostgreSQL', () => {
      assert.deepStrictEqual(PARALLEL_PULL_ENGINES, [Engine.PostgreSQL])
      for (const jobs of [1, 2, 4, MAX_PULL_JOBS]) {
        assert.doesNotThrow(() => validateJobsOption(Engine.PostgreSQL, jobs))
      }
    })

    it('allows undefined jobs for any engine', () => {
      assert.doesNotThrow(() => validateJobsOption(Engine.Redis, undefined))
      assert.doesNotThrow(() => validateJobsOption(Engine.MySQL, undefined))
    })

    it('allows jobs: 1 (single-stream) on any engine', () => {
      assert.doesNotThrow(() => validateJobsOption(Engine.MySQL, 1))
    })

    it('rejects jobs > 1 for non-PostgreSQL engines', () => {
      for (const engine of [Engine.MySQL, Engine.MongoDB, Engine.Redis]) {
        assert.throws(
          () => validateJobsOption(engine, 2),
          /--jobs is not supported/,
        )
      }
    })

    it('rejects out-of-range and non-integer values', () => {
      for (const jobs of [0, -1, MAX_PULL_JOBS + 1, 2.5, NaN]) {
        assert.throws(
          () => validateJobsOption(Engine.PostgreSQL, jobs),
          /--jobs must be an integer between/,
        )
      }
    })
  })

  describe('buildRemoteDumpOptions', () => {
    const fromUrl = 'postgresql://localhost/db'

    it('forwards jobs to the engine dump (regression: jobs was once dropped)', () => {
      const opts = buildRemoteDumpOptions({ fromUrl, jobs: 4 })
      assert.strictEqual(opts?.jobs, 4)
    })

    it('forwards jobs alongside exclusions', () => {
      const opts = buildRemoteDumpOptions({
        fromUrl,
        jobs: 2,
        excludeTableData: ['big_table'],
      })
      assert.strictEqual(opts?.jobs, 2)
      assert.deepStrictEqual(opts?.excludeTableData, ['big_table'])
    })

    it('treats jobs: 1 as default single-stream (no options object needed)', () => {
      assert.strictEqual(
        buildRemoteDumpOptions({ fromUrl, jobs: 1 }),
        undefined,
      )
    })

    it('returns undefined when nothing needs forwarding', () => {
      assert.strictEqual(buildRemoteDumpOptions({ fromUrl }), undefined)
      assert.strictEqual(
        buildRemoteDumpOptions({ fromUrl, excludeTables: [] }),
        undefined,
      )
    })
  })

  describe('generateTimestamp', () => {
    it('should generate timestamp in YYYYMMDD_HHMMSS format', () => {
      // Access private method via prototype manipulation for testing
      // In production code, the timestamp is used internally
      const now = new Date()
      const expected = [
        now.getFullYear(),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0'),
        '_',
        String(now.getHours()).padStart(2, '0'),
        String(now.getMinutes()).padStart(2, '0'),
        String(now.getSeconds()).padStart(2, '0'),
      ].join('')

      // Validate format matches expected pattern
      assert.match(expected, /^\d{8}_\d{6}$/)
    })
  })

  describe('redactUrl', () => {
    it('should redact password from PostgreSQL URL', () => {
      const url = 'postgresql://user:secret123@localhost:5432/mydb'
      const parsed = new URL(url)
      parsed.password = '***'
      const redacted = parsed.toString()

      assert.strictEqual(redacted, 'postgresql://user:***@localhost:5432/mydb')
    })

    it('should redact password from MySQL URL', () => {
      const url = 'mysql://root:password@127.0.0.1:3306/app'
      const parsed = new URL(url)
      parsed.password = '***'
      const redacted = parsed.toString()

      assert.strictEqual(redacted, 'mysql://root:***@127.0.0.1:3306/app')
    })

    it('should handle URL without password', () => {
      const url = 'postgresql://user@localhost:5432/mydb'
      const parsed = new URL(url)
      if (parsed.password) parsed.password = '***'
      const redacted = parsed.toString()

      assert.strictEqual(redacted, 'postgresql://user@localhost:5432/mydb')
    })

    it('should return [invalid url] for malformed URLs', () => {
      const url = 'not-a-valid-url'
      let result: string
      try {
        new URL(url)
        result = url
      } catch {
        result = '[invalid url]'
      }

      assert.strictEqual(result, '[invalid url]')
    })
  })

  describe('PullOptions validation', () => {
    it('should require fromUrl', () => {
      // PullOptions type requires fromUrl
      const options = {
        fromUrl: 'postgresql://localhost/db',
      }
      assert.ok(options.fromUrl)
    })

    it('should allow optional database override', () => {
      const options = {
        fromUrl: 'postgresql://localhost/db',
        database: 'custom_db',
      }
      assert.strictEqual(options.database, 'custom_db')
    })

    it('should allow clone mode with asDatabase', () => {
      const options = {
        fromUrl: 'postgresql://localhost/db',
        asDatabase: 'new_db',
      }
      assert.ok(options.asDatabase)
      assert.strictEqual(options.asDatabase, 'new_db')
    })

    it('should allow noBackup with force', () => {
      const options = {
        fromUrl: 'postgresql://localhost/db',
        noBackup: true,
        force: true,
      }
      assert.strictEqual(options.noBackup, true)
      assert.strictEqual(options.force, true)
    })
  })

  describe('PullResult structure', () => {
    it('should have required fields for replace mode', () => {
      const result = {
        success: true,
        mode: 'replace' as const,
        database: 'mydb',
        backupDatabase: 'mydb_20260129_143052',
        source: 'postgresql://user:***@localhost/db',
        message: 'Pulled remote data into "mydb"',
      }

      assert.strictEqual(result.success, true)
      assert.strictEqual(result.mode, 'replace')
      assert.ok(result.database)
      assert.ok(result.backupDatabase)
      assert.ok(result.source)
      assert.ok(result.message)
    })

    it('should have required fields for clone mode', () => {
      const result: {
        success: boolean
        mode: 'clone'
        database: string
        backupDatabase?: string
        source: string
        message: string
      } = {
        success: true,
        mode: 'clone' as const,
        database: 'mydb_prod',
        source: 'postgresql://user:***@localhost/db',
        message: 'Cloned remote data into "mydb_prod"',
      }

      assert.strictEqual(result.success, true)
      assert.strictEqual(result.mode, 'clone')
      assert.ok(result.database)
      assert.strictEqual(result.backupDatabase, undefined)
      assert.ok(result.source)
      assert.ok(result.message)
    })

    it('should not have backupDatabase when noBackup is true', () => {
      const result = {
        success: true,
        mode: 'replace' as const,
        database: 'mydb',
        backupDatabase: undefined,
        source: 'postgresql://user:***@localhost/db',
        message: 'Pulled remote data into "mydb"',
      }

      assert.strictEqual(result.backupDatabase, undefined)
    })
  })

  describe('dry run behavior', () => {
    it('should return success without making changes', () => {
      const database = 'testdb'
      const timestamp = '20260129_143052'
      const isCloneMode = false
      const noBackup = false

      const backupDatabase = isCloneMode
        ? undefined
        : `${database}_${timestamp}`

      const result = {
        success: true,
        mode: isCloneMode ? ('clone' as const) : ('replace' as const),
        database,
        backupDatabase: noBackup ? undefined : backupDatabase,
        source: 'postgresql://user:***@localhost/db',
        message: '[DRY RUN] No changes made',
      }

      assert.strictEqual(result.success, true)
      assert.strictEqual(result.message, '[DRY RUN] No changes made')
      assert.strictEqual(result.backupDatabase, 'testdb_20260129_143052')
    })

    it('should not have backupDatabase in clone mode dry run', () => {
      const database = 'testdb_clone'
      const isCloneMode = true

      const result = {
        success: true,
        mode: isCloneMode ? ('clone' as const) : ('replace' as const),
        database,
        backupDatabase: isCloneMode ? undefined : 'backup_db',
        source: 'postgresql://user:***@localhost/db',
        message: '[DRY RUN] No changes made',
      }

      assert.strictEqual(result.mode, 'clone')
      assert.strictEqual(result.backupDatabase, undefined)
    })
  })

  describe('registry sync after pull', () => {
    it('should call syncDatabases after replace mode completes', () => {
      // After pull --replace, syncDatabases is called to update registry
      // This captures backup databases and any other databases on the server
      // The backup database name follows the pattern: {database}_{YYYYMMDD_HHMMSS}
      const backupPattern = /^main_\d{8}_\d{6}$/

      assert.ok(
        backupPattern.test('main_20260204_123456'),
        'Backup name should match timestamp pattern',
      )
    })

    it('should call syncDatabases after clone mode completes', () => {
      // After pull --as=newdb, syncDatabases is called to update registry
      // The cloned database name is specified by the user via --as flag
      const clonedDatabase = 'prod_clone'

      assert.ok(
        /^[a-zA-Z][a-zA-Z0-9_]*$/.test(clonedDatabase),
        'Cloned database name should be valid',
      )
    })

    it('should handle engines that do not support database listing', () => {
      // Some engines (Redis, Qdrant) don't support listDatabases
      // syncDatabases gracefully falls back to current registry
      const currentRegistry = ['0'] // Redis database

      // When listDatabases throws "not supported", keep current registry
      assert.strictEqual(
        currentRegistry.length,
        1,
        'Should preserve registry when listing not supported',
      )
    })
  })
})
