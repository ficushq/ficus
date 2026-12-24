import {
  ensureLegacyWorkStreamFixtureSchema,
  workStreamContinuations,
} from '../../test-utils/legacy-work-stream-schema'
import { beforeAll as prepareLegacyFixture } from 'bun:test'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { advanceWorkflowRun, createBlankWorkflow, createWorkflowRun, resolveWorkflow } from '@ficus/shared'
import { and, eq, sql } from 'drizzle-orm'
import {
  agents,
  agentTypes,
  db,
  executions,
  inbox,
  messages,
  squads,
  workflowBindings,
  workflowContinuations,
  workStreamFlowRuns,
  workStreams,
} from '../../db'
import { Execution } from '../../entities/Execution'
import { reconcileWorkflowTargetContinuationsOnce } from './target-continuation'
import { closeOpenWaits, openWait } from './waits'
import { createPostgresConnection, getDirectConnectionString } from '../../db/connection'

import { maintenanceStore } from '../maintenance/store'

let squadId: string
let streamId: string
let typeId: string
let firstAgent: string
let secondAgent: string
const now = new Date()
const endedAt = new Date(now.getTime() - 90_000)

beforeEach(async () => {
  typeId = `target-continuation-test-${crypto.randomUUID()}`
  const [snapshot] = await db
    .insert(agentTypes)
    .values({ id: typeId, name: 'Test worker', model: 'test:model', systemPrompt: 'Test' })
    .returning()
  const [squad] = await db.insert(squads).values({ name: typeId, purpose: 'Test' }).returning()
  squadId = squad!.id
  const [first, second] = await db
    .insert(agents)
    .values([
      { squadId, agentTypeId: typeId, status: 'idle' },
      { squadId, agentTypeId: typeId, status: 'idle' },
    ])
    .returning()
  firstAgent = first!.id
  secondAgent = second!.id
  const [stream] = await db
    .insert(workStreams)
    .values({ squadId, status: 'active', title: 'Test work', agentIds: [firstAgent, secondAgent] })
    .returning()
  streamId = stream!.id
  const definition = createBlankWorkflow()
  const entry = definition.steps[0]!
  const firstStep = { ...entry, id: 'first' }
  definition.steps.push(firstStep, { ...entry, id: 'peer' })
  entry.outcomes = { completed: { parallel: ['first', 'peer'], join: 'finish' } }
  const state = advanceWorkflowRun(createWorkflowRun(definition), {
    action: 'complete',
    expectedVersion: 0,
    attemptId: 1,
    outcome: 'completed',
    evidence: 'Parallel work opened',
  })
  await db.insert(workStreamFlowRuns).values({
    workStreamId: streamId,
    state,
    attemptAgents: { '2': firstAgent, '3': secondAgent },
    version: state.version,
    activated: true,
    source: resolveWorkflow({ kind: 'inline', definition }),
    createRequestId: crypto.randomUUID(),
    createRequestHash: 'fixture',
    createdBy: 'test',
  })
  await db.insert(workflowBindings).values([
    {
      workStreamId: streamId,
      agentId: firstAgent,
      bindingKey: 'worker-one',
      participantId: 'worker',
      agentSnapshot: snapshot!,
    },
    {
      workStreamId: streamId,
      agentId: secondAgent,
      bindingKey: 'worker-two',
      participantId: 'worker',
      agentSnapshot: snapshot!,
    },
  ])
  await db.insert(executions).values([
    {
      agentId: firstAgent,
      status: 'completed',
      endedAt,
      flowContext: { workStreamId: streamId, attemptId: 2, stepId: firstStep.id },
    },
    {
      agentId: secondAgent,
      status: 'completed',
      endedAt,
      flowContext: { workStreamId: streamId, attemptId: 3, stepId: 'peer' },
    },
  ])
})

afterEach(async () => {
  await db.delete(inbox).where(sql`${inbox.metadata}->>'workStreamId' = ${streamId}`)
  await db.delete(workStreams).where(eq(workStreams.id, streamId))
  await db.delete(agents).where(eq(agents.squadId, squadId))
  await db.delete(squads).where(eq(squads.id, squadId))
  await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
})

const sweep = () => reconcileWorkflowTargetContinuationsOnce({ squadId, now })
const nudges = () =>
  db
    .select()
    .from(inbox)
    .where(
      and(
        sql`${inbox.metadata}->>'workStreamId' = ${streamId}`,
        sql`${inbox.metadata}->>'source' = 'work-stream-continuation'`,
        sql`${inbox.metadata}->>'kind' IN ('normal', 'transport')`
      )
    )

