import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  acquireLiveBranchLock,
  assertMemoryHeadroom,
  configHasInclude,
  copyOnlineRespContainer,
  isolateRespBranch,
  LIVE_BRANCH_ERROR_CODES,
  readMemoryHeadroom,
  removeStalePins,
  retargetCredentialUrl,
  retargetRespBranchCredentials,
  runFreshBgsave,
  setConfigDirective,
  withoutReplicationSource,
  type RespCommand,
} from '../../engines/redis/online-branch'
import { redisEngine } from '../../engines/redis'
import { cloneDirectory } from '../../core/cow-copy'
import { SpinDBError } from '../../core/error-handler'
import { paths } from '../../config/paths'
import { Engine, type ContainerConfig } from '../../types'

const MIB = 1024 * 1024

function reader(files: Record<string, string>) {
  return async (path: string) => files[path] ?? null
}

describe('live branch memory preflight', () => {
  it('uses cgroup v2 memory.max minus anon', async () => {
    const headroom = await readMemoryHeadroom({
      pid: 7,
      platform: 'linux',
      read: reader({
        '/proc/7/cgroup': '0::/\n',
        '/sys/fs/cgroup/memory.max': `${1536 * MIB}\n`,
        '/sys/fs/cgroup/memory.stat': `anon ${400 * MIB}\nfile 5\n`,
        '/proc/meminfo': `MemAvailable: ${8 * 1024 * 1024} kB\n`,
      }),
    })
    assert.equal(headroom?.availableBytes, 1136 * MIB)
    assert.match(headroom!.source, /cgroup/)
  })

  it('takes the tightest limit on an ancestor cgroup', async () => {
    const headroom = await readMemoryHeadroom({
      pid: 7,
      platform: 'linux',
      read: reader({
        '/proc/7/cgroup': '0::/box/db\n',
        '/sys/fs/cgroup/box/db/memory.max': 'max\n',
        '/sys/fs/cgroup/box/memory.max': `${1024 * MIB}\n`,
        '/sys/fs/cgroup/box/memory.stat': `anon ${900 * MIB}\n`,
      }),
    })
    assert.equal(headroom?.availableBytes, 124 * MIB)
  })

  it('falls back to host MemAvailable with no cgroup limit, and never exceeds it', async () => {
    const unlimited = await readMemoryHeadroom({
      pid: 7,
      platform: 'linux',
      read: reader({
        '/proc/7/cgroup': '0::/\n',
        '/sys/fs/cgroup/memory.max': 'max\n',
        '/proc/meminfo': 'MemTotal: 9 kB\nMemAvailable: 2048 kB\n',
      }),
    })
    assert.deepEqual(unlimited, {
      availableBytes: 2 * MIB,
      source: 'host MemAvailable',
    })

    const hostTighter = await readMemoryHeadroom({
      pid: 7,
      platform: 'linux',
      read: reader({
        '/proc/7/cgroup': '0::/\n',
        '/sys/fs/cgroup/memory.max': `${4096 * MIB}\n`,
        '/sys/fs/cgroup/memory.stat': 'anon 0\n',
        '/proc/meminfo': 'MemAvailable: 1024 kB\n',
      }),
    })
    assert.equal(hostTighter?.availableBytes, 1 * MIB)
  })

  it('reads cgroup v1 limit minus total_rss', async () => {
    const headroom = await readMemoryHeadroom({
      pid: 7,
      platform: 'linux',
      read: reader({
        '/proc/7/cgroup': '4:cpu,cpuacct:/docker/x\n9:memory:/docker/x\n',
        '/sys/fs/cgroup/memory/docker/x/memory.limit_in_bytes': `${512 * MIB}\n`,
        '/sys/fs/cgroup/memory/docker/x/memory.stat': `rss 1\ntotal_rss ${100 * MIB}\n`,
      }),
    })
    assert.equal(headroom?.availableBytes, 412 * MIB)
  })

  it('caps an unlimited cgroup v1 child by its hierarchical limit', async () => {
    const headroom = await readMemoryHeadroom({
      pid: 7,
      platform: 'linux',
      read: reader({
        '/proc/7/cgroup': '9:memory:/docker/x\n',
        '/sys/fs/cgroup/memory/docker/x/memory.limit_in_bytes': `${2 ** 63 - 4096}\n`,
        '/sys/fs/cgroup/memory/docker/x/memory.stat': `hierarchical_memory_limit ${512 * MIB}\ntotal_rss ${100 * MIB}\n`,
      }),
    })
    assert.equal(headroom?.availableBytes, 412 * MIB)
  })

  it('skips the check off Linux', async () => {
    assert.equal(
      await readMemoryHeadroom({
        pid: 7,
        platform: 'darwin',
        read: reader({}),
      }),
      null,
    )
    assert.doesNotThrow(() =>
      assertMemoryHeadroom({
        rssBytes: 10 * 1024 * MIB,
        headroom: null,
        platform: 'darwin',
      }),
    )
  })

  it('refuses on Linux when free memory cannot be read', () => {
    assert.throws(
      () =>
        assertMemoryHeadroom({
          rssBytes: 100 * MIB,
          headroom: null,
          platform: 'linux',
        }),
      (error: unknown) =>
        error instanceof SpinDBError &&
        error.code === LIVE_BRANCH_ERROR_CODES.memoryUnknown,
    )
  })

  it('requires 2 x RSS + 128 MiB and reports the numbers', () => {
    const headroom = { availableBytes: 328 * MIB, source: 'test' }
    assert.doesNotThrow(() =>
      assertMemoryHeadroom({ rssBytes: 100 * MIB, headroom }),
    )
    assert.throws(
      () => assertMemoryHeadroom({ rssBytes: 101 * MIB, headroom }),
      (error: unknown) =>
        error instanceof SpinDBError &&
        error.code === LIVE_BRANCH_ERROR_CODES.insufficientMemory &&
        /330 MiB/.test(error.message) &&
        /328 MiB/.test(error.message) &&
        /not stopped/.test(error.message),
    )
  })
})

