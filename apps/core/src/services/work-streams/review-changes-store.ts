import { and, eq, sql } from 'drizzle-orm'
import {
  REVIEW_CHANGES_UNAVAILABLE_REASONS,
  reviewChangesReasonText,
  type ReviewChanges,
  type ReviewChangesFile,
  type ReviewChangesUnavailableReason,
} from '@ficus/shared'
import { db, workStreams, workStreamReviewChanges, workStreamWaits, workStreamWorktrees } from '../../db'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { isReviewWait } from '../workflows/wait-policy'
import type { RepositoryExec } from './repository-setup'
import {
  computeReviewChanges,
  isCompleteGitTarget,
  resolveReviewHead,
  type ComputedReviewChanges,
  type ReviewChangesSummary,
  type StreamGitTarget,
} from './review-changes'
import { listOpenWaits, type WorkStreamWaitRow } from './waits'

const log = createLogger('review-changes')

export type ReviewChangesRow = typeof workStreamReviewChanges.$inferSelect

/** One live head read per open review every this often, from screens that show it. */
export const REVIEW_CHANGES_CHECK_INTERVAL_MS = 15_000
/** "Try again" recomputes at most this often per review. */
export const REVIEW_CHANGES_REFRESH_INTERVAL_MS = 5_000

const SHA = /^[a-f0-9]{40}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined)

/**
 * A stream's git target: from its ownership receipt when it has one (editable metadata is then never
 * consulted), else from `metadata.git` for a stream set up by hand. The repository is checked to
 * resolve inside the squad workspace before any diff is read.
 */
export async function readStreamGitTarget(streamId: string, metadata: unknown): Promise<StreamGitTarget> {
  const git = ((metadata as { git?: Record<string, unknown> } | null)?.git ?? {}) as Record<string, unknown>
  const [registered] = await db
    .select({ ownership: workStreamWorktrees.ownership })
    .from(workStreamWorktrees)
    .where(eq(workStreamWorktrees.workStreamId, streamId))
  const owned = registered?.ownership
  const remote = text(git.remote)
  if (owned)
    return {
      source: 'receipt',
      repository: owned.repository,
      // Older receipts carry no base branch; the metadata one is then the only record of it.
      baseBranch: owned.baseBranch ?? text(git.baseBranch),
      branch: owned.branch,
      worktree: owned.worktree,
      ...(owned.baseCommit && SHA.test(owned.baseCommit) ? { baseCommit: owned.baseCommit } : {}),
      ...(owned.baseSource ? { baseSource: owned.baseSource } : {}),
      ...(remote ? { remote } : {}),
    }
  return {
    source: 'metadata',
    repository: text(git.repository),
    baseBranch: text(git.baseBranch),
    branch: text(git.branch),
    ...(remote ? { remote } : {}),
  }
}

/** How the store reaches git in the squad runtime; replaced in tests. */
export interface ReviewChangesRuntime {
  repositoryExec(squadId: string): Promise<{ exec: RepositoryExec; workspace: string }>
}

const defaultRuntime: ReviewChangesRuntime = {
  async repositoryExec(squadId) {
    const { squadRepositoryExec } = await import('../workflows/local-merge')
    return squadRepositoryExec(squadId)
  },
}
let runtime: ReviewChangesRuntime = defaultRuntime

/** Tests only: replace the runtime the store computes with. Returns a restore function. */
export function setReviewChangesRuntimeForTests(next: ReviewChangesRuntime): () => void {
  runtime = next
  return () => {
    runtime = defaultRuntime
  }
}

const inflight = new Map<string, Promise<void>>()

/**
 * Make sure every open review wait of a stream has a current Changes snapshot: create one for a
 * review that has none, and recompute one whose head moved. Runs outside every transaction and
 * never throws; callers that do not need the result start it without awaiting it.
 *
 * `force` recomputes even when the head did not move ("Try again"); `minCheckIntervalMs` skips a
 * review whose head was read more recently than that.
 */
export async function ensureReviewChanges(
  streamId: string,
  options: { waitId?: string; force?: boolean; minCheckIntervalMs?: number } = {}
): Promise<void> {
  try {
    const [stream] = await db
      .select({ squadId: workStreams.squadId, metadata: workStreams.metadata })
      .from(workStreams)
      .where(eq(workStreams.id, streamId))
    if (!stream) return
    const waits = (await listOpenWaits(db, streamId)).filter(
      (wait) => isReviewWait(streamId, wait) && (!options.waitId || wait.id === options.waitId)
    )
    if (!waits.length) return
    const target = await readStreamGitTarget(streamId, stream.metadata)
    if (!isCompleteGitTarget(target)) return
    await Promise.all(
      waits.map((wait) => {
        const running = inflight.get(wait.id)
        if (running) return running
        const next = refreshOne(streamId, stream.squadId, target, wait, options).finally(() => inflight.delete(wait.id))
        inflight.set(wait.id, next)
        return next
      })
    )
  } catch (error) {
    log.warn('Could not compute review changes', { streamId, error })
  }
}

