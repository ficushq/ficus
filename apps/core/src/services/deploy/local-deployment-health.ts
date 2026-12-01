import { shareAcrossRequests } from '../../db/query-cancellation'
import http from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import { withDedicatedDbTransaction } from '../../db'
import type { LocalDeployment, LocalDeploymentLastStop, LocalDeploymentMemoryGroup } from '@ficus/shared'
import { createLogger } from '../../lib/infra/logger'
import {
  getLocalDeployment,
  listRestartableManagedLocalDeploymentsForSandbox,
  listSandboxIdsWithLiveManagedLocalDeployments,
  markLocalDeploymentsStoppedForSandbox,
  listLiveLocalDeploymentsForSandbox,
  updateLocalDeploymentRecord,
} from './local-deployment-service'
import {
  LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS,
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
  LocalDeploymentProcessSupervisor,
  managedLocalDeploymentSessionName,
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
    Partial<Pick<LocalDeploymentProcessSupervisor, 'readLocalDeploymentState'>>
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
  let observed: { missingSession: boolean; healthy: boolean }
  try {
    // No mutating ensure in the observation deadline. The poller owns recovery
    // separately; cold/unreachable executor state is unverified, not a crash.
    observed = await observeLocalDeployment(
      localDeployment.id,
      // Shared evidence must belong to the SAME CAS snapshot and target, not
      // merely the same app id (tmux session names survive every restart).
      JSON.stringify([
        localDeployment.updatedAt,
        localDeployment.status,
        localDeployment.processId,
        localDeployment.restartCount,
        localDeployment.sandboxId,
        localDeployment.port,
        localDeployment.mode,
      ]),
      async (signal) => {
        if (localDeployment.mode === 'managed') {
          const processId = localDeployment.processId ?? managedLocalDeploymentSessionName(localDeployment.id)
          const exists = await deps.supervisor.hasSession(localDeployment.sandboxId, processId, signal)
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
      ...(localDeployment.mode === 'managed' && !localDeployment.processId
        ? { processId: managedLocalDeploymentSessionName(localDeployment.id) }
        : {}),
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
      AbortSignal.timeout(CRASH_STATE_READ_TIMEOUT_MS)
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
 * Restarts in flight in this process, by deployment id. Each start kills the
 * deployment's tmux session and creates it again under the same name, so two
 * overlapping starts collide: the second `tmux new-session` fails with
 * "duplicate session". A worker restart made that routine — every execution
 * resuming on a squad box ran ensureSquadSandbox's restart at once — so a
 * concurrent caller joins the restart already under way instead.
 */
const restartsInFlight = new Map<string, { restart: Promise<LocalDeployment>; explicit: boolean }>()

/** An explicit restart could not relaunch; the message is the reason shown to the operator. */
export class LocalDeploymentRestartRejectedError extends Error {}

export function startManagedLocalDeployment(
  localDeploymentId: string,
  collaborators: {
    ensureSquadSandbox: typeof ensureSquadSandbox
    supervisor: Pick<LocalDeploymentProcessSupervisor, 'startManagedLocalDeployment' | 'stopLocalDeployment'>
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
    const [lock] = await tx.execute<{ acquired: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${`local-deployment-restart:${localDeployment.id}`}, 0)) as acquired`
    )
    if (!lock.acquired) {
      if (opts.explicit)
        throw new LocalDeploymentRestartRejectedError(
          'Another launch of this app is in progress; check its status and retry the restart if needed.'
        )
      return requireLocalDeployment(localDeployment.id)
    }
    const current = await requireLocalDeployment(localDeployment.id)
    // A second Core process may have completed recovery while we ensured the
    // box. Its new generation wins; do not immediately kill/restart it again.
    if (
      current.restartCount !== localDeployment.restartCount ||
      (!opts.initial && !opts.explicit && current.restartPolicy !== 'always')
    )
      return current
    if (opts.initial && current.processId) return current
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
    }

    let launched: Awaited<ReturnType<typeof supervisor.startManagedLocalDeployment>>
    try {
      launched = await supervisor.startManagedLocalDeployment({
        localDeploymentId: current.id,
        sandboxId: current.sandboxId,
        command: current.command!,
        cwd: current.cwd,
        port: current.port,
        processId: current.processId ?? undefined,
        // Automatic recovery replaces a live session only when it stopped answering its health check.
        stopRequest: opts.explicit ? 'restart' : 'health-check-restart',
      })
    } catch (error) {
      const confirmedFailure = error instanceof LocalDeploymentLaunchFailedError
      let recorded = await updateLocalDeploymentRecord(
        current.id,
        confirmedFailure ? { status: 'crashed', keepSandboxAlive: false } : { status: 'unhealthy' },
        {
          expectedRecord: current,
        }
      )
      if (
        !confirmedFailure &&
        !recorded.archivedAt &&
        recorded.restartCount === current.restartCount &&
        ['starting', 'restarting', 'crashed'].includes(recorded.status)
      ) {
        // An older observation can win the first CAS while launch I/O is in
        // flight. Its missing old session does not prove the new launch failed.
        // Reconcile that same generation, but never overwrite stop/new recovery.
        recorded = await updateLocalDeploymentRecord(
          current.id,
          { status: 'unhealthy' },
          {
            expectedRecord: recorded,
            onlyLive: true,
          }
        )
      }
      if (recorded.status === 'stopped' || recorded.archivedAt) {
        // An unknown stream may have launched before disconnecting. Stop intent
        // still owns this stable session, even without a returned processId.
        try {
          await supervisor.stopLocalDeployment(
            current.sandboxId,
            current.processId ?? managedLocalDeploymentSessionName(current.id),
            { localDeploymentId: current.id, request: recorded.archivedAt ? 'archive' : 'manual-stop' }
          )
        } catch {
          log.warn(`LocalDeployment ${current.id}: stop cleanup unverified; check box connectivity`)
        }
      }
      // Not a failed launch: the previous session could not be stopped or
      // checked, so it may still be running. The specific reason is the outcome.
      if (error instanceof TmuxServerUnreachableError) throw error
      throw new Error(
        confirmedFailure
          ? 'Managed app launch failed; check startup logs. Automatic recovery will retry after cooldown.'
          : 'Managed app launch outcome is unverified; check box connectivity. Reconciliation will inspect before retrying.',
        { cause: error }
      )
    }

    const { processId } = launched
    const restarted = await updateLocalDeploymentRecord(
      current.id,
      {
        status: opts.initial ? 'starting' : 'restarting',
        keepSandboxAlive: true,
        processId,
        restartCount: current.restartCount + (opts.initial ? 0 : 1),
        // A launch that found no session to stop records no stop: still take off an overload
        // deferral note (or a note-only entry), since the restart it was holding off happened.
        ...(launched.previousStop
          ? { lastStop: launched.previousStop }
          : hasRestartDeferral(current.lastStop)
            ? { lastStop: withoutRestartDeferral(current.lastStop) }
            : {}),
        // Not reported in time: clear the previous launch's, so it is never shown for this one.
        memoryGroup: launched.memoryGroup ?? null,
      },
      explicitlyRestartingStopped ? { expectedRecord: current } : { onlyLive: true }
    )

    // A stop/archive that won during launch is authoritative. The session name
    // is stable; explicitly reap the process the losing restart just created.
    if (restarted.status === 'stopped' || restarted.archivedAt) {
      await supervisor.stopLocalDeployment(current.sandboxId, processId, {
        localDeploymentId: current.id,
        request: restarted.archivedAt ? 'archive' : 'manual-stop',
      })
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
      if (localDeployment.processId && (await supervisor.hasSession(sandboxId, localDeployment.processId))) continue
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
 * The session kill is a no-op on an absent session, so this only rejects if
 * the box exec transport fails or the tmux server cannot be reached (the app
 * may still be running) — in which case the migration must abort pre-archive
 * rather than tar a live tree.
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
 * cancelled, and their apps are left out of the result (they get the sandbox
 * reason). A box that cannot be reached or does not answer must never keep
 * the user's stop or restart from removing it. A migration, which must prove
 * the workspace is quiet before archiving it, fails instead.
 */
export async function stopLocalDeploymentSessions(
  sandboxId: string,
  request: SandboxStopRequest
): Promise<Map<string, LocalDeploymentLastStop>> {
  const apps = (await listLiveLocalDeploymentsForSandbox(sandboxId)).filter(
    (app) => app.mode === 'managed' && !(app.status === 'crashed' && !app.processId)
  )
  const stops = new Map<string, LocalDeploymentLastStop>()
  if (apps.length === 0) return stops
  const { supervisor } = getDependencies()
  const controller = new AbortController()
  const failures: unknown[] = []
  const settled = Promise.allSettled(
    apps.map(async (app) => {
      try {
        const stop = await supervisor.stopLocalDeployment(
          sandboxId,
          app.processId ?? managedLocalDeploymentSessionName(app.id),
          { localDeploymentId: app.id, request, signal: controller.signal }
        )
        if (stop && !controller.signal.aborted) stops.set(app.id, stop)
      } catch (error) {
        failures.push(error)
        if (!controller.signal.aborted) log.warn(`Could not gracefully stop app ${app.id} before ${request}:`, error)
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
