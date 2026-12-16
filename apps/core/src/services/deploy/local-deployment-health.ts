import { shareAcrossRequests } from '../../db/query-cancellation'
import http from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import { withDedicatedDbTransaction } from '../../db'
import type { LocalDeployment, LocalDeploymentLastStop, LocalDeploymentMemoryGroup } from '@ficus/shared'
import { createLogger } from '../../lib/infra/logger'
import {
  archiveLocalDeploymentRecord,
  getLocalDeployment,
  listRestartableManagedLocalDeploymentsForSandbox,
  listSandboxIdsWithLiveManagedLocalDeployments,
  markLocalDeploymentsStoppedForSandbox,
  listLiveLocalDeploymentsForSandbox,
  updateLocalDeploymentRecord,
  type SandboxAppStopEvidence,
} from './local-deployment-service'
import {
  LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS,
  cleanupReleasedStop,
  cleanupUnverifiedStop,
  LocalDeploymentCleanupUnverifiedError,
  requestedStop,
  type LocalDeploymentStopRequest,
  hasRestartDeferral,
  lostSessionStop,
  withoutRestartDeferral,
  type SandboxStopRequest,
} from './local-deployment-stop-reason'
import { ensureSquadSandbox } from '../sandbox/ensure'
import { TmuxServerUnreachableError } from '../sandbox/tmux'
import { isBoxMigrating } from '../machines/queries'
import {
  LocalDeploymentLaunchFailedError,
  LocalDeploymentLaunchUnverifiedError,
  LocalDeploymentProcessSupervisor,
  managedLocalDeploymentSessionName,
  ownedLocalDeploymentSessionName,
} from './local-deployment-process-supervisor'
import { observeLocalDeployment, type ScheduleObservationTimeout } from './local-deployment-observation'
import { resolveLocalDeploymentTarget } from './local-deployment-target'

const log = createLogger('local-deployment-health')

export class LocalDeploymentHealthUnavailableError extends Error {
  constructor() {
    super('Sandbox unavailable; app health is unverified. Reconciliation will retry when the box is available.')
  }
}

interface LocalDeploymentHealthDependencies {
  scheduleObservationTimeout?: ScheduleObservationTimeout
  waitForReadinessInterval?: (signal: AbortSignal, ms: number) => Promise<void>
  probeLocalDeploymentHttp: (host: string, port: number, timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>
  ensureSquadSandbox: typeof ensureSquadSandbox
  supervisor: Pick<
    LocalDeploymentProcessSupervisor,
    'hasSession' | 'startManagedLocalDeployment' | 'stopLocalDeployment'
  > &
    Partial<Pick<LocalDeploymentProcessSupervisor, 'readLocalDeploymentState' | 'readRuntimeIdentity'>>
  resolveLocalDeploymentTarget: typeof resolveLocalDeploymentTarget
  /** Reads the box's migration fence (`machine_boxes.migrating`) — the SAME
   *  fence box-migrate.ts's fenceBoxForMigration sets. Consulted by
   *  {@link restartManagedLocalDeployment}'s default `skipIfMigrating` guard;
   *  overridable in tests. */
  isBoxMigrating: typeof isBoxMigrating
}

let dependencyOverrides: Partial<LocalDeploymentHealthDependencies> = {}

function getDependencies(): LocalDeploymentHealthDependencies {
  return {
    scheduleObservationTimeout: dependencyOverrides.scheduleObservationTimeout,
    probeLocalDeploymentHttp: dependencyOverrides.probeLocalDeploymentHttp ?? probeLocalDeploymentHttp,
    ensureSquadSandbox: dependencyOverrides.ensureSquadSandbox ?? ensureSquadSandbox,
    supervisor: dependencyOverrides.supervisor ?? new LocalDeploymentProcessSupervisor(),
    resolveLocalDeploymentTarget: dependencyOverrides.resolveLocalDeploymentTarget ?? resolveLocalDeploymentTarget,
    isBoxMigrating: dependencyOverrides.isBoxMigrating ?? isBoxMigrating,
  }
}

export function configureLocalDeploymentHealthDependencies(
  overrides: Partial<LocalDeploymentHealthDependencies> = {}
): void {
  dependencyOverrides = overrides
}

/**
 * TCP accept is NOT readiness: an SSH -L listener accepts before opening its
 * remote channel. Require an HTTP response from the app, without redirects or
 * reading an unbounded body. Auth/route errors prove a web server is ready;
 * server errors, EOF, malformed responses and timeouts do not.
 */
export async function probeLocalDeploymentHttp(
  host: string,
  port: number,
  timeoutMs = 2000,
  signal?: AbortSignal
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const request = http.request({ host, port, path: '/', method: 'GET', agent: false })
    const deadline = setTimeout(() => finish(false), timeoutMs)

    function finish(result: boolean): void {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      signal?.removeEventListener('abort', abort)
      request.destroy()
      resolve(result)
    }

    const abort = () => finish(false)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) {
      finish(false)
      return
    }
    request.once('response', (response) => {
      const status = response.statusCode ?? 0
      response.destroy()
      finish(status >= 200 && status < 500)
    })
    request.once('error', () => finish(false))
    request.end()
  })
}