/** Start {@link ensureReviewChanges} in the background. */
export function ensureReviewChangesInBackground(streamId: string, options?: Parameters<typeof ensureReviewChanges>[1]) {
  void ensureReviewChanges(streamId, options)
}

async function refreshOne(
  streamId: string,
  squadId: string,
  target: StreamGitTarget & { repository: string; baseBranch: string },
  wait: WorkStreamWaitRow,
  options: { force?: boolean; minCheckIntervalMs?: number }
) {
  await db
    .insert(workStreamReviewChanges)
    .values({
      waitId: wait.id,
      workStreamId: streamId,
      status: 'pending',
      targetSource: target.source,
      baseBranch: target.baseBranch,
      branch: target.branch ?? null,
    })
    .onConflictDoNothing()
  const [row] = await db.select().from(workStreamReviewChanges).where(eq(workStreamReviewChanges.waitId, wait.id))
  if (!row) return
  const fresh = row.status !== 'pending' && !options.force
  if (
    fresh &&
    options.minCheckIntervalMs !== undefined &&
    row.checkedAt &&
    Date.now() - row.checkedAt.getTime() < options.minCheckIntervalMs
  )
    return
  let exec: RepositoryExec, workspace: string
  try {
    ;({ exec, workspace } = await runtime.repositoryExec(squadId))
  } catch {
    // Keep a computed snapshot when the runtime is briefly away; a first one says why it is missing.
    if (row.status === 'pending' || options.force)
      await write(row, { status: 'unavailable', reason: 'runtime-unavailable' }, target, wait)
    return
  }
  if (fresh && row.status === 'ready') {
    let head: string | undefined
    try {
      head = await resolveReviewHead(exec, target)
    } catch {
      head = undefined
    }
    if (head && head === row.headCommit) {
      await db
        .update(workStreamReviewChanges)
        .set({ checkedAt: new Date() })
        .where(eq(workStreamReviewChanges.waitId, wait.id))
      return
    }
  }
  const computed = await computeReviewChanges(exec, target, { workspace })
  await write(row, computed, target, wait)
}

/**
 * Store a computation while its review is still open. A closed review's snapshot is the record of
 * what was decided, so it is never rewritten. The approval columns are never touched here.
 */
async function write(
  row: ReviewChangesRow,
  computed: ComputedReviewChanges,
  target: StreamGitTarget,
  wait: WorkStreamWaitRow
) {
  const headMoved = !!row.headCommit && !!computed.headCommit && computed.headCommit !== row.headCommit
  const baseMoved = !!row.baseCommit && !!computed.baseCommit && computed.baseCommit !== row.baseCommit
  const now = new Date()
  const updated = await db
    .update(workStreamReviewChanges)
    .set({
      status: computed.status,
      reason: computed.reason ?? null,
      targetSource: target.source,
      baseBranch: target.baseBranch ?? null,
      branch: target.branch ?? null,
      headCommit: computed.headCommit ?? row.headCommit ?? null,
      baseCommit: computed.baseCommit ?? (computed.status === 'ready' ? null : row.baseCommit),
      baseSource: computed.baseSource ?? (computed.status === 'ready' ? null : row.baseSource),
      summary: (computed.summary as unknown as Record<string, unknown>) ?? null,
      patches: computed.patches ?? null,
      ...(headMoved ? { previousHeadCommit: row.headCommit } : {}),
      revision: headMoved || baseMoved ? sql`${workStreamReviewChanges.revision} + 1` : row.revision,
      computedAt: now,
      checkedAt: now,
    })
    .where(
      and(
        eq(workStreamReviewChanges.waitId, row.waitId),
        sql`exists (select 1 from ${workStreamWaits} where ${workStreamWaits.id} = ${wait.id} and ${workStreamWaits.closedAt} is null)`
      )
    )
    .returning({ waitId: workStreamReviewChanges.waitId })
  if (updated.length)
    eventEmitter.emit('workStream.updated', {
      workStreamId: row.workStreamId,
      squadId: await squadOf(row.workStreamId),
    })
}

async function squadOf(streamId: string) {
  const [stream] = await db
    .select({ squadId: workStreams.squadId })
    .from(workStreams)
    .where(eq(workStreams.id, streamId))
  return stream?.squadId
}

