/** Startup only: never replay a model turn or an operation after settlement. */
export const STARTUP_RETRY_DELAYS_MS = [5_000, 15_000, 45_000] as const

/**
 * A box's machine that isn't ready yet — re-bootstrapping after a deploy, still registering, or
 * briefly unreachable — clears in seconds to minutes, so it gets a longer schedule (~8.5 min)
 * than a dropped database connection.
 */
export const MACHINE_STARTUP_RETRY_DELAYS_MS = [10_000, 20_000, 30_000, 60_000, 120_000, 240_000] as const

/**
 * A box's socket port held by something else (BoxPortBusyError: an outgoing
 * connection in TIME_WAIT, or a squatter). TIME_WAIT clears within a minute, so
 * the first retries come quickly. A squatter never leaves, so the schedule stays
 * short (~5 min) and then the run fails with the full systemd reason.
 */
export const BOX_PORT_BUSY_RETRY_DELAYS_MS = [10_000, 20_000, 40_000, 80_000, 160_000] as const

/**
 * A machine host under memory pressure (BoxHostMemoryPressureError). The host's
 * memory floors, swap and systemd-oomd need tens of seconds to relieve it, and
 * a human may need to act, so the schedule is longer (~15 minutes) than for a
 * busy port.
 */
export const BOX_HOST_MEMORY_PRESSURE_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000, 480_000] as const

/** Align the three stop-proof retries with physical-generation cooldowns so
 * each retry can make a new authoritative verification attempt. */
export const STOP_VERIFICATION_STARTUP_RETRY_DELAYS_MS = [30_000, 60_000, 120_000] as const

/**
 * An SSH command to the sandbox's machine host timed out while the sandbox was
 * being set up (SshTimeoutError). Seen on loaded or nearly full shared hosts;
 * the same startup succeeds moments later. Each attempt can itself spend up to
 * the 30-second SSH bound, so three retries keep the whole episode to a few
 * minutes. The delays match the provisioner's own backoff (30 seconds,
 * doubling), and {@link sshTimeoutRetryDelayMs} waits out any longer backoff
 * the failed attempt recorded, so a retry never lands inside it.
 */
export const SANDBOX_SSH_TIMEOUT_RETRY_CODE = 'sandbox_ssh_timeout'
export const SANDBOX_SSH_TIMEOUT_RETRY_DELAYS_MS = [30_000, 60_000, 120_000] as const

/** The startup retry code for a busy box port. */
export const BOX_PORT_BUSY_RETRY_CODE = 'box_port_busy'
/** Host lock contention shares the existing bounded provisioning retry budget. */
export const BOX_LOCK_TIMEOUT_RETRY_CODE = 'box_lock_timeout'
/** The startup retry code for a machine host under memory pressure. */
export const BOX_HOST_MEMORY_PRESSURE_RETRY_CODE = 'box_host_memory_pressure'

/**
 * A shared VM provisioning failure replayed while the provisioner's own backoff
 * is still active (VmProvisionFailedError with a future retryAt). No new
 * physical attempt ran, so this is a wait, not a new failure: the execution is
 * requeued until the retry-after time instead of failing and spending the
 * unexplained-failure recovery budget. The genuine attempt that runs after the
 * window still fails (and counts) normally.
 */
export const SANDBOX_PROVISION_BACKOFF_RETRY_CODE = 'sandbox_provision_backoff'
/** At most this many backoff waits per execution; the provisioner backoff
 * doubles from 30 seconds, so three waits cover several genuine attempts. */
export const SANDBOX_PROVISION_BACKOFF_RETRY_SLOTS = [30_000, 60_000, 120_000] as const
/** Land just after retryAt so the requeued startup is not refused again by clock skew. */
const PROVISION_BACKOFF_SLACK_MS = 1_000
/** The provisioner caps its backoff at 15 minutes; never wait longer than that. */
const PROVISION_BACKOFF_MAX_WAIT_MS = 15 * 60_000 + PROVISION_BACKOFF_SLACK_MS

