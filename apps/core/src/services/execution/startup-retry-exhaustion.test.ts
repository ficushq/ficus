import { bindWorkflowAttempt } from '../../test-utils/bind-workflow-attempt'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import {
  db,
  agentExtraScopes,
  agents,
  chatSendReceipts,
  agentTypes,
  executions,
  inbox,
  recoveryEpisodes,
  squads,
  workStreams,
  workStreamWaits,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { Execution } from '../../entities/Execution'
import { Squad } from '../../entities/Squad'
import type { WorkStream } from '../../entities/WorkStream'
import * as runners from '../../entities/agent-runners'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { storedLegacyWorkStream } from '../../test-utils/stored-legacy-work-stream'
import { cleanupTestRbac, createTestAdmin } from '../../test-utils'
import { HostCapacityUnavailableError } from '../machines/host-capacity-store'
import { BoxPortBusyError } from '../machines/box-port-busy'
import { BoxHostMemoryPressureError } from '../machines/box-host-memory-pressure'
import { MachineUnavailableError } from '../machines/placement'
import { SshTimeoutError } from '../machines/ssh'
import { attachAdmissionEffectPhase } from '../maintenance/admission-reservation'
import { decideRecovery, settleRecoveryOnModelTool } from '../recovery/store'
import { VmProvisionFailedError } from '../sandbox/vm/provision-flight'
import { removeSession } from './session-state'
import {
  STARTUP_RETRY_CODES,
  startupRetryCode,
  startupRetryExhaustion,
  type StartupRetryCode,
  type StartupRetryExhaustion,
} from './startup-retry'
import { RECOVERY_ATTEMPT_BUDGET } from '@ficus/shared'

const named = (name: string, message = name, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { name, ...extra })
const database = (code: string) => named('PostgresError', 'connection failure', { code })
const machine = (status: string) =>
  new MachineUnavailableError(`machine host-noah is not ready (status ${status})`, status)
const portBusy = () =>
  new BoxPortBusyError(
    'agent_x',
    'mh-noah',
    51276,
    'Failed to listen on 127.0.0.1:51276: Address already in use\nusers:(("sshd",pid=4242,fd=3))',
    'provision'
  )
const capacity = (reason: 'busy' | 'quota' | 'starting' | 'unknown') =>
  new HostCapacityUnavailableError({ allowed: false, machineId: crypto.randomUUID(), reason })

/**
 * One real error per allowlisted code. A Record, so a new code without a
 * sample (and so without the exhaustion tests below) fails to typecheck.
 */
const SAMPLES: Record<StartupRetryCode, () => Error> = {
  '53300': () => database('53300'),
  '57P01': () => database('57P01'),
  '57P02': () => database('57P02'),
  '57P03': () => database('57P03'),
  '08001': () => database('08001'),
  '08003': () => database('08003'),
  '08006': () => database('08006'),
  CONNECTION_CLOSED: () => database('CONNECTION_CLOSED'),
  CONNECTION_ENDED: () => database('CONNECTION_ENDED'),
  CONNECTION_DESTROYED: () => database('CONNECTION_DESTROYED'),
  machine_registered: () => machine('registered'),
  machine_bootstrapping: () => machine('bootstrapping'),
  machine_unreachable: () => machine('unreachable'),
  machine_capacity: () => capacity('quota'),
  box_bash_busy: () => named('BoxBashBusyError', 'bash invocation is already active'),
  sandbox_readiness_pending: () => named('SandboxReadinessPendingError', 'sandbox is finishing setup'),
  box_stop_unverified: () => named('BoxStopUnverifiedError', 'previous stop is not verified'),
  box_port_busy: portBusy,
  box_lock_timeout: () => named('BoxLockTimeoutError', 'FICUS_BOX_LOCK_TIMEOUT box=box_test wait_seconds=75'),
  box_host_memory_pressure: () =>
    new BoxHostMemoryPressureError(
      'agent_x',
      'mh-noah',
      'box-provision.sh: FICUS_HOST_MEMORY_PRESSURE box=box_test some avg10=97.10 full avg10=95.03'
    ),
  sandbox_provision_backoff: () => new VmProvisionFailedError('agent_x', 3, new Date(Date.now() + 30_000)),
  sandbox_ssh_timeout: () => new SshTimeoutError('ssh command timed out after 30000ms', 30_000),
}

/** The decision per code, stated independently of the implementation's table. */
const EXPECTED: Record<StartupRetryCode, StartupRetryExhaustion> = {
  ...(Object.fromEntries(Object.keys(SAMPLES).map((code) => [code, 'recovery-retry'])) as Record<
    StartupRetryCode,
    StartupRetryExhaustion
  >),
  machine_capacity: 'recovery-hold',
  box_port_busy: 'recovery-hold',
}

describe('startup retry exhaustion policy', () => {
  it('has a sample for exactly the allowlisted codes, and each sample yields its code', () => {
    expect(new Set(Object.keys(SAMPLES))).toEqual(new Set<string>(STARTUP_RETRY_CODES))
    for (const code of STARTUP_RETRY_CODES) {
      const sample = SAMPLES[code]()
      expect(startupRetryCode(sample)).toBe(code)
      // Through the setup phase and a wrapper, as execution startup sees it.
      expect(
        startupRetryCode(attachAdmissionEffectPhase(new Error('ensure', { cause: sample }), 'sandbox-ensure'))
      ).toBe(code)
    }
  })

  it('decides every allowlisted code, holding at once only where retrying cannot help', () => {
    for (const code of STARTUP_RETRY_CODES) {
      expect([code, startupRetryExhaustion(code)]).toEqual([code, EXPECTED[code]])
      expect([code, startupRetryExhaustion(code, SAMPLES[code]())]).toEqual([code, EXPECTED[code]])
    }
  })

  it('retries host capacity that could not be determined, and holds only after the 30-minute capacity wait', () => {
    const wrapped = (error: Error) =>
      attachAdmissionEffectPhase(new Error('ensure', { cause: error }), 'sandbox-ensure')
    // 'unknown' (including a capacity read that threw) is declined without any wait.
    expect(startupRetryExhaustion('machine_capacity', capacity('unknown'))).toBe('recovery-retry')
    expect(startupRetryExhaustion('machine_capacity', wrapped(capacity('unknown')))).toBe('recovery-retry')
    for (const reason of ['busy', 'quota', 'starting'] as const) {
      expect([reason, startupRetryExhaustion('machine_capacity', capacity(reason))]).toEqual([reason, 'recovery-hold'])
      expect([reason, startupRetryExhaustion('machine_capacity', wrapped(capacity(reason)))]).toEqual([
        reason,
        'recovery-hold',
      ])
    }
  })
})

/**
 * One representative per code family; each runs through the real execution
 * startup catch with only the runner replaced. Every family is a
 * recovery-retry or a recovery-hold family per EXPECTED, unless it names its
 * own decision because its error refines the code's (host capacity unknown).
 */
const FAMILIES: Array<{
  family: string
  code: StartupRetryCode
  error?: () => Error
  exhaustion?: StartupRetryExhaustion
}> = [
  { family: 'database connection', code: '53300' },
  { family: 'machine readiness', code: 'machine_bootstrapping' },
  { family: 'host capacity wait', code: 'machine_capacity' },
  {
    family: 'host capacity unknown',
    code: 'machine_capacity',
    error: () => capacity('unknown'),
    exhaustion: 'recovery-retry',
  },
  { family: 'bash busy', code: 'box_bash_busy' },
  { family: 'readiness pending', code: 'sandbox_readiness_pending' },
  { family: 'stop unverified', code: 'box_stop_unverified' },
  { family: 'busy port', code: 'box_port_busy' },
  { family: 'host lock timeout', code: 'box_lock_timeout' },
  { family: 'host memory pressure', code: 'box_host_memory_pressure' },
  { family: 'provision backoff', code: 'sandbox_provision_backoff' },
  { family: 'SSH timeout', code: 'sandbox_ssh_timeout' },
]

const familyExhaustion = ({ code, exhaustion }: (typeof FAMILIES)[number]) => exhaustion ?? EXPECTED[code]

it('the family tests cover every exhaustion decision and every code prefix family', () => {
  expect(new Set(FAMILIES.map(familyExhaustion))).toEqual(new Set(['recovery-retry', 'recovery-hold']))
  for (const family of FAMILIES)
    expect([family.family, startupRetryExhaustion(family.code, (family.error ?? SAMPLES[family.code])())]).toEqual([
      family.family,
      familyExhaustion(family),
    ])
  const family = (code: string) =>
    /^[0-9A-Z_]+$/.test(code) ? 'database' : code.startsWith('machine_') ? 'machine' : code
  expect(new Set(FAMILIES.map(({ code }) => family(code)))).toEqual(new Set(STARTUP_RETRY_CODES.map(family)))
})

describe('exhausted startup retries never leave a stream admitted and idle', () => {
  const prefix = `startup-exhaustion-${crypto.randomUUID()}`
  let squad: Squad
  let worker: Agent
  let stream: WorkStream
  let failure: () => Error
  let succeed = false
  let dispatched: string[] = []
  let runner: ReturnType<typeof spyOn>
  let failed: Array<{ executionId: string; recoveryCounted?: boolean; recoveryHold?: boolean }> = []
  let unsubscribe: () => void

  beforeEach(async () => {
    await AgentType.upsert({ id: prefix, name: 'Startup exhaustion', model: 'test:model', systemPrompt: 'test' })
    const owner = await createTestAdmin({ prefix })
    squad = await Squad.create({ name: `${prefix}-${crypto.randomUUID()}`, purpose: 'test' })
    // A manager able to decide, so holds route to it first.
    await db
      .insert(agentExtraScopes)
      .values(
        ['workstreams:respond', 'agents:run'].map((permission) => ({ agentId: squad.managerAgentId!, permission }))
      )
    worker = await Agent.create({ agentTypeId: prefix, squadId: squad.id })
    stream = await storedLegacyWorkStream({
      squadId: squad.id,
      title: 'Startup exhaustion',
      agentIds: [worker.id],
      requestingUserId: owner.id,
    })
    await bindWorkflowAttempt(stream.id, worker, { assigned: true })
    succeed = false
    dispatched = []
    failed = []
    runner = spyOn(runners, 'createRunner').mockImplementation(async (_agent, execution) => {
      if (!succeed)
        throw attachAdmissionEffectPhase(new Error('ensure box failed', { cause: failure() }), 'sandbox-ensure')
      return {
        run: async () => {
          const id = execution.id
          dispatched.push(id)
          // The model's first tool proves startup progress.
          await settleRecoveryOnModelTool({ agentId: worker.id, executionId: id })
        },
      } as any
    })
    unsubscribe = eventEmitter.on('execution.failed', (payload) => {
      failed.push(payload)
    })
  })

  afterEach(async () => {
    unsubscribe()
    runner.mockRestore()
    removeSession(worker.id)
    await db.delete(inbox).where(eq(inbox.recipientId, worker.id))
    await db.delete(inbox).where(sql`${inbox.metadata}->>'workStreamId' = ${stream.id}`)
    await db.delete(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, worker.id))
    await db.delete(chatSendReceipts).where(eq(chatSendReceipts.agentId, worker.id))
    await db.delete(executions).where(eq(executions.agentId, worker.id))
    await db.delete(workStreams).where(eq(workStreams.squadId, squad.id))
    await db.delete(agents).where(eq(agents.squadId, squad.id))
    await db.delete(squads).where(eq(squads.id, squad.id))
    await db.delete(agentTypes).where(eq(agentTypes.id, prefix))
    await cleanupTestRbac(prefix)
  })

  /** Run one execution through its whole startup retry schedule. */
  async function exhaust(id: string): Promise<Execution> {
    for (let pickup = 0; pickup < 20; pickup++) {
      const execution = await Execution.mustFind(id)
      expect(await execution.start()).toBe(true)
      await execution.run()
      const after = await Execution.mustFind(id)
      if (after.status !== 'queued') return after
      // Advance only this fixture's deadlines: the retry time, and the
      // capacity wait's first-wait timestamp past its 30-minute ceiling.
      await db
        .update(executions)
        .set({ startupRetryAt: new Date(0), startupCapacityWaitAt: new Date(Date.now() - 31 * 60_000) })
        .where(eq(executions.id, id))
    }
    throw new Error('startup retries did not run out')
  }

  async function episode() {
    const rows = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, worker.id))
    expect(rows).toHaveLength(1)
    return rows[0]!
  }
  const openWaits = () => db.select().from(workStreamWaits).where(eq(workStreamWaits.workStreamId, stream.id))

  function expectExhaustedFailure(execution: Execution, hold: boolean) {
    expect(execution.status).toBe('failed')
    expect(execution.failureClass).toBe('platform_pre_tool_refusal')
    expect(execution.failureReason).toBe('phase_sandbox-ensure')
    expect(failed.filter((event) => event.executionId === execution.id)).toEqual([
      expect.objectContaining({ recoveryCounted: true, ...(hold ? { recoveryHold: true } : {}) }),
    ])
    if (!hold) expect(failed.find((event) => event.executionId === execution.id)?.recoveryHold).toBeUndefined()
  }

  const retryFamilies = FAMILIES.filter((family) => familyExhaustion(family) === 'recovery-retry')
  const holdFamilies = FAMILIES.filter((family) => familyExhaustion(family) === 'recovery-hold')

  it.each(retryFamilies.map(({ family, code, error }) => [family, code, error] as const))(
    '%s: exhausted, then a bounded recovery wake starts the retained request and recovers',
    async (_family, code, error) => {
      failure = error ?? SAMPLES[code]
      const first = await worker.queueExecution({ message: 'Keep this request' })
      expectExhaustedFailure(await exhaust(first.id), false)
      const record = await episode()
      expect(record.state).toMatchObject({ state: 'recovering', failures: 1, startupOnly: true })
      expect(await openWaits()).toEqual([])
      // Not idle: recovery queued a new execution carrying the retained request.
      const wake = await worker.getActiveExecution()
      expect(wake?.id).toBeDefined()
      expect(wake!.id).not.toBe(first.id)
      expect(wake!.message).toContain('Keep this request')

      succeed = true
      const retry = await Execution.mustFind(wake!.id)
      expect(await retry.start()).toBe(true)
      await retry.run()
      expect(dispatched).toEqual([wake!.id])
      expect((await episode()).state.state).toBe('resolved')
      expect(await openWaits()).toEqual([])
    },
    30_000
  )

  it.each(retryFamilies.map(({ family, code, error }) => [family, code, error] as const))(
    '%s: exhausted on every bounded wake, then a visible manager wait opens',
    async (_family, code, error) => {
      failure = error ?? SAMPLES[code]
      let current: string | undefined = (await worker.queueExecution({ message: 'Keep this request' })).id
      for (let cycle = 1; cycle <= RECOVERY_ATTEMPT_BUDGET; cycle++) {
        expectExhaustedFailure(await exhaust(current!), false)
        const record = await episode()
        expect(record.state.failures).toBe(cycle)
        current = (await worker.getActiveExecution())?.id
        if (cycle < RECOVERY_ATTEMPT_BUDGET) {
          expect(record.state.state).toBe('recovering')
          expect(current).toBeDefined()
          expect(await openWaits()).toEqual([])
        } else {
          expect(record.state.state).toBe('waiting-manager')
          expect(current).toBeUndefined()
          const waits = await openWaits()
          expect(waits).toHaveLength(1)
          expect(waits[0]).toMatchObject({ id: record.waitId, actor: 'manager', closedAt: null })
        }
      }
      expect(dispatched).toEqual([])
    },
    60_000
  )

  it.each(holdFamilies.map(({ family, code, error }) => [family, code, error] as const))(
    '%s: exhausted, then a visible manager wait opens at once, and Continue recovers it',
    async (_family, code, error) => {
      failure = error ?? SAMPLES[code]
      const first = await worker.queueExecution({ message: 'Keep this request' })
      expectExhaustedFailure(await exhaust(first.id), true)
      let record = await episode()
      expect(record.state).toMatchObject({ state: 'waiting-manager', failures: 1, startupOnly: true })
      // No retry wake: the hold is the next step, not another 30-minute or squatter wait.
      expect(await worker.getActiveExecution()).toBeNull()
      const waits = await openWaits()
      expect(waits).toHaveLength(1)
      expect(waits[0]).toMatchObject({ id: record.waitId, actor: 'manager', closedAt: null })
      expect(waits[0]!.structured?.summary.lastError).toBe(record.state.lastError)

      succeed = true
      record = await decideRecovery(
        record.id,
        { action: 'continue', expectedVersion: record.version },
        { agentId: squad.managerAgentId! }
      )
      expect(record.state.state).toBe('recovering')
      const wake = await worker.getActiveExecution()
      expect(wake).not.toBeNull()
      const retry = await Execution.mustFind(wake!.id)
      expect(await retry.start()).toBe(true)
      await retry.run()
      expect(dispatched).toEqual([wake!.id])
      expect((await episode()).state.state).toBe('resolved')
    },
    30_000
  )
})
