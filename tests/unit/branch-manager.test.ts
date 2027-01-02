import { describe, it, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import {
  readFile,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findExternalTable,
  removeReplicaConnections,
} from '../../engines/mariadb/branch-isolation'
import {
  dictionaryFileNames,
  findExternalFile,
  isolateCopiedDataDir,
  setPersistedVariables,
} from '../../engines/mysql/branch-isolation'
import { paths } from '../../config/paths'
import { containerManager } from '../../core/container-manager'
import { branchManager } from '../../core/branch-manager'
import { isFileLockedError } from '../../core/file-database'
import { processManager } from '../../core/process-manager'
import { Engine, type ContainerConfig } from '../../types'

function cfg(
  name: string,
  extra: Partial<ContainerConfig> = {},
): ContainerConfig {
  return {
    name,
    engine: Engine.PostgreSQL,
    version: '17.0.0',
    port: 5432,
    database: 'db',
    created: '2026-01-01T00:00:00.000Z',
    status: 'stopped',
    ...extra,
  }
}

describe('branchManager.getBranchTree', () => {
  afterEach(() => mock.restoreAll())

  it('builds a lineage forest from branchParent edges', async () => {
    mock.method(containerManager, 'list', async () => [
      cfg('app'),
      cfg('app-feat', { branchParent: 'app' }),
      cfg('app-feat-2', { branchParent: 'app-feat' }),
      cfg('other'),
    ])

    const tree = await branchManager.getBranchTree()

    assert.deepEqual(
      tree.map((n) => n.name),
      ['app', 'other'],
      'roots are non-branches, sorted by name',
    )
    const app = tree.find((n) => n.name === 'app')
    assert.ok(app)
    assert.equal(app.children.length, 1)
    assert.equal(app.children[0].name, 'app-feat')
    assert.equal(app.children[0].children[0].name, 'app-feat-2')
  })

  it('treats a branch whose parent was deleted as a root (orphan)', async () => {
    mock.method(containerManager, 'list', async () => [
      cfg('orphan', { branchParent: 'gone' }),
    ])

    const tree = await branchManager.getBranchTree()

    assert.equal(tree.length, 1)
    assert.equal(tree[0].name, 'orphan')
  })
})

describe('branchManager.childrenOf', () => {
  afterEach(() => mock.restoreAll())

  it('returns immediate children only', async () => {
    mock.method(containerManager, 'list', async () => [
      cfg('p'),
      cfg('c1', { branchParent: 'p' }),
      cfg('c2', { branchParent: 'p' }),
      cfg('gc', { branchParent: 'c1' }),
      cfg('x'),
    ])

    const children = await branchManager.childrenOf('p')

    assert.deepEqual(children.sort(), ['c1', 'c2'])
  })
})

describe('branchManager.deleteBranch guard', () => {
  afterEach(() => mock.restoreAll())

  it('refuses to delete a branch that has children unless cascade is set', async () => {
    mock.method(containerManager, 'getConfig', async () => cfg('p'))
    mock.method(containerManager, 'list', async () => [
      cfg('p'),
      cfg('c', { branchParent: 'p' }),
    ])

    await assert.rejects(
      () => branchManager.deleteBranch('p'),
      /child branch/,
      'should throw a guard error naming child branches',
    )
  })

  it('throws when the container does not exist', async () => {
    mock.method(containerManager, 'getConfig', async () => null)

    await assert.rejects(() => branchManager.deleteBranch('nope'), /not found/)
  })
})

/**
 * CouchDB refusal placement (#276, review of #277).
 *
 * The guard first landed in `deleteBranch` by mistake, which had it backwards:
 * deletion copies nothing and must stay possible (it is how someone cleans up a
 * branch created before the refusal existed), while `resetBranch` - which
 * re-copies the parent's data directory - was left unguarded.
 *
 * Reset is the destructive one: it stops the branch AND the parent and removes
 * the branch's data directory before copying. So the refusal has to fire before
 * any of that happens, and these tests assert exactly that by spying on the
 * side-effecting collaborators.
 */
describe('branchManager CouchDB copy refusal', () => {
  afterEach(() => mock.restoreAll())

  function stubbedCollaborators(): {
    isRunning: ReturnType<typeof mock.fn>
    copy: ReturnType<typeof mock.fn>
    remove: ReturnType<typeof mock.fn>
  } {
    const isRunning = mock.fn(async () => true)
    const copy = mock.fn(async () => {
      throw new Error('copyContainerData must not be reached')
    })
    // `delete` is the real removal method on containerManager (there is no
    // `remove`), and mock.method throws on a name that is not a method.
    const remove = mock.fn(async () => {})
    mock.method(processManager, 'isRunning', isRunning)
    mock.method(containerManager, 'copyContainerData', copy)
    mock.method(containerManager, 'delete', remove)
    return { isRunning, copy, remove }
  }

  it('resetBranch refuses CouchDB without stopping or removing anything', async () => {
    mock.method(containerManager, 'getConfig', async (name: string) =>
      name === 'couch-branch'
        ? cfg('couch-branch', {
            engine: Engine.CouchDB,
            branchParent: 'couch',
            status: 'running',
          })
        : cfg('couch', { engine: Engine.CouchDB, status: 'running' }),
    )
    const spies = stubbedCollaborators()

    await assert.rejects(
      () => branchManager.resetBranch('couch-branch'),
      (error: Error) => {
        assert.equal(error.name, 'UnsupportedOperationError')
        assert.match(
          error.message,
          /^Resetting a branch is not supported for couchdb/,
        )
        return true
      },
    )

    // The whole point of guarding at the top: nothing was touched on the way out.
    assert.equal(
      spies.isRunning.mock.callCount(),
      0,
      'no server was probed or stopped',
    )
    assert.equal(spies.copy.mock.callCount(), 0, 'no data directory was copied')
    assert.equal(spies.remove.mock.callCount(), 0, 'no container was removed')
  })

  for (const { title, engine, file, content, reason } of [
    {
      title: 'a PostgreSQL standby',
      engine: Engine.PostgreSQL,
      file: 'standby.signal',
      content: '',
      reason: /standby of another PostgreSQL server/,
    },
    {
      title: 'an unknown mysqld-auto.cnf format',
      engine: Engine.MySQL,
      file: 'mysqld-auto.cnf',
      content: '{"Version":3}',
      reason: /format version 3/,
    },
  ])
    it(`refuses ${title} before stopping or removing anything`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'spindb-refused-'))
      mock.method(paths, 'getContainerPath', () => root)
      mock.method(paths, 'getContainerDataPath', () => join(root, 'data'))
      mock.method(containerManager, 'getConfig', async (name: string) =>
        name === 'copy'
          ? cfg('copy', { engine, branchParent: 'source' })
          : cfg(name, { engine }),
      )
      mock.method(containerManager, 'exists', async () => false)
      const spies = stubbedCollaborators()
      try {
        await mkdir(join(root, 'data'))
        await writeFile(join(root, 'data', file), content)
        for (const copy of [
          () =>
            branchManager.createBranch({
              source: 'source',
              name: 'new',
              offline: true,
            }),
          () => branchManager.resetBranch('copy', { offline: true }),
        ])
          await assert.rejects(copy, reason)
        assert.equal(spies.copy.mock.callCount(), 0)
        assert.deepEqual(await readdir(root), ['data'])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })

  it('refuses an empty data copy path instead of stopping the source', async () => {
    mock.method(containerManager, 'getConfig', async (name: string) =>
      cfg(name, { engine: Engine.MariaDB, branchParent: 'source' }),
    )
    mock.method(containerManager, 'exists', async () => false)
    const spies = stubbedCollaborators()
    for (const copy of [
      () =>
        branchManager.createBranch({
          source: 'source',
          name: 'new',
          dataCopy: '',
        }),
      () => branchManager.resetBranch('copy', { dataCopy: '' }),
    ])
      await assert.rejects(copy, /The data copy "" is not a folder/)
    assert.equal(spies.isRunning.mock.callCount(), 0)
    assert.equal(spies.copy.mock.callCount(), 0)
  })

  it('createBranch refuses CouchDB without stopping the source', async () => {
    mock.method(containerManager, 'getConfig', async () =>
      cfg('couch', { engine: Engine.CouchDB, status: 'running' }),
    )
    mock.method(containerManager, 'isValidName', () => true)
    mock.method(containerManager, 'exists', async () => false)
    const spies = stubbedCollaborators()

    await assert.rejects(
      () =>
        branchManager.createBranch({ source: 'couch', name: 'couch-branch' }),
      (error: Error) => {
        assert.match(error.message, /^Branching is not supported for couchdb/)
        return true
      },
    )
    assert.equal(
      spies.isRunning.mock.callCount(),
      0,
      'the source was never stopped',
    )
    assert.equal(spies.copy.mock.callCount(), 0)
  })

  it('deleteBranch still WORKS for CouchDB - deletion copies nothing', async () => {
    // The regression the misplaced guard caused: a CouchDB branch created before
    // the refusal existed could not be cleaned up.
    mock.method(containerManager, 'getConfig', async () =>
      cfg('couch-branch', {
        engine: Engine.CouchDB,
        branchParent: 'couch',
        status: 'stopped',
      }),
    )
    mock.method(containerManager, 'list', async () => [
      cfg('couch', { engine: Engine.CouchDB }),
      cfg('couch-branch', { engine: Engine.CouchDB, branchParent: 'couch' }),
    ])
    mock.method(processManager, 'isRunning', async () => false)
    const removed: string[] = []
    mock.method(containerManager, 'delete', async (name: string) => {
      removed.push(name)
    })

    const result = await branchManager.deleteBranch('couch-branch')

    assert.deepEqual(result.deleted, ['couch-branch'])
    assert.deepEqual(removed, ['couch-branch'])
  })
})

