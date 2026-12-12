import {
  AnswerNoRecipientError,
  BorrowedInboxDeliveryDeferredError,
  FlowWaitStreamEndedError,
  FlowWaitSupersededError,
} from '../work-streams/wait-scope'
import { boundToParkedFlowSql, WorkStreamParkedDeliveryError } from '../work-streams/parked-crew'
import { forwardedAnswerNote, resolveQuestionAnswerRoute, type ForwardRoute } from './question-answer-routing'
import {
  formatQuestionAnswerChoices,
  QUESTION_ANSWER_FORWARD_INBOX_SOURCE,
  QUESTION_ANSWER_INBOX_SOURCE,
  type AgentQuestionAnswerForward,
  resolveQuestionAnswers,
  type QuestionAnswerCardData,
  type QuestionData,
} from '@ficus/shared'
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import { db } from '../../db'
import { agentQuestions, agents, chatSendReceipts, executions, inbox, messages } from '../../db/schema'
import { Agent, BorrowedInboxAgentBusyError } from '../../entities/Agent'
import { chatSendRequestHashes } from './chat-send-request-hash'
import { InboxMessage } from '../../entities/InboxMessage'
import { createPeriodicRunner, type PeriodicRunner } from '../../lib/infra/PeriodicRunner'
import { createLogger } from '../../lib/infra/logger'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { prepareInboxDelivery } from '../inbox/inboxDelivery'
import {
  ensureQuestionDeliveryFailureAlert,
  reconcileQuestionDeliveryFailureAlertsOnce,
} from './question-delivery-failure-alert'

const log = createLogger('question-answer-delivery')

export const QUESTION_ANSWER_DELIVERY_INTERVAL_MS = 30_000
export const QUESTION_ANSWER_DELIVERY_LEASE_MS = 2 * 60_000
export const QUESTION_ANSWER_DELIVERY_MAX_ATTEMPTS = 5
const QUESTION_ANSWER_DELIVERY_BATCH_SIZE = 20
const QUESTION_ANSWER_DELIVERY_MAX_BACKOFF_MS = 5 * 60_000

/**
 * Recorded on an answer whose agent's work stream is parked: the answer is in the agent's inbox and
 * the stream's arrivals ledger, and is delivered when the stream is admitted (in the admission batch,
 * which this protocol then settles by its receipt). No retry is spent while it waits.
 */
export const ANSWER_HELD_FOR_ADMISSION = 'Held until the work stream is admitted'

let runner: PeriodicRunner | null = null
const inlineDrains = new Set<Promise<unknown>>()
// Global sweeps inspect only a bounded page; a rejected receipt must not starve later rows.
// Targeted retries never move this cursor. No durable state is needed: restarting scans from
// the beginning, while a live worker advances one page per periodic sweep and wraps at the end.
let failedDeliveryScanCursor: string | null = null

async function alertTerminalFailure(questionId: string): Promise<void> {
  try {
    await ensureQuestionDeliveryFailureAlert(questionId)
  } catch (error) {
    log.warn(`Failure alert for question ${questionId.slice(0, 8)} will be retried:`, error)
  }
}

export interface QuestionAnswerDeliveryTestHooks {
  afterInboxPersisted?: () => Promise<void>
  afterAgentSend?: () => Promise<void>
}

export interface ReconcileQuestionAnswerDeliveriesOptions {
  now?: Date
  questionId?: string
  testHooks?: QuestionAnswerDeliveryTestHooks
}

function retryDelay(attempt: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempt - 1), QUESTION_ANSWER_DELIVERY_MAX_BACKOFF_MS)
}

type AgentQuestionRow = typeof agentQuestions.$inferSelect

/**
 * The answer body delivered before option labels were resolved. Rows persisted in this format
 * (including by a Core that predates the readable format, across a deploy) must still reconcile.
 */
