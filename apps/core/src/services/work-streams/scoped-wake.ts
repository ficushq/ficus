import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  executions,
  inbox,
  inboxAttachments,
  messages,
  workStreams,
  workStreamWaits,
  type DbTx,
  type WorkStreamExecutionContext,
} from '../../db'
import type { DbHandle } from './waits'
import { workStreamTargetForExecution } from '../workflows/current-routing'
import { listActiveSlotWaits } from '../slots/active-waits'
import { createQueuedAdmission } from '../execution/agent-admission'

export function scopedWakeContext(execution: {
  flowContext: WorkStreamExecutionContext | null
  startedByPersonChat: boolean
}) {
  const scope = execution.flowContext
  return !execution.startedByPersonChat &&
    (scope?.scopedAutomaticWake || scope?.borrowedLegacyAssignment || scope?.scopedControlWake)
    ? scope
    : null
}

export function scopedWakeAllowsState(state: string, control?: true) {
  return state === 'actionable' || (!!control && (state === 'waiting' || state === 'external'))
}

/** Identity and actionability are separate. Only pickup grants a start under the stream and agent locks. */
export async function scopedWakeGate(store: DbHandle, agentId: string, scope: WorkStreamExecutionContext) {
  const { currentRoutingFor } = await import('../workflows/current-routing-store')
  const target = workStreamTargetForExecution(
    await currentRoutingFor(scope.workStreamId, store),
    scope.workStreamId,
    agentId,
    scope
  )
  if (!target) return 'obsolete'
  if (scope.recoveryWakeInboxIds?.length) {
    const { recoveryContinuationIsCurrent } = await import('../recovery/store')
    for (const id of scope.recoveryWakeInboxIds)
      if (!(await recoveryContinuationIsCurrent(store, id, agentId, { authorityOnly: true }))) return 'obsolete'
  }
  if (target.state === 'paused') return 'paused'
  return scopedWakeAllowsState(target.state, scope.scopedControlWake) &&
    (scope.scopedControlWake || !(await listActiveSlotWaits(store, [agentId])).length)
    ? 'ready'
    : 'held'
}

type InboxReceipt = typeof inbox.$inferSelect

function retiredForScope(receipt: InboxReceipt, scope: WorkStreamExecutionContext) {
  const metadata = receipt.metadata
  if (receipt.senderType !== 'system' || metadata?.workStreamId !== scope.workStreamId) return false
  if (scope.recoveryWakeInboxIds?.includes(receipt.id)) return true
  if (metadata.attemptId != null && metadata.attemptId !== scope.attemptId) return false
  if (metadata.deliveryVersion != null && metadata.deliveryVersion !== scope.deliveryVersion) return false
  return (
    metadata.event === 'assigned' ||
    [
      'workflow',
      'work-stream-continuation',
      'work-stream-stack',
      'workflow-legacy-assignment',
      'workflow-legacy-resume',
      'workflow-wait-resolution',
    ].includes(String(metadata.source))
  )
}

