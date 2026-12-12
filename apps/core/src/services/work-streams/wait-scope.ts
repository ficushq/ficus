import { acquireAgentQueueLock } from '../execution/agent-admission'
import { listActiveSlotWaits } from '../slots/active-waits'
import { z } from 'zod'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { activeWorkflowAttempts, QUESTION_ANSWER_INBOX_SOURCE, type AgentQuestionAnswerRefusal } from '@ficus/shared'
import {
  db,
  inbox,
  agentQuestions,
  executions,
  workStreams,
  workStreamFlowRuns,
  workStreamWaits,
  workflowBindings,
  integrationOutputEvents,
  integrationOutputDeliveries,
  type DbTx,
  type WorkStreamExecutionContext,
} from '../../db'
import type { DbHandle, OpenWaitInput, WorkStreamWaitRow } from './waits'
import { completionDeliveryOwner } from '../integrations/outputs/routing-audience'
import { pullRequestRestingStreamIds } from './pull-request-rest'
import { scopedWakeAllowsState, scopedWakeContext } from './scoped-wake'
import {
  legacyAssignmentInboxScope,
  legacyAssignmentInboxStreamId,
  sameBorrowedAssignment,
} from '../workflows/legacy-assignment-receipt'

export async function resolveWaitAttempt(store: DbHandle, input: OpenWaitInput): Promise<number | null> {
  if (input.scope === 'stream') {
    if (input.flowAttemptId != null) throw new Error('A whole-stream wait cannot target a flow attempt')
    return null
  }
  // Dependencies and legacy review gates keep their whole-stream semantics.
  if (input.type === 'dependency' || input.type === 'review') {
    if (input.scope === 'attempt' || input.flowAttemptId != null)
      throw new Error('Use a flow human-approval step for scoped reviews; dependencies block the whole stream')
    return null
  }
  const [run] = await store
    .select()
    .from(workStreamFlowRuns)
    .where(eq(workStreamFlowRuns.workStreamId, input.workStreamId))
  const active = run?.activated ? activeWorkflowAttempts(run.state) : []
  const attempt =
    input.flowAttemptId != null
      ? active.find((entry) => entry.id === input.flowAttemptId)
      : active.find(
          (entry) => input.createdByAgentId && run!.attemptAgents[String(entry.id)] === input.createdByAgentId
        )
  if (attempt) {
    if (input.createdByAgentId && run!.attemptAgents[String(attempt.id)] !== input.createdByAgentId)
      throw new Error('An agent can only block its own active attempt; use stream scope for shared blockers')
    return attempt.id
  }
  // Completion-ready: nothing runs, and the delivery participant holds the stream. Its blocking
  // question holds the whole stream, so the agent sees it whichever attempt a later rework gives it.
  const delivery = run?.activated ? completionDeliveryOwner(run) : undefined
  if (
    delivery &&
    input.type === 'manual' &&
    input.structured?.request.kind === 'continue' &&
    input.createdBy === 'system' &&
    input.flowAttemptId === delivery.attemptId &&
    input.createdByAgentId === delivery.agentId
  )
    return delivery.attemptId
  if (
    delivery &&
    input.type === 'question' &&
    input.scope !== 'attempt' &&
    (input.flowAttemptId == null || input.flowAttemptId === delivery.attemptId) &&
    (input.createdByAgentId ? input.createdByAgentId === delivery.agentId : input.flowAttemptId != null)
  )
    return null
  if (
    input.scope === 'attempt' ||
    input.flowAttemptId != null ||
    (run?.activated && input.createdByAgentId && Object.values(run.attemptAgents).includes(input.createdByAgentId))
  )
    throw new Error('The wait must target a currently active flow attempt')
  return null
}

export async function waitsForAttempt(store: DbHandle, workStreamId: string, attemptId: number) {
  const waits = await store
    .select()
    .from(workStreamWaits)
    .where(and(eq(workStreamWaits.workStreamId, workStreamId), isNull(workStreamWaits.closedAt)))
  return waits.filter((wait) => wait.flowAttemptId == null || wait.flowAttemptId === attemptId)
}

/** Used by continuation checks; a sibling's wait does not block this agent. */
export async function waitsForAgent(store: DbHandle, workStreamId: string, agentId: string) {
  const [run] = await store.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, workStreamId))
  if (run?.activated) {
    const attempts = activeWorkflowAttempts(run.state).filter(
      (entry) => run.attemptAgents[String(entry.id)] === agentId
    )
    if (attempts.length === 0)
      return store
        .select()
        .from(workStreamWaits)
        .where(
          and(
            eq(workStreamWaits.workStreamId, workStreamId),
            isNull(workStreamWaits.closedAt),
            isNull(workStreamWaits.flowAttemptId)
          )
        )
    return (await Promise.all(attempts.map((attempt) => waitsForAttempt(store, workStreamId, attempt.id)))).flat()
  }
  return store
    .select()
    .from(workStreamWaits)
    .where(and(eq(workStreamWaits.workStreamId, workStreamId), isNull(workStreamWaits.closedAt)))
}

