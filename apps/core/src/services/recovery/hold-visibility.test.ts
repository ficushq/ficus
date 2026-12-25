import type { ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { and, eq, isNull, sql } from 'drizzle-orm'
import {
  db,
  agents,
  agentTypes,
  agentExtraScopes,
  executions,
  inbox,
  recoveryEpisodes,
  squads,
  users,
  workStreams,
  workStreamWaits,
  workStreamFlowRuns,
  workflowBindings,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { Squad } from '../../entities/Squad'
import type { WorkStream } from '../../entities/WorkStream'
import { storedLegacyWorkStream } from '../../test-utils/stored-legacy-work-stream'
import { authHeaders, createTestAdmin, cleanupTestRbac } from '../../test-utils'

const prefix = `hold-visibility-${crypto.randomUUID()}`
let squad: Squad
let worker: Agent
let coordinator: Agent
let stream: WorkStream
let ownerId: string
let ownerToken: string
let stepId: string

beforeEach(async () => {
  const owner = await createTestAdmin({ prefix })
  ownerId = owner.id
  ownerToken = owner.token
  await db.update(users).set({ displayName: 'Robin Example' }).where(eq(users.id, ownerId))
  await AgentType.upsert({ id: prefix, name: 'Hold fixture', model: 'test:model', systemPrompt: 'test' })
  squad = await Squad.create({ name: `${prefix}-${crypto.randomUUID()}`, purpose: 'test' })
  await db
    .insert(agentExtraScopes)
    .values(['workstreams:respond', 'agents:run'].map((permission) => ({ agentId: squad.managerAgentId!, permission })))
  worker = await Agent.create({ agentTypeId: prefix, squadId: squad.id })
  coordinator = await Agent.create({ agentTypeId: prefix, squadId: squad.id })
  stream = await storedLegacyWorkStream({
    squadId: squad.id,
    title: 'Hold visibility fixture',
    assigneeAgentId: worker.id,
    agentIds: [worker.id],
    ownerAgentId: coordinator.id,
    requestingUserId: ownerId,
  })
  const { createBlankWorkflow, createWorkflowRun, resolveWorkflow } = await import('@ficus/shared')
  const [snapshot] = await db.select().from(agentTypes).where(eq(agentTypes.id, prefix))
  const definition = createBlankWorkflow()
  const state = createWorkflowRun(definition)
  stepId = state.attempts[0]!.stepId
  await db.insert(workStreamFlowRuns).values({
    workStreamId: stream.id,
    activated: true,
    state,
    source: resolveWorkflow({ kind: 'inline', definition }),
    attemptAgents: { '1': worker.id },
    participantSnapshots: { worker: snapshot! },
    createRequestId: crypto.randomUUID(),
    createRequestHash: 'fixture',
    createdBy: 'fixture',
  })
  await db.insert(workflowBindings).values({
    workStreamId: stream.id,
    agentId: worker.id,
    participantId: 'worker',
    bindingKey: 'worker',
    agentSnapshot: snapshot!,
  })
})

afterEach(async () => {
  if (squad) {
    if (stream) await db.delete(inbox).where(sql`${inbox.metadata}->>'workStreamId' = ${stream.id}`)
    await db.delete(workStreams).where(eq(workStreams.squadId, squad.id))
    await db.delete(agents).where(eq(agents.squadId, squad.id))
    await db.delete(squads).where(eq(squads.id, squad.id))
  }
  await db.delete(agentTypes).where(eq(agentTypes.id, prefix))
  await cleanupTestRbac(prefix)
})

/** `attributed: false` is a run of the bound worker that carries no flow attempt. */
async function runningOrigin(attributed: boolean) {
  const [row] = await db
    .insert(executions)
    .values({
      agentId: worker.id,
      status: 'running',
      flowContext: attributed ? { workStreamId: stream.id, attemptId: 1, stepId } : null,
    })
    .returning()
  return { agentId: worker.id, executionId: row!.id }
}

function call(tool: Pick<ToolDefinition, 'execute'>, id: string, params: unknown) {
  return tool.execute(id, params as never, undefined, undefined, {
    sessionManager: { getSessionId: () => 'hold-fixture', getSessionFile: () => undefined },
    model: undefined,
  } as ExtensionToolContext)
}

async function wrappedTools(origin: { agentId: string; executionId: string }) {
  const { Type } = await import('@sinclair/typebox')
  const { wrapToolWithRecovery } = await import('./runtime')
  const { createNotifyContactTool } = await import('../../tools/notify-contact')
  const ran: string[] = []
  let failing = false
  const shell = (name: string) =>
    wrapToolWithRecovery(
      {
        name,
        label: name,
        description: 'fixture',
        parameters: Type.Object({ command: Type.String() }),
        execute: async (_id, params) => {
          if (failing) throw new Error('Lost outcome')
          ran.push((params as { command: string }).command)
          return { content: [{ type: 'text' as const, text: 'ok' }], details: {} }
        },
      },
      () => origin
    )
  return {
    ran,
    fail: (value: boolean) => (failing = value),
    bash: shell('bash'),
    squadBash: shell('squad_bash'),
    notify: wrapToolWithRecovery(createNotifyContactTool(origin), () => origin),
  }
}

async function episode() {
  const rows = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.agentId, worker.id))
  expect(rows).toHaveLength(1)
  return rows[0]!
}

