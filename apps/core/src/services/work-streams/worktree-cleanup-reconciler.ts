import { resolveWorktreeAttachments } from './worktree-cleanup-attachments'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { and, eq, inArray, isNull, lte, sql, asc } from 'drizzle-orm'
import { db, squads, workStreams, workStreamWorktrees, worktreeCleanupJobs } from '../../db'
import { WorkStream } from '../../entities/WorkStream'
import { InboxMessage } from '../../entities/InboxMessage'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { claimWorktreeCleanup, dependentCleanupHolders } from './worktree-cleanup-store'
import {
  removeOwnedWorktree,
  reconcileWorktreeRemoval,
  resolveWorktreeEvidence,
  type WorktreeRemovalInput,
} from './worktree-cleanup-runtime'
import {
  cleanupDeliveryMode,
  verifyWorktreeCleanupDelivery,
  WorktreeDeliveryUnprovenError,
} from './worktree-cleanup-delivery'
import type { RepositoryExec } from './repository-setup'
import { classifyCleanupHold, nextCleanupHoldClocks, shouldNotifyCleanupHold } from './worktree-cleanup-notice'
import { CLEANUP_REASON, deliveryNotProven, RECOVERY_STOPPED } from './worktree-cleanup-reasons'

const log = createLogger('worktree-cleanup')
type Job = typeof worktreeCleanupJobs.$inferSelect
export interface CleanupDependencies {
  execForSquad(squadId: string): Promise<RepositoryExec>
  verify(input: Parameters<typeof verifyWorktreeCleanupDelivery>[0], exec: RepositoryExec): Promise<string>
  notify(id: string): Promise<void>
}

/** Capped retry delay; no timer or noisy per-job polling process is created. */
export function cleanupRetryDelay(attempts: number): number {
  return Math.min(3_600_000, 15_000 * 2 ** Math.min(8, Math.max(0, attempts)))
}

const defaults: CleanupDependencies = {
  async execForSquad(squadId) {
    const { ensureSquadSandbox } = await import('../sandbox/ensure')
    const { getSandboxManager } = await import('../sandbox/factory')
    const { Squad } = await import('../../entities/Squad')
    await ensureSquadSandbox(squadId)
    const manager = getSandboxManager()
    return async (args) => (await manager.exec(Squad.getSandboxId(squadId), args)).toString()
  },
  async verify(input, exec) {
    const { codeHostingRegistry } = await import('../integrations/code-hosting')
    return verifyWorktreeCleanupDelivery(input, exec, codeHostingRegistry)
  },
  notify: notifyCleanupBlocker,
}

async function reschedule(job: Job, status: Job['status'], reason: string): Promise<void> {
  await db
    .update(worktreeCleanupJobs)
    .set({
      status,
      reason,
      attempts: job.attempts + 1,
      nextAttemptAt: new Date(Date.now() + cleanupRetryDelay(job.attempts)),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(worktreeCleanupJobs.workStreamId, job.workStreamId),
        eq(worktreeCleanupJobs.status, job.status),
        eq(worktreeCleanupJobs.generation, job.generation),
        job.operationId ? eq(worktreeCleanupJobs.operationId, job.operationId) : isNull(worktreeCleanupJobs.operationId)
      )
    )
}

/** Matches claimWorktreeCleanup's own dependency deferral: same status, reason and one-minute
 * retry, and no attempt counted, so a dependent wait looks the same wherever it was observed. */
async function deferForDependents(job: Job, reason: string): Promise<void> {
  await db
    .update(worktreeCleanupJobs)
    .set({ status: 'deferred', reason, nextAttemptAt: new Date(Date.now() + 60_000), updatedAt: new Date() })
    .where(
      and(
        eq(worktreeCleanupJobs.workStreamId, job.workStreamId),
        eq(worktreeCleanupJobs.status, job.status),
        eq(worktreeCleanupJobs.generation, job.generation),
        isNull(worktreeCleanupJobs.operationId)
      )
    )
}

/** Maximum total claim/recovery observations before automatic recovery stops.
 * Historical attempts include preflight deferrals and receipt replays, not deletions.
 * Old high-count operations get one non-destructive reconciliation, then block. */
export const MAX_CLEANUP_RECOVERY_ATTEMPTS = 5
function recoveryIsBlocked(job: Pick<Job, 'status' | 'reason'>): boolean {
  return ['error', 'removing'].includes(job.status) && Boolean(job.reason?.startsWith(RECOVERY_STOPPED))
}

