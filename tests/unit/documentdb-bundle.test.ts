import type { ContainerConfig } from '../../types'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { existsSync, readFileSync } from 'fs'
import { spawn } from 'child_process'
import { paths } from '../../config/paths'
import { processManager } from '../../core/process-manager'
import { readLivePid } from '../../core/process-liveness'
import { setTimeout as delay } from 'timers/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { getEngine, listEngines } from '../../engines'
import { platformService } from '../../core/platform-service'
import { supportsDocumentDBPlatform } from '../../engines/documentdb/binary-urls'
import { Arch, Engine, Platform } from '../../types'
import { describeFailedStart } from '../../engines/documentdb'
import {
  DocumentDBNativeRuntime,
  verifyDocumentDBBundle,
} from '../../engines/documentdb/native-runtime'

describe('DocumentDB failed start message', () => {
  it('gives the reason without the credentials of the client URI', () => {
    const message = describeFailedStart({
      port: 27020,
      listening: true,
      lastPingError:
        'connect failed:\n mongodb://spindb:s3cret@127.0.0.1:27020/admin refused',
    })
    assert.match(
      message,
      /last check: connect failed: mongodb:\/\/127\.0\.0\.1/,
    )
    assert.doesNotMatch(message, /s3cret/)
  })
})

describe('DocumentDB exact bundle validation', () => {
  it('refuses absent provenance instead of assigning the current default', async () => {
    const root = await mkdtemp(join(tmpdir(), 'docdb-pin-'))
    try {
      await assert.rejects(verifyDocumentDBBundle(root, '1.0.0'), /ENOENT/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses mixed versions and incomplete bundles before executing binaries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'docdb-pin-'))
    const metadata = {
      name: 'documentdb',
      version: '1.0.0',
      components: {
        documentdb: '1.0.0',
        gateway: '1.0.0',
        postgresql: '17.11',
      },
    }
    const write = async (value: unknown) =>
      writeFile(join(root, '.hostdb-metadata.json'), JSON.stringify(value))
    try {
      await write({ ...metadata, version: '2.0.0' })
      await assert.rejects(
        verifyDocumentDBBundle(root, '1.0.0'),
        /metadata does not match/,
      )
      await write({
        ...metadata,
        components: { ...metadata.components, gateway: '0.1.0' },
      })
      await assert.rejects(
        verifyDocumentDBBundle(root, '1.0.0'),
        /metadata does not match/,
      )
      await write(metadata)
      await mkdir(join(root, 'bin'))
      await assert.rejects(
        verifyDocumentDBBundle(root, '1.0.0'),
        /missing postgres/,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('DocumentDB platform discovery', () => {
  it('refuses a platform when the exact artifact is absent from the pinned HostDB snapshot', () => {
    assert.equal(
      supportsDocumentDBPlatform(Platform.Darwin, Arch.ARM64, '9.9.9'),
      false,
    )
  })
  it('offers standalone DocumentDB on Linux and macOS ARM64', (context) => {
    const original = platformService.getPlatformInfo()
    for (const arch of ['x64', 'arm64'] as const) {
      for (const platform of [
        Platform.Linux,
        Platform.Darwin,
        Platform.Win32,
      ]) {
        const mocked = context.mock.method(
          platformService,
          'getPlatformInfo',
          () => ({ ...original, platform, arch }),
        )
        try {
          assert.equal(
            listEngines().some((engine) => engine.name === Engine.DocumentDB),
            platform === Platform.Linux ||
              (platform === Platform.Darwin && arch === 'arm64'),
            `${platform}-${arch}`,
          )
        } finally {
          mocked.mock.restore()
        }
      }
    }
  })
})

it(
  'supports a Cloud UUID path without exceeding the private socket limit',
  { skip: process.platform !== 'linux' },
  () => {
    const runtime = new DocumentDBNativeRuntime({
      bundlePath: '/tmp/bundle',
      containerPath:
        '/home/layerbase/.spindb/containers/documentdb/cloud_00000000-0000-0000-0000-000000000000',
      version: '1.0.0',
      port: 27019,
    })
    assert.ok(Buffer.byteLength(runtime.socketPath) + 15 < 108)
  },
)

it('refuses database-scoped grants instead of silently granting global access', async () => {
  const engine = getEngine(Engine.DocumentDB)
  await assert.rejects(
    engine.createUser({ name: 'fixture', database: 'app' } as ContainerConfig, {
      username: 'fixture',
      password: 'not-a-real-secret',
      database: 'app',
    }),
    /requires --database admin/,
  )
})

// Fake bundle whose pg_ctl models the real postmaster.pid lock: a start
// against a live backend fails, the way it did on every wake of a DocumentDB
// whose gateway had died.
async function halfUpFixture(root: string) {
  const bundle = join(root, 'bundle')
  const container = join(root, 'containers/documentdb/fixture')
  const data = join(container, 'data')
  const bin = join(bundle, 'bin')
  await mkdir(bin, { recursive: true })
  await mkdir(data, { recursive: true })
  const metadata = {
    name: 'documentdb',
    version: '1.2.0',
    components: { postgresql: '17.11', documentdb: '1.2.0', gateway: '1.2.0' },
  }
  await writeFile(
    join(bundle, '.hostdb-metadata.json'),
    JSON.stringify(metadata),
  )
  await writeFile(
    join(data, '.spindb-documentdb-runtime.json'),
    JSON.stringify(metadata),
  )
  const script = (body: string) => `#!/bin/sh\n${body}\n`
  const tools: Record<string, string> = {
    postgres: 'echo "postgres (PostgreSQL) 17.11"',
    documentdb_gateway: [
      'if [ "$1" = --version ]; then echo "documentdb_gateway 1.2.0"; exit 0; fi',
      'exec sleep 60',
    ].join('\n'),
    pg_ctl: [
      `echo "$1" >> "${join(root, 'pg_ctl.log')}"`,
      'pidfile="$3/postmaster.pid"',
      'pid=$(head -n 1 "$pidfile" 2>/dev/null)',
      'case "$1" in',
      '  start)',
      '    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then',
      '      echo "FATAL: lock file \\"postmaster.pid\\" already exists" >&2; exit 1',
      '    fi',
      '    sleep 60 </dev/null >/dev/null 2>&1 &',
      '    echo $! > "$pidfile"; exit 0 ;;',
      '  stop)',
      '    if [ -n "$pid" ] && kill "$pid" 2>/dev/null; then rm -f "$pidfile"; exit 0; fi',
      '    echo "pg_ctl: no server running"; exit 3 ;;',
      '  status) echo "pg_ctl: no server running"; exit 3 ;;',
      'esac',
    ].join('\n'),
  }
  for (const tool of ['initdb', 'psql', 'pg_dump', 'pg_restore'])
    tools[tool] = 'exit 0'
  for (const [tool, body] of Object.entries(tools))
    await writeFile(join(bin, tool), script(body), { mode: 0o755 })
  return { bundle, container, data }
}

function killPidFile(path: string) {
  try {
    process.kill(Number(readFileSync(path, 'utf8').trim()), 'SIGKILL')
  } catch {
    // Already gone.
  }
}

describe(
  'DocumentDB half-up recovery',
  { skip: process.platform === 'win32' },
  () => {
    it('start stops a backend whose gateway died and starts both', async () => {
      // Short root: the socket path must fit sockaddr_un (macOS tmpdir does not).
      const root = await mkdtemp('/tmp/ddb-')
      const { bundle, container, data } = await halfUpFixture(root)
      const orphan = spawn('sleep', ['60'], { stdio: 'ignore', cwd: data })
      const orphanExited = new Promise((resolveExit) =>
        orphan.once('exit', resolveExit),
      )
      try {
        await writeFile(join(data, 'postmaster.pid'), `${orphan.pid}\n`)
        // The dead gateway's PID file is left behind, as after a crash.
        await writeFile(join(container, 'documentdb.pid'), '2147483646')
        const runtime = new DocumentDBNativeRuntime({
          bundlePath: bundle,
          containerPath: container,
          version: '1.2.0',
          port: 27019,
        })
        await runtime.start()
        assert.deepEqual(
          readFileSync(join(root, 'pg_ctl.log'), 'utf8').trim().split('\n'),
          ['stop', 'start'],
        )
        // The orphaned backend was stopped, not left holding the lock.
        await Promise.race([
          orphanExited,
          delay(5000).then(() => assert.fail('orphaned backend still running')),
        ])
        assert.ok(
          (await readLivePid(join(container, 'documentdb.pid'))) !== null,
          'gateway started',
        )
      } finally {
        orphan.kill('SIGKILL')
        killPidFile(join(container, 'documentdb.pid'))
        killPidFile(join(data, 'postmaster.pid'))
        await rm(root, { recursive: true, force: true })
      }
    })

    it('an empty gateway PID file (start killed mid-write) is not an error', async () => {
      const root = await mkdtemp('/tmp/ddb-')
      const { bundle, container } = await halfUpFixture(root)
      try {
        await writeFile(join(container, 'documentdb.pid'), '')
        const runtime = new DocumentDBNativeRuntime({
          bundlePath: bundle,
          containerPath: container,
          version: '1.2.0',
          port: 27020,
        })
        await runtime.start()
        assert.ok(
          (await readLivePid(join(container, 'documentdb.pid'))) !== null,
          'gateway started',
        )
      } finally {
        killPidFile(join(container, 'documentdb.pid'))
        killPidFile(join(container, 'data', 'postmaster.pid'))
        await rm(root, { recursive: true, force: true })
      }
    })

    it(
      'never signals a reused postmaster PID that is not this backend',
      { skip: process.platform !== 'linux' },
      async () => {
        const root = await mkdtemp('/tmp/ddb-')
        const { bundle, container, data } = await halfUpFixture(root)
        // Alive, but working somewhere else: another instance's process.
        const stranger = spawn('sleep', ['60'], { stdio: 'ignore', cwd: root })
        try {
          await writeFile(join(data, 'postmaster.pid'), `${stranger.pid}\n`)
          const runtime = new DocumentDBNativeRuntime({
            bundlePath: bundle,
            containerPath: container,
            version: '1.2.0',
            port: 27021,
          })
          await runtime.stop()
          assert.equal(stranger.exitCode, null, 'unrelated process untouched')
          assert.equal(stranger.signalCode, null)
          assert.ok(
            !existsSync(join(data, 'postmaster.pid')),
            'stale postmaster.pid removed',
          )
        } finally {
          stranger.kill('SIGKILL')
          await rm(root, { recursive: true, force: true })
        }
      },
    )

    it('reports a live backend without its gateway as partial, so stop still runs', async () => {
      const root = await mkdtemp(join(tmpdir(), 'docdb-half-up-'))
      const { data } = await halfUpFixture(root)
      const original = paths.containers
      const backend = spawn('sleep', ['60'], { stdio: 'ignore', cwd: data })
      try {
        paths.containers = join(root, 'containers')
        const options = { engine: Engine.DocumentDB }
        assert.equal(
          await processManager.getRunState('fixture', options),
          'stopped',
        )
        await writeFile(join(data, 'postmaster.pid'), `${backend.pid}\n`)
        assert.equal(
          await processManager.getRunState('fixture', options),
          'partial',
        )
        assert.equal(await processManager.isRunning('fixture', options), true)
      } finally {
        paths.containers = original
        backend.kill('SIGKILL')
        await rm(root, { recursive: true, force: true })
      }
    })
  },
)