function legacyAnswerContent(row: AgentQuestionRow): string {
  const data = row.questionData as { questions?: Array<{ question?: string }> } | null
  const questionText = data?.questions
    ?.map((question) => question.question)
    .filter(Boolean)
    .join('\n')
  return questionText ? `**Question:** ${questionText}\n\n**Answer:** ${row.answer ?? ''}` : (row.answer ?? '')
}

/**
 * The delivered answer with option labels (and values, so the agent can still match them), one
 * question/answer pair per question. Falls back to the legacy body when the stored answer cannot
 * be attributed to the questions. Deterministic in the immutable question row.
 */
export function answerContent(row: AgentQuestionRow): string {
  const resolved = resolveQuestionAnswers(row.questionData as QuestionData | null, row.answer)
  if (!resolved) return legacyAnswerContent(row)
  if (resolved.length === 1) {
    const [item] = resolved
    return `**Question:** ${item.question}\n\n**Answer:** ${formatQuestionAnswerChoices(item.choices)}`
  }
  return resolved
    .map(
      (item, index) =>
        `**Question ${index + 1} (${item.questionId}):** ${item.question}\n**Answer:** ${formatQuestionAnswerChoices(item.choices)}`
    )
    .join('\n\n')
}

/** Structured answer for clients' answer card; absent when the answer cannot be attributed. */
function answerCardData(row: AgentQuestionRow): QuestionAnswerCardData | null {
  const questions = resolveQuestionAnswers(row.questionData as QuestionData | null, row.answer)
  if (!questions) return null
  return { questionId: row.id, ...(row.answeredAt ? { answeredAt: row.answeredAt.toISOString() } : {}), questions }
}

/** Either delivered body format proves the persisted inbox row carries this saved answer. */
function isAnswerContent(content: string, row: AgentQuestionRow): boolean {
  return content === answerContent(row) || content === legacyAnswerContent(row)
}

async function claimDueDeliveries(now: Date, questionId?: string) {
  const leaseExpiredAt = new Date(now.getTime() - QUESTION_ANSWER_DELIVERY_LEASE_MS)
  const due = or(
    and(
      eq(agentQuestions.answerDeliveryStatus, 'pending'),
      isNotNull(agentQuestions.answerDeliveryNextAttemptAt),
      lte(agentQuestions.answerDeliveryNextAttemptAt, now)
    ),
    // A held answer is due again once its agent's stream is no longer parked (admitted, paused,
    // finished or the agent unbound): admission drains it at once, and this is the backstop.
    and(
      eq(agentQuestions.answerDeliveryStatus, 'pending'),
      isNull(agentQuestions.answerDeliveryNextAttemptAt),
      eq(agentQuestions.answerDeliveryLastError, ANSWER_HELD_FOR_ADMISSION),
      sql`NOT ${boundToParkedFlowSql(sql`${agentQuestions.agentId}`)}`
    ),
    and(
      eq(agentQuestions.answerDeliveryStatus, 'delivering'),
      isNotNull(agentQuestions.answerDeliveryClaimToken),
      isNotNull(agentQuestions.answerDeliveryClaimedAt),
      lte(agentQuestions.answerDeliveryClaimedAt, leaseExpiredAt)
    )
  )
  const candidates = await db
    .select({ id: agentQuestions.id, generation: agentQuestions.answerDeliveryGeneration })
    .from(agentQuestions)
    .where(and(eq(agentQuestions.status, 'answered'), due, ...(questionId ? [eq(agentQuestions.id, questionId)] : [])))
    .limit(QUESTION_ANSWER_DELIVERY_BATCH_SIZE)

  const claims: Array<{ id: string; generation: number; token: string }> = []
  for (const candidate of candidates) {
    const token = crypto.randomUUID()
    const [claimed] = await db
      .update(agentQuestions)
      .set({ answerDeliveryStatus: 'delivering', answerDeliveryClaimToken: token, answerDeliveryClaimedAt: now })
      .where(
        and(eq(agentQuestions.id, candidate.id), eq(agentQuestions.answerDeliveryGeneration, candidate.generation), due)
      )
      .returning({ id: agentQuestions.id })
    if (claimed) claims.push({ ...candidate, token })
  }
  return claims
}

