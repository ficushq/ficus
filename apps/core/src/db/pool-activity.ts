import { AsyncLocalStorage } from 'node:async_hooks'
import type postgres from 'postgres'
import { KeyedSerialQueue } from '../lib/infra/inflight'

/**
 * What the main pool is doing: one record per query and per transaction from the moment a
 * caller asks for a connection until it is answered. It serves three purposes:
 *
 * 1. **No second connection from inside a transaction.** Work started while a pool transaction
 *    is open, in the same async context, must use that transaction. If it asks the pool instead,
 *    it holds one connection while it waits for another, and enough of those at once freeze the
 *    pool (see DEFAULT_POOL_MAX in connection.ts). Tests refuse such a query; everywhere else it
 *    runs and is logged once per place.
 * 2. **Diagnosis.** {@link PoolActivity.describe} says what holds each connection and who waits.
 * 3. **Full or dead.** The liveness watchdog asks when the pool last answered anything.
 *
 * It also runs transactions that must take turns ({@link PoolActivity.inTurn}), because callers that
 * queue outside the pool are invisible to a check that looks at the pool alone.
 *
 * Nothing here keeps or prints parameters or results. A query is named by its first keyword and
 * its first table or function, a transaction by the functions that opened it.
 */

/** The part of a postgres.js query that names its connection, set once it is on one (postgres 4.x, src/pool.js). */
type SentQuery = { readonly connection?: { destroy?(error: Error): void } }

type Outstanding = { text: string; since: number; query: SentQuery }

/** One caller's turn in a queue: where it joined, and the transaction it opened. */
type Turn = { joined: Error; operation?: PoolOperation }

type TurnQueue = { waiting: Set<{ since: number }>; current?: Turn }

/** A transaction that has had no answer while callers queue behind it. */
export type StalledTurn = {
  message: string
  /** False when it was opened on a pool that has been replaced since: the current one has no part in it. */
  onCurrentPool: boolean
  /** Close its connection, which fails it and lets the next caller run. False when it has none that is known. */
  end(): boolean
}

export class PoolOperation {
  readonly startedAt: number
  readonly generation: number
  /** The open transaction this operation was started from: it holds one connection and wants another. */
  readonly inside: PoolOperation | undefined
  /** When a transaction got its connection. */
  acquiredAt: number | undefined
  /** When the server last answered a statement of this transaction. */
  answeredAt: number | undefined
  readonly statements = new Set<Outstanding>()
  /** The connection of the last statement that was answered. */
  connection: SentQuery['connection']

  constructor(
    readonly kind: 'query' | 'transaction',
    readonly text: string | undefined,
    /** Where it was opened. Engines format the stack only when it is read, so this is cheap to keep. */
    readonly opened: Error | undefined,
    /** Whether a plain query has been put on a connection. */
    readonly sent: () => boolean,
    context: { now: number; generation: number; inside: PoolOperation | undefined }
  ) {
    this.startedAt = context.now
    this.generation = context.generation
    this.inside = context.inside
  }

  get onConnection(): boolean {
    return this.kind === 'transaction' ? this.acquiredAt !== undefined : this.sent()
  }

  /** Since when this operation has had no answer. */
  get silentSince(): number {
    return this.answeredAt ?? this.acquiredAt ?? this.startedAt
  }

  get label(): string {
    return this.kind === 'transaction' ? `transaction ${openedBy(this.opened)}` : queryLabel(this.text ?? '')
  }
}

export type NestedPoolUse = { wanted: string; transaction: string }

export interface PoolActivityOptions {
  /** Monotonic clock in milliseconds. */
  now?: () => number
  /** Called when work inside an open transaction asks the pool for a connection. Throw {@link NestedPoolUseError} to refuse it. */
  onNestedUse?: (use: NestedPoolUse) => void
}

/** Longest list of connections or waiting callers one report prints. */
const MAX_LISTED = 12

export class PoolActivity {
  readonly #now: () => number
  readonly #onNestedUse: ((use: NestedPoolUse) => void) | undefined
  readonly #operations = new Set<PoolOperation>()
  readonly #open = new AsyncLocalStorage<{ operation: PoolOperation; open: boolean }>()
  readonly #turns = new KeyedSerialQueue()
  readonly #turnQueues = new Map<string, TurnQueue>()
  readonly #turn = new AsyncLocalStorage<Turn>()
  #generation = 0
  #answeredAt: number

  constructor({ now = () => performance.now(), onNestedUse }: PoolActivityOptions = {}) {
    this.#now = now
    this.#onNestedUse = onNestedUse
    this.#answeredAt = now()
  }

  /** How long the current pool has not answered any statement, query or `begin`. */
  silentForMs(): number {
    return this.#now() - this.#answeredAt
  }

