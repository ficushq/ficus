import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm'
import {
  isMergeCompletionMode,
  localMergeNeedsReview,
  mergeRequiresPerson,
  REVIEW_CHANGES_UPDATED_CODE,
  workStreamRef,
} from '@ficus/shared'
import { z } from 'zod'
import {
  db,
  squads,
  users,
  workStreamFlowRuns,
  workStreamReviewChanges,
  workStreams,
  workStreamWaits,
  type DbTx,
} from '../../db'
import { InboxMessage } from '../../entities/InboxMessage'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import type { Identity } from '../rbac'
import { completionDeliveryOwner } from '../integrations/outputs/routing-audience'
import { ensureReviewChanges, readStreamGitTarget } from '../work-streams/review-changes-store'
import { resolveReviewHead } from '../work-streams/review-changes'
import { closeOpenWaits, listOpenWaits, type DbHandle } from '../work-streams/waits'
import { WorkflowError } from './catalog'
import { isWorkflowReviewer, workflowGateFallbackFor } from './reviewers'
import { flowWaitReference } from './wait-policy'

/**
 * The merge review: the review a person gives before a stream whose flow asks for a human-merged
 * delivery is merged locally (see `localMergeNeedsReview`). It reuses the final delivery approval
 * wait; approving records the exact head commit the person reviewed and wakes the delivery
 * participant to merge it. `finishFlow` refuses a local merge without such an approval for the
 * stream's head, so none of this depends on what the agent's instructions say.
 */

export const MERGE_REVIEW_APPROVAL_SOURCE = 'merge-review-approval'

const log = createLogger('merge-review')

type Stream = typeof workStreams.$inferSelect
type Run = typeof workStreamFlowRuns.$inferSelect

/** The squad's live policies. Read at every decision point, never cached on the stream. */
export async function squadPolicies(dbx: DbHandle, squadId: string): Promise<{ allowAutoMerge?: unknown }> {
  const [squad] = await dbx.select({ metadata: squads.metadata }).from(squads).where(eq(squads.id, squadId))
  const policies = (squad?.metadata as { policies?: unknown } | null)?.policies
  return policies && typeof policies === 'object' ? (policies as { allowAutoMerge?: unknown }) : {}
}

/**
 * Whether this stream, as it is now, needs a person to approve its changes before it can finish:
 * a reviewed local merge (`localMergeNeedsReview`), or a stream whose merge review already opened.
 *
 * The second case stops metadata from removing a review: binding a pull request in `codeHost` turns
 * the stream back into pull request delivery, and an unrelated merged pull request would then let it
 * finish with nobody having approved anything. Once the review has opened, only a person ends it,
 * unless the merge no longer needs a person (`mergeRequiresPerson`: an auto-merge flow whose squad
 * allows auto-merge).
 */
export async function streamNeedsMergeReview(
  dbx: DbHandle,
  stream: Pick<Stream, 'id' | 'squadId' | 'metadata'>,
  run: Pick<Run, 'state'>
): Promise<boolean> {
  const mode = run.state.definition.completion.mode
  const policies = await squadPolicies(dbx, stream.squadId)
  if (localMergeNeedsReview(mode, stream.metadata, policies)) return true
  if (!isMergeCompletionMode(mode) || !mergeRequiresPerson(mode, policies)) return false
  return mergeReviewOpened(dbx, stream.id)
}

/** Whether a merge review was ever opened for this stream: its delivery wait exists, open or closed. */
async function mergeReviewOpened(dbx: DbHandle, streamId: string): Promise<boolean> {
  const [wait] = await dbx
    .select({ id: workStreamWaits.id })
    .from(workStreamWaits)
    .where(
      and(
        eq(workStreamWaits.workStreamId, streamId),
        eq(workStreamWaits.referenceId, flowWaitReference(streamId, 'delivery', 0))
      )
    )
    .limit(1)
  return !!wait
}

export interface MergeApproval {
  waitId: string
  headCommit: string
  approvedAt: Date
  approvedByUserId: string | null
}