function ownedRun(app: LocalDeployment) {
  return app.managedRunId && app.managedRunId !== 'idle'
    ? { localDeploymentId: app.id, runId: app.managedRunId, runtimeIdentity: app.managedRunRuntime ?? null }
    : undefined
}

/** The session a legacy row (launched before run generations) used: its recorded handle, or its stable name. */
function legacySession(app: LocalDeployment): string {
  return app.processId ?? managedLocalDeploymentSessionName(app.id)
}

/**
 * Stop the app's current run and return how it ended. A generation is stopped
 * only through its own receipt, never through its (possibly stale or missing)
 * handle. A legacy row, launched before generations existed, keeps the stop it
 * was launched under: its recorded session, stopped gracefully and confirmed
 * gone. Its next launch moves it onto a generation.
 */
async function stopOwnedRun(
  app: LocalDeployment,
  supervisor: Pick<LocalDeploymentProcessSupervisor, 'stopLocalDeployment'>,
  request: LocalDeploymentStopRequest,
  signal?: AbortSignal
): Promise<LocalDeploymentLastStop | null> {
  if (app.managedRunId === 'idle') return null
  const run = ownedRun(app)
  if (!run)
    return supervisor.stopLocalDeployment(app.sandboxId, legacySession(app), {
      localDeploymentId: app.id,
      request,
      signal,
    })
  return supervisor.stopLocalDeployment(app.sandboxId, ownedLocalDeploymentSessionName(run), {
    ...run,
    request,
    signal,
  })
}

function localDeploymentLifecycleLock(id: string) {
  return sql`select pg_try_advisory_xact_lock(hashtextextended(${`local-deployment-restart:${id}`}, 0)) as acquired`
}

/** Persist stop intent before I/O, but keep the port/alias and exact identity
 * until cleanup is proven. A failed or interrupted request is safe to retry. */
export async function stopManagedLocalDeployment(
  id: string,
  request: 'manual-stop' | 'archive',
  deps: {
    ensureSquadSandbox: typeof ensureSquadSandbox
    supervisor: Pick<LocalDeploymentProcessSupervisor, 'stopLocalDeployment'>
  },
  options: {
    /**
     * Operator override: when the exit cannot be verified, release the run
     * anyway and record that it was released without proof. Never while a
     * launch holds the lifecycle fence.
     */
    force?: boolean
  } = {}
): Promise<LocalDeployment> {
  return withDedicatedDbTransaction(async (tx) => {
    const [lock] = await tx.execute<{ acquired: boolean }>(localDeploymentLifecycleLock(id))
    let app = await requireLocalDeployment(id)
    // Even if a launch holds the fence, disable routing/recovery now. Guard
    // against changes during reservation so the caller never clears a newer run.
    for (let i = 0; i < 3; i++) {
      if (
        app.status === 'stopped' &&
        (app.lastStop?.reason === 'cleanup_unverified' || (lock.acquired && app.managedRunId === 'idle'))
      )
        break
      app = await updateLocalDeploymentRecord(
        id,
        { status: 'stopped', keepSandboxAlive: false, lastStop: cleanupUnverifiedStop() },
        { expectedRecord: app }
      )
    }
    if (!lock.acquired || app.status !== 'stopped') throw new LocalDeploymentCleanupUnverifiedError()

    if (app.managedRunId !== 'idle') {
      let stop: LocalDeploymentLastStop | null
      try {
        // Connect without allowing ensure to restart apps. A replacement box
        // proves the old run gone only through a changed runtime identity.
        await deps.ensureSquadSandbox(app.squadId, { restartManagedLocalDeployments: false })
        stop = await stopOwnedRun(app, deps.supervisor, request, AbortSignal.timeout(sandboxStopDeadlineMs()))
      } catch {
        if (!options.force) {
          log.warn(`Managed local app ${id}: ${request} cleanup unverified`)
          throw new LocalDeploymentCleanupUnverifiedError()
        }
        log.warn(
          `Managed local app ${id}: ${request} cleanup unverified; released by operator override (run ${app.managedRunId ?? 'legacy'})`
        )
        stop = cleanupReleasedStop(request)
      }
      app = await updateLocalDeploymentRecord(
        id,
        {
          managedRunId: 'idle',
          managedRunRuntime: null,
          managedRestartPending: false,
          processId: null,
          lastStop: stop ?? requestedStop(request),
        },
        { expectedRecord: app }
      )
    } else if (app.lastStop?.reason === 'cleanup_unverified') {
      // An idle row had not reserved a runtime generation before stop won.
      app = await updateLocalDeploymentRecord(
        id,
        { processId: null, lastStop: requestedStop(request) },
        { expectedRecord: app }
      )
    }
    if (app.managedRunId !== 'idle' || app.status !== 'stopped' || app.lastStop?.reason === 'cleanup_unverified')
      throw new LocalDeploymentCleanupUnverifiedError()
    return request === 'archive' && !app.archivedAt ? archiveLocalDeploymentRecord(id, null, true) : app
  })
}

