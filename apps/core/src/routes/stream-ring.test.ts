import { beforeAll, afterAll, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { Hono } from 'hono'
import { jsonBodyErrorMiddleware, jsonBodyErrorHandler } from '../middleware/json-body-errors'
import { requestBodyLimits } from '../middleware/request-body-limits'
import { authzSentinel } from '../middleware/authz-sentinel'
import {
  claimInitialPendingMessagesForSessionDelivery,
  confirmSessionDelivery,
  sessionDeliveryStreamGroup,
} from '../services/agent/pending-delivery'
import { eq, sql } from 'drizzle-orm'
import { streamWebhook, streamRingRouter } from './stream-ring'
import { createDeviceHomeRouter } from './device-home'
import { identityMiddleware } from '../middleware/identity'
import { insertReview, reviewGateRun } from '../test-utils/review-gate'
import { db, squads, streamLinks, streamTurns, agents, assistantConversations, messages, executions } from '../db'
import { createDeviceToken } from '../services/auth/device-tokens'
import { authHeaders, cleanupTestRbac, createTestAdmin, type TestUser } from '../test-utils'
import { seal } from '../services/stream-ring/sandbar'
import { processNext } from '../services/stream-ring/worker'

const app = new Hono()
  .onError(jsonBodyErrorHandler)
  .use('*', jsonBodyErrorMiddleware)
  .use('*', requestBodyLimits)
  .route('/api/webhooks/stream', streamWebhook)
  .use('*', identityMiddleware)
  .use('*', authzSentinel)
  .route('/api/stream-ring', streamRingRouter)
app.route(
  '/api/device',
  createDeviceHomeRouter((url, headers) => app.request(url, { headers }))
)
const prefix = 'ring-' + crypto.randomUUID()
const key = 'swh_' + crypto.randomUUID()
let user: TestUser, other: TestUser, paper: { token: string; id: string }, link: string
const path = (url: string, token: string, body?: unknown, method = body ? 'POST' : 'GET') =>
  app.request('/api/stream-ring' + url, {
    headers: authHeaders(token),
    body: body ? JSON.stringify(body) : undefined,
    method,
  })
const post = (
  text: string,
  id = String(crypto.randomUUID()),
  secret = key,
  time = Math.floor(Date.now() / 1000),
  reply = 'Sent to Ficus.'
) => {
  const body = JSON.stringify({ text, reply, interaction_id: id })
  const sig = createHmac('sha256', secret)
    .update(time + '.' + body)
    .digest('hex')
  return app.request('/api/webhooks/stream/' + link, {
    method: 'POST',
    body,
    headers: { 'X-Stream-Signature': 't=' + time + ',v1=' + sig },
  })
}
const exchange = (text: string, reply: string, id = String(crypto.randomUUID())) =>
  post(text, id, key, undefined, reply)
const rows = () => db.select().from(streamTurns).where(eq(streamTurns.linkId, link))
beforeAll(async () => {
  user = await createTestAdmin({ prefix })
  other = await createTestAdmin({ prefix: prefix + 'other' })
  paper = await createDeviceToken({ userId: user.id, platform: 'paper', name: 'Classic' })
  const [row] = await db
    .insert(streamLinks)
    .values({ userId: user.id, grant: seal({ until: Date.now() + 3600000 }), signingKey: seal(key), paperId: paper.id })
    .returning()
  link = row.id
})
afterAll(async () => {
  await db.delete(streamLinks).where(eq(streamLinks.id, link))
  await db.delete(assistantConversations).where(eq(assistantConversations.ownerUserId, user.id))
  await db.delete(agents).where(eq(agents.ownerUserId, user.id))
  await cleanupTestRbac(prefix)
})
test('rejects wrong signatures, stale timestamps and unrelated notes even with a handoff reply', async () => {
  expect((await post('Ficus, ' + 'x'.repeat(65536))).status).toBe(413)
  expect((await post('Ficus, hello', undefined, 'wrong')).status).toBe(401)
  expect((await post('Ficus, hello', undefined, key, 1234)).status).toBe(401)
  expect((await post('What did Ficus say?')).status).toBe(204)
  expect((await exchange('Ask again.', 'Sending to Ficus now.')).status).toBe(204)
  expect(await rows()).toHaveLength(0)
})
test('only the selected Paper can sync and no device can change the personal integration', async () => {
  const malformed = await app.request('/api/stream-ring', {
    method: 'PUT',
    headers: authHeaders(user.token),
    body: '{',
  })
  expect(malformed.status).toBe(400)
  const wrong = await createDeviceToken({ userId: other.id, platform: 'paper', name: 'Other' })
  const home = async (token: string) =>
    (await app.request('/api/device/home?parts=threads&ring=1', { headers: authHeaders(token) })).json()
  expect(await home(wrong.token)).toMatchObject({ ringSelected: false })
  expect(await home(paper.token)).toMatchObject({ ringSelected: true })
  expect(await (await path('/paper', wrong.token, { view: null })).json()).toEqual({ enabled: false })
  expect((await path('', paper.token)).status).toBe(403)
  expect((await path('', user.token, { paperId: wrong.id }, 'PUT')).status).toBe(400)
  expect(JSON.stringify(await (await path('', user.token)).json())).not.toContain(key)
})
test('a pending OAuth attempt does not advertise a connection or expose a webhook URL', async () => {
  const [pending] = await db
    .insert(streamLinks)
    .values({ userId: other.id, pendingGrant: seal({}) })
    .returning()
  try {
    expect(await (await path('', other.token)).json()).toMatchObject({ connected: false, signed: false, url: null })
  } finally {
    await db.delete(streamLinks).where(eq(streamLinks.id, pending.id))
  }
})
test('callback consumes state once and reports the failed step without provider secrets', async () => {
  const originalUrl = process.env.APP_URL
  const originalFetch = globalThis.fetch
  const base = 'https://ficus.example/ficus'
  const callback = '/api/stream-ring/callback'
  const pending = {
    state: crypto.randomUUID(),
    verifier: 'private-verifier',
    redirect: base + callback,
    clientId: 'test',
    tokenUrl: 'https://api.sandbar.com/token',
    until: Date.now() + 60000,
  }
  const [row] = await db
    .insert(streamLinks)
    .values({ userId: other.id, pendingGrant: seal(pending) })
    .returning()
  try {
    process.env.APP_URL = base
    let attempts = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(pending.tokenUrl)
      attempts++
      return Response.json({ error: 'private-provider-text' }, { status: 400 })
    }) as typeof fetch
    const attempt = (state: string) => path('/callback?code=private-code&state=' + state, other.token)
    expect((await attempt('mismatch')).status).toBe(400)
    const redirect = await attempt(pending.state)
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get('location')).toBe(base + '/settings?section=devices&setting=sandbar-stream')
    expect((await attempt(pending.state)).status).toBe(400)
    expect(attempts).toBe(1)
    const settings = await (await path('', other.token)).json()
    expect(settings).toMatchObject({ connected: false, url: null, problem: expect.stringContaining('sign-in code') })
    expect(JSON.stringify(settings)).not.toContain('private-')
  } finally {
    globalThis.fetch = originalFetch
    if (originalUrl === undefined) delete process.env.APP_URL
    else process.env.APP_URL = originalUrl
    await db.delete(streamLinks).where(eq(streamLinks.id, row.id))
  }
})
test('a draft is delivered only to that view, until acknowledged, and never runs as a command', async () => {
  const view = { session: crypto.randomUUID(), screen: 'item', armed: true, item: 'q1' }
  const sync = async (ack?: string) => (await path('/paper', paper.token, { view, ack })).json()
  const ready = { enabled: true, dictation: true }
  expect(await sync()).toEqual(ready)
  expect((await post('Ficus, Add a test', 'draft1')).status).toBe(202)
  await post('Ficus, Add a test', 'draft1')
  expect(await rows()).toHaveLength(1)
  expect(await (await path('/paper', paper.token, { view: { ...view, item: 'q2' } })).json()).toEqual(ready)
  const reply = (await sync()) as { id: string; draft: string }
  expect(reply.draft).toBe('Add a test')
  expect(await sync(reply.id)).toEqual(ready)
  expect((await exchange('Check again.', 'Sending to Ficus now.')).status).toBe(204)
  await post('Hey Ficus, draft Keep the old client working.', 'legacy')
  const old = (await sync()) as { id: string; draft: string }
  expect(old.draft).toBe('Keep the old client working.')
  await sync(old.id)
  await db
    .update(streamLinks)
    .set({ viewUntil: new Date(Date.now() - 1000) })
    .where(eq(streamLinks.id, link))
  expect((await post('Ficus, Please change this.')).status).toBe(409)
  expect(await processNext()).toBe(false)
  expect(await sync()).toEqual(ready)
  const [renewed] = await db.select().from(streamLinks).where(eq(streamLinks.id, link))
  expect(renewed.viewUntil!.getTime()).toBeGreaterThan(Date.now() + 25_000)
  await path('/paper', paper.token, { view: null })
  expect((await post('Ficus, draft This arrived late')).status).toBe(409)
})
test('standalone requests enter an owned Assistant, then only its matching reply goes to Stream', async () => {
  const id = crypto.randomUUID()
  await Promise.all([post('Hey Ficus, morning briefing', id), post('Hey Ficus, morning briefing', id)])
  expect(await processNext()).toBe(true)
  const t = (await rows()).find((r) => r.interaction === id)!
  expect(t.phase).toBe('waiting')
  const [prompt] = await db.select().from(messages).where(eq(messages.agentId, t.agentId!))
  expect(prompt.content).toContain('morning briefing')
  const executionId = (prompt.metadata as { executionId: string }).executionId
  const owner = { executionId, generation: crypto.randomUUID() }
  const entry = crypto.randomUUID()
  const group = { executionId, streamGroupId: sessionDeliveryStreamGroup(executionId, entry) }
  const [claimed] = await claimInitialPendingMessagesForSessionDelivery(t.agentId!, owner)
  expect(claimed.id).toBe(prompt.id)
  const [confirmed] = await confirmSessionDelivery(
    t.agentId!,
    claimed.metadata!.sessionDelivery!.id,
    owner,
    entry,
    group
  )
  expect(confirmed.id).toBe(prompt.id)
  await db.insert(messages).values([
    { agentId: t.agentId!, role: 'assistant', content: 'Two reviews.', metadata: group },
    {
      agentId: t.agentId!,
      role: 'assistant',
      content: 'Unrelated',
      metadata: { executionId, streamGroupId: 'elsewhere' },
    },
  ])
  await db.update(executions).set({ status: 'completed' }).where(eq(executions.id, executionId))
  await db
    .update(streamTurns)
    .set({ due: sql`now()` })
    .where(eq(streamTurns.id, t.id))
  const notes: string[] = []
  const write = async (_: unknown, answer: string) => {
    notes.push(answer)
  }
  await processNext(write)
  await processNext(write)
  expect(notes).toEqual(['Two reviews.'])
  expect((await rows()).find((r) => r.id === t.id)?.phase).toBe('done')
})

