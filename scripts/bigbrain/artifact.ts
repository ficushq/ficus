import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { MANAGED_BIGBRAIN_UPSTREAM_COMMIT } from '@ficus/shared/managed-bigbrain'
import { computeDigest } from '../artifact/lib/manifest'
import { ArtifactBuildError, BuildCommandError, StageTracker, type StageLog } from './build-failure'

const REPOSITORY = 'https://github.com/elsehow/bigbrain.git'
/** Exactly the committed Ficus inputs of the compiled host/owner-link/members binaries (plus license and
 * lockfile for bundled dependencies), not the whole product repository. */
export const FICUS_SOURCE_PATHS = [
  'LICENSE',
  'package.json',
  'bun.lock',
  '.bun-version',
  'scripts/bigbrain',
  'scripts/setup/systemd',
  'scripts/artifact/lib/manifest.ts',
  'packages/shared/package.json',
  'packages/shared/src/managed-bigbrain.ts',
] as const
/** JS bundles run by the host's pinned Bun (exact version enforced at install and preflight),
 * plus the upstream server's two font assets, which it loads relative to its working directory
 * (units set WorkingDirectory to this immutable release directory). */
export const BUNDLES = {
  'bigbrain-shared': ['bigbrain-shared.js', 'hanken-grotesk-latin-ext.woff2', 'hanken-grotesk-latin.woff2'],
  'bigbrain-owner-link': ['bigbrain-owner-link.js'],
  // Member invites/access/removal via the pinned exports only (member-admin.ts).
  'bigbrain-members': ['bigbrain-members.js'],
  // Upstream server on a Unix socket via exported pinned APIs only (serve-shim.ts).
  'bigbrain-serve': ['bigbrain-serve.js', 'hanken-grotesk-latin-ext.woff2', 'hanken-grotesk-latin.woff2'],
  'ficus-bigbrain-host': ['ficus-bigbrain-host.js'],
} as const
const fileNames = [
  'LICENSE',
  ...BUNDLES['bigbrain-shared'],
  ...BUNDLES['bigbrain-owner-link'],
  ...BUNDLES['bigbrain-members'],
  'bigbrain-serve.js',
  ...BUNDLES['ficus-bigbrain-host'],
  'source.tar',
  'ficus-source.tar',
  'upstream-bun.lock',
] as const
const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/)
const fileFields = Object.fromEntries(fileNames.map((name) => [name, digestSchema])) as Record<
  (typeof fileNames)[number],
  typeof digestSchema
>
export const bigbrainProvenanceSchema = z.strictObject({
  schema: z.literal(1),
  repository: z.literal(REPOSITORY),
  upstreamCommit: z.literal(MANAGED_BIGBRAIN_UPSTREAM_COMMIT),
  ficusRepository: z.literal('https://github.com/ficushq/ficus.git'),
  ficusCommit: z.string().regex(/^[a-f0-9]{40}$/),
  target: z.literal('bun'),
  bunVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  license: z.literal('AGPL-3.0-only'),
  files: z.strictObject(fileFields),
  digest: digestSchema,
})
export type BigbrainArtifactProvenance = z.infer<typeof bigbrainProvenanceSchema>
export type BuildRunner = (argv: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr?: string }>

/** Each build subprocess is killed after this long. */
export const BUILD_COMMAND_TIMEOUT_MS = 300_000
/** Optional absolute deadline (epoch milliseconds) shared by every command of build-artifact.ts and
 * prepare-native-smoke.ts. CI sets it below the step timeout, so a slow fetch or install is killed by the
 * script, whose failure report then prints, rather than by the runner, which prints nothing. */
export const BUILD_DEADLINE_ENV = 'FICUS_BIGBRAIN_BUILD_DEADLINE_MS'
const STDERR_TAIL_BYTES = 16 * 1024
/** After a kill, how long to keep reading output a surviving descendant may still be writing. */
const KILLED_OUTPUT_GRACE_MS = 2_000

/** The kill of each build command now running, so an interrupt reaches its process group. */
const runningCommandKills = new Set<() => void>()
/** Exit status after a forwarded signal: 128 plus the signal number, as a shell reports a process it killed. */
const INTERRUPT_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const

/** Each build command runs in its own process group, so Ctrl-C in a terminal (SIGINT to the foreground group) or a
 * supervisor's SIGTERM reaches only this script and not git or bun install. On either signal, kill every running
 * command's process group the way a timeout does, then exit non-zero at once. Like the default signal action, this
 * skips the scratch and partial-output cleanup. */
