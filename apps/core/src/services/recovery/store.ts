import { completionDeliveryOwner } from '../integrations/outputs/routing-audience'
import { workflowContinuationKey, workStreamTargetForExecution } from '../workflows/current-routing'
import { currentRoutingFor } from '../workflows/current-routing-store'
import { SandboxOutageError } from '../sandbox/outage'
import { bashOutcomeUnknownForError } from '../sandbox/client/http-client'
import { ProviderRequestValidationError } from '../execution/provider-request-validation'
import { ExecutionRequeueLimitError } from '../execution/requeue-limit'
import { createLogger } from '../../lib/infra/logger'
import { scheduleTimeout, withDeadline, type Schedule } from '../../lib/infra/deadline'
import { recoveryRecipients, reportUnroutableRecovery } from './recipients'
import { recoveryDecisionText, recoveryDecisionView, sendRecoveryHoldNotices } from './decision'
import { z } from 'zod'
import { stripVTControlCharacters } from 'node:util'
import { createHash } from 'node:crypto'
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import {
  activeWorkflowAttempts,
  isLiveAgentStatus,
  RECOVERY_ATTEMPT_BUDGET,
  manualWaitDecisionSchema,
  type ManualWaitDecision,
  type StructuredManualWait,
  workStreamTitle,
} from '@ficus/shared'
import {
  db,
  agents,
  inbox,
  executions,
  recoveryAttempts,
  recoveryDecisions,
  recoveryEpisodes,
  workStreams,
  workStreamWaits,
  workStreamFlowRuns,
  workflowContinuations,
  workflowBindings,
} from '../../db'
import { successorRecoveryState, failedRecovery, continueRecovery, recoverySummary } from './policy'
import { announceWaitsClosed, openWait, type DbHandle } from '../work-streams/waits'
import { getContentSafetyRegistry } from '../security/content-safety-registry'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { restartContextForCommandError } from '../sandbox/command-drain'
import { resumedRunRetryContent, type ResumedRunObligations } from '../execution/resumed-run-failure'

const log = createLogger('recovery-store')

/**
 * How long one accounting step may hold a tool call. Accounting already fails open when the database
 * reports an error; a query that never answers must do the same instead of keeping a finished
 * command's result from the agent.
 */
export const RECOVERY_ACCOUNTING_DEADLINE_MS = 10_000

export type RecoveryRecord = typeof recoveryEpisodes.$inferSelect
export interface RecoveryOrigin {
  agentId: string
  executionId: string
}
export interface RecoveryActor {
  agentId?: string | null
  userId?: string | null
}
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Never stores raw output, command arguments, a stack or an unredacted error. */
export function lastErrorLine(error: unknown): string {
  const outcome = bashOutcomeUnknownForError(error)
  // The outage mapper knows why the box went away. Keep that explanation even
  // when SDK/recovery wrappers retain a transport loss further down the chain.
  const seen = new Set<Error>()
  let current = error
  while (current instanceof Error && !seen.has(current)) {
    if (current instanceof SandboxOutageError) {
      error = current
      break
    }
    seen.add(current)
    current = current.cause
  }
  if (outcome && !(error instanceof SandboxOutageError))
    return `Bash transport ${outcome.failureClass.replaceAll('_', ' ')}; command outcome is unknown.`
  const text = error instanceof Error ? error.message : String(error)
  const safe = getContentSafetyRegistry().redact(stripVTControlCharacters(text))
  const line = safe
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1)
  return (line || 'The operation stopped without a confirmed result.')
    .replace(/\/(?:home|tmp|run|proc|var)\/[^\s"'<>),;]+/g, '[internal path]')
    .replace(/\s+/g, ' ')
    .slice(0, 240)
}

/** Scope is a stream across its successor attempts, or this agent's standalone work. */
export async function recoveryScopeForAgent(
  tx: DbHandle,
  agentId: string,
  flowContext?: { workStreamId: string } | null
): Promise<string | null> {
  if (flowContext === undefined) {
    const running = await tx
      .select({ flowContext: executions.flowContext })
      .from(executions)
      .where(and(eq(executions.agentId, agentId), eq(executions.status, 'running')))
      .limit(2)
    if (running.length === 1) flowContext = running[0]!.flowContext
  }
  return flowContext?.workStreamId ?? null
}

async function trustedOrigin(tx: DbHandle, origin: RecoveryOrigin, lock = true) {
  const [execution] = await tx.select().from(executions).where(eq(executions.id, origin.executionId))
  if (!execution || execution.agentId !== origin.agentId)
    throw new Error('Recovery execution does not belong to this agent')
  const capturedStreamId = await recoveryScopeForAgent(tx, origin.agentId, execution.flowContext)
  // An exclusive workflow session with missing execution attribution is not a
  // standalone retry. The binding identifies a diagnostic owner only; it can
  // never populate the attempt, spend its budget, or authorize Continue.
  const [diagnosticBinding] = !capturedStreamId
    ? await tx
        .select({ workStreamId: workflowBindings.workStreamId })
        .from(workflowBindings)
        .innerJoin(workStreamFlowRuns, eq(workStreamFlowRuns.workStreamId, workflowBindings.workStreamId))
        .innerJoin(workStreams, eq(workStreams.id, workflowBindings.workStreamId))
        .where(
          and(
            eq(workflowBindings.agentId, origin.agentId),
            eq(workStreamFlowRuns.activated, true),
            sql`${workStreams.status} IN ('active', 'queued')`,
            sql`${workStreamFlowRuns.state}->>'status' IN ('running', 'paused', 'completion-ready')`
          )
        )
    : []
  const workStreamId = capturedStreamId ?? diagnosticBinding?.workStreamId ?? null
  const flowAttemptId = execution.flowContext?.attemptId ?? null
  if (lock) {
    if (workStreamId) await tx.select().from(workStreams).where(eq(workStreams.id, workStreamId)).for('update')
    await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, origin.agentId)).for('update')
  }
  const [run] = workStreamId
    ? await tx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, workStreamId))
    : []
  const attempt = run?.state.attempts.find((item) => item.id === flowAttemptId)
  const participant = attempt?.step?.kind === 'agent' ? attempt.step.participant : undefined
  const context = execution.flowContext
  const delivery = run?.activated && context?.deliveryVersion === run.version ? completionDeliveryOwner(run) : undefined
  const active =
    run?.activated && context?.deliveryVersion === undefined
      ? activeWorkflowAttempts(run.state).map((item) => item.id)
      : []
  return {
    execution,
    workStreamId,
    flowAttemptId,
    participant,
    active,
    deliveryVersion: context?.deliveryVersion,
    hasFlow: !!diagnosticBinding || run?.activated === true,
    current:
      flowAttemptId != null &&
      (context?.deliveryVersion === undefined
        ? active.includes(flowAttemptId) &&
          attempt?.stepId === context?.stepId &&
          run?.attemptAgents[String(flowAttemptId)] === origin.agentId
        : delivery?.attemptId === flowAttemptId &&
          delivery.stepId === context.stepId &&
          delivery.agentId === origin.agentId),
  }
}

function scopedOperation(
  source: { workStreamId: string | null; flowAttemptId: number | null; participant?: string; deliveryVersion?: number },
  operation: string
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        source.workStreamId,
        source.participant,
        operation,
        ...(source.deliveryVersion === undefined ? [] : [source.deliveryVersion]),
      ])
    )
    .digest('hex')
}

