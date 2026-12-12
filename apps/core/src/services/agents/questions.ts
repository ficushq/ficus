import { answerDeliveryRefusal, isCurrentQuestionAttempt, lockAgentFlowStream } from '../work-streams/wait-scope'
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import {
  assertHumanAnswerableQuestions,
  isAddressableAgentStatus,
  isLiveAgentStatus,
  type AgentQuestion,
  type AgentQuestionStatus,
  type QuestionData,
} from '@ficus/shared'
import { canonicalJson } from '@ficus/shared/node'
import { db, agentQuestions, AmbiguousPrefixError, uuidPrefixCondition } from '../../db'
import {
  agentQuestionRecipients,
  agentQuestionWorkStreamOrigins,
  agents,
  chatSendReceipts,
  executions,
  inbox,
  messages,
  workStreams,
  workStreamFlowRuns,
  workStreamWaits,
} from '../../db/schema'
import { createLogger } from '../../lib/infra/logger'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { closeOpenWaits, openWait } from '../work-streams/waits'
import { resetContinuationCycle } from '../work-streams/continuation-state'
import { isUuid, listTrustedWorkStreamOriginsForExecution } from '../work-streams/execution-provenance'
import { listSquadScopeNotifyUserIds } from '../attention/resolver'
import { getUserIdsWithPermission } from '../rbac/permissions'
import { filterUserIdsWithPermission } from '../rbac/permitted-users'
import { listEnabledUserIds } from '../users/enabled'
import {
  drainQuestionAnswerDeliverySoon,
  reconcileAcceptedQuestionAnswerFailuresOnce,
} from './question-answer-delivery'
import { ensureQuestionDeliveryFailureAlert } from './question-delivery-failure-alert'
import { currentRoutingFor } from '../workflows/current-routing-store'
import { workStreamTargetForExecution } from '../workflows/current-routing'

const log = createLogger('agent-questions')

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

type ExpectedAgentScope = { ownerUserId: string | null; squadId: string | null }

type ChangedWorkStream = {
  id: string
  squadId: string
  status: 'active' | 'queued' | 'done' | 'canceled'
  assigneeAgentId: string | null
  agentIds: string[]
}

async function lockWorkStreams(tx: DbTransaction, workStreamIds: Iterable<string>): Promise<ChangedWorkStream[]> {
  const ids = [...new Set(workStreamIds)].sort()
  if (ids.length === 0) return []
  const rows = await tx
    .select({
      id: workStreams.id,
      squadId: workStreams.squadId,
      status: workStreams.status,
      assigneeAgentId: workStreams.assigneeAgentId,
      agentIds: workStreams.agentIds,
    })
    .from(workStreams)
    .where(inArray(workStreams.id, ids))
    .orderBy(asc(workStreams.id))
    .for('update')
  return rows.map((row) => ({ ...row, agentIds: row.agentIds ?? [] }))
}

async function lockExpectedAgent(
  tx: DbTransaction,
  agentId: string,
  expected: ExpectedAgentScope | undefined,
  lifecycle: 'live' | 'addressable' | 'any' = 'live',
  executionStreamId?: string | null
): Promise<boolean> {
  await lockAgentFlowStream(tx, agentId, executionStreamId)
  const [target] = await tx
    .select({
      ownerUserId: agents.ownerUserId,
      squadId: agents.squadId,
      status: agents.status,
      pendingDormancyAt: agents.pendingDormancyAt,
    })
    .from(agents)
    .where(eq(agents.id, agentId))
    .for('update')
  if (!target) return false
  const lifecycleAllowed =
    lifecycle === 'any' ||
    (!target.pendingDormancyAt &&
      (lifecycle === 'addressable' ? isAddressableAgentStatus(target.status) : isLiveAgentStatus(target.status)))
  return Boolean(
    lifecycleAllowed &&
    (!expected || (target.ownerUserId === expected.ownerUserId && target.squadId === expected.squadId))
  )
}

async function resetChangedContinuations(tx: DbTransaction, rows: ChangedWorkStream[]): Promise<void> {
  if (rows.length === 0) return
  const activeFlows = new Set(
    (
      await tx
        .select({ id: workStreamFlowRuns.workStreamId })
        .from(workStreamFlowRuns)
        .where(
          and(
            inArray(
              workStreamFlowRuns.workStreamId,
              rows.map(({ id }) => id)
            ),
            eq(workStreamFlowRuns.activated, true)
          )
        )
    ).map(({ id }) => id)
  )
  for (const row of rows) {
    if (!activeFlows.has(row.id) && row.assigneeAgentId && (row.status === 'active' || row.status === 'queued')) {
      await resetContinuationCycle(tx, row.id, row.assigneeAgentId)
    }
  }
}

function emitChangedWorkStreams(rows: Iterable<ChangedWorkStream>): void {
  const byId = new Map([...rows].map((row) => [row.id, row]))
  for (const row of byId.values()) {
    eventEmitter.emit('workStream.updated', { workStreamId: row.id, squadId: row.squadId })
  }
}

async function promoteChangedWorkStreams(rows: Iterable<ChangedWorkStream>, context: string): Promise<void> {
  const changed = [...rows]
  const squadIds = new Set(changed.map((row) => row.squadId))
  if (squadIds.size === 0) return
  try {
    const { ensureFlowDispatch } = await import('../workflows/execution')
    for (const row of changed) await ensureFlowDispatch(row.id)
    const { promoteEligibleQueuedStreams } = await import('../work-streams/admission')
    for (const squadId of squadIds) await promoteEligibleQueuedStreams(squadId)
  } catch (error) {
    log.warn(`${context} promotion failed (reconciler will converge):`, error)
  }
}

/** The trusted, persisted origin streams a blocking question may wait on. */
async function listWaitableOriginStreamIds(
  tx: DbTransaction,
  question: Pick<Row, 'id' | 'agentId' | 'flowWorkStreamId'>
): Promise<string[]> {
  const rows = await tx
    .select({ id: workStreams.id })
    .from(agentQuestionWorkStreamOrigins)
    .innerJoin(workStreams, eq(agentQuestionWorkStreamOrigins.workStreamId, workStreams.id))
    .where(
      and(
        eq(agentQuestionWorkStreamOrigins.questionId, question.id),
        inArray(workStreams.status, ['active', 'queued']),
        question.flowWorkStreamId
          ? eq(workStreams.id, question.flowWorkStreamId)
          : or(
              eq(workStreams.assigneeAgentId, question.agentId),
              sql`${question.agentId} = ANY(${workStreams.agentIds})`
            )
      )
    )
  return rows.map((row) => row.id)
}

type Row = typeof agentQuestions.$inferSelect