/** Only park/withhold admission when no branch can make progress. */
export async function admissionBlockingWaits(store: DbHandle, workStreamId: string): Promise<WorkStreamWaitRow[]> {
  const waits = await store
    .select()
    .from(workStreamWaits)
    .where(and(eq(workStreamWaits.workStreamId, workStreamId), isNull(workStreamWaits.closedAt)))
  if (waits.length === 0) return waits
  const global = waits.filter((wait) => wait.flowAttemptId == null)
  if (global.length > 0) return global
  const [run] = await store.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, workStreamId))
  if (!run?.activated) return waits
  const attempts = activeWorkflowAttempts(run.state)
  return attempts.some((attempt) => !waits.some((wait) => wait.flowAttemptId === attempt.id)) ? [] : waits
}

/** A response to an abandoned attempt remains in history and must not wake a reused session. */
export async function isCurrentWaitAttempt(store: DbHandle, workStreamId: string, attemptId: number, agentId?: string) {
  const [run] = await store.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, workStreamId))
  return (
    !!run?.activated &&
    activeWorkflowAttempts(run.state).some(
      (attempt) => attempt.id === attemptId && (!agentId || run.attemptAgents[String(attempt.id)] === agentId)
    )
  )
}

/**
 * Whether a question asked from this attempt, and its answer, still belong to the agent.
 *
 * Beyond a running attempt, that holds for the attempt the delivery participant delivers from. Once
 * the flow is completion-ready that attempt is completed, not running, but its agent still owns
 * the stream (merging, finishing), and asking a person about delivery is part of that. Treating it
 * as superseded dropped the accepted answer and made every retry fail the same way. A rework or a
 * new flow version replaces the attempt and ends this, like any superseded attempt.
 *
 * Finishing or canceling the stream ends it too. The flow run keeps its completion-ready state
 * after the stream is done, so the stream status, not the flow state, decides whether delivery is
 * still owed. Otherwise an answer to a finished stream stays current forever: delivery would wake
 * the agent for work that no longer exists, and the stall detector counts the unread answer as
 * executable demand.
 */
export async function isCurrentQuestionAttempt(
  store: DbHandle,
  workStreamId: string,
  attemptId: number,
  agentId?: string
) {
  if (await isCurrentWaitAttempt(store, workStreamId, attemptId, agentId)) return true
  const [stream] = await store
    .select({ status: workStreams.status })
    .from(workStreams)
    .where(eq(workStreams.id, workStreamId))
  if (!stream || stream.status === 'done' || stream.status === 'canceled') return false
  const [run] = await store.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, workStreamId))
  const delivery = run?.activated ? completionDeliveryOwner(run) : undefined
  return delivery?.attemptId === attemptId && (!agentId || delivery.agentId === agentId)
}

/** The last runnable branch must have been blocked for the full grace period. */
export function admissionBlockedSince(waits: WorkStreamWaitRow[]): number | null {
  if (waits.length === 0) return null
  const global = waits.filter((wait) => wait.flowAttemptId == null)
  if (global.length) return Math.min(...global.map((wait) => wait.openedAt.getTime()))
  const earliest = new Map<number, number>()
  for (const wait of waits)
    earliest.set(wait.flowAttemptId!, Math.min(earliest.get(wait.flowAttemptId!) ?? Infinity, wait.openedAt.getTime()))
  return Math.max(...earliest.values())
}

