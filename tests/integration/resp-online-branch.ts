/**
 * Shared scenario for the Redis and Valkey live branch integration tests:
 * a real source keeps taking writes while it is branched and reset.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { branchManager } from '../../core/branch-manager'
import { containerManager } from '../../core/container-manager'
import { paths } from '../../config/paths'
import { getEngine } from '../../engines'
import { LIVE_BRANCH_AOF_MARKER } from '../../engines/redis/online-branch'
import { RespClient, type RespReply } from '../../engines/redis/resp-client'
import { type Engine } from '../../types'
import {
  cleanupTestContainers,
  findConsecutiveFreePorts,
  generateTestName,
} from './helpers'

function text(reply: RespReply): string | null {
  if (reply === null) return null
  return Buffer.isBuffer(reply) ? reply.toString('utf8') : String(reply)
}

async function info(client: RespClient, section: string) {
  const out: Record<string, string> = {}
  for (const line of (
    text(await client.command(['INFO', section])) ?? ''
  ).split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx > 0 && !line.startsWith('#')) {
      out[line.slice(0, idx)] = line.slice(idx + 1).trim()
    }
  }
  return out
}

async function connect(port: number): Promise<RespClient> {
  return RespClient.connect({ host: '127.0.0.1', port, tls: false })
}

async function waitForAofRewrite(client: RespClient): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const p = await info(client, 'persistence')
    if (
      p.aof_enabled === '1' &&
      p.aof_rewrite_in_progress === '0' &&
      p.aof_rewrite_scheduled === '0'
    ) {
      return
    }
    await delay(50)
  }
  throw new Error('AOF rewrite did not finish')
}

export async function runLiveBranchScenario(options: {
  engine: Engine.Redis | Engine.Valkey
  version: string
  basePort: number
  prefix: string
}): Promise<void> {
  const { engine, version, basePort, prefix } = options
  const impl = getEngine(engine)
  await impl.ensureBinaries(version, () => {})
  await cleanupTestContainers()
  const [sourcePort, branchPort] = await findConsecutiveFreePorts(2, basePort)
  const source = generateTestName(`${prefix}-online-test`)
  const branch = generateTestName(`${prefix}-online-test-branch`)
  const clients: RespClient[] = []
  try {
    await containerManager.create(source, {
      engine,
      version,
      port: sourcePort,
      database: '0',
    })
    await impl.initDataDir(source, version, {})
    await impl.start((await containerManager.getConfig(source))!)
    await containerManager.updateConfig(source, { status: 'running' })

    // The cloud's credential layout: a host:port DB_URL placeholder.
    const sourceDir = paths.getContainerPath(source, { engine })
    await mkdir(join(sourceDir, 'credentials'), { recursive: true })
    await writeFile(
      join(sourceDir, 'credentials', '.env.spindb'),
      `DB_USER=default\nDB_PASSWORD=\nDB_URL=127.0.0.1:${sourcePort}\n`,
      { mode: 0o600 },
    )

    const src = await connect(sourcePort)
    clients.push(src)
    await src.command(['CONFIG', 'SET', 'appendonly', 'yes'])
    await waitForAofRewrite(src)
    await src.command(['SET', 'pre', '1'])
    const pid = (await info(src, 'server')).process_id

    // Ordered writer running for the whole branch.
    const writerClient = await connect(sourcePort)
    clients.push(writerClient)
    let stop = false
    let acked = 0
    const errors: unknown[] = []
    const writer = (async () => {
      while (!stop) {
        try {
          acked = Number(await writerClient.command(['INCR', 'counter']))
        } catch (error) {
          errors.push(error)
          await delay(10)
        }
      }
    })()
    await delay(200)
    const ackedBefore = acked

    const created = await branchManager.createBranch({
      source,
      name: branch,
      port: branchPort,
      start: true,
    })
    const ackedAfter = acked
    await src.command(['SET', 'post', '1'])
    stop = true
    await writer

    assert.deepEqual(errors, [], 'source writes never failed')
    assert.ok(ackedAfter > ackedBefore, 'writes continued during the branch')
    assert.equal(created.started, true, created.warning)
    assert.equal(created.warning, undefined)
    assert.equal(
      (await info(src, 'server')).process_id,
      pid,
      'source PID unchanged',
    )

    const br = await connect(branchPort)
    clients.push(br)
    assert.equal(text(await br.command(['GET', 'pre'])), '1')
    assert.equal(text(await br.command(['GET', 'post'])), null)
    const counter = Number(text(await br.command(['GET', 'counter'])))
    assert.ok(
      counter >= ackedBefore && counter <= ackedAfter,
      `counter ${counter}`,
    )

    const branchDir = paths.getContainerPath(branch, { engine })
    const branchConf = join(branchDir, `${engine}.conf`)
    const confGet = async (client: RespClient, key: string) =>
      text(((await client.command(['CONFIG', 'GET', key])) as RespReply[])[1])
    assert.equal(await confGet(br, 'appendonly'), 'yes', 'AOF re-enabled')
    assert.match(await readFile(branchConf, 'utf8'), /^appendonly yes$/m)
    assert.equal(existsSync(join(branchDir, LIVE_BRANCH_AOF_MARKER)), false)
    assert.match(
      await readFile(join(branchDir, 'credentials', '.env.spindb'), 'utf8'),
      new RegExp(`^DB_URL=127\\.0\\.0\\.1:${branchPort}$`, 'm'),
    )

    // The branch's own AOF must hold the data across a restart.
    await br.command(['SET', 'branch-only', '1'])
    br.close()
    const branchConfig = (await containerManager.getConfig(branch))!
    await impl.stop(branchConfig)
    await impl.start(branchConfig)
    const restarted = await connect(branchPort)
    clients.push(restarted)
    assert.equal(text(await restarted.command(['GET', 'pre'])), '1')
    assert.equal(text(await restarted.command(['GET', 'branch-only'])), '1')
    assert.equal(text(await src.command(['GET', 'branch-only'])), null)
    restarted.close()

    // Reset from the running parent takes the same live path.
    await src.command(['SET', 'after-reset', '1'])
    const reset = await branchManager.resetBranch(branch)
    assert.equal(reset.started, true, reset.warning)
    const afterReset = await connect(branchPort)
    clients.push(afterReset)
    assert.equal(text(await afterReset.command(['GET', 'after-reset'])), '1')
    assert.equal(text(await afterReset.command(['GET', 'branch-only'])), null)
    assert.equal(await confGet(afterReset, 'appendonly'), 'yes')
    assert.equal(
      (await info(src, 'server')).process_id,
      pid,
      'source PID unchanged',
    )
  } finally {
    for (const client of clients) client.close()
    await cleanupTestContainers()
  }
}
