import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { inArray } from 'drizzle-orm'
import { db, machineBoxes, machines } from '../../db'
import { withVmSetupLease } from '../sandbox/vm/setup-state'
import {
  boxStatus,
  ensureBox,
  removeBox,
  retryPendingBoxRemoval,
  BOX_REMOVAL_RESUME_COOLDOWN_MS,
  type BoxManagerDeps,
} from './box-manager'
import { BOX_SESSIONS_REMAIN_EXIT_CODE, BoxSessionsRemainError } from './box-sessions-remain'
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
        if (command.includes('box-provision.sh') && !command.includes('--write-server-env')) {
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

const afterCooldown = () => Date.now() + BOX_REMOVAL_RESUME_COOLDOWN_MS + 1_000

test('a stop whose host teardown fails leaves a removal the next ensure resumes, then starts the squad', async () => {
  const { a, sandboxId } = await fixture()
  const failRemove = { on: true }
  const { effects, deps } = host(failRemove)

  // POST /api/squads/:id/sandbox/stop → manager.removeSandbox → removeBox.
  await expect(removeBox(sandboxId, {}, deps)).rejects.toThrow('timed out')
  expect((await getMachineBox(sandboxId))?.status).toBe('removing')
  expect(await boxStatus(sandboxId)).toBe('failed')

  // An immediate ensure does not re-run the teardown it just watched fail.
  await expect(ensureUnderLease(sandboxId, a.id, deps)).rejects.toThrow('try again in a few minutes')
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

// ---------------------------------------------------------------------------
// Non-squad boxes: `--remove` kept the account because sessions remained
// ---------------------------------------------------------------------------

// Every non-squad kind that reaches removeBox: personal agent boxes, the shared
// system-manager box, an archived squad's consultant box, and the throwaway
// devbox pre-warm box. None but the agent box is ever ensured again after its
// removal, so the orphan reconciler's retry is the one that must finish them.
const nonSquadKinds = [
  { kind: 'agent', sandboxId: () => `agent_${randomUUID()}` },
  { kind: 'system-manager', sandboxId: () => `system_manager_${randomUUID()}` },
  { kind: 'consultant', sandboxId: () => `consultants_${randomUUID()}` },
  { kind: 'devbox pre-warm', sandboxId: () => `devbox-prewarm-agent-${randomUUID()}` },
] as const

async function nonSquadFixture(sandboxId: string) {
  const a = await insertMachine('ready')
  const [box] = await db
    .insert(machineBoxes)
    .values({ sandboxId, machineId: a.id, unixUser: boxUnixUser(sandboxId), port: 50_200, status: 'ready' })
    .returning()
  return { a, box }
}

/** Host effects, with `--remove` exiting 76 (sessions remain) while `sessionsRemain` is set. */
function sessionsHost(sessionsRemain: { on: boolean }) {
  const effects: string[] = []
  const commands: string[] = []
  const deps: BoxManagerDeps = {
    runner: {
      async run(machine, command): Promise<SshResult> {
        commands.push(command)
        if (command.includes('box-provision.sh') && command.includes('--remove')) {
          effects.push(`remove@${machine.id}`)
          if (sessionsRemain.on) {
            return {
              exitCode: BOX_SESSIONS_REMAIN_EXIT_CODE,
              stdout: '',
              stderr: 'box-provision.sh: FICUS_BOX_SESSIONS_REMAIN sessions=101 processes=none wait_seconds=10\n',
            }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        if (command.includes('tar czf')) {
          effects.push(`pullArchive@${machine.id}`)
          return { exitCode: 0, stdout: Buffer.from('archive').toString('base64'), stderr: '' }
        }
        if (command.includes('box-provision.sh') && !command.includes('--write-server-env')) {
          effects.push(`provision@${machine.id}`)
          return { exitCode: 0, stdout: 'FICUS_BOX_UID=4321\n', stderr: '' }
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    },
    tunnels: {
      async ensureMaster() {},
      async addForward() {
        return 59_998
      },
      async removeForward(machine) {
        effects.push(`removeForward@${machine.id}`)
      },
      endpointFor: () => 'http://127.0.0.1:59998',
      checkHealth: async () => true,
    },
    fetch: async () => ({ ok: true, status: 200 }) as Response,
    ensureMachineArtifacts: async () => {},
    clearBoxSyncedHashes: async () => {},
    findPrivateArchive: async () => null,
    getArchiveRoot: () => '/archive-root-unused',
    writeArchiveFile: async () => {},
    healthBudgetMs: 10_000,
    sleep: async () => {},
  }
  return { effects, commands, deps }
}

for (const { kind, sandboxId: makeId } of nonSquadKinds) {
  test(`a ${kind} box whose removal was refused while sessions remained is finished by the background retry`, async () => {
    const sandboxId = makeId()
    const { a } = await nonSquadFixture(sandboxId)
    const sessionsRemain = { on: true }
    const { effects, commands, deps } = sessionsHost(sessionsRemain)

    // The caller's removal: the archive is pulled, then --remove keeps the account.
    await expect(removeBox(sandboxId, { archivePrivate: true }, deps)).rejects.toBeInstanceOf(BoxSessionsRemainError)
    expect(effects).toEqual([`removeForward@${a.id}`, `pullArchive@${a.id}`, `remove@${a.id}`])
    const pending = (await getMachineBox(sandboxId))!
    expect(pending.status).toBe('removing')
    expect(await boxStatus(sandboxId)).toBe('failed')
    effects.length = 0

    // Within the cooldown nothing is re-run on the host.
    await expect(retryPendingBoxRemoval(sandboxId, deps)).rejects.toThrow('try again in a few minutes')
    expect(effects).toEqual([])

    await Bun.sleep(5)
    // Sessions still remain after the cooldown: the account is kept again, the
    // archive is not pulled a second time, and the marker is restamped.
    await expect(retryPendingBoxRemoval(sandboxId, { ...deps, now: afterCooldown })).rejects.toBeInstanceOf(
      BoxSessionsRemainError
    )
    expect(effects).toEqual([`removeForward@${a.id}`, `remove@${a.id}`])
    const restamped = (await getMachineBox(sandboxId))!
    expect(restamped.status).toBe('removing')
    expect(restamped.updatedAt.getTime()).toBeGreaterThan(pending.updatedAt.getTime())
    effects.length = 0

    // Once the sessions are gone the next retry removes the account and the row.
    sessionsRemain.on = false
    expect(await retryPendingBoxRemoval(sandboxId, { ...deps, now: afterCooldown })).toBe('removed')
    expect(effects).toEqual([`removeForward@${a.id}`, `remove@${a.id}`])
    expect(await getMachineBox(sandboxId)).toBeNull()

    // Every attempt went through box-provision --remove, which drains sessions
    // before userdel; nothing here runs userdel itself.
    expect(commands.some((command) => /\buserdel\b/.test(command))).toBe(false)
  })
}

test('a retry of a box that is no longer pending does nothing', async () => {
  const sandboxId = `agent_${randomUUID()}`
  await nonSquadFixture(sandboxId)
  const { effects, deps } = sessionsHost({ on: false })

  expect(await retryPendingBoxRemoval(sandboxId, { ...deps, now: afterCooldown })).toBe('skipped')
  expect(effects).toEqual([])
  expect((await getMachineBox(sandboxId))?.status).toBe('ready')
})

test('a background retry skips a box whose setup lease another operation holds', async () => {
  const sandboxId = `system_manager_${randomUUID()}`
  await nonSquadFixture(sandboxId)
  const { effects, deps } = sessionsHost({ on: true })
  await expect(removeBox(sandboxId, { archivePrivate: true }, deps)).rejects.toBeInstanceOf(BoxSessionsRemainError)
  effects.length = 0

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
    expect(await retryPendingBoxRemoval(sandboxId, { ...deps, now: afterCooldown })).toBe('skipped')
  } finally {
    release()
    await holder
  }
  expect(effects).toEqual([])
  expect((await getMachineBox(sandboxId))?.status).toBe('removing')
})

test('an agent box removal that fails for another reason is not fenced, so the caller keeps its retry', async () => {
  const sandboxId = `agent_${randomUUID()}`
  await nonSquadFixture(sandboxId)
  const { deps } = host({ on: true })

  await expect(removeBox(sandboxId, { archivePrivate: false }, deps)).rejects.toThrow('timed out')
  expect((await getMachineBox(sandboxId))?.status).toBe('ready')
})

test('an agent whose box removal is pending gets its box back from the next ensure after the cooldown', async () => {
  const sandboxId = `agent_${randomUUID()}`
  const { a } = await nonSquadFixture(sandboxId)
  const sessionsRemain = { on: true }
  const { effects, deps } = sessionsHost(sessionsRemain)
  const ensureAgent = (extra: BoxManagerDeps = {}) =>
    withVmSetupLease(sandboxId, (assertOwned) =>
      ensureBox(
        { sandboxId, machineId: a.id, env: {}, role: 'agent', specHash: 'spec', assertOwned },
        { ...deps, ...extra }
      )
    )

  // POST /api/agents/:id/sandbox/stop → manager.removeSandbox → removeBox.
  await expect(removeBox(sandboxId, { archivePrivate: true }, deps)).rejects.toBeInstanceOf(BoxSessionsRemainError)
  effects.length = 0

  // The fence holds: no ensure binds the half-removed box before the removal finishes.
  await expect(ensureAgent()).rejects.toThrow('try again in a few minutes')
  expect(effects).toEqual([])

  sessionsRemain.on = false
  const result = await ensureAgent({ now: afterCooldown })
  expect(effects).toEqual([`removeForward@${a.id}`, `remove@${a.id}`, `provision@${a.id}`])
  expect(result.box.status).toBe('ready')
  expect(await getMachineBox(sandboxId)).toMatchObject({ machineId: a.id, status: 'ready' })
})
