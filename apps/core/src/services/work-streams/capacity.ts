import { and, inArray, isNull, max } from 'drizzle-orm'
import type { WorkStreamCapacity, WorkStreamCapacityState, WorkStreamPause } from '@ficus/shared'
import { executions, workflowBindings, workStreamFlowRuns, workStreamWaits } from '../../db/schema'
import { collectWorkStreamAgentIds } from './agent-ids'
import { pendingArrivalCounts } from './arrivals'
import { admissionBlockedSince, admissionBlockedStreamIds } from './wait-scope'
import type { DbHandle } from './waits'
import { borrowedWorkflowAgentIds } from '../workflows/legacy-assignment-receipt'

export interface CapacityStreamRow {
  id: string
  status: string
  pause?: WorkStreamPause | null
  createdAt: Date
  assigneeAgentId: string | null
  agentIds: string[] | null
}

/** Executions that mean a crew agent is working now. Idle parking never parks a stream with one. */
export const LIVE_EXECUTION_STATUSES = [
  'queued',
  'waiting-maintenance',
  'waiting-sandbox',
  'running',
  'stopping',
] as const

/**
 * Which kind of waiting each unfinished, unpaused stream is in (docs/wiki/workflows.md, "Arrivals
 * and capacity"). Derived on read, never stored, and decided by the same rule admission uses:
 *
 * - A parked stream that admission would admit (dependencies satisfied, and no wait holding every
 *   branch or an arrival asking for capacity: it holds a queue position) is waiting for capacity;
 *   any other parked stream is waiting on someone.
 * - An admitted stream is working when a crew execution is live, or when its flow is running and
 *   not every branch is held by a wait; otherwise it is resting.
 *
 * `positions` carries each positioned stream's place and the squad's queue length, computed in
 * admission order by the caller.
 */