/** The stream's newest approval that has not been superseded, if any. */
export async function currentMergeApproval(dbx: DbHandle, streamId: string): Promise<MergeApproval | undefined> {
  const [row] = await dbx
    .select({
      waitId: workStreamReviewChanges.waitId,
      headCommit: workStreamReviewChanges.approvedHeadCommit,
      approvedAt: workStreamReviewChanges.approvedAt,
      approvedByUserId: workStreamReviewChanges.approvedByUserId,
    })
    .from(workStreamReviewChanges)
    .where(
      and(
        eq(workStreamReviewChanges.workStreamId, streamId),
        isNotNull(workStreamReviewChanges.approvedHeadCommit),
        isNull(workStreamReviewChanges.approvalSupersededAt)
      )
    )
    .orderBy(desc(workStreamReviewChanges.approvedAt))
    .limit(1)
  return row?.headCommit && row.approvedAt
    ? {
        waitId: row.waitId,
        headCommit: row.headCommit,
        approvedAt: row.approvedAt,
        approvedByUserId: row.approvedByUserId,
      }
    : undefined
}

export type MergeApprovalSupersededReason = 'rework' | 'head-moved' | 'reopened'

/** Retire the stream's current approval, in the transaction of whatever made it stale. */
export async function supersedeMergeApproval(dbx: DbHandle, streamId: string, reason: MergeApprovalSupersededReason) {
  await dbx
    .update(workStreamReviewChanges)
    .set({ approvalSupersededAt: new Date(), approvalSupersededReason: reason })
    .where(
      and(
        eq(workStreamReviewChanges.workStreamId, streamId),
        isNotNull(workStreamReviewChanges.approvedHeadCommit),
        isNull(workStreamReviewChanges.approvalSupersededAt)
      )
    )
}

/** What delivery instructions and clients need to know about a stream's merge review. */
export interface MergeReviewState {
  required: boolean
  waitId?: string
  approval?: { headCommit: string; approvedAt: string; approvedByUserId: string | null; approvedByName?: string }
}

export async function mergeReviewState(
  dbx: DbHandle,
  stream: Pick<Stream, 'id' | 'squadId' | 'metadata'>,
  run: Pick<Run, 'state'>
): Promise<MergeReviewState> {
  if (!(await streamNeedsMergeReview(dbx, stream, run))) return { required: false }
  const reference = flowWaitReference(stream.id, 'delivery', 0)
  const wait = (await listOpenWaits(dbx, stream.id)).find((entry) => entry.referenceId === reference)
  const approval = await currentMergeApproval(dbx, stream.id)
  let approvedByName: string | undefined
  if (approval?.approvedByUserId) {
    const [person] = await dbx
      .select({ name: users.displayName, email: users.email })
      .from(users)
      .where(eq(users.id, approval.approvedByUserId))
    approvedByName = person?.name || person?.email || undefined
  }
  return {
    required: true,
    ...(wait ? { waitId: wait.id } : {}),
    ...(approval
      ? {
          approval: {
            headCommit: approval.headCommit,
            approvedAt: approval.approvedAt.toISOString(),
            approvedByUserId: approval.approvedByUserId,
            ...(approvedByName ? { approvedByName } : {}),
          },
        }
      : {}),
  }
}

export const mergeReviewApprovalSchema = z
  .object({
    version: z.number().int().nonnegative(),
    headCommit: z.string().regex(/^[a-f0-9]{40}$/, 'headCommit must be the full 40-character commit SHA'),
    note: z.string().max(4000).optional(),
  })
  .strict()

export type MergeReviewApprovalInput = z.infer<typeof mergeReviewApprovalSchema>

const updatedRefusal = () =>
  new WorkflowError(
    'The changes were updated since you opened this review. Review the latest changes, then decide.',
    409,
    REVIEW_CHANGES_UPDATED_CODE
  )

/** The checks that must hold both before the runtime is asked and again under the locks. */
async function checkOpenReview(
  dbx: DbHandle,
  id: string,
  stream: Stream,
  run: Run | undefined,
  input: MergeReviewApprovalInput
) {
  if (stream.pause) throw new WorkflowError('Work stream is paused; resume before deciding', 409)
  // Parked work (queued) is accepted: an open review is a blocking wait, so admission parks the stream
  // once the squad's blocked grace passes and never promotes it while the review stays open. Refusing
  // here would leave nobody able to close the wait that holds it. Only work that ended is refused.
  if (stream.status !== 'active' && stream.status !== 'queued')
    throw new WorkflowError('This work has ended, so its merge cannot be approved', 409)
  if (!run?.activated || run.state.status !== 'completion-ready' || run.version !== input.version)
    throw new WorkflowError('Stale flow version', 409)
  const waits = await listOpenWaits(dbx, id)
  const reference = flowWaitReference(id, 'delivery', 0)
  const wait = waits.find((entry) => entry.referenceId === reference && entry.resolutionHandler === 'workflow')
  if (!wait || !(await streamNeedsMergeReview(dbx, stream, run)))
    throw new WorkflowError('No merge review is open for this work stream', 409)
  const [snapshot] = await dbx.select().from(workStreamReviewChanges).where(eq(workStreamReviewChanges.waitId, wait.id))
  if (!snapshot?.headCommit)
    throw new WorkflowError('The branch head could not be read, so this merge cannot be approved yet. Try again.', 409)
  if (snapshot.headCommit !== input.headCommit) throw updatedRefusal()
  if (waits.some((entry) => entry.id !== wait.id && entry.flowAttemptId == null))
    throw new WorkflowError('Resolve the waits blocking this review before deciding', 409)
  return { wait, snapshot }
}

