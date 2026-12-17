import { test } from 'node:test'
import assert from 'node:assert/strict'
import { containerManager } from '../../core/container-manager'
import { Engine, type ContainerConfig } from '../../types'

function container(
  name: string,
  overrides: Partial<ContainerConfig> = {},
): ContainerConfig {
  return {
    name,
    engine: Engine.PostgreSQL,
    version: '17.11.0',
    port: 5432,
    database: name,
    created: '2026-12-17',
    status: 'stopped',
    ...overrides,
  }
}

test('listWasRunning: saved "running" with no live process, server engines only', async (t) => {
  // list() reports the live status; getConfig() returns what was saved
  const live = [
    container('crashed'),
    container('stopped-cleanly'),
    container('still-up', { status: 'running' }),
    container('notes', { engine: Engine.SQLite }),
    container('linked', {
      status: 'linked',
      remote: { host: 'db.example.com' } as ContainerConfig['remote'],
    }),
  ]
  const saved: Record<string, ContainerConfig['status']> = {
    crashed: 'running',
    'stopped-cleanly': 'stopped',
    'still-up': 'running',
    notes: 'running',
    linked: 'running',
  }
  t.mock.method(containerManager, 'list', async () => live)
  t.mock.method(containerManager, 'getConfig', async (name: string) =>
    container(name, { status: saved[name] }),
  )

  const result = await containerManager.listWasRunning()
  assert.deepEqual(
    result.map((c) => c.name),
    ['crashed'],
  )
})