/** Explicit recovery never starts an unclaimed cleanup or a new removal. The runtime
 * may finish an already-run removal's leftovers once it proves them regenerable. */
export async function reconcileWorktreeCleanupOperation(
  id: string,
  dependencies: Partial<CleanupDependencies> = {}
): Promise<void> {
  return processWorktreeCleanup(id, dependencies, { reconcileOnly: true })
}

/** Only a fresh transactional claim dispatches removal. Recovery never redelivers
 * deletion; terminal proofs and uncertainty keep their original operation identity. */
export async function processWorktreeCleanup(
  id: string,
  dependencies: Partial<CleanupDependencies> = {},
  options: { reconcileOnly?: boolean } = {}
): Promise<void> {
  const deps = { ...defaults, ...dependencies }
  const [job] = await db.select().from(worktreeCleanupJobs).where(eq(worktreeCleanupJobs.workStreamId, id))
  const stream = await WorkStream.find(id)
  if (!job || !stream || ['succeeded', 'skipped', 'retained'].includes(job.status)) return
  if (recoveryIsBlocked(job) && !options.reconcileOnly) return
  if (options.reconcileOnly && !job.operationId && job.status !== 'removing') return
  let input: WorktreeRemovalInput | null = job.removalInput
  try {
    if (job.status === 'removing' && !job.operationId) {
      // An incomplete legacy claim is not a fresh cleanup intent. Preserve the
      // removing fence even though no exact remote operation can be reconciled.
      await reschedule(
        job,
        'removing',
        RECOVERY_STOPPED + 'Removal operation identity is missing; keep the reuse fence.'
      )
      return
    }
    if (!job.operationId) {
      if (stream.status !== 'done' || stream.pause || !stream.autoCleanupWorktree) {
        await reschedule(job, 'skipped', 'Cleanup is disabled or this work stream is not delivered')
        return
      }
      const [registered] = await db.select().from(workStreamWorktrees).where(eq(workStreamWorktrees.workStreamId, id))
      if (!registered) {
        await reschedule(
          job,
          'skipped',
          'No platform-created dedicated worktree; nothing is eligible for automatic removal'
        )
        return
      }
      const git = stream.metadata.git as Record<string, unknown> | undefined
      if ((['worktree', 'repository', 'branch'] as const).some((key) => git?.[key] !== registered.ownership[key])) {
        await reschedule(
          job,
          'deferred',
          'Current git bindings do not match the owned worktree. Use ficus workstream cleanup inspect ' +
            id +
            '; cleanup retain can stop retries before any removal starts.'
        )
        return
      }
      if (!job.deliveredHead) {
        await reschedule(job, 'skipped', 'No authoritative delivered head was captured; retain this worktree')
        return
      }
      // A dependent wait can last days, so read the dependents before any sandbox or code-host
      // call, in the claim's order. This only saves work: finding none proves nothing, and
      // claimWorktreeCleanup still checks them under the squad and stream locks before removal.
      const holders = await dependentCleanupHolders(id, stream.squadId)
      const dependentReason = holders.live.length
        ? CLEANUP_REASON.liveDependent
        : holders.unsettled.length
          ? CLEANUP_REASON.dependentFlows
          : null
      if (dependentReason) {
        await deferForDependents(job, dependentReason)
        return
      }
      const exec = await deps.execForSquad(stream.squadId)
      const head = await deps.verify(
        {
          metadata: stream.metadata,
          mode: cleanupDeliveryMode(stream),
          deliveredHead: job.deliveredHead,
          repository: registered.ownership.repository,
          squadId: stream.squadId,
          ...(registered.ownership.baseBranch ? { baseBranch: registered.ownership.baseBranch } : {}),
        },
        exec
      )
      const others = await db
        .select({ id: workStreams.id, metadata: workStreams.metadata })
        .from(workStreams)
        .where(eq(workStreams.squadId, stream.squadId))
      const attachments = await resolveWorktreeAttachments(
        exec,
        registered.ownership.workspace,
        others.filter((other) => other.id !== id)
      )
      const evidence = await resolveWorktreeEvidence(exec, registered.ownership, stream.files)
      input = await claimWorktreeCleanup(id, {
        generation: job.generation,
        ownership: registered.ownership,
        head,
        metadata: stream.metadata,
        attachments,
        evidence,
      })
      if (!input) return
    } else if (!input || input.operationId !== job.operationId) {
      await reschedule(
        job,
        'error',
        RECOVERY_STOPPED + 'Persisted removal identity is incomplete; do not reuse the worktree.'
      )
      return
    }
    if (job.operationId) {
      const [registered] = await db.select().from(workStreamWorktrees).where(eq(workStreamWorktrees.workStreamId, id))
      const git = stream.metadata.git as Record<string, unknown> | undefined
      if (
        !registered ||
        !isDeepStrictEqual(registered.ownership, input!.ownership) ||
        (['worktree', 'repository', 'branch'] as const).some((key) => git?.[key] !== registered.ownership[key])
      ) {
        await reschedule(
          job,
          'error',
          RECOVERY_STOPPED + 'Original ownership or current binding is unproven; keep the reuse fence.'
        )
        return
      }
    }
    const exec = await deps.execForSquad(stream.squadId)
    const receipt = job.operationId
      ? await reconcileWorktreeRemoval(exec, input!)
      : await removeOwnedWorktree(exec, input!)
    const uncertain = receipt.status === 'uncertain' || receipt.status === 'failed'
    const blocked = uncertain && (recoveryIsBlocked(job) || job.attempts + 1 >= MAX_CLEANUP_RECOVERY_ATTEMPTS)
    const recoveredRetention =
      receipt.status === 'retained' && (Boolean(job.operationId) || receipt.reconciled === true)
    await db
      .update(worktreeCleanupJobs)
      .set({
        status:
          receipt.status === 'succeeded'
            ? 'succeeded'
            : recoveredRetention
              ? 'retained'
              : receipt.status === 'retained'
                ? 'deferred'
                : blocked
                  ? 'error'
                  : 'removing',
        reason: blocked
          ? RECOVERY_STOPPED + receipt.reason + ' Use cleanup reconcile for another non-destructive observation.'
          : receipt.reason,
        // New claims already counted this attempt; receipt recovery must also advance backoff.
        attempts: sql`${worktreeCleanupJobs.attempts} + ${job.operationId ? 1 : 0}`,
        ...(receipt.status === 'retained' && !recoveredRetention ? { operationId: null, removalInput: null } : {}),
        nextAttemptAt: new Date(Date.now() + cleanupRetryDelay(job.attempts)),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(worktreeCleanupJobs.workStreamId, id),
          eq(worktreeCleanupJobs.generation, job.generation),
          inArray(worktreeCleanupJobs.status, ['pending', 'deferred', 'removing', 'error']),
          eq(worktreeCleanupJobs.operationId, input!.operationId)
        )
      )
  } catch (error) {
    // Never expose raw remote output, paths to secrets, or provider credentials. Delivery refusals
    // carry only fixed, sanitized reasons, so those are surfaced; anything else stays generic.
    const [current] = await db.select().from(worktreeCleanupJobs).where(eq(worktreeCleanupJobs.workStreamId, id))
    if (
      current &&
      current.generation === job.generation &&
      current.operationId === (input?.operationId ?? job.operationId) &&
      !['succeeded', 'skipped', 'retained'].includes(current.status)
    ) {
      const unknown = current.status === 'removing' || Boolean(current.operationId)
      const blocked = recoveryIsBlocked(current) || (unknown && current.attempts + 1 >= MAX_CLEANUP_RECOVERY_ATTEMPTS)
      await reschedule(
        current,
        blocked ? 'error' : unknown ? 'removing' : 'deferred',
        unknown
          ? blocked
            ? RECOVERY_STOPPED +
              'Runtime reconciliation is unverified; keep the reuse fence. Use cleanup reconcile for another non-destructive observation.'
            : CLEANUP_REASON.noTerminalReceipt
          : error instanceof WorktreeDeliveryUnprovenError
            ? deliveryNotProven(error.message)
            : CLEANUP_REASON.verificationUnavailable
      )
    }
    log.debug('Cleanup deferred', { workStreamId: id, errorName: error instanceof Error ? error.name : 'unknown' })
  } finally {
    eventEmitter.emit('workStream.updated', { workStreamId: id, squadId: stream.squadId })
    await deps.notify(id).catch(() => log.warn('Cleanup blocker notification deferred', { workStreamId: id }))
  }
}