/**
 * Reconcile a snapshot using a compare-and-set write. A stop/archive or newer
 * restart observed during I/O must win over this older health result.
 * Transport failure means unverified/unhealthy, never proof of a crash; throw
 * after recording it so the poller does not restart on that uncertain result.
 */
export async function refreshLocalDeploymentHealth(target: string | LocalDeployment): Promise<LocalDeployment> {
  // Capture caller-owned records before I/O; later mutations must not change
  // the lifecycle snapshot that produced the evidence or its write guard.
  const localDeployment = { ...(typeof target === 'string' ? await requireLocalDeployment(target) : target) }
  if (localDeployment.status === 'stopped' || localDeployment.archivedAt) return localDeployment

  const deps = getDependencies()
  const update = (input: Parameters<typeof updateLocalDeploymentRecord>[1]) =>
    updateLocalDeploymentRecord(localDeployment.id, input, { expectedRecord: localDeployment, onlyLive: true })
  const run = ownedRun(localDeployment)
  let observed: { missingSession: boolean; healthy: boolean }
  try {
    // No mutating ensure in the observation deadline. The poller owns recovery
    // separately; cold/unreachable executor state is unverified, not a crash.
    observed = await observeLocalDeployment(
      localDeployment.id,
      // Shared evidence must belong to the SAME CAS snapshot and target, not
      // merely the same app id. Each dispatch has a distinct generation.
      JSON.stringify([
        localDeployment.updatedAt,
        localDeployment.status,
        localDeployment.processId,
        localDeployment.restartCount,
        localDeployment.managedRunId,
        localDeployment.sandboxId,
        localDeployment.port,
        localDeployment.mode,
      ]),
      async (signal) => {
        if (localDeployment.mode === 'managed') {
          if (localDeployment.managedRunId === 'idle') return { missingSession: true, healthy: false }
          // A legacy row is observed as it was launched: by its recorded session.
          const processId = run ? ownedLocalDeploymentSessionName(run) : legacySession(localDeployment)
          const exists = await deps.supervisor.hasSession(localDeployment.sandboxId, processId, signal, run)
          signal.throwIfAborted()
          if (!exists) return { missingSession: true, healthy: false }
        }
        const target = await deps.resolveLocalDeploymentTarget(localDeployment.sandboxId, localDeployment.port)
        signal.throwIfAborted()
        const healthy = await deps.probeLocalDeploymentHttp(target.host, target.port, 2000, signal)
        signal.throwIfAborted()
        return { missingSession: false, healthy }
      },
      deps.scheduleObservationTimeout
    )
  } catch (error) {
    await update({ status: 'unhealthy' })
    // The session may well be alive on a server only another tmux can reach:
    // report that specifically, and not as a reason to recover by restarting.
    if (error instanceof TmuxServerUnreachableError) throw error
    throw new LocalDeploymentHealthUnavailableError()
  }
  const initialGrace =
    localDeployment.status === 'starting' && Date.now() - new Date(localDeployment.createdAt).getTime() < 10_000
  if (observed.missingSession) {
    if (initialGrace) return update({ status: 'starting' })
    // Read how it ended once, when it is first found gone: later ticks of a
    // crashed app add no box command and never restamp or replace the record.
    const crash = localDeployment.status === 'crashed' ? {} : await readCrashState(localDeployment, deps)
    return update({ status: 'crashed', keepSandboxAlive: false, ...crash })
  }
  if (observed.healthy)
    return update({
      status: 'running',
      keepSandboxAlive: true,
      ...(run ? { processId: ownedLocalDeploymentSessionName(run), confirmManagedRestart: true } : {}),
    })
  return update({ status: initialGrace ? 'starting' : 'unhealthy' })
}

