import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { withOnePoolConnection } from '../test-utils/one-pool-connection'
import { db } from './index'
import { executeWithoutJit } from './without-jit'

test('a statement Postgres would compile runs without JIT, and the connection keeps its setting', async () => {
  const explain = sql`EXPLAIN (ANALYZE, FORMAT JSON) SELECT sum(value) FROM generate_series(1, 10) AS value`
  const compiled = (rows: Record<string, unknown>[]) => 'JIT' in (rows[0]!['QUERY PLAN'] as object[])[0]!
  // With one free connection, every statement below runs on the same one.
  await withOnePoolConnection(async () => {
    await db.execute(sql`SET jit = on`)
    await db.execute(sql`SET jit_above_cost = 0`)
    try {
      expect(compiled(await db.execute(explain))).toBe(true)
      expect(compiled(await executeWithoutJit(explain))).toBe(false)
      expect(compiled(await db.execute(explain))).toBe(true)
    } finally {
      await db.execute(sql`RESET jit_above_cost`)
      await db.execute(sql`RESET jit`)
    }
  })
})
