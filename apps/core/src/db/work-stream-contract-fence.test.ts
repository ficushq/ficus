import '../test-utils/require-test-db'
import { expect, test } from 'bun:test'
import { readMigrationFiles, type MigrationMeta } from 'drizzle-orm/migrator'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acknowledgeContractFence,
  initializeWorkStreamContract,
  readWorkStreamContract,
  WORK_STREAM_SCHEMA_CONTRACT,
} from './work-stream-contract-phase'
import { runWorkStreamContractMigration } from './work-stream-contract-session'
import { applyMigrations } from './migrator'
import { verifyContractedServingDatabase } from './work-stream-serving-schema'
import { createPostgresConnection, getDirectConnectionString } from './connection'
import { MONOREPO_ROOT } from '../lib/paths'
import { WORK_STREAM_ASSIGNMENT_CONTRACT_MARKER } from './work-stream-contract-fence'

const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 18)
const database = `schema_contract_${suffix}`
const guardedRecoveryDatabase = `schema_guarded_recovery_${suffix}`
const missingVectorDatabase = `schema_missing_vector_${suffix}`
const recoveryLogin = `schema_recovery_login_${suffix}`
const recoveryRuntime = `schema_recovery_runtime_${suffix}`
const recoveryDatabase = `schema_recovery_${suffix}`
const oldRole = `schema_old_${suffix}`
const ddlRole = `schema_ddl_${suffix}`
const newRole = `schema_new_${suffix}`
const url = (name: string, role?: string, password?: string) => {
  const result = new URL(getDirectConnectionString())
  result.pathname = `/${name}`
  if (role && password) {
    result.username = role
    result.password = password
  }
  return result.toString()
}
const connectOnce = (dsn: string) =>
  Bun.spawnSync(['psql', '-X', '-w', '-c', 'SELECT 1', dsn], {
    env: { ...process.env, PGCONNECT_TIMEOUT: '2' },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 5_000,
  })

const beforeContract = readMigrationFiles({ migrationsFolder: join(MONOREPO_ROOT, 'apps/core/drizzle') })
const sql = ['ALTER TABLE "work_streams" DROP COLUMN "assignee_agent_id"', 'DROP TABLE "work_stream_continuations"']
const contract = (statements = sql): MigrationMeta => ({
  folderMillis: beforeContract.at(-1)!.folderMillis + 1,
  hash: 'contract-fixture',
  bps: true,
  sql: [`SELECT 1 AS "${WORK_STREAM_ASSIGNMENT_CONTRACT_MARKER}"`, ...statements],
})