/** The stored snapshot of a review wait, without waiting for the runtime. */
export async function readReviewChanges(streamId: string, waitId: string): Promise<ReviewChanges | null> {
  if (!UUID.test(waitId)) return null
  const [wait] = await db
    .select()
    .from(workStreamWaits)
    .where(and(eq(workStreamWaits.id, waitId), eq(workStreamWaits.workStreamId, streamId)))
  if (!wait || !isReviewWait(streamId, wait)) return null
  const [row] = await db.select().from(workStreamReviewChanges).where(eq(workStreamReviewChanges.waitId, waitId))
  if (!row) {
    if (wait.closedAt) return null
    // An open review on a stream with a repository: the first computation has not started yet.
    const [stream] = await db
      .select({ metadata: workStreams.metadata })
      .from(workStreams)
      .where(eq(workStreams.id, streamId))
    if (!stream || !isCompleteGitTarget(await readStreamGitTarget(streamId, stream.metadata))) return null
    return { waitId, workStreamId: streamId, status: 'pending', revision: 0, open: true }
  }
  return toReviewChanges(row, !wait.closedAt)
}

export function toReviewChanges(row: ReviewChangesRow, open: boolean): ReviewChanges {
  const summary = row.summary as unknown as ReviewChangesSummary | null
  const reason = REVIEW_CHANGES_UNAVAILABLE_REASONS.includes(row.reason as ReviewChangesUnavailableReason)
    ? (row.reason as ReviewChangesUnavailableReason)
    : undefined
  const patches: Record<number, string> = {}
  for (const [index, patch] of Object.entries(row.patches ?? {})) patches[Number(index)] = patch
  return {
    waitId: row.waitId,
    workStreamId: row.workStreamId,
    status: row.status,
    ...(row.status === 'unavailable' && reason ? { reason, message: reviewChangesReasonText(reason) } : {}),
    ...(row.baseCommit && row.baseSource
      ? {
          base: {
            commit: row.baseCommit,
            ...(row.baseBranch ? { branch: row.baseBranch } : {}),
            source: row.baseSource as 'setup' | 'merge-base',
          },
        }
      : {}),
    ...(row.headCommit ? { head: { commit: row.headCommit, ...(row.branch ? { branch: row.branch } : {}) } } : {}),
    ...(row.previousHeadCommit ? { previousHeadCommit: row.previousHeadCommit } : {}),
    revision: row.revision,
    ...(row.computedAt ? { computedAt: row.computedAt.toISOString() } : {}),
    open,
    ...(summary && row.status === 'ready'
      ? {
          totals: summary.totals,
          filesOmitted: summary.filesOmitted,
          truncated: summary.truncated,
          headContainedInBase: summary.headContainedInBase,
          ...(summary.uncommittedPaths !== undefined ? { uncommittedPaths: summary.uncommittedPaths } : {}),
          files: summary.files as ReviewChangesFile[],
          patches,
        }
      : {}),
    ...(row.approvedHeadCommit && row.approvedAt
      ? {
          mergeApproval: {
            headCommit: row.approvedHeadCommit,
            approvedAt: row.approvedAt.toISOString(),
            approvedByUserId: row.approvedByUserId,
            superseded: !!row.approvalSupersededAt,
          },
        }
      : {}),
  }
}

/** A snapshot's head, base branch and totals as {@link toReviewChanges} reports them. */
export interface ReviewChangesBrief {
  headCommit: string | null
  baseBranch: string | null
  totals: ReviewChangesSummary['totals'] | null
}

/** Reads {@link ReviewChangesBrief} for a wait without loading the snapshot's file list or patches. */
export async function readReviewChangesBrief(waitId: string): Promise<ReviewChangesBrief | null> {
  if (!UUID.test(waitId)) return null
  const [row] = await db
    .select({
      status: workStreamReviewChanges.status,
      headCommit: workStreamReviewChanges.headCommit,
      baseCommit: workStreamReviewChanges.baseCommit,
      baseSource: workStreamReviewChanges.baseSource,
      baseBranch: workStreamReviewChanges.baseBranch,
      totals: sql<Record<string, unknown> | null>`${workStreamReviewChanges.summary} -> 'totals'`,
    })
    .from(workStreamReviewChanges)
    .where(eq(workStreamReviewChanges.waitId, waitId))
  if (!row) return null
  const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
  return {
    headCommit: row.headCommit,
    baseBranch: row.baseCommit && row.baseSource ? row.baseBranch : null,
    totals:
      row.status === 'ready' && row.totals
        ? {
            files: count(row.totals.files),
            additions: count(row.totals.additions),
            deletions: count(row.totals.deletions),
          }
        : null,
  }
}

/** When an open review's head was last read, for throttling "Try again". */
export async function reviewChangesCheckedAt(waitId: string): Promise<Date | null> {
  const [row] = await db
    .select({ checkedAt: workStreamReviewChanges.checkedAt })
    .from(workStreamReviewChanges)
    .where(eq(workStreamReviewChanges.waitId, waitId))
  return row?.checkedAt ?? null
}
