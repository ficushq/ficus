import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { inArray } from 'drizzle-orm'
import { db, machineBoxes, machines } from '../../db'
import { withVmSetupLease } from '../sandbox/vm/setup-state'
import { boxStatus, ensureBox, removeBox, SQUAD_REMOVAL_RESUME_COOLDOWN_MS, type BoxManagerDeps } from './box-manager'
import { boxUnixUser } from './box-paths'
import { bindMachineBox, fenceBoxForMigration, getMachineBox, upsertMachineBox, type Machine } from './queries'
import type { SshResult } from './ssh'

// Real machine_boxes queries and the real VM setup lease throughout: the removal
// fence lives in those guards, so a fake bind would hide exactly what this covers.

const machineIds: string[] = []

afterEach(async () => {
  // Box rows cascade with their machine.
  if (machineIds.length > 0) await db.delete(machines).where(inArray(machines.id, machineIds.splice(0)))
})

async function insertMachine(status: string): Promise<Machine> {
  const [machine] = await db
    .insert(machines)
    .values({
      name: `removal-recovery-${randomUUID()}`,
      provider: 'ssh',
      sshHost: 'removal-recovery.example.invalid',
      sshUser: 'test',
      sshKeyId: 'unused',
      sshPublicKey: 'unused',
      status,
      capabilities: { forwarding: 'yes', arch: 'x86_64' },
    })
    .returning()
  machineIds.push(machine.id)
  return machine
}

async function fixture(oldStatus = 'ready') {
  const a = await insertMachine(oldStatus === 'missing' ? 'ready' : oldStatus)
  const b = await insertMachine('ready')
  const sandboxId = `squad_${randomUUID()}`
  const [box] = await db
    .insert(machineBoxes)
    .values({
      sandboxId,
      machineId: a.id,
      unixUser: boxUnixUser(sandboxId),
      port: 50_100,
      status: 'ready',
      authToken: 'fixture-token',
    })
    .returning()
  return { a, b, sandboxId, box }
}