test('the contract rejects an online target and existing old sessions, then survives interruption and excludes old reconnects', async () => {
  const password = `${crypto.randomUUID()}@backup`
  const admin = createPostgresConnection(url('postgres'), { max: 1, connect_timeout: 2, onnotice: () => {} })
  const setup = createPostgresConnection(url(database), { max: 1, onnotice: () => {} })
  const target = createPostgresConnection(url(database, ddlRole, password), {
    max: 1,
    connect_timeout: 2,
    onnotice: () => {},
  })
  const old = createPostgresConnection(url(database, oldRole, password), {
    max: 1,
    connect_timeout: 2,
    onnotice: () => {},
  })
  const replacement = createPostgresConnection(url(database, newRole, password), {
    max: 1,
    connect_timeout: 2,
    onnotice: () => {},
  })
  const roles = {
    runtimeRole: newRole,
    ownerRole: oldRole,
    retiredRoles: [oldRole],
    administrativeRoles: [new URL(getDirectConnectionString()).username],
  }
  try {
    await admin.unsafe(`CREATE ROLE "${oldRole}" LOGIN PASSWORD '${password}'`)
    await admin.unsafe(`CREATE ROLE "${newRole}" LOGIN PASSWORD '${password}'`)
    await admin.unsafe(`CREATE ROLE "${ddlRole}" LOGIN PASSWORD '${password}'`)
    await admin.unsafe(`GRANT "${oldRole}" TO "${ddlRole}"`)
    await admin.unsafe(`CREATE DATABASE "${database}" OWNER "${oldRole}" TEMPLATE template0`)
    await setup`CREATE EXTENSION IF NOT EXISTS vector`
    await setup.end({ timeout: 1 })
    await admin.unsafe(
      `REVOKE CONNECT, TEMPORARY ON DATABASE "${database}" FROM PUBLIC; GRANT CONNECT ON DATABASE "${database}" TO "${ddlRole}", "${newRole}"`
    )
    const connection = await target.reserve()
    await connection.unsafe(`SET ROLE "${oldRole}"`)
    try {
      await applyMigrations(connection, beforeContract)
      await connection`CREATE TABLE backup_contract_fixture (marker text, embedding vector(2))`
      await connection`INSERT INTO backup_contract_fixture VALUES ('guarded backup data', '[1,2]')`
      // Open the old session before retiring its login so draining is required.
      await old`SELECT assignee_agent_id FROM work_streams`
      await connection`RESET ROLE`
      const nonce = crypto.randomUUID()
      await connection`SELECT set_config('application_name', ${`ficus-schema-contract:${nonce}`}, false)`
      const [identity] = await connection<{ oid: string; pid: number; started_at: string }[]>`
        SELECT d.oid::text AS oid, a.pid, to_char(a.backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started_at
        FROM pg_database d JOIN pg_stat_activity a ON a.pid = pg_backend_pid() WHERE d.datname = current_database()`
      const fence = {
        schemaContract: {
          ...roles,
          database: { name: database, oid: Number(identity!.oid) },
          backend: { nonce, pid: identity!.pid, login: ddlRole, startedAt: identity!.started_at },
        },
      }
      await connection.unsafe(`SET ROLE "${oldRole}"`)
      const columns = () =>
        connection<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM information_schema.columns WHERE column_name = 'assignee_agent_id'`
      expect(
        (await connection`SELECT pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS elevated`)[0]?.elevated
      ).toBe(false)
      await expect(applyMigrations(connection, contract())).rejects.toThrow('requires a verified updater fence')
      await expect(applyMigrations(connection, contract(), fence)).rejects.toThrow('admission is still open')
      await expect(
        applyMigrations(connection, contract(), {
          schemaContract: {
            ...fence.schemaContract,
            backend: { ...fence.schemaContract.backend, nonce: crypto.randomUUID() },
          },
        })
      ).rejects.toThrow('reserved backend')
      expect((await columns())[0]?.count).toBe(2)

      // The updater stops old admissions and disables the legacy login durably,
      // but an already connected old process can still complete a query.
      await admin.unsafe(`ALTER DATABASE "${database}" ALLOW_CONNECTIONS false`)
      await admin.unsafe(`ALTER ROLE "${oldRole}" NOLOGIN`)
      await expect(applyMigrations(connection, contract(), fence)).rejects.toThrow('another connection')
      expect((await columns())[0]?.count).toBe(2)
      await old.end({ timeout: 1 })
      // Use a fresh frontend process for the refused login. It represents a
      // restart, not a cached session or a reconnecting pool.
      const retry = connectOnce(url(database, oldRole, password))
      expect(retry.exitCode).not.toBe(0)
      expect(retry.stderr.toString()).toMatch(/not currently accepting connections|not permitted to log in/)

      await expect(applyMigrations(connection, contract([sql[0]!, 'SELECT 1 / 0', sql[1]!]), fence)).rejects.toThrow(
        'division by zero'
      )
      expect((await columns())[0]?.count).toBe(2)
      expect(await connection`SELECT * FROM drizzle.__drizzle_migrations WHERE hash = 'contract-fixture'`).toHaveLength(
        0
      )
      expect((await admin`SELECT datallowconn FROM pg_database WHERE datname = ${database}`)[0]?.datallowconn).toBe(
        false
      )

      const artifactRoot = await mkdtemp(join(tmpdir(), 'ficus-contract-candidate-'))
      try {
        const recordPath = join(artifactRoot, 'phase.json')
        const operationId = crypto.randomUUID()
        const artifact = { sha: 'a'.repeat(40), digest: `sha256:${'b'.repeat(64)}` }
        const [identity] = await admin<
          { oid: number }[]
        >`SELECT oid::int AS oid FROM pg_database WHERE datname = ${database}`
        await writeFile(
          join(artifactRoot, 'artifact.json'),
          JSON.stringify({ commit: artifact.sha, digest: artifact.digest, schemaContract: WORK_STREAM_SCHEMA_CONTRACT })
        )
        await initializeWorkStreamContract(recordPath, {
          schemaVersion: 1,
          phase: 'reserving',
          contract: WORK_STREAM_SCHEMA_CONTRACT,
          artifact,
          operationId,
          database: { name: database, oid: identity!.oid },
          fence: roles,
        })
        const completion = runWorkStreamContractMigration(
          connection,
          {
            recordPath,
            artifactRoot,
            operationId,
            expectedSha: artifact.sha,
            expectedDigest: artifact.digest,
            timeoutMs: 3_000,
          },
          (schemaContract) => applyMigrations(connection, contract(), { schemaContract })
        )
        // Attach a failure consumer before the first asynchronous checkpoint.
        let sessionFailure: unknown
        void completion.catch((error) => {
          sessionFailure = error
        })
        let reserved = await readWorkStreamContract(recordPath)
        for (let n = 0; n < 20 && reserved?.phase === 'reserving' && !sessionFailure; n++) {
          await Bun.sleep(25)
          reserved = await readWorkStreamContract(recordPath)
        }
        if (sessionFailure) throw sessionFailure
        expect(reserved?.phase).toBe('reserved')
        const nonce = reserved!.reservedBackend!.nonce
        const [backend] =
          await admin`SELECT application_name FROM pg_stat_activity WHERE pid = ${reserved!.reservedBackend!.pid}`
        expect(backend?.application_name).toBe(`ficus-schema-contract:${nonce}`)
        expect((await columns())[0]?.count).toBe(2)
        await acknowledgeContractFence(recordPath, { operationId, nonce, phase: 'fenced' })
        let committed = await readWorkStreamContract(recordPath)
        for (let n = 0; n < 60 && committed?.phase !== 'committed' && !sessionFailure; n++) {
          await Bun.sleep(25)
          committed = await readWorkStreamContract(recordPath)
        }
        if (sessionFailure) throw sessionFailure
        expect(committed?.phase).toBe('committed')
        const [retainedBackend] =
          await admin`SELECT application_name FROM pg_stat_activity WHERE pid = ${reserved!.reservedBackend!.pid}`
        expect(retainedBackend?.application_name).toBe(`ficus-schema-contract:${nonce}`)
        await admin.unsafe(`ALTER ROLE "${ddlRole}" NOLOGIN; ALTER DATABASE "${database}" ALLOW_CONNECTIONS true`)
        await acknowledgeContractFence(recordPath, { operationId, nonce, phase: 'reopened' })
        expect((await completion).phase).toBe('reopened')
      } finally {
        await rm(artifactRoot, { recursive: true, force: true })
      }
      expect((await columns())[0]?.count).toBe(0)
      await applyMigrations(connection, contract())
      expect(await connection`SELECT * FROM drizzle.__drizzle_migrations WHERE hash = 'contract-fixture'`).toHaveLength(
        1
      )
    } finally {
      connection.release()
    }
    await admin.unsafe(`ALTER DATABASE "${database}" ALLOW_CONNECTIONS true`)
    expect((await replacement`SELECT 1 AS ok`)[0]?.ok).toBe(1)
    const rollback = connectOnce(url(database, oldRole, password))
    expect(rollback.exitCode).not.toBe(0)
    expect(rollback.stderr.toString()).toContain('not permitted to log in')

    const backupPasswordUrl = url(database, newRole, password)
    await admin.unsafe(`CREATE DATABASE "${recoveryDatabase}" TEMPLATE template0`)
    await admin.unsafe(
      `CREATE ROLE "${recoveryLogin}" LOGIN PASSWORD '${password}';
       CREATE ROLE "${recoveryRuntime}" LOGIN PASSWORD '${password}'; GRANT "${oldRole}" TO "${recoveryLogin}"`
    )
    await admin.unsafe(`CREATE DATABASE "${guardedRecoveryDatabase}" OWNER "${oldRole}" TEMPLATE template0`)
    await admin.unsafe(`REVOKE CONNECT, TEMPORARY ON DATABASE "${guardedRecoveryDatabase}" FROM PUBLIC;
      GRANT CONNECT ON DATABASE "${guardedRecoveryDatabase}" TO "${recoveryLogin}", "${recoveryRuntime}"`)
    await admin.unsafe(`CREATE DATABASE "${missingVectorDatabase}" OWNER "${oldRole}" TEMPLATE template0`)
    const [missingVectorIdentity] = await admin<
      { oid: string }[]
    >`SELECT oid::text AS oid FROM pg_database WHERE datname = ${missingVectorDatabase}`
    // Provisioning, not Core's scoped migrator, installs provider extensions.
    const extensionSetup = createPostgresConnection(url(guardedRecoveryDatabase), { max: 1, onnotice: () => {} })
    try {
      await extensionSetup`CREATE EXTENSION vector`
      await extensionSetup`COMMENT ON EXTENSION vector IS 'managed by the provider'`
    } finally {
      await extensionSetup.end({ timeout: 1 })
    }
    const [recoveryIdentity] = await admin<
      { oid: string }[]
    >`SELECT oid::text AS oid FROM pg_database WHERE datname = ${guardedRecoveryDatabase}`
    const backups = Bun.spawnSync(['bash', join(import.meta.dir, '../../../../scripts/setup/ficus-backup.test.sh')], {
      env: {
        ...process.env,
        FICUS_TEST_BACKUP_SOURCE_DSN: backupPasswordUrl,
        FICUS_TEST_BACKUP_RESTORE_DSN: url(recoveryDatabase),
        FICUS_TEST_GUARDED_RESTORE_DSN: url(guardedRecoveryDatabase, recoveryLogin, password),
        FICUS_TEST_GUARDED_RESTORE_DATABASE: guardedRecoveryDatabase,
        FICUS_TEST_GUARDED_RESTORE_OID: recoveryIdentity!.oid,
        FICUS_TEST_GUARDED_RESTORE_OWNER: oldRole,
        FICUS_TEST_GUARDED_MISSING_VECTOR_DSN: url(missingVectorDatabase, recoveryLogin, password),
        FICUS_TEST_GUARDED_MISSING_VECTOR_DATABASE: missingVectorDatabase,
        FICUS_TEST_GUARDED_MISSING_VECTOR_OID: missingVectorIdentity!.oid,
      },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 60_000,
    })
    if (backups.exitCode !== 0)
      throw new Error(`The disposable backup round-trip failed.\n${backups.stderr.toString()}`)
    expect(backups.stdout.toString()).toContain('Verified guarded backup recovery in PostgreSQL.')
    const archivedMigrations = [...beforeContract, contract()]
    const forwardMigration: MigrationMeta = {
      ...contract(),
      folderMillis: contract().folderMillis + 1,
      hash: 'restore-forward-fixture',
      sql: ['CREATE TABLE public.restore_forward_object (id bigint GENERATED ALWAYS AS IDENTITY, note text)'],
    }
    const restoreCandidate = [...archivedMigrations, forwardMigration]
    const recovered = createPostgresConnection(url(guardedRecoveryDatabase, recoveryLogin, password), { max: 1 })
    try {
      expect((await recovered`SELECT embedding::text FROM backup_contract_fixture`)[0]?.embedding).toBe('[1,2]')
      expect(
        (
          await recovered`SELECT obj_description(oid, 'pg_extension') AS note FROM pg_extension WHERE extname = 'vector'`
        )[0]?.note
      ).toBe('managed by the provider')
      const recoveredSession = await recovered.reserve()
      try {
        const nonce = crypto.randomUUID()
        await recoveredSession`SELECT set_config('application_name', ${`ficus-schema-contract:${nonce}`}, false)`
        const [backend] = await recoveredSession<{ pid: number; start: string }[]>`
          SELECT pid, to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS start
          FROM pg_stat_activity WHERE pid = pg_backend_pid()`
        const schemaContract = {
          ...roles,
          runtimeRole: recoveryRuntime,
          database: { name: guardedRecoveryDatabase, oid: Number(recoveryIdentity!.oid) },
          backend: { pid: backend!.pid, startedAt: backend!.start, login: recoveryLogin, nonce },
        }
        await recoveredSession.unsafe(`SET ROLE "${oldRole}"`)
        await admin.unsafe(`ALTER DATABASE "${guardedRecoveryDatabase}" ALLOW_CONNECTIONS false`)
        const differentBuild = [...beforeContract, { ...contract(), hash: 'not-the-restored-hash' }]
        await expect(applyMigrations(recoveredSession, differentBuild, { schemaContract })).rejects.toThrow(
          'exact packaged migration journal'
        )
        expect(
          (await recoveredSession`SELECT has_schema_privilege(${recoveryRuntime}, 'drizzle', 'USAGE') AS access`)[0]
            ?.access
        ).toBe(false)
        await applyMigrations(recoveredSession, archivedMigrations, { schemaContract })
        await applyMigrations(recoveredSession, restoreCandidate, { schemaContract })
        expect(
          (
            await recoveredSession`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations WHERE hash = 'contract-fixture'`
          )[0]?.n
        ).toBe(1)
      } finally {
        recoveredSession.release()
      }
    } finally {
      await recovered.end({ timeout: 1 })
    }
    await admin.unsafe(
      `ALTER ROLE "${recoveryLogin}" NOLOGIN; ALTER DATABASE "${guardedRecoveryDatabase}" ALLOW_CONNECTIONS true`
    )
    const restoredRuntime = createPostgresConnection(url(guardedRecoveryDatabase, recoveryRuntime, password), {
      max: 1,
      connect_timeout: 3,
    })
    try {
      const readOnly = await restoredRuntime.reserve()
      try {
        await verifyContractedServingDatabase(readOnly, restoreCandidate)
        const [forwardData] = await readOnly`INSERT INTO restore_forward_object (note) VALUES ('restored') RETURNING id`
        expect(String(forwardData?.id)).toBe('1')
        expect(
          (await readOnly`UPDATE backup_contract_fixture SET marker = 'restored runtime' RETURNING embedding::text`)[0]
            ?.embedding
        ).toBe('[1,2]')
        await expect((async () => await readOnly`CREATE TABLE forbidden_restore_ddl (id int)`)()).rejects.toThrow(
          'permission denied'
        )
      } finally {
        readOnly.release()
      }
    } finally {
      await restoredRuntime.end({ timeout: 1 })
    }
  } finally {
    await old.end({ timeout: 1 })
    await replacement.end({ timeout: 1 })
    await setup.end({ timeout: 1 })
    await target.end({ timeout: 1 })
    await admin.unsafe(`DROP DATABASE IF EXISTS "${guardedRecoveryDatabase}" WITH (FORCE)`)
    await admin.unsafe(`DROP DATABASE IF EXISTS "${missingVectorDatabase}" WITH (FORCE)`)
    await admin.unsafe(`DROP ROLE IF EXISTS "${recoveryLogin}", "${recoveryRuntime}"`)
    await admin.unsafe(`DROP DATABASE IF EXISTS "${recoveryDatabase}" WITH (FORCE)`)
    await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await admin.unsafe(`DROP ROLE IF EXISTS "${oldRole}"`)
    await admin.unsafe(`DROP ROLE IF EXISTS "${newRole}"`)
    await admin.unsafe(`DROP ROLE IF EXISTS "${ddlRole}"`)
    await admin.end({ timeout: 1 })
  }
}, 90_000)
