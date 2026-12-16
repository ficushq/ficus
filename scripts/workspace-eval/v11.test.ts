import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from './app'
import { digest } from './bundle'
import type { Transport } from './provider'
import { createRunner } from './runner'
import { serve } from './server'
import { fakeKey, operator, origin, owner, pinnedRepo as repo, workerResult } from './test-fixture'
import { comparisonReady, prepareV11 } from './v11'
import { comparisonReport, renderTable, V11, V11_SCENARIOS, V11_TIERS } from './v11-contract'
import { scriptedProvider, VERIFICATION_KEY } from './verification'

const jobPath = join(import.meta.dir, 'v11-job.json')
const pin = digest(readFileSync(jobPath))
const v10Manifest = {
  schemaVersion: 1,
  jobId: 'assistant-routing-diagnostic-v10',
  repository: 'ficushq/ficus',
  baselineCommit: '91ddf16f52c0dce894780be18d84a550807ffa35',
  candidateCommit: '4bc9bd4f29315c28a3f3cdf9b49a02a6bdfbf60f',
  candidateRef: 'refs/remotes/origin/work/6dc949d2-a317-4124-85d9-2de46c860a04',
  harnessCommit: '4bc9bd4f29315c28a3f3cdf9b49a02a6bdfbf60f',
  harnessRevision: '2026-12-15-routing-diagnostic-v10',
  scenarios: ['assistant-inquiry-reply', 'automerge-command'],
  effectiveTiers: { 'assistant-inquiry-reply': 'standard', 'automerge-command': 'standard' },
  repeatPerRef: 1,
  concurrency: 1,
  plannedRuns: 4,
  budget: { requests: 40, outputTokensPerRequest: 4096, deadlineMs: 300000 },
}

test('pinned worker blocks sockets and subprocesses without using any real network', () => {
  const check = `import {sealWorker} from './isolation.ts';
    import net from 'node:net'; import {spawnSync} from 'node:child_process';
    sealWorker();
    if (spawnSync('/bin/true').status === 0) process.exit(2);
    const server = net.createServer();
    server.once('listening', () => { process.exitCode = 3; server.close() });
    server.once('error', () => {});
    server.listen(0, '127.0.0.1');`
  const result = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '-e', check], {
    cwd: import.meta.dir,
    env: {},
    timeout: 1500,
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
})

test('the comparison table is byte-for-byte the pinned renderComparison and recomputes the pass rule', async () => {
  const { compareRuns, renderComparison } = await import(join(repo, 'apps/core/src/services/agent-evals/run.ts'))
  const regressed = [1, 2, 3].map((repeat) => `assistant-owned-inquiry:candidate:${repeat}`)
  for (const failing of [[], ['cli-discovery:base:2', 'paused-wait:candidate:1', 'paused-wait:base:1'], regressed]) {
    const result = workerResult(failing)
    // The fixture is exactly what the pinned compareRuns returns for those runs.
    const recorded = result.runs.map((run) => ({ ...run, verdict: { pass: run.passed, reason: 'withheld' } }))
    expect(result.comparison).toEqual(
      compareRuns(
        V11_SCENARIOS.map(({ name, must }) => ({ name, must })),
        recorded.filter((run) => run.variant === 'base'),
        recorded.filter((run) => run.variant === 'candidate')
      )
    )
    const report = comparisonReport(result)
    expect(renderTable(report)).toBe(renderComparison(result.comparison, V11.baselineCommit, V11.candidateCommit))
    expect(report.markdown).toContain(renderTable(report))
    expect(report.failedRuns).toHaveLength(failing.length)
    expect(report.rows.map((row) => row.scenario)).toEqual(result.comparison.rows.map((row) => row.scenario))
  }
  expect(comparisonReport(workerResult(regressed))).toMatchObject({
    result: 'regression',
    exitStatus: 1,
    failures: [
      'anthropic:claude-sonnet-5-5:medium: must scenario assistant-owned-inquiry passed 0 times, down from 3',
      'anthropic:claude-sonnet-5-5:medium: 3 passing runs in total, down from 6',
    ],
  })
  // The worker cannot smuggle text, other models, repeats, scenarios or inconsistent counts into the artifact.
  const tamper: ((value: ReturnType<typeof workerResult>) => void)[] = [
    (value) => (value.runs[0]!.model = V11_TIERS.standard.spec),
    (value) => (value.runs[0]!.repeat = 4),
    (value) => (value.runs[0]!.scenario = 'unreviewed'),
    (value) => value.runs.pop(),
    (value) => ((value.runs[0] as Record<string, unknown>).reason = 'model output'),
    (value) => (value.comparison.rows[0]!.old.passed = 2),
    (value) => (value.comparison.rows[0]!.must = false),
    (value) => (value.comparison.totals[V11_TIERS.deep.spec]!.new = 0),
    (value) => value.comparison.failures.push('model output'),
    (value) => ((value as Record<string, unknown>).candidate = 'f'.repeat(40)),
    (value) => ((value as Record<string, unknown>).trace = []),
  ]
  for (const change of tamper) {
    const value = workerResult()
    change(value)
    expect(() => comparisonReport(value)).toThrow()
  }
})

