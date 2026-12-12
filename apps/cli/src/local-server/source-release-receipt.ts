import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readFile, readdir, realpath, unlink } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { readRegistryStrict } from './state'
import { LOCAL_SUPERVISORS, type LocalSupervisor } from './types'

const shaPattern = /^[a-f0-9]{40}$/
const operationPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const nativeBundles = ['index.js', 'worker.js', 'migrate.js']
const contract = 'work-stream-assignees-v1'
const migrator = 'apps/core/dist/migrate.js'
const buildInfoFlag = '--schema-contract-build-info'

export interface SourceReleaseReceipt {
  schemaVersion: 1
  operationId: string
  root: string
  label: string
  supervisor: LocalSupervisor
  schemaContract: typeof contract
  commit: string
  digest: string
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function assertOwnedPath(path: string, type: 'file' | 'directory', forbiddenMode: number) {
  const stat = await lstat(path)
  const kindMatches = type === 'file' ? stat.isFile() : stat.isDirectory()
  if (!kindMatches || stat.uid !== process.getuid?.() || (stat.mode & forbiddenMode) !== 0) {
    throw new Error(`The source release path is not a private owned ${type}: ${path}`)
  }
}

async function registryFor(root: string, home: string) {
  const canonicalHome = await realpath(home)
  await assertOwnedPath(canonicalHome, 'directory', 0o022)
  const ficus = join(canonicalHome, '.ficus')
  await assertOwnedPath(ficus, 'directory', 0o022)
  const cli = join(ficus, 'cli')
  await assertOwnedPath(cli, 'directory', 0o022)
  const registry = join(cli, 'local-server.json')
  await assertOwnedPath(registry, 'file', 0o077)
  const matching = Object.entries(readRegistryStrict(registry).instances).filter(([, entry]) => entry.root === root)
  if (matching.length !== 1 || matching[0]![1].identity !== 2) {
    throw new Error('The source release must belong to one canonical registered checkout')
  }
  const [label, entry] = matching[0]!
  return { cli, label, supervisor: entry.supervisor }
}

function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync(['git', '--no-optional-locks', ...args], {
    cwd: root,
    env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0' },
  })
  if (result.exitCode !== 0) throw new Error('Could not verify the source release checkout')
  return result.stdout.toString().trim()
}

async function runningBuild(root: string) {
  const statusDir = join(root, '.ficus')
  const statusPath = join(statusDir, 'local-update-status.json')
  let run: unknown
  try {
    await assertOwnedPath(statusDir, 'directory', 0o022)
    await assertOwnedPath(statusPath, 'file', 0o022)
    run = JSON.parse(await readFile(statusPath, 'utf8'))
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return null
    throw error
  }
  const state = run as {
    id?: unknown
    status?: unknown
    mode?: unknown
    afterSha?: unknown
    flavor?: { source?: unknown; supervisor?: LocalSupervisor }
    commands?: Array<{ task?: unknown; command?: unknown; status?: unknown } | null>
  } | null
  if (
    state?.status !== 'running' ||
    !['automatic', 'manual', 'offline'].includes(String(state.mode)) ||
    state.flavor?.source !== 'git-checkout' ||
    !state.flavor.supervisor ||
    !LOCAL_SUPERVISORS.includes(state.flavor.supervisor) ||
    typeof state.id !== 'string' ||
    !operationPattern.test(state.id) ||
    typeof state.afterSha !== 'string' ||
    !shaPattern.test(state.afterSha) ||
    !Array.isArray(state.commands) ||
    !state.commands.some(
      (command) =>
        command?.task === 'core' &&
        command.status === 'running' &&
        JSON.stringify(command.command) === '["bun","run","build:core"]'
    ) ||
    git(root, 'rev-parse', 'HEAD') !== state.afterSha
  )
    return null
  return { operationId: state.id, commit: state.afterSha, supervisor: state.flavor.supervisor }
}

function assertCleanCheckout(root: string, expectedCommit: string) {
  if (
    git(root, 'rev-parse', 'HEAD') !== expectedCommit ||
    git(root, 'status', '--porcelain', '--untracked-files=all')
  ) {
    throw new Error('The source release must match the exact clean update checkout')
  }
}

