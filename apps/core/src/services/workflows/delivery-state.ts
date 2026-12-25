import {
  readGitHubDeliverySnapshot,
  DELIVERY_SNAPSHOT_MAX_AGE_MS,
  type GitHubDeliverySnapshot,
} from '../integrations/github/delivery-presentation'
import { and, eq, inArray, sql } from 'drizzle-orm'
import {
  workStreamFlowRuns,
  workStreams,
  squads,
  integrationOutputEvents,
  integrationOutputDeliveries,
  integrationEventPollingCursors,
  githubFeedbackSources,
} from '../../db'
import type { DbHandle } from '../work-streams/waits'
import { codeHostingRegistry } from '../integrations/code-hosting'
import {
  deliveryPullRequests,
  workflowFollowsChanges,
  effectiveCompletionMode,
  localMergeNeedsReview,
  type WorkflowRun,
  type IntegrationOutputFact,
  type CodeHostDeliveryReason,
  type CodeHostReference,
  type WorkStreamDeliveryExplanation,
  type WorkStreamDeliveryGateFacts,
  type WorkStreamDeliveryPresentation,
  type WorkStreamDeliveryHold,
  canonicalCompletionMode,
  isStackedDependencyEdge,
} from '@ficus/shared'
import { deliveryView } from '../work-streams/delivery-pull-requests'

/** A linked PR with event routing is an external wait, not abandoned delivery setup. */
export function awaitsCodeHostDelivery(state: WorkflowRun, metadata: unknown): boolean {
  return (
    state.status === 'completion-ready' &&
    ['pr-review', 'reviewed-merge', 'auto-merge'].includes(canonicalCompletionMode(state.definition.completion.mode)) &&
    workflowFollowsChanges(state.definition.completion) &&
    !!codeHostingRegistry.resolve(metadata)?.reference.changeRequest
  )
}

export async function externalDeliveryStreamIds(store: DbHandle, streams: Array<{ id: string; metadata: unknown }>) {
  if (!streams.length) return new Set<string>()
  const runs = await store
    .select()
    .from(workStreamFlowRuns)
    .where(
      and(
        inArray(
          workStreamFlowRuns.workStreamId,
          streams.map((s) => s.id)
        ),
        eq(workStreamFlowRuns.activated, true)
      )
    )
  const metadata = new Map(streams.map((s) => [s.id, s.metadata]))
  return new Set(
    runs
      .filter((run) => awaitsCodeHostDelivery(run.state, metadata.get(run.workStreamId)))
      .map((run) => run.workStreamId)
  )
}

export type DeliveryEvent = IntegrationOutputFact & { integration: string; connectionId?: string; observedAt?: string }

/** Provider occurrence time of one piece of delivery evidence. */
export const deliveryEventTime = (event: DeliveryEvent) => Date.parse(event.occurredAt)

/** When the evidence last spoke for its pull request: a native snapshot clock can be newer than the event. */
export function deliveryEvidenceTime(event: DeliveryEvent): number {
  const updated = typeof event.data.snapshotAt === 'string' ? Date.parse(event.data.snapshotAt) : NaN
  return Number.isFinite(updated) ? Math.max(deliveryEventTime(event), updated) : deliveryEventTime(event)
}

/** The head commit an event reports for its pull request, when it carries one. */
export const deliveryEventHead = (event: IntegrationOutputFact) =>
  (event.data.pullRequest as { headSha?: string } | undefined)?.headSha

/** Evidence for exactly this change request (integration, connection, repository, number), newest first. */
export function deliveryEventsForReference(reference: CodeHostReference, events: DeliveryEvent[]): DeliveryEvent[] {
  return events
    .filter((event) => {
      const pr = event.data.pullRequest as { number?: number } | undefined
      return (
        event.integration === reference.integration &&
        (!reference.connectionId || event.connectionId === reference.connectionId) &&
        event.data.repository === reference.repository.toLowerCase() &&
        pr?.number === reference.changeRequest!.number &&
        Number.isFinite(Date.parse(event.occurredAt))
      )
    })
    .sort((a, b) => deliveryEvidenceTime(b) - deliveryEvidenceTime(a))
}

/**
 * CI outputs. Neither a workflow run nor the notice about all checks on a commit establishes the
 * current head, and neither one reads as merge readiness: only a provider snapshot does.
 */
const CI_OUTPUTS = ['pull_request.ci_completed', 'pull_request.checks_reported']

/**
 * The pull request's current head: the newest non-CI evidence naming one. Late CI on an old
 * commit cannot change the head. Undefined when no well-formed head has been observed.
 */
export function deliveryCurrentHead(matching: DeliveryEvent[]): { snapshot: DeliveryEvent; head: string } | undefined {
  const snapshot = matching.find((event) => !CI_OUTPUTS.includes(event.output) && deliveryEventHead(event))
  const head = snapshot && deliveryEventHead(snapshot)
  return snapshot && head && /^[a-f0-9]{40}$/.test(head) ? { snapshot, head } : undefined
}