test('a maintenance hold seen under lock does not reserve or spend a continuation', async () => {
  const readLocked = maintenanceStore.readLocked.bind(maintenanceStore)
  const hold = spyOn(maintenanceStore, 'readLocked').mockImplementation(async (tx) => {
    const snapshot = await readLocked(tx)
    return { ...snapshot, state: { ...snapshot.state, effective: true } }
  })
  try {
    await sweep()
    expect(hold).toHaveBeenCalled()
    expect(await nudges()).toEqual([])
    expect(
      await db.select().from(workflowContinuations).where(eq(workflowContinuations.workStreamId, streamId))
    ).toEqual([])
  } finally {
    hold.mockRestore()
  }
  await sweep()
  expect((await nudges()).map(({ recipientId }) => recipientId).sort()).toEqual([firstAgent, secondAgent].sort())
})

test('two idle parallel attempts wake independently and an overlapping sweep does not duplicate either', async () => {
  await Promise.all([sweep(), sweep()])
  expect((await nudges()).map((row) => row.recipientId).sort()).toEqual([firstAgent, secondAgent].sort())
  const cycles = await db.select().from(workflowContinuations).where(eq(workflowContinuations.workStreamId, streamId))
  expect(cycles.map((cycle) => cycle.targetKey).sort()).toEqual(['attempt:2', 'attempt:3'])
  expect(cycles.every((cycle) => cycle.status === 'delivered' && cycle.normalAttemptCount === 1)).toBe(true)
})

test('two idle attempts linked to the same agent capture their own scope in consecutive turns', async () => {
  await db
    .update(workStreamFlowRuns)
    .set({ attemptAgents: { '2': firstAgent, '3': firstAgent } })
    .where(eq(workStreamFlowRuns.workStreamId, streamId))
  await db.insert(executions).values({
    agentId: firstAgent,
    status: 'completed',
    endedAt,
    flowContext: { workStreamId: streamId, attemptId: 3, stepId: 'peer' },
  })
  const scopedTurns = async () =>
    db
      .select()
      .from(executions)
      .where(and(eq(executions.agentId, firstAgent), eq(executions.status, 'queued')))
  await sweep()
  const [first] = await scopedTurns()
  expect(first?.flowContext).toMatchObject({ workStreamId: streamId, attemptId: 2, stepId: 'first' })
  await (await Execution.mustFind(first!.id)).stop()
  await reconcileWorkflowTargetContinuationsOnce({ squadId, now: new Date(now.getTime() + 120_000) })
  const [second] = await scopedTurns()
  if (!second) {
    const rows = await db
      .select({ lastError: workflowContinuations.lastError })
      .from(workflowContinuations)
      .where(and(eq(workflowContinuations.workStreamId, streamId), eq(workflowContinuations.targetKey, 'attempt:3')))
    throw new Error(`Second scoped execution missing: ${rows[0]?.lastError ?? 'no recorded delivery error'}`)
  }
  expect(second?.flowContext).toMatchObject({ workStreamId: streamId, attemptId: 3, stepId: 'peer' })
  expect((await nudges()).map((row) => row.metadata?.attemptId).sort()).toEqual([2, 3])
})

test('each completed idle nudge reports its own attempt to the stable owner without a second wake', async () => {
  await db.update(workStreams).set({ ownerAgentId: firstAgent }).where(eq(workStreams.id, streamId))
  await sweep()
  const cycles = await db.select().from(workflowContinuations).where(eq(workflowContinuations.workStreamId, streamId))
  expect(cycles).toHaveLength(2)
  for (const cycle of cycles) {
    await db
      .update(executions)
      .set({ status: 'completed', endedAt: now })
      .where(eq(executions.id, cycle.deliveryExecutionId!))
  }
  await db.update(agents).set({ status: 'idle' }).where(eq(agents.squadId, squadId))
  const future = new Date(now.getTime() + 60_001)
  await Promise.all([
    reconcileWorkflowTargetContinuationsOnce({ squadId, now: future }),
    reconcileWorkflowTargetContinuationsOnce({ squadId, now: future }),
  ])
  const notices = await db
    .select()
    .from(inbox)
    .where(
      and(
        eq(inbox.recipientId, firstAgent),
        sql`${inbox.metadata}->>'workStreamId' = ${streamId}`,
        sql`${inbox.metadata}->>'event' = 'idle'`
      )
    )
  expect(notices.map(({ metadata }) => metadata?.targetKey).sort()).toEqual(['attempt:2', 'attempt:3'])
  expect(notices.every(({ metadata, deliveredAt }) => metadata?.wakeEligible === false && deliveredAt === null)).toBe(
    true
  )
  expect(await nudges()).toHaveLength(2)
  expect(
    (await db.select().from(workflowContinuations).where(eq(workflowContinuations.workStreamId, streamId))).map(
      ({ generation, normalAttemptCount }) => [generation, normalAttemptCount]
    )
  ).toEqual([
    [1, 1],
    [1, 1],
  ])
})

