import '../test-utils/require-test-db'
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/postgres-js'
import * as schema from './schema'
import { legacyAssignmentInboxScope } from '../services/workflows/legacy-assignment-receipt'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { MONOREPO_ROOT } from '../lib/paths'
import { applyMigrations } from './migrator'
import { workStreamAssignmentContractMigrations } from './work-stream-contract-marker'
import { eq } from 'drizzle-orm'
import { advanceWorkflowRun, createBlankWorkflow, createWorkflowRun, resolveWorkflow } from '@ficus/shared'
import {
  WORK_STREAM_WATCHDOG_SHAPE_SQL,
  workStreamWatchdogMode,
  type WorkStreamWatchdogSchema,
} from './work-stream-watchdog-schema'
import { createPostgresConnection, getDirectConnectionString } from './connection'

const migrations = readMigrationFiles({ migrationsFolder: join(MONOREPO_ROOT, 'apps/core/drizzle') })

const contracts = workStreamAssignmentContractMigrations(migrations, ({ sql }) => sql)
const candidate = [...contracts][0]!
const previous = migrations.slice(0, migrations.indexOf(candidate))
test('ordinary migration imports legacy obligations atomically and does not need an admission fence', async () => {
  const dbName = `contract_full_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`
  const adminUrl = new URL(getDirectConnectionString())
  adminUrl.pathname = '/postgres'
  const targetUrl = new URL(adminUrl)
  targetUrl.pathname = `/${dbName}`
  const admin = createPostgresConnection(adminUrl.toString(), { max: 1, onnotice: () => {} })
  const client = createPostgresConnection(targetUrl.toString(), { max: 1, onnotice: () => {} })
  const old = createPostgresConnection(targetUrl.toString(), { max: 1, onnotice: () => {} })
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}" TEMPLATE template0`)
    const connection = await client.reserve()
    try {
      expect(contracts.size).toBe(1)
      await applyMigrations(connection, previous)
      const watchdogMode = async () =>
        workStreamWatchdogMode((await connection.unsafe<WorkStreamWatchdogSchema[]>(WORK_STREAM_WATCHDOG_SHAPE_SQL))[0])
      expect(await watchdogMode()).toBe('legacy')
      const squad = crypto.randomUUID(),
        actor = crypto.randomUUID(),
        stream = crypto.randomUUID(),
        terminal = crypto.randomUUID()
      await connection`INSERT INTO squads (id, name, purpose) VALUES (${squad}, 'Fixture', 'Migration fixture')`
      await connection`INSERT INTO agent_types (id, name, model, system_prompt) VALUES ('contract-worker', 'Worker', 'model', 'Fixture')`
      await connection`INSERT INTO agents (id, agent_type_id, squad_id) VALUES (${actor}, 'contract-worker', ${squad})`
      await connection`INSERT INTO work_streams (id, title, squad_id, owner_agent_id, assignee_agent_id, status) VALUES
        (${stream}, 'In flight', ${squad}, ${actor}, ${actor}, 'active'), (${terminal}, 'Historical', ${squad}, ${actor}, ${actor}, 'done')`
      await connection`INSERT INTO work_stream_continuations (work_stream_id, assignee_agent_id, generation, attempt_count) VALUES (${stream}, ${actor}, 2, 2)`
      const disputed = crypto.randomUUID()
      await connection`INSERT INTO work_streams (id, title, squad_id, owner_agent_id, assignee_agent_id, status)
        VALUES (${disputed}, 'Needs an owner decision', ${squad}, ${actor}, ${actor}, 'active')`
      await connection`INSERT INTO work_stream_waits (work_stream_id, type) VALUES (${disputed}, 'review')`
      const flowStream = crypto.randomUUID(),
        flowAgent = crypto.randomUUID(),
        flowExecution = crypto.randomUUID()
      const assignment = crypto.randomUUID(),
        personal = crypto.randomUUID(),
        batch = crypto.randomUUID()
      const flowWork = crypto.randomUUID()
      const flowInbox = crypto.randomUUID(),
        batchMessage = crypto.randomUUID()
      const definition = createBlankWorkflow(),
        state = createWorkflowRun(definition)
      const oldScope = { workStreamId: flowStream, attemptId: 1, stepId: definition.entry }
      await connection`INSERT INTO agents (id, agent_type_id, squad_id) VALUES (${flowAgent}, 'contract-worker', ${squad})`
      await connection`INSERT INTO work_streams (id, title, squad_id, assignee_agent_id, status)
        VALUES (${flowStream}, 'Activated workflow', ${squad}, ${flowAgent}, 'active')`
      await connection`INSERT INTO work_stream_flow_runs (work_stream_id, activated, attempt_agents, create_request_id,
        create_request_hash, source, state, version, created_by) VALUES (${flowStream}, true,
        ${connection.json({ 1: flowAgent })}, ${crypto.randomUUID()}, 'fixture',
        ${connection.json(resolveWorkflow({ kind: 'inline', definition }))}, ${connection.json(state)}, ${state.version}, 'fixture')`
      await connection`INSERT INTO inbox (id, recipient_type, recipient_id, sender_type, sender_id, content, metadata, delivered_at) VALUES
        (${assignment}, 'agent', ${actor}, 'system', NULL, 'Disputed assignment', ${connection.json({ event: 'assigned', workStreamId: disputed })}, now()),
        (${personal}, 'agent', ${actor}, 'user', ${crypto.randomUUID()}, 'Keep my personal note', '{}'::jsonb, now()),
        (${flowInbox}, 'agent', ${flowAgent}, 'system', NULL, 'Scoped input resolved',
          ${connection.json({ source: 'workflow-wait-resolution', workStreamId: flowStream, attemptId: 1 })}, now()),
        (${flowWork}, 'agent', ${flowAgent}, 'system', NULL, 'Scoped assignment',
          ${connection.json({ source: 'workflow', workStreamId: flowStream, attemptId: 1 })}, now())`
      await connection`INSERT INTO executions (id, agent_id, status, message, flow_context) VALUES
        (${flowExecution}, ${flowAgent}, 'queued', 'Scoped input resolved', ${connection.json(oldScope)}),
        (${batch}, ${actor}, 'queued', 'Disputed assignment mixed with a personal note', NULL)`
      await connection`INSERT INTO messages (agent_id, role, content, metadata, pending, id) VALUES
        (${flowAgent}, 'human', 'Scoped input resolved', ${connection.json({ source: 'inbox', executionId: flowExecution, inboxMessageIds: [flowInbox] })}, true, ${crypto.randomUUID()}),
        (${flowAgent}, 'human', 'Scoped assignment', ${connection.json({ source: 'inbox', executionId: flowExecution, inboxMessageIds: [flowWork] })}, true, ${crypto.randomUUID()}),
        (${actor}, 'human', 'Disputed assignment mixed with a personal note',
          ${connection.json({ source: 'inbox', executionId: batch, inboxMessageIds: [assignment, personal] })}, true, ${batchMessage})`
      const complete = { action: 'complete', expectedVersion: 0, attemptId: 1, outcome: 'completed', evidence: 'Done' }
      const ready = advanceWorkflowRun(state, complete)
      const deliveries: Array<{
        streamId: string
        agentId: string
        executionId: string
        messageId: string
        automatic: boolean
      }> = []
      for (const automatic of [false, true]) {
        const streamId = crypto.randomUUID(),
          agentId = crypto.randomUUID(),
          executionId = crypto.randomUUID(),
          messageId = crypto.randomUUID(),
          inboxId = crypto.randomUUID(),
          originId = crypto.randomUUID()
        deliveries.push({ streamId, agentId, executionId, messageId, automatic })
        await connection`INSERT INTO agents (id, agent_type_id, squad_id) VALUES (${agentId}, 'contract-worker', ${squad})`
        await connection`INSERT INTO work_streams (id, title, squad_id, assignee_agent_id, status)
          VALUES (${streamId}, 'In flight delivery', ${squad}, ${agentId}, 'active')`
        await connection`INSERT INTO work_stream_flow_runs (work_stream_id, activated, attempt_agents, create_request_id,
          create_request_hash, source, state, version, created_by) VALUES (${streamId}, true,
          ${connection.json({ 1: agentId })}, ${crypto.randomUUID()}, 'fixture',
          ${connection.json(resolveWorkflow({ kind: 'inline', definition }))}, ${connection.json(ready)}, ${ready.version}, 'fixture')`
        await connection`INSERT INTO work_stream_flow_transitions (work_stream_id, request_id, request_hash, command, version, state_status, actor_key, created_at)
          VALUES (${streamId}, ${crypto.randomUUID()}, 'fixture', ${connection.json(complete)}, ${ready.version}, 'completion-ready', 'legacy', now() - interval '1 minute')`
        await connection`INSERT INTO executions (id, agent_id, status, message) VALUES
          (${executionId}, ${agentId}, ${automatic ? 'set-aside' : 'running'}, 'Accepted before upgrade')`
        const key = automatic
          ? `work-stream-continuation:${streamId}:4:normal:1:${originId}`
          : `flow-wait:${originId}:1`
        const metadata = automatic
          ? {
              source: 'work-stream-continuation',
              workStreamId: streamId,
              generation: 4,
              kind: 'normal',
              attempt: 1,
              clientId: key,
            }
          : { source: 'workflow-wait-resolution', workStreamId: streamId, attemptId: 1, delivery: true }
        await connection`INSERT INTO inbox (id, recipient_type, recipient_id, sender_type, content, metadata, idempotency_key, created_at, delivered_at)
          VALUES (${inboxId}, 'agent', ${agentId}, 'system', 'Accepted before upgrade', ${connection.json(metadata)}, ${key},
            now() - interval '10 seconds', now() - interval '10 seconds')`
        await connection`INSERT INTO messages (id, agent_id, role, content, metadata, pending) VALUES
          (${messageId}, ${agentId}, 'human', 'Accepted before upgrade', ${connection.json({ source: 'inbox', executionId, inboxMessageIds: [inboxId] })}, true)`
        if (automatic) {
          await connection`INSERT INTO executions (id, agent_id, status, ended_at) VALUES
            (${originId}, ${agentId}, 'completed', now() - interval '20 seconds')`
          await connection`INSERT INTO work_stream_continuations (work_stream_id, assignee_agent_id, generation, status,
            normal_attempt_count, attempt_count, client_id, trigger_execution_id, delivery_execution_id, delivery_message_id, last_delivered_at)
            VALUES (${streamId}, ${agentId}, 4, 'delivered', 1, 2, ${key}, ${originId}, ${executionId}, ${messageId}, now())`
        } else {
          await connection`INSERT INTO work_stream_waits (id, work_stream_id, type, opened_at, closed_at, resolution)
            VALUES (${originId}, ${streamId}, 'manual', now() - interval '30 seconds', now() - interval '20 seconds', 'cleared')`
        }
      }
      const [before] =
        await old`SELECT pg_backend_pid() AS pid, assignee_agent_id FROM work_streams WHERE id = ${stream}`
      expect(before?.assignee_agent_id).toBe(actor)
      await expect(applyMigrations(connection, { ...candidate, sql: candidate.sql.slice(0, -1) })).rejects.toThrow(
        'requires the guarded assignment import'
      )
      await expect(
        applyMigrations(connection, {
          ...candidate,
          sql: candidate.sql.filter((statement) => !statement.includes('DROP TABLE')),
        })
      ).rejects.toThrow('same migration with both legacy schema removals')
      // Even when both stores were dropped, a failure before commit must undo their import and DDL.
      await expect(
        applyMigrations(connection, { ...candidate, sql: [...candidate.sql, 'SELECT 1 / 0'] })
      ).rejects.toThrow('division by zero')
      expect(await watchdogMode()).toBe('legacy')
      expect(
        await connection`SELECT work_stream_id FROM work_stream_flow_runs WHERE work_stream_id = ${stream}`
      ).toHaveLength(0)
      expect(
        await connection`SELECT hash FROM drizzle.__drizzle_migrations WHERE hash = ${candidate.hash}`
      ).toHaveLength(0)
      expect(
        (await connection`SELECT flow_context FROM executions WHERE id = ${flowExecution}`)[0]?.flow_context
      ).toEqual(oldScope)
      for (const { executionId } of deliveries) {
        const [row] = await connection`SELECT flow_context FROM executions WHERE id = ${executionId}`
        expect(row?.flow_context).toBeNull()
      }
      expect([...(await connection`SELECT id, pending FROM messages WHERE activity_execution_id = ${batch}`)]).toEqual([
        { id: batchMessage, pending: true },
      ])
      // An existing instance runs the marked assignment import and any later migrations together.
      await applyMigrations(connection, migrations)
      await applyMigrations(connection, migrations)
      expect(await watchdogMode()).toBe('workflow-targets')
      expect(await connection`SELECT id FROM drizzle.__drizzle_migrations`).toHaveLength(migrations.length)
      expect(
        (await connection`SELECT flow_context FROM executions WHERE id = ${flowExecution}`)[0]?.flow_context
      ).toEqual({ ...oldScope, scopedAutomaticWake: true })
      for (const { streamId, executionId, messageId, automatic } of deliveries) {
        const [row] = await connection`SELECT status, flow_context FROM executions WHERE id = ${executionId}`
        expect(row).toMatchObject({
          status: automatic ? 'set-aside' : 'running',
          flow_context: {
            workStreamId: streamId,
            attemptId: 1,
            stepId: definition.entry,
            deliveryVersion: ready.version,
            ...(automatic ? { scopedAutomaticWake: true } : { scopedControlWake: true }),
          },
        })
        expect((await connection`SELECT pending FROM messages WHERE id = ${messageId}`)[0]?.pending).toBe(true)
        expect(
          await connection`SELECT id FROM work_stream_waits WHERE work_stream_id = ${streamId} AND closed_at IS NULL`
        ).toHaveLength(0)
        if (automatic) {
          const [ledger] =
            await connection`SELECT target_key, generation, attempt_count, delivery_execution_id, delivery_message_id
            FROM workflow_continuations WHERE work_stream_id = ${streamId}`
          expect(ledger).toMatchObject({
            target_key: `delivery:1:${ready.version}`,
            generation: 4,
            attempt_count: 2,
            delivery_execution_id: executionId,
            delivery_message_id: messageId,
          })
        }
      }
      const prompts =
        await connection`SELECT id, content, metadata, pending FROM messages WHERE activity_execution_id = ${batch}`
      expect(prompts).toHaveLength(2)
      expect(prompts.find((item) => item.id === batchMessage)).toMatchObject({
        pending: false,
        metadata: { inboxMessageIds: [assignment, personal] },
      })
      const recovered = prompts.find((item) => item.pending)
      expect(recovered?.metadata).toMatchObject({
        inboxMessageIds: [personal],
        legacyRecoveredFromInboxBatch: batchMessage,
      })
      expect(recovered?.content).toContain('Keep my personal note')
      expect(recovered?.content).not.toContain('Disputed assignment')
      expect((await connection`SELECT message FROM executions WHERE id = ${batch}`)[0]?.message).toBeNull()
      const serving = drizzle(old, { schema })
      const [row] = await serving.select().from(schema.workStreams).where(eq(schema.workStreams.id, stream))
      expect(row?.title).toBe('In flight')
      expect(row).not.toHaveProperty('assigneeAgentId')
      expect(
        await serving
          .update(schema.workStreams)
          .set({ title: 'Updated on the contracted schema' })
          .where(eq(schema.workStreams.id, stream))
          .returning()
      ).toHaveLength(1)
      const [held] = await connection`SELECT actor, message, resolution_handler FROM work_stream_waits
        WHERE work_stream_id = ${disputed} AND type = 'manual'`
      expect(held).toMatchObject({ actor: 'owner', resolution_handler: 'workflow' })
      expect(held?.message).toContain(actor)
      expect(
        await connection`SELECT work_stream_id FROM work_stream_flow_runs WHERE work_stream_id = ${disputed}`
      ).toHaveLength(0)
      expect(
        await legacyAssignmentInboxScope(
          drizzle(old, { schema }),
          {
            id: crypto.randomUUID(),
            recipientId: actor,
            recipientType: 'agent',
            senderType: 'system',
            metadata: { event: 'assigned', workStreamId: disputed },
          },
          actor
        )
      ).toEqual({ kind: 'held' })

      await expect((async () => await old`SELECT assignee_agent_id FROM work_streams`)()).rejects.toThrow(
        'does not exist'
      )
      expect((await old`SELECT pg_backend_pid() AS pid`)[0]?.pid).toBe(before?.pid)
      expect(
        (await connection`SELECT attempt_agents FROM work_stream_flow_runs WHERE work_stream_id = ${stream}`)[0]
          ?.attempt_agents
      ).toEqual({ '1': actor })
      expect(
        (
          await connection`SELECT agent_id FROM work_stream_compatibility_attributions WHERE work_stream_id = ${terminal}`
        )[0]?.agent_id
      ).toBe(actor)
      expect(
        (await connection`SELECT snapshot FROM workflow_continuation_import_holds WHERE work_stream_id = ${stream}`)[0]
          ?.snapshot
      ).toMatchObject({ generation: 2, transportAttemptCount: 2 })
      expect((await connection`SELECT owner_agent_id FROM work_streams WHERE id = ${stream}`)[0]?.owner_agent_id).toBe(
        actor
      )
      expect(
        await connection`SELECT hash FROM drizzle.__drizzle_migrations WHERE hash = ${candidate.hash}`
      ).toHaveLength(1)
    } finally {
      connection.release()
    }
  } finally {
    await old.end({ timeout: 1 })
    await client.end({ timeout: 1 })
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin.end({ timeout: 1 })
  }
}, 60_000)

