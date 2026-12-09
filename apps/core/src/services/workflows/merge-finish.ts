import { createHash } from 'node:crypto'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import {
  effectiveCompletionMode,
  workStreamLabel,
  workStreamRef,
  type WorkflowRun,
  type WorkStreamDeliveryPresentation,
  type WorkStreamMergeHold,
} from '@ficus/shared'
import {
  agentQuestions,
  agents,
  db,
  inbox,
  squads,
  users,
  workflowBindings,
  workStreamFlowRuns,
  workStreams,
  workStreamWaits,
  type DbTx,
} from '../../db'
import { InboxMessage } from '../../entities/InboxMessage'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { codeHostingRegistry } from '../integrations/code-hosting'
import { completionDeliveryOwner } from '../integrations/outputs/routing-audience'
import { deliveryView } from '../work-streams/delivery-pull-requests'
import {
  closeOpenWaits,
  listOpenWaits,
  listOpenWaitsForStreams,
  type DbHandle,
  type WorkStreamWaitRow,
} from '../work-streams/waits'
import { WorkflowError } from './catalog'
import { currentMergeApproval } from './merge-review'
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
  /** Not confirmed yet (code host unreachable, flow moved, stacked dependency): tried again later. */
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
 * hold the server cannot attribute must not be lifted by a merge.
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
    ;(fromCrew ? crewWaits : outsideHolds).push(wait)
  }
  return { crewWaits, outsideHolds }
}

/**
 * Name the holds that keep merged streams open, for their delivery presentation ("Merged; held by
 * ..."). Only streams the server would finish now but for those holds: unpaused, live, in a mode it
 * finishes, with the merge observed locally. Local reads only, and only for such streams.
 */
