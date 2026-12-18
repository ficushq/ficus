import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import {
  agents,
  chatSendReceipts,
  executions,
  inbox,
  messages,
  workflowContinuations,
  workStreams,
  workStreamFlowRuns,
  workStreamWaits,
  type DbTx,
  type WorkStreamExecutionContext,
} from '../../db'
import { acquireAgentQueueLock } from '../execution/agent-admission'
import { ACTIVE_EXECUTION_STATUSES } from '../execution/status'
import { scopedWakeContext, scopedWakeGate } from '../work-streams/scoped-wake'
import { sameScopedInboxTurn } from '../work-streams/wait-scope'
import { workflowContinuationKey } from '../workflows/current-routing'
import { z } from 'zod'

export async function createSetAsideWorkflowInput(tx: DbTx, agentId: string, scope: WorkStreamExecutionContext) {
  const [row] = await tx.insert(executions).values({ agentId, status: 'set-aside', flowContext: scope }).returning()
  return row!
}

const receipt = alias(inbox, 'claim_workflow_receipt')
// The persistent idle notice tells the stream's owner about a stream; it is not
// work for the agent that receives it. Rows written before it had its own
// source still carry 'work-stream-continuation', so exclude them by event.
const authoritativeReceipt = sql`${receipt.recipientType} = 'agent' AND ${receipt.recipientId} = ${messages.agentId}::text
  AND ${receipt.senderType} = 'system' AND ${receipt.metadata}->>'workStreamId' IS NOT NULL
  AND ${receipt.metadata}->>'event' IS DISTINCT FROM 'idle'
  AND (${receipt.metadata}->>'event' = 'assigned' OR ${receipt.metadata}->>'source' IN (
    'workflow', 'work-stream-continuation', 'workflow-legacy-assignment',
    'workflow-legacy-resume', 'recovery-retry', 'recovery-decision')
    OR (${receipt.metadata}->>'source' = 'work-stream-stack' AND NOT (
      ${receipt.metadata}->>'event' IS NOT DISTINCT FROM 'dependency_merged' AND ${receipt.metadata}->>'deliveryVersion' IS NOT NULL))
    OR (${receipt.metadata}->>'source' = 'workflow-wait-resolution' AND ${receipt.metadata}->>'recoveryId' IS NOT NULL))`
const linksReceipt = sql`${messages.metadata}->>'source' = 'inbox'
  AND ${receipt.id} IN (
    SELECT CASE WHEN origin.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN origin.id::uuid END
    FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(${messages.metadata}->'inboxMessageIds') = 'array'
      THEN ${messages.metadata}->'inboxMessageIds' ELSE '[]'::jsonb END) origin(id)
  )`

/** A newly accepted work receipt outside the locked cohort must not slip into the claim. */
export function workflowInputFence(allowed: string[]): SQL {
  const notWork = sql`NOT EXISTS (SELECT 1 FROM ${inbox} AS ${sql.identifier('claim_workflow_receipt')}
    WHERE ${linksReceipt} AND ${authoritativeReceipt})`
  return allowed.length ? sql`(${notWork} OR ${inArray(messages.id, allowed)})` : notWork
}

function candidates(tx: DbTx, agentId: string, messageId?: string) {
  return tx
    .select({
      messageId: messages.id,
      originalId: executions.id,
      originalScope: executions.flowContext,
      originalStatus: executions.status,
      receiptId: receipt.id,
      receiptKey: receipt.idempotencyKey,
      metadata: receipt.metadata,
    })
    .from(messages)
    .innerJoin(receipt, and(linksReceipt, authoritativeReceipt))
    .leftJoin(
      executions,
      and(eq(executions.agentId, messages.agentId), sql`${executions.id}::text = ${messages.activityExecutionId}`)
    )
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true),
        isNull(messages.injectedAt),
        messageId ? eq(messages.id, messageId) : undefined
      )
    )
}

type Candidate = Awaited<ReturnType<typeof candidates>>[number]

/** Old Core's `attempt` was a retry ordinal. Only the imported delivery witnesses workflow scope. */
async function legacyContinuationScope(tx: DbTx, candidate: Candidate, scope: WorkStreamExecutionContext | null) {
  const { originalId, messageId, receiptKey, metadata } = candidate
  if (
    !scope?.scopedAutomaticWake ||
    !originalId ||
    !receiptKey ||
    metadata.clientId !== receiptKey ||
    typeof metadata.generation !== 'number'
  )
    return null
  const [delivery] = await tx
    .select({ targetKey: workflowContinuations.targetKey })
    .from(workflowContinuations)
    .where(
      and(
        eq(workflowContinuations.workStreamId, scope.workStreamId),
        eq(
          workflowContinuations.targetKey,
          workflowContinuationKey({ attemptId: scope.attemptId, version: scope.deliveryVersion })
        ),
        eq(workflowContinuations.generation, metadata.generation),
        eq(workflowContinuations.clientId, receiptKey),
        eq(workflowContinuations.deliveryExecutionId, originalId),
        eq(workflowContinuations.deliveryMessageId, messageId)
      )
    )
  return delivery ? scope : null
}

