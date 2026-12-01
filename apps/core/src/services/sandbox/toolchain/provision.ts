import type { SandboxToolchainStatus } from '@ficus/shared'
import { KeyedSerialQueue } from '../../../lib/infra/inflight'
import { createLogger } from '../../../lib/infra/logger'
import type { ISandboxManager, SandboxOptions } from '../types'
import { ManagedToolchainLockPin } from '../../../entities/ManagedToolchainLockPin'
import { fingerprintToolchain, isEmptyToolchain, normalizeToolchain, renderManagedDevbox } from './config'
import { TOOLCHAIN_STDENV_LOCK_KEY } from './lock-pin'
import { buildVerifiedPin, checkStoredPin } from './lock-verify'
import { DevboxLockCache } from '../../../entities/DevboxLockCache'
import type { SandboxPressure } from '@ficus/shared'
import {
  describePressure,
  OVERLOAD_BACKOFF_LOG_TAG,
  OverloadBackoff,
  type OverloadBackoffPolicy,
} from '../overload-backoff'
import {
  clearCurrentToolchainState,
  markActivationRequired,
  markDesired,
  markFailed,
  markReady,
  markStage,
  readToolchainReconcileSnapshot,
  overloadSuffix,
  withProvisionLease,
  type ToolchainErrorCode,
  type ToolchainReconcileSnapshot,
} from './state'

const log = createLogger('toolchain')

const SAFE_MESSAGES: Record<ToolchainErrorCode, string> = {
  devbox_unavailable: 'Devbox is unavailable in this sandbox',
  install_failed: 'Package installation failed',
  setup_failed: 'Toolchain setup failed',
  activation_failed: 'Toolchain activation failed',
  readiness_failed: 'Toolchain readiness check failed',
  timeout: 'Toolchain provisioning timed out; the sandbox may be overloaded',
  unknown: 'Toolchain provisioning failed',
}

/** A lock a fresh resolution produced, and whether a pinned install was tried and failed first. */
export interface ResolvedToolchainLock {
  lock: string
  unrealizable: boolean
}

export class ToolchainAdapterError extends Error {
  /** The readiness check that failed, for readiness failures and timeouts. */
  readinessCheckId?: string
  /** The box's pressure when a readiness check failed; undefined when it could not be read. */
  pressure?: SandboxPressure
  /**
   * The lock a fresh resolution produced, when install and setup finished but
   * a later step failed. A retry after an overload deferral never reinstalls,
   * so the provisioner records this lock itself once that retry succeeds.
   */
  resolvedLock?: ResolvedToolchainLock

  constructor(
    readonly code: ToolchainErrorCode,
    readonly exitCode?: number,
    cause?: unknown
  ) {
    super(SAFE_MESSAGES[code], cause === undefined ? undefined : { cause })
  }
}

export class ToolchainProvisioningError extends Error {
  constructor(readonly code: ToolchainErrorCode) {
    super(SAFE_MESSAGES[code])
  }
}

interface StateKey {
  sandboxId: string
  squadId: string
  desiredFingerprint: string
}

export interface ToolchainProvisionDeps {
  readSnapshot(squadId: string, sandboxId: string): Promise<ToolchainReconcileSnapshot>
  markDesired(input: StateKey): Promise<void>
  markActivationRequired(input: StateKey): Promise<void>
  markStage(input: StateKey & { status: 'installing' | 'running_setup' }): Promise<void>
  markReady(input: StateKey): Promise<void>
  markFailed(
    input: StateKey & { errorCode: ToolchainErrorCode; exitCode?: number; overloadDeferrals?: number }
  ): Promise<void>
  clearState(sandboxId: string, squadId: string): Promise<void>
  withLease<T>(sandboxId: string, reconcile: () => Promise<T>): Promise<T>
  /** The squad's pinned devbox.lock for a fingerprint (see lock-pin.ts). */
  readLockPin(squadId: string, fingerprint: string): Promise<string | null>
  /** First write wins; `replacing` swaps only a pin still equal to that value. */
  storeLockPin(squadId: string, fingerprint: string, lockContent: string, replacing?: string): Promise<void>
  /**
   * Turn a lock captured on a box into the pin Core stores, verified against
   * upstream nixpkgs and the official binary cache (see lock-verify.ts).
   */
  verifyLock(captured: string, packages: readonly string[]): ReturnType<typeof buildVerifiedPin>
  /**
   * Tell the squad that its declared toolchain failed to install. Called on
   * every failure; the implementation sends at most one notice per squad and
   * toolchain fingerprint. Optional so test doubles can leave it out.
   */
  notifyFailure?(input: StateKey & { errorCode: ToolchainErrorCode; overloadDeferrals?: number }): Promise<void>
}

