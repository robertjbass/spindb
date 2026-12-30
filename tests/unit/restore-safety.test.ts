import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  recoverInterruptedSwap,
  swapInstanceData,
} from '../../core/instance-swap'
import {
  finishCopy,
  replaceDatabase,
  replaceKeys,
} from '../../core/restore-safety'
import { paths } from '../../config/paths'
import type { BaseEngine } from '../../engines/base-engine'
import { Engine, type ContainerConfig } from '../../types'

let folder: string
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'restore-safety-'))
})
afterEach(() => rm(folder, { recursive: true, force: true }))

describe('finishCopy', () => {
  it('removes older finished copies, never one from a failed restore', async () => {
    for (const name of ['1', '2', 'unfinished-3', 'unfinished-4']) {
      await mkdir(join(folder, name))
      await writeFile(join(folder, name, 'backup.sql'), name)
    }
    const path = await finishCopy(join(folder, 'unfinished-4', 'backup.sql'))
    assert.equal(path, join(folder, '4', 'backup.sql'))
    assert.equal(await readFile(path, 'utf-8'), 'unfinished-4')
    assert.deepEqual((await readdir(folder)).sort(), ['4', 'unfinished-3'])
  })
})

describe('replaceDatabase', () => {
  afterEach(() => mock.restoreAll())

  // A server with one database, whose tables are lines of text.
  async function replaceWith(backup: string) {
    mock.method(paths, 'getContainerPath', () => folder)
    let rows: string[] | null = ['old']
    const engine = {
      listDatabases: async () => (rows ? ['shop'] : []),
      prepareRestore: async () => {},
      findRestoreLeftovers: async () => [],
      backup: async (_config: unknown, path: string) =>
        writeFile(path, rows!.join('\n')),
      clearDatabase: async () => {
        rows = null
      },
      createDatabase: async () => {
        rows = []
      },
      restore: async (_config: unknown, path: string) => {
        const text = await readFile(path, 'utf-8')
        rows!.push(...text.split('\n'))
        return text.includes('damaged')
          ? { format: 'sql', code: 1, stderr: 'cut off' }
          : { format: 'sql', code: 0 }
      },
    } as unknown as BaseEngine
    const config = {
      name: 'c',
      engine: Engine.PostgreSQL,
      database: 'shop',
    } as ContainerConfig
    const file = join(folder, 'new.sql')
    await writeFile(file, backup)
    const outcome = await replaceDatabase(
      { engine, config, database: 'shop' },
      file,
    ).then(
      ({ previousDataPath }) => ({ previousDataPath, message: '' }),
      (error: Error) => ({ previousDataPath: '', message: error.message }),
    )
    return { rows, ...outcome }
  }

  it('leaves only the rows of the backup, and keeps a copy', async () => {
    const { rows, previousDataPath } = await replaceWith('new')
    assert.deepEqual(rows, ['new'])
    assert.equal(await readFile(previousDataPath!, 'utf-8'), 'old')
  })

  it('puts the old rows back when the backup cannot be restored', async () => {
    const { rows, message } = await replaceWith('half\ndamaged')
    assert.deepEqual(rows, ['old'])
    assert.match(message, /cut off\nYour data is as it was before/)
  })
})

