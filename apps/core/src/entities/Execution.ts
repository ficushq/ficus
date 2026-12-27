import {
  ProviderRequestValidationError,
  REQUEST_VALIDATION_REASON,
} from '../services/execution/provider-request-validation'
import type { RestartContext } from '@ficus/shared/restart-context'
import { and, asc, desc, eq, inArray, InferSelectModel, lte, sql, type SQL } from 'drizzle-orm'
import { db } from '../db'
import { databaseClockNow } from '../db/clock'
import {
  executions,
  agents,
  executionAdmissionReservations,
  sandboxProvisionRecoveries,
  workStreams,
  inbox,
} from '../db/schema'
import { Execution as ExecutionJson, ExecutionStatus, SessionUsage, AgentStatus, QuestionData } from '@ficus/shared'
import type { SandboxProvisionErrorCode } from '../services/sandbox/k8s/provision-errors'
import type { ProvisionFailureCode } from '../services/sandbox/k8s/provision-failure'
import type { AdmissionLease } from '../services/maintenance/admission-reservation'
import type { HardInterruption } from '../services/agent/interrupted-tool-calls'
import type { SetAsideSettlement } from '../services/work-streams/parked-crew'
import {
  admissionEffectPhaseFromError,
  admissionLeaseFromError,
  isExactAdmissionLeaseTerminal,
  settleExactAdmissionLease,
} from '../services/maintenance/admission-reservation'
import { eventEmitter } from '../lib/infra/event-emitter'
import { BaseEntity } from './base'
import { createLogger } from '../lib/infra/logger'
import { routeFailure } from '../services/execution/failure-routing'
import {
  CAPACITY_REFUSAL_FAILURE,
  SANDBOX_RECOVERY_EXHAUSTED_FAILURE,
  classifySetupFailure,
  type ExecutionFailure,
} from '../services/execution/failure-classification'
import { isActiveExecutionStatus } from '../services/execution/status'
import {
  BOX_PORT_BUSY_RETRY_CODE,
  BOX_LOCK_TIMEOUT_RETRY_CODE,
  BOX_HOST_MEMORY_PRESSURE_RETRY_CODE,
  SANDBOX_PROVISION_BACKOFF_RETRY_CODE,
  SANDBOX_SSH_TIMEOUT_RETRY_CODE,
  STARTUP_RETRY_DELAYS_MS,
  provisionBackoffRetryDelayMs,
  setupCooldownRetryDelayMs,
  sshTimeoutRetryDelayMs,
  findInCauseChain,
  startupRetryCode,
  startupRetryNotice,
  startupRetryDelays,
  startupRetryExhaustion,
  type StartupRetryExhaustion,
  isExecutionStartupFailure,
  capacityWaitDelay,
  capacityRefusalDetails,
  capacityWaitFailureNotice,
} from '../services/execution/startup-retry'
import { describeErrorCauseChain, describeSetupPhaseFailure } from '../services/execution/setup-failure-cause'
import { acquireAgentQueueLock, restoreQueueOwnedAdmission } from '../services/execution/agent-admission'
import { describeDatabaseError, describeFailure, isDeadlockError } from '../db/errors'
import { maintenanceStore } from '../services/maintenance/store'
import {
  computeProvisionRecoveryTiming,
  PROVISION_RECOVERY_DEADLINE_MS,
} from '../services/sandbox/k8s/provision-recovery-store'

const log = createLogger('execution')

/**
 * Attempts a non-start transition transaction gets when Postgres picks it as a
 * deadlock victim. A victim is rolled back in full, so running it again is the
 * same transition, still fenced by its own CAS predicates. Settlement kinds take
 * the agent queue lock to stay out of the known agent-row-first cycles; this covers
 * one that some other path still forms, and logs each retry so it stays visible.
 */
export const TRANSITION_DEADLOCK_ATTEMPTS = 3

// Forward declaration to avoid circular import at module load time
import type { Agent } from './Agent'

function safeRunnerTypeForTiming(agent: Agent): string {
  try {
    return agent.runnerType
  } catch {
    return agent.agentTypeId
  }
}

export type ExecutionRow = InferSelectModel<typeof executions>

export interface UpdateExecutionInput {
  status?: ExecutionStatus
  usage?: SessionUsage | null
  imageIds?: string[] | null
  endedAt?: Date
  error?: string | null
  failureClass?: ExecutionFailure['failureClass'] | null
  failureReason?: string | null
  maintenanceGeneration?: number | null
  maintenanceQueuedAt?: Date | null
}

/**
 * The terminal-transition form of {@link UpdateExecutionInput}: `endedAt` is written by the
 * database clock (a SQL expression), not by the caller. See {@link databaseClockNow}.
 */
type ExecutionTerminalUpdate = Omit<UpdateExecutionInput, 'endedAt'> & { endedAt?: Date | SQL }

export interface ListExecutionsFilters {
  agentId?: string
  status?: ExecutionStatus
}

/**
 * The agent-side disposition a transition carries. `questionData` is only
 * ever set alongside `status: 'waiting-input'` in practice (via
 * {@link routeFailure}), but the type doesn't enforce that pairing.
 */
export interface AgentDisposition {
  status: AgentStatus
  questionData?: QuestionData | null
}

/**
 * The outcomes `Execution.transitionTo` knows how to apply. Every public
 * transition method (start/complete/fail/stop/forceStop/supersede/requeue) is
 * a thin wrapper over one of these. See the maintained lifecycle overview:
 * docs/wiki/agents-and-executions.md#execution-transitions
 */
export interface SandboxProvisionRecoveryInput {
  scope: string
  sandboxKey: string
  circuitVersion?: number
  refusalId: string
  errorCode: SandboxProvisionErrorCode
  reasonCode?: ProvisionFailureCode
  workStreamId?: string | null
  retryAfterMs?: number
  now?: Date
  nextAttemptAt?: Date
  deadlineAt?: Date
}

export type TransitionOutcome =
  | { kind: 'started' }
  | { kind: 'waiting-sandbox'; recovery: SandboxProvisionRecoveryInput }
  | {
      kind: 'sandbox-recovered'
      generation: number
      leaseOwner: string
      claimKind: 'ordinary' | 'half_open_probe'
    }
  | {
      kind: 'sandbox-retry-deferred'
      generation: number
      leaseOwner: string
      retryAfterMs?: number
      nextAttemptAt?: Date
      now?: Date
    }
  | { kind: 'sandbox-recovery-exhausted'; generation: number; leaseOwner: string; error: string }
  | { kind: 'sandbox-recovery-cancelled'; generation: number; leaseOwner: string }
  | { kind: 'completed'; usage?: SessionUsage; agent?: AgentDisposition }
  | {
      kind: 'failed'
      error: string
      /** Structural classification, persisted with the terminal write. */ failure?: ExecutionFailure
      /** The original thrown error, when the failure site has it (routing only, never persisted). */
      cause?: unknown
      /**
       * Whether fail() hands this failure to execution recovery (a bounded retry
       * wake or a visible hold). Carried on execution.failed so listeners (the
       * owner notice) describe what recovery actually does, not a guess from
       * the reason code. Absent from other failure sites.
       */
      recoveryCounted?: boolean
      /** Whether that recovery opens its visible hold at once instead of waking a retry. */
      recoveryHold?: boolean
    }
  | { kind: 'stopped' }
  | { kind: 'force-stopped'; reason?: string }
  | { kind: 'superseded' }
  | {
      kind: 'requeued'
      imageIds?: string[] | null
      startupRetryDelayMs?: number
      startupRetryMax?: number
      capacityWait?: boolean
    }

/**
 * The drizzle transaction handle `db.transaction` passes to its callback —
 * what {@link TransitionOptions.startGuard} receives so a guard's locking
 * reads run INSIDE the claim transaction (same definition as
 * services/machines/queries.ts's `DbTransaction`).
 */
export type TransactionHandle = Parameters<Parameters<typeof db.transaction>[0]>[0]

export interface TransitionOptions {
  /**
   * Pre-claim guard for `{ kind: 'started' }` ONLY (ignored for every other
   * kind): runs INSIDE the claim transaction, on its own tx handle, BEFORE
   * the queued→running CAS. Return `false` to refuse the claim — nothing is
   * written (execution or agent), no events fire, and `transitionTo` returns
   * `false`, exactly like a lost CAS race; the caller distinguishes the two
   * via its own closure state.
   *
   * Exists for guards whose correctness depends on a row lock being held
   * through the claim's COMMIT — e.g. the execution-pickup migration fence,
   * whose `SELECT ... FOR UPDATE` on the `machine_boxes` row must serialize
   * with `fenceBoxForMigration`'s own locked set-then-recheck (see
   * services/machines/queries.ts). A plain read outside this transaction
   * races: the claim could commit moments after reading a stale
   * `migrating = false`. Guards run while the claim transaction holds a pool
   * connection (and any locks they take), so they must be fast and DB-only,
   * and must never lock rows some OTHER path locks before the ones this
   * transaction writes (`executions`, `agents`) — see the lock-ordering notes
   * on `fenceBoxForMigration`.
   */
  startGuard?: (tx: TransactionHandle) => Promise<boolean>
  /** Runs after the queued→running CAS in the same transaction. */
  afterStarted?: (tx: TransactionHandle, row: ExecutionRow) => Promise<void>
  /** Stop a still-queued turn only if this guard re-verifies its obsolete scope before the agent lock. */
  queuedStopGuard?: (tx: TransactionHandle) => Promise<boolean>
  /** Exact runner admission identity required for runner-owned terminal/requeue transitions. */
  admissionLease?: AdmissionLease
  /** Test barrier after execution lock/CAS and before reservation settlement. */
  afterExecutionLocked?: (tx: TransactionHandle, row: ExecutionRow) => Promise<void>
  /** Settle receipt-bound input after the old admission releases. Returns a new queued turn, if needed. */
  afterAdmissionReleased?: (tx: TransactionHandle, row: ExecutionRow) => Promise<string | null>
}