export async function notifyFlowWaitResolution(
  workStreamId: string,
  waits: WorkStreamWaitRow[],
  actorAgentId?: string | null
) {
  const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, workStreamId))
  if (!run?.activated) return false
  const { ensureFlowDispatch } = await import('../workflows/execution')
  await ensureFlowDispatch(workStreamId)
  const { InboxMessage } = await import('../../entities/InboxMessage')
  for (const wait of waits) {
    for (const attempt of activeWorkflowAttempts(run.state)) {
      if (wait.flowAttemptId != null && wait.flowAttemptId !== attempt.id) continue
      const agentId = run.attemptAgents[String(attempt.id)]
      if (!agentId || agentId === actorAgentId) continue
      await InboxMessage.sendOnce(
        {
          recipientType: 'agent',
          recipientId: agentId,
          senderType: 'system',
          subject: `Input resolved for ${attempt.stepId}`,
          content: `Work stream ${workStreamId}, step ${attempt.stepId} (attempt ${attempt.id})\nWait resolved: ${wait.message ?? 'Requested input'}\n\n${wait.resolutionNote ?? 'The blocker was cleared.'}`,
          deliveryMode: 'steer',
          metadata: { source: 'workflow-wait-resolution', workStreamId, attemptId: attempt.id },
        },
        `flow-wait:${wait.id}:${attempt.id}`
      )
    }
    // At completion-ready no attempt runs; the delivery participant still owns the stream. Without
    // this, a wait cleared on a stream parked while it rests on its pull request would leave it
    // waiting on someone after that someone acted: the notice is an arrival that asks for capacity.
    const delivery = completionDeliveryOwner(run)
    if (!delivery || delivery.agentId === actorAgentId) continue
    if (wait.flowAttemptId != null && wait.flowAttemptId !== delivery.attemptId) continue
    await InboxMessage.sendOnce(
      {
        recipientType: 'agent',
        recipientId: delivery.agentId,
        senderType: 'system',
        subject: 'Input resolved for delivery',
        content: `Work stream ${workStreamId}, delivery (step ${delivery.stepId}, attempt ${delivery.attemptId})\nWait resolved: ${wait.message ?? 'Requested input'}\n\n${wait.resolutionNote ?? 'The blocker was cleared.'}`,
        deliveryMode: 'steer',
        metadata: {
          source: 'workflow-wait-resolution',
          workStreamId,
          attemptId: delivery.attemptId,
          delivery: true,
          deliveryVersion: run.version,
        },
      },
      `flow-wait:${wait.id}:${delivery.attemptId}`
    )
  }
  return true
}

/**
 * Stored as the answer's delivery error when its attempt was replaced. Stored rows keep this exact
 * wording and answerDeliveryRefusal reads the refusal kind back from it, so do not reword it;
 * wait-scope.test.ts pins the literal text.
 */
export const FLOW_WAIT_SUPERSEDED_MESSAGE =
  'The flow attempt was superseded. The response is retained in history without waking an agent.'

export class FlowWaitSupersededError extends Error {
  constructor(message: string = FLOW_WAIT_SUPERSEDED_MESSAGE) {
    super(message)
  }
}

/**
 * Recorded as the answer's delivery error when its work stream had already finished or been
 * canceled, so the failure alert and the Action Center can say the answer went nowhere instead of
 * blaming a replaced attempt. Keyed by the stream status seen under the stream lock at refusal.
 * Stored rows keep this exact wording and answerDeliveryRefusal reads the refusal kind back from
 * it, so do not reword these; wait-scope.test.ts pins the literal text.
 */
export const FLOW_WAIT_STREAM_ENDED_MESSAGES = {
  done: 'The work stream had already finished. The response is retained in history without waking an agent.',
  canceled: 'The work stream had already been canceled. The response is retained in history without waking an agent.',
} as const

export type EndedWorkStreamStatus = keyof typeof FLOW_WAIT_STREAM_ENDED_MESSAGES

/** A superseded delivery whose cause is the stream ending, not a replaced attempt. */
export class FlowWaitStreamEndedError extends FlowWaitSupersededError {
  constructor(readonly streamStatus: EndedWorkStreamStatus) {
    super(FLOW_WAIT_STREAM_ENDED_MESSAGES[streamStatus])
  }
}

/**
 * Recorded as the answer's delivery error when the asking attempt was no longer running and nobody
 * was left to take the answer on: the asker is terminated or terminating, no live agent holds the
 * stream's work, and the squad has no live manager. Stored rows keep this exact wording and
 * answerDeliveryRefusal reads the refusal kind back from it, so do not reword it.
 */
export const ANSWER_NO_RECIPIENT_MESSAGE =
  'Nobody was left to receive the answer: the asking agent had stopped, and no live agent held the work. The response is retained in history.'

/** An answer refused because no live agent could receive it (ANSWER_NO_RECIPIENT_MESSAGE). */
export class AnswerNoRecipientError extends Error {
  constructor() {
    super(ANSWER_NO_RECIPIENT_MESSAGE)
  }
}

/** Why an answer refused as superseded went undelivered, read back from its recorded error. */
export function answerDeliveryRefusal(lastError: string | null | undefined): AgentQuestionAnswerRefusal | null {
  if (lastError === FLOW_WAIT_SUPERSEDED_MESSAGE) return 'attempt-replaced'
  if (lastError === ANSWER_NO_RECIPIENT_MESSAGE) return 'no-recipient'
  if (lastError === FLOW_WAIT_STREAM_ENDED_MESSAGES.done) return 'stream-done'
  if (lastError === FLOW_WAIT_STREAM_ENDED_MESSAGES.canceled) return 'stream-canceled'
  return null
}

/**
 * The error for an answer whose attempt is no longer current. The stream row is already locked by
 * lockFlowInboxDelivery, so the status read here is the one that made the attempt stale.
 */
async function supersededAnswerError(store: DbHandle, workStreamId: string): Promise<FlowWaitSupersededError> {
  const [stream] = await store
    .select({ status: workStreams.status })
    .from(workStreams)
    .where(eq(workStreams.id, workStreamId))
  return stream?.status === 'done' || stream?.status === 'canceled'
    ? new FlowWaitStreamEndedError(stream.status)
    : new FlowWaitSupersededError()
}

