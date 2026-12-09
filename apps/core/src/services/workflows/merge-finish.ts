import { createHash } from 'node:crypto'
import { and, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm'
import { effectiveCompletionMode, workStreamRef, type WorkflowRun } from '@ficus/shared'
import {
  agentQuestions,
  db,
  inbox,
  mergeFinishRetries,
  squads,
  workflowBindings,
  workStreamFlowRuns,
  workStreams,
  type DbTx,
} from '../../db'
import { InboxMessage } from '../../entities/InboxMessage'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { codeHostingRegistry } from '../integrations/code-hosting'
import { completionDeliveryOwner } from '../integrations/outputs/routing-audience'
import { deliveryView } from '../work-streams/delivery-pull-requests'
import { closeOpenWaits, listOpenWaits, type DbHandle, type WorkStreamWaitRow } from '../work-streams/waits'
import { WorkflowError } from './catalog'
import { currentMergeApproval } from './merge-review'
import { settledPrimaryKey } from './delivery-passes'
import {
  classifyDeliveryPresentation,
  deliveryEventsForReference,
  deliveryEvidenceTime,
  loadDeliveryEvidence,
  type DeliveryEvidence,
} from './delivery-state'

/**
 * The server finishes a stream when its delivery pull request is verifiably merged
 * (docs/wiki/workflows.md, "Finishing on a verified merge").
 *
 * A merged event, the missed-merge poller, a hold closing and the flow reconciler are triggers, never
 * the authority: the same live verification an agent's `finish` runs decides, as the system, for
 * active and parked streams alike and without capacity. It applies to `reviewed-merge` and
 * `auto-merge` through a pull request, and to `pr-review` on a merge or a close. Local merges and
 * direct merges finish in the agent's own turn; `review-approval` needs a person.
 *
 * Waits the crew opened for itself close with the finish; a hold from outside the crew keeps the
 * stream open until it closes. A refusal that needs judgement goes to the delivery participant once;
 * a code host that cannot confirm the merge yet is retried.
 */

const log = createLogger('merge-finish')

/** Inbox source of the refusal sent to the delivery participant, and of the owner's notices. */
export const MERGE_FINISH_SOURCE = 'merge-finish'
export const MERGE_SETTLED_NOTE = 'Delivery pull request merged'
const QUESTION_DISMISSAL = 'delivery-merged'

export type MergeFinishResult =
  /** Verified and done. */
  | 'finished'
  /** Merged, but a hold from outside the crew keeps the stream open. */
  | 'held'
  /** Verification refused for a reason that needs judgement; the delivery participant was told. */
  | 'refused'
  /** Not confirmed yet (code host unreachable, stacked dependency, a passing race): tried again later. */
  | 'retry'
  /** Local evidence does not show the delivery pull request merged (or closed, for a review). */
  | 'not-merged'
  /** Not a stream the server finishes: not completion-ready, paused, finished, or another mode. */
  | 'not-applicable'

type Evidence = Pick<DeliveryEvidence, 'state' | 'metadata' | 'events' | 'policies'>

const SERVER_FINISHED_MODES = ['reviewed-merge', 'auto-merge', 'pr-review'] as const

/** The completion mode the server would finish under, or undefined when it finishes nothing. */
export function serverFinishMode(state: WorkflowRun, metadata: unknown) {
  if (state.status !== 'completion-ready') return undefined
  const mode = effectiveCompletionMode(state.definition.completion.mode, metadata)
  return (SERVER_FINISHED_MODES as readonly string[]).includes(mode)
    ? (mode as (typeof SERVER_FINISHED_MODES)[number])
    : undefined
}

/**
 * Whether local evidence shows the delivery over: every designated delivery pull request merged for
 * the merge modes, the reviewed pull request merged or closed for `pr-review`. Pure, and only a
 * trigger: a stale or missing observation costs a live check, never a wrong finish.
 */
export function observedDeliveryEnd(evidence: Evidence): 'merged' | 'closed' | undefined {
  const { state, metadata, events, policies } = evidence
  const mode = serverFinishMode(state, metadata)
  const reference = codeHostingRegistry.resolve(metadata)?.reference
  if (!mode || !reference?.changeRequest) return undefined
  const view = deliveryView(metadata)
  // A primary pull request an earlier pass already merged or closed delivered that pass. After a
  // reopen it stays bound and merged, so it would verify; only a delivery of this pass may finish it.
  // Another designated pull request an earlier pass merged (a docs pull request, say) stays merged
  // and counts as merged: what this pass delivers is decided by the primary one.
  if (settledPrimaryKey(state, metadata)) return undefined
  if (mode === 'pr-review') {
    const primary = view.pullRequests.find((pullRequest) => pullRequest.primary)
    if (primary && primary.state !== 'open') return primary.state
    // The poller's snapshot is the only record of a lifecycle change no event reported.
    const latest = deliveryEventsForReference(reference, events)
      .filter(
        (event) =>
          ['merged', 'closed', 'open'].includes(String(event.data.pullRequestState)) ||
          ['pull_request.merged', 'pull_request.closed'].includes(event.output)
      )
      .sort((a, b) => deliveryEvidenceTime(b) - deliveryEvidenceTime(a))[0]
    if (!latest) return undefined
    if (latest.output === 'pull_request.merged' || latest.data.pullRequestState === 'merged') return 'merged'
    if (latest.output === 'pull_request.closed' || latest.data.pullRequestState === 'closed') return 'closed'
    return undefined
  }
  if (view.complete) return 'merged'
  const presentation = classifyDeliveryPresentation(state, metadata, events, policies)
  return presentation?.kind === 'external' && presentation.explanation?.codeHostReason === 'merged'
    ? 'merged'
    : undefined
}

/** The agents of the stream's flow: every participant and delegate it bound. */
async function crewAgentIds(store: DbHandle, workStreamId: string) {
  const rows = await store
    .select({ agentId: workflowBindings.agentId })
    .from(workflowBindings)
    .where(eq(workflowBindings.workStreamId, workStreamId))
  return new Set(rows.map((row) => row.agentId))
}

/**
 * Split open waits into those the crew opened for itself, which the merge settles, and holds from
 * outside the crew, which keep the stream open. A person, the manager, an operator, an agent outside
 * the crew and a dependency are outside; so is a system wait nobody in the crew opened, because a
 * hold the server cannot attribute must not be lifted by a merge. A request the crew addressed to a
 * person (a review handoff, or a typed decide or provide request for a human) is a hold too: a merge,
 * especially an auto-merge, is no evidence that the person saw it.
 */
export async function classifyMergeWaits(store: DbHandle, workStreamId: string, waits: WorkStreamWaitRow[]) {
  const crew = await crewAgentIds(store, workStreamId)
  const questionIds = waits.flatMap((wait) => (wait.type === 'question' && wait.referenceId ? [wait.referenceId] : []))
  const askers = new Map(
    questionIds.length
      ? (
          await store
            .select({ id: agentQuestions.id, agentId: agentQuestions.agentId })
            .from(agentQuestions)
            .where(inArray(agentQuestions.id, questionIds))
        ).map((row) => [row.id, row.agentId])
      : []
  )
  const crewWaits: WorkStreamWaitRow[] = []
  const outsideHolds: WorkStreamWaitRow[] = []
  for (const wait of waits) {
    let fromCrew: boolean
    if (wait.type === 'dependency') fromCrew = false
    else if (wait.type === 'question') {
      const asker = wait.referenceId ? askers.get(wait.referenceId) : undefined
      fromCrew = !!asker && crew.has(asker)
    } else if (wait.createdByUserId || wait.createdBy === 'manager' || wait.createdBy === 'operator') fromCrew = false
    else if (wait.createdByAgentId) fromCrew = crew.has(wait.createdByAgentId)
    else
      fromCrew =
        wait.resolutionHandler === 'workflow' ||
        wait.flowAttemptId != null ||
        wait.structured?.request.kind === 'continue'
    if (fromCrew && addressedToPerson(wait)) fromCrew = false
    ;(fromCrew ? crewWaits : outsideHolds).push(wait)
  }
  return { crewWaits, outsideHolds }
}

/** A crew request a person must settle: a review handoff, or a typed decide or provide request for a human. */
function addressedToPerson(wait: WorkStreamWaitRow) {
  if (wait.type === 'review') return true
  const kind = wait.structured?.request.kind
  return (kind === 'decide' || kind === 'provide') && wait.actor === 'human'
}

/** Thrown inside the completing transaction when a hold from outside the crew is open. */
class MergeHeldError extends Error {
  constructor(readonly holds: WorkStreamWaitRow[]) {
    super('A hold from outside the crew keeps this merged stream open')
  }
}

/** Close the crew's own waits, the questions behind them included, in the completing transaction. */
async function settleCrewWaits(tx: DbTx, workStreamId: string, waits: WorkStreamWaitRow[]) {
  const { crewWaits, outsideHolds } = await classifyMergeWaits(tx, workStreamId, waits)
  if (outsideHolds.length) throw new MergeHeldError(outsideHolds)
  if (!crewWaits.length) return { closed: [] as WorkStreamWaitRow[], questions: [] as QuestionRow[] }
  const now = new Date()
  const questionIds = crewWaits.flatMap((wait) =>
    wait.type === 'question' && wait.referenceId ? [wait.referenceId] : []
  )
  // Closed, not answered: history keeps the question, marked as overtaken by the merge.
  const questions = questionIds.length
    ? await tx
        .update(agentQuestions)
        .set({ status: 'dismissed', dismissedAt: now, dismissalReason: QUESTION_DISMISSAL })
        .where(and(inArray(agentQuestions.id, questionIds), eq(agentQuestions.status, 'open')))
        .returning({ id: agentQuestions.id, agentId: agentQuestions.agentId, squadId: agentQuestions.squadId })
    : []
  const closed: WorkStreamWaitRow[] = []
  for (const wait of crewWaits)
    closed.push(
      ...(await closeOpenWaits(tx, { waitId: wait.id }, 'cleared', {
        note: MERGE_SETTLED_NOTE,
        closedAt: now,
        allowStructured: true,
      }))
    )
  return { closed, questions }
}
type QuestionRow = { id: string; agentId: string; squadId: string | null }

function describeWait(wait: WorkStreamWaitRow) {
  const what =
    wait.type === 'question'
      ? 'question'
      : wait.type === 'dependency'
        ? 'dependency'
        : wait.type === 'review'
          ? 'review'
          : 'input request'
  const text = (wait.message ?? '').replace(/\s+/g, ' ').trim()
  return `- ${what}${text ? `: ${text.length > 200 ? `${text.slice(0, 199)}…` : text}` : ''} (wait ${wait.id})`
}

/** Who hears about the merge: the stream's owner agent when it is not in the crew, else the manager. */
async function ownerRecipient(stream: typeof workStreams.$inferSelect) {
  if (stream.ownerAgentId && !(await crewAgentIds(db, stream.id)).has(stream.ownerAgentId)) return stream.ownerAgentId
  const [squad] = await db
    .select({ managerId: squads.managerAgentId })
    .from(squads)
    .where(eq(squads.id, stream.squadId))
  return squad?.managerId ?? null
}

async function notifyOwner(
  stream: typeof workStreams.$inferSelect,
  subject: string,
  content: string,
  key: string,
  reason: 'waits-closed' | 'held' | 'unverified'
) {
  const recipientId = await ownerRecipient(stream)
  if (!recipientId) return
  await InboxMessage.sendOnce(
    {
      recipientId,
      senderType: 'system',
      subject,
      content,
      metadata: { source: MERGE_FINISH_SOURCE, reason, workStreamId: stream.id },
      wakeEligible: true,
    },
    key
  )
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)

/**
 * One refusal per flow version and what verification reads locally: the stream's metadata (observed
 * delivery state, branch and binding) and the current merge approval. A new observation, a corrected
 * binding or a new approval earns a new check; the same facts are not verified again on every pass.
 */
export async function mergeRefusalKey(workStreamId: string, version: number) {
  const [stream] = await db
    .select({ metadata: workStreams.metadata })
    .from(workStreams)
    .where(eq(workStreams.id, workStreamId))
  const approval = await currentMergeApproval(db, workStreamId)
  return `merge-finish-refused:${workStreamId}:${version}:${digest({
    metadata: stream?.metadata ?? null,
    approval: approval ? [approval.waitId, approval.headCommit] : null,
  })}`
}

async function refusalAlreadySent(key: string) {
  const [row] = await db.select({ id: inbox.id }).from(inbox).where(eq(inbox.idempotencyKey, key)).limit(1)
  return !!row
}

/** The agent a refusal goes to: the delivery participant, or the manager when there is none. */
async function refusalRecipient(run: typeof workStreamFlowRuns.$inferSelect, squadId: string) {
  const owner = completionDeliveryOwner(run)
  if (owner) return owner.agentId
  const [squad] = await db.select({ managerId: squads.managerAgentId }).from(squads).where(eq(squads.id, squadId))
  return squad?.managerId ?? null
}

export function mergeRefusalContent(
  stream: { id: string; number?: number | null },
  version: number,
  end: 'merged' | 'closed',
  reason: string
) {
  const ref = workStreamRef(stream)
  return [
    `The delivery pull request for work stream ${ref} ${end === 'merged' ? 'merged' : 'closed'} on the code host, and Ficus tried to finish the stream, but verification refused:`,
    '',
    reason,
    '',
    `The stream is still open at completion-ready. Decide what the refusal needs: fix what it names and finish with \`ficus workstream finish ${ref} --version ${version}\`, or tell the owner when it needs a person. Do not rewrite the base branch.`,
  ].join('\n')
}

async function sendRefusal(
  stream: typeof workStreams.$inferSelect,
  run: typeof workStreamFlowRuns.$inferSelect,
  end: 'merged' | 'closed',
  reason: string,
  key: string
) {
  const recipientId = await refusalRecipient(run, stream.squadId)
  if (!recipientId) return
  await InboxMessage.sendOnce(
    {
      recipientId,
      senderType: 'system',
      subject: `Delivery merged but not finished: work stream ${workStreamRef(stream)}`,
      content: mergeRefusalContent(stream, run.version, end, reason),
      metadata: {
        source: MERGE_FINISH_SOURCE,
        reason: 'refused',
        workStreamId: stream.id,
        flowVersion: run.version,
      },
      wakeEligible: true,
    },
    key
  )
}

/**
 * A refusal is still worth delivering while the stream is admitted, unpaused, completion-ready at the
 * version it was refused at, and the recipient is still who it would go to. A parked stream holds it
 * until admission, which hands it over (`deliverMergeRefusal`).
 */
export async function isCurrentMergeFinishMessage(message: { metadata: unknown; recipientId: string | null }) {
  const metadata = message.metadata as { workStreamId?: unknown; flowVersion?: unknown; reason?: unknown } | null
  // Owner notices are not crew mail; nothing about them goes stale.
  if (metadata?.reason !== 'refused') return true
  if (typeof metadata.workStreamId !== 'string' || typeof metadata.flowVersion !== 'number' || !message.recipientId)
    return false
  const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, metadata.workStreamId))
  const [run] = await db
    .select()
    .from(workStreamFlowRuns)
    .where(eq(workStreamFlowRuns.workStreamId, metadata.workStreamId))
  if (!stream || !run?.activated || stream.status !== 'active' || stream.pause) return false
  if (run.state.status !== 'completion-ready' || run.version !== metadata.flowVersion) return false
  return (await refusalRecipient(run, stream.squadId)) === message.recipientId
}

