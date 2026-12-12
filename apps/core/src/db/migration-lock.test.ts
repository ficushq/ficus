import '../test-utils/require-test-db'
import { expect, test } from 'bun:test'
import { createPostgresConnection, getDirectConnectionString } from './connection'
import { withMigrationLock } from './migration-lock'

const makeClient = () => createPostgresConnection(getDirectConnectionString(), { max: 1, onnotice: () => {} })

test('a second migrator does not hold a virtual transaction while the owner builds a concurrent index', async () => {
  const owner = makeClient(),
    contender = makeClient(),
    observer = makeClient()
  const table = `lock_race_${crypto.randomUUID().replaceAll('-', '')}`
  const first = await owner.reserve(),
    second = await contender.reserve()
  let other: Promise<string> | undefined
  try {
    await observer.unsafe(`CREATE TABLE "${table}" (item int)`)
    const [pid] = await second<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
    const order: string[] = []
    await withMigrationLock(first, async () => {
      order.push('index started')
      other = withMigrationLock(second, async () => {
        order.push('second migrator entered')
        return 'ran'
      })
      void other.catch(() => {})
      const deadline = performance.now() + 2_000
      let attempted = false
      while (performance.now() < deadline) {
        const [row] = await observer<{ attempted: boolean; waiting: boolean }[]>`
          SELECT query LIKE '%pg_%advisory_lock%' AS attempted,
            COALESCE(wait_event_type = 'Lock' AND wait_event = 'advisory', false) AS waiting
          FROM pg_stat_activity WHERE pid = ${pid!.pid}`
        if (row?.attempted) {
          attempted = true
          expect(row.waiting).toBe(false)
          break
        }
        await Bun.sleep(10)
      }
      expect(attempted).toBe(true)
      await first.unsafe(`CREATE INDEX CONCURRENTLY "${table}_idx" ON "${table}" (item)`)
      order.push('index finished')
    })
    expect(await other).toBe('ran')
    expect(order).toEqual(['index started', 'index finished', 'second migrator entered'])
  } finally {
    await other?.catch(() => {})
    first.release()
    second.release()
    await observer.unsafe(`DROP TABLE IF EXISTS "${table}"`)
    await Promise.all([owner.end({ timeout: 1 }), contender.end({ timeout: 1 }), observer.end({ timeout: 1 })])
  }
})

test('contention is bounded and a failed migration releases the same session lock', async () => {
  const owner = makeClient(),
    contender = makeClient()
  const first = await owner.reserve(),
    second = await contender.reserve()
  try {
    const failure = new Error('fixture migration error')
    await expect(
      withMigrationLock(first, async () => {
        let entered = false
        await expect(
          withMigrationLock(
            second,
            async () => {
              entered = true
            },
            { timeoutMs: 35 }
          )
        ).rejects.toThrow('Timed out waiting for the database migration lock')
        expect(entered).toBe(false)
        throw failure
      })
    ).rejects.toBe(failure)
    expect(await withMigrationLock(second, async () => 'released')).toBe('released')
  } finally {
    first.release()
    second.release()
    await Promise.all([owner.end({ timeout: 1 }), contender.end({ timeout: 1 })])
  }
})
