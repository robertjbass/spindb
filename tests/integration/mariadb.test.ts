/**
 * MariaDB System Integration Tests
 *
 * Tests the full container lifecycle with real MariaDB processes.
 * Uses pre-built binaries from hostdb (similar to PostgreSQL pattern).
 */

import { describe, it, before, after } from 'node:test'
import { rejects } from 'node:assert/strict'
import {
  cp,
  link,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { StopRefusedError } from '../../core/error-handler'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
import {
  TEST_PORTS,
  generateTestName,
  findConsecutiveFreePorts,
  cleanupTestContainers,
  createContainerLeakGuard,
  getRowCount,
  waitForReady,
  waitForStopped,
  containerDataExists,
  getConnectionString,
  runScriptFile,
  runScriptSQL,
  executeQuery,
} from './helpers'
import { runDroppedPrimaryScenario } from './primary-database-scenario'
import { assert, assertEqual, assertDeepEqual } from '../utils/assertions'
import { cloneDirectory } from '../../core/cow-copy'
import { branchManager } from '../../core/branch-manager'
import { containerManager } from '../../core/container-manager'
import { processManager } from '../../core/process-manager'
import { getEngine } from '../../engines'
import { Engine } from '../../types'
import { getEngineDefaults } from '../../config/defaults'
import { paths } from '../../config/paths'

const ENGINE = Engine.MariaDB
const DATABASE = 'testdb'
const SEED_FILE = join(__dirname, '../fixtures/mariadb/seeds/sample-db.sql')
const EXPECTED_ROW_COUNT = 5

// Get default version from engine defaults
const engineDef = getEngineDefaults('mariadb')
const DEFAULT_VERSION =
  process.env.SPINDB_TEST_MARIADB_VERSION || engineDef.defaultVersion

describe('MariaDB Integration Tests', () => {
  let testPorts: number[]
  let containerName: string
  let clonedContainerName: string
  let renamedContainerName: string
  let portConflictContainerName: string
  // Every container this suite creates, force-deleted in after() with a
  // leak assertion. mariadb-memory-budget_* does not match the
  // cleanupTestContainers() legacy pattern and used to leak one per run.
  const leakGuard = createContainerLeakGuard()

  before(async () => {
    console.log('\n🧹 Cleaning up any existing test containers...')
    const deleted = await cleanupTestContainers()
    if (deleted.length > 0) {
      console.log(`   Deleted: ${deleted.join(', ')}`)
    }

    console.log(`\n🦭 Using MariaDB version: ${DEFAULT_VERSION}`)

    // Download MariaDB binaries if not already installed
    console.log('\n📥 Ensuring MariaDB binaries are available...')
    const engine = getEngine(ENGINE)
    await engine.ensureBinaries(DEFAULT_VERSION, (progress) => {
      console.log(`   ${progress.message}`)
    })

    console.log('\n🔍 Finding available test ports...')
    testPorts = await findConsecutiveFreePorts(3, TEST_PORTS.mariadb.base)
    console.log(`   Using ports: ${testPorts.join(', ')}`)

    containerName = leakGuard.track(generateTestName('mariadb-test'))
    clonedContainerName = leakGuard.track(
      generateTestName('mariadb-test-clone'),
    )
    renamedContainerName = leakGuard.track(
      generateTestName('mariadb-test-renamed'),
    )
    portConflictContainerName = leakGuard.track(
      generateTestName('mariadb-test-conflict'),
    )
  })

  after(async () => {
    console.log('\n🧹 Final cleanup...')
    const deleted = await cleanupTestContainers()
    if (deleted.length > 0) {
      console.log(`   Deleted: ${deleted.join(', ')}`)
    }
    // Throws if anything this suite created survived, including on a
    // mid-suite failure (after() runs regardless).
    await leakGuard.cleanup()
  })

  it('should create container without starting (--no-start)', async () => {
    console.log(
      `\n📦 Creating container "${containerName}" without starting...`,
    )

    await containerManager.create(containerName, {
      engine: ENGINE,
      version: DEFAULT_VERSION,
      port: testPorts[0],
      database: DATABASE,
    })

    // Initialize the database cluster
    const engine = getEngine(ENGINE)
    await engine.initDataDir(containerName, DEFAULT_VERSION, {
      superuser: 'root',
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

    console.log('   ✓ Container created and not running')
  })

  it('should start the container', async () => {
    console.log(`\n▶️  Starting container "${containerName}"...`)

    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Container config should exist')

    const engine = getEngine(ENGINE)
    await engine.start(config!)
    await containerManager.updateConfig(containerName, { status: 'running' })

    // Wait for MariaDB to be ready
    const ready = await waitForReady(ENGINE, testPorts[0])
    assert(ready, 'MariaDB should be ready to accept connections')

    // Create the user database
    await engine.createDatabase(config!, DATABASE)

    const running = await processManager.isRunning(containerName, {
      engine: ENGINE,
    })
    assert(running, 'Container should be running')

    console.log('   ✓ Container started and ready')
  })

  it(
    'verifies process exit when MariaDB reports shutdown in progress',
    { skip: process.platform === 'win32' },
    async (t) => {
      const config = await containerManager.getConfig(containerName)
      assert(config !== null, 'Running container should have a config')
      const engine = getEngine(ENGINE)
      const client = await engine.getMariadbClientPath()
      const dir = await mkdtemp(join(tmpdir(), 'maria-shutdown-'))
      const wrapper = join(dir, 'client')
      // Run the real identity-checked shutdown, then model the server's
      // alternate response to the same command.
      await writeFile(
        wrapper,
        [
          '#!/usr/bin/env node',
          "const { spawnSync } = require('node:child_process')",
          `const client = ${JSON.stringify(client)}`,
          "const run = spawnSync(client, process.argv.slice(2), { stdio: 'inherit' })",
          'if (run.status !== 0) process.exit(run.status ?? 1)',
          "console.error('ERROR 1053 (08S01) at line 1: Server shutdown in progress')",
          'process.exit(1)',
        ].join('\n'),
        { mode: 0o700 },
      )
      const stub = t.mock.method(
        engine,
        'getMariadbClientPath',
        async () => wrapper,
      )
      try {
        await engine.stop(config!)
      } finally {
        stub.mock.restore()
        await rm(dir, { recursive: true, force: true })
      }
      assert(!(await engine.status(config!)).running, 'Server must have exited')
      await engine.start(config!)
    },
  )

  it('preserves a running database when its PID file is missing', async () => {
    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Running container should have a config')
    const engine = getEngine(ENGINE)
    const pidFile = paths.getContainerPidPath(containerName, { engine: ENGINE })
    const saved = pidFile + '.test-copy'
    await rename(pidFile, saved)
    try {
      await rejects(engine.stop(config!), StopRefusedError)
      await rejects(
        containerManager.delete(containerName, { force: true }),
        StopRefusedError,
      )
      assert(
        (await engine.status(config!)).running,
        'The same database must still answer',
      )
    } finally {
      await rename(saved, pidFile)
    }
  })

  it(
    'checks an unconfigured Unix socket during managed password bootstrap',
    { skip: process.platform === 'win32' },
    async () => {
      const config = await containerManager.getConfig(containerName)
      assert(config !== null, 'Bootstrap fixture should exist')
      const { saveCredentials } = await import('../../core/credential-manager')
      const { unlink } = await import('node:fs/promises')
      const file = await saveCredentials(containerName, ENGINE, {
        username: 'root',
        password: 'pending-test-password',
        engine: ENGINE,
        container: containerName,
        connectionString: getEngine(ENGINE).getConnectionString(config!),
      })
      try {
        const engine = getEngine(ENGINE)
        assert(
          (await engine.status(config!)).running,
          'The private socket should identify the unconfigured server',
        )
        await engine.stop(config!)
        await engine.start(config!)
        assert(
          (await engine.status(config!)).running,
          'The restarted fixture must be the same instance',
        )
      } finally {
        await unlink(file)
      }
    },
  )

  it('should apply a memory budget (boots clean, caches trimmed)', async () => {
    console.log(`\n🧠 Testing --memory-budget-mb...`)
    const budgetName = leakGuard.track(
      generateTestName('mariadb-memory-budget'),
    )
    const [budgetPort] = await findConsecutiveFreePorts(
      1,
      TEST_PORTS.mariadb.base + 100,
    )
    const engine = getEngine(ENGINE)

    await containerManager.create(budgetName, {
      engine: ENGINE,
      version: DEFAULT_VERSION,
      port: budgetPort,
      database: DATABASE,
      memoryBudgetMb: 256,
    })
    await engine.initDataDir(budgetName, DEFAULT_VERSION, { superuser: 'root' })

    const config = await containerManager.getConfig(budgetName)
    assert(config !== null, 'budget container config should exist')
    assertEqual(
      config?.memoryBudgetMb,
      256,
      'memory budget should be persisted on the container',
    )

    // Boots cleanly with the budget args (proves --innodb-buffer-pool-size and
    // --aria-pagecache-buffer-size are accepted by mariadbd).
    await engine.start(config!)
    await containerManager.updateConfig(budgetName, { status: 'running' })
    const ready = await waitForReady(ENGINE, budgetPort)
    assert(ready, 'budgeted MariaDB should start and accept connections')
    await engine.createDatabase(config!, DATABASE)

    // The budget trims the Aria pagecache below its 128 MB default.
    const aria = await executeQuery(
      budgetName,
      "SHOW VARIABLES LIKE 'aria_pagecache_buffer_size'",
      DATABASE,
    )
    assert(
      Number(Object.values(aria.rows[0])[1]) < 128 * 1024 * 1024,
      'aria_pagecache_buffer_size should be trimmed below the 128 MB default',
    )

    console.log('   ✓ Budgeted MariaDB booted with trimmed caches')
  })

  it('should seed the database with test data using runScript', async () => {
    console.log(
      `\n🌱 Seeding database with test data using engine.runScript...`,
    )

    // Use runScriptFile which internally calls engine.runScript
    await runScriptFile(containerName, SEED_FILE, DATABASE)

    const rowCount = await getRowCount(
      ENGINE,
      testPorts[0],
      DATABASE,
      'test_user',
    )
    assertEqual(
      rowCount,
      EXPECTED_ROW_COUNT,
      'Should have correct row count after seeding',
    )

    console.log(`   ✓ Seeded ${rowCount} rows using engine.runScript`)
  })

  it('should query seeded data using executeQuery', async () => {
    console.log(`\n🔍 Querying seeded data using engine.executeQuery...`)

    // Test basic SELECT query
    const result = await executeQuery(
      containerName,
      'SELECT id, name, email FROM test_user ORDER BY id',
      DATABASE,
    )

    assertEqual(result.rowCount, EXPECTED_ROW_COUNT, 'Should return all rows')
    assertDeepEqual(
      result.columns,
      ['id', 'name', 'email'],
      'Should have correct columns',
    )

    // Verify first row data (MariaDB seed uses just first names)
    assertEqual(result.rows[0].name, 'Alice', 'First row should be Alice')
    assertEqual(
      result.rows[0].email,
      'alice@example.com',
      'First row email should match',
    )

    // Test filtered query
    const filteredResult = await executeQuery(
      containerName,
      "SELECT name FROM test_user WHERE email LIKE '%bob%'",
      DATABASE,
    )

    assertEqual(filteredResult.rowCount, 1, 'Should return one row for Bob')
    assertEqual(filteredResult.rows[0].name, 'Bob', 'Should find Bob')

    console.log(`   ✓ Query returned ${result.rowCount} rows with correct data`)
  })

  it('should create a user and update password on re-create', async () => {
    console.log(`\n👤 Testing createUser...`)

    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Container config should exist')

    const engine = getEngine(ENGINE)

    const creds1 = await engine.createUser(config!, {
      username: 'testuser',
      password: 'firstpass123',
      database: DATABASE,
    })
    assertEqual(creds1.username, 'testuser', 'Username should match')
    assertEqual(creds1.password, 'firstpass123', 'Password should match')
    console.log('   ✓ Created user with initial password')

    const creds2 = await engine.createUser(config!, {
      username: 'testuser',
      password: 'secondpass456',
      database: DATABASE,
    })
    assertEqual(creds2.password, 'secondpass456', 'Password should be updated')
    console.log('   ✓ Re-created user with new password (idempotent)')
  })

  it('starts a branch apart from the replication source and events of its parent', async () => {
    const branchName = leakGuard.track(generateTestName('mariadb-test-branch'))
    await runScriptSQL(
      containerName,
      `CHANGE MASTER TO MASTER_HOST='127.0.0.1', MASTER_PORT=1, MASTER_USER='nobody'; START SLAVE;`,
      DATABASE,
    )
    await branchManager.createBranch({
      source: containerName,
      name: branchName,
      port: testPorts[2],
    })
    const engine = getEngine(ENGINE)
    const isolated = async () => {
      const config = await containerManager.getConfig(branchName)
      const { rows } = await engine.executeQuery(
        config!,
        'SELECT @@server_id AS id, @@event_scheduler AS scheduler',
      )
      assertEqual(rows[0].scheduler, 'OFF', 'Events should be off')
      assert(Number(rows[0].id) > 1, 'The branch should have its own server id')
      const replicas = await engine.executeQuery(
        config!,
        'SHOW ALL SLAVES STATUS',
      )
      assertEqual(replicas.rows.length, 0, 'No replica connection should exist')
    }
    await isolated()
    const config = await containerManager.getConfig(branchName)
    await engine.stop(config!)
    await engine.start(config!)
    await isolated()
    await branchManager.deleteBranch(branchName)
    await runScriptSQL(containerName, 'STOP SLAVE; RESET SLAVE ALL', DATABASE)
  })

  it('holds writes for a live copy and always lets them go again', async () => {
    const engine = getEngine(ENGINE)
    const source = (await containerManager.getConfig(containerName))!
    await engine.executeQuery(
      source,
      'CREATE TABLE hold_probe (id INT PRIMARY KEY)',
      { database: DATABASE },
    )
    let id = 0
    // How long one write takes from now.
    const write = async () => {
      const started = Date.now()
      await engine.executeQuery(
        source,
        `INSERT INTO hold_probe VALUES (${++id})`,
        { database: DATABASE },
      )
      return Date.now() - started
    }
    const pause = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms))

    // Released by the caller.
    const lock = await engine.holdForCopy(source, { maxSeconds: 20 })
    let done = false
    const waiting = write().then((ms) => {
      done = true
      return ms
    })
    await pause(1500)
    assert(!done, 'A write should wait while the lock is held')
    await lock.release()
    await waiting

    // The caller stalls: the server ends the lock, and release() says so.
    const stalled = await engine.holdForCopy(source, { maxSeconds: 2 })
    const waited = await write()
    assert(waited < 10_000, `The server should end the lock, took ${waited} ms`)
    let lost = ''
    await stalled.release().catch((error: { code?: string }) => {
      lost = error.code ?? ''
    })
    assertEqual(lost, 'branch_live_lock_lost', 'A lost lock should be reported')

    // Both clients stall too: the server alone ends the lock.
    if (process.platform !== 'win32') {
      const held = await engine.holdForCopy(source, { maxSeconds: 2 })
      const clients = execFileSync('pgrep', ['-P', String(process.pid)], {
        encoding: 'utf8',
      })
        .trim()
        .split('\n')
        .map(Number)
        .filter((pid) =>
          execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], {
            encoding: 'utf8',
          }).includes('--skip-reconnect'),
        )
      assertEqual(clients.length, 2, 'The lock and its watchdog')
      for (const pid of clients) process.kill(pid, 'SIGSTOP')
      try {
        const waited = await write()
        assert(waited < 5000, `The server should end it, took ${waited} ms`)
      } finally {
        for (const pid of clients) process.kill(pid, 'SIGKILL')
      }
      await held.release().then(
        () => assert(false, 'A lost lock should be reported'),
        () => undefined,
      )
    }

    // A statement that is stuck under the lock: the client cannot help there.
    // The stand-in client is a shell script, which Windows cannot run.
    if (process.platform !== 'win32') {
      const scripts = await mkdtemp(join(tmpdir(), 'spindb-hold-'))
      try {
        const slowClient = join(scripts, 'client.sh')
        const slowEngine = Object.create(engine) as typeof engine & {
          getMariadbClientPath(): Promise<string>
        }
        const client = await slowEngine.getMariadbClientPath()
        slowEngine.getMariadbClientPath = async () => slowClient
        await writeFile(
          slowClient,
          `#!/bin/sh\nsed -u 's/COMMIT; FLUSH NO_WRITE_TO_BINLOG ENGINE LOGS/COMMIT; DO SLEEP(40)/' | '${client}' "$@"\n`,
          { mode: 0o755 },
        )
        const slow = slowEngine.holdForCopy(source, { maxSeconds: 3 }).then(
          () => 'granted',
          (error: { code?: string }) => error.code,
        )
        for (let tries = 0; tries < 100; tries++) {
          const { rows } = await engine.executeQuery(
            source,
            "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO = 'DO SLEEP(40)'",
          )
          if (Number(rows[0].n) > 0) break
          await pause(50)
        }
        const waited = await write()
        assert(
          waited > 500 && waited < 5000,
          `The limit should end a stuck lock: a write waited ${waited} ms`,
        )
        assertEqual(await slow, 'branch_live_lock_failed', 'Stuck lock')
      } finally {
        await rm(scripts, { recursive: true, force: true })
      }
    }

    // `branch hold`: only "done" is a success. Everything else ends the lock.
    // The newest: the server lets the sleeps of earlier holds run out.
    const killWatchdog = async () => {
      const { rows } = await engine.executeQuery(
        source,
        "SELECT ID AS id FROM information_schema.PROCESSLIST WHERE INFO = 'DO SLEEP(20)' ORDER BY ID DESC LIMIT 1",
      )
      await engine.executeQuery(source, `KILL CONNECTION ${rows[0].id}`)
    }
    const endings: [string, (hold: ChildProcess) => unknown, number, RegExp][] =
      [
        ['done', (hold) => hold.stdin!.write('done\n'), 20, /"released":true/],
        ['end of input', (hold) => hold.stdin!.end(), 20, /hold_canceled/],
        ['other text', (hold) => hold.stdin!.write('\n'), 20, /hold_canceled/],
        ['the limit', () => undefined, 2, /lock_lost/],
        ['a dead watchdog', killWatchdog, 20, /lock_lost/],
        ['a dead caller', (hold) => hold.kill('SIGKILL'), 60, /^$/],
      ]
    for (const [name, end, maxSeconds, expected] of endings) {
      const hold = spawn(
        process.execPath,
        [
          ...['--import', 'tsx', join(__dirname, '../../cli/bin.ts')],
          ...['branch', 'hold', containerName, '--json'],
          ...['--max-seconds', String(maxSeconds)],
        ],
        { stdio: ['pipe', 'pipe', 'inherit'] },
      )
      const closed = once(hold, 'close') as Promise<[number | null]>
      const [first] = (await once(hold.stdout, 'data')) as [Buffer]
      assertEqual(JSON.parse(String(first)).held, true, `Held: ${name}`)
      let rest = ''
      hold.stdout.on('data', (data) => (rest += String(data)))
      await end(hold)
      const waited = await write()
      assert(waited < 10_000, `${name}: a write waited ${waited} ms`)
      const [code] = await closed
      assert(expected.test(rest), `${name}: ${rest}`)
      assertEqual(code === 0, name === 'done', `Exit code: ${name}`)
    }
  })

  it('branches and resets from a data copy without stopping the source', async () => {
    const engine = getEngine(ENGINE)
    const source = (await containerManager.getConfig(containerName))!
    const branchName = leakGuard.track(
      generateTestName('mariadb-test-datacopy'),
    )
    const dataDir = paths.getContainerDataPath(containerName, {
      engine: ENGINE,
    })
    const copies = await mkdtemp(
      join(paths.getEngineContainersPath(ENGINE), '.data-copy-'),
    )
    const uptime = async () => {
      const { rows } = await engine.executeQuery(
        (await containerManager.getConfig(containerName))!,
        "SELECT VARIABLE_VALUE AS s FROM information_schema.GLOBAL_STATUS WHERE VARIABLE_NAME = 'UPTIME'",
      )
      return Number(rows[0].s)
    }
    const names = async (name: string) => {
      const { rows } = await engine.executeQuery(
        (await containerManager.getConfig(name))!,
        'SELECT COUNT(*) AS n FROM hold_probe',
        { database: DATABASE },
      )
      return Number(rows[0].n)
    }
    try {
      // A plain copy is only point-in-time while the server is down.
      await engine.stop(source)
      await cloneDirectory(dataDir, join(copies, 'one'))
      await cloneDirectory(dataDir, join(copies, 'two'))
      await engine.start(source)
      const expected = await names(containerName)

      // A copy made of hard links is the original's own files.
      await cp(dataDir, join(copies, 'linked'), { recursive: true })
      await rm(join(copies, 'linked', 'ibdata1'))
      await link(join(dataDir, 'ibdata1'), join(copies, 'linked', 'ibdata1'))
      const engineFolder = paths.getEngineContainersPath(ENGINE)
      for (const [dataCopy, reason] of [
        [dataDir, /overlaps/],
        [engineFolder, /overlaps/],
        [join(copies, 'linked'), /hard link/],
      ] as const) {
        await rejects(
          branchManager.createBranch({
            source: containerName,
            name: branchName,
            dataCopy,
          }),
          reason,
        )
      }

      const before = await uptime()
      const created = await branchManager.createBranch({
        source: containerName,
        name: branchName,
        port: testPorts[2],
        dataCopy: join(copies, 'one'),
      })
      assertEqual(created.warning, undefined, 'The branch should start')
      assertEqual(created.online, true, 'The source should stay up')
      assertEqual(await names(branchName), expected, 'Branch rows')
      const { rows } = await engine.executeQuery(
        created.config,
        'SELECT @@server_id AS id',
      )
      assert(Number(rows[0].id) > 1, 'The branch should have its own server id')

      await engine.executeQuery(created.config, 'DELETE FROM hold_probe', {
        database: DATABASE,
      })
      for (const dataCopy of [
        paths.getContainerPath(branchName, { engine: ENGINE }),
        paths.getContainerDataPath(branchName, { engine: ENGINE }),
      ]) {
        await rejects(
          branchManager.resetBranch(branchName, { dataCopy }),
          /overlaps/,
        )
      }
      const reset = await branchManager.resetBranch(branchName, {
        dataCopy: join(copies, 'two'),
      })
      assertEqual(reset.warning, undefined, 'The reset branch should start')
      assertEqual(await names(branchName), expected, 'Rows after the reset')
      assert((await uptime()) >= before, 'The source should not have restarted')
    } finally {
      await rm(copies, { recursive: true, force: true })
    }
    await branchManager.deleteBranch(branchName)
  })

  it('puts a branch back when its reset fails', async () => {
    const name = leakGuard.track(generateTestName('mariadb-test-reset'))
    const engine = getEngine(ENGINE)
    await branchManager.createBranch({
      source: containerName,
      name,
      port: testPorts[2],
    })
    const config = (await containerManager.getConfig(name))!
    const path = paths.getContainerPath(name, { engine: ENGINE })
    // Every MariaDB container shares it: only this branch's entries are ours.
    const keptRoot = join(dirname(path), '.reset-backups')
    const keptEntries = async () =>
      (await readdir(keptRoot)).filter((entry) => entry.startsWith(`${name}-`))
    await runScriptSQL(name, 'CREATE TABLE only_here (id INT)', DATABASE)
    const isBack = async () => {
      const { rows } = await engine.executeQuery(
        config,
        'SELECT COUNT(*) AS n FROM only_here',
      )
      assertEqual(Number(rows[0].n), 0, 'The old branch should answer')
      assertDeepEqual(
        await containerManager.getConfig(name),
        config,
        'The branch should keep its settings',
      )
      const parent = await processManager.isRunning(containerName, {
        engine: ENGINE,
      })
      assert(parent, 'The parent should be running')
    }

    // The branch cannot even be moved aside; the parent is already stopped.
    await mkdir(keptRoot, { recursive: true })
    const aside = `${keptRoot}-${name}`
    await rename(keptRoot, aside)
    try {
      await writeFile(keptRoot, 'in the way')
      await rejects(branchManager.resetBranch(name), {
        code: 'branch_reset_failed',
      })
    } finally {
      await rm(keptRoot, { force: true })
      await rename(aside, keptRoot)
    }
    await isBack()

    const copy = containerManager.copyContainerData.bind(containerManager)
    containerManager.copyContainerData = async () => {
      throw new Error('injected copy failure')
    }
    try {
      await rejects(branchManager.resetBranch(name), {
        code: 'branch_reset_failed',
      })
    } finally {
      containerManager.copyContainerData = copy
    }
    await isBack()

    // The new copy does not start, and its server stays behind.
    const start = engine.start.bind(engine)
    let refuse = () =>
      !existsSync(join(path, 'data', DATABASE, 'only_here.frm'))
    engine.start = async (target, ...rest) => {
      const started = await start(target, ...rest)
      if (target.name === name && refuse())
        throw new Error('injected start failure')
      return started
    }
    try {
      await rejects(branchManager.resetBranch(name), {
        code: 'branch_reset_failed',
      })
      await isBack()
      assertEqual((await keptEntries()).length, 0, 'Nothing should be left')

      // The old branch does not start either: both folders stay.
      refuse = () => true
      await rejects(branchManager.resetBranch(name), (error: Error) => {
        assertEqual(
          (error as Error & { code?: string }).code,
          'branch_reset_rollback_failed',
          'The error should say that the branch is not back',
        )
        assert(error.message.includes(path), 'The error should name the folder')
        return true
      })
      assertEqual((await keptEntries()).length, 1, 'The copy should stay')
    } finally {
      engine.start = start
    }
    const { rows } = await engine.executeQuery(
      config,
      'SELECT COUNT(*) AS n FROM only_here',
    )
    assertEqual(Number(rows[0].n), 0, 'The old data should be in place')
    for (const entry of await keptEntries())
      await rm(join(keptRoot, entry), { recursive: true, force: true })
    await branchManager.deleteBranch(name)
  })

  it('should create a new container from connection string (dump/restore)', async () => {
    console.log(
      `\n📋 Creating container "${clonedContainerName}" from connection string...`,
    )

    const sourceConnectionString = getConnectionString(
      ENGINE,
      testPorts[0],
      DATABASE,
    )

    // Create container
    await containerManager.create(clonedContainerName, {
      engine: ENGINE,
      version: DEFAULT_VERSION,
      port: testPorts[1],
      database: DATABASE,
    })

    // Initialize and start
    const engine = getEngine(ENGINE)
    await engine.initDataDir(clonedContainerName, DEFAULT_VERSION, {
      superuser: 'root',
    })

    const config = await containerManager.getConfig(clonedContainerName)
    assert(config !== null, 'Cloned container config should exist')

    await engine.start(config!)
    await containerManager.updateConfig(clonedContainerName, {
      status: 'running',
    })

    // Wait for ready
    const ready = await waitForReady(ENGINE, testPorts[1])
    assert(ready, 'Cloned MariaDB should be ready')

    // Create database
    await engine.createDatabase(config!, DATABASE)

    // Dump from source and restore to target
    const { tmpdir } = await import('os')
    const dumpPath = join(tmpdir(), `mariadb-test-dump-${Date.now()}.sql`)

    await engine.dumpFromConnectionString(sourceConnectionString, dumpPath)
    await engine.restore(config!, dumpPath, {
      database: DATABASE,
      createDatabase: false,
    })

    // Clean up dump file
    const { rm } = await import('fs/promises')
    await rm(dumpPath, { force: true })

    console.log('   ✓ Container created from connection string')
  })

  it('should verify restored data matches source', async () => {
    console.log(`\n🔍 Verifying restored data...`)

    const rowCount = await getRowCount(
      ENGINE,
      testPorts[1],
      DATABASE,
      'test_user',
    )
    assertEqual(
      rowCount,
      EXPECTED_ROW_COUNT,
      'Restored data should have same row count',
    )

    console.log(`   ✓ Verified ${rowCount} rows in restored container`)
  })

  // ============================================
  // Backup Format Tests
  // ============================================

  it('should backup to SQL format (.sql)', async () => {
    console.log(`\n📦 Testing SQL format backup (.sql)...`)

    const engine = getEngine(ENGINE)
    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Container config should exist')

    const { tmpdir } = await import('os')
    const backupPath = join(tmpdir(), `mariadb-sql-backup-${Date.now()}.sql`)

    const result = await engine.backup(config!, backupPath, {
      database: DATABASE,
      format: 'sql',
    })

    assert(result.path === backupPath, 'Backup path should match')
    assert(result.format === 'sql', 'Format should be sql')
    assert(result.size > 0, 'Backup should have content')

    // Verify file contains SQL statements
    const { readFile } = await import('fs/promises')
    const content = await readFile(backupPath, 'utf-8')
    assert(
      content.includes('CREATE TABLE'),
      'Backup should contain CREATE TABLE',
    )
    assert(
      content.includes('test_user'),
      'Backup should contain test_user table',
    )

    // Clean up
    const { rm } = await import('fs/promises')
    await rm(backupPath, { force: true })

    console.log(`   ✓ SQL backup created with ${result.size} bytes`)
  })

  it('clean restore (--into-existing semantics) REPLACES contents into the live DB without dropping it', async () => {
    console.log(`\n♻️  Testing in-place restore (replace, not merge)...`)

    const engine = getEngine(ENGINE)
    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Container config should exist')

    // Capture current state and back it up (SQL - the format the cloud pins for
    // MariaDB). The dump carries DROP TABLE IF EXISTS (mariadb-dump default), so
    // replaying it REPLACES each table in place - no engine `clean` flag needed.
    const before = await executeQuery(
      containerName,
      'SELECT COUNT(*) AS n FROM test_user',
      DATABASE,
    )
    const beforeCount = Number(before.rows[0].n)

    const { tmpdir } = await import('os')
    const { readFile, rm } = await import('fs/promises')
    const backupPath = join(tmpdir(), `mariadb-into-existing-${Date.now()}.sql`)
    try {
      await engine.backup(config!, backupPath, {
        database: DATABASE,
        format: 'sql',
      })

      // The self-clean mechanism that makes an in-place replay a faithful replace.
      const dumpText = await readFile(backupPath, 'utf-8')
      assert(
        dumpText.includes('DROP TABLE IF EXISTS'),
        'mariadb-dump should emit DROP TABLE IF EXISTS (self-clean on replay)',
      )

      // Diverge the LIVE database: add a row NOT in the backup.
      await executeQuery(
        containerName,
        "INSERT INTO test_user (name, email) VALUES ('Zed Extra', 'zed@example.com')",
        DATABASE,
      )
      const diverged = await executeQuery(
        containerName,
        'SELECT COUNT(*) AS n FROM test_user',
        DATABASE,
      )
      assertEqual(
        Number(diverged.rows[0].n),
        beforeCount + 1,
        'live DB should have diverged from the backup',
      )

      // Restore INTO the existing database (createDatabase:false -> no DROP
      // DATABASE). The dump's own DROP TABLE IF EXISTS replaces the table in place.
      const result = await engine.restore(config!, backupPath, {
        database: DATABASE,
        createDatabase: false,
        clean: true,
      })
      assert(
        result.code === 0 && !result.stderr?.includes('FATAL'),
        'restore should exit 0 with no fatal error',
      )
      assertEqual(
        result.diagnostics?.restoreErrorCount ?? 0,
        0,
        'a clean restore reports no object errors',
      )

      // Extra row gone -> contents REPLACED, not merged.
      const after = await executeQuery(
        containerName,
        'SELECT COUNT(*) AS n FROM test_user',
        DATABASE,
      )
      assertEqual(
        Number(after.rows[0].n),
        beforeCount,
        'in-place restore should replace contents (extra row gone), not merge',
      )

      console.log(
        `   ✓ In-place restore replaced contents (${beforeCount} rows) without dropping the database`,
      )
    } finally {
      await rm(backupPath, { force: true })
    }
  })

  it('should backup to compressed format (.sql.gz)', async () => {
    console.log(`\n📦 Testing compressed format backup (.sql.gz)...`)

    const engine = getEngine(ENGINE)
    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Container config should exist')

    const { tmpdir } = await import('os')
    const backupPath = join(
      tmpdir(),
      `mariadb-dump-backup-${Date.now()}.sql.gz`,
    )

    const result = await engine.backup(config!, backupPath, {
      database: DATABASE,
      format: 'compressed',
    })

    assert(result.path === backupPath, 'Backup path should match')
    assert(result.format === 'compressed', 'Format should be compressed')
    assert(result.size > 0, 'Backup should have content')

    // Verify file is gzipped (starts with gzip magic bytes 1f 8b)
    const { readFile } = await import('fs/promises')
    const buffer = await readFile(backupPath)
    assert(
      buffer[0] === 0x1f && buffer[1] === 0x8b,
      'Backup should have gzip header',
    )

    // Clean up
    const { rm } = await import('fs/promises')
    await rm(backupPath, { force: true })

    console.log(`   ✓ Compressed backup created with ${result.size} bytes`)
  })

  it('should restore from compressed format and verify data', async () => {
    console.log(`\n📥 Testing compressed format restore...`)

    const engine = getEngine(ENGINE)
    const config = await containerManager.getConfig(clonedContainerName)
    assert(config !== null, 'Container config should exist')

    // Create compressed backup from source
    const sourceConfig = await containerManager.getConfig(containerName)
    assert(sourceConfig !== null, 'Source config should exist')

    const { tmpdir } = await import('os')
    const backupPath = join(tmpdir(), `mariadb-gz-restore-${Date.now()}.sql.gz`)

    const backupResult = await engine.backup(sourceConfig!, backupPath, {
      database: DATABASE,
      format: 'compressed',
    })
    console.log(`   Backup created: ${backupResult.size} bytes`)

    // Create a new database in cloned container for restore test
    const testDb = 'restore_test_db'
    await engine.createDatabase(config!, testDb)
    console.log(`   Database ${testDb} created`)

    // Restore compressed backup to new database
    const restoreResult = await engine.restore(config!, backupPath, {
      database: testDb,
      createDatabase: false,
    })
    console.log(
      `   Restore result: code=${restoreResult.code}, stderr=${restoreResult.stderr || 'none'}`,
    )

    // Check restore result for errors
    if (restoreResult.code !== 0 && restoreResult.code !== undefined) {
      throw new Error(
        `Restore failed with code ${restoreResult.code}: ${restoreResult.stderr}`,
      )
    }

    // Verify data was restored
    const rowCount = await getRowCount(
      ENGINE,
      testPorts[1],
      testDb,
      'test_user',
    )
    assertEqual(
      rowCount,
      EXPECTED_ROW_COUNT,
      'Restored data should match source',
    )

    // Clean up
    const { rm } = await import('fs/promises')
    await rm(backupPath, { force: true })

    console.log(`   ✓ Compressed restore verified with ${rowCount} rows`)
  })

  it('should stop and delete the restored container', async () => {
    console.log(`\n🗑️  Deleting restored container "${clonedContainerName}"...`)

    const config = await containerManager.getConfig(clonedContainerName)
    assert(config !== null, 'Container config should exist')

    const engine = getEngine(ENGINE)
    await engine.stop(config!)

    // Wait for the container to be fully stopped
    const stopped = await waitForStopped(clonedContainerName, ENGINE)
    assert(stopped, 'Container should be fully stopped before delete')

    await containerManager.delete(clonedContainerName, { force: true })

    // Verify filesystem is cleaned up
    const exists = containerDataExists(clonedContainerName, ENGINE)
    assert(!exists, 'Container data directory should be deleted')

    // Verify not in container list
    const containers = await containerManager.list()
    const found = containers.find((c) => c.name === clonedContainerName)
    assert(!found, 'Container should not be in list')

    console.log('   ✓ Container deleted and filesystem cleaned up')
  })

  it('should modify data using runScript inline SQL', async () => {
    console.log(
      `\n✏️  Deleting one row using engine.runScript with inline SQL...`,
    )

    await runScriptSQL(
      containerName,
      "DELETE FROM test_user WHERE email = 'eve@example.com'",
      DATABASE,
    )

    const rowCount = await getRowCount(
      ENGINE,
      testPorts[0],
      DATABASE,
      'test_user',
    )
    assertEqual(rowCount, EXPECTED_ROW_COUNT - 1, 'Should have one less row')

    console.log(
      `   ✓ Row deleted using engine.runScript, now have ${rowCount} rows`,
    )
  })

  it('should stop, rename container, and change port', async () => {
    console.log(`\n📝 Renaming container and changing port...`)

    const config = await containerManager.getConfig(containerName)
    assert(config !== null, 'Container config should exist')

    // Stop the container
    const engine = getEngine(ENGINE)
    await engine.stop(config!)
    await containerManager.updateConfig(containerName, { status: 'stopped' })

    // Wait for the container to be fully stopped (PID file removed)
    // This is important because rename() checks isRunning() before proceeding
    const stopped = await waitForStopped(containerName, ENGINE)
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
      `   ✓ Renamed to "${renamedContainerName}" on port ${testPorts[2]}`,
    )
  })

  it('should verify data persists after rename', async () => {
    console.log(`\n🔍 Verifying data persists after rename...`)

    const config = await containerManager.getConfig(renamedContainerName)
    assert(config !== null, 'Container config should exist')

    // Start the renamed container
    const engine = getEngine(ENGINE)
    await engine.start(config!)
    await containerManager.updateConfig(renamedContainerName, {
      status: 'running',
    })

    // Wait for ready
    const ready = await waitForReady(ENGINE, testPorts[2])
    assert(ready, 'Renamed MariaDB should be ready')

    // Verify row count reflects deletion
    const rowCount = await getRowCount(
      ENGINE,
      testPorts[2],
      DATABASE,
      'test_user',
    )
    assertEqual(
      rowCount,
      EXPECTED_ROW_COUNT - 1,
      'Row count should persist after rename',
    )

    console.log(`   ✓ Data persisted: ${rowCount} rows`)
  })

  it('refuses a conflicting start or stop and preserves the listening database', async () => {
    await containerManager.create(portConflictContainerName, {
      engine: ENGINE,
      version: DEFAULT_VERSION,
      port: testPorts[2],
      database: 'conflictdb',
    })
    const engine = getEngine(ENGINE)
    await engine.initDataDir(portConflictContainerName, DEFAULT_VERSION, {
      superuser: 'root',
    })
    const config = await containerManager.getConfig(portConflictContainerName)
    assert(config !== null, 'Conflicting container should exist')
    await rejects(engine.start(config!), /already in use/)
    await rejects(engine.stop(config!), StopRefusedError)
    assertEqual(
      await getRowCount(ENGINE, testPorts[2], DATABASE, 'test_user'),
      EXPECTED_ROW_COUNT - 1,
      'The original server should still serve its data',
    )
  })

  it('should show warning when starting already running container', async () => {
    console.log(`\n⚠️  Testing start on already running container...`)

    const running = await processManager.isRunning(renamedContainerName, {
      engine: ENGINE,
    })
    assert(running, 'Container should already be running')

    const config = await containerManager.getConfig(renamedContainerName)
    assert(config !== null, 'Container config should exist')

    const engine = getEngine(ENGINE)

    // This should complete without throwing (idempotent behavior)
    await engine.start(config!)

    const stillRunning = await processManager.isRunning(renamedContainerName, {
      engine: ENGINE,
    })
    assert(
      stillRunning,
      'Container should still be running after duplicate start',
    )

    console.log(
      '   ✓ Container is already running (duplicate start handled gracefully)',
    )
  })

  it('should show warning when stopping already stopped container', async () => {
    console.log(`\n⚠️  Testing stop on already stopped container...`)

    const config = await containerManager.getConfig(renamedContainerName)
    assert(config !== null, 'Container config should exist')

    const engine = getEngine(ENGINE)
    await engine.stop(config!)
    await containerManager.updateConfig(renamedContainerName, {
      status: 'stopped',
    })

    // Wait for the container to be fully stopped
    const stopped = await waitForStopped(renamedContainerName, ENGINE)
    assert(stopped, 'Container should be fully stopped')
    await containerManager.delete(portConflictContainerName, { force: true })

    const running = await processManager.isRunning(renamedContainerName, {
      engine: ENGINE,
    })
    assert(!running, 'Container should be stopped')

    console.log('   ✓ Container is already stopped (would show warning in CLI)')
  })

  it(
    'clears a socket left by a dead server before stop and start',
    { skip: process.platform === 'win32' },
    async () => {
      const config = await containerManager.getConfig(renamedContainerName)
      assert(config !== null, 'Container config should exist')
      const engine = getEngine(ENGINE)
      const socket = join(
        paths.getContainerPath(renamedContainerName, { engine: ENGINE }),
        'mysql.sock',
      )
      // An aborted or killed mariadbd leaves its socket file behind.
      async function leaveDeadSocket(): Promise<void> {
        const child = spawn(
          process.execPath,
          [
            '-e',
            `require('net').createServer().listen(${JSON.stringify(socket)}, () => process.kill(process.pid, 'SIGKILL'))`,
          ],
          { stdio: 'ignore' },
        )
        await once(child, 'exit')
        assert(existsSync(socket), 'The dead server should leave its socket')
      }

      await leaveDeadSocket()
      await engine.stop(config!)
      assert(!existsSync(socket), 'Stop should remove the stale socket')

      await leaveDeadSocket()
      await engine.start(config!)
      assert(
        (await engine.status(config!)).running,
        'Start should replace the stale socket with a running server',
      )
      await engine.stop(config!)
    },
  )

  it('should delete container with --force', async () => {
    console.log(`\n🗑️  Force deleting container "${renamedContainerName}"...`)

    await containerManager.delete(renamedContainerName, { force: true })

    // Verify filesystem cleaned up
    const exists = containerDataExists(renamedContainerName, ENGINE)
    assert(!exists, 'Container data directory should be deleted')

    // Verify not in list
    const containers = await containerManager.list()
    const found = containers.find((c) => c.name === renamedContainerName)
    assert(!found, 'Container should not be in list')

    console.log('   ✓ Container force deleted')
  })

  it('should backup and restore with password-authenticated local root credentials', async () => {
    console.log(
      `\n🔐 Testing auth-aware MariaDB backup/restore on local containers...`,
    )

    const [sourcePort, targetPort] = await findConsecutiveFreePorts(
      2,
      TEST_PORTS.mariadb.base + 40,
    )
    const sourceName = generateTestName('mariadb-auth-test-source')
    const targetName = generateTestName('mariadb-auth-test-target')
    const sourcePassword = 'sourcepass123'
    const targetPassword = 'targetpass456'
    const { tmpdir } = await import('os')
    const { mkdir, rm, writeFile } = await import('fs/promises')
    const backupPath = join(
      tmpdir(),
      `mariadb-auth-backup-${Date.now()}.sql.gz`,
    )
    const engine = getEngine(ENGINE)

    const writeDefaultCredentialFile = async (
      containerName: string,
      port: number,
      password: string,
    ) => {
      const credentialsDir = join(
        paths.getContainerPath(containerName, { engine: ENGINE }),
        'credentials',
      )
      await mkdir(credentialsDir, { recursive: true })
      const connectionString = `mysql://root:${encodeURIComponent(password)}@127.0.0.1:${port}/${DATABASE}`
      await writeFile(
        join(credentialsDir, '.env.spindb'),
        [
          'DB_USER=root',
          `DB_PASSWORD=${password}`,
          'DB_HOST=127.0.0.1',
          `DB_PORT=${port}`,
          `DB_NAME=${DATABASE}`,
          `DB_URL=${connectionString}`,
          '',
        ].join('\n'),
        'utf-8',
      )
    }

    const waitForAuthedReady = async (
      containerName: string,
      timeoutMs = 30000,
    ) => {
      const start = Date.now()
      let lastError: string | null = null

      while (Date.now() - start < timeoutMs) {
        try {
          const config = await containerManager.getConfig(containerName)
          if (config) {
            const result = await engine.executeQuery(config, 'SELECT 1 AS ok', {
              database: DATABASE,
            })
            if (result.rowCount === 1) {
              return { ready: true, lastError: null }
            }
          }
        } catch (error) {
          lastError =
            error instanceof Error ? error.message : 'unknown auth-ready error'
        }

        await new Promise((resolve) => setTimeout(resolve, 200))
      }

      return { ready: false, lastError }
    }

    const enableRootPasswordAuth = async (
      containerName: string,
      port: number,
      password: string,
    ) => {
      await runScriptSQL(
        containerName,
        [
          `CREATE USER IF NOT EXISTS 'root'@'%' IDENTIFIED BY '${password}'`,
          `ALTER USER 'root'@'%' IDENTIFIED BY '${password}'`,
          `ALTER USER 'root'@'localhost' IDENTIFIED BY '${password}'`,
          "GRANT ALL PRIVILEGES ON *.* TO 'root'@'%' WITH GRANT OPTION",
          "GRANT ALL PRIVILEGES ON *.* TO 'root'@'localhost' WITH GRANT OPTION",
          'FLUSH PRIVILEGES',
        ].join('; ') + ';',
      )

      await writeDefaultCredentialFile(containerName, port, password)

      const config = await containerManager.getConfig(containerName)
      assert(
        config !== null,
        'Container config should exist before auth restart',
      )
      await engine.stop(config!)
      await containerManager.updateConfig(containerName, { status: 'stopped' })
      const stopped = await waitForStopped(containerName, ENGINE)
      assert(stopped, 'Container should stop before auth restart')

      const stoppedConfig = await containerManager.getConfig(containerName)
      assert(stoppedConfig !== null, 'Stopped config should exist')
      await engine.start(stoppedConfig!)
      await containerManager.updateConfig(containerName, { status: 'running' })
      const { ready, lastError } = await waitForAuthedReady(containerName)
      assert(
        ready,
        `MariaDB should be ready with password auth${lastError ? ` (${lastError})` : ''}`,
      )
    }

    try {
      await containerManager.create(sourceName, {
        engine: ENGINE,
        version: DEFAULT_VERSION,
        port: sourcePort,
        database: DATABASE,
      })
      await engine.initDataDir(sourceName, DEFAULT_VERSION, {
        superuser: 'root',
      })

      const sourceConfig = await containerManager.getConfig(sourceName)
      assert(sourceConfig !== null, 'Source config should exist')
      await engine.start(sourceConfig!)
      await containerManager.updateConfig(sourceName, { status: 'running' })
      assert(
        await waitForReady(ENGINE, sourcePort),
        'Source MariaDB should be ready',
      )
      await engine.createDatabase(sourceConfig!, DATABASE)
      await runScriptFile(sourceName, SEED_FILE, DATABASE)

      await enableRootPasswordAuth(sourceName, sourcePort, sourcePassword)

      await containerManager.create(targetName, {
        engine: ENGINE,
        version: DEFAULT_VERSION,
        port: targetPort,
        database: DATABASE,
      })
      await engine.initDataDir(targetName, DEFAULT_VERSION, {
        superuser: 'root',
      })

      const targetConfig = await containerManager.getConfig(targetName)
      assert(targetConfig !== null, 'Target config should exist')
      await engine.start(targetConfig!)
      await containerManager.updateConfig(targetName, { status: 'running' })
      assert(
        await waitForReady(ENGINE, targetPort),
        'Target MariaDB should be ready',
      )
      await engine.createDatabase(targetConfig!, DATABASE)

      await enableRootPasswordAuth(targetName, targetPort, targetPassword)

      const authedSource = await containerManager.getConfig(sourceName)
      assert(authedSource !== null, 'Authed source config should exist')
      await engine.backup(authedSource!, backupPath, {
        database: DATABASE,
        format: 'compressed',
      })

      const authedTarget = await containerManager.getConfig(targetName)
      assert(authedTarget !== null, 'Authed target config should exist')
      const restoreResult = await engine.restore(authedTarget!, backupPath, {
        database: DATABASE,
      })
      assert(
        restoreResult.code === 0 || restoreResult.code === undefined,
        `Restore should succeed, got code ${restoreResult.code}`,
      )

      const verifyResult = await engine.executeQuery(
        authedTarget!,
        'SELECT COUNT(*) AS count FROM test_user',
        { database: DATABASE },
      )
      assertEqual(
        String(verifyResult.rows[0]?.count),
        String(EXPECTED_ROW_COUNT),
        'Restored MariaDB row count should match source under password auth',
      )
    } finally {
      await rm(backupPath, { force: true }).catch(() => {})
      await containerManager.delete(sourceName, { force: true }).catch(() => {})
      await containerManager.delete(targetName, { force: true }).catch(() => {})
    }
  })

  it('should have no test containers remaining', async () => {
    console.log(`\n✅ Verifying no test containers remain...`)

    const containers = await containerManager.list()
    const testContainers = containers.filter((c) => c.name.includes('-test'))

    assertEqual(testContainers.length, 0, 'No test containers should remain')

    console.log('   ✓ All test containers cleaned up')
  })
})

// Kept outside the main suite so its "no test containers remaining" check is
// unaffected; this block owns and tears down its own container.
describe('MariaDB dropped primary database', () => {
  const leakGuard = createContainerLeakGuard()

  after(async () => {
    await leakGuard.cleanup()
  })

  it('reports created, present, recreated, and missing, and refuses a backup of the dropped database', async () => {
    console.log(`\n🕳️  Testing a dropped primary database...`)
    const name = leakGuard.track(generateTestName('mariadb-test-primary'))
    const [port] = await findConsecutiveFreePorts(
      1,
      TEST_PORTS.mariadb.base + 110,
    )
    await runDroppedPrimaryScenario({
      engine: ENGINE,
      version: DEFAULT_VERSION,
      port,
      name,
      adminDatabase: 'mysql',
    })
    console.log('   ✓ start and backup report the dropped primary')
  })
})