function toJson(row: Row): AgentQuestion {
  const refusal = row.answerDeliveryStatus === 'failed' ? answerDeliveryRefusal(row.answerDeliveryLastError) : null
  const safe = {
    questionData: row.questionData,
    answer: row.answer,
    answerSource: row.answerSource,
    dismissalReason: row.dismissalReason,
    answerDeliveryLastError: row.answerDeliveryLastError,
  }
  return {
    id: row.id,
    agentId: row.agentId,
    squadId: row.squadId,
    ownerUserId: row.ownerUserId,
    executionId: row.executionId,
    audienceResolution: row.audienceResolution,
    questionData: safe.questionData as QuestionData,
    status: row.status as AgentQuestion['status'],
    answer: safe.answer,
    answeredByUserId: row.answeredByUserId,
    answerRelayedByAgentId: row.answerRelayedByAgentId ?? null,
    answerSource: safe.answerSource ?? null,
    createdAt: row.createdAt.toISOString(),
    answeredAt: row.answeredAt ? row.answeredAt.toISOString() : null,
    dismissedAt: row.dismissedAt?.toISOString() ?? null,
    dismissalReason: safe.dismissalReason,
    dismissedByUserId: row.dismissedByUserId ?? null,
    dismissedByAgentId: row.dismissedByAgentId ?? null,
    ...(row.answerDeliveryStatus
      ? {
          answerDelivery: {
            status: row.answerDeliveryStatus,
            generation: row.answerDeliveryGeneration,
            attemptCount: row.answerDeliveryAttemptCount,
            nextAttemptAt: row.answerDeliveryNextAttemptAt?.toISOString() ?? null,
            lastError: safe.answerDeliveryLastError,
            deliveredAt: row.answerDeliveredAt?.toISOString() ?? null,
            // An answer to an ended stream fails the same way on every retry, so none is offered. One
            // refused because its attempt was replaced is now passed on to the current work instead,
            // so retrying those older refusals delivers them.
            canRetry: row.answerDeliveryStatus === 'failed' && (!refusal || refusal === 'attempt-replaced'),
            refusal,
            forwarded: row.answerDeliveryStatus === 'delivered' ? (row.answerDeliveryForward ?? null) : null,
          },
        }
      : {}),
    flowAttempt:
      row.flowWorkStreamId && row.flowAttemptId != null
        ? { workStreamId: row.flowWorkStreamId, attemptId: row.flowAttemptId }
        : null,
  }
}

/**
 * Record an async question from an agent. The agent does NOT halt — it keeps working. squadId and
 * ownerUserId are denormalized from the agent for per-user Action Center scoping.
 *
 * `blocking: true` additionally opens a `question` wait (referencing the
 * question) only on trusted, non-terminal origin work streams in the SAME
 * transaction as the question insert. The default is non-blocking.
 */
export type AgentQuestionCreationResult = AgentQuestion & {
  openedWaitWorkStreamIds: string[]
  /**
   * Set when no new question was created: `tool-call` when the same tool call (same idempotency
   * key) already created this question, `identical-open-question` when the same execution already
   * has this exact question open. `openedWaitWorkStreamIds` then lists the question's open waits.
   */
  reused?: 'tool-call' | 'identical-open-question'
}

export interface AgentQuestionOrigin {
  agentId: string
  executionId: string
}

type CreationTransactionResult = {
  row: Row
  openedWaitWorkStreamIds: string[]
  changedWorkStreams: ChangedWorkStream[]
  reused?: AgentQuestionCreationResult['reused']
  /** The reused open question must also block, as the repeated ask requested. */
  convertToBlocking?: boolean
}

function consumedAt(metadata: Record<string, unknown> | null): Date | null {
  if (typeof metadata?.consumedAt !== 'string') return null
  const parsed = new Date(metadata.consumedAt)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/**
 * Finalize a pending attention resolution: `resolved` when the question has at
 * least one attention recipient (Action Center/push routing), `unroutable`
 * otherwise. An unroutable audience is a terminal routing state, not a failure:
 * the question stays visible to every agent reader and answerable, and no
 * system-inbox notice is sent for it.
 */
export async function finalizeAgentQuestionAttentionRouting(questionId: string): Promise<Row | null> {
  const current = await getAgentQuestionRow(questionId)
  if (!current) return null
  if (current.audienceResolution === 'pending') {
    const attentionRecipientIds = await listAgentQuestionAttentionUserIds(questionId)
    const resolution = attentionRecipientIds.length > 0 ? 'resolved' : 'unroutable'
    await db
      .update(agentQuestions)
      .set({ audienceResolution: resolution, audienceResolvedAt: new Date() })
      .where(and(eq(agentQuestions.id, questionId), eq(agentQuestions.audienceResolution, 'pending')))
  }
  return (await getAgentQuestionRow(questionId)) ?? current
}

/**
 * Emit `agent-question.created` for a question whose announcement is still pending, and record that
 * it was announced. The question row stays locked from the check until the record commits, so the
 * asking call, a replay of it and the maintenance sweep announce it once between them, whichever
 * gets there first. A question that is no longer open is never announced, and one whose audience is
 * still `pending` waits until it is finalized. Returns whether this call announced it.
 *
 * The event itself is not durable: a process that dies after the emit and before the commit leaves
 * the question pending, and the sweep announces it again.
 */
export async function announceAgentQuestionOnce(questionId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(agentQuestions)
      .where(and(eq(agentQuestions.id, questionId), isNotNull(agentQuestions.announcePendingSince)))
      .for('update')
    if (!row) return false
    if (row.status !== 'open') {
      // Answered or dismissed before it was announced: nobody needs to be asked any more.
      await tx.update(agentQuestions).set({ announcePendingSince: null }).where(eq(agentQuestions.id, questionId))
      return false
    }
    if (row.audienceResolution == null || row.audienceResolution === 'pending') return false
    eventEmitter.emit('agent-question.created', { questionId: row.id, agentId: row.agentId, squadId: row.squadId })
    await tx.update(agentQuestions).set({ announcePendingSince: null }).where(eq(agentQuestions.id, questionId))
    return true
  })
}

/** Work streams on which this question currently holds an open `question` wait. */
async function listOpenQuestionWaitStreamIds(tx: DbTransaction | typeof db, questionId: string): Promise<string[]> {
  const rows = await tx
    .select({ workStreamId: workStreamWaits.workStreamId })
    .from(workStreamWaits)
    .where(
      and(
        eq(workStreamWaits.referenceId, questionId),
        eq(workStreamWaits.type, 'question'),
        isNull(workStreamWaits.closedAt)
      )
    )
  return [...new Set(rows.map((row) => row.workStreamId))]
}

/**
 * An open question from the same execution with exactly the same questions. Asking it again would
 * only duplicate it: after a hard restart the model sees no result for its earlier call and may
 * ask again under a new tool call ID. A blocking re-ask of a question that does not block yet
 * converts it to blocking (`convertToBlocking`) rather than putting a second copy in front of the
 * person, unless it asked for a stream-wide wait, which conversion does not offer.
 */
async function findIdenticalOpenQuestion(
  tx: DbTransaction,
  origin: AgentQuestionOrigin,
  questionData: QuestionData,
  blocking: boolean,
  waitScope: 'stream' | 'attempt' | undefined
): Promise<{ row: Row; openWaitStreamIds: string[]; convertToBlocking?: boolean } | null> {
  const candidates = await tx
    .select()
    .from(agentQuestions)
    .where(
      and(
        eq(agentQuestions.agentId, origin.agentId),
        eq(agentQuestions.executionId, origin.executionId),
        eq(agentQuestions.status, 'open')
      )
    )
    .orderBy(desc(agentQuestions.createdAt))
  const wanted = canonicalJson(questionData)
  for (const row of candidates) {
    if (canonicalJson(row.questionData) !== wanted) continue
    const openWaitStreamIds = await listOpenQuestionWaitStreamIds(tx, row.id)
    if (!blocking || openWaitStreamIds.length > 0) return { row, openWaitStreamIds }
    if ((await listWaitableOriginStreamIds(tx, row)).length === 0) return { row, openWaitStreamIds }
    if (waitScope !== 'stream') return { row, openWaitStreamIds, convertToBlocking: true }
  }
  return null
}

