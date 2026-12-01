import { shareAcrossRequests } from '../../db/query-cancellation'
import { createPeriodicRunner, type PeriodicRunner } from '../../lib/infra/PeriodicRunner'
import { createLogger } from '../../lib/infra/logger'
import { listLiveLocalDeployments } from './local-deployment-service'
import {
  LocalDeploymentHealthUnavailableError,
  refreshLocalDeploymentHealth,
  restartManagedLocalDeployment,
  stopLocalDeploymentReadinessChecks,
} from './local-deployment-health'
import { drainLocalDeploymentHealthObservations } from './local-deployment-observation'
import type { SandboxPressure } from '@ficus/shared'
import {
  describePressure,
  OVERLOAD_BACKOFF_LOG_TAG,
  OverloadBackoff,
  readSandboxPressure,
  type OverloadBackoffPolicy,
} from '../sandbox/overload-backoff'

const log = createLogger('local-deployment-health-poller')
/**
 * Every read-only observation has a 5s total deadline; ensure/start are owned
 * separately and cannot hold this tick open. With N apps, observation time per
 * tick is at most 5N seconds. Accounting for an in-flight tick plus the next
 * scheduled tick gives a conservative 30 + 10N second correction bound while
 * Core/DB are responsive. Cleanup and recovery each retain at most two jobs.
 */
const LOCAL_APP_HEALTH_POLL_INTERVAL_MS = Number(process.env.LOCAL_APP_HEALTH_POLL_INTERVAL_MS) || 30_000
const LOCAL_APP_RESTART_COOLDOWN_MS = Number(process.env.LOCAL_APP_RESTART_COOLDOWN_MS) || 30_000

const RESTARTABLE_STATUSES = new Set(['crashed', 'unhealthy'] as const)

let runner: PeriodicRunner | null = null
const recoveries = new Map<string, Promise<void>>()
const MAX_PENDING_RECOVERIES = 2
const lastRestartAttempts = new Map<string, number>()

/**
 * While the app's box reports overload, an automatic restart is deferred up to
 * four times (retrying 30s, 60s, 120s, then 240s after each deferred attempt,
 * on the poll tick due then) and for at
 * most ten minutes from the first deferral. After that the restart goes ahead
 * even if the overload persists, so a dead app still gets recovered and its
 * failure surfaces. A healthy observation or a restart ends the episode.
 */
export const LOCAL_APP_OVERLOAD_BACKOFF_POLICY: OverloadBackoffPolicy = {
  maxDeferrals: 4,
  maxDeferralWindowMs: 10 * 60_000,
  baseDelayMs: 30_000,
  maxDelayMs: 4 * 60_000,
}
/** Restart cooldown and overload backoff clock; tests replace it. */
let clockNow: () => number = Date.now
let overloadBackoff = new OverloadBackoff(LOCAL_APP_OVERLOAD_BACKOFF_POLICY)
/**
 * When an overload-deferred deployment may be considered for restart again,
 * measured from the poll tick that made the deferred attempt. A tick within
 * half a poll interval of that time counts as due: the pressure read and the
 * health observations make each tick's scheduling time drift a little, and
 * without this slack every delay would gain a whole tick.
 */
const deferredUntil = new Map<string, number>()
const DEFERRAL_TICK_SLACK_MS = LOCAL_APP_HEALTH_POLL_INTERVAL_MS / 2

/** What the poller decided about one restartable deployment; returned for logs and tests. */
export type LocalDeploymentRecoveryDecision =
  | { kind: 'restart'; afterOverloadDeferrals?: number }
  | { kind: 'overload_backoff'; deferral: number; maxDeferrals: number; retryAfterMs: number }
  | { kind: 'restart_failed' }

const recoveryDecisionListeners = new Set<(id: string, decision: LocalDeploymentRecoveryDecision) => void>()

/** Observe recovery decisions (tests). Returns an unsubscribe function. */
export function onLocalDeploymentRecoveryDecision(
  listener: (id: string, decision: LocalDeploymentRecoveryDecision) => void
): () => void {
  recoveryDecisionListeners.add(listener)
  return () => recoveryDecisionListeners.delete(listener)
}