/** Notices that name a wait; `all` adds the one sent before the wait opened. */
async function holdNotices(recipientId: string, { all = false } = {}) {
  const rows = await db
    .select()
    .from(inbox)
    .where(and(eq(inbox.recipientId, recipientId), sql`${inbox.metadata}->>'source' = 'recovery-hold-opened'`))
    .orderBy(inbox.createdAt)
  return all ? rows : rows.filter((row) => row.metadata.waitId)
}

async function flowOutput() {
  const { Hono } = await import('hono')
  const { identityMiddleware } = await import('../../middleware/identity')
  const { workflowsRouter } = await import('../../routes/workflows')
  const response = await new Hono()
    .use('*', identityMiddleware)
    .route('/api/workflows', workflowsRouter)
    .fetch(new Request(`http://test/api/workflows/runs/${stream.id}`, { headers: authHeaders(ownerToken) }))
  expect(response.status).toBe(200)
  return (await response.json()) as import('@ficus/client-core').WorkflowRunDetail
}

const CLAIM = '0b8f3a52-7a8e-4c55-9d0b-3a6f0a1c2d3e'

/**
 * The reported hold. The worker is bound to the stream, but the failing run carries no flow attempt,
 * so its first failure is held at once and addressed to the owner. The manager is never consulted:
 * neither an unavailable manager nor an earlier escalation is involved.
 */
