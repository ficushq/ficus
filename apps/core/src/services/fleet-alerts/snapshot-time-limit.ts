import type { SQL } from 'drizzle-orm'
import { getPostgresError } from '../../db/errors'
import { executeWithoutJit } from '../../db/without-jit'

/** The snapshot runs every minute and normally takes a fraction of a second. */
export const SNAPSHOT_TIME_LIMIT_MS = 10_000

const QUERY_CANCELED = '57014'

/** The demand snapshot was given up. It says nothing about any squad: neither stalled nor quiet. */
export class SnapshotTimeLimitError extends Error {
  constructor(limitMs: number, options?: ErrorOptions) {
    super(`The squad demand snapshot took longer than ${limitMs} ms`, options)
    this.name = 'SnapshotTimeLimitError'
  }
}

/**
 * One time budget for all reads of a snapshot. Postgres itself ends a statement that uses it up, so its
 * pool connection is free again, instead of only the caller giving up on it.
 */
export class SnapshotTimeLimit {
  private readonly endsAt: number

  constructor(private readonly limitMs = SNAPSHOT_TIME_LIMIT_MS) {
    this.endsAt = performance.now() + limitMs
  }

  /** Whole milliseconds left; throws when there are none (Postgres reads 0 as no limit). */
  check(): number {
    const left = Math.floor(this.endsAt - performance.now())
    if (left < 1) throw new SnapshotTimeLimitError(this.limitMs)
    return left
  }

  async read<T extends Record<string, unknown>>(query: SQL) {
    try {
      return await executeWithoutJit<T>(query, () => this.check())
    } catch (error) {
      if (getPostgresError(error)?.code !== QUERY_CANCELED) throw error
      throw new SnapshotTimeLimitError(this.limitMs, { cause: error })
    }
  }
}
