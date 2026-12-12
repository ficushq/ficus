import '../test-utils/require-test-db'
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { readMigrationFiles, type MigrationMeta } from 'drizzle-orm/migrator'
import { MONOREPO_ROOT } from '../lib/paths'
import { applyMigrations } from './migrator'
import { verifyContractedServingDatabase } from './work-stream-serving-schema'
import {
  WORK_STREAM_WATCHDOG_SHAPE_SQL,
  workStreamWatchdogMode,
  type WorkStreamWatchdogSchema,
} from './work-stream-watchdog-schema'
import { createPostgresConnection, getDirectConnectionString } from './connection'

const migrations = readMigrationFiles({ migrationsFolder: join(MONOREPO_ROOT, 'apps/core/drizzle') })

// Uses the real pre-contract migration chain in a private database. The contract
// statements are a fixture until the serving runtime stops using both old columns.
test('guarded contraction snapshots a populated database before removing either legacy column', async () => {
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 16)
  const dbName = `contract_full_${suffix}`
  const owner = `contract_owner_${suffix}`
  const migrator = `contract_migrate_${suffix}`
  const runtime = `contract_run_${suffix}`
  const stream = crypto.randomUUID()
  const password = crypto.randomUUID()
  const adminUrl = new URL(getDirectConnectionString())
  adminUrl.pathname = '/postgres'
  const targetUrl = new URL(adminUrl)
  targetUrl.pathname = `/${dbName}`
  const migrateUrl = new URL(targetUrl)
  migrateUrl.username = migrator
  migrateUrl.password = password
  const runtimeUrl = new URL(targetUrl)
  runtimeUrl.username = runtime
  runtimeUrl.password = password
  const serving = createPostgresConnection(runtimeUrl.toString(), { max: 1, connect_timeout: 3, onnotice: () => {} })
  const admin = createPostgresConnection(adminUrl.toString(), { max: 1, onnotice: () => {} })
  const setup = createPostgresConnection(targetUrl.toString(), { max: 1, onnotice: () => {} })
  const client = createPostgresConnection(migrateUrl.toString(), { max: 1, onnotice: () => {} })
  const candidate: MigrationMeta = {
    folderMillis: migrations.at(-1)!.folderMillis + 1,
    hash: 'fixture-routing-contract',
    bps: true,
    sql: [
      'SELECT 1 AS "ficus_work_stream_assignment_contract_v1"',
      'ALTER TABLE "work_streams" DROP COLUMN "assignee_agent_id"',
      'DROP TABLE "work_stream_continuations"',
    ],
  }
  try {
    await admin.unsafe(`CREATE ROLE "${owner}" NOLOGIN; CREATE ROLE "${migrator}" LOGIN PASSWORD '${password}';
      CREATE ROLE "${runtime}" LOGIN PASSWORD '${password}'; GRANT "${owner}" TO "${migrator}"`)
    await admin.unsafe(`CREATE DATABASE "${dbName}" OWNER "${owner}" TEMPLATE template0`)
    await admin.unsafe(
      `REVOKE CONNECT, TEMPORARY ON DATABASE "${dbName}" FROM PUBLIC; GRANT CONNECT ON DATABASE "${dbName}" TO "${migrator}", "${runtime}"`
    )
    await setup`CREATE EXTENSION IF NOT EXISTS vector`
    await setup.end({ timeout: 1 })
    const connection = await client.reserve()
    try {
      const nonce = crypto.randomUUID()
      await connection`SELECT set_config('application_name', ${`ficus-schema-contract:${nonce}`}, false)`
      const [backend] = await connection<{ pid: number; oid: string; started: string }[]>`
        SELECT a.pid, a.datid::text AS oid, to_char(a.backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started
        FROM pg_stat_activity a WHERE a.pid = pg_backend_pid()`
      await connection.unsafe(`SET ROLE "${owner}"`)
      await applyMigrations(connection, migrations)
      const watchdogMode = async () =>
        workStreamWatchdogMode((await connection.unsafe<WorkStreamWatchdogSchema[]>(WORK_STREAM_WATCHDOG_SHAPE_SQL))[0])
      expect(await watchdogMode()).toBe('legacy')
      const squad = crypto.randomUUID(),
        actor = crypto.randomUUID(),
        terminal = crypto.randomUUID()
      await connection`INSERT INTO squads (id, name, purpose) VALUES (${squad}, 'Fixture', 'Migration fixture')`
      await connection`INSERT INTO agent_types (id, name, model, system_prompt) VALUES ('contract-worker', 'Worker', 'model', 'Fixture')`
      await connection`INSERT INTO agents (id, agent_type_id, squad_id) VALUES (${actor}, 'contract-worker', ${squad})`
      await connection`INSERT INTO work_streams (id, title, squad_id, owner_agent_id, assignee_agent_id, status) VALUES
        (${stream}, 'In flight', ${squad}, ${actor}, ${actor}, 'active'), (${terminal}, 'Historical', ${squad}, ${actor}, ${actor}, 'done')`
      await connection`INSERT INTO work_stream_continuations (work_stream_id, assignee_agent_id, generation, attempt_count) VALUES (${stream}, ${actor}, 2, 2)`
      await expect(applyMigrations(connection, candidate)).rejects.toThrow('requires a verified updater fence')
      expect(
        await connection`SELECT work_stream_id FROM work_stream_flow_runs WHERE work_stream_id = ${stream}`
      ).toHaveLength(0)
      const review = crypto.randomUUID()
      await connection`INSERT INTO work_stream_waits (id, work_stream_id, type) VALUES (${review}, ${stream}, 'review')`
      await admin.unsafe(`ALTER DATABASE "${dbName}" ALLOW_CONNECTIONS false`)
      const schemaContract = {
        ownerRole: owner,
        runtimeRole: runtime,
        retiredRoles: [owner],
        administrativeRoles: [adminUrl.username],
        database: { name: dbName, oid: Number(backend!.oid) },
        backend: { pid: backend!.pid, startedAt: backend!.started, nonce, login: migrator },
      }
      await expect(
        applyMigrations(connection, { ...candidate, sql: candidate.sql.slice(1) }, { schemaContract })
      ).rejects.toThrow('requires the guarded assignment import')
      await expect(
        applyMigrations(
          connection,
          { ...candidate, sql: [candidate.sql[0]!, `${candidate.sql[1]!} /* work_stream_continuations */`] },
          { schemaContract }
        )
      ).rejects.toThrow('same migration with both legacy schema removals')
      await expect(
        applyMigrations(
          connection,
          {
            ...candidate,
            sql: [
              ...candidate.sql.slice(0, -1),
              'ALTER TABLE "work_stream_continuations" DROP COLUMN "assignee_agent_id"',
            ],
          },
          { schemaContract }
        )
      ).rejects.toThrow('same migration with both legacy schema removals')
      expect(await watchdogMode()).toBe('legacy')
      await expect(applyMigrations(connection, candidate, { schemaContract })).rejects.toThrow(
        'assigned legacy streams require an explicit workflow decision'
      )
      expect(
        await connection`SELECT column_name FROM information_schema.columns WHERE column_name = 'assignee_agent_id'
        AND table_name IN ('work_streams', 'work_stream_continuations')`
      ).toHaveLength(2)
      expect(
        await connection`SELECT work_stream_id FROM work_stream_compatibility_attributions WHERE work_stream_id = ${terminal}`
      ).toHaveLength(0)
      await connection`DELETE FROM work_stream_waits WHERE id = ${review}`
      // Even a marked migration which drops the correct stores can leave the wrong physical shape.
      await expect(
        applyMigrations(
          connection,
          {
            ...candidate,
            sql: [...candidate.sql, 'CREATE TABLE "work_stream_continuations" (work_stream_id uuid PRIMARY KEY)'],
          },
          { schemaContract }
        )
      ).rejects.toThrow('expected work stream schema contraction was not applied')
      expect(await watchdogMode()).toBe('legacy')
      expect(
        await connection`SELECT hash FROM drizzle.__drizzle_migrations WHERE hash = ${candidate.hash}`
      ).toHaveLength(0)
      await admin.unsafe(`GRANT "${owner}" TO "${runtime}"`)
      try {
        await expect(applyMigrations(connection, candidate, { schemaContract })).rejects.toThrow(
          'runtime login has elevated or owner privileges'
        )
        expect(await watchdogMode()).toBe('legacy')
      } finally {
        await admin.unsafe(`REVOKE "${owner}" FROM "${runtime}"`)
      }
      await applyMigrations(connection, candidate, { schemaContract })
      await applyMigrations(connection, candidate)
      expect(await watchdogMode()).toBe('workflow-targets')
      expect(
        await connection`SELECT column_name FROM information_schema.columns
        WHERE table_name IN ('work_streams', 'work_stream_continuations') AND column_name = 'assignee_agent_id'`
      ).toHaveLength(0)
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
        (
          await connection`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations WHERE hash = 'fixture-routing-contract'`
        )[0]?.count
      ).toBe(1)
      await connection`CREATE TABLE public.contract_forward_object (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, note text)`
    } finally {
      connection.release()
    }
    await admin.unsafe(`ALTER ROLE "${migrator}" NOLOGIN; ALTER DATABASE "${dbName}" ALLOW_CONNECTIONS true`)
    const runtimeConnection = await serving.reserve()
    try {
      await expect((async () => await runtimeConnection`CREATE SCHEMA forbidden_runtime_ddl`)()).rejects.toThrow(
        'permission denied'
      )
      await expect(
        (async () => await runtimeConnection`CREATE TEMP TABLE forbidden_runtime_temp (id int)`)()
      ).rejects.toThrow('permission denied')
      const [updated] =
        await runtimeConnection`UPDATE work_streams SET title = 'Runtime updated' WHERE id = ${stream} RETURNING title`
      expect(updated?.title).toBe('Runtime updated')
      const [forward] =
        await runtimeConnection`INSERT INTO contract_forward_object (note) VALUES ('Future object') RETURNING id`
      expect(String(forward?.id)).toBe('1')
      await expect((async () => await runtimeConnection.unsafe(`SET ROLE "${owner}"`))()).rejects.toThrow(
        'permission denied'
      )
      await expect((async () => await runtimeConnection`DELETE FROM drizzle.__drizzle_migrations`)()).rejects.toThrow(
        'permission denied'
      )
      await expect(
        verifyContractedServingDatabase(runtimeConnection, [...migrations, candidate])
      ).resolves.toBeUndefined()
      await expect(verifyContractedServingDatabase(runtimeConnection, migrations)).rejects.toThrow(
        'exact packaged migration journal'
      )
      await expect(
        verifyContractedServingDatabase(runtimeConnection, [
          ...migrations,
          { ...candidate, hash: 'different-artifact' },
        ])
      ).rejects.toThrow('exact packaged migration journal')
      await expect(
        verifyContractedServingDatabase(runtimeConnection, [
          ...migrations,
          candidate,
          { ...candidate, folderMillis: candidate.folderMillis + 1 },
        ])
      ).rejects.toThrow('exact packaged migration journal')
    } finally {
      runtimeConnection.release()
    }
  } finally {
    await serving.end({ timeout: 1 })
    await client.end({ timeout: 1 })
    await setup.end({ timeout: 1 })
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin.unsafe(`DROP ROLE IF EXISTS "${runtime}", "${migrator}", "${owner}"`)
    await admin.end({ timeout: 1 })
  }
}, 60_000)