async function receiptScope(
  tx: DbTx,
  agentId: string,
  candidate: Candidate
): Promise<WorkStreamExecutionContext | null> {
  const metadata = candidate.metadata
  const workStreamId = metadata.workStreamId
  if (typeof workStreamId !== 'string' || !z.uuid().safeParse(workStreamId).success) return null
  const original = candidate.originalScope?.workStreamId === workStreamId ? candidate.originalScope : null
  if (metadata.source === 'work-stream-continuation' && metadata.attemptId == null)
    return legacyContinuationScope(tx, candidate, original)
  const deliveryVersion = typeof metadata.deliveryVersion === 'number' ? metadata.deliveryVersion : undefined
  if (metadata.delivery === true && deliveryVersion === undefined) return null
  const [run] = await tx
    .select({ state: workStreamFlowRuns.state, attemptAgents: workStreamFlowRuns.attemptAgents })
    .from(workStreamFlowRuns)
    .where(eq(workStreamFlowRuns.workStreamId, workStreamId))
  const legacyAttempt = run?.state.attempts.find(
    ({ legacyAssignment }) =>
      legacyAssignment && 'inboxId' in legacyAssignment && legacyAssignment.inboxId === candidate.receiptId
  )
  const attemptId = typeof metadata.attemptId === 'number' ? metadata.attemptId : legacyAttempt?.id
  if (attemptId === undefined) return null
  const originalMatches = !!original && original.attemptId === attemptId && original.deliveryVersion === deliveryVersion
  const attempt =
    run?.attemptAgents[String(attemptId)] === agentId
      ? run.state.attempts.find((item) => item.id === attemptId)
      : undefined
  const stepId =
    typeof metadata.stepId === 'string' ? metadata.stepId : originalMatches ? original.stepId : attempt?.stepId
  if (!stepId) return null
  return {
    workStreamId,
    attemptId,
    stepId,
    scopedAutomaticWake: true,
    ...(deliveryVersion === undefined ? {} : { deliveryVersion }),
    ...((originalMatches && original.borrowedLegacyAssignment) || attempt?.legacyAssignment
      ? { borrowedLegacyAssignment: true }
      : {}),
    ...(metadata.recoveryId ? { recoveryWakeInboxIds: [candidate.receiptId] } : {}),
  }
}

export type WorkflowOpeningDisposition = 'ready' | 'deferred' | 'refused'

/** A prior claim may have recorded the refusal and died before settling the execution. */
async function hasRefusedOpening(tx: DbTx, agentId: string, executionId: string) {
  const [row] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(eq(messages.agentId, agentId), sql`${messages.metadata}->>'workflowRefusedExecutionId' = ${executionId}`)
    )
    .limit(1)
  return !!row
}

async function isExecutionOpening(tx: DbTx, agentId: string, executionId: string, messageId: string) {
  const [proof] = await tx
    .select({ clientId: chatSendReceipts.clientId })
    .from(chatSendReceipts)
    .where(
      and(
        eq(chatSendReceipts.agentId, agentId),
        eq(chatSendReceipts.executionId, executionId),
        eq(chatSendReceipts.messageId, messageId),
        eq(chatSendReceipts.state, 'accepted'),
        eq(chatSendReceipts.disposition, 'turn')
      )
    )
    .limit(1)
  if (proof) return true
  const [first] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(eq(messages.agentId, agentId), eq(messages.activityExecutionId, executionId), eq(messages.role, 'human'))
    )
    .orderBy(asc(messages.createdAt), asc(messages.enqueueOrder), asc(messages.id))
    .limit(1)
  return first?.id === messageId
}

type HeldBatchSummary = { id?: unknown; subject?: unknown; senderDisplay?: unknown; workStreamId?: unknown }

function oneLine(value: unknown, max: number) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * The hold text names whose conversation holds the batch and lists the items
 * that belong to this stream, so the owner can decide from the wait alone.
 * Everyone who can read the stream sees the wait, so items from the rest of
 * that conversation are only counted, and no message content is copied.
 * The batch row lives in the receiving agent's conversation, not in the inbox
 * or the stream.
 */