/** The disposition to apply to the agent for a given outcome, or null when the agent is untouched. */
function agentDispositionFor(
  outcome: TransitionOutcome,
  failureDisposition?: AgentDisposition
): AgentDisposition | null {
  switch (outcome.kind) {
    case 'started':
      return { status: 'active' }
    case 'waiting-sandbox':
      return { status: 'idle' }
    case 'sandbox-recovered':
    case 'sandbox-retry-deferred':
      return null
    case 'sandbox-recovery-exhausted':
    case 'sandbox-recovery-cancelled':
      return { status: 'idle' }
    case 'completed':
      return outcome.agent ?? { status: 'idle' }
    case 'failed':
      return failureDisposition!
    case 'stopped':
    case 'force-stopped':
      return { status: 'idle' }
    case 'superseded':
      return null
    case 'requeued':
      return outcome.startupRetryDelayMs !== undefined ? { status: 'idle' } : null
  }
}

/** Kinds that release the provider concurrency slot post-commit (best-effort). */
async function releaseProviderSlot(executionId: string): Promise<void> {
  try {
    const { concurrencyLimiter } = await import('../services/execution/concurrency-limiter-instance')
    concurrencyLimiter.release(executionId)
  } catch {
    // Best-effort: durable transition success must not depend on the in-memory limiter.
  }
}

const SLOT_RELEASING_KINDS = new Set<TransitionOutcome['kind']>([
  'completed',
  'failed',
  'stopped',
  'force-stopped',
  'requeued',
  'waiting-sandbox',
])

export class Execution extends BaseEntity<ExecutionJson, UpdateExecutionInput> implements ExecutionRow {
  // Row fields
  declare id: string
  declare agentId: string
  declare status: ExecutionStatus
  declare maintenanceGeneration: number | null
  declare maintenanceQueuedAt: Date | null
  /** Loaded from an exact shutdown marker, not inferred from error text or clock proximity. */
  restartContext?: RestartContext
  /** Loaded from a startup-recovery or lease-sweep notice when there is no shutdown marker. */
  interruption?: HardInterruption

  declare runnerClaimToken: string | null
  declare runnerClaimGeneration: number | null
  declare executionVersion: number
  declare startupRetryCount: number
  declare startupRetryAt: Date | null
  declare startupCapacityWaitAt: Date | null
  declare message: string | null
  declare imageIds: string[] | null
  declare wakeEligible: boolean
  /** Started by a person chatting with the agent: the one turn pickup runs on a parked stream. */
  declare startedByPersonChat: boolean
  declare flowContext: ExecutionRow['flowContext']
  declare usage: SessionUsage | null
  declare error: string | null
  declare failureClass: ExecutionRow['failureClass']
  declare failureReason: ExecutionRow['failureReason']
  declare startedAt: Date
  declare runStartedAt: Date | null
  declare endedAt: Date | null
  /** Display only, for the live activity row (see the column); not part of the API shape. */
  declare latestText: string | null
  declare latestTextAt: Date | null

  // Cached relation (set via setAgent or eager loaded)
  private _agent: Agent | null = null

  constructor(data: ExecutionRow) {
    super()
    Object.assign(this, data)
  }

  /**
   * Get the agent relation. Throws if not loaded.
   */
  get agent(): Agent {
    if (!this._agent) {
      throw new Error('Agent relation not loaded. Use mustGetAgent() or setAgent() first.')
    }
    return this._agent
  }

  /**
   * Set the agent relation (used for eager loading).
   */
  setAgent(agent: Agent): this {
    this._agent = agent
    return this
  }

  /**
   * Check if the agent relation is loaded.
   */
  get hasAgent(): boolean {
    return this._agent !== null
  }

  /**
   * Load and return the agent, or return cached if already loaded.
   */
  async mustGetAgent(): Promise<Agent> {
    if (this._agent) return this._agent
    // Dynamic import to avoid circular dependency
    const { Agent } = await import('./Agent')
    this._agent = await Agent.mustFind(this.agentId)
    return this._agent
  }

  // ---------------------------------------------------------------------------
  // Static Methods
  // ---------------------------------------------------------------------------

  /**
   * Find an execution by ID.
   */
  static async find(id: string): Promise<Execution | null> {
    const [row] = await db.select().from(executions).where(eq(executions.id, id))
    return row ? new Execution(row) : null
  }

  /**
   * Find an execution by ID, throwing if not found.
   */
  static async mustFind(id: string): Promise<Execution> {
    const execution = await this.find(id)
    if (!execution) throw new Error(`Execution ${id} not found`)
    return execution
  }

  /**
   * List executions with optional filters.
   */
  static async list(filters?: ListExecutionsFilters): Promise<Execution[]> {
    const conditions = []

    if (filters?.agentId) {
      conditions.push(eq(executions.agentId, filters.agentId))
    }
    if (filters?.status) {
      conditions.push(eq(executions.status, filters.status))
    }

    const results = db
      .select()
      .from(executions)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
    const ordered =
      filters?.status === 'queued'
        ? await results.orderBy(asc(executions.startedAt), asc(executions.id))
        : await results.orderBy(desc(executions.startedAt), desc(executions.id))

    return ordered.map((row) => new Execution(row))
  }

  /**
   * Update an execution by ID.
   */
  static async update(id: string, input: UpdateExecutionInput): Promise<Execution> {
    const safeError = input.error
    input = { ...input, error: safeError }
    // Fetch previous status before update
    const previous = await Execution.find(id)
    const previousStatus = previous?.status

    const [row] = await db.update(executions).set(input).where(eq(executions.id, id)).returning()
    if (!row) throw new Error(`Execution ${id} not found`)

    const execution = new Execution(row)

    const payload = { executionId: execution.id, agentId: execution.agentId, status: execution.status }

    // Always emit the generic updated event
    eventEmitter.emit('execution.updated', payload)

    // Emit specific status events for targeted listeners
    if (input.status === 'completed') {
      eventEmitter.emit('execution.completed', payload)
    } else if (input.status === 'failed') {
      eventEmitter.emit('execution.failed', payload)
    } else if (input.status === 'stopped') {
      eventEmitter.emit('execution.stopped', payload)
    } else if (input.status === 'queued' && previousStatus !== 'queued') {
      eventEmitter.emit('execution.queued', payload)
    }
    // execution.started is emitted exclusively by transitionTo's CAS-gated
    // 'started' path (see below) — this is the single emit site.

    return execution
  }

  // ---------------------------------------------------------------------------
  // Instance Methods
  // ---------------------------------------------------------------------------

  /**
   * Update this execution in-place.
   */
  override async update(input: UpdateExecutionInput): Promise<this> {
    const updated = await Execution.update(this.id, input)
    Object.assign(this, updated)
    return this
  }

  /**
   * Reload this execution from the database.
   */
  override async reload(): Promise<this> {
    const fresh = await Execution.mustFind(this.id)
    Object.assign(this, fresh)
    return this
  }

  /**
   * Check if this execution is active (queued, running, or stopping).
   */
  get isActive(): boolean {
    return isActiveExecutionStatus(this.status)
  }

  /**
   * Check if this execution is terminal (completed, failed, or stopped).
   */
  get isTerminal(): boolean {
    return ['completed', 'failed', 'stopped'].includes(this.status)
  }

  /**
   * Serialize to JSON.
   */
  toJson(): ExecutionJson {
    return {
      id: this.id,
      agentId: this.agentId,
      status: this.status,
      message: this.message,
      imageIds: this.imageIds,
      wakeEligible: this.wakeEligible,
      usage: this.usage,
      error: this.error,
      failureClass: this.failureClass,
      failureReason: this.failureReason,
      startedAt: this.startedAt,
      runStartedAt: this.runStartedAt,
      endedAt: this.endedAt,
    }
  }

  // ---------------------------------------------------------------------------
  // State Transitions
  // ---------------------------------------------------------------------------