/** Machine statuses that come back to `ready` by themselves; anything else fails at once. */
const TRANSIENT_MACHINE_STATUSES = ['registered', 'bootstrapping', 'unreachable', 'capacity'] as const
const TRANSIENT_MACHINE_STATUS_SET = new Set<string>(TRANSIENT_MACHINE_STATUSES)
const MACHINE_READINESS_ERRORS = new Set(['MachineUnavailableError', 'MachineNotReadyError'])

/** The retry schedule for a startup retry code (see {@link startupRetryCode}). */
export function startupRetryDelays(code: string): readonly number[] {
  if (code === 'box_stop_unverified') return STOP_VERIFICATION_STARTUP_RETRY_DELAYS_MS
  if (code === BOX_PORT_BUSY_RETRY_CODE || code === BOX_LOCK_TIMEOUT_RETRY_CODE) return BOX_PORT_BUSY_RETRY_DELAYS_MS
  if (code === BOX_HOST_MEMORY_PRESSURE_RETRY_CODE) return BOX_HOST_MEMORY_PRESSURE_RETRY_DELAYS_MS
  if (code === SANDBOX_PROVISION_BACKOFF_RETRY_CODE) return SANDBOX_PROVISION_BACKOFF_RETRY_SLOTS
  if (code === SANDBOX_SSH_TIMEOUT_RETRY_CODE) return SANDBOX_SSH_TIMEOUT_RETRY_DELAYS_MS
  return code.startsWith('machine_') ? MACHINE_STARTUP_RETRY_DELAYS_MS : STARTUP_RETRY_DELAYS_MS
}

// Preserve the original error type, cause, and admission identity. The runner
// marks only its setup catch; run() also awaits a model turn and can reject later.
const startupFailures = new WeakSet<Error>()
export function markExecutionStartupFailure<T>(error: T): T {
  if (error instanceof Error) startupFailures.add(error)
  return error
}
export function isExecutionStartupFailure(error: unknown): boolean {
  return error instanceof Error && startupFailures.has(error)
}

/** Database connection failures retried at startup (Postgres SQLSTATE or driver codes). */
export const DATABASE_CONNECTION_RETRY_CODES = [
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
] as const
const DATABASE_CONNECTION_ERRORS = new Set<string>(DATABASE_CONNECTION_RETRY_CODES)

/** Every code {@link startupRetryCode} can return: the startup retry allowlist. */
export const STARTUP_RETRY_CODES = [
  ...DATABASE_CONNECTION_RETRY_CODES,
  ...TRANSIENT_MACHINE_STATUSES.map((status) => `machine_${status}` as const),
  'box_bash_busy',
  'sandbox_readiness_pending',
  'box_stop_unverified',
  BOX_PORT_BUSY_RETRY_CODE,
  BOX_LOCK_TIMEOUT_RETRY_CODE,
  BOX_HOST_MEMORY_PRESSURE_RETRY_CODE,
  SANDBOX_PROVISION_BACKOFF_RETRY_CODE,
  SANDBOX_SSH_TIMEOUT_RETRY_CODE,
] as const
export type StartupRetryCode = (typeof STARTUP_RETRY_CODES)[number]

/**
 * What execution recovery does once a startup retry code has used up its own
 * schedule. Either way the failure is counted, so a stream never sits admitted
 * and idle after an exhausted startup retry:
 *
 * - `recovery-retry`: the condition clears by itself often enough that one
 *   more bounded attempt is worth it. Recovery wakes the agent with the
 *   retained startup request (each wake gets this code's schedule again) and
 *   opens a visible recovery hold once its attempt budget is spent.
 * - `recovery-hold`: having outlasted its schedule, the condition is not
 *   expected to clear without someone acting, so recovery opens the visible
 *   hold at once instead of spending more of the budget on it.
 */
export type StartupRetryExhaustion = 'recovery-retry' | 'recovery-hold'

/**
 * The per-code decision. A Record, so adding a code to the allowlist without
 * deciding its exhaustion fails to typecheck.
 */