test('a hold on one attempt leaves its runnable sibling eligible', async () => {
  await openWait(db, {
    workStreamId: streamId,
    type: 'manual',
    flowAttemptId: 2,
    createdBy: 'system',
    message: 'Hold first worker',
  })
  await sweep()
  expect((await nudges()).map((row) => row.recipientId)).toEqual([secondAgent])
})

test.each(['ready', 'approval', 'external'] as const)('respects completion delivery gate %s', async (gate) => {
  const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, streamId))
  const state = run!.state
  state.status = 'completion-ready'
  state.activeAttemptId = null
  state.definition.completion =
    gate === 'approval' ? { mode: 'review-approval' } : { mode: 'pr-review', followChanges: true }
  for (const attempt of state.attempts) attempt.status = 'completed'
  if (gate === 'external')
    await db
      .update(workStreams)
      .set({
        metadata: {
          codeHost: { integration: 'github', repository: 'owner/repo', changeRequest: { number: 7 } },
        },
      })
      .where(eq(workStreams.id, streamId))
  await db.update(workStreamFlowRuns).set({ state }).where(eq(workStreamFlowRuns.workStreamId, streamId))
  await db.insert(executions).values({
    agentId: secondAgent,
    status: 'completed',
    endedAt: new Date(endedAt.getTime() + 1_000),
    flowContext: { workStreamId: streamId, attemptId: 3, stepId: 'peer', deliveryVersion: run!.version },
  })
  await sweep()
  const delivered = await nudges()
  if (gate === 'ready') {
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({
      recipientId: secondAgent,
      metadata: { attemptId: 3, deliveryVersion: run!.version },
    })
  } else expect(delivered).toHaveLength(0)
})

test('a trusted failed branch uses only its own transport budget while its sibling nudges normally', async () => {
  const [trigger] = await db
    .update(executions)
    .set({ status: 'failed', failureClass: 'provider_transport', error: 'Connection closed' })
    .where(eq(executions.agentId, firstAgent))
    .returning()
  const [origin] = await db
    .insert(inbox)
    .values({
      recipientType: 'agent',
      recipientId: firstAgent,
      senderType: 'system',
      content: 'Run workflow work',
      deliveredAt: endedAt,
      metadata: { source: 'workflow', workStreamId: streamId, attemptId: 2 },
    })
    .returning()
  const [retained] = await db
    .insert(messages)
    .values({
      agentId: firstAgent,
      role: 'human',
      content: 'Run workflow work',
      pending: true,
      metadata: { source: 'inbox', executionId: trigger!.id, inboxMessageIds: [origin!.id] },
    })
    .returning()
  await sweep()
  await sweep()
  const delivered = await nudges()
  expect(delivered.find((row) => row.recipientId === firstAgent)?.metadata).toMatchObject({
    kind: 'transport',
    attempt: 1,
  })
  expect(delivered.find((row) => row.recipientId === secondAgent)?.metadata).toMatchObject({
    kind: 'normal',
    attempt: 1,
  })
  const cycles = await db.select().from(workflowContinuations).where(eq(workflowContinuations.workStreamId, streamId))
  expect(cycles.find((row) => row.targetKey === 'attempt:2')).toMatchObject({
    normalAttemptCount: 0,
    transportAttemptCount: 1,
  })
  expect(cycles.find((row) => row.targetKey === 'attempt:3')).toMatchObject({
    normalAttemptCount: 1,
    transportAttemptCount: 0,
  })
  const [reconciled] = await db.select().from(messages).where(eq(messages.id, retained!.id))
  expect(reconciled?.pending).toBe(false)
})

test('a provider safety stop is never continued, while its sibling still is', async () => {
  await db
    .update(executions)
    .set({
      status: 'failed',
      failureClass: 'provider_model',
      failureReason: 'provider_safety_stop',
      error: 'Provider stopped the reply (refusal): connection closed',
    })
    .where(eq(executions.agentId, firstAgent))
  await sweep()
  await sweep()
  expect((await nudges()).map(({ recipientId }) => recipientId)).toEqual([secondAgent])
})