type RecoverySource = Awaited<ReturnType<typeof trustedOrigin>>

function unboundRecoveryOrigin(source: RecoverySource): boolean {
  return (source.hasFlow || source.flowAttemptId != null) && !source.current
}

function recoveryOperationKey(source: RecoverySource, operation: string): string {
  // Hold late facts without taking the live successor's operation key or
  // inheriting its counters. For an ambiguous origin use only the captured execution.
  return unboundRecoveryOrigin(source)
    ? createHash('sha256')
        .update(
          JSON.stringify([
            source.workStreamId,
            source.execution.agentId,
            source.flowAttemptId ?? source.execution.id,
            'unbound',
            operation,
          ])
        )
        .digest('hex')
    : scopedOperation(source, operation)
}

async function activeRecovery(executor: DbHandle, source: RecoverySource, operation: string, lock = false) {
  const query = executor
    .select()
    .from(recoveryEpisodes)
    .where(
      and(
        inArray(
          recoveryEpisodes.operationKey,
          unboundRecoveryOrigin(source)
            ? [recoveryOperationKey(source, operation), scopedOperation(source, operation)]
            : [recoveryOperationKey(source, operation)]
        ),
        source.participant && source.workStreamId
          ? eq(recoveryEpisodes.workStreamId, source.workStreamId)
          : eq(recoveryEpisodes.agentId, source.execution.agentId),
        sql`${recoveryEpisodes.state}->>'state' <> 'resolved'`
      )
    )
    .orderBy(desc(recoveryEpisodes.updatedAt))
  const records = await (lock ? query.for('update') : query)
  if (unboundRecoveryOrigin(source)) {
    // A current attempt number on a malformed or stale execution does not
    // make another execution's budget part of this episode.
    return records.find(
      (record) =>
        record.executionId === source.execution.id &&
        record.agentId === source.execution.agentId &&
        record.flowAttemptId === source.flowAttemptId
    )
  }
  const exact = records.find(
    (record) => record.agentId === source.execution.agentId && record.flowAttemptId === source.flowAttemptId
  )
  if (exact) return exact
  // A late execution may record a fact about its own attempt, not consume or
  // settle a successor's budget just because the session was reused.
  if (!source.participant || !source.current) return undefined
  const predecessors = records.filter(
    (record) =>
      !record.state.legacyImportUnbound && record.flowAttemptId != null && !source.active.includes(record.flowAttemptId)
  )
  // A revised participant may get a fresh agent, but not a fresh retry allowance.
  // Never merge concurrently active sibling records or guess an ambiguous lineage.
  if (predecessors.length === 1) return predecessors[0]
  return undefined
}

/**
 * Held for want of a current attempt before its cycle was exhausted. An attempt that adopted it would
 * be held on a budget it never spent, which `openWait` refuses, so nobody could see or decide the hold.
 * It stays a diagnostic and becomes a whole-stream wait. Request validation holds on its first failure.
 */
function heldBeforeExhaustion({ state }: RecoveryRecord): boolean {
  return state.state !== 'recovering' && state.cycleFailures < RECOVERY_ATTEMPT_BUDGET && !state.requestValidation
}

async function adoptRecovery(tx: Tx, source: RecoverySource, record: RecoveryRecord): Promise<RecoveryRecord> {
  if (
    record.state.legacyImportUnbound ||
    heldBeforeExhaustion(record) ||
    !source.current ||
    (record.agentId === source.execution.agentId && record.flowAttemptId === source.flowAttemptId) ||
    (record.flowAttemptId != null && source.active.includes(record.flowAttemptId))
  )
    return record
  const [adopted] = await tx
    .update(recoveryEpisodes)
    .set({
      agentId: source.execution.agentId,
      executionId: source.execution.id,
      flowAttemptId: source.flowAttemptId,
      waitId: null,
      version: record.version + 1,
    })
    .where(eq(recoveryEpisodes.id, record.id))
    .returning()
  return adopted!
}

/** Who decides this record now and what they may choose. */
export async function describeRecoveryDecision(record: RecoveryRecord, executor: DbHandle = db) {
  return recoveryDecisionView(record, await recoveryAttemptIsCurrent(executor, record), executor)
}

/** Only runtime-issued references belong in the model's recovery instructions. */
export async function recoveryHoldGuidance(
  record: RecoveryRecord,
  describe: typeof describeRecoveryDecision = describeRecoveryDecision,
  schedule: Schedule = scheduleTimeout
): Promise<string> {
  const reference = `Recovery ${record.id} (expectedVersion ${record.version})`
  const resolution = record.workStreamId
    ? record.waitId
      ? `Flow wait ${record.waitId} belongs to work stream ${record.workStreamId}.`
      : 'No current flow attempt owns it; the runtime retains the hold, reports a diagnostic and exposes it as a whole-stream wait when it refuses a run.'
    : `This standalone recovery belongs to agent ${record.agentId}.`
  // The hold stands even when its routing cannot be read; then say so rather than guess a decider.
  const view = await withDeadline(
    'reading who decides a recovery hold',
    RECOVERY_ACCOUNTING_DEADLINE_MS,
    () => describe(record),
    schedule
  ).catch((error) => {
    log.warn('Unable to read who decides a recovery hold', error)
    return undefined
  })
  const decision = view
    ? recoveryDecisionText(view)
    : 'Who decides it could not be read just now; only the authorized decision maker may settle it.'
  const bounds = view?.actions.includes('continue')
    ? ' Continue grants only a bounded cycle, not permission to repeat unknown external side effects or bypass other gates.'
    : ''
  return `Recovery is ${record.state.state === 'stopped' ? 'stopped' : 'held'}; an authorized decision is required before retrying this operation. ${reference}. ${recoverySummary(record.state, { unbound: view?.unbound }).text} ${resolution} ${decision} Every tool call is refused until then, with two exceptions: \`ficus slot release <claim-id>\` as the whole Bash command, for a slot claim of your own, and one notify_contact message for this hold. End your turn and wait for that authorized decision; do not resolve your own recovery. Do not invent a recovery reference or request technical evidence from a person.${bounds}`
}

export class RecoveryHeldError extends Error {
  constructor(
    readonly record?: RecoveryRecord,
    guidance = 'Recovery is held; an authorized decision is required before retrying this operation'
  ) {
    super(guidance)
  }

  static async for(record: RecoveryRecord): Promise<RecoveryHeldError> {
    return new RecoveryHeldError(record, await recoveryHoldGuidance(record))
  }
}

/** One contact notice per hold: a further cycle that is held again is a new hold, a late failure is not. */
export async function heldContactNoticeKey(recoveryId: string): Promise<string> {
  const [continued] = await db
    .select({ version: recoveryDecisions.version })
    .from(recoveryDecisions)
    .where(and(eq(recoveryDecisions.recoveryId, recoveryId), eq(recoveryDecisions.action, 'continue')))
    .orderBy(desc(recoveryDecisions.version))
    .limit(1)
  return `notify-contact-held:${recoveryId}:${continued?.version ?? 'first'}`
}