async function settleFailure(
  claim: { id: string; generation: number; token: string },
  error: unknown,
  now: Date,
  terminal = false
): Promise<boolean> {
  const [row] = await db
    .select({ attemptCount: agentQuestions.answerDeliveryAttemptCount })
    .from(agentQuestions)
    .where(
      and(
        eq(agentQuestions.id, claim.id),
        eq(agentQuestions.answerDeliveryGeneration, claim.generation),
        eq(agentQuestions.answerDeliveryStatus, 'delivering'),
        eq(agentQuestions.answerDeliveryClaimToken, claim.token)
      )
    )
  if (!row) return false
  const attemptCount = row.attemptCount + 1
  const failed = terminal || attemptCount >= QUESTION_ANSWER_DELIVERY_MAX_ATTEMPTS
  const rawMessage = (error instanceof Error ? error.message : String(error)).slice(0, 2_000)
  const message = rawMessage
  const [settled] = await db
    .update(agentQuestions)
    .set({
      answerDeliveryStatus: failed ? 'failed' : 'pending',
      answerDeliveryAttemptCount: attemptCount,
      answerDeliveryNextAttemptAt: failed ? null : new Date(now.getTime() + retryDelay(attemptCount)),
      answerDeliveryClaimToken: null,
      answerDeliveryClaimedAt: null,
      answerDeliveryLastError: message,
    })
    .where(
      and(
        eq(agentQuestions.id, claim.id),
        eq(agentQuestions.answerDeliveryGeneration, claim.generation),
        eq(agentQuestions.answerDeliveryStatus, 'delivering'),
        eq(agentQuestions.answerDeliveryClaimToken, claim.token)
      )
    )
    .returning({ id: agentQuestions.id })
  return Boolean(settled && failed)
}

