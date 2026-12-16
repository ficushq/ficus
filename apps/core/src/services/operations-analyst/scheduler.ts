import { and, asc, eq, gte, isNull } from 'drizzle-orm'
import { db } from '../../db'
import { executions, operationsExecutionAnalyses } from '../../db/schema'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { createPeriodicRunner, type PeriodicRunner } from '../../lib/infra/PeriodicRunner'
import { getPostgresError } from '../../db/errors'
import { analyzeExecution } from './analyzer'
import { recordAbandonedAnalysis } from './repository'

export const OPERATIONS_ANALYST_INTERVAL_MS = 60_000
export const OPERATIONS_ANALYST_BATCH_SIZE = 25
export const OPERATIONS_ANALYST_BACKFILL_WINDOW_MS = 30 * 24 * 60 * 60_000
/**
 * How far back a drained sweep keeps re-scanning. Must comfortably exceed the
 * longest an execution can stay `running` — an execution that starts before the
 * cursor and only completes after it is the sole way the cursor can skip work,
 * and the abandoned-lease watchdog requeues or fails a stalled execution long
 * before a day is out.
 */
export const OPERATIONS_ANALYST_RESCAN_OVERLAP_MS = 24 * 60 * 60_000
/**
 * A failing execution is retried after 1, 2, 4 and 8 minutes; the fifth
 * failure records it as abandoned (`skipped` / `analysis-failed:<reason>`) so
 * the backfill query stops returning it. Before this, a deterministic failure
 * was re-analysed and logged on every 60s tick for as long as the execution
 * stayed in the 30-day window.
 */
export const OPERATIONS_ANALYST_MAX_ATTEMPTS = 5
export const OPERATIONS_ANALYST_RETRY_BASE_MS = 60_000
/** A retry falls due this early, so tick jitter cannot push it back a whole interval. */
const OPERATIONS_ANALYST_RETRY_SLACK_MS = 5_000
const log = createLogger('operations-analyst')
let runner: PeriodicRunner | null = null
let unsubscribe: (() => void) | null = null
let sweeping = false

/**
 * Sweep cursor. The 30-day anti-join used to run unconditionally every 60s even
 * at zero backlog; the cursor keeps a floor to scan forward from instead.
 *
 * Invariant: `scanFloorMs` is only ever advanced to `now - RESCAN_OVERLAP` and
 * only by a sweep that (a) came back short of a full batch — so it enumerated
 * every completed-and-unanalysed execution at or after the previous floor — and
 * (b) left none of them pending: each was analysed or recorded as abandoned,
 * none failed, and none is waiting out a retry backoff. A full batch means
 * there is still a backlog, and a failed or deferred analysis means an
 * enumerated row is still pending, so in both cases the floor stays where it is
 * and the next tick re-scans the same range. It never moves backwards and never
 * drops below the 30-day retention window.
 *
 * It is deliberately NOT seeded from the newest analysed row on boot: a process
 * that was down while executions piled up would then start its cursor past the
 * whole backlog. Starting at the retention floor costs one full scan per process
 * lifetime and cannot skip anything.
 */
let scanFloorMs: number | null = null

interface AnalysisFailureState {
  attempts: number
  nextAttemptAt: number
}

/**
 * In-process retry state for executions whose analysis failed. A restart only
 * forgets the backoff, not the outcome: an execution that is still failing
 * works through the attempts again and is then recorded as abandoned.
 */
const failedAnalyses = new Map<string, AnalysisFailureState>()

/** Drops the retry state — used on stop and by tests. */
export function resetOperationsAnalystRetryState(): void {
  failedAnalyses.clear()
}

/** Retry state for one execution, for tests and diagnostics. */
export function operationsAnalysisRetryState(executionId: string): Readonly<AnalysisFailureState> | undefined {
  return failedAnalyses.get(executionId)
}

/**
 * A content-free description of an analysis failure: the SQLSTATE (and
 * constraint name) for database errors, otherwise the error class. Error
 * messages are never used, as they can carry SQL parameters or tool output.
 */
export function analysisFailureReason(error: unknown): string {
  const postgres = getPostgresError(error)
  if (postgres) return `sqlstate-${postgres.code}${postgres.constraint ? `:${postgres.constraint}` : ''}`
  const name = error instanceof Error ? error.name : typeof error
  return name.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64) || 'unknown'
}

function recordAnalysisFailure(executionId: string, nowMs: number): AnalysisFailureState {
  const attempts = (failedAnalyses.get(executionId)?.attempts ?? 0) + 1
  const state = { attempts, nextAttemptAt: nowMs + OPERATIONS_ANALYST_RETRY_BASE_MS * 2 ** (attempts - 1) }
  failedAnalyses.set(executionId, state)
  return state
}

function retryMessage(executionId: string, reason: string, state: AnalysisFailureState, nowMs: number): string {
  return (
    `analysis failed for execution ${executionId} (${reason}); attempt ${state.attempts} of ` +
    `${OPERATIONS_ANALYST_MAX_ATTEMPTS}, retrying in ${Math.round((state.nextAttemptAt - nowMs) / 1000)}s`
  )
}

/** The `startedAt` floor the next backfill scan will use. */
export function operationsAnalystScanFloor(now: Date = new Date()): Date {
  const retentionFloorMs = now.getTime() - OPERATIONS_ANALYST_BACKFILL_WINDOW_MS
  return new Date(Math.max(retentionFloorMs, scanFloorMs ?? retentionFloorMs))
}