/**
 * The stdenv `resolved` value from Core's comfort-set lock cache (squad set,
 * then agent set): the nixpkgs every box's comfort shell already uses.
 */
async function readTrustedStdenv(): Promise<string | undefined> {
  // Loaded lazily: devbox-seed pulls in the VM box manager, which the Docker
  // and Kubernetes runtimes that import this module never need.
  const { computeDevboxSeedHash } = await import('../../machines/devbox-seed')
  for (const role of ['squad', 'agent'] as const) {
    const lock = await DevboxLockCache.get(computeDevboxSeedHash(role))
    if (!lock) continue
    try {
      const resolved = (JSON.parse(lock) as { packages?: Record<string, { resolved?: unknown }> }).packages?.[
        TOOLCHAIN_STDENV_LOCK_KEY
      ]?.resolved
      if (typeof resolved === 'string') return resolved
    } catch {
      // An unreadable seed lock just means no trusted stdenv.
    }
  }
  return undefined
}

async function verifyLockWithTrustedStdenv(captured: string, packages: readonly string[]) {
  let stdenv: string | undefined
  try {
    stdenv = await readTrustedStdenv()
  } catch (error) {
    log.warn('Reading the comfort-set stdenv failed; pinning without a stdenv entry', error)
  }
  return buildVerifiedPin(captured, packages, stdenv)
}

const defaultDeps: ToolchainProvisionDeps = {
  readSnapshot: readToolchainReconcileSnapshot,
  markDesired,
  markActivationRequired,
  markStage,
  markReady,
  markFailed,
  clearState: clearCurrentToolchainState,
  withLease: withProvisionLease,
  readLockPin: ManagedToolchainLockPin.get,
  storeLockPin: ManagedToolchainLockPin.store,
  verifyLock: verifyLockWithTrustedStdenv,
  notifyFailure: async (input) => {
    const { notifyToolchainFailure } = await import('./failure-notice')
    await notifyToolchainFailure(input)
  },
}

/**
 * Load the squad's pin for this fingerprint. Never fails the reconcile: an
 * unreadable or invalid pin is treated as missing, and `stale` names an
 * invalid stored value so a fresh resolution may replace it.
 */
async function loadLockPin(
  squadId: string,
  fingerprint: string,
  packages: readonly string[],
  deps: ToolchainProvisionDeps
): Promise<{ pinned?: string; stale?: string }> {
  let stored: string | null
  try {
    stored = await deps.readLockPin(squadId, fingerprint)
  } catch (error) {
    log.warn(`Reading the toolchain lock pin failed for squad ${squadId}; resolving afresh`, error)
    return {}
  }
  if (stored === null) return {}
  const check = checkStoredPin(stored, packages)
  if (check.ok) return { pinned: stored }
  log.warn(`Ignoring invalid toolchain lock pin for squad ${squadId} (${check.reason})`)
  return { stale: stored }
}

/** Whether the box still serves a previously activated toolchain; unknown counts as no. */
async function servesPreviousToolchain(manager: ISandboxManager, sandboxId: string): Promise<boolean> {
  if (!manager.isManagedToolchainActive) return false
  try {
    return (await manager.isManagedToolchainActive(sandboxId)) === true
  } catch (error) {
    log.warn(`Could not tell whether ${sandboxId} still serves its previous toolchain; waiting for the install`, error)
    return false
  }
}

function isClean(snapshot: ToolchainReconcileSnapshot): boolean {
  return isEmptyToolchain(snapshot.config) && !snapshot.provision && !snapshot.activation
}