export function forwardBuildInterrupts(heading: string): void {
  for (const [signal, code] of Object.entries(INTERRUPT_EXIT_CODES))
    process.on(signal, () => {
      const running = runningCommandKills.size
      for (const kill of runningCommandKills) kill()
      console.error(`${heading} interrupted by ${signal}; killed ${running} running command(s)`)
      process.exit(code)
    })
}

/** The build deadline from the environment, or undefined when it is not set. */
export function buildDeadlineFromEnv(env: Record<string, string | undefined> = process.env): number | undefined {
  const value = env[BUILD_DEADLINE_ENV]
  if (value === undefined || value === '') return undefined
  if (!/^\d{1,15}$/.test(value))
    throw new Error(`invalid_request: ${BUILD_DEADLINE_ENV} must be epoch milliseconds, got ${JSON.stringify(value)}`)
  return Number(value)
}

/** Builder-only subprocesses. No tenant install/download path. Only a bounded stderr tail is kept, for the
 * redacted failure reports of scripts/bigbrain/build-artifact.ts and prepare-native-smoke.ts. A command is
 * killed after commandTimeoutMs, or at the deadline if that comes first; none starts after the deadline. */
export function createBuildRunner(options: { deadline?: number; commandTimeoutMs?: number } = {}): BuildRunner {
  const commandTimeoutMs = options.commandTimeoutMs ?? BUILD_COMMAND_TIMEOUT_MS
  return async (argv, cwd) => {
    const untilDeadline = options.deadline === undefined ? Infinity : options.deadline - Date.now()
    if (untilDeadline <= 0)
      throw new BuildCommandError({
        command: argv,
        exitCode: null,
        signal: 'not started',
        reason: `was not started because the build deadline (${BUILD_DEADLINE_ENV}) had passed`,
      })
    return untilDeadline < commandTimeoutMs
      ? runCommand(argv, cwd, untilDeadline, 'build deadline')
      : runCommand(argv, cwd, commandTimeoutMs, 'command timeout')
  }
}

async function runCommand(
  argv: string[],
  cwd: string,
  timeoutMs: number,
  limit: 'build deadline' | 'command timeout'
): Promise<{ code: number; stdout: string; stderr: string }> {
  const startedAt = performance.now()
  const child = Bun.spawn(argv, {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd, LANG: 'C.UTF-8' },
    stdout: 'pipe',
    stderr: 'pipe',
    // Its own process group, so a kill also reaches helpers it started (git-remote-https, a shell's
    // children) that would otherwise keep the pipes open and the script waiting past its deadline.
    detached: true,
  })
  let overflow = false
  let timedOut = false
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = []
  let stopReading: ReturnType<typeof setTimeout> | undefined
  const kill = () => {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
    // A descendant that left the group could still hold the pipes: stop waiting for them shortly after.
    stopReading ??= setTimeout(() => {
      for (const reader of readers) reader.cancel().catch(() => {})
    }, KILLED_OUTPUT_GRACE_MS)
  }
  runningCommandKills.add(kill)
  const timer = setTimeout(() => {
    timedOut = true
    kill()
  }, timeoutMs)
  const read = async (stream: ReadableStream<Uint8Array>, capture: 'all' | 'tail') => {
    const reader = stream.getReader()
    readers.push(reader)
    const chunks: Uint8Array[] = []
    let tail = Buffer.alloc(0)
    let size = 0
    try {
      for (;;) {
        const result = await reader.read()
        if (result.done) break
        size += result.value.byteLength
        if (capture === 'tail') tail = Buffer.concat([tail, result.value]).subarray(-STDERR_TAIL_BYTES)
        if (size > 1024 * 1024) {
          overflow = true
          kill()
        } else if (capture === 'all') chunks.push(result.value)
      }
    } finally {
      reader.releaseLock()
    }
    return (capture === 'all' ? Buffer.concat(chunks) : tail).toString('utf8')
  }
  try {
    const [stdout, stderr] = await Promise.all([read(child.stdout, 'all'), read(child.stderr, 'tail')])
    const code = await child.exited
    if (overflow || timedOut)
      throw new BuildCommandError({
        command: argv,
        exitCode: child.exitCode,
        signal: child.signalCode === null ? null : String(child.signalCode),
        stderr,
        reason: !timedOut
          ? 'exceeded 1 MiB of output and was killed'
          : limit === 'command timeout'
            ? `timed out after ${timeoutMs / 1000}s and was killed`
            : `reached the build deadline (${BUILD_DEADLINE_ENV}) after ${((performance.now() - startedAt) / 1000).toFixed(1)}s and was killed`,
      })
    return { code, stdout, stderr }
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null) kill()
    clearTimeout(stopReading)
    await child.exited
    runningCommandKills.delete(kill)
  }
}
const runBuild = createBuildRunner()
const hash = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