  /**
   * The transactional owner of every paired execution/agent status write. The
   * execution-row write (CAS-gated for `started`) and the agent-row write
   * happen in one `db.transaction`, so a mid-pair crash can no longer strand
   * an agent. Events are emitted once, after commit.
   *
   * Returns `false` only for the `started` claim not landing — a CAS lost
   * race (queued→running already claimed by another worker) or an
   * `options.startGuard` refusal — and nothing is written in either case.
   * Throws if the execution row doesn't exist for any other kind (matching
   * today's `Execution.update`).
   */
  async transitionTo(outcome: TransitionOutcome, options?: TransitionOptions): Promise<boolean> {
    // Failure routing is pure and doesn't touch the DB — compute it up front
    // so the disposition is known before entering the transaction.
    const route =
      outcome.kind === 'failed' ? routeFailure(outcome.error, this.restartContext, outcome.cause) : undefined
    const guardedQueuedStop = outcome.kind === 'stopped' && options?.queuedStopGuard
    const disposition = guardedQueuedStop ? null : agentDispositionFor(outcome, route?.disposition)

    // Capture the agent's pre-write snapshot BEFORE the transaction — needed
    // by finishAgentWrite post-commit to detect transitions into waiting-input.
    // Read-only; safe even if a CAS below
    // ultimately loses the race and nothing gets written.
    let agentBefore: { status: AgentStatus } | undefined
    if (disposition) {
      const agent = await this.mustGetAgent()
      agentBefore = { status: agent.status }
    }

    // Only 'requeued' needs a genuine pre-write read of the execution's
    // current status (to conditionally emit execution.queued) — 'started'
    // is CAS-gated by construction (queued -> running), and every other kind
    // emits its specific event unconditionally, matching Execution.update.
    const previousStatus = this.status

    const forceStopReason =
      outcome.kind === 'force-stopped' ? outcome.reason || `Force-stopped from ${previousStatus} state` : undefined
    const outcomeError = 'error' in outcome ? outcome.error : undefined

    // Distinguishes an options.startGuard refusal from the lost-CAS `null`
    // inside the transaction result; both surface as `return false` (nothing
    // written, no events).
    const GUARD_REFUSED = Symbol('guard-refused')
    const IDEMPOTENT_SUCCESS = Symbol('idempotent-success')

    let result: ExecutionRow | typeof GUARD_REFUSED | typeof IDEMPOTENT_SUCCESS | null
    // A turn set aside for a person's chat that goes back to the queue as this turn ends.
    let setAsideSettlement: SetAsideSettlement = { restored: null, stopped: null }
    try {
      result = await this.retryTransitionOnDeadlock(outcome.kind, () =>
        db.transaction(async (tx): Promise<ExecutionRow | typeof GUARD_REFUSED | typeof IDEMPOTENT_SUCCESS | null> => {
          let row: ExecutionRow | undefined
          setAsideSettlement = { restored: null, stopped: null }
          const settlesAdmission =
            outcome.kind === 'requeued' ||
            ['completed', 'failed', 'stopped', 'force-stopped', 'superseded'].includes(outcome.kind)
          if (settlesAdmission) {
            await tx.execute(sql`SELECT id FROM instance_maintenance_state WHERE id = 'global' FOR SHARE`)
            if (guardedQueuedStop && !(await guardedQueuedStop(tx))) return GUARD_REFUSED
            // Every producer (message send, inbox and CI delivery, resume, pickup)
            // takes this lock before it locks the agent row and then this
            // execution's admission reservation. These kinds lock the execution
            // and the reservation before the agent row, so without the lock the
            // two orders deadlock and Postgres aborts one side; when settlement
            // is the victim, a finished turn fails on its final idle write.
            // Only these kinds: the sandbox-recovery kinds never hold the
            // reservation, and 'waiting-sandbox' takes KEY SHARE on the work
            // stream row, which pause and flow delivery lock before this lock.
            // 'started' takes it inside pickup's startGuard, after maintenance.
            await acquireAgentQueueLock(tx, this.agentId)
          }

          if (outcome.kind === 'waiting-sandbox') {
            // Execution is the first row lock/CAS in every recovery transition
            // (recovery kinds take no maintenance or agent queue lock first).
            const [suspended] = await tx
              .update(executions)
              .set({ status: 'waiting-sandbox' })
              .where(and(eq(executions.id, this.id), eq(executions.status, 'running')))
              .returning()
            if (!suspended) {
              const [duplicate] = await tx
                .select({ executionStatus: executions.status })
                .from(executions)
                .innerJoin(sandboxProvisionRecoveries, eq(sandboxProvisionRecoveries.executionId, executions.id))
                .where(
                  and(
                    eq(executions.id, this.id),
                    eq(executions.status, 'waiting-sandbox'),
                    eq(sandboxProvisionRecoveries.refusalId, outcome.recovery.refusalId),
                    eq(sandboxProvisionRecoveries.status, 'waiting')
                  )
                )
              return duplicate ? IDEMPOTENT_SUCCESS : null
            }
            const [existing] = await tx
              .select()
              .from(sandboxProvisionRecoveries)
              .where(eq(sandboxProvisionRecoveries.executionId, this.id))
              .for('update')
            const generation = existing ? existing.generation + 1 : 1
            const timingNow = outcome.recovery.now ?? new Date()
            const deadlineAt =
              existing?.deadlineAt ??
              outcome.recovery.deadlineAt ??
              new Date(timingNow.getTime() + PROVISION_RECOVERY_DEADLINE_MS)
            const timing = computeProvisionRecoveryTiming({
              executionId: this.id,
              generation,
              attemptCount: existing?.attemptCount ?? 0,
              retryAfterMs: outcome.recovery.retryAfterMs,
              now: timingNow,
              deadlineAt,
            })
            const values = {
              executionId: this.id,
              agentId: this.agentId,
              workStreamId: suspended.flowContext?.workStreamId ?? outcome.recovery.workStreamId ?? null,
              scope: outcome.recovery.scope,
              sandboxKey: outcome.recovery.sandboxKey,
              circuitVersion: outcome.recovery.circuitVersion,
              refusalId: outcome.recovery.refusalId,
              generation,
              status: 'waiting' as const,
              errorCode: outcome.recovery.errorCode,
              reasonCode: outcome.recovery.reasonCode,
              attemptCount: existing?.attemptCount ?? 0,
              nextAttemptAt: timing.nextAttemptAt,
              deadlineAt,
              leaseOwner: null,
              leaseExpiresAt: null,
              claimKind: null,
              updatedAt: new Date(),
            }
            await tx
              .insert(sandboxProvisionRecoveries)
              .values(values)
              .onConflictDoUpdate({ target: sandboxProvisionRecoveries.executionId, set: values })
            row = suspended
          } else if (outcome.kind === 'sandbox-recovered') {
            const [origin] = await tx
              .select({ context: executions.flowContext, workStreamId: sandboxProvisionRecoveries.workStreamId })
              .from(sandboxProvisionRecoveries)
              .innerJoin(executions, eq(executions.id, sandboxProvisionRecoveries.executionId))
              .where(eq(sandboxProvisionRecoveries.executionId, this.id))
            const streamId = origin?.context?.workStreamId ?? origin?.workStreamId
            if (streamId && origin) {
              await tx
                .select({ id: workStreams.id })
                .from(workStreams)
                .where(eq(workStreams.id, streamId))
                .for('key share')
              const { sandboxRecoveryBindingState } = await import('../services/sandbox/k8s/provision-recovery-binding')
              if (
                (await sandboxRecoveryBindingState(tx, origin.workStreamId, this.agentId, origin.context)) !== 'ready'
              )
                return GUARD_REFUSED
            }

            const [queued] = await tx
              .update(executions)
              .set({ status: 'queued' })
              .where(and(eq(executions.id, this.id), eq(executions.status, 'waiting-sandbox')))
              .returning()
            if (!queued) return null
            const recoverySet =
              outcome.claimKind === 'ordinary'
                ? { status: 'resumed' as const, leaseOwner: null, leaseExpiresAt: null, claimKind: null }
                : { status: 'leased' as const }
            const [recovery] = await tx
              .update(sandboxProvisionRecoveries)
              .set({
                ...recoverySet,
                attemptCount: sql`${sandboxProvisionRecoveries.attemptCount} + 1`,
                lastAttemptAt: new Date(),
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(sandboxProvisionRecoveries.executionId, this.id),
                  eq(sandboxProvisionRecoveries.generation, outcome.generation),
                  eq(sandboxProvisionRecoveries.leaseOwner, outcome.leaseOwner),
                  eq(sandboxProvisionRecoveries.status, 'leased'),
                  eq(sandboxProvisionRecoveries.claimKind, outcome.claimKind)
                )
              )
              .returning()
            if (!recovery) throw new Error('SANDBOX_RECOVERY_FENCE_LOST')
            if (!(await restoreQueueOwnedAdmission(tx, { agentId: queued.agentId, executionId: queued.id })))
              throw new Error('SANDBOX_RECOVERY_ADMISSION_REPAIR_LOST')
            row = queued
          } else if (outcome.kind === 'sandbox-retry-deferred') {
            const [waiting] = await tx
              .update(executions)
              .set({ status: 'waiting-sandbox' })
              .where(and(eq(executions.id, this.id), eq(executions.status, 'queued')))
              .returning()
            if (!waiting) return null
            const deferralNow = outcome.now ?? new Date()
            const [leasedRecovery] = await tx
              .select()
              .from(sandboxProvisionRecoveries)
              .where(
                and(
                  eq(sandboxProvisionRecoveries.executionId, this.id),
                  eq(sandboxProvisionRecoveries.generation, outcome.generation),
                  eq(sandboxProvisionRecoveries.leaseOwner, outcome.leaseOwner),
                  eq(sandboxProvisionRecoveries.status, 'leased'),
                  eq(sandboxProvisionRecoveries.claimKind, 'half_open_probe'),
                  lte(sandboxProvisionRecoveries.leaseExpiresAt, deferralNow)
                )
              )
              .for('update')
            if (!leasedRecovery) throw new Error('SANDBOX_RECOVERY_FENCE_LOST')
            const timing = computeProvisionRecoveryTiming({
              executionId: this.id,
              generation: leasedRecovery.generation,
              attemptCount: leasedRecovery.attemptCount,
              retryAfterMs:
                outcome.retryAfterMs ??
                (outcome.nextAttemptAt
                  ? Math.max(0, outcome.nextAttemptAt.getTime() - deferralNow.getTime())
                  : undefined),
              now: deferralNow,
              deadlineAt: leasedRecovery.deadlineAt,
            })
            const [recovery] = await tx
              .update(sandboxProvisionRecoveries)
              .set({
                status: 'waiting',
                nextAttemptAt: timing.nextAttemptAt,
                leaseOwner: null,
                leaseExpiresAt: null,
                claimKind: null,
                updatedAt: deferralNow,
              })
              .where(
                and(
                  eq(sandboxProvisionRecoveries.executionId, this.id),
                  eq(sandboxProvisionRecoveries.generation, outcome.generation),
                  eq(sandboxProvisionRecoveries.leaseOwner, outcome.leaseOwner)
                )
              )
              .returning()
            if (!recovery) throw new Error('SANDBOX_RECOVERY_FENCE_LOST')
            row = waiting
          } else if (outcome.kind === 'sandbox-recovery-exhausted' || outcome.kind === 'sandbox-recovery-cancelled') {
            const exhausted = outcome.kind === 'sandbox-recovery-exhausted'
            const [terminal] = await tx
              .update(executions)
              .set(
                exhausted
                  ? {
                      status: 'failed',
                      endedAt: databaseClockNow(),
                      error: outcomeError,
                      failureClass: SANDBOX_RECOVERY_EXHAUSTED_FAILURE.failureClass,
                      failureReason: SANDBOX_RECOVERY_EXHAUSTED_FAILURE.failureReason,
                    }
                  : { status: 'stopped', endedAt: databaseClockNow() }
              )
              .where(and(eq(executions.id, this.id), eq(executions.status, 'waiting-sandbox')))
              .returning()
            if (!terminal) return null
            const [recovery] = await tx
              .update(sandboxProvisionRecoveries)
              .set({
                status: exhausted ? 'exhausted' : 'cancelled',
                leaseOwner: null,
                leaseExpiresAt: null,
                claimKind: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(sandboxProvisionRecoveries.executionId, this.id),
                  eq(sandboxProvisionRecoveries.generation, outcome.generation),
                  eq(sandboxProvisionRecoveries.leaseOwner, outcome.leaseOwner),
                  eq(sandboxProvisionRecoveries.status, 'leased')
                )
              )
              .returning()
            if (!recovery) throw new Error('SANDBOX_RECOVERY_FENCE_LOST')
            row = terminal
          } else if (outcome.kind === 'started') {
            // Pre-claim guard, BEFORE the CAS and inside this transaction, so any
            // row lock it takes (e.g. the migration fence's machine_boxes FOR
            // UPDATE) is held through this claim's commit. Refusal writes nothing;
            // the empty transaction just commits.
            if (options?.startGuard && !(await options.startGuard(tx))) return GUARD_REFUSED

            // CAS as the first statement: if another worker already claimed it,
            // nothing is written (execution or agent) and we bail out below.
            const [claimed] = await tx
              .update(executions)
              .set({
                status: 'running',
                maintenanceGeneration: null,
                maintenanceQueuedAt: null,
                runnerClaimToken: crypto.randomUUID(),
                runnerClaimGeneration: maintenanceStore.cachedGeneration(),
                runStartedAt: sql`clock_timestamp()`,
                executionVersion: sql`${executions.executionVersion} + 1`,
                startupRetryAt: null,
              })
              .where(
                and(
                  eq(executions.id, this.id),
                  eq(executions.status, 'queued'),
                  sql`(${executions.startupRetryAt} IS NULL OR ${executions.startupRetryAt} <= clock_timestamp())`
                )
              )
              .returning()
            if (!claimed) return null
            await options?.afterStarted?.(tx, claimed)
            row = claimed
          } else {
            const set: ExecutionTerminalUpdate = (() => {
              switch (outcome.kind) {
                case 'completed':
                  return { status: 'completed', endedAt: databaseClockNow(), usage: outcome.usage ?? null }
                case 'failed':
                  return {
                    status: 'failed',
                    endedAt: databaseClockNow(),
                    error: outcomeError,
                    failureClass: outcome.failure?.failureClass ?? null,
                    failureReason: outcome.failure?.failureReason ?? null,
                  }
                case 'stopped':
                  return { status: 'stopped', endedAt: databaseClockNow() }
                case 'force-stopped':
                  return { status: 'failed', endedAt: databaseClockNow(), error: forceStopReason }
                case 'superseded':
                  return { status: 'completed', endedAt: databaseClockNow() }
                case 'requeued':
                  return { status: 'queued', imageIds: outcome.imageIds ?? this.imageIds }
              }
            })()

            const executionPredicates = [eq(executions.id, this.id)]
            if (guardedQueuedStop) executionPredicates.push(eq(executions.status, 'queued'))
            const startupRetry = outcome.kind === 'requeued' && outcome.startupRetryDelayMs !== undefined
            if (startupRetry) {
              executionPredicates.push(
                eq(executions.status, 'running'),
                eq(executions.executionVersion, this.executionVersion)
              )
              if (!outcome.capacityWait)
                executionPredicates.push(
                  sql`${executions.startupRetryCount} < ${outcome.startupRetryMax ?? STARTUP_RETRY_DELAYS_MS.length}`
                )
            }
            if (options?.admissionLease) {
              // A late startup failure cannot overwrite a stop or another terminal outcome.
              if (outcome.kind === 'failed')
                executionPredicates.push(inArray(executions.status, ['running', 'stopping']))
              executionPredicates.push(
                eq(executions.runnerClaimToken, options.admissionLease.token),
                eq(executions.runnerClaimGeneration, options.admissionLease.generation)
              )
            }
            const [updated] = await tx
              .update(executions)
              .set({
                ...set,
                maintenanceGeneration: null,
                maintenanceQueuedAt: null,
                ...(startupRetry
                  ? {
                      startupRetryCount: outcome.capacityWait
                        ? executions.startupRetryCount
                        : sql`${executions.startupRetryCount} + 1`,
                      startupRetryAt: sql`clock_timestamp() + ${outcome.startupRetryDelayMs!} * interval '1 millisecond'`,
                      ...(outcome.capacityWait
                        ? {
                            startupCapacityWaitAt: sql`COALESCE(${executions.startupCapacityWaitAt}, clock_timestamp())`,
                          }
                        : {}),
                    }
                  : {}),
              })
              .where(and(...executionPredicates))
              .returning()
            if (!updated) {
              if (options?.admissionLease || startupRetry || guardedQueuedStop) return null
              throw new Error(`Execution ${this.id} not found`)
            }
            row = updated
            await options?.afterExecutionLocked?.(tx, updated)
          }

          if (outcome.kind === 'requeued') {
            const lease = options?.admissionLease
            if (
              !(await restoreQueueOwnedAdmission(tx, {
                agentId: row.agentId,
                executionId: row.id,
                ...(lease
                  ? {
                      expectedLease: {
                        token: lease.token,
                        claimEpoch: lease.claimEpoch,
                        ownerId: lease.ownerId,
                        ownerIncarnation: lease.ownerIncarnation,
                        admittedGeneration: lease.generation,
                        admittedHolderRevision: lease.holderRevision,
                      },
                    }
                  : {}),
              }))
            )
              throw new Error('ADMISSION_RESERVATION_FENCE_LOST')
          }

          if (['completed', 'failed', 'stopped', 'force-stopped', 'superseded'].includes(outcome.kind)) {
            if (options?.admissionLease) {
              if (
                !(await settleExactAdmissionLease(tx, options.admissionLease, 'released')) &&
                !(await isExactAdmissionLeaseTerminal(tx, options.admissionLease))
              )
                throw new Error('ADMISSION_RESERVATION_FENCE_LOST')
            } else {
              const [currentReservation] = await tx
                .select()
                .from(executionAdmissionReservations)
                .where(eq(executionAdmissionReservations.executionId, this.id))
                .for('update')
              if (currentReservation && !['released', 'revoked'].includes(currentReservation.state)) {
                if (['queued', 'waiting-maintenance'].includes(currentReservation.state)) {
                  const [released] = await tx
                    .update(executionAdmissionReservations)
                    .set({ state: 'released', updatedAt: new Date() })
                    .where(
                      and(
                        eq(executionAdmissionReservations.executionId, this.id),
                        eq(executionAdmissionReservations.state, currentReservation.state)
                      )
                    )
                    .returning({ executionId: executionAdmissionReservations.executionId })
                  if (!released) throw new Error('ADMISSION_RESERVATION_FENCE_LOST')
                } else {
                  const { token, claimEpoch, admittedGeneration, admittedHolderRevision, ownerId, ownerIncarnation } =
                    currentReservation
                  if (
                    token === null ||
                    claimEpoch === null ||
                    admittedGeneration === null ||
                    admittedHolderRevision === null ||
                    ownerId === null ||
                    ownerIncarnation === null
                  )
                    throw new Error('ADMISSION_RESERVATION_IDENTITY_INCOMPLETE')
                  const currentLease: AdmissionLease = {
                    executionId: currentReservation.executionId,
                    token,
                    claimEpoch,
                    generation: admittedGeneration,
                    holderRevision: admittedHolderRevision,
                    ownerId,
                    ownerIncarnation,
                  }
                  if (!(await settleExactAdmissionLease(tx, currentLease, 'released')))
                    throw new Error('ADMISSION_RESERVATION_FENCE_LOST')
                }
              }
            }
            await tx
              .update(sandboxProvisionRecoveries)
              .set({
                status: 'cancelled',
                leaseOwner: null,
                leaseExpiresAt: null,
                claimKind: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(sandboxProvisionRecoveries.executionId, this.id),
                  inArray(sandboxProvisionRecoveries.status, ['waiting', 'leased'])
                )
              )
            // In the same transaction as this turn ends (under the agent queue lock taken above), so the
            // agent is never left with neither turn active (services/work-streams/parked-crew.ts).
            const { restoreSetAsideExecution } = await import('../services/work-streams/parked-crew')
            const next = row && (await options?.afterAdmissionReleased?.(tx, row))
            setAsideSettlement = next
              ? { restored: next, stopped: null, created: true }
              : await restoreSetAsideExecution(tx, row?.agentId ?? this.agentId)
          }

          if (disposition) {
            await tx
              .update(agents)
              .set({
                status: disposition.status,
                ...(disposition.questionData !== undefined ? { questionData: disposition.questionData } : {}),
                updatedAt: new Date(),
              })
              .where(eq(agents.id, this.agentId))
          }

          return row
        })
      )
    } catch (error) {
      if (
        error instanceof Error &&
        [
          'SANDBOX_RECOVERY_FENCE_LOST',
          'SANDBOX_RECOVERY_ADMISSION_REPAIR_LOST',
          'ADMISSION_RESERVATION_FENCE_LOST',
        ].includes(error.message)
      )
        return false
      throw error
    }

    if (result === null || result === GUARD_REFUSED) return false
    if (result === IDEMPOTENT_SUCCESS) {
      await this.reload()
      await releaseProviderSlot(this.id)
      return true
    }

    Object.assign(this, result)

    const payload = { executionId: this.id, agentId: this.agentId, status: this.status }
    const { emitSetAsideSettlement } = await import('../services/work-streams/parked-crew')
    emitSetAsideSettlement(this.agentId, setAsideSettlement)
    // The sandbox-recovery endings take no agent queue lock, so they cannot settle a turn set aside for
    // this one in their own transaction; settle it right after instead.
    const sandboxRecoveryEnding =
      outcome.kind === 'sandbox-recovery-exhausted' || outcome.kind === 'sandbox-recovery-cancelled'
    let restoredAfterCommit = false
    if (sandboxRecoveryEnding) {
      const { restoreStrandedSetAsideExecutions } = await import('../services/work-streams/parked-crew')
      restoredAfterCommit = (await restoreStrandedSetAsideExecutions({ agentIds: [this.agentId] })).length > 0
    }
    // A person's turn on a parked stream that ended (any way) leaves the rows it could not take in to a
    // turn of their own, held until admission. The runner queues it on a normal completion already.
    if (
      this.startedByPersonChat &&
      (sandboxRecoveryEnding || ['stopped', 'failed', 'force-stopped', 'superseded'].includes(outcome.kind)) &&
      !setAsideSettlement.restored &&
      !restoredAfterCommit
    ) {
      const { queueTurnForRowsWaitingOnAdmission } = await import('../services/work-streams/parked-crew')
      await queueTurnForRowsWaitingOnAdmission(this.agentId)
    }

    if (outcome.kind === 'started') {
      eventEmitter.emit('execution.started', payload)
    } else {
      eventEmitter.emit('execution.updated', payload)
      if (outcome.kind === 'completed' || outcome.kind === 'superseded') {
        eventEmitter.emit('execution.completed', payload)
      } else if (outcome.kind === 'failed' || outcome.kind === 'force-stopped') {
        eventEmitter.emit(
          'execution.failed',
          // Additive fields: listeners that predate classification ignore them.
          // force-stopped stays unclassified (NULL), surfacing as legacy execution_failure.
          {
            ...payload,
            ...(this.failureClass ? { failureClass: this.failureClass } : {}),
            ...(this.failureReason ? { failureReason: this.failureReason } : {}),
            ...(outcome.kind === 'failed' && outcome.recoveryCounted !== undefined
              ? { recoveryCounted: outcome.recoveryCounted }
              : {}),
            ...(outcome.kind === 'failed' && outcome.recoveryHold ? { recoveryHold: true } : {}),
          }
        )
      } else if (outcome.kind === 'stopped' || outcome.kind === 'sandbox-recovery-cancelled') {
        eventEmitter.emit('execution.stopped', payload)
      } else if (outcome.kind === 'sandbox-recovery-exhausted') {
        eventEmitter.emit(
          'execution.failed',
          // Additive fields: listeners that predate classification ignore them.
          {
            ...payload,
            failureClass: SANDBOX_RECOVERY_EXHAUSTED_FAILURE.failureClass,
            failureReason: SANDBOX_RECOVERY_EXHAUSTED_FAILURE.failureReason,
          }
        )
      } else if ((outcome.kind === 'requeued' || outcome.kind === 'sandbox-recovered') && previousStatus !== 'queued') {
        eventEmitter.emit('execution.queued', payload)
      }
    }

    // Failure system message, recorded post-commit but BEFORE the agent
    // write's events — matches today's user-visible ordering (the message
    // was always recorded before the agent status write completed).
    if (outcome.kind === 'failed' && route!.systemMessage) {
      const agent = await this.mustGetAgent()
      await agent
        .recordMessage({ role: 'assistant', content: route!.systemMessage })
        .catch((error) => log.error(`Could not note the failure of execution ${this.id}: ${describeFailure(error)}`))
    }

    if (disposition) {
      const { finishAgentWrite } = await import('./Agent')
      const updatedAgent = await finishAgentWrite(this.agentId, agentBefore!, { status: disposition.status })
      // Mirror Agent.prototype.update's Object.assign(this, ...): callers holding
      // the cached agent relation (e.g. via mustGetAgent/execution.agent) must see
      // the write reflected in-place, same as before this raw tx write bypassed
      // the Agent entity's own update() path.
      if (this._agent) Object.assign(this._agent, updatedAgent)
    }

    if (SLOT_RELEASING_KINDS.has(outcome.kind)) await releaseProviderSlot(this.id)

    return true
  }

