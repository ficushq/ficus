import '../test-utils/require-test-db'
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import type postgres from 'postgres'
import { MONOREPO_ROOT } from '../lib/paths'
import { createPostgresConnection, getDirectConnectionString } from './connection'
import { applyMigrations } from './migrator'
import { backfillParkedStreamArrivals } from './work-stream-arrivals-backfill'

// Migration history: this file pins 0282, the arrivals ledger and its one-time pass for parked streams.
const migrations = readMigrationFiles({ migrationsFolder: join(MONOREPO_ROOT, 'apps/core/drizzle') })
const target = migrations.find((migration) => migration.sql.join('\n').includes('CREATE TABLE "work_stream_arrivals"'))
const predecessors = target ? migrations.filter((migration) => migration.folderMillis < target.folderMillis) : []

function urlFor(name: string): string {
  const url = new URL(getDirectConnectionString())
  url.pathname = `/${name}`
  return url.toString()
}

const state = {
  schemaVersion: 1,
  version: 1,
  definition: { schemaVersion: 1, name: 'Flow', entry: 'execute', steps: [], participants: {} },
  status: 'running',
  activeAttemptId: 1,
  attempts: [{ id: 1, stepId: 'execute', status: 'running' }],
  returns: [],
  completedStepIds: [],
}

test('0282 records what parked streams already hold, once, and nothing for other streams', async () => {
  const dbName = `arrivals_mig_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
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
      `INSERT INTO agent_types (id, name, model, system_prompt) VALUES ('migration-agent', 'Agent', 'test:model', 'test')`
    )
    const agent = async () =>
      (await one<{ id: string }>(`INSERT INTO agents (agent_type_id) VALUES ('migration-agent') RETURNING id`)).id
    const squad = await one<{ id: string }>(`INSERT INTO squads (name, purpose) VALUES ('S', 'P') RETURNING id`)
    const stream = async (status: string, assignee: string, pause: unknown = null) => {
      const row = await one<{ id: string }>(
        `INSERT INTO work_streams (squad_id, title, status, assignee_agent_id, pause)
         VALUES ($1, 'W', $2, $3, $4::text::jsonb) RETURNING id`,
        [squad.id, status, assignee, pause === null ? null : json(pause)]
      )
      await connection!.unsafe(
        `INSERT INTO work_stream_flow_runs
           (work_stream_id, activated, create_request_id, create_request_hash, source, state, version, created_by)
         VALUES ($1, true, gen_random_uuid(), repeat('c', 64), '{}'::jsonb, $2::text::jsonb, 1, 'fixture')`,
        [row.id, json(state)]
      )
      return row.id
    }
    const bind = (agentId: string, workStreamId: string) =>
      connection!.unsafe(
        `INSERT INTO workflow_bindings (agent_id, work_stream_id, participant_id, binding_key, agent_snapshot)
         VALUES ($1, $2, 'engineer', 'k', '{}'::jsonb)`,
        [agentId, workStreamId]
      )
    const mail = async (recipientId: string, senderType: string, metadata: unknown, delivered = false) =>
      (
        await one<{ id: string }>(
          `INSERT INTO inbox (recipient_type, recipient_id, sender_type, content, metadata, delivered_at)
           VALUES ('agent', $1, $2, 'hello', $3::text::jsonb, $4) RETURNING id`,
          [recipientId, senderType, json(metadata), delivered ? new Date() : null]
        )
      ).id

    const parkedAgent = await agent()
    const parked = await stream('queued', parkedAgent)
    await bind(parkedAgent, parked)
    const activeAgent = await agent()
    const active = await stream('active', activeAgent)
    await bind(activeAgent, active)
    const pausedAgent = await agent()
    const paused = await stream('queued', pausedAgent, { by: 'user', at: '2026-12-01T00:00:00Z' })
    await bind(pausedAgent, paused)
    const outsider = await agent()

    const answer = await mail(parkedAgent, 'user', { source: 'agent-question-answer', questionId: crypto.randomUUID() })
    const assignment = await mail(parkedAgent, 'system', { source: 'workflow', workStreamId: parked, attemptId: 1 })
    await mail(parkedAgent, 'agent', { source: 'agent-question-answer' }, true) // already delivered
    await mail(outsider, 'system', { source: 'work-stream-observer', workStreamId: parked }) // not in the crew
    await mail(parkedAgent, 'system', { source: 'integration-output', workStreamId: parked }) // a delivery's copy
    await mail(activeAgent, 'user', { source: 'agent-question-answer' }) // active stream
    await mail(pausedAgent, 'user', { source: 'agent-question-answer' }) // paused stream

    const event = async (output: string, dataState: string) =>
      (
        await one<{ id: string }>(
          `INSERT INTO integration_output_events (integration, source_key, event_key, authority, fact)
           VALUES ('github', gen_random_uuid()::text, gen_random_uuid()::text, '{}'::jsonb, $1::text::jsonb) RETURNING id`,
          [json({ output, data: { state: dataState }, subject: 'CI', body: '' })]
        )
      ).id
    const delivery = async (eventId: string, workStreamId: string, status: string) =>
      (
        await one<{ id: string }>(
          `INSERT INTO integration_output_deliveries (event_id, work_stream_id, subscription_id, subscription, status)
           VALUES ($1, $2, gen_random_uuid()::text, '{}'::jsonb, $3) RETURNING id`,
          [eventId, workStreamId, status]
        )
      ).id
    const failedCi = await delivery(await event('pull_request.ci_completed', 'failure'), parked, 'pending')
    const greenCi = await delivery(await event('pull_request.ci_completed', 'success'), parked, 'pending')
    await delivery(await event('pull_request.comment', ''), parked, 'delivered')
    await delivery(await event('pull_request.comment', ''), active, 'pending')

    await applyMigrations(connection, [target!])

    const rows = (await connection.unsafe(
      `SELECT work_stream_id, kind, origin, inbox_message_id, integration_delivery_id, recipient_agent_id, attempt_id,
              wants_capacity, state
         FROM work_stream_arrivals ORDER BY kind, wants_capacity`
    )) as unknown as Array<Record<string, unknown>>
    expect(rows).toEqual([
      {
        work_stream_id: parked,
        kind: 'answer',
        origin: 'person',
        inbox_message_id: answer,
        integration_delivery_id: null,
        recipient_agent_id: parkedAgent,
        attempt_id: null,
        wants_capacity: true,
        state: 'pending',
      },
      {
        work_stream_id: parked,
        kind: 'assignment',
        origin: 'system',
        inbox_message_id: assignment,
        integration_delivery_id: null,
        recipient_agent_id: parkedAgent,
        attempt_id: 1,
        wants_capacity: true,
        state: 'pending',
      },
      {
        work_stream_id: parked,
        kind: 'code-host-event',
        origin: 'external',
        inbox_message_id: null,
        integration_delivery_id: greenCi,
        recipient_agent_id: null,
        attempt_id: null,
        wants_capacity: false,
        state: 'pending',
      },
      {
        work_stream_id: parked,
        kind: 'code-host-event',
        origin: 'external',
        inbox_message_id: null,
        integration_delivery_id: failedCi,
        recipient_agent_id: null,
        attempt_id: null,
        wants_capacity: true,
        state: 'pending',
      },
    ])

    // Idempotent: the pass run again records nothing twice.
    await backfillParkedStreamArrivals(connection)
    expect((await one<{ count: string }>(`SELECT count(*)::text AS count FROM work_stream_arrivals`)).count).toBe('4')
  } finally {
    connection?.release()
    await client?.end({ timeout: 5 })
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {})
    await admin.end({ timeout: 5 })
  }
})
