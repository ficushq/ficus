import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, readdir, realpath, unlink } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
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

async function releaseDigest(root: string, expectedCommit: string) {
  assertCleanCheckout(root, expectedCommit)
  const core = join(root, 'apps/core')
  for (const directory of ['', 'apps', 'apps/core', 'apps/core/dist', 'apps/core/drizzle', 'apps/core/drizzle/meta']) {
    await assertOwnedPath(join(root, directory), 'directory', 0o022)
  }
  const migrations = (await readdir(join(core, 'drizzle'))).filter((name) => name.endsWith('.sql')).sort()
  // Include the journal and actual SQL bytes; the journal list alone is not
  // proof that the SQL and the API, worker and migration bundles were staged together.
  const paths = [
    ...nativeBundles.map((file) => `dist/${file}`),
    'drizzle/meta/_journal.json',
    ...migrations.map((file) => `drizzle/${file}`),
  ]
  const digest = createHash('sha256')
  for (const path of paths) {
    const absolute = join(core, path)
    await assertOwnedPath(absolute, 'file', 0o022)
    digest
      .update(path)
      .update('\0')
      .update(
        createHash('sha256')
          .update(await readFile(absolute))
          .digest()
      )
      .update('\0')
  }
  return `sha256:${digest.digest('hex')}`
}

async function readReceipt(path: string) {
  await assertOwnedPath(path, 'file', 0o077)
  return JSON.parse(await readFile(path, 'utf8')) as Partial<SourceReleaseReceipt>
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
  const digest = await releaseDigest(checkout, run.commit)
  const receipt: SourceReleaseReceipt = {
    schemaVersion: 1,
    ...run,
    root: checkout,
    label: registration.label,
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
    const dir = await open(directory, 'r')
    try {
      await dir.sync()
    } finally {
      await dir.close()
    }
  } finally {
    await unlink(temp).catch((error) => {
      if (!isMissing(error)) throw error
    })
  }
  return file
}

/** Revalidate receipt bytes before a controller can independently decide whether to activate them. */
export async function verifySourceReleaseReceipt(root: string, home: string, operationId: string) {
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
    record.digest !== (await releaseDigest(checkout, record.commit)) ||
    !(await carriesGuardedFloor(checkout))
  )
    throw new Error('The staged source release does not match the receipt')
  return record
}

if (import.meta.main) {
  await stageSourceReleaseReceipt(process.cwd(), userInfo().homedir)
}
