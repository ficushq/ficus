import { sql, type SQL } from 'drizzle-orm'
import { db } from './index'

/**
 * Run one statement of the main pool without Postgres's JIT compilation.
 *
 * Postgres compiles a statement to machine code when its ESTIMATED cost is over `jit_above_cost`
 * (100,000). A long statement with many subqueries is easily estimated in the millions and then
 * compiles hundreds of functions on every run, because the compiled code is not kept. The squad demand
 * snapshot spent 5.8 s compiling and 1 ms reading, with a pool connection taken the whole time.
 *
 * The setting ends with the transaction, so the connection goes back to the pool unchanged, also behind
 * a transaction pooler. Use it for a long statement that reads few rows; JIT can pay off for one that
 * computes over very many.
 */
export function executeWithoutJit<T extends Record<string, unknown>>(query: SQL) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL jit = off`)
    return tx.execute<T>(query)
  })
}