async function getAgentQuestionRow(questionId: string): Promise<Row | null> {
  const [row] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, questionId))
  return row ?? null
}

export async function createAgentQuestion(
  origin: AgentQuestionOrigin,
  questionData: QuestionData,
  opts: {
    blocking?: boolean
    waitScope?: 'stream' | 'attempt'
    /**
     * Exactly-once key for the asking tool call (see `toolCallIdempotencyKey`). The same key
     * returns the question it first created, with its waits, instead of asking again.
     */
    idempotencyKey?: string
    testHooks?: {
      afterAgentLocked?: () => Promise<void>
      beforeAttentionFinalize?: () => Promise<void>
      /** Runs after the audience is finalized and before the question is announced. */
      beforeAnnounce?: () => Promise<void>
      afterWaitOpened?: (workStreamId: string, openedCount: number) => Promise<void>
    }
  } = {}
): Promise<AgentQuestionCreationResult> {
  assertHumanAnswerableQuestions(questionData.questions)
  const idempotencyKey = opts.idempotencyKey
  if (idempotencyKey !== undefined && (!idempotencyKey || idempotencyKey.length > 200))
    throw new Error('Question idempotency key must be 1 to 200 characters')
  const { assertNoPendingRecovery, recoveryScopeForAgent } = await import('../recovery/store')
  const result = await db.transaction(async (tx): Promise<CreationTransactionResult> => {
    const [execution] = await tx
      .select({ agentId: executions.agentId, flowContext: executions.flowContext })
      .from(executions)
      .where(eq(executions.id, origin.executionId))
    if (!execution || execution.agentId !== origin.agentId) {
      throw new Error('Question execution does not belong to the asking agent')
    }
    const reuseByKey = async (): Promise<CreationTransactionResult | null> => {
      if (!idempotencyKey) return null
      const [existing] = await tx.select().from(agentQuestions).where(eq(agentQuestions.idempotencyKey, idempotencyKey))
      if (!existing) return null
      if (existing.agentId !== origin.agentId || existing.executionId !== origin.executionId)
        throw new Error('Question idempotency key belongs to another agent or execution')
      if (canonicalJson(existing.questionData) !== canonicalJson(questionData))
        throw new Error('This ask_human call already recorded different questions')
      return {
        row: existing,
        openedWaitWorkStreamIds: await listOpenQuestionWaitStreamIds(tx, existing.id),
        changedWorkStreams: [],
        reused: 'tool-call',
      }
    }
    // A re-executed call returns its question even if the agent has since become unable to ask.
    const replayed = await reuseByKey()
    if (replayed) return replayed
    await lockAgentFlowStream(tx, origin.agentId, execution.flowContext?.workStreamId)
    if (opts.blocking && execution.flowContext?.borrowedLegacyAssignment) {
      const context = execution.flowContext
      if (
        !workStreamTargetForExecution(
          await currentRoutingFor(context.workStreamId, tx),
          context.workStreamId,
          origin.agentId,
          context
        )
      )
        throw new Error('The question belongs to a superseded flow attempt')
    }
    const [agent] = await tx
      .select({
        squadId: agents.squadId,
        ownerUserId: agents.ownerUserId,
        status: agents.status,
        pendingDormancyAt: agents.pendingDormancyAt,
      })
      .from(agents)
      .where(eq(agents.id, origin.agentId))
      .for('update')
    await assertNoPendingRecovery(
      tx,
      origin.agentId,
      await recoveryScopeForAgent(tx, origin.agentId, execution.flowContext)
    )
    if (!agent) throw new Error('Asking agent not found')
    if (!isLiveAgentStatus(agent.status) || agent.pendingDormancyAt)
      throw new Error('Asking agent is terminating or not live')
    await opts.testHooks?.afterAgentLocked?.()

    const identical = await findIdenticalOpenQuestion(tx, origin, questionData, opts.blocking === true, opts.waitScope)
    if (identical)
      return {
        row: identical.row,
        openedWaitWorkStreamIds: identical.openWaitStreamIds,
        changedWorkStreams: [],
        reused: 'identical-open-question',
        convertToBlocking: identical.convertToBlocking,
      }

    const insert = tx.insert(agentQuestions).values({
      agentId: origin.agentId,
      squadId: agent.squadId ?? null,
      ownerUserId: agent.ownerUserId ?? null,
      executionId: origin.executionId,
      // The attempt the question is asked from, so a late answer's target is never inferred.
      flowWorkStreamId: execution.flowContext?.workStreamId ?? null,
      flowAttemptId: execution.flowContext?.attemptId ?? null,
      audienceResolution: 'pending',
      questionData,
      idempotencyKey: idempotencyKey ?? null,
      announcePendingSince: sql`now()`,
    })
    // A concurrent execution of the same call that committed first wins; adopt its question.
    const [created] = idempotencyKey ? await insert.onConflictDoNothing().returning() : await insert.returning()
    if (!created) {
      const winner = await reuseByKey()
      if (!winner) throw new Error('Question insert conflicted without an idempotent winner')
      return winner
    }

    const candidateOrigins = await listTrustedWorkStreamOriginsForExecution(tx, origin)
    const originMessageIds = candidateOrigins.flatMap(({ messageIds }) => messageIds)
    const consumedOriginMessageIds = new Set<string>()
    if (originMessageIds.length > 0) {
      const rows = await tx
        .select({ id: messages.id, pending: messages.pending, metadata: messages.metadata })
        .from(messages)
        .where(inArray(messages.id, originMessageIds))
      for (const row of rows) {
        const metadata = row.metadata as Record<string, unknown> | null
        const consumed = consumedAt(metadata)
        if (!row.pending && consumed && consumed <= created.createdAt) consumedOriginMessageIds.add(row.id)
      }
    }
    const trustedOrigins = candidateOrigins.filter(({ messageIds }) =>
      messageIds.some((messageId) => consumedOriginMessageIds.has(messageId))
    )
    const trustedOriginIds = trustedOrigins.map(({ workStreamId }) => workStreamId)

    if (trustedOriginIds.length > 0) {
      await tx
        .insert(agentQuestionWorkStreamOrigins)
        .values(trustedOriginIds.map((workStreamId) => ({ questionId: created.id, workStreamId })))
        .onConflictDoNothing()
    }

    const participantIds = new Set<string>()
    const participantRows = await tx
      .select({ pending: messages.pending, metadata: messages.metadata })
      .from(messages)
      .where(
        and(
          eq(messages.agentId, origin.agentId),
          eq(messages.role, 'human'),
          sql`${messages.metadata}->>'executionId' = ${origin.executionId}`
        )
      )
    for (const row of participantRows) {
      const metadata = row.metadata as Record<string, unknown> | null
      const sender = metadata?.sender as { userId?: unknown } | undefined
      const consumed = consumedAt(metadata)
      if (
        !row.pending &&
        metadata?.source === 'user_chat' &&
        isUuid(sender?.userId) &&
        consumed &&
        consumed <= created.createdAt
      ) {
        participantIds.add(sender.userId)
      }
    }

    const originStreams = trustedOriginIds.length
      ? await tx
          .select({ id: workStreams.id, requestingUserId: workStreams.requestingUserId })
          .from(workStreams)
          .where(inArray(workStreams.id, trustedOriginIds))
      : []
    const requesterIds = new Set(
      originStreams.flatMap(({ requestingUserId }) => (requestingUserId ? [requestingUserId] : []))
    )
    const candidateRecipientIds = [...new Set([...participantIds, ...requesterIds])]
    const enabledIds = new Set(await listEnabledUserIds(candidateRecipientIds, tx))
    if (enabledIds.size > 0) {
      await tx
        .insert(agentQuestionRecipients)
        .values(
          [...enabledIds].map((userId) => ({
            questionId: created.id,
            userId,
            reason: participantIds.has(userId) ? ('execution-participant' as const) : ('workstream-requester' as const),
          }))
        )
        .onConflictDoNothing()
    }

    const openedWaitWorkStreamIds: string[] = []
    let changedWorkStreams: ChangedWorkStream[] = []
    if (opts.blocking && trustedOriginIds.length > 0) {
      const waitable = (await lockWorkStreams(tx, trustedOriginIds)).filter(
        (stream) =>
          (stream.status === 'active' || stream.status === 'queued') &&
          (execution.flowContext
            ? execution.flowContext.workStreamId === stream.id
            : stream.assigneeAgentId === origin.agentId || stream.agentIds.includes(origin.agentId))
      )
      const message = questionData.questions
        ?.map((question) => question.question)
        .filter(Boolean)
        .join('\n')
      for (const { id: workStreamId } of waitable) {
        if (
          execution.flowContext?.workStreamId === workStreamId &&
          !(await isCurrentQuestionAttempt(tx, workStreamId, execution.flowContext.attemptId, origin.agentId))
        )
          throw new Error('The question belongs to a superseded flow attempt')
        const { wait } = await openWait(tx, {
          workStreamId,
          type: 'question',
          referenceId: created.id,
          scope: opts.waitScope,
          flowAttemptId:
            opts.waitScope !== 'stream' && execution.flowContext?.workStreamId === workStreamId
              ? execution.flowContext.attemptId
              : undefined,
          message: message || null,
          createdBy: 'agent',
          createdByAgentId: origin.agentId,
        })
        openedWaitWorkStreamIds.push(wait.workStreamId)
        await opts.testHooks?.afterWaitOpened?.(wait.workStreamId, openedWaitWorkStreamIds.length)
      }
      changedWorkStreams = waitable.filter((row) => openedWaitWorkStreamIds.includes(row.id))
      await resetChangedContinuations(tx, changedWorkStreams)
    }
    return { row: created, openedWaitWorkStreamIds, changedWorkStreams }
  })

  if (result.reused) {
    // Nothing new was created. If the first call stopped before finalizing or announcing the
    // question (or is still doing so concurrently), this call finishes the job; the announcement
    // record makes sure only one of them announces it.
    let row = result.row
    let openedWaitWorkStreamIds = result.openedWaitWorkStreamIds
    if (result.convertToBlocking) {
      await setQuestionBlocking(row.id, true)
      openedWaitWorkStreamIds = await listOpenQuestionWaitStreamIds(db, row.id)
    }
    if (row.audienceResolution === 'pending') {
      row = (await finalizeAgentQuestionAttentionRouting(row.id)) ?? row
    }
    if (row.announcePendingSince) await announceAgentQuestionOnce(row.id)
    return { ...toJson(row), openedWaitWorkStreamIds, reused: result.reused }
  }

  // The wait transaction is committed: publish its invalidation before any later attention
  // finalization, which may fail independently and must not hide the committed wait.
  emitChangedWorkStreams(result.changedWorkStreams)
  const { ensureFlowDispatch } = await import('../workflows/execution')
  for (const stream of result.changedWorkStreams) await ensureFlowDispatch(stream.id)

  let row = result.row
  await opts.testHooks?.beforeAttentionFinalize?.()
  row = (await finalizeAgentQuestionAttentionRouting(row.id)) ?? row
  // A concurrent replay or the maintenance sweep may announce it first; then this is a no-op.
  await opts.testHooks?.beforeAnnounce?.()
  await announceAgentQuestionOnce(row.id)
  return {
    ...toJson(row),
    openedWaitWorkStreamIds: result.openedWaitWorkStreamIds,
  }
}

