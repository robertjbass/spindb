import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { gzipSync } from 'zlib'
import { assertDumpFitsDatabase, scanDump } from '../../core/dump-target'
import { Engine } from '../../types'

async function other(engine: Engine, sql: string): Promise<string | null> {
  const scan = await scanDump(sql.split('\n'), { database: 'shop', engine })
  return scan.otherDatabase
}

describe('scanDump', () => {
  const refused: Array<[string, Engine, string]> = [
    [
      'pg_dump --create',
      Engine.PostgreSQL,
      'SET x = 1;\nCREATE DATABASE billing WITH TEMPLATE = template0;',
    ],
    [
      'a DROP after \\g',
      Engine.PostgreSQL,
      'SELECT 1\n\\g\nDROP DATABASE billing;',
    ],
    [
      'a DROP after \\gset at the end of a line',
      Engine.PostgreSQL,
      'SELECT 1 AS a \\gset\nDROP DATABASE billing;',
    ],
    [
      'a DROP sent with \\gexec',
      Engine.PostgreSQL,
      'DROP DATABASE billing \\gexec\nSELECT 1;',
    ],
    [
      'a DROP after \\;',
      Engine.PostgreSQL,
      'SELECT 1\\; DROP DATABASE billing;',
    ],
    [
      'a DROP after \\r',
      Engine.PostgreSQL,
      'SELECT 1\n\\r\nDROP DATABASE billing;',
    ],
    [
      'a DROP before a \\r that psql skips',
      Engine.PostgreSQL,
      'DROP DATABASE billing\n\\if false\n\\r\n\\endif\n;',
    ],
    [
      'a DROP before an invalid \\r;',
      Engine.PostgreSQL,
      'DROP DATABASE billing\n\\r;\n;',
    ],
    ['a psql connect', Engine.PostgreSQL, 'SELECT 1;\n\\connect billing'],
    [
      'a psql connect string',
      Engine.PostgreSQL,
      `\\connect -reuse-previous=on "dbname='billing'"`,
    ],
    [
      'mysqldump --databases',
      Engine.MySQL,
      '/*!40000 DROP DATABASE IF EXISTS `billing`*/;',
    ],
    [
      'a versioned CREATE',
      Engine.MySQL,
      'CREATE DATABASE /*!32312 IF NOT EXISTS*/ `billing` /*!40100 DEFAULT CHARACTER SET utf8mb4 */;',
    ],
    [
      'USE in the middle of a line',
      Engine.MySQL,
      'SET NAMES utf8mb4; USE billing;',
    ],
    [
      'a statement split over lines',
      Engine.MySQL,
      'DROP TABLE\n  IF EXISTS\n  billing.orders;',
    ],
    [
      'a qualified INSERT',
      Engine.MySQL,
      'INSERT IGNORE INTO `billing`.`orders` VALUES (1);',
    ],
    [
      'a qualified CREATE',
      Engine.MariaDB,
      'CREATE TABLE IF NOT EXISTS billing.orders (id int);',
    ],
    [
      'a last statement without a delimiter',
      Engine.MariaDB,
      'SELECT 1;\nUSE billing',
    ],
    ['ClickHouse USE', Engine.ClickHouse, 'USE billing;'],
    [
      'a qualified ClickHouse INSERT',
      Engine.ClickHouse,
      'INSERT INTO billing.orders VALUES (1);',
    ],
    ['CockroachDB USE', Engine.CockroachDB, 'USE billing;'],
    [
      'CockroachDB SET database',
      Engine.CockroachDB,
      "SET database = 'billing';",
    ],
    [
      'a three-part CockroachDB name',
      Engine.CockroachDB,
      'INSERT INTO billing.public.orders VALUES (1);',
    ],
  ]
  for (const [name, engine, sql] of refused) {
    it(`finds ${name}`, async () => {
      assert.equal(await other(engine, sql), 'billing')
    })
  }

  it('finds the other database late in a long list', async () => {
    const names = Array.from({ length: 200 }, (_, i) => `shop.t${i}`)
    const drop = `DROP TABLE ${names.join(',\n')}, billing.orders;`
    assert.equal(await other(Engine.MySQL, drop), 'billing')
    assert.equal(
      await other(Engine.MySQL, 'RENAME TABLE a TO billing.a;'),
      'billing',
    )
  })

  it('reads the rows of a table with many columns', async () => {
    const columns = Array.from({ length: 200 }, (_, i) => `"column_${i}"`)
    const sql = `COPY public.t (${columns.join(', ')}) FROM stdin;\nit's\n\\.\n`
    assert.deepEqual(
      await scanDump(sql.split('\n'), {
        database: 'shop',
        engine: Engine.PostgreSQL,
      }),
      { otherDatabase: null, isComplete: true },
    )
  })

  const allowed: Array<[string, Engine, string]> = [
    [
      'the chosen database',
      Engine.MySQL,
      'CREATE DATABASE `shop`;\nUSE `shop`;\nDROP TABLE shop.orders;',
    ],
    [
      'a name in a string',
      Engine.MySQL,
      "INSERT INTO t VALUES ('it\\'s; USE billing;');",
    ],
    [
      'a name in a comment',
      Engine.MySQL,
      '-- USE billing;\n/* USE billing; */ SELECT 1; # USE billing;',
    ],
    [
      'a trigger body',
      Engine.MySQL,
      'DELIMITER ;;\n/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`%`*/ /*!50003 TRIGGER `t` AFTER INSERT ON `a` FOR EACH ROW BEGIN\nINSERT INTO audit.log VALUES (1);\nEND */;;\nDELIMITER ;\nSELECT 1;',
    ],
    [
      'the mariadb-dump sandbox line',
      Engine.MariaDB,
      '/*M!999999\\- enable the sandbox mode */ \nSELECT 1;',
    ],
    [
      'a decimal and a column',
      Engine.MySQL,
      'INSERT INTO t VALUES (1.5);\nUPDATE t SET t.a = 2.5;',
    ],
    [
      'a PostgreSQL schema',
      Engine.PostgreSQL,
      'CREATE TABLE billing.orders (id int);\nINSERT INTO billing.orders VALUES (1);',
    ],
    [
      'a function body',
      Engine.PostgreSQL,
      'CREATE FUNCTION f() RETURNS void AS $_$\nCREATE DATABASE billing;\n$_$ LANGUAGE sql;',
    ],
    [
      'COPY rows',
      Engine.PostgreSQL,
      "COPY public.t (a) FROM stdin;\nCREATE DATABASE billing; it's\n\\connect billing\n\\.\nSELECT 1;",
    ],
    [
      'a backslash command in a string',
      Engine.PostgreSQL,
      "INSERT INTO t VALUES ('\n\\g\nDROP DATABASE billing;\n\\connect billing');",
    ],
    [
      'pg_dump restrict lines',
      Engine.PostgreSQL,
      '\\restrict abc\nSELECT 1;\n\\unrestrict abc',
    ],
    [
      'connect to the same database',
      Engine.PostgreSQL,
      '\\connect - other_user\nSELECT 1;',
    ],
    [
      'a CockroachDB schema',
      Engine.CockroachDB,
      'INSERT INTO billing.orders VALUES (1);',
    ],
  ]
  for (const [name, engine, sql] of allowed) {
    it(`allows ${name}`, async () => {
      assert.deepEqual(
        await scanDump(sql.split('\n'), { database: 'shop', engine }),
        { otherDatabase: null, isComplete: true },
      )
    })
  }

  it('reports a file that ends inside a string or rows', async () => {
    for (const [engine, sql] of [
      [Engine.MySQL, "INSERT INTO t VALUES ('cut o"],
      [Engine.PostgreSQL, 'COPY t (a) FROM stdin;\n1\n2'],
    ] as const) {
      const scan = await scanDump(sql.split('\n'), { database: 'shop', engine })
      assert.equal(scan.isComplete, false)
    }
  })
})

describe('assertDumpFitsDatabase', () => {
  let folder: string
  before(async () => {
    folder = await mkdtemp(join(tmpdir(), 'dump-target-'))
  })
  after(() => rm(folder, { recursive: true, force: true }))

  it('reads gzip, and leaves a zipped pg_dump archive alone', async () => {
    const options = { database: 'shop', format: 'compressed' }
    const sql = join(folder, 'dump.sql.gz')
    await writeFile(sql, gzipSync('SELECT 1;\r\nUSE billing;\r\n'))
    await assert.rejects(
      assertDumpFitsDatabase(sql, { ...options, engine: Engine.MySQL }),
      { code: 'DUMP_TARGETS_OTHER_DATABASE' },
    )
    const archive = join(folder, 'dump.gz')
    await writeFile(archive, gzipSync("PGDMP\x01 'binary"))
    await assertDumpFitsDatabase(archive, {
      ...options,
      engine: Engine.PostgreSQL,
    })
  })
})
