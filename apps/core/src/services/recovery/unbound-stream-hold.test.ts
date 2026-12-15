import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import {
  db,
  agents,
  agentTypes,
  agentExtraScopes,
  executions,
  inbox,
  recoveryDecisions,
  recoveryEpisodes,
  squads,
  workStreams,
  workStreamWaits,
  workStreamFlowRuns,
  workflowBindings,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { Squad } from '../../entities/Squad'
import { storedLegacyWorkStream } from '../../test-utils/stored-legacy-work-stream'
import { createTestAdmin, cleanupTestRbac } from '../../test-utils'
import type { WorkStream } from '../../entities/WorkStream'

const prefix = `unbound-recovery-${crypto.randomUUID()}`
let squad: Squad
let worker: Agent
let engineer: Agent
let stream: WorkStream
let ownerId: string
let ownerToken: string

beforeEach(async () => {
  const owner = await createTestAdmin({ prefix })
  ownerId = owner.id
  ownerToken = owner.token
  await AgentType.upsert({ id: prefix, name: 'Recovery fixture', model: 'test:model', systemPrompt: 'test' })
  squad = await Squad.create({ name: `${prefix}-${crypto.randomUUID()}`, purpose: 'test' })
  await db
    .insert(agentExtraScopes)
    .values(['workstreams:respond', 'agents:run'].map((permission) => ({ agentId: squad.managerAgentId!, permission })))
  worker = await Agent.create({ agentTypeId: prefix, squadId: squad.id })
  engineer = await Agent.create({ agentTypeId: prefix, squadId: squad.id })
  stream = await storedLegacyWorkStream({
    squadId: squad.id,
    title: 'Unbound recovery fixture',
    assigneeAgentId: worker.id,
    agentIds: [worker.id],
    requestingUserId: ownerId,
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

/**
 * The traced deadlock. A completion-ready stream's delivery continuation exhausts and is held on
 * its delivery pass. The pass is then superseded (the flow version moves on and tracked rework
 * opens a new attempt for another participant), which retires the hold's wait binding. The held
 * delivery agent has no current attempt that could adopt the record, so every run it starts in the
 * stream is refused, with no wait, Needs You card or decision path to settle it.
 */
async function supersededDeliveryHold() {
  const { createBlankWorkflow, createWorkflowRun, resolveWorkflow } = await import('@ficus/shared')
  const { exhaustContinuationRecovery } = await import('./store')
  const { closeOpenWaits } = await import('../work-streams/waits')
  const [snapshot] = await db.select().from(agentTypes).where(eq(agentTypes.id, prefix))
  const definition = createBlankWorkflow()
  definition.completion.mode = 'pr-review'
  const state = createWorkflowRun(definition)
  const first = state.attempts[0]!
  state.status = 'completion-ready'
  state.attempts[0]!.status = 'completed'
  state.activeAttemptId = null
  state.version = 2
  await db.insert(workStreamFlowRuns).values({
    workStreamId: stream.id,
    state,
    version: 2,
    activated: true,
    attemptAgents: { '1': worker.id },
    participantSnapshots: { worker: snapshot! },
    source: resolveWorkflow({ kind: 'inline', definition }),
    createRequestId: crypto.randomUUID(),
    createRequestHash: 'fixture',
    createdBy: 'test',
  })
  await db.insert(workflowBindings).values({
    workStreamId: stream.id,
    agentId: worker.id,
    participantId: 'worker',
    bindingKey: 'worker',
    agentSnapshot: snapshot!,
  })
  const deliveryContext = { workStreamId: stream.id, attemptId: 1, stepId: first.stepId, deliveryVersion: 2 }
  // The delivery runs failed before the model ran (sandbox setup timeouts).
  const [trigger] = await db
    .insert(executions)
    .values({ agentId: worker.id, status: 'failed', endedAt: new Date(), flowContext: deliveryContext })
    .returning()
  const exhausted = await db.transaction((tx) =>
    exhaustContinuationRecovery(
      tx,
      {
        workStreamId: stream.id,
        generation: 1,
        deliveryAttemptCount: 3,
        transportAttemptCount: 0,
        assigneeAgentId: worker.id,
        targetKey: 'delivery:1:2',
      },
      'delivery',
      1,
      trigger!.id
    )
  )
  expect(exhausted.state).toMatchObject({ state: 'waiting-manager', failures: 3 })
  expect(exhausted.waitId).not.toBeNull()
  // Tracked rework supersedes the delivery pass and retires its wait binding, not its budget.
  state.status = 'running'
  state.attempts = [{ ...state.attempts[0]! }, { ...first, id: 2, status: 'running' }]
  state.activeAttemptId = 2
  state.version = 3
  await db
    .update(workStreamFlowRuns)
    .set({ state, version: 3, attemptAgents: { '1': worker.id, '2': engineer.id } })
    .where(eq(workStreamFlowRuns.workStreamId, stream.id))
  await closeOpenWaits(db, { waitId: exhausted.waitId! }, 'cleared', { allowStructured: true })
  // The delivery agent's next run in this stream, such as its retained retry.
  const [refused] = await db
    .insert(executions)
    .values({ agentId: worker.id, status: 'running', flowContext: deliveryContext })
    .returning()
  const [record] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, exhausted.id))
  expect(record!.waitId).toBeNull()
  return { record: record!, refused: refused!, origin: { agentId: worker.id, executionId: refused!.id } }
}

async function openWaits() {
  return (await db.select().from(workStreamWaits).where(eq(workStreamWaits.workStreamId, stream.id))).filter(
    (wait) => !wait.closedAt
  )
}

test('a refused run exposes an unadoptable stream hold as a visible owner wait instead of deadlocking', async () => {
  const { recoveryRetryDelay, RecoveryHeldError } = await import('./store')
  const { record, origin } = await supersededDeliveryHold()

  const refusal = await recoveryRetryDelay(origin, 'execution:run').catch((error: unknown) => error)
  expect(refusal).toBeInstanceOf(RecoveryHeldError)
  const [held] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, record.id))
  // Counts and the captured attempt are kept; no current attempt owns it, so the owner decides.
  expect(held!.state).toMatchObject({ state: 'waiting-owner', failures: 3, ownerEscalated: true })
  expect(held!.flowAttemptId).toBe(1)
  expect(held!.waitId).not.toBeNull()
  expect((refusal as Error).message).toContain(`Flow wait ${held!.waitId}`)
  const [wait] = await openWaits()
  expect(wait).toMatchObject({ id: held!.waitId, flowAttemptId: null, actor: 'human', type: 'manual' })
  expect(wait!.structured).toMatchObject({
    request: { kind: 'continue', recoveryId: record.id, expectedRecoveryVersion: held!.version },
    version: held!.version,
  })
  expect(wait!.structured!.stopped).toBeUndefined()
  expect(wait!.structured!.summary.text).toContain('Stop retires this stale hold')

  // Visible in Needs You for the eligible owner, and the owner is told where to decide it.
  const { listPendingActions } = await import('../agents/actions')
  const actions = await listPendingActions()
  expect(actions.some((action) => action.id.includes(stream.id) && action.id.includes(wait!.id))).toBe(true)
  const notices = await db
    .select()
    .from(inbox)
    .where(sql`${inbox.metadata}->>'recoveryId' = ${record.id} AND ${inbox.recipientId} = ${ownerId}`)
  expect(notices.some((notice) => notice.content.includes(`wait ${wait!.id}`))).toBe(true)

  // A second refusal reuses the same wait rather than opening another.
  await expect(recoveryRetryDelay(origin, 'execution:run')).rejects.toBeInstanceOf(RecoveryHeldError)
  expect((await openWaits()).map((row) => row.id)).toEqual([wait!.id])
})

test('only the authorized decider settles an unbound hold, and Stop retires it with its counts kept', async () => {
  const { recoveryRetryDelay, RecoveryHeldError } = await import('./store')
  const { resolveStructuredInput } = await import('./structured-input')
  const { record, origin } = await supersededDeliveryHold()
  await expect(recoveryRetryDelay(origin, 'execution:run')).rejects.toBeInstanceOf(RecoveryHeldError)
  const [held] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, record.id))
  const waitId = held!.waitId!
  const decide = (action: 'continue' | 'stop', expectedVersion: number, actor: { agentId?: string; userId?: string }) =>
    resolveStructuredInput(stream.id, waitId, { action, expectedVersion }, actor)

  // No self-resolution, no manager decision after owner escalation, no stale version.
  await expect(decide('stop', held!.version, { agentId: worker.id })).rejects.toThrow('Only the authorized owner')
  await expect(decide('stop', held!.version, { agentId: squad.managerAgentId! })).rejects.toThrow(
    'Only the authorized owner'
  )
  await expect(decide('stop', held!.version - 1, { userId: ownerId })).rejects.toThrow('version changed')
  // Continue cannot move the stale hold or its budget onto another attempt.
  await expect(decide('continue', held!.version, { userId: ownerId })).rejects.toThrow('no current owning attempt')
  expect(await db.select().from(recoveryDecisions).where(eq(recoveryDecisions.recoveryId, record.id))).toHaveLength(0)

  const closed = await decide('stop', held!.version, { userId: ownerId })
  expect(closed.closedAt).not.toBeNull()
  expect(closed.resolvedByUserId).toBe(ownerId)
  const [retired] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, record.id))
  expect(retired!.state).toMatchObject({ state: 'resolved', retired: true, failures: 3 })
  expect(retired!.version).toBe(held!.version + 1)
  expect(retired!.waitId).toBeNull()
  const decisions = await db.select().from(recoveryDecisions).where(eq(recoveryDecisions.recoveryId, record.id))
  expect(decisions).toMatchObject([{ action: 'stop', version: held!.version, userId: ownerId }])
  expect(await openWaits()).toHaveLength(0)

  // The agent's later runs in the stream are no longer refused, and the decision cannot be replayed.
  expect(await recoveryRetryDelay(origin, 'execution:run')).toBe(0)
  await expect(decide('stop', retired!.version, { userId: ownerId })).rejects.toThrow('already closed')
})

