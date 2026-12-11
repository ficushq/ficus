import { HostCapacityUnavailableError, reserveWorkStreamHostCapacity } from '../machines/host-admission'
import { persistFlowReadmission } from '../workflows/readmission'
import { borrowedActorsForWorkStream } from '../workflows/legacy-assignment-receipt'
import { admissionBlockingWaits, admissionBlockedSince, admissionBlockedStreamIds } from './wait-scope'
import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm'
import {
  WORK_STREAM_ADMITTED_STATUSES,
  computeEffectivePriorities,
  isDependencyEdgeSatisfied,
  isLiveAgentStatus,
  type AgentStatus,
  type ExecutionStatus,
} from '@ficus/shared'
import { db } from '../../db'
import { executions, squads, workflowBindings, workStreamFlowRuns, workStreams, workStreamWaits } from '../../db/schema'
import { WorkStream, type WorkStreamRow } from '../../entities/WorkStream'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { acquireAgentQueueLock } from '../execution/agent-admission'
import { collectWorkStreamAgentIds } from './agent-ids'
import { admissionOrder, streamsWantingCapacity } from './arrivals'
import { restsOnPullRequest } from './pull-request-rest'
import { LIVE_EXECUTION_STATUSES } from './capacity'
import { invalidateContinuationCycle } from './continuation-state'
import type { DbHandle } from './waits'
import {
  loadReadyDependencyIds,
  pendingReadyDependencyIds,
  relockUnstartedReadyEdge,
  unlockReadyEdge,
  type DependencyEdges,
} from './dependency-edges'

/** Auto-park grace applied when squads.blocked_grace_minutes is NULL. */
export const DEFAULT_BLOCKED_GRACE_MINUTES = 30

const log = createLogger('work-stream-admission')

/** The drizzle transaction handle (same shape as Execution.ts's TransactionHandle). */
type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * Work-stream admission control: a stream holds a concurrency slot iff its
 * status is in {@link WORK_STREAM_ADMITTED_STATUSES}; `queued` (also the
 * "parked" state) holds nothing. The squad row lock (`SELECT … FOR UPDATE`)
 * is the admission mutex — every count-then-transition runs under it, so
 * concurrent releases can never over-admit (same claim-or-skip discipline as
 * `Execution.transitionTo`/`attemptPickup`: the status-guarded UPDATE is the
 * CAS, losing racers no-op, and the periodic reconciler converges anything
 * missed).
 *
 * No preemption: nothing here ever force-parks an admitted stream, and
 * lowering a cap below the admitted count only blocks new admissions.
 */

export class WorkStreamNotParkableError extends Error {
  constructor(status: string) {
    super(`Only admitted work streams (${WORK_STREAM_ADMITTED_STATUSES.join(', ')}) can be parked; status is ${status}`)
    this.name = 'WorkStreamNotParkableError'
  }
}

export class WorkStreamCapFullError extends Error {
  constructor(title: string, cap: number) {
    super(
      `Cannot admit queued work stream "${title}": the squad's concurrency cap (${cap}) is full. ` +
        `A queued stream is admitted automatically by the scheduler when a slot frees — raise its priority, ` +
        `raise the squad cap, or park an admitted stream to make room.`
    )
    this.name = 'WorkStreamCapFullError'
  }
}

/**
 * Guard for MANUAL queued → admitted status writes (PATCH /:id, `ws update
 * --status`, `ws handoff`): they must obey the same cap as scheduler
 * admission, or a direct status edit silently over-admits (and nothing ever
 * corrects it — the reconciler only promotes, never evicts). Runs inside the
 * caller's transaction: cap null returns after a plain read (unlimited squads
 * unchanged); under a finite cap it takes the squad-row admission mutex,
 * re-reads the stream's status under the lock (a concurrent locked promotion
 * may have already admitted it — the write is then a plain admitted →
 * admitted move and is allowed), and throws {@link WorkStreamCapFullError}
 * when the stream is still queued and every slot is held.
 */
export async function assertManualAdmissionAllowed(
  tx: DbTransaction,
  input: { squadId: string; streamId: string; title: string }
): Promise<void> {
  const [capRow] = await tx
    .select({ cap: squads.maxConcurrentWorkStreams })
    .from(squads)
    .where(eq(squads.id, input.squadId))
  const cap = capRow?.cap ?? null
  await tx.select({ id: squads.id }).from(squads).where(eq(squads.id, input.squadId)).for('update')
  const [current] = await tx
    .select({ status: workStreams.status })
    .from(workStreams)
    .where(eq(workStreams.id, input.streamId))
  if (current?.status !== 'queued') return // already admitted (or gone) — not a queued->admitted move

  const admitted = await countAdmitted(tx, input.squadId, input.streamId)
  if (cap !== null && admitted >= cap) {
    throw new WorkStreamCapFullError(input.title, cap)
  }
  const host = await reserveWorkStreamHostCapacity(tx, input)
  if (!host.allowed) throw new HostCapacityUnavailableError(host)
  // The caller's status write follows in this transaction; idle parking measures its grace from here.
  await tx
    .update(workStreams)
    .set({ lastAdmittedAt: sql`clock_timestamp()` })
    .where(eq(workStreams.id, input.streamId))
}

/**
 * After a manual queued-to-admitted write commits (see {@link assertManualAdmissionAllowed}): the same
 * admission batch scheduler admission runs, so what was held while parked arrives as one turn rather
 * than item by item, then the turns pickup held are released.
 */
export async function emitManualAdmissionEffects(workStreamId: string): Promise<void> {
  try {
    const { deliverAdmissionBatch } = await import('./admission-batch')
    await deliverAdmissionBatch(workStreamId)
    const { releaseHeldExecutions } = await import('./parked-crew')
    await releaseHeldExecutions(workStreamId)
  } catch (err) {
    log.warn(`Admission batch after manual admission of work stream ${workStreamId} failed:`, err)
  }
}