/**
 * A person approves the merge of exactly `input.headCommit`. Confirms the live head in the squad
 * runtime first (failing closed when it cannot be read), then records the approval on the review's
 * snapshot, closes the review and wakes the delivery participant once. The run's version does not
 * change: approval is not a flow transition, so the agent's `finish --version` stays valid.
 *
 * A parked stream is decided the same way. Its wake is stored but held (see
 * `isCurrentMergeApprovalMessage`), closing the review makes the stream admissible, and admission is
 * asked for at once; `deliverMergeApprovalWake` hands the wake over when the stream is admitted.
 */
export async function approveMergeReview(id: string, rawInput: unknown, identity: Identity) {
  const input = mergeReviewApprovalSchema.parse(rawInput)
  if (identity.type !== 'user') throw new WorkflowError('A person must approve this merge', 403)
  const [streamBefore] = await db.select().from(workStreams).where(eq(workStreams.id, id))
  if (!streamBefore) throw new WorkflowError('Work stream not found', 404)
  const canReview = await isWorkflowReviewer(identity.userId, streamBefore.squadId)
  const fallback = canReview ? await workflowGateFallbackFor(identity, streamBefore) : undefined
  const { mayDecideFlowGate } = await import('./execution')
  if (
    !mayDecideFlowGate(
      identity,
      canReview,
      streamBefore,
      { kind: 'human-approval', approver: 'assigned-reviewers' },
      fallback
    )
  )
    throw new WorkflowError(
      'Only a reviewer of this work stream can approve its merge: an assigned reviewer when it has any',
      403
    )
  const [runBefore] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, id))
  const { wait } = await checkOpenReview(db, id, streamBefore, runBefore, input)

  // The live head, read outside any transaction. Doubt refuses: an approval must name the real head.
  const target = await readStreamGitTarget(id, streamBefore.metadata)
  let head: string | undefined
  try {
    const { squadRepositoryExec } = await import('./local-merge')
    const { exec } = await squadRepositoryExec(streamBefore.squadId)
    head = await resolveReviewHead(exec, target)
  } catch {
    head = undefined
  }
  if (!head) throw new WorkflowError('The branch head could not be confirmed right now. Try again.', 409)
  if (head !== input.headCommit) {
    await ensureReviewChanges(id, { waitId: wait.id, force: true })
    throw updatedRefusal()
  }

  const result = await db.transaction(async (tx: DbTx) => {
    await tx.select({ id: squads.id }).from(squads).where(eq(squads.id, streamBefore.squadId)).for('update')
    const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, id)).for('update')
    const [run] = await tx
      .select()
      .from(workStreamFlowRuns)
      .where(eq(workStreamFlowRuns.workStreamId, id))
      .for('update')
    if (!stream) throw new WorkflowError('Work stream not found', 404)
    // Reviewers may have been reassigned since the check above: decide again on the locked stream.
    if (
      !mayDecideFlowGate(
        identity,
        canReview,
        stream,
        { kind: 'human-approval', approver: 'assigned-reviewers' },
        fallback
      )
    )
      throw new WorkflowError(
        'Only a reviewer of this work stream can approve its merge: an assigned reviewer when it has any',
        403
      )
    const { wait: current } = await checkOpenReview(tx, id, stream, run, input)
    const now = new Date()
    await tx
      .update(workStreamReviewChanges)
      .set({
        approvedHeadCommit: input.headCommit,
        approvedByUserId: identity.userId,
        approvedAt: now,
        approvalSupersededAt: null,
        approvalSupersededReason: null,
      })
      .where(eq(workStreamReviewChanges.waitId, current.id))
    const note = `Approved commit ${input.headCommit} for local merge.${input.note?.trim() ? `\n\n${input.note.trim()}` : ''}`
    await closeOpenWaits(tx, { waitId: current.id }, 'approved', { note })
    await tx
      .update(workStreamWaits)
      .set({ resolvedByUserId: identity.userId })
      .where(eq(workStreamWaits.id, current.id))
    return { stream, run: run!, waitId: current.id }
  })

  eventEmitter.emit('workStream.updated', { workStreamId: id, squadId: streamBefore.squadId })
  eventEmitter.emit('squadPeople.personActed', { squadId: streamBefore.squadId })
  await wakeDeliveryParticipant(result.stream, result.run, result.waitId, input, identity.userId)
  if (result.stream.status === 'queued') {
    // The review was the wait that parked this stream. Admit it now when a slot is free; otherwise the
    // admission reconciler does, and either way admission delivers the wake stored above.
    try {
      const { promoteEligibleQueuedStreams } = await import('../work-streams/admission')
      await promoteEligibleQueuedStreams(streamBefore.squadId)
    } catch (error) {
      log.warn(`Admission after the merge approval of ${id} failed (the reconciler will converge)`, error)
    }
  }
  return { approved: true as const, headCommit: input.headCommit, waitId: result.waitId }
}

