import { AsyncLocalStorage } from 'node:async_hooks'
import { and, asc, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { vmBoxProvisionAttempts as attempts, machineCapacityClaims } from '../../../db/schema'
import { MachineNotReadyError } from '../../machines/queries'
import { capacityRefusalDetails, startupRetryCode } from '../../execution/startup-retry'
import { withVmSetupLease, type VmSetupLeaseWait } from './setup-state'

const physicalGeneration = new AsyncLocalStorage<number>()

/** Physical owner only: followers and read-only reconnects own no host lane. */
export function currentVmProvisionAttemptId(): number | undefined {
  return physicalGeneration.getStore()
}

type Attempt = typeof attempts.$inferSelect
const activeProvision = new AsyncLocalStorage<string>()
// More than the 15-minute acquisition budget. Do not delete a result a waiter
// still needs, even if newer requests have already created another generation.
const RESULT_RETENTION_MS = 60 * 60_000

/** Process-local ownership, not all running rows: API and worker shut down independently. */
export class VmProvisionLifecycle {
  private readonly owned = new Set<number>()
  private stopping = false
  private readonly creating = new Set<Promise<void>>()

  assertRunning(): void {
    if (this.stopping) throw Object.assign(new Error('VM provisioning interrupted by shutdown'), { code: '57P01' })
  }

  async registerCreation<T extends { id: number }>(create: () => Promise<T>): Promise<T> {
    this.assertRunning()
    const pending = Promise.withResolvers<void>()
    this.creating.add(pending.promise)
    try {
      const row = await create()
      this.owned.add(row.id)
      if (this.stopping) {
        await this.interruptRows([row.id])
        this.owned.delete(row.id)
        this.assertRunning()
      }
      return row
    } finally {
      pending.resolve()
      this.creating.delete(pending.promise)
    }
  }

  release(id: number): void {
    this.owned.delete(id)
  }

  async interrupt(): Promise<void> {
    this.stopping = true
    // No new creates can start after stopping. Await already-issued inserts
    // before taking the final snapshot, or a clean exit could leave a running row.
    await Promise.all([...this.creating])
    await this.interruptRows([...this.owned])
  }

  private async interruptRows(ids: number[]): Promise<void> {
    if (!ids.length) return
    const now = new Date()
    await db
      .update(attempts)
      .set({
        status: 'failed',
        failureClass: 'interrupted',
        failureCount: 0,
        retryAt: now,
        completedAt: now,
      })
      .where(and(inArray(attempts.id, ids), eq(attempts.status, 'running')))
  }
}

export const vmProvisionLifecycle = new VmProvisionLifecycle()

export function provisionBackoffMs(failureCount: number): number {
  return Math.min(30_000 * 2 ** Math.min(Math.max(0, failureCount - 1), 5), 15 * 60_000)
}

/** Every {@link VmPostProvisionSetupError} is stored as `setup:<startup code>`, so
 * that repeated ones are recognized whatever caused them. */
const SETUP_FAILURE_PREFIX = 'setup:'

/** Physical provisioning succeeded, but setup must be retried under its own
 * durable invocation fence. Never turn this into a terminal physical failure. */
export class VmPostProvisionSetupError extends Error {
  /** The end of the cooldown, once the failure is recorded (see startup-retry.ts). */
  setupRetryAt?: Date
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Sandbox post-provision setup did not complete', { cause })
    this.name = 'VmPostProvisionSetupError'
  }
}

/** Sanitized shared failure: remote stderr and configuration stay in the owner
 * log/error, never in this table or the follower's public error. */
export class VmProvisionFailedError extends Error {
  /** Like {@link VmPostProvisionSetupError.setupRetryAt}, for a replayed setup failure. */
  setupRetryAt?: Date
  constructor(
    readonly sandboxId: string,
    readonly attemptId: number,
    readonly retryAt: Date | null,
    cause?: Error
  ) {
    super(
      `Sandbox ${sandboxId} provision attempt ${attemptId} failed; retry after ${retryAt?.toISOString() ?? 'placement refresh'}`,
      cause ? { cause } : undefined
    )
    this.name = 'VmProvisionFailedError'
  }
}

async function latestAttempt(sandboxId: string): Promise<Attempt | undefined> {
  const [row] = await db
    .select()
    .from(attempts)
    .where(eq(attempts.sandboxId, sandboxId))
    .orderBy(desc(attempts.id))
    .limit(1)
  return row
}

/** The class of the attempt before `current`. A capacity wait carries the count of
 * the attempt before it and did no work, so it is skipped. */
async function lastFailureBesidesCapacity(current: Attempt): Promise<string | null> {
  const [row] = await db
    .select({ failureClass: attempts.failureClass })
    .from(attempts)
    .where(
      and(
        eq(attempts.sandboxId, current.sandboxId),
        lt(attempts.id, current.id),
        sql`COALESCE(${attempts.failureClass}, '') NOT LIKE 'capacity:%'`
      )
    )
    .orderBy(desc(attempts.id))
    .limit(1)
  return row?.failureClass ?? null
}

