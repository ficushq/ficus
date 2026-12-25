import { sql } from 'drizzle-orm'
import { db, transactionInTurn, type DbTx } from '../../../db'

/**
 * How long a holder may wait for one lock, a row or another advisory lock, until its transaction ends.
 * The watchdog ends a silent holder after 25 s by closing its connection, but Postgres does not notice
 * that while the statement waits: the session keeps the authority lock until the row is free, so
 * everyone behind it is held up and ended in turn. Postgres itself ends this wait earlier, which rolls
 * back and frees the authority lock at once.
 */
export const AUTHORITY_ROW_LOCK_TIMEOUT_MS = 20_000

/**
 * Serializes infrequent human trust and API RBAC writes, including links whose
 * subjects do not yet appear in the dynamic-trust scan. Always acquire BEFORE
 * user/proof/trust row locks; transaction-scoped, with no provider I/O inside.
 *
 * GitHub output effects take it too (`lockGitHubOutputAuthority`), and deliberately in the
 * same exclusive mode: effect transactions lock the squad row FOR SHARE and some later upgrade
 * it, so two effects running concurrently under a shared advisory lock deadlock on that row.
 * Relaxing this needs those upgrades removed first.
 *
 * While holding it, query ONLY through `tx`. Everyone waiting for this lock keeps a pool connection
 * (and, behind PgBouncer, one of its few server connections), so a holder that asks the global pool
 * for a second one can wait for ever: Postgres sees no deadlock, and the whole process stalls until
 * the liveness watchdog destroys the pool (2026-12-25).
 *
 * A holder can fail at any statement: the database, {@link AUTHORITY_ROW_LOCK_TIMEOUT_MS} or the
 * watchdog may end it. So every caller either reports the failure or leaves something durable that a
 * later pass picks up. See "Work under the GitHub authority lock" in docs/wiki/database.md.
 *
 * A transaction that takes this lock first should be opened with
 * {@link gitHubAuthorityTransaction}, so that it waits its turn without a connection.
 */
export async function lockGitHubTrustAuthority(tx: DbTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(438, 5)`)
  // Only now: the limit is for what the holder waits for, not for its turn.
  await tx.execute(sql`SELECT set_config('lock_timeout', ${String(AUTHORITY_ROW_LOCK_TIMEOUT_MS)}, true)`)
}

/**
 * Open a transaction whose first statement takes the authority lock.
 *
 * The lock lets one such transaction run at a time anyway. Letting the others open theirs only parks
 * a connection each, and a burst of events then starves every other query of this process and, behind
 * PgBouncer, of the other one too. So they queue here, in order, before they ask for a connection.
 * The queue protects nothing by itself: `run` must still take the lock, which also covers the other
 * process and the transactions that take it later on. When the one in front gets no answer from the
 * database, the pool's watchdog ends it (`endStalledTurns` in db/connection.ts).
 */
export function gitHubAuthorityTransaction<T>(run: (tx: DbTx) => Promise<T>): Promise<T> {
  return transactionInTurn('GitHub authority', run)
}

/** The same for an event of any integration: only GitHub events take the lock. */
export function outputAuthorityTransaction<T>(
  integration: string | undefined,
  run: (tx: DbTx) => Promise<T>
): Promise<T> {
  return integration === 'github' ? gitHubAuthorityTransaction(run) : db.transaction(run)
}
