import '../test-utils/require-test-db'
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import type postgres from 'postgres'
import { MONOREPO_ROOT } from '../lib/paths'
import { createPostgresConnection, getConnectionString } from './connection'
import { applyMigrations } from './migrator'
import { backfillDeliveryModeNames } from './delivery-mode-rename-backfill'
import { workflowRevision, type WorkflowRow } from '../services/workflows/catalog'

// Migration history: this file pins 0280. The former delivery mode names below are the stored values
// that migration exists to rewrite, so they are its fixtures.
const migrations = readMigrationFiles({ migrationsFolder: join(MONOREPO_ROOT, 'apps/core/drizzle') })
const target = migrations.find((migration) => migration.sql.join('\n').includes('AS "0280_delivery_mode_names"'))
const predecessors = target ? migrations.filter((migration) => migration.folderMillis < target.folderMillis) : []
const STAMP = '2026-01-02 03:04:05'
const resolvedAt = '2026-12-02T00:00:00.000Z'

function urlFor(name: string): string {
  const url = new URL(getConnectionString())
  url.pathname = `/${name}`
  return url.toString()
}

const definition = (mode: string) => ({
  schemaVersion: 1,
  name: 'Flow',
  entry: 'build',
  steps: [{ id: 'build', kind: 'agent', instructions: 'Never open a pr-merge request here.', outcomes: {} }],
  participants: {},
  completion: { mode, followChanges: true },
})

