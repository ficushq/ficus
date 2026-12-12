import { borrowedWorkflowAgentIds } from '../workflows/legacy-assignment-receipt'
import { borrowedWorkflowActorSql } from '../workflows/membership-sql'
import type { WorkStreamExecutionContext } from '../../db/schema'
import {
  resolveWorktreeAttachments,
  worktreeAttachmentPaths,
  type ResolvedWorktreeAttachment,
} from './worktree-cleanup-attachments'
import { posix as path } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import {
  db,
  squads,
  workStreams,
  workStreamWorktrees,
  worktreeCleanupJobs,
  executions,
  workflowBindings,
  workStreamFlowRuns,
} from '../../db'
import { acquireAgentQueueLock } from '../execution/agent-admission'
import { ACTIVE_EXECUTION_STATUSES } from '../execution/status'
import type { WorktreeOwnership } from './repository-setup'
import type { WorktreeEvidence, WorktreeRemovalInput } from './worktree-cleanup-runtime'
import { CLEANUP_REASON } from './worktree-cleanup-reasons'

export function cleanupDeliveryBinding(metadata: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    ['git', 'codeHost', 'github'].filter((key) => metadata[key] !== undefined).map((key) => [key, metadata[key]])
  )
}

export function referencesOwnedWorktree(metadata: Record<string, unknown>, ownership: WorktreeOwnership): boolean {
  const git = metadata.git as Record<string, unknown> | undefined
  return ['worktree', 'repository'].some((key) => {
    const candidate = git?.[key]
    if (typeof candidate !== 'string') return false
    const resolved = path.resolve(ownership.workspace, candidate)
    // Sharing the primary repository is normal. Using the reclaimable tree as
    // a source repository is not: its removal would break the other binding.
    return (
      resolved === ownership.worktree ||
      resolved.startsWith(`${ownership.worktree}/`) ||
      (key === 'worktree' && ownership.worktree.startsWith(`${resolved}/`))
    )
  })
}

function flowRunUnsettled(state: (typeof workStreamFlowRuns.$inferSelect)['state']): boolean {
  return state.attempts.some((attempt) => attempt.status === 'running') || Boolean(state.pendingStarts?.length)
}

export interface CleanupHolder {
  id: string
  title: string
  status: string
}

/** The dependents holding a delivered worktree, read the way claimWorktreeCleanup checks them:
 * the live ones, and the done ones whose flow attempts or pending starts have not settled. */
export async function dependentCleanupHolders(
  id: string,
  squadId: string
): Promise<{ live: CleanupHolder[]; unsettled: CleanupHolder[] }> {
  const dependents = (
    await db
      .select({
        id: workStreams.id,
        title: workStreams.title,
        status: workStreams.status,
        dependsOn: workStreams.dependsOn,
      })
      .from(workStreams)
      .where(eq(workStreams.squadId, squadId))
  )
    .filter((other) => other.id !== id && (other.dependsOn ?? []).includes(id))
    .map((other) => ({ id: other.id, title: other.title, status: other.status }))
  const done = dependents.filter((other) => other.status === 'done')
  const runs = done.length
    ? await db
        .select({ workStreamId: workStreamFlowRuns.workStreamId, state: workStreamFlowRuns.state })
        .from(workStreamFlowRuns)
        .where(
          inArray(
            workStreamFlowRuns.workStreamId,
            done.map((other) => other.id)
          )
        )
    : []
  const unsettled = new Set(runs.filter((run) => flowRunUnsettled(run.state)).map((run) => run.workStreamId))
  return {
    live: dependents.filter((other) => !['done', 'canceled'].includes(other.status)),
    unsettled: done.filter((other) => unsettled.has(other.id)),
  }
}

/** Only this transaction grants destructive dispatch. Shared squad locking protects
 * registered attachments; per-agent queue locks serialize the associated starts.
 * Unrelated agents never participate in the fence. */
