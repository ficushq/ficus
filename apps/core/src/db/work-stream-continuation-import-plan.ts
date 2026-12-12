import { createHash } from 'node:crypto'
import type { WorkStreamRouting } from '@ficus/shared'
import type { executions, workflowContinuations } from './schema'
import { workflowContinuationKey, workStreamTargetForExecution } from '../services/workflows/current-routing'

type NewCycle = typeof workflowContinuations.$inferSelect
export type OldCycle = Omit<NewCycle, 'targetKey'> & { assigneeAgentId: string | null }
export type ExecutionEvidence = Pick<typeof executions.$inferSelect, 'id' | 'agentId' | 'flowContext' | 'status'>

export type ContinuationImportPlan =
  | { disposition: 'import'; row: NewCycle }
  | { disposition: 'owner-hold'; reason: 'missing-execution' | 'unbound-execution' | 'mixed-executions'; old: OldCycle }

/**
 * Classify a legacy cycle without changing any counters, clocks, leases, or
 * receipt keys. Assignee identity is not sufficient evidence of a workflow
 * binding: a session can already be working on another attempt. A held target
 * can still own a cycle; the wake gate is checked separately at delivery.
 */
export function planContinuationImport(
  old: OldCycle,
  routing: WorkStreamRouting | null,
  executions: readonly ExecutionEvidence[]
): ContinuationImportPlan {
  const executionIds = [old.triggerExecutionId, old.deliveryExecutionId, old.progressExecutionId].filter(
    (id): id is string => id !== null
  )
  const { assigneeAgentId, ...ledger } = old
  if (
    !executionIds.length &&
    old.status === 'idle' &&
    old.generation === 1 &&
    old.normalAttemptCount === 0 &&
    old.transportAttemptCount === 0 &&
    old.deliveryAttemptCount === 0 &&
    !old.claimToken &&
    !old.claimedAt &&
    !old.clientId &&
    !old.nextAttemptAt &&
    !old.deliveryMessageId &&
    !old.lastDeliveredAt &&
    !old.deliveryPrompt &&
    !old.lastError
  ) {
    // A zero-budget idle row still carries a progress cutoff. Only transfer
    // that cutoff when a single current obligation belongs to its old actor;
    // it contains no receipt or execution that needs origin attribution.
    const candidates = [...(routing?.attempts ?? []), ...(routing?.delivery ? [routing.delivery] : [])].filter(
      (target) => assigneeAgentId && target.agentId === assigneeAgentId
    )
    if (candidates.length === 1)
      return { disposition: 'import', row: { ...ledger, targetKey: workflowContinuationKey(candidates[0]!) } }
    return { disposition: 'owner-hold', reason: 'missing-execution', old }
  }

  const byId = new Map(executions.map((execution) => [execution.id, execution]))
  const keys = new Set<string>()
  let missing = false
  let unbound = false
  for (const id of executionIds) {
    const evidence = byId.get(id)
    if (!evidence) {
      missing = true
      continue
    }
    if (evidence.agentId !== assigneeAgentId) return { disposition: 'owner-hold', reason: 'mixed-executions', old }
    const route = workStreamTargetForExecution(routing, old.workStreamId, evidence.agentId, evidence.flowContext)
    if (route) keys.add(workflowContinuationKey(route))
    else unbound = true
  }
  if (keys.size > 1) return { disposition: 'owner-hold', reason: 'mixed-executions', old }
  if (unbound) return { disposition: 'owner-hold', reason: 'unbound-execution', old }
  if (missing || !keys.size) return { disposition: 'owner-hold', reason: 'missing-execution', old }
  const trigger = old.triggerExecutionId ? byId.get(old.triggerExecutionId) : undefined
  // The oldest format encoded a consumed normal wake as a delivered legacy
  // receipt with no normal counter. Normalize that encoding, not the budget.
  const spentNormal =
    old.status === 'delivered' &&
    old.normalAttemptCount === 0 &&
    old.clientId?.startsWith(`work-stream-continuation:${old.workStreamId}:${old.generation}:`) &&
    !old.clientId.includes(':normal:') &&
    !old.clientId.includes(':transport:') &&
    (trigger?.status === 'completed' || trigger?.status === 'stopped')
  return {
    disposition: 'import',
    row: { ...ledger, ...(spentNormal ? { normalAttemptCount: 1 } : {}), targetKey: [...keys][0]! },
  }
}

export function continuationImportHeldTargets(
  plan: Extract<ContinuationImportPlan, { disposition: 'owner-hold' }>,
  routing: WorkStreamRouting | null
): string[] | null {
  if (plan.reason !== 'missing-execution' || !plan.old.assigneeAgentId) return null
  const keys = [...(routing?.attempts ?? []), ...(routing?.delivery ? [routing.delivery] : [])]
    .filter((target) => target.agentId === plan.old.assigneeAgentId)
    .map(workflowContinuationKey)
    .sort()
  return keys.length ? keys : null
}

export function legacyContinuationOwnerWaitRef(workStreamId: string, attemptId: number | null): string {
  const hash = createHash('sha256').update(`legacy-continuation-review:${workStreamId}:${attemptId}`).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}