/**
 * Convert an existing OPEN question to blocking (opens `question` waits on
 * the asking agent's streams) or back to non-blocking (closes them,
 * `cleared`). Idempotent per stream. Returns null when the question is
 * missing or answered.
 */
export async function setQuestionBlocking(
  id: string,
  blocking: boolean,
  opts: { expectedAgentScope?: ExpectedAgentScope } = {}
): Promise<AgentQuestion | null> {
  const result = await db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ agentId: agentQuestions.agentId, executionStreamId: agentQuestions.flowWorkStreamId })
      .from(agentQuestions)
      .where(and(eq(agentQuestions.id, id), eq(agentQuestions.status, 'open')))
    if (
      !candidate ||
      !(await lockExpectedAgent(
        tx,
        candidate.agentId,
        opts.expectedAgentScope,
        'addressable',
        candidate.executionStreamId
      ))
    )
      return null
    const [row] = await tx
      .select()
      .from(agentQuestions)
      .where(and(eq(agentQuestions.id, id), eq(agentQuestions.status, 'open')))
      .for('update')
    if (!row) return null

    let changedWorkStreams: ChangedWorkStream[]
    if (blocking) {
      const message = (row.questionData as QuestionData | null)?.questions
        ?.map((q) => q.question)
        .filter(Boolean)
        .join('\n')
      const [questionExecution] = row.executionId
        ? await tx
            .select({ flowContext: executions.flowContext })
            .from(executions)
            .where(eq(executions.id, row.executionId))
        : []
      const streamIds = await listWaitableOriginStreamIds(tx, row)
      const locked = await lockWorkStreams(tx, streamIds)
      const waitable = locked.filter(
        (stream) =>
          (stream.status === 'active' || stream.status === 'queued') &&
          (row.flowWorkStreamId
            ? row.flowWorkStreamId === stream.id
            : stream.assigneeAgentId === row.agentId || stream.agentIds.includes(row.agentId))
      )
      const captured = questionExecution?.flowContext
      if (
        captured?.borrowedLegacyAssignment &&
        row.flowWorkStreamId &&
        (captured.workStreamId !== row.flowWorkStreamId ||
          captured.attemptId !== row.flowAttemptId ||
          !workStreamTargetForExecution(
            await currentRoutingFor(row.flowWorkStreamId, tx),
            row.flowWorkStreamId,
            row.agentId,
            captured
          ))
      )
        throw new Error('The question belongs to a superseded flow attempt')
      const existing = waitable.length
        ? await tx
            .select({ workStreamId: workStreamWaits.workStreamId })
            .from(workStreamWaits)
            .where(
              and(
                eq(workStreamWaits.referenceId, id),
                eq(workStreamWaits.type, 'question'),
                isNull(workStreamWaits.closedAt)
              )
            )
        : []
      const already = new Set(existing.map((wait) => wait.workStreamId))
      const openedIds: string[] = []
      for (const { id: workStreamId } of waitable) {
        if (already.has(workStreamId)) continue
        if (
          row.flowWorkStreamId === workStreamId &&
          row.flowAttemptId != null &&
          !(await isCurrentQuestionAttempt(tx, workStreamId, row.flowAttemptId, row.agentId))
        )
          throw new Error('The question belongs to a superseded flow attempt')
        const [previousWait] = await tx
          .select()
          .from(workStreamWaits)
          .where(
            and(
              eq(workStreamWaits.workStreamId, workStreamId),
              eq(workStreamWaits.referenceId, id),
              eq(workStreamWaits.type, 'question')
            )
          )
          .orderBy(desc(workStreamWaits.openedAt))
          .limit(1)
        const { wait } = await openWait(tx, {
          workStreamId,
          type: 'question',
          referenceId: id,
          scope: previousWait && previousWait.flowAttemptId == null ? 'stream' : undefined,
          flowAttemptId: previousWait
            ? (previousWait.flowAttemptId ?? undefined)
            : row.flowWorkStreamId === workStreamId
              ? (row.flowAttemptId ?? undefined)
              : undefined,
          message: message || null,
          createdBy: 'manager',
          createdByAgentId: row.agentId,
        })
        openedIds.push(wait.workStreamId)
      }
      changedWorkStreams = waitable.filter((stream) => openedIds.includes(stream.id))
    } else {
      const openWaits = await tx
        .select({ workStreamId: workStreamWaits.workStreamId })
        .from(workStreamWaits)
        .where(
          and(
            eq(workStreamWaits.referenceId, id),
            eq(workStreamWaits.type, 'question'),
            isNull(workStreamWaits.closedAt)
          )
        )
      const locked = await lockWorkStreams(
        tx,
        openWaits.map(({ workStreamId }) => workStreamId)
      )
      const closed = await closeOpenWaits(tx, { type: 'question', referenceId: id }, 'cleared')
      const closedIds = new Set(closed.map((wait) => wait.workStreamId))
      changedWorkStreams = locked.filter((stream) => closedIds.has(stream.id))
    }
    await resetChangedContinuations(tx, changedWorkStreams)
    return { row, changedWorkStreams }
  })
  if (!result) return null
  emitChangedWorkStreams(result.changedWorkStreams)
  await promoteChangedWorkStreams(result.changedWorkStreams, 'Post-question-scope-change')
  return toJson(result.row)
}