async function countAdmitted(tx: DbTransaction, squadId: string, excludeId?: string): Promise<number> {
  const rows = await tx
    .select({ id: workStreams.id })
    .from(workStreams)
    .where(and(eq(workStreams.squadId, squadId), inArray(workStreams.status, WORK_STREAM_ADMITTED_STATUSES)))
  return rows.filter((r) => r.id !== excludeId).length
}

/**
 * Called inside `WorkStream.create`'s transaction, after the insert (which
 * lands as `pending` = admitted) and after `syncDependencyWaits` has written
 * one open record per unsatisfied dependency.
 *
 * Admissibility here MUST match {@link promoteEligibleQueuedStreams}: a stream
 * is admissible iff it has no open wait AND a slot is free. Creation used to
 * check only the cap, so a stream created with `--depends-on` an unfinished
 * stream was admitted on the spot — it displayed as "waiting on dependency"
 * while holding a slot, and, worse, `WorkStream.create`'s
 * `status !== 'queued'` guard let the assignment notification through, so the
 * assignee was told the work was handed to it and started immediately on work
 * that was supposed to be gated. The wait check below is what makes the two
 * admission paths agree.
 *
 * Ordering matters: the wait check runs BEFORE the cap read, because the cap
 * being `null` (unlimited) must not skip it — an unlimited squad is exactly
 * where the old bug was worst, since it returned 'admitted' unconditionally.
 */
export async function admitOrQueueAtCreation(
  tx: DbTransaction,
  input: { squadId: string; streamId: string }
): Promise<'admitted' | 'queued'> {
  const [blockingWait] = await admissionBlockingWaits(tx, input.streamId)
  if (blockingWait) {
    // No squad lock: demoting a stream that was never counted releases
    // nothing, so there is no admission race to serialize against.
    await tx
      .update(workStreams)
      .set({ status: 'queued', updatedAt: new Date() })
      .where(eq(workStreams.id, input.streamId))
    return 'queued'
  }

  const [capRow] = await tx
    .select({ cap: squads.maxConcurrentWorkStreams })
    .from(squads)
    .where(eq(squads.id, input.squadId))
  const cap = capRow?.cap ?? null
  // Serialize squad admission as well as the machine-wide claim, including
  // unlimited squads: their host is not unlimited.
  await tx.select({ id: squads.id }).from(squads).where(eq(squads.id, input.squadId)).for('update')
  const admitted = await countAdmitted(tx, input.squadId, input.streamId)
  if ((cap === null || admitted < cap) && (await reserveWorkStreamHostCapacity(tx, input)).allowed) return 'admitted'

  await tx
    .update(workStreams)
    .set({ status: 'queued', updatedAt: new Date() })
    .where(eq(workStreams.id, input.streamId))
  return 'queued'
}

export interface DemotionStopDeps {
  loadAgent?: (id: string) => Promise<{
    id: string
    status: AgentStatus
    getSandboxId: () => Promise<string>
  } | null>
  /** Admitted streams the agent is bound to (assignee or member). */
  listAdmittedStreams?: (agentId: string) => Promise<{ id: string }[]>
  removeSandbox?: (sandboxId: string) => Promise<void>
}

/**
 * The resource release for a stream demoted to `queued`: gracefully stop each
 * bound agent's PERSONAL sandbox unless another admitted stream still binds
 * that agent. Nothing is terminated or archived — `~/.private` and the shared
 * squad workspace stay in place; re-admission lazily cold-starts boxes on the
 * next execution. Best-effort: failures are logged, never thrown (the idle
 * reaper + keepalive gate collect anything missed).
 */
export async function stopSandboxesForDemotedStream(
  ws: Pick<WorkStream, 'id' | 'assigneeAgentId' | 'agentIds'>,
  deps: DemotionStopDeps = {}
): Promise<void> {
  const loadAgent = deps.loadAgent ?? (async (id: string) => (await import('../../entities/Agent')).Agent.find(id))
  const listAdmittedStreams =
    deps.listAdmittedStreams ?? ((agentId: string) => WorkStream.listForAgent(agentId, WORK_STREAM_ADMITTED_STATUSES))
  const removeSandbox =
    deps.removeSandbox ??
    (async (sandboxId: string) => (await import('../sandbox')).getSandboxManager().removeSandbox(sandboxId))

  const borrowed = await borrowedActorsForWorkStream(db, ws.id)
  for (const agentId of collectWorkStreamAgentIds(ws)) {
    // A borrowed session's sandbox belongs to its agent, not to this stream.
    if (borrowed.has(agentId)) continue
    try {
      const agent = await loadAgent(agentId)
      if (!agent || !isLiveAgentStatus(agent.status)) continue
      const sandboxId = await agent.getSandboxId()
      // Only personal boxes are gated — subagents (parent's box) and shared
      // system-manager boxes are never stopped here.
      if (sandboxId !== `agent_${agentId}`) continue
      const admitted = await listAdmittedStreams(agentId)
      if (admitted.some((s) => s.id !== ws.id)) continue
      await removeSandbox(sandboxId)
    } catch (err) {
      log.warn(`Failed to stop sandbox for agent ${agentId} of queued work stream ${ws.id}:`, err)
    }
  }
}

/** Shared post-transition side effects for admitted → queued moves. */
export async function handleStreamDemotedToQueued(ws: WorkStream, deps: DemotionStopDeps = {}): Promise<void> {
  await stopSandboxesForDemotedStream(ws, deps)
  try {
    await promoteEligibleQueuedStreams(ws.squadId)
  } catch (err) {
    log.warn(`Post-demotion promotion failed for squad ${ws.squadId}:`, err)
  }
}

