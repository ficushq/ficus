import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { LOCAL_INSTANCE_LABEL_RE } from '@ficus/shared'
import { z } from 'zod'
import {
  isProtectedDirectory,
  readPrivateContractFile,
  scopedLoopbackContractDatabaseUrl,
} from './work-stream-contract-local'
import { WORK_STREAM_SCHEMA_CONTRACT } from './work-stream-contract-fence'
import {
  advanceWorkStreamContract,
  readWorkStreamContract,
  type WorkStreamContractRecord,
} from './work-stream-contract-phase'
import { assertForwardReleaseEligible, readForwardContract } from './work-stream-contract-forward'

const release = z.strictObject({
  schemaVersion: z.literal(1),
  pid: z.number().int().positive(),
  root: z.string(),
  label: z.string(),
  operationId: z.uuid(),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  schemaContract: z.literal(WORK_STREAM_SCHEMA_CONTRACT),
  target: z.strictObject({
    containerId: z.string().regex(/^[a-f0-9]{64}$/),
    imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    volume: z.string().min(1),
    database: z.string().min(1),
    oid: z.int().positive().max(0xffffffff),
    systemIdentifier: z.string().regex(/^[0-9]{1,20}$/),
  }),
})
const registry = z.object({
  version: z.literal(3),
  instances: z.record(z.string(), z.unknown()),
})
const registration = z.object({ root: z.string(), identity: z.literal(2) })

interface SourceControllerCaller {
  home: string
  uid: number
  parentPid: number
  script: string
  env: NodeJS.ProcessEnv
}

export interface SourceWorkStreamContract {
  uid: number
  recordPath: string
  runtimePath: string
  stage: string
  digest: string
  database: { name: string; oid: number }
}

function currentSourceControllerCaller(): SourceControllerCaller {
  const { uid, homedir } = userInfo()
  return { uid, home: homedir, parentPid: process.ppid, script: Bun.main, env: process.env }
}

async function readSourceRegistration(caller: SourceControllerCaller) {
  const home = await realpath(caller.home)
  for (let dir = home; ; dir = dirname(dir)) {
    const info = await lstat(dir)
    const stickyRoot = info.uid === 0 && (info.mode & 0o1000) !== 0 && dir !== home
    if (
      !info.isDirectory() ||
      (info.uid !== 0 && info.uid !== caller.uid) ||
      ((info.mode & 0o022) !== 0 && !stickyRoot)
    )
      throw new Error('Source schema contract requires a protected canonical user home')
    if (dir === dirname(dir)) break
  }
  const ficus = join(home, '.ficus')
  const cli = join(ficus, 'cli')
  for (const directory of [ficus, cli]) {
    if (!(await isProtectedDirectory(directory, caller.uid, 0o022)))
      throw new Error('The source schema contract registration is not protected')
  }
  const instances = registry.parse(
    JSON.parse(await readPrivateContractFile(join(cli, 'local-server.json'), caller.uid, 1024 * 1024))
  ).instances
  return { cli, instances }
}

async function readSourceActivation(
  label: string,
  caller: SourceControllerCaller,
  local: Awaited<ReturnType<typeof readSourceRegistration>>,
  forwardOperation?: string
) {
  if (!LOCAL_INSTANCE_LABEL_RE.test(label))
    throw new Error('Source schema contract requires a registered instance label')
  const { cli, instances } = local
  const activation = join(cli, 'schema-activation')
  const scope = join(activation, label)
  const lock = join(scope, forwardOperation ? `forward-${z.uuid().parse(forwardOperation)}.lock` : 'operation.lock')
  const stage = join(lock, 'release')
  try {
    for (const directory of [activation, scope, lock, stage]) {
      if (!(await isProtectedDirectory(directory, caller.uid))) throw new Error('Unprotected activation')
    }
  } catch {
    throw new Error('Schema contract requires a protected source activation directory')
  }
  const owner = release.parse(JSON.parse(await readPrivateContractFile(join(lock, 'owner.json'), caller.uid, 8192)))
  if (owner.label !== label) throw new Error('The source schema contract receipt names another registration')
  const registered = registration.safeParse(instances[label])
  if (
    !registered.success ||
    registered.data.root !== owner.root ||
    !isAbsolute(owner.root) ||
    resolve(owner.root) !== owner.root ||
    (await realpath(owner.root)) !== owner.root
  )
    throw new Error('The source schema contract checkout does not match its canonical registration')
  const recordPath = join(scope, 'core-schema-contract.json')
  try {
    await readPrivateContractFile(recordPath, caller.uid, 16_384)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error('The source schema contract record is not protected', { cause: error })
  }
  return {
    owner,
    scope: {
      uid: caller.uid,
      recordPath,
      runtimePath: join(scope, 'operation.lock', 'runtime.dsn'),
      stage,
      digest: owner.digest,
      database: { name: owner.target.database, oid: owner.target.oid },
    },
  }
}