/** On admission: hand a refusal held while the stream was parked to its delivery participant. */
export async function deliverMergeRefusal(
  stream: { id: string; status: string; pause: unknown },
  run: typeof workStreamFlowRuns.$inferSelect
) {
  if (stream.status !== 'active' || stream.pause || !run.activated || run.state.status !== 'completion-ready') return
  const owner = completionDeliveryOwner(run)
  if (!owner) return
  const [pending] = await db
    .select({ id: inbox.id })
    .from(inbox)
    .where(
      and(
        eq(inbox.recipientId, owner.agentId),
        isNull(inbox.deliveredAt),
        sql`${inbox.metadata}->>'source' = ${MERGE_FINISH_SOURCE}`,
        sql`${inbox.metadata}->>'workStreamId' = ${stream.id}`
      )
    )
    .limit(1)
  if (!pending) return
  const { deliverInboxMessagesToAgent } = await import('../inbox/inboxDelivery')
  await deliverInboxMessagesToAgent(owner.agentId)
}

/**
 * Finish the stream when local evidence shows its delivery pull request merged (or, for `pr-review`,
 * merged or closed) and the live verification agrees. Idempotent and safe to call from any trigger.
 */
export async function finishOnVerifiedMerge(workStreamId: string): Promise<MergeFinishResult> {
  const [evidence] = await loadDeliveryEvidence(db, [workStreamId])
  const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, workStreamId))
  const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, workStreamId))
  if (!evidence || !stream || !run?.activated || stream.pause || !['active', 'queued'].includes(stream.status))
    return 'not-applicable'
  if (run.version !== evidence.version || !serverFinishMode(run.state, stream.metadata)) return 'not-applicable'
  const end = observedDeliveryEnd(evidence)
  if (!end) {
    await clearRetry(workStreamId)
    return 'not-merged'
  }

  // A hold from outside is checked before any code-host request: it is the common reason to wait.
  const { outsideHolds } = await classifyMergeWaits(db, workStreamId, await listOpenWaits(db, workStreamId))
  if (outsideHolds.length) return reportHeld(stream, run, outsideHolds)
  if (await refusalAlreadySent(await mergeRefusalKey(workStreamId, run.version))) return 'refused'

  let settled: Awaited<ReturnType<typeof settleCrewWaits>> | undefined
  try {
    const { finishFlowOnVerifiedMerge } = await import('./execution')
    await finishFlowOnVerifiedMerge(workStreamId, run.version, async (tx, _locked, waits) => {
      settled = await settleCrewWaits(tx, workStreamId, waits)
    })
  } catch (error) {
    if (error instanceof MergeHeldError) {
      await clearRetry(workStreamId)
      return reportHeld(stream, run, error.holds)
    }
    const { FINISH_REFUSED, FINISH_UNVERIFIED, FINISH_STACK_HELD } = await import('./execution')
    if (error instanceof WorkflowError && error.code === FINISH_REFUSED) {
      await clearRetry(workStreamId)
      // Verification records the live state it read, so the key is taken from what it left: the next
      // pass then finds this refusal and does not ask the code host again until something new arrives.
      await sendRefusal(stream, run, end, error.message, await mergeRefusalKey(workStreamId, run.version))
      return 'refused'
    }
    // Anything else is not a judgement about the delivery. A stream another finish already completed,
    // or a flow that moved on, is simply not this pass's to finish; the rest is tried again later.
    const [now] = await db
      .select({ status: workStreams.status, pause: workStreams.pause })
      .from(workStreams)
      .where(eq(workStreams.id, workStreamId))
    const [current] = await db
      .select({ version: workStreamFlowRuns.version })
      .from(workStreamFlowRuns)
      .where(eq(workStreamFlowRuns.workStreamId, workStreamId))
    if (!now || !['active', 'queued'].includes(now.status) || now.pause || current?.version !== run.version) {
      await clearRetry(workStreamId)
      return 'not-applicable'
    }
    const reason = error instanceof Error ? error.message : String(error)
    const code = error instanceof WorkflowError ? error.code : undefined
    log.info('Server merge finish deferred', { workStreamId, reason })
    const attempt = await recordRetry(workStreamId, run.version)
    // A stacked dependency is an expected wait that its own finish ends; doubt about the merge is not.
    if (code !== FINISH_STACK_HELD && attempt.escalate)
      await reportUnverified(stream, run, reason, code === FINISH_UNVERIFIED)
    return 'retry'
  }
  await clearRetry(workStreamId)
  const done = settled ?? { closed: [], questions: [] }
  for (const question of done.questions)
    eventEmitter.emit('agent-question.dismissed', {
      questionId: question.id,
      agentId: question.agentId,
      squadId: question.squadId,
    })
  if (done.closed.length)
    await notifyOwner(
      stream,
      `Merge closed open waits: work stream ${workStreamRef(stream)}`,
      [
        `The delivery pull request for work stream ${workStreamRef(stream)} merged and Ficus finished the stream. These waits the crew had opened were still open and were closed by the merge, not answered:`,
        ...done.closed.map(describeWait),
        '',
        'If any of them asked for follow-up work, it was not done in this stream.',
      ].join('\n'),
      `merge-finish-closed:${workStreamId}`,
      'waits-closed'
    )
  return 'finished'
}

