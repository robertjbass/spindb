import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseCsvRows,
  withoutDatabaseName as cockroachStatement,
} from '../../engines/cockroachdb/backup'
import { withoutDatabaseName as clickhouseStatement } from '../../engines/clickhouse/backup'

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
})
