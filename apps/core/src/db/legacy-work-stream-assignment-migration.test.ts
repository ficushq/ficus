import { beforeAll, expect, test } from 'bun:test'
import {
  ensureLegacyWorkStreamFixtureSchema,
  legacyWorkStreams as workStreams,
  workStreamContinuations,
} from '../test-utils/legacy-work-stream-schema'
import { eq, inArray } from 'drizzle-orm'
import { Agent } from '../entities/Agent'
import { createPostgresConnection, getDirectConnectionString } from './connection'
import {
  agentQuestions,
  agents,
  agentTypes,
  db,
  executions,
  inbox,
  messages,
  recoveryEpisodes,
  squads,
  workflowBindings,
  workStreamArrivals,
  workStreamFlowRuns,
  workStreamWaits,
} from './index'
import { legacyAssignmentReceiptKey } from './legacy-work-stream-assignment'
import { backfillLegacyWorkStreamAssignments } from './legacy-work-stream-assignment-migration'
import { backfillWorkStreamRecovery } from './work-stream-recovery-migration'
import { initialRecoveryState } from '../services/recovery/policy'
import { ensureFlowDispatch, guardFlowWaitResolution } from '../services/workflows/execution'
import { deliverInboxMessagesToAgent } from '../services/inbox/inboxDelivery'
import { pausedWorkStreamForAgent, pauseWorkStream, resumeWorkStream } from '../services/work-streams/pause'
import { executionHeldByParkedStream } from '../services/work-streams/parked-crew'
import { persistFlowReadmission } from '../services/workflows/readmission'
import { WorkStream } from '../entities/WorkStream'
import { guardManualWorkStreamDemotion, stopSandboxesForDemotedStream } from '../services/work-streams/admission'
import { computeWorkStreamCapacity } from '../services/work-streams/capacity'
import { computeDerivedStates } from '../services/work-streams/derived-state'
import { answerAgentQuestion, createAgentQuestion, setQuestionBlocking } from '../services/agents/questions'
import {
  reconcileQuestionAnswerDeliveriesOnce,
  waitForQuestionAnswerDeliveryDrains,
} from '../services/agents/question-answer-delivery'
import { cleanupTestRbac, createTestUser } from '../test-utils/rbac'

const cutoff = new Date('2026-12-01T00:00:00Z')
const receiptAt = new Date('2026-12-01T00:00:01Z')