async function reportHeld(
  stream: typeof workStreams.$inferSelect,
  run: typeof workStreamFlowRuns.$inferSelect,
  holds: WorkStreamWaitRow[]
): Promise<'held'> {
  await notifyOwner(
    stream,
    `Merged; held open: work stream ${workStreamRef(stream)}`,
    [
      `The delivery pull request for work stream ${workStreamRef(stream)} merged, but the stream stays open: it is held by a wait from outside its crew, or by a request a person must settle. Ficus finishes it when the last of these closes:`,
      ...holds.map(describeWait),
    ].join('\n'),
    `merge-finish-held:${stream.id}:${run.version}:${digest(holds.map((hold) => hold.id).sort())}`,
    'held'
  )
  return 'held'
}

/** Streams the server might finish now: activated, completion-ready, live and unpaused. */
async function candidateIds(ids?: string[]) {
  const rows = await db
    .select({ id: workStreams.id })
    .from(workStreams)
    .innerJoin(workStreamFlowRuns, eq(workStreamFlowRuns.workStreamId, workStreams.id))
    .where(
      and(
        inArray(workStreams.status, ['active', 'queued']),
        isNull(workStreams.pause),
        eq(workStreamFlowRuns.activated, true),
        sql`${workStreamFlowRuns.state}->>'status' = 'completion-ready'`,
        ids ? inArray(workStreams.id, ids) : undefined
      )
    )
  return rows.map((row) => row.id)
}

