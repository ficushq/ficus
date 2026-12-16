import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { digest, verifyGitProvenance } from './bundle'
import { origin, owner, operator, pinnedRepo } from './test-fixture'
import { V11 } from './v11-contract'
import { VERIFICATION_KEY } from './verification'
import { serve } from './server'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function repoFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-eval-repo-'))
  directories.push(directory)
  const repo = directory
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    }).trim()
  git('init', '--object-format=sha1')
  git('config', 'user.name', 'Synthetic eval test')
  git('config', 'user.email', 'synthetic@example.test')
  git('config', 'remote.origin.url', 'https://github.com/ficushq/ficus.git')
  git('commit', '--allow-empty', '-m', 'base')
  const baseline = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/main', baseline)
  git('commit', '--allow-empty', '-m', 'candidate')
  const candidate = git('rev-parse', 'HEAD')
  const candidateRef = 'refs/remotes/origin/work/provenance-fixture'
  git('update-ref', candidateRef, candidate)
  return { repo, git, data: { baseline, candidate, candidateRef, harness: candidate } }
}

test('checks remote-tracking candidate pin, main ancestry, repository and harness objects', () => {
  const { repo, git, data } = repoFixture()
  expect(() => verifyGitProvenance(data, repo)).not.toThrow()
  expect(() => verifyGitProvenance({ ...data, harness: '3'.repeat(40) }, repo)).toThrow('provenance')
  expect(() => verifyGitProvenance({ ...data, baseline: '4'.repeat(40) }, repo)).toThrow('provenance')
  git('update-ref', data.candidateRef, data.baseline)
  expect(() => verifyGitProvenance(data, repo)).toThrow('provenance')
  git('update-ref', data.candidateRef, data.candidate)
  git('update-ref', '-d', 'refs/remotes/origin/main')
  expect(() => verifyGitProvenance(data, repo)).toThrow('provenance')
  git('update-ref', 'refs/remotes/origin/main', data.baseline)
  git('config', 'remote.origin.url', 'https://example.test/other/repo')
  expect(() => verifyGitProvenance(data, repo)).toThrow('provenance')
  expect(() => serve('unused', 0, '/api/app/fixture/')).toThrow('dedicated private Ficus app origin')
})

test('launch settings reject a bind-address override', () => {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-eval-bind-policy-'))
  directories.push(directory)
  const config = join(directory, 'launch.json')
  writeFileSync(
    config,
    JSON.stringify({
      origin,
      ownerDigest: digest(owner),
      operatorDigests: [digest(operator)],
      repo: directory,
      bundle: join(directory, 'missing-manifest.json'),
      bundleDigest: 'a'.repeat(64),
      stateDir: directory,
      ttlMs: 60000,
      hostname: '0.0.0.0',
    })
  )
  expect(() => serve(config, 0, '/', true)).toThrow('Invalid launch configuration')
})

async function expectConnectionRefused(host: string, port: number) {
  await expect(
    new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host, port })
      socket.once('connect', () => {
        socket.destroy()
        resolve()
      })
      socket.once('error', reject)
      socket.setTimeout(2000, () => socket.destroy(new Error('TCP probe timed out')))
    })
  ).rejects.toMatchObject({ code: 'ECONNREFUSED' })
}

async function child(config: string, inspect: (port: number) => Promise<void>) {
  const subprocess = Bun.spawn(
    [process.execPath, '--no-env-file', '--no-install', join(import.meta.dir, 'test-process.ts'), config],
    {
      env: { PATH: Bun.env.PATH },
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
    }
  )
  const stderr = new Response(subprocess.stderr).text()
  const stdout = subprocess.stdout.getReader()
  // A hard cleanup bound even if readiness, HTTP or graceful shutdown stalls.
  const killTimer = setTimeout(() => subprocess.kill('SIGKILL'), 12000)
  let port: number | undefined
  try {
    const { value } = await stdout.read()
    const line = new TextDecoder().decode(value)
    expect(line).toMatch(/^\d+\n$/)
    port = Number(line.trim())
    // Another address in 127/8 stays local and must not reach this listener.
    await expectConnectionRefused('127.0.0.2', port)
    await inspect(port)
  } finally {
    subprocess.kill('SIGTERM')
    const exit = await subprocess.exited
    const extra = await stdout.read()
    clearTimeout(killTimer)
    stdout.releaseLock()
    const errors = await stderr
    expect(exit, errors).toBe(0)
    expect(extra.done).toBe(true)
    expect(errors).toBe('')
    if (port !== undefined) await expectConnectionRefused('127.0.0.1', port)
  }
}

test('restarting the actual verification server forgets the fake key but keeps its v11 attempt spent', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'workspace-eval-restart-'))
  directories.push(stateDir)
  const config = join(stateDir, 'launch.json')
  const bundle = join(import.meta.dir, 'v11-job.json')
  writeFileSync(
    config,
    JSON.stringify({
      origin,
      ownerDigest: digest(owner),
      operatorDigests: [digest(operator)],
      repo: pinnedRepo,
      bundle,
      bundleDigest: digest(readFileSync(bundle)),
      stateDir,
      ttlMs: V11.budget.deadlineMs + 10 * 60 * 1000,
    })
  )
  const call = (port: number, route: string, role: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}/${route}`, {
      headers: { host: new URL(origin).host, 'x-app-auth': role, 'content-type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(3000),
    })
  await child(config, async (port) => {
    const accepted = await call(port, 'owner/key', owner, { key: VERIFICATION_KEY })
    expect(accepted.status).toBe(204)
    expect(await accepted.text()).toBe('')
    expect(await (await call(port, 'owner/session', owner)).json()).toEqual({ loaded: true })
    expect((await call(port, 'operator/run', operator, { job: V11.jobId })).status).toBe(202)
  })
  expect(readFileSync(join(stateDir, `${V11.jobId}.attempted`)).byteLength).toBe(0)
  await child(config, async (port) => {
    expect(await (await call(port, 'owner/session', owner)).json()).toEqual({ loaded: false })
    expect(await (await call(port, 'operator/status', operator)).json()).toMatchObject({
      state: 'previously-attempted',
      mode: 'fake-only',
    })
    expect((await call(port, 'owner/key', owner, { key: VERIFICATION_KEY })).status).toBe(409)
    expect((await call(port, 'operator/run', operator, { job: V11.jobId })).status).toBe(409)
  })
}, 30000) // Two real runtime launches with fresh exact Git snapshots and no live transport.