/**
 * Whether local evidence shows every designated delivery pull request merged: a merged event or
 * lifecycle fact (including the poller's snapshot), or the stream's recorded delivery state.
 * Merge is terminal, so any positive observation holds; a closed-unmerged request never counts.
 */
function designatedPullRequestsMerged(metadata: unknown, events: DeliveryEvent[]): boolean {
  const recorded = new Map(
    deliveryView(metadata).pullRequests.map((pullRequest) => [pullRequest.key, pullRequest.state])
  )
  const designated = deliveryPullRequests(metadata)
  return (
    designated.length > 0 &&
    designated.every(
      (resource) =>
        recorded.get(resource.key) === 'merged' ||
        deliveryEventsForReference(
          {
            integration: resource.integration,
            repository: resource.repository,
            changeRequest: { number: resource.number },
            ...(resource.connectionId ? { connectionId: resource.connectionId } : {}),
          },
          events
        ).some((event) => event.output === 'pull_request.merged' || event.data.pullRequestState === 'merged')
    )
  )
}

/** Internal classification: the published kind plus the evidence that produced it. */
type ObservedPullRequest = { repository: string; number: number; state: 'open' | 'merged' | 'closed' }
type GateResult = {
  kind: 'approval' | 'review' | 'merge' | 'external' | 'setup' | 'failure' | 'merged'
  /** An `approval` that is a merge review before a local merge. */
  mergeReview?: true
  explanation?: WorkStreamDeliveryExplanation & {
    /** This gate's own pull request, with its last observed state. */
    pullRequest?: ObservedPullRequest
  }
}

/**
 * Read only event evidence routed to this stream by the integration runtime. A
 * workflow success is NOT aggregate CI success. Only a current PR snapshot can
 * assert merge readiness; unknown evidence remains an external wait.
 */