  /** Whether something on a connection of the current pool has had no answer for `ms`. */
  hasSilentConnection(ms: number): boolean {
    const now = this.#now()
    for (const operation of this.#operations) {
      if (operation.generation === this.#generation && operation.onConnection && now - operation.silentSince >= ms)
        return true
    }
    return false
  }

  /** The pool was replaced: answers from the old one say nothing about the new one. */
  poolReplaced(): void {
    this.#generation++
    this.#answeredAt = this.#now()
  }

  /** Refuse or report a request for a connection made while this context's transaction is open. */
  checkNestedUse(wanted: () => string): PoolOperation | undefined {
    const context = this.#open.getStore()
    if (!context?.open) return undefined
    try {
      this.#onNestedUse?.({
        wanted: wanted(),
        transaction: openedBy(context.operation.opened),
      })
    } catch (error) {
      // Only a deliberate refusal may stop the caller; a report that fails must not.
      if (error instanceof NestedPoolUseError) throw error
    }
    return context.operation
  }

  /**
   * Run `work`, which opens one transaction, after every earlier caller of the same queue. The callers
   * wait here without a connection, so the pool can look healthy while the transaction in front hangs:
   * the watchdog asks for {@link stalledTurns} to find that.
   */
  async inTurn<T>(name: string, work: () => Promise<T>): Promise<T> {
    // The transaction ahead may need the connection this caller already holds.
    this.checkNestedUse(() => `a turn in the ${name} queue`)
    const queue = this.#turnQueues.get(name) ?? { waiting: new Set() }
    this.#turnQueues.set(name, queue)
    // Taken here: once the caller has waited, the stack no longer says who it was.
    const joined = new Error('joined the queue')
    const waiting = { since: this.#now() }
    queue.waiting.add(waiting)
    return this.#turns.run(name, async () => {
      queue.waiting.delete(waiting)
      const turn: Turn = { joined }
      queue.current = turn
      try {
        return await this.#turn.run(turn, work)
      } finally {
        queue.current = undefined
        if (!queue.waiting.size) this.#turnQueues.delete(name)
      }
    })
  }

  /** The transactions that have had no answer for `ms` while other callers wait for their turn. */
  stalledTurns(ms: number): StalledTurn[] {
    const now = this.#now()
    return [...this.#turnQueues].flatMap(([name, { waiting, current }]) => {
      const operation = current?.operation
      if (!waiting.size || !operation || !this.#operations.has(operation) || now - operation.silentSince < ms) return []
      return {
        message:
          `${operation.label} has had no answer for ${((now - operation.silentSince) / 1000).toFixed(1)}s ` +
          `while ${waiting.size} waited in the ${name} queue`,
        onCurrentPool: operation.generation === this.#generation,
        end: () => {
          const [statement] = operation.statements
          const connection = statement?.query.connection ?? operation.connection
          if (!connection?.destroy) return false
          connection.destroy(new Error('closed: no answer while other transactions waited for their turn'))
          return true
        },
      }
    })
  }

  /** Run `work`, and all it starts, as a caller that has no transaction open. */
  runOutsideTransaction<T>(work: () => T): T {
    return this.#open.exit(work)
  }

  /** @internal */
  startQuery(text: string, sent: () => boolean): PoolOperation {
    const inside = this.checkNestedUse(() => queryLabel(text))
    return this.#start(new PoolOperation('query', text, undefined, sent, this.#context(inside)))
  }

  /** @internal */
  startTransaction(opened: Error): PoolOperation {
    const inside = this.checkNestedUse(() => `transaction ${openedBy(opened)}`)
    const turn = this.#turn.getStore()
    const first = turn && !turn.operation
    const context = this.#context(inside)
    const operation = new PoolOperation('transaction', undefined, first ? turn.joined : opened, () => false, context)
    if (first) turn.operation = operation
    return this.#start(operation)
  }

  /** @internal Run a transaction's callback, once it has its connection. */
  async runTransaction<T>(operation: PoolOperation, callback: () => T | Promise<T>): Promise<T> {
    operation.acquiredAt = this.#now()
    this.#answered(operation)
    const context = { operation, open: true }
    try {
      return await this.#open.run(context, callback)
    } finally {
      context.open = false
    }
  }

  /** @internal */
  startStatement(operation: PoolOperation, text: string, query: unknown): Outstanding {
    const statement = { text, since: this.#now(), query: query as SentQuery }
    operation.statements.add(statement)
    return statement
  }

  /** @internal */
  finishStatement(operation: PoolOperation, statement: Outstanding, error?: unknown): void {
    operation.statements.delete(statement)
    operation.connection = statement.query.connection ?? operation.connection
    if (!isServerAnswer(error)) return
    operation.answeredAt = this.#now()
    this.#answered(operation)
  }

  /** @internal */
  finish(operation: PoolOperation, error?: unknown): void {
    this.#operations.delete(operation)
    if (operation.kind === 'query' && isServerAnswer(error)) this.#answered(operation)
  }

  /** One line on the totals, then one per connection in use and one per kind of waiting caller. */
  describe(): string {
    const now = this.#now()
    const seconds = (since: number) => `${((now - since) / 1000).toFixed(1)}s`
    const oldestFirst = [...this.#operations].sort((a, b) => a.startedAt - b.startedAt)
    const busy = oldestFirst.filter((operation) => operation.onConnection)
    const waiting = oldestFirst.filter((operation) => !operation.onConnection)

    const lines = [
      `${busy.length} on a connection (${busy.filter((o) => o.kind === 'transaction').length} in a transaction), ` +
        `${waiting.length} waiting for one; last answer ${seconds(this.#answeredAt)} ago`,
    ]
    const list = (rows: string[], what: string) => {
      lines.push(...rows.slice(0, MAX_LISTED))
      if (rows.length > MAX_LISTED) lines.push(`  and ${rows.length - MAX_LISTED} more ${what}`)
    }
    list(
      busy.map((operation) => {
        const old = operation.generation === this.#generation ? '' : ' (previous pool)'
        if (operation.kind === 'query')
          return `  query ${operation.label}, age ${seconds(operation.startedAt)}, not in a transaction${old}`
        const [statement] = operation.statements
        const doing = statement
          ? `running ${queryLabel(statement.text)} for ${seconds(statement.since)}`
          : `no statement running for ${seconds(operation.silentSince)}`
        return `  ${operation.label}, age ${seconds(operation.acquiredAt!)}, in a transaction, ${doing}${old}`
      }),
      'on a connection'
    )

    const groups = new Map<string, { count: number; oldest: number }>()
    for (const operation of waiting) {
      const label = operation.inside
        ? `${operation.label}, from inside the open ${operation.inside.label}`
        : operation.label
      const group = groups.get(label)
      if (group) group.count++
      else groups.set(label, { count: 1, oldest: operation.startedAt })
    }
    list(
      [...groups].map(([label, { count, oldest }]) => `  waiting: ${count} × ${label}, longest ${seconds(oldest)}`),
      'kinds of waiting caller'
    )
    for (const [name, { waiting: turns, current }] of this.#turnQueues) {
      if (!turns.size) continue
      const oldest = Math.min(...[...turns].map(({ since }) => since))
      const holder = current?.operation ? ` behind ${current.operation.label}` : ''
      lines.push(`  ${name} queue: ${turns.size} waiting without a connection${holder}, longest ${seconds(oldest)}`)
    }
    return lines.join('\n')
  }

  #context(inside: PoolOperation | undefined) {
    return { now: this.#now(), generation: this.#generation, inside }
  }

  #start(operation: PoolOperation): PoolOperation {
    this.#operations.add(operation)
    return operation
  }

  #answered(operation: PoolOperation): void {
    if (operation.generation === this.#generation) this.#answeredAt = this.#now()
  }
}

