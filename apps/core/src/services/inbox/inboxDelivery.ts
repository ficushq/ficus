import { createHash } from 'node:crypto'
import { and, eq, inArray, isNull, or } from 'drizzle-orm'
import { z } from 'zod'
import { db, chatSendReceipts, inbox, workStreamArrivals } from '../../db'
import {
  parseQuestionAnswerCardData,
  QUESTION_ANSWER_INBOX_SOURCE,
  type DeliveryMode,
  type QuestionAnswerCardData,
} from '@ficus/shared'
import { createLogger } from '../../lib/infra/logger'
import { githubOutputPass, withGitHubOutputPass, withGitHubCandidate } from '../integrations/github/feedback-pass'
import { readOutputCandidate, readOutputInbox } from '../integrations/github/feedback-pass-read'
import { selectGitHubInboxPage } from '../integrations/github/feedback-inbox'
import { fitOneTurn, sendsWithReceipt } from '../integrations/outputs/late-delivery'
import { Agent, ReceiptAliasTakenError } from '../../entities/Agent'
import type { PreparedOutputDelivery } from '../integrations/outputs/runtime'
import {
  findLegacyInboxAcceptance,
  legacyAssignmentInboxScope,
  legacyAssignmentInboxStreamId,
  legacyInboxAcceptanceKey,
} from '../workflows/legacy-assignment-receipt'
import {
  formatInboxMessageSenderForPeople,
  formatInboxMessages,
  InboxMessage,
  isInboxMessageWakeEligible,
} from '../../entities/InboxMessage'

const log = createLogger('inbox-delivery')

/**
 * `githubMessageIds` names GitHub notices the caller just persisted for this agent. They join the
 * pass's selected cohort (each still charged as one WORK unit) instead of waiting a tick when the
 * ordinary cohort was selected earlier in the same pass. It never widens to a mailbox sweep.
 */
export async function deliverInboxMessagesToAgent(
  agentId: string,
  githubMessageIds: string[] = [],
  admission?: AdmissionBatch
): Promise<void> {
  return withGitHubOutputPass(() => deliverInboxInPass(agentId, githubMessageIds, admission))
}

/**
 * An admission batch for one recipient (services/work-streams/admission-batch.ts): its pending mail
 * and the code-host events prepared for it travel as one turn, readmission notice first.
 */
export interface AdmissionBatch {
  workStreamId: string
  prepared: PreparedOutputDelivery[]
  /**
   * Answers held for the agent while parked. Only the answer protocol delivers an answer row, so each
   * joins the batch under that protocol's own receipt, which then settles the question by it.
   */
  answers?: Array<{ inboxId: string; questionId: string }>
}