describe('swapInstanceData', () => {
  let swapPaths: { live: string; kept: string; loading: string }
  beforeEach(() => {
    swapPaths = {
      live: join(folder, 'live'),
      kept: join(folder, 'kept'),
      loading: join(folder, 'loading'),
    }
  })

  async function setUp(options: { wasRunning: boolean }) {
    const at = (name: string) => join(folder, name)
    for (const name of ['live', 'kept', 'work', 'work/staged']) {
      await mkdir(at(name))
      await writeFile(join(at(name), 'data'), name)
    }
    let isRunning = options.wasRunning
    const server = {
      isRunning: async () => isRunning,
      stop: async () => {
        isRunning = false
      },
      start: async () => {
        isRunning = true
      },
    }
    return {
      server,
      swap: (load: () => Promise<void>) =>
        swapInstanceData({
          staged: at('work/staged'),
          live: at('live'),
          kept: at('kept'),
          loading: at('loading'),
          workDir: at('work'),
          server,
          load,
        }),
      read: (name: string) => readFile(join(at(name), 'data'), 'utf-8'),
    }
  }

  for (const wasRunning of [true, false]) {
    it(`puts everything back when the load fails (running: ${wasRunning})`, async () => {
      const { server, swap, read } = await setUp({ wasRunning })
      await assert.rejects(
        swap(async () => {
          await server.start()
          // Meilisearch deletes its folder when it rejects a snapshot.
          await rm(join(folder, 'live'), { recursive: true })
          throw new Error('bad backup')
        }),
        /bad backup/,
      )
      assert.equal(await read('live'), 'live')
      assert.equal(await read('kept'), 'kept')
      assert.equal(await server.isRunning(), wasRunning)
    })

    it(`keeps the old data when it works (running: ${wasRunning})`, async () => {
      const { server, swap, read } = await setUp({ wasRunning })
      assert.equal(await swap(server.start), join(folder, 'kept'))
      assert.equal(await read('live'), 'work/staged')
      assert.equal(await read('kept'), 'live')
      assert.equal(await server.isRunning(), wasRunning)
    })
  }

  it('finishes an interrupted swap, and leaves a finished one alone', async () => {
    const { read } = await setUp({ wasRunning: false })
    const swap = { live: join(folder, 'live'), kept: join(folder, 'kept') }
    await recoverInterruptedSwap(swap)
    assert.equal(await read('live'), 'live')
    await rm(swap.live, { recursive: true })
    await recoverInterruptedSwap(swap)
    assert.equal(await read('live'), 'kept')
    assert.equal(existsSync(swap.kept), false)
  })

  it('goes back to the old data after a load that was cut off', async () => {
    const { server, swap, read } = await setUp({ wasRunning: false })
    const loading = join(folder, 'loading')
    let marker = ''
    await swap(async () => {
      marker = await readFile(loading, 'utf-8')
      // The restore's own start must not undo it.
      await recoverInterruptedSwap(swapPaths)
      assert.equal(await read('live'), 'work/staged')
      await server.start()
    })
    assert.equal(marker, String(process.pid))
    assert.equal(existsSync(loading), false)

    // A process that is gone, and never removed its marker.
    await writeFile(loading, '999999999')
    await recoverInterruptedSwap(swapPaths)
    assert.equal(await read('live'), 'live')
    const aside = (await readdir(folder)).find((name) =>
      name.startsWith('live.interrupted-restore-'),
    )
    assert.ok(aside)
    assert.equal(await read(aside), 'work/staged')
    assert.equal(existsSync(loading), false)
  })
})

describe('built-in databases', () => {
  it('are refused before anything is copied, cleared or restored', async () => {
    const engine = new Proxy({} as BaseEngine, {
      get: () => () => assert.fail('nothing may run'),
    })
    for (const [name, database] of [
      [Engine.ClickHouse, 'default'],
      [Engine.SurrealDB, 'default'],
      [Engine.CockroachDB, 'defaultdb'],
    ] as const) {
      const config = { name: 'c', engine: name } as ContainerConfig
      await assert.rejects(
        replaceDatabase({ engine, config, database }, 'new.sql'),
        /nothing was changed/,
      )
    }
  })
})

describe('replaceKeys', () => {
  afterEach(() => mock.restoreAll())

  it('keeps a copy of the old keys when the backup fails after the flush', async () => {
    mock.method(paths, 'getContainerPath', () => folder)
    let keys = 'old'
    const engine = {
      listDatabases: async () => ['0'],
      backup: async (_config: unknown, path: string) => writeFile(path, keys),
      restore: async (_config: unknown, _path: string, options: object) => {
        if ('flush' in options) keys = ''
        throw new Error('cut off')
      },
    } as unknown as BaseEngine
    const config = { name: 'c', engine: Engine.Redis } as ContainerConfig
    const error = await replaceKeys(
      { engine, config, database: '0' },
      'new.redis',
    ).then(
      () => assert.fail('should have failed'),
      (reason: Error) => reason,
    )
    assert.equal(keys, '')
    const copyPath = /A copy of them is at: (.+)/.exec(error.message)?.[1]
    assert.equal(await readFile(copyPath!, 'utf-8'), 'old')
  })
})
