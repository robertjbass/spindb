import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isStaleUnixSocket,
  pollUntilReady,
  probeUnixSocket,
  removeStaleUnixSocket,
} from '../../core/readiness-poll'

function fakeClock() {
  let time = 0
  const sleeps: number[] = []
  return {
    sleeps,
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms)
      time += ms
    },
  }
}

describe('pollUntilReady', () => {
  it('checks immediately and does not sleep when already ready', async () => {
    const clock = fakeClock()
    let checks = 0
    const ready = await pollUntilReady(
      async () => {
        checks++
        return true
      },
      { timeoutMs: 1000, now: clock.now, sleep: clock.sleep },
    )
    assert.equal(ready, true)
    assert.equal(checks, 1)
    assert.deepEqual(clock.sleeps, [])
  })

  it('backs off from 50 ms to a 250 ms ceiling and treats throws as not ready', async () => {
    const clock = fakeClock()
    let checks = 0
    const ready = await pollUntilReady(
      async () => {
        checks++
        if (checks < 6) throw new Error('connection refused')
        return true
      },
      { timeoutMs: 30000, now: clock.now, sleep: clock.sleep },
    )
    assert.equal(ready, true)
    assert.deepEqual(clock.sleeps, [50, 100, 200, 250, 250])
  })

  it('gives up at the deadline without sleeping past it', async () => {
    const clock = fakeClock()
    const ready = await pollUntilReady(async () => false, {
      timeoutMs: 1000,
      now: clock.now,
      sleep: clock.sleep,
    })
    assert.equal(ready, false)
    assert.equal(clock.now(), 1000)
    assert.deepEqual(clock.sleeps, [50, 100, 200, 250, 250, 150])
  })

  it('stops when asked to', async () => {
    const clock = fakeClock()
    let stopped = false
    let checks = 0
    const ready = await pollUntilReady(
      async () => {
        checks++
        if (checks === 2) stopped = true
        return false
      },
      {
        timeoutMs: 30000,
        shouldStop: () => stopped,
        now: clock.now,
        sleep: clock.sleep,
      },
    )
    assert.equal(ready, false)
    assert.equal(checks, 2)
  })
})

describe('isStaleUnixSocket', () => {
  it('is stale only with no live PID and a refused or missing socket', () => {
    assert.equal(isStaleUnixSocket({ pidAlive: false, probe: 'refused' }), true)
    assert.equal(isStaleUnixSocket({ pidAlive: false, probe: 'missing' }), true)
    assert.equal(
      isStaleUnixSocket({ pidAlive: false, probe: 'accepting' }),
      false,
    )
    assert.equal(
      isStaleUnixSocket({ pidAlive: false, probe: 'unknown' }),
      false,
    )
    assert.equal(isStaleUnixSocket({ pidAlive: true, probe: 'refused' }), false)
  })
})

describe(
  'removeStaleUnixSocket',
  { skip: process.platform === 'win32' },
  () => {
    // A server killed with SIGKILL never unlinks its socket file.
    async function leaveDeadSocket(path: string): Promise<void> {
      const child = spawn(
        process.execPath,
        [
          '-e',
          `require('net').createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, 'SIGKILL'))`,
        ],
        { stdio: 'ignore' },
      )
      await once(child, 'exit')
    }

    it('unlinks a socket left by a dead server and keeps a live one', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'spindb-sock-'))
      try {
        const dead = join(dir, 'dead.sock')
        await leaveDeadSocket(dead)
        assert.equal(existsSync(dead), true)
        assert.equal(await probeUnixSocket({ path: dead }), 'refused')
        assert.equal(
          await removeStaleUnixSocket({ path: dead, pidAlive: true }),
          false,
        )
        assert.equal(existsSync(dead), true)
        assert.equal(
          await removeStaleUnixSocket({ path: dead, pidAlive: false }),
          true,
        )
        assert.equal(existsSync(dead), false)
        assert.equal(await probeUnixSocket({ path: dead }), 'missing')

        const live = join(dir, 'live.sock')
        const server = net.createServer((socket) => socket.end())
        server.listen(live)
        await once(server, 'listening')
        try {
          assert.equal(await probeUnixSocket({ path: live }), 'accepting')
          assert.equal(
            await removeStaleUnixSocket({ path: live, pidAlive: false }),
            false,
          )
          assert.equal(existsSync(live), true)
        } finally {
          server.close()
        }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  },
)
