import type { WorkStreamRouting } from '@ficus/shared'
import { executions, workStreamContinuations, type workflowContinuations } from './schema'
import { inArray } from 'drizzle-orm'
import type { DbHandle } from '../services/work-streams/waits'
import { loadCurrentWorkStreamRouting } from '../services/workflows/current-routing-store'
import { workflowContinuationKey, workStreamTargetForExecution } from '../services/workflows/current-routing'

type OldCycle = typeof workStreamContinuations.$inferSelect
type NewCycle = typeof workflowContinuations.$inferSelect
type ExecutionEvidence = Pick<typeof executions.$inferSelect, 'id' | 'agentId' | 'flowContext' | 'status'>

type ImportPlan =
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
): ImportPlan {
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
  for (const id of executionIds) {
    const evidence = byId.get(id)
    if (!evidence) return { disposition: 'owner-hold', reason: 'missing-execution', old }
    const route = workStreamTargetForExecution(routing, old.workStreamId, evidence.agentId, evidence.flowContext)
    if (!route) return { disposition: 'owner-hold', reason: 'unbound-execution', old }
    if (evidence.agentId !== old.assigneeAgentId) return { disposition: 'owner-hold', reason: 'mixed-executions', old }
    keys.add(workflowContinuationKey(route))
  }
  if (!keys.size) return { disposition: 'owner-hold', reason: 'missing-execution', old }
  if (keys.size !== 1) return { disposition: 'owner-hold', reason: 'mixed-executions', old }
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

/** Read a bounded batch under the cutover snapshot. No records are mutated while the old worker is active. */
export async function loadContinuationImportPlans(store: DbHandle, workStreamIds: string[]) {
  if (!workStreamIds.length) return []
  const old = await store
    .select()
    .from(workStreamContinuations)
    .where(inArray(workStreamContinuations.workStreamId, workStreamIds))
  const executionIds = [
    ...new Set(
      old
        .flatMap((row) => [row.triggerExecutionId, row.deliveryExecutionId, row.progressExecutionId])
        .filter((id): id is string => id !== null)
    ),
  ]
  const [routing, evidence] = await Promise.all([
    loadCurrentWorkStreamRouting(
      store,
      old.map((row) => row.workStreamId)
    ),
    executionIds.length
      ? store
          .select({
            id: executions.id,
            agentId: executions.agentId,
            flowContext: executions.flowContext,
            status: executions.status,
          })
          .from(executions)
          .where(inArray(executions.id, executionIds))
      : [],
  ])
  const byId = new Map(evidence.map((execution) => [execution.id, execution]))
  return old.map((row) => {
    const scopedEvidence = [row.triggerExecutionId, row.deliveryExecutionId, row.progressExecutionId].flatMap((id) =>
      id === null ? [] : (byId.get(id) ?? [])
    )
    return planContinuationImport(row, routing.get(row.workStreamId) ?? null, scopedEvidence)
  })
}