async function reconcileLocked(
  manager: ISandboxManager,
  sandboxId: string,
  opts: SandboxOptions,
  squadId: string,
  snapshot: ToolchainReconcileSnapshot,
  deps: ToolchainProvisionDeps,
  overload: ReadinessOverload
): Promise<void> {
  if (isClean(snapshot)) return
  const normalized = snapshot.config ? normalizeToolchain(snapshot.config) : undefined
  const configured = normalized && !isEmptyToolchain(normalized)
  const fingerprint = configured ? fingerprintToolchain(normalized) : undefined
  const stateKey = { sandboxId, squadId, desiredFingerprint: fingerprint ?? '' }

  // A retry continues the deferral episode only for the toolchain it
  // deferred. A declaration that changed during the wait is a new install:
  // it gets a fresh budget and the normal readiness timeout.
  const resuming = fingerprint !== undefined && overload.deferred?.fingerprint === fingerprint
  if (!resuming) overload.backoff.reset(sandboxId)
  // Only a reconcile writes this row, under this lease, and every reconcile
  // that reaches a result marks it ready or failed. A row for this toolchain
  // in any other status was left by a reconcile that ended without a result:
  // a readiness check deferred for overload (possibly by another Core
  // process, which is now waiting outside the lease) or a reconcile cut short.
  // Resume it instead of reinstalling on what may be an overloaded box; the
  // runtime still installs when install and setup did not finish.
  const unfinished =
    fingerprint !== undefined &&
    snapshot.provision?.desiredFingerprint === fingerprint &&
    snapshot.provision.status !== 'ready' &&
    snapshot.provision.status !== 'failed'

  if (!manager.reconcileToolchain) {
    if (!configured) return
    await deps.markDesired(stateKey)
    await deps.markFailed({ ...stateKey, errorCode: 'devbox_unavailable' })
    throw new ToolchainProvisioningError('devbox_unavailable')
  }

  if (configured) {
    await deps.markDesired(stateKey)
    await deps.markActivationRequired(stateKey)
  }

  const packages = normalized?.packages ?? []
  // Loaded only when the runtime is about to install, never for an unchanged box.
  let pin: { pinned?: string; stale?: string } = {}
  const loadPinnedLock = async () => {
    if (!fingerprint) return undefined
    pin = await loadLockPin(squadId, fingerprint, packages, deps)
    return pin.pinned
  }
  let recordedResolvedLock = false
  const recordResolvedLock = async (lockContent: string, outcome: { unrealizable: boolean }) => {
    recordedResolvedLock = true
    if (!fingerprint) return
    // A box can make any install fail, so a failed pinned install never moves
    // a verified pin: that box resolved afresh and the pin stays. An operator
    // refreshes a pin that is genuinely unrealizable by deleting its row.
    if (outcome.unrealizable) {
      log.warn(`Pinned toolchain lock for squad ${squadId} did not install in ${sandboxId}; keeping the pin`)
      return
    }
    const verified = await deps.verifyLock(lockContent, packages)
    if (!verified.ok) {
      log.warn(`Not pinning the toolchain lock from ${sandboxId} (${verified.reason})`)
      return
    }
    // First write wins; only a stored value that failed the reuse check may be replaced.
    await deps.storeLockPin(squadId, fingerprint, verified.lock, pin.stale)
  }

  try {
    await manager.reconcileToolchain(sandboxId, opts, {
      config: configured ? normalized : undefined,
      fingerprint,
      devboxJson: configured ? renderManagedDevbox(normalized) : undefined,
      initHooks: normalized?.initHooks,
      readiness: normalized?.readiness,
      reportStage: (status: Extract<SandboxToolchainStatus, 'installing' | 'running_setup'>) =>
        deps.markStage({ ...stateKey, status }),
      loadPinnedLock,
      recordResolvedLock,
      ...(resuming || unfinished ? { resumeAfterOverloadDeferral: true } : {}),
      // A rerun after this process's own deferral may not run past the episode window.
      ...(resuming
        ? { readinessTimeoutSeconds: Math.max(1, Math.floor(overload.backoff.remainingWindowMs(sandboxId) / 1000)) }
        : {}),
    })
    const pendingLock = resuming ? overload.deferred?.resolvedLock : undefined
    if (pendingLock && !recordedResolvedLock) {
      // The install that resolved this lock was deferred at readiness, and the
      // retry skipped the install, so the runtime had nothing to record.
      // Best-effort, like the runtime's own call; a valid pin stored since wins.
      try {
        if ((await loadPinnedLock()) === undefined) await recordResolvedLock(pendingLock.lock, pendingLock)
      } catch (error) {
        log.warn(`Recording the resolved toolchain lock failed for ${sandboxId}`, error)
      }
    }
    if (configured) await deps.markReady(stateKey)
    else await deps.clearState(sandboxId, squadId)
  } catch (error) {
    const classified =
      error instanceof ToolchainAdapterError ? error : new ToolchainAdapterError('unknown', undefined, error)
    const readiness = classified.code === 'readiness_failed' || classified.code === 'timeout'
    let overloadDeferrals = overload.backoff.deferrals(sandboxId)
    if (configured && readiness && classified.readinessCheckId !== undefined) {
      const decision = overload.backoff.decide(sandboxId, classified.pressure)
      if (decision.defer) {
        // Not a recorded failure: the provision row keeps its current status,
        // and the caller waits outside the provisioning lease before retrying.
        log.warn(
          `${OVERLOAD_BACKOFF_LOG_TAG} Deferring toolchain readiness failure (${classified.code}) of check ` +
            `${classified.readinessCheckId} in ${sandboxId} because the box is overloaded ` +
            `(${describePressure(classified.pressure)}); deferral ${decision.deferral} of ${decision.maxDeferrals}, ` +
            `retrying in ${Math.round(decision.delayMs / 1000)}s. This is not a recorded toolchain failure.`
        )
        throw new ToolchainReadinessDeferredError(decision.delayMs, {
          fingerprint: stateKey.desiredFingerprint,
          resolvedLock: classified.resolvedLock ?? (resuming ? overload.deferred?.resolvedLock : undefined),
        })
      }
      if (decision.reason === 'budget_exhausted') overloadDeferrals = decision.deferrals
    }
    const afterBackoff = overloadSuffix(overloadDeferrals)
    // The recorded state keeps only a safe code; the cause is what an operator
    // needs to tell an overloaded box from a broken toolchain.
    log.warn(
      `${afterBackoff ? `${OVERLOAD_BACKOFF_LOG_TAG} ` : ''}Toolchain provisioning failed for ${sandboxId} ` +
        `(${classified.code})${afterBackoff}${readiness ? ` (${describePressure(classified.pressure)})` : ''}`,
      classified.cause ?? error
    )
    const recorded = { ...stateKey, errorCode: classified.code, ...(overloadDeferrals ? { overloadDeferrals } : {}) }
    await deps.markFailed({ ...recorded, exitCode: classified.exitCode })
    if (configured) {
      // An install that fails in the background no longer fails anyone's turn,
      // so someone has to be told. Never let the notice mask the failure.
      await deps
        .notifyFailure?.(recorded)
        .catch((notifyError: unknown) => log.warn(`Toolchain failure notice for ${sandboxId} failed`, notifyError))
    }
    throw new ToolchainProvisioningError(classified.code)
  }
}