/**
 * The reconciler's backstop, and the path for a hold that closed without an event: every candidate
 * whose local evidence shows the merge is tried again. Local reads only until a merge is observed.
 */
export async function reconcileMergeFinishes(ids?: string[], options: { ignoreBackoff?: boolean } = {}) {
  const candidates = await candidateIds(ids)
  // The backoff is kept only for streams that are still candidates and still observed merged.
  await dropRetries(ids, candidates)
  if (!candidates.length) return
  const evidence = await loadDeliveryEvidence(db, candidates)
  const merged = evidence.filter((entry) => observedDeliveryEnd(entry))
  await dropRetries(
    evidence.map((entry) => entry.id),
    merged.map((entry) => entry.id)
  )
  const waiting = options.ignoreBackoff ? new Set<string>() : await backingOff(merged)
  for (const entry of merged) {
    // A stream whose last attempt was deferred waits out its backoff: no code-host call every pass.
    if (waiting.has(entry.id)) continue
    try {
      await finishOnVerifiedMerge(entry.id)
    } catch (error) {
      log.warn(`Server merge finish failed for ${entry.id}`, error)
    }
  }
}

/** After a hold closed or a dependency finished: try the affected streams at once. */
export async function finishMergedAfterHoldClosed(workStreamIds: string[]) {
  try {
    // A hold closing is new information, so it does not wait for a backoff.
    await reconcileMergeFinishes(workStreamIds, { ignoreBackoff: true })
  } catch (error) {
    log.warn('Server merge finish after a hold closed failed', error)
  }
}