async function carriesGuardedFloor(root: string) {
  const entry = join(root, migrator)
  const compiled = await readFile(entry, 'utf8')
  // Earlier builds accept unknown arguments as ordinary migration commands.
  // Do not execute such an entry to discover whether it supports inspection.
  // Absence gives no receipt; it is not proof that a release is eligible.
  if (!compiled.includes(buildInfoFlag)) return false
  const result = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', entry, buildInfoFlag], {
    cwd: root,
    env: { PATH: process.env.PATH, FICUS_ROOT: root },
  })
  try {
    if (result.exitCode === 0) {
      const data = JSON.parse(result.stdout.toString())
      if (JSON.stringify(data) === JSON.stringify({ schemaContract: contract })) return true
      if (JSON.stringify(data) === JSON.stringify({ schemaContract: null })) return false
    }
  } catch {
    // Treat malformed output like any other inspection failure.
  }
  throw new Error('Could not verify the source candidate schema floor')
}

async function releaseFiles(root: string) {
  const core = join(root, 'apps/core')
  for (const directory of ['', 'apps', 'apps/core', 'apps/core/dist', 'apps/core/drizzle', 'apps/core/drizzle/meta']) {
    await assertOwnedPath(join(root, directory), 'directory', 0o022)
  }
  const migrations = (await readdir(join(core, 'drizzle'))).filter((name) => name.endsWith('.sql')).sort()
  // Include the actual packaged SQL, not just its journal names.
  return [
    ...nativeBundles.map((file) => `dist/${file}`),
    'drizzle/meta/_journal.json',
    ...migrations.map((file) => `drizzle/${file}`),
  ]
}

async function readReleaseFile(path: string, forbiddenMode = 0o022) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & forbiddenMode) !== 0) {
      throw new Error(`The source release path is not a private owned file: ${path}`)
    }
    return await file.readFile()
  } finally {
    await file.close()
  }
}

async function releaseDigest(root: string, paths: string[]) {
  const digest = createHash('sha256')
  for (const path of paths) {
    const file = await readReleaseFile(join(root, 'apps/core', path))
    digest.update(path).update('\0').update(createHash('sha256').update(file).digest()).update('\0')
  }
  return `sha256:${digest.digest('hex')}`
}

async function checkoutReleaseDigest(root: string, commit: string) {
  assertCleanCheckout(root, commit)
  return releaseDigest(root, await releaseFiles(root))
}

async function syncDirectory(path: string) {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Copy and verify the exact migration and serving bundles within an already-claimed controller directory. */
export async function stageVerifiedSourceRelease(
  receipt: Pick<SourceReleaseReceipt, 'root' | 'digest'>,
  stage: string
) {
  const paths = await releaseFiles(receipt.root)
  await mkdir(stage, { mode: 0o700 })
  const directories = new Set([stage])
  for (const path of paths) {
    const destination = join(stage, 'apps/core', path)
    const parent = dirname(destination)
    await mkdir(parent, { mode: 0o700, recursive: true })
    for (let dir = parent; !directories.has(dir); dir = dirname(dir)) directories.add(dir)
    const bytes = await readReleaseFile(join(receipt.root, 'apps/core', path))
    const file = await open(destination, 'wx', 0o400)
    try {
      await file.writeFile(bytes)
      await file.sync()
    } finally {
      await file.close()
    }
  }
  if (
    (await releaseDigest(stage, await releaseFiles(stage))) !== receipt.digest ||
    !(await carriesGuardedFloor(stage))
  ) {
    throw new Error('The protected source stage does not match the verified build receipt')
  }
  // Do not reserve the database until the stage file names and contents are durable.
  for (const directory of [...directories].sort((a, b) => b.length - a.length)) await syncDirectory(directory)
}

async function readReceipt(path: string) {
  return JSON.parse((await readReleaseFile(path, 0o077)).toString('utf8')) as Partial<SourceReleaseReceipt>
}

/** This records the build selection; it never verifies DB control or authorizes startup or DDL. */
export async function stageSourceReleaseReceipt(root: string, home: string): Promise<string | null> {
  const checkout = await realpath(root)
  if (!(await carriesGuardedFloor(checkout))) return null
  const run = await runningBuild(checkout)
  if (!run) return null
  const registration = await registryFor(checkout, home)
  if (run.supervisor !== registration.supervisor) {
    throw new Error('The updater supervisor does not match the source registration')
  }
  return writeCandidateReceipt(checkout, run, registration)
}

async function writeCandidateReceipt(
  checkout: string,
  run: { operationId: string; commit: string },
  registration: Awaited<ReturnType<typeof registryFor>>
) {
  const digest = await checkoutReleaseDigest(checkout, run.commit)
  const receipt: SourceReleaseReceipt = {
    schemaVersion: 1,
    ...run,
    root: checkout,
    label: registration.label,
    supervisor: registration.supervisor,
    schemaContract: contract,
    digest,
  }
  const directory = join(registration.cli, 'schema-candidates')
  await mkdir(directory, { mode: 0o700 }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  })
  await assertOwnedPath(directory, 'directory', 0o077)
  const file = join(directory, `${run.operationId}.json`)
  const temp = join(directory, `.candidate-${randomUUID()}.tmp`)
  try {
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(receipt) + '\n')
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      // Publish atomically without overwriting a receipt from another build.
      await link(temp, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (JSON.stringify(await readReceipt(file)) !== JSON.stringify(receipt)) {
        throw new Error('This source update has a different build receipt', { cause: error })
      }
    }
    await syncDirectory(directory)
  } finally {
    await unlink(temp).catch((error) => {
      if (!isMissing(error)) throw error
    })
  }
  return file
}

