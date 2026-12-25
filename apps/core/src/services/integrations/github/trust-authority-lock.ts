import { sql } from 'drizzle-orm'
import type { DbTx } from '../../../db'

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
 */
export async function lockGitHubTrustAuthority(tx: DbTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(438, 5)`)
}