export class WorkStreamBusyError extends Error {
  constructor(
    readonly workStreamId: string,
    readonly workStreamTitle: string,
    readonly agentId: string,
    readonly executionId: string,
    readonly executionStatus: Extract<ExecutionStatus, 'running' | 'stopping'>
  ) {
    super(`Cannot park work stream ${workStreamId} ("${workStreamTitle}"): assigned/bound agent ${agentId} has an in-flight ${executionStatus} execution (${executionId}) that may belong to this or another work stream.
Parking would discard its in-flight turn and stop its sandbox.

To park this stream:
  1. Message ${agentId} asking it to stop at a safe point and confirm when it has stopped (commit/push anything in progress first).
  2. Wait for it to report that it has stopped and for its execution to end.
  3. Retry \`ficus workstream park ${workStreamId}\`.

Alternatives that need no coordination: park a different stream to free the slot, or lower this stream's priority so the scheduler prefers the work you want admitted.

Only if the work is genuinely abandonable: \`ficus workstream park ${workStreamId} --preempt-running\` (discards the in-flight turn).`)
    this.name = 'WorkStreamBusyError'
  }
}

type InFlightExecution = {
  id: string
  agentId: string
  status: Extract<ExecutionStatus, 'running' | 'stopping'>
}

type DemotionBinding = Pick<WorkStreamRow, 'id' | 'title' | 'assigneeAgentId' | 'agentIds'>

let demotionLockObserver: ((agentIds: string[]) => Promise<void>) | undefined
let demotionLockStepObserver: ((phase: 'before' | 'after', agentId: string) => Promise<void>) | undefined

/** Test-only lock observer; production callers cannot replace the safety query. */
export function setDemotionLockObserverForTest(observer?: (agentIds: string[]) => Promise<void>): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Demotion lock observer is test-only')
  demotionLockObserver = observer
}

export function setDemotionLockStepObserverForTest(
  observer?: (phase: 'before' | 'after', agentId: string) => Promise<void>
): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('Demotion lock step observer is test-only')
  demotionLockStepObserver = observer
}

async function lockDemotionAgents(tx: DbTransaction, agentIds: string[]): Promise<void> {
  for (const agentId of [...agentIds].sort()) {
    await demotionLockStepObserver?.('before', agentId)
    await acquireAgentQueueLock(tx, agentId)
    await demotionLockStepObserver?.('after', agentId)
  }
}

function borrowedExecutionScope(streamId: string, borrowed: Set<string>): SQL | undefined {
  return borrowed.size
    ? or(notInArray(executions.agentId, [...borrowed]), sql`${executions.flowContext}->>'workStreamId' = ${streamId}`)
    : undefined
}

/** Guard a manual active -> queued write while its work-stream row is locked. */
export async function guardManualWorkStreamDemotion(
  tx: DbTransaction,
  stream: DemotionBinding,
  preemptRunning = false
): Promise<InFlightExecution | null> {
  const borrowed = await borrowedActorsForWorkStream(tx, stream.id)
  const agentIds = [...new Set([...collectWorkStreamAgentIds(stream), ...borrowed])]
  // Queue locks serialize against execution creation. Sort independently of
  // diagnostic preference so overlapping streams cannot deadlock each other.
  await lockDemotionAgents(tx, agentIds)
  await demotionLockObserver?.(agentIds)
  if (agentIds.length === 0) return null

  const assigneeRank = sql<number>`case when ${executions.agentId} = ${stream.assigneeAgentId}::uuid then 0 else 1 end`
  const statusRank = sql<number>`case when ${executions.status} = 'running' then 0 else 1 end`
  const [execution] = await tx
    .select({ id: executions.id, agentId: executions.agentId, status: executions.status })
    .from(executions)
    .where(
      and(
        inArray(executions.agentId, agentIds),
        inArray(executions.status, ['running', 'stopping']),
        borrowedExecutionScope(stream.id, borrowed)
      )
    )
    .orderBy(assigneeRank, statusRank, desc(executions.startedAt), desc(executions.id))
    .limit(1)
  const inFlight = (execution as InFlightExecution | undefined) ?? null
  if (inFlight && !preemptRunning) {
    throw new WorkStreamBusyError(stream.id, stream.title, inFlight.agentId, inFlight.id, inFlight.status)
  }
  return inFlight
}

export interface ParkWorkStreamOptions extends DemotionStopDeps {
  preemptRunning?: boolean
}

export interface ParkResult {
  /** The stream AFTER the post-park promotion pass (it may have won its slot back). */
  stream: WorkStream
  /**
   * True when the freed slot went straight back to this stream (it was the
   * highest-priority eligible queued stream — a disruptive no-op park). Callers
   * should surface a warning: park a lower-priority stream, or lower this
   * stream's priority first.
   */
  reAdmitted: boolean
}

/**
 * Park an admitted work stream. Parking a quiescent stream is lossless:
 * prompts, bindings, and files remain. Parking a running stream destroys its
 * in-flight turn and stops its sandbox, so it requires explicit preemption.
 * Transactional claim-or-skip: the stream row is locked, the status guard is
 * re-checked, and continuation is invalidated when leaving `in_progress`.
 */
export async function parkWorkStream(id: string, options: ParkWorkStreamOptions = {}): Promise<ParkResult> {
  const { parkedRow, preemptedExecution } = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(workStreams).where(eq(workStreams.id, id)).for('update')
    if (!row) throw new Error(`Work stream ${id} not found`)
    if (!WORK_STREAM_ADMITTED_STATUSES.includes(row.status)) {
      throw new WorkStreamNotParkableError(row.status)
    }
    const liveExecution = await guardManualWorkStreamDemotion(tx, row, options.preemptRunning)
    const now = new Date()
    const [updated] = await tx
      .update(workStreams)
      .set({ status: 'queued', updatedAt: now })
      .where(and(eq(workStreams.id, id), inArray(workStreams.status, WORK_STREAM_ADMITTED_STATUSES)))
      .returning()
    if (!updated) throw new WorkStreamNotParkableError(row.status)
    if (!(await borrowedActorsForWorkStream(tx, id)).size) await invalidateContinuationCycle(tx, id)
    return { parkedRow: updated, preemptedExecution: liveExecution }
  })

  if (preemptedExecution) {
    const { Execution } = await import('../../entities/Execution')
    const scoped = await Execution.find(preemptedExecution.id)
    if (scoped?.flowContext?.borrowedLegacyAssignment && scoped.flowContext.workStreamId === id)
      await scoped.requestStopWithSignal()
    log.warn(
      `Preempted in-flight work for work stream ${parkedRow.id} ("${parkedRow.title}"): agent ${preemptedExecution.agentId}, execution ${preemptedExecution.id}, status ${preemptedExecution.status}`
    )
  }

  const ws = new WorkStream(parkedRow)
  eventEmitter.emit('workStream.updated', { workStreamId: ws.id, squadId: ws.squadId })
  await handleStreamDemotedToQueued(ws, options)
  // Report the post-promotion truth: at equal effective priority the parked
  // stream's older created_at wins ties (spec), so it can immediately win its
  // own slot back — a park the caller should know achieved nothing.
  const fresh = await WorkStream.mustFind(ws.id)
  return { stream: fresh, reAdmitted: WORK_STREAM_ADMITTED_STATUSES.includes(fresh.status) }
}

