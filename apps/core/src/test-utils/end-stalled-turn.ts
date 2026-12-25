import { sql, type SQL } from 'drizzle-orm'
import { db, endStalledTurnsForTest } from '../db'
import { gitHubAuthorityTransaction } from '../services/integrations/github/trust-authority-lock'

/**
 * Run `work` until one of its GitHub authority transactions waits for a row that another transaction
 * holds, then end that transaction as the pool's watchdog does: by closing its connection while someone
 * waits behind it. Returns how `work` settled, once the row is free and the queue has moved on.
 *
 * `lockRow` takes the row, for example `select 1 from squads where id = ... for update`.
 */
export async function endTurnWaitingForRow<T>(
  lockRow: SQL,
  work: () => Promise<T>
): Promise<PromiseSettledResult<Awaited<T>>> {
  const held = Promise.withResolvers<number>()
  const release = Promise.withResolvers<void>()
  const holder = db.transaction(async (tx) => {
    if (!(await tx.execute(lockRow)).length) throw new Error('there is no such row to hold')
    const [session] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
    held.resolve(session!.pid)
    await release.promise
  })
  holder.catch(held.reject)
  const pid = await held.promise
  let settled = false
  const outcome = Promise.allSettled([work()]).then(([result]) => {
    settled = true
    return result
  })
  let behind: Promise<void> | undefined
  try {
    for (;;) {
      if (settled) throw new Error('the work finished without waiting for the row')
      const blocked = await db.execute(
        sql`select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`
      )
      if (blocked.length) break
      await Bun.sleep(5)
    }
    behind = gitHubAuthorityTransaction(async () => undefined)
    if (endStalledTurnsForTest() !== 1) throw new Error('what waits for the row is not an authority transaction')
  } finally {
    release.resolve()
    await holder
  }
  await behind
  return outcome
}

/**
 * Let the worker's tick retry every event it still owes. Its sweep walks through them with a cursor, so an
 * event can be behind it: one pass to wrap around, one to retry, and one to leave the cursor at the start.
 */
export async function retryUnmatchedOutputs(): Promise<void> {
  const { reconcileUnmatchedOutputs, routeEarlierOutputs } = await import('../services/integrations/outputs/runtime')
  for (let pass = 0; pass < 3; pass++) {
    await reconcileUnmatchedOutputs()
    await routeEarlierOutputs()
  }
}