/** A scripted server: each INFO persistence call returns the next state. */
function fakeServer(options: {
  states: Array<Record<string, string>>
  bgsave?: Array<string | Error>
}) {
  const calls: string[] = []
  const states = [...options.states]
  const bgsave = [...(options.bgsave ?? ['Background saving started'])]
  let clock = 0
  const command: RespCommand = async (args) => {
    calls.push(args.join(' '))
    if (args[0] === 'INFO') {
      const state = states.length > 1 ? states.shift()! : states[0]
      return Buffer.from(
        Object.entries(state)
          .map(([k, v]) => `${k}:${v}`)
          .join('\r\n'),
      )
    }
    if (args[0] === 'BGSAVE') {
      const reply = bgsave.length > 1 ? bgsave.shift()! : bgsave[0]
      if (reply instanceof Error) throw reply
      return reply
    }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  return {
    calls,
    deps: {
      command,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms
      },
    },
  }
}

const idle = (saves: number, status = 'ok') => ({
  rdb_bgsave_in_progress: '0',
  rdb_saves: String(saves),
  rdb_last_save_time: '100',
  rdb_last_bgsave_status: status,
})
const busy = (saves: number) => ({
  ...idle(saves),
  rdb_bgsave_in_progress: '1',
})

function isSaveRefusal(error: unknown): boolean {
  return (
    error instanceof SpinDBError &&
    error.code === LIVE_BRANCH_ERROR_CODES.saveFailed
  )
}

