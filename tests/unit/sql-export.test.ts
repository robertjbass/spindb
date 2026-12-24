import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseCsvRows,
  withoutDatabaseName as cockroachStatement,
} from '../../engines/cockroachdb/backup'
import {
  orderByDependency,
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
  })

  it('writes a ClickHouse view after the ones it reads', () => {
    const order = (...definitions: Array<[string, string]>) =>
      orderByDependency(
        definitions.map(([name, statement]) => ({ name, statement })),
      ).map(({ name }) => name)

    assert.deepEqual(
      order(
        ['c', 'CREATE VIEW c AS SELECT x FROM `my b`'],
        ['my b', 'CREATE VIEW `my b` AS SELECT x FROM a'],
        ['other', 'CREATE VIEW other AS SELECT 1'],
        ['a', 'CREATE VIEW a AS SELECT x FROM t'],
      ),
      ['a', 'my b', 'c', 'other'],
    )
    assert.deepEqual(
      order(
        ['v', "CREATE VIEW v AS SELECT dictGet('shop.d', 'p', id) FROM t"],
        ['d', 'CREATE DICTIONARY d (id UInt64) PRIMARY KEY id'],
      ),
      ['d', 'v'],
    )
    // Each names the other: nothing is lost.
    assert.deepEqual(
      order(
        ['a', 'CREATE VIEW a AS SELECT b FROM t'],
        ['b', 'CREATE VIEW b AS SELECT a FROM t'],
      ).sort(),
      ['a', 'b'],
    )
  })
})