interface PromotionScanRow {
  pause?: WorkStreamRow['pause']
  id: string
  title: string
  status: WorkStreamRow['status']
  priority: WorkStreamRow['priority']
  dependsOn: string[] | null
  dependencyEdges: DependencyEdges | null
  createdAt: Date
  metadata: unknown
}

/**
 * The in-transaction promotion pass. Caller MUST hold the squad-row lock (the
 * admission mutex) and pass the cap read under it. Eligible = every dependsOn
 * edge is satisfied (its dependency is `done`, or a `ready` edge has unlocked)
 * AND the stream has NO open wait (a queued stream parked on
 * a review/question/manual/dependency wait holds no queue position). Each
 * winner is promoted `queued → active` with a status-guarded UPDATE so a
 * concurrent promotion can never double-admit.
 */
async function promoteEligibleWithinTx(
  tx: DbTransaction,
  squadId: string,
  cap: number | null,
  afterCommit: Array<() => void>
): Promise<{ promotedRows: WorkStreamRow[]; canceledDepRows: PromotionScanRow[] }> {
  const all: PromotionScanRow[] = await tx
    .select({
      id: workStreams.id,
      title: workStreams.title,
      status: workStreams.status,
      priority: workStreams.priority,
      dependsOn: workStreams.dependsOn,
      dependencyEdges: workStreams.dependencyEdges,
      createdAt: workStreams.createdAt,
      metadata: workStreams.metadata,
      pause: workStreams.pause,
    })
    .from(workStreams)
    .where(eq(workStreams.squadId, squadId))
    .orderBy(asc(workStreams.createdAt), asc(workStreams.id))

  // `ready` edges unlock here, for every live stream that still waits on one
  // (a parked stream, or an active one inside its grace): two set-based reads,
  // then one guarded write per edge that actually unlocks.
  const awaitingReady = all
    .filter((s) => s.status !== 'done' && s.status !== 'canceled')
    .map((s) => ({ stream: s, pending: pendingReadyDependencyIds(s) }))
    .filter((entry) => entry.pending.length > 0)
  if (awaitingReady.length > 0) {
    const ready = await loadReadyDependencyIds(
      tx,
      awaitingReady.flatMap((entry) => entry.pending)
    )
    for (const { stream, pending } of awaitingReady) {
      for (const dep of pending) {
        if (!ready.has(dep)) continue
        const at = new Date()
        if (await unlockReadyEdge(tx, stream.id, dep, at)) {
          stream.dependencyEdges = {
            ...stream.dependencyEdges,
            [dep]: { ...stream.dependencyEdges![dep], readyUnlockedAt: at.toISOString() },
          }
          // The unlock closed a dependency wait: a merged stream it held open finishes now.
          afterCommit.push(() => {
            void import('../workflows/merge-finish')
              .then(({ finishMergedAfterHoldClosed }) => finishMergedAfterHoldClosed([stream.id]))
              .catch(() => {
                // The flow reconciler finishes it on its next pass.
              })
          })
        }
      }
    }
  }

  const queued = all.filter((s) => s.status === 'queued' && !s.pause)
  if (queued.length === 0) return { promotedRows: [], canceledDepRows: [] }

  const admittedCount = all.filter((s) => WORK_STREAM_ADMITTED_STATUSES.includes(s.status)).length
  const freeSlots = cap === null ? queued.length : Math.max(0, cap - admittedCount)

  // Dependencies may live outside this squad — resolve any unknown ids globally.
  const knownIds = new Set(all.map((s) => s.id))
  const externalDepIds = [...new Set(queued.flatMap((s) => s.dependsOn ?? []))].filter((id) => !knownIds.has(id))
  const externalDeps =
    externalDepIds.length > 0
      ? await tx
          .select({ id: workStreams.id, status: workStreams.status })
          .from(workStreams)
          .where(inArray(workStreams.id, externalDepIds))
      : []
  const statusOf = new Map<string, string>([
    ...all.map((s): [string, string] => [s.id, s.status]),
    ...externalDeps.map((s): [string, string] => [s.id, s.status]),
  ])

  // An unlock the stream never started on does not outlive its dependency:
  // canceled while the dependent is still queued, the unlock is taken back and
  // the stream is flagged below like any canceled-dependency stream. It is
  // never admitted onto, or stacked on, abandoned work.
  for (const stream of queued) {
    for (const dep of stream.dependsOn ?? []) {
      const edge = stream.dependencyEdges?.[dep]
      if (statusOf.get(dep) !== 'canceled' || !edge?.readyUnlockedAt || edge.stack) continue
      if (await relockUnstartedReadyEdge(tx, stream.id, dep))
        stream.dependencyEdges = { ...stream.dependencyEdges, [dep]: { condition: 'ready' } }
    }
  }

  // A `ready` edge the stream has started on is settled: its dependency being
  // canceled afterwards is a notice to the dependent, not a stuck stream.
  const canceledDepRows = queued.filter((s) =>
    (s.dependsOn ?? []).some(
      (d) => statusOf.get(d) === 'canceled' && !isDependencyEdgeSatisfied(s.dependencyEdges, d, 'canceled')
    )
  )

  if (freeSlots === 0) return { promotedRows: [], canceledDepRows }

  // Scoped waits hold admission only when every active branch is blocked.
  const hasOpenWait = await admissionBlockedStreamIds(
    tx,
    queued.map((stream) => stream.id)
  )

  const effective = computeEffectivePriorities(
    all.map((s) => ({
      id: s.id,
      title: s.title,
      priority: s.priority,
      status: s.status,
      dependsOn: s.dependsOn ?? [],
    }))
  )

  // Rule (a): no wait holds every branch. Rule (b): something arrived that no open wait would hold
  // on an admitted stream. Order: effective priority, a person's pending work, then creation time.
  const eligible = await admissionOrder(
    tx,
    queued
      .filter((s) => (s.dependsOn ?? []).every((d) => isDependencyEdgeSatisfied(s.dependencyEdges, d, statusOf.get(d))))
      .map((s) => ({ id: s.id, createdAt: s.createdAt, effective: effective.get(s.id)?.effective ?? s.priority })),
    hasOpenWait
  )

  const promotedRows: WorkStreamRow[] = []
  for (const winner of eligible) {
    if (promotedRows.length >= freeSlots) break
    const host = await reserveWorkStreamHostCapacity(tx, { squadId, streamId: winner.id })
    if (!host.allowed) continue
    const [updated] = await tx
      .update(workStreams)
      .set({ status: 'active', lastAdmittedAt: sql`clock_timestamp()`, updatedAt: new Date() })
      .where(and(eq(workStreams.id, winner.id), eq(workStreams.status, 'queued')))
      .returning()
    if (updated) {
      await persistFlowReadmission(tx, updated, afterCommit)
      promotedRows.push(updated)
    }
  }
  return { promotedRows, canceledDepRows }
}

