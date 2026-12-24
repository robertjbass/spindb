import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  recoverInterruptedSwap,
  swapInstanceData,
} from '../../core/instance-swap'
import { finishCopy } from '../../core/restore-safety'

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