/**
 * C-142 follow-up: the classifier that decides whether a failed database-file
 * copy means "a writer holds this file" (retry, then fail with an actionable
 * message) or something else (surface it unchanged).
 *
 * The asymmetry is the load-bearing part. Windows reports a locked file as
 * EBUSY and sometimes EPERM/EACCES, so those have to count there. On POSIX the
 * same codes mean a genuine permission problem and files are not locked this
 * way at all - reinterpreting them would tell a user to "close every
 * connection" when the real answer is to fix the file's mode.
 */
describe('branch-manager: isFileLockedError', () => {
  const platform = process.platform
  const setPlatform = (value: NodeJS.Platform) =>
    Object.defineProperty(process, 'platform', { value, configurable: true })
  afterEach(() => setPlatform(platform))

  function errno(code: string, message = ''): NodeJS.ErrnoException {
    const error = new Error(
      message || `${code}: failed`,
    ) as NodeJS.ErrnoException
    error.code = code
    return error
  }

  it('treats EBUSY as locked on every platform', () => {
    for (const value of ['win32', 'darwin', 'linux'] as NodeJS.Platform[]) {
      setPlatform(value)
      assert.equal(isFileLockedError(errno('EBUSY')), true, value)
    }
  })

  it('treats EPERM and EACCES as locked ONLY on Windows', () => {
    setPlatform('win32')
    assert.equal(isFileLockedError(errno('EPERM')), true)
    assert.equal(isFileLockedError(errno('EACCES')), true)

    for (const value of ['darwin', 'linux'] as NodeJS.Platform[]) {
      setPlatform(value)
      assert.equal(
        isFileLockedError(errno('EPERM')),
        false,
        `${value}: EPERM is a permission problem, not a lock`,
      )
      assert.equal(isFileLockedError(errno('EACCES')), false, value)
    }
  })

  it('recognises a lock reported only in the message', () => {
    setPlatform('linux')
    assert.equal(
      isFileLockedError(
        new Error("EBUSY: resource busy or locked, copyfile 'a' -> 'b'"),
      ),
      true,
    )
    assert.equal(
      isFileLockedError(
        new Error(
          'The process cannot access the file because it is being used by another process.',
        ),
      ),
      true,
    )
  })

  it('leaves unrelated failures alone', () => {
    setPlatform('linux')
    assert.equal(isFileLockedError(errno('ENOENT')), false)
    assert.equal(isFileLockedError(errno('ENOSPC')), false)
    assert.equal(isFileLockedError(new Error('something else')), false)
    assert.equal(isFileLockedError(null), false)
    assert.equal(isFileLockedError(undefined), false)
  })
})