/** Longest wait for a crashed app's record, so a stalled box cannot hold up the poller's other apps. */
export const CRASH_STATE_READ_TIMEOUT_MS = 3_000

/**
 * How a managed app whose session is gone ended, from its launcher's record on
 * the box. No record means the launcher died with the app. Best effort and
 * bounded by {@link CRASH_STATE_READ_TIMEOUT_MS}: a box that cannot be read in
 * time leaves the last stop as it was.
 */
async function readCrashState(
  localDeployment: LocalDeployment,
  deps: LocalDeploymentHealthDependencies
): Promise<{ lastStop?: LocalDeploymentLastStop; memoryGroup?: LocalDeploymentMemoryGroup }> {
  if (localDeployment.mode !== 'managed' || !deps.supervisor.readLocalDeploymentState) return {}
  try {
    const state = await deps.supervisor.readLocalDeploymentState(
      localDeployment.sandboxId,
      localDeployment.id,
      AbortSignal.timeout(CRASH_STATE_READ_TIMEOUT_MS),
      ownedRun(localDeployment)
    )
    return {
      lastStop: state.lastStop ?? lostSessionStop(),
      ...(state.memoryGroup ? { memoryGroup: state.memoryGroup } : {}),
    }
  } catch (error) {
    log.warn(`Could not read how localDeployment ${localDeployment.id} ended:`, error)
    return {}
  }
}

const readinessChecks = new Map<string, { controller: AbortController; settled: Promise<void> }>()

function startReadinessCheck(localDeploymentId: string): void {
  readinessChecks.get(localDeploymentId)?.controller.abort()
  const controller = new AbortController()
  const settled = shareAcrossRequests(() => waitForLocalDeploymentHealthy(localDeploymentId, controller.signal))
    .catch(() => {})
    .finally(() => {
      if (readinessChecks.get(localDeploymentId)?.controller === controller) readinessChecks.delete(localDeploymentId)
    })
  readinessChecks.set(localDeploymentId, { controller, settled })
}

export async function stopLocalDeploymentReadinessChecks(): Promise<void> {
  const checks = [...readinessChecks.values()]
  for (const check of checks) check.controller.abort()
  await Promise.all(checks.map((check) => check.settled))
}

async function waitForLocalDeploymentHealthy(
  localDeploymentId: string,
  signal: AbortSignal,
  timeoutMs = 10_000,
  intervalMs = 500
): Promise<void> {
  const start = Date.now()
  while (!signal.aborted && Date.now() - start < timeoutMs) {
    await (dependencyOverrides.waitForReadinessInterval
      ? dependencyOverrides.waitForReadinessInterval(signal, intervalMs)
      : delay(intervalMs, undefined, { signal }))
    try {
      const localDeployment = await refreshLocalDeploymentHealth(localDeploymentId)
      if (localDeployment.status === 'running') return
      if (localDeployment.status === 'crashed' || localDeployment.status === 'stopped' || localDeployment.archivedAt)
        return
    } catch {
      // Keep polling briefly; the regular reconciler will handle persistent failures.
    }
  }
}

export interface RestartLocalDeploymentOptions {
  /**
   * Whether to skip the restart while the deployment's box is mid-migration
   * (`machine_boxes.migrating`). Default `true` — the safe default for EVERY
   * restart TRIGGER (the health poller's crashed/unhealthy self-heal, and
   * ensureSquadSandbox's ensure-triggered restart): without it, a squad
   * migration's quiesce (which marks a managed-always deployment `crashed` so
   * it stays restartable — see {@link stopLocalDeploymentsForSandbox}) is
   * silently undone by a poller tick resurrecting the process on the OLD box
   * mid-archive, racing the tar with live writes.
   *
   * `false` is the ONE deliberate exception: box-migrate.ts's own post-move
   * restart (the row is already repointed to the target; the fence is just a
   * vestige of its own not-yet-finished call — see the module's fence-clear
   * ordering). This still reads the SAME `migrating` column via
   * {@link isBoxMigrating} — it is not a second flag, just a call site that
   * knows it is the migration and chooses not to be gated by its own fence.
   */
  skipIfMigrating?: boolean
  /**
   * An operator restart (`POST /local-deployments/:id/restart`). It always
   * stops the current session (if any) and launches the command again, whatever
   * the status (running, crashed, stopped) and restart policy: `restartPolicy`
   * governs AUTOMATIC recovery only. Anything that prevents the relaunch
   * (archived, attached, migrating, a concurrent launch) throws a reason
   * instead of returning the old record, which a caller would misreport as the
   * outcome of the restart.
   */
  explicit?: boolean
  /** First launch, including managed apps with restartPolicy never. */
  initial?: boolean
  /** Automatic recovery must inspect again after ensure, before killing a session. */
  onlyIfNeeded?: boolean
}

