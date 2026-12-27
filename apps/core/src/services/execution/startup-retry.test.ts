import { HostCapacityUnavailableError } from '../machines/host-capacity-store'
import { VmPostProvisionSetupError, VmProvisionFailedError, coalesceVmProvision } from '../sandbox/vm/provision-flight'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import {
  agents,
  agentTypes,
  executions,
  executionAdmissionReservations,
  recoveryEpisodes,
  vmBoxProvisionAttempts,
} from '../../db/schema'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { Execution } from '../../entities/Execution'
import * as runners from '../../entities/agent-runners'
import {
  BOX_HOST_MEMORY_PRESSURE_RETRY_DELAYS_MS,
  BOX_PORT_BUSY_RETRY_DELAYS_MS,
  MACHINE_STARTUP_RETRY_DELAYS_MS,
  SANDBOX_PROVISION_BACKOFF_RETRY_CODE,
  SANDBOX_SSH_TIMEOUT_RETRY_CODE,
  SANDBOX_SSH_TIMEOUT_RETRY_DELAYS_MS,
  STARTUP_RETRY_DELAYS_MS,
  sshTimeoutRetryDelayMs,
  provisionBackoffRetryDelayMs,
  capacityWaitDelay,
  capacityRefusalDetails,
  startupRetryCode,
  startupRetryDelays,
  startupRetryNotice,
} from './startup-retry'
import { installBoxOnMachine, boxUnixUser } from '../machines/box-manager'
import type { Machine } from '../machines/queries'
import { BoxPortBusyError } from '../machines/box-port-busy'
import { BoxHostMemoryPressureError } from '../machines/box-host-memory-pressure'
import { streamManager } from '../streaming/buffer'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { MachineUnavailableError, resolvePlacement } from '../machines/placement'
import { MachineNotReadyError } from '../machines/queries'
import { removeSession } from './session-state'
import {
  AdmissionReservationStore,
  attachAdmissionEffectPhase,
  attachAdmissionLeaseToError,
} from '../maintenance/admission-reservation'
import { SshTimeoutError } from '../machines/ssh'

const connectionFailure = () =>
  Object.assign(new Error('too many connections for role "test_tenant"'), { code: '53300' })

describe('startup retry classification', () => {
  it('backs off capacity polling and stops at a fixed thirty-minute wall-clock ceiling', () => {
    const now = Date.now()
    expect(capacityWaitDelay(null, now)).toBe(5_000)
    expect(capacityWaitDelay(new Date(now - 3 * 60_000), now)).toBe(30_000)
    expect(capacityWaitDelay(new Date(now - 12 * 60_000), now)).toBe(60_000)
    expect(capacityWaitDelay(new Date(now - 30 * 60_000), now)).toBeUndefined()
  })

  it.each([
    '53300',
    '57P01',
    '57P02',
    '57P03',
    '08001',
    '08003',
    '08006',
    'CONNECTION_CLOSED',
    'CONNECTION_ENDED',
    'CONNECTION_DESTROYED',
  ])('recognizes structured database failure %s through wrappers', (code) => {
    const cause = Object.assign(new Error('database failure'), { code })
    expect(startupRetryCode(new Error('Failed query', { cause }))).toBe(code)
  })

  it.each([
    'provider overloaded',
    '429 Too Many Requests',
    'too many connections for role "test_tenant"',
    'invalid credentials',
    'bug',
  ])('does not infer retryability from prose: %s', (message) => expect(startupRetryCode(new Error(message))).toBeNull())

  it('rejects permanent SQL failures and cyclic causes', () => {
    expect(startupRetryCode(Object.assign(new Error('auth'), { code: '28P01' }))).toBeNull()
    expect(startupRetryCode(Object.assign(new Error('constraint'), { code: '23505' }))).toBeNull()
    const error = new Error('cycle')
    error.cause = error
    expect(startupRetryCode(error)).toBeNull()
  })
})

describe('sandbox provision backoff startup retry classification', () => {
  it('treats a replayed failure inside the provisioner backoff as a wait until retryAt', () => {
    const now = Date.now()
    const replay = new VmProvisionFailedError('agent_x', 7, new Date(now + 30_000))
    expect(startupRetryCode(new Error('setup wrapper', { cause: replay }))).toBe(SANDBOX_PROVISION_BACKOFF_RETRY_CODE)
    expect(provisionBackoffRetryDelayMs(replay, now)).toBe(31_000)
    expect(startupRetryNotice(replay)).toContain('backoff')
  })

  it('bounds the wait between one second and the 15-minute provisioner cap', () => {
    const now = Date.now()
    expect(provisionBackoffRetryDelayMs(new VmProvisionFailedError('agent_x', 1, new Date(now - 5_000)), now)).toBe(
      1_000
    )
    expect(
      provisionBackoffRetryDelayMs(new VmProvisionFailedError('agent_x', 1, new Date(now + 60 * 60_000)), now)
    ).toBe(15 * 60_000 + 1_000)
  })

  it('keeps a more specific allowlisted cause and ignores a replay without a retry time', () => {
    const busy = Object.assign(new Error('busy'), { name: 'BoxPortBusyError' })
    expect(startupRetryCode(new VmProvisionFailedError('agent_x', 1, new Date(Date.now() + 30_000), busy))).toBe(
      'box_port_busy'
    )
    expect(startupRetryCode(new VmProvisionFailedError('agent_x', 1, null))).toBeNull()
    expect(provisionBackoffRetryDelayMs(new Error('ssh command timed out after 30000ms'))).toBeUndefined()
  })
})