function sharedFailure(row: Attempt): never {
  const retryCode =
    row.failureClass === 'abandoned' || row.failureClass === 'interrupted'
      ? 'sandbox_readiness_pending'
      : row.failureClass?.split(':')[1]
  const cause = new Error('Shared physical provisioning failed')
  if (row.failureClass?.startsWith('capacity:')) {
    cause.name = 'HostCapacityUnavailableError'
    Object.assign(cause, { result: row.capacityFailure ?? {} })
  } else if (retryCode === 'box_port_busy') cause.name = 'BoxPortBusyError'
  else if (retryCode === 'box_lock_timeout') cause.name = 'BoxLockTimeoutError'
  else if (retryCode === 'box_host_memory_pressure') cause.name = 'BoxHostMemoryPressureError'
  else if (retryCode === 'box_stop_unverified') cause.name = 'BoxStopUnverifiedError'
  else if (retryCode === 'box_bash_busy') cause.name = 'BoxBashBusyError'
  else if (retryCode === 'sandbox_readiness_pending') cause.name = 'SandboxReadinessPendingError'
  else if (retryCode?.startsWith('machine_')) {
    cause.name = 'MachineNotReadyError'
    Object.assign(cause, { machineStatus: retryCode.slice('machine_'.length) })
  } else if (retryCode) Object.assign(cause, { code: retryCode })
  if (row.failureClass?.startsWith('placement')) {
    throw new MachineNotReadyError(
      'Machine stopped accepting binds during shared ensure',
      startupRetryCode(cause)?.startsWith('machine_') ? retryCode!.slice('machine_'.length) : undefined
    )
  }
  // Only the allowlisted structured startup code survives; never raw names,
  // messages or stderr. This preserves existing DB/machine/busy-port retries.
  const failure = new VmProvisionFailedError(
    row.sandboxId,
    row.id,
    row.retryAt,
    startupRetryCode(cause) ? cause : undefined
  )
  if (row.failureClass?.startsWith(SETUP_FAILURE_PREFIX) && row.retryAt) failure.setupRetryAt = row.retryAt
  throw failure
}

/**
 * Cross-PROCESS single flight, not just a mutex. Snapshot before waiting for the
 * existing lifecycle lease, then consume that generation's immutable result.
 * The successful follower only attaches its own transport; it never provisions.
 *
 * Uses short main-pool queries and ONE existing direct-session setup lease. No
 * open DB transaction spans SSH, no pooled session advisory lock, and no second
 * dedicated connection is acquired inside the lease. Acquisition cancellation
 * never cancels another owner's callback. Once owned, await work/cleanup fully:
 * racing a callback timeout would release exclusion while SSH still mutates.
 */