/**
 * Restarts in flight in this process, by deployment id. Concurrent automatic
 * callers share a launch; explicit restart queues behind automatic recovery.
 */
const restartsInFlight = new Map<string, { restart: Promise<LocalDeployment>; explicit: boolean }>()

/** An explicit restart could not relaunch; the message is the reason shown to the operator. */
export class LocalDeploymentRestartRejectedError extends Error {}

export function startManagedLocalDeployment(
  localDeploymentId: string,
  collaborators: {
    ensureSquadSandbox: typeof ensureSquadSandbox
    supervisor: Pick<LocalDeploymentProcessSupervisor, 'startManagedLocalDeployment' | 'stopLocalDeployment'> &
      Partial<Pick<LocalDeploymentProcessSupervisor, 'readRuntimeIdentity'>>
  }
): Promise<LocalDeployment> {
  const observationSupervisor = getDependencies().supervisor
  return runManagedLocalDeployment(
    localDeploymentId,
    { initial: true },
    {
      ensureSquadSandbox: collaborators.ensureSquadSandbox,
      supervisor: {
        hasSession: (...args) => observationSupervisor.hasSession(...args),
        startManagedLocalDeployment: (args) => collaborators.supervisor.startManagedLocalDeployment(args),
        stopLocalDeployment: (...args) => collaborators.supervisor.stopLocalDeployment(...args),
        ...(collaborators.supervisor.readRuntimeIdentity
          ? { readRuntimeIdentity: (...args) => collaborators.supervisor.readRuntimeIdentity!(...args) }
          : {}),
      },
    }
  )
}

export function restartManagedLocalDeployment(
  localDeploymentId: string,
  opts: RestartLocalDeploymentOptions = {}
): Promise<LocalDeployment> {
  return runManagedLocalDeployment(localDeploymentId, opts)
}

function runManagedLocalDeployment(
  localDeploymentId: string,
  opts: RestartLocalDeploymentOptions,
  collaborators?: Partial<LocalDeploymentHealthDependencies>
): Promise<LocalDeployment> {
  const explicit = opts.explicit === true
  const inFlight = restartsInFlight.get(localDeploymentId)
  if (inFlight && (!explicit || inFlight.explicit)) return inFlight.restart
  // Automatic recovery may legitimately decide not to relaunch (the app is
  // healthy, or its policy is never). An operator restart must relaunch, so it
  // queues behind a non-explicit launch instead of adopting its result, and
  // takes over the slot so later callers join the operator restart.
  // Later callers join this restart, so it runs outside the first caller's request scope.
  const run = () => shareAcrossRequests(() => restartManagedLocalDeploymentOnce(localDeploymentId, opts, collaborators))
  const restart: Promise<LocalDeployment> = (
    inFlight ? inFlight.restart.catch(() => undefined).then(run) : run()
  ).finally(() => {
    if (restartsInFlight.get(localDeploymentId)?.restart === restart) restartsInFlight.delete(localDeploymentId)
  })
  restartsInFlight.set(localDeploymentId, { restart, explicit })
  return restart
}