function classifyPrimaryDeliveryPresentation(
  state: WorkflowRun,
  metadata: unknown,
  events: DeliveryEvent[],
  policies?: { allowAutoMerge?: boolean }
): GateResult | undefined {
  if (state.status !== 'completion-ready') return undefined
  // A merge-mode stream that merges locally has no external wait: the agent merges and
  // finishes, like any other non-pull-request mode, so it falls through to undefined below.
  const mode = effectiveCompletionMode(state.definition.completion.mode, metadata)
  if (mode === 'review-approval') return { kind: 'approval' }
  // ...unless its delivery mode needs a person (mergeRequiresPerson): then a person reviews before the merge.
  if (mode === 'local-merge' && localMergeNeedsReview(state.definition.completion.mode, metadata, policies))
    return { kind: 'approval', mergeReview: true }
  // Reviewers wait for lifecycle events, not permission to merge or green CI.
  // Completion still verifies live state in finishFlow; an event is not a finish permit.
  if (mode === 'pr-review')
    return awaitsCodeHostDelivery(state, metadata)
      ? { kind: 'external' }
      : { kind: 'setup', explanation: { setupReason: 'unbound' } }
  if (!['reviewed-merge', 'auto-merge', 'direct-merge'].includes(mode)) return undefined
  const git = (metadata as { git?: { commit?: string; branch?: string; baseBranch?: string } } | null)?.git
  if (mode === 'direct-merge') {
    const factsComplete =
      !!codeHostingRegistry.resolve(metadata) &&
      typeof git?.commit === 'string' &&
      /^[a-f0-9]{40}$/.test(git.commit) &&
      typeof git?.baseBranch === 'string' &&
      !!git.baseBranch.trim()
    return factsComplete ? { kind: 'external' } : { kind: 'setup', explanation: { setupReason: 'direct-merge-facts' } }
  }
  if (!awaitsCodeHostDelivery(state, metadata)) {
    if (!codeHostingRegistry.resolve(metadata)?.reference.changeRequest)
      return { kind: 'setup', explanation: { setupReason: 'unbound' } }
    // Nothing routes the merge to a flow that opted out of following, so say so when it already
    // happened: the next step is finishing, not merging.
    return {
      kind: 'setup',
      explanation: {
        setupReason: 'not-following-changes',
        ...(designatedPullRequestsMerged(metadata, events) ? { codeHostReason: 'merged' as const } : {}),
      },
    }
  }
  const reference = codeHostingRegistry.resolve(metadata)!.reference
  const time = deliveryEventTime
  const snapshotTime = deliveryEvidenceTime
  const matching = deliveryEventsForReference(reference, events)
  const head = deliveryEventHead
  /**
   * Last-observed provider gate facts for the current snapshot, when it carries any. Live check events that
   * are still pending outrank the snapshot's rollup; `snapshotCurrent: false` drops the snapshot's own
   * merge/check/review facts, which a stale observation can no longer vouch for.
   */
  const gateFacts = (eventsPending = false, snapshotCurrent = true): WorkStreamDeliveryGateFacts | undefined => {
    const facts: WorkStreamDeliveryGateFacts = {}
    if (snapshotCurrent && typeof snapshot?.data.mergeState === 'string') facts.mergeState = snapshot.data.mergeState
    if (eventsPending) facts.checksState = 'pending'
    else if (
      snapshotCurrent &&
      typeof snapshot?.data.checksState === 'string' &&
      ['success', 'failure', 'pending', 'unknown'].includes(snapshot.data.checksState)
    )
      facts.checksState = snapshot.data.checksState as WorkStreamDeliveryGateFacts['checksState']
    if (
      snapshotCurrent &&
      typeof snapshot?.data.reviewDecision === 'string' &&
      ['required', 'approved', 'changes_requested', 'unknown'].includes(snapshot.data.reviewDecision)
    )
      facts.reviewDecision = snapshot.data.reviewDecision as WorkStreamDeliveryGateFacts['reviewDecision']
    if (snapshot?.data.draft === true) facts.draft = true
    if (snapshotCurrent && snapshot?.data.pendingHumanReview === true) facts.pendingHumanReview = true
    return Object.keys(facts).length ? facts : undefined
  }
  /** This pull request's last observed lifecycle state, when any event asserts one. */
  const observedState = (): 'open' | 'merged' | 'closed' | undefined => {
    if (lifecycle?.data.pullRequestState === 'merged' || lifecycle?.output === 'pull_request.merged') return 'merged'
    if (lifecycle?.data.pullRequestState === 'closed' || lifecycle?.output === 'pull_request.closed') return 'closed'
    if (lifecycle?.data.pullRequestState === 'open') return 'open'
    if (
      typeof snapshot?.data.pullRequestState === 'string' &&
      ['open', 'merged', 'closed'].includes(snapshot.data.pullRequestState)
    )
      return snapshot.data.pullRequestState as 'open' | 'merged' | 'closed'
    return undefined
  }
  const observedPullRequest = () => {
    const state = observedState()
    return state
      ? { pullRequest: { repository: reference.repository, number: reference.changeRequest!.number, state } }
      : {}
  }
  // Late CI on an old commit cannot change the PR's head. Reviews may also be
  // delivered out of order, hence the provider occurrence timestamp ordering.
  const observedHead = deliveryCurrentHead(matching)
  const snapshot = observedHead?.snapshot
  const currentHead = observedHead?.head
  if (!currentHead) {
    return { kind: matching[0]?.data.state === 'failure' ? 'failure' : 'external' }
  }
  if (
    (git?.branch && snapshot?.data.headBranch && git.branch !== snapshot.data.headBranch) ||
    (git?.baseBranch && snapshot?.data.baseBranch && git.baseBranch !== snapshot.data.baseBranch)
  ) {
    const branchMismatch: WorkStreamDeliveryExplanation['branchMismatch'] = {}
    const headBranch = typeof snapshot?.data.headBranch === 'string' ? snapshot.data.headBranch : undefined
    const baseBranch = typeof snapshot?.data.baseBranch === 'string' ? snapshot.data.baseBranch : undefined
    if (git?.branch && headBranch && git.branch !== headBranch) {
      branchMismatch.streamBranch = git.branch
      branchMismatch.pullRequestBranch = headBranch
    }
    if (git?.baseBranch && baseBranch && git.baseBranch !== baseBranch) {
      branchMismatch.streamBaseBranch = git.baseBranch
      branchMismatch.pullRequestBaseBranch = baseBranch
    }
    const gates = gateFacts()
    return {
      kind: 'setup',
      explanation: { setupReason: 'branch-mismatch', branchMismatch, ...(gates ? { gates } : {}) },
    }
  }
  const current = matching.filter((event) => head(event) === currentHead)
  const fresh = (event: DeliveryEvent | undefined) =>
    !!event &&
    (event.observedAt === undefined ||
      (Date.now() - Date.parse(event.observedAt) <= DELIVERY_SNAPSHOT_MAX_AGE_MS &&
        Date.now() - Date.parse(event.observedAt) >= -60_000))
  // Full native snapshots can arrive on reviews/comments as well as updates,
  // or through the asynchronous presentation-only polling cache.
  // Omitted fields are sparse evidence; explicit unknown fields supersede older
  // readiness. Searching past them would resurrect a gate the provider no longer proves.
  const aggregate = current.find((event) => typeof event.data.mergeState === 'string')
  const checkRollup = current.find(
    (event) => typeof event.data.checksState === 'string' || event.data.mergeState === 'clean'
  )
  const proofTime = (predicate: (event: DeliveryEvent) => boolean) => {
    const proof = current.find((event) => event.data.mergeState === 'clean' || predicate(event))
    return proof ? snapshotTime(proof) : -Infinity
  }
  const ciProof = proofTime((event) => ['success', 'pending', 'failure'].includes(String(event.data.checksState)))
  const reviewProof = proofTime((event) =>
    ['approved', 'required', 'changes_requested'].includes(String(event.data.reviewDecision))
  )
  const conflictProof = proofTime(
    (event) => typeof event.data.mergeState === 'string' && event.data.mergeState !== 'unknown'
  )
  const lifecycle = current.find(
    (event) =>
      event.data.pullRequestState ||
      ['pull_request.updated', 'pull_request.merged', 'pull_request.closed'].includes(event.output)
  )
  // A merged pull request's gates no longer describe anything left to wait on.
  if (lifecycle?.data.pullRequestState === 'merged' || lifecycle?.output === 'pull_request.merged')
    return { kind: 'merged', explanation: observedPullRequest() }
  if (lifecycle?.data.pullRequestState === 'closed' || lifecycle?.output === 'pull_request.closed')
    return { kind: 'failure', explanation: { codeHostReason: 'closed' } }
  const latestChecks = new Map<string, DeliveryEvent>()
  for (const event of current.filter(
    (event) => event.output === 'pull_request.ci_completed' && time(event) >= ciProof
  )) {
    const workflow =
      (event.data.ci as { workflowId?: string } | undefined)?.workflowId || event.ordering?.key || event.eventKey
    if (!latestChecks.has(workflow)) latestChecks.set(workflow, event)
  }
  const checks = [...latestChecks.values()]
  // Reuse the classifier's exact head/supersession boundaries for the label;
  // the reason must never revive evidence that no longer decides this gate.
  const conflict = current.some(
    (event) =>
      snapshotTime(event) >= conflictProof && (event.data.mergeConflict === true || event.data.mergeState === 'dirty')
  )
  const failedChecks =
    current.some((event) => snapshotTime(event) >= ciProof && event.data.checksState === 'failure') ||
    checks.some((event) => ['failure', 'cancelled', 'timed_out', 'action_required'].includes(String(event.data.state)))
  const changesRequested = current.some(
    (event) =>
      (snapshotTime(event) >= reviewProof && event.data.reviewDecision === 'changes_requested') ||
      (time(event) >= reviewProof &&
        event.data.state === 'changes_requested' &&
        (!event.data.reviewedHeadSha || event.data.reviewedHeadSha === currentHead))
  )
  // Draft is a non-readiness fact, never permission to hide a real failure.
  if (conflict || failedChecks || changesRequested) {
    const codeHostReason: CodeHostDeliveryReason = conflict
      ? 'merge-conflict'
      : failedChecks
        ? 'ci-failed'
        : 'changes-requested'
    return { kind: 'failure', explanation: { codeHostReason } }
  }
  if (snapshot?.data.draft === true || lifecycle?.data.pullRequestState === 'unknown') {
    const gates = gateFacts()
    return {
      kind: 'external',
      explanation: {
        ...observedPullRequest(),
        ...(gates ? { gates } : {}),
        ...(snapshot?.data.draft === true ? { codeHostReason: 'draft' as const } : {}),
      },
    }
  }
  // A human review requirement is a standing fact of the current head, not a
  // readiness proof: it persists after its observation ages until newer
  // same-head evidence speaks against it. Merge, close and a new head are
  // handled above; this never invents a requirement without evidence.
  const reviewSnapshot = current.find((event) => typeof event.data.reviewDecision === 'string')
  const approvedSince = (evidence: DeliveryEvent) =>
    current.some(
      (event) =>
        event.output === 'pull_request.reviewed' &&
        event.data.state === 'approved' &&
        (!event.data.reviewedHeadSha || event.data.reviewedHeadSha === currentHead) &&
        time(event) > snapshotTime(evidence)
    )
  if (reviewSnapshot?.data.reviewDecision === 'required' && !approvedSince(reviewSnapshot))
    return { kind: 'review', explanation: observedPullRequest() }
  const requestsHumanReview = (event: DeliveryEvent): boolean | undefined =>
    typeof event.data.pendingHumanReview === 'boolean'
      ? event.data.pendingHumanReview
      : event.output === 'pull_request.review_requested' &&
          ((event.data.requestedReviewerType === 'User' &&
            typeof event.data.requestedReviewer === 'string' &&
            event.data.requestedReviewer.length > 0) ||
            (typeof event.data.requestedTeam === 'string' && event.data.requestedTeam.length > 0))
        ? true
        : undefined
  // Sparse events (comments, CI) omit reviewer facts and cannot clear a request.
  const reviewRequest = current.find((event) => requestsHumanReview(event) !== undefined)
  if (reviewRequest && requestsHumanReview(reviewRequest)) return { kind: 'review', explanation: observedPullRequest() }
  const pending =
    checks.some((event) => ['pending', 'queued', 'in_progress', 'requested'].includes(String(event.data.state))) ||
    checkRollup?.data.checksState === 'pending'
  if (
    aggregate?.data.mergeState === 'clean' &&
    fresh(aggregate) &&
    !pending &&
    (mode === 'reviewed-merge' || policies?.allowAutoMerge === false)
  )
    return { kind: 'merge', explanation: observedPullRequest() }
  const finalGates = gateFacts(pending, fresh(snapshot))
  const currentPending =
    checks.some(
      (event) =>
        fresh(event) &&
        (!checkRollup || snapshotTime(event) >= snapshotTime(checkRollup)) &&
        ['pending', 'queued', 'in_progress', 'requested'].includes(String(event.data.state))
    ) ||
    (fresh(checkRollup) && checkRollup?.data.checksState === 'pending')
  // Clean is a provider readiness proof, but a newer explicit unknown rollup
  // cannot be advertised as ready. This refines text only, not merge policy.
  const ready =
    aggregate?.data.mergeState === 'clean' &&
    fresh(aggregate) &&
    !pending &&
    !(checkRollup?.data.checksState === 'unknown' && snapshotTime(checkRollup) > snapshotTime(aggregate)) &&
    !(reviewSnapshot?.data.reviewDecision === 'unknown' && snapshotTime(reviewSnapshot) > snapshotTime(aggregate))
  const codeHostReason: CodeHostDeliveryReason | undefined = currentPending
    ? 'ci-pending'
    : ready
      ? 'awaiting-merge'
      : undefined
  return {
    kind: 'external',
    explanation: {
      ...observedPullRequest(),
      ...(finalGates ? { gates: finalGates } : {}),
      ...(codeHostReason ? { codeHostReason } : {}),
    },
  }
}