export async function flowInboxTargets(store: DbHandle, messageIds: string[]) {
  messageIds = messageIds.filter((id) => z.uuid().safeParse(id).success)
  if (!messageIds.length) return []
  const rows = await store
    .select({ id: inbox.id, metadata: inbox.metadata })
    .from(inbox)
    .where(inArray(inbox.id, messageIds))
  const targets: Array<{
    workStreamId: string
    attemptId: number
    assignment: boolean
    readmission?: boolean
    /** An answer to a question asked from this attempt (see isCurrentQuestionAttempt). */
    answer?: boolean
    /** Addressed to the delivery participant at completion-ready (see isCurrentQuestionAttempt). */
    delivery?: boolean
    automatic?: { receiptId: string; deliveryVersion?: number; stepId?: string; recovery?: true; control?: true }
  }> = []
  for (const row of rows) {
    const metadata = row.metadata as {
      source?: string
      event?: string
      workStreamId?: string
      attemptId?: number
      stepId?: string
      questionId?: string
      recoveryId?: string
      workStreamReadmission?: boolean
      delivery?: boolean
      deliveryVersion?: number
    } | null
    if (
      (metadata?.source === 'workflow' ||
        metadata?.source === 'workflow-wait-resolution' ||
        metadata?.source === 'work-stream-continuation' ||
        metadata?.source === 'work-stream-stack') &&
      metadata.workStreamId &&
      metadata.attemptId
    )
      targets.push({
        workStreamId: metadata.workStreamId,
        attemptId: metadata.attemptId,
        assignment:
          metadata.source === 'workflow' ||
          metadata.source === 'work-stream-continuation' ||
          Boolean(metadata.recoveryId),
        ...(metadata.workStreamReadmission ? { readmission: true } : {}),
        ...(metadata.source === 'workflow' ||
        metadata.source === 'work-stream-continuation' ||
        metadata.source === 'work-stream-stack' ||
        metadata.source === 'workflow-wait-resolution'
          ? {
              automatic: {
                receiptId: row.id,
                deliveryVersion: metadata.deliveryVersion,
                ...(metadata.source === 'work-stream-stack' ? { stepId: metadata.stepId ?? '' } : {}),
                ...(metadata.source === 'workflow-wait-resolution'
                  ? metadata.recoveryId
                    ? { recovery: true as const }
                    : { control: true as const }
                  : metadata.source === 'work-stream-stack' &&
                      metadata.event === 'dependency_merged' &&
                      typeof metadata.deliveryVersion === 'number'
                    ? { control: true as const }
                    : {}),
              },
            }
          : {}),
        // A resolution sent to the delivery participant at completion-ready, whose attempt is completed.
        ...(metadata.source === 'workflow-wait-resolution' && metadata.delivery ? { delivery: true } : {}),
      })
    if (metadata?.source === 'agent-question-answer' && metadata.questionId) {
      // The attempt recorded on the question when it was asked; older rows fall back to the asking
      // execution's flow context, which a later inline handoff may have rebound.
      const [origin] = await store
        .select({
          workStreamId: agentQuestions.flowWorkStreamId,
          attemptId: agentQuestions.flowAttemptId,
          flowContext: executions.flowContext,
        })
        .from(agentQuestions)
        .leftJoin(executions, eq(executions.id, agentQuestions.executionId))
        .where(eq(agentQuestions.id, metadata.questionId))
      if (origin?.workStreamId && origin.attemptId != null)
        targets.push({
          workStreamId: origin.workStreamId,
          attemptId: origin.attemptId,
          assignment: false,
          answer: true,
        })
      else if (origin?.flowContext) targets.push({ ...origin.flowContext, assignment: false, answer: true })
      else {
        const waits = await store
          .select()
          .from(workStreamWaits)
          .where(and(eq(workStreamWaits.type, 'question'), eq(workStreamWaits.referenceId, metadata.questionId)))
        for (const wait of waits)
          if (wait.flowAttemptId != null)
            targets.push({
              workStreamId: wait.workStreamId,
              attemptId: wait.flowAttemptId,
              assignment: false,
              answer: true,
            })
      }
    }
  }
  return targets
}

export class BorrowedInboxDeliveryDeferredError extends Error {
  constructor() {
    super('The borrowed workflow assignment is not runnable yet')
    this.name = 'BorrowedInboxDeliveryDeferredError'
  }
}