/** A source coordinator proves its authority under the fixed user registration, not a caller-chosen record path. */
export async function authorizeSourceWorkStreamContract(
  label: string,
  candidateRoot: string,
  caller: SourceControllerCaller = currentSourceControllerCaller(),
  forward = false
): Promise<SourceWorkStreamContract> {
  if (!LOCAL_INSTANCE_LABEL_RE.test(label))
    throw new Error('Source schema contract requires a registered instance label')
  const local = await readSourceRegistration(caller)
  const { owner, scope } = await readSourceActivation(
    label,
    caller,
    local,
    forward ? z.uuid().parse(caller.env.FICUS_SCHEMA_CONTRACT_OPERATION_ID) : undefined
  )
  const entry = join(scope.stage, 'apps/core/dist/migrate.js')
  if (candidateRoot !== scope.stage || caller.script !== entry)
    throw new Error('The source schema contract must run from the registered staged release')
  if (owner.pid !== caller.parentPid)
    throw new Error('The source schema contract must be run by the registered controller parent')
  const env = caller.env
  if (
    owner.operationId !== env.FICUS_SCHEMA_CONTRACT_OPERATION_ID ||
    owner.commit !== env.FICUS_EXPECTED_ARTIFACT_SHA ||
    owner.digest !== env.FICUS_EXPECTED_ARTIFACT_DIGEST ||
    owner.schemaContract !== env.FICUS_EXPECTED_ARTIFACT_CONTRACT
  )
    throw new Error('The source schema contract does not match the pinned operation and release')
  if (
    owner.target.database !== env.FICUS_SCHEMA_CONTRACT_DATABASE_NAME ||
    String(owner.target.oid) !== env.FICUS_SCHEMA_CONTRACT_DATABASE_OID
  )
    throw new Error('The source schema contract does not match the verified database identity')
  return scope
}

export interface SourceServingContract {
  record: WorkStreamContractRecord
  recordPath: string
  databaseUrl: string
}

/** Read the adopted source credential without ambient database settings or coordinator authority. */
export async function loadSourceServingContract(
  checkout: string,
  caller: SourceControllerCaller = currentSourceControllerCaller()
): Promise<SourceServingContract> {
  const local = await readSourceRegistration(caller)
  const candidates = Object.entries(local.instances).flatMap(([label, input]) => {
    const entry = registration.safeParse(input)
    return entry.success && entry.data.root === checkout ? [label] : []
  })
  if (candidates.length !== 1) throw new Error('Marked source runtime requires one canonical registered checkout')
  if (!['index.js', 'worker.js'].some((entry) => caller.script === join(checkout, 'apps/core/dist', entry)))
    throw new Error('Marked source runtime requires the exact registered API or worker bundle')
  const primary = join(local.cli, 'schema-activation', candidates[0]!, 'core-schema-contract.json')
  const record = await readWorkStreamContract(primary)
  if (!record || !['reopened', 'active'].includes(record.phase))
    throw new Error('Marked source runtime requires a reopened or active schema contract')
  await assertForwardReleaseEligible(primary, record)
  const forward = await readForwardContract(primary)
  const { owner, scope } = await readSourceActivation(candidates[0]!, caller, local, forward?.operationId)
  // Preserve the original runtime credential without traversing a replacement lock directory.
  if (!(await isProtectedDirectory(dirname(scope.runtimePath), scope.uid)))
    throw new Error('The protected source runtime lock is missing or unsafe')
  if (
    record.operationId !== owner.operationId ||
    record.artifact.sha !== owner.commit ||
    record.artifact.digest !== owner.digest ||
    record.database.name !== scope.database.name ||
    record.database.oid !== scope.database.oid
  )
    throw new Error('The source schema contract does not match the staged serving release and database')
  // The old native supervisor restarts from the checkout, not from the protected stage.
  await verifySourceContractRelease(scope)
  await verifySourceContractRelease({ ...scope, stage: checkout })
  let raw: string
  try {
    raw = await readPrivateContractFile(scope.runtimePath, scope.uid, 4096)
  } catch {
    throw new Error('The protected source runtime connection is missing or unsafe')
  }
  const databaseUrl = scopedLoopbackContractDatabaseUrl(raw.trim(), 'Source')
  if (
    decodeURIComponent(databaseUrl.username) !== record.fence.runtimeRole ||
    decodeURIComponent(databaseUrl.pathname.slice(1)) !== record.database.name
  )
    throw new Error('The protected source connection does not match the recorded runtime role and database')
  return { record, recordPath: scope.recordPath, databaseUrl: databaseUrl.href }
}