const STARTUP_RETRY_EXHAUSTION: Record<StartupRetryCode, StartupRetryExhaustion> = {
  // A database that dropped connections for about a minute usually comes back.
  ...(Object.fromEntries(DATABASE_CONNECTION_RETRY_CODES.map((code) => [code, 'recovery-retry'])) as Record<
    (typeof DATABASE_CONNECTION_RETRY_CODES)[number],
    StartupRetryExhaustion
  >),
  // A machine re-bootstrapping or briefly unreachable for ~8.5 minutes can
  // still come back (a slow deploy, a reboot).
  machine_registered: 'recovery-retry',
  machine_bootstrapping: 'recovery-retry',
  machine_unreachable: 'recovery-retry',
  // Thirty minutes without host capacity: the failure already says to check
  // host capacity and active startup owners, and another wake would only start
  // a new 30-minute wait. A refusal whose capacity could not be determined at
  // all (reason 'unknown', including a capacity read that threw) never waited,
  // so startupRetryExhaustion gives it a bounded recovery retry instead.
  machine_capacity: 'recovery-hold',
  box_bash_busy: 'recovery-retry',
  sandbox_readiness_pending: 'recovery-retry',
  box_stop_unverified: 'recovery-retry',
  // TIME_WAIT clears within a minute; a port still busy after ~5 minutes is
  // held by a squatter, which never leaves by itself.
  [BOX_PORT_BUSY_RETRY_CODE]: 'recovery-hold',
  // Lock holders finish, and host memory pressure eases as other work ends.
  [BOX_LOCK_TIMEOUT_RETRY_CODE]: 'recovery-retry',
  [BOX_HOST_MEMORY_PRESSURE_RETRY_CODE]: 'recovery-retry',
  [SANDBOX_PROVISION_BACKOFF_RETRY_CODE]: 'recovery-retry',
  [SANDBOX_SSH_TIMEOUT_RETRY_CODE]: 'recovery-retry',
}

/**
 * What recovery does when this startup retry code's schedule is spent. The
 * error refines the per-code table where one code covers two situations: a
 * host capacity refusal with reason 'unknown' is declined by
 * retryStartupFailure at once, without the 30-minute capacity wait, so like a
 * dropped database connection it gets a bounded recovery retry, and a visible
 * hold only once the recovery attempt budget is spent.
 */
export function startupRetryExhaustion(code: StartupRetryCode, error?: unknown): StartupRetryExhaustion {
  if (code === 'machine_capacity' && capacityRefusalDetails(error).reason === 'unknown') return 'recovery-retry'
  return STARTUP_RETRY_EXHAUSTION[code]
}

/**
 * Why a startup failure is worth retrying, or null. Drizzle and admission effects can wrap the
 * original error, so the cause chain is walked. A machine that isn't ready yet yields
 * `machine_<status>`; port and host-lock contention yield `box_port_busy` and
 * `box_lock_timeout`, and host memory pressure `box_host_memory_pressure`
 * (matched by name to avoid importing the machine modules here).
 * Any other box provisioning failure is not retried.
 */
