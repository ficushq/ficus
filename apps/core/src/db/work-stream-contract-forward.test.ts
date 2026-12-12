import '../test-utils/require-test-db'
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MigrationMeta } from 'drizzle-orm/migrator'
import { createPostgresConnection, getDirectConnectionString } from './connection'
import { applyMigrations } from './migrator'
import {
  assertForwardReleaseEligible,
  checkForwardContract,
  finalizeForwardContract,
  forwardContractPath,
  prepareForwardContract,
  readForwardContract,
  verifyForwardMigrationBase,
} from './work-stream-contract-forward'
import {
  acknowledgeContractFence,
  advanceWorkStreamContract,
  initializeWorkStreamContract,
  readWorkStreamContract,
  WORK_STREAM_SCHEMA_CONTRACT,
  type WorkStreamContractRecord,
} from './work-stream-contract-phase'
import { runWorkStreamContractMigration } from './work-stream-contract-session'
import { assertWorkStreamSchemaContractFence } from './work-stream-contract-fence'
import { grantContractedRuntimeAccess } from './work-stream-runtime-access'
import { verifyContractedServingDatabase } from './work-stream-serving-schema'

const marker: MigrationMeta = {
  folderMillis: 1,
  hash: 'applied-boundary',
  bps: true,
  sql: [
    'SELECT 1 AS "ficus_work_stream_assignment_contract_v1"',
    'ALTER TABLE "work_streams" DROP COLUMN "assignee_agent_id"',
    'DROP TABLE "work_stream_continuations"',
  ],
}
const baseline: MigrationMeta = {
  folderMillis: 2,
  hash: 'already-applied-change',
  bps: true,
  sql: ['SELECT 1'],
}
const next: MigrationMeta = {
  folderMillis: 3,
  hash: 'forward-additive-change',
  bps: true,
  sql: ['CREATE TABLE next_app_data (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text)'],
}

