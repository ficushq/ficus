import {
  applyDedicatedSessionSettings,
  createPostgresConnection,
  getDirectConnectionString,
  tryAcquireDedicatedConnectionSlot,
} from './connection'

type ReservedSession = Awaited<ReturnType<ReturnType<typeof createPostgresConnection>['reserve']>>

/**
 * One direct PostgreSQL session that holds the advisory locks of every long
 * operation of this process.
 *
 * Box setup holds its lock for minutes. With a session of its own per setup,
 * two slow boxes held both dedicated permits of the process and every other
 * setup, memory write or authorization waited for them. A session can hold any
 * number of advisory locks, so they share one: the process uses one permit for
 * all of them, however many boxes are slow.
 *
 * The lock keeps its meaning. PostgreSQL drops it when the session ends, other
 * processes see it in pg_locks, and it never expires while its owner works. When
 * the session is lost, every operation on it loses ownership, which each one
 * checks with {@link AdvisoryLease.assertOwned} before it publishes anything.
 */
class AdvisorySession {
  /** Keys locked, or being locked, by this process. Session advisory locks are
   * reentrant, so PostgreSQL alone would grant the same key twice. */
  private readonly held = new Set<string>()
  users = 0
  lost = false
  readonly ready: Promise<void>
  private readonly connection: ReturnType<typeof createPostgresConnection>
  private session!: ReservedSession

  constructor(private readonly releasePermit: () => void) {
    this.connection = createPostgresConnection(getDirectConnectionString(), {
      max: 1,
      idle_timeout: 0,
      max_lifetime: 0,
      connect_timeout: 10,
      // A reserved session does not keep its advisory locks across a socket
      // loss. Do not send unlock/release through postgres.js's stale reserved
      // handle (which can write to a null socket), or publish late success.
      onclose: () => {
        this.lost = true
        retire(this)
        // Its operations may run on for minutes, but the connection is gone.
        this.releasePermit()
      },
    })
    this.ready = this.open()
    // Every borrower awaits `ready` itself; this only keeps a failure that
    // arrives before the first of them from being reported as unhandled.
    this.ready.catch(() => {})
  }

  private async open(): Promise<void> {
    this.session = await this.connection.reserve()
    await applyDedicatedSessionSettings(this.session, 'session')
  }

  async tryLock(key: string): Promise<boolean> {
    if (this.lost || this.held.has(key)) {
      // Refused without a query. Let other work run all the same, so that a
      // caller that polls cannot keep the owner from finishing.
      await Bun.sleep(0)
      return false
    }
    this.held.add(key)
    try {
      const [lock] = await this.session<
        { acquired: boolean }[]
      >`select pg_try_advisory_lock(hashtextextended(${key}, 0)) as acquired`
      if (lock?.acquired) return true
      this.held.delete(key)
      return false
    } catch (error) {
      // A session that ended while it was asked granted nothing.
      if (this.lost) return false
      await this.unlock(key)
      throw error
    }
  }

  async unlock(key: string): Promise<void> {
    if (this.lost) return
    try {
      await this.session`select pg_advisory_unlock(hashtextextended(${key}, 0))`
      this.held.delete(key)
    } catch (error) {
      // The lock may still be held. Nothing new joins this session, so it ends
      // with its current operations and PostgreSQL drops the lock then.
      retire(this)
      if (!this.lost) throw error
    }
  }

  async close(): Promise<void> {
    try {
      if (!this.lost) this.session?.release()
      await this.connection.end({ timeout: 5 })
    } finally {
      this.releasePermit()
    }
  }
}

let shared: AdvisorySession | null = null
let closing: Promise<void> | null = null

function retire(session: AdvisorySession): void {
  if (shared === session) shared = null
}

/** Join the process's session, opening it when nobody uses one. Null when both
 * dedicated permits are taken by other work: the caller polls, and never queues. */
async function join(): Promise<AdvisorySession | null> {
  while (!shared && closing) await closing
  let session = shared
  if (!session) {
    const releasePermit = tryAcquireDedicatedConnectionSlot()
    if (!releasePermit) return null
    session = shared = new AdvisorySession(releasePermit)
  }
  session.users++
  try {
    await session.ready
    return session
  } catch (error) {
    retire(session)
    await leave(session)
    throw error
  }
}

async function leave(session: AdvisorySession): Promise<void> {
  if (--session.users > 0) return
  retire(session)
  const closed: Promise<void> = session.close().finally(() => {
    if (closing === closed) closing = null
  })
  closing = closed
  await closed
}

export interface AdvisoryLease {
  /** Throws once the session is gone: another process may own the lock by now. */
  assertOwned(): void
  /** Take a second lock on the same session, without waiting. False when it is held. */
  tryLock(key: string): Promise<boolean>
  unlock(key: string): Promise<void>
}

export type AdvisoryLeaseResult<T> = { acquired: false } | { acquired: true; value: T }

/**
 * Run `operation` under the session advisory lock `key`, without waiting for it.
 * `acquired: false` means that another owner in any process has the lock, or that
 * no dedicated permit is free. The lock is released only after `operation` settles.
 */
export async function tryWithAdvisoryLease<T>(
  key: string,
  operation: (lease: AdvisoryLease) => Promise<T>
): Promise<AdvisoryLeaseResult<T>> {
  const session = await join()
  if (!session) return { acquired: false }
  try {
    if (!(await session.tryLock(key))) return { acquired: false }
    try {
      const value = await operation({
        assertOwned: () => {
          if (session.lost) throw new Error(`Advisory lease ownership lost for ${key}`)
        },
        tryLock: (other) => session.tryLock(other),
        unlock: (other) => session.unlock(other),
      })
      return { acquired: true, value }
    } finally {
      await session.unlock(key)
    }
  } finally {
    await leave(session)
  }
}
