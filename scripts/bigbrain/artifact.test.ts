import { afterEach, expect, test } from 'bun:test'
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BUILD_DEADLINE_ENV,
  buildBigbrainArtifact,
  buildDeadlineFromEnv,
  createBuildRunner,
  FICUS_SOURCE_PATHS,
  prepareBigbrainNativeSmoke,
  verifyBigbrainArtifact,
  type BuildRunner,
} from './artifact'
import { ArtifactBuildError, BuildCommandError, formatBuildFailure } from './build-failure'
import { MANAGED_BIGBRAIN_UPSTREAM_COMMIT as pin } from '@ficus/shared/managed-bigbrain'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ficus-bigbrain-artifact-'))
  roots.push(root)
  const calls: string[][] = []
  const entries: Record<string, string> = {}
  const run: BuildRunner = async (argv, cwd) => {
    calls.push(argv)
    if (argv[0] === 'bun' && argv[1] === 'build' && argv[2]!.startsWith('.ficus-'))
      entries[argv[2]!] = await readFile(join(cwd, argv[2]!), 'utf8')
    if (argv[0] === 'bun' && argv.includes('--version')) return { code: 0, stdout: '1.4.2' }
    if (argv[0] === 'git' && argv.includes('rev-parse')) return { code: 0, stdout: pin + '\n' }
    if (argv[0] === 'git' && argv.includes('archive'))
      await writeFile(argv[argv.indexOf('--output') + 1]!, 'committed-source')
    if (argv[0] === 'tar') {
      await mkdir(join(cwd, 'bin'), { recursive: true })
      await writeFile(join(cwd, 'LICENSE'), 'AGPL-3.0-only synthetic fixture')
      await writeFile(join(cwd, 'bun.lock'), 'locked-dependencies')
    }
    if (argv[0] === 'bun' && argv[1] === 'build') {
      const out = argv[argv.indexOf('--outdir') + 1]!
      const name = argv
        .find((a) => a.startsWith('--entry-naming='))!
        .slice('--entry-naming='.length)
        .replace('[ext]', 'js')
      await mkdir(out, { recursive: true })
      await writeFile(join(out, name), 'bundle:' + argv[2])
      if (argv[2] === 'bin/shared.ts' || argv[2] === '.ficus-serve-entry.ts')
        for (const font of ['hanken-grotesk-latin.woff2', 'hanken-grotesk-latin-ext.woff2'])
          await writeFile(join(out, font), font)
    }
    return { code: 0, stdout: '' }
  }
  return { root, calls, entries, run, output: join(root, 'artifact') }
}