test('one failure in a run without a flow attempt opens a version 1 hold for the owner although the manager works', async () => {
  const { recoveryRecipients } = await import('./recipients')
  const { decideRecovery } = await import('./store')
  const origin = await runningOrigin(false)
  const tools = await wrappedTools(origin)
  tools.fail(true)
  const failure = await call(tools.bash, 'first', { command: 'make' }).catch((error: Error) => error)

  const first = await episode()
  expect(first).toMatchObject({ version: 1, flowAttemptId: null, workStreamId: stream.id, waitId: null })
  expect(first.state).toMatchObject({ state: 'waiting-owner', failures: 1, managerCycles: 0, ownerFallback: true })
  expect((await recoveryRecipients(first)).managerAgentId).toBe(squad.managerAgentId)

  // The worker is told who decides and that Continue is not a choice.
  const message = (failure as Error).message
  expect(message).toContain('decided by a person: Robin Example. Accepted now: Stop.')
  expect(message).toContain('No agent can decide it, including the squad manager.')
  expect(message).not.toContain('Continue')

  // Its agent works here, so the flow names the hold before the wait exists.
  expect((await flowOutput()).recoveryHolds).toMatchObject([{ recoveryId: first.id, waitId: null, wholeStream: false }])

  // The next refused call opens the wait.
  await expect(call(tools.bash, 'second', { command: 'ls' })).rejects.toThrow('Recovery is held')
  const held = await episode()
  expect(held).toMatchObject({ id: first.id, version: 1 })
  expect(held.waitId).not.toBeNull()
  // The authorization is unchanged.
  await expect(
    decideRecovery(held.id, { action: 'stop', expectedVersion: 1 }, { agentId: squad.managerAgentId! })
  ).rejects.toThrow('Only the authorized owner')

  for (const recipient of [squad.managerAgentId!, coordinator.id]) {
    const notices = await holdNotices(recipient)
    expect(notices).toHaveLength(1)
    for (const fact of [held.waitId!, held.id, worker.id, stream.id, 'Robin Example', 'Accepted now: Stop.'])
      expect(notices[0]!.content).toContain(fact)
    expect(notices[0]!.content).toContain('grants no authority')
    expect(notices[0]!.metadata).toMatchObject({ wakeEligible: true, decidedBy: 'owner' })
  }
  expect(await holdNotices(worker.id)).toHaveLength(0)
  const personal = await db
    .select()
    .from(inbox)
    .where(and(eq(inbox.recipientId, ownerId), sql`${inbox.metadata}->>'waitId' = ${held.waitId}`))
  expect(personal).toHaveLength(1)
  expect(personal[0]!.content).toContain(worker.id)
  expect(personal[0]!.metadata).toMatchObject({
    event: 'blocked',
    squadId: squad.id,
    actionId: `workstream-blocked:${stream.id}:${held.waitId}`,
  })

  // Further refusals repeat nothing.
  await expect(call(tools.bash, 'third', { command: 'pwd' })).rejects.toThrow('Recovery is held')
  expect(await holdNotices(squad.managerAgentId!)).toHaveLength(1)
  expect(await holdNotices(coordinator.id)).toHaveLength(1)

  const flow = await flowOutput()
  expect(flow.state.attempts[0]!.status).toBe('running')
  expect(flow.recoveryHolds).toMatchObject([
    {
      recoveryId: held.id,
      version: 1,
      agentId: worker.id,
      waitId: held.waitId,
      flowAttemptId: null,
      wholeStream: true,
      decidedBy: 'owner',
      actions: ['stop'],
    },
  ])
  expect(flow.recoveryHolds![0]!.message).toContain(`held by wait ${held.waitId}`)

  await decideRecovery(held.id, { action: 'stop', expectedVersion: 1 }, { userId: ownerId })
  expect((await flowOutput()).recoveryHolds).toBeUndefined()
})