async function deliverClaim(
  claim: { id: string; generation: number; token: string },
  now: Date,
  testHooks?: QuestionAnswerDeliveryTestHooks
): Promise<'delivered' | 'failed' | 'retry'> {
  const [row] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, claim.id))
  if (!row || row.answerDeliveryGeneration !== claim.generation) return 'retry'
  const [target] = await db
    .select({ status: agents.status, pendingDormancyAt: agents.pendingDormancyAt })
    .from(agents)
    .where(eq(agents.id, row.agentId))
  // Route first: when the asking attempt has ended, a stopped asker does not stop the answer from
  // reaching whoever holds the work now (or being refused with its own cause).
  const route = await resolveQuestionAnswerRoute(db, row)
  if (route.kind === 'refuse') return refuseClaim(claim, row, route.error, now)
  if (route.kind === 'forward') return forwardClaim(claim, row, route.forward, now)
  if (!target || target.status === 'terminated' || target.pendingDormancyAt) {
    const failed = await settleFailure(
      claim,
      new Error('Asking agent is missing, terminating, or terminated'),
      now,
      true
    )
    if (failed) {
      eventEmitter.emit('agent-question.delivery-failed', {
        questionId: row.id,
        agentId: row.agentId,
        squadId: row.squadId,
      })
      await alertTerminalFailure(row.id)
    }
    return 'failed'
  }

  const inboxKey = `agent-question-answer:v1:${row.id}`
  const clientId = `${inboxKey}:inbox`
  const cardData = answerCardData(row)
  try {
    const winner = await InboxMessage.sendOnce(
      {
        recipientType: 'agent',
        recipientId: row.agentId,
        senderType: 'user',
        senderId: row.answeredByUserId ?? undefined,
        subject: 'Answer to your question',
        content: answerContent(row),
        deliveryMode: 'steer',
        metadata: {
          source: QUESTION_ANSWER_INBOX_SOURCE,
          questionId: row.id,
          ...(cardData ? { questionAnswer: cardData } : {}),
        },
        deferDelivery: true,
      },
      inboxKey
    )
    await testHooks?.afterInboxPersisted?.()
    const delivery = prepareInboxDelivery([winner.message], 'steer', 'steer')
    const agent = await Agent.mustFind(row.agentId)
    // An admission batch may already have delivered this answer with the stream's other arrivals,
    // accepting this receipt with it; then there is nothing to send, only the receipt to settle by.
    if (!(await acceptedInAdmissionBatch(row.agentId, clientId, winner.message.id))) {
      const sent = await agent.sendMessage(delivery.prompt, {
        deliveryMode: 'steer',
        metadata: { ...delivery.metadata, clientId },
        ...(delivery.imageIds.length ? { imageIds: delivery.imageIds } : {}),
      })
      if (!sent.success) throw new Error(`Agent.sendMessage returned success=false (${sent.status})`)
    }
    await testHooks?.afterAgentSend?.()
    const [receipt] = await db
      .select({ messageId: chatSendReceipts.messageId, executionId: chatSendReceipts.executionId })
      .from(chatSendReceipts)
      .where(and(eq(chatSendReceipts.agentId, row.agentId), eq(chatSendReceipts.clientId, clientId)))
    if (!receipt?.messageId || !receipt.executionId)
      throw new Error('Accepted chat receipt is missing delivery identities')

    const settled = await db.transaction(async (tx) => {
      const [question] = await tx
        .update(agentQuestions)
        .set({
          answerDeliveryStatus: 'delivered',
          answerDeliveryClaimToken: null,
          answerDeliveryClaimedAt: null,
          answerDeliveryNextAttemptAt: null,
          answerDeliveryLastError: null,
          answerDeliveryInboxMessageId: winner.message.id,
          answerDeliveryMessageId: receipt.messageId,
          answerDeliveryExecutionId: receipt.executionId,
          answerDeliveredAt: now,
        })
        .where(
          and(
            eq(agentQuestions.id, claim.id),
            eq(agentQuestions.answerDeliveryGeneration, claim.generation),
            eq(agentQuestions.answerDeliveryStatus, 'delivering'),
            eq(agentQuestions.answerDeliveryClaimToken, claim.token)
          )
        )
        .returning({ id: agentQuestions.id })
      if (!question) return false
      await tx.update(inbox).set({ deliveredAt: now }).where(eq(inbox.id, winner.message.id))
      return true
    })
    if (settled) return 'delivered'
    const [authoritative] = await db
      .select({ status: agentQuestions.answerDeliveryStatus })
      .from(agentQuestions)
      .where(eq(agentQuestions.id, claim.id))
    return authoritative?.status === 'delivered' ? 'delivered' : 'retry'
  } catch (error) {
    if (error instanceof WorkStreamParkedDeliveryError) return holdForAdmission(claim)
    if (error instanceof BorrowedInboxAgentBusyError || error instanceof BorrowedInboxDeliveryDeferredError) {
      await db
        .update(agentQuestions)
        .set({
          answerDeliveryStatus: 'pending',
          answerDeliveryNextAttemptAt: new Date(now.getTime() + QUESTION_ANSWER_DELIVERY_INTERVAL_MS),
          answerDeliveryClaimToken: null,
          answerDeliveryClaimedAt: null,
          answerDeliveryLastError: null,
        })
        .where(
          and(
            eq(agentQuestions.id, claim.id),
            eq(agentQuestions.answerDeliveryGeneration, claim.generation),
            eq(agentQuestions.answerDeliveryStatus, 'delivering'),
            eq(agentQuestions.answerDeliveryClaimToken, claim.token)
          )
        )
      return 'retry'
    }
    if (error instanceof FlowWaitSupersededError) {
      // The attempt stopped running between routing and acceptance: route again, so the answer is
      // passed on rather than dropped. Only an ended stream refuses it.
      if (!(error instanceof FlowWaitStreamEndedError)) {
        const rerouted = await resolveQuestionAnswerRoute(db, row)
        if (rerouted.kind === 'forward') return forwardClaim(claim, row, rerouted.forward, now)
        if (rerouted.kind === 'refuse') return refuseClaim(claim, row, rerouted.error, now)
      }
      return refuseClaim(claim, row, error, now)
    }
    log.warn(`Answer delivery for question ${claim.id.slice(0, 8)} will be retried:`, error)
    const failed = await settleFailure(claim, error, now)
    if (failed) {
      eventEmitter.emit('agent-question.delivery-failed', {
        questionId: row.id,
        agentId: row.agentId,
        squadId: row.squadId,
      })
      await alertTerminalFailure(row.id)
    }
    return failed ? 'failed' : 'retry'
  }
}

