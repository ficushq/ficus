import { useEnabledIntegrationFixtures } from '../../test-utils/enabled-integrations'
useEnabledIntegrationFixtures('github')
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { webhookEvents } from '../../db/schema'
import { webhooksRouter } from '../../routes/webhooks'
import { githubWebhookGap } from '../integrations/github/webhook-gap'
import { webhookRegistry } from './registry'
import { handleGithubPush, setGithubActionConfig } from './processors'
import * as store from './store'
import type { WebhookActionConfig } from './action-config'
import type { WebhookHandler } from './types'
import {
  retryDueWebhooks,
  runWebhookAttempt,
  WEBHOOK_MAX_ATTEMPTS,
  webhookDeliveryHealth,
  webhookDeliveryIssues,
} from './retry'

const EVENT = 'retry-test'
const marker = crypto.randomUUID()
const payload = { marker }
const app = new Hono().route('/api/webhooks', webhooksRouter)
let handle: WebhookHandler
let dir: string

const deliver = (eventType = EVENT, body: Record<string, unknown> = payload) =>
  app.request('/api/webhooks/github', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-event': eventType },
    body: JSON.stringify({ ...body, marker }),
  })
const rows = () =>
  db
    .select()
    .from(webhookEvents)
    .where(sql`${webhookEvents.payload}->>'marker' = ${marker}`)
    .orderBy(webhookEvents.createdAt)
const row = async () => (await rows())[0]!
async function settled(check: (value: Awaited<ReturnType<typeof row>>) => boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const current = await row()
    if (current && check(current)) return current
    await Bun.sleep(10)
  }
  throw new Error('The delivery did not settle')
}
/** Time passes for the stored delivery: its backoff or lease is over. */
const makeDue = (id: string) =>
  db
    .update(webhookEvents)
    .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
    .where(eq(webhookEvents.id, id))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'webhook-retry-'))
  webhookRegistry.clear()
  webhookRegistry.registerProcessor({
    provider: 'github',
    verifySignature: async () => true,
    getEventType: (ctx) => ctx.headers['x-test-event'] ?? 'unknown',
    getSecret: () => 'configured',
  })
  webhookRegistry.registerHandler('github', EVENT, (ctx) => handle(ctx))
  webhookRegistry.registerHandler('github', 'push', handleGithubPush)
})
afterEach(async () => {
  setGithubActionConfig(null as unknown as WebhookActionConfig)
  webhookRegistry.clear()
  rmSync(dir, { recursive: true, force: true })
  await db.delete(webhookEvents).where(sql`${webhookEvents.payload}->>'marker' = ${marker}`)
})

