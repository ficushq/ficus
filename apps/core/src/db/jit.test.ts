import '../test-utils/require-test-db'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { createPostgresConnection } from './connection'
import { db } from './index'
import { disableJitForCore } from './jit'

const POOLED = process.env.TEST_POOLED_DATABASE_URL

type Client = ReturnType<typeof createPostgresConnection>

/** The value alone proves nothing where the server's own default is already off, so read its source too. */
type JitSetting = { jit: string; source: string }
const STORED_FOR_ROLE = 'database user'

/** Read the setting on a connection of its own, as the next session Core opens would see it. */
async function jitOfNewSession(url: string): Promise<JitSetting> {
  const client = createPostgresConnection(url, { max: 1, onnotice: () => {} })
  try {
    const [row] = await client<JitSetting[]>`SELECT setting AS jit, source FROM pg_settings WHERE name = 'jit'`
    return { jit: row!.jit, source: row!.source }
  } finally {
    await client.end({ timeout: 5 })
  }
}

test("the test database runs Core's pool without JIT, as an instance does", async () => {
  const [row] = await db.execute<JitSetting>(sql`SELECT setting AS jit, source FROM pg_settings WHERE name = 'jit'`)
  expect(row).toEqual({ jit: 'off', source: STORED_FOR_ROLE })
})

describe("a new database whose owner is Core's own unprivileged role", () => {
  const name = `ficus_jit_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  let admin: Client
  let url: string

  const apply = async (prepare?: string) => {
    const client = createPostgresConnection(url, { max: 1, onnotice: () => {} })
    try {
      const session = await client.reserve()
      try {
        if (prepare) await session.unsafe(prepare)
        await disableJitForCore(session)
      } finally {
        session.release()
      }
    } finally {
      await client.end({ timeout: 5 })
    }
  }

  beforeAll(async () => {
    admin = createPostgresConnection(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} })
    await admin.unsafe(`CREATE ROLE "${name}" LOGIN PASSWORD 'test' NOSUPERUSER NOCREATEROLE NOCREATEDB`)
    await admin.unsafe(`CREATE DATABASE "${name}"`)
    // The default up to Postgres 18; from 19 on it is off, which would hide whether anything was set.
    await admin.unsafe(`ALTER DATABASE "${name}" SET jit = on`)
    const target = new URL(process.env.DATABASE_URL!)
    target.username = name
    target.password = 'test'
    target.pathname = `/${name}`
    url = target.toString()
  })

  afterAll(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    await admin.unsafe(`DROP ROLE IF EXISTS "${name}"`)
    await admin.end({ timeout: 5 })
  })

  test('startup goes on when the database refuses the change', async () => {
    await apply('SET default_transaction_read_only = on')
    expect(await jitOfNewSession(url)).toEqual({ jit: 'on', source: 'database' })
  })

  test('sessions opened afterwards run without JIT, without rights over the database', async () => {
    expect(await jitOfNewSession(url)).toEqual({ jit: 'on', source: 'database' })
    await apply()
    expect(await jitOfNewSession(url)).toEqual({ jit: 'off', source: STORED_FOR_ROLE })
    await apply()
    expect(await jitOfNewSession(url)).toEqual({ jit: 'off', source: STORED_FOR_ROLE })
  })

  test("an operator's own choice for this role and database is kept", async () => {
    await admin.unsafe(`ALTER ROLE "${name}" IN DATABASE "${name}" SET jit = on`)
    await apply()
    expect(await jitOfNewSession(url)).toEqual({ jit: 'on', source: STORED_FOR_ROLE })
  })
})

test.skipIf(!POOLED)('sessions a transaction pooler opens run without JIT', async () => {
  const direct = createPostgresConnection(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} })
  const pooled = createPostgresConnection(POOLED!, { max: 1, onnotice: () => {} })
  try {
    // The pooler may still hold a session from before the setting was stored: close its idle ones.
    const [pooler] = await pooled<{ address: string }[]>`
      SELECT client_addr::text AS address FROM pg_stat_activity WHERE pid = pg_backend_pid()`
    const before = await direct<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity WHERE client_addr = ${pooler!.address}::inet AND pid <> pg_backend_pid()`
    const pids = before.map((row) => row.pid)
    await direct`SELECT pg_terminate_backend(pid, 5000) FROM unnest(${pids}::int[]) AS pid`

    const [session] = await pooled<(JitSetting & { pid: number })[]>`
      SELECT pg_backend_pid() AS pid, setting AS jit, source FROM pg_settings WHERE name = 'jit'`
    expect(pids).not.toContain(session!.pid)
    expect(session).toMatchObject({ jit: 'off', source: STORED_FOR_ROLE })
  } finally {
    await pooled.end({ timeout: 5 })
    await direct.end({ timeout: 5 })
  }
})