function recordDecision(id: string, decision: LocalDeploymentRecoveryDecision): void {
  for (const listener of recoveryDecisionListeners) listener(id, decision)
}

/** Tests replace the clock and policy; production uses the defaults. */
export function configureLocalDeploymentOverloadBackoff(
  options: { policy?: OverloadBackoffPolicy; now?: () => number } = {}
): void {
  overloadBackoff = new OverloadBackoff(options.policy ?? LOCAL_APP_OVERLOAD_BACKOFF_POLICY, options.now)
  clockNow = options.now ?? Date.now
  deferredUntil.clear()
}

export interface LocalDeploymentHealthReconcileDeps {
  listLiveLocalDeployments: typeof listLiveLocalDeployments
  refreshLocalDeploymentHealth: typeof refreshLocalDeploymentHealth
  restartManagedLocalDeployment: typeof restartManagedLocalDeployment
  /** The box's current load and memory; undefined when it cannot be read. */
  readSandboxPressure?: (sandboxId: string) => Promise<SandboxPressure | undefined>
}

const defaultDeps: LocalDeploymentHealthReconcileDeps = {
  listLiveLocalDeployments,
  refreshLocalDeploymentHealth,
  restartManagedLocalDeployment,
  readSandboxPressure,
}

export async function reconcileLocalDeploymentHealth(
  deps: LocalDeploymentHealthReconcileDeps = defaultDeps
): Promise<void> {
  const localDeployments = await deps.listLiveLocalDeployments()
  const liveIds = new Set(localDeployments.map((deployment) => deployment.id))
  for (const id of lastRestartAttempts.keys())
    if (!liveIds.has(id) && !recoveries.has(id)) lastRestartAttempts.delete(id)
  for (const id of deferredUntil.keys()) if (!liveIds.has(id) && !recoveries.has(id)) deferredUntil.delete(id)
  overloadBackoff.retain(new Set([...liveIds, ...recoveries.keys()]))
  for (const localDeployment of localDeployments) {
    try {
      // Hand the row we just listed to the refresh instead of its id: the
      // re-read it would otherwise do returns the same row we already have.
      const refreshed = await deps.refreshLocalDeploymentHealth(localDeployment)
      // An app that is healthy again, or no longer automatically restarted,
      // ends its episode, so a later overload starts with a full budget.
      if (refreshed.status === 'running' || refreshed.mode !== 'managed' || refreshed.restartPolicy !== 'always')
        endOverloadEpisode(refreshed.id)
      if (RESTARTABLE_STATUSES.has(refreshed.status as 'crashed' | 'unhealthy')) scheduleRecovery(refreshed, deps)
    } catch (err) {
      if (err instanceof LocalDeploymentHealthUnavailableError) scheduleRecovery(localDeployment, deps)
      log.warn(`Failed to reconcile localDeployment ${localDeployment.id}:`, err)
    }
  }
}

function scheduleRecovery(
  deployment: Awaited<ReturnType<typeof listLiveLocalDeployments>>[number],
  deps: LocalDeploymentHealthReconcileDeps
): void {
  if (
    deployment.mode !== 'managed' ||
    deployment.restartPolicy !== 'always' ||
    deployment.status === 'stopped' ||
    deployment.archivedAt ||
    recoveries.has(deployment.id) ||
    recoveries.size >= MAX_PENDING_RECOVERIES
  )
    return
  if (!RESTARTABLE_STATUSES.has(deployment.status as 'crashed' | 'unhealthy') && deployment.status !== 'running') return
  const attemptedAt = clockNow()
  // A deferred deployment waits for its deferral, which replaces the cooldown
  // (every deferral is at least as long, and tolerates tick drift).
  const deferred = deferredUntil.get(deployment.id)
  if (deferred !== undefined ? deferred - DEFERRAL_TICK_SLACK_MS > attemptedAt : !shouldAttemptRestart(deployment.id))
    return
  lastRestartAttempts.set(deployment.id, attemptedAt)
  // Own, do not race or abandon, mutating ensure/start. At most two such jobs
  // may be pending; health observation and future ticks never wait on them.
  const recovery = shareAcrossRequests(() =>
    Promise.resolve().then(async () => {
      if (await deferForOverload(deployment, deps, attemptedAt)) return
      await deps.restartManagedLocalDeployment(deployment.id, { onlyIfNeeded: true })
    })
  )
    .then(
      () => {},
      (error) => {
        recordDecision(deployment.id, { kind: 'restart_failed' })
        log.warn(`Managed localDeployment ${deployment.id} recovery failed:`, error)
      }
    )
    .finally(() => recoveries.delete(deployment.id))
  recoveries.set(deployment.id, recovery)
}