/** Run after the obsolete turn's admission is released, still under the agent queue lock. */
export async function retireScopedWakeMessages(
  tx: DbTx,
  row: {
    id: string
    agentId: string
    flowContext: WorkStreamExecutionContext | null
    message: string | null
    runStartedAt: Date | null
  }
): Promise<string | null> {
  const scope = row.flowContext
  if (!scope) return null
  const batches = await tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.agentId, row.agentId),
        eq(messages.role, 'human'),
        eq(messages.pending, true),
        eq(messages.activityExecutionId, row.id),
        sql`${messages.metadata}->>'source' = 'inbox'`
      )
    )
    .orderBy(asc(messages.createdAt), asc(messages.enqueueOrder), asc(messages.id))
  if (!batches.length) return null
  const idsFor = (batch: typeof messages.$inferSelect): string[] => {
    const rawIds = (batch.metadata as { inboxMessageIds?: unknown } | null)?.inboxMessageIds
    return Array.isArray(rawIds)
      ? [...new Set(rawIds.filter((value): value is string => typeof value === 'string'))]
      : []
  }
  const validIds = [...new Set(batches.flatMap(idsFor))].filter((id) => z.uuid().safeParse(id).success)
  const receipts = validIds.length
    ? await tx
        .select({
          record: inbox,
          hasAttachments: sql<boolean>`EXISTS (
    SELECT 1 FROM ${inboxAttachments} WHERE ${inboxAttachments.messageId} = ${inbox.id})`,
        })
        .from(inbox)
        .where(and(eq(inbox.recipientType, 'agent'), eq(inbox.recipientId, row.agentId), inArray(inbox.id, validIds)))
    : []
  const byId = new Map(receipts.map((receipt) => [receipt.record.id, receipt]))
  const saved = new Map<string, { batch: typeof messages.$inferSelect; receipts: InboxReceipt[] }>()
  const preservedIds = new Set<string>()
  for (const batch of batches) {
    const ids = idsFor(batch)
    const stale = new Set(
      ids.filter((id) => {
        const receipt = byId.get(id)
        return receipt && retiredForScope(receipt.record, scope)
      })
    )
    // Even if the inbox was pruned, an obsolete scoped opening itself must
    // not be soaked up by a later turn. Do not treat other prompts as openings.
    const missingOpening =
      stale.size === 0 &&
      row.message !== null &&
      row.message === batch.content &&
      (ids.length === 0 || ids.some((id) => !byId.has(id)))
    if (!stale.size && !missingOpening) continue
    const unresolved: string[] = []
    for (const id of ids) {
      if (stale.has(id) || preservedIds.has(id)) continue
      const item = byId.get(id)
      const personal = item?.record
      // No replay of an injected prompt, a structured answer, or provider
      // delivery. Their original receipt, provider aliases and body stay intact.
      if (
        !row.runStartedAt &&
        !batch.injectedAt &&
        personal?.senderType === 'user' &&
        personal.senderId &&
        item?.hasAttachments === false &&
        !personal.metadata?.imageIds &&
        !personal.metadata?.questionId &&
        !personal.metadata?.assistantTaskId
      ) {
        const kept = saved.get(batch.id) ?? { batch, receipts: [] }
        kept.receipts.push(personal)
        saved.set(batch.id, kept)
        preservedIds.add(id)
      } else unresolved.push(id)
    }
    await tx
      .update(messages)
      .set({ pending: false })
      .where(and(eq(messages.id, batch.id), eq(messages.pending, true)))
    if (unresolved.length || (missingOpening && !ids.length)) {
      const [stream] = await tx
        .select({ id: workStreams.id })
        .from(workStreams)
        .where(eq(workStreams.id, scope.workStreamId))
      if (
        stream &&
        !(
          await tx
            .select({ id: workStreamWaits.id })
            .from(workStreamWaits)
            .where(and(eq(workStreamWaits.workStreamId, stream.id), eq(workStreamWaits.referenceId, batch.id)))
            .limit(1)
        ).length
      )
        await tx.insert(workStreamWaits).values({
          workStreamId: stream.id,
          type: 'manual',
          actor: 'owner',
          referenceId: batch.id,
          message: `An obsolete workflow turn contained separate inbox material that could not be recovered safely. Inspect message ${batch.id} and its original receipt references before deciding what to deliver. Clearing this hold does not replay the batch.`,
        })
    }
  }
  if (!saved.size) return null
  const [next] = await tx
    .insert(executions)
    .values({ agentId: row.agentId, status: 'queued' })
    .returning({ id: executions.id })
  await createQueuedAdmission(tx, { agentId: row.agentId, executionId: next!.id, state: 'queued' })
  await tx.insert(messages).values(
    [...saved.values()].map(({ batch, receipts }) => ({
      agentId: row.agentId,
      role: 'human' as const,
      content: receipts
        .map(
          (item) => `### Inbox message ${item.id}\nFrom user ${item.senderId}\n${item.subject ?? ''}\n\n${item.content}`
        )
        .join('\n\n---\n\n'),
      metadata: {
        source: 'inbox',
        executionId: next!.id,
        inboxMessageIds: receipts.map(({ id }) => id),
        recoveredFromInboxBatch: batch.id,
        deliveryMode:
          (batch.metadata as { deliveryMode?: unknown } | null)?.deliveryMode === 'follow-up' ? 'follow-up' : 'steer',
      },
      pending: true,
      fromPersonChat: batch.fromPersonChat,
      createdAt: batch.createdAt,
    }))
  )
  // Repair an acceptance/ack crash without reopening any inbox receipt. The
  // surviving prompt and the ack commit together with the old retirement.
  await tx
    .update(inbox)
    .set({ deliveredAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(inbox.recipientType, 'agent'),
        eq(inbox.recipientId, row.agentId),
        isNull(inbox.deliveredAt),
        inArray(inbox.id, [...preservedIds])
      )
    )
  return next!.id
}