/** A result, or an error the server itself reported about the statement. A lost connection is neither. */
function isServerAnswer(error: unknown): boolean {
  if (error === undefined) return true
  if (!error || typeof error !== 'object') return false
  const { code, severity } = error as { code?: unknown; severity?: unknown }
  // Classes 08 and 57P are the connection being refused or shut down, by Postgres or by a pooler.
  return typeof severity === 'string' && typeof code === 'string' && !/^(08|57P)/.test(code)
}

const NAME = String.raw`"?([a-z_][\w$]*)"?`
const TABLE = new RegExp(String.raw`\b(?:from|into|update|join|table)\s+(?:only\s+)?(?:"?public"?\.)?${NAME}`, 'i')
const FUNCTION = new RegExp(String.raw`^\s*select\s+(?:\w+\s*\.\s*)?${NAME}\s*\(`, 'i')

/** `select work_streams`: the first keyword and the first table or function, never a value. */
export function queryLabel(text: string): string {
  const plain = text.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:[^']|'')*'/g, "''")
  const verb = /^\s*([a-z]+)/i.exec(plain)?.[1]?.toLowerCase()
  if (!verb) return 'query'
  const subject = (TABLE.exec(plain) ?? FUNCTION.exec(plain))?.[1]
  return subject ? `${verb} ${subject}` : verb
}

/** The function names and places in an error's stack, innermost first, below the driver's own frames. */
function callers(stack: string): string[] {
  const frames = stack
    .split('\n')
    .map((line) => /^\s*at (.+)$/.exec(line)?.[1])
    .filter((frame): frame is string => frame !== undefined)
  // The pool's `begin`, then drizzle's session.transaction and db.transaction; or the queue's own.
  let first = 0
  frames.forEach((frame, index) => {
    if (index < 4 && /^(?:async )?(?:\S+\.)?(?:begin|transaction|inTurn|transactionInTurn)\b/.test(frame))
      first = index + 1
  })
  return frames.slice(first)
}