describe('live branch fresh BGSAVE', () => {
  it('waits out a save already in progress before issuing its own', async () => {
    const server = fakeServer({
      states: [busy(4), busy(4), idle(5), busy(5), idle(6)],
    })
    await runFreshBgsave(server.deps, { timeoutMs: 10_000 })
    const bgsaveAt = server.calls.indexOf('BGSAVE')
    assert.equal(bgsaveAt, 3, 'BGSAVE only after the in-flight save finished')
    assert.equal(server.calls.filter((c) => c === 'BGSAVE').length, 1)
  })

  it('retries when another save forks between the idle check and BGSAVE', async () => {
    const server = fakeServer({
      states: [idle(5), busy(5), idle(6), idle(7)],
      bgsave: [
        new Error('ERR Background save already in progress'),
        'Background saving started',
      ],
    })
    await runFreshBgsave(server.deps, { timeoutMs: 10_000 })
    assert.equal(server.calls.filter((c) => c === 'BGSAVE').length, 2)
  })

  it('refuses when the counter does not advance after our save', async () => {
    const server = fakeServer({ states: [idle(5), idle(5)] })
    await assert.rejects(
      runFreshBgsave(server.deps, { timeoutMs: 10_000 }),
      isSaveRefusal,
    )
  })

  it('refuses a save that finished with status err', async () => {
    const server = fakeServer({ states: [idle(5), busy(6), idle(6, 'err')] })
    await assert.rejects(
      runFreshBgsave(server.deps, { timeoutMs: 10_000 }),
      (error: unknown) =>
        isSaveRefusal(error) &&
        /rdb_last_bgsave_status:err/.test(String(error)),
    )
  })

  it('refuses a failed fork without retrying', async () => {
    const server = fakeServer({
      states: [idle(5)],
      bgsave: [
        new Error('ERR Background save failed: fork: Cannot allocate memory'),
      ],
    })
    await assert.rejects(
      runFreshBgsave(server.deps, { timeoutMs: 10_000 }),
      isSaveRefusal,
    )
    assert.equal(server.calls.filter((c) => c === 'BGSAVE').length, 1)
  })

  it('times out a save that never finishes', async () => {
    const server = fakeServer({ states: [idle(5), busy(5)] })
    await assert.rejects(
      runFreshBgsave(server.deps, { timeoutMs: 1_000 }),
      (error: unknown) =>
        isSaveRefusal(error) && /within 1s/.test(String(error)),
    )
  })

  it('waits for a scheduled save behind an AOF rewrite', async () => {
    const server = fakeServer({
      states: [
        idle(5, 'err'),
        idle(5, 'err'),
        idle(5, 'err'),
        busy(5),
        idle(6),
      ],
      bgsave: ['Background saving scheduled'],
    })
    await runFreshBgsave(server.deps, { timeoutMs: 10_000 })
  })
})