test('packages pinned upstream plus minimal native owner-link and member shims and both corresponding source archives', async () => {
  const f = await fixture()
  const manifest = await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  expect(manifest.upstreamCommit).toBe(pin)
  expect(Object.keys(manifest.files).sort()).toEqual([
    'LICENSE',
    'bigbrain-members.js',
    'bigbrain-owner-link.js',
    'bigbrain-serve.js',
    'bigbrain-shared.js',
    'ficus-bigbrain-host.js',
    'ficus-source.tar',
    'hanken-grotesk-latin-ext.woff2',
    'hanken-grotesk-latin.woff2',
    'source.tar',
    'upstream-bun.lock',
  ])
  expect(f.calls).toContainEqual(['bun', 'install', '--frozen-lockfile', '--ignore-scripts'])
  const compiles = f.calls.filter((argv) => argv[0] === 'bun' && argv[1] === 'build')
  // Upstream server, the owner-link and member shims and ONE Ficus host binary (no unused native
  // invite CLI).
  expect(compiles).toHaveLength(5)
  expect(compiles.some((argv) => argv[2] === '.ficus-members-entry.ts')).toBe(true)
  // The vault server is the pinned upstream handler on a Unix socket, via a minimal shim.
  expect(compiles.some((argv) => argv[2] === '.ficus-serve-entry.ts')).toBe(true)
  expect(compiles.some((argv) => argv[2] === 'scripts/bigbrain/host-main.ts')).toBe(true)
  expect(compiles.some((argv) => argv[2] === 'bin/shared-invite.ts')).toBe(false)
  expect(manifest.ficusCommit).toMatch(/^[a-f0-9]{40}$/)
  expect(f.calls.filter((argv) => argv.includes('archive'))).toHaveLength(2)
  // Ficus corresponding source is exactly what the compiled host/shim binaries are built from,
  // with the license and lockfile, not the whole product repository.
  const ficusArchive = f.calls.find((argv) => argv.some((arg) => arg.endsWith('ficus-source.tar')))!
  expect(ficusArchive.slice(ficusArchive.indexOf('--') + 1)).toEqual([...FICUS_SOURCE_PATHS])
  // Plain JS bundles for the host's pinned Bun: no compiled runtime copies in the release.
  expect(compiles.every((argv) => argv.includes('--target=bun') && !argv.includes('--compile'))).toBe(true)
  expect(f.calls.flat().some((arg) => arg.includes('systemctl') || arg.includes('curl'))).toBe(false)
  expect(await verifyBigbrainArtifact(f.output)).toEqual(manifest)
})
test('the member shim imports only the pinned member/invite/identity exports it is allowed to call', async () => {
  const f = await fixture()
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  const entry = f.entries['.ficus-members-entry.ts']!
  const imported = [...entry.matchAll(/import \{([^}]+)\} from '\.\/lib\/([^']+)'/g)].map(
    ([, names, file]) => `${file}: ${names!.trim()}`
  )
  expect(imported).toEqual([
    'sharedInvites.ts: createMemberInvite, pendingMemberInvites, cancelMemberInvite, sharedVaultIdentity',
    'sharedMembers.ts: listMembers, ownerOf, setMemberPermissions, revokeMember',
    'sharedMemberLock.ts: SharedMemberBusyError',
    // The vault's server name is written with upstream's own atomic replace.
    'fsx.ts: writeAtomic',
  ])
  expect(entry).toContain('scripts/bigbrain/member-admin.ts')
  expect(entry).not.toMatch(/mintCredential|addMember|createAppLink|issueSharedInvite/)
})
test('prepares frozen native dependencies from the verified artifact source before tests, never a moving checkout', async () => {
  const f = await fixture()
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  const prepared = join(f.root, 'native')
  await prepareBigbrainNativeSmoke({ artifactDir: f.output, outDir: prepared, run: f.run })
  expect(await readFile(join(prepared, 'bun.lock'), 'utf8')).toBe('locked-dependencies')
  expect(f.calls.filter((argv) => argv[0] === 'bun' && argv[1] === 'install')).toHaveLength(2)
})

const PREPARE_HEADING = 'Native BigBrain fixture preparation failed'
async function prepareFailure(options: Parameters<typeof prepareBigbrainNativeSmoke>[0]): Promise<ArtifactBuildError> {
  try {
    await prepareBigbrainNativeSmoke(options)
  } catch (error) {
    expect(error).toBeInstanceOf(ArtifactBuildError)
    return error as ArtifactBuildError
  }
  throw new Error('expected preparation to fail')
}
/** Whether the process is gone within two seconds. A killed process reparented to init stays in the process
 * table until init reaps it, so give that a moment. */
async function reaped(pid: number): Promise<boolean> {
  const alive = () => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  for (let waited = 0; alive() && waited < 2_000; waited += 50) await Bun.sleep(50)
  return !alive()
}
const gone = async (path: string) =>
  lstat(path).then(
    () => false,
    () => true
  )

test('a failing tar reports its stage, command, exit code and stderr, and removes the partial output', async () => {
  const f = await fixture()
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  const prepared = join(f.root, 'native')
  const calls: string[][] = []
  const run: BuildRunner = async (argv, cwd) => {
    calls.push(argv)
    if (argv[0] !== 'tar') return f.run(argv, cwd)
    await writeFile(join(cwd, 'half-extracted'), 'x')
    return {
      code: 2,
      stdout: '',
      stderr: 'tar: source.tar: Cannot read: Input/output error\ntar: Error is not recoverable',
    }
  }
  const error = await prepareFailure({ artifactDir: f.output, outDir: prepared, run })
  expect(error.stage).toBe('extract-upstream-source')
  expect(error.cause).toBeInstanceOf(BuildCommandError)
  expect(formatBuildFailure(error, {}, PREPARE_HEADING)).toBe(
    [
      PREPARE_HEADING,
      '  stage: extract-upstream-source',
      `  error: command exited with code 2: tar -xf ${join(f.output, 'source.tar')}`,
      `  command: tar -xf ${join(f.output, 'source.tar')}`,
      '  exit code: 2',
      '  stderr (last 20 lines):',
      '    tar: source.tar: Cannot read: Input/output error',
      '    tar: Error is not recoverable',
    ].join('\n')
  )
  // Nothing installed after a failed extraction, and the half-prepared directory is gone.
  expect(calls.some((argv) => argv.includes('install'))).toBe(false)
  expect(await gone(prepared)).toBe(true)
})

