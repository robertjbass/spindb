/**
 * libSQL (sqld) System Integration Tests
 *
 * Tests the full container lifecycle with real sqld processes.
 * libSQL is a SQLite fork with HTTP API access via the Hrana protocol.
 * Single database per instance ('main'), no create/drop database.
 */

import { describe, it, before, after } from 'node:test'
import { rejects } from 'node:assert/strict'
import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { mkdtemp, readdir, rm, writeFile } from 'fs/promises'
import { devNull, tmpdir } from 'os'
import { join } from 'path'

import {
  TEST_PORTS,
  generateTestName,
  findConsecutiveFreePorts,
  cleanupTestContainers,
  waitForReady,
  waitForStopped,
  containerDataExists,
  executeQuery,
} from './helpers'
import { assert, assertEqual, assertTruthy } from '../utils/assertions'
import { logDebug } from '../../core/error-handler'
import { getDefaultUsername } from '../../core/credential-manager'
import { containerManager } from '../../core/container-manager'
import { paths } from '../../config/paths'
import { platformService } from '../../core/platform-service'
import { processManager } from '../../core/process-manager'
import { getEngine } from '../../engines'
import { Engine } from '../../types'
import { libsqlQuery, libsqlApiRequest } from '../../engines/libsql/api-client'

const ENGINE = Engine.LibSQL
const DATABASE = 'main' // libSQL runs a single database per instance
const TEST_VERSION = '0' // Major version - will be resolved to full version via version map

