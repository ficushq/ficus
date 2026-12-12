import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { actionsRouter } from './actions'
import { activityRouter } from './activity'
import { createDeviceHomeRouter } from './device-home'
import { publicUrlRouter } from './public-url'
import { voiceRouter } from './voice'
import { workflowsRouter } from './workflows'
import { workStreamsRouter } from './work-streams'
import { identityMiddleware } from '../middleware/identity'
import { db } from '../db'
import { squads, workStreams } from '../db/schema'
import { authHeaders, cleanupTestRbac, createTestAdmin, createTestUser, type TestUser } from '../test-utils'

const app = new Hono()
app.use('*', identityMiddleware)
app.route('/api/activity', activityRouter)
app.route('/api/actions', actionsRouter)
app.route('/api/workstreams', workStreamsRouter)
app.route('/api/voice', voiceRouter)
app.route('/api/public-url', publicUrlRouter)
app.route('/api/workflows', workflowsRouter)
app.route(
  '/api/device',
  createDeviceHomeRouter((path, headers) => app.request(path, { headers }))
)

const prefix = `device-home-${crypto.randomUUID()}`
let admin: TestUser
let squadId: string

beforeAll(async () => {
  admin = await createTestAdmin({ prefix })
  const [squad] = await db
    .insert(squads)
    .values({ name: `${prefix}-squad`, purpose: 'device home test' })
    .returning()
  squadId = squad!.id
  await db.insert(workStreams).values([
    { squadId, title: 'Working', status: 'active' },
    { squadId, title: 'Finished', status: 'done' },
  ])
})

afterAll(async () => {
  await db.delete(squads).where(eq(squads.id, squadId))
  await cleanupTestRbac(prefix)
})

const get = async (path: string, token = admin.token) => app.request(path, { headers: authHeaders(token) })
const since = () => new Date(Date.now() - 24 * 3600 * 1000).toISOString()

