import { executions, workflowContinuationImportHolds, workflowContinuations, workStreamContinuations } from './schema'
import { and, eq, inArray } from 'drizzle-orm'
import type { DbTx } from './index'
import type { DbHandle } from '../services/work-streams/waits'
import { isDeepStrictEqual } from 'node:util'
import { loadCurrentWorkStreamRouting } from '../services/workflows/current-routing-store'
import { workflowContinuationKey } from '../services/workflows/current-routing'
import { planContinuationImport } from './work-stream-continuation-import-plan'

/** Read a bounded batch under the cutover snapshot. No records are mutated while the old worker is active. */
async function loadContinuationImportFacts(store: DbHandle, workStreamIds: string[]) {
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
    const view = routing.get(row.workStreamId) ?? null
    return { view, plan: planContinuationImport(row, view, scopedEvidence) }
  })
}

export async function loadContinuationImportPlans(store: DbHandle, workStreamIds: string[]) {
  return (await loadContinuationImportFacts(store, workStreamIds)).map(({ plan }) => plan)
}

/** Persist one frozen cutover batch. The caller must fence the legacy writer before importing. */
export async function persistContinuationImportPlans(store: DbTx, workStreamIds: string[]) {
  for (const { view, plan } of await loadContinuationImportFacts(store, workStreamIds)) {
    if (plan.disposition === 'import') {
      const [inserted] = await store.insert(workflowContinuations).values(plan.row).onConflictDoNothing().returning()
      if (inserted) continue
      const [existing] = await store
        .select()
        .from(workflowContinuations)
        .where(
          and(
            eq(workflowContinuations.workStreamId, plan.row.workStreamId),
            eq(workflowContinuations.targetKey, plan.row.targetKey)
          )
        )
      if (!isDeepStrictEqual(existing, plan.row))
        throw new Error('Continuation import conflicts with a different target ledger')
      continue
    }
    const { reason, old } = plan
    const byActor = [...(view?.attempts ?? []), ...(view?.delivery ? [view.delivery] : [])]
      .filter((target) => old.assigneeAgentId && target.agentId === old.assigneeAgentId)
      .map(workflowContinuationKey)
      .sort()
    // Missing evidence with an identifiable old recipient can only hold that
    // actor's obligations. Conflicting or unbound provenance may involve other
    // branches; keep the unresolved scope broad instead of guessing a sibling.
    const blockedTargetKeys = reason === 'missing-execution' && byActor.length ? byActor : null
    const snapshot = JSON.parse(JSON.stringify(old)) as Record<string, unknown>
    const [inserted] = await store
      .insert(workflowContinuationImportHolds)
      .values({ workStreamId: old.workStreamId, reason, blockedTargetKeys, snapshot })
      .onConflictDoNothing()
      .returning()
    if (inserted) continue
    const [existing] = await store
      .select()
      .from(workflowContinuationImportHolds)
      .where(eq(workflowContinuationImportHolds.workStreamId, old.workStreamId))
    if (
      !existing ||
      existing.reason !== reason ||
      !isDeepStrictEqual(existing.blockedTargetKeys, blockedTargetKeys) ||
      !isDeepStrictEqual(existing.snapshot, snapshot)
    )
      throw new Error('Continuation import conflicts with a different quarantined ledger')
  }
}
