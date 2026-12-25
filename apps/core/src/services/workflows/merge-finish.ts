import { createHash } from 'node:crypto'
import { and, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm'
import {
  effectiveCompletionMode,
  workStreamLabel,
  workStreamRef,
  type WorkflowRun,
  type WorkStreamDeliveryExplanation,
  type WorkStreamDeliveryPresentation,
  type WorkStreamMergeHold,
} from '@ficus/shared'
import {
  agentQuestions,
  agents,
  db,
  inbox,
  mergeFinishRetries,
  squads,
  users,
  workflowBindings,
  workStreamFlowRuns,
  workStreams,
  workStreamWaits,
  type DbTx,
} from '../../db'
import { InboxMessage } from '../../entities/InboxMessage'
import { eventEmitter, type EventMap } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { codeHostingRegistry } from '../integrations/code-hosting'
import { completionDeliveryOwner } from '../integrations/outputs/routing-audience'
import { deliveryView } from '../work-streams/delivery-pull-requests'
import { PULL_REQUEST_DELIVERY_MODES } from '../work-streams/pull-request-rest'
import {
  closeOpenWaits,
  listOpenWaits,
  listOpenWaitsForStreams,
  type DbHandle,
  type WorkStreamWaitRow,
} from '../work-streams/waits'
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
 * stream open until it closes. Only an approved review gate lets the server finish after that; any
 * other close hands the decision to the delivery participant once. A refusal that needs judgement
 * goes to the delivery participant once; a code host that cannot confirm the merge yet is retried.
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
  /**
   * Merged, and a hold from outside the crew closed without an approval since: the delivery
   * participant was told once and decides whether to finish or start follow-up work.
   */
  | 'handed-over'
  /** Verification refused for a reason that needs judgement; the delivery participant was told. */
  | 'refused'
  /** Not confirmed yet (code host unreachable, stacked dependency, a passing race): tried again later. */
  | 'retry'
  /** Local evidence does not show the delivery pull request merged (or closed, for a review). */
  | 'not-merged'
  /** Not a stream the server finishes: not completion-ready, paused, finished, or another mode. */
  | 'not-applicable'

type Evidence = Pick<DeliveryEvidence, 'state' | 'metadata' | 'events' | 'policies'>

const SERVER_FINISHED_MODES = PULL_REQUEST_DELIVERY_MODES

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

/**
 * Name the holds that keep merged streams open, for their delivery presentation ("Merged; held by
 * ..."). Only streams the server would finish now but for those holds: unpaused, live, in a mode it
 * finishes, with the merge observed locally. Local reads only, and only for such streams.
 */
export async function mergeHoldsFor(
  store: DbHandle,
  evidence: (Evidence & { id: string; version: number })[]
): Promise<Map<string, Pick<WorkStreamDeliveryExplanation, 'heldBy' | 'mergeDecided'>>> {
  const result = new Map<string, Pick<WorkStreamDeliveryExplanation, 'heldBy' | 'mergeDecided'>>()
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
  const entries = new Map(evidence.map((entry) => [entry.id, entry]))
  for (const { id } of live) {
    const open = waits.get(id) ?? []
    const { outsideHolds } = open.length ? await classifyMergeWaits(store, id, open) : { outsideHolds: [] }
    if (outsideHolds.length) holdsByStream.set(id, outsideHolds)
    // Nothing holds it any more, but a hold closed without an approval: the participant decides.
    else if ((await decidedHolds(store, id, await decisionCutoff(store, id, entries.get(id)!))).length)
      result.set(id, { mergeDecided: true })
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
    result.set(id, {
      heldBy: holds.map((wait): WorkStreamMergeHold => {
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
      }),
    })
  return result
}

/**
 * Add the holds to the presentations of merged streams they keep open, or `mergeDecided` once a hold
 * closed without an approval and the delivery participant decides (see {@link mergeHoldsFor}).
 */
export async function withMergeHolds(
  store: DbHandle,
  evidence: Parameters<typeof mergeHoldsFor>[1],
  presentations: Map<string, WorkStreamDeliveryPresentation>
) {
  for (const [id, facts] of await mergeHoldsFor(store, evidence)) {
    const presentation = presentations.get(id)
    if (presentation) presentations.set(id, { ...presentation, explanation: { ...presentation.explanation, ...facts } })
  }
  return presentations
}

/** A crew request a person must settle: a review handoff, or a typed decide or provide request for a human. */
function addressedToPerson(wait: WorkStreamWaitRow) {
  if (wait.type === 'review') return true
  const kind = wait.structured?.request.kind
  return (kind === 'decide' || kind === 'provide') && wait.actor === 'human'
}

/**
 * When local evidence first shows the delivery over: per designated pull request the earliest merge
 * (or, for `pr-review`, close) observation, and the latest of those across them. Undefined when no
 * observation carries a time.
 */
export function deliveryEndedAt(evidence: Evidence): number | undefined {
  const reference = codeHostingRegistry.resolve(evidence.metadata)?.reference
  if (!reference?.changeRequest) return undefined
  const review = serverFinishMode(evidence.state, evidence.metadata) === 'pr-review'
  const ends = review ? ['merged', 'closed'] : ['merged']
  const view = deliveryView(evidence.metadata)
  const pullRequests = review ? view.pullRequests.filter((pullRequest) => pullRequest.primary) : view.pullRequests
  let latest: number | undefined
  for (const pullRequest of pullRequests) {
    const times: number[] = []
    if (ends.includes(pullRequest.state) && pullRequest.at) times.push(Date.parse(pullRequest.at))
    const events = deliveryEventsForReference(
      { ...reference, repository: pullRequest.repository, changeRequest: { number: pullRequest.number } },
      evidence.events
    )
    for (const event of events)
      if (ends.some((end) => event.output === `pull_request.${end}` || event.data.pullRequestState === end))
        times.push(Date.parse(event.occurredAt))
    const first = Math.min(...times.filter(Number.isFinite))
    if (!Number.isFinite(first)) return undefined
    latest = Math.max(latest ?? first, first)
  }
  return latest
}

/**
 * Holds from outside the crew that closed after the delivery ended without an approval: a review
 * sent back, an input request decided with any option, a question answered or dismissed, a manual hold
 * cleared. Each is a person's (or an outside agent's) decision made after the merge, and the server
 * does not act on it; the delivery participant does. Only an approved review gate lets the server
 * finish. A dependency closing is not a decision about this delivery (its work finished or was
 * unlocked, or someone dropped the edge), so it never hands over. With no time for the end, the
 * moment the flow reached its current version stands in, so earlier passes never count.
 */
async function decidedHolds(store: DbHandle, workStreamId: string, since: Date) {
  const closed = await store
    .select()
    .from(workStreamWaits)
    .where(
      and(
        eq(workStreamWaits.workStreamId, workStreamId),
        sql`${workStreamWaits.closedAt} IS NOT NULL`,
        sql`${workStreamWaits.closedAt} >= ${since.toISOString()}::timestamptz`
      )
    )
  const candidates = closed.filter((wait) => wait.type !== 'dependency' && wait.resolution !== 'approved')
  if (!candidates.length) return []
  const { outsideHolds } = await classifyMergeWaits(store, workStreamId, candidates)
  return outsideHolds.sort((a, b) => (a.closedAt?.getTime() ?? 0) - (b.closedAt?.getTime() ?? 0))
}

/** The time from which a closed hold counts as a decision on this delivery (see {@link decidedHolds}). */
async function decisionCutoff(store: DbHandle, workStreamId: string, evidence: Evidence) {
  const ended = deliveryEndedAt(evidence)
  if (ended !== undefined) return new Date(ended)
  const [run] = await store
    .select({ updatedAt: workStreamFlowRuns.updatedAt })
    .from(workStreamFlowRuns)
    .where(eq(workStreamFlowRuns.workStreamId, workStreamId))
  return run?.updatedAt ?? new Date()
}

/** Thrown inside the completing transaction when a hold closed without an approval since the merge. */
class MergeDecidedError extends Error {
  constructor(readonly decided: WorkStreamWaitRow[]) {
    super('A hold from outside the crew closed without an approval; the delivery participant decides')
  }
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
async function refusalRecipient(run: typeof workStreamFlowRuns.$inferSelect, squadId: string, store: DbHandle = db) {
  const owner = completionDeliveryOwner(run)
  if (owner) return owner.agentId
  const [squad] = await store.select({ managerId: squads.managerAgentId }).from(squads).where(eq(squads.id, squadId))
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
export async function isCurrentMergeFinishMessage(
  message: { metadata: unknown; recipientId: string | null },
  store: DbHandle = db
) {
  const metadata = message.metadata as { workStreamId?: unknown; flowVersion?: unknown; reason?: unknown } | null
  // Owner notices are not crew mail; nothing about them goes stale.
  if (metadata?.reason !== 'refused' && metadata?.reason !== 'decided') return true
  if (typeof metadata.workStreamId !== 'string' || typeof metadata.flowVersion !== 'number' || !message.recipientId)
    return false
  const [stream] = await store.select().from(workStreams).where(eq(workStreams.id, metadata.workStreamId))
  const [run] = await store
    .select()
    .from(workStreamFlowRuns)
    .where(eq(workStreamFlowRuns.workStreamId, metadata.workStreamId))
  if (!stream || !run?.activated || stream.status !== 'active' || stream.pause) return false
  if (run.state.status !== 'completion-ready' || run.version !== metadata.flowVersion) return false
  return (await refusalRecipient(run, stream.squadId, store)) === message.recipientId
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
  // Only an approved review gate lets the server finish; any other close is the participant's to act on.
  const cutoff = await decisionCutoff(db, workStreamId, evidence)
  const decided = await decidedHolds(db, workStreamId, cutoff)
  if (decided.length) {
    await clearRetry(workStreamId)
    return handOver(stream, run, decided)
  }
  if (await refusalAlreadySent(await mergeRefusalKey(workStreamId, run.version))) return 'refused'

  let settled: Awaited<ReturnType<typeof settleCrewWaits>> | undefined
  try {
    const { finishFlowOnVerifiedMerge } = await import('./execution')
    await finishFlowOnVerifiedMerge(workStreamId, run.version, async (tx, _locked, waits) => {
      settled = await settleCrewWaits(tx, workStreamId, waits)
      // A decision may have landed while the code host was asked: it wins over the finish.
      const late = await decidedHolds(tx, workStreamId, cutoff)
      if (late.length) throw new MergeDecidedError(late)
    })
  } catch (error) {
    if (error instanceof MergeHeldError) {
      await clearRetry(workStreamId)
      return reportHeld(stream, run, error.holds)
    }
    if (error instanceof MergeDecidedError) {
      await clearRetry(workStreamId)
      return handOver(stream, run, error.decided)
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
      `The delivery pull request for work stream ${workStreamRef(stream)} merged, but the stream stays open: it is held by a wait from outside its crew, or by a request a person must settle. When the last of these closes, Ficus finishes it only if every one closed as an approved review; any other close goes to the delivery participant to decide:`,
      ...holds.map(describeWait),
    ].join('\n'),
    `merge-finish-held:${stream.id}:${run.version}:${digest(holds.map((hold) => hold.id).sort())}`,
    'held'
  )
  return 'held'
}

function describeDecision(wait: WorkStreamWaitRow) {
  const how =
    wait.resolution === 'sent_back'
      ? 'sent back'
      : wait.resolution === 'answered'
        ? 'answered'
        : wait.type === 'question' && wait.resolution === 'cleared'
          ? 'dismissed or closed'
          : (wait.resolution ?? 'closed')
  const note = (wait.resolutionNote ?? '').replace(/\s+/g, ' ').trim()
  return `${describeWait(wait)}, ${how}${note ? `: ${note.length > 300 ? `${note.slice(0, 299)}…` : note}` : ''}`
}

/**
 * Tell the delivery participant (or the squad manager when the flow has none), once per flow version
 * and set of decided holds, that the delivery merged and a hold closed without an approval, so it
 * decides whether to finish or start follow-up work. Idempotent across bursts and reconciler passes.
 */
async function handOver(
  stream: typeof workStreams.$inferSelect,
  run: typeof workStreamFlowRuns.$inferSelect,
  decided: WorkStreamWaitRow[]
): Promise<'handed-over'> {
  const recipientId = await refusalRecipient(run, stream.squadId)
  if (!recipientId) return 'handed-over'
  const ref = workStreamRef(stream)
  await InboxMessage.sendOnce(
    {
      recipientId,
      senderType: 'system',
      subject: `Delivery merged; your decision: work stream ${ref}`,
      content: [
        `The delivery pull request for work stream ${ref} merged. A hold from outside the crew kept the stream open, and it closed without an approval:`,
        ...decided.map(describeDecision),
        '',
        `Ficus does not finish the stream on this. Read the decision and choose: if nothing more is needed, finish with \`ficus workstream finish ${ref} --version ${run.version}\`; if it asks for more work, tell the owner and propose follow-up work rather than finishing silently. Do not rewrite the base branch.`,
      ].join('\n'),
      metadata: { source: MERGE_FINISH_SOURCE, reason: 'decided', workStreamId: stream.id, flowVersion: run.version },
      wakeEligible: true,
    },
    `merge-finish-decided:${stream.id}:${run.version}:${digest(decided.map((wait) => wait.id).sort())}`
  )
  return 'handed-over'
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

/** Streams with a finish attempt running in this process, and whether another was asked for meanwhile. */
const inFlight = new Map<string, { again: boolean; done: Promise<void> }>()

async function finishOnce(workStreamId: string) {
  try {
    // A hold closing is new information, so it does not wait for a backoff.
    await reconcileMergeFinishes([workStreamId], { ignoreBackoff: true })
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
const unsubscribes: Array<() => void> = []
export function initMergeFinishHandlers() {
  if (initialized) return
  initialized = true
  const on = <K extends keyof EventMap>(event: K, handler: (data: EventMap[K]) => void) => {
    unsubscribes.push(eventEmitter.on(event, handler))
  }
  on('workStream.updated', ({ workStreamId }) => finishMergedAfterHoldClosed([workStreamId]))
  for (const event of ['agent-question.answered', 'agent-question.dismissed'] as const)
    on(event, async ({ questionId }) => {
      try {
        await finishMergedAfterHoldClosed(await questionStreamIds(questionId))
      } catch (error) {
        log.warn('Server merge finish after a question closed failed', error)
      }
    })
  for (const event of ['workStream.done', 'workStream.canceled'] as const)
    on(event, async ({ workStreamId }) => {
      try {
        await finishMergedAfterHoldClosed(await dependentStreamIds(workStreamId))
      } catch (error) {
        log.warn('Server merge finish after a dependency settled failed', error)
      }
    })
}

/** Removes only the listeners {@link initMergeFinishHandlers} registered. */
export function resetMergeFinishHandlersForTest() {
  for (const off of unsubscribes.splice(0)) off()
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
