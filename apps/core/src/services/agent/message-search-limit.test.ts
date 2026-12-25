import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { MESSAGE_SEARCH_BUSY_CODE, MESSAGE_SEARCH_TIMEOUT_CODE } from '@ficus/shared'
import { QueryCancellationScope } from '../../db/query-cancellation'
import type { Identity } from '../rbac'
import { MessageSearchTimeoutError } from './message-search'
import {
  MESSAGE_SEARCH_LIMITS,
  MessageSearchBusyError,
  MessageSearchLimiter,
  withMessageSearchLimit,
} from './message-search-limit'

const agent = (agentId: string): Identity => ({ type: 'agent', agentId, squadId: 's' })
const person = (userId: string): Identity => ({ type: 'user', userId })

/** Searches that run until told to finish, recording the order they started in. */
function searches(limiter: MessageSearchLimiter) {
  const started: string[] = []
  const finish = new Map<string, () => void>()
  const run = (name: string, identity: Identity) =>
    limiter.run(identity, () => {
      started.push(name)
      return new Promise<string>((resolve) => finish.set(name, () => resolve(name)))
    })
  return { started, run, finish: (name: string) => finish.get(name)!() }
}
const settle = () => new Promise((resolve) => setImmediate(resolve))

describe('MessageSearchLimiter', () => {
  it('runs one search per agent, two for all agents, and starts waiting ones in order', async () => {
    const { started, run, finish } = searches(new MessageSearchLimiter())
    const all = [run('a1', agent('a')), run('a2', agent('a')), run('b1', agent('b')), run('c1', agent('c'))]
    await settle()
    expect(started).toEqual(['a1', 'b1'])
    finish('b1')
    await settle()
    // a2 came first, but its agent is still searching.
    expect(started).toEqual(['a1', 'b1', 'c1'])
    finish('a1')
    await settle()
    expect(started).toEqual(['a1', 'b1', 'c1', 'a2'])
    finish('c1')
    finish('a2')
    expect(await Promise.all(all)).toEqual(['a1', 'a2', 'b1', 'c1'])
  })

  it('never makes a person wait for agents, and limits each person separately', async () => {
    const { started, run, finish } = searches(new MessageSearchLimiter({ ...MESSAGE_SEARCH_LIMITS, perPerson: 1 }))
    const all = [run('a', agent('a')), run('b', agent('b')), run('p1', person('p')), run('p2', person('p'))]
    all.push(run('q', person('q')))
    await settle()
    expect(started).toEqual(['a', 'b', 'p1', 'q'])
    for (const name of ['a', 'b', 'p1', 'q']) finish(name)
    await settle()
    expect(started.at(-1)).toBe('p2')
    finish('p2')
    await Promise.all(all)
  })

  it('refuses a search whose turn does not come in time or whose line is full, and recovers', async () => {
    const limiter = new MessageSearchLimiter({ ...MESSAGE_SEARCH_LIMITS, waitingPerIdentity: 1, maxWaitMs: 20 })
    const { started, run, finish } = searches(limiter)
    const first = run('first', agent('a'))
    const waiting = run('waiting', agent('a'))
    await expect(run('overflow', agent('a'))).rejects.toBeInstanceOf(MessageSearchBusyError)
    await expect(waiting).rejects.toBeInstanceOf(MessageSearchBusyError)
    finish('first')
    await first
    const next = run('next', agent('a'))
    await settle()
    expect(started).toEqual(['first', 'next'])
    finish('next')
    await next
  })

  it('gives the turn back when a search fails, and does not spend one on a caller that hung up', async () => {
    const limiter = new MessageSearchLimiter({ ...MESSAGE_SEARCH_LIMITS, maxWaitMs: 50 })
    await expect(limiter.run(agent('a'), () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    const { started, run, finish } = searches(limiter)
    const first = run('first', agent('a'))
    const scope = new QueryCancellationScope()
    // Handled from the start: it is refused as soon as another search looks at the line.
    const gone = scope.run(() => run('gone', agent('a'))).catch((error: unknown) => error)
    const next = run('next', agent('a'))
    scope.abandon()
    finish('first')
    await settle()
    expect(started).toEqual(['first', 'next'])
    finish('next')
    await Promise.all([first, next])
    expect(await gone).toBeInstanceOf(MessageSearchBusyError)
  })
})

describe('a caller that hung up while waiting', () => {
  it('frees its place in line for the same identity at once', async () => {
    const limiter = new MessageSearchLimiter({ ...MESSAGE_SEARCH_LIMITS, waitingPerIdentity: 1 })
    const { run, finish } = searches(limiter)
    const first = run('first', agent('a'))
    const scope = new QueryCancellationScope()
    // Handled from the start: it is refused as soon as another search looks at the line.
    const gone = scope.run(() => run('gone', agent('a'))).catch((error: unknown) => error)
    scope.abandon()
    const next = run('next', agent('a'))
    expect(await gone).toBeInstanceOf(MessageSearchBusyError)
    finish('first')
    await settle()
    finish('next')
    expect(await Promise.all([first, next])).toEqual(['first', 'next'])
  })
})

describe('withMessageSearchLimit', () => {
  const answer = async (identity: Identity, limiter: MessageSearchLimiter, search: () => Promise<Response>) => {
    const app = new Hono<{ Variables: { identity: Identity } }>()
    app.get('/', (c) => {
      c.set('identity', identity)
      return withMessageSearchLimit(c, search, limiter)
    })
    return app.request('/')
  }

  it('answers a refused search with a retryable 429 and a timed out one with a 503', async () => {
    const limiter = new MessageSearchLimiter({ ...MESSAGE_SEARCH_LIMITS, waitingPerIdentity: 0 })
    let release = () => {}
    const held = limiter.run(agent('a'), () => new Promise<void>((resolve) => (release = resolve)))
    const busy = await answer(agent('a'), limiter, async () => new Response('unexpected'))
    expect(busy.status).toBe(429)
    expect(Number(busy.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect(await busy.json()).toEqual({
      code: MESSAGE_SEARCH_BUSY_CODE,
      error: expect.stringContaining('one search at a time'),
    })
    release()
    await held

    const timedOut = await answer(agent('a'), limiter, () => Promise.reject(new MessageSearchTimeoutError('slow')))
    expect(timedOut.status).toBe(503)
    expect(timedOut.headers.get('Retry-After')).toBeString()
    expect(((await timedOut.json()) as { code: string }).code).toBe(MESSAGE_SEARCH_TIMEOUT_CODE)
  })
})
