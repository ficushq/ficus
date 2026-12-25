import { MESSAGE_SEARCH_BUSY_CODE, MESSAGE_SEARCH_TIMEOUT_CODE } from '@ficus/shared'
import type { Context } from 'hono'
import { currentQueryCancellationScope, type QueryCancellationScope } from '../../db/query-cancellation'
import { isPersonIdentity, type Identity } from '../rbac'
import { MessageSearchTimeoutError } from './message-search'

/**
 * How many message searches run at once, over every search route (one conversation, a squad, and message
 * listing with `search`).
 *
 * A search is unindexed matching, so it keeps a database CPU and a server connection busy for as long as it
 * runs. Those two are what ran out when agents searched in bulk: the pooled setup has 4 server connections
 * for everything the instance does (docs/wiki/database.md), and each search also slowed every other query.
 * "Conversation history search" in docs/wiki/agents-and-executions.md has the measurements.
 *
 * So agents and system tokens search one at a time each, and hold at most two connections together. People
 * are counted apart from them, so an agent's searches never make a person's search wait for a turn.
 *
 * A search over the limit waits in line, holding no connection, and is answered with a retryable 429 when
 * its turn does not come in time or its identity already has a full line. Limits are per API process.
 */
export interface MessageSearchLimits {
  /** Running searches of one agent or system token. */
  perAgent: number
  /** Running searches of all agents and system tokens together. */
  allAgents: number
  /** Running searches of one person. */
  perPerson: number
  /** Waiting searches of one identity. */
  waitingPerIdentity: number
  /** Longest wait for a turn. With the search's own time budget it stays under the 25 s read deadline. */
  maxWaitMs: number
}

export const MESSAGE_SEARCH_LIMITS: MessageSearchLimits = {
  perAgent: 1,
  allAgents: 2,
  perPerson: 3,
  waitingPerIdentity: 4,
  maxWaitMs: 10_000,
}

const BUSY_RETRY_AFTER_SECONDS = 5

export class MessageSearchBusyError extends Error {
  constructor() {
    super(
      `Too many message searches are running. Nothing was searched; try again in ${BUSY_RETRY_AFTER_SECONDS} seconds, one search at a time.`
    )
    this.name = 'MessageSearchBusyError'
  }
}

interface Waiter {
  key: string
  person: boolean
  scope: QueryCancellationScope | undefined
  start: () => void
  refuse: () => void
}

function limitKey(identity: Identity): string {
  switch (identity.type) {
    case 'user':
      return `user:${identity.userId}`
    case 'agent':
      return `agent:${identity.agentId}`
    case 'system':
      return `system:${identity.systemTokenId}`
    case 'legacy':
      return 'legacy'
  }
}

export class MessageSearchLimiter {
  readonly #limits: MessageSearchLimits
  readonly #running = new Map<string, number>()
  #runningAgents = 0
  #waiting: Waiter[] = []

  constructor(limits: MessageSearchLimits = MESSAGE_SEARCH_LIMITS) {
    this.#limits = limits
  }

  /** Run a search when it is this identity's turn. Throws {@link MessageSearchBusyError} if that takes too long. */
  async run<T>(identity: Identity, search: () => Promise<T>): Promise<T> {
    const key = limitKey(identity)
    const person = isPersonIdentity(identity)
    if (this.#hasRoom(key, person)) this.#start(key, person)
    else await this.#waitForTurn(key, person)
    try {
      return await search()
    } finally {
      this.#finish(key, person)
    }
  }

  #hasRoom(key: string, person: boolean): boolean {
    const running = this.#running.get(key) ?? 0
    if (person) return running < this.#limits.perPerson
    return running < this.#limits.perAgent && this.#runningAgents < this.#limits.allAgents
  }

  #start(key: string, person: boolean): void {
    this.#running.set(key, (this.#running.get(key) ?? 0) + 1)
    if (!person) this.#runningAgents += 1
  }

  #finish(key: string, person: boolean): void {
    const running = this.#running.get(key)! - 1
    if (running === 0) this.#running.delete(key)
    else this.#running.set(key, running)
    if (!person) this.#runningAgents -= 1
    this.#startWaiting()
  }

  #waitForTurn(key: string, person: boolean): Promise<void> {
    this.#dropAbandoned()
    if (this.#waiting.filter((waiter) => waiter.key === key).length >= this.#limits.waitingPerIdentity)
      return Promise.reject(new MessageSearchBusyError())
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        key,
        person,
        scope: currentQueryCancellationScope(),
        start: () => {
          clearTimeout(timer)
          resolve()
        },
        refuse: () => {
          clearTimeout(timer)
          this.#waiting = this.#waiting.filter((other) => other !== waiter)
          reject(new MessageSearchBusyError())
        },
      }
      const timer = setTimeout(waiter.refuse, this.#limits.maxWaitMs)
      this.#waiting.push(waiter)
    })
  }

  /** A caller that hung up while waiting gives up its place in line. */
  #dropAbandoned(): void {
    for (const waiter of this.#waiting) if (waiter.scope?.state === 'abandoned') waiter.refuse()
  }

  /** Start waiting searches in arrival order, passing over identities that have no room. */
  #startWaiting(): void {
    this.#dropAbandoned()
    const still: Waiter[] = []
    for (const waiter of this.#waiting) {
      if (!this.#hasRoom(waiter.key, waiter.person)) {
        still.push(waiter)
        continue
      }
      this.#start(waiter.key, waiter.person)
      waiter.start()
    }
    this.#waiting = still
  }
}

const limiter = new MessageSearchLimiter()

/**
 * Run a route's search under the limits and answer a search that did not get a turn (429) or that the
 * database could not finish in time (503) with `Retry-After` and a code. Other errors pass through.
 */
export async function withMessageSearchLimit(
  c: Context,
  search: () => Promise<Response>,
  use: MessageSearchLimiter = limiter
): Promise<Response> {
  try {
    return await use.run(c.get('identity') as Identity, search)
  } catch (error) {
    if (error instanceof MessageSearchBusyError) {
      c.header('Retry-After', String(BUSY_RETRY_AFTER_SECONDS))
      return c.json({ error: error.message, code: MESSAGE_SEARCH_BUSY_CODE }, 429)
    }
    if (error instanceof MessageSearchTimeoutError) {
      c.header('Retry-After', String(BUSY_RETRY_AFTER_SECONDS))
      return c.json(
        {
          error:
            'The database did not finish this message search in time. Try again in a few seconds, or search a shorter time range (before, after).',
          code: MESSAGE_SEARCH_TIMEOUT_CODE,
        },
        503
      )
    }
    throw error
  }
}
