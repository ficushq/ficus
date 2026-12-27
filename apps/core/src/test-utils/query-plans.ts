import { expect } from 'bun:test'
import { getTableName, sql, type SQL } from 'drizzle-orm'
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/postgres-js'
import { setDatabaseQueryObserverForTest, type db } from '../db'
import { createPostgresConnection, getDirectConnectionString } from '../db/connection'
import * as schema from '../db/schema'
import { generatedIndexStatement } from './message-query-indexes'

export type Session = Pick<typeof db, 'execute' | 'transaction'>

/**
 * Runs `fn` on one dedicated session that holds a temporary copy of each of `tables` shadowing the
 * shared one (pg_temp is searched first), with its primary key and every index the schema declares
 * for it built from the generated production DDL, so a change to those indexes fails here and the
 * planner has production's choices. Autovacuum never touches a temporary table, so its statistics
 * are exactly what the test makes them.
 *
 * Index-only plans depend on the visibility map, and VACUUM marks a page all-visible only once no
 * session's snapshot could still miss its rows. On the shared table any other session holding an
 * older snapshot (an autoanalyze, a transaction left open by an earlier test file) keeps VACUUM from
 * marking the fixture all-visible, and the planner then rightly prefers a heap plan, so the
 * assertion depended on what else ran at that moment. VACUUM on a temporary table only waits for
 * this session's own snapshots, so the fixture is reliably all-visible, as settled history becomes
 * under normal autovacuum. The fixture also leaves nothing behind in the shared table.
 */
export async function withShadowTables<T>(tables: PgTable[], fn: (session: Session) => Promise<T>): Promise<T> {
  // One direct connection that is never recycled, never through a transaction pooler: the temporary
  // table lives in this one backend. Fixture writes name pg_temp explicitly, so they can never land
  // in the shared table.
  const client = createPostgresConnection(getDirectConnectionString(), {
    max: 1,
    idle_timeout: 0,
    max_lifetime: 0,
    onnotice: () => {},
  })
  try {
    const session = drizzle(client, { schema })
    for (const table of tables) {
      const name = getTableName(table)
      await session.execute(
        sql.raw(`CREATE TEMP TABLE "${name}" (LIKE public."${name}" INCLUDING DEFAULTS INCLUDING GENERATED)`)
      )
      const { columns, indexes: declared } = getTableConfig(table)
      const key = columns.filter((column) => column.primary).map((column) => `"${column.name}"`)
      expect(key.length).toBeGreaterThan(0)
      await session.execute(sql.raw(`ALTER TABLE pg_temp."${name}" ADD PRIMARY KEY (${key.join(',')})`))
      const indexes = declared.map((index) => index.config.name!)
      expect(indexes.length).toBeGreaterThan(0)
      for (const index of indexes) {
        const statement = generatedIndexStatement(index)
        const temp = statement.replace(` ON "${name}" `, ` ON pg_temp."${name}" `)
        expect(temp).not.toBe(statement)
        await session.execute(sql.raw(temp))
      }
    }
    return await fn(session)
  } finally {
    await client.end()
  }
}

export type SentQuery = { query: string; params: unknown[] }

/** The statements `run` sends that match `pattern`, so a plan test explains what Core really runs. */
export async function sentQueries(pattern: RegExp, run: () => Promise<unknown>): Promise<SentQuery[]> {
  const sent: SentQuery[] = []
  setDatabaseQueryObserverForTest((query, params) => {
    if (pattern.test(query)) sent.push({ query, params })
  })
  try {
    await run()
  } finally {
    setDatabaseQueryObserverForTest(undefined)
  }
  return sent
}

/** The plan of a sent statement as it runs in `session`. Whatever it writes is rolled back. */
export async function explainSent(session: Session, { query, params }: SentQuery): Promise<any> {
  const statement = sql.join(
    query.split(/\$(\d+)/).map((part, i): SQL => (i % 2 ? sql`${params[Number(part) - 1]}` : sql.raw(part)))
  )
  const rollback = new Error('explained')
  let plan: any
  await expect(
    session.transaction(async (tx) => {
      const [row] = await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`)
      plan = (row!['QUERY PLAN'] as any)[0].Plan
      throw rollback
    })
  ).rejects.toBe(rollback)
  return plan
}

/** Every node of an EXPLAIN (FORMAT JSON) plan. */
export function planNodes(plan: any): any[] {
  return [plan, ...(plan.Plans ?? []).flatMap(planNodes)]
}

/**
 * Most rows any scan of `table` produced, thrown-away rows and repeats included. A bitmap index scan
 * names only its index, so it is matched by that.
 */
export function mostRowsRead(plan: any, table: string): number {
  const reads = planNodes(plan).filter(
    (node) => node['Relation Name'] === table || String(node['Index Name']).startsWith(`idx_${table}_`)
  )
  expect(reads.length).toBeGreaterThan(0)
  return Math.max(
    ...reads.map(
      (node) =>
        (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) *
        node['Actual Loops']
    )
  )
}
