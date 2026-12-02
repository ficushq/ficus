import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { buildBigbrainArtifact, type BuildRunner } from './artifact'
import {
  ArtifactBuildError,
  BuildCommandError,
  formatBuildFailure,
  redactSecrets,
  StageTracker,
  stageLogger,
} from './build-failure'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
async function outDir() {
  const root = await mkdtemp(join(tmpdir(), 'ficus-bigbrain-failure-'))
  roots.push(root)
  return join(root, 'artifact')
}
async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the build to fail')
}
const noEnv = {}

test('a failing command reports its stage, command, exit code and the last lines of its stderr', async () => {
  const stderr = [
    ...Array.from({ length: 30 }, (_, i) => `remote: progress line ${i}`),
    "fatal: unable to access 'https://github.com/elsehow/bigbrain.git/': Could not resolve host: github.com",
  ].join('\n')
  const run: BuildRunner = async (argv) =>
    argv.includes('fetch') ? { code: 128, stdout: '', stderr } : { code: 0, stdout: '' }
  const error = await failure(buildBigbrainArtifact({ outDir: await outDir(), bunVersion: '1.4.2', run }))

  expect(error).toBeInstanceOf(ArtifactBuildError)
  expect((error as ArtifactBuildError).stage).toBe('fetch-upstream')
  expect((error as Error).cause).toBeInstanceOf(BuildCommandError)
  const report = formatBuildFailure(error, noEnv)
  expect(report).toStartWith('BigBrain artifact build failed\n  stage: fetch-upstream\n')
  expect(report).toMatch(
    /command: git -C \S+\/repository fetch --depth=1 https:\/\/github\.com\/elsehow\/bigbrain\.git [0-9a-f]{40}/
  )
  expect(report).toContain('exit code: 128')
  expect(report).toContain('Could not resolve host: github.com')
  // Bounded: only the last 20 stderr lines.
  expect(report).toContain('remote: progress line 29')
  expect(report).toContain('remote: progress line 11')
  expect(report).not.toContain('remote: progress line 10\n')
})

test('a real failing subprocess keeps its stderr for the report', async () => {
  const missing = join(tmpdir(), `ficus-bigbrain-missing-${process.pid}-${Date.now()}`)
  const error = await failure(
    buildBigbrainArtifact({ outDir: await outDir(), bunVersion: '1.4.2', sourceRepository: missing })
  )
  const report = formatBuildFailure(error, noEnv)
  expect(report).toContain('stage: verify-upstream-revision')
  expect(report).toContain(`command: git -C ${missing} rev-parse`)
  expect(report).toContain('exit code: 128')
  expect(report).toContain(missing)
  expect(report).not.toContain('stderr: (empty)')
})

test('a thrown error is reported with its stage and its whole cause chain', async () => {
  const run: BuildRunner = async (argv) => {
    if (argv.includes('fetch'))
      throw new Error('fetch failed', {
        cause: new TypeError('connect failed', { cause: new Error('getaddrinfo ENOTFOUND github.com') }),
      })
    return { code: 0, stdout: '' }
  }
  const error = await failure(buildBigbrainArtifact({ outDir: await outDir(), bunVersion: '1.4.2', run }))
  expect(formatBuildFailure(error, noEnv)).toBe(
    [
      'BigBrain artifact build failed',
      '  stage: fetch-upstream',
      '  error: fetch failed',
      '  caused by: TypeError: connect failed',
      '  caused by: getaddrinfo ENOTFOUND github.com',
    ].join('\n')
  )
  // A non-command failure inside the build still names its stage.
  const stale = await failure(
    buildBigbrainArtifact({
      outDir: await outDir(),
      bunVersion: '1.4.2',
      run: async (argv) => ({ code: 0, stdout: argv.includes('rev-parse') ? 'a'.repeat(40) : '' }),
    })
  )
  expect(formatBuildFailure(stale, noEnv)).toBe(
    'BigBrain artifact build failed\n  stage: verify-upstream-revision\n  error: upstream_revision_mismatch'
  )
  expect(formatBuildFailure('plain string', noEnv)).toBe('BigBrain artifact build failed\n  error: plain string')
  const timedOut = new BuildCommandError({
    command: ['git', 'fetch'],
    exitCode: null,
    signal: 'SIGKILL',
    reason: 'timed out after 300s and was killed',
  })
  expect(formatBuildFailure(new ArtifactBuildError('fetch-upstream', timedOut), noEnv)).toBe(
    [
      'BigBrain artifact build failed',
      '  stage: fetch-upstream',
      '  error: command timed out after 300s and was killed: git fetch',
      '  command: git fetch',
      '  exit code: none (SIGKILL)',
      '  stderr: (empty)',
    ].join('\n')
  )
})