export function startupRetryCode(error: unknown): StartupRetryCode | null {
  const seen = new Set<object>()
  let setupFallback: StartupRetryCode | null = null
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error)
    if (error.name === 'VmPostProvisionSetupError') setupFallback = 'sandbox_readiness_pending'
    // A more specific allowlisted cause (busy port, machine readiness, ...)
    // keeps its own schedule; only an otherwise unretryable replay waits out
    // the provisioner's backoff.
    if (!setupFallback && provisionBackoffRetryAt(error) !== null) setupFallback = SANDBOX_PROVISION_BACKOFF_RETRY_CODE
    const code = (error as Error & { code?: unknown }).code
    if (typeof code === 'string' && DATABASE_CONNECTION_ERRORS.has(code)) return code as StartupRetryCode
    // The SSH timeout itself, or its structured code replayed from a shared
    // provisioning attempt that another startup ran (provision-flight).
    if (error.name === 'SshTimeoutError' || code === SANDBOX_SSH_TIMEOUT_RETRY_CODE)
      return SANDBOX_SSH_TIMEOUT_RETRY_CODE
    const machineStatus = (error as Error & { machineStatus?: unknown }).machineStatus
    if (
      MACHINE_READINESS_ERRORS.has(error.name) &&
      typeof machineStatus === 'string' &&
      TRANSIENT_MACHINE_STATUS_SET.has(machineStatus)
    )
      return `machine_${machineStatus}` as StartupRetryCode
    // Older box servers encode this pre-spawn refusal in their terminal SSE
    // error instead of a structured code. Match only the exact server refusal
    // (and our setup wrapper), never generic exit 127 or arbitrary contention.
    if (
      error.name === 'BoxBashBusyError' ||
      /^(?:Command failed \(exit 127\): )?Failed to start bash invocation: bash invocation is already active$/.test(
        error.message
      )
    )
      return 'box_bash_busy'
    if (error.name === 'SandboxReadinessPendingError') return 'sandbox_readiness_pending'
    if (error.name === 'HostCapacityUnavailableError') return 'machine_capacity'
    if (error.name === 'BoxPortBusyError') return BOX_PORT_BUSY_RETRY_CODE
    if (error.name === 'BoxStopUnverifiedError') return 'box_stop_unverified'
    if (error.name === 'BoxLockTimeoutError') return BOX_LOCK_TIMEOUT_RETRY_CODE
    if (error.name === 'BoxHostMemoryPressureError') return BOX_HOST_MEMORY_PRESSURE_RETRY_CODE
    error = error.cause
  }
  return setupFallback
}

function provisionBackoffRetryAt(error: Error): Date | null {
  if (error.name !== 'VmProvisionFailedError') return null
  const retryAt = (error as Error & { retryAt?: unknown }).retryAt
  return retryAt instanceof Date && Number.isFinite(retryAt.getTime()) ? retryAt : null
}

/**
 * How long to wait before retrying a startup refused inside the provisioner's
 * backoff window: until its retryAt (plus a small slack), at least one second
 * and never longer than the provisioner's own 15-minute cap.
 */
export function provisionBackoffRetryDelayMs(error: unknown, now = Date.now()): number | undefined {
  const replay = findInCauseChain(error, 'VmProvisionFailedError')
  const retryAt = replay ? provisionBackoffRetryAt(replay) : null
  if (!retryAt) return undefined
  return Math.min(
    PROVISION_BACKOFF_MAX_WAIT_MS,
    Math.max(PROVISION_BACKOFF_SLACK_MS, retryAt.getTime() - now + PROVISION_BACKOFF_SLACK_MS)
  )
}

/**
 * The delay before retry `retryIndex` (zero-based) of an SSH-timeout startup:
 * the scheduled delay, or longer when the failed attempt recorded a provisioner
 * backoff that ends later. Undefined once the schedule is spent.
 */
export function sshTimeoutRetryDelayMs(error: unknown, retryIndex: number, now = Date.now()): number | undefined {
  const scheduled = SANDBOX_SSH_TIMEOUT_RETRY_DELAYS_MS[retryIndex]
  if (scheduled === undefined) return undefined
  return Math.max(scheduled, provisionBackoffRetryDelayMs(error, now) ?? 0)
}

/**
 * The scheduled delay, or longer while the box's setup is in the cooldown after a
 * repeated setup failure: a retry inside it would only replay that failure and
 * spend one of the few retries on it.
 */
export function setupCooldownRetryDelayMs(error: unknown, scheduled: number, now = Date.now()): number {
  const seen = new Set<object>()
  while (error instanceof Error && !seen.has(error)) {
    const retryAt = (error as Error & { setupRetryAt?: unknown }).setupRetryAt
    if (retryAt instanceof Date && retryAt.getTime() > now)
      return Math.max(
        scheduled,
        Math.min(PROVISION_BACKOFF_MAX_WAIT_MS, retryAt.getTime() - now + PROVISION_BACKOFF_SLACK_MS)
      )
    seen.add(error)
    error = error.cause
  }
  return scheduled
}

/** The first error in the cause chain with this name, if any. */
export function findInCauseChain(error: unknown, name: string): Error | null {
  const seen = new Set<object>()
  while (error instanceof Error && !seen.has(error)) {
    if (error.name === name) return error
    seen.add(error)
    error = error.cause
  }
  return null
}

