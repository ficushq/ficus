import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { digest, parseBundle } from './bundle'
import { createRunner } from './runner'
import { createApp } from './app'
import type { Transport } from './comparison'

import { fakeKey, fixture, operator, origin, owner } from './test-fixture'
const toolReply = { type: 'tool_use', id: 'toolu_fake', name: 'deliver', input: { target: 'fixture-origin' } }
const message = (content: unknown[], stop_reason = 'end_turn') => Response.json({ content, stop_reason })
const done = () => message([{ type: 'text', text: 'Synthetic final reply' }])

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})
function setup(provider: Transport = async () => done(), data: unknown = fixture) {
  const stateDir = mkdtempSync(join(tmpdir(), 'workspace-eval-test-'))
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }))
  let now = 0
  function boot() {
    const runner = createRunner({
      bundle: parseBundle(data),
      bundleDigest: digest(JSON.stringify(data)),
      stateDir,
      ttlMs: 1000,
      transport: provider,
      now: () => now,
    })
    cleanups.push(() => runner.shutdown())
    const app = createApp({ runner, origin, ownerDigest: digest(owner), operatorDigests: [digest(operator)] })
    const call = (route: string, role: string, method = 'GET', payload?: unknown, from = origin) =>
      app(
        new Request(`${origin}/${route}`, {
          method,
          headers: { 'x-app-auth': role, origin: from, 'content-type': 'application/json' },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        })
      )
    return {
      runner,
      call,
      set: (key = fakeKey) => call('owner/key', owner, 'POST', { key }),
      run: (payload: unknown = { job: fixture.id }) => call('operator/run', operator, 'POST', payload),
      status: () => call('operator/status', operator).then((r) => r.json()),
    }
  }
  return {
    ...boot(),
    boot,
    stateDir,
    advance: (ms: number) => {
      now += ms
    },
  }
}

test('admits only the operator and exact reviewed job identity; owner alone can manage credentials', async () => {
  const app = setup()
  expect((await app.call('owner/session', operator)).status).toBe(403)
  expect((await app.call('owner/key', operator, 'POST', { key: fakeKey })).status).toBe(403)
  expect((await app.call('operator/run', owner, 'POST', { job: fixture.id })).status).toBe(403)
  expect((await app.call('operator/status', '')).status).toBe(403)
  expect((await app.call('owner/key', owner, 'POST', { key: fakeKey }, 'https://other.example.test')).status).toBe(403)
  expect((await app.set('invalid')).status).toBe(400)
  expect((await app.run()).status).toBe(409)
  expect((await app.set()).status).toBe(204)
  expect((await app.run({ job: 'unreviewed' })).status).toBe(404)
  for (const extra of ['command', 'cwd', 'model', 'ref', 'prompt', 'path', 'url', 'remote']) {
    expect((await app.run({ job: fixture.id, [extra]: 'unapproved' })).status).toBe(400)
  }
  expect((await app.call('operator/status?ref=other', operator)).status).toBe(404)
  expect(JSON.stringify(await app.status())).not.toContain(fakeKey)
})

test('routes a fake live comparison through the fixed provider and publishes only finite rows', async () => {
  const calls: { url: string; payload: Record<string, unknown>; key: string | null; redirect?: RequestRedirect }[] = []
  const app = setup(async (url, options) => {
    const payload = JSON.parse(String(options?.body)) as Record<string, unknown>
    calls.push({
      url: String(url),
      payload,
      key: new Headers(options?.headers).get('x-api-key'),
      redirect: options?.redirect,
    })
    return calls.length === 2 ? message([toolReply], 'tool_use') : done()
  })
  expect((await app.set()).status).toBe(204)
  expect((await app.run()).status).toBe(202)
  expect((await app.run()).status).toBe(409)
  await app.runner.idle()
  const status = await app.status()
  expect(await (await app.call('owner/session', owner)).json()).toEqual({ loaded: false })
  expect(status).toMatchObject({
    state: 'complete',
    requests: 3,
    rows: [{ case: 'report-route', baseline: { missing_action: 1 }, candidate: { pass: 1 } }],
  })
  expect(calls.map((call) => call.payload.system)).toEqual([
    'Baseline exact prompt',
    'Candidate exact prompt',
    'Candidate exact prompt',
  ])
  expect(
    calls.every(
      (call) =>
        call.url === 'https://api.anthropic.com/v1/messages' && call.key === fakeKey && call.redirect === 'error'
    )
  ).toBe(true)
  expect(JSON.stringify(calls.map((call) => call.payload))).not.toContain(fakeKey)
  expect(JSON.stringify(status)).not.toContain(fakeKey)
  expect(JSON.stringify(status)).not.toContain('Baseline exact prompt')
  expect(JSON.stringify(status)).not.toContain('toolu_fake')
  expect(readdirSync(app.stateDir)).toEqual(['routing-demo.attempted'])
  expect(readFileSync(join(app.stateDir, 'routing-demo.attempted')).byteLength).toBe(0)
  app.runner.shutdown()
  const restarted = app.boot()
  expect(await restarted.status()).toMatchObject({ state: 'previously-attempted' })
  expect(await (await restarted.call('owner/session', owner)).json()).toEqual({ loaded: false })
  expect((await restarted.set()).status).toBe(409)
  expect((await restarted.run()).status).toBe(409)
})