async function heldBatchMessage(tx: DbTx, agentId: string, messageId: string, workStreamId: string) {
  const [agent] = await tx
    .select({ name: sql<string | null>`${agents.metadata}->>'name'` })
    .from(agents)
    .where(eq(agents.id, agentId))
  const [row] = await tx.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, messageId))
  const metadata = (row?.metadata ?? {}) as { inboxMessageIds?: unknown; inboxMessageSummaries?: unknown }
  const summaries: HeldBatchSummary[] = Array.isArray(metadata.inboxMessageSummaries)
    ? metadata.inboxMessageSummaries
    : Array.isArray(metadata.inboxMessageIds)
      ? metadata.inboxMessageIds.map((id) => ({ id }))
      : []
  const related = summaries.filter((item) => item?.workStreamId === workStreamId)
  const lines = related.slice(0, 10).map((item) => {
    const subject = oneLine(item.subject, 120) || '(no subject)'
    const sender = oneLine(item.senderDisplay, 60)
    const id = typeof item.id === 'string' ? ` (inbox ${item.id})` : ''
    return `- ${subject}${sender ? ` from ${sender}` : ''}${id}`
  })
  if (related.length > lines.length) lines.push(`- and ${related.length - lines.length} more for this stream`)
  const others = summaries.length - related.length
  if (others > 0) lines.push(`- and ${others} other ${others === 1 ? 'item' : 'items'} not linked to this stream`)
  const name = agent?.name || null
  const who = `${name ?? 'an agent'} [${agentId}]`
  return [
    `An accepted workflow inbox batch for ${who} has no single proven obligation, so it was held instead of run. Decide what ${name ?? 'that agent'} should continue. Clearing this hold does not replay the batch.`,
    `The held message is ${messageId} in ${who}'s conversation${lines.length ? ' and contained:' : '.'}`,
    ...lines,
  ].join('\n')
}

function receiptStreamId(metadata: Record<string, unknown>) {
  const id = metadata.workStreamId
  return typeof id === 'string' && z.uuid().safeParse(id).success ? id : null
}

/**
 * Classify inbox work under its stream locks and then the agent queue lock.
 * Ordinary openings remain ordinary. A separate stored intervention that cannot
 * use this runner is bound to an exact set-aside turn, with no new wake receipt
 * or admission until the current turn ends. Never rebind an injected row.
 */
