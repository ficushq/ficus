import { expect, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { createPostgresConnection } from '../../db/connection'
import { agents, inbox, squads } from '../../db/schema'
import { withOnePoolConnection } from '../../test-utils/one-pool-connection'
import { getSquadDemandSnapshots } from './demand'
import { SnapshotTimeLimit, SnapshotTimeLimitError } from './snapshot-time-limit'

const setting = async () => (await db.execute(sql`SELECT current_setting('statement_timeout') AS value`))[0]!.value

test('Postgres ends a snapshot at its limit, and the only free connection is usable again', async () => {
  const blocker = createPostgresConnection(process.env.DATABASE_URL!, { max: 1 })
  try {
    await withOnePoolConnection(async () => {
      const before = await setting()
      await blocker.begin(async (tx) => {
        await tx`LOCK TABLE schedules IN ACCESS EXCLUSIVE MODE`
        const snapshot = getSquadDemandSnapshots({ now: new Date(), timeLimitMs: 300 })
        expect(await snapshot.catch((error) => error)).toBeInstanceOf(SnapshotTimeLimitError)
        // The lock is still held: the statement was ended, not merely left behind.
        expect(await setting()).toBe(before)
      })
      expect(await getSquadDemandSnapshots({ now: new Date() })).toBeInstanceOf(Map)
    })
  } finally {
    await blocker.end()
  }
})

test('a blocked delivery check ends at the limit too, and the only free connection is usable again', async () => {
  const [squad] = await db.insert(squads).values({ name: 'snapshot time limit', purpose: 'test' }).returning()
  const [agent] = await db
    .insert(agents)
    .values({ agentTypeId: 'engineer', squadId: squad!.id, status: 'idle' })
    .returning()
  const blocker = createPostgresConnection(process.env.DATABASE_URL!, { max: 1 })
  try {
    // Only the delivery check of this message reads its delivery, so the other reads are not blocked.
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: agent!.id,
      senderType: 'system',
      content: 'event',
      metadata: { source: 'integration-output', integrationDeliveryId: crypto.randomUUID(), wakeEligible: true },
    })
    await withOnePoolConnection(async () => {
      const before = await setting()
      await blocker.begin(async (tx) => {
        await tx`LOCK TABLE integration_output_deliveries IN ACCESS EXCLUSIVE MODE`
        const snapshot = getSquadDemandSnapshots({ now: new Date(), timeLimitMs: 1_500 })
        expect(await snapshot.catch((error) => error)).toBeInstanceOf(SnapshotTimeLimitError)
        expect(await setting()).toBe(before)
        const waiting = await db.execute(sql`SELECT 1 FROM pg_locks
          WHERE relation = 'integration_output_deliveries'::regclass AND NOT granted`)
        expect(waiting).toHaveLength(0)
      })
      expect((await getSquadDemandSnapshots({ now: new Date() })).get(squad!.id)?.count).toBe(0)
    })
  } finally {
    await blocker.end()
    await db.delete(inbox).where(eq(inbox.recipientId, agent!.id))
    await db.delete(agents).where(eq(agents.id, agent!.id))
    await db.delete(squads).where(eq(squads.id, squad!.id))
  }
})

test('all reads of a snapshot share one limit', async () => {
  const limit = new SnapshotTimeLimit(400)
  await limit.read(sql`SELECT pg_sleep(0.25)`)
  await expect(limit.read(sql`SELECT pg_sleep(0.25)`)).rejects.toBeInstanceOf(SnapshotTimeLimitError)
})

test('so do the statements of one transaction, whichever way they are built', async () => {
  const timeouts: number[] = []
  const limit = new SnapshotTimeLimit(5_000)
  await limit.reads(async (store) => {
    const timeout = sql<string>`(SELECT setting FROM pg_settings WHERE name = 'statement_timeout')`
    timeouts.push(Number((await store.execute<{ value: string }>(sql`SELECT ${timeout} AS value`))[0]!.value))
    await store.execute(sql`SELECT pg_sleep(0.05)`)
    timeouts.push(Number((await store.select({ value: timeout }).from(sql`(SELECT 1) AS one`))[0]!.value))
  })
  expect(timeouts[0]).toBeLessThanOrEqual(5_000)
  expect(timeouts[1]).toBeLessThanOrEqual(timeouts[0]! - 50)
  expect(timeouts[1]).toBeGreaterThan(0)
})

test('an answer given in spite of an ended read is not used', async () => {
  const answered = new SnapshotTimeLimit(200).reads((store) =>
    store.execute(sql`SELECT pg_sleep(5)`).then(
      () => 'read',
      () => 'not current'
    )
  )
  expect(await answered.catch((error) => error)).toBeInstanceOf(SnapshotTimeLimitError)
})

test('a read gives up at the limit while it still waits for a connection', async () => {
  await withOnePoolConnection(async () => {
    const release = Promise.withResolvers<void>()
    const taken = Promise.withResolvers<void>()
    const last = db.transaction(async () => {
      taken.resolve()
      await release.promise
    })
    await taken.promise
    let ran = false
    const read = new SnapshotTimeLimit(200).reads(async () => {
      ran = true
    })
    try {
      expect(await read.catch((error) => error)).toBeInstanceOf(SnapshotTimeLimitError)
    } finally {
      release.resolve()
      await last
    }
    // Its turn for the connection comes now. It does nothing with it and hands it back.
    expect(await setting()).toBeDefined()
    expect(ran).toBe(false)
  })
})

test('another database error stays what it is', async () => {
  const error = await new SnapshotTimeLimit().read(sql`SELECT 1 / 0`).catch((caught) => caught)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(SnapshotTimeLimitError)
})