test('a signed conversational follow-up uses the existing Assistant and only Lite-selected context', async () => {
  const prior = (await rows()).find((r) => r.phase === 'done')!
  const question = 'Ask again in case anything is new.'
  expect((await exchange('What needs my attention now?', 'You had two reviews.')).status).toBe(204)
  expect((await exchange('Only urgent ones.', 'Okay.')).status).toBe(204)
  expect((await exchange('What did Ficus say?', 'Sent to Ficus.')).status).toBe(204)
  expect((await exchange(question, 'Sending to Ficus now.', 'follow')).status).toBe(202)
  expect((await exchange(question, 'Sending to Ficus now.', 'follow')).status).toBe(202)
  const calls: string[] = []
  await processNext(undefined, async (call) => {
    calls.push(call.prompt)
    expect(call.tier).toBe('lite')
    expect(call.source?.userId).toBe(user.id)
    return { model: 'fake', text: '{"context":"The user wants an updated count of urgent reviews."}' }
  })
  expect(calls).toHaveLength(1)
  expect(calls[0]).toContain('Only urgent ones.')
  const follow = (await rows()).filter((r) => r.interaction === 'follow')
  expect(follow).toHaveLength(1)
  expect(follow[0]).toMatchObject({ request: question, agentId: prior.agentId, phase: 'waiting' })
  const prompts = await db.select().from(messages).where(eq(messages.agentId, prior.agentId!))
  const message = prompts.find((m) => m.content.endsWith(question))!
  expect(message.content).toContain('updated count of urgent reviews')
  expect(message.content).not.toContain('Only urgent ones.')
  expect(message.content).not.toContain('Sending to Ficus now.')
  await db.update(streamTurns).set({ phase: 'done', answer: 'None.' }).where(eq(streamTurns.id, follow[0].id))
  await db
    .update(streamLinks)
    .set({ lastReceived: new Date(0) })
    .where(eq(streamLinks.id, link))
  expect((await exchange(question, 'Sending to Ficus now.')).status).toBe(204)
})