async function restartManagedLocalDeploymentOnce(
  localDeploymentId: string,
  opts: RestartLocalDeploymentOptions,
  collaborators: Partial<LocalDeploymentHealthDependencies> = {}
): Promise<LocalDeployment> {
  const localDeployment = await requireLocalDeployment(localDeploymentId)
  if (localDeployment.archivedAt) {
    if (opts.explicit) throw new LocalDeploymentRestartRejectedError('Archived local apps cannot be restarted.')
    return localDeployment
  }
  if (localDeployment.status === 'stopped' && !opts.explicit) return localDeployment
  if (localDeployment.mode !== 'managed') {
    if (opts.explicit)
      throw new LocalDeploymentRestartRejectedError(
        'Only managed local apps can be restarted; an attached app is started outside Ficus.'
      )
    return localDeployment
  }
  // restartPolicy governs automatic recovery only, never an operator restart.
  if (!opts.initial && !opts.explicit && localDeployment.restartPolicy !== 'always') {
    return localDeployment
  }
  if (!localDeployment.command?.trim()) {
    throw new Error('Managed localDeployment cannot restart without a command')
  }

  const { ensureSquadSandbox, supervisor, isBoxMigrating: checkMigrating } = { ...getDependencies(), ...collaborators }
  if (opts.skipIfMigrating !== false && (await checkMigrating(localDeployment.sandboxId))) {
    log.info(
      `Skipping restart of managed localDeployment ${localDeploymentId}: box ${localDeployment.sandboxId} is mid-migration`
    )
    if (opts.explicit)
      throw new LocalDeploymentRestartRejectedError(
        "The app's box is being migrated; restart it after the migration completes."
      )
    return localDeployment
  }
  try {
    if (!opts.initial) await ensureSquadSandbox(localDeployment.squadId, { restartManagedLocalDeployments: false })
  } catch {
    await updateLocalDeploymentRecord(
      localDeployment.id,
      { status: 'unhealthy' },
      {
        expectedRecord: localDeployment,
        onlyLive: true,
      }
    )
    throw new Error('Sandbox unavailable; managed app recovery will retry when the box is available.')
  }
  // API and worker have separate in-memory maps. Fence the short launch/write
  // phase across Core processes too, using a bounded try-lock on a dedicated
  // connection (never hold a shared pool slot while calling other DB helpers).
  // The lock is automatically released on commit, failure or Core loss. A
  // losing caller leaves recovery to the owner or a subsequent poller tick.
  return withDedicatedDbTransaction(async (tx) => {
    const [lock] = await tx.execute<{ acquired: boolean }>(localDeploymentLifecycleLock(localDeployment.id))
    if (!lock.acquired) {
      if (opts.explicit)
        throw new LocalDeploymentRestartRejectedError(
          'Another launch of this app is in progress; check its status and retry the restart if needed.'
        )
      return requireLocalDeployment(localDeployment.id)
    }
    let current = await requireLocalDeployment(localDeployment.id)
    // A second Core process may have completed recovery while we ensured the
    // box. Its new generation wins; do not immediately kill/restart it again.
    if (
      current.managedRunId !== localDeployment.managedRunId ||
      current.sandboxId !== localDeployment.sandboxId ||
      (!opts.initial && !opts.explicit && current.restartPolicy !== 'always')
    )
      return current
    if (opts.initial && current.managedRunId !== 'idle') return current
    const explicitlyRestartingStopped = opts.explicit && localDeployment.status === 'stopped'
    if (
      current.archivedAt ||
      (current.status === 'stopped' &&
        (!explicitlyRestartingStopped || current.updatedAt !== localDeployment.updatedAt))
    )
      return current

    if (opts.onlyIfNeeded) {
      // Inspect under the SAME launch fence: a creation in another Core may
      // have completed (without changing restartCount) while we ensured.
      const observed = await refreshLocalDeploymentHealth(current.id)
      if (
        observed.status === 'running' ||
        observed.status === 'starting' ||
        observed.status === 'stopped' ||
        observed.archivedAt
      )
        return observed
      current = observed
    }

    // Bind the new generation to the runtime incarnation it is dispatched
    // into (read before anything changes), so a later reboot or replacement
    // of that runtime proves the run gone even if its receipt is lost.
    let runtimeIdentity: string | null = null
    if (supervisor.readRuntimeIdentity) {
      try {
        runtimeIdentity = await supervisor.readRuntimeIdentity(current.sandboxId, AbortSignal.timeout(10_000))
      } catch {
        throw new Error('Sandbox unavailable; managed app launch will be retried when the box is available.')
      }
    }
    // Only a positively stopped run may be replaced (an unverified one
    // included: this is how its cleanup is retried). A lost launch result is
    // reconciled with this same run, never by replaying the start.
    const stopRequest = opts.explicit ? 'restart' : 'health-check-restart'
    const previousStop = await stopOwnedRun(
      current,
      supervisor,
      stopRequest,
      AbortSignal.timeout(sandboxStopDeadlineMs())
    )
    const runId = crypto.randomUUID()
    // This write commits independently of the advisory lock transaction. A
    // Core crash or lost executor response must not erase the pending identity.
    // A health-only write during the verified stop does not invalidate it.
    const reserved = await updateLocalDeploymentRecord(
      current.id,
      {
        managedRunId: runId,
        managedRunRuntime: runtimeIdentity,
        processId: null,
        status: opts.initial ? 'starting' : 'restarting',
        managedRestartPending: !opts.initial,
        memoryGroup: null,
        ...(previousStop
          ? { lastStop: previousStop }
          : current.lastStop?.reason === 'cleanup_unverified'
            ? { lastStop: requestedStop(stopRequest) }
            : hasRestartDeferral(current.lastStop)
              ? { lastStop: withoutRestartDeferral(current.lastStop) }
              : {}),
      },
      { reserveFrom: current }
    )
    if (reserved.managedRunId !== runId) {
      if (opts.explicit)
        throw new LocalDeploymentRestartRejectedError('The app changed during restart; check its status and retry.')
      return reserved
    }

    async function reapIfStopped(app: LocalDeployment) {
      if (app.managedRunId !== runId || (app.status !== 'stopped' && !app.archivedAt)) return
      try {
        await stopOwnedRun(
          app,
          supervisor,
          app.archivedAt ? 'archive' : 'manual-stop',
          AbortSignal.timeout(sandboxStopDeadlineMs())
        )
      } catch {
        log.warn(`Managed local app ${app.id}: stop during launch cleanup unverified`)
      }
    }

    let launched: Awaited<ReturnType<typeof supervisor.startManagedLocalDeployment>>
    try {
      launched = await supervisor.startManagedLocalDeployment({
        localDeploymentId: current.id,
        sandboxId: current.sandboxId,
        command: current.command!,
        cwd: current.cwd,
        port: current.port,
        runId,
        runtimeIdentity,
      })
    } catch (error) {
      const confirmedFailure = error instanceof LocalDeploymentLaunchFailedError
      const latest = await requireLocalDeployment(current.id)
      const recorded =
        latest.status === 'running'
          ? latest
          : await updateLocalDeploymentRecord(
              current.id,
              confirmedFailure
                ? { status: 'crashed', keepSandboxAlive: false, managedRestartPending: false }
                : { status: 'unhealthy' },
              { expectedRunId: runId, expectedRecord: latest, onlyLive: true }
            )
      await reapIfStopped(recorded)
      if (error instanceof TmuxServerUnreachableError) throw error
      if (confirmedFailure) throw error
      log.warn(`Managed local app ${current.id}: launch acknowledgement unverified (${runId})`)
      throw new LocalDeploymentLaunchUnverifiedError()
    }

    const restarted = await updateLocalDeploymentRecord(
      current.id,
      {
        // Only health observation, not an acknowledgement, writes readiness.
        keepSandboxAlive: true,
        processId: launched.processId,
        confirmManagedRestart: true,
        memoryGroup: launched.memoryGroup ?? null,
      },
      { expectedRunId: runId, onlyLive: true }
    )
    if (restarted.status === 'stopped' || restarted.archivedAt) {
      await reapIfStopped(restarted)
      return restarted
    }
    if (!opts.initial) startReadinessCheck(current.id)
    return restarted
  })
}