/** `claimNext (services/queue.ts:12)`: who opened a transaction, with its caller when known. */
function openedBy(opened: Error | undefined): string {
  const places = callers(opened?.stack ?? '')
    .filter((frame) => !/node_modules|\bnative\b|\(unknown\b|<anonymous>$/.test(frame))
    .slice(0, 3)
    .map((frame) =>
      frame
        .replace(/^async /, '')
        .replace(/(?:file:\/\/)?\/\S*\/(?:src|dist)\/(?=[^()]*:\d+)/, '')
        .replace(/:(\d+):\d+(?=\)?$)/, ':$1')
    )
  return places.length ? places.join(' < ') : 'opened at an unknown place'
}

export class NestedPoolUseError extends Error {
  constructor(use: NestedPoolUse) {
    super(
      `${use.wanted} asked the pool for a second connection inside an open transaction (${use.transaction}). ` +
        'Pass the transaction down, or do this work before it opens or after it commits. See docs/wiki/database.md.'
    )
    this.name = 'NestedPoolUseError'
  }
}

/** Longest list of places remembered as already logged. */
const MAX_LOGGED_PLACES = 200

/** Log each place once: the query still runs, so an unknown case stays visible without failing a request. */
export function logNestedPoolUse(warn: (message: string) => void): (use: NestedPoolUse) => void {
  const logged = new Set<string>()
  return (use) => {
    const { message } = new NestedPoolUseError(use)
    if (logged.has(message) || logged.size >= MAX_LOGGED_PLACES) return
    logged.add(message)
    warn(message)
  }
}

type Callable = (...args: unknown[]) => unknown

/**
 * Learn when a query settles, without starting it. A postgres.js query runs when its own `then` is
 * called, so this uses the native one, which only listens.
 */
function observe(query: unknown, settled: (error?: unknown) => void): void {
  void Promise.prototype.then.call(
    query,
    () => settled(),
    (error: unknown) => settled(error ?? new Error('failed'))
  )
}

/** The `sql` a transaction or savepoint callback receives, with its statements recorded. */
function withTransactionActivity(sql: postgres.Sql, activity: PoolActivity, operation: PoolOperation): postgres.Sql {
  return new Proxy(sql, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown
      if (typeof value !== 'function') return value
      const method = value as Callable
      if (prop === 'unsafe')
        return (...args: unknown[]) => {
          const query = method(...args)
          const statement = activity.startStatement(operation, String(args[0]), query)
          observe(query, (error) => activity.finishStatement(operation, statement, error))
          return query
        }
      if (prop === 'savepoint')
        return (...args: unknown[]) =>
          method(
            ...args.map((arg) =>
              typeof arg === 'function'
                ? (inner: postgres.Sql) => (arg as Callable)(withTransactionActivity(inner, activity, operation))
                : arg
            )
          )
      return value
    },
  })
}

/**
 * Wrap the main pool so its queries and transactions are recorded in `activity`. Only `unsafe`
 * and `begin` are covered: drizzle uses nothing else, and a tagged template may be a fragment
 * that must not run by itself.
 */
export function withPoolActivity<T extends postgres.Sql>(sql: T, activity: PoolActivity): T {
  return new Proxy(sql, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown
      if (typeof value !== 'function') return value
      const method = value as Callable
      if (prop === 'unsafe')
        return (...args: unknown[]) => {
          // postgres.js runs a query only once it is awaited, so a refused one is never sent.
          const query = method(...args) as { connection?: unknown }
          const operation = activity.startQuery(String(args[0]), () => Boolean(query.connection))
          observe(query, (error) => activity.finish(operation, error))
          return query
        }
      if (prop === 'begin')
        return function begin(...args: unknown[]) {
          let operation: PoolOperation
          try {
            operation = activity.startTransaction(new Error('transaction opened'))
          } catch (error) {
            return Promise.reject(error)
          }
          const transaction = method(
            ...args.map((arg) =>
              typeof arg === 'function'
                ? (inner: postgres.Sql) =>
                    activity.runTransaction(operation, () =>
                      (arg as Callable)(withTransactionActivity(inner, activity, operation))
                    )
                : arg
            )
          ) as Promise<unknown> & { cancel?: unknown; signal?: unknown }
          // Hand on the derived promise, so a failed transaction nobody awaits is still reported as unhandled.
          const settled = transaction.then(
            (result) => {
              activity.finish(operation)
              return result
            },
            (error) => {
              activity.finish(operation, error)
              throw error
            }
          )
          return Object.assign(settled, { cancel: transaction.cancel, signal: transaction.signal })
        }
      return value
    },
  })
}