/**
 * The stream notice for a startup failure that was queued for retry: why the
 * run is waiting and that it resumes by itself. A busy box port names the port
 * and its holder (BoxPortBusyError.summary).
 */
export function startupRetryNotice(error: unknown): string {
  const code = startupRetryCode(error)
  if (code === 'box_stop_unverified')
    return 'The sandbox is still verifying its previous stop; this will retry automatically.'
  if (code === 'box_bash_busy')
    return 'The sandbox is finishing another startup command; this will retry automatically.'
  if (code === 'sandbox_readiness_pending') return 'The sandbox is finishing setup; this will retry automatically.'
  if (code === SANDBOX_SSH_TIMEOUT_RETRY_CODE)
    return 'The sandbox machine did not answer in time while the sandbox was being set up; this will retry automatically.'
  if (code === SANDBOX_PROVISION_BACKOFF_RETRY_CODE)
    return 'The sandbox is waiting out the backoff after a failed provisioning attempt; this will retry automatically.'
  if (code === BOX_PORT_BUSY_RETRY_CODE) {
    const summary = (findInCauseChain(error, 'BoxPortBusyError') as (Error & { summary?: unknown }) | null)?.summary
    const reason = typeof summary === 'string' ? ` (${summary})` : ''
    return `The sandbox could not start because its port on the machine is busy${reason}; this will retry automatically.`
  }
  if (code === BOX_LOCK_TIMEOUT_RETRY_CODE) {
    return 'The sandbox provisioning lock is busy; this will retry automatically.'
  }
  if (code === BOX_HOST_MEMORY_PRESSURE_RETRY_CODE) {
    const summary = (findInCauseChain(error, 'BoxHostMemoryPressureError') as (Error & { summary?: unknown }) | null)
      ?.summary
    const reason = typeof summary === 'string' ? ` (${summary})` : ''
    return `The sandbox machine is under heavy memory pressure${reason}, so the sandbox could not be set up yet; this will retry automatically.`
  }
  if (code === 'machine_capacity') {
    return 'The sandbox is waiting for host capacity or another sandbox startup to finish; this will retry with bounded backoff for up to 30 minutes.'
  }
  if (code?.startsWith('machine_')) {
    return 'The sandbox machine is still starting up; this will start automatically once it is ready.'
  }
  return 'Execution startup hit a temporary database connection failure and has been queued for retry.'
}

/** Capacity waiting is separate from the startup-failure retry budget. The
 * first wait timestamp is persisted on the execution, not reset on pickup. */
export function capacityWaitDelay(startedAt: Date | null, now = Date.now()): number | undefined {
  const age = Math.max(0, now - (startedAt?.getTime() ?? now))
  const remaining = 30 * 60_000 - age
  if (remaining <= 0) return undefined
  return Math.min(remaining, age < 2 * 60_000 ? 5_000 : age < 10 * 60_000 ? 30_000 : 60_000)
}

/** Sanitize the only details permitted in durable shared failure records. */
export function capacityRefusalDetails(error: unknown): {
  machineId?: string
  reason?: 'busy' | 'unknown' | 'quota' | 'starting'
} {
  const cause = findInCauseChain(error, 'HostCapacityUnavailableError') as
    (Error & { result?: { machineId?: unknown; reason?: unknown } }) | null
  const details = cause?.result
  const machineId =
    typeof details?.machineId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(details.machineId)
      ? details.machineId
      : undefined
  const reason =
    details?.reason === 'busy' ||
    details?.reason === 'unknown' ||
    details?.reason === 'quota' ||
    details?.reason === 'starting'
      ? details.reason
      : undefined
  return { ...(machineId ? { machineId } : {}), ...(reason ? { reason } : {}) }
}

export function capacityWaitFailureNotice(error: unknown): string {
  const { machineId, reason } = capacityRefusalDetails(error)
  const summary =
    reason === 'unknown' ? 'Host CPU capacity could not be determined' : 'Host capacity wait exceeded 30 minutes'
  return (
    `${summary} (machine ${machineId ?? 'unknown'}, reason ${reason ?? 'unavailable'}). ` +
    'Check the host capacity and active startup owners before retrying.'
  )
}