async function borrowedAnswerScope(
  store: DbHandle,
  inboxRow: Pick<
    typeof inbox.$inferSelect,
    'idempotencyKey' | 'recipientId' | 'recipientType' | 'senderId' | 'senderType' | 'metadata'
  >,
  agentId: string
) {
  if (inboxRow.metadata?.source !== QUESTION_ANSWER_INBOX_SOURCE) return null
  const questionId = inboxRow.metadata.questionId
  if (!z.uuid().safeParse(questionId).success || typeof questionId !== 'string') return null
  const [answer] = await store
    .select({
      id: agentQuestions.id,
      agentId: agentQuestions.agentId,
      userId: agentQuestions.answeredByUserId,
      status: agentQuestions.status,
      workStreamId: agentQuestions.flowWorkStreamId,
      attemptId: agentQuestions.flowAttemptId,
      origin: executions.flowContext,
      executionAgentId: executions.agentId,
    })
    .from(agentQuestions)
    .innerJoin(executions, eq(executions.id, agentQuestions.executionId))
    .where(eq(agentQuestions.id, questionId))
  if (!answer?.origin?.borrowedLegacyAssignment) return null
  if (
    answer.status !== 'answered' ||
    answer.agentId !== agentId ||
    answer.executionAgentId !== agentId ||
    answer.origin.workStreamId !== answer.workStreamId ||
    answer.origin.attemptId !== answer.attemptId ||
    inboxRow.recipientId !== agentId ||
    inboxRow.recipientType !== 'agent' ||
    inboxRow.senderType !== 'user' ||
    inboxRow.senderId !== answer.userId ||
    inboxRow.idempotencyKey !== `agent-question-answer:v1:${answer.id}`
  )
    throw new FlowWaitSupersededError()
  const { currentRoutingFor } = await import('../workflows/current-routing-store')
  const { workStreamTargetForExecution } = await import('../workflows/current-routing')
  const target = workStreamTargetForExecution(
    await currentRoutingFor(answer.origin.workStreamId, store),
    answer.origin.workStreamId,
    agentId,
    answer.origin
  )
  if (!target) throw await supersededAnswerError(store, answer.origin.workStreamId)
  if (target.state !== 'actionable') throw new BorrowedInboxDeliveryDeferredError()
  const { recoveryWakeInboxIds: _recovery, ...context } = answer.origin
  return context
}

/** Compare obligation identity only. When joining the same turn, acceptance also preserves the stronger gate. */
export function sameScopedInboxTurn(left: WorkStreamExecutionContext | null, right: WorkStreamExecutionContext | null) {
  return !!(
    left &&
    right &&
    left.workStreamId === right.workStreamId &&
    left.attemptId === right.attemptId &&
    left.stepId === right.stepId &&
    left.deliveryVersion === right.deliveryVersion &&
    (left.recoveryWakeInboxIds?.length ?? 0) === (right.recoveryWakeInboxIds?.length ?? 0) &&
    (left.recoveryWakeInboxIds?.every((id, index) => id === right.recoveryWakeInboxIds?.[index]) ?? true) &&
    !!left.borrowedLegacyAssignment === !!right.borrowedLegacyAssignment
  )
}

