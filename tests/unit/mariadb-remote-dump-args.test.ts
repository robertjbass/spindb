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
import { findMariaDbClientPluginDir } from '../../engines/mariadb/client-plugins'
import { normalizeMysqlDumpForMariaDb } from '../../engines/mariadb/dump-normalize'
import { createMariaDbDumpNormalizer } from '../../engines/mysql/dump-normalize'
import { parseConnectionString } from '../../engines/mariadb/restore'
import { parseConnectionString as parseMysqlConnectionString } from '../../engines/mysql/restore'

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
        '--',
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

describe('MariaDB target, MySQL source', () => {
  it('points the client at the login plugins that ship beside it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spindb-plugins-'))
    try {
      const tool = join(root, 'bin', 'mariadb-dump')
      const pluginDir = join(root, 'lib', 'plugin')
      await mkdir(join(root, 'bin'))
      await mkdir(pluginDir, { recursive: true })
      await writeFile(tool, '')
      assertEqual(
        findMariaDbClientPluginDir(tool),
        undefined,
        'without the plugins the compiled-in path must stay in charge',
      )

      const extension = process.platform === 'win32' ? 'dll' : 'so'
      await writeFile(join(pluginDir, `caching_sha2_password.${extension}`), '')
      const found = findMariaDbClientPluginDir(tool)
      assert(
        found !== undefined && found.endsWith(join('lib', 'plugin')),
        `the bundled plugin directory should be found, got: ${found}`,
      )
      assert(
        buildMariaDbRemoteDumpArgs({
          ...baseOptions,
          pluginDir: found,
        }).includes(`--plugin-dir=${found}`),
        'the dump must be told where the plugins are',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('maps the collations the target does not know, and only those', () => {
    const map = (name: string, version?: string) =>
      normalizeMysqlDumpForMariaDb(`COLLATE=${name};`, version).line

    for (const [name, mapped] of [
      ['utf8mb4_0900_ai_ci', 'utf8mb4_uca1400_nopad_ai_ci'],
      ['utf8mb4_0900_bin', 'utf8mb4_nopad_bin'],
      ['utf8mb4_es_trad_0900_as_cs', 'utf8mb4_uca1400_spanish2_nopad_as_cs'],
    ]) {
      assertEqual(map(name, '10.11.19'), `COLLATE=${mapped};`, name)
      assertEqual(map(name), `COLLATE=${mapped};`, `${name}, no version`)
      assertEqual(map(name, '11.8.9'), `COLLATE=${name};`, `${name} on 11.8`)
    }
    // No MariaDB version has these.
    assertEqual(
      map('utf8mb4_nb_0900_ai_ci', '11.8.9'),
      'COLLATE=utf8mb4_uca1400_danish_nopad_ai_ci;',
      'Norwegian sorts like Danish',
    )
    assertEqual(
      map('utf8mb4_ja_0900_as_cs_ks', '11.8.9'),
      'COLLATE=utf8mb4_uca1400_nopad_as_cs;',
      'the rest use the language-neutral order',
    )
  })

  it('leaves a collation name in quoted text alone', () => {
    assertEqual(
      normalizeMysqlDumpForMariaDb(
        "`v` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT 'utf8mb4_0900_ai_ci',",
        '10.11.19',
      ).line,
      "`v` varchar(64) COLLATE utf8mb4_uca1400_nopad_ai_ci DEFAULT 'utf8mb4_0900_ai_ci',",
      'only the collation should change',
    )
  })

  it('leaves row data that names a collation alone', () => {
    const normalizer = createMariaDbDumpNormalizer((line) =>
      normalizeMysqlDumpForMariaDb(line, '10.11.19'),
    )
    for (const line of [
      'INSERT INTO `log` VALUES',
      "(1,'was utf8mb4_0900_ai_ci'),",
      "(2,'was utf8mb4_0900_ai_ci');",
    ]) {
      assertEqual(normalizer.next(line).line, line, 'rows are data')
    }
  })

  it('decodes percent-encoded credentials in a source URL', () => {
    for (const parse of [parseConnectionString, parseMysqlConnectionString]) {
      const source = parse('mysql://a%40b:p%40ss%2F1%23@db.example.com/my%20db')
      assertEqual(source.user, 'a@b', 'user')
      assertEqual(source.password, 'p@ss/1#', 'password')
      assertEqual(source.database, 'my db', 'database')
      assertEqual(
        parse('mysql://u:100%x@db.example.com/d').password,
        '100%x',
        'a stray percent sign is used as typed',
      )
    }
  })
})
