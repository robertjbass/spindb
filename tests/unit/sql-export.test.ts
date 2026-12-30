import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseCsvRows,
  withoutDatabaseName as cockroachStatement,
} from '../../engines/cockroachdb/backup'
import {
  dumpDatabaseAsSql,
  orderByDependency,
  referencedNames,
  withoutDatabaseName as clickhouseStatement,
} from '../../engines/clickhouse/backup'

describe('CockroachDB and ClickHouse SQL export', () => {
  it('reads CSV values that hold line breaks, commas and quotes', () => {
    assert.deepEqual(parseCsvRows('a,b\n"x\ny","1,""2"""\n,NULL\n'), [
      ['x\ny', '1,"2"'],
      ['', 'NULL'],
    ])
    assert.deepEqual(parseCsvRows('a\n'), [])
  })

  it('leaves the database name out of a view, but not out of its strings', () => {
    assert.equal(
      cockroachStatement(
        `CREATE VIEW public.v AS SELECT 'shop.public.x', o.shop FROM shop.public.t, "shop".public.u, workshop.public.w`,
        'shop',
      ),
      `CREATE VIEW public.v AS SELECT 'shop.public.x', o.shop FROM public.t, public.u, workshop.public.w`,
    )
    assert.equal(
      clickhouseStatement(
        "CREATE VIEW shop.v AS SELECT 'it\\'s shop.n', a.shop FROM `shop`.`n`, workshop.w",
        'shop',
      ),
      "CREATE VIEW v AS SELECT 'it\\'s shop.n', a.shop FROM `n`, workshop.w",
    )
    assert.equal(
      clickhouseStatement(
        "CREATE TABLE shop.t (`x` UInt64, `y` Int32 DEFAULT dictGet('shop.d', 'shop.y', x), `z` String DEFAULT 'shop.d')",
        'shop',
      ),
      "CREATE TABLE t (`x` UInt64, `y` Int32 DEFAULT dictGet('d', 'shop.y', x), `z` String DEFAULT 'shop.d')",
    )
  })

  it('finds what a ClickHouse view reads in its own database', () => {
    assert.deepEqual(
      [
        ...referencedNames(
          "CREATE MATERIALIZED VIEW shop.v TO shop.`my t` AS SELECT o.x AS events, 'orders' FROM shop.orders AS o INNER JOIN archive.items ON 1 WHERE dictGet('shop.d', 'p', x)",
          'shop',
        ),
      ],
      ['v', 'my t', 'orders', 'd'],
    )
  })

  it('writes a ClickHouse view after the ones it reads', () => {
    const order = (...definitions: Array<[string, string]>) =>
      orderByDependency(
        definitions.map(([name, create_table_query]) => ({
          name,
          create_table_query,
        })),
        'shop',
      ).map(({ name }) => name)

    assert.deepEqual(
      order(
        ['c', 'CREATE VIEW shop.c AS SELECT x FROM shop.`my b`'],
        ['my b', 'CREATE VIEW shop.`my b` AS SELECT x FROM shop.a'],
        ['other', 'CREATE VIEW shop.other AS SELECT 1'],
        ['a', 'CREATE VIEW shop.a AS SELECT x FROM shop.t'],
      ),
      ['a', 'my b', 'c', 'other'],
    )
    assert.deepEqual(
      order(
        [
          'v',
          "CREATE VIEW shop.v AS SELECT dictGet('shop.d', 'p', x) FROM shop.t",
        ],
        ['d', 'CREATE DICTIONARY shop.d (`x` UInt64) PRIMARY KEY x'],
      ),
      ['d', 'v'],
    )
    // A column or a text with the name of a view is not that view.
    assert.deepEqual(
      order(
        [
          'a',
          "CREATE VIEW shop.a AS SELECT x AS b, 'shop.b' AS y, t.b FROM shop.t",
        ],
        ['b', 'CREATE MATERIALIZED VIEW shop.b AS SELECT x FROM shop.a'],
      ),
      ['a', 'b'],
    )
  })

  it('does not write the rows of a ClickHouse view that another table keeps', async () => {
    const tables = [
      [
        'mv',
        'MaterializedView',
        'CREATE MATERIALIZED VIEW shop.mv TO shop.z AS SELECT x FROM shop.src',
      ],
      ['src', 'MergeTree', 'CREATE TABLE shop.src (`x` Int8)'],
      ['z', 'MergeTree', 'CREATE TABLE shop.z (`x` Int8)'],
    ].map(([name, engine, create_table_query]) =>
      JSON.stringify({ name, engine, create_table_query, uuid: name }),
    )
    const { sql } = await dumpDatabaseAsSql(
      async (query) =>
        query.includes('system.tables')
          ? tables.join('\n')
          : 'INSERT INTO table (`x`) VALUES (1);\n',
      'shop',
    )
    assert.deepEqual(
      sql.match(/^(?:CREATE|INSERT INTO) .*?(?= \()|^CREATE MAT.*/gm),
      [
        'CREATE TABLE src',
        'INSERT INTO `src`',
        'CREATE TABLE z',
        'INSERT INTO `z`',
        'CREATE MATERIALIZED VIEW mv TO z AS SELECT x FROM src;',
      ],
    )
  })

  it('names the ClickHouse table whatever insert settings the user has', async () => {
    for (const start of [
      'INSERT INTO table (`x`) VALUES',
      'INSERT INTO table VALUES',
      'REPLACE INTO `my t` VALUES',
      'INSERT INTO other (x) VALUES',
    ]) {
      const { sql } = await dumpDatabaseAsSql(
        async (query) =>
          query.includes('system.tables')
            ? '{"name":"a","engine":"Log","create_table_query":"CREATE TABLE a (`x` String)","uuid":"a"}'
            : `${start} ('INSERT INTO table (');\n`,
        'shop',
      )
      const insert = sql.split('\n').find((line) => / INTO /.test(line))
      assert.match(
        insert!,
        /^INSERT INTO `a` (\(`?x`?\) )?VALUES \('INSERT INTO table \('\);$/,
      )
    }
  })
})