describe('libSQL Integration Tests', () => {
  let testPorts: number[]
  let containerName: string
  let clonedContainerName: string
  let renamedContainerName: string
  let authToken: string | undefined

  before(async () => {
    console.log('\n Cleaning up any existing test containers...')
    const deleted = await cleanupTestContainers()
    if (deleted.length > 0) {
      console.log(`   Deleted: ${deleted.join(', ')}`)
    }

    console.log('\n Finding available test ports...')
    // libSQL uses a single HTTP port, so we only need 3 ports
    testPorts = await findConsecutiveFreePorts(3, TEST_PORTS.libsql.base)
    console.log(`   Using ports: ${testPorts.join(', ')}`)

    containerName = generateTestName('libsql-test')
    clonedContainerName = generateTestName('libsql-test-clone')
    renamedContainerName = generateTestName('libsql-test-renamed')
  })

  after(async () => {
    console.log('\n Final cleanup...')
    const deleted = await cleanupTestContainers()
    if (deleted.length > 0) {
      console.log(`   Deleted: ${deleted.join(', ')}`)
    }
  })

  it('should create container without starting (--no-start)', async () => {
    console.log(`\n Creating container "${containerName}" without starting...`)

    // Ensure libSQL binaries are downloaded first
    const engine = getEngine(ENGINE)
    console.log('   Ensuring libSQL binaries are available...')
    await engine.ensureBinaries(TEST_VERSION, ({ message }) => {
      console.log(`   ${message}`)
    })

    await containerManager.create(containerName, {
      engine: ENGINE,
      version: TEST_VERSION,
      port: testPorts[0],
      database: DATABASE,
    })

    // Initialize the data directory
    await engine.initDataDir(containerName, TEST_VERSION, {
      port: testPorts[0],
    })

    // Verify container exists but is not running
    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Container config should exist')
    assertEqual(
      config?.status,
      'created',
      'Container status should be "created"',
    )

    const running = await processManager.isRunning(containerName, {
      engine: ENGINE,
    })
    assert(!running, 'Container should not be running')

    console.log('   Container created and not running')
  })

  it('should start the container', async () => {
    console.log(`\n Starting container "${containerName}"...`)

    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Container config should exist')

    const engine = getEngine(ENGINE)
    await engine.start(config!)
    await containerManager.updateConfig(containerName, { status: 'running' })

    // Wait for sqld to be ready
    const ready = await waitForReady(ENGINE, testPorts[0])
    assert(ready, 'libSQL should be ready to accept connections')

    const running = await processManager.isRunning(containerName, {
      engine: ENGINE,
    })
    assert(running, 'Container should be running')

    console.log('   Container started and ready')
  })

  it('should respond to health check', async () => {
    console.log('\n Checking health endpoint...')

    const response = await libsqlApiRequest(testPorts[0], 'GET', '/health')
    assertEqual(response.status, 200, 'Health endpoint should return 200')

    console.log('   Health check passed')
  })

  it('should create table and insert data via Hrana protocol', async () => {
    console.log('\n Creating table and inserting test data...')

    // Create a test table
    await libsqlQuery(
      testPorts[0],
      `CREATE TABLE IF NOT EXISTS test_user (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        created_at TEXT DEFAULT (datetime('now'))
      )`,
    )

    // Insert test data
    await libsqlQuery(
      testPorts[0],
      `INSERT OR IGNORE INTO test_user (name, email) VALUES
        ('Alice Johnson', 'alice@example.com'),
        ('Bob Smith', 'bob@example.com'),
        ('Charlie Brown', 'charlie@example.com')`,
    )

    // Verify data was inserted
    const result = await libsqlQuery(
      testPorts[0],
      'SELECT COUNT(*) as count FROM test_user',
    )
    assertEqual(result.rows.length, 1, 'Should return one row')

    const count = Number(
      result.rows[0][0].type === 'integer' ? result.rows[0][0].value : 0,
    )
    assertEqual(count, 3, 'Should have 3 rows')

    console.log(`   Created table with ${count} rows`)
  })

  it('should query data using executeQuery', async () => {
    logDebug('Querying data using engine.executeQuery...')

    // Test SELECT query via the engine's executeQuery interface
    const selectResult = await executeQuery(
      containerName,
      'SELECT name, email FROM test_user ORDER BY name',
    )

    assertEqual(selectResult.rowCount, 3, 'Should return 3 rows')
    assertTruthy(
      selectResult.columns.includes('name'),
      'Should have "name" column',
    )
    assertTruthy(
      selectResult.columns.includes('email'),
      'Should have "email" column',
    )

    // Verify row data
    const firstRow = selectResult.rows[0] as Record<string, unknown>
    assertEqual(firstRow.name, 'Alice Johnson', 'First row should be Alice')
    assertEqual(
      firstRow.email,
      'alice@example.com',
      'First row email should match',
    )

    // Test sqlite_master query (list tables)
    const tablesResult = await executeQuery(
      containerName,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    assertTruthy(tablesResult.rowCount >= 1, 'Should have at least one table')

    logDebug(`executeQuery returned ${selectResult.rowCount} rows`)
  })

  it('should create user with JWT authentication', async () => {
    console.log('\n Creating JWT auth user...')

    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Container config should exist')

    const engine = getEngine(ENGINE)
    const credentials = await engine.createUser(config!, {
      username: 'auth_token',
      password: '',
    })

    assertTruthy(
      credentials.apiKey,
      'Credentials should have a non-empty apiKey',
    )
    assertEqual(
      credentials.password,
      '',
      'Password should be empty for JWT auth',
    )
    assertEqual(
      credentials.username,
      'auth_token',
      'Username should be auth_token',
    )
    assertEqual(credentials.engine, ENGINE, 'Engine should match')

    // Store the token for later tests
    authToken = credentials.apiKey

    // Wait for sqld to be ready after restart
    const ready = await waitForReady(ENGINE, testPorts[0])
    assert(ready, 'libSQL should be ready after auth restart')

    console.log('   JWT auth user created')
  })

  it('should be idempotent on createUser', async () => {
    console.log('\n Testing createUser idempotency...')

    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Container config should exist')

    const engine = getEngine(ENGINE)
    const credentials = await engine.createUser(config!, {
      username: 'auth_token',
      password: '',
    })

    assertTruthy(
      credentials.apiKey,
      'Credentials should have apiKey on second call',
    )
    assertEqual(
      credentials.apiKey,
      authToken,
      'Token should be the same on idempotent call',
    )

    console.log('   createUser idempotency verified')
  })

  it('should query with authentication after createUser', async () => {
    console.log('\n Querying with auth via executeQuery...')

    // executeQuery loads credentials automatically via loadAuthToken
    const result = await executeQuery(
      containerName,
      'SELECT COUNT(*) as count FROM test_user',
    )

    assertEqual(result.rowCount, 1, 'Should return one row')
    const firstRow = result.rows[0] as Record<string, unknown>
    assertEqual(firstRow.count, 3, 'Should have 3 rows')

    console.log('   Authenticated query succeeded')
  })

  it('should reject unauthenticated requests after auth is enabled', async () => {
    console.log('\n Testing unauthenticated request rejection...')

    let rejected = false
    try {
      // Direct libsqlQuery call without auth token should fail
      await libsqlQuery(testPorts[0], 'SELECT 1')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      assertTruthy(
        message.includes('401'),
        'Error should indicate 401 unauthorized',
      )
      rejected = true
    }

    assert(rejected, 'Unauthenticated request should be rejected with 401')

    console.log('   Unauthenticated request correctly rejected')
  })

  it('should backup in binary format (file copy)', async () => {
    console.log('\n Creating binary backup...')

    const { tmpdir } = await import('os')
    const backupPath = `${tmpdir()}/libsql-test-backup-binary-${Date.now()}`

    const sourceConfig = await containerManager.getConfig(containerName)
    assert(sourceConfig !== null, 'Source container config should exist')

    const engine = getEngine(ENGINE)
    const result = await engine.backup(sourceConfig!, backupPath, {
      database: DATABASE,
      format: 'binary',
    })

    assertTruthy(result.size > 0, 'Backup should have content')
    assertEqual(result.format, 'binary', 'Backup format should be binary')

    // Clean up (binary backup is a directory tree)
    const { rm } = await import('fs/promises')
    await rm(backupPath, { recursive: true, force: true })

    console.log(`   Binary backup created (${result.size} bytes)`)
  })

  it('should backup in sql format (HTTP API dump)', async () => {
    console.log('\n Creating SQL backup...')

    const { tmpdir } = await import('os')
    const backupPath = `${tmpdir()}/libsql-test-backup-sql-${Date.now()}.sql`

    const sourceConfig = await containerManager.getConfig(containerName)
    assert(sourceConfig !== null, 'Source container config should exist')

    const engine = getEngine(ENGINE)
    const result = await engine.backup(sourceConfig!, backupPath, {
      database: DATABASE,
      format: 'sql',
    })

    assertTruthy(result.size > 0, 'SQL backup file should have content')
    assertEqual(result.format, 'sql', 'Backup format should be sql')

    // Verify the SQL dump contains expected content
    const { readFile } = await import('fs/promises')
    const content = await readFile(backupPath, 'utf-8')
    assertTruthy(
      content.includes('CREATE TABLE'),
      'SQL dump should contain CREATE TABLE',
    )
    assertTruthy(
      content.includes('test_user'),
      'SQL dump should reference test_user table',
    )
    assertTruthy(
      content.includes('INSERT INTO'),
      'SQL dump should contain INSERT statements',
    )

    // Clean up
    const { rm } = await import('fs/promises')
    await rm(backupPath, { force: true })

    console.log(`   SQL backup created (${result.size} bytes)`)
  })

  it('should clone container using backup/restore', async () => {
    console.log(
      `\n Creating container "${clonedContainerName}" via backup/restore...`,
    )

    // Create and initialize cloned container
    await containerManager.create(clonedContainerName, {
      engine: ENGINE,
      version: TEST_VERSION,
      port: testPorts[1],
      database: DATABASE,
    })

    const engine = getEngine(ENGINE)
    await engine.initDataDir(clonedContainerName, TEST_VERSION, {
      port: testPorts[1],
    })

    // Create backup from source
    const { tmpdir } = await import('os')
    const backupPath = `${tmpdir()}/libsql-test-backup-${Date.now()}`

    const sourceConfig = await containerManager.getConfig(containerName)
    assert(sourceConfig !== null, 'Source container config should exist')

    await engine.backup(sourceConfig!, backupPath, {
      database: DATABASE,
      format: 'binary',
    })

    // Stop source for restore (restore needs container stopped for binary format)
    await engine.stop(sourceConfig!)
    await containerManager.updateConfig(containerName, { status: 'stopped' })

    // Wait for the container to be fully stopped
    const stopped = await waitForStopped(containerName, ENGINE, 60000)
    assert(stopped, 'Source container should be fully stopped before restore')

    // Restore to cloned container
    const clonedConfig = await containerManager.getConfig(clonedContainerName)
    assert(clonedConfig !== null, 'Cloned container config should exist')

    await engine.restore(clonedConfig!, backupPath, {
      database: DATABASE,
    })

    // Start cloned container
    await engine.start(clonedConfig!)
    await containerManager.updateConfig(clonedContainerName, {
      status: 'running',
    })

    // Wait for ready
    const ready = await waitForReady(ENGINE, testPorts[1])
    assert(ready, 'Cloned libSQL should be ready')

    // Clean up backup directory
    const { rm } = await import('fs/promises')
    await rm(backupPath, { recursive: true, force: true })

    console.log('   Container cloned via backup/restore')
  })

  it('should backup and restore with JWT auth enabled on both source and target', async () => {
    console.log('\n Testing auth-backed libSQL backup/restore...')

    const allPorts = await findConsecutiveFreePorts(
      4,
      TEST_PORTS.libsql.base + 20,
    )
    const [sourcePort, targetPort] = [allPorts[0], allPorts[2]]
    const sourceName = generateTestName('libsql-auth-source')
    const targetName = generateTestName('libsql-auth-target')
    const username = getDefaultUsername(ENGINE)
    const { tmpdir } = await import('os')
    const { rm } = await import('fs/promises')
    const backupPath = `${tmpdir()}/libsql-auth-backup-${Date.now()}.sql`
    const engine = getEngine(ENGINE)

    try {
      await containerManager.create(sourceName, {
        engine: ENGINE,
        version: TEST_VERSION,
        port: sourcePort,
        database: DATABASE,
      })
      await engine.initDataDir(sourceName, TEST_VERSION, { port: sourcePort })

      const sourceConfig = await containerManager.getConfig(sourceName)
      assert(sourceConfig !== null, 'Source container config should exist')
      await engine.start(sourceConfig!)
      await containerManager.updateConfig(sourceName, { status: 'running' })

      const sourceReady = await waitForReady(ENGINE, sourcePort)
      assert(sourceReady, 'Source libSQL should be ready')

      await libsqlQuery(
        sourcePort,
        `CREATE TABLE IF NOT EXISTS test_user (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`,
      )
      await libsqlQuery(
        sourcePort,
        `INSERT INTO test_user (id, name) VALUES (1, 'Alice'), (2, 'Bob'), (3, 'Charlie')`,
      )

      const sourceCreds = await engine.createUser(sourceConfig!, {
        username,
        password: '',
      })
      assertTruthy(sourceCreds.apiKey, 'Source JWT token should exist')

      const sourceAuthedReady = await waitForReady(ENGINE, sourcePort)
      assert(
        sourceAuthedReady,
        'Source libSQL should be ready after auth restart',
      )

      await containerManager.create(targetName, {
        engine: ENGINE,
        version: TEST_VERSION,
        port: targetPort,
        database: DATABASE,
      })
      await engine.initDataDir(targetName, TEST_VERSION, { port: targetPort })

      const targetConfig = await containerManager.getConfig(targetName)
      assert(targetConfig !== null, 'Target container config should exist')
      await engine.start(targetConfig!)
      await containerManager.updateConfig(targetName, { status: 'running' })

      const targetReady = await waitForReady(ENGINE, targetPort)
      assert(targetReady, 'Target libSQL should be ready before restore')

      const targetCreds = await engine.createUser(targetConfig!, {
        username,
        password: '',
      })
      assertTruthy(targetCreds.apiKey, 'Target JWT token should exist')

      const targetAuthedReady = await waitForReady(ENGINE, targetPort)
      assert(
        targetAuthedReady,
        'Target libSQL should be ready after auth restart',
      )

      await engine.backup(sourceConfig!, backupPath, {
        database: DATABASE,
        format: 'sql',
      })

      await engine.restore(targetConfig!, backupPath, {
        database: DATABASE,
      })

      const restored = await executeQuery(
        targetName,
        'SELECT COUNT(*) AS count FROM test_user',
      )
      assertEqual(restored.rowCount, 1, 'Should return a single count row')
      const row = restored.rows[0] as Record<string, unknown>
      assertEqual(
        Number(row.count),
        3,
        'Restored auth-backed libSQL data should match source',
      )

      console.log('   JWT-authenticated libSQL backup/restore succeeded')
    } finally {
      await rm(backupPath, { force: true }).catch(() => {})

      const sourceConfig = await containerManager.getConfig(sourceName)
      if (sourceConfig) {
        await engine.stop(sourceConfig).catch(() => {})
        await waitForStopped(sourceName, ENGINE, 60000).catch(() => false)
        await containerManager
          .delete(sourceName, { force: true })
          .catch(() => {})
      }

      const targetConfig = await containerManager.getConfig(targetName)
      if (targetConfig) {
        await engine.stop(targetConfig).catch(() => {})
        await waitForStopped(targetName, ENGINE, 60000).catch(() => false)
        await containerManager
          .delete(targetName, { force: true })
          .catch(() => {})
      }
    }
  })

  it('should restore an ordinary SQLite file, and refuse one it cannot serve', async (t) => {
    const sqlite3 =
      (await getEngine(Engine.SQLite).getSqlite3Path()) ??
      (await platformService.findToolPath('sqlite3'))
    if (!sqlite3) {
      t.skip('sqlite3 is not installed')
      return
    }
    const name = generateTestName('libsql-test-import')
    const [port] = await findConsecutiveFreePorts(1, testPorts[1] + 1)
    const engine = getEngine(ENGINE)
    const dir = await mkdtemp(join(tmpdir(), 'spindb-libsql-import-'))
    let writer: ReturnType<typeof spawn> | undefined
    try {
      await containerManager.create(name, {
        engine: ENGINE,
        version: TEST_VERSION,
        port,
        database: DATABASE,
      })
      await engine.initDataDir(name, TEST_VERSION, { port })
      const config = (await containerManager.getConfig(name))!
      await engine.start(config)
      const created = await engine.createUser(config, {
        username: getDefaultUsername(ENGINE),
        password: '',
      })
      const authToken = created.apiKey!
      await libsqlQuery(port, 'CREATE TABLE old_data (id INTEGER)', {
        authToken,
      })

      // Page size 8192 (sqld aborts on it), WAL mode with rows that are only in
      // the log, and one of each feature a plain copy could get wrong.
      const file = join(dir, 'app.db')
      const process = spawn(sqlite3, ['-init', devNull, file], {
        stdio: ['pipe', 'pipe', 'inherit'],
      })
      writer = process
      const committed = new Promise<void>((resolve) =>
        process.stdout.on('data', (chunk) => {
          if (String(chunk).includes('committed')) resolve()
        }),
      )
      process.stdin.write(`
        PRAGMA page_size = 8192; PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE author (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE post (id INTEGER PRIMARY KEY, author_id INTEGER REFERENCES author(id),
          title TEXT, slug TEXT GENERATED ALWAYS AS (lower(title)) STORED);
        CREATE TABLE kv (k TEXT PRIMARY KEY, v BLOB) WITHOUT ROWID;
        CREATE TABLE no_key (v TEXT);
        CREATE TABLE "odd ""name""" (n INTEGER);
        CREATE VIRTUAL TABLE post_fts USING fts5(title);
        CREATE TRIGGER post_ai AFTER INSERT ON post BEGIN
          INSERT INTO post_fts(rowid, title) VALUES (new.id, new.title); END;
        CREATE VIEW titles AS SELECT title FROM post;
        INSERT INTO author VALUES (1, 'Ada');
        INSERT INTO post(author_id, title) VALUES (1, 'Hello World'), (1, 'Second');
        INSERT INTO kv VALUES ('blob', x'00ff10');
        INSERT INTO no_key VALUES ('a'), ('b'), ('c');
        DELETE FROM no_key WHERE v = 'a';
        INSERT INTO "odd ""name""" VALUES (9007199254740993);
        SELECT 'committed';
      `)
      await committed

      const result = await engine.restore(config, file, { database: DATABASE })
      assert(
        existsSync(result.previousDataPath!),
        'the replaced data must be kept',
      )

      async function one(sql: string): Promise<string> {
        const { rows } = await libsqlQuery(port, sql, { authToken })
        const cell = rows[0][0]
        return cell.type === 'blob' ? cell.base64 : String(cell.value)
      }
      const checks: Array<[string, string]> = [
        ['SELECT slug FROM post WHERE id = 1', 'hello world'],
        ["SELECT count(*) FROM post_fts WHERE post_fts MATCH 'second'", '1'],
        ["SELECT v FROM kv WHERE k = 'blob'", 'AP8Q'],
        ['SELECT group_concat(rowid || v) FROM no_key', '2b,3c'],
        ['SELECT n FROM "odd ""name"""', '9007199254740993'],
        ['SELECT count(*) FROM titles', '2'],
        ["SELECT count(*) FROM sqlite_master WHERE name = 'old_data'", '0'],
        ["SELECT count(*) FROM sqlite_master WHERE name LIKE '%spindb%'", '0'],
      ]
      for (const [sql, expected] of checks) {
        assertEqual(await one(sql), expected, sql)
      }
      await libsqlQuery(
        port,
        "INSERT INTO post(author_id, title) VALUES (1, 'Third')",
        { authToken },
      )
      assertEqual(await one('SELECT count(*) FROM post_fts'), '3', 'trigger')

      const anonymous = await fetch(`http://127.0.0.1:${port}/v2/pipeline`, {
        method: 'POST',
        body: JSON.stringify({
          requests: [{ type: 'execute', stmt: { sql: 'SELECT 1' } }],
        }),
      })
      assertEqual(anonymous.status, 401, 'a token must still be required')

      // A damaged file must leave the running database alone.
      const damaged = join(dir, 'damaged.db')
      await writeFile(
        damaged,
        Buffer.concat([
          Buffer.from('SQLite format 3\0'),
          Buffer.alloc(8192, 0xff),
        ]),
      )
      await rejects(engine.restore(config, damaged, { database: DATABASE }))
      assertEqual(await one('SELECT count(*) FROM post'), '3', 'untouched')
      const left = await readdir(
        paths.getContainerDataPath(name, { engine: ENGINE }),
      )
      assert(
        !left.some((entry) => entry.startsWith('.restore-')),
        'no staging folder may be left behind',
      )
    } finally {
      writer?.kill()
      const config = await containerManager.getConfig(name)
      if (config) {
        await engine.stop(config)
        await containerManager.delete(name, { force: true })
      }
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('should copy full-text tables, vector indexes, row numbers and triggers', async () => {
    const engine = getEngine(ENGINE)
    const dir = await mkdtemp(join(tmpdir(), 'spindb-libsql-fts-'))
    const names = ['source', 'sql', 'url'].map((suffix) =>
      generateTestName(`libsql-test-fts-${suffix}`),
    )
    const ports = await findConsecutiveFreePorts(3, testPorts[1] + 1)
    try {
      const configs = []
      for (const [index, name] of names.entries()) {
        await containerManager.create(name, {
          engine: ENGINE,
          version: TEST_VERSION,
          port: ports[index],
          database: DATABASE,
        })
        await engine.initDataDir(name, TEST_VERSION, { port: ports[index] })
        const config = (await containerManager.getConfig(name))!
        await engine.start(config)
        configs.push(config)
      }
      const [source, fromSql, fromUrl] = configs

      for (const sql of [
        // No INTEGER PRIMARY KEY, and a deleted row: a copy could renumber it.
        'CREATE TABLE post (title TEXT)',
        "CREATE VIRTUAL TABLE post_fts USING fts5(title, content='post')",
        `CREATE TRIGGER post_ai AFTER INSERT ON post BEGIN
          INSERT INTO post_fts(rowid, title) VALUES (new.rowid, new.title);
          UPDATE counter SET n = CASE WHEN n IS NULL THEN 1 ELSE n + 1 END; END`,
        'CREATE TABLE counter (n INTEGER)',
        'INSERT INTO counter VALUES (0)',
        "INSERT INTO post VALUES ('gone'), ('Hello; World'), ('Second')",
        "INSERT INTO post_fts(post_fts, rowid, title) VALUES ('delete', 1, 'gone')",
        'DELETE FROM post WHERE rowid = 1',
        'CREATE TABLE draft (id INTEGER PRIMARY KEY DESC, body TEXT)',
        "INSERT INTO draft(rowid, id, body) VALUES (42, 7, 'shown'), (43, 8, 'hidden')",
        "CREATE VIRTUAL TABLE draft_fts USING fts5(body, content='draft')",
        "INSERT INTO draft_fts(rowid, body) VALUES (42, 'shown')",
        'CREATE VIRTUAL TABLE "odd ""fts""" /* USING none( */ USING fts5(body, note UNINDEXED)',
        `INSERT INTO "odd ""fts"""(rowid, body, note) VALUES (42, 'it''s here', 'n')`,
        'CREATE VIRTUAL TABLE old_fts USING fts4(body)',
        "INSERT INTO old_fts(docid, body) VALUES (7, 'older')",
        'CREATE TABLE place (id INTEGER PRIMARY KEY, spot F32_BLOB(2))',
        "INSERT INTO place VALUES (1, vector32('[1,9]')), (2, vector32('[9,1]'))",
        `CREATE INDEX near_by ON place(libsql_vector_idx(spot, 'metric=l2'))`,
        "CREATE VIRTUAL TABLE words USING fts5vocab('post_fts', 'row')",
      ]) {
        await libsqlQuery(source.port, sql)
      }

      const dump = join(dir, 'fts.sql')
      await engine.backup(source, dump, { database: DATABASE, format: 'sql' })
      const { stdout } = await engine.restore(fromSql, dump, {
        database: DATABASE,
      })
      assert(!stdout?.includes('failed'), `every statement must run: ${stdout}`)

      const copy = join(dir, 'fts.db')
      await engine.dumpFromConnectionString(
        `http://127.0.0.1:${source.port}`,
        copy,
      )
      await engine.restore(fromUrl, copy, { database: DATABASE })

      const checks: Array<[string, string]> = [
        ["SELECT rowid FROM post_fts WHERE post_fts MATCH 'world'", '2'],
        ['SELECT group_concat(rowid) FROM post', '2,3'],
        [`SELECT rowid FROM "odd ""fts""" WHERE body MATCH 'here'`, '42'],
        [
          "SELECT id FROM draft_fts f JOIN draft d ON d.rowid = f.rowid WHERE draft_fts MATCH 'shown'",
          '7',
        ],
        ["SELECT count(*) FROM draft_fts WHERE draft_fts MATCH 'hidden'", '0'],
        [`SELECT note FROM "odd ""fts"""`, 'n'],
        ["SELECT docid FROM old_fts WHERE old_fts MATCH 'older'", '7'],
        ["SELECT count(*) FROM words WHERE term = 'gone'", '0'],
        ['SELECT n FROM counter', '3'],
        ["SELECT id FROM vector_top_k('near_by', vector32('[8,1]'), 1)", '2'],
        ["SELECT count(*) FROM sqlite_master WHERE name LIKE '%spindb%'", '0'],
      ]
      for (const { port } of [fromSql, fromUrl]) {
        const one = async (sql: string) => {
          const cell = (await libsqlQuery(port, sql)).rows[0]?.[0]
          return cell?.type === 'blob' ? cell.base64 : String(cell?.value)
        }
        for (const [sql, expected] of checks) {
          assertEqual(await one(sql), expected, sql)
        }
        await libsqlQuery(port, "INSERT INTO post VALUES ('Third')")
        assertEqual(
          await one("SELECT rowid FROM post_fts WHERE post_fts MATCH 'third'"),
          '4',
          'the trigger must work',
        )
        assertEqual(await one('SELECT n FROM counter'), '4', 'trigger body')
        await libsqlQuery(
          port,
          "INSERT INTO place VALUES (3, vector32('[50,50]'))",
        )
        assertEqual(
          await one(
            "SELECT id FROM vector_top_k('near_by', vector32('[49,50]'), 1)",
          ),
          '3',
          'the vector index must take new rows',
        )
      }

      for (const [options, reason] of [
        ["content=''", /does not keep its text/],
        ['content=[]', /does not keep its text/],
        ["content='post', columnsize=0", /does not record which rows/],
      ] as Array<[string, RegExp]>) {
        await libsqlQuery(
          source.port,
          `CREATE VIRTUAL TABLE bare USING fts5(title, ${options})`,
        )
        await rejects(
          engine.dumpFromConnectionString(
            `http://127.0.0.1:${source.port}`,
            copy,
          ),
          reason,
        )
        await libsqlQuery(source.port, 'DROP TABLE bare')
      }
    } finally {
      for (const name of names) {
        const config = await containerManager.getConfig(name)
        if (!config) continue
        await engine.stop(config)
        await containerManager.delete(name, { force: true })
      }
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('should verify cloned data matches source', async () => {
    console.log('\n Verifying cloned data matches source...')

    // Query the cloned container to verify data
    const result = await libsqlQuery(
      testPorts[1],
      'SELECT COUNT(*) as count FROM test_user',
    )
    assertEqual(result.rows.length, 1, 'Should return one row')

    const count = Number(
      result.rows[0][0].type === 'integer' ? result.rows[0][0].value : 0,
    )
    assertEqual(count, 3, 'Cloned container should have 3 rows')

    // Verify specific data
    const dataResult = await libsqlQuery(
      testPorts[1],
      'SELECT name FROM test_user ORDER BY name',
    )
    assertEqual(dataResult.rows.length, 3, 'Should have 3 rows')

    const firstName = String(
      dataResult.rows[0][0].type === 'text' ? dataResult.rows[0][0].value : '',
    )
    assertEqual(firstName, 'Alice Johnson', 'First name should match')

    console.log(`   Cloned data verified: ${count} rows`)
  })

  it('should stop and rename container', async () => {
    console.log('\n Renaming container and changing port...')

    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Container config should exist')

    // Stop the container if running (might already be stopped from previous test)
    const engine = getEngine(ENGINE)
    const isRunning = await processManager.isRunning(containerName, {
      engine: ENGINE,
    })
    if (isRunning) {
      await engine.stop(config!)
      await containerManager.updateConfig(containerName, { status: 'stopped' })
    }

    // Always wait for container to be fully stopped
    const stopped = await waitForStopped(containerName, ENGINE, 60000)
    assert(stopped, 'Container should be fully stopped before rename')

    // Rename container and change port
    await containerManager.rename(containerName, renamedContainerName)
    await containerManager.updateConfig(renamedContainerName, {
      port: testPorts[2],
    })

    // Verify rename
    const oldConfig = await containerManager.getConfig(containerName)
    assert(oldConfig === null, 'Old container name should not exist')

    const newConfig = await containerManager.getConfig(renamedContainerName)
    assert(newConfig !== null, 'Renamed container should exist')
    assertEqual(newConfig?.port, testPorts[2], 'Port should be updated')

    console.log(
      `   Renamed to "${renamedContainerName}" on port ${testPorts[2]}`,
    )
  })

  it('should delete cloned container', async () => {
    console.log(`\n Deleting cloned container "${clonedContainerName}"...`)

    const config = await containerManager.getConfig(clonedContainerName)
    if (config) {
      const engine = getEngine(ENGINE)
      await engine.stop(config)
      await waitForStopped(clonedContainerName, ENGINE, 60000)
    }

    await containerManager.delete(clonedContainerName, { force: true })

    // Verify filesystem is cleaned up
    const exists = containerDataExists(clonedContainerName, ENGINE)
    assert(!exists, 'Container data directory should be deleted')

    console.log('   Cloned container deleted')
  })

  it('should delete renamed container with --force', async () => {
    console.log(`\n Force deleting container "${renamedContainerName}"...`)

    await containerManager.delete(renamedContainerName, { force: true })

    // Verify filesystem cleaned up
    const exists = containerDataExists(renamedContainerName, ENGINE)
    assert(!exists, 'Container data directory should be deleted')

    // Verify not in list
    const containers = await containerManager.list()
    const found = containers.find((c) => c.name === renamedContainerName)
    assert(!found, 'Container should not be in list')

    console.log('   Container force deleted')
  })

  it('should have no test containers remaining', async () => {
    console.log('\n Verifying no test containers remain...')

    const containers = await containerManager.list()
    const testContainers = containers.filter((c) => c.name.includes('-test'))

    assertEqual(testContainers.length, 0, 'No test containers should remain')

    console.log('   All test containers cleaned up')
  })
})