/** Post-commit side effects for promoted streams (events + deferred assignment notifications). */
async function emitPromotionEffects(promoted: WorkStream[]): Promise<void> {
  for (const ws of promoted) {
    eventEmitter.emit('workStream.updated', { workStreamId: ws.id, squadId: ws.squadId })
    // A stream admitted on a `ready` dependency starts on that dependency's
    // branch: settle it before anyone is dispatched or notified.
    if (Object.keys(ws.dependencyEdges).length > 0) {
      const { settleStackDecisionsSafely } = await import('./dependency-stacking')
      await settleStackDecisionsSafely(ws.id)
    }
    // Everything held for the crew while parked reaches each recipient in one turn, before the
    // ordinary dispatch path can hand any of it over piecemeal.
    const { deliverAdmissionBatch } = await import('./admission-batch')
    await deliverAdmissionBatch(ws.id)
    // Turns pickup held while the stream was parked may start now.
    const { releaseHeldExecutions } = await import('./parked-crew')
    await releaseHeldExecutions(ws.id)
    const { ensureFlowDispatch } = await import('../workflows/execution')
    if (await ensureFlowDispatch(ws.id)) continue
    if (ws.assigneeAgentId) {
      // Deferred from creation (assignment notifications are suppressed while
      // queued so the crew doesn't start work without a slot).
      try {
        const { notifyWorkStreamAssigned } = await import('../squad/work-stream-notifications')
        await notifyWorkStreamAssigned(ws, ws.assigneeAgentId)
      } catch (err) {
        log.warn(`Failed to notify assignee of admitted work stream ${ws.id}:`, err)
      }
      eventEmitter.emit('workStream.assigned', {
        workStreamId: ws.id,
        squadId: ws.squadId,
        agentId: ws.assigneeAgentId,
      })
    }
  }
}

/**
 * Admit eligible queued streams while slots are free, highest effective
 * priority first (ties: created_at, then id). Runs under the squad-row lock.
 * Queued streams stuck behind a *canceled* dependency are flagged + surfaced
 * to the manager exactly once (never silently admitted).
 */
export async function promoteEligibleQueuedStreams(squadId: string): Promise<WorkStream[]> {
  const afterCommit: Array<() => void> = []
  const { promotedRows, canceledDepRows } = await db.transaction(async (tx) => {
    const [squad] = await tx
      .select({ cap: squads.maxConcurrentWorkStreams })
      .from(squads)
      .where(eq(squads.id, squadId))
      .for('update')
    if (!squad) return { promotedRows: [] as WorkStreamRow[], canceledDepRows: [] as PromotionScanRow[] }
    return promoteEligibleWithinTx(tx, squadId, squad.cap, afterCommit)
  })

  afterCommit.forEach((callback) => callback())
  const promoted = promotedRows.map((row) => new WorkStream(row))
  await emitPromotionEffects(promoted)
  await surfaceCanceledDependencies(canceledDepRows)

  return promoted
}

export interface AdmissionMaintenanceResult {
  parked: WorkStream[]
  promoted: WorkStream[]
}

/**
 * The admission maintenance pass: idle auto-park, then promotion, each in its
 * own transaction under the squad-row lock (the admission mutex); promotion
 * runs only after the park half has committed and released crew queue locks.
 *
 * Auto-park: an `active` stream that has been idle for the squad grace
 * (`blocked_grace_minutes`, NULL → 30, 0 = immediate) is parked (→ `queued`):
 * a wait holds every branch or the flow rests on its pull request, no crew
 * execution is live, and the grace has run from the latest of the wait opening
 * (or the flow reaching completion-ready), the last admission and the last crew
 * turn ending ({@link idleForGrace}). NO wait-type exemptions: dependency,
 * question, review and manual waits all park. The overdue comparison uses
 * clock_timestamp(), not now() — now() is frozen at BEGIN, so a deadline
 * judged after the lock wait would use a stale reading (frozen-clock rule).
 *
 * Wait resolution never changes status by itself; a parked stream becomes
 * admissible in place (or by an arrival that asks for capacity) and competes
 * by effective priority, a person's pending work, then createdAt — which is
 * exactly the promotion half of this pass.
 */
