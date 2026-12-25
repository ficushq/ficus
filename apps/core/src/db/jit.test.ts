import '../test-utils/require-test-db'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { createPostgresConnection } from './connection'
import { db } from './index'
import { disableJitForCore } from './jit'

const POOLED = process.env.TEST_POOLED_DATABASE_URL

type Client = ReturnType<typeof createPostgresConnection>

/** Read the setting on a connection of its own, as the next session Core opens would see it. */
async function jitOfNewSession(url: string): Promise<string> {
  const client = createPostgresConnection(url, { max: 1, onnotice: () => {} })
  try {
    const [row] = await client<{ jit: string }[]>`SELECT current_setting('jit') AS jit`
    return row!.jit
  } finally {
    await client.end({ timeout: 5 })
  }
}

test("the test database runs Core's pool without JIT, as an instance does", async () => {
  const [row] = await db.execute<{ jit: string; stored: string }>(
    sql`SELECT setting AS jit, source AS stored FROM pg_settings WHERE name = 'jit'`
  )
  expect(row).toEqual({ jit: 'off', stored: 'database user' })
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
    expect(await jitOfNewSession(url)).toBe('on')
  })

  test('sessions opened afterwards run without JIT, without rights over the database', async () => {
    expect(await jitOfNewSession(url)).toBe('on')
    await apply()
    expect(await jitOfNewSession(url)).toBe('off')
    await apply()
    expect(await jitOfNewSession(url)).toBe('off')
  })

  test("an operator's own choice for this role and database is kept", async () => {
    await admin.unsafe(`ALTER ROLE "${name}" IN DATABASE "${name}" SET jit = on`)
    await apply()
    expect(await jitOfNewSession(url)).toBe('on')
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

    const [session] = await pooled<{ pid: number; jit: string }[]>`
      SELECT pg_backend_pid() AS pid, current_setting('jit') AS jit`
    expect(pids).not.toContain(session!.pid)
    expect(session!.jit).toBe('off')
  } finally {
    await pooled.end({ timeout: 5 })
    await direct.end({ timeout: 5 })
  }
})