/** Drops the cursor back to the retention window — used on stop and by tests. */
export function resetOperationsAnalystScanFloor(): void {
  scanFloorMs = null
}

function advanceOperationsAnalystScanFloor(now: Date, drained: boolean): void {
  if (!drained) return
  const candidate = now.getTime() - OPERATIONS_ANALYST_RESCAN_OVERLAP_MS
  scanFloorMs = scanFloorMs === null ? candidate : Math.max(scanFloorMs, candidate)
}

/**
 * The sweep's backfill query. Exported so its bounds — completed-only, the
 * `startedAt` floor, the not-yet-analysed anti-join, and the ascending batch
 * limit — can be asserted against a real Postgres. Every one of them was
 * deletable without turning a test red before scheduler.test.ts covered this.
 */
export async function loadPendingOperationsAnalyses(
  now: Date = new Date(),
  limit: number = OPERATIONS_ANALYST_BATCH_SIZE
): Promise<string[]> {
  const rows = await db
    .select({ id: executions.id })
    .from(executions)
    .leftJoin(operationsExecutionAnalyses, eq(executions.id, operationsExecutionAnalyses.executionId))
    .where(
      and(
        eq(executions.status, 'completed'),
        gte(executions.startedAt, operationsAnalystScanFloor(now)),
        isNull(operationsExecutionAnalyses.executionId)
      )
    )
    .orderBy(asc(executions.startedAt))
    .limit(limit)
  return rows.map((row) => row.id)
}
export async function runOperationsAnalysisSweepOnce(
  deps: {
    /** Loads up to `limit` pending execution ids, oldest first. */
    loadPending?: (limit: number) => Promise<string[]>
    analyze?: typeof analyzeExecution
    abandon?: typeof recordAbandonedAnalysis
    logFailure?: (message: string) => void
    now?: Date
  } = {}
): Promise<number> {
  if (sweeping) return 0
  sweeping = true
  try {
    const now = deps.now ?? new Date()
    const nowMs = now.getTime()
    const warn = deps.logFailure ?? ((message: string) => log.warn(message))
    // Executions waiting out a backoff still match the query, so widen it by
    // their number: otherwise they could fill the batch and starve newer work.
    const limit = OPERATIONS_ANALYST_BATCH_SIZE + failedAnalyses.size
    const enumerated = await (deps.loadPending ?? ((n: number) => loadPendingOperationsAnalyses(now, n)))(limit)
    const enumeratedAll = enumerated.length < limit
    if (enumeratedAll) {
      // Every pending execution at or after the floor was returned, so a
      // tracked id that is missing was analysed, deleted or aged out.
      const pending = new Set(enumerated)
      for (const id of failedAnalyses.keys()) if (!pending.has(id)) failedAnalyses.delete(id)
    }
    const due = enumerated.filter(
      (id) => (failedAnalyses.get(id)?.nextAttemptAt ?? 0) <= nowMs + OPERATIONS_ANALYST_RETRY_SLACK_MS
    )
    const ids = due.slice(0, OPERATIONS_ANALYST_BATCH_SIZE)
    let count = 0
    let stillPending = enumerated.length - due.length
    for (const id of ids) {
      try {
        const result = await (deps.analyze ?? analyzeExecution)(id)
        failedAnalyses.delete(id)
        if (result !== 'already-analyzed') count++
      } catch (error) {
        const reason = analysisFailureReason(error)
        const state = recordAnalysisFailure(id, nowMs)
        if (state.attempts < OPERATIONS_ANALYST_MAX_ATTEMPTS) {
          stillPending += 1
          warn(retryMessage(id, reason, state, nowMs))
          continue
        }
        try {
          const recorded = await (deps.abandon ?? recordAbandonedAnalysis)(id, reason)
          failedAnalyses.delete(id)
          // false: a concurrent analysis (the completion event) already stored a row.
          if (recorded)
            warn(`analysis failed for execution ${id} (${reason}); gave up after ${state.attempts} attempts`)
        } catch (abandonError) {
          stillPending += 1
          warn(
            `${retryMessage(id, reason, state, nowMs)}; recording it as abandoned failed ` +
              `(${analysisFailureReason(abandonError)})`
          )
        }
      }
    }
    advanceOperationsAnalystScanFloor(
      now,
      enumeratedAll && due.length <= OPERATIONS_ANALYST_BATCH_SIZE && stillPending === 0
    )
    return count
  } finally {
    sweeping = false
  }
}
export function startOperationsAnalyst(): void {
  if (runner) return
  unsubscribe = eventEmitter.on('execution.completed', ({ executionId }) => {
    void analyzeExecution(executionId).then(
      () => failedAnalyses.delete(executionId),
      (error) => {
        // Counted as the first attempt; the sweep owns the retries and the give-up.
        const nowMs = Date.now()
        const state = recordAnalysisFailure(executionId, nowMs)
        log.warn(retryMessage(executionId, analysisFailureReason(error), state, nowMs))
      }
    )
  })
  runner = createPeriodicRunner({
    name: 'operations-analyst',
    intervalMs: OPERATIONS_ANALYST_INTERVAL_MS,
    runImmediately: true,
    task: async () => {
      await runOperationsAnalysisSweepOnce()
    },
  })
  runner.start()
}
export async function stopOperationsAnalyst(): Promise<void> {
  unsubscribe?.()
  unsubscribe = null
  if (runner) await runner.stop()
  runner = null
  // A restarted analyst re-backfills the whole retention window once.
  resetOperationsAnalystScanFloor()
  resetOperationsAnalystRetryState()
}