export async function runSquadAdmissionMaintenance(
  squadId: string,
  deps: DemotionStopDeps = {}
): Promise<AdmissionMaintenanceResult> {
  const afterCommit: Array<() => void> = []
  const parkedRows = await db.transaction(async (tx) => {
    const [squad] = await tx
      .select({ cap: squads.maxConcurrentWorkStreams, grace: squads.blockedGraceMinutes })
      .from(squads)
      .where(eq(squads.id, squadId))
      .for('update')
    if (!squad) return [] as WorkStreamRow[]

    const graceMinutes = squad.grace ?? DEFAULT_BLOCKED_GRACE_MINUTES
    const overdue = await tx
      .select({ id: workStreams.id })
      .from(workStreams)
      .where(
        and(
          eq(workStreams.squadId, squadId),
          eq(workStreams.status, 'active'),
          // Candidates only; idleForGrace decides. A completion-ready flow may rest on its pull request
          // with no wait at all: it is a candidate only when unpaused and neither admitted nor changed
          // within the grace. The flow run's time is stored without a zone, as UTC (how the server
          // writes it and how the column is read), so it is compared against the UTC clock in SQL.
          sql`(( ${workStreams.pause} IS NOT NULL AND (${workStreams.pause}->>'parkAt')::timestamptz <= clock_timestamp()) OR (${workStreams.pause} IS NULL AND EXISTS (
            SELECT 1 FROM ${workStreamWaits} w
            WHERE w.work_stream_id = ${workStreams.id}
              AND w.closed_at IS NULL
              AND w.opened_at <= clock_timestamp() - make_interval(mins => ${graceMinutes})
          )) OR (${workStreams.pause} IS NULL
            AND (${workStreams.lastAdmittedAt} IS NULL OR ${workStreams.lastAdmittedAt} <= clock_timestamp() - make_interval(mins => ${graceMinutes}))
            AND EXISTS (
              SELECT 1 FROM ${workStreamFlowRuns} r
              WHERE r.work_stream_id = ${workStreams.id}
                AND r.activated
                AND r.state->>'status' = 'completion-ready'
                AND r.updated_at <= (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(mins => ${graceMinutes})
          )))`
        )
      )

    // Lock order (see pause.ts): every stream row before any agent queue lock. So: find the streams
    // that could park from lock-free reads, lock their rows (sorted), then lock their crews' queues
    // (sorted), and only then decide under the locks. A stream that cannot park takes no lock.
    const candidates: WorkStreamRow[] = []
    for (const { id } of overdue) {
      const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, id))
      if (stream && (stream.pause || (await idleForGrace(tx, stream, graceMinutes)).idle)) candidates.push(stream)
    }
    const locked: WorkStreamRow[] = []
    for (const { id } of [...candidates].sort((a, b) => a.id.localeCompare(b.id))) {
      const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, id)).for('update')
      if (stream?.status === 'active') locked.push(stream)
    }
    const crews = new Map<string, string[]>()
    for (const stream of locked) if (!stream.pause) crews.set(stream.id, await crewOf(tx, stream))
    // No execution can be created for these crews between the check below and the status write.
    await lockDemotionAgents(tx, [...new Set([...crews.values()].flat())])

    const parkedRows: WorkStreamRow[] = []
    const now = new Date()
    for (const stream of locked) {
      const id = stream.id
      if (!stream.pause && !(await idleForGrace(tx, stream, graceMinutes, crews.get(id))).idle) continue
      const [updated] = await tx
        .update(workStreams)
        .set({ status: 'queued', updatedAt: now })
        .where(and(eq(workStreams.id, id), eq(workStreams.status, 'active')))
        .returning()
      if (updated) {
        parkedRows.push(updated)
        await invalidateContinuationCycle(tx, id)
      }
    }

    return parkedRows
  })

  // Promotion runs in its own transaction, after the park half has released the crew queue locks:
  // it writes other streams' rows, and a send that holds one of those rows while it waits for a
  // crew's queue would otherwise deadlock against this pass. The squad row lock is taken again.
  const { promotedRows, canceledDepRows } = await db.transaction(async (tx) => {
    const [squad] = await tx
      .select({ cap: squads.maxConcurrentWorkStreams })
      .from(squads)
      .where(eq(squads.id, squadId))
      .for('update')
    if (!squad) return { promotedRows: [] as WorkStreamRow[], canceledDepRows: [] as PromotionScanRow[] }
    return promoteEligibleWithinTx(tx, squadId, squad.cap, afterCommit)
  })

  const parked = parkedRows.map((row) => new WorkStream(row))
  for (const ws of parked) {
    eventEmitter.emit('workStream.updated', { workStreamId: ws.id, squadId: ws.squadId })
    // Promotion already ran in this pass — release resources only
    // (no handleStreamDemotedToQueued, which would re-run promotion).
    await stopSandboxesForDemotedStream(ws, deps)
  }

  afterCommit.forEach((callback) => callback())
  const promoted = promotedRows.map((row) => new WorkStream(row))
  await emitPromotionEffects(promoted)
  await surfaceCanceledDependencies(canceledDepRows)

  return { parked, promoted }
}

/**
 * Idle parking (docs/wiki/workflows.md, "Pause, park, and resume"): an admitted stream gives its
 * capacity back once it has had nothing deliverable and no live crew execution for the grace. Nothing
 * is deliverable while a wait holds every branch; the grace runs from the latest of when that wait
 * opened, when the stream was last admitted, and when its last crew execution ended. A stream
 * admitted to handle an event past an old wait is therefore not parked again mid-turn, and an agent
 * that is working is never parked from under itself. Read without locks to find candidates, then
 * again under the stream row and crew queue locks to decide.
 *
 * A completion-ready stream that waits only for its pull request has nothing deliverable either
 * ({@link restsOnPullRequest}) unless an arrival asks for its agent; its grace runs from the latest
 * flow transition (reaching completion-ready) instead of a wait. Any other stream with no wait never
 * parks here.
 */