/**
 * Decide whether to hold off restarting because the box is overloaded. The
 * pressure read happens inside the recovery job, so a slow box never holds the
 * poller tick open, and only for deployments that are about to be restarted.
 * Returns true when the restart was deferred.
 */
async function deferForOverload(
  deployment: Awaited<ReturnType<typeof listLiveLocalDeployments>>[number],
  deps: LocalDeploymentHealthReconcileDeps,
  attemptedAt: number
): Promise<boolean> {
  const pressure = await (deps.readSandboxPressure ?? readSandboxPressure)(deployment.sandboxId).catch(() => undefined)
  const decision = overloadBackoff.decide(deployment.id, pressure)
  if (decision.defer) {
    // From the attempt, not from after the pressure read, so the retry lands on the tick it is due.
    deferredUntil.set(deployment.id, attemptedAt + decision.delayMs)
    recordDecision(deployment.id, {
      kind: 'overload_backoff',
      deferral: decision.deferral,
      maxDeferrals: decision.maxDeferrals,
      retryAfterMs: decision.delayMs,
    })
    log.warn(
      `${OVERLOAD_BACKOFF_LOG_TAG} Deferring restart of managed localDeployment ${deployment.id} (status ${deployment.status}) ` +
        `because box ${deployment.sandboxId} is overloaded (${describePressure(pressure)}); ` +
        `deferral ${decision.deferral} of ${decision.maxDeferrals}, retrying in ${Math.round(decision.delayMs / 1000)}s. ` +
        'This is not a recorded app failure.'
    )
    return true
  }
  const afterOverloadDeferrals = decision.reason === 'budget_exhausted' ? decision.deferrals : undefined
  if (afterOverloadDeferrals)
    log.warn(
      `${OVERLOAD_BACKOFF_LOG_TAG} Overload backoff for managed localDeployment ${deployment.id} is exhausted ` +
        `after ${afterOverloadDeferrals} deferrals; box ${deployment.sandboxId} is still overloaded ` +
        `(${describePressure(pressure)}), restarting anyway.`
    )
  endOverloadEpisode(deployment.id)
  recordDecision(deployment.id, { kind: 'restart', ...(afterOverloadDeferrals ? { afterOverloadDeferrals } : {}) })
  return false
}

function endOverloadEpisode(localDeploymentId: string): void {
  overloadBackoff.reset(localDeploymentId)
  deferredUntil.delete(localDeploymentId)
}

/** Shutdown/tests must drain owned mutation jobs before disposing fixtures. */
export async function drainLocalDeploymentRecoveries(): Promise<void> {
  await Promise.all([...recoveries.values()])
}

function shouldAttemptRestart(localDeploymentId: string): boolean {
  const lastAttempt = lastRestartAttempts.get(localDeploymentId) ?? 0
  return clockNow() - lastAttempt >= LOCAL_APP_RESTART_COOLDOWN_MS
}

export function startLocalDeploymentHealthPoller(): void {
  if (runner) return
  runner = createPeriodicRunner({
    name: 'local-deployment-health-reconcile',
    intervalMs: LOCAL_APP_HEALTH_POLL_INTERVAL_MS,
    runImmediately: true,
    task: () => reconcileLocalDeploymentHealth(),
  })
  runner.start()
}

export async function stopLocalDeploymentHealthPoller(): Promise<void> {
  if (runner) await runner.stop()
  runner = null
  await drainLocalDeploymentRecoveries()
  await stopLocalDeploymentReadinessChecks()
  await drainLocalDeploymentHealthObservations()
  lastRestartAttempts.clear()
  overloadBackoff.clear()
  deferredUntil.clear()
}