export async function ensureSandboxesForLiveManagedLocalDeployments(): Promise<void> {
  const sandboxIds = await listSandboxIdsWithLiveManagedLocalDeployments()
  for (const sandboxId of sandboxIds) {
    await ensureSquadSandbox(sandboxId.replace(/^squad_/, ''))
  }
}

/**
 * Bring a box's managed deployments back up after the box (re)appears. A
 * deployment whose tmux session is still alive is left alone: Core restarting
 * does not stop the box, so killing a healthy app here only cost it a restart
 * (and raced any other start). A live-but-unhealthy app is the health poller's
 * to restart. One deployment failing does not stop the rest; the first error
 * is rethrown once every deployment has been tried.
 */
export async function restartManagedLocalDeploymentsForSandbox(
  sandboxId: string,
  opts: RestartLocalDeploymentOptions = {}
): Promise<void> {
  const { supervisor } = getDependencies()
  const localDeployments = await listRestartableManagedLocalDeploymentsForSandbox(sandboxId)
  let firstError: unknown
  for (const localDeployment of localDeployments) {
    try {
      const run = ownedRun(localDeployment)
      const processId = run ? ownedLocalDeploymentSessionName(run) : localDeployment.processId
      if (processId && (await supervisor.hasSession(sandboxId, processId, undefined, run))) continue
      await restartManagedLocalDeployment(localDeployment.id, { ...opts, onlyIfNeeded: true })
    } catch (err) {
      log.warn(`Failed to restart managed localDeployment ${localDeployment.id} on ${sandboxId}:`, err)
      firstError ??= err
    }
  }
  if (firstError !== undefined) throw firstError
}

