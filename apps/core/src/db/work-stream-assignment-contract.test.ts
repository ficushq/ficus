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
      expect(migrations.at(-1)).toBe(candidate)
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
      await applyMigrations(connection, candidate)
      await applyMigrations(connection, candidate)
      expect(await watchdogMode()).toBe('workflow-targets')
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