/** Streams that wait on a finished stream through a dependency edge. */
export async function dependentStreamIds(workStreamId: string) {
  const rows = await db
    .select({ id: workStreams.id })
    .from(workStreams)
    .where(
      and(inArray(workStreams.status, ['active', 'queued']), sql`${workStreamId}::uuid = ANY(${workStreams.dependsOn})`)
    )
  return rows.map((row) => row.id)
}

/** Wire the event triggers: a person responding to a hold, and a dependency finishing. */
let initialized = false
export function initMergeFinishHandlers() {
  if (initialized) return
  initialized = true
  eventEmitter.on('workStream.responded', ({ workStreamId }) => finishMergedAfterHoldClosed([workStreamId]))
  eventEmitter.on('workStream.done', async ({ workStreamId }) => {
    try {
      await finishMergedAfterHoldClosed(await dependentStreamIds(workStreamId))
    } catch (error) {
      log.warn('Server merge finish after a dependency finished failed', error)
    }
  })
}

export function resetMergeFinishHandlersForTest() {
  initialized = false
}

/**
 * Deferred finishes back off: 15 seconds after the first, doubling to at most 30 minutes, so a
 * stream whose code host cannot confirm the merge is not asked about on every reconciler pass. The
 * schedule is stored (`merge_finish_retries`), so a worker restart neither retries at once nor
 * resets the count, and it counts one flow version: a new version starts again. After
 * ESCALATE_AFTER consecutive deferrals the owner is told once per flow version. Rows go when the
 * stream finishes, leaves candidacy or is no longer observed merged, and with the stream itself.
 */