async function deliverInboxInPass(
  agentId: string,
  githubMessageIds: string[],
  admission?: AdmissionBatch
): Promise<void> {
  const { pausedWorkStreamForAgent } = await import('../work-streams/pause')
  const paused = await pausedWorkStreamForAgent(agentId)
  const agent = await Agent.mustFind(agentId)
  const cohort = githubOutputPass()?.ordinary
  const selected = cohort ? (cohort.get(agent.id) ?? []) : (await selectGitHubInboxPage(agent.id)).map((row) => row.id)
  const ids = [...new Set([...selected, ...githubMessageIds.filter((id) => z.uuid().safeParse(id).success)])]
  cohort?.delete(agent.id)
  const { renewKnownGitHubOutputs } = await import('../integrations/github/feedback-renewal')
  const late: Array<{ message: InboxMessage; eventId: string }> = []
  for (const id of ids) {
    await withGitHubCandidate(async () => {
      if (paused) return
      const row = await readOutputInbox(db, id)
      if (!row || row.recipientId !== agent.id || row.readAt || row.deliveredAt) return
      const eventId = row.metadata?.integrationEventId
      if (typeof eventId !== 'string' || !z.uuid().safeParse(eventId).success) return
      const clientId = `github-feedback:${eventId}:${id}`
      const [receipt] = await db
        .select({
          messageId: chatSendReceipts.messageId,
          executionId: chatSendReceipts.executionId,
          acceptedAt: chatSendReceipts.acceptedAt,
        })
        .from(chatSendReceipts)
        .where(
          and(
            eq(chatSendReceipts.agentId, agent.id),
            eq(chatSendReceipts.clientId, clientId),
            eq(chatSendReceipts.state, 'accepted')
          )
        )
      if (!receipt?.messageId || !receipt.executionId || !receipt.acceptedAt) {
        const event = await readOutputCandidate(db, eventId)
        if (!event || event.integration !== 'github') return
        await renewKnownGitHubOutputs([eventId])
        if (row.metadata?.late) {
          late.push({ message: new InboxMessage(row), eventId })
          return
        }
      }
      await acceptGitHubNotification(agent, new InboxMessage(row), eventId)
    }, undefined)
  }
  await acceptLateGitHubNotifications(agent, late)
  // Ordinary non-GitHub mail keeps its existing batching/lifecycle behavior. GitHub bodies
  // must never be materialized by this unbounded legacy mailbox query.
  const pending = await InboxMessage.listUndeliveredUnread('agent', agent.id, true)
  const { isCurrentFlowMessage } = await import('../workflows/execution')
  const mailbox: InboxMessage[] = []
  const scoped: InboxMessage[] = []

  // Observer mail is informational, never a lifecycle wake. Recheck at delivery:
  // an agent may have been stopped/deleted or lost access after the terminal commit.
  const hasObserverMail = pending.some((message) => message.metadata?.source === 'work-stream-observer')
  const latest = hasObserverMail ? await agent.getLatestExecution() : null
  for (const message of pending) {
    if (message.metadata?.source === 'work-stream-observer') {
      const { hasPermission } = await import('../rbac/permissions')
      const squadId = message.metadata.squadId
      if (
        agent.pendingDormancyAt ||
        ['terminated', 'dormant', 'waiting-input'].includes(agent.status) ||
        (latest && ['stopping', 'stopped', 'failed'].includes(latest.status)) ||
        typeof squadId !== 'string' ||
        agent.squadId !== squadId ||
        !(await hasPermission(
          { type: 'agent', agentId: agent.id, squadId: agent.squadId },
          'workstreams:read',
          squadId
        ))
      ) {
        await message.markAsRead()
        continue
      }
    }
    if (message.metadata?.source === 'work-stream-observer') {
      // A stable chat receipt, rather than a pre-send deliveredAt claim, closes
      // both crash windows: before acceptance and after acceptance before ack.
      // Keep the mode/payload stable even if the conversation becomes active.
      const delivery = prepareInboxDelivery([message], 'follow-up', 'follow-up', agent.agentTypeId)
      try {
        const result = await agent.sendMessage(delivery.prompt, {
          deliveryMode: 'follow-up',
          metadata: { ...delivery.metadata, clientId: `work-stream-observer:${message.id}` },
        })
        if (result.success) await message.update({ deliveredAt: new Date() })
      } catch {
        // The committed inbox row remains pending; receipt replay is safe.
      }
      continue
    }
    const legacyStreamId = legacyAssignmentInboxStreamId(message)
    if (legacyStreamId) {
      const acceptedAt = await findLegacyInboxAcceptance(db, agent.id, legacyStreamId, message.id)
      if (acceptedAt) {
        await message.update({ deliveredAt: acceptedAt })
        continue
      }
      const scope = await legacyAssignmentInboxScope(db, message, agent.id)
      if (scope.kind === 'held') continue
      if (scope.kind === 'borrowed') {
        if (!admission || scope.context.workStreamId === admission.workStreamId) scoped.push(message)
        continue
      }
    }
    const exactWake =
      message.metadata?.source === 'work-stream-stack' ||
      (message.metadata?.source === 'work-stream-continuation' && message.metadata.attemptId != null) ||
      (message.metadata?.source === 'workflow-wait-resolution' &&
        message.metadata.recoveryId &&
        message.metadata.attemptId != null)
    if (exactWake && (await agent.hasAcceptedClientSend(legacyInboxAcceptanceKey(message.id)))) {
      await message.update({ deliveredAt: new Date() })
      continue
    }
    if (!paused && (await isCurrentFlowMessage(message))) {
      if (exactWake) {
        if (!admission || message.metadata?.workStreamId === admission.workStreamId) scoped.push(message)
      } else mailbox.push(message)
    }
  }
  // Do not blend two scoped receipts, or steer one into an unrelated turn.
  // Receipt aliases make a retry after acceptance settle the same inbox row.
  for (const item of scoped.toSorted(
    (left, right) => left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id)
  )) {
    const result = await deliverInboxBatch(
      agent,
      item.deliveryMode,
      [item],
      item.deliveryMode,
      new Map([[item.id, legacyInboxAcceptanceKey(item.id)]])
    )
    if (result === 'delivered') break
  }
  if (admission) return deliverAdmissionBatchTo(agent, mailbox, admission)
  const messages = oneWorkflowAssignmentScope(mailbox)
  if (messages.length === 0) return
  if (agent.status === 'terminated') return
  if (agent.status === 'dormant' && !messages.some(isInboxMessageWakeEligible)) return
  // On a parked stream only the person's Assistant's own mail got this far. It is the person speaking
  // through it, so it is sent as a person's turn, as their chat would be: a turn pickup holds is set
  // aside, never joined (services/work-streams/parked-crew.ts). Steer and follow-up keep their meaning.
  const { isOwnersAssistantMail, parkedFlowStreamForAgent } = await import('../work-streams/parked-crew')
  const personChat = messages.every(isOwnersAssistantMail) && Boolean(await parkedFlowStreamForAgent(agent.id))

  const activeExecution = await agent.getActiveExecution()
  // Keep resume instructions durable and unclaimed until the interrupted turn
  // has settled; steering them into a stopping session could lose the resume.
  if (
    activeExecution?.status === 'stopping' &&
    messages.some((message) => (message.metadata as { workStreamResume?: boolean } | null)?.workStreamResume)
  )
    return
  if (!activeExecution) {
    const inboxDeliveryMode = messages.every((message) => message.deliveryMode === messages[0].deliveryMode)
      ? messages[0].deliveryMode
      : 'steer'
    await deliverInboxBatch(agent, inboxDeliveryMode, messages, 'steer', undefined, personChat)
    return
  }

  const steer = messages.filter((message) => message.deliveryMode === 'steer')
  const followUp = messages
    .filter((message) => message.deliveryMode === 'follow-up')
    .toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())

  if (steer.length > 0) await deliverInboxBatch(agent, 'steer', steer, 'steer', undefined, personChat)

  // Pi processes follow-ups one turn at a time, so preserve one inbox message
  // per SDK queued follow-up. This lets pending DB rows, delivery claims, and
  // session_message_persisted confirmations advance in the same unit/order the
  // SDK consumes them.
  for (const message of followUp) {
    await deliverInboxBatch(agent, 'follow-up', [message], 'follow-up', undefined, personChat)
  }
}

