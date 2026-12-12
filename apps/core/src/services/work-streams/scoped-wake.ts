import { and, eq, sql } from 'drizzle-orm'
import { messages, type WorkStreamExecutionContext } from '../../db'
import type { DbHandle } from './waits'
import { workStreamTargetForExecution } from '../workflows/current-routing'
import { listActiveSlotWaits } from '../slots/active-waits'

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

/** Retire the proven automatic prompt, not an unrelated ordinary intervention. */
export async function retireScopedWakeMessages(
  store: DbHandle,
  row: { id: string; agentId: string; flowContext: WorkStreamExecutionContext | null }
) {
  const scope = row.flowContext
  if (!scope) return
  await store
    .update(messages)
    .set({ pending: false })
    .where(
      and(
        eq(messages.agentId, row.agentId),
        eq(messages.pending, true),
        eq(messages.role, 'human'),
        sql`${messages.activityExecutionId} = ${row.id}`,
        sql`EXISTS (SELECT 1 FROM inbox i WHERE ${messages.metadata}->'inboxMessageIds' @> jsonb_build_array(i.id)
      AND i.sender_type = 'system' AND i.recipient_type = 'agent' AND i.recipient_id = ${row.agentId}
      AND i.metadata->>'workStreamId' = ${scope.workStreamId}
      AND (i.metadata->>'source' IN ('work-stream-continuation','work-stream-stack','workflow-legacy-assignment','workflow-legacy-resume','workflow')
        OR (i.metadata->>'source' = 'workflow-wait-resolution' AND i.metadata->>'attemptId' = ${String(scope.attemptId)})
        OR ${JSON.stringify(scope.recoveryWakeInboxIds ?? [])}::jsonb @> jsonb_build_array(i.id)
        OR i.metadata->>'event' = 'assigned'))`
      )
    )
}
