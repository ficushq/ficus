import { sql } from 'drizzle-orm'
import { db } from '../db'
import { getPoolMax } from '../db/connection'

/**
 * Run `work` while the main pool has exactly one free connection.
 *
 * A transaction that asks the global pool for a second connection while it is open can then never
 * get one, so hold-and-wait shows up every time instead of only under load. When `work` does not
 * finish in time, the held connections are given back so it can complete, and this throws.
 */
export async function withOnePoolConnection<T>(work: () => Promise<T>, timeoutMs = 5_000): Promise<T> {
  const gate = Promise.withResolvers<void>()
  const ready: Promise<void>[] = []
  const held: Promise<void>[] = []
  for (let index = 1; index < getPoolMax(); index++) {
    const taken = Promise.withResolvers<void>()
    ready.push(taken.promise)
    const transaction = db.transaction(async (tx) => {
      await tx.execute(sql`select 1`)
      taken.resolve()
      await gate.promise
    })
    transaction.catch(taken.reject)
    held.push(transaction)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.all(ready)
    const running = work()
    const stuck = new Promise<'stuck'>((resolve) => {
      timer = setTimeout(() => resolve('stuck'), timeoutMs)
    })
    if ((await Promise.race([running.then(() => 'done' as const), stuck])) === 'stuck') {
      gate.resolve()
      await running.catch(() => undefined)
      throw new Error('an open transaction waited for a second connection from the global pool')
    }
    return await running
  } finally {
    clearTimeout(timer)
    gate.resolve()
    await Promise.allSettled(held)
  }
}