/**
 * Whether this answer's receipt was accepted by an admission batch that carried this very answer row.
 * A receipt under the same client id for any other payload is not trusted (the send then refuses it).
 */
async function acceptedInAdmissionBatch(agentId: string, clientId: string, inboxId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: messages.id })
    .from(chatSendReceipts)
    .innerJoin(messages, and(eq(messages.id, chatSendReceipts.messageId), eq(messages.agentId, agentId)))
    .where(
      and(
        eq(chatSendReceipts.agentId, agentId),
        eq(chatSendReceipts.clientId, clientId),
        eq(chatSendReceipts.state, 'accepted'),
        sql`${messages.metadata}->'inboxMessageIds' @> ${JSON.stringify([inboxId])}::jsonb`
      )
    )
    .limit(1)
  return Boolean(row)
}

/**
 * The asking agent's work stream is parked: nothing automatic may start it. The answer stays in its
 * inbox and in the stream's arrivals ledger (the chat shows it as received and waiting), and this
 * protocol stops retrying until the stream is admitted. No attempt is counted. The question itself was
 * closed when it was answered.
 */
async function holdForAdmission(claim: { id: string; generation: number; token: string }): Promise<'retry'> {
  await db
    .update(agentQuestions)
    .set({
      answerDeliveryStatus: 'pending',
      answerDeliveryNextAttemptAt: null,
      answerDeliveryClaimToken: null,
      answerDeliveryClaimedAt: null,
      answerDeliveryLastError: ANSWER_HELD_FOR_ADMISSION,
    })
    .where(
      and(
        eq(agentQuestions.id, claim.id),
        eq(agentQuestions.answerDeliveryGeneration, claim.generation),
        eq(agentQuestions.answerDeliveryStatus, 'delivering'),
        eq(agentQuestions.answerDeliveryClaimToken, claim.token)
      )
    )
  return 'retry'
}

/**
 * Admission released the stream these agents are bound to: deliver their held answers now. The
 * admission batch usually carried them already; this settles each by its receipt, or delivers one the
 * batch could not carry.
 */
export async function releaseHeldAnswers(agentIds: string[]): Promise<void> {
  if (!agentIds.length) return
  const held = await db
    .select({ id: agentQuestions.id })
    .from(agentQuestions)
    .where(
      and(
        inArray(agentQuestions.agentId, agentIds),
        eq(agentQuestions.status, 'answered'),
        eq(agentQuestions.answerDeliveryStatus, 'pending'),
        isNull(agentQuestions.answerDeliveryNextAttemptAt),
        eq(agentQuestions.answerDeliveryLastError, ANSWER_HELD_FOR_ADMISSION)
      )
    )
  for (const { id } of held) await reconcileQuestionAnswerDeliveriesOnce({ questionId: id })
}

/**
 * A refused answer fails the same way on every retry, so it is terminal at once. An ended stream's
 * refusal keeps its existing behavior (the Action Center card is the notice); an answer nobody can
 * receive also raises the operator alert, as the asker-stopped failure did before it was routed.
 */
