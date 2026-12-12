import type postgres from 'postgres'

const MIGRATION_LOCK_TIMEOUT_MS = 5 * 60_000

/** Lock an already reserved direct session; do not call from inside a transaction. */
export async function withMigrationLock<T>(
  connection: postgres.ReservedSql,
  run: () => Promise<T>,
  { timeoutMs = MIGRATION_LOCK_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<T> {
  const deadline = performance.now() + timeoutMs
  let backoff = 50
  for (;;) {
    // A blocking advisory waiter holds a virtual transaction that a concurrent
    // index build on the owner session can wait on. Each probe commits before
    // sleeping, so the existing migration can finish and release its lock.
    const [probe] = await connection<{ acquired: boolean }[]>`SELECT pg_try_advisory_lock(42) AS acquired`
    if (probe?.acquired) break
    const remaining = deadline - performance.now()
    if (remaining <= 0) throw new Error('Timed out waiting for the database migration lock')
    await Bun.sleep(Math.min(backoff, remaining))
    if (performance.now() >= deadline) throw new Error('Timed out waiting for the database migration lock')
    backoff = Math.min(backoff * 2, 1000)
  }

  const release = async () => {
    const [unlock] = await connection<{ released: boolean }[]>`SELECT pg_advisory_unlock(42) AS released`
    if (!unlock?.released) throw new Error('Database migration session no longer holds its lock')
  }
  let result: T
  try {
    result = await run()
  } catch (error) {
    // Do not hide the migration failure with a secondary connection error.
    await release().catch(() => {})
    throw error
  }
  await release()
  return result
}