async function hashFile(path: string): Promise<string> {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  return `sha256:${digest.digest('hex')}`
}

/** Fixed-pin checkout -> frozen deps -> compiled runtime + corresponding source and integrity metadata.
 * The outer signed Core manifest supplies authenticity; this local manifest supplies component integrity.
 * A supplied source repo is read via git archive at the exact commit, never by copying its working tree.
 */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

type BuildOptions = {
  outDir: string
  bunVersion: string
  target?: string
  sourceRepository?: string
  run?: BuildRunner
  /** Receives a line as each stage starts and ends (with its elapsed time). */
  log?: StageLog
}

/** Builds the artifact. Any failure is rethrown as an ArtifactBuildError naming the stage that was running,
 * with the original error (a BuildCommandError for a failed subprocess) as its cause. */
export async function buildBigbrainArtifact(options: BuildOptions): Promise<BigbrainArtifactProvenance> {
  const progress = new StageTracker('validate-options', options.log)
  try {
    return await buildStages(options, progress)
  } catch (error) {
    progress.fail()
    throw new ArtifactBuildError(progress.stage, error)
  }
}

async function buildStages(options: BuildOptions, progress: StageTracker): Promise<BigbrainArtifactProvenance> {
  if ((options.target ?? 'bun') !== 'bun') throw new Error('unsupported_host')
  if (!/^\d+\.\d+\.\d+$/.test(options.bunVersion))
    throw new Error(`artifact_build_failed: invalid .bun-version ${JSON.stringify(options.bunVersion)}`)
  const run = options.run ?? runBuild
  progress.enter('prepare-scratch')
  await mkdir(dirname(resolve(options.outDir)), { recursive: true })
  // Stage on the output filesystem so publication is an atomic rename, not an EXDEV copy.
  const scratch = await mkdtemp(join(dirname(resolve(options.outDir)), '.ficus-bigbrain-build-'))
  const source = join(scratch, 'source')
  const staging = join(scratch, 'artifact')
  const checked = async (argv: string[], cwd = scratch) => {
    const result = await run(argv, cwd)
    if (result.code !== 0) throw new BuildCommandError({ command: argv, exitCode: result.code, stderr: result.stderr })
    return result.stdout.trim()
  }
  try {
    await mkdir(source)
    await mkdir(staging)
    let repository = options.sourceRepository
    if (!repository) {
      progress.enter('fetch-upstream')
      repository = join(scratch, 'repository')
      await checked(['git', 'init', '--bare', repository])
      await checked(['git', '-C', repository, 'fetch', '--depth=1', REPOSITORY, MANAGED_BIGBRAIN_UPSTREAM_COMMIT])
    }
    progress.enter('verify-upstream-revision')
    const resolved = await checked([
      'git',
      '-C',
      repository,
      'rev-parse',
      `${MANAGED_BIGBRAIN_UPSTREAM_COMMIT}^{commit}`,
    ])
    if (resolved !== MANAGED_BIGBRAIN_UPSTREAM_COMMIT) throw new Error('upstream_revision_mismatch')
    progress.enter('extract-upstream-source')
    const archive = join(staging, 'source.tar')
    await checked([
      'git',
      '-C',
      repository,
      'archive',
      '--format=tar',
      '--output',
      archive,
      MANAGED_BIGBRAIN_UPSTREAM_COMMIT,
    ])
    await checked(['tar', '-xf', archive], source)
    // These are from the archived pin, never an untracked/local working tree.
    await copyFile(join(source, 'LICENSE'), join(staging, 'LICENSE'))
    await copyFile(join(source, 'bun.lock'), join(staging, 'upstream-bun.lock'))
    progress.enter('check-bun-version')
    const builderBun = await checked(['bun', '--version'], source)
    if (builderBun !== options.bunVersion)
      throw new Error(
        `artifact_build_failed: builder bun ${builderBun} does not match .bun-version ${options.bunVersion}`
      )
    progress.enter('install-upstream-dependencies')
    await checked(['bun', 'install', '--frozen-lockfile', '--ignore-scripts'], source)
    progress.enter('resolve-ficus-commit')
    const ficusRoot = fileURLToPath(new URL('../../', import.meta.url))
    const ficusCommit = await checked(['git', '-C', ficusRoot, 'rev-parse', 'HEAD^{commit}'])
    if (!/^[a-f0-9]{40}$/.test(ficusCommit)) throw new Error('artifact_build_failed: unexpected Ficus commit id')
    // Corresponding Ficus source must actually match the policy compiled into this component.
    progress.enter('check-ficus-source-clean')
    await checked(['git', '-C', ficusRoot, 'diff', '--quiet', 'HEAD', '--', ...FICUS_SOURCE_PATHS])
    progress.enter('archive-ficus-source')
    await checked([
      'git',
      '-C',
      ficusRoot,
      'archive',
      '--format=tar',
      '--output',
      join(staging, 'ficus-source.tar'),
      ficusCommit,
      '--',
      ...FICUS_SOURCE_PATHS,
    ])
    progress.enter('write-entry-shims')
    const shimEntry = '.ficus-owner-link-entry.ts'
    await writeFile(
      join(source, shimEntry),
      `import { ownerLinkMain } from ${JSON.stringify(join(ficusRoot, 'scripts/bigbrain/owner-link.ts'))};\nimport { createAppLink } from './lib/sharedInvites.ts';\nawait ownerLinkMain(createAppLink);\n`
    )
    const membersEntry = '.ficus-members-entry.ts'
    await writeFile(
      join(source, membersEntry),
      [
        `import { memberAdminMain } from ${JSON.stringify(join(ficusRoot, 'scripts/bigbrain/member-admin.ts'))};`,
        `import { createMemberInvite, pendingMemberInvites, cancelMemberInvite, sharedVaultIdentity } from './lib/sharedInvites.ts';`,
        `import { listMembers, ownerOf, setMemberPermissions, revokeMember } from './lib/sharedMembers.ts';`,
        `import { SharedMemberBusyError } from './lib/sharedMemberLock.ts';`,
        `import { writeAtomic } from './lib/fsx.ts';`,
        `await memberAdminMain({ listMembers, ownerOf, pendingMemberInvites, createMemberInvite, cancelMemberInvite, setMemberPermissions, revokeMember, BusyError: SharedMemberBusyError, sharedVaultIdentity, writeAtomic });`,
        '',
      ].join('\n')
    )
    const serveEntry = '.ficus-serve-entry.ts'
    await writeFile(
      join(source, serveEntry),
      [
        `import { serveShimMain } from ${JSON.stringify(join(ficusRoot, 'scripts/bigbrain/serve-shim.ts'))};`,
        `import { holdSharedVault, SharedVault } from './lib/sharedVault.ts';`,
        `import { makeSharedApiHandler, MAX_SHARED_REQUEST_BYTES } from './lib/sharedVaultApi.ts';`,
        `import { parsePublicUrl } from './lib/sharedOAuth.ts';`,
        `import { ensureDir } from './lib/fsx.ts';`,
        `import { parse as parseYaml } from 'yaml';`,
        `serveShimMain({ holdSharedVault, SharedVault, makeSharedApiHandler, MAX_SHARED_REQUEST_BYTES, ensureDir, parseYaml, parsePublicUrl });`,
        '',
      ].join('\n')
    )
    // One isolated output directory per bundle: the exact expected file set, nothing else.
    for (const [entry, name, cwd] of [
      ['bin/shared.ts', 'bigbrain-shared', source],
      [shimEntry, 'bigbrain-owner-link', source],
      [membersEntry, 'bigbrain-members', source],
      [serveEntry, 'bigbrain-serve', source],
      // Ficus host code from the committed tree checked above (clean diff for these paths).
      ['scripts/bigbrain/host-main.ts', 'ficus-bigbrain-host', ficusRoot],
    ] as const) {
      progress.enter(`bundle-${name}`)
      const out = join(scratch, `bundle-${name}`)
      await checked(
        [
          'bun',
          'build',
          entry,
          '--target=bun',
          '--outdir',
          out,
          `--entry-naming=${name}.[ext]`,
          '--asset-naming=[name].[ext]',
        ],
        cwd
      )
      const produced = (await readdir(out)).sort()
      if (JSON.stringify(produced) !== JSON.stringify([...BUNDLES[name]].sort()))
        throw new Error(`artifact_build_failed: unexpected bundle files ${JSON.stringify(produced)}`)
      for (const file of produced) {
        // Shared assets (fonts) are emitted by more than one bundle: identical bytes only.
        if (await exists(join(staging, file))) {
          if (!(await readFile(join(staging, file))).equals(await readFile(join(out, file))))
            throw new Error(`artifact_build_failed: shared asset ${file} differs between bundles`)
          continue
        }
        await rename(join(out, file), join(staging, file))
        await chmod(join(staging, file), 0o644)
      }
    }
    progress.enter('write-provenance')
    const files = Object.fromEntries(
      await Promise.all(fileNames.map(async (name) => [name, await hashFile(join(staging, name))]))
    ) as BigbrainArtifactProvenance['files']
    const manifest = bigbrainProvenanceSchema.parse({
      schema: 1,
      repository: REPOSITORY,
      upstreamCommit: MANAGED_BIGBRAIN_UPSTREAM_COMMIT,
      ficusRepository: 'https://github.com/ficushq/ficus.git',
      ficusCommit,
      target: 'bun',
      bunVersion: options.bunVersion,
      license: 'AGPL-3.0-only',
      files,
      digest: computeDigest(files),
    })
    await writeFile(join(staging, 'provenance.json'), JSON.stringify(manifest, null, 2) + '\n')
    await verifyBigbrainArtifact(staging)
    progress.enter('publish')
    await mkdir(dirname(options.outDir), { recursive: true })
    // Refuse existing output (including symlinks), never merge a prior artifact.
    try {
      await lstat(options.outDir)
      throw new Error('artifact_output_exists')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    await rename(staging, options.outDir)
    progress.finish()
    return manifest
  } catch (error) {
    // Logged before the scratch cleanup, so the elapsed time is the failing stage's own.
    progress.fail()
    throw error
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export async function verifyBigbrainArtifact(root: string): Promise<BigbrainArtifactProvenance> {
  try {
    const names = [...fileNames, 'provenance.json']
    if (!(await lstat(root)).isDirectory() || (await lstat(root)).isSymbolicLink()) throw new Error()
    const entries = await readdir(root)
    if (entries.length !== names.length || entries.some((name) => !names.includes(name as (typeof names)[number])))
      throw new Error()
    for (const name of names) {
      const info = await lstat(join(root, name))
      if (!info.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error()
    }
    if ((await lstat(join(root, 'provenance.json'))).size > 16384) throw new Error()
    const manifest = bigbrainProvenanceSchema.parse(JSON.parse(await readFile(join(root, 'provenance.json'), 'utf8')))
    for (const name of fileNames) if ((await hashFile(join(root, name))) !== manifest.files[name]) throw new Error()
    if (computeDigest(manifest.files) !== manifest.digest) throw new Error()
    return manifest
  } catch {
    throw new Error('artifact_invalid')
  }
}

/** CI/development preparation only, before the smoke test starts. No implicit test/runtime installs.
 * Any failure is rethrown as an ArtifactBuildError naming the stage that was running, with the original
 * error (a BuildCommandError for a failed tar or bun install) as its cause, for the redacted report of
 * scripts/bigbrain/prepare-native-smoke.ts. A partly prepared output directory is removed. */
export async function prepareBigbrainNativeSmoke(options: {
  artifactDir: string
  outDir: string
  run?: BuildRunner
  /** Receives a line as each stage starts and ends (with its elapsed time). */
  log?: StageLog
}): Promise<void> {
  const progress = new StageTracker('verify-artifact', options.log)
  try {
    const manifest = await verifyBigbrainArtifact(options.artifactDir)
    const run = options.run ?? runBuild
    progress.enter('create-output')
    // Not recursive: an existing directory is refused here and never removed by the cleanup below.
    await mkdir(options.outDir, { mode: 0o700 })
    try {
      for (const [stage, argv] of [
        ['extract-upstream-source', ['tar', '-xf', join(options.artifactDir, 'source.tar')]],
        ['install-upstream-dependencies', ['bun', 'install', '--frozen-lockfile', '--ignore-scripts']],
      ] as const) {
        progress.enter(stage)
        const result = await run([...argv], options.outDir)
        if (result.code !== 0)
          throw new BuildCommandError({ command: [...argv], exitCode: result.code, stderr: result.stderr })
      }
      progress.enter('verify-installed-lockfile')
      if (hash(await readFile(join(options.outDir, 'bun.lock'))) !== manifest.files['upstream-bun.lock'])
        throw new Error('artifact_invalid: installed bun.lock does not match the artifact upstream-bun.lock')
    } catch (error) {
      progress.fail()
      await rm(options.outDir, { recursive: true, force: true })
      throw error
    }
    progress.finish()
  } catch (error) {
    progress.fail()
    throw new ArtifactBuildError(progress.stage, error)
  }
}