test('a quarantined legacy budget suppresses the disputed target without stopping its sibling', async () => {
  const { backfillWorkflowContinuationLedger } = await import('../../db/work-stream-continuation-migration')
  const [old] = await db
    .insert(workStreamContinuations)
    .values({
      workStreamId: streamId,
      assigneeAgentId: firstAgent,
      generation: 3,
      status: 'pending',
      normalAttemptCount: 1,
      transportAttemptCount: 2,
      deliveryAttemptCount: 1,
      clientId: 'retained-disputed-receipt',
      nextAttemptAt: endedAt,
    })
    .returning()
  const client = createPostgresConnection(getDirectConnectionString(), { max: 1, onnotice: () => {} })
  const connection = await client.reserve()
  try {
    await connection`BEGIN`
    await backfillWorkflowContinuationLedger(connection)
    await backfillWorkflowContinuationLedger(connection)
    await connection`COMMIT`
  } finally {
    await connection`ROLLBACK`.catch(() => undefined)
    connection.release()
    await client.end({ timeout: 1 })
  }
  await sweep()
  await sweep()
  expect((await nudges()).map((receipt) => receipt.recipientId)).toEqual([secondAgent])
  const cycles = await db.select().from(workflowContinuations).where(eq(workflowContinuations.workStreamId, streamId))
  expect(cycles.map((cycle) => cycle.targetKey)).toEqual(['attempt:3'])
  const [retained] = await db.execute<{ snapshot: Record<string, unknown>; blocked_target_keys: string[] }>(sql`
    SELECT snapshot, blocked_target_keys FROM workflow_continuation_import_holds WHERE work_stream_id = ${streamId}`)
  expect(retained?.blocked_target_keys).toEqual(['attempt:2'])
  const [diagnostic] = await db.execute<{ actor: string; flow_attempt_id: number }>(sql`
    SELECT actor, flow_attempt_id FROM work_stream_waits WHERE work_stream_id = ${streamId}`)
  expect(diagnostic).toMatchObject({ actor: 'owner', flow_attempt_id: 2 })
  // Even forcibly closing a display wait cannot create a fresh retry budget.
  await closeOpenWaits(db, { workStreamId: streamId }, 'cleared')
  await sweep()
  expect((await nudges()).map((receipt) => receipt.recipientId)).toEqual([secondAgent])
  expect(retained?.snapshot).toMatchObject({
    generation: old!.generation,
    transportAttemptCount: old!.transportAttemptCount,
    deliveryAttemptCount: old!.deliveryAttemptCount,
    clientId: old!.clientId,
  })
})

test('the reserved-session import rolls back with its migration and resumes the exact legacy receipt only once', async () => {
  const { backfillWorkflowContinuationLedger } = await import('../../db/work-stream-continuation-migration')
  const [origin] = await db.select().from(executions).where(eq(executions.agentId, firstAgent))
  await db.insert(workStreamContinuations).values({
    workStreamId: streamId,
    assigneeAgentId: firstAgent,
    generation: 2,
    status: 'pending',
    triggerExecutionId: origin!.id,
    clientId: 'reserved-legacy-receipt',
    cycleStartedAt: endedAt,
    deliveryAttemptCount: 1,
    transportAttemptCount: 2,
    nextAttemptAt: endedAt,
  })
  await db.execute(sql`UPDATE work_stream_continuations SET cycle_started_at = cycle_started_at + INTERVAL '23 microseconds'
    WHERE work_stream_id = ${streamId}`)
  const client = createPostgresConnection(getDirectConnectionString(), { max: 1, onnotice: () => {} })
  const connection = await client.reserve()
  const imported = () => db.select().from(workflowContinuations).where(eq(workflowContinuations.workStreamId, streamId))
  try {
    await connection`BEGIN`
    await backfillWorkflowContinuationLedger(connection)
    const [uncommitted] =
      await connection`SELECT target_key FROM workflow_continuations WHERE work_stream_id = ${streamId}`
    expect(uncommitted?.target_key).toBe('attempt:2')
    const [fidelity] = await connection`SELECT l.cycle_started_at = n.cycle_started_at AS same_cutoff,
      l.attempt_count = n.attempt_count AS same_transport_budget, NOT (to_jsonb(n) ? 'assignee_agent_id') AS no_assignee
      FROM work_stream_continuations l JOIN workflow_continuations n USING (work_stream_id) WHERE l.work_stream_id = ${streamId}`
    expect(fidelity).toEqual({ same_cutoff: true, same_transport_budget: true, no_assignee: true })
    expect(await imported()).toEqual([])
    await connection`ROLLBACK`
    expect(await imported()).toEqual([])
    await connection`BEGIN`
    await backfillWorkflowContinuationLedger(connection)
    await backfillWorkflowContinuationLedger(connection)
    await connection`COMMIT`
    expect(await imported()).toMatchObject([
      { targetKey: 'attempt:2', generation: 2, deliveryAttemptCount: 1, clientId: 'reserved-legacy-receipt' },
    ])
    await sweep()
    expect((await nudges()).find((receipt) => receipt.recipientId === firstAgent)?.idempotencyKey).toBe(
      'reserved-legacy-receipt'
    )
  } finally {
    await connection`ROLLBACK`.catch(() => undefined)
    connection.release()
    await client.end({ timeout: 1 })
  }
})

prepareLegacyFixture(ensureLegacyWorkStreamFixtureSchema)
