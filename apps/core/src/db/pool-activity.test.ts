import { describe, expect, test } from 'bun:test'
import * as net from 'node:net'
import { eq, sql } from 'drizzle-orm'
import { db, withDedicatedDbTransaction } from './index'
import { createPostgresConnection, createResilientClient, getConnectionString } from './connection'
import {
  logNestedPoolUse,
  type NestedPoolUse,
  NestedPoolUseError,
  PoolActivity,
  queryLabel,
  withPoolActivity,
} from './pool-activity'
import { drizzle } from 'drizzle-orm/postgres-js'
import { roles } from './schema'

/** A pool of its own whose violations are collected instead of refused. */
async function withRecordedPool(
  work: (pool: {
    db: ReturnType<typeof drizzle>
    activity: PoolActivity
    uses: NestedPoolUse[]
    clock: { now: number }
  }) => Promise<void>,
  max = 2
) {
  const uses: NestedPoolUse[] = []
  const clock = { now: 0 }
  const activity = new PoolActivity({ now: () => clock.now, onNestedUse: (use) => uses.push(use) })
  const client = createPostgresConnection(getConnectionString(), { max, onnotice: () => {} })
  try {
    await work({ db: drizzle(withPoolActivity(client, activity)), activity, uses, clock })
  } finally {
    await client.end({ timeout: 0 })
  }
}

describe('query labels', () => {
  test('name the statement and its table or function, never a value', () => {
    expect(queryLabel('select "id" from "work_streams" where "id" = $1')).toBe('select work_streams')
    expect(queryLabel('insert into "public"."messages" ("content") values ($1)')).toBe('insert messages')
    expect(queryLabel('SELECT pg_advisory_xact_lock(438, 5)')).toBe('select pg_advisory_xact_lock')
    expect(queryLabel("select set_config('from secret', 'x', true)")).toBe('select set_config')
    expect(queryLabel("update agents set name = 'it''s from bob'")).toBe('update agents')
    expect(queryLabel("select 'copied from alice'")).toBe('select')
    expect(queryLabel('with x as (select 1 from squads) select * from x')).toBe('with squads')
  })
})

describe('a second connection inside a transaction', () => {
  test('is reported for a query, a nested transaction and work after an await, naming both sides', async () => {
    await withRecordedPool(async ({ db: pool, uses }) => {
      async function holdsATransaction() {
        await pool.transaction(async (tx) => {
          await tx.execute(sql`select 1`)
          await pool.select().from(roles).limit(1)
          await pool.transaction(async (inner) => inner.execute(sql`select 1`))
        })
      }
      await holdsATransaction()
      expect(uses.map((use) => use.wanted.split(' (')[0])).toEqual([
        'select roles',
        expect.stringMatching(/^transaction /),
      ])
      expect(uses[0]!.transaction).toContain('holdsATransaction')
      expect(uses[0]!.transaction).toContain('db/pool-activity.test.ts:')
    })
  })

  test('is not reported for the transaction itself, a savepoint, or work outside it', async () => {
    await withRecordedPool(async ({ db: pool, uses }) => {
      let after: Promise<unknown> | undefined
      const opened = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      const committed = Promise.withResolvers<void>()
      const transaction = pool.transaction(async (tx) => {
        await tx.transaction(async (savepoint) => savepoint.execute(sql`select 1`))
        // Started inside, but it only needs the pool once the transaction is over.
        after = committed.promise.then(() => pool.execute(sql`select 1`))
        opened.resolve()
        await gate.promise
      })
      await opened.promise
      await pool.execute(sql`select 1`)
      gate.resolve()
      await transaction
      committed.resolve()
      await after
      expect(uses).toEqual([])
    })
  })

  test('still runs outside tests, even when logging it fails', async () => {
    const lines: string[] = []
    const client = createPostgresConnection(getConnectionString(), { max: 2, onnotice: () => {} })
    try {
      for (const warn of [
        (line: string) => void lines.push(line),
        () => {
          throw new Error('log failed')
        },
      ]) {
        const pool = drizzle(withPoolActivity(client, new PoolActivity({ onNestedUse: logNestedPoolUse(warn) })))
        const rows = await pool.transaction(async () => pool.execute<{ one: number }>(sql`select 1 as one`))
        expect(rows[0]!.one).toBe(1)
      }
      expect(lines).toHaveLength(1)
    } finally {
      await client.end({ timeout: 0 })
    }
  })

  test('observing a query does not start it', async () => {
    await withRecordedPool(async ({ activity }) => {
      let ran = false
      class LazyQuery extends Promise<unknown> {
        override then(...args: Parameters<Promise<unknown>['then']>) {
          ran = true
          return super.then(...args) as never
        }
      }
      const client = { unsafe: () => new LazyQuery(() => {}) } as never
      ;(withPoolActivity(client, activity) as unknown as { unsafe(text: string): unknown }).unsafe('select 1')
      expect(ran).toBe(false)
    })
  })

  test('is logged once per place outside tests', () => {
    const lines: string[] = []
    const report = logNestedPoolUse((line) => lines.push(line))
    const use = { wanted: 'select roles', transaction: 'assignRole (routes/auth.ts:146)' }
    report(use)
    report(use)
    report({ ...use, wanted: 'select users' })
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('select roles')
    expect(lines[0]).toContain('assignRole (routes/auth.ts:146)')
  })
})