async function refuseClaim(
  claim: { id: string; generation: number; token: string },
  row: AgentQuestionRow,
  error: FlowWaitSupersededError | AnswerNoRecipientError,
  now: Date
): Promise<'failed'> {
  const failed = await settleFailure(claim, error, now, true)
  eventEmitter.emit('agent-question.delivery-failed', {
    questionId: row.id,
    agentId: row.agentId,
    squadId: row.squadId,
  })
  if (failed && error instanceof AnswerNoRecipientError) await alertTerminalFailure(row.id)
  return 'failed'
}

/**
 * Pass the answer to the recipients chosen by resolveQuestionAnswerRoute, each as an ordinary inbox
 * message that says who asked and why it came to them, then settle the question as delivered with
 * the forward recorded. The asking attempt is never reopened or re-run. Each message has a stable
 * idempotency key, so a retry after a crash adopts the messages already written.
 */
async function forwardClaim(
  claim: { id: string; generation: number; token: string },
  row: AgentQuestionRow,
  route: ForwardRoute,
  now: Date
): Promise<'delivered' | 'failed' | 'retry'> {
  const { askerLabel, ...planned } = route
  const forward: AgentQuestionAnswerForward = { ...planned, forwardedAt: now.toISOString() }
  try {
    const sent: string[] = []
    for (const recipient of forward.recipients) {
      const { message } = await InboxMessage.sendOnce(
        {
          recipientType: 'agent',
          recipientId: recipient.agentId,
          senderType: 'user',
          senderId: row.answeredByUserId ?? undefined,
          subject: recipient.role === 'asker' ? 'Answer to your question' : `Answer to a question ${askerLabel} asked`,
          content: `${forwardedAnswerNote(forward, askerLabel, recipient)}\n\n${answerContent(row)}`,
          // The asker is told when it is next free; current work is steered like any answer.
          deliveryMode: recipient.role === 'asker' ? 'follow-up' : 'steer',
          metadata: {
            source: QUESTION_ANSWER_FORWARD_INBOX_SOURCE,
            questionId: row.id,
            askingAgentId: row.agentId,
            workStreamId: forward.workStreamId,
            originAttemptId: forward.originAttemptId,
            forwardReason: forward.reason,
          },
        },
        `agent-question-answer:v1:${row.id}:forward:${recipient.agentId}`
      )
      sent.push(message.id)
    }
    const settled = await db.transaction(async (tx) => {
      const [question] = await tx
        .update(agentQuestions)
        .set({
          answerDeliveryStatus: 'delivered',
          answerDeliveryClaimToken: null,
          answerDeliveryClaimedAt: null,
          answerDeliveryNextAttemptAt: null,
          answerDeliveryLastError: null,
          answerDeliveryInboxMessageId: sent[0] ?? null,
          answerDeliveryForward: forward,
          answerDeliveredAt: now,
        })
        .where(
          and(
            eq(agentQuestions.id, claim.id),
            eq(agentQuestions.answerDeliveryGeneration, claim.generation),
            eq(agentQuestions.answerDeliveryStatus, 'delivering'),
            eq(agentQuestions.answerDeliveryClaimToken, claim.token)
          )
        )
        .returning({ id: agentQuestions.id })
      if (!question) return false
      // A copy addressed to the asking attempt before it stopped running is never delivered (the
      // attempt is not current); close it so it does not linger unread.
      await tx
        .update(inbox)
        .set({ readAt: now })
        .where(and(eq(inbox.idempotencyKey, `agent-question-answer:v1:${row.id}`), isNull(inbox.readAt)))
      return true
    })
    if (settled) return 'delivered'
    const [authoritative] = await db
      .select({ status: agentQuestions.answerDeliveryStatus })
      .from(agentQuestions)
      .where(eq(agentQuestions.id, claim.id))
    return authoritative?.status === 'delivered' ? 'delivered' : 'retry'
  } catch (error) {
    log.warn(`Forwarding the answer to question ${claim.id.slice(0, 8)} will be retried:`, error)
    const failed = await settleFailure(claim, error, now)
    if (failed) {
      eventEmitter.emit('agent-question.delivery-failed', {
        questionId: row.id,
        agentId: row.agentId,
        squadId: row.squadId,
      })
      await alertTerminalFailure(row.id)
    }
    return failed ? 'failed' : 'retry'
  }
}

