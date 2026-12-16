import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { digest } from './bundle'
import { createRunner } from './runner'
import { createApp } from './app'
import { MAX_MODEL_RESPONSE_BYTES, type Transport } from './provider'

import { fakeKey, operator, origin, owner, syntheticSystem, testRun } from './test-fixture'
import { V11 } from './v11-contract'
const toolReply = { type: 'tool_use', id: 'toolu_fake', name: 'deliver', input: { target: 'fixture-origin' } }
const message = (content: unknown[], stop_reason = 'end_turn') => Response.json({ content, stop_reason })
const done = () => message([{ type: 'text', text: 'Synthetic final reply' }])

// The key must outlive the whole job deadline, so tests use the shortest accepted lifetime.
const ttlMs = V11.budget.deadlineMs
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
function setup(
  provider: Transport = async () => done(),
  { run = testRun(), setRunTimeout }: Pick<Partial<Parameters<typeof createRunner>[0]>, 'run' | 'setRunTimeout'> = {}
) {
  const stateDir = mkdtempSync(join(tmpdir(), 'workspace-eval-test-'))
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }))
  let now = 0
  function boot() {
    const runner = createRunner({
      run,
      setRunTimeout,
      bundleDigest: digest(JSON.stringify(V11)),
      stateDir,
      ttlMs,
      transport: provider,
      now: () => now,
    })
    cleanups.push(async () => {
      runner.shutdown()
      await runner.idle()
    })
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
      run: (payload: unknown = { job: V11.jobId }) => call('operator/run', operator, 'POST', payload),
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
  expect((await app.call('operator/run', owner, 'POST', { job: V11.jobId })).status).toBe(403)
  expect((await app.call('operator/status', '')).status).toBe(403)
  expect((await app.call('owner/key', owner, 'POST', { key: fakeKey }, 'https://other.example.test')).status).toBe(403)
  expect((await app.set('invalid')).status).toBe(400)
  expect((await app.run()).status).toBe(409)
  expect((await app.set()).status).toBe(204)
  expect((await app.run({ job: 'unreviewed' })).status).toBe(404)
  for (const extra of ['command', 'cwd', 'model', 'ref', 'prompt', 'path', 'url', 'remote']) {
    expect((await app.run({ job: V11.jobId, [extra]: 'unapproved' })).status).toBe(400)
  }
  expect((await app.call('operator/status?ref=other', operator)).status).toBe(404)
  expect(JSON.stringify(await app.status())).not.toContain(fakeKey)
})