describe('what the pool is doing', () => {
  test('lists each connection with its age and state, and counts who waits', async () => {
    await withRecordedPool(async ({ db: pool, activity, clock }) => {
      const gate = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      async function idleHolder() {
        await pool.transaction(async (tx) => {
          await tx.execute(sql`select ${'a private value'}::text`)
          held.resolve()
          await gate.promise
          await pool.select().from(roles).where(eq(roles.slug, 'a private value'))
        })
      }
      const holders = [idleHolder(), idleHolder()]
      await held.promise
      // Both transactions must have finished their first statement.
      while (activity.describe().match(/no statement running/g)?.length !== 2) await Bun.sleep(1)
      clock.now = 5_000
      const waiting = [pool.select().from(roles), pool.select().from(roles)].map((query) => query.execute())
      clock.now = 12_000
      const report = activity.describe()
      expect(report).toContain('2 on a connection (2 in a transaction), 2 waiting for one; last answer 12.0s ago')
      expect(report).toMatch(
        /transaction .*idleHolder.*, age 12\.0s, in a transaction, no statement running for 12\.0s/
      )
      expect(report).toContain('waiting: 2 × select roles, longest 7.0s')
      expect(report).not.toContain('private value')
      expect(activity.hasSilentConnection(12_000)).toBe(true)
      expect(activity.hasSilentConnection(12_001)).toBe(false)

      gate.resolve()
      // Each transaction now waits for the connection the other one holds.
      while (!activity.describe().includes('from inside the open transaction')) await Bun.sleep(1)
      const deadlocked = activity.describe()
      expect(deadlocked).toMatch(/waiting: \d × select roles, from inside the open transaction .*idleHolder/)
      expect(activity.silentForMs()).toBe(12_000)
      void Promise.allSettled([...holders, ...waiting])
    })
  })

  test('an answer or a server error counts as one, a lost connection does not', async () => {
    await withRecordedPool(async ({ db: pool, activity, clock }) => {
      await pool.execute(sql`select 1`)
      clock.now = 1_000
      await pool.execute(sql`select 1 / 0`).catch(() => undefined)
      expect(activity.silentForMs()).toBe(0)
      clock.now = 2_000
      await pool.execute(sql`select pg_terminate_backend(pg_backend_pid())`).catch(() => undefined)
      expect(activity.silentForMs()).toBe(1_000)
      expect(activity.describe()).toStartWith('0 on a connection (0 in a transaction), 0 waiting')
    })
  })

  test('a failed transaction nobody awaits is still an unhandled rejection', async () => {
    const activity = new PoolActivity()
    const failing = { begin: () => Promise.reject(new Error('lost')) } as unknown as Parameters<
      typeof withPoolActivity
    >[0]
    const transaction = withPoolActivity(failing, activity).begin(async () => undefined)
    await expect(transaction).rejects.toThrow('lost')
  })
})

describe('replacing a full pool that has a silent connection', () => {
  test('serves new work at once, and lets running and waiting work of the old pool finish', async () => {
    const activity = new PoolActivity()
    const client = createResilientClient({
      build: () => createPostgresConnection(getConnectionString(), { max: 2, onnotice: () => {} }),
      activity,
      intervalMs: 100,
      probeTimeoutMs: 120,
      failuresBeforeSwap: 2,
      scheduleInterval: () => ({}),
      clearScheduledInterval: () => {},
    })
    const probe = () => (client as unknown as { __probeOnce(): Promise<void> }).__probeOnce()
    const pool = drizzle(withPoolActivity(client, activity))
    const gate = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    try {
      // One connection says nothing, the other one keeps answering.
      const silent = pool.transaction(async (tx) => {
        await tx.execute(sql`select 1`)
        held.resolve()
        await gate.promise
        return tx.execute<{ one: number }>(sql`select 1 as one`)
      })
      let working = true
      const busy = pool.transaction(async (tx) => {
        while (working) await tx.execute(sql`select pg_sleep(0.005)`)
        return 'finished'
      })
      await held.promise
      const waiting = pool.execute<{ two: number }>(sql`select 2 as two`)
      while (!activity.hasSilentConnection(200)) await Bun.sleep(10)
      expect(activity.silentForMs()).toBeLessThan(100)
      await probe()
      await probe()

      // Both old connections are still taken, so only a new pool can answer this.
      const fresh = await pool.execute<{ three: number }>(sql`select 3 as three`)
      expect(fresh[0]!.three).toBe(3)
      expect(activity.describe()).toContain('(previous pool)')
      working = false
      gate.resolve()
      expect(await busy).toBe('finished')
      expect((await silent)[0]!.one).toBe(1)
      expect((await waiting)[0]!.two).toBe(2)
    } finally {
      gate.resolve()
      await client.end({ timeout: 0 })
    }
  })
})