test('credentials in URLs, headers, assignments and environment values are redacted', () => {
  const token = 'ghs_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'
  const envSecret = 'super-secret-value-123'
  const error = new ArtifactBuildError(
    'fetch-upstream',
    new BuildCommandError({
      command: ['git', 'fetch', `https://x-access-token:${token}@github.com/elsehow/bigbrain.git`, 'main'],
      exitCode: 128,
      stderr: [
        `fatal: unable to access 'https://oauth2:${envSecret}@github.com/elsehow/bigbrain.git/'`,
        'http.extraheader=AUTHORIZATION: basic eC1hY2Nlc3MtdG9rZW46c2VjcmV0',
        'curl -H "Authorization: Bearer abc.def.ghi" https://api.example.com/x?access_token=qwerty12345&page=2',
        `GITHUB_TOKEN=${token} NPM_CONFIG_PASSWORD=hunter2hunter2`,
        `leaked raw ${envSecret} value`,
      ].join('\n'),
    })
  )
  const report = formatBuildFailure(error, { DEPLOY_SECRET: envSecret, PATH: '/usr/bin' })
  for (const secret of [
    token,
    envSecret,
    'eC1hY2Nlc3MtdG9rZW46c2VjcmV0',
    'abc.def.ghi',
    'qwerty12345',
    'hunter2hunter2',
  ])
    expect(report).not.toContain(secret)
  expect(report).toContain('https://***@github.com/elsehow/bigbrain.git')
  expect(report).toContain('AUTHORIZATION: basic ***')
  expect(report).toContain('Authorization: Bearer ***')
  expect(report).toContain('?access_token=***&page=2')
  expect(report).toContain('GITHUB_TOKEN=***')
  expect(report).toContain('leaked raw *** value')
  // Non-secret context survives and the environment itself is never printed.
  expect(report).toContain('exit code: 128')
  expect(report).not.toContain('/usr/bin')
  expect(redactSecrets('https://github.com/elsehow/bigbrain.git', {})).toBe('https://github.com/elsehow/bigbrain.git')
})

test('the build script exits non-zero and prints the reason', async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'build-artifact.ts'), '--bogus'], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  expect(code).toBe(1)
  expect(stderr).toContain('BigBrain artifact build failed')
  expect(stderr).toContain('error: invalid_request: usage: build-artifact.ts --out-dir <directory>')

  // A failure inside the build is preceded by its stage lines, written as each stage started.
  const out = await outDir()
  const refused = Bun.spawn([process.execPath, join(import.meta.dir, 'build-artifact.ts'), '--out-dir', out], {
    stdout: 'pipe',
    stderr: 'pipe',
    // Already passed: the first command (git init) is refused, so nothing is fetched.
    env: { ...process.env, FICUS_BIGBRAIN_BUILD_DEADLINE_MS: String(Date.now() - 1) },
  })
  const [lines, exit] = await Promise.all([new Response(refused.stderr).text(), refused.exited])
  expect(exit).toBe(1)
  expect(lines).toMatch(
    new RegExp(
      [
        '^BigBrain artifact build: stage validate-options started',
        'BigBrain artifact build: stage validate-options finished in \\d+\\.\\ds',
        'BigBrain artifact build: stage prepare-scratch started',
        'BigBrain artifact build: stage prepare-scratch finished in \\d+\\.\\ds',
        'BigBrain artifact build: stage fetch-upstream started',
        'BigBrain artifact build: stage fetch-upstream failed after \\d+\\.\\ds',
        'BigBrain artifact build failed',
        '  stage: fetch-upstream',
        '  error: command was not started because the build deadline \\(FICUS_BIGBRAIN_BUILD_DEADLINE_MS\\) had passed: git init --bare ',
      ].join('\n')
    )
  )
})

