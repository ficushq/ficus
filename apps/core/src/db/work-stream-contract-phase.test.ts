import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acknowledgeContractFence,
  adoptWorkStreamContractArtifact,
  advanceWorkStreamContract,
  initializeWorkStreamContract,
  readWorkStreamContract,
} from './work-stream-contract-phase'

const fixture = () => ({
  schemaVersion: 1 as const,
  contract: 'work-stream-assignees-v1' as const,
  operationId: crypto.randomUUID(),
  artifact: { sha: 'a'.repeat(40), digest: `sha256:${'b'.repeat(64)}` },
  phase: 'reserving' as const,
  database: { name: 'test', oid: 23 },
  fence: { runtimeRole: 'worker-new', ownerRole: 'worker-old', retiredRoles: ['worker-old'] },
})

test('a different artifact or backend cannot acknowledge or replace an in-progress contract', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ficus-contract-fixture-'))
  try {
    const path = join(dir, 'phase.json')
    const initial = fixture()
    await initializeWorkStreamContract(path, initial)
    await initializeWorkStreamContract(path, initial)
    await expect(
      initializeWorkStreamContract(path, { ...initial, database: { ...initial.database, oid: 24 } })
    ).rejects.toThrow('already exists')
    await expect(
      initializeWorkStreamContract(path, {
        ...fixture(),
        artifact: { ...initial.artifact, digest: `sha256:${'c'.repeat(64)}` },
      })
    ).rejects.toThrow('already exists')
    const backend = { pid: 23, startedAt: '2026-12-11T00:00:00.000Z', login: 'migrator', nonce: crypto.randomUUID() }
    const reserved = await advanceWorkStreamContract(path, initial, { phase: 'reserved', reservedBackend: backend })
    await expect(
      acknowledgeContractFence(path, { operationId: initial.operationId, nonce: crypto.randomUUID() })
    ).rejects.toThrow('reservation')
    await expect(initializeWorkStreamContract(path, initial)).rejects.toThrow('already exists')
    const fenced = await acknowledgeContractFence(path, { operationId: initial.operationId, nonce: backend.nonce })
    expect(fenced.phase).toBe('fenced')
    await expect(advanceWorkStreamContract(path, reserved, { phase: 'committing' })).rejects.toThrow('changed')
    const committing = await advanceWorkStreamContract(path, fenced, { phase: 'committing' })
    await expect(
      acknowledgeContractFence(path, { operationId: initial.operationId, nonce: backend.nonce })
    ).rejects.toThrow('reservation')
    expect(await readWorkStreamContract(path)).toEqual(committing)
    const committed = await advanceWorkStreamContract(path, committing, { phase: 'committed' })
    await expect(
      advanceWorkStreamContract(path, committed, { phase: 'reserved', reservedBackend: backend })
    ).rejects.toThrow('transition')
    await expect(adoptWorkStreamContractArtifact(path, committed, fixture())).rejects.toThrow(
      'not an active upgrade base'
    )
    const reopened = await acknowledgeContractFence(path, {
      operationId: initial.operationId,
      nonce: backend.nonce,
      phase: 'reopened',
    })
    const active = await advanceWorkStreamContract(path, reopened, { phase: 'active' })
    const next = {
      operationId: crypto.randomUUID(),
      artifact: { sha: 'c'.repeat(40), digest: `sha256:${'d'.repeat(64)}` },
    }
    const adopted = await adoptWorkStreamContractArtifact(path, active, next)
    expect(adopted).toMatchObject({ ...next, phase: 'reopened', database: fixture().database, fence: fixture().fence })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a malformed on-disk record is not treated as a first install', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ficus-contract-fixture-'))
  try {
    const path = join(dir, 'phase.json')
    await writeFile(path, '{"phase":"not-a-known-phase"}', { mode: 0o600 })
    await expect(readWorkStreamContract(path)).rejects.toThrow('invalid')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
