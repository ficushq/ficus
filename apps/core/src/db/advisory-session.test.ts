import '../test-utils/require-test-db'
import { describe, expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { db } from './index'
import { tryAcquireDedicatedConnectionSlot } from './connection'
import { tryWithAdvisoryLease } from './advisory-session'

const newKey = () => `advisory-session-test:${crypto.randomUUID()}`

/** The backends that hold `key`, as every other process sees them. */
async function holders(key: string): Promise<number[]> {
  const rows = (await db.execute(sql`
    SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND classid = ((hashtextextended(${key}, 0) >> 32) & 4294967295)::oid
      AND objid = (hashtextextended(${key}, 0) & 4294967295)::oid`)) as unknown as { pid: number }[]
  return rows.map((row) => row.pid)
}

describe('the shared advisory session', () => {
  test('one backend holds every lock, and each is released with its own operation', async () => {
    const [a, b] = [newKey(), newKey()]
    const releaseB = Promise.withResolvers<void>()
    const enteredB = Promise.withResolvers<void>()
    let second: Promise<unknown> | undefined
    try {
      await tryWithAdvisoryLease(a, async () => {
        second = tryWithAdvisoryLease(b, async () => {
          enteredB.resolve()
          await releaseB.promise
        })
        await enteredB.promise
        expect(await holders(a)).toHaveLength(1)
        expect(await holders(b)).toEqual(await holders(a))
      })
      expect(await holders(a)).toEqual([])
      expect(await holders(b)).toHaveLength(1)
    } finally {
      releaseB.resolve()
      await second
    }
    expect(await holders(b)).toEqual([])
  })

  test('the same key is refused within the process, where PostgreSQL would grant it again', async () => {
    const key = newKey()
    const outer = await tryWithAdvisoryLease(key, async (lease) => {
      expect(await tryWithAdvisoryLease(key, async () => 'entered')).toEqual({ acquired: false })
      expect(await lease.tryLock(key)).toBe(false)
      // The refusal must not have released the owner's lock.
      expect(await holders(key)).toHaveLength(1)
      return 'done'
    })
    expect(outer).toEqual({ acquired: true, value: 'done' })
    expect(await tryWithAdvisoryLease(key, async () => 'next')).toEqual({ acquired: true, value: 'next' })
  })

  test('losing the session takes ownership from every operation, and the next one starts on a new session', async () => {
    const [a, b] = [newKey(), newKey()]
    const lost: string[] = []
    const result = await tryWithAdvisoryLease(a, (leaseA) =>
      tryWithAdvisoryLease(b, async (leaseB) => {
        await db.execute(sql`SELECT pg_terminate_backend(${(await holders(a))[0]!})`)
        const deadline = Date.now() + 4_000
        for (const [name, lease] of Object.entries({ a: leaseA, b: leaseB })) {
          while (!lost.includes(name) && Date.now() < deadline) {
            try {
              lease.assertOwned()
              await Bun.sleep(5)
            } catch {
              lost.push(name)
            }
          }
        }
        // Both old operations still run, and neither keeps a permit.
        const permits = [tryAcquireDedicatedConnectionSlot(), tryAcquireDedicatedConnectionSlot()]
        expect(permits.every(Boolean)).toBe(true)
        permits.forEach((permit) => permit?.())
        return tryWithAdvisoryLease(a, async () => 'successor')
      })
    )
    expect(lost).toEqual(['a', 'b'])
    expect(result).toEqual({
      acquired: true,
      value: { acquired: true, value: { acquired: true, value: 'successor' } },
    })
  })

  test('a taken pair of permits refuses without waiting, and leaves nothing behind', async () => {
    const permits = [tryAcquireDedicatedConnectionSlot(), tryAcquireDedicatedConnectionSlot()]
    try {
      expect(await tryWithAdvisoryLease(newKey(), async () => 'entered')).toEqual({ acquired: false })
    } finally {
      permits.forEach((permit) => permit?.())
    }
    expect(await tryWithAdvisoryLease(newKey(), async () => 'entered')).toEqual({ acquired: true, value: 'entered' })
  })
})