test('a failing bun install reports its stderr tail, so a registry outage is visible without a rerun', async () => {
  const f = await fixture()
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  const prepared = join(f.root, 'native')
  const stderr = [
    ...Array.from({ length: 25 }, (_, i) => `Resolving dependency ${i}`),
    'error: GET https://registry.npmjs.org/zod - 503',
    'error: zod@3.25.76 failed to resolve',
  ].join('\n')
  const run: BuildRunner = async (argv, cwd) =>
    argv[0] === 'bun' && argv[1] === 'install' ? { code: 1, stdout: '', stderr } : f.run(argv, cwd)
  const error = await prepareFailure({ artifactDir: f.output, outDir: prepared, run })
  expect(error.stage).toBe('install-upstream-dependencies')
  const report = formatBuildFailure(error, {}, PREPARE_HEADING)
  expect(report).toStartWith(`${PREPARE_HEADING}\n  stage: install-upstream-dependencies\n`)
  expect(report).toContain('command: bun install --frozen-lockfile --ignore-scripts')
  expect(report).toContain('exit code: 1')
  expect(report).toContain('error: GET https://registry.npmjs.org/zod - 503')
  // Bounded: only the last 20 stderr lines.
  expect(report).toContain('Resolving dependency 24')
  expect(report).toContain('Resolving dependency 7')
  expect(report).not.toContain('Resolving dependency 6\n')
  expect(await gone(prepared)).toBe(true)
})

test('a hung bun install and a thrown runner error keep their cause and stage', async () => {
  const f = await fixture()
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  const prepared = join(f.root, 'native')
  const run: BuildRunner = async (argv, cwd) => {
    if (argv[1] !== 'install') return f.run(argv, cwd)
    throw new BuildCommandError({
      command: argv,
      exitCode: null,
      signal: 'SIGKILL',
      stderr: 'Resolving dependencies',
      reason: 'timed out after 300s and was killed',
    })
  }
  const error = await prepareFailure({ artifactDir: f.output, outDir: prepared, run })
  const report = formatBuildFailure(error, {}, PREPARE_HEADING)
  expect(report).toContain('stage: install-upstream-dependencies')
  expect(report).toContain('error: command timed out after 300s and was killed: bun install')
  expect(report).toContain('exit code: none (SIGKILL)')
  expect(await gone(prepared)).toBe(true)
})

test('a lockfile that changed during install and an invalid artifact name their stage', async () => {
  const f = await fixture()
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  const prepared = join(f.root, 'native')
  const run: BuildRunner = async (argv, cwd) => {
    const result = await f.run(argv, cwd)
    if (argv[1] === 'install') await writeFile(join(cwd, 'bun.lock'), 'drifted')
    return result
  }
  const drift = await prepareFailure({ artifactDir: f.output, outDir: prepared, run })
  expect(formatBuildFailure(drift, {}, PREPARE_HEADING)).toBe(
    `${PREPARE_HEADING}\n  stage: verify-installed-lockfile\n  error: artifact_invalid: installed bun.lock does not match the artifact upstream-bun.lock`
  )
  expect(await gone(prepared)).toBe(true)

  const missing = await prepareFailure({ artifactDir: join(f.root, 'missing'), outDir: prepared, run: f.run })
  expect(formatBuildFailure(missing, {}, PREPARE_HEADING)).toBe(
    `${PREPARE_HEADING}\n  stage: verify-artifact\n  error: artifact_invalid`
  )
})

test('an existing output directory is refused and left in place', async () => {
  const f = await fixture()
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  const prepared = join(f.root, 'native')
  await mkdir(prepared)
  await writeFile(join(prepared, 'keep'), 'mine')
  const error = await prepareFailure({ artifactDir: f.output, outDir: prepared, run: f.run })
  expect(error.stage).toBe('create-output')
  expect(formatBuildFailure(error, {}, PREPARE_HEADING)).toContain('EEXIST')
  expect(await readFile(join(prepared, 'keep'), 'utf8')).toBe('mine')
})