test('forward DDL holds the previous release until the exact scoped migrator is retired and drained', async () => {
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 16)
  const owner = `forward_owner_${suffix}`,
    runtime = `forward_run_${suffix}`,
    migrator = `forward_migrate_${suffix}`
  const name = `forward_db_${suffix}`
  const password = crypto.randomUUID()
  const base = new URL(getDirectConnectionString())
  const adminUrl = new URL(base)
  adminUrl.pathname = '/postgres'
  const admin = createPostgresConnection(adminUrl.href, { max: 1, onnotice: () => {} })
  const make = (user?: string) => {
    const url = new URL(base)
    url.pathname = `/${name}`
    if (user) {
      url.username = user
      url.password = password
    }
    return createPostgresConnection(url.href, { max: 1, connect_timeout: 3, onnotice: () => {} })
  }
  const setup = make(),
    old = make(runtime),
    scoped = make(migrator),
    newer = make(runtime)
  const folder = await mkdtemp(join(tmpdir(), 'ficus-forward-contract-'))
  const primary = join(folder, 'core-schema-contract.json')
  try {
    await admin.unsafe(`CREATE ROLE "${owner}" NOLOGIN;
      CREATE ROLE "${runtime}" LOGIN PASSWORD '${password}';
      CREATE ROLE "${migrator}" LOGIN CONNECTION LIMIT 1 PASSWORD '${password}';
      GRANT "${owner}" TO "${migrator}"`)
    await admin.unsafe(`CREATE DATABASE "${name}" OWNER "${owner}" TEMPLATE template0`)
    await admin.unsafe(`REVOKE CONNECT, TEMPORARY ON DATABASE "${name}" FROM PUBLIC;
      GRANT CONNECT ON DATABASE "${name}" TO "${runtime}", "${migrator}"`)
    const [identity] = await admin<{ oid: string }[]>`SELECT oid::text AS oid FROM pg_database WHERE datname = ${name}`
    const setupConnection = await setup.reserve()
    try {
      await setupConnection.unsafe(`SET ROLE "${owner}";
        CREATE TABLE work_streams (id uuid);
        CREATE TABLE workflow_continuations (id uuid);
        CREATE TABLE workflow_continuation_import_holds (id uuid);
        CREATE SCHEMA drizzle;
        CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text, created_at bigint);
        INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('${marker.hash}', ${marker.folderMillis}), ('${baseline.hash}', ${baseline.folderMillis})`)
      await grantContractedRuntimeAccess(setupConnection, runtime)
    } finally {
      setupConnection.release()
      await setup.end({ timeout: 1 })
    }
    const initial: WorkStreamContractRecord = {
      schemaVersion: 1,
      contract: WORK_STREAM_SCHEMA_CONTRACT,
      phase: 'reserving',
      operationId: crypto.randomUUID(),
      artifact: { sha: 'a'.repeat(40), digest: `sha256:${'b'.repeat(64)}` },
      database: { name, oid: Number(identity!.oid) },
      fence: {
        ownerRole: owner,
        runtimeRole: runtime,
        retiredRoles: [owner],
        administrativeRoles: [adminUrl.username],
      },
    }
    await initializeWorkStreamContract(primary, initial)
    let active = await advanceWorkStreamContract(primary, initial, {
      phase: 'reserved',
      reservedBackend: {
        login: 'initial-retired-login',
        pid: 100,
        startedAt: '2026-12-12T02:00:00Z',
        nonce: crypto.randomUUID(),
      },
    })
    for (const phase of ['fenced', 'committing', 'committed', 'reopened', 'active'] as const)
      active = await advanceWorkStreamContract(primary, active, { phase })
    const candidate = {
      operationId: crypto.randomUUID(),
      artifact: { sha: 'c'.repeat(40), digest: `sha256:${'d'.repeat(64)}` },
    }
    const previous = await old.reserve()
    try {
      await expect(
        prepareForwardContract(previous, primary, candidate, runtime, [marker, baseline, next])
      ).rejects.toThrow('distinct scoped migration login')
      await checkForwardContract(previous, primary, candidate, [marker, baseline])
      await checkForwardContract(previous, primary, candidate, [marker, baseline, next])
      await expect(checkForwardContract(previous, primary, candidate, [marker])).rejects.toThrow(
        'exact packaged migration journal'
      )
      await expect(
        checkForwardContract(previous, primary, candidate, [marker, { ...baseline, hash: 'divergent' }, next])
      ).rejects.toThrow('exact packaged migration journal')
      expect(await readForwardContract(primary)).toBeNull()
      await assertForwardReleaseEligible(primary, active)
    } finally {
      previous.release()
    }
    const reservedConnection = await scoped.reserve()
    await expect(prepareForwardContract(reservedConnection, primary, candidate, migrator, [marker])).rejects.toThrow(
      'exact packaged migration journal'
    )
    expect(await readForwardContract(primary)).toBeNull()
    await prepareForwardContract(reservedConnection, primary, candidate, migrator, [marker, baseline, next])
    await expect(assertForwardReleaseEligible(primary, active)).rejects.toThrow('held by a forward schema migration')
    const moves = runWorkStreamContractMigration(
      reservedConnection,
      {
        recordPath: forwardContractPath(primary),
        artifactRoot: folder,
        operationId: candidate.operationId,
        expectedSha: candidate.artifact.sha,
        expectedDigest: candidate.artifact.digest,
        forward: true,
        verifyRelease: async () => {},
        timeoutMs: 4_000,
      },
      async () => {
        await expect(
          verifyForwardMigrationBase(reservedConnection, [marker, { ...baseline, hash: 'wrong-prefix' }, next])
        ).rejects.toThrow('exact packaged migration journal')
        await verifyForwardMigrationBase(reservedConnection, [marker, baseline, next])
        await applyMigrations(reservedConnection, [marker, baseline, next])
        await verifyContractedServingDatabase(reservedConnection, [marker, baseline, next])
      }
    )
    void moves.catch(() => {})
    for (let index = 0; index < 60 && (await readForwardContract(primary))?.phase !== 'reserved'; index++)
      await Bun.sleep(20)
    const reservation = await readForwardContract(primary)
    expect(reservation?.phase).toBe('reserved')
    const nonce = reservation!.reservedBackend!.nonce
    const [held] =
      await admin`SELECT application_name FROM pg_stat_activity WHERE pid = ${reservation!.reservedBackend!.pid}`
    expect(held?.application_name).toBe(`ficus-schema-contract:${nonce}`)
    const fence = { ...reservation!.fence, database: reservation!.database, backend: reservation!.reservedBackend! }
    await expect(assertWorkStreamSchemaContractFence(reservedConnection, fence)).rejects.toThrow(
      'admission is still open'
    )
    await admin.unsafe(`ALTER DATABASE "${name}" ALLOW_CONNECTIONS false`)
    await expect(assertWorkStreamSchemaContractFence(reservedConnection, fence)).rejects.toThrow('another connection')
    await old.end({ timeout: 1 })
    await acknowledgeContractFence(forwardContractPath(primary), {
      operationId: candidate.operationId,
      nonce,
      phase: 'fenced',
    })
    expect((await moves).phase).toBe('committed')
    expect((await readWorkStreamContract(primary))?.operationId).toBe(active.operationId)
    await admin.unsafe(`ALTER DATABASE "${name}" ALLOW_CONNECTIONS true`)
    const verify = await newer.reserve()
    try {
      const request = { ...candidate, nonce }
      await expect(finalizeForwardContract(verify, primary, request, [marker, baseline, next])).rejects.toThrow(
        'retired and drained'
      )
      await admin.unsafe(`ALTER ROLE "${migrator}" NOLOGIN`)
      await expect(finalizeForwardContract(verify, primary, request, [marker, baseline, next])).rejects.toThrow(
        'retired and drained'
      )
      reservedConnection.release()
      await scoped.end({ timeout: 1 })
      await expect(
        finalizeForwardContract(verify, primary, { ...request, nonce: crypto.randomUUID() }, [marker, baseline, next])
      ).rejects.toThrow('does not match')
      await expect(assertForwardReleaseEligible(primary, active)).rejects.toThrow('held by a forward schema migration')
      await finalizeForwardContract(verify, primary, request, [marker, baseline, next])
      await finalizeForwardContract(verify, primary, request, [marker, baseline, next])
      const adopted = (await readWorkStreamContract(primary))!
      expect(adopted).toMatchObject({ ...candidate, phase: 'reopened' })
      await assertForwardReleaseEligible(primary, adopted)
      await expect(assertForwardReleaseEligible(primary, active)).rejects.toThrow('held by a forward schema migration')
      expect((await verify`INSERT INTO next_app_data (label) VALUES ('released') RETURNING label`)[0]?.label).toBe(
        'released'
      )
      await expect((async () => await verify`CREATE TABLE runtime_ddl (id int)`)()).rejects.toThrow('permission denied')
    } finally {
      verify.release()
    }
  } finally {
    await Promise.all([
      setup.end({ timeout: 1 }),
      old.end({ timeout: 1 }),
      scoped.end({ timeout: 1 }),
      newer.end({ timeout: 1 }),
    ])
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    await admin.unsafe(`DROP ROLE IF EXISTS "${runtime}", "${migrator}", "${owner}"`)
    await admin.end({ timeout: 1 })
    await rm(folder, { recursive: true, force: true })
  }
}, 35_000)