export async function claimWorktreeCleanup(
  id: string,
  verified: {
    generation: string
    ownership: WorktreeOwnership
    head: string
    metadata: Record<string, unknown>
    attachments?: ResolvedWorktreeAttachment[]
    evidence?: WorktreeEvidence
  }
): Promise<WorktreeRemovalInput | null> {
  const [before] = await db.select({ squadId: workStreams.squadId }).from(workStreams).where(eq(workStreams.id, id))
  if (!before) return null
  return db.transaction(async (tx) => {
    await tx.select({ id: squads.id }).from(squads).where(eq(squads.id, before.squadId)).for('update')
    const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, id)).for('update')
    const [job] = await tx
      .select()
      .from(worktreeCleanupJobs)
      .where(eq(worktreeCleanupJobs.workStreamId, id))
      .for('update')
    if (job && job.generation !== verified.generation) return null
    if (!stream || !job || !['pending', 'deferred', 'error'].includes(job.status) || job.operationId) return null
    const defer = async (reason: string, status: 'deferred' | 'skipped' = 'deferred') => {
      await tx
        .update(worktreeCleanupJobs)
        .set({ status, reason, nextAttemptAt: new Date(Date.now() + 60_000), updatedAt: new Date() })
        .where(eq(worktreeCleanupJobs.workStreamId, id))
      return null
    }
    if (stream.status !== 'done' || stream.pause)
      return defer('Only delivered, unpaused work streams are eligible', 'skipped')
    if (!stream.autoCleanupWorktree) return defer('Worktree retention is enabled', 'skipped')
    const metadata = stream.metadata as Record<string, unknown>
    // The squad/stream locks serialize every supported files update with claim.
    // Unresolved legacy JSON and changes since runtime observation fail closed.
    if (
      !Array.isArray(stream.files) ||
      (stream.files.length && !isDeepStrictEqual(stream.files, verified.evidence?.files)) ||
      (!stream.files.length && verified.evidence)
    )
      return defer(CLEANUP_REASON.evidenceIdentity)
    const [registered] = await tx.select().from(workStreamWorktrees).where(eq(workStreamWorktrees.workStreamId, id))
    if (!registered) return defer('No platform-created worktree ownership record', 'skipped')
    if (
      !isDeepStrictEqual(registered.ownership, verified.ownership) ||
      job.deliveredHead !== verified.head ||
      !/^[a-f0-9]{40}$/.test(verified.head) ||
      !isDeepStrictEqual(cleanupDeliveryBinding(metadata), cleanupDeliveryBinding(verified.metadata)) ||
      !isDeepStrictEqual(job.deliveryMetadata, cleanupDeliveryBinding(verified.metadata))
    )
      return defer('Delivery or registered repository bindings changed; retain for inspection')
    const git = metadata.git as Record<string, unknown> | undefined
    if (
      git?.worktree !== registered.ownership.worktree ||
      git?.repository !== registered.ownership.repository ||
      git?.branch !== registered.ownership.branch
    )
      return defer('Current git bindings do not match the owned worktree')
    const otherStreams = await tx.select().from(workStreams).where(eq(workStreams.squadId, stream.squadId))
    if (
      otherStreams.some(
        (other) =>
          other.id !== id && referencesOwnedWorktree(other.metadata as Record<string, unknown>, registered.ownership)
      )
    )
      return defer('Another work stream is attached to this worktree')
    // Dependency edges are durable history, not permanent resource attachments.
    // The squad lifecycle lock keeps these statuses/attempts stable through claim.
    const dependents = otherStreams.filter((other) => other.id !== id && (other.dependsOn ?? []).includes(id))
    if (dependents.some((other) => !['done', 'canceled'].includes(other.status)))
      return defer(CLEANUP_REASON.liveDependent)
    // Cancel stops a stream's executions but leaves its flow attempts as they were, so a canceled
    // dependent's "running" attempt never settles. Its executions stay fenced below, and reopening it
    // makes it nonterminal, which the check above already defers on; only done dependents' flows count.
    const delivered = dependents.filter((other) => other.status === 'done')
    if (delivered.length) {
      const runs = await tx
        .select({ state: workStreamFlowRuns.state })
        .from(workStreamFlowRuns)
        .where(
          inArray(
            workStreamFlowRuns.workStreamId,
            delivered.map((other) => other.id)
          )
        )
      if (runs.some(({ state }) => flowRunUnsettled(state))) return defer(CLEANUP_REASON.dependentFlows)
    }
    for (const other of otherStreams) {
      if (other.id === id) continue
      const raw = worktreeAttachmentPaths(other.metadata as Record<string, unknown>)
      if (!Object.keys(raw).length) continue
      const observed = verified.attachments?.find((entry) => entry.id === other.id)
      if (!observed || !isDeepStrictEqual(observed.raw, raw)) return defer(CLEANUP_REASON.attachmentIdentities)
      if (referencesOwnedWorktree({ git: observed.canonical }, registered.ownership))
        return defer('Another work stream is attached through a canonical worktree alias')
    }
    // Fence terminal dependents' executions too: delivery/cancellation can commit
    // before their last execution stops. Origins cover detached flow participants.
    const protectedStreams = [stream, ...dependents]
    const protectedIds = protectedStreams.map((entry) => entry.id)
    const bindings = await tx
      .select({ agentId: workflowBindings.agentId })
      .from(workflowBindings)
      .where(inArray(workflowBindings.workStreamId, protectedIds))
    const origins = await tx
      .select({ agentId: executions.agentId, context: executions.flowContext })
      .from(executions)
      .where(inArray(sql<string>`${executions.flowContext}->>'workStreamId'`, protectedIds))
    const imports = await tx
      .select({
        id: workStreamFlowRuns.workStreamId,
        state: workStreamFlowRuns.state,
        attemptAgents: workStreamFlowRuns.attemptAgents,
      })
      .from(workStreamFlowRuns)
      .where(and(inArray(workStreamFlowRuns.workStreamId, protectedIds), eq(workStreamFlowRuns.activated, true)))
    const borrowed = new Map(imports.map((run) => [run.id, borrowedWorkflowAgentIds(run)]))
    const crew = [
      ...new Set([
        ...protectedStreams.flatMap((entry) => (entry.agentIds ?? []).filter((id) => !borrowed.get(entry.id)?.has(id))),
        ...bindings.map(({ agentId }) => agentId),
        ...origins.filter(({ context }) => !context?.borrowedLegacyAssignment).map(({ agentId }) => agentId),
      ]),
    ]
    for (const agentId of [...new Set([...crew, ...origins.map(({ agentId }) => agentId)])].sort())
      await acquireAgentQueueLock(tx, agentId)
    const active = await tx
      .select({ id: executions.id })
      .from(executions)
      .where(
        and(
          inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES]),
          or(
            crew.length ? and(isNull(executions.flowContext), inArray(executions.agentId, crew)) : undefined,
            inArray(sql<string>`${executions.flowContext}->>'workStreamId'`, protectedIds)
          )
        )
      )
      .limit(1)
    if (active.length) return defer(CLEANUP_REASON.associatedExecutions)
    const input: WorktreeRemovalInput = {
      ownership: registered.ownership,
      head: verified.head,
      operationId: crypto.randomUUID(),
      ...(verified.evidence ? { evidence: verified.evidence } : {}),
    }
    await tx
      .update(worktreeCleanupJobs)
      .set({
        status: 'removing',
        reason: CLEANUP_REASON.removalClaimed,
        operationId: input.operationId,
        removalInput: input,
        attempts: job.attempts + 1,
        updatedAt: new Date(),
      })
      .where(eq(worktreeCleanupJobs.workStreamId, id))
    return input
  })
}

