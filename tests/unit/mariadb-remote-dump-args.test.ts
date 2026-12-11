import { describe, it } from 'node:test'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  buildMariaDbRemoteDumpArgs,
  mariadbEngine,
} from '../../engines/mariadb/index'
import { paths } from '../../config/paths'
import { configManager } from '../../core/config-manager'
import { Engine, type ContainerConfig } from '../../types'
import { assert, assertDeepEqual, assertEqual } from '../utils/assertions'
import { buildMariaDbBackupArgs } from '../../engines/mariadb/backup'

const baseOptions = {
  host: 'mariadb.example.com',
  port: '3306',
  user: 'appuser',
  database: 'appdb',
  outputPath: '/tmp/appdb.sql',
}

describe('MariaDB remote dump args', () => {
  it('takes the dump in a single transaction', () => {
    const args = buildMariaDbRemoteDumpArgs(baseOptions)

    assert(
      args.includes('--single-transaction'),
      'remote dumps must read one consistent snapshot instead of reading each table at a different point in time',
    )
  })

  it('never passes the MySQL-only flags mariadb-dump rejects', () => {
    const args = buildMariaDbRemoteDumpArgs(baseOptions)

    assert(
      !args.some((arg) => arg.startsWith('--set-gtid-purged')),
      'mariadb-dump rejects --set-gtid-purged',
    )
    assert(
      !args.some((arg) => arg.startsWith('--column-statistics')),
      'mariadb-dump rejects --column-statistics',
    )
  })

  it('compresses the dump on the wire when asked to', () => {
    const args = buildMariaDbRemoteDumpArgs({ ...baseOptions, compress: true })

    assert(
      args.includes('--compress'),
      'a remote dump crosses the internet, so a MariaDB source must be compressed on the wire',
    )
    assert(
      !args.some((arg) => arg.startsWith('--compression-algorithms')),
      'mariadb-dump has no --compression-algorithms; only --compress exists',
    )
  })

  it('leaves the connection uncompressed by default', () => {
    // A non-MariaDB source must not be compressed: measured against a MySQL
    // 8.4 server whose auth plugin this client cannot load, --compress turns a
    // fast, explained failure into a process that never returns.
    const args = buildMariaDbRemoteDumpArgs(baseOptions)

    assert(
      !args.includes('--compress') && !args.includes('-C'),
      'compression must be opt-in per source flavor, not the default',
    )
  })

  it('builds the full argument list in order', () => {
    assertDeepEqual(
      buildMariaDbRemoteDumpArgs(baseOptions),
      [
        '-h',
        'mariadb.example.com',
        '-P',
        '3306',
        '-u',
        'appuser',
        '--single-transaction',
        '--result-file',
        '/tmp/appdb.sql',
        'appdb',
      ],
      'remote dump args should match the expected mariadb-dump invocation',
    )
  })

  it('qualifies bare excluded table names with the dumped database', () => {
    const args = buildMariaDbRemoteDumpArgs({
      ...baseOptions,
      excludeTables: ['sessions', 'other.audit_log'],
    })

    assert(
      args.includes('--ignore-table=appdb.sessions'),
      'bare table names should be qualified with the database being dumped',
    )
    assert(
      args.includes('--ignore-table=other.audit_log'),
      'already-qualified table names should be passed through unchanged',
    )
    assertEqual(
      args[args.length - 1],
      'appdb',
      'the database must stay the final positional argument',
    )
  })
})

describe('MariaDB local backup args', () => {
  it('includes routines and events in both backup formats', () => {
    for (const outputPath of ['/tmp/appdb.sql', undefined]) {
      const args = buildMariaDbBackupArgs({
        port: 3306,
        user: 'root',
        database: 'appdb',
        outputPath,
      })

      assert(
        args.includes('--routines') && args.includes('--events'),
        'a backup without these flags silently drops stored procedures, functions and events',
      )
      assertEqual(args[args.length - 1], 'appdb', 'database must be last')
    }
  })
})

describe('MariaDB instance identity check', () => {
  it(
    'uses the client beside the container server when config.json has no mariadb entry',
    { skip: process.platform === 'win32' },
    async (context) => {
      // C-775: a cloud container whose config.json registered only
      // mariadb-admin timed out on start and refused stop, because the
      // identity check looked up the client globally only.
      const root = await mkdtemp(join(tmpdir(), 'spindb-mariadb-client-'))
      try {
        const binPath = join(root, 'mariadb-11.8.9-linux-x64')
        const dataDir = join(root, 'data')
        await mkdir(join(binPath, 'bin'), { recursive: true })
        await mkdir(dataDir)
        const client = join(binPath, 'bin', 'mariadb')
        await writeFile(client, '#!/bin/sh\necho 1\n')
        await chmod(client, 0o755)

        context.mock.method(mariadbEngine, 'getBinaryPath', () => binPath)
        context.mock.method(paths, 'getContainerDataPath', () => dataDir)
        context.mock.method(configManager, 'getBinaryPath', async () => null)

        const container = {
          name: 'c775-identity-check',
          engine: Engine.MariaDB,
          version: '11.8.9',
          port: 3399,
          database: 'app',
        } as ContainerConfig

        const status = await mariadbEngine.status(container)

        assertEqual(
          status.running,
          true,
          'the identity check must run the mariadb client shipped with the container version',
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})