test('a held worker can release a slot and send one notice, and nothing else', async () => {
  const { heldContactNoticeKey } = await import('./store')
  const origin = await runningOrigin(false)
  const tools = await wrappedTools(origin)
  tools.fail(true)
  await expect(call(tools.bash, 'first', { command: 'make' })).rejects.toThrow('Recovery is held')
  // A failed release stays outside the budget: it neither opens a second hold nor moves the version.
  await expect(call(tools.bash, 'lost', { command: `ficus slot release ${CLAIM}` })).rejects.toThrow('does not count')
  expect(await episode()).toMatchObject({ version: 1, state: { failures: 1 } })
  tools.fail(false)

  await call(tools.bash, 'release', { command: `ficus slot release ${CLAIM}` })
  await call(tools.squadBash, 'release-squad', { command: `ficus slot release ${CLAIM}` })
  expect(tools.ran).toHaveLength(2)
  for (const command of [
    'ficus slot list',
    `ficus slot renew ${CLAIM}`,
    'ficus slot release heavy-work',
    `ficus slot release ${CLAIM}; make`,
    `ficus slot release ${CLAIM} && make`,
    `ficus slot release ${CLAIM}\nmake`,
    `make; ficus slot release ${CLAIM}`,
    `ficus slot release ${CLAIM} > notes`,
    'ficus workstream resolve-input 1 2',
  ])
    await expect(call(tools.bash, command, { command })).rejects.toThrow('Recovery is held')
  expect(tools.ran).toHaveLength(2)

  const notice = { title: 'Held', message: 'I am held and released my slot.' }
  const sent = (await call(tools.notify, 'notify-1', notice)) as { details: { success?: boolean } }
  expect(sent.details.success).toBe(true)
  const second = (await call(tools.notify, 'notify-2', { title: 'Again', message: 'More' })) as {
    details: { error?: string }
  }
  expect(second.details.error).toContain('already sent your one notice')
  const rows = await db.select().from(inbox).where(eq(inbox.senderId, worker.id))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ recipientId: coordinator.id, subject: 'Held' })
  expect(rows[0]!.idempotencyKey).toBe(await heldContactNoticeKey((await episode()).id))

  // The hold itself is untouched and the worker still cannot settle it.
  const { decideRecovery } = await import('./store')
  await expect(
    decideRecovery((await episode()).id, { action: 'stop', expectedVersion: 1 }, { agentId: worker.id })
  ).rejects.toThrow('Only the authorized owner')
})

test('concurrent notices during one hold send only one', async () => {
  const origin = await runningOrigin(false)
  const tools = await wrappedTools(origin)
  tools.fail(true)
  await expect(call(tools.bash, 'first', { command: 'make' })).rejects.toThrow('Recovery is held')
  const results = (await Promise.all(
    ['a', 'b', 'c'].map((id) => call(tools.notify, id, { title: `Held ${id}`, message: id }))
  )) as { details: { success?: boolean } }[]
  expect(results.filter((result) => result.details.success)).toHaveLength(1)
  expect(await db.select().from(inbox).where(eq(inbox.senderId, worker.id))).toHaveLength(1)
})

test('a hold the manager decides asks the manager once, tells the owner agent once, and both again when it is forwarded', async () => {
  const { recordRecoveryFailure, decideRecovery, recoveryHoldGuidance } = await import('./store')
  const origin = await runningOrigin(true)
  const fail = (n: number) =>
    recordRecoveryFailure(origin, {
      operationKey: 'manager-hold',
      attempted: 'run the requested command',
      invocationId: `failure-${n}`,
      error: new Error('Lost outcome'),
    })
  for (let n = 1; n <= 3; n++) await fail(n)
  const held = await episode()
  expect(held.state.state).toBe('waiting-manager')
  // A late failure moves the version, not the hold.
  await fail(4)
  const late = await episode()

  expect(await holdNotices(squad.managerAgentId!)).toHaveLength(0)
  const asked = await db
    .select()
    .from(inbox)
    .where(
      and(
        eq(inbox.recipientId, squad.managerAgentId!),
        sql`${inbox.metadata}->>'source' = 'recovery-decision-required'`
      )
    )
  expect(asked.length).toBeGreaterThan(0)
  const informed = await holdNotices(coordinator.id)
  expect(informed).toHaveLength(1)
  expect(informed[0]!.content).toContain(`decided by the squad manager (agent ${squad.managerAgentId})`)
  expect(await recoveryHoldGuidance(late)).toContain('Accepted now: Continue, Stop or forward to the owner')
  expect((await flowOutput()).recoveryHolds).toMatchObject([
    { waitId: held.waitId, flowAttemptId: 1, wholeStream: false, decidedBy: 'manager' },
  ])

  await decideRecovery(
    held.id,
    { action: 'forward', expectedVersion: late.version },
    { agentId: squad.managerAgentId! }
  )
  expect(await holdNotices(squad.managerAgentId!)).toHaveLength(1)
  const again = await holdNotices(coordinator.id)
  expect(again).toHaveLength(2)
  expect(again[1]!.content).toContain('Accepted now: Continue or Stop. No agent can decide it')
})

