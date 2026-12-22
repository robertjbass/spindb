import { spawn } from 'child_process'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'fs/promises'
import { after, before, describe, it } from 'node:test'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { assert, assertEqual } from '../utils/assertions'

// Each writer loads the config, waits until every other writer has loaded it
// too, then registers one database: the interleaving that lost entries.
const WRITER = `
const { existsSync, readdirSync, writeFileSync } = await import('fs')
const { sqliteRegistry } = await import(process.env.SQLITE_REGISTRY)
const { duckdbRegistry } = await import(process.env.DUCKDB_REGISTRY)
const { configManager } = await import(process.env.CONFIG_MANAGER)
const [kind, name, ready, total] = process.env.WRITER_ARGS.split(',')
await configManager.load()
writeFileSync(ready + '/' + name, '')
while (readdirSync(ready).length < Number(total)) await new Promise((r) => setTimeout(r, 5))
const registry = kind === 'sqlite' ? sqliteRegistry : duckdbRegistry
await registry.add({ name, filePath: '/data/' + name, created: new Date().toISOString() })
`

function moduleUrl(path: string): string {
  return pathToFileURL(join(process.cwd(), path)).href
}

async function runWriter(home: string, args: string): Promise<void> {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', WRITER],
    {
      env: {
        ...process.env,
        SPINDB_HOME: home,
        WRITER_ARGS: args,
        SQLITE_REGISTRY: moduleUrl('engines/sqlite/registry.ts'),
        DUCKDB_REGISTRY: moduleUrl('engines/duckdb/registry.ts'),
        CONFIG_MANAGER: moduleUrl('core/config-manager.ts'),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  )
  let stderr = ''
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const code = await new Promise((resolve) => child.on('close', resolve))
  assertEqual(code, 0, `Writer ${args} failed: ${stderr}`)
}

describe('config.json with several spindb processes', () => {
  let home: string
  let ready: string

  before(async () => {
    home = await mkdtemp(join(tmpdir(), 'spindb-config-'))
    ready = await mkdtemp(join(tmpdir(), 'spindb-ready-'))
  })

  after(async () => {
    await rm(home, { recursive: true, force: true })
    await rm(ready, { recursive: true, force: true })
  })

  it('keeps every registration and takes over a leftover lock', async () => {
    const config = join(home, 'config.json')
    await writeFile(
      config,
      JSON.stringify({ binaries: {}, preferences: { iconMode: 'ascii' } }),
    )
    // Left behind by a process killed an hour ago.
    const lock = `${config}.lock`
    await writeFile(lock, 'dead')
    const hourAgo = new Date(Date.now() - 3_600_000)
    await utimes(lock, hourAgo, hourAgo)

    const names = ['s1', 'd1', 's2', 'd2']
    await Promise.all(
      names.map((name) =>
        runWriter(
          home,
          `${name[0] === 's' ? 'sqlite' : 'duckdb'},${name},${ready},${names.length}`,
        ),
      ),
    )

    const saved = JSON.parse(await readFile(config, 'utf8'))
    const registered = [
      ...saved.registry.sqlite.entries,
      ...saved.registry.duckdb.entries,
    ].map((entry: { name: string }) => entry.name)
    assertEqual(registered.sort().join(), 'd1,d2,s1,s2', 'All four are saved')
    assertEqual(saved.preferences.iconMode, 'ascii', 'Other settings are kept')
    const files = await readdir(home)
    assert(
      files.every((file) => !file.endsWith('.lock') && !file.endsWith('.tmp')),
      `No lock or temporary files are left: ${files.join()}`,
    )
  })
})