/** Must run in the acceptance transaction, before stream/agent queue locks. */
export async function lockFlowInboxDelivery(
  store: DbTx,
  agentId: string,
  messageIds: string[] = [],
  /** The delivery opens or joins a person's turn (Agent `personChat`). */
  personChat = false
) {
  const validIds = messageIds.filter((id) => z.uuid().safeParse(id).success)
  const inboxRows = validIds.length
    ? await store
        .select({
          id: inbox.id,
          metadata: inbox.metadata,
          recipientId: inbox.recipientId,
          recipientType: inbox.recipientType,
          senderType: inbox.senderType,
          senderId: inbox.senderId,
          idempotencyKey: inbox.idempotencyKey,
        })
        .from(inbox)
        .where(inArray(inbox.id, validIds))
    : []
  const integrationMessages = inboxRows.filter((row) =>
    ['integration-output', 'integration-notification'].includes(String(row.metadata?.source))
  )
  // Serialize revocation with final acceptance BEFORE stream/agent queue locks. Human trust
  // mutations use this same order; taking it after a stream lock would permit a deadlock.
  if (integrationMessages.length) {
    const eventIds = integrationMessages.flatMap((row) =>
      typeof row.metadata?.integrationEventId === 'string' &&
      z.uuid().safeParse(row.metadata.integrationEventId).success
        ? [row.metadata.integrationEventId]
        : []
    )
    const deliveryIds = integrationMessages.flatMap((row) =>
      row.metadata?.source === 'integration-output' &&
      typeof row.metadata.integrationDeliveryId === 'string' &&
      z.uuid().safeParse(row.metadata.integrationDeliveryId).success
        ? [row.metadata.integrationDeliveryId]
        : []
    )
    const { readOutputEvent } = await import('../integrations/github/feedback-pass-read')
    const events: NonNullable<Awaited<ReturnType<typeof readOutputEvent>>>[] = []
    for (const id of new Set(eventIds)) {
      const event = await readOutputEvent(store, id)
      if (event) events.push(event)
    }
    const deliveries = deliveryIds.length
      ? await store
          .select({ id: integrationOutputDeliveries.id, integration: integrationOutputEvents.integration })
          .from(integrationOutputDeliveries)
          .innerJoin(integrationOutputEvents, eq(integrationOutputEvents.id, integrationOutputDeliveries.eventId))
          .where(inArray(integrationOutputDeliveries.id, deliveryIds))
      : []
    // Derive the provider from server rows, not an inbox/payload integration hint. For flow
    // mail the delivery association wins; unknown/legacy provenance is conservatively locked.
    if (
      integrationMessages.some((row) => {
        const integration =
          row.metadata?.source === 'integration-output'
            ? deliveries.find((delivery) => delivery.id === row.metadata?.integrationDeliveryId)?.integration
            : events.find((event) => event.id === row.metadata?.integrationEventId)?.integration
        return !integration || integration === 'github'
      })
    ) {
      const { lockGitHubTrustAuthority } = await import('../integrations/github/trust-authority-lock')
      await lockGitHubTrustAuthority(store)
      const { lockGitHubOutputAuthority } = await import('../integrations/github/feedback-routing')
      for (const event of events
        .filter((event) => event.integration === 'github')
        .sort((a, b) => a.id.localeCompare(b.id)))
        await lockGitHubOutputAuthority(store, event)
    }
  }
  const targets = await flowInboxTargets(store, messageIds)
  // The stream the recipient is bound to by its flow, for the delivery rule below.
  const [binding] = validIds.length
    ? await store
        .select({ workStreamId: workflowBindings.workStreamId })
        .from(workflowBindings)
        .where(eq(workflowBindings.agentId, agentId))
    : []
  const personalScopes = personChat
    ? (
        await store
          .select({ flowContext: executions.flowContext, startedByPersonChat: executions.startedByPersonChat })
          .from(executions)
          .where(
            and(
              eq(executions.agentId, agentId),
              inArray(executions.status, ['queued', 'waiting-maintenance', 'set-aside'])
            )
          )
      ).flatMap((row) => scopedWakeContext(row)?.workStreamId ?? [])
    : []
  const ids = [
    ...new Set([
      ...targets.map((target) => target.workStreamId),
      ...personalScopes,
      ...inboxRows.flatMap((row) => legacyAssignmentInboxStreamId(row) ?? []),
      ...integrationMessages
        .map((row) => String(row.metadata?.workStreamId))
        .filter((id) => z.uuid().safeParse(id).success),
      ...(binding ? [binding.workStreamId] : []),
    ]),
  ].sort()
  for (const id of ids)
    await store.select({ id: workStreams.id }).from(workStreams).where(eq(workStreams.id, id)).for('update')

  const legacy = await Promise.all(inboxRows.map((row) => legacyAssignmentInboxScope(store, row, agentId)))
  const borrowed = legacy.flatMap((item) => (item.kind === 'borrowed' ? [item.context] : []))
  for (const row of inboxRows) {
    const scope = await borrowedAnswerScope(store, row, agentId)
    if (scope) borrowed.push(scope)
  }
  if (
    legacy.some((item) => item.kind === 'held') ||
    (borrowed.length &&
      (borrowed.length !== validIds.length || borrowed.some((item) => !sameBorrowedAssignment(borrowed[0]!, item))))
  )
    throw new FlowWaitSupersededError('The imported assignment is held or cannot be combined with another inbox scope.')
  // The single delivery rule, before any per-source check: mail for an agent bound to a parked started
  // flow is not accepted yet. It stays pending, is never superseded, and reaches the agent in the
  // admission batch. A person chatting directly carries no inbox rows, so chat is not affected. Nor
  // is a delivery made only of the person's Assistant's own mail and sent as the person's turn: that
  // is the person, through it. Sent any other way (the stream parked between the look and this
  // lock) it is refused like the rest, stays pending, and the next pass sends it as a person's turn.
  if (binding && !borrowed.length) {
    const { isOwnersAssistantMail, parkedFlowStreamForAgent, WorkStreamParkedDeliveryError } =
      await import('./parked-crew')
    const senders = await store
      .select({
        senderType: inbox.senderType,
        senderId: inbox.senderId,
        idempotencyKey: inbox.idempotencyKey,
        metadata: inbox.metadata,
      })
      .from(inbox)
      .where(inArray(inbox.id, validIds))
    if (!personChat || senders.length !== validIds.length || !senders.every(isOwnersAssistantMail)) {
      const parked = await parkedFlowStreamForAgent(agentId, store)
      if (parked) throw new WorkStreamParkedDeliveryError(parked)
    }
  }
  if (integrationMessages.length) {
    const { isCurrentIntegrationDelivery, isCurrentIntegrationNotification } =
      await import('../integrations/outputs/runtime')
    for (const row of integrationMessages) {
      if (row.metadata?.source === 'integration-notification') {
        if (!(await isCurrentIntegrationNotification(store, agentId, row.id))) throw new FlowWaitSupersededError()
        continue
      }
      const deliveryId = String(row.metadata?.integrationDeliveryId)
      if (
        !z.uuid().safeParse(deliveryId).success ||
        !(await isCurrentIntegrationDelivery(store, deliveryId, agentId, row.id))
      )
        throw new FlowWaitSupersededError()
    }
  }
  for (const message of inboxRows) {
    if (
      message.metadata?.source === 'recovery-retry' ||
      message.metadata?.source === 'recovery-decision' ||
      (message.metadata?.source === 'workflow-wait-resolution' && message.metadata?.recoveryId)
    ) {
      const { recoveryContinuationIsCurrent } = await import('../recovery/store')
      if (!(await recoveryContinuationIsCurrent(store, message.id, agentId))) throw new FlowWaitSupersededError()
    }
  }
  let scoped: WorkStreamExecutionContext | undefined
  const exactInbox = inboxRows.filter(
    (row) =>
      row.metadata?.source === 'work-stream-stack' ||
      (row.metadata?.source === 'work-stream-continuation' && row.metadata.attemptId != null)
  )
  if (
    exactInbox.length &&
    (exactInbox.length !== validIds.length ||
      exactInbox.length !== targets.length ||
      exactInbox.some(
        (row) => row.senderType !== 'system' || row.recipientType !== 'agent' || row.recipientId !== agentId
      ))
  )
    throw new FlowWaitSupersededError('A scoped receipt cannot be combined with unrelated inbox mail.')
  for (const target of targets) {
    if (target.automatic) {
      const { receiptId, deliveryVersion, stepId, recovery, control } = target.automatic
      const receipt = inboxRows.find((row) => row.id === receiptId)
      if (
        personChat ||
        receipt?.senderType !== 'system' ||
        receipt.recipientType !== 'agent' ||
        receipt.recipientId !== agentId
      )
        throw new FlowWaitSupersededError()
      const { currentRoutingFor } = await import('../workflows/current-routing-store')
      const routing = await currentRoutingFor(target.workStreamId, store)
      if (control && target.delivery && deliveryVersion === undefined) throw new FlowWaitSupersededError()
      const current =
        deliveryVersion !== undefined
          ? routing?.delivery?.attemptId === target.attemptId && routing.delivery.version === deliveryVersion
            ? routing.delivery
            : undefined
          : routing?.attempts.find((attempt) => attempt.attemptId === target.attemptId)
      if (current?.agentId !== agentId || (stepId !== undefined && current.stepId !== stepId))
        throw new FlowWaitSupersededError()
      if (!scopedWakeAllowsState(current.state, control)) {
        if (current.state === 'waiting' && target.assignment) throw new Error('The flow attempt is waiting for input')
        throw new FlowWaitSupersededError()
      }
      const context: WorkStreamExecutionContext = {
        workStreamId: target.workStreamId,
        attemptId: target.attemptId,
        stepId: current.stepId,
        ...(control ? { scopedControlWake: true } : { scopedAutomaticWake: true }),
        ...('version' in current ? { deliveryVersion: current.version } : {}),
        ...(recovery ? { recoveryWakeInboxIds: [receiptId] } : {}),
      }
      if (scoped && !sameScopedInboxTurn(scoped, context))
        throw new FlowWaitSupersededError('The inbox receipts target different workflow obligations.')
      // A supplemental control notice must not loosen an assignment gate.
      if (!scoped || !control) scoped = context
      continue
    }
    const current = target.answer || target.delivery ? isCurrentQuestionAttempt : isCurrentWaitAttempt
    if (!(await current(store, target.workStreamId, target.attemptId, agentId)))
      throw target.answer ? await supersededAnswerError(store, target.workStreamId) : new FlowWaitSupersededError()
    if (target.assignment && (await waitsForAttempt(store, target.workStreamId, target.attemptId)).length)
      throw new Error('The flow attempt is waiting for input')
    if (target.readmission) {
      const [stream] = await store.select().from(workStreams).where(eq(workStreams.id, target.workStreamId))
      const [run] = await store
        .select()
        .from(workStreamFlowRuns)
        .where(eq(workStreamFlowRuns.workStreamId, target.workStreamId))
      if (stream?.status !== 'active' || stream.pause || run?.state.status !== 'running')
        throw new FlowWaitSupersededError()
    }
  }
  if (
    borrowed.length ||
    targets.some((target) => target.readmission || (target.automatic && !target.automatic.control))
  ) {
    // Same lock as slot claim/subscribe, after stream locks and before acceptance.
    // Selection alone cannot fence a slot queued while delivery was in flight.
    await acquireAgentQueueLock(store, agentId)
    if ((await listActiveSlotWaits(store, [agentId])).length) {
      if (borrowed.length) throw new BorrowedInboxDeliveryDeferredError()
      throw new Error('The flow attempt is waiting for a slot')
    }
  }
  return borrowed[0] ?? scoped ?? null
}