describe('copied MySQL-family data directories', () => {
  it('drops every MariaDB replica connection and nothing else', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spindb-isolation-'))
    const kept = [
      'aria_log_control',
      'ib_logfile0',
      'ibdata1',
      'mariadb_upgrade_info',
      'undo001',
    ]
    try {
      for (const name of [
        ...kept,
        'master.info',
        'master-ex@002dtra.info',
        'multi-master.info',
        'relay-log.info',
        'relay-log-ex@002dtra.info',
        'mariadb-relay-bin.000001',
        'mariadb-relay-bin.index',
        'mariadb-relay-bin-ex@002dtra.000002',
        'db-host-relay-bin.1000000',
      ])
        await writeFile(join(dir, name), '')
      await mkdir(join(dir, 'master-data'))
      await removeReplicaConnections(dir)
      assert.deepEqual(
        (await readdir(dir)).sort(),
        [...kept, 'master-data'].sort(),
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('finds a MariaDB table that keeps its data outside the directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spindb-isolation-'))
    try {
      await mkdir(join(dir, 'app'))
      await writeFile(join(dir, 'app', 'orders.ibd'), '')
      assert.equal(await findExternalTable(dir), null)
      await writeFile(join(dir, 'app', 'logs#P#p0.isl'), '/mnt/x.ibd')
      assert.equal(await findExternalTable(dir), join('app', 'logs#P#p0.isl'))
      // A database folder that is a link is looked into as well.
      await rename(join(dir, 'app'), join(dir, '.moved'))
      await symlink('.moved', join(dir, 'app'))
      await symlink('orders', join(dir, 'gone'))
      assert.match(String(await findExternalTable(dir)), /logs#P#p0\.isl$/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // A mysql.ibd of two pages in the format of mysqld 8.0 to 9.x: the file
  // header, then one index page. `linked: false` leaves a record's bytes in
  // the page but out of its chain, as InnoDB does with a dropped table.
  const mysqlDictionary = (
    records: Array<{ name: string; deleted?: boolean; linked?: boolean }>,
    options: { freed?: boolean; encrypted?: boolean } = {},
  ): Buffer => {
    const PAGE = 16384
    const file = Buffer.alloc(2 * PAGE)
    file.writeUInt32BE(options.encrypted ? 1 << 13 : 0, 54)
    file[150 + 24] = options.freed ? 0b0100 : 0
    const page = file.subarray(PAGE)
    page.writeUInt16BE(17855, 24)
    page.writeUInt16BE(0x8000 | (2 + records.length), 42)
    page[73] = 7
    let previous = 99
    let free = 120
    for (const { name, deleted, linked = true } of records) {
      const text = Buffer.from(name)
      const at = free + 7
      page[at - 7] = text.length & 0xff
      page[at - 6] = text.length < 128 ? text.length : 0x80 | (text.length >> 8)
      page[at - 5] = deleted ? 0x20 : 0
      text.copy(page, at)
      free = at + text.length + 8
      if (!linked) continue
      page.writeUInt16BE(at - previous, previous - 2)
      previous = at
    }
    page.writeUInt16BE((112 - previous) & 0xffff, previous - 2)
    return file
  }
  const own = { name: 'mysql.ibd' }

  it('finds a MySQL file that the data dictionary places elsewhere', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spindb-isolation-'))
    const find = async (...args: Parameters<typeof mysqlDictionary>) => {
      await writeFile(join(dir, 'mysql.ibd'), mysqlDictionary(...args))
      return findExternalFile(dir)
    }
    const outside = { name: '/mnt/fast\tdisk/app/t.ibd' }
    try {
      assert.equal(await findExternalFile(dir), null)
      assert.equal(await find([own, { name: './app/t#p#p0.ibd' }]), null)
      assert.equal(await find([own, outside]), outside.name)
      assert.equal(
        await find([{ name: '../elsewhere/u.ibu' }, own]),
        '../elsewhere/u.ibu',
      )
      // A dropped table never counts, wherever its bytes remain.
      assert.equal(await find([{ ...outside, deleted: true }, own]), null)
      assert.equal(await find([own, { ...outside, linked: false }]), null)
      // Nothing can be said about a dictionary that cannot be read.
      await assert.rejects(find([own], { encrypted: true }), /Cannot tell/)
      await assert.rejects(find([own], { freed: true }), /Cannot tell/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses a MySQL dictionary with a damaged record chain', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spindb-isolation-'))
    try {
      // The last record leads to itself, back to the first, or off the page.
      for (const next of [0, 0x10000 - 24, 16000]) {
        const file = mysqlDictionary([own, { name: './app/t.ibd' }])
        file.writeUInt16BE(next, 16384 + 120 + 7 + 9 + 8 + 7 - 2)
        assert.equal(dictionaryFileNames(file), null, String(next))
        await writeFile(join(dir, 'mysql.ibd'), file)
        await assert.rejects(findExternalFile(dir), /Cannot tell/)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('finds a MySQL file that only the redo log names after a crash', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spindb-isolation-'))
    // One redo log file whose first block starts at log position 8192. The
    // records after `checkpoint` bytes of it are still to be applied.
    const redoLog = async (options: {
      name: string
      before?: number
      checkpoint?: number
      encrypted?: boolean
      split?: boolean
    }) => {
      const { name, before = 0, checkpoint = 0, encrypted, split } = options
      const text = Buffer.from(name)
      const records = Buffer.alloc(before + 2 + text.length + 1)
      records.writeUInt16BE(text.length + 1, before)
      text.copy(records, before + 2)
      const blocks = Math.ceil(records.length / 496)
      const file = Buffer.alloc(2048 + (blocks + 1) * 512)
      file.writeBigUInt64BE(BigInt(8192 + 12 + checkpoint), 512 + 8)
      for (let i = 0; i < blocks; i++) {
        const content = records.subarray(i * 496, (i + 1) * 496)
        const block = file.subarray(2048 + i * 512)
        const length = content.length === 496 ? 512 : 12 + content.length
        block.writeUInt32BE(17 + i, 0)
        block.writeUInt16BE(length | (encrypted ? 0x8000 : 0), 4)
        content.copy(block, 12)
      }
      const [third, tenth] = ['#ib_redo3', '#ib_redo10'].map((log) =>
        join(dir, '#innodb_redo', log),
      )
      if (split) {
        await writeFile(third, file.subarray(0, 2048 + 512))
        await writeFile(
          tenth,
          Buffer.concat([Buffer.alloc(2048), file.subarray(2048 + 512)]),
        )
      } else await writeFile(third, file)
      return records.length
    }
    try {
      await mkdir(join(dir, '#innodb_redo'))
      await writeFile(join(dir, 'mysql.ibd'), mysqlDictionary([own]))
      const name = '/mnt/fast disk/app/t.ibd'
      // 480: the name continues in the next block.
      for (const before of [0, 480]) {
        const end = await redoLog({ name, before })
        await assert.rejects(
          findExternalFile(dir),
          /redo log names \/mnt\/fast/,
        )
        if (before > 0) continue
        await redoLog({ name, checkpoint: end })
        assert.equal(await findExternalFile(dir), null, 'a clean shutdown')
      }
      await redoLog({ name: './app/t.ibd' })
      assert.equal(await findExternalFile(dir), null, 'an ordinary crash')
      await redoLog({ name, encrypted: true })
      await assert.rejects(findExternalFile(dir), /encrypted or compressed/)
      // The name starts in one file and ends in the next.
      await redoLog({ name, before: 480, split: true })
      await assert.rejects(findExternalFile(dir), /redo log names \/mnt\/fast/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reads a MySQL file name of any length', () => {
    for (let length = 5; length <= 1536; length++) {
      const name = `/${'x'.repeat(length - 5)}.ibd`
      assert.deepEqual(dictionaryFileNames(mysqlDictionary([{ name }, own])), [
        name,
        own.name,
      ])
    }
  })

  it('isolates the settings of a leftover mysqld-auto.cnf.backup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spindb-isolation-'))
    const main = join(dir, 'mysqld-auto.cnf')
    const settings = (Value: string) =>
      setPersistedVariables('', {
        mysql_static_variables: { server_id: '1' },
        mysql_dynamic_variables: { max_connections: Value },
      })
    const kept = async () =>
      JSON.parse(await readFile(main, 'utf8')) as Record<
        string,
        Record<string, { Value: string }>
      >
    try {
      await writeFile(main, settings('10'))
      // mysqld would rename this over the main file on the next start.
      await writeFile(`${main}.backup`, settings('20'))
      await isolateCopiedDataDir(dir, 777)
      let file = await kept()
      assert.equal(file.mysql_static_variables.server_id.Value, '777')
      assert.equal(file.mysql_dynamic_variables.max_connections.Value, '20')
      await assert.rejects(readFile(`${main}.backup`), { code: 'ENOENT' })

      // mysqld ignores a backup that was cut short.
      await writeFile(`${main}.backup`, settings('30').slice(0, 40))
      await isolateCopiedDataDir(dir, 778)
      file = await kept()
      assert.equal(file.mysql_dynamic_variables.max_connections.Value, '20')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('changes only the named variables in mysqld-auto.cnf', () => {
    const own = {
      Value: '222',
      Metadata: { Host: 'h', User: 'u', Timestamp: 1 },
    }
    const result = JSON.parse(
      setPersistedVariables(
        JSON.stringify({
          Version: 2,
          mysql_dynamic_parse_early_variables: { max_connections: own },
          mysql_dynamic_variables: { event_scheduler: { ...own, Value: 'ON' } },
        }),
        {
          mysql_static_variables: { server_id: '9' },
          mysql_dynamic_variables: { event_scheduler: 'OFF' },
        },
      ),
    )
    assert.deepEqual(result.mysql_dynamic_parse_early_variables, {
      max_connections: own,
    })
    assert.equal(result.mysql_dynamic_variables.event_scheduler.Value, 'OFF')
    assert.equal(result.mysql_static_variables.server_id.Value, '9')
    assert.throws(() => setPersistedVariables('{"Version":1}', {}), /version 1/)
  })
})
