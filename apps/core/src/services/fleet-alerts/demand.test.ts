import { ensureMessageQueryIndex } from '../../test-utils/message-query-indexes'
import { ensureLegacyWorkStreamFixtureSchema, legacyWorkStreams } from '../../test-utils/legacy-work-stream-schema'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createBlankWorkflow, createWorkflowRun, resolveWorkflow, type WorkflowStep } from '@ficus/shared'
import { eq, inArray, sql } from 'drizzle-orm'
import { db, setDatabaseQueryObserverForTest } from '../../db'
import {
  agents,
  agentQuestions,
  executions,
  executionAdmissionReservations,
  inbox,
  instanceMaintenanceState,
  localDeployments,
  monitors,
  messages,
  slotPools,
  slotWaiters,
  schedules,
  squads,
  workStreamWaits,
  workStreamFlowRuns,
  workStreams,
} from '../../db/schema'
import { MONITOR_LIVENESS_WINDOW_MS } from '../monitors/liveness'
import { overdueCandidatesQuery } from './overdue-tool-calls'
import { getSquadDemandSnapshots, FOREGROUND_PROGRESS_WINDOW_MS, SUPERVISED_ACTIVITY_WINDOW_MS } from './demand'

const NOW = new Date('2026-08-18T12:00:00.000Z')
const at = (minutesBeforeNow: number) => new Date(NOW.getTime() - minutesBeforeNow * 60_000)