export async function coalesceVmProvision<T>(
  sandboxId: string,
  provision: () => Promise<T>,
  join: () => Promise<T>,
  options: {
    wait?: VmSetupLeaseWait
    lifecycle?: VmProvisionLifecycle
    withLease?: (fn: (assertOwned?: () => void) => Promise<T>) => Promise<T>
  } = {}
): Promise<T> {
  const lifecycle = options.lifecycle ?? vmProvisionLifecycle
  lifecycle.assertRunning()
  const nested = activeProvision.getStore()
  if (nested) throw new Error(`Nested VM provisioning is not supported (${nested} -> ${sandboxId})`)
  options.wait?.signal?.throwIfAborted()
  const before = await latestAttempt(sandboxId)
  const withLease: NonNullable<typeof options.withLease> =
    options.withLease ?? ((fn) => withVmSetupLease(sandboxId, fn, options.wait))
  return withLease((assertOwned) =>
    activeProvision.run(sandboxId, async () => {
      lifecycle.assertRunning()
      // Join the observed running generation (or first since entry). Successful
      // results are immutable; stale failures defer to subsequent recovery.
      let [joined] = await db
        .select()
        .from(attempts)
        .where(
          and(
            eq(attempts.sandboxId, sandboxId),
            before?.status === 'running' ? eq(attempts.id, before.id) : gt(attempts.id, before?.id ?? 0)
          )
        )
        .orderBy(asc(attempts.id))
        .limit(1)
      let latest = await latestAttempt(sandboxId)
      assertOwned?.()
      if (latest?.status === 'running') {
        // We now own the same authoritative session lock, so the old Core owner
        // died/lost its connection. This holder can recover immediately without
        // spending execution retries on a cooldown: it owns the authoritative lock.
        // A remote script may still run: its host flock remains the final fence.
        const failureCount = 0
        const abandonedAt = new Date()
        const [abandoned] = await db
          .update(attempts)
          .set({
            status: 'failed',
            failureClass: 'abandoned',
            failureCount,
            retryAt: abandonedAt,
            completedAt: abandonedAt,
          })
          .where(and(eq(attempts.id, latest.id), eq(attempts.status, 'running')))
          .returning()
        if (abandoned) {
          latest = abandoned
          if (joined?.id === abandoned.id) joined = abandoned
        } else {
          // A lost owner may have finished before its disconnect was observed.
          // Never replace an already-terminal result with abandonment.
          latest = await latestAttempt(sandboxId)
          if (joined) [joined] = await db.select().from(attempts).where(eq(attempts.id, joined.id))
        }
      }
      if (joined) {
        if (joined.status === 'succeeded') return join()
        const newerSuccess = latest?.status === 'succeeded' && latest.id > joined.id
        const expired = joined.status === 'failed' && joined.retryAt && joined.retryAt.getTime() <= Date.now()
        if (!expired && !newerSuccess) sharedFailure(joined)
        // A delayed failed follower must not mask subsequent recovery or
        // renew an already-expired failure. We still hold the lifecycle lease.
        if (latest?.status === 'succeeded') return join()
      }
      if (latest?.status === 'failed' && latest.retryAt && latest.retryAt.getTime() > Date.now()) sharedFailure(latest)

      const current = await lifecycle.registerCreation(async () => {
        const [row] = await db
          .insert(attempts)
          .values({
            sandboxId,
            failureCount: latest?.status === 'failed' ? latest.failureCount : 0,
          })
          .returning()
        return row!
      })
      try {
        lifecycle.assertRunning()
        assertOwned?.()
        const value = await physicalGeneration.run(current.id, provision)
        lifecycle.assertRunning()
        assertOwned?.()
        const published = await db
          .update(attempts)
          .set({ status: 'succeeded', completedAt: new Date() })
          .where(and(eq(attempts.id, current!.id), eq(attempts.status, 'running')))
          .returning({ id: attempts.id })
        if (!published.length) throw new Error(`VM provision lost generation ownership for ${sandboxId}`)
        return value
      } catch (error) {
        try {
          lifecycle.assertRunning()
        } catch (interrupted) {
          await lifecycle.interrupt()
          throw interrupted
        }
        // The bind/reaper placement race occurs BEFORE provisioning and is safe
        // for the existing one-shot re-placement loop to retry immediately.
        const placement = error instanceof MachineNotReadyError
        const setup = error instanceof VmPostProvisionSetupError
        const retryCode = startupRetryCode(error)
        const capacityWait = retryCode === 'machine_capacity'
        // A first setup failure is retried at once. One that repeats waits longer
        // each time, like a physical failure, without inheriting its count.
        const repeatedSetup =
          setup && (await lastFailureBesidesCapacity(current))?.startsWith(SETUP_FAILURE_PREFIX) === true
        // Stop proof has not started physical provisioning; do not inherit an
        // old physical failure streak that would outlive its execution budget.
        const failureCount = capacityWait
          ? current.failureCount
          : placement || (setup && !repeatedSetup)
            ? 0
            : retryCode === 'box_stop_unverified'
              ? 1
              : current!.failureCount + 1
        // One reading of the clock, so that a retry never lies before the completion.
        const completedAt = new Date()
        const retryAt = placement
          ? null
          : new Date(
              completedAt.getTime() + (failureCount === 0 || capacityWait ? 0 : provisionBackoffMs(failureCount))
            )
        assertOwned?.()
        await db
          .update(attempts)
          .set({
            status: 'failed',
            failureClass: capacityWait
              ? 'capacity:machine_capacity'
              : setup
                ? `${SETUP_FAILURE_PREFIX}${retryCode ?? 'sandbox_readiness_pending'}`
                : placement
                  ? `placement${retryCode ? `:${retryCode}` : ''}`
                  : retryCode
                    ? `retry:${retryCode}`
                    : 'provision',
            failureCount,
            capacityFailure: capacityWait ? capacityRefusalDetails(error) : null,
            retryAt,
            completedAt,
          })
          .where(and(eq(attempts.id, current!.id), eq(attempts.status, 'running')))
        // The turn that ran this setup waits the cooldown out like the others.
        if (setup && !capacityWait && retryAt) error.setupRetryAt = retryAt
        throw error
      } finally {
        lifecycle.release(current!.id)
        // Only this leased box's old terminal generations. Never fail an ensure
        // just because opportunistic retention cleanup could not run.
        try {
          assertOwned?.()
          await db.delete(attempts).where(
            and(
              eq(attempts.sandboxId, sandboxId),
              lt(attempts.completedAt, new Date(Date.now() - RESULT_RETENTION_MS)),
              sql`NOT EXISTS (SELECT 1 FROM ${machineCapacityClaims}
                  WHERE ${machineCapacityClaims.provisionAttemptId} = ${attempts.id})`
            )
          )
        } catch {
          /* Session loss or optional retention failure must not mask the outcome. */
        }
      }
    })
  )
}