export async function deriveWorkStreamCapacities(
  store: DbHandle,
  rows: CapacityStreamRow[],
  positions: Map<string, { position: number; queueLength: number }>
): Promise<Map<string, WorkStreamCapacity>> {
  const result = new Map<string, WorkStreamCapacity>()
  const live = rows.filter((row) => (row.status === 'active' || row.status === 'queued') && !row.pause)
  if (!live.length) return result
  const ids = live.map((row) => row.id)

  const [blocked, waits, runs, pending] = await Promise.all([
    admissionBlockedStreamIds(store, ids),
    // Open waits only; a closed wait matters only as one time per stream waiting for capacity (below).
    store
      .select()
      .from(workStreamWaits)
      .where(and(inArray(workStreamWaits.workStreamId, ids), isNull(workStreamWaits.closedAt))),
    store
      .select({
        workStreamId: workStreamFlowRuns.workStreamId,
        activated: workStreamFlowRuns.activated,
        state: workStreamFlowRuns.state,
        attemptAgents: workStreamFlowRuns.attemptAgents,
      })
      .from(workStreamFlowRuns)
      .where(inArray(workStreamFlowRuns.workStreamId, ids)),
    pendingArrivalCounts(store, ids),
  ])
  // When a stream waiting for capacity last had a wait close: one aggregate row per positioned stream.
  const positioned = live.filter((row) => row.status === 'queued' && positions.has(row.id)).map((row) => row.id)
  const lastClosed = new Map(
    positioned.length
      ? (
          await store
            .select({ workStreamId: workStreamWaits.workStreamId, closedAt: max(workStreamWaits.closedAt) })
            .from(workStreamWaits)
            .where(inArray(workStreamWaits.workStreamId, positioned))
            .groupBy(workStreamWaits.workStreamId)
        ).flatMap((row) => (row.closedAt ? [[row.workStreamId, new Date(row.closedAt).getTime()] as const] : []))
      : []
  )
  const runOf = new Map(runs.map((run) => [run.workStreamId, run]))
  const waitsOf = new Map<string, (typeof waits)[number][]>()
  for (const wait of waits) waitsOf.set(wait.workStreamId, [...(waitsOf.get(wait.workStreamId) ?? []), wait])

  // A crew execution that is live keeps an admitted stream working. Flow agents are bound to one
  // stream; agents of a stream without a flow are its assignee and members.
  const active = live.filter((row) => row.status === 'active')
  const borrowedOf = new Map(active.map((row) => [row.id, borrowedWorkflowAgentIds(runOf.get(row.id))]))
  const crewOf = new Map(
    active.map((row) => [row.id, [...new Set([...collectWorkStreamAgentIds(row), ...borrowedOf.get(row.id)!])]])
  )
  if (active.length) {
    const bindings = await store
      .select({ agentId: workflowBindings.agentId, workStreamId: workflowBindings.workStreamId })
      .from(workflowBindings)
      .where(
        inArray(
          workflowBindings.workStreamId,
          active.map((row) => row.id)
        )
      )
    for (const binding of bindings) {
      const crew = crewOf.get(binding.workStreamId)!
      if (!crew.includes(binding.agentId)) crew.push(binding.agentId)
    }
  }
  const crewIds = [...new Set([...crewOf.values()].flat())]
  const liveExecutions = crewIds.length
    ? await store
        .select({ agentId: executions.agentId, context: executions.flowContext })
        .from(executions)
        .where(and(inArray(executions.agentId, crewIds), inArray(executions.status, [...LIVE_EXECUTION_STATUSES])))
    : []
  const busyAgents = new Set(liveExecutions.map(({ agentId }) => agentId))
  const busyScopes = new Set(
    liveExecutions.flatMap(({ agentId, context }) => (context ? [`${context.workStreamId}:${agentId}`] : []))
  )

  for (const row of live) {
    const run = runOf.get(row.id)
    const open = waitsOf.get(row.id) ?? []
    const blockedSince = admissionBlockedSince(open)
    // Started means admission dispatched it: a flow is activated, and its first attempt recorded, at
    // creation; an agent is bound to an attempt only once it is dispatched.
    const started = run ? run.activated && Object.keys(run.attemptAgents ?? {}).length > 0 : row.status === 'active'
    let state: WorkStreamCapacityState
    let since: Date | null = null
    const place = positions.get(row.id)
    if (row.status === 'queued') {
      state = place ? 'waiting_for_capacity' : 'waiting_on_someone'
      if (state === 'waiting_on_someone') since = blockedSince == null ? null : new Date(blockedSince)
      else {
        const closed = lastClosed.get(row.id)
        since = closed !== undefined ? new Date(closed) : started ? null : row.createdAt
      }
    } else {
      const crewBusy = (crewOf.get(row.id) ?? []).some((agentId) =>
        borrowedOf.get(row.id)?.has(agentId) ? busyScopes.has(`${row.id}:${agentId}`) : busyAgents.has(agentId)
      )
      const deliverable = !blocked.has(row.id) && (!run?.activated || run.state.status === 'running')
      state = crewBusy || deliverable ? 'working' : 'resting'
      if (state === 'resting' && blockedSince != null) since = new Date(blockedSince)
    }
    result.set(row.id, {
      state,
      since: since ? since.toISOString() : null,
      ...(place ? { position: place.position, queueLength: place.queueLength } : {}),
      pendingCount: pending.get(row.id) ?? 0,
      started,
    })
  }
  return result
}

/** The capacity of the given streams, with queue positions computed in admission order. */
export async function computeWorkStreamCapacity(
  streams: Array<{ id: string; squadId: string }>
): Promise<Map<string, WorkStreamCapacity>> {
  const { computePriorityAnnotations } = await import('./priority-annotations')
  const annotations = await computePriorityAnnotations(streams)
  return new Map([...annotations].flatMap(([id, value]) => (value.capacity ? [[id, value.capacity] as const] : [])))
}