test('keeps two legacy obligations on one existing agent without merging or replaying their receipts', async () => {
  const typeId = `legacy-assignment-${crypto.randomUUID()}`
  const [squad] = await db.insert(squads).values({ name: typeId, purpose: 'Legacy assignment test' }).returning()
  await db.insert(agentTypes).values({ id: typeId, name: typeId, systemPrompt: 'Fixture', model: 'test:model' })
  const [worker, owner] = await db
    .insert(agents)
    .values([
      { squadId: squad!.id, agentTypeId: typeId, status: 'idle' },
      { squadId: squad!.id, agentTypeId: typeId, status: 'idle' },
    ])
    .returning()
  const ids: string[] = []
  const receiptIds: string[] = []
  const client = createPostgresConnection(getDirectConnectionString(), { max: 1, onnotice: () => {} })
  const connection = await client.reserve()
  try {
    const [first, second, ambiguous] = await db
      .insert(workStreams)
      .values(
        ['First', 'Second', 'Ambiguous'].map((title) => ({
          title,
          squadId: squad!.id,
          status: 'active' as const,
          assigneeAgentId: worker!.id,
          ownerAgentId: owner!.id,
          agentIds: [worker!.id],
          description: `${title} deliverable`,
          lastAdmittedAt: cutoff,
          createdAt: cutoff,
          updatedAt: cutoff,
        }))
      )
      .returning()
    ids.push(first!.id, second!.id, ambiguous!.id)
    for (const [index, stream] of [first!, second!, ambiguous!].entries()) {
      await db.insert(workStreamContinuations).values({
        workStreamId: stream.id,
        assigneeAgentId: worker!.id,
        generation: index === 2 ? 3 : 1,
        cycleStartedAt: cutoff,
        transportAttemptCount: index === 2 ? 2 : 0,
      })
      const metadata = {
        event: 'assigned',
        workStreamId: stream.id,
        squadId: squad!.id,
        transitionAt: cutoff.toISOString(),
      }
      const subject = `Work stream handed off to you: ${stream.title}`
      const [receipt] = await db
        .insert(inbox)
        .values({
          senderType: 'system',
          recipientId: worker!.id,
          recipientType: 'agent',
          subject,
          content: stream.description!,
          metadata,
          createdAt: new Date(receiptAt.getTime() + index * 1000),
          idempotencyKey: legacyAssignmentReceiptKey({ recipientId: worker!.id, subject, metadata }),
        })
        .returning()
      receiptIds.push(receipt!.id)
      await db.insert(workStreamArrivals).values({
        workStreamId: stream.id,
        kind: 'assignment',
        origin: 'system',
        recipientAgentId: worker!.id,
        inboxMessageId: receipt!.id,
        wantsCapacity: false,
      })
    }
    const [recovery] = await db
      .insert(recoveryEpisodes)
      .values({
        workStreamId: ambiguous!.id,
        agentId: worker!.id,
        operationKey: 'fixture:ambiguous-origin',
        version: 12,
        state: {
          ...initialRecoveryState('continue the prior operation'),
          failures: 2,
          cycleFailures: 2,
          nextRetryAt: 42,
        },
      })
      .returning()
    await connection`BEGIN`
    await backfillLegacyWorkStreamAssignments(connection)
    await backfillLegacyWorkStreamAssignments(connection)
    await backfillWorkStreamRecovery(connection)
    await backfillWorkStreamRecovery(connection)
    await connection`COMMIT`
    const agent = await Agent.mustFind(worker!.id)
    const directChat = await agent.queueExecution({ message: 'An unrelated conversation.' })
    expect(directChat.flowContext).toBeNull()
    await directChat.start()
    expect((await computeDerivedStates([first!, second!])).get(first!.id)?.derivedState).toBe('idle')
    expect(await WorkStream.listForAgent(worker!.id)).toHaveLength(0)
    await db.transaction(async (tx) => {
      const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, first!.id)).for('update')
      expect(await guardManualWorkStreamDemotion(tx, stream!)).toBeNull()
    })
    const removed: string[] = []
    await stopSandboxesForDemotedStream(second!, {
      listAdmittedStreams: async () => [],
      loadAgent: async () => ({ id: worker!.id, status: 'idle', getSandboxId: async () => `agent_${worker!.id}` }),
      removeSandbox: async (id) => {
        removed.push(id)
      },
    })
    expect(removed).toEqual([])
    expect(
      (await computeWorkStreamCapacity([{ id: ambiguous!.id, squadId: squad!.id }])).get(ambiguous!.id)?.state
    ).toBe('resting')

    await db.transaction(async (tx) => {
      const [promoted] = await tx.select().from(workStreams).where(eq(workStreams.id, first!.id))
      await persistFlowReadmission(tx, promoted!, [])
    })
    expect(await db.select().from(inbox).where(eq(inbox.recipientId, worker!.id))).toHaveLength(3)

    const runs = await db.select().from(workStreamFlowRuns).where(inArray(workStreamFlowRuns.workStreamId, ids))
    for (const [index, id] of ids.entries()) {
      const run = runs.find((row) => row.workStreamId === id)
      expect(run?.attemptAgents).toEqual({ '1': worker!.id })
      expect(run?.state.attempts[0]?.legacyAssignment).toEqual(
        index === 2 ? { disposition: 'owner-hold' } : { disposition: 'pending', inboxId: receiptIds[index] }
      )
      await ensureFlowDispatch(id)
    }
    expect(await db.select().from(workflowBindings).where(inArray(workflowBindings.workStreamId, ids))).toEqual([])
    const diagnostics = await db.select().from(workStreamWaits).where(eq(workStreamWaits.workStreamId, ambiguous!.id))
    const diagnostic = diagnostics.find((wait) => wait.resolutionHandler === 'workflow')
    expect(diagnostic).toMatchObject({ actor: 'owner', flowAttemptId: 1, resolutionHandler: 'workflow' })
    await expect(guardFlowWaitResolution(db, ambiguous!.id, diagnostic!.id)).rejects.toThrow('workflow decision')
    const [budget] = await db
      .select()
      .from(workStreamContinuations)
      .where(eq(workStreamContinuations.workStreamId, ambiguous!.id))
    expect(budget).toMatchObject({ generation: 3, transportAttemptCount: 2 })
    const [heldRecovery] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, recovery!.id))
    expect(heldRecovery).toMatchObject({
      id: recovery!.id,
      operationKey: recovery!.operationKey,
      version: 13,
      flowAttemptId: null,
      state: { state: 'waiting-owner', failures: 2, cycleFailures: 2, nextRetryAt: null, legacyImportUnbound: true },
    })
    const [recoveryWait] = await db.select().from(workStreamWaits).where(eq(workStreamWaits.id, heldRecovery!.waitId!))
    expect(recoveryWait).toMatchObject({
      actor: 'owner',
      structured: { version: 13, request: { recoveryId: recovery!.id } },
    })

    await deliverInboxMessagesToAgent(worker!.id)
    expect((await db.select().from(inbox).where(inArray(inbox.id, receiptIds))).every((row) => !row.deliveredAt)).toBe(
      true
    )
    await pauseWorkStream(second!.id)
    expect(await pausedWorkStreamForAgent(worker!.id)).toBeNull()
    expect((await agent.getActiveExecution())?.id).toBe(directChat.id)
    await directChat.stop()
    await deliverInboxMessagesToAgent(worker!.id)
    await deliverInboxMessagesToAgent(worker!.id)
    const active = await agent.getActiveExecution()
    expect(active?.flowContext).toMatchObject({ workStreamId: first!.id, attemptId: 1, stepId: 'execute' })
    expect((await computeDerivedStates([first!, second!])).get(first!.id)?.derivedState).toBe('in_progress')
    const recorded = await db.select().from(inbox).where(inArray(inbox.id, receiptIds))
    expect(recorded.find((row) => row.id === receiptIds[0])?.deliveredAt).toBeInstanceOf(Date)
    expect(recorded.find((row) => row.id === receiptIds[1])?.deliveredAt).toBeNull()
    expect(recorded.find((row) => row.id === receiptIds[2])?.deliveredAt).toBeNull()
    expect(await db.select().from(executions).where(eq(executions.agentId, worker!.id))).toHaveLength(2)
    // No legacy column or crew entry is needed to associate an accepted
    // borrowed execution with its own blocking question.
    await db.update(workStreams).set({ assigneeAgentId: null, agentIds: [] }).where(eq(workStreams.id, first!.id))
    await db.insert(messages).values({
      agentId: worker!.id,
      role: 'human',
      content: 'Continue this obligation.',
      pending: false,
      metadata: { executionId: active!.id, source: 'user_chat', consumedAt: new Date().toISOString() },
    })
    const question = await createAgentQuestion(
      { agentId: worker!.id, executionId: active!.id },
      {
        questions: [{ id: 'q1', type: 'text', question: 'Which result should this task retain?' }],
      },
      { blocking: true }
    )
    expect(question.openedWaitWorkStreamIds).toEqual([first!.id])
    const [questionWait] = await db.select().from(workStreamWaits).where(eq(workStreamWaits.referenceId, question.id))
    expect(questionWait).toMatchObject({ workStreamId: first!.id, flowAttemptId: 1 })
    await setQuestionBlocking(question.id, false)
    await setQuestionBlocking(question.id, true)
    const reopenedWaits = await db.select().from(workStreamWaits).where(eq(workStreamWaits.referenceId, question.id))
    expect(reopenedWaits.filter((row) => row.closedAt === null)).toMatchObject([
      { workStreamId: first!.id, flowAttemptId: 1 },
    ])
    const execution = await agent.getActiveExecution()
    await execution!.stop()
    await deliverInboxMessagesToAgent(worker!.id)
    expect(await agent.getActiveExecution()).toBeFalsy()
    await resumeWorkStream(second!.id)
    expect((await agent.getActiveExecution())?.flowContext).toMatchObject({ workStreamId: second!.id, attemptId: 1 })
    const onSecond = await agent.getActiveExecution()
    const person = await createTestUser({ prefix: typeId })
    const answered = await answerAgentQuestion(question.id, 'Keep the first verified result.', person.id)
    expect(answered).not.toBeNull()
    await waitForQuestionAnswerDeliveryDrains()
    const [heldAnswer] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, question.id))
    expect(heldAnswer).toMatchObject({ answerDeliveryStatus: 'pending', answerDeliveryAttemptCount: 0 })
    expect((await agent.getActiveExecution())?.id).toBe(onSecond!.id)

    await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, second!.id))
    expect(await executionHeldByParkedStream(onSecond!.id, worker!.id)).toBe(true)
    expect(await executionHeldByParkedStream(directChat.id, worker!.id)).toBe(false)
    await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, second!.id))

    const cancelled = await (await WorkStream.mustFind(ambiguous!.id)).cancelWithSideEffects()
    expect(cancelled.stopResults).toMatchObject([{ agentId: worker!.id, stopped: false }])
    expect((await agent.getActiveExecution())?.id).toBe(onSecond!.id)

    const [retry] = await db
      .insert(recoveryEpisodes)
      .values({
        agentId: worker!.id,
        executionId: active!.id,
        workStreamId: first!.id,
        flowAttemptId: 1,
        operationKey: 'borrowed-startup-fixture',
        version: 2,
        state: initialRecoveryState('retain the first task'),
      })
      .returning()
    const [retryMail] = await db
      .insert(inbox)
      .values({
        senderType: 'system',
        recipientId: worker!.id,
        recipientType: 'agent',
        subject: 'Startup retry',
        content: 'Continue the first task.',
        metadata: {
          source: 'workflow-wait-resolution',
          recoveryId: retry!.id,
          retryVersion: retry!.version,
          workStreamId: first!.id,
          attemptId: 1,
        },
        idempotencyKey: `recovery-startup:${retry!.id}:${retry!.version}`,
      })
      .returning()
    await deliverInboxMessagesToAgent(worker!.id)
    expect((await agent.getActiveExecution())?.id).toBe(onSecond!.id)
    expect((await db.select().from(inbox).where(eq(inbox.id, retryMail!.id)))[0]?.deliveredAt).toBeNull()
    await onSecond!.stop()
    await reconcileQuestionAnswerDeliveriesOnce({ questionId: question.id, now: new Date(Date.now() + 60_000) })
    const [deliveredAnswer] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, question.id))
    const answerTurn = await agent.getActiveExecution()
    expect(deliveredAnswer).toMatchObject({
      answerDeliveryStatus: 'delivered',
      answerDeliveryExecutionId: answerTurn!.id,
    })
    expect(answerTurn?.flowContext).toEqual({
      workStreamId: first!.id,
      attemptId: 1,
      stepId: 'execute',
      borrowedLegacyAssignment: true,
    })
    await answerTurn!.stop()

    await deliverInboxMessagesToAgent(worker!.id)
    expect((await agent.getActiveExecution())?.flowContext).toEqual({
      workStreamId: first!.id,
      attemptId: 1,
      stepId: 'execute',
      borrowedLegacyAssignment: true,
      recoveryWakeInboxIds: [retryMail!.id],
    })
    expect((await db.select().from(inbox).where(eq(inbox.id, retryMail!.id)))[0]?.deliveredAt).toBeInstanceOf(Date)
    // A crash after acceptance but before the inbox timestamp must settle the
    // exact receipt, not open another turn or spend another retry.
    const acceptedRetry = await agent.getActiveExecution()
    await db.update(inbox).set({ deliveredAt: null }).where(eq(inbox.id, retryMail!.id))
    await deliverInboxMessagesToAgent(worker!.id)
    expect((await agent.getActiveExecution())?.id).toBe(acceptedRetry!.id)
    expect((await db.select().from(inbox).where(eq(inbox.id, retryMail!.id)))[0]?.deliveredAt).toBeInstanceOf(Date)

    expect((await db.select().from(workStreams).where(eq(workStreams.id, second!.id)))[0]).toMatchObject({
      ownerAgentId: owner!.id,
      agentIds: [worker!.id],
      description: 'Second deliverable',
    })
  } finally {
    await connection`ROLLBACK`.catch(() => undefined)
    connection.release()
    await client.end({ timeout: 1 })
    if (ids.length) await db.delete(workStreams).where(inArray(workStreams.id, ids))
    await db.delete(inbox).where(eq(inbox.recipientId, worker!.id))
    await db.delete(agents).where(eq(agents.squadId, squad!.id))
    await db.delete(squads).where(eq(squads.id, squad!.id))
    await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
    await cleanupTestRbac(typeId)
  }
})