/** Revalidate receipt bytes before a controller can independently decide whether to activate them. */
export async function verifySourceReleaseReceipt(
  root: string,
  home: string,
  operationId: string
): Promise<SourceReleaseReceipt> {
  if (!operationPattern.test(operationId)) throw new Error('Invalid source update operation ID')
  const checkout = await realpath(root)
  const registration = await registryFor(checkout, home)
  const directory = join(registration.cli, 'schema-candidates')
  await assertOwnedPath(directory, 'directory', 0o077)
  const record = await readReceipt(join(directory, `${operationId}.json`))
  if (
    record?.schemaVersion !== 1 ||
    record.operationId !== operationId ||
    record.root !== checkout ||
    record.label !== registration.label ||
    record.supervisor !== registration.supervisor ||
    record.schemaContract !== contract ||
    typeof record.commit !== 'string' ||
    !shaPattern.test(record.commit) ||
    record.digest !== (await checkoutReleaseDigest(checkout, record.commit)) ||
    !(await carriesGuardedFloor(checkout))
  )
    throw new Error('The staged source release does not match the receipt')
  return {
    schemaVersion: 1,
    operationId,
    root: checkout,
    label: registration.label,
    supervisor: registration.supervisor,
    schemaContract: contract,
    commit: record.commit,
    digest: record.digest,
  }
}

/** Inspect the built candidate without loading database settings. */
export async function inspectMarkedSourceBuild(root: string): Promise<string | null> {
  if (!(await carriesGuardedFloor(root))) return null
  const commit = git(root, 'rev-parse', 'HEAD')
  assertCleanCheckout(root, commit)
  return commit
}

/** Explicit setup pins its own registered candidate; it never synthesizes an in-app update status. */
export async function stageRegisteredSourceCandidate(input: {
  root: string
  home: string
  operationId: string
  commit: string
}): Promise<string | null> {
  if (!operationPattern.test(input.operationId) || !shaPattern.test(input.commit))
    throw new Error('Invalid source setup release or operation identity')
  const root = await realpath(input.root)
  if (!(await carriesGuardedFloor(root))) return null
  const registration = await registryFor(root, input.home)
  return writeCandidateReceipt(root, { operationId: input.operationId, commit: input.commit }, registration)
}

/**
 * Snapshot a built candidate from its own checkout inside the forward lock.
 * This neither changes the serving checkout nor authorizes any phase transition.
 */
export async function stageIsolatedSourceCandidate(input: {
  root: string
  home: string
  operationId: string
  commit: string
}) {
  if (!operationPattern.test(input.operationId) || !shaPattern.test(input.commit))
    throw new Error('Invalid source update release or operation identity')
  const root = await realpath(input.root)
  const registration = await registryFor(root, input.home)
  const activation = join(registration.cli, 'schema-activation')
  const scope = join(activation, registration.label)
  const forward = join(scope, `forward-${input.operationId}.lock`)
  const fromServing = relative(root, forward)
  if (fromServing !== '..' && !fromServing.startsWith(`..${sep}`) && !isAbsolute(fromServing))
    throw new Error('Source candidate staging requires a separate protected forward directory')
  for (const path of [activation, scope, forward]) await assertOwnedPath(path, 'directory', 0o077)
  const checkout = join(forward, 'checkout')
  await assertOwnedPath(checkout, 'directory', 0o022)
  const digest = await checkoutReleaseDigest(checkout, input.commit)
  if (!(await carriesGuardedFloor(checkout)))
    throw new Error('The staged forward candidate does not carry the guarded schema floor')
  const release = join(forward, 'release')
  await stageVerifiedSourceRelease({ root: checkout, digest }, release)
  await syncDirectory(forward)
  return { operationId: input.operationId, root, commit: input.commit, release, digest }
}

if (import.meta.main) {
  await stageSourceReleaseReceipt(process.cwd(), userInfo().homedir)
}