/**
 * An accepted chat receipt (with both persisted identities) and the original answer inbox row
 * prove agent-send acceptance. An inbox row or unread/read flag alone does NOT prove delivery.
 * Reconcile terminal failures without a new send: a late/failed settlement can outlive acceptance.
 */
export async function reconcileAcceptedQuestionAnswerFailuresOnce(
  questionId?: string,
  now = new Date()
): Promise<number> {
  const scanCursor = questionId ? null : failedDeliveryScanCursor
  const candidates = await db
    .select({
      question: agentQuestions,
      answerInbox: inbox,
      requestHash: chatSendReceipts.requestHash,
      messageId: chatSendReceipts.messageId,
      executionId: chatSendReceipts.executionId,
    })
    .from(agentQuestions)
    .innerJoin(
      chatSendReceipts,
      and(
        eq(chatSendReceipts.agentId, agentQuestions.agentId),
        eq(
          chatSendReceipts.clientId,
          sql<string>`'agent-question-answer:v1:' || ${agentQuestions.id}::text || ':inbox'`
        ),
        eq(chatSendReceipts.state, 'accepted'),
        isNotNull(chatSendReceipts.messageId),
        isNotNull(chatSendReceipts.executionId)
      )
    )
    .innerJoin(
      inbox,
      and(
        eq(inbox.idempotencyKey, sql<string>`'agent-question-answer:v1:' || ${agentQuestions.id}::text`),
        eq(inbox.recipientType, 'agent'),
        eq(inbox.recipientId, sql<string>`${agentQuestions.agentId}::text`)
      )
    )
    .where(
      and(
        eq(agentQuestions.status, 'answered'),
        eq(agentQuestions.answerDeliveryStatus, 'failed'),
        ...(questionId ? [eq(agentQuestions.id, questionId)] : scanCursor ? [gt(agentQuestions.id, scanCursor)] : [])
      )
    )
    .orderBy(asc(agentQuestions.id))
    .limit(QUESTION_ANSWER_DELIVERY_BATCH_SIZE)
  if (!questionId && failedDeliveryScanCursor === scanCursor) {
    failedDeliveryScanCursor = candidates.at(-1)?.question.id ?? null
  }
  let delivered = 0
  for (const candidate of candidates) {
    const question = candidate.question
    const answerInbox = candidate.answerInbox
    // An accepted receipt for the same predictable client ID is not enough: bind the
    // inbox contents, prepared prompt and request hash to the saved answer.
    const metadata = answerInbox.metadata as { source?: string; questionId?: string } | null
    if (
      answerInbox.senderType !== 'user' ||
      answerInbox.senderId !== question.answeredByUserId ||
      answerInbox.subject !== 'Answer to your question' ||
      !isAnswerContent(answerInbox.content, question) ||
      answerInbox.deliveryMode !== 'steer' ||
      metadata?.source !== QUESTION_ANSWER_INBOX_SOURCE ||
      metadata.questionId !== question.id
    )
      continue
    const delivery = prepareInboxDelivery([new InboxMessage(answerInbox)], 'steer', 'steer')
    const clientId = `agent-question-answer:v1:${question.id}:inbox`
    const hashes = chatSendRequestHashes({
      agentId: question.agentId,
      clientId,
      content: delivery.prompt,
      imageIds: delivery.imageIds,
      deliveryMode: 'steer',
    })
    if (candidate.requestHash !== hashes.current && candidate.requestHash !== hashes.legacy) continue
    const [boundMessage] = await db
      .select({ content: messages.content, metadata: messages.metadata })
      .from(messages)
      .where(and(eq(messages.id, candidate.messageId!), eq(messages.agentId, question.agentId)))
    const [boundExecution] = await db
      .select({ id: executions.id })
      .from(executions)
      .where(and(eq(executions.id, candidate.executionId!), eq(executions.agentId, question.agentId)))
    const messageMetadata = boundMessage?.metadata as {
      executionId?: string
      inboxMessageIds?: string[]
      imageIds?: string[]
      deliveryMode?: string
    } | null
    if (
      !boundExecution ||
      boundMessage?.content !== delivery.prompt ||
      messageMetadata?.executionId !== candidate.executionId ||
      messageMetadata?.deliveryMode !== 'steer' ||
      JSON.stringify(messageMetadata?.inboxMessageIds) !== JSON.stringify([answerInbox.id]) ||
      JSON.stringify(messageMetadata?.imageIds ?? []) !== JSON.stringify(delivery.imageIds)
    )
      continue
    const updated = await db.transaction(async (tx) => {
      const [settled] = await tx
        .update(agentQuestions)
        .set({
          answerDeliveryStatus: 'delivered',
          answerDeliveryClaimToken: null,
          answerDeliveryClaimedAt: null,
          answerDeliveryNextAttemptAt: null,
          answerDeliveryLastError: null,
          answerDeliveryInboxMessageId: answerInbox.id,
          answerDeliveryMessageId: candidate.messageId,
          answerDeliveryExecutionId: candidate.executionId,
          answerDeliveredAt: now,
        })
        .where(
          and(
            eq(agentQuestions.id, question.id),
            eq(agentQuestions.status, 'answered'),
            eq(agentQuestions.answerDeliveryStatus, 'failed'),
            eq(agentQuestions.answerDeliveryGeneration, question.answerDeliveryGeneration)
          )
        )
        .returning({ id: agentQuestions.id })
      if (settled) await tx.update(inbox).set({ deliveredAt: now }).where(eq(inbox.id, answerInbox.id))
      return Boolean(settled)
    })
    if (updated) delivered++
  }
  return delivered
}

