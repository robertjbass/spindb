import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises'
import fsPromises from 'node:fs/promises'
import { existsSync } from 'fs'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import inquirer from 'inquirer'
import { connectCommand } from '../../cli/commands/connect'
import { handleOpenShell } from '../../cli/commands/menu/shell-handlers'
import { tmpdir } from 'os'
import { join } from 'path'
import { paths } from '../../config/paths'
import { containerManager } from '../../core/container-manager'
import { branchManager } from '../../core/branch-manager'
import { duckdbRegistry } from '../../engines/duckdb/registry'
import { DuckDBEngine } from '../../engines/duckdb'
import { getEngine } from '../../engines'
import { Engine, type DuckDBRegistryEntry } from '../../types'

describe('DuckDB database version pins', () => {
  let root: string
  let entries: Map<string, DuckDBRegistryEntry>

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'spindb-duckdb-pins-'))
    const source = {
      name: 'pinned-source',
      filePath: join(root, 'source.duckdb'),
      created: '2026-01-01T00:00:00.000Z',
      version: '1.4.3',
    }
    await writeFile(source.filePath, 'disposable fixture')
    entries = new Map([[source.name, source]])
    mock.method(
      duckdbRegistry,
      'get',
      async (name: string) => entries.get(name) ?? null,
    )
    mock.method(duckdbRegistry, 'add', async (entry: DuckDBRegistryEntry) => {
      entries.set(entry.name, entry)
    })
    mock.method(
      duckdbRegistry,
      'update',
      async (name: string, updates: Partial<DuckDBRegistryEntry>) => {
        const entry = entries.get(name)
        assert.ok(entry)
        Object.assign(entry, updates)
        return true
      },
    )
  })

  afterEach(async () => {
    mock.restoreAll()
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  })

  it('reports the saved exact version rather than the current default', async () => {
    const config = await containerManager.getConfig('pinned-source', {
      engine: Engine.DuckDB,
    })
    assert.equal(config?.version, '1.4.3')
  })

  it('inherits the exact version when branching the backing file', async () => {
    const branch = await branchManager.createBranch({
      source: 'pinned-source',
      name: 'pinned-branch',
      path: join(root, 'branch.duckdb'),
    })
    assert.equal(entries.get('pinned-branch')?.version, '1.4.3')
    assert.equal(branch.config.version, '1.4.3')
  })

  for (const location of ['managed', 'external', 'sibling-prefix']) {
    it(`preserves the file and pin when renaming a ${location} database`, async () => {
      const oldDirectory = join(root, 'pinned-source')
      const newDirectory = join(root, 'renamed')
      const source = entries.get('pinned-source')!
      await mkdir(oldDirectory)
      if (location === 'managed') {
        source.filePath = join(oldDirectory, 'source.duckdb')
      } else if (location === 'sibling-prefix') {
        await mkdir(`${oldDirectory}-external`)
        source.filePath = join(`${oldDirectory}-external`, 'source.duckdb')
      }
      await writeFile(source.filePath, 'preserved database')
      const expectedPath =
        location === 'managed'
          ? join(newDirectory, 'source.duckdb')
          : source.filePath
      mock.method(paths, 'getContainerPath', (name: string) => join(root, name))
      mock.method(duckdbRegistry, 'remove', async (name: string) =>
        entries.delete(name),
      )
      const config = await containerManager.rename('pinned-source', 'renamed')
      assert.equal(config.database, expectedPath)
      assert.deepEqual(config.databases, [expectedPath])
      assert.equal(config.version, '1.4.3')
      assert.equal(entries.get('renamed')?.filePath, expectedPath)
      assert.equal(entries.get('renamed')?.version, '1.4.3')
      assert.equal(entries.has('pinned-source'), false)
      assert.equal(await readFile(expectedPath, 'utf8'), 'preserved database')
    })
  }

  for (const operation of ['query', 'script', 'backup', 'restore', 'connect']) {
    it(`uses the saved version for ${operation}`, async () => {
      const engine = new DuckDBEngine()
      const config = await containerManager.getConfig('pinned-source', {
        engine: Engine.DuckDB,
      })
      assert.ok(config)
      const lookup = mock.method(engine, 'getDuckDBPath', async () => {
        throw new Error('binary lookup reached')
      })
      mock.method(engine, 'detectBackupFormat', async () => ({
        format: 'sql',
        description: 'SQL dump',
      }))
      await assert.rejects(async () => {
        switch (operation) {
          case 'query':
            return engine.executeQuery(config, 'SELECT 1')
          case 'script':
            return engine.runScript(config, { sql: 'SELECT 1' })
          case 'backup':
            return engine.backup(config, join(root, 'backup.sql'), {
              format: 'sql',
              database: config.database,
            })
          case 'restore':
            return engine.restore(config, join(root, 'backup.sql'))
          case 'connect':
            return engine.connect(config)
        }
      }, /binary lookup reached/)
      assert.deepEqual(lookup.mock.calls[0].arguments, ['1.4.3'])
    })
  }

  it('does not invent a pin for a legacy registry entry', async () => {
    delete entries.get('pinned-source')!.version
    await branchManager.createBranch({
      source: 'pinned-source',
      name: 'legacy-branch',
      path: join(root, 'legacy.duckdb'),
    })
    assert.equal(entries.get('legacy-branch')?.version, undefined)
  })

  it('refuses a WAL branch when the exact pinned binary is missing', async () => {
    const sourceFile = entries.get('pinned-source')!.filePath
    const target = join(root, 'wal-branch.duckdb')
    await writeFile(`${sourceFile}.wal`, 'pending WAL')
    const lookup = mock.method(
      getEngine(Engine.DuckDB),
      'getDuckDBPath',
      async () => null,
    )
    await assert.rejects(
      () =>
        branchManager.createBranch({
          source: 'pinned-source',
          name: 'wal-branch',
          path: target,
        }),
      /spindb engines download duckdb 1\.4\.3/,
    )
    assert.deepEqual(lookup.mock.calls[0].arguments, ['1.4.3'])
    assert.equal(entries.has('wal-branch'), false)
    assert.equal(existsSync(target), false)
    assert.equal(existsSync(`${target}.wal`), false)
    assert.equal(await readFile(`${sourceFile}.wal`, 'utf8'), 'pending WAL')
  })

  it('keeps the legacy WAL-copy fallback without inventing a pin', async () => {
    const source = entries.get('pinned-source')!
    delete source.version
    await writeFile(`${source.filePath}.wal`, 'pending WAL')
    mock.method(getEngine(Engine.DuckDB), 'getDuckDBPath', async () => null)
    const target = join(root, 'legacy-wal.duckdb')
    const result = await branchManager.createBranch({
      source: source.name,
      name: 'legacy-wal',
      path: target,
    })
    assert.match(result.warning!, /write-ahead log was copied/)
    assert.equal(await readFile(`${target}.wal`, 'utf8'), 'pending WAL')
    assert.equal(entries.get('legacy-wal')?.version, undefined)
  })

  it('leaves a reset target intact when the parent WAL needs a missing pinned binary', async () => {
    const target = join(root, 'reset-wal.duckdb')
    await branchManager.createBranch({
      source: 'pinned-source',
      name: 'reset-wal',
      path: target,
    })
    await writeFile(target, 'branch data to preserve')
    await writeFile(`${target}.wal`, 'branch WAL to preserve')
    entries.get('reset-wal')!.version = '1.5.5'
    await writeFile(
      `${entries.get('pinned-source')!.filePath}.wal`,
      'parent WAL',
    )
    mock.method(getEngine(Engine.DuckDB), 'getDuckDBPath', async () => null)
    await assert.rejects(
      () => branchManager.resetBranch('reset-wal'),
      /spindb engines download duckdb 1\.4\.3/,
    )
    assert.equal(await readFile(target, 'utf8'), 'branch data to preserve')
    assert.equal(
      await readFile(`${target}.wal`, 'utf8'),
      'branch WAL to preserve',
    )
    assert.equal(entries.get('reset-wal')?.version, '1.5.5')
  })

  it('puts the branch and its log back when the new copy cannot be placed', async () => {
    const target = join(root, 'reset-undo.duckdb')
    await branchManager.createBranch({
      source: 'pinned-source',
      name: 'reset-undo',
      path: target,
    })
    await writeFile(target, 'branch data')
    await writeFile(`${target}.wal`, 'branch log')
    // A copy that reports success but left no file.
    const copy = mock.method(
      branchManager as unknown as { copyDatabaseFile(): Promise<unknown> },
      'copyDatabaseFile',
      async () => ({ method: 'copy' }),
    )
    try {
      await assert.rejects(branchManager.resetBranch('reset-undo'), {
        code: 'branch_reset_failed',
      })
    } finally {
      copy.mock.restore()
    }
    // The copy is in place, but the registry cannot be written.
    const update = mock.method(duckdbRegistry, 'update', async () => {
      throw new Error('disk full')
    })
    const sourceFile = entries.get('pinned-source')!.filePath
    // A kill after any of the moves: a database in place has its own log.
    const renameFile = fsPromises.rename.bind(fsPromises)
    let moves = 0
    const moved = mock.method(
      fsPromises,
      'rename',
      async (from: string, to: string) => {
        await renameFile(from, to)
        moves += 1
        if (!existsSync(target)) return
        const old = (await readFile(target, 'utf8')) === 'branch data'
        assert.equal(
          await readFile(`${target}.wal`, 'utf8'),
          old ? 'branch log' : 'new log',
        )
      },
    )
    syncBuiltinESMExports()
    const copied = mock.method(
      branchManager as unknown as { copyDatabaseFile(): Promise<unknown> },
      'copyDatabaseFile',
      async (...args: unknown[]) => {
        const { targetFile } = args[0] as { targetFile: string }
        await writeFile(targetFile, await readFile(sourceFile))
        await writeFile(`${targetFile}.wal`, 'new log')
        return { method: 'copy' }
      },
    )
    try {
      await assert.rejects(branchManager.resetBranch('reset-undo'), {
        code: 'branch_reset_failed',
      })
    } finally {
      copied.mock.restore()
      update.mock.restore()
      moved.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(moves, 8)
    assert.equal(await readFile(target, 'utf8'), 'branch data')
    assert.equal(await readFile(`${target}.wal`, 'utf8'), 'branch log')
    assert.deepEqual(
      (await readdir(root)).filter((name) => name.includes('spindb-reset')),
      [],
    )
  })

  it('resolves UI and menu shell binaries from the registry pin', async () => {
    const engine = new DuckDBEngine()
    const lookup = mock.method(
      engine,
      'getDuckDBPath',
      async () => '/exact/duckdb',
    )
    assert.equal(
      await engine.getRegisteredBinaryPath('pinned-source'),
      '/exact/duckdb',
    )
    assert.deepEqual(lookup.mock.calls[0].arguments, ['1.4.3'])
  })

  it('refuses a missing pinned UI or menu shell binary with the exact recovery command', async () => {
    const engine = new DuckDBEngine()
    mock.method(engine, 'getDuckDBPath', async () => null)
    await assert.rejects(
      () => engine.getRegisteredBinaryPath('pinned-source'),
      /spindb engines download duckdb 1\.4\.3/,
    )
  })

  it('retains global lookup and missing-binary fallback for unpinned UI and shells', async () => {
    delete entries.get('pinned-source')!.version
    const engine = new DuckDBEngine()
    const lookup = mock.method(engine, 'getDuckDBPath', async () => null)
    assert.equal(await engine.getRegisteredBinaryPath('pinned-source'), null)
    assert.deepEqual(lookup.mock.calls[0].arguments, [])
  })

  it('refuses UI and shell lookup for an unregistered database', async () => {
    await assert.rejects(
      () => new DuckDBEngine().getRegisteredBinaryPath('missing'),
      /not found in registry/,
    )
  })

  for (const launch of ['connect-ui', 'menu-ui', 'menu-shell']) {
    for (const missing of [false, true]) {
      it(`${launch} ${missing ? 'refuses a missing pin before spawning' : 'spawns the pinned executable'}`, async () => {
        const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
        Object.defineProperty(process.stdin, 'isTTY', {
          value: true,
          configurable: true,
        })
        const engine = getEngine(Engine.DuckDB)
        const lookup = mock.method(engine, 'getDuckDBPath', async () =>
          missing ? null : '/exact/duckdb',
        )
        const spawned: { command: string; args: string[] }[] = []
        mock.method(
          childProcess,
          'spawn',
          (command: string, args: string[]) => {
            spawned.push({ command, args })
            const child = new EventEmitter()
            queueMicrotask(() => child.emit('close', 0))
            return child as childProcess.ChildProcess
          },
        )
        syncBuiltinESMExports()
        mock.method(inquirer, 'prompt', async () => ({
          shellChoice: launch === 'menu-ui' ? 'duckdb-ui' : 'default',
        }))
        const errors: string[] = []
        mock.method(console, 'error', (...args: unknown[]) => {
          errors.push(args.join(' '))
        })
        mock.method(process, 'exit', () => {
          throw new Error('test exit')
        })
        try {
          if (launch === 'connect-ui') {
            const run = () =>
              connectCommand.parseAsync([
                'node',
                'spindb',
                'pinned-source',
                '--ui',
              ])
            if (missing) await assert.rejects(run, /test exit/)
            else await run()
          } else {
            await handleOpenShell('pinned-source')
          }
          assert.deepEqual(lookup.mock.calls[0].arguments, ['1.4.3'])
          if (missing) {
            assert.deepEqual(spawned, [])
            assert.match(
              errors.join(' '),
              /spindb engines download duckdb 1\.4\.3/,
            )
          } else {
            assert.deepEqual(spawned, [
              {
                command: '/exact/duckdb',
                args: [
                  entries.get('pinned-source')!.filePath,
                  ...(launch.endsWith('ui') ? ['-ui'] : []),
                ],
              },
            ])
          }
        } finally {
          if (stdinTty) Object.defineProperty(process.stdin, 'isTTY', stdinTty)
          else Reflect.deleteProperty(process.stdin, 'isTTY')
        }
      })
    }
  }

  it('resets the branch to the parent data and exact version together', async () => {
    await branchManager.createBranch({
      source: 'pinned-source',
      name: 'reset-branch',
      path: join(root, 'reset-branch.duckdb'),
    })
    entries.get('reset-branch')!.version = '1.5.5'
    const reset = await branchManager.resetBranch('reset-branch')
    assert.equal(reset.config.version, '1.4.3')
    assert.equal(entries.get('reset-branch')?.version, '1.4.3')
  })
})