describe('actionable squad demand', () => {
  let targetSquadId: string
  let crossSquadId: string
  let quietSquadId: string
  let targetAgentId: string
  let secondTargetAgentId: string
  let terminatedTargetAgentId: string
  let liveTargetAgentId: string
  let crossAgentId: string
  let quietAgentId: string
  let ownedSquadIds: string[]
  let ownedScheduleIds: string[]

  beforeEach(async () => {
    targetSquadId = crypto.randomUUID()
    crossSquadId = crypto.randomUUID()
    quietSquadId = crypto.randomUUID()
    targetAgentId = crypto.randomUUID()
    secondTargetAgentId = crypto.randomUUID()
    terminatedTargetAgentId = crypto.randomUUID()
    liveTargetAgentId = crypto.randomUUID()
    crossAgentId = crypto.randomUUID()
    quietAgentId = crypto.randomUUID()
    ownedSquadIds = [targetSquadId, crossSquadId, quietSquadId]
    ownedScheduleIds = []

    await db.insert(squads).values([
      { id: targetSquadId, name: `demand-target-${targetSquadId}`, purpose: 'demand matrix' },
      { id: crossSquadId, name: `demand-cross-${crossSquadId}`, purpose: 'cross-squad grouping' },
      { id: quietSquadId, name: `demand-quiet-${quietSquadId}`, purpose: 'quiet squad' },
    ])
    await db.insert(agents).values([
      { id: targetAgentId, agentTypeId: 'engineer', squadId: targetSquadId, status: 'idle' },
      { id: secondTargetAgentId, agentTypeId: 'reviewer', squadId: targetSquadId, status: 'idle' },
      {
        id: terminatedTargetAgentId,
        agentTypeId: 'engineer',
        squadId: targetSquadId,
        status: 'terminated',
        terminatedAt: at(1),
      },
      { id: liveTargetAgentId, agentTypeId: 'engineer', squadId: targetSquadId, status: 'active' },
      { id: crossAgentId, agentTypeId: 'engineer', squadId: crossSquadId, status: 'idle' },
      { id: quietAgentId, agentTypeId: 'engineer', squadId: quietSquadId, status: 'idle' },
    ])
  })

  afterEach(async () => {
    if (ownedScheduleIds.length) await db.delete(schedules).where(inArray(schedules.id, ownedScheduleIds))
    await db
      .delete(inbox)
      .where(
        inArray(inbox.recipientId, [
          targetAgentId,
          secondTargetAgentId,
          terminatedTargetAgentId,
          liveTargetAgentId,
          crossAgentId,
          quietAgentId,
        ])
      )
    const pools = await db.select({ id: slotPools.id }).from(slotPools).where(inArray(slotPools.squadId, ownedSquadIds))
    if (pools.length) {
      await db.delete(slotWaiters).where(
        inArray(
          slotWaiters.poolId,
          pools.map((pool) => pool.id)
        )
      )
      await db.delete(slotPools).where(
        inArray(
          slotPools.id,
          pools.map((pool) => pool.id)
        )
      )
    }
    await db.delete(squads).where(inArray(squads.id, ownedSquadIds))
  })

  async function addSchedule(input: {
    scopeType: 'agent' | 'squad'
    scopeId: string
    enabled?: boolean
    nextTriggerAt?: Date | null
    schedule?: Record<string, unknown>
    action?: Record<string, unknown>
    webhookEnabled?: boolean
  }) {
    const id = crypto.randomUUID()
    ownedScheduleIds.push(id)
    await db.insert(schedules).values({
      id,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      name: `demand-schedule-${id}`,
      enabled: input.enabled ?? true,
      schedule: input.schedule ?? { runAt: at(1).toISOString() },
      action: input.action ?? { type: 'create_work_stream', title: `scheduled-${id}` },
      nextTriggerAt: input.nextTriggerAt === undefined ? at(1) : input.nextTriggerAt,
      webhookEnabled: input.webhookEnabled ?? false,
      createdAt: at(2),
      updatedAt: at(2),
    })
    return id
  }

  async function addWorkStream(input: {
    status?: 'queued' | 'active' | 'done' | 'canceled'
    assigneeAgentId?: string | null
    agentIds?: string[] | null
    createdAt?: Date
    metadata?: Record<string, unknown>
  }) {
    const id = crypto.randomUUID()
    await db.insert(workStreams).values({
      id,
      squadId: targetSquadId,
      title: `demand-work-${id}`,
      status: input.status ?? 'active',
      agentIds: [...new Set([...(input.agentIds ?? []), ...(input.assigneeAgentId ? [input.assigneeAgentId] : [])])],
      metadata: input.metadata ?? {},
      createdAt: input.createdAt ?? at(1),
      updatedAt: input.createdAt ?? at(1),
    })
    return id
  }

  test('a historical primary outside stable crew neither creates demand nor suppresses unrelated mail', async () => {
    const id = await addWorkStream({ assigneeAgentId: targetAgentId, agentIds: [] })
    await ensureLegacyWorkStreamFixtureSchema()
    await db
      .update(legacyWorkStreams)
      .set({ assigneeAgentId: targetAgentId, agentIds: [] })
      .where(eq(legacyWorkStreams.id, id))
    const count = async () => (await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count
    expect(await count()).toBe(0)
    await db
      .update(workStreams)
      .set({
        pause: { id: crypto.randomUUID(), pausedAt: NOW.toISOString(), reason: null, parkAt: null, agentIds: [] },
      })
      .where(eq(workStreams.id, id))
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: targetAgentId,
      senderType: 'user',
      content: 'Unrelated request',
      createdAt: at(1),
    })
    expect(await count()).toBe(1)
  })

  test('paused streams suppress idle work, queued turns and inbox until explicitly resumed', async () => {
    const id = await addWorkStream({ assigneeAgentId: targetAgentId, agentIds: [secondTargetAgentId] })
    await db
      .update(workStreams)
      .set({
        pause: { id: crypto.randomUUID(), pausedAt: NOW.toISOString(), reason: null, parkAt: null, agentIds: [] },
      })
      .where(eq(workStreams.id, id))
    await db.insert(executions).values({ agentId: targetAgentId, status: 'queued', startedAt: at(4) })
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: secondTargetAgentId,
      senderType: 'user',
      content: 'held',
      createdAt: at(3),
    })
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)).toMatchObject({
      count: 0,
      firstDemandAt: null,
    })
    await db.update(workStreams).set({ pause: null }).where(eq(workStreams.id, id))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)).toMatchObject({
      count: 2,
      firstDemandAt: at(4),
    })
  })

  test('dormant non-waking notices are quiet, but an eligible message wakes the whole batch', async () => {
    await db.update(agents).set({ status: 'dormant' }).where(eq(agents.id, targetAgentId))
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: targetAgentId,
      senderType: 'system',
      content: 'FYI',
      createdAt: at(3),
    })
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)).toMatchObject({
      count: 0,
      firstDemandAt: null,
    })
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: targetAgentId,
      senderType: 'user',
      content: 'continue',
      createdAt: at(1),
    })
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)).toMatchObject({
      count: 2,
      firstDemandAt: at(3),
    })
  })

  test('workflow assignment inbox respects attempt input gates and resumes when resolved', async () => {
    const id = await addWorkStream({ assigneeAgentId: targetAgentId })
    const definition = createBlankWorkflow()
    await db.insert(workStreamFlowRuns).values({
      workStreamId: id,
      activated: true,
      state: createWorkflowRun(definition),
      source: resolveWorkflow({ kind: 'inline', definition }),
      attemptAgents: { '1': targetAgentId },
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'test',
      createdBy: 'test',
    })
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: targetAgentId,
      senderType: 'system',
      content: 'assignment',
      metadata: { source: 'workflow', workStreamId: id, attemptId: 1 },
      createdAt: at(3),
    })
    const [wait] = await db
      .insert(workStreamWaits)
      .values({ workStreamId: id, type: 'question', flowAttemptId: 1, openedAt: at(2) })
      .returning()
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)).toMatchObject({
      count: 0,
      firstDemandAt: null,
    })
    await db.update(workStreamWaits).set({ closedAt: NOW }).where(eq(workStreamWaits.id, wait!.id))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(2)
    await db
      .update(inbox)
      .set({ metadata: { source: 'workflow', workStreamId: id, attemptId: 999 } })
      .where(eq(inbox.recipientId, targetAgentId))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(1)
    await db
      .update(inbox)
      .set({ metadata: { source: 'workflow-wait-resolution', workStreamId: id, attemptId: 999 } })
      .where(eq(inbox.recipientId, targetAgentId))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(1)
    await db.update(workStreamWaits).set({ closedAt: null }).where(eq(workStreamWaits.id, wait!.id))
    await db
      .update(inbox)
      .set({ metadata: { source: 'workflow-wait-resolution', workStreamId: id, attemptId: 1 } })
      .where(eq(inbox.recipientId, targetAgentId))
    // A current resolution message is deliverable even if another wait remains.
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(1)
  })

  test('workflow PR delivery and human gates are quiet while an unblocked parallel agent remains demand', async () => {
    const id = await addWorkStream({ assigneeAgentId: targetAgentId, agentIds: [secondTargetAgentId] })
    const definition = createBlankWorkflow()
    const state = createWorkflowRun(definition)
    await db.insert(workStreamFlowRuns).values({
      workStreamId: id,
      activated: true,
      state,
      source: resolveWorkflow({ kind: 'inline', definition }),
      attemptAgents: { '1': targetAgentId, '2': secondTargetAgentId },
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'test',
      createdBy: 'test',
    })
    state.attempts[0]!.step = {
      ...(definition.steps[0] as Extract<WorkflowStep, { kind: 'agent' }>),
      kind: 'human-approval',
      approver: 'assigned-reviewers',
    }
    await db.update(workStreamFlowRuns).set({ state }).where(eq(workStreamFlowRuns.workStreamId, id))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(0)
    state.attempts.push({ ...state.attempts[0]!, id: 2, step: definition.steps[0]! })
    await db.update(workStreamFlowRuns).set({ state }).where(eq(workStreamFlowRuns.workStreamId, id))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(1)
    state.status = 'completion-ready'
    for (const attempt of state.attempts) attempt.status = 'completed'
    state.definition.completion = { mode: 'auto-merge', followChanges: true }
    await db.update(workStreamFlowRuns).set({ state }).where(eq(workStreamFlowRuns.workStreamId, id))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(1)
    await db
      .update(workStreams)
      .set({
        metadata: { codeHost: { integration: 'github', repository: 'ficushq/ficus', changeRequest: { number: 1 } } },
      })
      .where(eq(workStreams.id, id))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(0)
  })

  test('silent healthy monitors protect their attempt, but stale checks, ended monitors and expired deadlines do not', async () => {
    const id = await addWorkStream({ assigneeAgentId: targetAgentId })
    const definition = createBlankWorkflow()
    await db.insert(workStreamFlowRuns).values({
      workStreamId: id,
      activated: true,
      state: createWorkflowRun(definition),
      source: resolveWorkflow({ kind: 'inline', definition }),
      attemptAgents: { '1': targetAgentId },
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'test',
      createdBy: 'test',
    })
    const count = async () => (await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count
    const windowMinutes = SUPERVISED_ACTIVITY_WINDOW_MS / 60_000
    // No run, no monitor, no app: a real stall.
    expect(await count()).toBe(1)

    const monitorId = crypto.randomUUID()
    await db.insert(monitors).values({
      id: monitorId,
      agentId: targetAgentId,
      sandboxId: 'fixture-sandbox',
      label: 'download log',
      command: 'tail -F app.log | grep --line-buffered DONE',
      status: 'running',
      processId: `fixture-${monitorId}`,
      timeoutMs: 86_400_000,
      maxBatchLines: 20,
      maxBatchBytes: 4096,
      batchDebounceMs: 750,
      createdAt: at(windowMinutes + 60),
      startedAt: at(windowMinutes + 60),
      launchedAt: at(windowMinutes + 60),
      lastBatchAt: at(windowMinutes + 60),
      lastConfirmedAliveAt: at(1),
    })
    // Chlea regression: no output or agent run for hours, but successful process probes.
    expect(await count()).toBe(0)
    // Recent output does not cover failed/stopped supervision.
    await db
      .update(monitors)
      .set({
        lastBatchAt: at(0),
        lastConfirmedAliveAt: at(MONITOR_LIVENESS_WINDOW_MS / 60_000 + 0.01),
      })
      .where(eq(monitors.id, monitorId))
    expect(await count()).toBe(1)
    // Boundary and legacy rows: only real, recent confirmations count.
    await db
      .update(monitors)
      .set({ lastConfirmedAliveAt: at(MONITOR_LIVENESS_WINDOW_MS / 60_000) })
      .where(eq(monitors.id, monitorId))
    expect(await count()).toBe(0)
    await db.update(monitors).set({ lastConfirmedAliveAt: null }).where(eq(monitors.id, monitorId))
    expect(await count()).toBe(1)
    await db
      .update(monitors)
      .set({ lastConfirmedAliveAt: new Date(NOW.getTime() + 1) })
      .where(eq(monitors.id, monitorId))
    // A concurrent probe can finish just after the reconciler sampled its clock.
    expect(await count()).toBe(0)
    await db
      .update(monitors)
      .set({ lastConfirmedAliveAt: at(0) })
      .where(eq(monitors.id, monitorId))
    expect(await count()).toBe(0)
    for (const status of ['starting', 'canceling', 'exited', 'failed', 'canceled', 'timed-out'] as const) {
      await db.update(monitors).set({ status }).where(eq(monitors.id, monitorId))
      expect(await count()).toBe(1)
    }
    await db.update(monitors).set({ status: 'running', deadlineAt: NOW }).where(eq(monitors.id, monitorId))
    expect(await count()).toBe(1)
    // Legacy deadline derives from first start, never a fresh heartbeat.
    await db
      .update(monitors)
      .set({ deadlineAt: null, startedAt: at(1500) })
      .where(eq(monitors.id, monitorId))
    expect(await count()).toBe(1)
    await db
      .update(monitors)
      .set({ startedAt: at(180) })
      .where(eq(monitors.id, monitorId))
    expect(await count()).toBe(0)
    await db
      .update(monitors)
      .set({ nextRestartAt: at(-1) })
      .where(eq(monitors.id, monitorId))
    expect(await count()).toBe(1)
    await db.update(monitors).set({ nextRestartAt: null }).where(eq(monitors.id, monitorId))
    // Another squad agent's monitor does not cover this stream's attempt agent.
    await db.update(monitors).set({ agentId: secondTargetAgentId }).where(eq(monitors.id, monitorId))
    expect(await count()).toBe(1)

    const appId = crypto.randomUUID()
    await db.insert(localDeployments).values({
      id: appId,
      squadId: targetSquadId,
      sandboxId: 'fixture-sandbox',
      name: 'archive-download',
      port: 20_000 + Math.floor(Math.random() * 40_000),
      portScope: `sandbox:fixture-${appId}`,
      targetHost: '127.0.0.1',
      mode: 'managed',
      status: 'running',
      restartPolicy: 'always',
      createdByAgentId: targetAgentId,
      createdAt: at(windowMinutes + 300),
      updatedAt: at(windowMinutes + 300),
    })
    // A long-running app whose owner has not checked in within the window can mask nothing.
    await db.insert(executions).values({
      agentId: targetAgentId,
      status: 'completed',
      startedAt: at(windowMinutes + 10),
      runStartedAt: at(windowMinutes + 10),
    })
    expect(await count()).toBe(1)
    // The owner checked on it recently: the running app is the stream's progress.
    await db
      .insert(executions)
      .values({ agentId: targetAgentId, status: 'completed', startedAt: at(50), runStartedAt: at(50) })
    expect(await count()).toBe(0)
    // Crashed, stopped, attached, foreign-squad or another agent's apps are not this stream's activity.
    await db.update(localDeployments).set({ status: 'crashed' }).where(eq(localDeployments.id, appId))
    expect(await count()).toBe(1)
    await db.update(localDeployments).set({ status: 'running', mode: 'attached' }).where(eq(localDeployments.id, appId))
    expect(await count()).toBe(1)
    await db
      .update(localDeployments)
      .set({ mode: 'managed', createdByAgentId: secondTargetAgentId })
      .where(eq(localDeployments.id, appId))
    expect(await count()).toBe(1)
    await db
      .update(localDeployments)
      .set({ createdByAgentId: targetAgentId, archivedAt: at(1) })
      .where(eq(localDeployments.id, appId))
    expect(await count()).toBe(1)
  })

  test('only bounded same-execution assistant progress shields a running attempt, never heartbeats or human traffic', async () => {
    const id = await addWorkStream({ assigneeAgentId: targetAgentId, createdAt: at(90) })
    const definition = createBlankWorkflow()
    await db.insert(workStreamFlowRuns).values({
      workStreamId: id,
      activated: true,
      state: createWorkflowRun(definition),
      source: resolveWorkflow({ kind: 'inline', definition }),
      attemptAgents: { '1': targetAgentId },
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'test',
      createdBy: 'test',
    })
    const [execution] = await db
      .insert(executions)
      .values({
        agentId: targetAgentId,
        status: 'running',
        startedAt: at(90),
        runStartedAt: at(60),
        flowContext: { workStreamId: id, attemptId: 1, stepId: definition.entry },
      })
      .returning()
    // A fresh generic heartbeat/update and unrelated output cannot cover a stuck turn.
    await db.update(agents).set({ updatedAt: NOW }).where(eq(agents.id, targetAgentId))
    await db.insert(messages).values([
      {
        agentId: targetAgentId,
        role: 'human',
        content: 'Please continue',
        metadata: { executionId: execution!.id },
        createdAt: at(1),
      },
      {
        agentId: targetAgentId,
        role: 'assistant',
        content: 'Another execution',
        metadata: { executionId: crypto.randomUUID() },
        createdAt: at(1),
      },
      {
        agentId: targetAgentId,
        role: 'assistant',
        content: 'Future output',
        metadata: { executionId: execution!.id },
        createdAt: at(-1),
      },
    ])
    const count = async (now = NOW) => (await getSquadDemandSnapshots({ now })).get(targetSquadId)?.count
    // Lease heartbeats (fresh or stale) prove ownership, not useful progress.
    await db.insert(executionAdmissionReservations).values({
      executionId: execution!.id,
      agentId: targetAgentId,
      state: 'running',
      token: crypto.randomUUID(),
      claimEpoch: 1n,
      ownerId: 'fixture-worker',
      ownerIncarnation: crypto.randomUUID(),
      admittedGeneration: 0,
      admittedHolderRevision: 0n,
      leaseExpiresAt: at(-1),
      lastHeartbeatAt: at(90),
    })
    expect(await count()).toBe(1)
    await db
      .update(executionAdmissionReservations)
      .set({ lastHeartbeatAt: NOW })
      .where(eq(executionAdmissionReservations.executionId, execution!.id))
    expect(await count()).toBe(1)
    const [step] = await db
      .insert(messages)
      .values({
        agentId: targetAgentId,
        role: 'assistant',
        content: 'Tool step',
        metadata: { executionId: execution!.id },
        createdAt: at(1),
      })
      .returning()
    expect(await count()).toBe(0)
    await db
      .update(messages)
      .set({ createdAt: new Date(NOW.getTime() - FOREGROUND_PROGRESS_WINDOW_MS) })
      .where(eq(messages.id, step!.id))
    expect(await count()).toBe(1)
    // A running row without a claimed start cannot borrow another row's output.
    await db
      .update(messages)
      .set({ createdAt: at(1) })
      .where(eq(messages.id, step!.id))
    await db.update(executions).set({ runStartedAt: null }).where(eq(executions.id, execution!.id))
    expect(await count()).toBe(1)
    // Explicit provider/human waits remain quiet even when progress is stale.
    await db.insert(workStreamWaits).values({ workStreamId: id, type: 'question', flowAttemptId: 1, openedAt: at(1) })
    expect(await count()).toBe(0)
  })

  test('only a fresh attributed slot subscription in an active local pool exempts its pinned attempt', async () => {
    const id = await addWorkStream({ assigneeAgentId: targetAgentId, createdAt: at(240) })
    const definition = createBlankWorkflow()
    await db.insert(workStreamFlowRuns).values({
      workStreamId: id,
      activated: true,
      state: createWorkflowRun(definition),
      source: resolveWorkflow({ kind: 'inline', definition }),
      attemptAgents: { '1': targetAgentId },
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'test',
      createdBy: 'test',
    })
    const [pool] = await db
      .insert(slotPools)
      .values({ squadId: targetSquadId, key: 'heavy-work', capacity: 1, hostShared: true, createdBy: 'test' })
      .returning()
    await db.insert(executions).values({
      agentId: targetAgentId,
      status: 'completed',
      startedAt: at(46),
      runStartedAt: at(46),
      endedAt: at(44),
      flowContext: { workStreamId: id, attemptId: 1, stepId: definition.steps[0]!.id },
    })
    const [waiter] = await db
      .insert(slotWaiters)
      .values({ poolId: pool!.id, ownerAgentId: targetAgentId, queuedAt: at(45) })
      .returning()
    const count = async () => (await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count
    expect(await count()).toBe(0)
    // A subscription cannot be attributed to an attempt with no pinned owner.
    await db.update(workStreamFlowRuns).set({ attemptAgents: {} }).where(eq(workStreamFlowRuns.workStreamId, id))
    expect(await count()).toBe(1)
    await db
      .update(workStreamFlowRuns)
      .set({ attemptAgents: { '1': targetAgentId } })
      .where(eq(workStreamFlowRuns.workStreamId, id))
    expect(await count()).toBe(0)
    for (const status of ['granted', 'canceled'] as const) {
      await db
        .update(slotWaiters)
        .set({ status, endedAt: at(1) })
        .where(eq(slotWaiters.id, waiter!.id))
      expect(await count()).toBe(1)
    }
    await db.update(slotWaiters).set({ status: 'queued', endedAt: null }).where(eq(slotWaiters.id, waiter!.id))
    for (const field of ['disabledAt', 'unregisteredAt'] as const) {
      await db
        .update(slotPools)
        .set({ [field]: at(1) })
        .where(eq(slotPools.id, pool!.id))
      expect(await count()).toBe(1)
      await db
        .update(slotPools)
        .set({ [field]: null })
        .where(eq(slotPools.id, pool!.id))
    }
    // A malformed foreign-squad subscription cannot hide this owner's demand.
    await db.update(slotPools).set({ squadId: crossSquadId }).where(eq(slotPools.id, pool!.id))
    expect(await count()).toBe(1)
  })

  test('obsolete resume notices for finished streams are not inbox demand', async () => {
    const id = await addWorkStream({ status: 'done', assigneeAgentId: targetAgentId })
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: targetAgentId,
      senderType: 'system',
      content: 'resume',
      metadata: { source: 'work-stream-resume', workStreamId: id },
      createdAt: at(90),
    })
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)).toMatchObject({
      count: 0,
      firstDemandAt: null,
    })
  })

  test('queue demand matches pickup lifecycle eligibility', async () => {
    await db.update(agents).set({ status: 'dormant' }).where(eq(agents.id, targetAgentId))
    await db
      .insert(executions)
      .values({ agentId: targetAgentId, status: 'queued', wakeEligible: false, startedAt: at(90) })
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(0)
    await db.update(executions).set({ wakeEligible: true }).where(eq(executions.agentId, targetAgentId))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.agentIds).toEqual([targetAgentId])
    await db.update(agents).set({ pendingDormancyAt: NOW }).where(eq(agents.id, targetAgentId))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(0)
  })

  test('stale integration and observer mail never seed a lifecycle wake batch', async () => {
    await db.update(agents).set({ status: 'dormant' }).where(eq(agents.id, targetAgentId))
    await db.insert(inbox).values([
      {
        recipientType: 'agent',
        recipientId: targetAgentId,
        senderType: 'system',
        content: 'stale',
        metadata: { source: 'integration-output', integrationDeliveryId: crypto.randomUUID(), wakeEligible: true },
        createdAt: at(90),
      },
      {
        recipientType: 'agent',
        recipientId: targetAgentId,
        senderType: 'system',
        content: 'observer',
        metadata: { source: 'work-stream-observer', wakeEligible: true },
        createdAt: at(80),
      },
      {
        recipientType: 'agent',
        recipientId: targetAgentId,
        senderType: 'system',
        content: 'FYI',
        metadata: { wakeEligible: false },
        createdAt: at(1),
      },
    ])
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(0)
    await db.update(agents).set({ status: 'idle' }).where(eq(agents.id, targetAgentId))
    // Non-waking ordinary mail is executable for a nondormant standalone agent.
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(1)
  })

  test('question answers for superseded attempts match dispatcher eligibility', async () => {
    const id = await addWorkStream({ status: 'queued', assigneeAgentId: targetAgentId })
    const definition = createBlankWorkflow()
    await db.insert(workStreamFlowRuns).values({
      workStreamId: id,
      activated: true,
      state: createWorkflowRun(definition),
      source: resolveWorkflow({ kind: 'inline', definition }),
      attemptAgents: { '1': targetAgentId },
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'test',
      createdBy: 'test',
    })
    // Only the answer-delivery protocol delivers this row, and only while it still owes delivery.
    const [question] = await db
      .insert(agentQuestions)
      .values({
        agentId: targetAgentId,
        squadId: targetSquadId,
        questionData: { questions: [{ id: 'q', type: 'text', question: 'Which?' }] },
        status: 'answered',
        answer: 'This one.',
        answerDeliveryStatus: 'pending',
        answerDeliveryNextAttemptAt: at(1),
      })
      .returning()
    const questionId = question!.id
    await db.insert(workStreamWaits).values({
      workStreamId: id,
      type: 'question',
      referenceId: questionId,
      flowAttemptId: 999,
      openedAt: at(3),
      closedAt: at(2),
    })
    const [message] = await db
      .insert(inbox)
      .values({
        recipientType: 'agent',
        recipientId: targetAgentId,
        senderType: 'system',
        content: 'answer',
        metadata: { source: 'agent-question-answer', questionId, wakeEligible: true },
        createdAt: at(1),
      })
      .returning()
    const { isCurrentFlowMessage } = await import('../workflows/execution')
    expect(await isCurrentFlowMessage(message!)).toBe(false)
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(0)
    await db.update(workStreamWaits).set({ flowAttemptId: 1 }).where(eq(workStreamWaits.referenceId, questionId))
    expect(await isCurrentFlowMessage(message!)).toBe(true)
    // A parked branch's legitimate resolution is still deliverable.
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(1)
    // Once delivery terminally fails, nothing will pick the row up again; the question's own
    // failure alert and Action Center retry cover it, so it is not a stalled worker.
    await db.update(agentQuestions).set({ answerDeliveryStatus: 'failed' }).where(eq(agentQuestions.id, questionId))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(0)
  })

  test('dead schedule scopes and inbox targets are not executable demand', async () => {
    for (const scopeId of [terminatedTargetAgentId, crypto.randomUUID()]) {
      await addSchedule({
        scopeType: 'agent',
        scopeId,
        action: { type: 'inbox_message', target: { type: 'agent', agentId: targetAgentId }, content: 'dead scope' },
      })
    }
    for (const agentId of [terminatedTargetAgentId, crypto.randomUUID()]) {
      await addSchedule({
        scopeType: 'squad',
        scopeId: targetSquadId,
        action: { type: 'inbox_message', target: { type: 'agent', agentId }, content: 'dead target' },
      })
    }
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(0)
  })

  test('scheduled inbox housekeeping cannot execute for dormant or paused targets', async () => {
    await db.update(agents).set({ status: 'dormant' }).where(eq(agents.id, secondTargetAgentId))
    await addSchedule({
      scopeType: 'agent',
      scopeId: secondTargetAgentId,
      action: {
        type: 'inbox_message',
        target: { type: 'agent', agentId: secondTargetAgentId },
        content: 'housekeeping',
      },
    })
    const id = await addWorkStream({ assigneeAgentId: targetAgentId })
    await db
      .update(workStreams)
      .set({
        pause: { id: crypto.randomUUID(), pausedAt: NOW.toISOString(), reason: null, parkAt: null, agentIds: [] },
      })
      .where(eq(workStreams.id, id))
    await addSchedule({
      scopeType: 'squad',
      scopeId: targetSquadId,
      action: {
        type: 'inbox_message',
        target: { type: 'agent', agentId: targetAgentId },
        content: 'held housekeeping',
      },
    })
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(0)
  })

  test('queued execution startup backoff is not demand until its retry deadline', async () => {
    await db.insert(executions).values({
      agentId: targetAgentId,
      status: 'queued',
      startedAt: at(90),
      startupRetryAt: new Date(NOW.getTime() + 60_000),
    })
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)).toMatchObject({
      count: 0,
      firstDemandAt: null,
    })
    expect((await getSquadDemandSnapshots({ now: new Date(NOW.getTime() + 60_000) })).get(targetSquadId)).toMatchObject(
      {
        count: 1,
        firstDemandAt: at(90),
      }
    )
  })

  test('ignores old merger notices for terminated reviewers without hiding deliverable inbox work', async () => {
    await db.insert(inbox).values([
      {
        recipientType: 'agent',
        recipientId: terminatedTargetAgentId,
        senderType: 'system',
        content: 'PR #1350 merged',
        createdAt: at(4145),
      },
      {
        recipientType: 'agent',
        recipientId: terminatedTargetAgentId,
        senderType: 'system',
        content: 'PR #1351 merged',
        createdAt: at(3999),
      },
    ])
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)).toMatchObject({
      count: 0,
      firstDemandAt: null,
    })

    await db.update(agents).set({ status: 'dormant' }).where(eq(agents.id, secondTargetAgentId))
    await db.insert(inbox).values([
      {
        recipientType: 'agent',
        recipientId: targetAgentId,
        senderType: 'user',
        content: 'live work',
        createdAt: at(2),
      },
      {
        recipientType: 'agent',
        recipientId: secondTargetAgentId,
        senderType: 'system',
        content: 'wake dormant reviewer',
        metadata: { wakeEligible: true },
        createdAt: at(3),
      },
    ])
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)).toMatchObject({
      count: 2,
      firstDemandAt: at(3),
    })

    await db
      .update(agents)
      .set({ status: 'terminated', terminatedAt: NOW })
      .where(inArray(agents.id, [targetAgentId, secondTargetAgentId]))
    expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)).toMatchObject({
      count: 0,
      firstDemandAt: null,
    })
    // Detection never deletes or marks historical messages read.
    expect(
      await db
        .select()
        .from(inbox)
        .where(inArray(inbox.recipientId, [terminatedTargetAgentId, targetAgentId, secondTargetAgentId]))
    ).toHaveLength(4)
  })

  test('counts every actionable branch once and excludes waiting or cross-squad rows', async () => {
    // Included: queued execution, unread+undelivered inbox, due agent schedule,
    // due squad schedule, and idle active work stream with an executable participant.
    await db.insert(executions).values({ agentId: targetAgentId, status: 'queued', startedAt: at(4) })
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: targetAgentId,
      senderType: 'system',
      content: 'actionable',
      createdAt: at(5),
    })
    await addSchedule({
      scopeType: 'agent',
      scopeId: targetAgentId,
      nextTriggerAt: at(3),
      action: {
        type: 'inbox_message',
        target: { type: 'agent', agentId: targetAgentId },
        content: 'scheduled agent work',
      },
    })
    await addSchedule({ scopeType: 'squad', scopeId: targetSquadId, nextTriggerAt: at(2) })
    await addSchedule({
      scopeType: 'squad',
      scopeId: targetSquadId,
      nextTriggerAt: at(2),
      action: { type: 'spawn_agent', agentTypeId: 'engineer', prompt: 'standalone scheduled work' },
    })
    const includedAssigneeWorkStreamId = await addWorkStream({
      assigneeAgentId: secondTargetAgentId,
      createdAt: at(1),
    })
    await db.insert(workStreamWaits).values({
      workStreamId: includedAssigneeWorkStreamId,
      type: 'manual',
      openedAt: at(10),
      closedAt: at(9),
      resolution: 'cleared',
    })
    await addWorkStream({ assigneeAgentId: null, agentIds: [secondTargetAgentId], createdAt: at(1) })

    // Excluded execution states, including both explicit waiting states.
    await db.insert(executions).values(
      ['waiting-maintenance', 'waiting-sandbox', 'running', 'stopping'].map((status) => ({
        agentId: targetAgentId,
        status: status as 'waiting-maintenance' | 'waiting-sandbox' | 'running' | 'stopping',
        startedAt: at(20),
      }))
    )

    // Excluded inbox rows: non-agent recipients, read messages, and delivered messages.
    await db.insert(inbox).values([
      {
        recipientType: 'user',
        recipientId: targetAgentId,
        senderType: 'system',
        content: 'non-agent recipient',
        createdAt: at(30),
      },
      {
        recipientType: 'agent',
        recipientId: targetAgentId,
        senderType: 'system',
        content: 'read',
        readAt: at(1),
        createdAt: at(20),
      },
      {
        recipientType: 'agent',
        recipientId: targetAgentId,
        senderType: 'system',
        content: 'delivered',
        deliveredAt: at(1),
        createdAt: at(20),
      },
    ])

    // Excluded schedules: disabled, not due, webhook-only, non-work-creating,
    // and skipIfUnresolved with a still-unresolved occurrence.
    await addSchedule({ scopeType: 'squad', scopeId: targetSquadId, enabled: false })
    await addSchedule({
      scopeType: 'squad',
      scopeId: targetSquadId,
      nextTriggerAt: new Date(NOW.getTime() + 60_000),
    })
    await addSchedule({ scopeType: 'squad', scopeId: targetSquadId, nextTriggerAt: null, webhookEnabled: true })
    await addSchedule({
      scopeType: 'agent',
      scopeId: targetAgentId,
      action: { type: 'noop' },
    })
    const unresolvedScheduleId = await addSchedule({
      scopeType: 'squad',
      scopeId: targetSquadId,
      schedule: { runAt: at(1).toISOString(), skipIfUnresolved: true },
    })
    await addWorkStream({
      status: 'queued',
      assigneeAgentId: secondTargetAgentId,
      metadata: { scheduleId: unresolvedScheduleId },
      createdAt: at(30),
    })
    const unresolvedSpawnScheduleId = await addSchedule({
      scopeType: 'squad',
      scopeId: targetSquadId,
      action: {
        type: 'spawn_agent',
        agentTypeId: 'engineer',
        prompt: 'scheduled stream',
        workStream: { title: 'scheduled unresolved stream' },
      },
    })
    await addWorkStream({
      status: 'queued',
      assigneeAgentId: secondTargetAgentId,
      metadata: { scheduleId: unresolvedSpawnScheduleId },
      createdAt: at(30),
    })
    const noSkipScheduleId = await addSchedule({
      scopeType: 'squad',
      scopeId: targetSquadId,
      schedule: { runAt: at(1).toISOString(), skipIfUnresolved: false },
    })
    await addWorkStream({
      status: 'queued',
      assigneeAgentId: secondTargetAgentId,
      metadata: { scheduleId: noSkipScheduleId },
      createdAt: at(30),
    })

    // Excluded work streams: parked/queued, terminal/nonactive, no executable
    // participant, each open wait type, and a participant with a live execution.
    await addWorkStream({ status: 'queued', assigneeAgentId: secondTargetAgentId, createdAt: at(30) })
    await addWorkStream({ status: 'done', assigneeAgentId: secondTargetAgentId, createdAt: at(30) })
    await addWorkStream({ status: 'canceled', assigneeAgentId: secondTargetAgentId, createdAt: at(30) })
    await addWorkStream({ status: 'active', assigneeAgentId: null, agentIds: [], createdAt: at(30) })
    await addWorkStream({
      status: 'active',
      assigneeAgentId: terminatedTargetAgentId,
      createdAt: at(30),
    })
    await addWorkStream({
      status: 'active',
      assigneeAgentId: crossAgentId,
      createdAt: at(30),
    })
    for (const type of ['dependency', 'question', 'review', 'manual'] as const) {
      const workStreamId = await addWorkStream({ assigneeAgentId: secondTargetAgentId, createdAt: at(30) })
      await db.insert(workStreamWaits).values({ workStreamId, type, openedAt: at(1) })
    }
    await db
      .insert(executions)
      .values({ agentId: liveTargetAgentId, status: 'running', startedAt: at(30), runStartedAt: at(29) })
    const liveParticipantWorkStreamIds = await Promise.all([
      addWorkStream({ assigneeAgentId: liveTargetAgentId, createdAt: at(30) }),
      addWorkStream({ assigneeAgentId: null, agentIds: [liveTargetAgentId], createdAt: at(30) }),
    ])
    expect(liveParticipantWorkStreamIds).toHaveLength(2)

    // Actionable cross-squad rows exercise the same joins and must aggregate only
    // into their owning squad, while a third active squad remains genuinely quiet.
    await db.insert(executions).values({ agentId: crossAgentId, status: 'queued', startedAt: at(40) })
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: crossAgentId,
      senderType: 'system',
      content: 'cross-squad actionable',
      createdAt: at(41),
    })
    await addSchedule({ scopeType: 'squad', scopeId: crossSquadId, nextTriggerAt: at(42) })

    const snapshots = await getSquadDemandSnapshots({ now: NOW })
    expect(snapshots.get(targetSquadId)).toMatchObject({ count: 8, firstDemandAt: at(5) })
    expect(snapshots.get(crossSquadId)).toMatchObject({ count: 3, firstDemandAt: at(42) })
    expect(snapshots.get(quietSquadId)).toMatchObject({ count: 0, firstDemandAt: null })
  })

  test('excludes queued executions whose agent is terminated but keeps counting live and dormant agents', async () => {
    // The incident shape: an unspawned agent's never-started execution stays
    // queued forever. A terminated agent can never serve it (pickup fails the
    // row on sight), so counting it as demand would alert eternally about work
    // no live agent exists to run.
    await db.insert(executions).values({
      agentId: terminatedTargetAgentId,
      status: 'queued',
      startedAt: at(2),
    })
    // A dormant agent CAN be woken by pickup to serve queued work, so its
    // demand stays genuine and must keep alerting exactly as today.
    const dormantAgentId = crypto.randomUUID()
    await db.insert(agents).values({
      id: dormantAgentId,
      agentTypeId: 'engineer',
      squadId: targetSquadId,
      status: 'dormant',
      dormantAt: at(1),
    })
    await db
      .insert(executions)
      .values({ agentId: dormantAgentId, status: 'queued', startedAt: at(3), wakeEligible: true })
    // Control: a live agent's queued execution still counts.
    await db.insert(executions).values({ agentId: targetAgentId, status: 'queued', startedAt: at(4) })

    const snapshots = await getSquadDemandSnapshots({ now: NOW })
    // Two genuine rows remain (dormant@at(3), live@at(4)); the terminated
    // agent's at(2) row is excluded — including from the earliest-demand clock.
    expect(snapshots.get(targetSquadId)).toMatchObject({ count: 2, firstDemandAt: at(4) })
  })

  test('uses each source-specific demand timestamp when it becomes the earliest row', async () => {
    await db.insert(executions).values({ agentId: targetAgentId, status: 'queued', startedAt: at(1) })
    let snapshots = await getSquadDemandSnapshots({ now: NOW })
    expect(snapshots.get(targetSquadId)).toMatchObject({ count: 1, firstDemandAt: at(1) })

    await addSchedule({
      scopeType: 'agent',
      scopeId: targetAgentId,
      nextTriggerAt: at(2),
      action: {
        type: 'inbox_message',
        target: { type: 'agent', agentId: targetAgentId },
        content: 'agent timestamp',
      },
    })
    snapshots = await getSquadDemandSnapshots({ now: NOW })
    expect(snapshots.get(targetSquadId)).toMatchObject({ count: 2, firstDemandAt: at(2) })

    await addSchedule({ scopeType: 'squad', scopeId: targetSquadId, nextTriggerAt: at(3) })
    snapshots = await getSquadDemandSnapshots({ now: NOW })
    expect(snapshots.get(targetSquadId)).toMatchObject({ count: 3, firstDemandAt: at(3) })

    await addWorkStream({ assigneeAgentId: secondTargetAgentId, createdAt: at(4) })
    snapshots = await getSquadDemandSnapshots({ now: NOW })
    expect(snapshots.get(targetSquadId)).toMatchObject({ count: 4, firstDemandAt: at(4) })
    expect(snapshots.get(quietSquadId)).toMatchObject({ count: 0, firstDemandAt: null })
  })

  test('excludes actionable-looking rows while the owning squad is paused', async () => {
    await db
      .update(squads)
      .set({ status: 'paused' })
      .where(inArray(squads.id, [quietSquadId]))
    await db.insert(executions).values({ agentId: quietAgentId, status: 'queued', startedAt: at(5) })
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: quietAgentId,
      senderType: 'system',
      content: 'paused squad',
      createdAt: at(6),
    })
    await addSchedule({
      scopeType: 'agent',
      scopeId: quietAgentId,
      nextTriggerAt: at(7),
      action: {
        type: 'inbox_message',
        target: { type: 'agent', agentId: quietAgentId },
        content: 'paused schedule',
      },
    })

    const snapshots = await getSquadDemandSnapshots({ now: NOW })
    expect(snapshots.has(quietSquadId)).toBe(false)
    expect(snapshots.get(targetSquadId)).toMatchObject({ count: 0, firstDemandAt: null })
    expect(snapshots.get(crossSquadId)).toMatchObject({ count: 0, firstDemandAt: null })
  })

  test('excludes actionable-looking rows once the owning squad is archived', async () => {
    await db
      .update(squads)
      .set({ status: 'archived' })
      .where(inArray(squads.id, [quietSquadId]))
    await db.insert(executions).values({ agentId: quietAgentId, status: 'queued', startedAt: at(5) })
    await db.insert(inbox).values({
      recipientType: 'agent',
      recipientId: quietAgentId,
      senderType: 'system',
      content: 'archived squad',
      createdAt: at(6),
    })
    await addSchedule({
      scopeType: 'agent',
      scopeId: quietAgentId,
      nextTriggerAt: at(7),
      action: {
        type: 'inbox_message',
        target: { type: 'agent', agentId: quietAgentId },
        content: 'archived schedule',
      },
    })

    const snapshots = await getSquadDemandSnapshots({ now: NOW })
    expect(snapshots.has(quietSquadId)).toBe(false)
    expect(snapshots.get(targetSquadId)).toMatchObject({ count: 0, firstDemandAt: null })
    expect(snapshots.get(crossSquadId)).toMatchObject({ count: 0, firstDemandAt: null })
  })
  describe('a tool call far past its limit', () => {
    async function addRunningCall(input: { result?: string; startedAt?: Date; runStartedAt?: Date; timeout?: number }) {
      const [execution] = await db
        .insert(executions)
        .values({
          agentId: liveTargetAgentId,
          status: 'running',
          startedAt: at(600),
          runStartedAt: input.runStartedAt ?? at(600),
        })
        .returning()
      await db.insert(messages).values({
        agentId: liveTargetAgentId,
        role: 'assistant',
        content: '',
        createdAt: input.startedAt ?? at(550),
        metadata: {
          executionId: execution!.id,
          content: [
            {
              type: 'tool_use',
              id: 'call-1',
              toolCall: {
                toolCallId: 'call-1',
                toolName: 'squad_bash',
                args: JSON.stringify({ command: 'git push', ...(input.timeout ? { timeout: input.timeout } : {}) }),
                result: input.result ?? '',
                isError: false,
              },
            },
          ],
        },
      })
    }
    // Times as text.
    const snapshot = async () =>
      JSON.parse(JSON.stringify((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)))
    const since = at(550).toISOString()

    test('is demand by itself, from saved rows alone, and names the agent and tool', async () => {
      await addRunningCall({})
      expect(await snapshot()).toMatchObject({
        count: 1,
        unservedSince: since,
        stalled: [{ agentId: liveTargetAgentId, since, toolName: 'squad_bash' }],
      })
    })

    test('is found through the execution index, one message per run, however long the transcript', async () => {
      await addRunningCall({})
      await db.execute(sql`
        INSERT INTO messages (agent_id, role, content, created_at, metadata)
        SELECT ${liveTargetAgentId}::uuid, 'assistant', '', ${at(600).toISOString()}::timestamptz + n * interval '1 second',
          jsonb_build_object('executionId', gen_random_uuid()::text)
        FROM generate_series(1, 3000) AS n`)
      // Migrations create it; the test schema push leaves it out.
      await ensureMessageQueryIndex('idx_messages_agent_execution')
      await db.execute(sql`ANALYZE messages`)
      const [row] = await db.execute(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${overdueCandidatesQuery(NOW)}`)
      const nodes = (plan: any): any[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)]
      const reads = nodes((row!['QUERY PLAN'] as any)[0].Plan).filter((node) => node['Relation Name'] === 'messages')
      expect(reads.map((node) => node['Index Name'])).toEqual(['idx_messages_agent_execution'])
      expect(reads[0]['Actual Rows']).toBeLessThanOrEqual(1)
    })

    test('is listed once, on its work stream', async () => {
      const id = await addWorkStream({ agentIds: [liveTargetAgentId], createdAt: at(700) })
      await addRunningCall({})
      expect(await snapshot()).toMatchObject({
        count: 1,
        stalled: [{ agentId: liveTargetAgentId, workStreamId: id, since, toolName: 'squad_bash' }],
      })
    })

    test('is not hidden by a work stream of the same agent that only just became ready', async () => {
      await addWorkStream({ agentIds: [liveTargetAgentId], createdAt: at(10) })
      await addRunningCall({})
      expect(await snapshot()).toMatchObject({
        count: 2,
        unservedSince: since,
        stalled: [{ agentId: liveTargetAgentId, since, toolName: 'squad_bash' }],
      })
    })

    test('does not include an answered call, a long command within its hour, or a run resumed since', async () => {
      await addRunningCall({ result: 'done' })
      expect((await snapshot()).count).toBe(0)
      await db.delete(executions).where(eq(executions.agentId, liveTargetAgentId))
      await addRunningCall({ startedAt: at(65), timeout: 3600 })
      expect((await snapshot()).count).toBe(0)
      await db.delete(executions).where(eq(executions.agentId, liveTargetAgentId))
      await addRunningCall({ runStartedAt: at(20) })
      expect((await snapshot()).count).toBe(0)
    })
  })

  // Postgres estimates these long statements in the millions once the database holds a little data, and
  // compiling them took 5.8 s per snapshot for 1 ms of reading.
  test('reads the snapshot and its stream clocks without JIT compilation', async () => {
    await addWorkStream({ agentIds: [liveTargetAgentId], createdAt: at(40) })
    const queries: string[] = []
    setDatabaseQueryObserverForTest((query) => queries.push(query.trim()))
    try {
      expect((await getSquadDemandSnapshots({ now: NOW })).get(targetSquadId)?.count).toBe(1)
    } finally {
      setDatabaseQueryObserverForTest(undefined)
    }
    const long = queries.flatMap((query, index) => (query.startsWith('WITH ') ? [index] : []))
    expect(long).toHaveLength(2)
    expect(long.map((index) => queries[index - 1])).toEqual(['SET LOCAL jit = off', 'SET LOCAL jit = off'])
  })

  test('suppresses all squad demand while the instance is maintenance-paused', async () => {
    const [prior] = await db.select().from(instanceMaintenanceState).where(eq(instanceMaintenanceState.id, 'global'))
    await db
      .insert(instanceMaintenanceState)
      .values({ id: 'global', adminHold: true })
      .onConflictDoUpdate({ target: instanceMaintenanceState.id, set: { adminHold: true } })
    try {
      await db.insert(executions).values({ agentId: targetAgentId, status: 'queued', startedAt: at(5) })
      expect(await getSquadDemandSnapshots({ now: NOW })).toEqual(new Map())
    } finally {
      if (prior) {
        await db
          .update(instanceMaintenanceState)
          .set({ adminHold: prior.adminHold })
          .where(eq(instanceMaintenanceState.id, 'global'))
      } else {
        await db.delete(instanceMaintenanceState).where(eq(instanceMaintenanceState.id, 'global'))
      }
    }
  })
})