test('an owner agent that is also the manager gets one message, and an unavailable one does not silence the other', async () => {
  const { recordRecoveryFailure, recoveryRetryDelay, RecoveryHeldError } = await import('./store')
  await db.update(agents).set({ status: 'terminated' }).where(eq(agents.id, coordinator.id))
  const origin = await runningOrigin(false)
  await recordRecoveryFailure(origin, {
    operationKey: 'unavailable-owner',
    attempted: 'run the requested command',
    invocationId: 'one',
    error: new Error('Lost outcome'),
  })
  await expect(recoveryRetryDelay(origin, 'execution:run')).rejects.toBeInstanceOf(RecoveryHeldError)
  expect(await holdNotices(coordinator.id)).toHaveLength(0)
  expect(await holdNotices(squad.managerAgentId!)).toHaveLength(1)

  await db.update(workStreams).set({ ownerAgentId: squad.managerAgentId }).where(eq(workStreams.id, stream.id))
  await expect(recoveryRetryDelay(origin, 'execution:run')).rejects.toBeInstanceOf(RecoveryHeldError)
  expect(await holdNotices(squad.managerAgentId!)).toHaveLength(1)
})

test('a stopped hold that later holds the whole stream is announced with its decider', async () => {
  const { recordRecoveryFailure, decideRecovery, recoveryRetryDelay, RecoveryHeldError } = await import('./store')
  const { closeOpenWaits } = await import('../work-streams/waits')
  const origin = await runningOrigin(true)
  for (let n = 1; n <= 3; n++)
    await recordRecoveryFailure(origin, {
      operationKey: 'stopped-hold',
      attempted: 'run the requested command',
      invocationId: `failure-${n}`,
      error: new Error('Lost outcome'),
    })
  const held = await episode()
  await decideRecovery(held.id, { action: 'stop', expectedVersion: held.version }, { agentId: squad.managerAgentId! })
  // Its attempt ends: another participant's attempt replaces it.
  const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, stream.id))
  const attempt = run!.state.attempts[0]!
  const state = {
    ...run!.state,
    attempts: [
      { ...attempt, status: 'completed' as const },
      { ...attempt, id: 2, status: 'running' as const },
    ],
    activeAttemptId: 2,
  }
  await db
    .update(workStreamFlowRuns)
    .set({ state, attemptAgents: { '1': worker.id, '2': coordinator.id } })
    .where(eq(workStreamFlowRuns.workStreamId, stream.id))
  await closeOpenWaits(db, { waitId: held.waitId! }, 'cleared', { allowStructured: true })

  await expect(recoveryRetryDelay(origin, 'execution:run')).rejects.toBeInstanceOf(RecoveryHeldError)
  const [wait] = await db
    .select()
    .from(workStreamWaits)
    .where(and(eq(workStreamWaits.workStreamId, stream.id), isNull(workStreamWaits.closedAt)))
  const [toManager] = await holdNotices(squad.managerAgentId!)
  expect(toManager!.content).toContain(wait!.id)
  expect(toManager!.content).toContain('You decide it')
  expect(toManager!.content).toContain('Accepted now: Stop.')
})

test('an unbound hold after a crash loop or a rejected request does not present Continue as a choice', async () => {
  const { recoverySummary, initialRecoveryState } = await import('./policy')
  const state = { ...initialRecoveryState('continue the task'), failures: 1, lastError: 'Cut off.' }
  for (const kind of [{ requeueLimit: true }, { requestValidation: true }]) {
    expect(recoverySummary({ ...state, ...kind }).text).toContain('Continue')
    expect(recoverySummary({ ...state, ...kind }, { unbound: true }).text).not.toContain('Continue')
  }
})