export async function prepareWorkflowInputClaim(
  tx: DbTx,
  agentId: string,
  options: {
    executionId?: string
    messageId?: string
  } = {}
): Promise<{ allowed: string[]; opening: WorkflowOpeningDisposition }> {
  const before = await candidates(tx, agentId, options.messageId)
  const streams = [...new Set(before.flatMap(({ metadata }) => receiptStreamId(metadata) ?? []))]
  const [openingOwner] =
    options.executionId && !options.messageId
      ? await tx
          .select({ flowContext: executions.flowContext, startedByPersonChat: executions.startedByPersonChat })
          .from(executions)
          .where(and(eq(executions.id, options.executionId), eq(executions.agentId, agentId)))
      : []
  const openingScope = openingOwner && scopedWakeContext(openingOwner)
  if (openingScope && !streams.includes(openingScope.workStreamId)) streams.push(openingScope.workStreamId)
  if (!streams.length && !before.length) {
    const held = openingOwner && options.executionId && (await hasRefusedOpening(tx, agentId, options.executionId))
    return { allowed: [], opening: held ? 'refused' : 'ready' }
  }
  for (const id of streams.sort())
    await tx.select({ id: workStreams.id }).from(workStreams).where(eq(workStreams.id, id)).for('update')
  await acquireAgentQueueLock(tx, agentId)
  const [active] = await tx
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES])))
  if (options.executionId && (active?.id !== options.executionId || active.status !== 'running'))
    return { allowed: [], opening: openingScope ? 'deferred' : 'ready' }
  let opening: WorkflowOpeningDisposition =
    !options.messageId && active && (await hasRefusedOpening(tx, agentId, active.id)) ? 'refused' : 'ready'
  const ownScope = active && scopedWakeContext(active)
  if (
    !options.messageId &&
    ownScope &&
    (!streams.includes(ownScope.workStreamId) || (await scopedWakeGate(tx, agentId, ownScope)) !== 'ready')
  )
    return { allowed: [], opening: 'deferred' }
  const held = await tx
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'set-aside')))
  const rows = await candidates(tx, agentId, options.messageId)
  const byMessage = new Map<string, Candidate[]>()
  for (const row of rows) byMessage.set(row.messageId, [...(byMessage.get(row.messageId) ?? []), row])
  const allowed: string[] = []
  let staged = false
  for (const [messageId, receipts] of byMessage) {
    if (
      receipts.some(({ metadata }) => {
        const streamId = receiptStreamId(metadata)
        return streamId && !streams.includes(streamId)
      })
    )
      continue
    const { originalId, originalStatus } = receipts[0]!
    if (originalStatus === 'set-aside') continue
    const scopes = await Promise.all(receipts.map((row) => receiptScope(tx, agentId, row)))
    const first = scopes[0]
    const recoveryWakeInboxIds = [...new Set(scopes.flatMap((scope) => scope?.recoveryWakeInboxIds ?? []))].sort()
    const combine = (scope: WorkStreamExecutionContext | null) =>
      scope && { ...scope, ...(recoveryWakeInboxIds.length ? { recoveryWakeInboxIds } : {}) }
    const scope = combine(first ?? null)
    const holdOpening = async () => {
      if (!originalId || !(await isExecutionOpening(tx, agentId, originalId, messageId))) return null
      // The receipt stays in history. Clear stale raw fallback and record the
      // refused execution in the same transaction, even if the row is moved
      // to the exact turn that can use it later.
      await tx.update(executions).set({ message: null }).where(eq(executions.id, originalId))
      if (active?.id === originalId) opening = 'refused'
      return originalId
    }
    if (
      !scope ||
      scopes.some((current) => !sameScopedInboxTurn(scope, combine(current))) ||
      (recoveryWakeInboxIds.length > 1 && !sameScopedInboxTurn(receipts[0]!.originalScope, scope))
    ) {
      // Keep the original body and receipt aliases, but stop automatic input
      // retry. Clearing the diagnostic wait must not replay disputed content.
      const refusedId = await holdOpening()
      await tx
        .update(messages)
        .set({
          pending: false,
          metadata: sql`${messages.metadata} || jsonb_build_object(
          'legacyAutomaticWakeHeld', true) ${refusedId ? sql`|| jsonb_build_object('workflowRefusedExecutionId', ${refusedId}::text)` : sql.empty()}`,
        })
        .where(and(eq(messages.id, messageId), eq(messages.pending, true), isNull(messages.injectedAt)))
      for (const workStreamId of new Set(receipts.flatMap(({ metadata }) => receiptStreamId(metadata) ?? []))) {
        const [stream] = await tx
          .select({ status: workStreams.status })
          .from(workStreams)
          .where(eq(workStreams.id, workStreamId))
        if (stream?.status !== 'active' && stream?.status !== 'queued') continue
        const [previous] = await tx
          .select({ id: workStreamWaits.id })
          .from(workStreamWaits)
          .where(and(eq(workStreamWaits.workStreamId, workStreamId), eq(workStreamWaits.referenceId, messageId)))
        if (!previous)
          await tx.insert(workStreamWaits).values({
            workStreamId,
            type: 'manual',
            actor: 'owner',
            referenceId: messageId,
            message: await heldBatchMessage(tx, agentId, messageId, workStreamId),
          })
      }
      continue
    }
    const sameExecutionScope = !!ownScope && !ownScope.scopedControlWake && sameScopedInboxTurn(ownScope, scope)
    if (sameExecutionScope && (await scopedWakeGate(tx, agentId, scope)) === 'ready') {
      allowed.push(messageId)
      continue
    }
    // The own opening of a scoped execution defers the run itself. It is not a
    // new work item and must not receive a second execution or recovery budget.
    if (sameExecutionScope && originalId === active?.id && !options.messageId) continue
    let target = held.find(
      (item) => sameScopedInboxTurn(item.flowContext, scope) && !item.flowContext?.scopedControlWake
    )
    if (!target) {
      target = await createSetAsideWorkflowInput(tx, agentId, scope)
      held.push(target)
    }
    const refusedId = await holdOpening()
    await tx
      .update(messages)
      .set({
        metadata: sql`coalesce(${messages.metadata}, '{}'::jsonb) || jsonb_build_object('executionId', ${target.id}::text) ${refusedId ? sql`|| jsonb_build_object('workflowRefusedExecutionId', ${refusedId}::text)` : sql.empty()}`,
      })
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.agentId, agentId),
          eq(messages.pending, true),
          isNull(messages.injectedAt)
        )
      )
    staged = true
  }
  if (staged && !active) {
    const { restoreSetAsideExecution } = await import('../work-streams/parked-crew')
    await restoreSetAsideExecution(tx, agentId)
  }
  return { allowed, opening }
}