/** All designated PRs participate; an unknown extra PR cannot advertise a ready merge. */
export function classifyDeliveryPresentation(
  state: WorkflowRun,
  metadata: unknown,
  events: DeliveryEvent[],
  policies?: { allowAutoMerge?: boolean }
): WorkStreamDeliveryPresentation | undefined {
  const primary = classifyPrimaryDeliveryPresentation(state, metadata, events, policies)
  if (!primary) return undefined
  const aggregate =
    ['reviewed-merge', 'auto-merge'].includes(effectiveCompletionMode(state.definition.completion.mode, metadata)) &&
    primary.kind !== 'setup'
  const gates = aggregate
    ? [
        primary,
        ...deliveryPullRequests(metadata)
          .filter((resource) => resource.source !== 'delivery')
          .map((resource) =>
            classifyPrimaryDeliveryPresentation(
              state,
              {
                codeHost: {
                  integration: resource.integration,
                  repository: resource.repository,
                  changeRequest: { number: resource.number },
                  ...(resource.connectionId ? { connectionId: resource.connectionId } : {}),
                },
              },
              events,
              policies
            )!
          ),
      ]
    : [primary]
  const winner =
    (['setup', 'failure', 'review', 'external', 'merge'] as const)
      .map((kind) => gates.find((gate) => gate.kind === kind))
      .find(Boolean) ?? primary
  return explainPresentation(winner.kind === 'merged' ? 'external' : winner.kind, winner, gates, metadata)
}