async function wakeDeliveryParticipant(
  stream: Stream,
  run: Run,
  waitId: string,
  input: MergeReviewApprovalInput,
  userId: string
) {
  const owner = completionDeliveryOwner(run)
  if (!owner) return
  const [person] = await db
    .select({ name: users.displayName, email: users.email })
    .from(users)
    .where(eq(users.id, userId))
  const who = person?.name || person?.email || 'a reviewer'
  const ref = workStreamRef(stream)
  const lines = [
    `Merge review approved for work stream ${ref}: ${who} approved commit ${input.headCommit}.`,
    ...(input.note?.trim() ? ['', `Their note: ${input.note.trim()}`] : []),
    '',
    'Merge exactly this commit with the local merge procedure in your delivery instructions, then finish. If your branch head is not this commit, do not merge: finish refuses and a new review is needed.',
  ]
  await InboxMessage.sendOnce(
    {
      recipientId: owner.agentId,
      senderType: 'system',
      subject: `Merge approved: work stream ${ref}`,
      content: lines.join('\n'),
      metadata: {
        source: MERGE_REVIEW_APPROVAL_SOURCE,
        workStreamId: stream.id,
        waitId,
        headCommit: input.headCommit,
        flowVersion: run.version,
      },
      wakeEligible: true,
    },
    `flow:${stream.id}:merge-approved:${waitId}`
  )
}

/**
 * Hand a stored approval wake to the delivery participant of a stream that can act on it now. An
 * approval given while the stream was parked is held until admission, and nothing else delivers mail
 * for a completion-ready flow, so admission calls this (through `deliverFlow`).
 */
export async function deliverMergeApprovalWake(stream: Pick<Stream, 'id' | 'status' | 'pause'>, run: Run) {
  if (stream.status !== 'active' || stream.pause || !run.activated || run.state.status !== 'completion-ready') return
  const owner = completionDeliveryOwner(run)
  if (!owner || !(await currentMergeApproval(db, stream.id))) return
  const { deliverInboxMessagesToAgent } = await import('../inbox/inboxDelivery')
  await deliverInboxMessagesToAgent(owner.agentId)
}

/**
 * Whether a queued approval wake is still worth delivering: the stream is active and unpaused, still
 * completion-ready at the same version, the approval it announces is current, and the recipient is
 * still the delivery participant.
 */
export async function isCurrentMergeApprovalMessage(
  message: { metadata: unknown; recipientId: string | null },
  store: DbHandle = db
) {
  const metadata = message.metadata as { workStreamId?: unknown; waitId?: unknown; flowVersion?: unknown } | null
  if (typeof metadata?.workStreamId !== 'string' || typeof metadata.waitId !== 'string' || !message.recipientId)
    return false
  const [stream] = await store.select().from(workStreams).where(eq(workStreams.id, metadata.workStreamId))
  const [run] = await store
    .select()
    .from(workStreamFlowRuns)
    .where(eq(workStreamFlowRuns.workStreamId, metadata.workStreamId))
  if (!stream || !run?.activated || stream.status !== 'active' || stream.pause) return false
  if (run.state.status !== 'completion-ready' || run.version !== metadata.flowVersion) return false
  const approval = await currentMergeApproval(store, stream.id)
  return approval?.waitId === metadata.waitId && completionDeliveryOwner(run)?.agentId === message.recipientId
}