test('credentials in a failing install command output are redacted from the preparation report', async () => {
  const f = await fixture()
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  const npmToken = 'npm_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
  const envSecret = 'registry-secret-' + 'value-0123456789'
  const stderr = [
    `error: GET https://ci:${envSecret}@registry.example.com/zod - 401`,
    `//registry.npmjs.org/:_authToken=${npmToken}`,
    `NPM_TOKEN=${npmToken}`,
    `leaked raw ${envSecret} value`,
  ].join('\n')
  const run: BuildRunner = async (argv, cwd) =>
    argv[1] === 'install' ? { code: 1, stdout: '', stderr } : f.run(argv, cwd)
  const error = await prepareFailure({ artifactDir: f.output, outDir: join(f.root, 'native'), run })
  const report = formatBuildFailure(error, { NPM_CONFIG_PASSWORD: envSecret, PATH: '/usr/bin' }, PREPARE_HEADING)
  expect(report).not.toContain(npmToken)
  expect(report).not.toContain(envSecret)
  expect(report).toContain('https://***@registry.example.com/zod - 401')
  expect(report).toContain('NPM_TOKEN=***')
  expect(report).toContain('leaked raw *** value')
  expect(report).toContain('exit code: 1')
  expect(report).not.toContain('/usr/bin')
})

test('the preparation script exits non-zero and prints the reason', async () => {
  const bogus = Bun.spawn([process.execPath, join(import.meta.dir, 'prepare-native-smoke.ts')], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [usage, usageCode] = await Promise.all([new Response(bogus.stderr).text(), bogus.exited])
  expect(usageCode).toBe(1)
  expect(usage).toContain(PREPARE_HEADING)
  expect(usage).toContain('error: invalid_request: usage: prepare-native-smoke.ts <artifact-dir> <out-dir>')

  const root = await mkdtemp(join(tmpdir(), 'ficus-bigbrain-prepare-'))
  roots.push(root)
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'prepare-native-smoke.ts'), join(root, 'missing'), join(root, 'out')],
    { stdout: 'pipe', stderr: 'pipe' }
  )
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  expect(code).toBe(1)
  // The stage is logged as it starts, so a run killed from outside still shows where it was.
  expect(stderr).toMatch(
    new RegExp(
      [
        '^Native BigBrain fixture preparation: stage verify-artifact started',
        'Native BigBrain fixture preparation: stage verify-artifact failed after \\d+\\.\\ds',
        `${PREPARE_HEADING}`,
        '  stage: verify-artifact',
        '  error: artifact_invalid\n$',
      ].join('\n')
    )
  )

  // A deadline that is not epoch milliseconds is refused before any stage starts.
  const badDeadline = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'prepare-native-smoke.ts'), join(root, 'missing'), join(root, 'out')],
    { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, [BUILD_DEADLINE_ENV]: '150s' } }
  )
  const [badStderr, badCode] = await Promise.all([new Response(badDeadline.stderr).text(), badDeadline.exited])
  expect(badCode).toBe(1)
  expect(badStderr).toBe(
    `${PREPARE_HEADING}\n  error: invalid_request: ${BUILD_DEADLINE_ENV} must be epoch milliseconds, got "150s"\n`
  )
})

test('preparation logs each stage as it starts and its elapsed time when it ends', async () => {
  const f = await fixture()
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  const lines: string[] = []
  await prepareBigbrainNativeSmoke({
    artifactDir: f.output,
    outDir: join(f.root, 'native'),
    run: f.run,
    log: (line) => lines.push(line),
  })
  const stages = [
    'verify-artifact',
    'create-output',
    'extract-upstream-source',
    'install-upstream-dependencies',
    'verify-installed-lockfile',
  ]
  expect(lines).toHaveLength(stages.length * 2)
  stages.forEach((stage, i) => {
    expect(lines[2 * i]).toBe(`stage ${stage} started`)
    expect(lines[2 * i + 1]).toMatch(new RegExp(`^stage ${stage} finished in \\d+\\.\\ds$`))
  })

  // A failing stage ends with "failed after", and the started line was already written before the command ran.
  const failed: string[] = []
  let seenAtInstall: string[] = []
  const run: BuildRunner = async (argv, cwd) => {
    if (argv[1] !== 'install') return f.run(argv, cwd)
    seenAtInstall = [...failed]
    return { code: 1, stdout: '', stderr: 'registry unreachable' }
  }
  await prepareFailure({
    artifactDir: f.output,
    outDir: join(f.root, 'native-2'),
    run,
    log: (line) => failed.push(line),
  })
  expect(seenAtInstall.at(-1)).toBe('stage install-upstream-dependencies started')
  expect(failed.at(-1)).toMatch(/^stage install-upstream-dependencies failed after \d+\.\ds$/)
  expect(failed.filter((line) => line.includes(' failed after '))).toHaveLength(1)
})