describe('GET /api/device/home', () => {
  test('requires an authenticated identity', async () => {
    expect((await app.request('/api/device/home')).status).toBe(401)
  })

  test('answers with exactly what the separate routes answer, in one response', async () => {
    const after = since()
    const response = await get(`/api/device/home?finishedAfter=${encodeURIComponent(after)}&finishedLimit=7`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    const finishedPath = `/api/workstreams?statuses=done&limit=7&omitDescription=true&completedAfter=${encodeURIComponent(after)}`
    for (const [part, path] of [
      ['pending', '/api/actions/pending'],
      ['voice', '/api/voice/status'],
      ['publicUrl', '/api/public-url'],
    ] as const)
      expect(body[part]).toEqual(await (await get(path)).json())
    // Finished rows carry the time they were computed: compare which streams they are.
    const ids = (value: unknown) => (value as { items: Array<{ id: string }> }).items.map((item) => item.id)
    expect(ids(body.finished)).toEqual(ids(await (await get(finishedPath)).json()))
    expect(body.presence).toEqual(await (await get('/api/activity/presence?steps=1&order=canonical')).json())
    const titles = (body.finished as { items: Array<{ title: string }> }).items.map((item) => item.title)
    expect(titles).toContain('Finished')
    expect((body.presence as { streams: Array<{ title: string }> }).streams.map((s) => s.title)).toContain('Working')
  })

  test('leaves out what was not asked for and what the caller may not read', async () => {
    const plain = (await (await get('/api/device/home')).json()) as Record<string, unknown>
    expect(plain.finished).toBeNull() // no finishedAfter: the device's clock is not set yet
    expect(plain.presence).not.toBeNull()
    // Someone with no voice permission still gets Home; voice is just not offered.
    const nobody = await createTestUser({ prefix })
    const theirs = await get('/api/device/home', nobody.token)
    expect(theirs.status).toBe(200)
    const body = (await theirs.json()) as Record<string, unknown>
    expect(body.voice).toBeNull()
    expect(body.pending).toEqual([])
  })

  test('answers only the parts asked for', async () => {
    const body = (await (await get('/api/device/home?parts=pending')).json()) as Record<string, unknown>
    expect(Object.keys(body)).toEqual(['pending'])
    expect(body.pending).toEqual(await (await get('/api/actions/pending')).json())
    const two = (await (await get('/api/device/home?parts=presence,voice')).json()) as Record<string, unknown>
    expect(Object.keys(two).sort()).toEqual(['presence', 'voice'])
    // A caller without voice permission who asks only for voice is answered, with null.
    const nobody = await createTestUser({ prefix })
    const theirs = await get('/api/device/home?parts=voice', nobody.token)
    expect(theirs.status).toBe(200)
    expect(await theirs.json()).toEqual({ voice: null })
  })

  test('refuses a malformed query', async () => {
    for (const query of ['finishedAfter=yesterday', 'finishedLimit=0', 'finishedLimit=99', 'parts=streams', 'parts='])
      expect((await get(`/api/device/home?${query}`)).status).toBe(400)
  })
})

describe('GET /api/device/home briefs', () => {
  // The parts come from the routes that own them, so a stand-in for those routes shows the composition.
  const WS = '11111111-1111-4111-8111-111111111111'
  function standIn(pending: unknown[], briefStatus = 200, threadStatus = 200) {
    const asked: string[] = []
    const stub = new Hono()
    stub.use('*', identityMiddleware)
    stub.route(
      '/api/device',
      createDeviceHomeRouter((path) => {
        asked.push(path)
        if (path === '/api/actions/pending') return Response.json(pending)
        if (path.startsWith('/api/assistant/review-threads'))
          return threadStatus === 200
            ? Response.json(
                Object.fromEntries(
                  new URL(path, 'http://x').searchParams
                    .get('waits')!
                    .split(',')
                    .slice(0, 1)
                    .map((id) => [id, { conversationId: 'c1', unread: 2 }])
                )
              )
            : Response.json({ error: 'Forbidden' }, { status: threadStatus })
        if (path.includes('/brief?wait='))
          return briefStatus === 200
            ? Response.json({ version: 3, path })
            : Response.json({ error: 'no' }, { status: briefStatus })
        return Response.json({})
      })
    )
    return { asked, get: (path: string) => stub.request(path, { headers: authHeaders(admin.token) }) }
  }
  const review = (wait: string, workStreamId = WS) => ({
    id: `workstream-review:${workStreamId}:${wait}`,
    data: { workStreamId, waitId: wait },
  })

  test('carries the review brief of each pending action that names a wait, keyed by stream and wait', async () => {
    const { asked, get } = standIn([
      review('w1'),
      { id: 'agent-question:q1', data: { questionId: 'q1' } },
      review('w 2'),
    ])
    const body = (await (await get('/api/device/home?parts=pending,briefs')).json()) as {
      briefs: Record<string, { path: string }>
    }
    expect(Object.keys(body.briefs)).toEqual([`${WS}:w1`, `${WS}:w 2`])
    expect(body.briefs[`${WS}:w 2`]!.path).toBe(`/api/workflows/runs/${WS}/brief?wait=w%202`)
    expect(asked.filter((path) => path.includes('/brief')).length).toBe(2)
  })

  test('reads the pending list for briefs even when that list was not asked for, and leaves it out', async () => {
    const { asked, get } = standIn([review('w1')])
    const body = (await (await get('/api/device/home?parts=briefs')).json()) as Record<string, unknown>
    expect(Object.keys(body)).toEqual(['briefs'])
    expect(asked).toContain('/api/actions/pending')
  })

  test('carries no more than eight, and leaves out one its route refuses', async () => {
    const many = standIn(Array.from({ length: 12 }, (_, index) => review(`w${index}`)))
    const body = (await (await many.get('/api/device/home?parts=briefs')).json()) as { briefs: Record<string, unknown> }
    expect(Object.keys(body.briefs).length).toBe(8)
    const refused = standIn([review('w1')], 403)
    expect(((await (await refused.get('/api/device/home?parts=briefs')).json()) as { briefs: unknown }).briefs).toEqual(
      {}
    )
  })

  test('says which pending reviews have an Assistant thread, keyed like the briefs, from one request', async () => {
    const W1 = '22222222-2222-4222-8222-222222222222'
    const W2 = '33333333-3333-4333-8333-333333333333'
    const { asked, get } = standIn([review(W1), { id: 'agent-question:q1', data: { questionId: 'q1' } }, review(W2)])
    const body = (await (await get('/api/device/home?parts=threads')).json()) as Record<string, unknown>
    expect(body).toEqual({ threads: { [`${WS}:${W1}`]: { conversationId: 'c1', unread: 2 } } })
    expect(asked.filter((path) => path.startsWith('/api/assistant/review-threads'))).toEqual([
      `/api/assistant/review-threads?waits=${W1},${W2}`,
    ])
    // Nothing to ask about: no request. A caller the route refuses gets null.
    const none = standIn([review('not-a-uuid')])
    expect(await (await none.get('/api/device/home?parts=threads')).json()).toEqual({ threads: {} })
    expect(none.asked.some((path) => path.includes('review-threads'))).toBe(false)
    const refused = standIn([review(W1)], 200, 403)
    expect(await (await refused.get('/api/device/home?parts=threads')).json()).toEqual({ threads: null })
  })

  test('comes with everything by default', async () => {
    const body = (await (await get('/api/device/home')).json()) as Record<string, unknown>
    expect(body.briefs).toEqual({})
    expect(body.threads).toEqual({})
  })
})