/**
 * Publish the kind with only the explanation fields its consumers render (and, for an
 * approval, whether it is a merge review):
 * setup reasons for `setup`, canonical reasons for `failure`/`external`,
 * gate facts and pull requests for `setup`/`external`.
 * Pull request states prefer the classifier's observed evidence over the
 * metadata delivery view, which is open until a merge or close is observed.
 */
function explainPresentation(
  kind: WorkStreamDeliveryPresentation['kind'],
  winner: GateResult,
  gates: GateResult[],
  metadata: unknown
): WorkStreamDeliveryPresentation {
  if (kind === 'failure')
    return winner.explanation?.codeHostReason
      ? { kind, explanation: { codeHostReason: winner.explanation.codeHostReason } }
      : { kind }
  if (kind === 'approval' && winner.mergeReview) return { kind, mergeReview: true }
  if (kind !== 'setup' && kind !== 'external') return { kind }
  const explanation: WorkStreamDeliveryExplanation = {}
  if (winner.explanation?.codeHostReason) {
    // Do not imply that automatic merge is all that remains while another
    // designated PR still lacks readiness. Keep the canonical winning PR/kind.
    const allReady = gates.every(
      (gate) => gate.kind === 'merged' || gate.kind === 'merge' || gate.explanation?.codeHostReason === 'awaiting-merge'
    )
    if (winner.explanation.codeHostReason !== 'awaiting-merge' || allReady)
      explanation.codeHostReason = winner.explanation.codeHostReason
  }
  if (kind === 'external' && gates.every((gate) => gate.kind === 'merged')) explanation.codeHostReason = 'merged'
  if (kind === 'setup') {
    if (winner.explanation?.setupReason) explanation.setupReason = winner.explanation.setupReason
    if (winner.explanation?.branchMismatch) explanation.branchMismatch = winner.explanation.branchMismatch
  }
  if (winner.explanation?.gates) explanation.gates = winner.explanation.gates
  const observed = new Map(
    gates
      .map((gate) => gate.explanation?.pullRequest)
      .filter((pullRequest): pullRequest is ObservedPullRequest => !!pullRequest)
      // Designated PRs can span repositories, so a number alone is not an identity.
      .map((pullRequest) => [`${pullRequest.repository.toLowerCase()}#${pullRequest.number}`, pullRequest.state])
  )
  const pullRequests = deliveryView(metadata).pullRequests.map(({ repository, number, state }) => ({
    number,
    state: observed.get(`${repository.toLowerCase()}#${number}`) ?? state,
  }))
  if (pullRequests.length) explanation.pullRequests = pullRequests
  return Object.keys(explanation).length ? { kind, explanation } : { kind }
}