describe('machine readiness startup retry classification', () => {
  it.each(['registered', 'bootstrapping', 'unreachable'])(
    'waits for a machine that is %s, through wrappers, from either placement or bind',
    (status) => {
      const placement = new MachineUnavailableError(`machine host-noah is not ready (status ${status})`, status)
      expect(startupRetryCode(placement)).toBe(`machine_${status}`)
      expect(startupRetryCode(new Error('ensure failed', { cause: placement }))).toBe(`machine_${status}`)
      const bind = new MachineNotReadyError(`machine m1 is not ready (status ${status}); refusing to bind`, status)
      expect(startupRetryCode(bind)).toBe(`machine_${status}`)
    }
  )

  it.each(['parked', 'reaping', 'terminated'])('fails at once for a machine that is %s', (status) => {
    expect(
      startupRetryCode(new MachineUnavailableError(`machine m1 is not ready (status ${status})`, status))
    ).toBeNull()
  })

  it('does not infer a machine status from prose or a missing status', () => {
    expect(startupRetryCode(new Error('machine host-noah is not ready (status bootstrapping)'))).toBeNull()
    expect(startupRetryCode(new MachineUnavailableError('no ready shared machine registered'))).toBeNull()
  })
})

const BUSY_DIAGNOSTICS = [
  '--- journal for ficus-box-u.socket (last 20 lines) ---',
  'Failed to create listening socket (127.0.0.1:51276): Address already in use',
  "--- sockets holding port 51276 (ss -tanp 'sport = :51276') ---",
  'ESTAB 0 0 127.0.0.1:51276 127.0.0.1:50080 users:(("sshd",pid=4242,fd=9))',
  'box-provision.sh: FICUS_BOX_PORT_BUSY port=51276',
].join('\n')
const portBusy = () => new BoxPortBusyError('agent_x', 'mh-noah', 51276, BUSY_DIAGNOSTICS, 'provision')

describe('busy box port startup retry classification', () => {
  it('retries a busy box port, through wrappers', () => {
    expect(startupRetryCode(portBusy())).toBe('box_port_busy')
    expect(startupRetryCode(new Error('ensure failed', { cause: portBusy() }))).toBe('box_port_busy')
  })

  it('never retries other box provisioning failures, whatever they say', () => {
    expect(startupRetryCode(new Error('box-provision failed for agent_x (exit 1): Address already in use'))).toBeNull()
    expect(startupRetryCode(new Error('sandbox-server restart failed for agent_x (exit 1): port busy'))).toBeNull()
  })

  it('names the port and its holder in the stream notice', () => {
    expect(startupRetryNotice(new Error('wrapped', { cause: portBusy() }))).toBe(
      'The sandbox could not start because its port on the machine is busy ' +
        '(port 51276 on mh-noah is busy: held by ESTAB 0 0 127.0.0.1:51276 127.0.0.1:50080 users:(("sshd",pid=4242,fd=9))); ' +
        'this will retry automatically.'
    )
  })

  it('keeps a short bounded backoff schedule', () => {
    expect([...BOX_PORT_BUSY_RETRY_DELAYS_MS]).toEqual([10_000, 20_000, 40_000, 80_000, 160_000])
  })
})

describe('host memory pressure startup retry classification', () => {
  const pressure = () =>
    new BoxHostMemoryPressureError(
      'squad_x',
      'mh-test',
      'box-provision.sh: FICUS_HOST_MEMORY_PRESSURE box=box_test some avg10=97.10 full avg10=95.03'
    )

  it('waits out host memory pressure, through wrappers, on its own longer schedule', () => {
    expect(startupRetryCode(new Error('ensure failed', { cause: pressure() }))).toBe('box_host_memory_pressure')
    expect([...startupRetryDelays('box_host_memory_pressure')]).toEqual([...BOX_HOST_MEMORY_PRESSURE_RETRY_DELAYS_MS])
    expect([...BOX_HOST_MEMORY_PRESSURE_RETRY_DELAYS_MS]).toEqual([30_000, 60_000, 120_000, 240_000, 480_000])
  })

  it('names host memory pressure in the stream notice', () => {
    expect(startupRetryNotice(pressure())).toBe(
      'The sandbox machine is under heavy memory pressure (memory pressure some avg10=97.10 full avg10=95.03 on mh-test), ' +
        'so the sandbox could not be set up yet; this will retry automatically.'
    )
  })

  it('does not treat a containment failure that mentions memory as pressure', () => {
    expect(
      startupRetryCode(new Error('box-provision failed (exit 1): Docker containment failed: memory pressure'))
    ).toBeNull()
  })
})

describe('sandbox SSH timeout startup retry classification', () => {
  const timeout = () => new SshTimeoutError('ssh command timed out after 30000ms', 30_000)

  it('retries an SSH timeout by type, through the setup phase and wrappers, on a bounded schedule', () => {
    expect(startupRetryCode(timeout())).toBe(SANDBOX_SSH_TIMEOUT_RETRY_CODE)
    expect(startupRetryCode(attachAdmissionEffectPhase(timeout(), 'sandbox-ensure'))).toBe(
      SANDBOX_SSH_TIMEOUT_RETRY_CODE
    )
    expect(startupRetryCode(new Error('ensure failed', { cause: timeout() }))).toBe(SANDBOX_SSH_TIMEOUT_RETRY_CODE)
    expect([...startupRetryDelays(SANDBOX_SSH_TIMEOUT_RETRY_CODE)]).toEqual([30_000, 60_000, 120_000])
    expect(startupRetryNotice(timeout())).toBe(
      'The sandbox machine did not answer in time while the sandbox was being set up; this will retry automatically.'
    )
  })

  it('recognizes the structured code replayed from a shared provisioning attempt, and waits out its backoff', () => {
    const now = Date.now()
    const cause = Object.assign(new Error('Shared physical provisioning failed'), {
      code: SANDBOX_SSH_TIMEOUT_RETRY_CODE,
    })
    const replay = new VmProvisionFailedError('agent_x', 4, new Date(now + 240_000), cause)
    expect(startupRetryCode(replay)).toBe(SANDBOX_SSH_TIMEOUT_RETRY_CODE)
    // The provisioner backoff outlasts the scheduled delay, so the retry waits for it.
    expect(sshTimeoutRetryDelayMs(replay, 0, now)).toBe(241_000)
    expect(sshTimeoutRetryDelayMs(timeout(), 1, now)).toBe(60_000)
    expect(sshTimeoutRetryDelayMs(timeout(), SANDBOX_SSH_TIMEOUT_RETRY_DELAYS_MS.length, now)).toBeUndefined()
  })

  it('never retries permanent SSH failures or a timeout named only in prose', () => {
    expect(startupRetryCode(new Error('ssh command timed out after 30000ms'))).toBeNull()
    expect(
      startupRetryCode(new Error('box-provision failed for agent_x (exit 255): Permission denied (publickey).'))
    ).toBeNull()
    expect(
      startupRetryCode(Object.assign(new Error('host key for m1 is not trusted'), { name: 'HostKeyNotTrustedError' }))
    ).toBeNull()
  })
})

