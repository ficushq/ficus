import '../test-utils/require-test-db'
import { expect, test } from 'bun:test'
import type { MigrationMeta } from 'drizzle-orm/migrator'
import { applyMigrations } from './migrator'
import { createPostgresConnection, getDirectConnectionString } from './connection'

const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 18)
const database = `schema_contract_${suffix}`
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

const sql = [
  'ALTER TABLE "work_streams" DROP COLUMN "assignee_agent_id"',
  'ALTER TABLE "work_stream_continuations" DROP COLUMN "assignee_agent_id"',
]
const contract = (statements = sql): MigrationMeta => ({
  folderMillis: 1,
  hash: 'contract-fixture',
  bps: true,
  sql: statements,
})

test('the contract rejects an online target and existing old sessions, then survives interruption and excludes old reconnects', async () => {
  const password = crypto.randomUUID()
  const admin = createPostgresConnection(url('postgres'), { max: 1, connect_timeout: 2, onnotice: () => {} })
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
  const fence = {
    schemaContract: {
      runtimeRole: newRole,
      retiredRoles: [oldRole],
      administrativeRoles: [new URL(getDirectConnectionString()).username],
    },
  }
  try {
    await admin.unsafe(`CREATE ROLE "${oldRole}" LOGIN PASSWORD '${password}'`)
    await admin.unsafe(`CREATE ROLE "${newRole}" LOGIN PASSWORD '${password}'`)
    await admin.unsafe(`CREATE ROLE "${ddlRole}" LOGIN PASSWORD '${password}'`)
    await admin.unsafe(`GRANT "${oldRole}" TO "${ddlRole}", "${newRole}"`)
    await admin.unsafe(`CREATE DATABASE "${database}" OWNER "${oldRole}"`)
    const connection = await target.reserve()
    try {
      await old.unsafe(
        'CREATE TABLE work_streams (id uuid, assignee_agent_id uuid); CREATE TABLE work_stream_continuations (id uuid, assignee_agent_id uuid)'
      )
      const columns = () =>
        connection<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM information_schema.columns WHERE column_name = 'assignee_agent_id'`
      expect(
        (await connection`SELECT pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS elevated`)[0]?.elevated
      ).toBe(false)
      await expect(applyMigrations(connection, contract())).rejects.toThrow('requires a verified updater fence')
      await expect(applyMigrations(connection, contract(), fence)).rejects.toThrow('admission is still open')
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
      expect(await connection`SELECT * FROM drizzle.__drizzle_migrations`).toHaveLength(0)
      expect((await admin`SELECT datallowconn FROM pg_database WHERE datname = ${database}`)[0]?.datallowconn).toBe(
        false
      )

      await applyMigrations(connection, contract(), fence)
      expect((await columns())[0]?.count).toBe(0)
      await applyMigrations(connection, contract())
      expect(await connection`SELECT * FROM drizzle.__drizzle_migrations`).toHaveLength(1)
    } finally {
      connection.release()
    }
    await admin.unsafe(`ALTER DATABASE "${database}" ALLOW_CONNECTIONS true`)
    expect((await replacement`SELECT 1 AS ok`)[0]?.ok).toBe(1)
    const rollback = connectOnce(url(database, oldRole, password))
    expect(rollback.exitCode).not.toBe(0)
    expect(rollback.stderr.toString()).toContain('not permitted to log in')
  } finally {
    await old.end({ timeout: 1 })
    await replacement.end({ timeout: 1 })
    await target.end({ timeout: 1 })
    await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await admin.unsafe(`DROP ROLE IF EXISTS "${oldRole}"`)
    await admin.unsafe(`DROP ROLE IF EXISTS "${newRole}"`)
    await admin.unsafe(`DROP ROLE IF EXISTS "${ddlRole}"`)
    await admin.end({ timeout: 1 })
  }
})