/**
 * Quiesce a sandbox's local deployments for a box migration: ACTUALLY terminate
 * the running managed processes (kill their tmux sessions on the box) BEFORE
 * marking the DB rows stopped/crashed. A box migration archives ~/workspace off
 * the (still-running) old box, so an app writing to the workspace mid-tar would
 * produce an inconsistent archive — the kill must land before the pull.
 *
 * managed-always rows are marked `crashed` (not `stopped`) by
 * markLocalDeploymentsStoppedForSandbox, so they remain in the restartable set
 * for {@link restartManagedLocalDeploymentsForSandbox} to bring back up on the
 * TARGET box once the move is proven.
 *
 * Each run is stopped through its own receipt (a legacy row through its
 * recorded session). A run already finished, or whose runtime incarnation has
 * changed, counts as stopped. This rejects when any run's exit cannot be
 * verified (transport failure, an unreachable tmux server, a lost receipt on
 * the same runtime, the deadline) or a run changed while stopping: the app may
 * still be running, so the migration must abort before archiving rather than
 * tar a live tree. Nothing here marks a run stopped without that evidence.
 */
export async function stopLocalDeploymentsForSandbox(sandboxId: string): Promise<void> {
  const stops = await stopLocalDeploymentSessions(sandboxId, 'migration')
  await markLocalDeploymentsStoppedForSandbox(sandboxId, 'migration', stops)
}

/**
 * Longest the graceful phase of a sandbox stop, restart or migration may take:
 * an app's grace period, the stop command's own five seconds, and a margin.
 * The apps stop together, so this bounds the whole phase, however many there are.
 */
export function sandboxStopDeadlineMs(): number {
  return Number(process.env.LOCAL_APP_SANDBOX_STOP_DEADLINE_MS) || (LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS + 10) * 1000
}

/**
 * Stop a box's managed apps gracefully, together, before the box goes away,
 * and return how each one ended as its launcher reported it. The phase is
 * bounded by {@link sandboxStopDeadlineMs}: stop commands still running then are
 * cancelled, and their apps are returned without verified exit evidence. A box that cannot be reached or does not answer must never keep
 * the user's stop or restart from removing it. A migration, which must prove
 * the workspace is quiet before archiving it, fails instead.
 */
export async function stopLocalDeploymentSessions(
  sandboxId: string,
  request: SandboxStopRequest
): Promise<Map<string, SandboxAppStopEvidence>> {
  const apps = (await listLiveLocalDeploymentsForSandbox(sandboxId)).filter((app) => app.mode === 'managed')
  const stops = new Map<string, SandboxAppStopEvidence>(
    apps.map((app) => [
      app.id,
      {
        managedRunId: app.managedRunId,
        lastStop: null,
      },
    ])
  )
  if (apps.length === 0) return stops
  const { supervisor } = getDependencies()
  const controller = new AbortController()
  const failures: unknown[] = []
  const settled = Promise.allSettled(
    apps.map(async (app) => {
      try {
        const stop = await stopOwnedRun(app, supervisor, request, controller.signal)
        if (!controller.signal.aborted) stops.get(app.id)!.lastStop = stop ?? requestedStop(request)
      } catch (error) {
        failures.push(error)
        if (!controller.signal.aborted) log.warn(`Managed local app ${app.id}: ${request} cleanup unverified`)
      }
    })
  )
  const deadlineMs = sandboxStopDeadlineMs()
  let timer: ReturnType<typeof setTimeout> | undefined
  // Raced rather than trusted to the abort: an exec that ignores its signal
  // still cannot hold the phase past the deadline.
  const timedOut = await Promise.race([
    settled.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), deadlineMs)
    }),
  ])
  clearTimeout(timer)
  if (timedOut) {
    const reason = new Error(`Local apps on ${sandboxId} did not finish stopping within ${deadlineMs} ms`)
    controller.abort(reason)
    log.warn(`${reason.message}; continuing with the ${request} without them`)
    if (request === 'migration') throw reason
  }
  if (request === 'migration' && failures.length > 0) throw failures[0]
  return new Map(stops)
}

async function requireLocalDeployment(localDeploymentId: string): Promise<LocalDeployment> {
  const localDeployment = await getLocalDeployment(localDeploymentId)
  if (!localDeployment) {
    throw new Error('Sandbox localDeployment not found')
  }
  return localDeployment
}