test('the real assignment migration takes its write cutoff before copying an acknowledged lease', async () => {
  const name = `contract_cutoff_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`
  const url = new URL(getDirectConnectionString())
  url.pathname = '/postgres'
  const connect = () => createPostgresConnection(url.toString(), { max: 1, onnotice: () => {} })
  const admin = connect()
  url.pathname = `/${name}`
  const client = connect(),
    writer = connect()
  try {
    await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`)
    await writer`SET statement_timeout = '1200ms'`
    const connection = await client.reserve()
    try {
      await applyMigrations(connection, previous)
      const [squad] = await connection`INSERT INTO squads (name, purpose) VALUES ('Fixture', 'Cutoff') RETURNING id`
      await connection`INSERT INTO agent_types (id, name, model, system_prompt) VALUES ('cutoff-worker', 'Worker', 'model', 'Fixture')`
      const [actor] =
        await connection`INSERT INTO agents (agent_type_id, squad_id) VALUES ('cutoff-worker', ${squad!.id}) RETURNING id`
      const [stream] =
        await connection`INSERT INTO work_streams (title, squad_id, assignee_agent_id) VALUES ('Current attempt', ${squad!.id}, ${actor!.id}) RETURNING id`
      const definition = createBlankWorkflow(),
        state = createWorkflowRun(definition)
      await connection`INSERT INTO work_stream_flow_runs (work_stream_id, activated, attempt_agents, create_request_id, create_request_hash, source, state, version, created_by)
        VALUES (${stream!.id}, true, ${connection.json({ 1: actor!.id })}, ${crypto.randomUUID()}, 'fixture',
          ${connection.json(resolveWorkflow({ kind: 'inline', definition }))}, ${connection.json(state)}, ${state.version}, 'fixture')`
      const [trigger] =
        await connection`INSERT INTO executions (agent_id,status,flow_context) VALUES (${actor!.id}, 'completed',
        ${connection.json({ workStreamId: stream!.id, stepId: definition.entry, attemptId: 1 })}) RETURNING id`
      const lease = crypto.randomUUID()
      await writer`INSERT INTO work_stream_continuations (work_stream_id,assignee_agent_id,trigger_execution_id,generation,status,client_id,claim_token,claimed_at)
        VALUES (${stream!.id},${actor!.id},${trigger!.id},1,'pending','old-key',${lease},now())`
      // A transaction still holding a scheduling claim must complete or cause
      // a clean migration refusal, not leave partially applied data or DDL.
      await writer.begin(async (tx) => {
        await tx`LOCK TABLE schedules IN ROW EXCLUSIVE MODE NOWAIT`
        await expect(applyMigrations(connection, candidate)).rejects.toMatchObject({ code: '55P03' })
        const [old] = await tx`SELECT claim_token FROM work_stream_continuations WHERE work_stream_id = ${stream!.id}`
        expect(old?.claim_token).toBe(lease)
      })
      expect(await connection`SELECT 1 FROM drizzle.__drizzle_migrations WHERE hash = ${candidate.hash}`).toHaveLength(
        0
      )
      const racing = crypto.randomUUID()
      let attempted = false,
        lateWriteCommitted = false
      const interleaved = new Proxy(connection, {
        apply(fn, self, args) {
          const query = Reflect.apply(fn, self, args)
          if (attempted || !args[0].join(' ').includes('to_jsonb(c) AS legacy')) return query
          return (async () => {
            const rows = await query
            attempted = true
            try {
              await writer.begin(async (tx) => {
                await tx`SET LOCAL lock_timeout = '200ms'`
                await tx`SELECT id FROM work_streams WHERE id = ${stream!.id} FOR UPDATE`
                await tx`UPDATE work_stream_continuations SET claim_token = ${racing}, claimed_at = now() WHERE work_stream_id = ${stream!.id}`
              })
              lateWriteCommitted = true
            } catch (error) {
              expect(error).toMatchObject({ code: '55P03' })
            }
            for (const table of ['schedules', 'inbox', 'chat_send_receipts', 'recovery_episodes']) {
              await expect(
                writer.begin(async (tx) => {
                  await tx`SET LOCAL lock_timeout = '200ms'`
                  await tx.unsafe(`LOCK TABLE ${table} IN ROW EXCLUSIVE MODE NOWAIT`)
                })
              ).rejects.toMatchObject({ code: '55P03' })
            }
            return rows
          })()
        },
      })
      // A finite lock conflict is not a refusal. Hold a short transaction on
      // the same table and verify PostgreSQL actually queues the migration.
      const ready = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const blocker = connect()
      const transaction = blocker.begin(async (tx) => {
        await tx`LOCK TABLE schedules IN SHARE UPDATE EXCLUSIVE MODE`
        ready.resolve()
        await release.promise
      })
      await ready.promise
      const [backend] = await connection`SELECT pg_backend_pid() AS pid`
      const upgrade = applyMigrations(interleaved, candidate).then(
        () => null,
        (error: unknown) => error
      )
      try {
        const observer = connect()
        try {
          let queued = false
          for (let i = 0; i < 40 && !queued; i++) {
            const [waiting] = await observer`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${backend!.pid}`
            queued = waiting?.wait_event_type === 'Lock'
            if (!queued) await Bun.sleep(25)
          }
          expect(queued).toBe(true)
        } finally {
          await observer.end({ timeout: 1 })
        }
      } finally {
        release.resolve()
        await transaction
        await blocker.end({ timeout: 1 })
      }
      expect(await upgrade).toBeNull()

      expect(attempted).toBe(true)
      expect(lateWriteCommitted).toBe(false)
      const [retained] =
        await connection`SELECT target_key, claim_token FROM workflow_continuations WHERE work_stream_id = ${stream!.id}`
      expect(retained).toEqual({ target_key: 'attempt:1', claim_token: lease })
      await expect(
        (async () => await writer`UPDATE work_stream_continuations SET claim_token = ${racing}`)()
      ).rejects.toMatchObject({
        code: '42P01',
      })
    } finally {
      connection.release()
    }
  } finally {
    await writer.end({ timeout: 1 })
    await client.end({ timeout: 1 })
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    await admin.end({ timeout: 1 })
  }
}, 45_000)

test('the complete journal freshly contracts before the first serving query', async () => {
  const name = `contract_fresh_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`
  const adminUrl = new URL(getDirectConnectionString())
  adminUrl.pathname = '/postgres'
  const targetUrl = new URL(adminUrl)
  targetUrl.pathname = `/${name}`
  const admin = createPostgresConnection(adminUrl.toString(), { max: 1, onnotice: () => {} })
  const client = createPostgresConnection(targetUrl.toString(), { max: 1, onnotice: () => {} })
  try {
    await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`)
    const connection = await client.reserve()
    try {
      await applyMigrations(connection, migrations)
      await applyMigrations(connection, migrations)
      expect(
        workStreamWatchdogMode((await connection.unsafe<WorkStreamWatchdogSchema[]>(WORK_STREAM_WATCHDOG_SHAPE_SQL))[0])
      ).toBe('workflow-targets')
      expect(await connection`SELECT id FROM drizzle.__drizzle_migrations`).toHaveLength(migrations.length)
    } finally {
      connection.release()
    }
    expect(await drizzle(client, { schema }).select().from(schema.workStreams)).toEqual([])
  } finally {
    await client.end({ timeout: 1 })
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    await admin.end({ timeout: 1 })
  }
}, 60_000)