test('the build runner kills a command at the build deadline and starts none after it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ficus-bigbrain-runner-'))
  roots.push(root)
  const started = performance.now()
  const run = createBuildRunner({ deadline: Date.now() + 300 })
  // The trailing echo keeps the shell from exec'ing sleep: a real grandchild that inherits the pipes, as
  // git's remote helper does. Killing only the shell would leave the pipes open until sleep exits.
  const grandchild = join(root, 'grandchild.pid')
  const error = await run(
    ['sh', '-c', `echo fetching >&2; sleep 30 & echo $! > ${grandchild}; wait; echo after`],
    root
  ).then(
    () => undefined,
    (caught: unknown) => caught
  )
  expect(performance.now() - started).toBeLessThan(1_500)
  // Killed already (its pipes closed, or the runner could not have returned).
  expect(await reaped(Number(await readFile(grandchild, 'utf8')))).toBe(true)
  expect(error).toBeInstanceOf(BuildCommandError)
  const killed = error as BuildCommandError
  expect(killed.message).toMatch(
    /^command reached the build deadline \(FICUS_BIGBRAIN_BUILD_DEADLINE_MS\) after \d+\.\ds and was killed: sh -c/
  )
  expect(killed.exitCode).toBeNull()
  expect(killed.stderr).toContain('fetching')

  const marker = join(root, 'ran')
  const late = await createBuildRunner({ deadline: Date.now() - 1 })(['touch', marker], root).then(
    () => undefined,
    (caught: unknown) => caught
  )
  expect((late as Error).message).toBe(
    `command was not started because the build deadline (FICUS_BIGBRAIN_BUILD_DEADLINE_MS) had passed: touch ${marker}`
  )
  expect(formatBuildFailure(new ArtifactBuildError('fetch-upstream', late), {})).toContain(
    'exit code: none (not started)'
  )
  expect(await gone(marker)).toBe(true)

  // The per-command timeout still applies when it comes first, and with no deadline at all.
  const timedOut = await createBuildRunner({ deadline: Date.now() + 60_000, commandTimeoutMs: 200 })(
    ['sleep', '30'],
    root
  ).then(
    () => undefined,
    (caught: unknown) => caught
  )
  expect((timedOut as Error).message).toBe('command timed out after 0.2s and was killed: sleep 30')
  expect(await createBuildRunner()(['sh', '-c', 'echo ok'], root)).toEqual({ code: 0, stdout: 'ok\n', stderr: '' })

  // A descendant that leaves the process group keeps the pipes open; the runner stops waiting for them.
  // This part needs setsid(1), which macOS does not ship.
  if (!Bun.which('setsid')) return
  const escapedPid = join(root, 'escaped.pid')
  const escapedStarted = performance.now()
  const escaped = await createBuildRunner({ deadline: Date.now() + 300 })(
    ['sh', '-c', `setsid sh -c 'echo $$ > ${escapedPid}; exec sleep 30' & sleep 30; echo after`],
    root
  ).then(
    () => undefined,
    (caught: unknown) => caught
  )
  expect(performance.now() - escapedStarted).toBeLessThan(4_000)
  expect((escaped as Error).message).toContain('reached the build deadline')
  process.kill(Number(await readFile(escapedPid, 'utf8')), 'SIGKILL')
}, 15_000)