/** Startup + periodic outbox reconciliation also covers missed shutdown events. */
export async function reconcileWorktreeCleanup(): Promise<void> {
  const due = await db
    .select({ id: worktreeCleanupJobs.workStreamId })
    .from(worktreeCleanupJobs)
    .where(
      and(
        inArray(worktreeCleanupJobs.status, ['pending', 'deferred', 'removing', 'error']),
        sql`NOT (${worktreeCleanupJobs.status} IN ('error', 'removing') AND coalesce(${worktreeCleanupJobs.reason}, '') LIKE ${RECOVERY_STOPPED + '%'})`,
        lte(worktreeCleanupJobs.nextAttemptAt, sql`clock_timestamp()`)
      )
    )
    .orderBy(asc(worktreeCleanupJobs.nextAttemptAt))
    .limit(20)
  for (const row of due) {
    try {
      await processWorktreeCleanup(row.id)
    } catch {
      log.warn('Cleanup reconciliation unavailable', { workStreamId: row.id })
    }
  }
}

async function notifyCleanupBlocker(id: string): Promise<void> {
  const [row] = await db
    .select({ stream: workStreams, job: worktreeCleanupJobs, managerId: squads.managerAgentId })
    .from(workStreams)
    .innerJoin(worktreeCleanupJobs, eq(worktreeCleanupJobs.workStreamId, workStreams.id))
    .innerJoin(squads, eq(squads.id, workStreams.squadId))
    .where(eq(workStreams.id, id))
  if (!row) return
  const { job } = row
  // Expected waits stay quiet; transient and dependent holds speak only once they have lasted
  // their limit. See classifyCleanupHold for which reasons fall where.
  const next = nextCleanupHoldClocks(job)
  const clocks = Object.keys(next).length ? next : null
  if (!isDeepStrictEqual(clocks, job.holdClocks ?? null))
    await db
      .update(worktreeCleanupJobs)
      .set({ holdClocks: clocks })
      .where(
        and(
          eq(worktreeCleanupJobs.workStreamId, id),
          eq(worktreeCleanupJobs.generation, job.generation),
          eq(worktreeCleanupJobs.status, job.status),
          job.reason === null ? isNull(worktreeCleanupJobs.reason) : eq(worktreeCleanupJobs.reason, job.reason)
        )
      )
  if (!job.reason || !shouldNotifyCleanupHold(job, next)) return
  const recipientId = row.stream.ownerAgentId ?? row.managerId
  if (!recipientId) return
  // A dependent wait names what holds the worktree, so the recipient knows what to cancel,
  // finish or retain. A different set of dependents is a new notice. The clock is per reason,
  // not per dependent, so the notice says how long the worktree has been held, not how long
  // each named dependent has held it.
  let heldBy = ''
  let holderIds = ''
  if (classifyCleanupHold(job) === 'dependent') {
    const holders = await dependentCleanupHolders(id, row.stream.squadId)
    const list = job.reason === CLEANUP_REASON.liveDependent ? holders.live : holders.unsettled
    holderIds = list
      .map((holder) => holder.id)
      .sort()
      .join(',')
    const since = next.dependent?.since
    heldBy = list.length
      ? (since
          ? `\nDependents have held this worktree since ${since} (${Math.floor((Date.now() - Date.parse(since)) / 3_600_000)} hours); a stream named below may have joined later.`
          : '') +
        '\nHeld by: ' +
        list
          .map(
            (holder) =>
              `work stream ${holder.id} (${holder.status}${job.reason === CLEANUP_REASON.dependentFlows ? ', flow attempts not settled' : ''}): ${holder.title.slice(0, 80)}`
          )
          .join('; ')
      : ''
  }
  const digest = createHash('sha256')
    .update(holderIds ? `${job.reason}\n${holderIds}` : job.reason)
    .digest('hex')
  await InboxMessage.sendOnce(
    {
      recipientType: 'agent',
      recipientId,
      senderType: 'system',
      wakeEligible: true,
      subject: `Worktree cleanup retained: ${row.stream.title.slice(0, 80)}`,
      content: `Delivered work stream ${id} remains done.\nCleanup: ${job.status}. ${job.reason}${heldBy}\nInspect: ficus workstream cleanup inspect ${id}\nReconcile (never starts a new removal): ficus workstream cleanup reconcile ${id}\nRetain (no deletion; rejected while removal is in flight): ficus workstream cleanup retain ${id}`,
      metadata: { source: 'worktree-cleanup', workStreamId: id, squadId: row.stream.squadId },
    },
    `worktree-cleanup:${id}:${digest}`
  )
}