async function crewOf(tx: DbTransaction, stream: WorkStreamRow): Promise<string[]> {
  const crew = new Set([...collectWorkStreamAgentIds(stream), ...(await borrowedActorsForWorkStream(tx, stream.id))])
  const bindings = await tx
    .select({ agentId: workflowBindings.agentId })
    .from(workflowBindings)
    .where(eq(workflowBindings.workStreamId, stream.id))
  for (const binding of bindings) crew.add(binding.agentId)
  return [...crew]
}

async function idleForGrace(
  tx: DbTransaction,
  stream: WorkStreamRow,
  graceMinutes: number,
  knownCrew?: string[]
): Promise<{ idle: boolean }> {
  const waitSince = admissionBlockedSince(await admissionBlockingWaits(tx, stream.id))
  const since = waitSince ?? (await pullRequestRestSince(tx, stream))
  if (since == null) return { idle: false }
  const crew = knownCrew ?? (await crewOf(tx, stream))
  let lastTurnEnded: number | null = null
  const scope = borrowedExecutionScope(stream.id, await borrowedActorsForWorkStream(tx, stream.id))
  if (crew.length) {
    const [live] = await tx
      .select({ id: executions.id })
      .from(executions)
      .where(and(inArray(executions.agentId, crew), inArray(executions.status, [...LIVE_EXECUTION_STATUSES]), scope))
      .limit(1)
    if (live) return { idle: false }
    // A delivery turn that failed needs attention, which only an admitted stream shows
    // (`execution_failed`): a stream resting on its pull request keeps its capacity until a newer
    // turn settles it.
    if (waitSince == null) {
      const { loadSurfacedFailures } = await import('./derived-state')
      if ((await loadSurfacedFailures(crew, tx, scope)).size) return { idle: false }
    }
    lastTurnEnded = (await lastCrewTurnEnded(tx, crew, scope))?.getTime() ?? null
  }
  // clock_timestamp(), not now(): now() is frozen at BEGIN, before the lock waits above.
  const [clock] = await tx.execute<{ now: Date }>(sql`SELECT clock_timestamp() AS now`)
  if (!clock) return { idle: false }
  const idleSince = Math.max(since, stream.lastAdmittedAt?.getTime() ?? 0, lastTurnEnded ?? 0)
  return { idle: idleSince <= new Date(clock.now).getTime() - graceMinutes * 60_000 }
}

/**
 * When the crew's last execution ended. `ended_at` is stored without a time zone and the driver
 * hands it over as text, so it is mapped through the column (read as UTC), never `new Date(text)`,
 * which would read it in the host's zone.
 */
export async function lastCrewTurnEnded(store: DbHandle, crew: string[], scope?: SQL): Promise<Date | null> {
  if (!crew.length) return null
  const [ended] = await store
    .select({ at: sql<Date | null>`max(${executions.endedAt})`.mapWith(executions.endedAt) })
    .from(executions)
    .where(and(inArray(executions.agentId, crew), scope))
  return ended?.at ?? null
}

/**
 * When an admitted stream started resting on its pull request: the flow's latest transition, which
 * is reaching completion-ready or anything since. Null when it does not rest there, or when something
 * recorded for it still asks for its agent. `updated_at` has no zone; selected as the column, it is
 * read as UTC like `lastCrewTurnEnded`, whatever the host's zone.
 */
async function pullRequestRestSince(tx: DbTransaction, stream: WorkStreamRow): Promise<number | null> {
  const [run] = await tx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, stream.id))
  if (!restsOnPullRequest(run, stream.metadata)) return null
  if ((await streamsWantingCapacity(tx, [stream.id])).size) return null
  return run!.updatedAt.getTime()
}

/**
 * Flag queued streams whose dependency was canceled (not done) and notify the
 * manager/owner once: they need a decision (re-point or cancel) — the stream
 * is never silently admitted with an unmet dependency.
 */
async function surfaceCanceledDependencies(rows: PromotionScanRow[]): Promise<void> {
  for (const row of rows) {
    try {
      const metadata = (row.metadata as Record<string, unknown> | null) ?? {}
      const admission = (metadata.admission as Record<string, unknown> | undefined) ?? {}
      if (admission.canceledDependencyNotifiedAt) continue

      const ws = await WorkStream.find(row.id)
      if (!ws || ws.status !== 'queued') continue

      const nextMetadata = {
        ...ws.metadata,
        admission: {
          ...((ws.metadata.admission as Record<string, unknown> | undefined) ?? {}),
          canceledDependencyNotifiedAt: new Date().toISOString(),
        },
      }
      await db
        .update(workStreams)
        .set({ metadata: nextMetadata, updatedAt: new Date() })
        .where(eq(workStreams.id, row.id))

      const { notifyWorkStreamDependencyCanceled } = await import('../squad/work-stream-notifications')
      await notifyWorkStreamDependencyCanceled(await WorkStream.mustFind(row.id))
    } catch (err) {
      log.warn(`Failed to surface canceled dependency for queued work stream ${row.id}:`, err)
    }
  }
}

let handlersRegistered = false

/**
 * Rule (b): something recorded for a parked stream may make it want capacity. Ask for admission at
 * once instead of at the next reconciler pass, which stays the backstop.
 */
export async function requestAdmissionForArrival({
  squadId,
  parked,
}: {
  squadId: string
  parked?: boolean
}): Promise<void> {
  if (!parked || !squadId) return
  await promoteEligibleQueuedStreams(squadId).catch((err) =>
    log.warn(`Admission after an arrival failed for squad ${squadId}:`, err)
  )
}

/**
 * Promotion triggers: a slot frees (stream → done/canceled) — which is also
 * the "dependency resolved" signal, since deps resolve by completing.
 * Parking triggers promotion directly in {@link parkWorkStream}; the periodic
 * reconciler is the backstop for anything missed (including cross-squad
 * dependency completions). Idempotent.
 */

/**
 * Post-cap/grace-change admission with bounded retry. The settings update must
 * never fail because promotion hiccuped, but a SWALLOWED transient (a deadlock
 * with a concurrent transaction, a serialization failure) previously meant a
 * raised cap silently admitted nobody until the periodic reconciler — observed
 * as the intermittent "cap raised but stream still queued" CI failure, and in
 * production as a delayed admission after an operator raises the cap. Retry a
 * couple of times before giving up; the reconciler remains the backstop.
 */