async function databaseNow(tx: DbHandle): Promise<number> {
  const [clock] = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp() AS now`)
  return new Date(clock!.now).getTime()
}

/** The timestamp comes from durable state, never a tool argument or a new process's clock baseline. */
export async function recoveryRetryDelay(
  origin: RecoveryOrigin,
  operation: string,
  /** Told about a hold as soon as it is read, for a caller that may stop waiting for the rest. */
  onHold?: (record: RecoveryRecord | undefined) => void
): Promise<number> {
  const source = await trustedOrigin(db, origin, false)
  const record =
    (await pendingRecoveryRecord(db, origin.agentId, source.workStreamId, true)) ??
    (await activeRecovery(db, source, operation))
  if (!record) return 0
  if (record.state.state === 'recovering') return Math.max(0, (record.state.nextRetryAt ?? 0) - (await databaseNow(db)))
  let currentHold = record
  onHold?.(record)
  try {
    const held = await db.transaction(async (tx) => {
      const latestSource = await trustedOrigin(tx, origin)
      let current =
        (await pendingRecoveryRecord(tx, origin.agentId, latestSource.workStreamId, true, true)) ??
        (await activeRecovery(tx, latestSource, operation, true))
      if (current) current = await adoptRecovery(tx, latestSource, current)
      if (!current || current.state.state === 'resolved') return null
      if (current.state.state === 'recovering')
        return Math.max(0, (current.state.nextRetryAt ?? 0) - (await databaseNow(tx)))
      return ensureRecoveryHold(tx, current, { exposeUnbound: true })
    })
    if (held === null || typeof held === 'number') {
      onHold?.(undefined)
      return held ?? 0
    }
    currentHold = held
    await publish(held)
  } catch (error) {
    // Recording can fail open for a healthy tool, never for a hold already read
    // from authoritative state. A failed wake/rebind is not permission to retry.
    log.warn('Unable to refresh an observed recovery hold; keeping it held', error)
  }
  throw await RecoveryHeldError.for(currentHold)
}

/** This boundary is called by the model's first tool, not an execution-start event.
 * A model tool proves startup/continuation progress, but not completion of an
 * execution that previously failed after startup. It grants no held retry cycle.
 */
export async function settleRecoveryOnModelTool(origin: RecoveryOrigin): Promise<void> {
  const source = await trustedOrigin(db, origin, false)
  if (source.execution.status !== 'running' || (source.participant && !source.current)) return
  const startup = await activeRecovery(db, source, 'execution:run')
  if (startup?.state.startupOnly && startup.state.state === 'recovering')
    await settleRecoveryOperation(origin, 'execution:run', `${origin.executionId}:model-tool`)
  if (!source.workStreamId) return
  const continuationKey = `continuation:${source.workStreamId}`
  const scopedKey =
    source.flowAttemptId == null
      ? continuationKey
      : `${continuationKey}:${workflowContinuationKey({ attemptId: source.flowAttemptId, version: source.deliveryVersion })}`
  const [candidate] = await db
    .select()
    .from(recoveryEpisodes)
    .where(
      and(
        inArray(recoveryEpisodes.operationKey, [scopedKey, continuationKey]),
        source.flowAttemptId == null
          ? isNull(recoveryEpisodes.flowAttemptId)
          : eq(recoveryEpisodes.flowAttemptId, source.flowAttemptId),
        eq(recoveryEpisodes.agentId, origin.agentId),
        sql`${recoveryEpisodes.state}->>'state' = 'recovering'`
      )
    )
  if (!candidate) return
  await db.transaction(async (tx) => {
    const currentSource = await trustedOrigin(tx, origin)
    if (currentSource.execution.status !== 'running' || (currentSource.participant && !currentSource.current)) return
    const [record] = await tx
      .select()
      .from(recoveryEpisodes)
      .where(
        and(
          eq(recoveryEpisodes.id, candidate.id),
          eq(recoveryEpisodes.version, candidate.version),
          sql`${recoveryEpisodes.state}->>'state' = 'recovering'`
        )
      )
      .for('update')
    if (!record) return
    await tx
      .insert(recoveryAttempts)
      .values({
        recoveryId: record.id,
        executionId: origin.executionId,
        invocationId: `${origin.executionId}:model-tool`,
        outcome: 'success',
      })
      .onConflictDoNothing()
    await tx
      .update(recoveryEpisodes)
      .set({
        state: { ...record.state, state: 'resolved', nextRetryAt: null },
        version: record.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(recoveryEpisodes.id, record.id))
  })
}

/** A confirmed result settles this normalized operation, never unrelated scopes or approval waits. */
export async function settleRecoveryOperation(
  origin: RecoveryOrigin,
  operation: string,
  invocationId: string,
  outcome: 'success' | 'explained' = 'success'
): Promise<void> {
  const source = await trustedOrigin(db, origin, false)
  const candidate = await activeRecovery(db, source, operation)
  if (candidate?.state.state !== 'recovering' || (source.participant && !source.current)) return
  await db.transaction(async (tx) => {
    const settlementSource = candidate.agentId !== source.execution.agentId ? await trustedOrigin(tx, origin) : source
    let [record] = await tx
      .select()
      .from(recoveryEpisodes)
      .where(
        and(
          eq(recoveryEpisodes.id, candidate.id),
          eq(recoveryEpisodes.version, candidate.version),
          sql`${recoveryEpisodes.state}->>'state' = 'recovering'`
        )
      )
      .for('update')
    if (!record) return
    record = await adoptRecovery(tx, settlementSource, record)
    const [attempt] = await tx
      .insert(recoveryAttempts)
      .values({ recoveryId: record.id, executionId: origin.executionId, invocationId, outcome })
      .onConflictDoNothing()
      .returning()
    if (!attempt) return
    await tx
      .update(recoveryEpisodes)
      .set({
        state: { ...record.state, state: 'resolved', nextRetryAt: null },
        version: record.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(recoveryEpisodes.id, record.id))
  })
}

async function lockRecord(tx: Tx, recoveryId: string): Promise<RecoveryRecord> {
  const [candidate] = await tx.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, recoveryId))
  if (!candidate) throw new Error('Recovery record not found')
  if (candidate.workStreamId)
    await tx.select().from(workStreams).where(eq(workStreams.id, candidate.workStreamId)).for('update')
  const [record] = await tx.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, recoveryId)).for('update')
  if (!record) throw new Error('Recovery record not found')
  return record
}

const UNBOUND_HOLD_TEXT =
  'No current flow attempt owns this recovery, so it holds the work stream until it is decided. Stop retires this stale hold and keeps its counts for later attempts; Continue cannot move it to another attempt.'

/** `unbound`: a whole-stream hold with no owning attempt, whose only decision is a retiring Stop. */
export function recoveryWaitSnapshot(record: RecoveryRecord, { unbound = false } = {}): StructuredManualWait {
  const summary = recoverySummary(record.state, { unbound })
  return {
    request: { schemaVersion: 1, kind: 'continue', recoveryId: record.id, expectedRecoveryVersion: record.version },
    summary: unbound ? { ...summary, text: `${summary.text} ${UNBOUND_HOLD_TEXT}` } : summary,
    version: record.version,
    // A stopped unbound hold still awaits the Stop that retires it.
    ...(record.state.state === 'stopped' && !unbound ? { stopped: true } : {}),
    // Lets every surface offer Stop alone; Continue is refused for a hold no attempt owns.
    ...(unbound ? { unbound: true } : {}),
  }
}

/**
 * Expose a held stream recovery that no current attempt can adopt as a whole-stream wait. Without
 * it the hold refuses every run of its agent in the stream while no wait, Needs You card or decision
 * path exists. It keeps the record's counts and routing; only the authorized decider settles it.
 */
async function bindUnboundStreamWait(tx: Tx, record: RecoveryRecord): Promise<RecoveryRecord> {
  const workStreamId = record.workStreamId!
  const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, workStreamId))
  if (!stream || ['done', 'canceled'].includes(stream.status)) return record
  const payload = recoveryWaitSnapshot(record, { unbound: true })
  const actor = record.state.ownerEscalated ? 'human' : 'manager'
  if (record.waitId) {
    const [existing] = await tx
      .update(workStreamWaits)
      .set({ actor, structured: payload, message: payload.summary.text })
      .where(and(eq(workStreamWaits.id, record.waitId), isNull(workStreamWaits.closedAt)))
      .returning({ id: workStreamWaits.id })
    if (existing) return record
  }
  const { wait } = await openWait(tx, {
    workStreamId,
    scope: 'stream',
    type: 'manual',
    createdBy: 'system',
    createdByAgentId: record.agentId,
    actor,
    message: payload.summary.text,
    structured: payload,
    unboundRecoveryHold: true,
  })
  const [updated] = await tx
    .update(recoveryEpisodes)
    .set({ waitId: wait.id })
    .where(eq(recoveryEpisodes.id, record.id))
    .returning()
  return updated!
}

/** A known workflow origin can never be inferred from the agent's current session. */
export async function recoveryAttemptIsCurrent(tx: DbHandle, record: RecoveryRecord): Promise<boolean> {
  if (record.state.legacyImportUnbound) return false
  if (!record.workStreamId) return record.flowAttemptId == null
  // A stream diagnostic without a captured attempt cannot acquire one later,
  // even if that flow is removed or superseded before the owner decides.
  if (record.flowAttemptId == null) return false
  const routing = await currentRoutingFor(record.workStreamId, tx)
  const [execution] = record.executionId
    ? await tx
        .select({ context: executions.flowContext })
        .from(executions)
        .where(and(eq(executions.id, record.executionId), eq(executions.agentId, record.agentId)))
    : []
  // A record's attempt number isn't sufficient proof: the execution may
  // have been rebound inline, or the captured step or delivery pass may be
  // stale. Keep the episode and its counters, but do not make it retryable.
  return (
    execution?.context?.attemptId === record.flowAttemptId &&
    !!workStreamTargetForExecution(routing, record.workStreamId, record.agentId, execution.context)
  )
}

async function ensureRecoveryHold(
  tx: Tx,
  record: RecoveryRecord,
  /** Set where the hold refuses a run, so an unadoptable stream hold becomes a visible wait. */
  { exposeUnbound = false }: { exposeUnbound?: boolean } = {}
): Promise<RecoveryRecord> {
  if (!['waiting-manager', 'waiting-owner', 'stopped'].includes(record.state.state))
    throw new Error('Recovery is not awaiting a decision')
  if (!(await recoveryAttemptIsCurrent(tx, record))) {
    // Keep the original attempt and its counters. Only the owner can settle this
    // diagnostic; a replacement attempt must not inherit a wake by coincidence.
    if (record.state.state !== 'stopped' && (record.state.state !== 'waiting-owner' || !record.state.ownerEscalated)) {
      const [held] = await tx
        .update(recoveryEpisodes)
        .set({
          state: {
            ...record.state,
            state: 'waiting-owner',
            nextRetryAt: null,
            ownerEscalated: true,
            ownerFallback: true,
          },
          version: record.version + 1,
        })
        .where(eq(recoveryEpisodes.id, record.id))
        .returning()
      record = held!
    }
    await reportUnroutableRecovery(record, 'attempt', tx)
    return exposeUnbound && record.workStreamId ? bindUnboundStreamWait(tx, record) : record
  }
  const recipients = await recoveryRecipients(record, tx)
  if (recipients.target === 'owner' && !record.state.ownerEscalated) {
    const [routed] = await tx
      .update(recoveryEpisodes)
      .set({
        state: {
          ...record.state,
          state: record.state.state === 'stopped' ? 'stopped' : 'waiting-owner',
          ownerEscalated: true,
          ownerFallback: true,
        },
        version: record.version + 1,
      })
      .where(eq(recoveryEpisodes.id, record.id))
      .returning()
    record = routed!
  }
  const workStreamId = record.workStreamId
  if (!workStreamId) return record
  if (record.waitId) {
    const [existing] = await tx
      .select()
      .from(workStreamWaits)
      .where(and(eq(workStreamWaits.id, record.waitId), isNull(workStreamWaits.closedAt)))
    if (existing) {
      await tx
        .update(workStreamWaits)
        .set({ actor: record.state.ownerEscalated ? 'human' : 'manager', structured: recoveryWaitSnapshot(record) })
        .where(eq(workStreamWaits.id, existing.id))
      return record
    }
  }
  const payload = recoveryWaitSnapshot(record)
  const { wait } = await openWait(tx, {
    workStreamId,
    flowAttemptId: record.flowAttemptId,
    type: 'manual',
    createdBy: 'system',
    createdByAgentId: record.agentId,
    actor: record.state.ownerEscalated ? 'human' : 'manager',
    message: payload.summary.text,
    structured: payload,
  })
  const [updated] = await tx
    .update(recoveryEpisodes)
    .set({ waitId: wait.id })
    .where(eq(recoveryEpisodes.id, record.id))
    .returning()
  return updated!
}

async function publish(record: RecoveryRecord): Promise<void> {
  const current = await recoveryAttemptIsCurrent(db, record)
  // A hold stopped before its attempt ended is decided again once it holds the whole stream.
  const reopened = record.state.state === 'stopped' && !!record.workStreamId && !!record.waitId && !current
  if (!['waiting-manager', 'waiting-owner'].includes(record.state.state) && !reopened) return
  // A late outcome with no current owning attempt remains durable. A later
  // valid retry must rebind its hold before executing the operation.
  if (record.workStreamId && (!record.waitId || !current)) {
    await reportUnroutableRecovery(record, 'attempt')
    const view = await recoveryDecisionView(
      reopened ? record : { ...record, state: { ...record.state, ownerEscalated: true } },
      current
    )
    const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, record.workStreamId))
    const { InboxMessage } = await import('../../entities/InboxMessage')
    for (const recipientId of view.target === 'owner' ? view.ownerUserIds : []) {
      await InboxMessage.sendOnce(
        {
          recipientType: 'user',
          recipientId,
          senderType: 'system',
          subject: 'Recovery has no current owning attempt',
          content: record.waitId
            ? `Agent ${record.agentId} is held in work stream ${stream ? workStreamTitle(stream) : record.workStreamId}. Recovery ${record.id} (version ${record.version}) retained its counters, but no current owning attempt can accept a retry, so it holds the work stream through wait ${record.waitId}. ${recoveryDecisionText(view)} Inspect the workflow before deciding on that wait. Do not retry it through another agent.`
            : `Recovery ${record.id} (version ${record.version}) retained its counters, but no current owning attempt can accept a retry. Inspect the workflow and stop this recovery if its attempt has ended. Do not retry it through another agent.`,
          metadata: {
            source: 'recovery-unroutable',
            recoveryId: record.id,
            workStreamId: record.workStreamId,
            // Links the notice to its Needs You card, like the notice of an attempt-bound hold.
            ...(record.waitId
              ? {
                  agentId: record.agentId,
                  squadId: view.squadId,
                  event: 'blocked',
                  waitId: record.waitId,
                  actionId: `workstream-blocked:${record.workStreamId}:${record.waitId}`,
                }
              : {}),
          },
        },
        `recovery-unroutable:${record.id}:owner:${recipientId}${record.waitId ? `:${record.waitId}` : ''}`
      )
    }
    await sendRecoveryHoldNotices(record, view, { managerAsked: false })
    if (record.waitId && view.squadId)
      eventEmitter.emit('workStream.updated', { workStreamId: record.workStreamId, squadId: view.squadId })
    return
  }
  const audience = await recoveryDecisionView(record, current)
  const owner = audience.target === 'owner'
  const recipientIds = owner ? audience.ownerUserIds : [audience.managerAgentId!]
  const { InboxMessage } = await import('../../entities/InboxMessage')
  const summary = recoverySummary(record.state).text
  for (const recipientId of recipientIds) {
    await InboxMessage.sendOnce(
      {
        recipientType: owner ? 'user' : 'agent',
        recipientId,
        senderType: 'system',
        ...(owner ? {} : { deliveryMode: 'steer' as const, wakeEligible: true }),
        subject: 'Continue or stop recovery',
        content: owner
          ? summary
          : `${summary}\n\nRecovery ${record.id} belongs to agent ${record.agentId}. Use ${record.workStreamId ? `ficus workstream resolve-input ${record.workStreamId} ${record.waitId}` : `ficus agent recovery ${record.agentId} ${record.id}`} with a typed decision and expectedVersion ${record.version}. Inspect only authorized environments, then repair or re-plan. You may grant one extra cycle per normalized recovery scope across successor attempts, stop, or forward the generated summary to the owner without adding forensic prose. If that cycle exhausts, the runtime forwards to the owner automatically. Stop retains the hold; Continue never bypasses approval, permission, pause, dependency, credential/provider or other input gates, and never authorizes repeating unknown side effects. Counts and routing are runtime-owned; do not invent a recipient, reset a budget or request technical evidence from a person.`,
        metadata: {
          source: 'recovery-decision-required',
          recoveryId: record.id,
          agentId: record.agentId,
          squadId: audience.squadId,
          ...(record.workStreamId
            ? { workStreamId: record.workStreamId, event: 'blocked', waitId: record.waitId }
            : {}),
          actionId: record.workStreamId
            ? `workstream-blocked:${record.workStreamId}:${record.waitId}`
            : `agent-recovery:${record.id}`,
        },
      },
      `recovery-decision:${record.id}:${record.state.requestValidation ? `${record.state.validationHoldVersion ?? record.version}:${record.state.state}` : record.version}:${recipientId}`
    )
  }
  await sendRecoveryHoldNotices(record, audience, { managerAsked: !owner })
  if (record.state.requestValidation) {
    const [child] = await db.select().from(agents).where(eq(agents.id, record.agentId))
    const [parent] = child?.parentAgentId
      ? await db.select().from(agents).where(eq(agents.id, child.parentAgentId))
      : []
    if (child && isLiveAgentStatus(child.status) && parent && isLiveAgentStatus(parent.status)) {
      await InboxMessage.sendOnce(
        {
          recipientType: 'agent',
          recipientId: parent.id,
          senderType: 'system',
          subject: 'Subagent held for request correction',
          content: `Subagent ${child.id} is held by a provider request-validation recovery decision. This is not a final result. Correct the request or safely re-plan through the authorized recovery decision; do not replace or replay the child to bypass the hold or delegation limits.`,
          deliveryMode: 'steer',
          metadata: {
            source: 'subagent-recovery-held',
            subagentId: child.id,
            parentAgentId: parent.id,
            recoveryId: record.id,
          },
        },
        `subagent-validation-hold:${record.id}:${record.state.validationHoldVersion ?? record.version}`
      )
    }
  }
  if (record.workStreamId && audience.squadId)
    eventEmitter.emit('workStream.updated', { workStreamId: record.workStreamId, squadId: audience.squadId })
}

export async function publishRecoveryDecision(id: string): Promise<void> {
  const [record] = await db.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, id))
  if (record && ['waiting-manager', 'waiting-owner'].includes(record.state.state)) await publish(record)
}

/** Import only the watchdog's locked, durable counters, never model-supplied counts. */
export async function exhaustContinuationRecovery(
  tx: Tx,
  cycle: Pick<
    typeof workflowContinuations.$inferSelect,
    'workStreamId' | 'generation' | 'deliveryAttemptCount' | 'transportAttemptCount'
  > & { assigneeAgentId: string | null; targetKey?: string },
  kind: 'transport' | 'delivery',
  flowAttemptId: number | null,
  triggerExecutionId?: string
): Promise<RecoveryRecord> {
  if (!cycle.assigneeAgentId) throw new Error('Continuation recovery needs its current assignee')
  const count = kind === 'delivery' ? cycle.deliveryAttemptCount : cycle.transportAttemptCount
  if (count < RECOVERY_ATTEMPT_BUDGET) throw new Error('Continuation budget is not exhausted')
  const operationKey = `continuation:${cycle.workStreamId}${cycle.targetKey ? `:${cycle.targetKey}` : ''}`
  const importedMatch = cycle.targetKey
    ? and(
        eq(recoveryEpisodes.operationKey, `continuation:${cycle.workStreamId}`),
        eq(recoveryEpisodes.agentId, cycle.assigneeAgentId),
        sql`${recoveryEpisodes.state}->>'importedContinuationTargetKey' = ${cycle.targetKey}`
      )
    : undefined

  let [record] = await tx
    .select()
    .from(recoveryEpisodes)
    .where(
      and(
        or(eq(recoveryEpisodes.operationKey, operationKey), importedMatch),
        sql`${recoveryEpisodes.state}->>'state' <> 'resolved'`
      )
    )
    .for('update')
  if (!record) {
    const [previous] = await tx
      .select()
      .from(recoveryEpisodes)
      .where(or(eq(recoveryEpisodes.operationKey, operationKey), importedMatch))
      .orderBy(desc(recoveryEpisodes.createdAt))
      .limit(1)
    ;[record] = await tx
      .insert(recoveryEpisodes)
      .values({
        agentId: cycle.assigneeAgentId,
        executionId: triggerExecutionId ?? null,
        workStreamId: cycle.workStreamId,
        flowAttemptId,
        operationKey,
        state: successorRecoveryState('continue the retained task', previous?.state),
      })
      .returning()
  }
  const error =
    kind === 'delivery'
      ? 'The retained task could not be delivered.'
      : 'The model connection closed before the task could continue.'
  let state = record!.state
  let version = record!.version
  for (let n = 1; n <= count; n++) {
    const [inserted] = await tx
      .insert(recoveryAttempts)
      .values({
        recoveryId: record!.id,
        executionId: n === count ? (triggerExecutionId ?? null) : null,
        invocationId: `continuation:${cycle.generation}:${kind}:${n}`,
        outcome: 'unknown',
        // Only the final failure has a retained error/trigger; do not invent earlier details.
        error: n === count ? error : null,
      })
      .onConflictDoNothing()
      .returning({ id: recoveryAttempts.id })
    if (!inserted) continue
    state =
      state.state === 'recovering'
        ? failedRecovery(state, { kind: 'unknown', error }, await databaseNow(tx))
        : { ...state, failures: state.failures + 1, lastError: error }
    version++
  }
  const [updated] = await tx
    .update(recoveryEpisodes)
    .set({ state, version, agentId: cycle.assigneeAgentId, flowAttemptId, updatedAt: new Date() })
    .where(eq(recoveryEpisodes.id, record!.id))
    .returning()
  return ensureRecoveryHold(tx, updated!)
}

/** Called only by runtime tool/execution boundaries; not exposed as an agent API. */
export async function recordRecoveryFailure(
  origin: RecoveryOrigin,
  input: {
    operationKey: string
    attempted: string
    invocationId: string
    error: unknown
    /** Only a fenced, pre-model startup failure may automatically retry. */
    retryStartupMessage?: string
    /**
     * A run the platform resumed after an interruption, then failed. It may
     * wake once per counted failure, telling the agent the interrupted
     * outcome is unknown; it is never replay-safe, so it is not startupOnly.
     */
    retryResumedRun?: ResumedRunObligations
    /**
     * Open the visible hold now instead of waking a retry: the startup already
     * outlasted its own retry schedule for a condition someone has to act on.
     */
    holdNow?: boolean
  }
): Promise<RecoveryRecord> {
  const requestValidation = input.error instanceof ProviderRequestValidationError
  const requeueLimit = input.error instanceof ExecutionRequeueLimitError
  const restart = requestValidation || requeueLimit ? undefined : restartContextForCommandError(input.error)
  const outcome = requestValidation ? 'explained' : restart ? 'restart' : 'unknown'
  const error = restart ? null : lastErrorLine(input.error)
  const retryWake =
    !requestValidation && input.retryStartupMessage !== undefined
      ? {
          subject: 'Retry retained startup request',
          content: `The task could not start before a model prompt was dispatched. The runtime has authorized one bounded startup retry with backoff. Preserve the original scope and all other gates. Retained request:\n\n${input.retryStartupMessage}`,
        }
      : !requestValidation && input.retryResumedRun
        ? {
            subject: 'Your resumed run failed: inspect state before continuing',
            content: resumedRunRetryContent({
              executionId: origin.executionId,
              error,
              obligations: input.retryResumedRun,
            }),
          }
        : undefined
  const afterCommit: Array<() => void> = []
  const record = await db.transaction(async (tx) => {
    const source = await trustedOrigin(tx, origin)
    let current = await activeRecovery(tx, source, input.operationKey, true)
    if (current) current = await adoptRecovery(tx, source, current)
    if (!current) {
      const [predecessor] = await tx
        .select()
        .from(recoveryEpisodes)
        .where(
          and(
            source.participant && source.workStreamId
              ? eq(recoveryEpisodes.workStreamId, source.workStreamId)
              : eq(recoveryEpisodes.agentId, origin.agentId),
            eq(recoveryEpisodes.operationKey, recoveryOperationKey(source, input.operationKey))
          )
        )
        .orderBy(desc(recoveryEpisodes.createdAt))
        .limit(1)
      ;[current] = await tx
        .insert(recoveryEpisodes)
        .values({
          agentId: origin.agentId,
          executionId: origin.executionId,
          workStreamId: source.workStreamId,
          flowAttemptId: source.flowAttemptId,
          operationKey: recoveryOperationKey(source, input.operationKey),
          state: {
            ...successorRecoveryState(input.attempted, predecessor?.state),
            startupOnly: !requestValidation && input.retryStartupMessage !== undefined,
          },
        })
        .returning()
    }
    if (!current) throw new Error('Recovery record could not be created')
    const [prior] = await tx
      .select()
      .from(recoveryAttempts)
      .where(
        and(
          eq(recoveryAttempts.recoveryId, current.id),
          or(
            eq(recoveryAttempts.invocationId, input.invocationId),
            ...(restart
              ? [and(eq(recoveryAttempts.outcome, 'restart'), eq(recoveryAttempts.restartId, restart.restartId))]
              : [])
          )
        )
      )
    if (prior) return current
    let nextState =
      current.state.state !== 'recovering'
        ? {
            ...current.state,
            failures: current.state.failures + (restart ? 0 : 1),
            ...(error ? { lastError: error } : {}),
          }
        : failedRecovery(
            current.state,
            restart
              ? { kind: 'restart' }
              : {
                  kind: requestValidation
                    ? 'request-validation'
                    : requeueLimit
                      ? 'requeue-limit'
                      : input.holdNow
                        ? 'startup-hold'
                        : 'unknown',
                  error: error!,
                },
            await databaseNow(tx)
          )
    if (requestValidation) {
      nextState.startupOnly = false
      if (current.state.state === 'recovering') nextState.validationHoldVersion = current.version + 1
    }
    if (!restart && input.retryStartupMessage === undefined && nextState.startupOnly) nextState.startupOnly = false
    if (unboundRecoveryOrigin(source) && nextState.state !== 'stopped') {
      nextState = { ...nextState, state: 'waiting-owner', nextRetryAt: null, ownerEscalated: true, ownerFallback: true }
    }
    await tx.insert(recoveryAttempts).values({
      recoveryId: current.id,
      executionId: origin.executionId,
      invocationId: input.invocationId,
      outcome,
      error,
      restartId: restart?.restartId,
    })
    const [updated] = await tx
      .update(recoveryEpisodes)
      .set({ state: nextState, version: current.version + 1, updatedAt: new Date() })
      .where(eq(recoveryEpisodes.id, current.id))
      .returning()
    if (nextState.state === 'recovering' && retryWake) {
      const { InboxMessage } = await import('../../entities/InboxMessage')
      await InboxMessage.persistSystemAgentOnceInTransaction(
        tx,
        {
          recipientId: updated!.agentId,
          subject: retryWake.subject,
          content: retryWake.content,
          metadata: {
            source: updated!.flowAttemptId == null ? 'recovery-retry' : 'workflow-wait-resolution',
            recoveryId: updated!.id,
            retryVersion: updated!.version,
            workStreamId: updated!.workStreamId,
            attemptId: updated!.flowAttemptId,
            ...(source.deliveryVersion === undefined
              ? {}
              : { delivery: true, deliveryVersion: source.deliveryVersion }),
          },
          wakeEligible: true,
          recordOnly: true,
        },
        `recovery-startup:${updated!.id}:${updated!.version}`,
        afterCommit
      )
    }
    return nextState.state === 'recovering' ? updated! : ensureRecoveryHold(tx, updated!)
  })
  afterCommit.forEach((callback) => callback())
  if (['waiting-manager', 'waiting-owner'].includes(record.state.state)) await publish(record)
  else if (retryWake) {
    const { deliverInboxMessagesToAgent } = await import('../inbox/inboxDelivery')
    await deliverInboxMessagesToAgent(record.agentId)
  }
  return record
}

export async function openRecoveryWait(recoveryId: string, version: number, agentId: string, workStreamId: string) {
  const record = await db.transaction(async (tx) => {
    const record = await lockRecord(tx, recoveryId)
    if (record.agentId !== agentId || record.workStreamId !== workStreamId)
      throw new Error('Recovery reference is not authorized for this scope')
    if (record.version !== version) throw new Error('Recovery version changed; refresh before deciding')
    return ensureRecoveryHold(tx, record)
  })
  await publish(record)
  return record
}

export async function decideRecovery(
  recoveryId: string,
  decision: ManualWaitDecision,
  actor: RecoveryActor,
  expectedWait?: { id: string; workStreamId: string }
): Promise<RecoveryRecord> {
  const parsed = manualWaitDecisionSchema.parse(decision)
  const afterCommit: Array<() => void> = []
  const record = await db.transaction(async (tx) => {
    const current = await lockRecord(tx, recoveryId)
    if (expectedWait && (current.waitId !== expectedWait.id || current.workStreamId !== expectedWait.workStreamId))
      throw new Error('Recovery wait changed; refresh before deciding')
    if (current.version !== parsed.expectedVersion) throw new Error('Recovery version changed; refresh before deciding')
    const [stream] = current.workStreamId
      ? await tx.select().from(workStreams).where(eq(workStreams.id, current.workStreamId))
      : []
    if (stream && ['done', 'canceled'].includes(stream.status)) throw new Error('Recovery work stream is terminal')
    const audience = await recoveryRecipients(current, tx)
    const target = audience.target
    const authorized =
      target === 'manager'
        ? Boolean(actor.agentId && actor.agentId === audience.managerAgentId)
        : Boolean(actor.userId && audience.ownerUserIds.includes(actor.userId))
    if (!authorized) throw new Error(`Only the authorized ${target} may decide this recovery`)
    // A stream hold no current attempt owns can never be continued; Stop is how its decider retires it.
    const owned = await recoveryAttemptIsCurrent(tx, current)
    const unbound = !!current.workStreamId && !owned
    if (parsed.action === 'continue' && !owned)
      throw new Error('Recovery has no current owning attempt; Continue cannot rebind it')
    let state =
      target === 'owner'
        ? {
            ...current.state,
            ownerEscalated: true,
            ownerFallback: current.state.ownerEscalated ? current.state.ownerFallback : true,
          }
        : current.state
    if (parsed.action === 'continue') state = continueRecovery(state, target, await databaseNow(tx))
    else if (parsed.action === 'stop') {
      if (unbound) {
        if (!['waiting-manager', 'waiting-owner', 'stopped'].includes(state.state))
          throw new Error('Recovery is not awaiting a decision')
        // Retire the stale hold. Its counts stay on the record, which successor episodes inherit.
        state = { ...state, state: 'resolved', nextRetryAt: null, retired: true }
      } else {
        if (!['waiting-manager', 'waiting-owner'].includes(state.state))
          throw new Error('Recovery is not awaiting a decision')
        state = { ...state, state: 'stopped' }
      }
    } else if (parsed.action === 'forward') {
      if (target !== 'manager' || state.state !== 'waiting-manager')
        throw new Error('Only the manager may forward an exhausted recovery')
      state = { ...state, state: 'waiting-owner', ownerEscalated: true, ownerFallback: false }
    } else throw new Error('Recovery accepts only Continue, Stop or manager forwarding')
    await tx.insert(recoveryDecisions).values({
      recoveryId,
      version: current.version,
      action: parsed.action,
      agentId: actor.agentId,
      userId: actor.userId,
    })
    let [updated] = await tx
      .update(recoveryEpisodes)
      .set({ state, version: current.version + 1, updatedAt: new Date() })
      .where(eq(recoveryEpisodes.id, recoveryId))
      .returning()
    if (current.waitId) {
      if (parsed.action === 'continue' || state.retired) {
        const cleared = await tx
          .update(workStreamWaits)
          .set({
            closedAt: new Date(),
            resolution: 'cleared',
            resolutionNote: state.retired
              ? 'Stopped; the stale recovery hold was retired.'
              : 'Continue with one bounded recovery cycle.',
            ...(state.retired
              ? actor.userId
                ? { resolvedByUserId: actor.userId }
                : { resolvedByAgentId: actor.agentId ?? null }
              : {}),
          })
          .where(and(eq(workStreamWaits.id, current.waitId), isNull(workStreamWaits.closedAt)))
          .returning({ id: workStreamWaits.id })
        announceWaitsClosed(cleared.map((wait) => wait.id))
        ;[updated] = await tx
          .update(recoveryEpisodes)
          .set({ waitId: null })
          .where(eq(recoveryEpisodes.id, recoveryId))
          .returning()
      } else {
        const payload = recoveryWaitSnapshot(updated!, { unbound })
        await tx
          .update(workStreamWaits)
          .set({
            actor: state.ownerEscalated ? 'human' : 'manager',
            structured: payload,
            message: payload.summary.text,
          })
          .where(and(eq(workStreamWaits.id, current.waitId), isNull(workStreamWaits.closedAt)))
      }
    }
    if (parsed.action === 'continue') {
      if (updated!.workStreamId && updated!.operationKey.startsWith('continuation:')) {
        const id = updated!.workStreamId
        const { resetWorkflowContinuationCycle } = await import('../work-streams/continuation-state')
        const legacyKey = `continuation:${id}`
        if (updated!.state.importedContinuationTargetKey)
          await resetWorkflowContinuationCycle(tx, id, updated!.state.importedContinuationTargetKey)
        else if (updated!.operationKey.startsWith(`${legacyKey}:`))
          await resetWorkflowContinuationCycle(tx, id, updated!.operationKey.slice(legacyKey.length + 1))
      }
      await persistRecoveryContinuation(tx, updated!, afterCommit)
    }
    return updated!
  })
  afterCommit.forEach((callback) => callback())
  if (record.state.state === 'waiting-owner') await publish(record)
  if (record.workStreamId) {
    const { WorkStream } = await import('../../entities/WorkStream')
    const stream = await WorkStream.mustFind(record.workStreamId)
    eventEmitter.emit('workStream.updated', { workStreamId: stream.id, squadId: stream.squadId })
    if (actor.userId) eventEmitter.emit('squadPeople.personActed', { squadId: stream.squadId })
    if (parsed.action === 'continue' || record.state.retired) {
      const { promoteEligibleQueuedStreams } = await import('../work-streams/admission')
      await promoteEligibleQueuedStreams(stream.squadId)
    }
    const { ensureFlowDispatch } = await import('../workflows/execution')
    await ensureFlowDispatch(record.workStreamId)
  }
  if (parsed.action === 'continue' || record.state.retired) {
    const { deliverInboxMessagesToAgent } = await import('../inbox/inboxDelivery')
    await deliverInboxMessagesToAgent(record.agentId)
  }
  return record
}

/** The authorized cycle and its wake intent commit together; admission delivers it. */
async function persistRecoveryContinuation(tx: Tx, record: RecoveryRecord, afterCommit: Array<() => void>) {
  const [origin] = record.executionId
    ? await tx
        .select({ context: executions.flowContext })
        .from(executions)
        .where(and(eq(executions.id, record.executionId), eq(executions.agentId, record.agentId)))
    : []
  const deliveryVersion = origin?.context?.deliveryVersion
  const { InboxMessage } = await import('../../entities/InboxMessage')
  await InboxMessage.persistSystemAgentOnceInTransaction(
    tx,
    {
      recipientId: record.agentId,
      subject: 'Bounded recovery continued',
      content: record.state.requestValidation
        ? 'Continue was authorized after a provider request-validation hold. Correct the request or safely re-plan before continuing; do not replay the unchanged invalid request. No session reset or budget expansion was authorized. Other input, provider, dependency, pause and approval gates still apply.'
        : 'Continue was authorized for one bounded recovery cycle. Inspect affected state before a safe retry; do not blindly repeat unknown side effects. Other input, provider, dependency, pause and approval gates still apply.',
      metadata: {
        source: record.flowAttemptId == null ? 'recovery-decision' : 'workflow-wait-resolution',
        recoveryId: record.id,
        decisionVersion: record.version,
        workStreamId: record.workStreamId,
        attemptId: record.flowAttemptId,
        ...(deliveryVersion === undefined ? {} : { delivery: true, deliveryVersion }),
      },
      wakeEligible: true,
      recordOnly: true,
    },
    `recovery-continued:${record.id}:${record.version}`,
    afterCommit
  )
}

/** Rechecked before delivery and under the normal queue/admission locks. */
export async function recoveryContinuationIsCurrent(
  dbx: DbHandle,
  messageId: string,
  agentId: string,
  { authorityOnly = false }: { authorityOnly?: boolean } = {}
): Promise<boolean> {
  const [message] = await dbx.select().from(inbox).where(eq(inbox.id, messageId))
  const id = message?.metadata?.recoveryId
  const automatic = message?.metadata?.retryVersion !== undefined
  const version = automatic ? message?.metadata?.retryVersion : message?.metadata?.decisionVersion
  if (
    message?.senderType !== 'system' ||
    message.recipientType !== 'agent' ||
    message.recipientId !== agentId ||
    typeof id !== 'string' ||
    !z.uuid().safeParse(id).success ||
    !Number.isInteger(version) ||
    message.idempotencyKey !== `${automatic ? 'recovery-startup' : 'recovery-continued'}:${id}:${version}`
  )
    return false
  const [record] = await dbx.select().from(recoveryEpisodes).where(eq(recoveryEpisodes.id, id))
  if (!record || record.agentId !== agentId || record.state.state !== 'recovering') return false
  if (record.workStreamId !== message.metadata?.workStreamId || record.flowAttemptId !== message.metadata?.attemptId)
    return false
  if (automatic) {
    if (record.version !== version) return false
  } else {
    const [latest] = await dbx
      .select()
      .from(recoveryDecisions)
      .where(eq(recoveryDecisions.recoveryId, id))
      .orderBy(desc(recoveryDecisions.version))
      .limit(1)
    if (!latest || latest.action !== 'continue' || latest.version + 1 !== version) return false
  }
  if (!(await recoveryAttemptIsCurrent(dbx, record))) return false
  if (authorityOnly) {
    // Pickup separately checks pause, waits and actionability under the stream
    // lock. A replaced permission should settle rather than remain parked.
    if (!record.workStreamId) return message.metadata?.deliveryVersion === undefined
    const routing = await currentRoutingFor(record.workStreamId, dbx)
    return message.metadata?.deliveryVersion === routing?.delivery?.version
  }
  const [agent] = await dbx.select().from(agents).where(eq(agents.id, agentId))
  if (!agent || ['waiting-input', 'terminated'].includes(agent.status)) return false
  if (record.state.requestValidation && agent.parentAgentId) {
    if (!isLiveAgentStatus(agent.status)) return false
    const [parent] = await dbx.select().from(agents).where(eq(agents.id, agent.parentAgentId))
    if (!parent || !isLiveAgentStatus(parent.status)) return false
  }
  if (record.workStreamId) {
    const [stream] = await dbx.select().from(workStreams).where(eq(workStreams.id, record.workStreamId))
    if (!stream || stream.status !== 'active' || stream.pause) return false
    if (record.flowAttemptId != null) {
      const routing = await currentRoutingFor(stream.id, dbx)
      if (routing?.delivery && message.metadata?.deliveryVersion !== routing.delivery.version) return false
      if (!routing?.delivery && message.metadata?.deliveryVersion !== undefined) return false
      const actionable =
        (routing?.delivery?.attemptId === record.flowAttemptId &&
          routing.delivery.agentId === agentId &&
          routing.delivery.state === 'actionable') ||
        routing?.attempts.some(
          (attempt) =>
            attempt.attemptId === record.flowAttemptId && attempt.agentId === agentId && attempt.state === 'actionable'
        )
      if (!actionable) return false
    } else {
      const { waitsForAgent } = await import('../work-streams/wait-scope')
      if ((await waitsForAgent(dbx, stream.id, agentId)).length) return false
    }
  }
  return true
}

async function pendingRecoveryRecord(
  dbx: DbHandle,
  agentId: string,
  workStreamId: string | null,
  heldOnly = false,
  lock = false
) {
  const [run] = workStreamId
    ? await dbx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, workStreamId))
    : []
  const current = run?.activated
    ? activeWorkflowAttempts(run.state).find((attempt) => run.attemptAgents[String(attempt.id)] === agentId)
    : undefined
  const participant = current?.step?.kind === 'agent' ? current.step.participant : undefined
  const relatedAttempts = participant
    ? run!.state.attempts
        .filter((attempt) => attempt.step?.kind === 'agent' && attempt.step.participant === participant)
        .map((attempt) => attempt.id)
    : []
  const query = dbx
    .select()
    .from(recoveryEpisodes)
    .where(
      and(
        or(
          eq(recoveryEpisodes.agentId, agentId),
          ...(relatedAttempts.length ? [inArray(recoveryEpisodes.flowAttemptId, relatedAttempts)] : [])
        ),
        workStreamId ? eq(recoveryEpisodes.workStreamId, workStreamId) : isNull(recoveryEpisodes.workStreamId),
        heldOnly
          ? sql`${recoveryEpisodes.state}->>'state' IN ('waiting-manager', 'waiting-owner', 'stopped')`
          : sql`${recoveryEpisodes.state}->>'state' <> 'resolved'`,
        heldOnly ? undefined : sql`(${recoveryEpisodes.state}->>'failures')::int > 0`
      )
    )
    .limit(1)
  const [record] = await (lock ? query.for('update') : query)
  return record
}

/**
 * Refuse task inputs, questions and messages only while this agent's own recovery (or its
 * participant lineage's, in its current stream scope) is held for a typed Continue / Stop decision.
 * A recovery that is still retrying automatically has no decision to bypass, so it never blocks
 * asking a person; neither do flow waits such as an attempt-limit pause, which are not recoveries.
 */
export async function assertNoPendingRecovery(
  dbx: DbHandle,
  agentId: string,
  workStreamId: string | null
): Promise<void> {
  const held = await pendingRecoveryRecord(dbx, agentId, workStreamId, true)
  if (held)
    throw new Error(
      `Use the existing typed recovery decision (recovery ${held.id}, ${held.state.state}); task inputs cannot bypass an unresolved recovery`
    )
}