test('a hold stopped before it lost its attempt is shown with Stop and can still be retired', async () => {
  const { recoveryRetryDelay, decideRecovery, RecoveryHeldError } = await import('./store')
  const { record, origin } = await supersededDeliveryHold()
  // Stopped earlier, then its attempt ended: previously no decision could ever release it.
  const [stopped] = await db
    .update(recoveryEpisodes)
    .set({ state: { ...record.state, state: 'stopped' }, version: record.version + 1 })
    .where(eq(recoveryEpisodes.id, record.id))
    .returning()
  await expect(recoveryRetryDelay(origin, 'execution:run')).rejects.toBeInstanceOf(RecoveryHeldError)
  const [held] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, stopped!.id))
  const [wait] = await openWaits()
  expect(wait!.id).toBe(held!.waitId!)
  // Shown with its Stop action rather than as an already-final stop.
  expect(wait!.structured!.stopped).toBeUndefined()
  const decided = await decideRecovery(
    record.id,
    { action: 'stop', expectedVersion: held!.version },
    held!.state.ownerEscalated ? { userId: ownerId } : { agentId: squad.managerAgentId! },
    { id: wait!.id, workStreamId: stream.id }
  )
  expect(decided.state).toMatchObject({ state: 'resolved', retired: true })
  expect(await recoveryRetryDelay(origin, 'execution:run')).toBe(0)
})