test('the broker uses only the fixed provider and exposes the comparison table, never its wire data', async () => {
  const calls: { url: string; payload: Record<string, unknown>; key: string | null; redirect?: RequestRedirect }[] = []
  const app = setup(
    async (url, options) => {
      const payload = JSON.parse(String(options?.body)) as Record<string, unknown>
      calls.push({
        url: String(url),
        payload,
        key: new Headers(options?.headers).get('x-api-key'),
        redirect: options?.redirect,
      })
      return message([toolReply], 'tool_use')
    },
    { run: testRun(3) }
  )
  expect((await app.set()).status).toBe(204)
  expect((await app.run()).status).toBe(202)
  expect((await app.run()).status).toBe(409)
  await app.runner.idle()
  const status = await app.status()
  expect(await (await app.call('owner/session', owner)).json()).toEqual({ loaded: false })
  expect(status).toMatchObject({
    state: 'complete',
    requests: 3,
    comparison: { schemaVersion: 1, artifact: 'comparison-table', harnessCommit: V11.harnessCommit, plannedRuns: 132 },
  })
  expect(calls.map((call) => call.payload.system)).toEqual(Array(3).fill(syntheticSystem))
  expect(
    calls.every(
      (call) =>
        call.url === 'https://api.anthropic.com/v1/messages' && call.key === fakeKey && call.redirect === 'error'
    )
  ).toBe(true)
  expect(JSON.stringify(calls.map((call) => call.payload))).not.toContain(fakeKey)
  expect(JSON.stringify(status)).not.toContain(fakeKey)
  expect(JSON.stringify(status)).not.toContain(syntheticSystem)
  expect(JSON.stringify(status)).not.toContain('toolu_fake')
  expect(readdirSync(app.stateDir)).toEqual([`${V11.jobId}.attempted`])
  expect(readFileSync(join(app.stateDir, `${V11.jobId}.attempted`)).byteLength).toBe(0)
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
  app.advance(ttlMs)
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
    async () => new Response('x'.repeat(MAX_MODEL_RESPONSE_BYTES + 1) + fakeKey),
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

test('enforces the pinned comparison request budget even if the worker requests another turn', async () => {
  let sends = 0
  const app = setup(
    async () => {
      sends++
      return done()
    },
    { run: testRun(V11.budget.requests + 1) }
  )
  await app.set()
  await app.run()
  await app.runner.idle()
  expect(sends).toBe(V11.budget.requests)
  expect(await app.status()).toMatchObject({
    state: 'failed',
    reason: 'budget_exhausted',
    requests: V11.budget.requests,
  })
  expect((await app.run()).status).toBe(409)
})

test('clear, deadline and key expiry abort in-flight requests without a second turn', async () => {
  for (const reason of ['cleared', 'deadline', 'expired'] as const) {
    let expireDeadline: (() => void) | undefined
    const app = setup(
      async (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new Error(fakeKey)), { once: true })
        }),
      {
        setRunTimeout: (expire, ms) => {
          expect(ms).toBe(V11.budget.deadlineMs)
          expireDeadline = expire
          return setTimeout(expire, ms)
        },
      }
    )
    await app.set()
    await app.run()
    if (reason === 'deadline') {
      expect(expireDeadline).toBeDefined()
      expireDeadline!()
    }
    if (reason === 'cleared') await app.call('owner/key', owner, 'DELETE')
    if (reason === 'expired') {
      app.advance(ttlMs)
      expect(await (await app.call('owner/session', owner)).json()).toEqual({ loaded: false })
    }
    await app.runner.idle()
    expect(await app.status()).toMatchObject({ state: 'failed', reason, requests: 1 })
    expect((await app.run()).status).toBe(409)
  }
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

test('a key that cannot outlive the three-hour deadline is refused at startup and at admission', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'workspace-eval-ttl-test-'))
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }))
  for (const short of [1000, V11.budget.deadlineMs - 1])
    expect(() =>
      createRunner({ run: testRun(), bundleDigest: digest(JSON.stringify(V11)), stateDir, ttlMs: short })
    ).toThrow('Invalid key lifetime')
  const app = setup()
  expect((await app.set()).status).toBe(204)
  app.advance(1)
  expect((await app.run()).status).toBe(409)
  expect(await (await app.call('owner/session', owner)).json()).toEqual({ loaded: true })
  expect(readdirSync(app.stateDir)).toEqual([])
  expect(await app.status()).toMatchObject({ state: 'idle' })
  expect((await app.set()).status).toBe(204)
  expect((await app.run()).status).toBe(202)
})

test('concurrent turns share one request ceiling and the status names the reviewed tiers', async () => {
  let open = 0
  let peak = 0
  const app = setup(
    async () => {
      peak = Math.max(peak, ++open)
      await Bun.sleep(5)
      open--
      return done()
    },
    { run: testRun(V11.budget.requests + 3, V11.concurrency) }
  )
  await app.set()
  await app.run()
  await app.runner.idle()
  expect(peak).toBe(V11.concurrency)
  expect(await app.status()).toMatchObject({
    state: 'failed',
    reason: 'budget_exhausted',
    requests: V11.budget.requests,
    job: V11.jobId,
    baseline: V11.baselineCommit,
    candidate: V11.candidateCommit,
    tierModels: {
      fast: 'anthropic:claude-sonnet-5-5:medium',
      standard: 'anthropic:claude-opus-5-5:medium',
      deep: 'anthropic:claude-opus-5-5:high',
    },
    repeats: 3,
    plannedRuns: 132,
    concurrency: 3,
    deadlineMs: 3 * 60 * 60 * 1000,
    requestCeiling: 1332,
  })
})

test('a reply cut off at the output limit keeps its tool calls, but mismatched stop reasons are refused', async () => {
  const app = setup(async () => message([toolReply], 'max_tokens'), { run: testRun(2) })
  await app.set()
  await app.run()
  await app.runner.idle()
  expect(await app.status()).toMatchObject({ state: 'complete', requests: 2 })
  for (const [content, stop] of [
    [[toolReply], 'end_turn'],
    [[{ type: 'text', text: 'Synthetic final reply' }], 'tool_use'],
    [[{ type: 'text', text: 'Synthetic final reply' }], 'refusal'],
  ] as const) {
    const refused = setup(async () => message([...content], stop))
    await refused.set()
    await refused.run()
    await refused.runner.idle()
    expect(await refused.status()).toMatchObject({ state: 'failed', reason: 'provider_protocol', requests: 1 })
  }
})
