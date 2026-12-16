import { and, desc, inArray, isNotNull, sql, type SQL } from 'drizzle-orm'
import {
  WORK_STREAM_WAIT_DISPLAY_PRECEDENCE,
  WORK_STREAM_WAIT_STATE,
  isWorkflowHumanGateWait,
  mergeMethod,
  workflowReviewBlockingWaits,
  workStreamWaitDisplayType,
  selectWorkStreamPresentationState,
  type WorkStreamDeliveryPresentation,
  type WorkStreamDeliveryHold,
  type WorkStreamDerivedState,
  type WorkStreamSlotWait,
  type WorkStreamStatus,
  type WorkStreamTerminalFailure,
  type WorkStreamWait,
  type WorkflowCompletion,
} from '@ficus/shared'
import { db } from '../../db'
import { executions } from '../../db/schema'
import { ACTIVE_EXECUTION_STATUSES } from '../execution/status'
import { collectWorkStreamAgentIds } from './agent-ids'
import { listOpenWaitsForStreams, loadWorkflowGateApprovers, toWaitJson } from './waits'
import { loadDeliveryHolds, loadDeliveryPresentations } from '../workflows/delivery-state'
import { loadStreamSlotWaits } from './slot-waits'
import { loadAgentsWithActiveMonitors } from './active-monitors'
import { flowWaitReference } from '../workflows/wait-policy'
import { loadBorrowedWorkStreamActors } from '../workflows/legacy-assignment-receipt'
import { loadCurrentWorkStreamRouting } from '../workflows/current-routing-store'
import { workStreamTargetForExecution } from '../workflows/current-routing'

/**
 * Display-state derivation (spec: computed in serializers, never stored).
 *
 * Precedence, pinned:
 * 1. terminal status (done/canceled)
 * 2. open wait, by type: review > question > dependency > manual — the wait
 *    is the actionable fact, so it wins even while an execution runs
 * 3. active + live execution for any assigned agent -> in_progress
 * 4. active + newest terminal execution of an assigned agent failed in a way
 *    that needs attention -> execution_failed (platform admission refusal,
 *    unclassified/legacy failure, or a provider failure; transport is
 *    excluded because the continuation watchdog auto-continues it)
 * 5. active, nothing else -> idle (neutral; resource waits and live monitors
 *    are additional presentation facts)
 * 6. queued -> queued (clients render position / parked wait from
 *    queuePosition + openWaits)
 *
 * The shared presentation selector then folds in the typed delivery fact, and
 * the result is mapped back to this legacy vocabulary: human delivery gates
 * read `in_review`, setup/failure read `blocked`, and a code-host wait on the
 * stream's own delivery pull request reads `awaiting_delivery`.
 */

export interface DerivedStreamInfo {
  hasActiveSlotWait: boolean
  /** Pool, queue position and host state of the wait behind `hasActiveSlotWait`. */
  slotWait?: WorkStreamSlotWait
  /**
   * An agent bound to the stream (or a direct subagent of one) has a live
   * monitor. Evaluated only for active, unpaused streams without open waits —
   * the only streams it can present for — and false otherwise.
   */
  hasActiveMonitor: boolean
  delivery?: WorkStreamDeliveryPresentation
  /**
   * Unmerged dependencies holding this completion-ready stream's delivery. `delivery` is then
   * omitted (unless it is a delivery approval) and the stream reads `waiting_on_dependency`.
   */
  deliveryHeldBy?: WorkStreamDeliveryHold[]
  derivedState: WorkStreamDerivedState
  /** Open waits, display precedence first (then newest first within a type). */
  openWaits: WorkStreamWait[]
  /**
   * Present only for derivedState 'execution_failed': the newest terminal
   * failed execution the display state was derived from. Clearing is
   * deterministic — any newer terminal outcome (or a live execution) replaces
   * the display state and this field.
   */
  terminalFailure?: WorkStreamTerminalFailure
}

export function sortWaitsByDisplayPrecedence(waits: WorkStreamWait[]): WorkStreamWait[] {
  const rankFor = (wait: WorkStreamWait) =>
    isWorkflowHumanGateWait(wait) && workflowReviewBlockingWaits(wait, waits).length
      ? WORK_STREAM_WAIT_DISPLAY_PRECEDENCE.length
      : WORK_STREAM_WAIT_DISPLAY_PRECEDENCE.indexOf(workStreamWaitDisplayType(wait))
  return [...waits].sort((a, b) => {
    const rank = rankFor(a) - rankFor(b)
    if (rank !== 0) return rank
    return b.openedAt.localeCompare(a.openedAt)
  })
}