/** One completion-ready flow with the local delivery evidence routed to it. */
export interface DeliveryEvidence {
  id: string
  squadId: string
  /** The flow version the evidence was read at; a wake is bound to it. */
  version: number
  state: WorkflowRun
  metadata: unknown
  policies: { allowAutoMerge?: boolean }
  events: DeliveryEvent[]
}

/**
 * Batched local reads only: routed delivery events plus the presentation-only
 * snapshot cache, for activated completion-ready flows. Never a provider request.
 *
 * Every work-stream list and the Action Center call this, so each read asks only for what
 * it uses. It used to select whole squad metadata per run (to read one policy flag), the
 * flow state of runs that are not completion-ready, and whole polling cursors (to read one
 * key): megabytes of JSON per call on a squad with a few hundred pull requests.
 */
export async function loadDeliveryEvidence(store: DbHandle, ids: string[]): Promise<DeliveryEvidence[]> {
  if (!ids.length) return []
  const runs = await store
    .select({
      id: workStreamFlowRuns.workStreamId,
      version: workStreamFlowRuns.version,
      state: workStreamFlowRuns.state,
      metadata: workStreams.metadata,
      // Only a JSON `true` counts, as before.
      allowAutoMerge: sql<boolean | null>`${squads.metadata}->'policies'->'allowAutoMerge' = 'true'::jsonb`,
      squadId: workStreams.squadId,
    })
    .from(workStreamFlowRuns)
    .innerJoin(workStreams, eq(workStreams.id, workStreamFlowRuns.workStreamId))
    .innerJoin(squads, eq(squads.id, workStreams.squadId))
    .where(
      and(
        inArray(workStreamFlowRuns.workStreamId, ids),
        eq(workStreamFlowRuns.activated, true),
        sql`${workStreamFlowRuns.state}->>'status' = 'completion-ready'`
      )
    )
  const candidates = runs.filter((run) => run.state.status === 'completion-ready')
  if (!candidates.length) return []
  const rows = await store
    .select({
      id: integrationOutputDeliveries.workStreamId,
      fact: integrationOutputEvents.fact,
      integration: integrationOutputEvents.integration,
      authority: integrationOutputEvents.authority,
      observedAt: integrationOutputEvents.createdAt,
    })
    .from(integrationOutputDeliveries)
    .innerJoin(integrationOutputEvents, eq(integrationOutputEvents.id, integrationOutputDeliveries.eventId))
    .where(
      inArray(
        integrationOutputDeliveries.workStreamId,
        candidates.map((run) => run.id)
      )
    )
  const reviewFacts = await loadSourceReviewFacts(store, rows)
  const byStream = new Map<string, DeliveryEvent[]>()
  for (const row of rows) {
    const facts = byStream.get(row.id) ?? []
    const revisionId = canonicalReviewRevision(row)
    const proven = revisionId ? reviewFacts.get(revisionId) : undefined
    facts.push({
      ...row.fact,
      ...(proven ? { data: { ...row.fact.data, ...proven } } : {}),
      integration: row.integration,
      observedAt: row.observedAt.toISOString(),
      ...(row.authority.kind === 'connection' ? { connectionId: row.authority.connectionId } : {}),
    })
    byStream.set(row.id, facts)
  }
  // The snapshot is one small key of the cursor; the rest is the poller's own state.
  const cached = await store
    .select({
      deliveryPresentation: sql<unknown>`${integrationEventPollingCursors.cursor}->'deliveryPresentation'`,
    })
    .from(integrationEventPollingCursors)
    .where(
      and(
        eq(integrationEventPollingCursors.providerKey, 'github'),
        inArray(sql`${integrationEventPollingCursors.cursor}->'deliveryPresentation'->>'squadId'`, [
          ...new Set(candidates.map((run) => run.squadId)),
        ])
      )
    )
  const now = Date.now()
  const snapshots = cached.flatMap((cursor) => {
    // Expired observations still carry the head, lifecycle and review facts;
    // deliverySnapshotEvent withholds their readiness facts.
    const snapshot = readGitHubDeliverySnapshot(cursor, now, true)
    return snapshot ? [snapshot] : []
  })
  return candidates.map((run) => ({
    id: run.id,
    squadId: run.squadId,
    version: run.version,
    state: run.state,
    metadata: run.metadata,
    policies: { allowAutoMerge: run.allowAutoMerge === true },
    events: [
      ...(byStream.get(run.id) ?? []),
      ...snapshots
        .filter((snapshot) => snapshot.squadId === run.squadId)
        .map((snapshot) => deliverySnapshotEvent(snapshot, now)),
    ],
  }))
}