test('Ctrl-C and SIGTERM kill the running command and its helpers, then the scripts exit non-zero', async () => {
  const f = await fixture()
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  // A stand-in for git (the build's first command) and tar (preparation's first command) that hangs in a
  // helper inheriting the pipes, as git-remote-https does, after recording both pids.
  const bin = join(f.root, 'bin')
  await mkdir(bin)
  const pids = join(f.root, 'pids')
  for (const name of ['git', 'tar'])
    await writeFile(
      join(bin, name),
      `#!/bin/sh\necho fetching >&2\nsleep 30 &\necho "$$ $!" > ${JSON.stringify(pids)}.tmp\nmv ${JSON.stringify(pids)}.tmp ${JSON.stringify(pids)}\nwait\n`,
      { mode: 0o755 }
    )
  for (const [script, args, signal, code, heading] of [
    ['build-artifact.ts', ['--out-dir', join(f.root, 'built')], 'SIGINT', 130, 'BigBrain artifact build'],
    [
      'prepare-native-smoke.ts',
      [f.output, join(f.root, 'native')],
      'SIGTERM',
      143,
      'Native BigBrain fixture preparation',
    ],
  ] as const) {
    await rm(pids, { force: true })
    const child = Bun.spawn([process.execPath, join(import.meta.dir, script), ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, [BUILD_DEADLINE_ENV]: '' },
    })
    try {
      const stderr = new Response(child.stderr).text()
      for (let waited = 0; (await gone(pids)) && waited < 10_000; waited += 50) await Bun.sleep(50)
      const [shell, helper] = (await readFile(pids, 'utf8')).trim().split(' ').map(Number) as [number, number]
      const interrupted = performance.now()
      child.kill(signal)
      expect(await child.exited).toBe(code)
      expect(performance.now() - interrupted).toBeLessThan(2_000)
      expect(await stderr).toEndWith(`${heading} interrupted by ${signal}; killed 1 running command(s)\n`)
      // Its own process group is gone, the helper included, instead of running on until the command timeout.
      expect(await reaped(shell)).toBe(true)
      expect(await reaped(helper)).toBe(true)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  }
}, 30_000)

test('the build deadline is read from the environment as epoch milliseconds', () => {
  expect(buildDeadlineFromEnv({})).toBeUndefined()
  expect(buildDeadlineFromEnv({ [BUILD_DEADLINE_ENV]: '' })).toBeUndefined()
  expect(buildDeadlineFromEnv({ [BUILD_DEADLINE_ENV]: '1796241321000' })).toBe(1796241321000)
  for (const bad of ['-1', '1.5', '150s', ' 1', '1'.repeat(16)])
    expect(() => buildDeadlineFromEnv({ [BUILD_DEADLINE_ENV]: bad })).toThrow(
      `invalid_request: ${BUILD_DEADLINE_ENV} must be epoch milliseconds`
    )
})

test('refuses a changed upstream revision before installation/build', async () => {
  const f = await fixture()
  const run: BuildRunner = async (argv, cwd) =>
    argv.includes('rev-parse') ? { code: 0, stdout: 'a'.repeat(40) } : f.run(argv, cwd)
  await expect(buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run })).rejects.toThrow(
    'upstream_revision_mismatch'
  )
  expect(f.calls.some((argv) => argv.includes('install'))).toBe(false)
})
test('refuses tampered binaries and missing corresponding source/license', async () => {
  for (const target of [
    'bigbrain-shared.js',
    'bigbrain-owner-link.js',
    'hanken-grotesk-latin.woff2',
    'ficus-source.tar',
    'source.tar',
    'LICENSE',
  ]) {
    const f = await fixture()
    await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
    await writeFile(join(f.output, target), 'tampered')
    await expect(verifyBigbrainArtifact(f.output)).rejects.toThrow('artifact_invalid')
  }
})
test('refuses symlinked files and preserves existing output rather than merging it', async () => {
  const f = await fixture()
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  await expect(buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })).rejects.toThrow(
    'artifact_output_exists'
  )
  await rm(join(f.output, 'LICENSE'))
  await symlink(join(f.output, 'source.tar'), join(f.output, 'LICENSE'))
  await expect(verifyBigbrainArtifact(f.output)).rejects.toThrow('artifact_invalid')
})
test('refuses unsupported target and malformed provenance', async () => {
  const f = await fixture()
  await expect(
    buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', target: 'darwin-arm64', run: f.run })
  ).rejects.toThrow('unsupported_host')
  expect(f.calls).toHaveLength(0)
  await buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run: f.run })
  const manifest = JSON.parse(await readFile(join(f.output, 'provenance.json'), 'utf8'))
  manifest.upstreamCommit = 'main'
  await writeFile(join(f.output, 'provenance.json'), JSON.stringify(manifest))
  await expect(verifyBigbrainArtifact(f.output)).rejects.toThrow('artifact_invalid')
})

test('an upstream change that emits an unexpected bundle asset fails the build instead of shipping it', async () => {
  const f = await fixture()
  const run: BuildRunner = async (argv, cwd) => {
    const result = await f.run(argv, cwd)
    if (argv[1] === 'build' && argv[2] === 'bin/shared.ts')
      await writeFile(join(argv[argv.indexOf('--outdir') + 1]!, 'unexpected.png'), 'x')
    return result
  }
  await expect(buildBigbrainArtifact({ outDir: f.output, bunVersion: '1.4.2', run })).rejects.toThrow(
    'artifact_build_failed'
  )
})
