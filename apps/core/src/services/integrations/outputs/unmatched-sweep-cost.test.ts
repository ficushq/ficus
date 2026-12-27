import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { integrationOutputEvents } from '../../../db/schema'
import { withShadowTables } from '../../../test-utils/query-plans'

// reconcileUnmatchedOutputs runs several times a minute and asks only for events with no
// match yet. On a live instance it read every event, facts included, on each pass: 3.1 billion
// rows over two weeks for a table of 39,000.
test('the unmatched-output sweep reads the unmatched events, not the whole table', async () => {
  // In its own table: entries an earlier test deleted stay in the shared index until a vacuum, and
  // the sweep would read them.
  await withShadowTables([integrationOutputEvents], async (session) => {
    await session.execute(sql`INSERT INTO pg_temp.integration_output_events(integration, source_key, event_key, authority, fact, matched_at)
    SELECT CASE WHEN n % 50 = 0 THEN 'linear' ELSE 'github' END,
      'sweep-cost:' || n, 'event', '{"kind":"system"}'::jsonb,
      jsonb_build_object('output', 'x', 'body', repeat(md5(n::text), 40)),
      CASE WHEN n % 1000 = 0 THEN NULL ELSE now() END
    FROM generate_series(1, 20000) n`)
    await session.execute(sql`ANALYZE pg_temp.integration_output_events`)

    const sweeps = [
      // The two shapes the sweep issues (runtime.ts), without the GitHub-only anti-joins.
      sql`SELECT id, integration FROM integration_output_events
      WHERE integration <> 'github' AND matched_at IS NULL ORDER BY id ASC LIMIT 25`,
      sql`SELECT id, integration FROM integration_output_events
      WHERE integration = 'github' AND matched_at IS NULL
        AND id > '00000000-0000-0000-0000-000000000000' ORDER BY id ASC LIMIT 25`,
    ]
    for (const sweep of sweeps) {
      const [explained] = await session.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sweep}`)
      const plan = (explained['QUERY PLAN'] as any)[0].Plan
      expect(JSON.stringify(plan)).toContain('idx_integration_output_events_unmatched')
      expect(JSON.stringify(plan)).not.toContain('Seq Scan')
      expect(plan['Local Hit Blocks'] + plan['Local Read Blocks']).toBeLessThan(100)
    }

    // Without the index the same sweep reads the table.
    const rollback = new Error('restore the unmatched index')
    await expect(
      session.transaction(async (tx) => {
        await tx.execute(sql`DROP INDEX idx_integration_output_events_unmatched`)
        const [explained] = await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sweeps[0]!}`)
        const plan = (explained['QUERY PLAN'] as any)[0].Plan
        expect(plan['Local Hit Blocks'] + plan['Local Read Blocks']).toBeGreaterThan(100)
        throw rollback
      })
    ).rejects.toBe(rollback)
  })
})
