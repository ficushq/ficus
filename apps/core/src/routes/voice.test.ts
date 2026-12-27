import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { getSettingsStore } from '../services/settings'
import { voiceSessionRouter } from './voice-session'
import { Hono } from 'hono'
import { createTranscribeRouter } from './transcribe'
import { voiceRouter } from './voice'
import { identityMiddleware } from '../middleware'
import { authHeaders, cleanupTestRbac, createTestAdmin, createTestUser, type TestUser } from '../test-utils'
import { resetSecretStore } from '../services/secrets'
import { assignRole, createTestRole } from '../test-utils/rbac'
import { usersRouter } from './users'

function buildApp() {
  const app = new Hono()
  app.use('/api/*', identityMiddleware)
  app.route('/api/voice', voiceRouter)
  return app
}

async function getStatus(token?: string) {
  return buildApp().request('/api/voice/status', {
    headers: token ? authHeaders(token) : {},
  })
}

const prefix = `voice-status-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
let admin: TestUser
let unprivileged: TestUser
const originalKey = process.env.OPENAI_API_KEY

/** The store reads process.env as its fallback source, so drive it from there. */
function setOpenAIKey(value: string | undefined) {
  if (value === undefined) delete process.env.OPENAI_API_KEY
  else process.env.OPENAI_API_KEY = value
  resetSecretStore()
}

beforeAll(async () => {
  admin = await createTestAdmin({ prefix, canonicalAdmin: true })
  unprivileged = await createTestUser({ prefix })
})

afterEach(() => setOpenAIKey(originalKey))

afterAll(async () => {
  setOpenAIKey(originalKey)
  await cleanupTestRbac(prefix)
})

describe('GET /api/voice/status', () => {
  test('reports enabled when an OpenAI key is configured', async () => {
    setOpenAIKey('sk-test-abcdef123456')

    const res = await getStatus(admin.token)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ enabled: true, transcriptionEnabled: true, realtimeEnabled: true })
  })

  test('reports disabled when no OpenAI key is configured', async () => {
    setOpenAIKey(undefined)

    const res = await getStatus(admin.token)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ enabled: false, transcriptionEnabled: false, realtimeEnabled: false })
  })

  test('treats an empty or whitespace-only key as absent', async () => {
    // A key set to '' would otherwise bring the microphone back and let it fail
    // silently — the exact problem this endpoint exists to prevent.
    setOpenAIKey('')
    expect(await (await getStatus(admin.token)).json()).toEqual({
      enabled: false,
      transcriptionEnabled: false,
      realtimeEnabled: false,
    })

    setOpenAIKey('   \t\n ')
    expect(await (await getStatus(admin.token)).json()).toEqual({
      enabled: false,
      transcriptionEnabled: false,
      realtimeEnabled: false,
    })
  })

  test('never leaks the key, its length, or any prefix of it', async () => {
    setOpenAIKey('sk-super-secret-value')

    const body = await (await getStatus(admin.token)).text()

    expect(body).toBe('{"enabled":true,"transcriptionEnabled":true,"realtimeEnabled":true}')
    expect(body).not.toContain('sk-')
    expect(body).not.toContain('secret')
    expect(Object.keys(JSON.parse(body))).toEqual(['enabled', 'transcriptionEnabled', 'realtimeEnabled'])
  })

  test('requires an identity and a voice-capable permission', async () => {
    setOpenAIKey('sk-test-abcdef123456')

    expect((await getStatus()).status).toBe(401)
    expect((await getStatus(unprivileged.token)).status).toBe(403)
  })

  test('is mounted on the real app', async () => {
    // A router that is written but never wired into index.ts typechecks fine and
    // passes every test above, while the client silently 404s in production.
    const { app } = await import('../index')

    expect(app.routes.some((route) => route.method === 'GET' && route.path === '/api/voice/status')).toBe(true)
  })
})

test('realtime can be disabled without disabling transcription, and sessions are rejected', async () => {
  setOpenAIKey('sk-test-feature-control')
  const store = getSettingsStore()
  const previous = store.getStoredValue('ASSISTANT_REALTIME_ENABLED')
  try {
    await store.set('ASSISTANT_REALTIME_ENABLED', 'false')
    expect(await (await getStatus(admin.token)).json()).toEqual({
      enabled: true,
      transcriptionEnabled: true,
      realtimeEnabled: false,
    })
    const app = new Hono()
    app.use('*', identityMiddleware)
    app.route('/api/voice-session', voiceSessionRouter)
    const response = await app.request('/api/voice-session', { method: 'POST', headers: authHeaders(admin.token) })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'Realtime assistant is disabled in Settings → Assistant & Memory.' })
  } finally {
    if (previous === undefined) await store.delete('ASSISTANT_REALTIME_ENABLED')
    else await store.set('ASSISTANT_REALTIME_ENABLED', previous)
  }
})

describe('POST /api/voice-session when the call cannot go ahead', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  /** Starts a call; `create` stands in for OpenAI creating it. Returns the answer and the calls hung up. */
  async function startCall(token: string, create: () => Response | Promise<Response>) {
    setOpenAIKey('sk-test-voice-call')
    const hungUp: string[] = []
    globalThis.fetch = (async (url: string) => {
      if (!String(url).endsWith('/hangup')) return create()
      hungUp.push(String(url))
      return new Response(null, { status: 200 })
    }) as unknown as typeof fetch
    const app = new Hono().use('*', identityMiddleware)
    app.route('/api/voice-session', voiceSessionRouter)
    const body = new FormData()
    body.set('sdp', 'v=0')
    const response = await app.request('/api/voice-session', { method: 'POST', headers: authHeaders(token), body })
    return { response, hungUp }
  }

  test('answers 403 and hangs up when the role is removed while OpenAI creates the call', async () => {
    const user = await createTestUser({ prefix })
    const role = await createTestRole({ prefix, permissions: ['ai:voice'] })
    const assignmentId = await assignRole({ userId: user.id, roleId: role.id, scope: 'system' })
    const { response, hungUp } = await startCall(user.token, async () => {
      const users = new Hono().use('*', identityMiddleware)
      users.route('/api/users', usersRouter)
      const path = `/api/users/${user.id}/roles/${assignmentId}`
      expect((await users.request(path, { method: 'DELETE', headers: authHeaders(admin.token) })).status).toBe(204)
      return new Response('v=0', { headers: { Location: '/v1/realtime/calls/rtc_1' } })
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'You no longer have access to this.' })
    expect(hungUp).toEqual(['https://api.openai.com/v1/realtime/calls/rtc_1/hangup'])
  })

  test('OpenAI refusing the key is not the person losing access', async () => {
    for (const [upstream, answered] of [
      [401, 502],
      [403, 502],
      [429, 429],
    ] as const) {
      const { response } = await startCall(admin.token, () => new Response('refused', { status: upstream }))
      expect(response.status).toBe(answered)
      expect(await response.text()).toBe('refused')
    }
  })
})

test('disabled dictation rejects uploads before reading audio or calling the provider, independently of realtime', async () => {
  setOpenAIKey('sk-test-feature-control')
  const store = getSettingsStore()
  const previous = store.getStoredValue('TRANSCRIPTION_ENABLED')
  let calls = 0
  const app = new Hono().use('*', identityMiddleware)
  app.route(
    '/api/transcribe',
    createTranscribeRouter(async () => {
      calls++
      return { text: 'hello' }
    })
  )
  try {
    await store.set('TRANSCRIPTION_ENABLED', 'false')
    expect(await (await getStatus(admin.token)).json()).toEqual({
      enabled: true,
      transcriptionEnabled: false,
      realtimeEnabled: true,
    })
    const response = await app.request('/api/transcribe', { method: 'POST', headers: authHeaders(admin.token) })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'Voice dictation is disabled in Settings → Assistant & Memory.' })
    expect(calls).toBe(0)
    expect(
      (await app.request('/api/transcribe', { method: 'POST', headers: authHeaders(unprivileged.token) })).status
    ).toBe(403)
    await store.set('TRANSCRIPTION_ENABLED', 'true')
    const form = new FormData()
    form.append('audio', new File(['audio'], 'voice.webm', { type: 'audio/webm' }))
    const enabled = await app.request('/api/transcribe', {
      method: 'POST',
      headers: authHeaders(admin.token),
      body: form,
    })
    expect(enabled.status).toBe(200)
    expect(calls).toBe(1)
  } finally {
    if (previous === undefined) await store.delete('TRANSCRIPTION_ENABLED')
    else await store.set('TRANSCRIPTION_ENABLED', previous)
  }
})