/** No new locks or provider I/O. Call again AFTER queue waits and before any acceptance writes. */
export async function assertCurrentIntegrationInbox(store: DbTx, agentId: string, messageIds: string[] = []) {
  const ids = messageIds.filter((id) => z.uuid().safeParse(id).success)
  if (!ids.length) return
  const rows = await store.select({ id: inbox.id, metadata: inbox.metadata }).from(inbox).where(inArray(inbox.id, ids))
  const { isCurrentIntegrationDelivery, isCurrentIntegrationNotification } =
    await import('../integrations/outputs/runtime')
  for (const row of rows) {
    if (
      row.metadata?.source === 'integration-notification' &&
      !(await isCurrentIntegrationNotification(store, agentId, row.id))
    )
      throw new FlowWaitSupersededError()
    if (row.metadata?.source === 'integration-output') {
      const id = row.metadata.integrationDeliveryId
      if (
        typeof id !== 'string' ||
        !z.uuid().safeParse(id).success ||
        !(await isCurrentIntegrationDelivery(store, id, agentId, row.id))
      )
        throw new FlowWaitSupersededError()
    }
  }
}

/** One wait read and, only for scoped waits, one flow read per scheduler batch. */
async function loadWaitScopes(store: DbHandle, ids: string[]) {
  const byStream = new Map<string, WorkStreamWaitRow[]>()
  if (!ids.length) return { byStream, runs: new Map<string, typeof workStreamFlowRuns.$inferSelect>() }
  const waits = await store
    .select()
    .from(workStreamWaits)
    .where(and(inArray(workStreamWaits.workStreamId, ids), isNull(workStreamWaits.closedAt)))
  for (const wait of waits) byStream.set(wait.workStreamId, [...(byStream.get(wait.workStreamId) ?? []), wait])
  const scopedIds = [...new Set(waits.filter((wait) => wait.flowAttemptId != null).map((wait) => wait.workStreamId))]
  const runs = scopedIds.length
    ? await store.select().from(workStreamFlowRuns).where(inArray(workStreamFlowRuns.workStreamId, scopedIds))
    : []
  return { byStream, runs: new Map(runs.map((run) => [run.workStreamId, run])) }
}