type AgentQuestionListFilter =
  | { status?: AgentQuestionStatus; statuses?: never }
  | { status?: never; statuses: readonly [AgentQuestionStatus, ...AgentQuestionStatus[]] }

export async function listAgentQuestions(
  agentId: string,
  opts: AgentQuestionListFilter = {}
): Promise<AgentQuestion[]> {
  const conditions = [eq(agentQuestions.agentId, agentId)]
  if (opts.status) conditions.push(eq(agentQuestions.status, opts.status))
  else if (opts.statuses) conditions.push(inArray(agentQuestions.status, [...opts.statuses]))
  const rows = await db
    .select()
    .from(agentQuestions)
    .where(and(...conditions))
    .orderBy(desc(agentQuestions.createdAt))
  return rows.map(toJson)
}

/**
 * Open-question counts per asking agent for every agent currently in `squadId`, keyed by agent id.
 * Agents without an open question are omitted. Membership follows the agent's CURRENT squad (the
 * same scope the by-agent route authorizes against), not the squad stored on the question row, so
 * a moved agent's questions follow it.
 */
export async function countOpenAgentQuestionsBySquad(squadId: string): Promise<Record<string, number>> {
  const rows = await db
    .select({ agentId: agentQuestions.agentId, openCount: sql<number>`count(*)::int` })
    .from(agentQuestions)
    .innerJoin(agents, eq(agents.id, agentQuestions.agentId))
    .where(and(eq(agents.squadId, squadId), eq(agentQuestions.status, 'open')))
    .groupBy(agentQuestions.agentId)
  return Object.fromEntries(rows.map((row) => [row.agentId, Number(row.openCount)]))
}

export async function getAgentQuestion(id: string): Promise<AgentQuestion | null> {
  const [row] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, id))
  return row ? toJson(row) : null
}

const UUID_PREFIX_PATTERN = /^[0-9a-f-]{1,35}$/

/**
 * Resolves a full question UUID or a unique UUID prefix (as printed by `ficus agent-question list`)
 * to the canonical full id. Returns null when nothing matches, including for input that cannot be
 * a UUID or a prefix of one, so malformed ids never reach a uuid cast. Callers still authorize
 * against the resolved question exactly as they would for a full-UUID lookup.
 *
 * @throws AmbiguousPrefixError if the prefix matches more than one question.
 */
export async function resolveAgentQuestionId(idOrPrefix: string): Promise<string | null> {
  const candidate = idOrPrefix.trim().toLowerCase()
  if (isUuid(candidate)) {
    const [row] = await db
      .select({ id: agentQuestions.id })
      .from(agentQuestions)
      .where(eq(agentQuestions.id, candidate))
    return row?.id ?? null
  }
  if (!UUID_PREFIX_PATTERN.test(candidate)) return null
  const rows = await db
    .select({ id: agentQuestions.id })
    .from(agentQuestions)
    .where(uuidPrefixCondition(agentQuestions.id, candidate))
    .limit(2)
  if (rows.length > 1) throw new AmbiguousPrefixError('question', idOrPrefix)
  return rows[0]?.id ?? null
}

/**
 * Users who may SEE this question in their Action Center: everyone with `actions:read` on its
 * squad, plus its durable direct recipients and a compatible squadless personal owner. This is the
 * audience for the content-free `actions.invalidated` hint and for the routability check behind
 * `audience_resolution`. Attention levels are deliberately NOT applied here — the hint carries no
 * content, so over-targeting someone who muted the squad costs one refetch, while under-targeting
 * would leave a real recipient's list stale.
 */
export async function listAgentQuestionAttentionUserIds(questionId: string): Promise<string[]> {
  const question = await getAgentQuestion(questionId)
  if (!question) return []

  const permittedIds = question.squadId ? await getUserIdsWithPermission('actions:read', question.squadId) : []
  const explicitRecipients = await db
    .select({ userId: agentQuestionRecipients.userId })
    .from(agentQuestionRecipients)
    .where(eq(agentQuestionRecipients.questionId, questionId))
  // A stored owner is an attention candidate only for a squadless personal agent; a squad-bound
  // agent's owner snapshot is metadata, not an attention entitlement.
  const personalOwnerIds = question.ownerUserId && !question.squadId ? [question.ownerUserId] : []
  return listEnabledUserIds([
    ...new Set([...personalOwnerIds, ...explicitRecipients.map(({ userId }) => userId), ...permittedIds]),
  ])
}

/**
 * Users who should be PUSHED about this question: its squadless personal owner, its durable direct
 * recipients, and every user whose effective `decisions` level is `notify` for the question's squad
 * or one of its work-stream origins AND who can read pending actions there. The candidate set is
 * bounded by subscription rows, never by the user table.
 */
