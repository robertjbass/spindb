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
    [
      'a joined UPDATE',
      Engine.MySQL,
      'UPDATE shop.a JOIN billing.b ON a.id = b.id SET a.x = 1, b.x = f(1, 2);',
    ],
    [
      'a listed UPDATE through an alias',
      Engine.MariaDB,
      "UPDATE IGNORE a, (c, `billing`.`b` AS `z`) SET a.x = 'y', `z`.x = 1 WHERE a.id = 1;",
    ],
    [
      'an UPDATE of a fully named column',
      Engine.MySQL,
      `UPDATE a, billing.b SET ${'a.x = 1, '.repeat(100)} billing.b.x = 1;`,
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
      'an UPDATE that only reads another database',
      Engine.MySQL,
      'UPDATE a JOIN billing.b z ON f(a.id, z.id) JOIN (SELECT id FROM billing.c) q SET a.x = z.x, y = q.id WHERE a.x = 1 ORDER BY a.x, z.x = 1;',
    ],
    [
      'an UPDATE of a name used in both databases',
      Engine.MySQL,
      'UPDATE t JOIN billing.t ON 1 SET t.x = 1;',
    ],
    [
      'a last statement without a delimiter',
      Engine.PostgreSQL,
      'SELECT 1;\nINSERT INTO t VALUES (1, (2))',
    ],
    [
      'a mysqldump file without its last line',
      Engine.MySQL,
      '-- MySQL dump 10.13  Distrib 8.4.3\nSELECT 1;\n/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;',
    ],
    [
      'inline ClickHouse rows',
      Engine.ClickHouse,
      'INSERT INTO t FORMAT TSV\n1\t:(',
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

  it('reports a file that was cut off', async () => {
    for (const [engine, sql] of [
      [Engine.MySQL, "INSERT INTO t VALUES ('cut o"],
      [Engine.PostgreSQL, 'COPY t (a) FROM stdin;\n1\n2'],
      [Engine.PostgreSQL, 'CREATE TABLE t (\n  a int'],
      [Engine.CockroachDB, 'INSERT INTO t (a) VALUES\n(1),\n'],
      [Engine.MySQL, 'INSERT INTO `t` VALUES\n'],
      [Engine.MySQL, 'SELECT 1;\n/*!50003 CREATE TRIGGER t'],
      [Engine.MySQL, '-- MySQL dump 10.13  Distrib 8.4.3\nSELECT 1;'],
      [Engine.MariaDB, '-- MariaDB dump 10.19-11.8.8-MariaDB\nSELECT 1;'],
      [Engine.PostgreSQL, '--\n-- PostgreSQL database dump\n--\nSELECT 1;'],
      [
        Engine.ClickHouse,
        '-- ClickHouse backup generated by SpinDB\nINSERT INTO t (`a`) VALUES (1),',
      ],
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