interface StreamShape {
  pause?: unknown
  id: string
  status: WorkStreamStatus
  agentIds: string[] | null
  /** Read for `metadata.completion`, which tells an approved merge review (a local merge) from review-approval. */
  metadata?: unknown
}

export interface DerivedStateDeps {
  loadSlotWaits?: (ids: string[]) => Promise<Map<string, WorkStreamSlotWait>>
  /** Bound agent ids with a live monitor of their own or of a direct subagent. */
  loadMonitoringAgentIds?: (agentIds: string[]) => Promise<Set<string>>
  loadDelivery?: (ids: string[]) => Promise<Map<string, WorkStreamDeliveryPresentation>>
  /** Unmerged stacked dependencies holding each completion-ready stream's delivery. */
  loadDeliveryHolds?: (ids: string[]) => Promise<Map<string, WorkStreamDeliveryHold[]>>
  /** Agent ids that currently have a live (active-status) execution. */
  loadBusyAgentIds?: (agentIds: string[]) => Promise<Set<string>>
  /** Newest attention-worthy terminal failure per agent (test seam). */
  loadSurfacedFailures?: (agentIds: string[]) => Promise<Map<string, WorkStreamTerminalFailure>>
}

async function defaultLoadBusyAgentIds(agentIds: string[]): Promise<Set<string>> {
  if (agentIds.length === 0) return new Set()
  const rows = await db
    .select({ agentId: executions.agentId })
    .from(executions)
    .where(and(inArray(executions.agentId, agentIds), inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES])))
  return new Set(rows.map((r) => r.agentId))
}

/**
 * The newest TERMINAL execution per agent (any terminal status — newest wins,
 * so a newer completed/stopped outcome deterministically clears an older
 * failure), surfaced only when it is a failed row whose stored class is not
 * `provider_transport` (transport is auto-continued by the continuation
 * watchdog, so it must not read as an attention-needing failure). Legacy NULL
 * rows count as unclassified and ARE surfaced — those failed rows are exactly
 * the ambiguous `idle` cases this state exists to expose.
 */
export async function loadSurfacedFailures(
  agentIds: string[],
  store: Pick<typeof db, 'selectDistinctOn'> = db,
  scope?: SQL
): Promise<Map<string, WorkStreamTerminalFailure>> {
  const surfaced = new Map<string, WorkStreamTerminalFailure>()
  if (agentIds.length === 0) return surfaced
  const rows = await store
    .selectDistinctOn([executions.agentId], {
      executionId: executions.id,
      agentId: executions.agentId,
      status: executions.status,
      failureClass: executions.failureClass,
      failureReason: executions.failureReason,
      endedAt: executions.endedAt,
    })
    .from(executions)
    .where(
      and(
        inArray(executions.agentId, agentIds),
        inArray(executions.status, ['completed', 'failed', 'stopped']),
        isNotNull(executions.endedAt),
        scope
      )
    )
    .orderBy(executions.agentId, desc(executions.endedAt), desc(executions.id))
  for (const row of rows) {
    if (row.status !== 'failed') continue
    if (row.failureClass === 'provider_transport') continue
    surfaced.set(row.agentId, {
      executionId: row.executionId,
      failureClass: row.failureClass,
      failureReason: row.failureReason,
      endedAt: row.endedAt!,
    })
  }
  return surfaced
}

/**
 * Compute derived display states + open waits for a batch of streams. The
 * execution probes run only for `active` streams with no open wait (the only
 * cases where they decide in_progress / execution_failed vs idle), and the
 * failure probe only for agents that are not busy.
 */