  /**
   * Run one transition transaction, again when Postgres aborts it as a deadlock
   * victim (up to {@link TRANSITION_DEADLOCK_ATTEMPTS} attempts). 'started' is
   * never retried: its caller's startGuard and afterStarted record state outside
   * the transaction.
   */
  private async retryTransitionOnDeadlock<T>(kind: TransitionOutcome['kind'], run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run()
      } catch (error) {
        if (kind === 'started' || attempt >= TRANSITION_DEADLOCK_ATTEMPTS || !isDeadlockError(error)) throw error
        log.warn(
          `Execution ${this.id} '${kind}' transition was a deadlock victim (${describeDatabaseError(error)}); retrying (attempt ${attempt + 1} of ${TRANSITION_DEADLOCK_ATTEMPTS})`
        )
      }
    }
  }

  /**
   * Start this execution (queued → running, agent → active).
   * Test convenience only; production pickup additionally supplies the box
   * migration guard. The global maintenance fence is still authoritative here
   * so no claim path can bypass an acquired instance pause.
   */
  async start(): Promise<boolean> {
    const { maintenanceStore } = await import('../services/maintenance')
    return this.transitionTo(
      { kind: 'started' },
      {
        startGuard: async (tx) =>
          !(await maintenanceStore.isPausedLocked(tx as Parameters<typeof maintenanceStore.isPausedLocked>[0])),
      }
    )
  }

  /**
   * Complete this execution (running → completed, agent → idle).
   */
  async complete(usage?: SessionUsage, admissionLease?: AdmissionLease): Promise<void> {
    const completed = await this.transitionTo({ kind: 'completed', usage }, { admissionLease })
    if (completed) {
      const { settleRecoveryOperation } = await import('../services/recovery/store')
      const { EXECUTION_RECOVERY_OPERATION } = await import('../services/recovery/executions')
      await settleRecoveryOperation(
        { agentId: this.agentId, executionId: this.id },
        EXECUTION_RECOVERY_OPERATION,
        `${this.id}:completed`
      ).catch((error) => log.error('Unable to settle execution recovery outcome', error))
    }
  }

  /**
   * Fail this execution (→ failed, agent → idle or waiting-input for rate limits
   * or all-providers-exhausted). `failure` is the structural classification
   * from the failure site; absent it stays NULL (legacy/unclassified).
   * `recovery.cause` is the original thrown error, so routing can recognize a
   * sandbox or provisioning failure by type rather than by its message.
   */
  async fail(
    error: string,
    admissionLease?: AdmissionLease,
    failure?: ExecutionFailure,
    recovery?: {
      safeStartupRetry?: boolean
      /**
       * A startup retry code that used up its own schedule, and what recovery
       * does about it (services/execution/startup-retry.ts). Always counted,
       * so the stream never sits admitted and idle.
       */
      startupRetryExhausted?: StartupRetryExhaustion
      cause?: unknown
      /** The held recovery that refused this run at pickup, so a stranded notice links and routes by it. */
      heldRecord?: import('../services/recovery/store').RecoveryRecord
    }
  ): Promise<boolean> {
    const requestValidation =
      failure?.failureClass === 'provider_model' && failure.failureReason === REQUEST_VALIDATION_REASON
    // Only the typed model boundary can opt into this policy. Do not persist
    // provider payloads or rejected values, even if a caller retained raw text.
    if (requestValidation) error = new ProviderRequestValidationError().message
    const attemptIdentity = this.runnerClaimToken ?? this.runStartedAt?.toISOString() ?? 'queued'
    const cause = recovery?.cause
    const { isUnexplainedExecutionFailure, EXECUTION_RECOVERY_OPERATION } =
      await import('../services/recovery/executions')
    // Decided before the terminal write so execution.failed can say whether
    // recovery takes this failure; it depends only on inputs known here.
    const counted =
      requestValidation ||
      recovery?.startupRetryExhausted !== undefined ||
      isUnexplainedExecutionFailure(error, failure, cause)
    const holdNow = recovery?.startupRetryExhausted === 'recovery-hold'
    const terminalized = await this.transitionTo(
      {
        kind: 'failed',
        error,
        ...(failure ? { failure } : {}),
        ...(cause !== undefined ? { cause } : {}),
        // Classified failures only: an unclassified failure keeps the legacy event shape.
        ...(failure ? { recoveryCounted: counted } : {}),
        ...(failure && holdNow ? { recoveryHold: true } : {}),
      },
      { admissionLease }
    )
    if (terminalized) {
      const resumed = await this.resumedRunFailureContext()
      let record: import('../services/recovery/store').RecoveryRecord | undefined = recovery?.heldRecord
      if (counted) {
        const { recordRecoveryFailure } = await import('../services/recovery/store')
        // A resumed run is never replay-safe: the interrupted segment may have
        // had effects. It wakes with an unknown-outcome brief instead of the
        // retained startup request, when it holds obligations or failed at startup.
        const retry =
          resumed && (resumed.hasObligations || recovery?.safeStartupRetry)
            ? { retryResumedRun: resumed.obligations }
            : recovery?.safeStartupRetry
              ? { retryStartupMessage: this.message ?? 'Continue the assigned task.' }
              : {}
        record = await recordRecoveryFailure(
          { agentId: this.agentId, executionId: this.id },
          {
            operationKey: EXECUTION_RECOVERY_OPERATION,
            attempted: 'continue the task',
            invocationId: `${this.id}:${attemptIdentity}`,
            error: requestValidation ? new ProviderRequestValidationError() : new Error(error),
            ...(!requestValidation ? retry : {}),
            ...(holdNow ? { holdNow: true } : {}),
          }
        ).catch((accountingError) => {
          log.error('Unable to persist execution recovery outcome', accountingError)
          return undefined
        })
      }
      if (resumed?.hasObligations)
        await this.notifyIfResumedRunStranded(
          error,
          counted,
          record,
          resumed.obligations,
          failure?.failureReason === 'recovery_held'
        )
    }
    return terminalized
  }

  /**
   * Whether this failed run was one the platform resumed after an interruption
   * and, if so, what slot claims and flow attempts the agent still holds.
   * Read-only and fail-open: a lookup error leaves the existing failure path
   * unchanged rather than blocking terminalization.
   */
  private async resumedRunFailureContext() {
    try {
      const { findResumedRun, findResumedRunObligations, hasResumedRunObligations } =
        await import('../services/execution/resumed-run-failure')
      if (!(await findResumedRun(this.id, this.agentId))) return null
      const obligations = await findResumedRunObligations(this.agentId)
      return { obligations, hasObligations: hasResumedRunObligations(obligations) }
    } catch (lookupError) {
      log.error('Unable to inspect a failed run for interruption recovery', lookupError)
      return null
    }
  }

  /**
   * A resumed run that failed with live obligations must never be left until
   * an unrelated timer (a slot expiry) fires. When the bounded retry wake was
   * not issued or cannot be delivered now, tell the manager or owner instead.
   */
  private async notifyIfResumedRunStranded(
    error: string,
    counted: boolean,
    record: import('../services/recovery/store').RecoveryRecord | undefined,
    obligations: import('../services/execution/resumed-run-failure').ResumedRunObligations,
    held = false
  ): Promise<void> {
    try {
      const { lastErrorLine, recoveryContinuationIsCurrent } = await import('../services/recovery/store')
      let reason: import('../services/execution/resumed-run-failure').StrandedResumedRunReason | null
      // Refused at pickup by a held recovery (including the requeue cap): not a known-cause refusal.
      if (held) reason = 'recovery-held'
      else if (!counted) reason = 'not-counted'
      else if (!record) reason = 'recovery-unrecorded'
      else if (record.state.state !== 'recovering') reason = 'recovery-held'
      else {
        const [wake] = await db
          .select({ id: inbox.id })
          .from(inbox)
          .where(
            and(
              eq(inbox.recipientId, this.agentId),
              eq(inbox.idempotencyKey, `recovery-startup:${record.id}:${record.version}`)
            )
          )
        reason = wake && (await recoveryContinuationIsCurrent(db, wake.id, this.agentId)) ? null : 'not-deliverable'
      }
      if (!reason) return
      const { notifyStrandedResumedRun } = await import('../services/execution/resumed-run-failure')
      await notifyStrandedResumedRun({
        agentId: this.agentId,
        executionId: this.id,
        error: lastErrorLine(error),
        reason,
        obligations,
        ...(record ? { recoveryId: record.id } : {}),
      })
    } catch (notifyError) {
      log.error('Unable to report a failed resumed run with live obligations', notifyError)
    }
  }

  /** Only called before runner startup has dispatched a model prompt. */
  async retryStartupFailure(error: unknown, admissionLease?: AdmissionLease): Promise<boolean> {
    const code = startupRetryCode(error)
    if (!code) return false
    const capacityWait = code === 'machine_capacity'
    const delays = startupRetryDelays(code)
    // Admission waiting is not a failed startup attempt. Keep the exact CAS/
    // lease fencing and a quiet poll deadline, but never consume the failure budget.
    if (capacityWait && capacityRefusalDetails(error).reason === 'unknown') return false
    let delayMs: number | undefined
    if (capacityWait) delayMs = capacityWaitDelay(this.startupCapacityWaitAt)
    else if (code === SANDBOX_PROVISION_BACKOFF_RETRY_CODE) {
      // Wait until the provisioner allows a new physical attempt, within this
      // execution's bounded number of startup retries.
      delayMs = this.startupRetryCount < delays.length ? provisionBackoffRetryDelayMs(error) : undefined
    } else if (code === SANDBOX_SSH_TIMEOUT_RETRY_CODE) {
      // Never land inside a provisioner backoff the timed-out attempt recorded.
      delayMs = sshTimeoutRetryDelayMs(error, this.startupRetryCount)
    } else delayMs = delays[this.startupRetryCount]
    if (delayMs === undefined) return false
    if (!capacityWait) delayMs = setupCooldownRetryDelayMs(error, delayMs)
    const requeued = await this.transitionTo(
      { kind: 'requeued', startupRetryDelayMs: delayMs, startupRetryMax: delays.length, capacityWait },
      { admissionLease }
    )
    if (!requeued) return false
    log.warn(
      capacityWait
        ? 'Waiting for host capacity before execution startup'
        : code === BOX_PORT_BUSY_RETRY_CODE
          ? "Retrying execution startup: the box's socket port is busy"
          : code === BOX_LOCK_TIMEOUT_RETRY_CODE
            ? 'Retrying execution startup: the box provisioning lock is busy'
            : code === BOX_HOST_MEMORY_PRESSURE_RETRY_CODE
              ? "Retrying execution startup: the box's machine is under memory pressure"
              : code === SANDBOX_PROVISION_BACKOFF_RETRY_CODE
                ? 'Retrying execution startup after the sandbox provision backoff window'
                : code === SANDBOX_SSH_TIMEOUT_RETRY_CODE
                  ? "Retrying execution startup: an SSH command to the box's machine timed out"
                  : code.startsWith('machine_')
                    ? "Retrying execution startup: the box's machine is not ready yet"
                    : 'Retrying execution startup after a transient database failure',
      {
        executionId: this.id,
        agentId: this.agentId,
        code,
        // The busy-port error carries systemd's own reason and the port holder.
        ...(code === BOX_PORT_BUSY_RETRY_CODE ? { reason: findInCauseChain(error, 'BoxPortBusyError')?.message } : {}),
        ...(code === BOX_HOST_MEMORY_PRESSURE_RETRY_CODE
          ? { reason: findInCauseChain(error, 'BoxHostMemoryPressureError')?.message }
          : {}),
        ...(code === SANDBOX_SSH_TIMEOUT_RETRY_CODE ? { cause: describeErrorCauseChain(error) } : {}),
        attempt: this.startupRetryCount,
        ...(capacityWait ? { capacityWait: true } : { maxRetries: delays.length }),
        retryAt: this.startupRetryAt?.toISOString(),
      }
    )
    return true
  }

  /**
   * Stop this execution (→ stopped, agent → idle).
   */
  async stop(admissionLease?: AdmissionLease): Promise<void> {
    await this.transitionTo({ kind: 'stopped' }, { admissionLease })
  }

  /**
   * Request stop (running → stopping). Worker will call stop() when ready.
   * Internal method - use requestStopWithSignal() from routes.
   *
   * Guarded on the row still being 'running': the caller decided from a status it read earlier,
   * and the turn may have finished, failed or been requeued since. An unguarded write would move
   * a finished execution back to 'stopping', where nothing ever settles it until it is reaped.
   * Returns false when the guard missed; this instance is then reloaded with the current row.
   */
  private async requestStop(): Promise<boolean> {
    const [row] = await db
      .update(executions)
      .set({ status: 'stopping' })
      .where(and(eq(executions.id, this.id), eq(executions.status, 'running')))
      .returning()
    if (!row) {
      await this.reload()
      return false
    }
    Object.assign(this, new Execution(row))
    eventEmitter.emit('execution.updated', { executionId: this.id, agentId: this.agentId, status: this.status })
    return true
  }

  /**
   * Ask the worker to abort the running tool calls without stopping the execution.
   * Returns false if execution is not running. `request` correlates the worker's answer
   * (`agent.tool-abort-answered`); see `abortTool` in services/agent/abort-tool.ts.
   */
  async abortToolWithSignal(request: { requestId?: string; expiresAt?: number } = {}): Promise<boolean> {
    if (this.status !== 'running') return false

    const { notify } = await import('../lib/infra/local-events')
    await notify(
      'agent_control',
      JSON.stringify({ action: 'abort-tool', agentId: this.agentId, executionId: this.id, ...request })
    )
    return true
  }

  /**
   * Stop an execution. Handles queued and running states.
   * Returns false if the execution is no longer active, including when the turn finished after the
   * caller read it; callers must not wait for a stop in that case.
   * @param options.releaseQueuedInterrupts - Send now: the worker takes the queued interrupts out of
   * the session before aborting, so the next turn delivers them after the interrupt notice.
   */
  async requestStopWithSignal(options: { releaseQueuedInterrupts?: boolean } = {}): Promise<boolean> {
    // A lost running → stopping guard reloads the row, so decide again from the fresh status. The
    // bound only matters if the turn keeps being requeued and restarted under us; after it the stop
    // is still signalled while the execution is active.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!isActiveExecutionStatus(this.status)) {
        return false
      }

      if (this.status === 'queued' || this.status === 'waiting-maintenance' || this.status === 'waiting-sandbox') {
        // Directly stop — no active session to notify
        await this.stop()
        return true
      }

      if (this.status !== 'running' || (await this.requestStop())) break
    }
    if (!isActiveExecutionStatus(this.status)) return false

    const { notify } = await import('../lib/infra/local-events')
    await notify(
      'agent_control',
      JSON.stringify({
        action: 'stop',
        agentId: this.agentId,
        executionId: this.id,
        ...(options.releaseQueuedInterrupts ? { releaseQueuedInterrupts: true } : {}),
      })
    )
    return true
  }

  /**
   * Supersede this execution (marks as completed when being replaced by a new execution).
   * Used when a waiting-input agent receives a new message that starts a fresh execution.
   * Does NOT update agent status (caller handles that separately).
   */
  async supersede(): Promise<void> {
    await this.transitionTo({ kind: 'superseded' })
  }

  /**
   * Force-stop this execution. Used to recover from stuck transitional states
   * (stopping) when the worker is unresponsive or has crashed.
   * Also works on running/queued executions as a last resort.
   * Sets status to 'failed' with an appropriate error message.
   */
  async forceStop(reason?: string): Promise<void> {
    await this.transitionTo({ kind: 'force-stopped', reason })
  }

  /**
   * Requeue this execution (→ queued).
   * Does NOT update agent status (caller handles that separately).
   * @param imageIds - Optional image IDs to merge into the execution.
   * TODO: why does this take imageIds?
   */
  async requeue(imageIds?: string[] | null, admissionLease?: AdmissionLease): Promise<void> {
    await this.transitionTo({ kind: 'requeued', imageIds }, { admissionLease })
  }

  /**
   * Park queued/running work only while this authoritative generation remains effective.
   * Lock hierarchy: maintenance -> execution -> admission reservation. Any path
   * acquiring both execution and reservation rows must keep this order.
   */
  async parkForMaintenance(
    generation: number,
    options?: { afterExecutionLocked?: (tx: TransactionHandle) => Promise<void> }
  ): Promise<boolean> {
    const updated = await db.transaction(async (tx) => {
      const locked = await maintenanceStore.readLocked(tx)
      if (!locked.state.effective || locked.state.generation !== generation) return undefined
      const [current] = await tx.select().from(executions).where(eq(executions.id, this.id)).for('update')
      if (!current) return undefined
      await options?.afterExecutionLocked?.(tx)
      const [reservation] = await tx
        .select()
        .from(executionAdmissionReservations)
        .where(eq(executionAdmissionReservations.executionId, this.id))
        .for('update')
      const [row] = await tx
        .update(executions)
        .set({
          status: 'waiting-maintenance',
          maintenanceGeneration: generation,
          maintenanceQueuedAt: locked.databaseNow,
          runnerClaimToken: null,
          runnerClaimGeneration: null,
          executionVersion: sql`${executions.executionVersion} + 1`,
        })
        .where(and(eq(executions.id, this.id), inArray(executions.status, ['queued', 'running'])))
        .returning()
      if (row) {
        if (reservation && !['released', 'revoked'].includes(reservation.state)) {
          const identityPredicates = ['queued', 'waiting-maintenance'].includes(reservation.state)
            ? [eq(executionAdmissionReservations.state, reservation.state)]
            : reservation.token !== null && reservation.claimEpoch !== null
              ? [
                  eq(executionAdmissionReservations.token, reservation.token),
                  eq(executionAdmissionReservations.claimEpoch, reservation.claimEpoch),
                ]
              : null
          if (!identityPredicates) throw new Error('ADMISSION_RESERVATION_IDENTITY_INCOMPLETE')
          const [revoked] = await tx
            .update(executionAdmissionReservations)
            .set({
              state: 'revoked',
              phase: 'none',
              operationId: null,
              resourceKey: null,
              updatedAt: locked.databaseNow,
            })
            .where(and(eq(executionAdmissionReservations.executionId, this.id), ...identityPredicates))
            .returning({ executionId: executionAdmissionReservations.executionId })
          if (!revoked) throw new Error('ADMISSION_RESERVATION_FENCE_LOST')
        }
        return row
      }
      const [duplicate] = await tx
        .select()
        .from(executions)
        .where(
          and(
            eq(executions.id, this.id),
            eq(executions.status, 'waiting-maintenance'),
            eq(executions.maintenanceGeneration, generation)
          )
        )
      return duplicate
    })
    if (!updated) return false
    Object.assign(this, new Execution(updated))
    const { concurrencyLimiter } = await import('../services/execution/concurrency-limiter-instance')
    concurrencyLimiter.release(this.id)
    eventEmitter.emit('execution.updated', {
      executionId: this.id,
      agentId: this.agentId,
      status: 'waiting-maintenance',
    })
    return true
  }

  /** Backward-compatible controller entry point, now durably parks instead of requeueing. */
  async requeueIfRunningForMaintenance(
    _generationGuard?: (tx: TransactionHandle) => Promise<boolean>
  ): Promise<boolean> {
    const generation = maintenanceStore.cachedGeneration()
    return this.parkForMaintenance(generation)
  }

  private async startupStoppedWithExactLease(lease: AdmissionLease | undefined): Promise<boolean> {
    if (!lease || lease.executionId !== this.id) return false
    return db.transaction(async (tx) => {
      const [current] = await tx
        .select({ status: executions.status })
        .from(executions)
        .where(
          and(
            eq(executions.id, this.id),
            eq(executions.runnerClaimToken, lease.token),
            eq(executions.runnerClaimGeneration, lease.generation)
          )
        )
      return current?.status === 'stopped' && (await isExactAdmissionLeaseTerminal(tx, lease))
    })
  }

  // ---------------------------------------------------------------------------
  // Run
  // ---------------------------------------------------------------------------

  /**
   * Run this execution.
   * This is the main entry point called by the worker, exclusively via
   * `services/execution/pickup.ts`'s `attemptPickup`, which has already won
   * the queued→running CAS (via `transitionTo`) before calling this — so,
   * unlike before B2, `run()` no longer attempts its own `start()`/CAS.
   * Requires the agent relation to be loaded (via setAgent or mustGetAgent).
   */
  async run(): Promise<void> {
    const { findHardInterruption, prepareRestartResume } = await import('../services/execution/startup-recovery')
    this.restartContext = await prepareRestartResume(this.id, this.agentId)
    const interruption = this.restartContext ? undefined : await findHardInterruption(this.id, this.agentId)
    this.interruption = interruption
    const { reserveSession, removeSessionForExecution } = await import('../services/execution/session-state')
    const removeOwnSession = () => removeSessionForExecution(this.agentId, this.id)

    if (!reserveSession(this.agentId, this.id)) {
      log.info(`Execution ${this.id} skipped because agent ${this.agentId} already has active capacity`)
      if (this.runnerClaimToken && this.runnerClaimGeneration !== null) {
        const [{ AdmissionReservationStore }, { admissionProcessIncarnation }] = await Promise.all([
          import('../services/maintenance/admission-reservation'),
          import('../services/maintenance/process-liveness'),
        ])
        await new AdmissionReservationStore('worker', admissionProcessIncarnation).revokeProvisionalClaim(
          this.id,
          this.runnerClaimToken,
          this.runnerClaimGeneration
        )
      }
      await this.fail('Execution session capacity reservation was refused', undefined, CAPACITY_REFUSAL_FAILURE)
      return
    }

    const agent = await this.mustGetAgent()

    try {
      const { recoveryRetryDelay, RecoveryHeldError } = await import('../services/recovery/store')
      const { EXECUTION_RECOVERY_OPERATION } = await import('../services/recovery/executions')
      if (interruption) {
        // Crash-loop cap: an execution cut off this many times may be what is stopping Core, so it
        // is not resumed again. It opens the native recovery hold before any runner or model work.
        const { requeueLimitReached, holdExecutionAtRequeueLimit } = await import('../services/execution/requeue-limit')
        if (requeueLimitReached(interruption.interruptionCount)) {
          let held: import('../services/recovery/store').RecoveryRecord
          try {
            held = await holdExecutionAtRequeueLimit({ agentId: this.agentId, interruption })
          } catch (holdError) {
            // Still refuse the run: a failure to open the hold must not become an ordinary
            // counted failure, whose retry wake would start a fresh execution with no count.
            log.error(`Could not open the requeue-limit hold for execution ${this.id}:`, holdError)
            throw new RecoveryHeldError()
          }
          throw await RecoveryHeldError.for(held)
        }
      }
      const retryDelay = await recoveryRetryDelay(
        { agentId: this.agentId, executionId: this.id },
        EXECUTION_RECOVERY_OPERATION
      )
      if (retryDelay) await Bun.sleep(retryDelay)
      await recoveryRetryDelay({ agentId: this.agentId, executionId: this.id }, EXECUTION_RECOVERY_OPERATION)
      // Ensure agent type is loaded
      await agent.mustGetAgentType()
      const { startRunnerTiming, logRunnerMilestone } = await import('../services/execution/runner-timing')
      const timing = startRunnerTiming({
        executionId: this.id,
        agentId: this.agentId,
        runnerType: safeRunnerTypeForTiming(agent),
      })
      logRunnerMilestone(timing, 'started')

      let runnerCreated = false
      try {
        // Dynamic import to avoid circular dependency
        const { createRunner } = await import('./agent-runners')
        const runner = await createRunner(agent, this)
        // Successful startup ends this capacity-wait episode. Clear before any
        // model prompt; a later recovery gets its own bounded waiting window.
        if (this.startupCapacityWaitAt) {
          await db
            .update(executions)
            .set({ startupCapacityWaitAt: null })
            .where(
              and(
                eq(executions.id, this.id),
                eq(executions.status, 'running'),
                eq(executions.executionVersion, this.executionVersion)
              )
            )
          this.startupCapacityWaitAt = null
        }
        runnerCreated = true
        ;(runner as { _timing?: typeof timing })._timing = timing
        await runner.run()
      } catch (err) {
        const { MaintenanceAdmissionPaused } = await import('../services/maintenance/admission')
        if (err instanceof MaintenanceAdmissionPaused) {
          removeOwnSession()
          await this.parkForMaintenance(err.generation)
          const { streamManager } = await import('../services/streaming/buffer')
          let buffer = streamManager.get(this.id)
          if (!buffer) buffer = streamManager.create(this.id)
          buffer.push({ type: 'execution_phase', phase: 'maintenance_queue' })
          buffer.close()
          return
        }
        const { getProvisionRecoveryDisposition } = await import('../services/sandbox/k8s/provision-failure')
        const { isSessionActive } = await import('../services/execution/session-state')
        const recoveryDisposition = getProvisionRecoveryDisposition(err)
        if (recoveryDisposition && !isSessionActive(this.agentId)) {
          removeOwnSession()
          const now = Date.now()
          try {
            const suspended = await this.transitionTo({
              kind: 'waiting-sandbox',
              recovery: {
                ...recoveryDisposition.provision,
                errorCode: recoveryDisposition.errorCode,
                retryAfterMs: recoveryDisposition.retryAfterMs,
                now: new Date(now),
              },
            })
            const { streamManager } = await import('../services/streaming/buffer')
            let buffer = streamManager.get(this.id)
            if (!buffer) buffer = streamManager.create(this.id)
            if (suspended) {
              await this.reload()
              if (this.status === 'waiting-sandbox') {
                buffer.push({ type: 'execution_phase', phase: 'sandbox_recovery_wait' })
                buffer.close()
              } else if (this.isTerminal) {
                buffer.close()
              }
            } else {
              await this.reload()
              if (this.isTerminal) buffer.close()
            }
          } catch (suspensionError) {
            log.warn('Failed to persist sandbox recovery wait', {
              executionId: this.id,
              agentId: this.agentId,
              code: recoveryDisposition.errorCode,
              errorName: suspensionError instanceof Error ? suspensionError.name : 'Error',
            })
          }
          return
        }

        let errorMsg = err instanceof Error ? err.message : String(err)
        removeOwnSession()
        const admissionLease = admissionLeaseFromError(err)
        const failedVersion = this.executionVersion
        const startupFailure = !runnerCreated || isExecutionStartupFailure(err)
        if (startupFailure && (await this.retryStartupFailure(err, admissionLease))) {
          const { streamManager } = await import('../services/streaming/buffer')
          const buffer = streamManager.get(this.id)
          buffer?.push({ type: 'system_message', text: startupRetryNotice(err) })
          buffer?.close()
          return
        }
        if (startupFailure && startupRetryCode(err)) {
          await this.reload()
          // A stop or newer pickup can win while startup unwinds. Exhausting
          // a retry budget must not terminalize that newer state.
          if (this.status !== 'running' || this.executionVersion !== failedVersion) return
          if (startupRetryCode(err) === 'machine_capacity') errorMsg = capacityWaitFailureNotice(err)
        }
        const { streamManager } = await import('../services/streaming/buffer')
        const closeStoppedStartup = async () => {
          if (!startupFailure || !(await this.startupStoppedWithExactLease(admissionLease))) return false
          streamManager.get(this.id)?.close()
          return true
        }
        if (await closeStoppedStartup()) return

        // Commit the fenced failure before presenting it. A stop can win between
        // the read above and this CAS; in that case close only this old stream.
        // A startup retry code that used up its schedule is always handed to
        // execution recovery, never terminalized silently: per code, recovery
        // either wakes a bounded retry of the retained request (a visible hold
        // once its budget is spent) or opens the visible hold at once, so the
        // stream never sits admitted and idle (startupRetryExhaustion).
        const retryCode = startupRetryCode(err)
        const exhaustion = startupFailure && retryCode ? startupRetryExhaustion(retryCode, err) : undefined
        const setupFailure = classifySetupFailure(err)
        // Record where setup stopped and the redacted cause chain, not only the
        // innermost message, so the next platform refusal is diagnosable.
        const phase = admissionEffectPhaseFromError(err)
        if (setupFailure.failureReason.startsWith('phase_') && phase && retryCode !== 'machine_capacity')
          errorMsg = describeSetupPhaseFailure(phase, err)
        const terminalized = await this.fail(errorMsg, admissionLease, setupFailure, {
          safeStartupRetry: startupFailure,
          ...(exhaustion ? { startupRetryExhausted: exhaustion } : {}),
          cause: err,
        })
        if (admissionLease && !terminalized) {
          if (await closeStoppedStartup()) return
          throw err
        }
        // The redacted cause chain leads the line so log search finds the real
        // cause even where the stack is truncated; the error keeps its stack.
        log.error(
          `Failed to spawn session for execution ${this.id} (${setupFailure.failureClass}/${setupFailure.failureReason}` +
            `${retryCode ? `, retry code ${retryCode} after ${this.startupRetryCount} startup retries` : ''}): ` +
            describeErrorCauseChain(err),
          err
        )
        let buffer = streamManager.get(this.id)
        if (!buffer) buffer = streamManager.create(this.id)
        buffer.push({ type: 'error', message: errorMsg })
        buffer.fail()
      }
    } catch (err) {
      removeOwnSession()
      const errorMsg = err instanceof Error ? err.message : String(err)
      const { RecoveryHeldError } = await import('../services/recovery/store')
      if (err instanceof RecoveryHeldError) {
        await this.fail(
          errorMsg,
          undefined,
          { failureClass: 'execution_failure', failureReason: 'recovery_held' },
          err.record ? { heldRecord: err.record } : undefined
        )
        return
      }
      log.error(`Failed to run agent (${agent.id}) execution ${this.id}:`, err)
      if (admissionLeaseFromError(err)) throw err
      await this.fail(errorMsg, undefined, classifySetupFailure(err), { cause: err })
    }
  }
}