describe('live branch copy cleanup', () => {
  it('removes the pin and the partial target when the copy fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resp-live-'))
    const sourcePath = join(root, 'source')
    const sourceData = join(sourcePath, 'data')
    const targetPath = join(root, 'target')
    const original = paths.getContainerPath
    paths.getContainerPath = (name: string) => join(root, name)
    try {
      await mkdir(sourceData, { recursive: true })
      await mkdir(targetPath)
      await writeFile(join(sourcePath, 'redis.conf'), 'appendonly yes\n')
      await writeFile(join(sourcePath, 'container.json'), '{}')
      await writeFile(join(sourceData, 'dump.rdb'), 'REDIS0011')
      const server = fakeServer({ states: [idle(1), idle(2)] })
      const command: RespCommand = async (args) => {
        if (args[0] === 'INFO' && args[1] === 'server') {
          return Buffer.from('process_id:1')
        }
        if (args[0] === 'INFO' && args[1] === 'memory') {
          return Buffer.from('used_memory:1000\r\nused_memory_rss:1000')
        }
        if (args[0] === 'CONFIG' && args[1] === 'GET') {
          const values: Record<string, string> = {
            dir: sourceData,
            dbfilename: 'dump.rdb',
            appendonly: 'yes',
            'oom-score-adj': 'yes',
          }
          return [Buffer.from(args[2]), Buffer.from(values[args[2]] ?? '')]
        }
        return server.deps.command(args)
      }
      const source = {
        name: 'source',
        engine: Engine.Redis,
        port: 1,
      } as ContainerConfig
      await assert.rejects(
        copyOnlineRespContainer(
          Engine.Redis,
          source,
          { targetPath },
          {
            connect: async () => ({ command, close: () => {} }),
            platform: 'darwin',
            now: server.deps.now,
            sleep: server.deps.sleep,
            copyFile: async () => {
              throw new Error('injected copy failure')
            },
          },
        ),
        (error: unknown) =>
          error instanceof SpinDBError &&
          error.code === LIVE_BRANCH_ERROR_CODES.copyFailed &&
          /injected copy failure/.test(error.message),
      )
      assert.deepEqual(await readdir(sourceData), ['dump.rdb'])
      assert.equal(existsSync(targetPath), false)
    } finally {
      paths.getContainerPath = original
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('live branch stale pin cleanup', () => {
  it('removes only our own pins older than an hour', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'resp-pins-'))
    try {
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
      const files = [
        '.spindb-branch-pin-0123456789ab.rdb',
        '.spindb-branch-pin-ba9876543210.rdb',
        '.spindb-branch-pin-notours.rdb',
        'dump.rdb',
        'appendonly.aof',
      ]
      for (const name of files) {
        await writeFile(join(dir, name), 'x')
        if (name !== '.spindb-branch-pin-ba9876543210.rdb') {
          await utimes(join(dir, name), old, old)
        }
      }
      await mkdir(join(dir, 'appendonlydir'))
      const removed = await removeStalePins(dir)
      assert.deepEqual(removed, [
        join(dir, '.spindb-branch-pin-0123456789ab.rdb'),
      ])
      assert.deepEqual((await readdir(dir)).sort(), [
        '.spindb-branch-pin-ba9876543210.rdb',
        '.spindb-branch-pin-notours.rdb',
        'appendonly.aof',
        'appendonlydir',
        'dump.rdb',
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('live branch config and credentials', () => {
  it('forces a single directive line', () => {
    const config = 'port 1\nappendonly yes\n# appendonly yes\nAPPENDONLY yes\n'
    const next = setConfigDirective(config, 'appendonly', 'no')
    assert.equal(next.match(/^appendonly no$/gm)?.length, 1)
    assert.doesNotMatch(next, /^appendonly yes/im)
    assert.match(next, /# appendonly yes/)
    assert.equal(
      setConfigDirective('port 1', 'appendonly', 'no'),
      'port 1\nappendonly no\n',
    )
  })

  it('removes the upstream of a copied replica', () => {
    assert.equal(
      withoutReplicationSource(
        'port 1\n# replicaof a 1\nreplicaof 10.0.0.1 6379\n"slaveof" b 2\nmasterauth x\n',
      ),
      'port 1\n# replicaof a 1\nmasterauth x\n',
    )
  })

  it('points local credential URLs at the branch port', () => {
    assert.equal(
      retargetCredentialUrl('127.0.0.1:6379', 6380),
      '127.0.0.1:6380',
    )
    assert.equal(
      retargetCredentialUrl('redis://u:p%40ss@127.0.0.1:6379/0', 6380),
      'redis://u:p%40ss@127.0.0.1:6380/0',
    )
    assert.equal(
      retargetCredentialUrl('redis://u:p@db.example.com:6379/0', 6380),
      'redis://u:p@db.example.com:6379/0',
    )
    assert.equal(
      retargetCredentialUrl('redis://u:p@10.0.0.5:6379/0', 6380, {
        bindAddress: '10.0.0.5',
      }),
      'redis://u:p@10.0.0.5:6380/0',
    )
    assert.equal(
      retargetCredentialUrl('redis://u:p@0.0.0.0:6379/0', 6380),
      'redis://u:p@0.0.0.0:6380/0',
    )
  })
})

describe('live branch lock', () => {
  it('never takes over a lock whose holder is alive, however old', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resp-lock-'))
    const lockPath = join(root, 'live.lock')
    try {
      await writeFile(lockPath, '999\n')
      await assert.rejects(
        acquireLiveBranchLock({
          lockPath,
          pid: 111,
          isAlive: () => true,
          now: () => Date.now() + 24 * 3_600_000,
          waitMs: 0,
        }),
        (error: unknown) =>
          error instanceof SpinDBError &&
          error.code === LIVE_BRANCH_ERROR_CODES.busy,
      )
      assert.equal((await readFile(lockPath, 'utf8')).trim(), '999')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('makes a second live branch wait, then refuse with branch_live_busy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resp-lock-'))
    const lockPath = join(root, 'live.lock')
    try {
      let clock = 0
      const clockDeps = {
        lockPath,
        isAlive: () => true,
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms
        },
      }
      const release = await acquireLiveBranchLock({ ...clockDeps, pid: 111 })
      await assert.rejects(
        acquireLiveBranchLock({ ...clockDeps, pid: 222, waitMs: 2000 }),
        (error: unknown) =>
          error instanceof SpinDBError &&
          error.code === LIVE_BRANCH_ERROR_CODES.busy &&
          /not stopped/.test(error.message),
      )
      assert.ok(clock >= 2000, 'the second request waited before refusing')
      await release()
      const second = await acquireLiveBranchLock({ ...clockDeps, pid: 222 })
      assert.equal((await readFile(lockPath, 'utf8')).trim(), '222')
      await second()
      assert.equal(existsSync(lockPath), false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('takes over a lock whose process is gone, and never removes another holder', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resp-lock-'))
    const lockPath = join(root, 'live.lock')
    try {
      await writeFile(lockPath, '999\n')
      const release = await acquireLiveBranchLock({
        lockPath,
        pid: 111,
        isAlive: (pid) => pid !== 999,
        waitMs: 0,
      })
      assert.equal((await readFile(lockPath, 'utf8')).trim(), '111')
      // A release after someone else took the lock leaves their lock alone.
      await writeFile(lockPath, '333\n')
      await release()
      assert.equal((await readFile(lockPath, 'utf8')).trim(), '333')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('never takes over while another waiter holds the takeover marker', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resp-lock-'))
    const lockPath = join(root, 'live.lock')
    try {
      await writeFile(lockPath, '999\n')
      await writeFile(`${lockPath}.takeover`, '444\n')
      await assert.rejects(
        acquireLiveBranchLock({
          lockPath,
          pid: 111,
          isAlive: (pid) => pid !== 999,
          waitMs: 0,
        }),
        (error: unknown) =>
          error instanceof SpinDBError &&
          error.code === LIVE_BRANCH_ERROR_CODES.busy,
      )
      assert.equal((await readFile(lockPath, 'utf8')).trim(), '999')
      // An old marker is never removed automatically: still busy.
      await assert.rejects(
        acquireLiveBranchLock({
          lockPath,
          pid: 111,
          isAlive: (pid) => pid !== 999,
          now: () => Date.now() + 3_600_000,
          waitMs: 0,
        }),
        (error: unknown) =>
          error instanceof SpinDBError &&
          error.code === LIVE_BRANCH_ERROR_CODES.busy &&
          error.message.includes(`${lockPath}.takeover`),
      )
      await rm(`${lockPath}.takeover`)
      const release = await acquireLiveBranchLock({
        lockPath,
        pid: 111,
        isAlive: (pid) => pid !== 999,
        waitMs: 1000,
        sleep: async () => {},
      })
      assert.equal((await readFile(lockPath, 'utf8')).trim(), '111')
      await writeFile(lockPath, '333\n')
      await release()
      assert.equal((await readFile(lockPath, 'utf8')).trim(), '333')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('live branch config include and links', () => {
  it('detects include lines only', () => {
    assert.equal(configHasInclude('port 6379\ninclude /etc/extra.conf\n'), true)
    assert.equal(configHasInclude('  INCLUDE extra.conf'), true)
    assert.equal(configHasInclude('# include extra.conf\nport 1'), false)
    assert.equal(configHasInclude('includes-nothing yes'), false)
    assert.equal(configHasInclude('"include" /etc/extra.conf'), true)
    assert.equal(configHasInclude("'include' extra.conf"), true)
    assert.equal(configHasInclude('"in\\x63lude" extra.conf'), true)
    assert.equal(configHasInclude('"INCLUDE" extra.conf'), true)
    assert.equal(configHasInclude('"includes" extra.conf'), false)
  })

  it('refuses a source whose config uses include before touching it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resp-live-'))
    const original = paths.getContainerPath
    paths.getContainerPath = (name: string) => join(root, name)
    const targetPath = join(root, 'target')
    try {
      await mkdir(join(root, 'source'), { recursive: true })
      await mkdir(targetPath)
      await writeFile(
        join(root, 'source', 'redis.conf'),
        'appendonly yes\ninclude /etc/redis/extra.conf\n',
      )
      let connected = false
      await assert.rejects(
        copyOnlineRespContainer(
          Engine.Redis,
          { name: 'source', engine: Engine.Redis, port: 1 } as ContainerConfig,
          { targetPath },
          {
            connect: async () => {
              connected = true
              throw new Error('must not connect')
            },
            platform: 'darwin',
          },
        ),
        (error: unknown) =>
          error instanceof SpinDBError &&
          error.code === LIVE_BRANCH_ERROR_CODES.unsupportedConfig &&
          /include/.test(error.message),
      )
      assert.equal(connected, false)
      assert.equal(existsSync(targetPath), false)
    } finally {
      paths.getContainerPath = original
      await rm(root, { recursive: true, force: true })
    }
  })

  it('copies linked files as real files so branch rewrites never reach the source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resp-live-'))
    const sourcePath = join(root, 'source')
    const sourceData = join(sourcePath, 'data')
    const targetPath = join(root, 'target')
    const shared = join(root, 'shared')
    const original = paths.getContainerPath
    paths.getContainerPath = (name: string) => join(root, name)
    try {
      await mkdir(sourceData, { recursive: true })
      await mkdir(join(sourcePath, 'credentials'))
      await mkdir(shared)
      await mkdir(targetPath)
      const sharedEnv = join(shared, 'env')
      const sharedConf = join(shared, 'redis.conf')
      await writeFile(sharedEnv, 'DB_URL=redis://default:pw@127.0.0.1:1\n')
      await writeFile(sharedConf, 'appendonly yes\n')
      await symlink(sharedEnv, join(sourcePath, 'credentials', '.env.spindb'))
      await symlink(sharedConf, join(sourcePath, 'redis.conf'))
      await writeFile(join(sourceData, 'dump.rdb'), 'REDIS0011')
      const server = fakeServer({ states: [idle(1), idle(2)] })
      const command: RespCommand = async (args) => {
        if (args[0] === 'INFO' && args[1] === 'server') {
          return Buffer.from('process_id:1')
        }
        if (args[0] === 'INFO' && args[1] === 'memory') {
          return Buffer.from('used_memory:1000\r\nused_memory_rss:1000')
        }
        if (args[0] === 'CONFIG' && args[1] === 'GET') {
          const values: Record<string, string> = {
            dir: sourceData,
            dbfilename: 'dump.rdb',
            appendonly: 'yes',
          }
          return [Buffer.from(args[2]), Buffer.from(values[args[2]] ?? '')]
        }
        return server.deps.command(args)
      }
      await copyOnlineRespContainer(
        Engine.Redis,
        { name: 'source', engine: Engine.Redis, port: 1 } as ContainerConfig,
        { targetPath },
        {
          connect: async () => ({ command, close: () => {} }),
          platform: 'darwin',
          now: server.deps.now,
          sleep: server.deps.sleep,
        },
      )
      const targetEnv = join(targetPath, 'credentials', '.env.spindb')
      assert.equal((await lstat(targetEnv)).isSymbolicLink(), false)
      assert.equal(
        (await lstat(join(targetPath, 'redis.conf'))).isSymbolicLink(),
        false,
      )
      await retargetRespBranchCredentials(Engine.Redis, {
        name: 'target',
        engine: Engine.Redis,
        port: 2,
      } as ContainerConfig)
      assert.match(await readFile(targetEnv, 'utf8'), /127\.0\.0\.1:2/)
      assert.equal(
        await readFile(sharedEnv, 'utf8'),
        'DB_URL=redis://default:pw@127.0.0.1:1\n',
      )
      assert.equal(await readFile(sharedConf, 'utf8'), 'appendonly yes\n')
    } finally {
      paths.getContainerPath = original
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('live branch linked directories', () => {
  it('refuses a link to a directory instead of following it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resp-live-'))
    const sourcePath = join(root, 'source')
    const sourceData = join(sourcePath, 'data')
    const targetPath = join(root, 'target')
    const original = paths.getContainerPath
    paths.getContainerPath = (name: string) => join(root, name)
    try {
      await mkdir(sourceData, { recursive: true })
      await mkdir(join(root, 'elsewhere'))
      await mkdir(targetPath)
      await writeFile(join(sourcePath, 'redis.conf'), 'appendonly no\n')
      await symlink(join(root, 'elsewhere'), join(sourcePath, 'extra'))
      await writeFile(join(sourceData, 'dump.rdb'), 'REDIS0011')
      const server = fakeServer({ states: [idle(1), idle(2)] })
      const command: RespCommand = async (args) => {
        if (args[0] === 'INFO' && args[1] === 'server') {
          return Buffer.from('process_id:1')
        }
        if (args[0] === 'INFO' && args[1] === 'memory') {
          return Buffer.from('used_memory:1000\r\nused_memory_rss:1000')
        }
        if (args[0] === 'CONFIG' && args[1] === 'GET') {
          const values: Record<string, string> = {
            dir: sourceData,
            dbfilename: 'dump.rdb',
            appendonly: 'no',
          }
          return [Buffer.from(args[2]), Buffer.from(values[args[2]] ?? '')]
        }
        return server.deps.command(args)
      }
      await assert.rejects(
        copyOnlineRespContainer(
          Engine.Redis,
          { name: 'source', engine: Engine.Redis, port: 1 } as ContainerConfig,
          { targetPath },
          {
            connect: async () => ({ command, close: () => {} }),
            platform: 'darwin',
            now: server.deps.now,
            sleep: server.deps.sleep,
          },
        ),
        (error: unknown) =>
          error instanceof SpinDBError &&
          error.code === LIVE_BRANCH_ERROR_CODES.unsupportedConfig,
      )
      assert.equal(existsSync(targetPath), false)
      assert.deepEqual(await readdir(sourceData), ['dump.rdb'])
    } finally {
      paths.getContainerPath = original
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('file copies of a replica', () => {
  const replica = 'port 6379\nreplicaof 10.0.0.1 6379\n'
  const env = 'DB_URL=redis://default:pw@127.0.0.1:6379\n'

  async function withSource(
    check: (dirs: { root: string; source: string }) => Promise<void>,
  ) {
    const root = await mkdtemp(join(tmpdir(), 'resp-copy-'))
    const original = paths.getContainerPath
    const originalData = paths.getContainerDataPath
    paths.getContainerPath = (name: string) => join(root, name)
    paths.getContainerDataPath = (name: string) => join(root, name, 'data')
    try {
      const source = join(root, 'source')
      await mkdir(join(source, 'data'), { recursive: true })
      await mkdir(join(root, 'shared', 'credentials'), { recursive: true })
      await writeFile(join(root, 'shared', 'redis.conf'), replica)
      await writeFile(join(root, 'shared', 'credentials', '.env.a'), env)
      await check({ root, source })
    } finally {
      paths.getContainerPath = original
      paths.getContainerDataPath = originalData
      await rm(root, { recursive: true, force: true })
    }
  }

  const target = {
    name: 'target',
    engine: Engine.Redis,
    port: 7000,
  } as ContainerConfig

  for (const linked of ['a linked credential file', 'a linked folder']) {
    it(`never writes to the original through a link (${linked})`, async () => {
      await withSource(async ({ root, source }) => {
        const conf = join(root, 'shared', 'redis.conf')
        const credentials = join(root, 'shared', 'credentials')
        await symlink(conf, join(source, 'redis.conf'))
        if (linked === 'a linked folder') {
          await symlink(credentials, join(source, 'credentials'))
        } else {
          await mkdir(join(source, 'credentials'))
          await symlink(
            join(credentials, '.env.a'),
            join(source, 'credentials', '.env.a'),
          )
        }
        const copy = join(root, 'target')
        await cloneDirectory(source, copy)
        assert.ok((await lstat(join(copy, 'redis.conf'))).isSymbolicLink())
        await isolateRespBranch(Engine.Redis, target)

        assert.equal(await readFile(conf, 'utf8'), replica)
        assert.equal(await readFile(join(credentials, '.env.a'), 'utf8'), env)
        assert.ok((await lstat(join(copy, 'redis.conf'))).isFile())
        assert.equal(
          await readFile(join(copy, 'redis.conf'), 'utf8'),
          'port 6379\n',
        )
        assert.match(
          await readFile(join(copy, 'credentials', '.env.a'), 'utf8'),
          /127\.0\.0\.1:7000/,
        )
      })
    })
  }

  it('refuses included files and a linked data folder', async () => {
    await withSource(async ({ root, source }) => {
      const config = { ...target, name: 'source' }
      await writeFile(join(source, 'redis.conf'), 'port 1\n')
      await redisEngine.assertFileCopyable(config)
      await writeFile(join(source, 'redis.conf'), 'include /etc/extra.conf\n')
      await assert.rejects(redisEngine.assertFileCopyable(config), /include/)
      await writeFile(join(source, 'redis.conf'), 'port 1\n')
      await rm(join(source, 'data'), { recursive: true })
      await symlink(join(root, 'shared'), join(source, 'data'))
      await assert.rejects(
        redisEngine.assertFileCopyable(config),
        /symbolic link/,
      )
    })
  })
})