/**
 * While the box reports overload, a failed or timed-out readiness check is
 * not recorded as a failure at once. The reconcile ends without a recorded
 * failure, the provisioner waits 15s, 30s and then 60s OUTSIDE its
 * provisioning lease (which holds one of the process's few dedicated database
 * connections), and then reconciles again. A retry reruns readiness and
 * activation only, never the install or setup. The budget covers all checks
 * of one sandbox together: at most three deferrals inside a three-minute
 * window from the first one. A deferral whose retry would start after the
 * window is refused, and a retry's readiness timeout is cut to what is left of
 * the window. Once the budget is spent the failure is recorded with the
 * number of deferrals that preceded it, so a broken toolchain still surfaces.
 */
export const TOOLCHAIN_READINESS_OVERLOAD_BACKOFF_POLICY: OverloadBackoffPolicy = {
  maxDeferrals: 3,
  maxDeferralWindowMs: 3 * 60_000,
  baseDelayMs: 15_000,
  maxDelayMs: 60_000,
}

interface ReadinessOverload {
  backoff: OverloadBackoff
  /** The deferral this reconcile retries; undefined for a first attempt. */
  deferred?: DeferredReadiness
}

/** What a retry after a readiness deferral needs to know about the attempt it resumes. */
interface DeferredReadiness {
  /** The toolchain whose readiness was deferred. */
  fingerprint: string
  /** A fresh resolution's lock that the deferred attempt could not record yet. */
  resolvedLock?: ResolvedToolchainLock
}