export async function listAgentQuestionNotifyUserIds(questionId: string): Promise<string[]> {
  const question = await getAgentQuestion(questionId)
  if (!question) return []

  const explicitRecipients = await db
    .select({ userId: agentQuestionRecipients.userId })
    .from(agentQuestionRecipients)
    .where(eq(agentQuestionRecipients.questionId, questionId))
  const personalOwnerIds = question.ownerUserId && !question.squadId ? [question.ownerUserId] : []

  let notifyIds: string[] = []
  const squadId = question.squadId
  if (squadId) {
    const origins = await db
      .select({ workStreamId: agentQuestionWorkStreamOrigins.workStreamId })
      .from(agentQuestionWorkStreamOrigins)
      .where(eq(agentQuestionWorkStreamOrigins.questionId, questionId))
    const candidates = await listSquadScopeNotifyUserIds(
      squadId,
      origins.map(({ workStreamId }) => workStreamId),
      'decisions'
    )
    notifyIds = await filterUserIdsWithPermission(candidates, 'actions:read', squadId, ({ failed, total, reason }) =>
      log.error(
        `Failed to resolve ${failed} of ${total} notify-permission checks for question ${questionId}; treating them as not permitted:`,
        reason
      )
    )
  }

  return listEnabledUserIds([
    ...new Set([...personalOwnerIds, ...explicitRecipients.map(({ userId }) => userId), ...notifyIds]),
  ])
}

export async function listActionableAgentQuestions(): Promise<AgentQuestion[]> {
  const rows = await db
    .select({ question: agentQuestions })
    .from(agentQuestions)
    .innerJoin(agents, eq(agents.id, agentQuestions.agentId))
    .where(
      and(
        ne(agents.status, 'terminated'),
        isNull(agents.pendingDormancyAt),
        or(
          eq(agentQuestions.status, 'open'),
          and(eq(agentQuestions.status, 'answered'), eq(agentQuestions.answerDeliveryStatus, 'failed'))
        )
      )
    )
    .orderBy(desc(agentQuestions.createdAt))
  return rows.map(({ question }) => toJson(question))
}

export async function reconcileQuestionsForTerminatedAgentInTransaction(
  tx: DbTransaction,
  agentId: string,
  now = new Date()
) {
  const rows = await tx
    .select()
    .from(agentQuestions)
    .where(
      and(
        eq(agentQuestions.agentId, agentId),
        or(
          eq(agentQuestions.status, 'open'),
          and(
            eq(agentQuestions.status, 'answered'),
            inArray(agentQuestions.answerDeliveryStatus, ['pending', 'delivering'])
          )
        )
      )
    )
    .orderBy(asc(agentQuestions.id))
    .for('update')
  if (rows.length === 0) return { dismissed: [], delivered: [], failed: [], changedWorkStreams: [] }

  const dismissed = rows.filter((row) => row.status === 'open')
  const delivered: typeof rows = []
  const failed: typeof rows = []
  for (const row of rows.filter(
    (candidate) =>
      candidate.status === 'answered' && ['pending', 'delivering'].includes(candidate.answerDeliveryStatus ?? '')
  )) {
    const clientId = `agent-question-answer:v1:${row.id}:inbox`
    const inboxKey = `agent-question-answer:v1:${row.id}`
    const [receipt] = await tx
      .select({
        state: chatSendReceipts.state,
        messageId: chatSendReceipts.messageId,
        executionId: chatSendReceipts.executionId,
      })
      .from(chatSendReceipts)
      .where(and(eq(chatSendReceipts.agentId, agentId), eq(chatSendReceipts.clientId, clientId)))
    const [answerInbox] = await tx.select({ id: inbox.id }).from(inbox).where(eq(inbox.idempotencyKey, inboxKey))
    if (receipt?.state === 'accepted' && receipt.messageId && receipt.executionId && answerInbox) {
      await tx
        .update(agentQuestions)
        .set({
          answerDeliveryStatus: 'delivered',
          answerDeliveryClaimToken: null,
          answerDeliveryClaimedAt: null,
          answerDeliveryNextAttemptAt: null,
          answerDeliveryLastError: null,
          answerDeliveryInboxMessageId: answerInbox.id,
          answerDeliveryMessageId: receipt.messageId,
          answerDeliveryExecutionId: receipt.executionId,
          answerDeliveredAt: now,
        })
        .where(eq(agentQuestions.id, row.id))
      await tx.update(inbox).set({ deliveredAt: now }).where(eq(inbox.id, answerInbox.id))
      delivered.push(row)
    } else {
      failed.push(row)
    }
  }
  const dismissedIds = dismissed.map((row) => row.id)
  const failedIds = failed.map((row) => row.id)
  const waits = dismissedIds.length
    ? await tx
        .select({ workStreamId: workStreamWaits.workStreamId })
        .from(workStreamWaits)
        .where(
          and(
            eq(workStreamWaits.type, 'question'),
            inArray(workStreamWaits.referenceId, dismissedIds),
            isNull(workStreamWaits.closedAt)
          )
        )
    : []
  const locked = await lockWorkStreams(
    tx,
    waits.map((wait) => wait.workStreamId)
  )

  if (dismissedIds.length) {
    await tx
      .update(agentQuestions)
      .set({ status: 'dismissed', dismissedAt: now, dismissalReason: 'asking-agent-terminated' })
      .where(and(inArray(agentQuestions.id, dismissedIds), eq(agentQuestions.status, 'open')))
    for (const questionId of dismissedIds) {
      await closeOpenWaits(tx, { type: 'question', referenceId: questionId }, 'cleared', {
        closedAt: now,
        note: 'Asking agent terminated',
      })
    }
  }
  if (failedIds.length) {
    await tx
      .update(agentQuestions)
      .set({
        answerDeliveryStatus: 'failed',
        answerDeliveryGeneration: sql`${agentQuestions.answerDeliveryGeneration} + 1`,
        answerDeliveryNextAttemptAt: null,
        answerDeliveryClaimToken: null,
        answerDeliveryClaimedAt: null,
        answerDeliveryLastError: 'Asking agent terminated before answer delivery',
      })
      .where(
        and(
          inArray(agentQuestions.id, failedIds),
          inArray(agentQuestions.answerDeliveryStatus, ['pending', 'delivering'])
        )
      )
  }
  const changedIds = new Set(waits.map((wait) => wait.workStreamId))
  const changedWorkStreams = locked.filter((stream) => changedIds.has(stream.id))
  await resetChangedContinuations(tx, changedWorkStreams)
  return { dismissed, delivered, failed, changedWorkStreams }
}

type TerminatedQuestionResult = Awaited<ReturnType<typeof reconcileQuestionsForTerminatedAgentInTransaction>>

export async function publishTerminatedAgentQuestionResult(result: TerminatedQuestionResult): Promise<void> {
  for (const row of result.dismissed) {
    eventEmitter.emit('agent-question.dismissed', { questionId: row.id, agentId: row.agentId, squadId: row.squadId })
  }
  for (const row of result.failed) {
    eventEmitter.emit('agent-question.delivery-failed', {
      questionId: row.id,
      agentId: row.agentId,
      squadId: row.squadId,
    })
    try {
      await ensureQuestionDeliveryFailureAlert(row.id)
    } catch (error) {
      log.warn(`Failure alert for terminated-agent question ${row.id.slice(0, 8)} will be retried:`, error)
    }
  }
  emitChangedWorkStreams(result.changedWorkStreams)
  await promoteChangedWorkStreams(result.changedWorkStreams, 'Post-termination')
}