test('clear and expiry remove the key; an unauthorized provider response is not retried or echoed', async () => {
  let requests = 0
  const app = setup(async () => {
    requests++
    return new Response(fakeKey, { status: 401 })
  })
  await app.set()
  app.advance(1000)
  expect((await app.run()).status).toBe(409)
  expect(await (await app.call('owner/session', owner)).json()).toEqual({ loaded: false })
  await app.set()
  expect((await app.call('owner/key', owner, 'DELETE')).status).toBe(204)
  expect((await app.run()).status).toBe(409)
  await app.set()
  expect((await app.run()).status).toBe(202)
  await app.runner.idle()
  expect(requests).toBe(1)
  expect(await (await app.call('owner/session', owner)).json()).toEqual({ loaded: false })
  expect(await app.status()).toMatchObject({ state: 'failed', reason: 'provider_auth', requests: 1 })
  expect(JSON.stringify(await app.status())).not.toContain(fakeKey)
})

test('abort terminates the active request and a rejected run remains spent', async () => {
  let signal: AbortSignal | null | undefined
  const app = setup(async (_url, options) => {
    signal = options?.signal
    return new Promise((_resolve, reject) =>
      signal?.addEventListener('abort', () => reject(new Error(fakeKey)), { once: true })
    )
  })
  await app.set()
  expect((await app.run()).status).toBe(202)
  expect((await app.call('operator/cancel', operator, 'POST')).status).toBe(204)
  await app.runner.idle()
  expect(signal?.aborted).toBe(true)
  expect(await app.status()).toMatchObject({ state: 'failed', reason: 'cancelled', requests: 1 })
  expect((await app.run()).status).toBe(409)
})

test('a reflected key, arbitrary provider error and oversized reply never escape into records or further turns', async () => {
  for (const provider of [
    async () => message([{ ...toolReply, input: { target: fakeKey } }], 'tool_use'),
    async () => new Response('x'.repeat(128 * 1024 + 1) + fakeKey),
    async () => {
      throw new Error(`Fake provider diagnostics ${fakeKey}`)
    },
  ]) {
    const app = setup(provider)
    await app.set()
    await app.run()
    await app.runner.idle()
    const status = await app.status()
    expect(status.state).toBe('failed')
    expect(['provider_protocol', 'provider_error']).toContain(status.reason)
    expect(status.requests).toBe(1)
    expect(JSON.stringify(status)).not.toContain(fakeKey)
  }
})

test('enforces the request budget across both refs with no fallback, and refuses substitutions', async () => {
  let sends = 0
  const app = setup(
    async () => {
      sends++
      return message([toolReply], 'tool_use')
    },
    {
      ...fixture,
      budget: { ...fixture.budget, requests: 2 },
    }
  )
  await app.set()
  await app.run()
  await app.runner.idle()
  expect(sends).toBe(2)
  expect(await app.status()).toMatchObject({ state: 'failed', reason: 'budget_exhausted', requests: 2 })
  expect((await app.run()).status).toBe(409)
  const wrongTarget = setup(async () =>
    message([{ ...toolReply, input: { target: 'real-sounding-recipient' } }], 'tool_use')
  )
  await wrongTarget.set()
  await wrongTarget.run()
  await wrongTarget.runner.idle()
  expect(await wrongTarget.status()).toMatchObject({
    state: 'complete',
    requests: 2,
    candidateMustFailures: 1,
    rows: [{ candidate: { unexpected_action: 1 } }],
  })
})

test('clear, deadline and key expiry abort in-flight requests without a second turn', async () => {
  for (const reason of ['cleared', 'deadline', 'expired'] as const) {
    const app = setup(
      async (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new Error(fakeKey)), { once: true })
        }),
      { ...fixture, budget: { ...fixture.budget, deadlineMs: 100 } }
    )
    await app.set()
    await app.run()
    if (reason === 'cleared') await app.call('owner/key', owner, 'DELETE')
    if (reason === 'expired') {
      app.advance(1000)
      expect(await (await app.call('owner/session', owner)).json()).toEqual({ loaded: false })
    }
    await app.runner.idle()
    expect(await app.status()).toMatchObject({ state: 'failed', reason, requests: 1 })
    expect((await app.run()).status).toBe(409)
  }
})

test('refuses missing budget and ambiguous fixture data before accepting a credential', () => {
  expect(() => parseBundle({ ...fixture, budget: null })).toThrow()
  expect(() => parseBundle({ ...fixture, tiers: ['unapproved'] })).toThrow()
  expect(() => parseBundle({ ...fixture, baseline: 'main' })).toThrow()
  expect(() => parseBundle({ ...fixture, candidateRef: 'refs/heads/local' })).toThrow()
  const scenario = fixture.cases[0]!
  expect(() =>
    parseBundle({
      ...fixture,
      cases: [{ ...scenario, fixtures: [...scenario.fixtures, { ...scenario.fixtures[0], id: 'ambiguous' }] }],
    })
  ).toThrow()
})

test('owner and operator page shells do not render a key intake field until role authentication', async () => {
  const app = setup()
  const html = await app.call('owner/', '')
  expect(html.headers.get('cache-control')).toContain('no-store')
  expect(html.headers.get('content-security-policy')).toContain("form-action 'none'")
  expect(await html.text()).not.toContain('Anthropic development key')
  expect(await (await app.call('operator/', '')).text()).not.toContain('Anthropic development key')
  for (const [url, headers] of [
    [`${origin}/owner/session`, { host: 'unapproved.example.test' }],
    [`${origin}/owner/session?key=${fakeKey}`, {}],
  ] as const) {
    const resp = await createApp({
      runner: app.runner,
      origin,
      ownerDigest: digest(owner),
      operatorDigests: [digest(operator)],
    })(new Request(url, { headers: new Headers({ 'x-app-auth': owner, ...headers } as Record<string, string>) }))
    expect(resp.status).toBe(404)
    expect(await resp.text()).not.toContain(fakeKey)
  }
})