async function deliverInboxBatch(
  agent: Agent,
  batchMode: DeliveryMode,
  messages: InboxMessage[],
  effectiveMode: DeliveryMode,
  /** Each item's own receipt, accepted with the batch (see Agent `receiptAliases`). */
  receiptAliases?: Map<string, string>,
  /** The batch is a person's own words to the agent (see Agent `personChat`). */
  personChat = false
): Promise<'delivered' | 'alias-taken' | 'failed'> {
  if (messages.length === 0) return 'failed'

  const deliveredAt = new Date()
  // Rows with their own receipt (code-host events) are never claimed: they settle by that receipt,
  // accepted with this batch. Everything else is claimed as usual.
  const receipted = messages.filter((message) => receiptAliases?.has(message.id))
  const claimed = await InboxMessage.claimForDelivery(
    messages.filter((message) => !receiptAliases?.has(message.id)),
    deliveredAt
  )
  const included = new Set([...claimed, ...receipted].map((message) => message.id))
  const claimedMessages = [
    ...claimed,
    ...receipted.filter((message) => !claimed.some((row) => row.id === message.id)),
  ].toSorted(
    (a, b) =>
      messages.findIndex((message) => message.id === a.id) - messages.findIndex((message) => message.id === b.id)
  )
  if (!claimedMessages.length || !included.size) return 'failed'

  const delivery = prepareInboxDelivery(claimedMessages, batchMode, effectiveMode, agent.agentTypeId)
  const aliases = receipted.map((message) => receiptAliases!.get(message.id)!)
  const clientId = aliases.length
    ? `work-stream-admission:${createHash('sha256')
        .update(claimedMessages.map((message) => message.id).join(','))
        .digest('hex')
        .slice(0, 40)}`
    : undefined

  // As the chat routes stamp a person's message: where the stream stands, and to keep the turn to
  // answering (services/chat/parked-chat-note.ts).
  const parkedWorkStream = personChat
    ? await (await import('../work-streams/parked-crew')).parkedChatContext(agent.id)
    : null
  try {
    const result = await agent.sendMessage(delivery.prompt, {
      deliveryMode: effectiveMode,
      metadata: {
        ...delivery.metadata,
        ...(clientId ? { clientId } : {}),
        ...(parkedWorkStream ? { parkedWorkStream } : {}),
      },
      ...(delivery.imageIds.length ? { imageIds: delivery.imageIds } : {}),
      ...(aliases.length ? { receiptAliases: aliases } : {}),
      ...(personChat ? { personChat: true } : {}),
    })
    if (!result.success) {
      throw new Error(`Agent.sendMessage returned success=false (status: ${result.status})`)
    }
  } catch (error) {
    await InboxMessage.resetDeliveryClaim(claimed, deliveredAt)
    return error instanceof ReceiptAliasTakenError ? 'alias-taken' : 'failed'
  }
  // Settled like an event accepted on its own; the delivery itself settles on the next pass.
  if (receipted.length)
    await db
      .update(inbox)
      .set({ deliveredAt })
      .where(
        and(
          inArray(
            inbox.id,
            receipted.map((message) => message.id)
          ),
          isNull(inbox.deliveredAt)
        )
      )
  return 'delivered'
}