export async function mergeHoldsFor(
  store: DbHandle,
  evidence: (Evidence & { id: string; version: number })[]
): Promise<Map<string, WorkStreamMergeHold[]>> {
  const result = new Map<string, WorkStreamMergeHold[]>()
  const merged = evidence.filter((entry) => observedDeliveryEnd(entry) === 'merged').map((entry) => entry.id)
  if (!merged.length) return result
  const rows = await store
    .select({ id: workStreams.id, squadId: workStreams.squadId, version: workStreamFlowRuns.version })
    .from(workStreams)
    .innerJoin(workStreamFlowRuns, eq(workStreamFlowRuns.workStreamId, workStreams.id))
    .where(
      and(inArray(workStreams.id, merged), inArray(workStreams.status, ['active', 'queued']), isNull(workStreams.pause))
    )
  // The label promises a finish once the holds close, so it skips a stream whose flow moved since the
  // evidence was read and one whose finish was already refused: closing its holds would not finish it.
  const versions = new Map(evidence.map((entry) => [entry.id, entry.version]))
  const live: typeof rows = []
  for (const row of rows)
    if (row.version === versions.get(row.id) && !(await refusalAlreadySent(await mergeRefusalKey(row.id, row.version))))
      live.push(row)
  if (!live.length) return result
  const waits = await listOpenWaitsForStreams(
    live.map((row) => row.id),
    store
  )
  const holdsByStream = new Map<string, WorkStreamWaitRow[]>()
  for (const { id } of live) {
    const open = waits.get(id) ?? []
    if (!open.length) continue
    const { outsideHolds } = await classifyMergeWaits(store, id, open)
    if (outsideHolds.length) holdsByStream.set(id, outsideHolds)
  }
  if (!holdsByStream.size) return result
  const all = [...holdsByStream.values()].flat()
  const questionIds = all.flatMap((wait) => (wait.type === 'question' && wait.referenceId ? [wait.referenceId] : []))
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
  const userIds = [...new Set(all.flatMap((wait) => (wait.createdByUserId ? [wait.createdByUserId] : [])))]
  const agentIds = [
    ...new Set([...all.flatMap((wait) => (wait.createdByAgentId ? [wait.createdByAgentId] : [])), ...askers.values()]),
  ]
  const dependencyIds = [
    ...new Set(all.flatMap((wait) => (wait.type === 'dependency' && wait.referenceId ? [wait.referenceId] : []))),
  ]
  const squadIds = [...new Set(live.map((row) => row.squadId))]
  const [people, agentRows, dependencies, squadRows] = await Promise.all([
    userIds.length
      ? store.select({ id: users.id, name: users.displayName }).from(users).where(inArray(users.id, userIds))
      : [],
    agentIds.length
      ? store.select({ id: agents.id, metadata: agents.metadata }).from(agents).where(inArray(agents.id, agentIds))
      : [],
    dependencyIds.length
      ? store
          .select({ id: workStreams.id, number: workStreams.number })
          .from(workStreams)
          .where(inArray(workStreams.id, dependencyIds))
      : [],
    store.select({ id: squads.id, managerId: squads.managerAgentId }).from(squads).where(inArray(squads.id, squadIds)),
  ])
  const personName = new Map(people.map((row) => [row.id, row.name?.trim() || undefined]))
  const agentName = new Map(
    agentRows.map((row) => {
      const name = (row.metadata as { name?: unknown } | null)?.name
      return [row.id, typeof name === 'string' && name.trim() ? name.trim() : undefined]
    })
  )
  const dependencyRef = new Map(dependencies.map((row) => [row.id, workStreamLabel(row)]))
  const managers = new Set(squadRows.flatMap((row) => (row.managerId ? [row.managerId] : [])))
  const named = (hold: WorkStreamMergeHold, name: string | undefined): WorkStreamMergeHold =>
    name ? { ...hold, name } : hold
  for (const [id, holds] of holdsByStream)
    result.set(
      id,
      holds.map((wait): WorkStreamMergeHold => {
        const waitId = wait.id
        if (wait.type === 'dependency')
          return named({ waitId, by: 'dependency' }, wait.referenceId ? dependencyRef.get(wait.referenceId) : undefined)
        // A question is held by whoever asked it. The re-scope path records its wait as opened by the
        // manager, so the asker is read before `createdBy`.
        const asker = wait.type === 'question' && wait.referenceId ? askers.get(wait.referenceId) : undefined
        if (asker)
          return managers.has(asker) ? { waitId, by: 'manager' } : named({ waitId, by: 'agent' }, agentName.get(asker))
        const agentId = wait.createdByAgentId
        if (wait.createdByUserId) return named({ waitId, by: 'person' }, personName.get(wait.createdByUserId))
        if (wait.createdBy === 'manager' || (agentId && managers.has(agentId))) return { waitId, by: 'manager' }
        if (agentId) return named({ waitId, by: 'agent' }, agentName.get(agentId))
        if (wait.createdBy === 'operator') return { waitId, by: 'operator' }
        return { waitId, by: 'system' }
      })
    )
  return result
}

/** Add the holds to the presentations of merged streams they keep open (see {@link mergeHoldsFor}). */
export async function withMergeHolds(
  store: DbHandle,
  evidence: Parameters<typeof mergeHoldsFor>[1],
  presentations: Map<string, WorkStreamDeliveryPresentation>
) {
  for (const [id, heldBy] of await mergeHoldsFor(store, evidence)) {
    const presentation = presentations.get(id)
    if (presentation) presentations.set(id, { ...presentation, explanation: { ...presentation.explanation, heldBy } })
  }
  return presentations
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
  reason: 'waits-closed' | 'held'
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
  if (!end) return 'not-merged'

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
    if (error instanceof MergeHeldError) return reportHeld(stream, run, error.holds)
    if (error instanceof WorkflowError) {
      const { FINISH_NOT_READY, FINISH_STACK_HELD, FINISH_UNVERIFIED } = await import('./execution')
      if ([FINISH_NOT_READY, FINISH_STACK_HELD, FINISH_UNVERIFIED].includes(error.code ?? '')) {
        log.info('Server merge finish deferred', { workStreamId, reason: error.message })
        return 'retry'
      }
      // Verification records the live state it read, so the key is taken from what it left: the next
      // pass then finds this refusal and does not ask the code host again until something new arrives.
      await sendRefusal(stream, run, end, error.message, await mergeRefusalKey(workStreamId, run.version))
      return 'refused'
    }
    throw error
  }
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
      `The delivery pull request for work stream ${workStreamRef(stream)} merged, but the stream stays open: it is held by a wait from outside its crew. Ficus finishes it when the last of these closes:`,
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
export async function reconcileMergeFinishes(ids?: string[]) {
  const candidates = await candidateIds(ids)
  if (!candidates.length) return
  const evidence = await loadDeliveryEvidence(db, candidates)
  for (const entry of evidence) {
    if (!observedDeliveryEnd(entry)) continue
    try {
      await finishOnVerifiedMerge(entry.id)
    } catch (error) {
      log.warn(`Server merge finish failed for ${entry.id}`, error)
    }
  }
}