test('0280 renames every stored delivery mode once, keeps revisions and timestamps, and finds nothing again', async () => {
  const dbName = `delivery_mode_mig_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
  const admin = createPostgresConnection(urlFor('postgres'), { max: 1, onnotice: () => {} })
  let client: ReturnType<typeof createPostgresConnection> | undefined
  let connection: postgres.ReservedSql | undefined
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}"`)
    client = createPostgresConnection(urlFor(dbName), { max: 1, onnotice: () => {} })
    connection = await client.reserve()
    expect(target).toBeDefined()
    await applyMigrations(connection, predecessors)
    const one = async <T>(query: string, params: unknown[] = []) =>
      ((await connection!.unsafe(query, params as never)) as unknown as T[])[0]!
    const json = (value: unknown) => JSON.stringify(value)

    await connection.unsafe(
      `INSERT INTO workflows (id, definition, yaml_template, yaml_template_hold, created_at, updated_at)
       VALUES ('renamed', $1::text::jsonb, $2::text::jsonb, $3::text::jsonb, $4, $4),
              ('converted', $5::text::jsonb, NULL, NULL, $4, $4)`,
      [
        json(definition('pr-merge')),
        json({ definition: definition('pr-merge') }),
        json({ base: { definition: definition('pr-auto-merge') }, heldAt: resolvedAt }),
        STAMP,
        json(definition('local-merge')),
      ]
    )
    const before = await one<WorkflowRow>(`SELECT * FROM workflows WHERE id = 'renamed'`)
    const squad = await one<{ id: string }>(
      `INSERT INTO squads (name, purpose, metadata) VALUES ('S', 'P', $1::text::jsonb) RETURNING id`,
      [
        json({
          workflow: {
            kind: 'preset',
            id: 'renamed',
            customizations: [{ op: 'set-completion', completion: { mode: 'pr-auto-merge' } }],
          },
        }),
      ]
    )
    const stream = (metadata: unknown) =>
      one<{ id: string }>(
        `INSERT INTO work_streams (squad_id, title, metadata, updated_at) VALUES ($1, 'W', $2::text::jsonb, $3) RETURNING id`,
        [squad.id, json(metadata), STAMP]
      )
    const pullRequest = await stream({ completion: { mode: 'pr-merge' } })
    const local = await stream({
      completion: {
        mode: 'local-merge',
        completedAt: resolvedAt,
        localMergeFallback: { from: 'pr-auto-merge', reason: 'no-github-connection', resolvedAt },
      },
    })
    const explicit = await stream({ completion: { mode: 'local-merge' } })
    const untouched = await stream({ nextSteps: 'Then switch to pr-merge.' })
    await connection.unsafe(
      `INSERT INTO work_stream_flow_runs (work_stream_id, create_request_id, create_request_hash, source, state, created_by)
       VALUES ($1, gen_random_uuid(), repeat('c', 64), $2::text::jsonb, $3::text::jsonb, 'fixture')`,
      [
        pullRequest.id,
        json({ definition: definition('pr-merge') }),
        json({ schemaVersion: 1, status: 'running', definition: definition('pr-merge'), attempts: [] }),
      ]
    )

    await applyMigrations(connection, [target!])

    const workflows = await connection.unsafe<
      { id: string; definition: any; yaml_template: any; yaml_template_hold: any }[]
    >(`SELECT id, definition, yaml_template, yaml_template_hold FROM workflows ORDER BY id`)
    const byId = Object.fromEntries(workflows.map((row) => [row.id, row]))
    expect(byId.renamed!.definition.completion.mode).toBe('reviewed-merge')
    expect(byId.renamed!.definition.steps[0].instructions).toBe('Never open a pr-merge request here.')
    expect(byId.renamed!.yaml_template.definition.completion.mode).toBe('reviewed-merge')
    expect(byId.renamed!.yaml_template_hold.base.definition.completion.mode).toBe('auto-merge')
    expect(byId.converted!.definition.completion.mode).toBe('auto-merge')
    // A renamed workflow keeps its revision, so pinned sources and open editors still resolve.
    const after = await one<WorkflowRow>(`SELECT * FROM workflows WHERE id = 'renamed'`)
    expect(workflowRevision(after)).toBe(workflowRevision(before))
    expect(String((after as any).updated_at)).toBe(String((before as any).updated_at))

    const squadRow = await one<{ metadata: any }>(`SELECT metadata FROM squads WHERE id = $1`, [squad.id])
    expect(squadRow.metadata.workflow.customizations[0].completion.mode).toBe('auto-merge')

    const metadataOf = async (id: string) =>
      await one<{ metadata: any; updated_at: Date }>(`SELECT metadata, updated_at FROM work_streams WHERE id = $1`, [
        id,
      ])
    expect((await metadataOf(pullRequest.id)).metadata).toEqual({ completion: { mode: 'reviewed-merge' } })
    expect((await metadataOf(local.id)).metadata).toEqual({
      completion: {
        mode: 'auto-merge',
        completedAt: resolvedAt,
        merge: { method: 'local', reason: 'no-github-connection', resolvedAt },
      },
    })
    expect((await metadataOf(explicit.id)).metadata).toEqual({
      completion: {
        mode: 'auto-merge',
        merge: { method: 'local', reason: 'flow-selected-local-merge', resolvedAt: '' },
      },
    })
    expect((await metadataOf(untouched.id)).metadata).toEqual({ nextSteps: 'Then switch to pr-merge.' })
    expect(String((await metadataOf(local.id)).updated_at)).toBe(String((await metadataOf(untouched.id)).updated_at))

    const run = await one<{ source: any; state: any }>(
      `SELECT source, state FROM work_stream_flow_runs WHERE work_stream_id = $1`,
      [pullRequest.id]
    )
    expect(run.source.definition.completion.mode).toBe('reviewed-merge')
    expect(run.state.definition.completion.mode).toBe('reviewed-merge')

    // A second run finds nothing to change.
    const snapshot = await connection.unsafe(`SELECT metadata::text FROM work_streams ORDER BY id`)
    await backfillDeliveryModeNames(connection)
    expect(await connection.unsafe(`SELECT metadata::text FROM work_streams ORDER BY id`)).toEqual(snapshot)
  } finally {
    connection?.release()
    await client?.end()
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {})
    await admin.end()
  }
}, 120_000)
