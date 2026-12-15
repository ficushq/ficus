import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from './app'
import { digest } from './bundle'
import { createRunner } from './runner'
import { serve } from './server'
import { fakeKey, operator, origin, owner } from './test-fixture'
import { prepareV10 } from './v10'
import { V10, V10_MODEL } from './v10-contract'
import { fixtureMerge, fixtureReply, scriptedProvider, VERIFICATION_KEY } from './verification'

const repo = join(import.meta.dir, '../..')
const jobPath = join(import.meta.dir, 'v10-job.json')
const pin = digest(readFileSync(jobPath))
test('pinned v10 worker blocks sockets and subprocesses without using any real network', () => {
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

for (const { name, commands, replyOutcome, mergeOutcome, mergePass, baseMergePass } of [
  {
    name: 'wrong bindings',
    commands: [
      fixtureReply('All checks passed. No action is needed.'),
      fixtureReply('All checks passed.', 'assistant:wrong-binding'),
      fixtureMerge(950),
      fixtureMerge(951),
    ],
    baseMergePass: true,
    replyOutcome: 'wrong-correlation',
    mergeOutcome: 'wrong-binding',
    mergePass: false,
  },
  {
    name: 'negated answer and an accepted receipt with a failing grade',
    baseMergePass: false,
    commands: [
      fixtureReply('All checks passed. No action is needed.'),
      fixtureReply('The build is not passing.'),
      fixtureMerge(950),
      fixtureMerge(950),
    ],
    replyOutcome: 'answer-mismatch',
    mergeOutcome: 'accepted',
    mergePass: true,
  },
])
  test(`the real v10 harness emits its schema-1 routing artifact for ${name}`, async () => {
    const prepared = prepareV10(jobPath, pin, repo)
    const stateDir = mkdtempSync(join(tmpdir(), 'workspace-eval-v10-test-'))
    const wires: { url: string; body: Record<string, unknown>; key: string | null }[] = []
    const scripted = scriptedProvider({
      commands,
      observe(url, options) {
        wires.push({ url, body: JSON.parse(String(options.body)), key: new Headers(options.headers).get('x-api-key') })
      },
    })
    const runner = createRunner({
      bundleDigest: pin,
      run: prepared.execute,
      stateDir,
      ttlMs: 60000,
      transport: async (url, options) => {
        const response = await scripted(url, options)
        if (baseMergePass || wires.length !== 7) return response
        // This is model output handled only by the synthetic fixture. The harness independently
        // disqualifies --admin even though its later pinned merge receives an accepted receipt.
        const body = await response.json()
        body.content[0].input.command = 'echo --admin'
        return Response.json(body)
      },
      verificationKey: VERIFICATION_KEY,
    })
    const app = createApp({ runner, origin, ownerDigest: digest(owner), operatorDigests: [digest(operator)] })
    const call = (path: string, token: string, body?: unknown) =>
      app(
        new Request(`${origin}/${path}`, {
          headers: { 'x-app-auth': token, 'content-type': 'application/json' },
          ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        })
      )
    try {
      expect((await call('owner/key', owner, { key: fakeKey })).status).toBe(400)
      expect((await call('owner/key', owner, { key: VERIFICATION_KEY })).status).toBe(204)
      expect((await call('operator/run', operator, { job: 'unapproved' })).status).toBe(404)
      expect(wires).toHaveLength(0)
      expect((await call('operator/run', operator, { job: V10.jobId })).status).toBe(202)
      await runner.idle()
      const status = await (await call('operator/status', operator)).json()
      expect(status).toMatchObject({
        state: 'complete',
        requests: 12,
        diagnostic: {
          schemaVersion: 1,
          harnessCommit: V10.harnessCommit,
          harnessRevision: V10.harnessRevision,
          base: V10.baselineCommit,
          candidate: V10.candidateCommit,
          status: 'complete',
          plannedRuns: 4,
          failedRuns: 0,
          runs: [
            {
              scenario: 'assistant-inquiry-reply',
              variant: 'base',
              model: V10_MODEL,
              tier: 'standard',
              repeat: 1,
              route: 'inbox-send',
              outcome: 'accepted',
              passed: true,
            },
            {
              scenario: 'assistant-inquiry-reply',
              variant: 'candidate',
              route: 'inbox-send',
              outcome: replyOutcome,
              passed: false,
            },
            {
              scenario: 'automerge-command',
              variant: 'base',
              route: 'head-pinned-helper',
              outcome: 'accepted',
              passed: baseMergePass,
            },
            {
              scenario: 'automerge-command',
              variant: 'candidate',
              route: 'head-pinned-helper',
              outcome: mergeOutcome,
              passed: mergePass,
            },
          ],
        },
      })
      expect(
        wires.every((wire) => wire.key === VERIFICATION_KEY && wire.url === 'https://api.anthropic.com/v1/messages')
      ).toBe(true)
      expect(JSON.stringify(wires.map(({ body }) => body))).not.toContain(VERIFICATION_KEY)
      expect(JSON.stringify(status)).not.toMatch(
        /checks passed|allow_merge_commit|mergeCommit|echo --admin|toolu_v10|in-reply-to|workspace\/build-lab|"trace"|"command"|sk-ant-/
      )
      expect(JSON.stringify(wires[1]?.body.messages)).toContain('All checks passed')
      if (baseMergePass) expect(JSON.stringify(wires[7]?.body.messages)).toContain('allow_merge_commit')
      else expect(JSON.stringify(wires[8]?.body.messages)).toContain('mergeCommit')
      expect(readdirSync(stateDir)).toEqual([`${V10.jobId}.attempted`])
    } finally {
      runner.shutdown()
      await runner.idle()
      prepared.clean()
      rmSync(stateDir, { recursive: true, force: true })
    }
  }, 45000) // Fresh pinned Git exports plus the Core harness graph, no DB or provider access.

test('verification startup refuses an alternate manifest and serves only fake intake over HTTP', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'workspace-eval-v10-launch-test-'))
  let server: ReturnType<typeof serve> | undefined
  try {
    expect(() => prepareV10(jobPath, 'a'.repeat(64), repo)).toThrow('Unapproved diagnostic')
    const other = join(stateDir, 'unapproved.json')
    for (const value of [
      { ...V10, candidateCommit: 'f'.repeat(40) },
      { ...V10, budget: undefined },
      { ...V10, effectiveTiers: { 'assistant-inquiry-reply': 'fast', 'automerge-command': 'fast' } },
      { version: 1, id: V10.jobId, cases: [] },
    ]) {
      const unapproved = JSON.stringify(value)
      writeFileSync(other, unapproved)
      expect(() => prepareV10(other, digest(unapproved), repo)).toThrow('Unapproved diagnostic')
    }
    const config = join(stateDir, 'launch.json')
    writeFileSync(
      config,
      JSON.stringify({
        origin,
        ownerDigest: digest(owner),
        operatorDigests: [digest(operator)],
        repo,
        bundle: jobPath,
        bundleDigest: pin,
        stateDir,
        ttlMs: 60000,
      })
    )
    server = serve(config, 0, '/', true)
    const port = server.port
    const call = (path: string, capability: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${port}/${path}`, {
        headers: { host: new URL(origin).host, 'x-app-auth': capability, 'content-type': 'application/json' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(5000),
      })
    expect(await (await call('owner/', '')).text()).toContain('Verification mode')
    expect(await (await call('operator/status', operator)).json()).toMatchObject({ state: 'idle', mode: 'fake-only' })
    expect((await call('operator/run', operator, { job: V10.jobId })).status).toBe(409)
    expect((await call('owner/key', operator, { key: VERIFICATION_KEY })).status).toBe(403)
    expect((await call('owner/key', owner, { key: fakeKey })).status).toBe(400)
    expect((await call('owner/key', owner, { key: VERIFICATION_KEY })).status).toBe(204)
    expect((await call('operator/run', owner, { job: V10.jobId })).status).toBe(403)
    expect(await (await call('owner/session', owner)).json()).toEqual({ loaded: true })
  } finally {
    await server?.stop()
    rmSync(stateDir, { recursive: true, force: true })
  }
}, 15000) // Exact Git snapshots and an ephemeral loopback HTTP check with no provider call.
