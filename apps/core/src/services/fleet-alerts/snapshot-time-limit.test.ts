import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { db } from '../../db'
import { createPostgresConnection } from '../../db/connection'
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

test('all reads of a snapshot share one limit', async () => {
  const limit = new SnapshotTimeLimit(400)
  await limit.read(sql`SELECT pg_sleep(0.25)`)
  await expect(limit.read(sql`SELECT pg_sleep(0.25)`)).rejects.toBeInstanceOf(SnapshotTimeLimitError)
})

test('another database error stays what it is', async () => {
  const error = await new SnapshotTimeLimit().read(sql`SELECT 1 / 0`).catch((caught) => caught)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(SnapshotTimeLimitError)
})
