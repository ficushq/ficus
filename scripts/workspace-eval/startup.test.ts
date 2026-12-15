import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { digest, loadReviewedBundle } from './bundle'
import { fixture, origin, owner, operator, fakeKey } from './test-fixture'
import { serve } from './server'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function repoFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-eval-repo-'))
  directories.push(directory)
  const repo = join(directory, 'repo')
  const stateDir = join(directory, 'state')
  mkdirSync(repo)
  mkdirSync(stateDir, { mode: 0o700 })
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
  git('update-ref', fixture.candidateRef, candidate)
  const bundle = join(directory, 'job.json')
  const data = { ...fixture, baseline, candidate, harness: candidate }
  const write = (value: unknown) => {
    const bytes = JSON.stringify(value)
    writeFileSync(bundle, bytes)
    return digest(bytes)
  }
  const bundleDigest = write(data)
  const config = join(directory, 'launch.json')
  writeFileSync(
    config,
    JSON.stringify({
      origin,
      ownerDigest: digest(owner),
      operatorDigests: [digest(operator)],
      repo,
      bundle,
      bundleDigest,
      stateDir,
      ttlMs: 60000,
    })
  )
  return { repo, git, config, bundle, bundleDigest, write, data }
}

test('requires reviewed bytes, remote-tracking candidate pin, baseline ancestry and a pinned harness', () => {
  const files = repoFixture()
  const { bundle, bundleDigest, repo, write, data, git } = files
  expect(loadReviewedBundle(bundle, bundleDigest, repo)).toMatchObject({
    id: fixture.id,
    baseline: data.baseline,
    candidate: data.candidate,
  })
  expect(() => loadReviewedBundle(bundle, 'a'.repeat(64), repo)).toThrow('Invalid reviewed bundle')
  expect(() => loadReviewedBundle(bundle, write({ ...data, harness: '3'.repeat(40) }), repo)).toThrow('provenance')
  expect(() => loadReviewedBundle(bundle, write({ ...data, baseline: '4'.repeat(40) }), repo)).toThrow('provenance')
  write(data)
  git('update-ref', fixture.candidateRef, data.baseline)
  expect(() => loadReviewedBundle(bundle, bundleDigest, repo)).toThrow('provenance')
  git('update-ref', fixture.candidateRef, data.candidate)
  git('update-ref', '-d', 'refs/remotes/origin/main')
  expect(() => loadReviewedBundle(bundle, bundleDigest, repo)).toThrow('provenance')
  git('update-ref', 'refs/remotes/origin/main', data.baseline)
  git('config', 'remote.origin.url', 'https://example.test/other/repo')
  expect(() => loadReviewedBundle(bundle, bundleDigest, repo)).toThrow('provenance')
  expect(() => serve(files.config, 0, '/api/app/fixture/')).toThrow('dedicated private Ficus app origin')
})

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
  const killTimer = setTimeout(() => subprocess.kill('SIGKILL'), 1800)
  try {
    const { value } = await stdout.read()
    const line = new TextDecoder().decode(value)
    expect(line).toMatch(/^\d+\n$/)
    await inspect(Number(line.trim()))
  } finally {
    subprocess.kill('SIGTERM')
    const exit = await subprocess.exited
    const extra = await stdout.read()
    clearTimeout(killTimer)
    stdout.releaseLock()
    expect(exit).toBe(0)
    expect(extra.done).toBe(true)
    expect(await stderr).toBe('')
  }
}

test('a fresh server process starts with no key and never logs the fake intake', async () => {
  const { config } = repoFixture()
  const host = new URL(origin).host
  await child(config, async (port) => {
    const headers = { host, 'x-app-auth': owner, 'content-type': 'application/json' }
    const accepted = await fetch(`http://127.0.0.1:${port}/owner/key`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ key: fakeKey }),
    })
    expect(accepted.status).toBe(204)
    expect(await accepted.text()).toBe('')
    const session = await fetch(`http://127.0.0.1:${port}/owner/session`, { headers })
    expect(await session.json()).toEqual({ loaded: true })
  })
  await child(config, async (port) => {
    const status = await fetch(`http://127.0.0.1:${port}/owner/session`, { headers: { host, 'x-app-auth': owner } })
    expect(await status.json()).toEqual({ loaded: false })
  })
})