export class WorktreeCleanupConflictError extends Error {}
type Store = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Requires the caller's squad->stream lifecycle locks; never expires uncertainty. */
export async function assertWorktreeCleanupMutable(tx: Store, id: string, reopening = false): Promise<void> {
  const [job] = await tx.select().from(worktreeCleanupJobs).where(eq(worktreeCleanupJobs.workStreamId, id))
  if (job?.status === 'removing' || (job?.status === 'error' && job.operationId))
    throw new WorktreeCleanupConflictError(
      'Worktree cleanup removal is pending terminal proof. Do not reuse or modify this resource; inspect the cleanup status.'
    )
  // A settled dependent released this resource, but it cannot reopen, unlink,
  // delete, or change crew while removal relies on that settlement. The squad
  // lock serializes these mutations with claim; pickup uses the queue lock fence.
  const dependent = alias(workStreams, 'cleanup_dependent')
  const [predecessor] = await tx
    .select({ id: workStreams.id })
    .from(workStreams)
    .innerJoin(worktreeCleanupJobs, eq(worktreeCleanupJobs.workStreamId, workStreams.id))
    .innerJoin(
      dependent,
      and(
        eq(dependent.id, id),
        eq(dependent.squadId, workStreams.squadId),
        sql`${dependent.dependsOn} @> ARRAY[${workStreams.id}]::uuid[]`
      )
    )
    .where(
      or(
        eq(worktreeCleanupJobs.status, 'removing'),
        and(eq(worktreeCleanupJobs.status, 'error'), sql`${worktreeCleanupJobs.operationId} IS NOT NULL`)
      )
    )
    .limit(1)
  if (predecessor)
    throw new WorktreeCleanupConflictError(
      'A dependency worktree has cleanup removal pending terminal proof. Do not reopen or change dependent use until removal settles.'
    )
  if (reopening && job?.status === 'succeeded')
    throw new WorktreeCleanupConflictError(
      'This worktree was reclaimed. Create a new work stream with repository setup before starting more work; the delivered stream remains history.'
    )
}

/** Requires the squad and stream lifecycle locks held by WorkStream.update.
 * Metadata edits cannot transfer creation ownership to another checkout. Existing
 * divergent records remain inspectable and retainable through unrelated updates. */