export async function reconcileQuestionsForTerminatedAgent(agentId: string): Promise<void> {
  const result = await db.transaction((tx) => reconcileQuestionsForTerminatedAgentInTransaction(tx, agentId))
  await publishTerminatedAgentQuestionResult(result)
}

export async function reconcileTerminatedAgentQuestionsOnce(limit = 100): Promise<number> {
  const rows = await db
    .selectDistinct({ agentId: agentQuestions.agentId })
    .from(agentQuestions)
    .innerJoin(agents, eq(agents.id, agentQuestions.agentId))
    .where(
      and(
        eq(agents.status, 'terminated'),
        or(
          eq(agentQuestions.status, 'open'),
          and(
            eq(agentQuestions.status, 'answered'),
            inArray(agentQuestions.answerDeliveryStatus, ['pending', 'delivering'])
          )
        )
      )
    )
    .limit(limit)
  for (const { agentId } of rows) await reconcileQuestionsForTerminatedAgent(agentId)
  return rows.length
}

export async function retryAgentQuestionAnswerDelivery(
  id: string,
  opts: { expectedAgentScope?: ExpectedAgentScope; testHooks?: { beforeAgentScopeLock?: () => Promise<void> } } = {}
): Promise<AgentQuestion | null> {
  // A failed settlement may follow a committed agent send. Adopt that receipt before any retry;
  // the stable send clientId remains the fallback idempotency fence if acceptance is still unknown.
  if (await reconcileAcceptedQuestionAnswerFailuresOnce(id)) return getAgentQuestion(id)
  const updated = await db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ agentId: agentQuestions.agentId })
      .from(agentQuestions)
      .where(
        and(
          eq(agentQuestions.id, id),
          eq(agentQuestions.status, 'answered'),
          eq(agentQuestions.answerDeliveryStatus, 'failed')
        )
      )
    if (!candidate) return null
    await opts.testHooks?.beforeAgentScopeLock?.()
    if (!(await lockExpectedAgent(tx, candidate.agentId, opts.expectedAgentScope, 'addressable'))) return null
    const [row] = await tx.select().from(agentQuestions).where(eq(agentQuestions.id, id)).for('update')
    if (!row || row.status !== 'answered' || row.answerDeliveryStatus !== 'failed') return null
    const [next] = await tx
      .update(agentQuestions)
      .set({
        answerDeliveryStatus: 'pending',
        answerDeliveryGeneration: row.answerDeliveryGeneration + 1,
        answerDeliveryAttemptCount: 0,
        answerDeliveryNextAttemptAt: new Date(),
        answerDeliveryClaimToken: null,
        answerDeliveryClaimedAt: null,
        answerDeliveryLastError: null,
      })
      .where(
        and(
          eq(agentQuestions.id, id),
          eq(agentQuestions.answerDeliveryStatus, 'failed'),
          eq(agentQuestions.answerDeliveryGeneration, row.answerDeliveryGeneration)
        )
      )
      .returning()
    return next ?? null
  })
  if (!updated) return null
  eventEmitter.emit('agent-question.delivery-retrying', {
    questionId: updated.id,
    agentId: updated.agentId,
    squadId: updated.squadId,
  })
  drainQuestionAnswerDeliverySoon(updated.id)
  return toJson(updated)
}

/**
 * Answer an open question: record the answer and deliver it to the asking agent as an inbox message
 * (which wakes the agent). Idempotent — returns null if the question is missing or already answered.
 */
export async function answerAgentQuestion(
  id: string,
  answer: string,
  answeredByUserId: string,
  opts: {
    expectedAgentScope?: ExpectedAgentScope
    testHooks?: {
      duringWaitClose?: () => Promise<void>
      beforeAnswerCommit?: () => Promise<void>
      beforeAgentScopeLock?: () => Promise<void>
    }
  } = {}
): Promise<AgentQuestion | null> {
  // The answer write and the question-wait close are ONE transaction: an
  // aborted wait-close rolls back the answer, so an answered-but-still-
  // waiting state cannot exist.
  const result = await db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ agentId: agentQuestions.agentId, executionStreamId: agentQuestions.flowWorkStreamId })
      .from(agentQuestions)
      .where(and(eq(agentQuestions.id, id), eq(agentQuestions.status, 'open')))
    if (!candidate) return null
    await opts.testHooks?.beforeAgentScopeLock?.()
    if (
      !(await lockExpectedAgent(
        tx,
        candidate.agentId,
        opts.expectedAgentScope,
        'addressable',
        candidate.executionStreamId
      ))
    )
      return null
    const [question] = await tx
      .select()
      .from(agentQuestions)
      .where(and(eq(agentQuestions.id, id), eq(agentQuestions.status, 'open')))
      .for('update')
    if (!question) return null
    const openWaitRows = await tx
      .select({ workStreamId: workStreamWaits.workStreamId })
      .from(workStreamWaits)
      .where(
        and(eq(workStreamWaits.referenceId, id), eq(workStreamWaits.type, 'question'), isNull(workStreamWaits.closedAt))
      )
    const locked = await lockWorkStreams(
      tx,
      openWaitRows.map(({ workStreamId }) => workStreamId)
    )
    const answeredAt = new Date()
    const [updated] = await tx
      .update(agentQuestions)
      .set({
        status: 'answered',
        answer,
        answeredByUserId,
        answeredAt,
        answerDeliveryStatus: 'pending',
        answerDeliveryGeneration: 1,
        answerDeliveryAttemptCount: 0,
        answerDeliveryNextAttemptAt: answeredAt,
        answerDeliveryClaimToken: null,
        answerDeliveryClaimedAt: null,
        answerDeliveryLastError: null,
      })
      .where(and(eq(agentQuestions.id, id), eq(agentQuestions.status, 'open')))
      .returning()
    if (!updated) return null
    // Deterministic failure boundary for the same-transaction test: a throw
    // here stands in for a failed wait-close and must roll back the answer.
    if (opts.testHooks?.duringWaitClose) await opts.testHooks.duringWaitClose()
    const closedWaits = await closeOpenWaits(tx, { type: 'question', referenceId: id }, 'answered')
    const closedIds = new Set(closedWaits.map((wait) => wait.workStreamId))
    const changedWorkStreams = locked.filter((stream) => closedIds.has(stream.id))
    await resetChangedContinuations(tx, changedWorkStreams)
    await opts.testHooks?.beforeAnswerCommit?.()
    return { updated, closedWaits, changedWorkStreams }
  })
  if (!result) return null
  const { updated: row, closedWaits, changedWorkStreams } = result
  emitChangedWorkStreams(changedWorkStreams)

  // Wait resolution never changes status by itself, but a now-admissible
  // queued stream should compete promptly — run promotion best-effort after invalidation.
  if (closedWaits.length > 0) await promoteChangedWorkStreams(changedWorkStreams, 'Post-answer')

  eventEmitter.emit('agent-question.answered', { questionId: row.id, agentId: row.agentId, squadId: row.squadId })

  drainQuestionAnswerDeliverySoon(row.id)
  return toJson(row)
}

/** Upper bound for a relayed answer's source reference (a URL or short channel reference). */
export const RELAYED_ANSWER_SOURCE_MAX_LENGTH = 2000