export async function waitingAssigneeStreamIds(
  store: DbHandle,
  streams: Array<{ id: string; assigneeAgentId: string | null }>
) {
  const { byStream, runs } = await loadWaitScopes(
    store,
    streams.map((stream) => stream.id)
  )
  return new Set(
    streams
      .filter((stream) => {
        const waits = byStream.get(stream.id) ?? []
        const run = runs.get(stream.id)
        if (!run?.activated) return waits.length > 0
        const own = new Set(
          activeWorkflowAttempts(run.state)
            .filter((attempt) => run.attemptAgents[String(attempt.id)] === stream.assigneeAgentId)
            .map((attempt) => attempt.id)
        )
        return waits.some((wait) => wait.flowAttemptId == null || own.has(wait.flowAttemptId))
      })
      .map((stream) => stream.id)
  )
}

/**
 * The given streams with nothing an agent could do now, so that admission's rule (a) does not apply:
 * a wait holds every branch, or the flow rests on its pull request ({@link pullRequestRestingStreamIds}).
 * Rule (b), an arrival asking for capacity, can still admit them.
 */
export async function admissionBlockedStreamIds(store: DbHandle, ids: string[]) {
  const [{ byStream, runs }, resting] = await Promise.all([
    loadWaitScopes(store, ids),
    pullRequestRestingStreamIds(store, ids),
  ])
  return new Set(
    ids.filter((id) => {
      if (resting.has(id)) return true
      const waits = byStream.get(id) ?? []
      if (!waits.length) return false
      if (waits.some((wait) => wait.flowAttemptId == null)) return true
      const run = runs.get(id)
      return (
        !run?.activated ||
        activeWorkflowAttempts(run.state).every((attempt) => waits.some((wait) => wait.flowAttemptId === attempt.id))
      )
    })
  )
}

/** Question mutations must take the same flow-before-agent order as inbox acceptance and pause. */
export async function lockAgentFlowStream(store: DbHandle, agentId: string, executionStreamId?: string | null) {
  const [binding] = await store
    .select({ workStreamId: workflowBindings.workStreamId })
    .from(workflowBindings)
    .where(eq(workflowBindings.agentId, agentId))
  const ids = [...new Set([binding?.workStreamId, executionStreamId].filter((id): id is string => !!id))].sort()
  for (const id of ids)
    await store.select({ id: workStreams.id }).from(workStreams).where(eq(workStreams.id, id)).for('update')
}