describe('durable startup retry', () => {
  let agent: Agent
  let typeId: string

  beforeEach(async () => {
    typeId = `startup-retry-${crypto.randomUUID()}`
    await AgentType.create({ id: typeId, name: 'Startup retry test', model: 'test', systemPrompt: 'test' })
    agent = await Agent.create({ agentTypeId: typeId })
  })

  afterEach(async () => {
    removeSession(agent.id)
    await db.delete(executions).where(eq(executions.agentId, agent.id))
    await db.delete(agents).where(eq(agents.id, agent.id))
    await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
  })

  it('fails unknown capacity immediately with the machine and reason instead of polling forever', async () => {
    const machineId = crypto.randomUUID()
    const runner = spyOn(runners, 'createRunner').mockRejectedValue(
      new HostCapacityUnavailableError({ allowed: false, machineId, reason: 'unknown' })
    )
    try {
      const execution = await agent.queueExecution({ message: 'Missing host CPU facts' })
      expect(await execution.start()).toBe(true)
      await execution.run()
      await execution.reload()
      expect(execution.status).toBe('failed')
      expect(execution.error).toContain(machineId)
      expect(execution.error).toContain('unknown')
    } finally {
      runner.mockRestore()
    }
  })

  it('keeps the first capacity-wait timestamp across pickups, backs off, and fails after the wall-clock ceiling', async () => {
    const machineId = crypto.randomUUID()
    const runner = spyOn(runners, 'createRunner').mockRejectedValue(
      new HostCapacityUnavailableError({ allowed: false, machineId, reason: 'quota' })
    )
    try {
      let execution = await agent.queueExecution({ message: 'Bounded capacity wait' })
      expect(await execution.start()).toBe(true)
      await execution.run()
      execution = await Execution.mustFind(execution.id)
      expect(execution.startupCapacityWaitAt).toBeInstanceOf(Date)
      expect(execution.startupRetryCount).toBe(0)
      const firstWait = new Date(Date.now() - 3 * 60_000)
      await db
        .update(executions)
        .set({ startupCapacityWaitAt: firstWait, startupRetryAt: new Date(0) })
        .where(eq(executions.id, execution.id))
      execution = await Execution.mustFind(execution.id)
      expect(await execution.start()).toBe(true)
      const before = Date.now()
      await execution.run()
      execution = await Execution.mustFind(execution.id)
      expect(execution.status).toBe('queued')
      expect(execution.startupCapacityWaitAt?.getTime()).toBe(firstWait.getTime())
      expect(execution.startupRetryAt!.getTime() - before).toBeGreaterThanOrEqual(29_000)
      await db
        .update(executions)
        .set({ startupCapacityWaitAt: new Date(Date.now() - 31 * 60_000), startupRetryAt: new Date(0) })
        .where(eq(executions.id, execution.id))
      execution = await Execution.mustFind(execution.id)
      expect(await execution.start()).toBe(true)
      await execution.run()
      execution = await Execution.mustFind(execution.id)
      expect(execution.status).toBe('failed')
      expect(execution.startupRetryCount).toBe(0)
      expect(execution.error).toContain('30 minutes')
      expect(execution.error).toContain(machineId)
      expect(execution.error).toContain('quota')
    } finally {
      runner.mockRestore()
    }
  })

  it('preserves allowlisted host and reason details through durable provision failure replay', async () => {
    const sandboxId = `agent_capacity_replay_${crypto.randomUUID()}`,
      machineId = crypto.randomUUID()
    const [attempt] = await db
      .insert(vmBoxProvisionAttempts)
      .values({
        sandboxId,
        status: 'failed',
        failureClass: 'capacity:machine_capacity',
        capacityFailure: { machineId, reason: 'unknown' },
        retryAt: new Date(Date.now() + 60_000),
      })
      .returning()
    try {
      let replay: unknown
      try {
        await coalesceVmProvision(
          sandboxId,
          async () => {
            throw new Error('must not provision')
          },
          async () => {}
        )
      } catch (error) {
        replay = error
      }
      expect(startupRetryCode(replay)).toBe('machine_capacity')
      expect(capacityRefusalDetails(replay)).toEqual({ machineId, reason: 'unknown' })
    } finally {
      await db.delete(vmBoxProvisionAttempts).where(eq(vmBoxProvisionAttempts.id, attempt.id))
    }
  })

  it('successful startup clears the old capacity window before dispatching the model', async () => {
    let dispatched = false
    const execution = await agent.queueExecution({ message: 'Resume after capacity clears' })
    await db
      .update(executions)
      .set({ startupCapacityWaitAt: new Date(Date.now() - 20 * 60_000) })
      .where(eq(executions.id, execution.id))
    await execution.reload()
    const runner = spyOn(runners, 'createRunner').mockResolvedValue({
      run: async () => {
        const [row] = await db.select().from(executions).where(eq(executions.id, execution.id))
        expect(row.startupCapacityWaitAt).toBeNull()
        dispatched = true
      },
    } as any)
    try {
      expect(await execution.start()).toBe(true)
      await execution.run()
      expect(dispatched).toBe(true)
    } finally {
      runner.mockRestore()
    }
  })

  it('capacity waits requeue repeatedly without consuming the startup failure budget', async () => {
    const capacity = Object.assign(new Error('host capacity'), { name: 'HostCapacityUnavailableError' })
    const runner = spyOn(runners, 'createRunner').mockRejectedValue(capacity)
    try {
      let execution = await agent.queueExecution({ message: 'Keep my place while capacity is busy' })
      const id = execution.id
      await db.update(executions).set({ startupRetryCount: 2 }).where(eq(executions.id, id))
      execution = await Execution.mustFind(id)
      for (let i = 0; i < MACHINE_STARTUP_RETRY_DELAYS_MS.length + 2; i++) {
        expect(await execution.start()).toBe(true)
        await execution.run()
        execution = await Execution.mustFind(id)
        expect(execution.status).toBe('queued')
        expect(execution.startupRetryCount).toBe(2)
        expect(execution.startupRetryAt).not.toBeNull()
        await db
          .update(executions)
          .set({ startupRetryAt: new Date(0) })
          .where(eq(executions.id, id))
        execution = await Execution.mustFind(id)
      }
    } finally {
      runner.mockRestore()
    }
  })

  it('retries startup connection exhaustion with durable backoff and stops after three retries', async () => {
    const runner = spyOn(runners, 'createRunner').mockRejectedValue(connectionFailure())
    try {
      let execution = await agent.queueExecution({ message: 'Preserve this request' })
      const id = execution.id
      for (const [index, delay] of STARTUP_RETRY_DELAYS_MS.entries()) {
        expect(await execution.start()).toBe(true)
        const [before] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`)
        await execution.run()
        // Reload a new entity, as a replacement worker would.
        execution = await Execution.mustFind(id)
        expect(execution.status).toBe('queued')
        expect(execution.startupRetryCount).toBe(index + 1)
        expect(execution.message).toBe('Preserve this request')
        expect(execution.endedAt).toBeNull()
        expect(execution.failureClass).toBeNull()
        const [after] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`)
        expect(execution.startupRetryAt!.getTime()).toBeGreaterThanOrEqual(new Date(before.now).getTime() + delay)
        expect(execution.startupRetryAt!.getTime()).toBeLessThanOrEqual(new Date(after.now).getTime() + delay)
        expect((await Agent.mustFind(agent.id)).status).toBe('idle')
        const [admission] = await db
          .select()
          .from(executionAdmissionReservations)
          .where(eq(executionAdmissionReservations.executionId, id))
        expect(admission.state).toBe('queued')
        expect(await execution.start()).toBe(false)
        // Advance only this fixture's database deadline, with no host sleeps.
        await db
          .update(executions)
          .set({ startupRetryAt: new Date(0) })
          .where(eq(executions.id, id))
      }
      expect(await execution.start()).toBe(true)
      await execution.run()
      const failed = await Execution.mustFind(id)
      expect(failed.status).toBe('failed')
      expect(failed.startupRetryCount).toBe(3)
      expect(failed.error).toContain('too many connections')
      expect(runner).toHaveBeenCalledTimes(4)
    } finally {
      runner.mockRestore()
    }
  })

  it.each(['explicit', 'shared'])(
    'waits out a %s machine that is still bootstrapping on its own longer schedule, then fails',
    async (placement) => {
      const bootstrapping = () =>
        new MachineUnavailableError('machine host-noah is not ready (status bootstrapping)', 'bootstrapping')
      const runner = spyOn(runners, 'createRunner').mockImplementation(async () => {
        if (placement === 'shared') {
          await resolvePlacement(
            { sandboxId: 'agent_retry', role: 'agent' },
            {
              getExeProvider: () => null,
              getMachineBox: async () => null,
              queryReadySharedMachines: async () => [],
              queryTransientSharedMachineStatus: async () => 'bootstrapping',
            }
          )
          throw new Error('Shared placement unexpectedly succeeded')
        }
        throw bootstrapping()
      })
      try {
        let execution = await agent.queueExecution({ message: 'Keep this request' })
        const id = execution.id
        for (const [index, delay] of MACHINE_STARTUP_RETRY_DELAYS_MS.entries()) {
          expect(await execution.start()).toBe(true)
          const [before] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`)
          await execution.run()
          execution = await Execution.mustFind(id)
          expect(execution.status).toBe('queued')
          expect(execution.startupRetryCount).toBe(index + 1)
          expect(execution.message).toBe('Keep this request')
          expect(execution.failureClass).toBeNull()
          expect(execution.startupRetryAt!.getTime()).toBeGreaterThanOrEqual(new Date(before.now).getTime() + delay)
          await db
            .update(executions)
            .set({ startupRetryAt: new Date(0) })
            .where(eq(executions.id, id))
        }
        // The machine schedule outlasts the database one, and still ends.
        expect(MACHINE_STARTUP_RETRY_DELAYS_MS.length).toBeGreaterThan(STARTUP_RETRY_DELAYS_MS.length)
        expect(await execution.start()).toBe(true)
        await execution.run()
        const failed = await Execution.mustFind(id)
        expect(failed.status).toBe('failed')
        expect(failed.startupRetryCount).toBe(MACHINE_STARTUP_RETRY_DELAYS_MS.length)
        expect(failed.error).toContain('status bootstrapping')
        expect(runner).toHaveBeenCalledTimes(MACHINE_STARTUP_RETRY_DELAYS_MS.length + 1)
      } finally {
        runner.mockRestore()
      }
    }
  )

  // A box whose socket port is held (TIME_WAIT, a squatter) used to fail the
  // run outright. It now waits and retries on its own bounded schedule, and the
  // final failure keeps systemd's reason and the holder.
  it('waits out a busy box port with backoff, tells the stream why, then fails with the real reason', async () => {
    const runner = spyOn(runners, 'createRunner').mockRejectedValue(portBusy())
    try {
      let execution = await agent.queueExecution({ message: 'Keep this request' })
      const id = execution.id
      for (const [index, delay] of BOX_PORT_BUSY_RETRY_DELAYS_MS.entries()) {
        expect(await execution.start()).toBe(true)
        const notices: string[] = []
        streamManager.create(id).subscribe((event) => {
          if (event.type === 'system_message') notices.push(event.text)
        })
        const [before] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`)
        await execution.run()
        expect(notices).toEqual([expect.stringContaining('its port on the machine is busy (port 51276 on mh-noah')])
        execution = await Execution.mustFind(id)
        expect(execution.status).toBe('queued')
        expect(execution.startupRetryCount).toBe(index + 1)
        expect(execution.message).toBe('Keep this request')
        expect(execution.failureClass).toBeNull()
        expect(execution.startupRetryAt!.getTime()).toBeGreaterThanOrEqual(new Date(before.now).getTime() + delay)
        expect((await Agent.mustFind(agent.id)).status).toBe('idle')
        await db
          .update(executions)
          .set({ startupRetryAt: new Date(0) })
          .where(eq(executions.id, id))
      }
      expect(await execution.start()).toBe(true)
      await execution.run()
      const failed = await Execution.mustFind(id)
      expect(failed.status).toBe('failed')
      expect(failed.startupRetryCount).toBe(BOX_PORT_BUSY_RETRY_DELAYS_MS.length)
      expect(failed.error).toContain('Address already in use')
      expect(failed.error).toContain('users:(("sshd",pid=4242')
      expect(runner).toHaveBeenCalledTimes(BOX_PORT_BUSY_RETRY_DELAYS_MS.length + 1)
    } finally {
      runner.mockRestore()
    }
  })

  it('requeues an exit-73 provision through execution startup, bounded by the port-busy budget', async () => {
    // Only the transport is fake: map the real provision result, run the real
    // execution catch, and inspect durable queue/admission state on every retry.
    const diagnostic = 'FICUS_BOX_LOCK_TIMEOUT box=box_test holder_pid=4242 wait_seconds=75'
    const runner = spyOn(runners, 'createRunner').mockImplementation(async () => {
      await installBoxOnMachine(
        {
          machine: { name: 'lock-test' } as Machine,
          sandboxId: agent.id,
          unixUser: boxUnixUser(agent.id),
          port: 51276,
          role: 'agent',
          env: {},
          authToken: 'test-token',
        },
        {
          runner: { run: async () => ({ exitCode: 73, stdout: '', stderr: diagnostic }) },
          clearBoxSyncedHashes: async () => {},
        }
      )
      throw new Error('Lock timeout unexpectedly succeeded')
    })
    try {
      let execution = await agent.queueExecution({ message: 'Keep the lock waiter request' })
      const id = execution.id
      for (const [index, delay] of BOX_PORT_BUSY_RETRY_DELAYS_MS.entries()) {
        expect(await execution.start()).toBe(true)
        const notices: string[] = []
        streamManager.create(id).subscribe((event) => {
          if (event.type === 'system_message') notices.push(event.text)
        })
        const [before] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`)
        await execution.run()
        execution = await Execution.mustFind(id)
        expect(execution.status).toBe('queued')
        expect(execution.startupRetryCount).toBe(index + 1)
        expect(execution.message).toBe('Keep the lock waiter request')
        expect(execution.endedAt).toBeNull()
        expect(execution.failureClass).toBeNull()
        const [after] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`)
        expect(execution.startupRetryAt!.getTime()).toBeGreaterThanOrEqual(new Date(before.now).getTime() + delay)
        expect(execution.startupRetryAt!.getTime()).toBeLessThanOrEqual(new Date(after.now).getTime() + delay)
        expect(notices).toEqual([expect.stringContaining('provisioning lock is busy')])
        expect(notices[0]).toContain('retry automatically')
        expect((await Agent.mustFind(agent.id)).status).toBe('idle')
        const [admission] = await db
          .select()
          .from(executionAdmissionReservations)
          .where(eq(executionAdmissionReservations.executionId, id))
        expect(admission.state).toBe('queued')
        expect(await execution.start()).toBe(false)
        await db
          .update(executions)
          .set({ startupRetryAt: new Date(0) })
          .where(eq(executions.id, id))
      }
      expect(await execution.start()).toBe(true)
      await execution.run()
      const failed = await Execution.mustFind(id)
      expect(failed.status).toBe('failed')
      expect(failed.startupRetryCount).toBe(BOX_PORT_BUSY_RETRY_DELAYS_MS.length)
      expect(failed.error).toContain(diagnostic)
      expect(runner).toHaveBeenCalledTimes(BOX_PORT_BUSY_RETRY_DELAYS_MS.length + 1)
    } finally {
      runner.mockRestore()
    }
  })

  it.each([
    ['BoxPortBusyError', 'box_port_busy'],
    ['BoxLockTimeoutError', 'box_lock_timeout'],
    ['BoxHostMemoryPressureError', 'box_host_memory_pressure'],
    ['BoxStopUnverifiedError', 'box_stop_unverified'],
    ['MachineUnavailableError', 'machine_unreachable'],
    ['MachineNotReadyError', 'machine_bootstrapping'],
    ['MachineNotReadyError', 'machine_registered'],
    ['BoxBashBusyError', 'box_bash_busy'],
    ['SandboxReadinessPendingError', 'sandbox_readiness_pending'],
  ])('requeues a shared %s failure with owner parity through the bounded execution budget', async (name, code) => {
    const sandboxId = `shared-startup-${crypto.randomUUID()}`
    const original = Object.assign(new Error('owner diagnostic'), {
      name,
      ...(code.startsWith('machine_') ? { machineStatus: code.slice(8) } : {}),
    })
    await expect(
      coalesceVmProvision(
        sandboxId,
        async () => {
          throw original
        },
        async () => ''
      )
    ).rejects.toBe(original)
    const shared = await coalesceVmProvision(
      sandboxId,
      async () => 'unexpected provision',
      async () => ''
    ).catch((error) => error)
    expect(startupRetryCode(shared)).toBe(startupRetryCode(original))
    const runner = spyOn(runners, 'createRunner').mockRejectedValue(shared)
    try {
      let execution = await agent.queueExecution({ message: 'Keep follower request' })
      for (const [index] of startupRetryDelays(code).entries()) {
        expect(await execution.start()).toBe(true)
        await execution.run()
        execution = await Execution.mustFind(execution.id)
        expect(execution.status).toBe('queued')
        expect(execution.startupRetryCount).toBe(index + 1)
        expect(execution.failureClass).toBeNull()
        expect(execution.endedAt).toBeNull()
        await db
          .update(executions)
          .set({ startupRetryAt: new Date(0) })
          .where(eq(executions.id, execution.id))
      }
      expect(await execution.start()).toBe(true)
      await execution.run()
      await execution.reload()
      expect(execution.status).toBe('failed')
      expect(execution.startupRetryCount).toBe(startupRetryDelays(code).length)
    } finally {
      runner.mockRestore()
    }
  })

  it('does not spend the recovery budget on executions retried inside one provision backoff window', async () => {
    // Reproduces the reported burst: one genuine provision failure (SSH timeout)
    // opens a 30-second backoff, then three executions start inside that window.
    const sandboxId = `agent_backoff_burst_${crypto.randomUUID()}`
    await expect(
      coalesceVmProvision(
        sandboxId,
        async () => {
          throw new Error('ssh command timed out after 30000ms')
        },
        async () => ''
      )
    ).rejects.toThrow('ssh command timed out')
    const [failedAttempt] = await db
      .select()
      .from(vmBoxProvisionAttempts)
      .where(eq(vmBoxProvisionAttempts.sandboxId, sandboxId))
    expect(failedAttempt.retryAt!.getTime()).toBeGreaterThan(Date.now())
    let physicalAttempts = 0
    const runner = spyOn(runners, 'createRunner').mockImplementation(async () => {
      await coalesceVmProvision(
        sandboxId,
        async () => {
          physicalAttempts++
          throw new Error('ssh command timed out after 30000ms')
        },
        async () => ''
      )
      throw new Error('unreachable: provisioning was mocked to fail')
    })
    try {
      for (let i = 0; i < 3; i++) {
        const execution = await agent.queueExecution({ message: `Burst execution ${i}` })
        expect(await execution.start()).toBe(true)
        await execution.run()
        const requeued = await Execution.mustFind(execution.id)
        // Waiting, not failed: no terminal failure and no failure class.
        expect(requeued.status).toBe('queued')
        expect(requeued.failureClass).toBeNull()
        expect(requeued.startupRetryAt!.getTime()).toBeGreaterThanOrEqual(failedAttempt.retryAt!.getTime())
        // Nothing may pick it up again before the provisioner's retry-after time.
        expect(await requeued.start()).toBe(false)
        await requeued.stop()
      }
      expect(physicalAttempts).toBe(0)
      // No unexplained failure was recorded, so no Continue/Stop wait can open.
      expect(await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))).toEqual([])

      // Once the window passes, a genuinely new physical attempt runs, and its
      // failure is counted against the bounded budget exactly once.
      await db
        .update(vmBoxProvisionAttempts)
        .set({ retryAt: new Date(Date.now() - 1_000) })
        .where(eq(vmBoxProvisionAttempts.id, failedAttempt.id))
      const genuine = await agent.queueExecution({ message: 'After the window' })
      expect(await genuine.start()).toBe(true)
      await genuine.run()
      expect(physicalAttempts).toBe(1)
      expect((await Execution.mustFind(genuine.id)).status).toBe('failed')
      const [episode] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))
      expect(episode.state).toMatchObject({ state: 'recovering', failures: 1, cycleFailures: 1 })
    } finally {
      runner.mockRestore()
      await db.delete(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))
      await db.delete(vmBoxProvisionAttempts).where(eq(vmBoxProvisionAttempts.sandboxId, sandboxId))
    }
  })

  it('counts a startup that keeps landing in renewed provision backoff windows once its waits run out', async () => {
    const replay = new VmProvisionFailedError('agent_renewed', 3, new Date(Date.now() + 30_000))
    const runner = spyOn(runners, 'createRunner').mockRejectedValue(replay)
    try {
      let execution = await agent.queueExecution({ message: 'Keep waiting' })
      for (let i = 0; i < 3; i++) {
        expect(await execution.start()).toBe(true)
        await execution.run()
        execution = await Execution.mustFind(execution.id)
        expect(execution.status).toBe('queued')
        expect(execution.startupRetryCount).toBe(i + 1)
        await db
          .update(executions)
          .set({ startupRetryAt: new Date(0) })
          .where(eq(executions.id, execution.id))
      }
      expect(await execution.start()).toBe(true)
      await execution.run()
      expect((await Execution.mustFind(execution.id)).status).toBe('failed')
      // Bounded: the exhausted wait is an unexplained failure with a retry wake,
      // never a silent explained terminal state.
      const [episode] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))
      expect(episode.state).toMatchObject({ failures: 1, startupOnly: true })
    } finally {
      runner.mockRestore()
      await db.delete(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))
    }
  })

  // The three platform_pre_tool_refusal incidents (2026-11-30 to 2026-12-02)
  // were all a sandbox-ensure SSH timeout on a newly admitted stream's first
  // execution. These exercise the real execution startup catch.
  const ensureTimeout = () =>
    attachAdmissionEffectPhase(new SshTimeoutError('ssh command timed out after 30000ms', 30_000), 'sandbox-ensure')

  it('requeues a sandbox-ensure SSH timeout with backoff and starts normally once the host answers', async () => {
    let calls = 0
    let dispatched = false
    const runner = spyOn(runners, 'createRunner').mockImplementation(async () => {
      if (++calls === 1) throw ensureTimeout()
      return {
        run: async () => {
          dispatched = true
        },
      } as any
    })
    try {
      let execution = await agent.queueExecution({ message: 'Keep this request' })
      const id = execution.id
      expect(await execution.start()).toBe(true)
      const notices: string[] = []
      streamManager.create(id).subscribe((event) => {
        if (event.type === 'system_message') notices.push(event.text)
      })
      const [before] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`)
      await execution.run()
      expect(notices).toEqual([expect.stringContaining('did not answer in time')])
      execution = await Execution.mustFind(id)
      // Waiting, not failed: no terminal failure, no recovery budget spent.
      expect(execution.status).toBe('queued')
      expect(execution.failureClass).toBeNull()
      expect(execution.startupRetryCount).toBe(1)
      expect(execution.message).toBe('Keep this request')
      expect(execution.startupRetryAt!.getTime()).toBeGreaterThanOrEqual(
        new Date(before.now).getTime() + SANDBOX_SSH_TIMEOUT_RETRY_DELAYS_MS[0]
      )
      expect(await execution.start()).toBe(false)
      await db
        .update(executions)
        .set({ startupRetryAt: new Date(0) })
        .where(eq(executions.id, id))
      execution = await Execution.mustFind(id)
      expect(await execution.start()).toBe(true)
      await execution.run()
      expect(dispatched).toBe(true)
      expect(runner).toHaveBeenCalledTimes(2)
      expect(await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))).toEqual([])
    } finally {
      runner.mockRestore()
      await db.delete(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))
    }
  })

  it('retries a repeated setup failure after its cooldown, not inside it', async () => {
    for (const name of ['SandboxReadinessPendingError', 'BoxBashBusyError']) {
      const retryAt = new Date(Date.now() + 120_000)
      const failure = new VmPostProvisionSetupError(Object.assign(new Error('synthetic'), { name }))
      failure.setupRetryAt = retryAt
      const runner = spyOn(runners, 'createRunner').mockImplementation(async () => {
        throw attachAdmissionEffectPhase(failure, 'sandbox-ensure')
      })
      try {
        const { id } = await agent.queueExecution({ message: 'Keep this request' })
        const execution = await Execution.mustFind(id)
        expect(await execution.start()).toBe(true)
        await execution.run()
        const requeued = await Execution.mustFind(id)
        expect(requeued.status).toBe('queued')
        expect(requeued.startupRetryCount).toBe(1)
        expect(requeued.startupRetryAt!.getTime()).toBeGreaterThan(retryAt.getTime())
        await requeued.stop()
      } finally {
        runner.mockRestore()
      }
    }
  })

  it('fails a sandbox-ensure SSH timeout that outlasts its retries with the phase and cause, and hands it to recovery', async () => {
    const runner = spyOn(runners, 'createRunner').mockImplementation(async () => {
      throw ensureTimeout()
    })
    try {
      let execution = await agent.queueExecution({ message: 'Keep this request' })
      const id = execution.id
      for (const [index, delay] of SANDBOX_SSH_TIMEOUT_RETRY_DELAYS_MS.entries()) {
        expect(await execution.start()).toBe(true)
        const [before] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`)
        await execution.run()
        execution = await Execution.mustFind(id)
        expect(execution.status).toBe('queued')
        expect(execution.startupRetryCount).toBe(index + 1)
        expect(execution.startupRetryAt!.getTime()).toBeGreaterThanOrEqual(new Date(before.now).getTime() + delay)
        await db
          .update(executions)
          .set({ startupRetryAt: new Date(0) })
          .where(eq(executions.id, id))
      }
      expect(await execution.start()).toBe(true)
      await execution.run()
      const failed = await Execution.mustFind(id)
      expect(failed.status).toBe('failed')
      expect(failed.failureClass).toBe('platform_pre_tool_refusal')
      expect(failed.failureReason).toBe('phase_sandbox-ensure')
      expect(failed.startupRetryCount).toBe(SANDBOX_SSH_TIMEOUT_RETRY_DELAYS_MS.length)
      expect(failed.error).toBe(
        'Sandbox setup failed in phase sandbox-ensure: SshTimeoutError: ssh command timed out after 30000ms'
      )
      expect(runner).toHaveBeenCalledTimes(SANDBOX_SSH_TIMEOUT_RETRY_DELAYS_MS.length + 1)
      // Counted as an unexplained startup failure: the recovery budget wakes a
      // bounded retry of the retained request (or opens a visible hold), so
      // the stream never sits admitted and idle.
      const [episode] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))
      expect(episode.state).toMatchObject({ state: 'recovering', failures: 1, startupOnly: true })
    } finally {
      runner.mockRestore()
      await db.delete(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))
    }
  })

  it('tells execution.failed listeners how recovery took the failure, by what fail() did', async () => {
    // Same failure class and reason for both, and both are counted; only the
    // exhausted busy port opens its recovery hold at once.
    const cases = [
      { error: ensureTimeout, delays: SANDBOX_SSH_TIMEOUT_RETRY_DELAYS_MS, hold: false },
      {
        error: () => attachAdmissionEffectPhase(portBusy(), 'sandbox-ensure'),
        delays: BOX_PORT_BUSY_RETRY_DELAYS_MS,
        hold: true,
      },
    ]
    for (const { error, delays, hold } of cases) {
      const runner = spyOn(runners, 'createRunner').mockImplementation(async () => {
        throw error()
      })
      const events: Array<{
        executionId: string
        failureReason?: string | null
        recoveryCounted?: boolean
        recoveryHold?: boolean
      }> = []
      const unsubscribe = eventEmitter.on('execution.failed', (payload) => {
        events.push(payload)
      })
      try {
        let execution = await agent.queueExecution({ message: 'Keep this request' })
        const id = execution.id
        for (let i = 0; i <= delays.length; i++) {
          expect(await execution.start()).toBe(true)
          await execution.run()
          execution = await Execution.mustFind(id)
          await db
            .update(executions)
            .set({ startupRetryAt: new Date(0) })
            .where(eq(executions.id, id))
        }
        expect(execution.status).toBe('failed')
        expect(execution.failureReason).toBe('phase_sandbox-ensure')
        const failed = events.filter((event) => event.executionId === id)
        expect(failed).toEqual([
          expect.objectContaining({ failureReason: 'phase_sandbox-ensure', recoveryCounted: true }),
        ])
        expect(failed[0]!.recoveryHold).toBe(hold ? true : undefined)
        const episodes = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))
        expect(episodes).toHaveLength(1)
        // A held episode waits on a decision (this squadless agent routes to its owner fallback).
        expect(episodes[0]!.state.state).toMatch(hold ? /^waiting-(?:manager|owner)$/ : /^recovering$/)
      } finally {
        unsubscribe()
        runner.mockRestore()
        await db.delete(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))
        // The retry case queues a recovery retry execution for this agent.
        await db.delete(executions).where(eq(executions.agentId, agent.id))
      }
    }
  })

  it('fails a permanent sandbox-ensure failure at once, with the phase and its cause', async () => {
    const runner = spyOn(runners, 'createRunner').mockImplementation(async () => {
      throw attachAdmissionEffectPhase(
        new Error('ensure box failed', {
          cause: new Error('box-provision failed for agent_x (exit 255): Permission denied (publickey).'),
        }),
        'sandbox-ensure'
      )
    })
    try {
      const execution = await agent.queueExecution({ message: 'Bad machine credentials' })
      expect(await execution.start()).toBe(true)
      await execution.run()
      const failed = await Execution.mustFind(execution.id)
      expect(failed.status).toBe('failed')
      expect(failed.startupRetryCount).toBe(0)
      expect(failed.startupRetryAt).toBeNull()
      expect(failed.failureReason).toBe('phase_sandbox-ensure')
      expect(failed.error).toBe(
        'Sandbox setup failed in phase sandbox-ensure: ensure box failed <- caused by ' +
          'box-provision failed for agent_x (exit 255): Permission denied (publickey).'
      )
      expect(runner).toHaveBeenCalledTimes(1)
    } finally {
      runner.mockRestore()
      await db.delete(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, agent.id))
    }
  })

  it.each(['provider overloaded', 'provider exhausted', 'unexpected setup bug'])(
    'does not retry other startup failures: %s',
    async (message) => {
      const runner = spyOn(runners, 'createRunner').mockRejectedValue(new Error(message))
      try {
        const execution = await agent.queueExecution({ message: 'test' })
        expect(await execution.start()).toBe(true)
        await execution.run()
        await execution.reload()
        expect(execution.status).toBe('failed')
        expect(execution.startupRetryCount).toBe(0)
        expect(runner).toHaveBeenCalledTimes(1)
      } finally {
        runner.mockRestore()
      }
    }
  )

  it('never revives a stopped execution or requeues a newer runner claim', async () => {
    const execution = await agent.queueExecution({ message: 'test' })
    expect(await execution.start()).toBe(true)
    const stale = await Execution.mustFind(execution.id)
    await execution.requeue()
    expect(await execution.start()).toBe(true)
    expect(await stale.retryStartupFailure(connectionFailure())).toBe(false)
    await execution.stop()
    expect(await execution.retryStartupFailure(connectionFailure())).toBe(false)
    expect((await Execution.mustFind(execution.id)).status).toBe('stopped')
  })

  it('preserves a stop that races the startup error handler', async () => {
    const execution = await agent.queueExecution({ message: 'test' })
    expect(await execution.start()).toBe(true)
    const runner = spyOn(runners, 'createRunner').mockImplementation(async () => {
      await execution.stop()
      throw connectionFailure()
    })
    try {
      await execution.run()
      expect((await Execution.mustFind(execution.id)).status).toBe('stopped')
    } finally {
      runner.mockRestore()
    }
  })

  it('restores queue ownership after the failed runner revokes its exact admission lease', async () => {
    const execution = await agent.queueExecution({ message: 'test' })
    expect(await execution.start()).toBe(true)
    const store = new AdmissionReservationStore('startup-retry-test', crypto.randomUUID())
    const lease = await store.createProvisional(execution.id)
    await db
      .update(executions)
      .set({ runnerClaimToken: lease.token, runnerClaimGeneration: lease.generation })
      .where(eq(executions.id, execution.id))
    await execution.reload()
    const runner = spyOn(runners, 'createRunner').mockImplementation(async () => {
      await store.revokeLease(lease)
      throw attachAdmissionLeaseToError(connectionFailure(), lease)
    })
    try {
      await execution.run()
      expect((await Execution.mustFind(execution.id)).status).toBe('queued')
      const [reservation] = await db
        .select()
        .from(executionAdmissionReservations)
        .where(eq(executionAdmissionReservations.executionId, execution.id))
      expect(reservation.state).toBe('queued')
      expect(reservation.token).toBeNull()
    } finally {
      runner.mockRestore()
    }
  })

  it('does not retry connection failures reported through ordinary turn settlement', async () => {
    const execution = await agent.queueExecution({ message: 'test' })
    expect(await execution.start()).toBe(true)
    await execution.fail(connectionFailure().message)
    expect(execution.status).toBe('failed')
    expect(execution.startupRetryCount).toBe(0)
  })

  it('does not replay a database error thrown by run after the startup boundary', async () => {
    const execution = await agent.queueExecution({ message: 'test' })
    expect(await execution.start()).toBe(true)
    const runner = spyOn(runners, 'createRunner').mockResolvedValue({
      run: async () => {
        throw connectionFailure()
      },
    } as unknown as Awaited<ReturnType<typeof runners.createRunner>>)
    try {
      await execution.run()
      await execution.reload()
      expect(execution.status).toBe('failed')
      expect(execution.startupRetryCount).toBe(0)
    } finally {
      runner.mockRestore()
    }
  })
})

it('host quota/startup-lane deferral preserves structured automatic retry through shared failures', () => {
  const owner = Object.assign(new Error('capacity'), { name: 'HostCapacityUnavailableError' })
  const follower = Object.assign(new Error('shared'), { name: 'MachineNotReadyError', machineStatus: 'capacity' })
  expect(startupRetryCode(owner)).toBe('machine_capacity')
  expect(startupRetryCode(new Error('wrapper', { cause: follower }))).toBe('machine_capacity')
  expect(startupRetryNotice(owner)).toContain('capacity')
})
