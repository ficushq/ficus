import { sql } from 'drizzle-orm'
import { checkPoolUseInTransaction, db, type DbTx } from '../../../db'
import { KeyedSerialQueue } from '../../../lib/infra/inflight'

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
 * A transaction that takes this lock first should be opened with
 * {@link gitHubAuthorityTransaction}, so that it waits its turn without a connection.
 */
export async function lockGitHubTrustAuthority(tx: DbTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(438, 5)`)
}

const authorityTransactions = new KeyedSerialQueue()

/**
 * Open a transaction whose first statement takes the authority lock.
 *
 * The lock lets one such transaction run at a time anyway. Letting the others open theirs only parks
 * a connection each, and a burst of events then starves every other query of this process and, behind
 * PgBouncer, of the other one too. So they queue here, in order, before they ask for a connection.
 * The queue protects nothing by itself: `run` must still take the lock, which also covers the other
 * process and the transactions that take it later on.
 */
export function gitHubAuthorityTransaction<T>(run: (tx: DbTx) => Promise<T>): Promise<T> {
  // The transaction ahead may need the connection this caller already holds.
  checkPoolUseInTransaction('a GitHub authority transaction')
  return authorityTransactions.run('authority', () => db.transaction(run))
}

/** The same for an event of any integration: only GitHub events take the lock. */
export function outputAuthorityTransaction<T>(
  integration: string | undefined,
  run: (tx: DbTx) => Promise<T>
): Promise<T> {
  return integration === 'github' ? gitHubAuthorityTransaction(run) : db.transaction(run)
}