export async function assertOwnedWorktreeBindingUnchanged(
  tx: Store,
  id: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>
): Promise<void> {
  const binding = (metadata: Record<string, unknown>) => {
    const git = metadata.git as Record<string, unknown> | null | undefined
    return { repository: git?.repository, worktree: git?.worktree, branch: git?.branch }
  }
  if (isDeepStrictEqual(binding(before), binding(after))) return
  const [registered] = await tx.select().from(workStreamWorktrees).where(eq(workStreamWorktrees.workStreamId, id))
  if (registered)
    throw new WorktreeCleanupConflictError(
      'Cannot change a platform-owned repository, worktree or branch through metadata edits. ' +
        'Read metadata.git (not top-level git), then use ficus workstream cleanup inspect ' +
        id +
        ' to inspect original ownership. Use the configured worktree or create a new work stream for different work. ' +
        'For an existing mismatch, cleanup retain stops automatic cleanup when no removal is in flight; it does not rewrite ownership.'
    )
}

/** Read under the same agent queue lock used by final cleanup claim and pickup.
 * The SELECT deliberately does not lock a stream row (avoids inverted lock order). */
export async function cleanupWorktreeForAgent(
  agentId: string,
  tx: Store = db,
  context?: WorkStreamExecutionContext | null
): Promise<string | null> {
  const dependent = alias(workStreams, 'cleanup_dependent')
  const uses = (id: SQL, crew: SQL) =>
    context
      ? sql`${id} = ${context.workStreamId}::uuid`
      : sql`(
    (${crew} @> ARRAY[${agentId}]::uuid[] AND NOT ${borrowedWorkflowActorSql(id, sql`${agentId}`)})
    OR EXISTS (SELECT 1 FROM ${workflowBindings} WHERE ${workflowBindings.workStreamId} = ${id} AND ${workflowBindings.agentId} = ${agentId})
    OR EXISTS (SELECT 1 FROM ${executions} WHERE ${executions.agentId} = ${agentId}
      AND ${executions.flowContext}->>'workStreamId' = ${id}::text
      AND ${executions.flowContext}->>'borrowedLegacyAssignment' IS DISTINCT FROM 'true')
  )`
  const rows = await tx
    .select({ id: workStreams.id })
    .from(workStreams)
    .innerJoin(worktreeCleanupJobs, eq(worktreeCleanupJobs.workStreamId, workStreams.id))
    .where(
      and(
        or(
          eq(worktreeCleanupJobs.status, 'removing'),
          and(eq(worktreeCleanupJobs.status, 'error'), sql`${worktreeCleanupJobs.operationId} IS NOT NULL`)
        ),
        or(
          uses(sql`${workStreams.id}`, sql`${workStreams.agentIds}`),
          sql`EXISTS (
        SELECT 1 FROM ${workStreams} AS cleanup_dependent WHERE ${dependent.squadId} = ${workStreams.squadId}
          AND ${dependent.dependsOn} @> ARRAY[${workStreams.id}]::uuid[]
          AND ${uses(sql`${dependent.id}`, sql`${dependent.agentIds}`)}
      )`
        )
      )
    )
    .limit(1)
  return rows[0]?.id ?? null
}

/** Call while holding the squad row, before committing an attachment change. */
export async function assertWorktreeAttachmentsAvailable(
  tx: Store,
  input: {
    id: string
    squadId: string
    metadata: Record<string, unknown>
    dependsOn: string[]
    resolved?: ResolvedWorktreeAttachment
    checkPaths?: boolean
  }
): Promise<void> {
  const protectedTrees = await tx
    .select({
      id: workStreamWorktrees.workStreamId,
      ownership: workStreamWorktrees.ownership,
      status: worktreeCleanupJobs.status,
      operationId: worktreeCleanupJobs.operationId,
    })
    .from(workStreamWorktrees)
    .innerJoin(worktreeCleanupJobs, eq(worktreeCleanupJobs.workStreamId, workStreamWorktrees.workStreamId))
    .where(eq(workStreamWorktrees.squadId, input.squadId))
  for (const tree of protectedTrees) {
    if (tree.id === input.id) continue
    const uncertain = tree.status === 'removing' || (tree.status === 'error' && tree.operationId)
    if (
      (uncertain && input.dependsOn.includes(tree.id)) ||
      (input.checkPaths !== false &&
        (uncertain || tree.status === 'succeeded') &&
        referencesOwnedWorktree(input.metadata, tree.ownership))
    )
      throw new WorktreeCleanupConflictError(
        'The attached worktree is cleanup-owned or already reclaimed. Use a new provisioned worktree; do not interfere with removal.'
      )
    if (
      input.checkPaths !== false &&
      (uncertain || tree.status === 'succeeded') &&
      Object.keys(worktreeAttachmentPaths(input.metadata)).length
    ) {
      if (!input.resolved || !isDeepStrictEqual(input.resolved.raw, worktreeAttachmentPaths(input.metadata)))
        throw new WorktreeCleanupConflictError(
          'Attachment identity is unresolved or changed while cleanup owns a resource. Retry with resolved bindings.'
        )
      if (referencesOwnedWorktree({ git: input.resolved.canonical }, tree.ownership))
        throw new WorktreeCleanupConflictError(
          'The attachment aliases a cleanup-owned or reclaimed worktree. Use a distinct provisioned path.'
        )
    }
  }
}

