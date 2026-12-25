import { ensureTestDatabase, nestedPoolUseCheck } from './test-readiness'
import { drizzle } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { join } from 'path'
import * as schema from './schema'
import { validateDatabaseConnection } from './validate-connection'
import {
  createPostgresConnection,
  getDirectConnectionString,
  DEDICATED_CONNECTION_SESSION,
  getConnectionString,
  withDedicatedConnectionSlot,
} from './connection'
import { waitForDb } from './wait'
import { logNestedPoolUse, PoolActivity, withPoolActivity } from './pool-activity'
import { withQueryCancellation } from './query-cancellation'
import { createLogger } from '../lib/infra/logger'
import { MONOREPO_ROOT } from '../lib/paths'
import { migrateDatabase } from './migrator'
import { withMigrationLock } from './migration-lock'
import { assertMigrationsMatchBuild } from './migration-build-manifest'

const log = createLogger('db')

// A test DB is needed only when this database entrypoint is loaded, not when
// Bun preloads the test environment. Production has no registered initializer.
await ensureTestDatabase()
const connectionString = getConnectionString()
validateDatabaseConnection(connectionString, 'db/index')

type DatabaseQueryObserver = (query: string, params: unknown[]) => void
let databaseQueryObserver: DatabaseQueryObserver | undefined

/** Test seam at Drizzle's query boundary; observes main-pool queries, including transaction queries. */
export function setDatabaseQueryObserverForTest(observer: DatabaseQueryObserver | undefined): void {
  databaseQueryObserver = observer
}

const queryObserverLogger = {
  logQuery(query: string, params: unknown[]): void {
    databaseQueryObserver?.(query, params)
  },
}

// A read whose client stopped waiting (its deadline passed or it hung up) cancels the
// queries it started on this pool, so the connection returns to the pool instead of
// finishing work nobody will read (db/query-cancellation.ts).
const poolActivity = new PoolActivity({
  onNestedUse: nestedPoolUseCheck() ?? logNestedPoolUse((message) => log.warn(message)),
})
const client = withQueryCancellation(
  withPoolActivity(
    createPostgresConnection(
      connectionString,
      { onnotice: () => {} },
      // The main pool is the ONE connection that opts into the liveness watchdog —
      // it heals a wedged Bun+postgres.js+TLS pool. Special single-connection
      // clients (process-liveness, migrations, locks) deliberately do not; see
      // createPostgresConnection's `resilience` docs.
      { healthWatchdog: true, activity: poolActivity }
    ),
    poolActivity
  )
)
export const db = drizzle(client, { schema, logger: queryObserverLogger })

/** For work that only sometimes needs the pool, such as a cached read: apply the same check every time. */
export function checkPoolUseInTransaction(wanted: string): void {
  poolActivity.checkNestedUse(() => wanted)
}

/**
 * Run a transaction after every earlier one of the same queue, waiting without a connection. For
 * transactions that a database lock lets run only one at a time anyway.
 */
export function transactionInTurn<T>(queue: string, run: (tx: DbTx) => Promise<T>): Promise<T> {
  return poolActivity.inTurn(queue, () => db.transaction(run))
}

/** Test seam: end the transaction in front of each queue as the watchdog does, without its 25 s of silence. */
export function endStalledTurnsForTest(): number {
  return poolActivity.stalledTurns(0).filter((stalled) => stalled.end()).length
}

/** Test seam: start `work` outside the open transaction of this async context (test-utils/another-caller.ts). */
export function runAsAnotherCallerForTest<T>(work: () => T): T {
  return poolActivity.runOutsideTransaction(work)
}

/** The transaction handle type of the main `db` (and of dedicated clones). */
export type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * Run a transaction on a DEDICATED single connection instead of the shared
 * pool.
 *
 * Use this for any transaction that performs pool work while it is open —
 * holding an advisory/row lock across calls that themselves acquire pool
 * connections (entity statics, InboxMessage.send, nested db.transaction).
 * On the shared pool that shape is hold-and-wait: each such transaction owns
 * one pool slot while waiting for another, and with DATABASE_POOL_MAX=4 a
 * handful of concurrent ones self-deadlock the entire pool (observed live:
 * the db liveness watchdog then swaps the pool and every in-flight query
 * dies). A dedicated connection removes the transaction from the pool's
 * accounting entirely; the cost is one extra connection + TLS handshake for
 * the duration of the call.
 */
export async function withDedicatedDbTransaction<T>(
  fn: (tx: DbTx) => Promise<T>,
  // Test seam: lets a unit test observe connection lifecycle (end on throw).
  createConnection: typeof createPostgresConnection = createPostgresConnection
): Promise<T> {
  // Few of these connections exist, and their holders may be waiting for the pool.
  poolActivity.checkNestedUse(() => 'a dedicated transaction')
  return withDedicatedConnectionSlot(async () => {
    // Direct, never through a transaction pooler: the transaction's lock must
    // stay on one backend for the whole callback.
    const connection = createConnection(getDirectConnectionString(), {
      max: 1,
      idle_timeout: 0,
      onnotice: () => {},
    })
    try {
      const dedicated = drizzle(connection, { schema })
      // Transaction-local, as its first statement (not startup parameters;
      // see DEDICATED_CONNECTION_SESSION), so a reconnect can't drop them.
      return await dedicated.transaction(async (tx) => {
        await tx.execute(
          sql`select set_config('statement_timeout', ${String(DEDICATED_CONNECTION_SESSION.statement_timeout)}, true), set_config('idle_in_transaction_session_timeout', ${String(DEDICATED_CONNECTION_SESSION.idle_in_transaction_session_timeout)}, true)`
        )
        return fn(tx)
      })
    } finally {
      await connection.end({ timeout: 5 })
    }
  })
}

export async function waitForDbAndMigrate(): Promise<void> {
  const migrationsFolder = join(MONOREPO_ROOT, 'apps/core/drizzle')
  // A bundle older or newer than the migrations folder refuses before connecting,
  // taking the advisory lock, or opening any transaction or DDL.
  assertMigrationsMatchBuild(migrationsFolder)

  // PostgreSQL advisory locks are session-scoped, so locking, migration, and
  // unlocking must all use the same connection — a DIRECT one (never the
  // main pool, which may sit behind a transaction pooler), under a dedicated
  // slot while it runs.
  await withDedicatedConnectionSlot(async () => {
    const direct = createPostgresConnection(getDirectConnectionString(), { max: 1, onnotice: () => {} })
    try {
      // Not through the main pool yet: its connections would keep the defaults of a role that
      // migrateDatabase is about to change (db/jit.ts).
      await waitForDb(() => direct`SELECT 1`)
      const connection = await direct.reserve()
      try {
        await withMigrationLock(connection, () => migrateDatabase(connection, { migrationsFolder }))
        log.info('Database migrations applied')
      } finally {
        connection.release()
      }
    } finally {
      await direct.end({ timeout: 5 })
    }
  })
  // The pool can take another way to the database (a pooler), which must answer too.
  await waitForDb(() => client`SELECT 1`)
}

export * from './schema'
export * from './prefix-match'