/**
 * One recipient's admission turn: the readmission notice (and any other step assignment for the
 * stream) first, then everything else in the order it arrived. Code-host events prepared for the
 * agent join the batch; their own receipts are accepted with it. If one of them was accepted on its
 * own meanwhile, the batch is rebuilt once without it.
 */
async function deliverAdmissionBatchTo(agent: Agent, mailbox: InboxMessage[], admission: AdmissionBatch) {
  if (agent.status === 'terminated') return
  // Only this stream's mail travels in its admission turn. The rest of the mailbox stays pending,
  // with its own delivery mode, for the ordinary path: the flow dispatch that follows admission
  // delivers it when the agent's attempt has no open wait, otherwise the agent's next inbox wake does.
  const recorded = mailbox.length
    ? new Set(
        (
          await db
            .select({ id: workStreamArrivals.inboxMessageId })
            .from(workStreamArrivals)
            .where(
              and(
                eq(workStreamArrivals.workStreamId, admission.workStreamId),
                inArray(
                  workStreamArrivals.inboxMessageId,
                  mailbox.map((message) => message.id)
                )
              )
            )
        ).map((row) => row.id)
      )
    : new Set<string | null>()
  const current = mailbox.filter(
    (message) => recorded.has(message.id) || message.metadata?.workStreamId === admission.workStreamId
  )
  // As below: never steer a resume into a turn that is stopping; the ordinary path retries it.
  const activeExecution = await agent.getActiveExecution()
  if (
    activeExecution?.status === 'stopping' &&
    current.some((message) => (message.metadata as { workStreamResume?: boolean } | null)?.workStreamResume)
  )
    return
  const { isCurrentFlowMessage } = await import('../workflows/execution')
  for (let attempt = 0; attempt < 2; attempt++) {
    const messages = [...current]
    const aliases = new Map<string, string>()
    for (const row of admission.prepared) {
      const clientId = `integration-output:${row.deliveryId}:${row.inboxId}`
      if (await agent.hasAcceptedClientSend(clientId)) continue
      const stored = await readOutputInbox(db, row.inboxId)
      if (!stored || stored.recipientId !== agent.id || stored.readAt || stored.deliveredAt) continue
      const message = new InboxMessage(stored)
      if (!(await isCurrentFlowMessage(message))) continue
      messages.push(message)
      aliases.set(message.id, clientId)
    }
    for (const answer of admission.answers ?? []) {
      const clientId = `agent-question-answer:v1:${answer.questionId}:inbox`
      if (await agent.hasAcceptedClientSend(clientId)) continue
      const [stored] = await db.select().from(inbox).where(eq(inbox.id, answer.inboxId))
      if (!stored || stored.recipientId !== agent.id || stored.readAt || stored.deliveredAt) continue
      if (stored.metadata?.source !== QUESTION_ANSWER_INBOX_SOURCE || stored.metadata.questionId !== answer.questionId)
        continue
      const message = new InboxMessage(stored)
      if (!(await isCurrentFlowMessage(message))) continue
      messages.push(message)
      aliases.set(message.id, clientId)
    }
    if (!messages.length) return
    // The same wake rule as the ordinary path: a dormant agent is woken only by wake-eligible mail.
    if (agent.status === 'dormant' && !messages.some(isInboxMessageWakeEligible)) return
    const ordered = await admissionOrdered(admission.workStreamId, messages)
    const batch = oneWorkflowAssignmentScope(ordered)
    if ((await deliverInboxBatch(agent, 'steer', batch, 'steer', aliases)) !== 'alias-taken') return
  }
}