/** Only the serving API can settle the adopted pair, never reopen or migrate the database. */
export async function confirmSourceServingContract(
  checkout: string,
  expected: SourceServingContract,
  verifyDatabase: (record: WorkStreamContractRecord) => Promise<void>,
  ready: () => boolean,
  caller: SourceControllerCaller = currentSourceControllerCaller()
): Promise<boolean> {
  if (!ready()) return false
  if (caller.script !== join(checkout, 'apps/core/dist/index.js'))
    throw new Error('Only the registered source API bundle can confirm activation')
  const current = await loadSourceServingContract(checkout, caller)
  if (
    current.recordPath !== expected.recordPath ||
    current.databaseUrl !== expected.databaseUrl ||
    JSON.stringify({ ...current.record, phase: expected.record.phase }) !== JSON.stringify(expected.record)
  )
    throw new Error('The verified source activation changed before readiness confirmation')
  await verifyDatabase(current.record)
  if (!ready()) return false
  if (current.record.phase === 'reopened')
    await advanceWorkStreamContract(current.recordPath, current.record, { phase: 'active' })
  return true
}

/** The source receipt hashes this exact ordered set: the built pair, migrator, journal and sorted SQL. */
export async function verifySourceContractRelease(scope: SourceWorkStreamContract) {
  const core = join(scope.stage, 'apps/core')
  for (const directory of ['apps', 'apps/core', 'apps/core/dist', 'apps/core/drizzle', 'apps/core/drizzle/meta']) {
    if (!(await isProtectedDirectory(join(scope.stage, directory), scope.uid, 0o022)))
      throw new Error('The staged source release directory is not protected')
  }
  const migrations = (await readdir(join(core, 'drizzle'))).filter((entry) => entry.endsWith('.sql')).sort()
  const paths = [
    'dist/index.js',
    'dist/worker.js',
    'dist/migrate.js',
    'drizzle/meta/_journal.json',
    ...migrations.map((entry) => `drizzle/${entry}`),
  ]
  const digest = createHash('sha256')
  for (const path of paths) {
    const file = await open(join(core, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.uid !== scope.uid || (info.mode & 0o022) !== 0 || info.nlink !== 1)
        throw new Error('The staged source release file is not protected')
      digest
        .update(path)
        .update('\0')
        .update(
          createHash('sha256')
            .update(await file.readFile())
            .digest()
        )
        .update('\0')
    } finally {
      await file.close()
    }
  }
  if (`sha256:${digest.digest('hex')}` !== scope.digest)
    throw new Error('The staged source release digest does not match the protected receipt')
}

export async function readSourceContractRuntimeUrl(scope: SourceWorkStreamContract, path: string, migrator: URL) {
  if (path !== scope.runtimePath)
    throw new Error('Source schema contract requires the lock-local runtime credential file')
  let raw: string
  try {
    raw = await readPrivateContractFile(path, scope.uid, 4096)
  } catch {
    throw new Error('The source runtime credential is not protected')
  }
  const runtime = scopedLoopbackContractDatabaseUrl(raw.trim(), 'Source')
  if (
    runtime.host !== migrator.host ||
    runtime.pathname !== migrator.pathname ||
    runtime.username === migrator.username
  )
    throw new Error('Source migrator and runtime credentials must use distinct logins on the same database')
  return runtime
}
