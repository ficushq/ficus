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
 *
 * `timeoutMs` ends the statement on the server (SQLSTATE 57014) once it has run that long, which frees the
 * connection. It is asked for once the connection is there, so a deadline can count the wait for it.
 */
export function executeWithoutJit<T extends Record<string, unknown>>(query: SQL, timeoutMs?: () => number) {
  return db.transaction(async (tx) => {
    if (timeoutMs) await tx.execute(sql`SELECT set_config('statement_timeout', ${String(timeoutMs())}, true)`)
    await tx.execute(sql`SET LOCAL jit = off`)
    return tx.execute<T>(query)
  })
}
