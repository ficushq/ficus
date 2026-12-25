import type { SQL } from 'drizzle-orm'
import { db, type DbTx } from '../../db'
import { getPostgresError } from '../../db/errors'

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
    return this.reads((store) => store.execute<T>(query))
  }

  /** Run `work` in one transaction. Every statement it sends through `store` gets only the time still left. */
  async reads<T>(work: (store: DbTx) => Promise<T>): Promise<T> {
    // Nothing is held while waiting for a connection, so the caller alone can give up on that.
    const noConnection = Promise.withResolvers<never>()
    const timer = setTimeout(() => noConnection.reject(new SnapshotTimeLimitError(this.limitMs)), this.check())
    const transaction = db.transaction(async (tx) => {
      clearTimeout(timer)
      this.check()
      this.limitStatements(tx)
      const result = await work(tx)
      // `work` may have caught the error of an ended statement and answered anyway.
      this.check()
      return result
    })
    try {
      return await Promise.race([transaction, noConnection.promise])
    } catch (error) {
      if (getPostgresError(error)?.code !== QUERY_CANCELED) throw error
      throw new SnapshotTimeLimitError(this.limitMs, { cause: error })
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Postgres counts `statement_timeout` for each statement alone, so it is set again before each one.
   * Both are sent at once, in this order, and without a parameter, which would cost another round trip.
   * The session belongs to this transaction only, and the setting ends with it, also behind a
   * transaction pooler.
   */
  private limitStatements(tx: DbTx): void {
    const session = tx._.session
    const prepareQuery = session.prepareQuery.bind(session)
    session.prepareQuery = (...args) => {
      const statement = prepareQuery(...args)
      const execute = statement.execute.bind(statement)
      statement.execute = async (...values) => {
        const timeout = { sql: `SET LOCAL statement_timeout = ${this.check()}`, params: [] }
        const [, result] = await Promise.all([
          prepareQuery(timeout, undefined, undefined, false).execute(),
          execute(...values),
        ])
        return result
      }
      return statement
    }
  }
}