test('Paper uses the existing review conversation and a changed screen cannot receive its reply', async () => {
  const [squad] = await db.insert(squads).values({ name: prefix, purpose: 'Test' }).returning()
  try {
    const state = reviewGateRun('builder', {
      what: 'Read the diff',
      why: 'Review the change',
      risks: 'Rolling back may take a few minutes.',
      limits: 'One change',
    })
    const { ids } = await insertReview({
      squadId: squad.id,
      agentId: crypto.randomUUID(),
      title: 'Check the diff',
      state,
    })
    const [prior] = await db
      .insert(assistantConversations)
      .values({ ownerUserId: user.id, reviewWorkStreamId: ids.workStreamId, reviewWaitId: ids.waitId })
      .returning()
    const view = {
      session: crypto.randomUUID(),
      screen: 'item',
      streamId: ids.workStreamId,
      waitId: ids.waitId,
      viewing: 'a'.repeat(599) + '🌲' + 'x'.repeat(80),
    }
    const sync = async (v: unknown) => (await path('/paper', paper.token, { view: v })).json()
    expect(await sync(view)).toEqual({ enabled: true })
    await post('Ficus, what changed?', 'review')
    expect(await sync(view)).toEqual({ enabled: true, working: true })
    await processNext()
    const t = (await rows()).find((row) => row.interaction === 'review')!
    expect(t.phase).toBe('waiting')
    expect(t.view?.viewing).toBe('a'.repeat(599))
    const [conversation] = await db.select().from(assistantConversations).where(eq(assistantConversations.id, prior.id))
    expect(conversation.agentId).toBe(t.agentId)
    await db
      .update(streamTurns)
      .set({ phase: 'ready', answer: 'The index.', due: sql`now()` })
      .where(eq(streamTurns.id, t.id))
    expect(await sync({ screen: 'home', session: crypto.randomUUID() })).toEqual({ enabled: true })
    expect((await exchange('Ask again.', 'Sent to Ficus.')).status).toBe(204)
    expect(await sync(view)).toEqual({ enabled: true, id: t.id, answer: 'The index.' })
    expect((await path('', user.token, { paperId: null }, 'PUT')).status).toBe(200)
    expect(await sync(view)).toEqual({ enabled: false })
    const notes: string[] = []
    await processNext(async (_, answer) => {
      notes.push(answer)
    })
    expect(notes).toEqual(['The index.'])
    expect((await path('', user.token, { paperId: paper.id }, 'PUT')).status).toBe(200)
    await sync(view)
    await db
      .update(streamLinks)
      .set({ viewUntil: new Date(0) })
      .where(eq(streamLinks.id, link))
    await post('Ficus, what needs me?', 'expired')
    expect((await rows()).find((r) => r.interaction === 'expired')?.view).toBeNull()
  } finally {
    await db.delete(squads).where(eq(squads.id, squad.id))
  }
})

test('a note with an unknown delivery outcome is never replayed, and disconnect removes its receipts', async () => {
  const [second] = await db
    .insert(streamLinks)
    .values({ userId: other.id, grant: seal({ until: Date.now() + 3600000 }) })
    .returning()
  try {
    const [pending] = await db
      .insert(streamTurns)
      .values({
        linkId: second.id,
        interaction: 'interrupted',
        phase: 'writing',
        request: 'summarize',
        answer: 'summary',
        due: new Date(0),
      })
      .returning()
    let writes = 0
    await processNext(async () => {
      writes++
    })
    expect(writes).toBe(0)
    const [failed] = await db.select().from(streamTurns).where(eq(streamTurns.id, pending.id))
    expect(failed.phase).toBe('failed')
    expect((await path('', other.token, undefined, 'DELETE')).status).toBe(200)
    expect(await db.select().from(streamTurns).where(eq(streamTurns.id, pending.id))).toHaveLength(0)
  } finally {
    await db.delete(streamLinks).where(eq(streamLinks.id, second.id))
  }
})