/** Ownership records do not expire when cleanup starts. Provisioning must never
 * recreate such a path while an old remote command may still arrive. Existing
 * owned streams use their provisioned tree, or create a new stream for new work. */
export async function assertRepositoryTargetAvailable(
  squadId: string,
  id: string,
  target: string,
  repository?: string
): Promise<void> {
  const owned = await db.select().from(workStreamWorktrees).where(eq(workStreamWorktrees.squadId, squadId))
  if (
    owned.some(
      (row) =>
        row.workStreamId === id || referencesOwnedWorktree({ git: { worktree: target, repository } }, row.ownership)
    )
  )
    throw new WorktreeCleanupConflictError(
      'Repository target is already owned or this stream already has a registered worktree. Use a new stream and a distinct worktree path.'
    )
}

/** Observe aliases outside locks. If a protected resource appears after this
 * observation, the final guard fails closed and asks the writer to retry. */
export async function prepareWorktreeAttachmentCheck(
  squadId: string,
  id: string,
  metadata: Record<string, unknown>
): Promise<ResolvedWorktreeAttachment | undefined> {
  if (!Object.keys(worktreeAttachmentPaths(metadata)).length) return undefined
  const rows = await db
    .select({ id: workStreamWorktrees.workStreamId, ownership: workStreamWorktrees.ownership })
    .from(workStreamWorktrees)
    .innerJoin(worktreeCleanupJobs, eq(worktreeCleanupJobs.workStreamId, workStreamWorktrees.workStreamId))
    .where(
      and(
        eq(workStreamWorktrees.squadId, squadId),
        or(
          inArray(worktreeCleanupJobs.status, ['removing', 'succeeded']),
          and(eq(worktreeCleanupJobs.status, 'error'), sql`${worktreeCleanupJobs.operationId} IS NOT NULL`)
        )
      )
    )
  const protectedTrees = rows.filter((row) => row.id !== id)
  if (!protectedTrees.length || protectedTrees.some((row) => referencesOwnedWorktree(metadata, row.ownership)))
    return undefined
  try {
    const { ensureSquadSandbox } = await import('../sandbox/ensure')
    const { getSandboxManager } = await import('../sandbox/factory')
    const { Squad } = await import('../../entities/Squad')
    const workspace = await ensureSquadSandbox(squadId)
    const manager = getSandboxManager()
    return (
      await resolveWorktreeAttachments(
        async (args) => (await manager.exec(Squad.getSandboxId(squadId), args)).toString(),
        workspace,
        [{ id, metadata }]
      )
    )[0]
  } catch {
    throw new WorktreeCleanupConflictError(
      'Cannot resolve attachment identity while cleanup owns a resource. No binding was changed; retry when the runtime is available.'
    )
  }
}

/** Called in the same transaction as every successful delivered transition. */
export async function enqueueWorktreeCleanup(
  tx: Store,
  id: string,
  metadata: Record<string, unknown>,
  deliveredHead?: string
): Promise<void> {
  await tx
    .insert(worktreeCleanupJobs)
    .values({ workStreamId: id, deliveredHead, deliveryMetadata: cleanupDeliveryBinding(metadata) })
    .onConflictDoUpdate({
      target: worktreeCleanupJobs.workStreamId,
      set: {
        generation: crypto.randomUUID(),
        status: 'pending',
        reason: null,
        deliveredHead: deliveredHead ?? null,
        deliveryMetadata: cleanupDeliveryBinding(metadata),
        attempts: 0,
        holdClocks: null,
        nextAttemptAt: new Date(),
        updatedAt: new Date(),
        removalInput: null,
      },
      setWhere: and(
        isNull(worktreeCleanupJobs.operationId),
        inArray(worktreeCleanupJobs.status, ['pending', 'deferred', 'skipped', 'error'])
      ),
    })
}
