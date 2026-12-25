import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { db } from '../../../db'
import { getPostgresError } from '../../../db/errors'
import { asAnotherCaller } from '../../../test-utils/another-caller'
import {
  AUTHORITY_ROW_LOCK_TIMEOUT_MS,
  gitHubAuthorityTransaction,
  lockGitHubTrustAuthority,
} from './trust-authority-lock'

// Any lock a statement can wait for behaves like a row lock here.
const busy = sql`select pg_advisory_xact_lock(2210, 1)`

test('a holder that waits too long for a row fails by itself and frees the lock while the row is still taken', async () => {
  // The watchdog ends a holder after 25 s of silence at the earliest (db/connection.ts).
  expect(AUTHORITY_ROW_LOCK_TIMEOUT_MS).toBeLessThan(25_000)
  await db.transaction(async (rival) => {
    await rival.execute(busy)
    await asAnotherCaller(async () => {
      const held = Promise.withResolvers<void>()
      const holder = gitHubAuthorityTransaction(async (tx) => {
        await lockGitHubTrustAuthority(tx)
        const [limit] = await tx.execute<{ ms: number }>(
          sql`select extract(epoch from current_setting('lock_timeout')::interval)::int * 1000 as ms`
        )
        expect(limit!.ms).toBe(AUTHORITY_ROW_LOCK_TIMEOUT_MS)
        // The same limit, without making the test wait for it.
        await tx.execute(sql`select set_config('lock_timeout', '100ms', true)`)
        held.resolve()
        await tx.execute(busy)
      }).catch((error: unknown) => error)
      await held.promise
      await gitHubAuthorityTransaction(lockGitHubTrustAuthority)
      expect(getPostgresError(await holder)?.code).toBe('55P03')
    })
  })
})

test('the limit ends with the transaction', async () => {
  await gitHubAuthorityTransaction(lockGitHubTrustAuthority)
  const settings = await Promise.all(
    Array.from({ length: 4 }, () => db.execute<{ lock_timeout: string }>(sql`show lock_timeout`))
  )
  expect(settings.map(([row]) => row!.lock_timeout)).toEqual(['0', '0', '0', '0'])
})