/**
 * Close an agent's OWN open question with a human answer that was given in another channel (a PR
 * comment reply, chat, or inbox message). The question lands in the answered history with the
 * answer, its source, and the relaying agent recorded; `answeredByUserId` stays null so the record
 * never reads as a direct Ficus answer. Only the question's own `question` waits close (resolution
 * `answered`, with a note naming the relay and source); nothing is delivered to the agent, which
 * already has the answer. Returns null when the question is missing, not open, belongs to another
 * agent, or the expected agent scope changed.
 */
export async function resolveAgentQuestionWithRelayedAnswer(
  id: string,
  opts: {
    relayedByAgentId: string
    answer: string
    source: string
    expectedAgentScope?: ExpectedAgentScope
    testHooks?: { duringWaitClose?: () => Promise<void> }
  }
): Promise<AgentQuestion | null> {
  const answer = opts.answer.trim()
  const source = opts.source.trim()
  if (!answer) throw new Error('A relayed answer is required')
  if (!source) throw new Error('A relayed answer source is required')
  if (source.length > RELAYED_ANSWER_SOURCE_MAX_LENGTH) throw new Error('The relayed answer source is too long')

  const result = await db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ agentId: agentQuestions.agentId, executionStreamId: agentQuestions.flowWorkStreamId })
      .from(agentQuestions)
      .where(and(eq(agentQuestions.id, id), eq(agentQuestions.status, 'open')))
    if (!candidate || candidate.agentId !== opts.relayedByAgentId) return null
    if (!(await lockExpectedAgent(tx, candidate.agentId, opts.expectedAgentScope, 'any', candidate.executionStreamId)))
      return null
    const [question] = await tx
      .select()
      .from(agentQuestions)
      .where(
        and(
          eq(agentQuestions.id, id),
          eq(agentQuestions.status, 'open'),
          eq(agentQuestions.agentId, opts.relayedByAgentId)
        )
      )
      .for('update')
    if (!question) return null

    const openWaitRows = await tx
      .select({ workStreamId: workStreamWaits.workStreamId })
      .from(workStreamWaits)
      .where(
        and(eq(workStreamWaits.referenceId, id), eq(workStreamWaits.type, 'question'), isNull(workStreamWaits.closedAt))
      )
    const locked = await lockWorkStreams(
      tx,
      openWaitRows.map(({ workStreamId }) => workStreamId)
    )
    // No answer delivery fields: the relaying agent already has the answer, and a pending delivery
    // would wake it with its own words.
    const [updated] = await tx
      .update(agentQuestions)
      .set({
        status: 'answered',
        answer,
        answeredByUserId: null,
        answerRelayedByAgentId: opts.relayedByAgentId,
        answerSource: source,
        answeredAt: new Date(),
      })
      .where(and(eq(agentQuestions.id, id), eq(agentQuestions.status, 'open')))
      .returning()
    if (!updated) return null

    await opts.testHooks?.duringWaitClose?.()
    // Scoped to this question's own `question` waits: never a review, approval, manual, or
    // another question's wait.
    const closedWaits = await closeOpenWaits(tx, { type: 'question', referenceId: id }, 'answered', {
      note: `Answered outside Ficus; relayed by the asking agent from ${source}`,
    })
    const closedIds = new Set(closedWaits.map((wait) => wait.workStreamId))
    const changedWorkStreams = locked.filter((stream) => closedIds.has(stream.id))
    await resetChangedContinuations(tx, changedWorkStreams)
    return { updated, closedWaits, changedWorkStreams }
  })
  if (!result) return null

  const { updated, closedWaits, changedWorkStreams } = result
  emitChangedWorkStreams(changedWorkStreams)
  if (closedWaits.length > 0) await promoteChangedWorkStreams(changedWorkStreams, 'Post-relayed-answer')
  eventEmitter.emit('agent-question.answered', {
    questionId: updated.id,
    agentId: updated.agentId,
    squadId: updated.squadId,
  })
  return toJson(updated)
}

export type QuestionDismissedBy = { type: 'user'; userId: string } | { type: 'agent'; agentId: string }

/**
 * Dismiss an open question without answering it. Its question waits close as cleared, and nothing
 * is delivered to the asking agent. The operation works regardless of the asking agent's lifecycle
 * state and returns null when the question is missing or no longer open.
 */
export async function dismissAgentQuestion(
  id: string,
  opts: {
    dismissedBy: QuestionDismissedBy
    reason?: string
    expectedAgentScope?: ExpectedAgentScope
    testHooks?: { duringWaitClose?: () => Promise<void>; beforeAgentScopeLock?: () => Promise<void> }
  }
): Promise<AgentQuestion | null> {
  const kind = opts.dismissedBy.type === 'agent' ? 'agent-dismissed' : 'user-dismissed'
  const trimmedReason = opts.reason?.trim()
  const dismissalReason = (trimmedReason ? `${kind}: ${trimmedReason}` : kind).slice(0, 256)

  const result = await db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ agentId: agentQuestions.agentId })
      .from(agentQuestions)
      .where(and(eq(agentQuestions.id, id), eq(agentQuestions.status, 'open')))
    if (!candidate) return null
    await opts.testHooks?.beforeAgentScopeLock?.()
    if (!(await lockExpectedAgent(tx, candidate.agentId, opts.expectedAgentScope, 'any'))) return null

    const [question] = await tx
      .select()
      .from(agentQuestions)
      .where(and(eq(agentQuestions.id, id), eq(agentQuestions.status, 'open')))
      .for('update')
    if (!question) return null

    const openWaitRows = await tx
      .select({ workStreamId: workStreamWaits.workStreamId })
      .from(workStreamWaits)
      .where(
        and(eq(workStreamWaits.referenceId, id), eq(workStreamWaits.type, 'question'), isNull(workStreamWaits.closedAt))
      )
    const locked = await lockWorkStreams(
      tx,
      openWaitRows.map(({ workStreamId }) => workStreamId)
    )
    const [updated] = await tx
      .update(agentQuestions)
      .set({
        status: 'dismissed',
        dismissedAt: new Date(),
        dismissalReason,
        dismissedByUserId: opts.dismissedBy.type === 'user' ? opts.dismissedBy.userId : null,
        dismissedByAgentId: opts.dismissedBy.type === 'agent' ? opts.dismissedBy.agentId : null,
      })
      .where(and(eq(agentQuestions.id, id), eq(agentQuestions.status, 'open')))
      .returning()
    if (!updated) return null

    await opts.testHooks?.duringWaitClose?.()
    const closedWaits = await closeOpenWaits(tx, { type: 'question', referenceId: id }, 'cleared')
    const closedIds = new Set(closedWaits.map((wait) => wait.workStreamId))
    const changedWorkStreams = locked.filter((stream) => closedIds.has(stream.id))
    await resetChangedContinuations(tx, changedWorkStreams)
    return { updated, closedWaits, changedWorkStreams }
  })
  if (!result) return null

  const { updated, closedWaits, changedWorkStreams } = result
  emitChangedWorkStreams(changedWorkStreams)
  if (closedWaits.length > 0) await promoteChangedWorkStreams(changedWorkStreams, 'Post-dismiss')
  eventEmitter.emit('agent-question.dismissed', {
    questionId: updated.id,
    agentId: updated.agentId,
    squadId: updated.squadId,
  })
  return toJson(updated)
}