type EvidenceRow = {
  fact: IntegrationOutputFact & { github?: { revisionId?: unknown } }
  integration: string
  authority: { kind: string; squadId?: string; connectionId?: string }
}

/** The feedback revision of a routed GitHub review, which carries only the content projection. */
function canonicalReviewRevision(row: EvidenceRow): string | undefined {
  const revisionId = row.fact.github?.revisionId
  return row.integration === 'github' && row.fact.output === 'pull_request.reviewed' && typeof revisionId === 'string'
    ? revisionId
    : undefined
}

const SHA = /^[a-f0-9]{40}$/
const ASSOCIATION = /^[A-Z_]{1,40}$/

/**
 * The server-normalized review facts behind one routed review: the commit it was submitted on and
 * the reviewer's repository association. A routed (author-filtered) review keeps only the reviewed
 * content projection, which omits both, so without them an exact-head approval can never be proven
 * and the delivery readiness wake never fires. Every raw source of the revision must be the same
 * review on the same pull request; disagreeing sources prove nothing (fail closed). Pure.
 */
export function sourceReviewFacts(
  canonical: IntegrationOutputFact,
  sources: IntegrationOutputFact[]
): { reviewedHeadSha: string; authorAssociation?: string } | undefined {
  const number = (fact: IntegrationOutputFact) => (fact.data.pullRequest as { number?: unknown } | undefined)?.number
  const same = sources.filter(
    (source) =>
      source.output === 'pull_request.reviewed' &&
      source.data.repository === canonical.data.repository &&
      number(source) === number(canonical)
  )
  if (!same.length || same.length !== sources.length) return undefined
  const commits = new Set(same.map((source) => source.data.reviewedHeadSha))
  const commit = [...commits][0]
  if (commits.size !== 1 || typeof commit !== 'string' || !SHA.test(commit)) return undefined
  const associations = new Set(same.map((source) => source.data.authorAssociation))
  const association = [...associations][0]
  return {
    reviewedHeadSha: commit,
    ...(associations.size === 1 && typeof association === 'string' && ASSOCIATION.test(association)
      ? { authorAssociation: association }
      : {}),
  }
}

/** Raw source facts for the routed reviews among `rows`, under the same authority, by revision. Local reads only. */
async function loadSourceReviewFacts(store: DbHandle, rows: EvidenceRow[]) {
  const canonical = new Map<string, EvidenceRow>()
  for (const row of rows) {
    const revisionId = canonicalReviewRevision(row)
    if (revisionId) canonical.set(revisionId, row)
  }
  const result = new Map<string, { reviewedHeadSha: string; authorAssociation?: string }>()
  if (!canonical.size) return result
  const sources = await store
    .select({
      revisionId: githubFeedbackSources.revisionId,
      fact: integrationOutputEvents.fact,
      authority: integrationOutputEvents.authority,
    })
    .from(githubFeedbackSources)
    .innerJoin(integrationOutputEvents, eq(integrationOutputEvents.id, githubFeedbackSources.eventId))
    .where(
      and(
        inArray(githubFeedbackSources.revisionId, [...canonical.keys()]),
        eq(integrationOutputEvents.integration, 'github'),
        sql`${integrationOutputEvents.sourceKey} NOT LIKE 'github-feedback:%'`
      )
    )
  const sameAuthority = (a: EvidenceRow['authority'], b: EvidenceRow['authority']) =>
    a.kind === b.kind && a.squadId === b.squadId && a.connectionId === b.connectionId
  for (const [revisionId, row] of canonical) {
    const facts = sources
      .filter((source) => source.revisionId === revisionId && sameAuthority(source.authority, row.authority))
      .map((source) => source.fact)
    const proven = sourceReviewFacts(row.fact, facts)
    if (proven) result.set(revisionId, proven)
  }
  return result
}