test.each([
  [true, 'queued'],
  [false, 'queued'],
  [true, 'set-aside'],
  [false, 'set-aside'],
] as const)(
  'an accepted legacy turn is bound exactly or held without replay (unique: %s, status: %s)',
  async (unique, status) => {
    const typeId = `accepted-legacy-${crypto.randomUUID()}`
    const [squad] = await db.insert(squads).values({ name: typeId, purpose: 'Fixture' }).returning()
    await db
      .insert(agentTypes)
      .values({ id: typeId, name: 'Test worker', model: 'test:model', systemPrompt: 'Fixture' })
    const [worker] = await db
      .insert(agents)
      .values({ squadId: squad!.id, agentTypeId: typeId, status: 'idle' })
      .returning()
    const client = createPostgresConnection(getDirectConnectionString(), { max: 1, onnotice: () => {} })
    const connection = await client.reserve()
    try {
      const [stream] = await db
        .insert(workStreams)
        .values({
          squadId: squad!.id,
          title: 'Already accepted',
          assigneeAgentId: worker!.id,
          status: 'active',
          createdAt: cutoff,
          updatedAt: cutoff,
          lastAdmittedAt: cutoff,
        })
        .returning()
      await db.insert(workStreamContinuations).values({
        workStreamId: stream!.id,
        assigneeAgentId: worker!.id,
        generation: unique ? 1 : 2,
        cycleStartedAt: cutoff,
      })
      const metadata = {
        event: 'assigned',
        workStreamId: stream!.id,
        squadId: squad!.id,
        transitionAt: cutoff.toISOString(),
      }
      const subject = 'Historical assignment'
      const [receipt] = await db
        .insert(inbox)
        .values({
          recipientType: 'agent',
          recipientId: worker!.id,
          senderType: 'system',
          subject,
          content: 'Already accepted',
          metadata,
          createdAt: receiptAt,
          deliveredAt: receiptAt,
          idempotencyKey: legacyAssignmentReceiptKey({ recipientId: worker!.id, subject, metadata }),
        })
        .returning()
      await db.insert(workStreamArrivals).values({
        workStreamId: stream!.id,
        recipientAgentId: worker!.id,
        kind: 'assignment',
        origin: 'system',
        inboxMessageId: receipt!.id,
        wantsCapacity: false,
      })
      const [execution] = await db.insert(executions).values({ agentId: worker!.id, status }).returning()
      const [origin] = await db
        .insert(messages)
        .values({
          agentId: worker!.id,
          role: 'human',
          content: 'Already accepted',
          pending: true,
          metadata: { source: 'inbox', inboxMessageIds: [receipt!.id], executionId: execution!.id },
        })
        .returning()
      await connection`BEGIN`
      await backfillLegacyWorkStreamAssignments(connection)
      await connection`COMMIT`
      const [current] = await db.select().from(executions).where(eq(executions.id, execution!.id))
      if (unique) {
        expect(current).toMatchObject({
          status,
          flowContext: {
            workStreamId: stream!.id,
            attemptId: 1,
            stepId: 'execute',
            borrowedLegacyAssignment: true,
          },
        })
        await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, stream!.id))
        if (status === 'queued') expect(await executionHeldByParkedStream(execution!.id, worker!.id)).toBe(true)
      } else {
        expect(current).toMatchObject({ status: 'stopped', flowContext: null })
        const [held] = await db.select().from(workStreamWaits).where(eq(workStreamWaits.workStreamId, stream!.id))
        expect(held?.actor).toBe('owner')
        expect(held?.message).toContain(execution!.id)
        const [retained] = await db.select().from(messages).where(eq(messages.id, origin!.id))
        expect(retained).toMatchObject({ content: 'Already accepted', pending: false })
      }
      expect(await db.select().from(executions).where(eq(executions.agentId, worker!.id))).toHaveLength(1)
      expect(await db.select().from(workflowBindings).where(eq(workflowBindings.agentId, worker!.id))).toHaveLength(0)
    } finally {
      await connection`ROLLBACK`.catch(() => {})
      connection.release()
      await client.end({ timeout: 1 })
      await db.delete(inbox).where(eq(inbox.recipientId, worker!.id))
      await db.delete(squads).where(eq(squads.id, squad!.id))
      await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
    }
  }
)

beforeAll(ensureLegacyWorkStreamFixtureSchema)