// Callers that take turns wait without a connection, so a hang of the one in front never fills the
// pool, and the probes never fail. The watchdog has to look at the queue itself.
describe('a transaction that hangs while others wait for their turn', () => {
  /** A pool whose server answers can be withheld: a connection goes silent once it sends `trigger`. */
  async function withHangingPool(
    work: (pool: {
      db: ReturnType<typeof drizzle>
      activity: PoolActivity
      inTurn: (
        run: (tx: Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0]) => Promise<unknown>
      ) => Promise<unknown>
      hangOn: (trigger: string) => void
      /** Run the watchdog's rounds until `done`, as its timer would. */
      watchUntil: (done: () => boolean) => Promise<void>
      builds: () => number
    }) => Promise<void>
  ) {
    const database = new URL(getConnectionString())
    let trigger: string | undefined
    const sockets = new Set<net.Socket>()
    const proxy = net.createServer((client) => {
      const server = net.connect(Number(database.port), database.hostname)
      let silent = false
      client.on('data', (data) => {
        if (trigger && data.includes(trigger)) {
          silent = true
          trigger = undefined
        }
        server.write(data)
      })
      server.on('data', (data) => void (silent || client.write(data)))
      for (const socket of [client, server]) {
        sockets.add(socket)
        const close = () => [client, server].forEach((each) => each.destroy())
        socket.on('close', close).on('error', close)
      }
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const target = new URL(database)
    target.hostname = '127.0.0.1'
    target.port = String((proxy.address() as net.AddressInfo).port)
    let builds = 0
    // What a running instance does with nested use: nothing but a log line.
    const activity = new PoolActivity({ onNestedUse: logNestedPoolUse(() => {}) })
    const client = createResilientClient({
      build: () => {
        builds++
        return createPostgresConnection(target.toString(), { max: 4, onnotice: () => {} })
      },
      activity,
      intervalMs: 100,
      probeTimeoutMs: 1_000,
      failuresBeforeSwap: 3,
      scheduleInterval: () => ({}),
      clearScheduledInterval: () => {},
    })
    const pool = drizzle(withPoolActivity(client, activity))
    try {
      // Connections that are open and answering, as in a running process.
      await Promise.all([1, 2, 3, 4].map(() => pool.transaction(async (tx) => tx.execute(sql`select pg_sleep(0.05)`))))
      await work({
        db: pool,
        activity,
        inTurn: (run) => activity.inTurn('test', () => pool.transaction(run)),
        hangOn: (text) => (trigger = text),
        watchUntil: async (done) => {
          const deadline = Date.now() + 8_000
          while (!done()) {
            if (Date.now() > deadline) throw new Error('the queue never moved on')
            await (client as unknown as { __probeOnce(): Promise<void> }).__probeOnce()
            await Bun.sleep(20)
          }
        },
        builds: () => builds,
      })
    } finally {
      await client.end({ timeout: 0 })
      sockets.forEach((socket) => socket.destroy())
      await new Promise((resolve) => proxy.close(resolve))
    }
  }
  const lock = sql`select pg_advisory_xact_lock(2202, 1)`

  test('is ended alone, reported with its queue, and the callers behind it finish', async () => {
    await withHangingPool(async ({ db: pool, activity, inTurn, hangOn, watchUntil, builds }) => {
      const held = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      const other = pool.transaction(async (tx) => {
        await gate.promise
        await tx.execute(sql`select 1`)
        return 'finished'
      })
      hangOn('hang_here')
      const holder = inTurn(async (tx) => {
        await tx.execute(lock)
        held.resolve()
        await tx.execute(sql`select 1 as hang_here`)
      }).then(
        () => 'finished',
        () => 'failed'
      )
      await held.promise
      let finished = 0
      const waiting = Array.from({ length: 12 }, () => inTurn((tx) => tx.execute(lock)).then(() => finished++))
      expect(activity.describe()).toMatch(
        /test queue: 12 waiting without a connection behind transaction .*db\/pool-activity\.test\.ts:.*longest/
      )
      await watchUntil(() => finished === 12)
      await Promise.all(waiting)
      expect(await holder).toBe('failed')
      // The rest of the pool never noticed.
      gate.resolve()
      expect(await other).toBe('finished')
      expect(builds()).toBe(1)
    })
  }, 15_000)

  test('is ended by a new pool when even its begin got no answer', async () => {
    await withHangingPool(async ({ inTurn, hangOn, watchUntil, builds }) => {
      hangOn('begin')
      const holder = inTurn((tx) => tx.execute(lock)).then(
        () => 'finished',
        () => 'failed'
      )
      let finished = 0
      const waiting = [1, 2, 3].map(() => inTurn((tx) => tx.execute(lock)).then(() => finished++))
      await watchUntil(() => finished === 3)
      await Promise.all(waiting)
      expect(await holder).toBe('failed')
      expect(builds()).toBe(2)
    })
  }, 15_000)

  test('is ended when it waits for its own nested turn', async () => {
    await withHangingPool(async ({ inTurn, watchUntil }) => {
      let nested: Promise<unknown> | undefined
      const outer = inTurn(async (tx) => {
        await tx.execute(lock)
        nested = inTurn((inner) => inner.execute(lock)).then(() => 'finished')
        await nested
      }).then(
        () => 'finished',
        () => 'failed'
      )
      let settled: string | undefined
      void outer.then((outcome) => (settled = outcome))
      await watchUntil(() => settled !== undefined)
      expect(settled).toBe('failed')
      expect(await nested).toBe('finished')
      expect(await inTurn((tx) => tx.execute(lock))).toBeDefined()
    })
  }, 15_000)

  test('does not cost the new pool anything while it still waits for the replaced one', async () => {
    await withHangingPool(async ({ db: pool, activity, inTurn, watchUntil, builds }) => {
      const gate = Promise.withResolvers<void>()
      // A full pool with silent connections and one that keeps answering is replaced gradually.
      const silent = [1, 2, 3].map(() =>
        pool.transaction(async (tx) => {
          await tx.execute(sql`select 1`)
          await gate.promise
        })
      )
      let working = true
      const busy = pool.transaction(async (tx) => {
        while (working) await tx.execute(sql`select pg_sleep(0.005)`)
      })
      while (!activity.describe().startsWith('4 on a connection')) await Bun.sleep(1)
      // The first of these waits for a connection of that pool, the second one for its turn.
      const queued = [1, 2].map(() => inTurn((tx) => tx.execute(lock)).then(() => 'finished'))
      await watchUntil(() => builds() === 2)

      const inFlight = pool.execute(sql`select pg_sleep(0.6)`).then(
        () => 'finished',
        () => 'failed'
      )
      const start = Date.now()
      await watchUntil(() => Date.now() - start > 500)
      expect(activity.stalledTurns(1_000)).toHaveLength(1)
      expect(await inFlight).toBe('finished')
      expect(builds()).toBe(2)

      working = false
      gate.resolve()
      await Promise.all([...silent, busy])
      expect(await Promise.all(queued)).toEqual(['finished', 'finished'])
    })
  }, 20_000)

  test('is left alone when nobody waits, or when it keeps getting answers', async () => {
    await withHangingPool(async ({ activity, inTurn, watchUntil }) => {
      const start = Date.now()
      const alone = inTurn((tx) => tx.execute(sql`select pg_sleep(1.6)`)).then(() => 'finished')
      await watchUntil(() => Date.now() - start > 1_500)
      expect(await alone).toBe('finished')

      const busy = inTurn(async (tx) => {
        for (let index = 0; index < 16; index++) await tx.execute(sql`select pg_sleep(0.1)`)
        return 'finished'
      })
      const behind = inTurn((tx) => tx.execute(lock))
      while (!activity.describe().includes('test queue: 1 waiting')) await Bun.sleep(1)
      let settled = false
      void busy.then(
        () => (settled = true),
        () => (settled = true)
      )
      await watchUntil(() => settled)
      expect(await busy).toBe('finished')
      await behind
    })
  }, 15_000)
})

describe('the test preload', () => {
  test('gives the main pool a check that refuses, and allows pool work under a dedicated transaction', async () => {
    const one = await withDedicatedDbTransaction(async () => db.execute<{ one: number }>(sql`select 1 as one`))
    expect(one[0]!.one).toBe(1)
    const { nestedPoolUseCheck } = await import('./test-readiness')
    expect(nestedPoolUseCheck()).toBeDefined()
    expect(new NestedPoolUseError({ wanted: 'select roles', transaction: 'x' }).message).toContain('second connection')
  })
})