export async function runSquadAdmissionMaintenanceWithRetry(
  squadId: string,
  opts: {
    attempts?: number
    /** Injection seam for tests. */
    run?: (squadId: string) => Promise<unknown>
    sleep?: (ms: number) => Promise<void>
  } = {}
): Promise<{ succeeded: boolean; attempts: number; lastError?: unknown }> {
  const attempts = Math.max(1, opts.attempts ?? 3)
  const run = opts.run ?? runSquadAdmissionMaintenance
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await run(squadId)
      return { succeeded: true, attempts: attempt }
    } catch (err) {
      lastError = err
      if (attempt < attempts) await sleep(50 * attempt)
    }
  }
  return { succeeded: false, attempts, lastError }
}

export function registerAdmissionHandlers(): void {
  if (handlersRegistered) return
  handlersRegistered = true
  // Streams built on this one hear that it merged or was canceled (the reconciler is the backstop).
  const tellStackedDependents = async (workStreamId: string) => {
    const { deliverStackNoticesForDependency } = await import('./dependency-stacking')
    await deliverStackNoticesForDependency(workStreamId).catch((err) =>
      log.warn(`Stack notices for dependents of work stream ${workStreamId} failed:`, err)
    )
  }
  eventEmitter.on('workStream.done', async ({ workStreamId, squadId }) => {
    if (workStreamId) await tellStackedDependents(workStreamId)
    if (!squadId) return
    await promoteEligibleQueuedStreams(squadId).catch((err) =>
      log.warn(`Admission on workStream.done failed for squad ${squadId}:`, err)
    )
  })
  eventEmitter.on('workStreamArrivals.changed', requestAdmissionForArrival)
  eventEmitter.on('workStream.canceled', async ({ workStreamId, squadId }) => {
    if (workStreamId) await tellStackedDependents(workStreamId)
    if (!squadId) return
    await promoteEligibleQueuedStreams(squadId).catch((err) =>
      log.warn(`Admission on workStream.canceled failed for squad ${squadId}:`, err)
    )
  })
}

/**
 * Reconciler pass: run the maintenance pass (grace auto-park + promotion) in
 * every squad that has queued streams OR active streams with an open wait.
 */
export async function runAdmissionReconcilerOnce(): Promise<void> {
  const { maintenanceStore } = await import('../maintenance/store')
  if (maintenanceStore.isPausedCached()) return
  const queuedSquads = await db
    .selectDistinct({ squadId: workStreams.squadId })
    .from(workStreams)
    .where(eq(workStreams.status, 'queued'))
  const waitingActiveSquads = await db
    .selectDistinct({ squadId: workStreams.squadId })
    .from(workStreams)
    .innerJoin(workStreamWaits, eq(workStreamWaits.workStreamId, workStreams.id))
    .where(and(eq(workStreams.status, 'active'), isNull(workStreamWaits.closedAt)))
  // An admitted stream may rest on its pull request with no wait; idle parking must visit it too.
  const completionReadySquads = await db
    .selectDistinct({ squadId: workStreams.squadId })
    .from(workStreams)
    .innerJoin(workStreamFlowRuns, eq(workStreamFlowRuns.workStreamId, workStreams.id))
    .where(
      and(
        eq(workStreams.status, 'active'),
        isNull(workStreams.pause),
        eq(workStreamFlowRuns.activated, true),
        sql`${workStreamFlowRuns.state}->>'status' = 'completion-ready'`
      )
    )
  const squadIds = [
    ...new Set([...queuedSquads, ...waitingActiveSquads, ...completionReadySquads].map((r) => r.squadId)),
  ]
  for (const squadId of squadIds) {
    try {
      await runSquadAdmissionMaintenance(squadId)
    } catch (err) {
      log.warn(`Admission reconciler failed for squad ${squadId}:`, err)
    }
  }
  // Persist what delivered or superseded referents already say about pending arrivals, and tell
  // open chats. Reads filter live, so this is bookkeeping, never what decides a held item.
  const { settleArrivalsAndAnnounce } = await import('./arrivals')
  await settleArrivalsAndAnnounce()
  // Nothing automatic runs a parked agent: check it, and raise an alert naming any turn that broke it.
  const { checkParkedExecutionInvariant, restoreStrandedSetAsideExecutions } = await import('./parked-crew')
  await checkParkedExecutionInvariant()
  // A turn set aside for a person's chat goes back to the queue when the chat turn ends; this puts back
  // any whose chat turn ended some other way (orphan settlement, startup recovery).
  await restoreStrandedSetAsideExecutions()
  try {
    const { reconcileStackedStreams } = await import('./dependency-stacking')
    await reconcileStackedStreams()
  } catch (err) {
    log.warn('Stacked work-stream reconciliation failed:', err)
  }
}

/**
 * A stream's work became ready (its flow reached completion with a bound
 * delivery pull request): run admission now in every squad holding a stream
 * that waits on it through a `ready` edge, instead of at the next reconciler
 * tick. One read; nothing happens for a stream nobody waits on.
 */
export async function admitDependentsOfReadyStream(workStreamId: string): Promise<void> {
  const waiting = await db
    .selectDistinct({ squadId: workStreams.squadId })
    .from(workStreams)
    .where(
      and(
        sql`${workStreams.dependsOn} @> ARRAY[${workStreamId}]::uuid[]`,
        inArray(workStreams.status, ['active', 'queued']),
        sql`${workStreams.dependencyEdges}->(${workStreamId}::text)->>'condition' = 'ready'`,
        sql`${workStreams.dependencyEdges}->(${workStreamId}::text)->>'readyUnlockedAt' IS NULL`
      )
    )
  for (const { squadId } of waiting) {
    await promoteEligibleQueuedStreams(squadId).catch((err) =>
      log.warn(`Admission after work stream ${workStreamId} became ready failed for squad ${squadId}:`, err)
    )
  }
}