test('HTTP: the stream wait input route settles an unbound hold; the agent route points there', async () => {
  const { recoveryRetryDelay, RecoveryHeldError } = await import('./store')
  const { record, origin } = await supersededDeliveryHold()
  await expect(recoveryRetryDelay(origin, 'execution:run')).rejects.toBeInstanceOf(RecoveryHeldError)
  const [held] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, record.id))
  const { Hono } = await import('hono')
  const { identityMiddleware } = await import('../../middleware/identity')
  const { agentsRouter } = await import('../../routes/agents')
  const { workStreamsRouter } = await import('../../routes/work-streams')
  const { authHeaders } = await import('../../test-utils')
  const app = new Hono()
    .use('*', identityMiddleware)
    .route('/api/agents', agentsRouter)
    .route('/api/work-streams', workStreamsRouter)
  const post = (path: string, body: unknown) =>
    app.fetch(
      new Request(`http://test${path}`, {
        method: 'POST',
        headers: { ...authHeaders(ownerToken), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    )
  const viaAgent = await post(`/api/agents/${worker.id}/recoveries/${record.id}/input`, {
    action: 'stop',
    expectedVersion: held!.version,
  })
  expect(viaAgent.status).toBe(404)
  expect(((await viaAgent.json()) as { error: string }).error).toContain('resolve-input')
  const path = `/api/work-streams/${stream.id}/waits/${held!.waitId}/input`
  expect((await post(path, { action: 'continue', expectedVersion: held!.version })).status).toBe(400)
  expect((await post(path, { action: 'stop', expectedVersion: held!.version })).status).toBe(200)
  const [retired] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, record.id))
  expect(retired!.state).toMatchObject({ state: 'resolved', retired: true })
})
