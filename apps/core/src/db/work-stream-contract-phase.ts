import { randomUUID } from 'node:crypto'
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'

import { WORK_STREAM_SCHEMA_CONTRACT } from './work-stream-contract-fence'
export { WORK_STREAM_SCHEMA_CONTRACT } from './work-stream-contract-fence'
export const WORK_STREAM_CONTRACT_RECORD_PATH = '/etc/ficus/core-schema-contract.json'
const phases = ['reserving', 'reserved', 'fenced', 'committing', 'committed', 'reopened', 'active'] as const
const backendSchema = z.strictObject({
  pid: z.number().int().positive(),
  startedAt: z.iso.datetime(),
  login: z.string().min(1),
  nonce: z.uuid(),
})
const recordSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    contract: z.literal(WORK_STREAM_SCHEMA_CONTRACT),
    operationId: z.uuid(),
    baseOperationId: z.uuid().optional(),
    migratorRole: z.string().min(1).optional(),
    artifact: z.strictObject({
      sha: z.string().regex(/^[a-f0-9]{40}$/),
      digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    }),
    phase: z.enum(phases),
    database: z.strictObject({ name: z.string().min(1), oid: z.number().int().positive() }),
    reservedBackend: backendSchema.optional(),
    fence: z.strictObject({
      runtimeRole: z.string().min(1),
      ownerRole: z.string().min(1),
      retiredRoles: z.array(z.string().min(1)).min(1),
      administrativeRoles: z.array(z.string().min(1)).optional(),
    }),
  })
  .refine(
    (record) => !!record.baseOperationId === !!record.migratorRole && record.baseOperationId !== record.operationId
  )
  .refine(
    (record) => !record.migratorRole || !record.reservedBackend || record.migratorRole === record.reservedBackend.login
  )
  .refine((record) => (record.phase === 'reserving') === (record.reservedBackend === undefined))
export type WorkStreamContractRecord = z.infer<typeof recordSchema>
type Backend = z.infer<typeof backendSchema>

function parsePhaseRecord(input: unknown): WorkStreamContractRecord {
  const decoded = recordSchema.safeParse(input)
  if (!decoded.success) throw new Error('The work stream schema contract record is invalid')
  return decoded.data
}

export async function readWorkStreamContract(path: string): Promise<WorkStreamContractRecord | null> {
  let bytes: string
  try {
    const info = await lstat(path)
    if (
      !info.isFile() ||
      info.mode & 0o022 ||
      info.uid !== (path === WORK_STREAM_CONTRACT_RECORD_PATH ? 0 : process.getuid?.())
    )
      throw new Error('The schema contract record is not a protected file')
    bytes = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  try {
    return parsePhaseRecord(JSON.parse(bytes))
  } catch {
    throw new Error('The work stream schema contract record is invalid')
  }
}

/**
 * One writer at a time. A lock left by an interrupted writer intentionally
 * blocks a retry until the updater establishes what happened; no timer may
 * declare a possibly in-flight contract safe to repeat.
 */
async function withPhaseLock<T>(path: string, run: () => Promise<T>): Promise<T> {
  const lockPath = `${path}.lock`
  const lock = await open(lockPath, 'wx', 0o600)
  try {
    return await run()
  } finally {
    await lock.close()
    await unlink(lockPath)
  }
}

async function writeWorkStreamContract(path: string, record: WorkStreamContractRecord) {
  const checked = parsePhaseRecord(record)
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(temp, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify(checked) + '\n')
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temp, path)
    const dir = await open(dirname(path), 'r')
    try {
      await dir.sync()
    } finally {
      await dir.close()
    }
  } finally {
    await unlink(temp).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    })
  }
}

export async function initializeWorkStreamContract(path: string, record: WorkStreamContractRecord) {
  if (record.phase !== 'reserving') throw new Error('A new schema contract must start at reserving')
  await withPhaseLock(path, async () => {
    const expected = parsePhaseRecord(record)
    const current = await readWorkStreamContract(path)
    // No reservation has been published at this phase, so the controller
    // cannot have closed admission for this operation. Never replace a backend.
    if (current && JSON.stringify(current) === JSON.stringify(expected)) return
    if (current) throw new Error('A different durable schema contract record already exists')
    await writeWorkStreamContract(path, expected)
  })
}

/** Replace only the previous, already adopted forward hold; never replace a published reservation. */
export async function initializeForwardWorkStreamContract(
  path: string,
  active: WorkStreamContractRecord,
  next: WorkStreamContractRecord
) {
  if (
    active.phase !== 'active' ||
    active.baseOperationId ||
    next.phase !== 'reserving' ||
    next.baseOperationId !== active.operationId
  )
    throw new Error('The forward migration does not have a matching active base')
  await withPhaseLock(path, async () => {
    const current = await readWorkStreamContract(path)
    if (JSON.stringify(current) === JSON.stringify(next)) return
    if (
      current &&
      (current.phase !== 'reopened' ||
        current.operationId !== active.operationId ||
        current.artifact.sha !== active.artifact.sha ||
        current.artifact.digest !== active.artifact.digest ||
        current.database.name !== active.database.name ||
        current.database.oid !== active.database.oid)
    )
      throw new Error('An earlier forward migration is still unresolved')
    await writeWorkStreamContract(path, next)
  })
}

export async function advanceWorkStreamContract(
  path: string,
  expected: WorkStreamContractRecord,
  next:
    | { phase: 'reserved'; reservedBackend: Backend }
    | { phase: Exclude<WorkStreamContractRecord['phase'], 'reserved' | 'reserving'> }
) {
  return withPhaseLock(path, async () => {
    const current = await readWorkStreamContract(path)
    if (!current || JSON.stringify(current) !== JSON.stringify(parsePhaseRecord(expected)))
      throw new Error('The schema contract record changed; refresh before continuing')
    if (phases.indexOf(next.phase) !== phases.indexOf(current.phase) + 1)
      throw new Error('The schema contract transition is not allowed')
    const updated = parsePhaseRecord({ ...current, ...next })
    await writeWorkStreamContract(path, updated)
    return updated
  })
}

export async function acknowledgeContractFence(
  path: string,
  input: { operationId: string; nonce: string; phase?: 'fenced' | 'reopened' }
) {
  const current = await readWorkStreamContract(path)
  const phase = input.phase ?? 'fenced'
  const expected = phase === 'fenced' ? 'reserved' : 'committed'
  if (
    current?.phase !== expected ||
    current.operationId !== input.operationId ||
    current.reservedBackend?.nonce !== input.nonce
  )
    throw new Error('The schema contract acknowledgement does not match the current reservation')
  return advanceWorkStreamContract(path, current, { phase })
}

/** A later signed candidate remains on the existing schema floor and login fence. */
export async function adoptWorkStreamContractArtifact(
  path: string,
  expected: WorkStreamContractRecord,
  replacement: Pick<WorkStreamContractRecord, 'operationId' | 'artifact' | 'reservedBackend'>
) {
  return withPhaseLock(path, async () => {
    const current = await readWorkStreamContract(path)
    if (
      !current ||
      JSON.stringify(current) !== JSON.stringify(parsePhaseRecord(expected)) ||
      current.phase !== 'active'
    )
      throw new Error('The current schema contract is not an active upgrade base')
    if (current.operationId === replacement.operationId)
      throw new Error('A later release requires a new schema contract operation')
    const updated = parsePhaseRecord({ ...current, ...replacement, phase: 'reopened' })
    await writeWorkStreamContract(path, updated)
    return updated
  })
}