/**
 * The unmerged dependencies holding each activated, completion-ready stream's delivery: the stream
 * builds on their branches (a stacked `ready` edge), so finish refuses and its pull request must not
 * merge until each is done (`assertNoStackedDeliveryHold`). Streams nothing holds are absent. Two
 * batched local reads; none when no candidate has a dependency.
 */
export async function loadDeliveryHolds(
  store: DbHandle,
  ids: string[]
): Promise<Map<string, WorkStreamDeliveryHold[]>> {
  const result = new Map<string, WorkStreamDeliveryHold[]>()
  if (!ids.length) return result
  const rows = await store
    .select({ id: workStreams.id, dependsOn: workStreams.dependsOn, dependencyEdges: workStreams.dependencyEdges })
    .from(workStreamFlowRuns)
    .innerJoin(workStreams, eq(workStreams.id, workStreamFlowRuns.workStreamId))
    .where(
      and(
        inArray(workStreamFlowRuns.workStreamId, ids),
        eq(workStreamFlowRuns.activated, true),
        sql`${workStreamFlowRuns.state}->>'status' = 'completion-ready'`,
        sql`cardinality(${workStreams.dependsOn}) > 0`
      )
    )
  const stacked = new Map(
    rows.map((row) => [
      row.id,
      (row.dependsOn ?? []).filter((dependencyId) => isStackedDependencyEdge(row.dependencyEdges?.[dependencyId])),
    ])
  )
  const dependencyIds = [...new Set([...stacked.values()].flat())]
  if (!dependencyIds.length) return result
  const dependencies = new Map(
    (
      await store
        .select({ id: workStreams.id, number: workStreams.number, status: workStreams.status })
        .from(workStreams)
        .where(inArray(workStreams.id, dependencyIds))
    ).map((row) => [row.id, row])
  )
  for (const [id, held] of stacked) {
    const holds = held.flatMap((dependencyId): WorkStreamDeliveryHold[] => {
      const dependency = dependencies.get(dependencyId)
      // A done dependency has merged; an unreadable one still holds, as finish refuses on it too.
      if (dependency?.status === 'done') return []
      return [{ workStreamId: dependencyId, ...(dependency?.number ? { number: dependency.number } : {}) }]
    })
    if (holds.length) result.set(id, holds)
  }
  return result
}

/**
 * Batched local reads only: serialization never performs provider requests. A delivery a dependency
 * holds (`loadDeliveryHolds`, passed in, or its pending read, when the caller reads it too) has no code-host presentation:
 * changes requested or a code-host wait are not what it waits on. Only a delivery approval, a person's
 * gate backed by its own wait, is kept.
 */
export async function loadDeliveryPresentations(
  store: DbHandle,
  ids: string[],
  holds?: ReadonlyMap<string, WorkStreamDeliveryHold[]> | Promise<ReadonlyMap<string, WorkStreamDeliveryHold[]>>
) {
  const result = new Map<string, WorkStreamDeliveryPresentation>()
  const [evidence, held] = await Promise.all([loadDeliveryEvidence(store, ids), holds ?? loadDeliveryHolds(store, ids)])
  for (const run of evidence) {
    const presentation = classifyDeliveryPresentation(run.state, run.metadata, run.events, run.policies)
    if (held.has(run.id) && presentation?.kind !== 'approval') continue
    if (presentation) result.set(run.id, presentation)
  }
  // A merged stream that a hold from outside its crew keeps open says who holds it.
  const { withMergeHolds } = await import('./merge-finish')
  return withMergeHolds(store, evidence, result)
}

/**
 * In-memory evidence only: never published as activity or delivered to an agent.
 * An expired observation keeps its head, lifecycle, draft and review facts, the
 * last word on a standing review requirement, but no longer vouches for merge
 * or check readiness, so it cannot claim, or alarm with, a gate that may have moved.
 */
export function deliverySnapshotEvent(snapshot: GitHubDeliverySnapshot, now = Date.now()): DeliveryEvent {
  const age = now - Date.parse(snapshot.observedAt)
  const current = Number.isFinite(age) && age <= DELIVERY_SNAPSHOT_MAX_AGE_MS
  return {
    integration: 'github',
    connectionId: snapshot.connectionId,
    observedAt: snapshot.observedAt,
    output: 'pull_request.snapshot',
    version: 1,
    eventKey: '',
    resourceKey: '',
    subject: '',
    body: '',
    occurredAt: snapshot.observedAt,
    data: {
      repository: snapshot.repository,
      pullRequest: { number: snapshot.number, headSha: snapshot.headSha },
      headBranch: snapshot.headBranch,
      baseBranch: snapshot.baseBranch,
      pullRequestState: snapshot.state,
      draft: snapshot.draft,
      ...(current ? { mergeState: snapshot.mergeState, checksState: snapshot.checksState } : {}),
      reviewDecision: snapshot.reviewDecision,
      pendingHumanReview: snapshot.pendingHumanReview,
    },
  }
}
