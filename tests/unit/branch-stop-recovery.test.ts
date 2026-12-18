import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { branchManager } from '../../core/branch-manager'
import { containerManager } from '../../core/container-manager'
import { processManager } from '../../core/process-manager'
import { redisEngine } from '../../engines/redis'
import { Engine, type ContainerConfig } from '../../types'

function setup(
  context: TestContext,
  options: {
    live?: boolean
    unknown?: boolean
    restartFails?: boolean
    replacement?: boolean
    reset?: boolean
    /** Keep the engine's online support on; the case passes `offline`. */
    keepOnline?: boolean
  } = {},
) {
  const mock = context.mock
  const events: string[] = []
  // These cases cover the stop-and-copy path; Redis is only the stand-in.
  const online = redisEngine.supportsOnlineBranch
  redisEngine.supportsOnlineBranch = options.keepOnline === true
  context.after(() => {
    redisEngine.supportsOnlineBranch = online
  })
  const config: ContainerConfig = {
    name: 'source',
    engine: Engine.Redis,
    version: '7.2.5',
    port: 5454,
    database: 'diagnostic',
    created: '2026-10-08',
    status: 'running',
  }
  mock.method(containerManager, 'getConfig', async (name: string) => ({
    ...config,
    name,
    ...(options.reset && name === 'child' ? { branchParent: 'source' } : {}),
  }))
  mock.method(containerManager, 'isValidName', () => true)
  mock.method(containerManager, 'exists', async () => false)
  mock.method(processManager, 'isRunning', async () => true)
  let reads = 0
  mock.method(processManager, 'getPid', async () =>
    ++reads === 1 ? 123456 : options.replacement ? 654321 : null,
  )
  let clock = 0
  mock.method(Date, 'now', () => {
    clock += 6000
    return clock
  })
  mock.method(process, 'kill', (pid: number, signal: string | number) => {
    assert.equal(signal, 0, 'only liveness probes, never termination')
    if (options.unknown)
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' })
    if (options.live || pid === 654321) return true
    throw Object.assign(new Error('exited'), { code: 'ESRCH' })
  })
  mock.method(redisEngine, 'stop', async (value: ContainerConfig) => {
    events.push(options.reset ? `stop:${value.name}` : 'stop')
    if (!options.reset || value.name === 'source')
      throw new Error('stop timed out')
  })
  mock.method(redisEngine, 'start', async (value: ContainerConfig) => {
    events.push('start')
    assert.equal(value.port, 5454)
    if (options.restartFails) throw new Error('start failed')
    return { port: 5454, connectionString: 'test' }
  })
  mock.method(containerManager, 'copyContainerData', async () => {
    events.push('copy')
    throw new Error('unsafe copy')
  })
  mock.method(containerManager, 'updateConfig', async () => {
    events.push('update')
  })
  return events
}

for (const [name, options] of Object.entries({
  live: { live: true },
  unknown: { unknown: true },
  replacement: { replacement: true },
})) {
  test(`does not restart or copy when source liveness is ${name}`, async (context) => {
    const events = setup(context, options)
    await assert.rejects(
      branchManager.createBranch({ source: 'source', name: 'child' }),
      /Source recovery requires attention/,
    )
    assert.deepEqual(events, ['stop'])
  })
}

test('restarts an exited source on its original port, but still fails the branch', async (context) => {
  const events = setup(context)
  await assert.rejects(
    branchManager.createBranch({ source: 'source', name: 'child' }),
    /source has been restarted on its original port/,
  )
  assert.deepEqual(events, ['stop', 'start', 'update'])
})

test('surfaces restart failure without attempting a copy', async (context) => {
  const events = setup(context, { restartFails: true })
  await assert.rejects(
    branchManager.createBranch({ source: 'source', name: 'child' }),
    /Source recovery requires attention: start failed/,
  )
  assert.deepEqual(events, ['stop', 'start'])
})

test('reset restores the untouched branch when the parent cannot stop', async (context) => {
  const events = setup(context, { live: true, reset: true })
  await assert.rejects(
    branchManager.resetBranch('child'),
    /Source recovery requires attention/,
  )
  assert.deepEqual(events, [
    'stop:child',
    'update',
    'stop:source',
    'start',
    'update',
  ])
})

test('offline forces the stop path on an engine that can branch live', async (context) => {
  const events = setup(context, { keepOnline: true })
  await assert.rejects(
    branchManager.createBranch({
      source: 'source',
      name: 'child',
      offline: true,
    }),
    /source has been restarted on its original port/,
  )
  assert.deepEqual(events, ['stop', 'start', 'update'])
})

test('offline reset stops instead of copying from the live parent', async (context) => {
  const events = setup(context, { live: true, reset: true, keepOnline: true })
  await assert.rejects(
    branchManager.resetBranch('child', { offline: true }),
    /Source recovery requires attention/,
  )
  assert.deepEqual(events, [
    'stop:child',
    'update',
    'stop:source',
    'start',
    'update',
  ])
})