const BACKOFF_BASE_MS = 15_000
const BACKOFF_MAX_MS = 30 * 60_000
export const ESCALATE_AFTER = 6
let clock = () => Date.now()

async function recordRetry(workStreamId: string, flowVersion: number) {
  const [row] = await db
    .insert(mergeFinishRetries)
    .values({ workStreamId, flowVersion, failures: 1, nextAt: new Date(clock() + BACKOFF_BASE_MS) })
    .onConflictDoUpdate({
      target: mergeFinishRetries.workStreamId,
      set: {
        failures: sql`case when ${mergeFinishRetries.flowVersion} = ${flowVersion} then ${mergeFinishRetries.failures} + 1 else 1 end`,
        flowVersion,
        updatedAt: new Date(),
      },
    })
    .returning({ failures: mergeFinishRetries.failures })
  const failures = row?.failures ?? 1
  const delay = Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS)
  await db
    .update(mergeFinishRetries)
    .set({ nextAt: new Date(clock() + delay) })
    .where(eq(mergeFinishRetries.workStreamId, workStreamId))
  return { failures, escalate: failures >= ESCALATE_AFTER }
}

async function clearRetry(workStreamId: string) {
  await db.delete(mergeFinishRetries).where(eq(mergeFinishRetries.workStreamId, workStreamId))
}