/** Streams with a finish attempt running in this process, and whether another was asked for meanwhile. */
const inFlight = new Map<string, { again: boolean; done: Promise<void> }>()

async function finishOnce(workStreamId: string) {
  try {
    await reconcileMergeFinishes([workStreamId])
  } catch (error) {
    log.warn('Server merge finish after a hold closed failed', error)
  }
}

/**
 * After a hold closed or a dependency finished: try the affected streams at once. Triggers arrive in
 * bursts (a closed wait emits several events), so one attempt runs per stream at a time, and a trigger
 * that lands during it earns exactly one more attempt afterwards.
 */
export async function finishMergedAfterHoldClosed(workStreamIds: string[]) {
  await Promise.all(
    [...new Set(workStreamIds)].map(async (id) => {
      const running = inFlight.get(id)
      if (running) {
        running.again = true
        return running.done
      }
      const entry = { again: false, done: Promise.resolve() }
      entry.done = (async () => {
        do {
          entry.again = false
          await finishOnce(id)
        } while (entry.again)
        inFlight.delete(id)
      })()
      inFlight.set(id, entry)
      return entry.done
    })
  )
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

/** Streams whose question wait refers to this question: answering or dismissing it may close a hold. */
async function questionStreamIds(questionId: string) {
  const rows = await db
    .select({ id: workStreamWaits.workStreamId })
    .from(workStreamWaits)
    .where(and(eq(workStreamWaits.type, 'question'), eq(workStreamWaits.referenceId, questionId)))
  return [...new Set(rows.map((row) => row.id))]
}

/**
 * Wire the event triggers. Every path that closes a wait on a stream announces it with
 * `workStream.updated` after its transaction commits (a manual wait, review or typed input resolved,
 * a question answered, dismissed or re-scoped, a dependency edge removed or satisfied by an edit, a
 * reopen), so that is the main trigger; it costs one indexed read for a stream that is not
 * completion-ready. Questions closed without a stream update (an asker that terminated) arrive as
 * question events. A dependency finishing or being canceled tries the streams that depend on it, and
 * admission tries a stream whose `ready` dependency it just unlocked.
 */
let initialized = false
export function initMergeFinishHandlers() {
  if (initialized) return
  initialized = true
  eventEmitter.on('workStream.updated', ({ workStreamId }) => finishMergedAfterHoldClosed([workStreamId]))
  for (const event of ['agent-question.answered', 'agent-question.dismissed'] as const)
    eventEmitter.on(event, async ({ questionId }) => {
      try {
        await finishMergedAfterHoldClosed(await questionStreamIds(questionId))
      } catch (error) {
        log.warn('Server merge finish after a question closed failed', error)
      }
    })
  for (const event of ['workStream.done', 'workStream.canceled'] as const)
    eventEmitter.on(event, async ({ workStreamId }) => {
      try {
        await finishMergedAfterHoldClosed(await dependentStreamIds(workStreamId))
      } catch (error) {
        log.warn('Server merge finish after a dependency settled failed', error)
      }
    })
}

export function resetMergeFinishHandlersForTest() {
  initialized = false
}