test('the broker accepts the table only after a request for every planned run and none in flight', () => {
  for (const sequence of [0, 1, 131]) expect(comparisonReady(sequence, 0)).toBe(false)
  expect(comparisonReady(V11.plannedRuns, 0)).toBe(true)
  expect(comparisonReady(V11.budget.requests, 0)).toBe(true)
  expect(comparisonReady(V11.plannedRuns, 1)).toBe(false)
})

function harness(options: {
  transport: Transport
  setRunTimeout?: Parameters<typeof createRunner>[0]['setRunTimeout']
}) {
  const prepared = prepareV11(jobPath, pin, repo)
  const stateDir = mkdtempSync(join(tmpdir(), 'workspace-eval-v11-test-'))
  const runner = createRunner({
    bundleDigest: pin,
    run: prepared.execute,
    stateDir,
    // The key must outlive the deadline at admission, so allow time for the owner-to-operator handoff.
    ttlMs: V11.budget.deadlineMs + 10 * 60 * 1000,
    transport: options.transport,
    verificationKey: VERIFICATION_KEY,
    ...(options.setRunTimeout ? { setRunTimeout: options.setRunTimeout } : {}),
  })
  const app = createApp({ runner, origin, ownerDigest: digest(owner), operatorDigests: [digest(operator)] })
  const call = (path: string, token: string, body?: unknown) =>
    app(
      new Request(`${origin}/${path}`, {
        headers: { 'x-app-auth': token, 'content-type': 'application/json' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      })
    )
  return {
    runner,
    call,
    stateDir,
    status: async () => (await call('operator/status', operator)).json(),
    // The worker's private snapshot directory, removed when the job settles.
    sources: () =>
      readdirSync(tmpdir()).filter((name) => name.startsWith('workspace-eval-v11-') && !name.includes('test')),
    async close() {
      runner.shutdown()
      await runner.idle()
      prepared.clean()
      rmSync(stateDir, { recursive: true, force: true })
    },
  }
}

type Wire = { url: string; body: Record<string, unknown>; key: string | null }
function observed() {
  const wires: Wire[] = []
  let open = 0
  let peak = 0
  const wrap =
    (transport: Transport): Transport =>
    async (url, options) => {
      wires.push({ url, body: JSON.parse(String(options.body)), key: new Headers(options.headers).get('x-api-key') })
      peak = Math.max(peak, ++open)
      try {
        // Let concurrent jobs overlap so the concurrency ceiling is observable.
        await Bun.sleep(1)
        return await transport(url, options)
      } finally {
        open--
      }
    }
  return { wires, wrap, peak: () => peak }
}

test('admits the one comparison once, runs all 132 pinned scenario runs and exposes only the table', async () => {
  const watch = observed()
  const app = harness({ transport: watch.wrap(scriptedProvider()) })
  try {
    expect((await app.call('owner/key', owner, { key: fakeKey })).status).toBe(400)
    expect((await app.call('operator/run', operator, { job: V11.jobId })).status).toBe(409)
    expect((await app.call('owner/key', owner, { key: VERIFICATION_KEY })).status).toBe(204)
    expect((await app.call('operator/run', operator, { job: 'assistant-routing-diagnostic-v10' })).status).toBe(404)
    expect((await app.call('operator/run', owner, { job: V11.jobId })).status).toBe(403)
    expect(watch.wires).toHaveLength(0)
    expect((await app.call('operator/run', operator, { job: V11.jobId })).status).toBe(202)
    expect((await app.call('operator/run', operator, { job: V11.jobId })).status).toBe(409)
    await app.runner.idle()
    const status = await app.status()
    expect(status.state).toBe('complete')
    const { comparison } = status
    // One tool call and one final reply per run, as the README's verification step expects.
    expect(status.requests).toBe(264)
    expect(status.requests).toBe(watch.wires.length)
    expect(status.requests).toBeLessThanOrEqual(V11.budget.requests)
    expect(watch.peak()).toBe(V11.concurrency)
    expect(comparison).toMatchObject({
      schemaVersion: 1,
      artifact: 'comparison-table',
      harnessRevision: V11.harnessRevision,
      harnessCommit: V11.harnessCommit,
      base: V11.baselineCommit,
      candidate: V11.candidateCommit,
      repeatPerRef: 3,
      plannedRuns: 132,
    })
    expect(comparison.rows).toHaveLength(22)
    expect(comparison.rows.map((row: { scenario: string }) => row.scenario).sort()).toEqual(
      V11_SCENARIOS.map(({ name }) => name).sort()
    )
    for (const row of comparison.rows) {
      const expected = V11_SCENARIOS.find(({ name }) => name === row.scenario)!
      expect(row).toMatchObject({ tier: expected.tier, model: V11_TIERS[expected.tier].spec, must: expected.must })
      expect(row.base.runs + row.candidate.runs).toBe(6)
    }
    expect(comparison.totals.map((total: { runs: number }) => total.runs)).toEqual([6, 54, 6])
    expect(Object.keys(status).sort()).toEqual(
      [
        'baseline',
        'bundleDigest',
        'candidate',
        'comparison',
        'concurrency',
        'deadlineMs',
        'harness',
        'job',
        'mode',
        'plannedRuns',
        'protocol',
        'repeats',
        'requestCeiling',
        'requests',
        'state',
        'tierModels',
      ].sort()
    )
    expect(Object.keys(comparison).sort()).toEqual(
      [
        'artifact',
        'base',
        'candidate',
        'exitStatus',
        'failedRuns',
        'failures',
        'harnessCommit',
        'harnessRevision',
        'markdown',
        'plannedRuns',
        'repeatPerRef',
        'result',
        'rows',
        'schemaVersion',
        'tierModels',
        'totals',
      ].sort()
    )

    // Every request went only to the fixed endpoint with the tier's reviewed model and limits.
    const byModel = new Map<string, number>()
    for (const wire of watch.wires) {
      expect(wire.url).toBe('https://api.anthropic.com/v1/messages')
      expect(wire.key).toBe(VERIFICATION_KEY)
      expect(wire.body.max_tokens).toBe(16000)
      expect(wire.body.thinking).toEqual({ type: 'adaptive' })
      const effort = (wire.body.output_config as { effort: string }).effort
      byModel.set(`${wire.body.model}:${effort}`, (byModel.get(`${wire.body.model}:${effort}`) ?? 0) + 1)
    }
    expect([...byModel.keys()].sort()).toEqual(
      ['claude-opus-5-5:high', 'claude-opus-5-5:medium', 'claude-sonnet-5-5:medium'].sort()
    )
    expect(JSON.stringify(watch.wires.map(({ body }) => body))).not.toContain(VERIFICATION_KEY)

    // No prompts, tool data, model text, traces or grader reasons reach the operator.
    const visible = JSON.stringify(status)
    const system = String(watch.wires[0]!.body.system)
    expect(visible).not.toContain(system.slice(0, 200))
    expect(visible).not.toMatch(/Synthetic final reply|toolu_|"trace"|"verdict"|"reason"|"command"|pwd|sk-ant-/)
    expect(await (await app.call('owner/session', owner)).json()).toEqual({ loaded: false })
    expect(readdirSync(app.stateDir)).toEqual([`${V11.jobId}.attempted`])
    expect(readFileSync(join(app.stateDir, `${V11.jobId}.attempted`)).byteLength).toBe(0)
    expect(app.sources()).toEqual([])
    expect((await app.call('owner/key', owner, { key: VERIFICATION_KEY })).status).toBe(409)
    expect((await app.call('operator/run', operator, { job: V11.jobId })).status).toBe(409)
  } finally {
    await app.close()
  }
}, 600000) // 132 pinned scenario runs over the scripted transport; no DB or provider access.

test('every run using its full step limit fits exactly within the 1,332-request budget', async () => {
  const watch = observed()
  const app = harness({ transport: watch.wrap(scriptedProvider({ maxSteps: true })) })
  try {
    await app.call('owner/key', owner, { key: VERIFICATION_KEY })
    expect((await app.call('operator/run', operator, { job: V11.jobId })).status).toBe(202)
    await app.runner.idle()
    const status = await app.status()
    expect(status).toMatchObject({ state: 'complete', requests: V11.budget.requests })
    expect(watch.wires).toHaveLength(V11.budget.requests)
    expect(watch.peak()).toBe(V11.concurrency)
    expect(status.comparison.rows).toHaveLength(22)
  } finally {
    await app.close()
  }
}, 900000)

for (const stop of ['deadline', 'provider_error', 'cancelled'] as const)
  test(`a ${stop} stop mid-run settles cleanly with no partial table`, async () => {
    let expire: (() => void) | undefined
    let deadlineMs: number | undefined
    const scripted = scriptedProvider()
    const watch = observed()
    const stopAt = 40
    let sent = 0
    const app: ReturnType<typeof harness> = harness({
      transport: watch.wrap(async (url, options) => {
        if (++sent === stopAt) {
          if (stop === 'deadline') expire!()
          if (stop === 'cancelled') expect(app.runner.cancel()).toBe(204)
          if (stop === 'provider_error') return new Response('Synthetic upstream failure', { status: 529 })
        }
        return scripted(url, options)
      }),
      setRunTimeout: (callback, ms) => {
        deadlineMs = ms
        expire = callback
        return setTimeout(() => {}, 0)
      },
    })
    try {
      await app.call('owner/key', owner, { key: VERIFICATION_KEY })
      expect((await app.call('operator/run', operator, { job: V11.jobId })).status).toBe(202)
      await app.runner.idle()
      expect(deadlineMs).toBe(10800000)
      const status = await app.status()
      expect(status).toMatchObject({ state: 'failed', reason: stop })
      expect(status.requests).toBeGreaterThanOrEqual(stopAt)
      expect(status.requests).toBeLessThanOrEqual(stopAt + V11.concurrency)
      expect(status.comparison).toBeUndefined()
      expect(JSON.stringify(status)).not.toMatch(/Synthetic|toolu_|sk-ant-/)
      expect(await (await app.call('owner/session', owner)).json()).toEqual({ loaded: false })
      expect(app.sources()).toEqual([])
      const settled = watch.wires.length
      await Bun.sleep(50)
      expect(watch.wires.length).toBe(settled)
      expect((await app.call('operator/run', operator, { job: V11.jobId })).status).toBe(409)
    } finally {
      await app.close()
    }
  }, 120000)

test('startup refuses any other manifest and serves only fake intake over loopback HTTP', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'workspace-eval-v11-launch-test-'))
  let server: ReturnType<typeof serve> | undefined
  try {
    expect(() => prepareV11(jobPath, 'a'.repeat(64), repo)).toThrow('Unapproved comparison')
    const other = join(stateDir, 'unapproved.json')
    for (const value of [
      v10Manifest,
      { ...V11, candidateCommit: 'f'.repeat(40) },
      { ...V11, baselineCommit: '91ddf16f52c0dce894780be18d84a550807ffa35' },
      { ...V11, scenarios: V11.scenarios.slice(1) },
      { ...V11, repeatPerRef: 1 },
      { ...V11, plannedRuns: 44 },
      { ...V11, concurrency: 6 },
      { ...V11, tierModels: { ...V11.tierModels, fast: V11.tierModels.standard } },
      { ...V11, effectiveTiers: { ...V11.effectiveTiers, 'readable-handoff': 'deep' } },
      { ...V11, budget: { ...V11.budget, requests: 1333 } },
      { ...V11, budget: { ...V11.budget, outputTokensPerRequest: 32000 } },
      { ...V11, budget: { ...V11.budget, deadlineMs: 4 * 60 * 60 * 1000 } },
      { ...V11, options: { record: true } },
    ]) {
      const unapproved = JSON.stringify(value)
      writeFileSync(other, unapproved)
      expect(() => prepareV11(other, digest(unapproved), repo)).toThrow('Unapproved comparison')
    }
    const config = join(stateDir, 'launch.json')
    const launch = {
      origin,
      ownerDigest: digest(owner),
      operatorDigests: [digest(operator)],
      repo,
      bundle: jobPath,
      bundleDigest: pin,
      stateDir,
      ttlMs: V11.budget.deadlineMs + 10 * 60 * 1000,
    }
    writeFileSync(config, JSON.stringify({ ...launch, ttlMs: 60000 }))
    expect(() => serve(config, 0, '/', true)).toThrow('Invalid key lifetime')
    expect(existsSync(join(stateDir, `${V11.jobId}.attempted`))).toBe(false)
    writeFileSync(config, JSON.stringify(launch))
    server = serve(config, 0, '/', true)
    const port = server.port
    const call = (path: string, capability: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${port}/${path}`, {
        headers: { host: new URL(origin).host, 'x-app-auth': capability, 'content-type': 'application/json' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(5000),
      })
    expect(await (await call('owner/', '')).text()).toContain('Verification mode')
    expect(await (await call('operator/status', operator)).json()).toMatchObject({
      state: 'idle',
      mode: 'fake-only',
      job: V11.jobId,
      requestCeiling: 1332,
    })
    expect((await call('operator/run', operator, { job: V11.jobId })).status).toBe(409)
    expect((await call('owner/key', operator, { key: VERIFICATION_KEY })).status).toBe(403)
    expect((await call('owner/key', owner, { key: fakeKey })).status).toBe(400)
    expect((await call('owner/key', owner, { key: VERIFICATION_KEY })).status).toBe(204)
    expect((await call('operator/run', owner, { job: V11.jobId })).status).toBe(403)
    expect(await (await call('owner/session', owner)).json()).toEqual({ loaded: true })
  } finally {
    await server?.stop()
    rmSync(stateDir, { recursive: true, force: true })
  }
}, 30000)