/** Drop the backoff of streams in `scope` (every stream when undefined) that are not in `keep`. */
async function dropRetries(scope: string[] | undefined, keep: string[]) {
  if (scope && !scope.length) return
  await db
    .delete(mergeFinishRetries)
    .where(
      and(
        scope ? inArray(mergeFinishRetries.workStreamId, scope) : undefined,
        keep.length ? notInArray(mergeFinishRetries.workStreamId, keep) : undefined
      )
    )
}

/** The streams among these whose backoff for their current flow version has not run out. */
async function backingOff(entries: Array<{ id: string; version: number }>) {
  if (!entries.length) return new Set<string>()
  const rows = await db
    .select()
    .from(mergeFinishRetries)
    .where(
      inArray(
        mergeFinishRetries.workStreamId,
        entries.map((entry) => entry.id)
      )
    )
  const versions = new Map(entries.map((entry) => [entry.id, entry.version]))
  return new Set(
    rows
      .filter((row) => row.flowVersion === versions.get(row.workStreamId) && clock() < row.nextAt.getTime())
      .map((row) => row.workStreamId)
  )
}

/** The stored backoff of one stream, for tests. */
export async function mergeFinishRetryForTest(workStreamId: string) {
  const [row] = await db.select().from(mergeFinishRetries).where(eq(mergeFinishRetries.workStreamId, workStreamId))
  return row
}

/** Tests move the backoff clock instead of waiting. */
export function setMergeFinishClockForTest(next: (() => number) | undefined) {
  clock = next ?? (() => Date.now())
}

async function reportUnverified(
  stream: typeof workStreams.$inferSelect,
  run: typeof workStreamFlowRuns.$inferSelect,
  reason: string,
  codeHost: boolean
) {
  const ref = workStreamRef(stream)
  await notifyOwner(
    stream,
    `Merged but not confirmed: work stream ${ref}`,
    [
      `The delivery pull request for work stream ${ref} looks merged, but Ficus has not been able to finish the stream after ${ESCALATE_AFTER} attempts:`,
      '',
      reason,
      '',
      codeHost
        ? "Ficus keeps trying with a growing backoff. If the squad's code-host connection lost access to the repository, restore it; the stream finishes on the next attempt after that."
        : 'Ficus keeps trying with a growing backoff. If this does not clear, finish the stream by hand or tell a person.',
    ].join('\n'),
    `merge-finish-unverified:${stream.id}:${run.version}`,
    'unverified'
  )
}
