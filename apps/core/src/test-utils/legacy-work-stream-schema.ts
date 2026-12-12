import { index, pgTable, uuid } from 'drizzle-orm/pg-core'
import { agents, continuationLedgerColumns, workStreamColumns, workStreams } from '../db/schema'

// Fixture-only annotations. Never include these in Drizzle's serving schema.
export const legacyWorkStreams = pgTable('work_streams', {
  ...workStreamColumns(),
  assigneeAgentId: uuid('assignee_agent_id'),
})

export const workStreamContinuations = pgTable(
  'work_stream_continuations',
  {
    workStreamId: uuid('work_stream_id')
      .primaryKey()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    assigneeAgentId: uuid('assignee_agent_id').references(() => agents.id, { onDelete: 'cascade' }),
    ...continuationLedgerColumns(),
  },
  (table) => [index('idx_work_stream_continuations_due').on(table.status, table.nextAttemptAt)]
)

/** Prepare pre-contraction stores only for fixture tests that deliberately exercise them. */
export async function ensureLegacyWorkStreamFixtureSchema() {
  const { db } = await import('../db')
  const { sql } = await import('drizzle-orm')
  const { readMigrationFiles } = await import('drizzle-orm/migrator')
  const { MONOREPO_ROOT } = await import('../lib/paths')
  const historical = readMigrationFiles({ migrationsFolder: `${MONOREPO_ROOT}/apps/core/drizzle` })
    .flatMap(({ sql }) => sql)
    .filter(
      (statement) =>
        ['CREATE TABLE', 'ALTER TABLE', 'CREATE INDEX'].some((prefix) => statement.trimStart().startsWith(prefix)) &&
        statement.includes('"work_stream_continuations"') &&
        !/\b(?:DROP|DISABLE)\b/.test(statement)
    )
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(9146301)`)
    const [shape] = await tx.execute<{ legacy: boolean }>(
      sql`SELECT to_regclass('public.work_stream_continuations') IS NOT NULL AS legacy`
    )
    if (shape?.legacy) return
    await tx.execute(
      sql`ALTER TABLE work_streams ADD COLUMN IF NOT EXISTS assignee_agent_id uuid REFERENCES agents(id) ON DELETE SET NULL`
    )
    for (const statement of historical) await tx.execute(sql.raw(statement))
  })
}