/** The worker's step starts again as attempt 2 of the same participant and agent. */
async function startSecondAttempt() {
  const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, stream.id))
  const attempt = run!.state.attempts[0]!
  const state = {
    ...run!.state,
    attempts: [
      { ...attempt, status: 'completed' as const },
      { ...attempt, id: 2, status: 'running' as const },
    ],
    activeAttemptId: 2,
  }
  await db
    .update(workStreamFlowRuns)
    .set({ state, attemptAgents: { '1': worker.id, '2': worker.id } })
    .where(eq(workStreamFlowRuns.workStreamId, stream.id))
}

test.each(['a run without an attempt', 'a late failure of a replaced attempt'])(
  'a hold from %s opens a decidable wait when the next attributed run is refused',
  async (kind) => {
    const { recordRecoveryFailure, recoveryRetryDelay, decideRecovery, RecoveryHeldError } = await import('./store')
    const replaced = kind.startsWith('a late')
    const failed = await runningOrigin(replaced)
    if (replaced) await startSecondAttempt()
    await recordRecoveryFailure(failed, {
      operationKey: 'forced-hold',
      attempted: 'run the requested command',
      invocationId: 'one',
      error: new Error('Lost outcome'),
    })
    const recorded = await episode()
    expect(recorded).toMatchObject({ version: 1, waitId: null, flowAttemptId: replaced ? 1 : null })
    // Recording the hold already tells both agents, before anything runs the worker again.
    for (const recipient of [squad.managerAgentId!, coordinator.id]) {
      const notices = await holdNotices(recipient, { all: true })
      expect(notices).toHaveLength(1)
      expect(notices[0]!.content).toContain('wait is not open yet')
      expect(notices[0]!.content).toContain(`ficus workstream flow ${stream.id}`)
    }

    // The turn ends, and a flow wake runs the worker on its current attempt.
    await db.update(executions).set({ status: 'completed' }).where(eq(executions.id, failed.executionId))
    const [next] = await db
      .insert(executions)
      .values({
        agentId: worker.id,
        status: 'running',
        flowContext: { workStreamId: stream.id, attemptId: replaced ? 2 : 1, stepId },
      })
      .returning()
    const origin = { agentId: worker.id, executionId: next!.id }
    for (let n = 0; n < 2; n++)
      await expect(recoveryRetryDelay(origin, 'execution:run')).rejects.toBeInstanceOf(RecoveryHeldError)

    const held = await episode()
    // Not moved to the current attempt, and nothing about its budget changed.
    expect(held).toMatchObject({ id: recorded.id, version: 1, flowAttemptId: recorded.flowAttemptId })
    expect(held.state).toMatchObject({ failures: 1, cycleFailures: 1 })
    const waits = await db
      .select()
      .from(workStreamWaits)
      .where(and(eq(workStreamWaits.workStreamId, stream.id), isNull(workStreamWaits.closedAt)))
    expect(waits).toHaveLength(1)
    expect(waits[0]).toMatchObject({ id: held.waitId, flowAttemptId: null, actor: 'human' })
    expect(waits[0]!.structured!.unbound).toBe(true)
    for (const recipient of [squad.managerAgentId!, coordinator.id]) {
      const notices = await holdNotices(recipient, { all: true })
      expect(notices).toHaveLength(2)
      expect(notices[1]!.content).toContain(`through wait ${held.waitId}`)
    }
    const personal = await db
      .select()
      .from(inbox)
      .where(and(eq(inbox.recipientId, ownerId), sql`${inbox.metadata}->>'waitId' = ${held.waitId}`))
    expect(personal).toHaveLength(1)
    expect((await flowOutput()).recoveryHolds).toMatchObject([
      { waitId: held.waitId, wholeStream: true, decidedBy: 'owner', actions: ['stop'] },
    ])

    const stop = { action: 'stop' as const, expectedVersion: held.version }
    await expect(decideRecovery(held.id, stop, { agentId: worker.id })).rejects.toThrow('Only the authorized owner')
    await decideRecovery(held.id, stop, { userId: ownerId }, { id: held.waitId!, workStreamId: stream.id })
    expect(await recoveryRetryDelay(origin, 'execution:run')).toBe(0)
  }
)