export async function reconcileQuestionAnswerDeliveriesOnce(
  options: ReconcileQuestionAnswerDeliveriesOptions = {}
): Promise<{ processed: number; delivered: number; failed: number }> {
  const now = options.now ?? new Date()
  const reconciled = await reconcileAcceptedQuestionAnswerFailuresOnce(options.questionId, now)
  const claims = await claimDueDeliveries(now, options.questionId)
  let delivered = reconciled
  let failed = 0
  for (const claim of claims) {
    const result = await deliverClaim(claim, now, options.testHooks)
    if (result === 'delivered') delivered += 1
    if (result === 'failed') failed += 1
  }
  return { processed: claims.length, delivered, failed }
}

export function drainQuestionAnswerDeliverySoon(questionId: string): void {
  const drain = reconcileQuestionAnswerDeliveriesOnce({ questionId })
    .catch((error) => log.warn(`Inline answer delivery drain failed for question ${questionId.slice(0, 8)}:`, error))
    .finally(() => inlineDrains.delete(drain))
  inlineDrains.add(drain)
}

export async function waitForQuestionAnswerDeliveryDrains(): Promise<void> {
  await Promise.all([...inlineDrains])
}

export function startQuestionAnswerDeliverySweep(): void {
  if (runner) return
  runner = createPeriodicRunner({
    name: 'question-answer-delivery',
    intervalMs: QUESTION_ANSWER_DELIVERY_INTERVAL_MS,
    runImmediately: true,
    task: async () => {
      const { reconcileTerminatedAgentQuestionsOnce } = await import('./questions')
      await reconcileTerminatedAgentQuestionsOnce()
      await reconcileQuestionAnswerDeliveriesOnce()
      await reconcileQuestionDeliveryFailureAlertsOnce()
    },
  })
  runner.start()
}

export async function stopQuestionAnswerDeliverySweep(): Promise<void> {
  if (!runner) return
  await runner.stop()
  runner = null
}
