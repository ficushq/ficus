import '../test-utils/require-test-db'
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import type postgres from 'postgres'
import { MONOREPO_ROOT } from '../lib/paths'
import { createPostgresConnection, getDirectConnectionString } from './connection'
import { applyMigrations } from './migrator'

// Migration history: this file pins 0281. The flow states below are the shapes streams canceled before
// cancel settled their flow still store.
const migrations = readMigrationFiles({ migrationsFolder: join(MONOREPO_ROOT, 'apps/core/drizzle') })
const target = migrations.find((migration) =>
  migration.sql.join('\n').includes('UPDATE "work_stream_flow_runs" AS "run"')
)
const predecessors = target ? migrations.filter((migration) => migration.folderMillis < target.folderMillis) : []
const STAMP = '2026-01-02 03:04:05'

function urlFor(name: string): string {
  const url = new URL(getDirectConnectionString())
  url.pathname = `/${name}`
  return url.toString()
}

const definition = { schemaVersion: 1, name: 'Flow', entry: 'execute', steps: [], participants: {} }
const live = {
  schemaVersion: 1,
  version: 4,
  definition,
  status: 'running',
  activeAttemptId: 2,
  attempts: [
    { id: 1, stepId: 'execute', status: 'completed', outcome: 'completed', evidence: 'Built' },
    { id: 2, stepId: 'security', status: 'running', branch: { forkId: 2, branchId: 'security' } },
    { id: 3, stepId: 'qa', status: 'returned', branch: { forkId: 2, branchId: 'qa' } },
  ],
  joins: [
    { id: 1, join: 'deliver', branches: ['a', 'b'], arrived: ['a', 'b'], status: 'joined' },
    { id: 2, join: 'deliver', branches: ['security', 'qa'], arrived: [], status: 'open' },
  ],
  pendingStarts: [{ stepId: 'qa', branch: { forkId: 2, branchId: 'qa' }, sourceAttemptIds: [1] }],
  returns: [
    {
      id: 1,
      requestedByAttemptId: 3,
      targetStepId: 'execute',
      resumeAt: 'qa',
      parentId: null,
      feedback: 'Fix',
      status: 'open',
    },
  ],
  completedStepIds: ['execute'],
}
// Older states have no joins or pendingStarts keys at all.
const sequential = {
  schemaVersion: 1,
  version: 1,
  definition,
  status: 'running',
  activeAttemptId: 1,
  attempts: [{ id: 1, stepId: 'execute', status: 'running' }],
  returns: [],
  completedStepIds: [],
}
const settled = {
  schemaVersion: 1,
  version: 3,
  definition,
  status: 'completion-ready',
  activeAttemptId: null,
  attempts: [{ id: 1, stepId: 'execute', status: 'completed', outcome: 'completed' }],
  pendingStarts: [],
  returns: [],
  completedStepIds: ['execute'],
}

test('0281 settles live flow state of canceled streams once and leaves everything else alone', async () => {
  const dbName = `settle_canceled_mig_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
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

    const squad = await one<{ id: string }>(`INSERT INTO squads (name, purpose) VALUES ('S', 'P') RETURNING id`)
    const flowRun = async (status: string, state: { version: number }, activated = true) => {
      const stream = await one<{ id: string }>(
        `INSERT INTO work_streams (squad_id, title, status) VALUES ($1, 'W', $2) RETURNING id`,
        [squad.id, status]
      )
      await connection!.unsafe(
        `INSERT INTO work_stream_flow_runs
           (work_stream_id, activated, create_request_id, create_request_hash, source, state, version, created_by, updated_at)
         VALUES ($1, $2, gen_random_uuid(), repeat('c', 64), '{}'::jsonb, $3::text::jsonb, $4, 'fixture', $5)`,
        [stream.id, activated, json(state), state.version, STAMP]
      )
      return stream.id
    }
    const canceledParallel = await flowRun('canceled', live)
    const canceledSequential = await flowRun('canceled', sequential)
    const canceledSettled = await flowRun('canceled', settled)
    const canceledInactive = await flowRun('canceled', sequential, false)
    const running = await flowRun('active', live)
    const done = await flowRun('done', settled)

    const read = (id: string) =>
      one<{ state: any; version: number; updated_at: Date }>(
        `SELECT state, version, updated_at FROM work_stream_flow_runs WHERE work_stream_id = $1`,
        [id]
      )
    const stamp = (await read(running)).updated_at

    await applyMigrations(connection, [target!])

    const parallel = await read(canceledParallel)
    expect(parallel.state).toEqual({
      ...live,
      version: 5,
      activeAttemptId: null,
      attempts: [live.attempts[0], { ...live.attempts[1], status: 'canceled' }, live.attempts[2]],
      joins: [live.joins[0], { ...live.joins[1], status: 'canceled' }],
      pendingStarts: [],
    })
    expect(parallel.version).toBe(5)
    expect(parallel.updated_at).not.toEqual(stamp)

    const single = await read(canceledSequential)
    expect(single.state).toEqual({
      ...sequential,
      version: 2,
      activeAttemptId: null,
      attempts: [{ id: 1, stepId: 'execute', status: 'canceled' }],
      pendingStarts: [],
    })
    expect(single.state).not.toHaveProperty('joins')
    expect(single.version).toBe(2)

    for (const [id, state] of [
      [canceledSettled, settled],
      [canceledInactive, sequential],
      [running, live],
      [done, settled],
    ] as const) {
      const row = await read(id)
      expect(row.state).toEqual(state)
      expect(row.version).toBe(state.version)
      expect(row.updated_at).toEqual(stamp)
    }

    // A second run finds nothing to change.
    const snapshot = await connection.unsafe(
      `SELECT work_stream_id, state::text, version, updated_at FROM work_stream_flow_runs ORDER BY work_stream_id`
    )
    await connection.unsafe(target!.sql.join('\n'))
    expect(
      await connection.unsafe(
        `SELECT work_stream_id, state::text, version, updated_at FROM work_stream_flow_runs ORDER BY work_stream_id`
      )
    ).toEqual(snapshot)
  } finally {
    connection?.release()
    await client?.end()
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {})
    await admin.end()
  }
}, 120_000)