/** Preserve ordinary mail batching for one workflow scope and leave other assignments pending. */
function oneWorkflowAssignmentScope(messages: InboxMessage[]): InboxMessage[] {
  const assignment = messages.find((item) => item.metadata?.source === 'workflow')?.metadata
  if (!assignment) return messages
  return messages.filter(
    (item) =>
      item.metadata?.source !== 'workflow' ||
      (item.metadata.workStreamId === assignment.workStreamId && item.metadata.attemptId === assignment.attemptId)
  )
}

async function admissionOrdered(workStreamId: string, messages: InboxMessage[]): Promise<InboxMessage[]> {
  const deliveryOf = (message: InboxMessage) =>
    message.metadata?.source === 'integration-output' && typeof message.metadata.integrationDeliveryId === 'string'
      ? message.metadata.integrationDeliveryId
      : undefined
  const deliveryIds = messages.flatMap((message) => deliveryOf(message) ?? [])
  const arrivals = await db
    .select({
      inboxMessageId: workStreamArrivals.inboxMessageId,
      integrationDeliveryId: workStreamArrivals.integrationDeliveryId,
      arrivedAt: workStreamArrivals.arrivedAt,
    })
    .from(workStreamArrivals)
    .where(
      or(
        inArray(
          workStreamArrivals.inboxMessageId,
          messages.map((message) => message.id)
        ),
        deliveryIds.length ? inArray(workStreamArrivals.integrationDeliveryId, deliveryIds) : undefined
      )
    )
  const arrivedAt = new Map<string, number>()
  for (const row of arrivals) {
    const key = row.inboxMessageId ?? row.integrationDeliveryId
    if (key) arrivedAt.set(key, row.arrivedAt.getTime())
  }
  const rank = (message: InboxMessage) => {
    const assignment = message.metadata?.source === 'workflow' && message.metadata.workStreamId === workStreamId
    const at = arrivedAt.get(deliveryOf(message) ?? message.id) ?? message.createdAt.getTime()
    return { assignment, at }
  }
  return messages.toSorted((a, b) => {
    const left = rank(a)
    const right = rank(b)
    if (left.assignment !== right.assignment) return left.assignment ? -1 : 1
    return left.at - right.at || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)
  })
}

/** `recipientAgentTypeId` tailors the prompt to the recipient (see formatInboxMessages). */
export function prepareInboxDelivery(
  messages: InboxMessage[],
  batchMode: DeliveryMode,
  effectiveMode: DeliveryMode,
  recipientAgentTypeId?: string | null
) {
  return {
    prompt: formatInboxMessages(messages, { recipientAgentTypeId }),
    imageIds: messages.flatMap((message) => {
      const value = message.metadata?.imageIds
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
    }),
    metadata: {
      source: 'inbox' as const,
      deliveryMode: effectiveMode,
      inboxDeliveryMode: batchMode,
      inboxMessageIds: messages.map((message) => message.id),
      wakeEligible: messages.some(isInboxMessageWakeEligible),
      inboxMessageSummaries: messages.map((message) => {
        const meta = (message.metadata ?? {}) as { workStreamId?: string; squadId?: string }
        return {
          id: message.id,
          senderType: message.senderType,
          senderId: message.senderId,
          subject: message.subject,
          preview: message.content.slice(0, 160),
          senderDisplay: formatInboxMessageSenderForPeople(message),
          ...(effectiveMode === 'follow-up' ? { deferredUntil: 'next-turn' as const } : {}),
          ...(meta.workStreamId ? { workStreamId: meta.workStreamId } : {}),
          ...(meta.squadId ? { squadId: meta.squadId } : {}),
          ...questionAnswerSummary(message),
        }
      }),
    },
  }
}