test('the build logs each stage as it starts and its elapsed time when it ends', async () => {
  const lines: string[] = []
  const seenAtFetch: string[] = []
  const run: BuildRunner = async (argv) => {
    if (argv.includes('fetch')) {
      seenAtFetch.push(...lines)
      return { code: 128, stdout: '', stderr: 'fatal: unable to access' }
    }
    return { code: 0, stdout: '' }
  }
  await failure(buildBigbrainArtifact({ outDir: await outDir(), bunVersion: '1.4.2', run, log: (l) => lines.push(l) }))
  // The started line is written before the stage's command runs, not after it returns.
  expect(seenAtFetch.at(-1)).toBe('stage fetch-upstream started')
  expect(lines.map((line) => line.replace(/\d+\.\ds$/, 'N.Ns'))).toEqual([
    'stage validate-options started',
    'stage validate-options finished in N.Ns',
    'stage prepare-scratch started',
    'stage prepare-scratch finished in N.Ns',
    'stage fetch-upstream started',
    'stage fetch-upstream failed after N.Ns',
  ])
  // No log is the default: library callers and tests stay quiet.
  await failure(buildBigbrainArtifact({ outDir: await outDir(), bunVersion: '1.4.2', run }))

  // The failed line is written before the scratch directory is removed, so its time is the stage's own.
  const out = await outDir()
  const scratchAtFailure: string[] = []
  await failure(
    buildBigbrainArtifact({
      outDir: out,
      bunVersion: '1.4.2',
      run,
      log: (line) => {
        if (line.includes(' failed after ')) scratchAtFailure.push(...readdirSync(dirname(out)))
      },
    })
  )
  expect(scratchAtFailure.some((name) => name.startsWith('.ficus-bigbrain-build-'))).toBe(true)
  expect(readdirSync(dirname(out))).toEqual([])
})

test('stage lines carry the elapsed time of each stage and end each stage once', () => {
  let clock = 1000
  const lines: string[] = []
  const tracker = new StageTracker(
    'first',
    (line) => lines.push(line),
    () => clock
  )
  clock += 1234
  tracker.enter('second')
  expect(tracker.stage).toBe('second')
  clock += 300_049
  tracker.fail()
  tracker.fail()
  tracker.finish()
  expect(lines).toEqual([
    'stage first started',
    'stage first finished in 1.2s',
    'stage second started',
    'stage second failed after 300.0s',
  ])
  const quiet = new StageTracker('only')
  quiet.enter('next')
  quiet.finish()
  expect(quiet.stage).toBe('next')
})

test('stage lines are written under their heading with credentials redacted', () => {
  const written: string[] = []
  const envSecret = 'env-only-secret-value-123'
  const log = stageLogger('BigBrain artifact build', { DEPLOY_TOKEN: envSecret }, (text) => written.push(text))
  log('stage fetch-upstream started')
  log(`stage fetch https://x-access-token:${envSecret}@github.com/x.git started`)
  expect(written).toEqual([
    'BigBrain artifact build: stage fetch-upstream started',
    'BigBrain artifact build: stage fetch https://***@github.com/x.git started',
  ])
  expect(written.join('\n')).not.toContain(envSecret)
})