/** Host effects per machine, with `--remove` failing while `failRemove` is set. */
function host(failRemove: { on: boolean }) {
  const effects: string[] = []
  const deps: BoxManagerDeps = {
    runner: {
      async run(machine, command): Promise<SshResult> {
        if (command.includes('box-provision.sh') && command.includes('--remove')) {
          effects.push(`remove@${machine.id}`)
          if (failRemove.on) throw new Error('ssh: connect to host timed out')
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        if (command.includes('box-provision.sh')) {
          effects.push(`provision@${machine.id}`)
          return { exitCode: 0, stdout: 'FICUS_BOX_UID=4321\n', stderr: '' }
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    },
    tunnels: {
      async ensureMaster() {},
      async addForward() {
        return 59_999
      },
      async removeForward(machine) {
        effects.push(`removeForward@${machine.id}`)
      },
      endpointFor: () => 'http://127.0.0.1:59999',
      checkHealth: async () => true,
    },
    fetch: async () => ({ ok: true, status: 200 }) as Response,
    ensureMachineArtifacts: async () => {},
    clearBoxSyncedHashes: async () => {},
    findPrivateArchive: async () => null,
    healthBudgetMs: 10_000,
    sleep: async () => {},
  }
  return { effects, deps }
}

/** The production VM manager calls ensureBox while it owns the box's setup lease. */
function ensureUnderLease(sandboxId: string, machineId: string, deps: BoxManagerDeps) {
  return withVmSetupLease(sandboxId, (assertOwned) =>
    ensureBox({ sandboxId, machineId, env: {}, role: 'squad', specHash: 'spec', assertOwned }, deps)
  )
}

const afterCooldown = () => Date.now() + SQUAD_REMOVAL_RESUME_COOLDOWN_MS + 1_000

test('a stop whose host teardown fails leaves a removal the next ensure resumes, then starts the squad', async () => {
  const { a, sandboxId } = await fixture()
  const failRemove = { on: true }
  const { effects, deps } = host(failRemove)

  // POST /api/squads/:id/sandbox/stop → manager.removeSandbox → removeBox.
  await expect(removeBox(sandboxId, {}, deps)).rejects.toThrow('timed out')
  expect((await getMachineBox(sandboxId))?.status).toBe('removing')
  expect(await boxStatus(sandboxId)).toBe('failed')

  // An immediate ensure does not re-run the teardown it just watched fail.
  await expect(ensureUnderLease(sandboxId, a.id, deps)).rejects.toThrow('retry after')
  expect(effects).toEqual([`removeForward@${a.id}`, `remove@${a.id}`])

  // The host is still failing after the cooldown: the marker stays and nothing is bound.
  await expect(ensureUnderLease(sandboxId, a.id, { ...deps, now: afterCooldown })).rejects.toThrow('timed out')
  expect((await getMachineBox(sandboxId))?.status).toBe('removing')
  expect(effects.filter((effect) => effect.startsWith('provision'))).toEqual([])

  // Once the host answers, the same ensure finishes the teardown and starts the squad.
  failRemove.on = false
  effects.length = 0
  const result = await ensureUnderLease(sandboxId, a.id, { ...deps, now: afterCooldown })
  expect(effects).toEqual([`removeForward@${a.id}`, `remove@${a.id}`, `provision@${a.id}`])
  expect(result.box.status).toBe('ready')
  const row = (await getMachineBox(sandboxId))!
  expect(row).toMatchObject({ machineId: a.id, status: 'ready' })
  // A fresh bind minted a new executor token; the removed box's token is gone.
  expect(row.authToken).not.toBe('fixture-token')
})

test('a re-pin whose old-host teardown fails is retried by the next ensure instead of being refused at bind', async () => {
  const { a, b, sandboxId } = await fixture()
  const failRemove = { on: true }
  const { effects, deps } = host(failRemove)

  // POST /api/squads/:id/machine → ensure pinned to B while the box lives on A.
  await expect(ensureUnderLease(sandboxId, b.id, deps)).rejects.toThrow('timed out')
  expect(await getMachineBox(sandboxId)).toMatchObject({ machineId: a.id, status: 'removing' })
  expect(effects.filter((effect) => effect.startsWith('provision'))).toEqual([])

  failRemove.on = false
  effects.length = 0
  const result = await ensureUnderLease(sandboxId, b.id, { ...deps, now: afterCooldown })
  expect(effects).toEqual([`removeForward@${a.id}`, `remove@${a.id}`, `provision@${b.id}`])
  expect(result.machine.id).toBe(b.id)
  expect(await getMachineBox(sandboxId)).toMatchObject({ machineId: b.id, status: 'ready' })
})

for (const oldHost of ['unreachable', 'terminated', 'missing'] as const) {
  test(`a stranded removal on a ${oldHost} host is re-placed without touching that host`, async () => {
    const { a, b, sandboxId } = await fixture()
    const { effects, deps } = host({ on: true })
    await expect(removeBox(sandboxId, {}, deps)).rejects.toThrow('timed out')
    effects.length = 0

    let getMachine: BoxManagerDeps['getMachine']
    if (oldHost === 'missing') {
      const { getMachine: real } = await import('./queries')
      getMachine = async (id) => (id === a.id ? null : real(id))
    } else {
      await db
        .update(machines)
        .set({ status: oldHost })
        .where(inArray(machines.id, [a.id]))
    }

    // No cooldown applies: nothing will be run on the dead host. Only our local
    // forward to a host row that still exists is cancelled, as ensure's ordinary
    // re-place path does.
    const result = await ensureUnderLease(sandboxId, b.id, { ...deps, ...(getMachine ? { getMachine } : {}) })
    expect(effects).toEqual([...(oldHost === 'missing' ? [] : [`removeForward@${a.id}`]), `provision@${b.id}`])
    expect(result.machine.id).toBe(b.id)
    expect(await getMachineBox(sandboxId)).toMatchObject({ machineId: b.id, status: 'ready' })
  })
}

test('a stranded removal on a host that is neither ready nor dead stays fenced', async () => {
  const { a, b, sandboxId } = await fixture()
  const { effects, deps } = host({ on: true })
  await expect(removeBox(sandboxId, {}, deps)).rejects.toThrow('timed out')
  await db
    .update(machines)
    .set({ status: 'parked' })
    .where(inArray(machines.id, [a.id]))
  effects.length = 0

  await expect(ensureUnderLease(sandboxId, b.id, { ...deps, now: afterCooldown })).rejects.toThrow('parked')
  expect(effects).toEqual([])
  expect(await getMachineBox(sandboxId)).toMatchObject({ machineId: a.id, status: 'removing' })
})

test('recovery never runs while another holder owns the setup lease, and the removal fence still holds', async () => {
  const { a, b, sandboxId, box } = await fixture()
  const { effects, deps } = host({ on: true })
  await expect(removeBox(sandboxId, {}, deps)).rejects.toThrow('timed out')
  effects.length = 0

  // A removal in progress owns the lease; an ensure outside it cannot resume.
  // Call from outside the holder's async context so the lease is not reused.
  let release!: () => void
  let acquired!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  const ready = new Promise<void>((resolve) => (acquired = resolve))
  const holder = withVmSetupLease(sandboxId, async () => {
    acquired()
    await held
  })
  await ready
  try {
    await expect(
      ensureBox({ sandboxId, machineId: a.id, env: {}, role: 'squad' }, { ...deps, now: afterCooldown })
    ).rejects.toThrow('busy')
  } finally {
    release()
    await holder
  }
  expect(effects).toEqual([])

  // The PR 1339 fence is unchanged for every non-recovery writer.
  expect((await getMachineBox(sandboxId))?.status).toBe('removing')
  await expect(bindMachineBox({ sandboxId, unixUser: box.unixUser, machineId: b.id })).rejects.toThrow()
  await expect(upsertMachineBox({ ...box, status: 'ready' })).rejects.toThrow()
  expect(await fenceBoxForMigration(sandboxId, async () => false)).toBe(false)
})