/** A readiness failure deferred for overload; the caller retries after `delayMs`, outside the lease. */
export class ToolchainReadinessDeferredError extends Error {
  constructor(
    readonly delayMs: number,
    readonly deferred: DeferredReadiness
  ) {
    super('Toolchain readiness deferred while the sandbox is overloaded')
  }
}

export interface ToolchainProvisionerOptions {
  readinessBackoffPolicy?: OverloadBackoffPolicy
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export type ToolchainProvisioner = (
  manager: ISandboxManager,
  sandboxId: string,
  opts: SandboxOptions,
  squadId: string,
  deps?: ToolchainProvisionDeps
) => Promise<void>

/**
 * How a sandbox ensure left the managed toolchain:
 * - `settled`: the toolchain is reconciled (or nothing is declared).
 * - `installing`: a new toolchain is still installing in the background while
 *   the box keeps serving commands with its previously activated one.
 * - `failed`: reconciliation failed, but the box still serves its previously
 *   activated toolchain; the failure is recorded in the toolchain status.
 *
 * A box with no activated toolchain to fall back to never gets `installing` or
 * `failed`: its ensure waits for the install, and a failure throws.
 */
export type ToolchainSettleOutcome = 'settled' | 'installing' | 'failed'

export interface ToolchainSettleOptions {
  deps?: ToolchainProvisionDeps
  /** Upper bound on waiting for a reconcile that has not (yet) reported install work. */
  waitMs?: number
}

export interface ToolchainProvisionerHandle extends ToolchainProvisioner {
  /**
   * Start (or join) a reconcile, and wait for it only when the sandbox has
   * nothing to fall back to.
   *
   * The caller always waits while the reconcile is cheap: the already-applied
   * path (readiness checks and activating the cached environment), bounded by
   * `waitMs`. When the reconcile reports install work, another reconcile of
   * this sandbox is already installing, the wait budget runs out (for example
   * while another Core process holds the provisioning lease) or the reconcile
   * fails, the box is asked whether it still serves a previously activated
   * toolchain. If it does, this returns `installing` (or `failed`) and the
   * reconcile finishes in the background. If it does not (a new, recreated or
   * reset box, or a squad's first declaration), the caller waits for the
   * install as before and a failure throws {@link ToolchainProvisioningError}.
   */
  settle(
    manager: ISandboxManager,
    sandboxId: string,
    opts: SandboxOptions,
    squadId: string,
    options?: ToolchainSettleOptions
  ): Promise<ToolchainSettleOutcome>
  /** Whether a reconcile in this process is installing packages or running setup for the sandbox. */
  isInstalling(sandboxId: string): boolean
}

/** Default bound on how long a sandbox ensure waits for the managed toolchain before continuing. */
export const TOOLCHAIN_SETTLE_WAIT_MS = 30_000

const INSTALLING_STATUSES = new Set<SandboxToolchainStatus>(['installing', 'running_setup'])

export function createToolchainProvisioner(options: ToolchainProvisionerOptions = {}): ToolchainProvisionerHandle {
  // Readiness overload episodes by sandbox; they outlive one reconcile so a
  // retry after a deferral continues the same bounded budget.
  const readinessBackoff = new OverloadBackoff(
    options.readinessBackoffPolicy ?? TOOLCHAIN_READINESS_OVERLOAD_BACKOFF_POLICY,
    options.now
  )
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms))
  const queues = new KeyedSerialQueue()
  // At most one queued, not-yet-started reconcile per sandbox. Every queued
  // reconcile reads the latest declaration when it starts, so later callers
  // can share it instead of piling up one reconcile per ensure behind a long
  // install.
  const queued = new Map<string, Promise<void>>()
  const installing = new Set<string>()
  const installListeners = new Map<string, Set<() => void>>()

  const noteInstalling = (sandboxId: string) => {
    installing.add(sandboxId)
    const listeners = installListeners.get(sandboxId)
    if (listeners) for (const listener of [...listeners]) listener()
  }

  const provision: ToolchainProvisioner = (manager, sandboxId, opts, squadId, deps = defaultDeps) => {
    const waiting = queued.get(sandboxId)
    if (waiting) return waiting
    const observed: ToolchainProvisionDeps = {
      ...deps,
      markStage: async (input) => {
        // Record first, so a caller released by this signal already sees the
        // install in the toolchain status.
        try {
          await deps.markStage(input)
        } finally {
          noteInstalling(sandboxId)
        }
      },
    }
    const run: Promise<void> = queues.run(sandboxId, async () => {
      if (queued.get(sandboxId) === run) queued.delete(sandboxId)
      try {
        const preflight = await deps.readSnapshot(squadId, sandboxId)
        if (isClean(preflight)) return
        // Another process may already be installing under the lease; callers
        // that only want to settle should not wait for it.
        if (preflight.provision && INSTALLING_STATUSES.has(preflight.provision.status)) noteInstalling(sandboxId)
        let deferred: DeferredReadiness | undefined
        try {
          for (;;) {
            try {
              await deps.withLease(sandboxId, async () => {
                const locked = await deps.readSnapshot(squadId, sandboxId)
                await reconcileLocked(manager, sandboxId, opts, squadId, locked, observed, {
                  backoff: readinessBackoff,
                  deferred,
                })
              })
              return
            } catch (error) {
              if (!(error instanceof ToolchainReadinessDeferredError)) throw error
              deferred = error.deferred
              // Wait with the lease (and its dedicated database connection) released.
              await sleep(error.delayMs)
            }
          }
        } finally {
          // The episode belongs to this run. However the run ends (a result,
          // the toolchain removed during the wait, a failed snapshot read or
          // lease), the next run starts with a full budget and never records
          // deferrals it did not take.
          readinessBackoff.reset(sandboxId)
        }
      } finally {
        installing.delete(sandboxId)
      }
    })
    queued.set(sandboxId, run)
    return run
  }

  /** Resolves `installing` once this sandbox reports install work or the budget runs out. */
  const releaseSignal = (sandboxId: string, waitMs: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let listener: (() => void) | undefined
    const signalled = new Promise<'installing'>((resolve) => {
      listener = () => resolve('installing')
      let listeners = installListeners.get(sandboxId)
      if (!listeners) installListeners.set(sandboxId, (listeners = new Set()))
      listeners.add(listener)
      timer = setTimeout(listener, waitMs)
    })
    const dispose = () => {
      clearTimeout(timer)
      const listeners = installListeners.get(sandboxId)
      if (listener) listeners?.delete(listener)
      if (listeners?.size === 0) installListeners.delete(sandboxId)
    }
    return { signalled, dispose }
  }

  const settle: ToolchainProvisionerHandle['settle'] = async (manager, sandboxId, opts, squadId, options = {}) => {
    let failure: unknown
    const outcome = provision(manager, sandboxId, opts, squadId, options.deps).then(
      () => 'settled' as const,
      (error: unknown) => {
        failure = error
        return 'failed' as const
      }
    )
    let released: ToolchainSettleOutcome
    if (installing.has(sandboxId)) released = 'installing'
    else {
      const signal = releaseSignal(sandboxId, options.waitMs ?? TOOLCHAIN_SETTLE_WAIT_MS)
      try {
        released = await Promise.race([outcome, signal.signalled])
      } finally {
        signal.dispose()
      }
    }
    if (released === 'settled') return 'settled'

    if (await servesPreviousToolchain(manager, sandboxId)) {
      if (released === 'failed') {
        log.warn(`Managed toolchain for ${sandboxId} failed; the box keeps its previous toolchain`, failure)
        return 'failed'
      }
      void outcome.then((final) => {
        if (final === 'failed')
          log.warn(
            `Background toolchain install for ${sandboxId} failed; the box keeps its previous toolchain`,
            failure
          )
      })
      return 'installing'
    }

    // Nothing to fall back to: commands would run without the squad's
    // declared packages, so wait for the install and fail like before.
    if ((await outcome) === 'failed') {
      throw failure instanceof ToolchainProvisioningError ? failure : new ToolchainProvisioningError('unknown')
    }
    return 'settled'
  }

  return Object.assign(provision, { settle, isInstalling: (sandboxId: string) => installing.has(sandboxId) })
}

export const ensureSandboxToolchain: ToolchainProvisionerHandle = createToolchainProvisioner()