export async function computeDerivedStates(
  streams: StreamShape[],
  deps: DerivedStateDeps = {}
): Promise<Map<string, DerivedStreamInfo>> {
  const result = new Map<string, DerivedStreamInfo>()
  if (streams.length === 0) return result

  const ids = streams.map((s) => s.id)
  // Read once, in the same round as the rest: delivery presentation waits on the same read.
  const holdsRead = (deps.loadDeliveryHolds ?? ((ids) => loadDeliveryHolds(db, ids)))(ids)
  const [waitsByStream, deliveryByStream, slotWaits, holdsByStream] = await Promise.all([
    listOpenWaitsForStreams(ids),
    (deps.loadDelivery ?? ((ids) => loadDeliveryPresentations(db, ids, holdsRead)))(ids),
    (deps.loadSlotWaits ?? loadStreamSlotWaits)(
      streams.filter((s) => s.status === 'active' && !s.pause).map((s) => s.id)
    ),
    holdsRead,
  ])

  // The persisted actor records the original route. A manager can become
  // unavailable later; detail/list views must agree with Action Center and the
  // decision endpoint, without rewriting history or authorizing another cycle.
  const recoveryWaits = [...waitsByStream.values()]
    .flat()
    .filter((wait) => wait.structured?.request.kind === 'continue' && !wait.structured.stopped)
  if (recoveryWaits.length) {
    const { recoveryRecipientsById } = await import('../recovery/recipients')
    await Promise.all(
      recoveryWaits.map(async (wait) => {
        const request = wait.structured!.request
        if (request.kind !== 'continue') return
        const audience = await recoveryRecipientsById(request.recoveryId)
        if (audience) wait.actor = audience.target === 'owner' ? 'human' : 'manager'
      })
    )
  }

  // Who decides each workflow gate, so clients say "Waiting on you" only to a person who may.
  const gateApprovers = await loadWorkflowGateApprovers([...waitsByStream.values()].flat())

  const executionCandidates = streams.filter(
    (s) => !s.pause && s.status === 'active' && (waitsByStream.get(s.id)?.length ?? 0) === 0
  )
  const borrowed = await loadBorrowedWorkStreamActors(
    db,
    executionCandidates.map(({ id }) => id)
  )
  const crewOf = (stream: StreamShape) =>
    collectWorkStreamAgentIds(stream).filter((id) => !borrowed.get(stream.id)?.has(id))
  const probeAgentIds = [...new Set(executionCandidates.flatMap(crewOf))]
  const scopedBusy = new Set<string>()
  const scopedFailures = new Map<string, WorkStreamTerminalFailure>()
  if (borrowed.size) {
    const scopes = await loadCurrentWorkStreamRouting(db, [...borrowed.keys()])
    const busyRows = await db
      .select({ agentId: executions.agentId, context: executions.flowContext })
      .from(executions)
      .where(
        and(
          inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES]),
          inArray(sql`${executions.flowContext}->>'workStreamId'`, [...borrowed.keys()])
        )
      )
    for (const { agentId, context } of busyRows) {
      if (!context || !borrowed.get(context.workStreamId)?.has(agentId)) continue
      if (workStreamTargetForExecution(scopes.get(context.workStreamId), context.workStreamId, agentId, context))
        scopedBusy.add(context.workStreamId)
    }
    for (const [streamId, scope] of scopes) {
      if (scopedBusy.has(streamId)) continue
      const scopedActors = [...(scope?.attempts ?? []), ...(scope?.delivery ? [scope.delivery] : [])].filter(
        ({ agentId }) => agentId && borrowed.get(streamId)?.has(agentId)
      )
      for (const actor of scopedActors) {
        const version = 'version' in actor ? String(actor.version) : null
        const failures = await loadSurfacedFailures(
          [actor.agentId!],
          db,
          sql`${executions.flowContext}->>'workStreamId' = ${streamId}
          AND ${executions.flowContext}->>'attemptId' = ${String(actor.attemptId)}
          AND ${executions.flowContext}->>'stepId' = ${actor.stepId}
          AND (${executions.flowContext}->>'deliveryVersion') IS NOT DISTINCT FROM ${version}::text`
        )
        const failure = failures.get(actor.agentId!)
        if (failure) {
          scopedFailures.set(streamId, failure)
          break
        }
      }
    }
  }
  const loadBusy = deps.loadBusyAgentIds ?? defaultLoadBusyAgentIds
  const loadMonitoring = deps.loadMonitoringAgentIds ?? loadAgentsWithActiveMonitors
  const [busyAgents, monitoringAgents] = await Promise.all([loadBusy(probeAgentIds), loadMonitoring(probeAgentIds)])
  const candidateIds = new Set(executionCandidates.map((s) => s.id))

  const idleProbeAgentIds = probeAgentIds.filter((id) => !busyAgents.has(id))
  const loadSurfaced = deps.loadSurfacedFailures ?? ((ids: string[]) => loadSurfacedFailures(ids))
  const surfacedFailures = await loadSurfaced(idleProbeAgentIds)

  for (const stream of streams) {
    const openWaits = sortWaitsByDisplayPrecedence(
      (waitsByStream.get(stream.id) ?? []).map((wait) => toWaitJson(wait, gateApprovers.get(wait.id)))
    )

    let delivery = deliveryByStream.get(stream.id)
    // Held by a dependency: no code-host state is what this delivery waits on.
    const deliveryHeldBy = holdsByStream.get(stream.id)
    if (deliveryHeldBy && delivery?.kind !== 'approval') delivery = undefined
    if (delivery?.kind === 'approval') {
      const approval = openWaits.find(
        (wait) =>
          wait.type === 'manual' &&
          wait.resolutionHandler === 'workflow' &&
          wait.referenceId === flowWaitReference(stream.id, 'delivery', 0)
      )
      if (approval) delivery = { ...delivery, approvalWaitId: approval.id }
      // A merge review a person already approved: the agent now merges, like any local merge.
      else if (
        mergeMethod(
          (stream.metadata as { completion?: { mode?: WorkflowCompletion['mode'] } } | null)?.completion?.mode ??
            'reviewed-merge',
          stream.metadata
        ) === 'local'
      )
        delivery = undefined
    }

    let derivedState: WorkStreamDerivedState
    let terminalFailure: WorkStreamTerminalFailure | undefined
    if (stream.status === 'done' || stream.status === 'canceled') {
      derivedState = stream.status
    } else if (stream.pause) {
      derivedState = 'paused'
    } else if (openWaits.length > 0) {
      derivedState = WORK_STREAM_WAIT_STATE[workStreamWaitDisplayType(openWaits[0])]
    } else if (stream.status === 'active') {
      const agentIds = crewOf(stream)
      if (scopedBusy.has(stream.id) || agentIds.some((id) => busyAgents.has(id))) {
        derivedState = 'in_progress'
      } else {
        const failure = agentIds.map((id) => surfacedFailures.get(id)).find(Boolean) ?? scopedFailures.get(stream.id)
        if (failure) {
          derivedState = 'execution_failed'
          terminalFailure = failure
        } else {
          derivedState = 'idle'
        }
      }
    } else {
      derivedState = 'queued'
    }

    // Do not feed previously annotated presentation facts back into the legacy
    // derived vocabulary. Resource context is returned independently below.
    const presentation = selectWorkStreamPresentationState({
      status: stream.status,
      pause: stream.pause,
      derivedState,
      openWaits,
      delivery,
      deliveryHeldBy,
    })
    // Keep the existing derived vocabulary for older consumers. New consumers
    // retain the typed delivery fact even with an explicit empty wait list.
    const deliveryStates = {
      delivery_approval: 'in_review',
      delivery_review: 'in_review',
      delivery_merge: 'in_review',
      // Waiting on its own delivery pull request, never on another stream: a
      // completion-ready flow with no dependsOn must not read as a dependency.
      delivery_external: 'awaiting_delivery',
      delivery_setup: 'blocked',
      delivery_failure: 'blocked',
      // Actor-aware manual waits are presentation-only; the derived vocabulary stays `blocked`.
      waiting_on_owner: 'blocked',
      waiting_on_manager: 'blocked',
    } as const
    derivedState =
      presentation in deliveryStates
        ? deliveryStates[presentation as keyof typeof deliveryStates]
        : (presentation as WorkStreamDerivedState)
    const slotWait = slotWaits.get(stream.id)
    result.set(stream.id, {
      hasActiveSlotWait: slotWait !== undefined,
      ...(slotWait ? { slotWait } : {}),
      hasActiveMonitor: candidateIds.has(stream.id) && crewOf(stream).some((id) => monitoringAgents.has(id)),
      derivedState,
      openWaits,
      ...(delivery ? { delivery } : {}),
      ...(deliveryHeldBy ? { deliveryHeldBy } : {}),
      ...(terminalFailure ? { terminalFailure } : {}),
    })
  }
  return result
}