describe('stored GitHub deliveries', () => {
  test('a failed handler is run again with the same delivery until it succeeds', async () => {
    const seen: Array<{ payload: unknown; late?: boolean }> = []
    handle = async (ctx) => {
      seen.push({ payload: ctx.payload, late: ctx.late })
      if (seen.length < 3) throw new Error('database unavailable')
    }
    expect((await deliver()).status).toBe(200)
    let current = await settled((value) => !!value.error)
    expect(current).toMatchObject({ attempts: 1, processedAt: null })
    // Not before its backoff is over.
    await retryDueWebhooks()
    expect(seen).toHaveLength(1)
    for (let attempt = 2; attempt <= 3; attempt++) {
      await makeDue(current.id)
      await retryDueWebhooks()
      current = await row()
      expect(current.attempts).toBe(attempt)
    }
    expect(current).toMatchObject({ error: null, nextAttemptAt: null })
    expect(current.processedAt).not.toBeNull()
    expect(seen).toEqual([
      { payload, late: undefined },
      { payload, late: true },
      { payload, late: true },
    ])
    await retryDueWebhooks()
    expect(seen).toHaveLength(3)
  })

  test('a delivery whose process stopped is run again when its lease ends', async () => {
    let calls = 0
    handle = () => (calls++ === 0 ? new Promise<void>(() => {}) : Promise.resolve())
    await deliver()
    const { id, nextAttemptAt } = await settled(() => calls === 1)
    // Nothing was written after the store: the lease alone brings it back.
    expect(nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 60_000)
    await makeDue(id)
    await retryDueWebhooks()
    expect(calls).toBe(2)
    expect((await row()).processedAt).not.toBeNull()
  })

  test('an attempt that lost its lease does not overwrite the one that replaced it', async () => {
    let fail!: (error: Error) => void
    handle = () => new Promise<void>((_resolve, reject) => (fail = reject))
    const eventId = await store.storeWebhookEvent({
      provider: 'github',
      eventType: EVENT,
      payload,
      headers: {},
      signature: null,
      verified: true,
      retry: true,
    })
    const slow = runWebhookAttempt(eventId, 1, {
      provider: 'github',
      eventType: EVENT,
      payload,
      headers: {},
      rawBody: '',
    })
    while (!fail) await Bun.sleep(5)
    const failFirst = fail
    handle = async () => {}
    await makeDue(eventId)
    await retryDueWebhooks()
    failFirst(new Error('too late'))
    await slow
    expect(await row()).toMatchObject({ attempts: 2, error: null, nextAttemptAt: null })
  })

  test('gives up at the limit, says so, and stays visible', async () => {
    const before = await webhookDeliveryHealth('github')
    handle = async () => {
      throw new Error('always broken')
    }
    await deliver()
    const { id } = await settled((value) => !!value.error)
    expect((await webhookDeliveryHealth('github')).retrying).toBe(before.retrying + 1)
    for (let attempt = 2; attempt <= WEBHOOK_MAX_ATTEMPTS; attempt++) {
      await makeDue(id)
      await retryDueWebhooks()
    }
    const final = await row()
    expect(final).toMatchObject({ attempts: WEBHOOK_MAX_ATTEMPTS, nextAttemptAt: null })
    expect(final.error).toContain('always broken')
    expect(final.processedAt).not.toBeNull()
    const health = await webhookDeliveryHealth('github')
    expect(health).toEqual({ retrying: before.retrying, failed: before.failed + 1 })
    expect(webhookDeliveryIssues({ retrying: 0, failed: 1 })).toEqual([
      '1 webhook delivery could not be processed in the last 3 days. The Core log names each one.',
    ])
    expect(webhookDeliveryIssues({ retrying: 4, failed: 0 })).toEqual([])
  })

  test('a delivery that stops the process every time is given up too', async () => {
    let calls = 0
    handle = async () => void calls++
    const eventId = await store.storeWebhookEvent({
      provider: 'github',
      eventType: EVENT,
      payload,
      headers: {},
      signature: null,
      verified: true,
      retry: true,
    })
    await db.update(webhookEvents).set({ attempts: WEBHOOK_MAX_ATTEMPTS }).where(eq(webhookEvents.id, eventId))
    await makeDue(eventId)
    await retryDueWebhooks()
    expect(calls).toBe(0)
    expect(await row()).toMatchObject({ nextAttemptAt: null, error: 'Processing stopped before it finished' })
  })

  test('deliveries stored before retries existed are left alone', async () => {
    let calls = 0
    handle = async () => void calls++
    await store.storeWebhookEvent({
      provider: 'github',
      eventType: EVENT,
      payload,
      headers: {},
      signature: null,
      verified: true,
    })
    await retryDueWebhooks()
    expect(calls).toBe(0)
  })

  test('a delivery that could not be stored opens a gap; an unverified one does not', async () => {
    const report = spyOn(githubWebhookGap, 'reportLostDelivery').mockImplementation(() => {})
    const failing = spyOn(db, 'transaction').mockRejectedValue(new Error('connection timeout'))
    try {
      expect((await deliver()).status).toBe(500)
      expect(report).toHaveBeenCalledTimes(1)
      webhookRegistry.registerProcessor({
        provider: 'github',
        verifySignature: async () => false,
        getEventType: () => EVENT,
        getSecret: () => 'configured',
      })
      expect((await deliver()).status).toBe(500)
      expect(report).toHaveBeenCalledTimes(1)
    } finally {
      failing.mockRestore()
      report.mockRestore()
    }
  })
})

describe('operator commands on push', () => {
  const push = { ref: 'refs/heads/main', repository: { full_name: `retry-${marker}/repo` } }
  const configure = (run: string) =>
    setGithubActionConfig({
      github: { push: [{ branches: ['*'], commands: [{ run }] }] },
    } as unknown as WebhookActionConfig)
  const ran = () =>
    existsSync(join(dir, 'ran')) ? readFileSync(join(dir, 'ran'), 'utf8').trim().split('\n').length : 0

  test('never run twice, even when they fail', async () => {
    configure(`echo x >> ${join(dir, 'ran')}; exit 1`)
    await deliver('push', push)
    const { id, ...failed } = await settled((value) => !!value.processedAt)
    expect(failed).toMatchObject({ attempts: 1, nextAttemptAt: null })
    expect(failed.error).toContain('Push command failed')
    await retryDueWebhooks()
    expect(ran()).toBe(1)
    expect((await row()).id).toBe(id)
  })

  test('are retried when the failure came before they started, unless the branch has moved on', async () => {
    configure(`echo x >> ${join(dir, 'ran')}`)
    const stored = () =>
      store.storeWebhookEvent({
        provider: 'github',
        eventType: 'push',
        payload: { ...push, marker },
        headers: {},
        signature: null,
        verified: true,
        retry: true,
      })
    const first = await stored()
    await makeDue(first)
    await retryDueWebhooks()
    expect(ran()).toBe(1)
    const older = await stored()
    await stored()
    await makeDue(older)
    await retryDueWebhooks()
    expect(ran()).toBe(1)
    expect((await rows()).find((value) => value.id === older)).toMatchObject({ error: null, nextAttemptAt: null })
  })
})