/**
 * The structured answer card for an ask_human answer delivered back to the asking agent. Only the
 * server-written answer row (its idempotency key is never client-supplied) qualifies, so a client
 * cannot forge an answer card through inbox metadata. The answerer's display name comes from the
 * server-derived sender. Not part of the prompt or its request hash.
 */
export function questionAnswerSummary(message: InboxMessage): { questionAnswer?: QuestionAnswerCardData } {
  const meta = message.metadata ?? {}
  if (meta.source !== QUESTION_ANSWER_INBOX_SOURCE || message.senderType !== 'user') return {}
  const data = parseQuestionAnswerCardData(meta.questionAnswer)
  if (!data || data.questionId !== meta.questionId) return {}
  if (message.idempotencyKey !== `agent-question-answer:v1:${data.questionId}`) return {}
  const senderName = (meta.sender as { name?: unknown } | undefined)?.name
  return {
    questionAnswer: { ...data, ...(typeof senderName === 'string' && senderName ? { answeredBy: senderName } : {}) },
  }
}

/** Notices that arrived late together are read in one turn, each settled by its own receipt. */
async function acceptLateGitHubNotifications(agent: Agent, late: Array<{ message: InboxMessage; eventId: string }>) {
  const first = late[0]
  if (!first) return
  if (late.length === 1) return acceptGitHubNotification(agent, first.message, first.eventId)
  if (agent.status === 'terminated') return
  const sendId = (item: (typeof late)[number]) => `github-feedback:${item.eventId}:${item.message.id}`
  try {
    const started = await sendsWithReceipt(agent.id, late.map(sendId))
    const { isCurrentFlowMessage } = await import('../workflows/execution')
    const current: typeof late = []
    for (const item of late) {
      if (started.has(sendId(item))) await acceptGitHubNotification(agent, item.message, item.eventId)
      else if (await isCurrentFlowMessage(item.message)) current.push(item)
    }
    // As for every other delivery: a dormant agent is woken only by wake-eligible mail.
    if (agent.status === 'dormant' && !current.some((item) => isInboxMessageWakeEligible(item.message))) return
    const batch = fitOneTurn(current, (item) => item.message.content.length)
    const result = await deliverInboxBatch(
      agent,
      'steer',
      batch.map((item) => item.message),
      'steer',
      new Map(batch.map((item) => [item.message.id, sendId(item)]))
    )
    if (result === 'delivered') return
  } catch (error) {
    log.warn(`Late GitHub notices for agent ${agent.id} were not delivered together`, error)
  }
  // Still pending. As in the single delivery, one that lost its authority must not hold up the others.
  const { withholdRevokedGitHubFeedback } = await import('../integrations/github/feedback-renewal')
  for (const { eventId } of late) await withholdRevokedGitHubFeedback(eventId)
}

async function acceptGitHubNotification(agent: Agent, message: InboxMessage, eventId: string): Promise<void> {
  const clientId = `github-feedback:${eventId}:${message.id}`
  const receipt = async () =>
    (
      await db
        .select()
        .from(chatSendReceipts)
        .where(
          and(
            eq(chatSendReceipts.agentId, agent.id),
            eq(chatSendReceipts.clientId, clientId),
            eq(chatSendReceipts.state, 'accepted')
          )
        )
    )[0]
  try {
    let accepted = await receipt()
    if (!accepted) {
      if (agent.status === 'terminated' || (agent.status === 'dormant' && !isInboxMessageWakeEligible(message))) return
      const { isCurrentFlowMessage } = await import('../workflows/execution')
      if (!(await isCurrentFlowMessage(message))) return
      const prepared = prepareInboxDelivery([message], message.deliveryMode, message.deliveryMode, agent.agentTypeId)
      const result = await agent.sendMessage(prepared.prompt, {
        deliveryMode: message.deliveryMode,
        metadata: { ...prepared.metadata, clientId },
      })
      if (!result.success) return
      accepted = await receipt()
    }
    if (accepted?.messageId && accepted.executionId && accepted.acceptedAt)
      await message.update({ deliveredAt: accepted.acceptedAt })
  } catch {
    // The persisted row remains pending. Enqueue/success without a receipt is not delivery.
    const { withholdRevokedGitHubFeedback } = await import('../integrations/github/feedback-renewal')
    await withholdRevokedGitHubFeedback(eventId)
  }
}
