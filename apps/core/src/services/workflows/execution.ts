import { legacyContinuationOwnerWaitRef } from '../../db/work-stream-continuation-import-plan'
import { recordCompletionReadyCompatibilityActor } from '../../db/work-stream-compatibility-attribution'
import { compatibilityPrimaryForRouting } from './current-routing-store'
import { currentWorkStreamRouting } from './current-routing'
import { legacyAssignmentOwnerWaitRef } from '../../db/legacy-work-stream-assignment'
import type { WorkStreamExecutionContext } from '../../db/schema'
import { loadReviewContexts } from './review-context'
import { z } from 'zod'
import { flowWaitReference, isDeliveryApprovalWait } from './wait-policy'
import {
  currentMergeApproval,
  deliverMergeApprovalWake,
  isCurrentMergeApprovalMessage,
  mergeReviewState,
  MERGE_REVIEW_APPROVAL_SOURCE,
  streamNeedsMergeReview,
  supersedeMergeApproval,
  type MergeApproval,
} from './merge-review'
import {
  ensureReviewChanges,
  ensureReviewChangesInBackground,
  readStreamGitTarget,
} from '../work-streams/review-changes-store'
import { resolveReviewHead } from '../work-streams/review-changes'
import {
  changeRequestKey,
  deliveredEarlierPass,
  mayReplaceSettled,
  readStreamHead,
  readSubmittedHead,
  recordSettledDelivery,
  settledCandidate,
  settledDeliveryKeys,
  type SubmittedHead,
} from './delivery-passes'
import { deliveryInstructionsForFlow, mergeReviewGuidance } from './completion-prompt'
import { completionDeliveryOwner } from '../integrations/outputs/routing-audience'
import { isWorkflowReviewer, workflowGateFallbackFor } from './reviewers'
import {
  attemptLimitResolutionHint,
  attemptLimitWaitMessage,
  canRaiseFlowAttemptLimit,
  mayAttemptRaiseLimit,
} from './attempt-limit'
import { attemptMessageKind, flowMessageStreamId, type FlowMessage } from './flow-message'
import { flowMessage, workStreamBriefDigest } from './handoff-prompt'
import {
  waitsForAttempt,
  isCurrentQuestionAttempt,
  isCurrentWaitAttempt,
  flowInboxTargets,
} from '../work-streams/wait-scope'
import { checkWorkflowScope } from './access'
import { createLogger } from '../../lib/infra/logger'
import { and, eq, isNull, sql } from 'drizzle-orm'
import {
  activeWorkflowAttempts,
  effectiveWorkflowStep,
  deliveryPullRequests,
  readDeliveryState,
  workflowIncomingAttempts,
  type WorkflowAttempt,
  type WorkflowOutcomeBinding,
  advanceWorkflowRun,
  reopenWorkflowRun,
  cancelWorkflowRun,
  createWorkflowRun,
  workflowCommandSchema,
  type WorkflowCommand,
  type WorkflowStep,
  type WorkflowSource,
  type WorkflowRun,
  describeWorkflowDecision,
  workflowAttemptLimitPause,
  isWorkflowHumanDecisionAttempt,
  workflowGateRevisions,
  WORKFLOW_REVIEW_REVISED_CODE,
  workflowReviewDecisionRefusal,
  workflowReworkAttempt,
  workflowReworkReference,
  workflowDelegatesWidened,
} from '@ficus/shared'
import {
  db,
  agents,
  agentTypes,
  modelTiers,
  squads,
  workStreams,
  workStreamFlowRuns,
  workStreamFlowTransitions,
  workflowBindings,
  workflowContinuationImportHolds,
  workStreamWorktrees,
  executions,
  inbox,
  users,
  type DbTx,
} from '../../db'
import { deliverInboxMessagesToAgent } from '../inbox/inboxDelivery'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { InboxMessage } from '../../entities/InboxMessage'
import { WorkStream, WorkStreamOpenWaitsError } from '../../entities/WorkStream'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { hasPermission, type Identity } from '../rbac'
import { openWait, closeOpenWaits, listOpenWaits, WAIT_SUPERSEDED_NOTE, type DbHandle } from '../work-streams/waits'
import { clearUnownedStreamHolds, finishClearedHolds, reconcileUnownedHolds } from '../recovery/cleared-holds'
import type { RecoveryRecord } from '../recovery/store'
import { resolveStoredWorkflow, validateWorkflowParticipants, WorkflowError, workflowFingerprint } from './catalog'
import { codeHostingRegistry } from '../integrations/code-hosting'
import type { CodeHostingAdapter } from '../integrations/code-hosting/registry'
import { recordDeliveryVerification } from '../work-streams/delivery-pull-requests'
import { ChangeRequestCommitUnprovenError, verifyChangeRequestCommit } from './change-request-commit'
import { recordChangeRequestBinding } from '../work-streams/change-request-binding'
import {
  completionMetadata,
  LocalMergeUnprovenError,
  repositoryHasPossibleGitHubRemote,
  resolveLocalMerge,
  squadRepositoryExec,
  verifyLocalMerge,
} from './local-merge'
import {
  assertNoStackedDeliveryHold,
  loadStackedDependencies,
  stackedDependencyNotice,
  WorkStreamStackedDeliveryHoldError,
} from '../work-streams/dependency-edges'
import {
  canonicalCompletionMode,
  describeLocalMerge,
  effectiveCompletionMode,
  isMergeCompletionMode,
  readLocalMergeResolution,
  mayDecideWorkflowGate,
  resolveBranchChangeRequest,
  type CodeHostReference,
  type WorkflowGateFallback,
} from '@ficus/shared'
import { takenNamesInSquad } from '../../entities/agent-queries'
import { generateAgentName } from '../../lib/utils/agent-names'
import { endedAgentAttempts, stopLeftoversForEndedAttempts } from '../sandbox/leftover-processes'

const log = createLogger('workflows')

type Stream = typeof workStreams.$inferSelect
type Run = typeof workStreamFlowRuns.$inferSelect
export const actorKey = (identity: Identity) =>
  identity.type === 'user'
    ? `user:${identity.userId}`
    : identity.type === 'agent'
      ? `agent:${identity.agentId}`
      : identity.type === 'system'
        ? `system:${identity.systemTokenId}`
        : 'legacy'
/** Whether this identity is the agent bound to the attempt: the one that may complete it or attach its files. */
export function isAttemptAgent(run: Pick<Run, 'attemptAgents'>, attemptId: number, identity: Identity): boolean {
  return identity.type === 'agent' && run.attemptAgents[String(attemptId)] === identity.agentId
}

/**
 * Whether a person may decide a human approval step: review permission, and for a gate limited to
 * assigned reviewers, being one of them, or when none of them is still active, the stream's
 * requester or an admin. `canReview` is {@link isWorkflowReviewer} for the squad and `fallback` is
 * {@link workflowGateFallbackFor}; without it the fallback never applies. The rule itself is the
 * shared `mayDecideWorkflowGate`, which every client shows.
 */
export function mayDecideFlowGate(
  identity: Identity,
  canReview: boolean,
  stream: Pick<Stream, 'assignedReviewerIds'>,
  step: Pick<WorkflowStep, 'kind'> & { approver?: string },
  fallback?: WorkflowGateFallback
): boolean {
  return mayDecideWorkflowGate(identity, canReview, stream.assignedReviewerIds, step, fallback)
}

/**
 * Agent guidance: an agent recorded its step result while its stream is parked (design section 6).
 * Returned with the accepted result; nothing further is dispatched until admission.
 */
export const PARKED_AGENT_RESULT_RECORDED =
  'Your result is recorded. This work stream is waiting for capacity, so the next step starts when it is admitted; nothing more is assigned to you now. Do not continue the work stream: answer the person you are talking with if there is one, then end your turn.'

/** Parked work: only the agent running an agent step, or a person, may record that step's result. */
export const PARKED_STEP_REFUSAL =
  'This work stream is waiting for capacity, so only the agent running this step, or a person, can record its result now. Ficus resumes the step when the stream is admitted.'

/** Agent guidance: delegation on parked work waits for admission, since it would start another agent. */
export const PARKED_AGENT_DELEGATION_REFUSAL =
  'This work stream is waiting for capacity, so it cannot delegate yet: a delegate would start another agent. Complete or return your step instead, or end your turn; Ficus resumes you on this step when the stream is admitted.'

/** A paused stream takes no handoffs (only revisions), and a finished one takes nothing. */
export function assertStreamAcceptsHandoffs(
  stream: Pick<Stream, 'pause' | 'status'>,
  { paused = false }: { paused?: boolean } = {}
): void {
  if (stream.pause && !paused) throw new WorkflowError('Work stream is paused; resume before advancing', 409)
  if (['done', 'canceled'].includes(stream.status)) throw new WorkflowError('Stream is terminal', 409)
}

export async function getFlow(id: string, store: DbHandle = db) {
  return (await store.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, id)))[0] ?? null
}

async function snapshotParticipants(
  tx: DbTx,
  definition: WorkflowRun['definition'],
  previous: Run['participantSnapshots'] = {},
  previousDefinition?: WorkflowRun['definition']
) {
  await validateWorkflowParticipants(definition, tx)
  const result: Run['participantSnapshots'] = Object.fromEntries(
    Object.entries(previous).filter(([key]) => key.startsWith('attempt:'))
  )
  for (const [id, participant] of Object.entries(definition.participants)) {
    const old = previous[id]
    if (
      old?.id === participant.agentTypeId &&
      workflowFingerprint(previousDefinition?.participants[id]) === workflowFingerprint(participant)
    ) {
      result[id] = old
      continue
    }
    const [row] = await tx.select().from(agentTypes).where(eq(agentTypes.id, participant.agentTypeId))
    if (!row || row.disabled) throw new WorkflowError('Agent type is unavailable')
    const tierSlug = participant.tier ?? row.tier
    const [tier] = tierSlug ? await tx.select().from(modelTiers).where(eq(modelTiers.slug, tierSlug)) : []
    if (participant.tier && (!tier || tier.disabled))
      throw new WorkflowError(`Model tier '${participant.tier}' does not exist or is disabled`)
    const model = participant.tier
      ? tier!.chain
      : row.model || (tier && !tier.disabled ? tier.chain : '') || process.env.DEFAULT_MODEL || ''
    if (!model || model.length > 500)
      throw new WorkflowError(`Agent type '${row.id}' needs a valid model chain of at most 500 characters`)
    // Freeze the role/settings and tier choice, not the mutable tier mapping.
    result[id] = participant.tier ? { ...row, model: '', tier: participant.tier } : { ...row, model, tier: null }
  }
  return result
}

export async function attachFlow(
  tx: DbTx,
  stream: Stream,
  source: WorkflowSource,
  /**
   * Whether the squad has a GitHub account (in any state), read before the caller's transaction:
   * the lookup must not run under the squad lock. Undefined skips local-merge resolution; finish
   * resolves it later. `setupFoundNoCodeHostRemote` is what repository setup observed for this create.
   */
  options: { hasGitHubAccount?: boolean; setupFoundNoCodeHostRemote?: boolean } = {}
) {
  await checkWorkflowScope(source, stream.squadId, stream.requestingUserId, tx)
  const resolved = await resolveStoredWorkflow(source, tx)
  const localMerge =
    options.hasGitHubAccount === undefined
      ? null
      : ((await resolveLocalMerge(
          stream.squadId,
          resolved.definition.completion.mode,
          stream.metadata,
          { setupFoundNoCodeHostRemote: options.setupFoundNoCodeHostRemote },
          { hasGitHubAccount: async () => options.hasGitHubAccount! }
        )) ?? null)
  const participantSnapshots = await snapshotParticipants(tx, resolved.definition)
  const [run] = await tx
    .insert(workStreamFlowRuns)
    .values({
      workStreamId: stream.id,
      activated: true,
      source: resolved,
      participantSnapshots,
      state: createWorkflowRun(resolved.definition),
      createdBy: stream.creatorAgentId
        ? `agent:${stream.creatorAgentId}`
        : `user:${stream.requestingUserId ?? 'system'}`,
      createRequestId: crypto.randomUUID(),
      createRequestHash: workflowFingerprint(source),
    })
    .returning()
  await tx
    .update(workStreams)
    .set({
      metadata: {
        ...(stream.metadata as object),
        completion: completionMetadata(stream.metadata, resolved.definition.completion.mode, localMerge),
      },
    })
    .where(eq(workStreams.id, stream.id))
  return run!
}

/** Immediate self-handoffs are recorded in the attempt; other handoffs use durable inbox intents. */
type AssignmentCaller = {
  agentId: string
  requestId: string
  sourceAttemptId: number | null
  sourceDelivery?: { agentId: string; attemptId: number; version: number }
}

function responseAssignments(id: string, run: Run, requestId: string, identity: Identity) {
  const assignments = run.state.attempts.flatMap((attempt) => {
    const delivery = attempt.responseAssignment
    return delivery?.requestId === requestId && identity.type === 'agent' && delivery.agentId === identity.agentId
      ? [
          {
            workStreamId: id,
            attemptId: attempt.id,
            stepId: attempt.stepId,
            version: delivery.version,
            content: delivery.content,
          },
        ]
      : []
  })
  return assignments.length ? { assignments } : {}
}

/** Inspection exposes live routing separately from the auditable initial attempt snapshot. */
export function activeOutcomeBindings(run: Run): WorkflowOutcomeBinding[] {
  return activeWorkflowAttempts(run.state).map((attempt) => ({
    attemptId: attempt.id,
    stepId: attempt.stepId,
    agentId: run.attemptAgents[String(attempt.id)] ?? null,
    version: attempt.effectiveOutcomes?.version ?? run.state.revisions?.[(attempt.revision ?? 0) - 1]?.version ?? 0,
    outcomes: effectiveWorkflowStep(run.state, attempt).outcomes,
  }))
}

/** Use the revision receipt, not today's routing, so request-id retries stay stable. */
function revisionOutcomeUpdates(run: Run, version: number): { outcomeUpdates: WorkflowOutcomeBinding[] } {
  const revision = run.state.revisions?.find((entry) => entry.version === version)
  // Older revisions have no receipt; do not fabricate identities from today's live bindings.
  return { outcomeUpdates: revision?.outcomeUpdates ?? [] }
}

export async function dispatchFlow(
  tx: DbTx,
  stream: Stream,
  run: Run,
  afterCommit: Array<() => void>,
  caller?: AssignmentCaller
) {
  if (!run.activated || stream.pause || ['done', 'canceled'].includes(stream.status)) return
  const deliveryReference = flowWaitReference(stream.id, 'delivery', 0)
  const completionReady = run.state.status === 'completion-ready'
  const reviewApproval = completionReady && run.state.definition.completion.mode === 'review-approval'
  // A merge-mode stream that merges locally and needs a person: a person approves the exact commit first.
  // The squad policy is read live, so turning allowAutoMerge on or off takes effect on the next pass.
  const mergeReview =
    completionReady &&
    !reviewApproval &&
    (await streamNeedsMergeReview(tx, stream, run)) &&
    !(await currentMergeApproval(tx, stream.id))
  if (reviewApproval || mergeReview) {
    if (!(await listOpenWaits(tx, stream.id)).some((wait) => wait.referenceId === deliveryReference))
      await openWait(tx, {
        workStreamId: stream.id,
        type: 'manual',
        resolutionHandler: 'workflow',
        referenceId: deliveryReference,
        message: mergeReview
          ? effectiveCompletionMode(run.state.definition.completion.mode, stream.metadata) === 'local-merge'
            ? `This work is ready to merge into ${await mergeBaseBranch(tx, stream)} with a local merge. Review the changes, then approve the merge or request changes.`
            : 'A review of these changes opened before a pull request was bound to this stream. Review the changes, then approve or request changes before it can finish.'
          : 'The work is complete and needs human delivery approval. Review the results, then complete delivery.',
      })
    return
  }
  await closeOpenWaits(tx, { workStreamId: stream.id, referenceId: deliveryReference }, 'cleared', {
    note: 'Delivery approval no longer applies to this flow.',
  })
  if (run.state.status === 'paused') {
    const referenceId = flowWaitReference(stream.id, 'limit', run.version)
    if (!(await listOpenWaits(tx, stream.id)).some((w) => w.referenceId === referenceId))
      await openWait(tx, {
        workStreamId: stream.id,
        type: 'manual',
        resolutionHandler: 'workflow',
        referenceId,
        message: attemptLimitWaitMessage(stream, run.state),
      })
    return
  }
  if (run.state.status !== 'running' || stream.status !== 'active') return
  for (const attempt of activeWorkflowAttempts(run.state)) {
    await dispatchFlowAttempt(tx, stream, run, attempt, afterCommit, caller)
    stream = (await tx.select().from(workStreams).where(eq(workStreams.id, stream.id)))[0]!
    run = (await tx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, stream.id)))[0]!
  }
}
/** The base branch a local merge goes into, for the merge review's wording. */
async function mergeBaseBranch(tx: DbTx, stream: Stream): Promise<string> {
  const [registered] = await tx
    .select({ ownership: workStreamWorktrees.ownership })
    .from(workStreamWorktrees)
    .where(eq(workStreamWorktrees.workStreamId, stream.id))
  const git = ((stream.metadata as { git?: { baseBranch?: unknown } } | null)?.git ?? {}) as { baseBranch?: unknown }
  const branch = registered?.ownership?.baseBranch ?? (typeof git.baseBranch === 'string' ? git.baseBranch : '')
  return branch ? `'${branch}'` : 'its base branch'
}

/** A readable name for the audit trail: the person's name or email, or the agent's name. */
async function actorDisplayName(store: DbTx, identity: Identity): Promise<string> {
  if (identity.type === 'user') {
    const [user] = await store
      .select({ name: users.displayName, email: users.email })
      .from(users)
      .where(eq(users.id, identity.userId))
    return user?.name?.trim() || user?.email || `user ${identity.userId}`
  }
  if (identity.type === 'agent') {
    const [agent] = await store
      .select({ metadata: agents.metadata })
      .from(agents)
      .where(eq(agents.id, identity.agentId))
    const name = (agent?.metadata as Record<string, unknown> | null)?.name
    return typeof name === 'string' && name.trim() ? `${name.trim()} (agent)` : `agent ${identity.agentId}`
  }
  return identity.type === 'system' ? 'a system token' : 'a legacy token'
}

async function dispatchFlowAttempt(
  tx: DbTx,
  stream: Stream,
  run: Run,
  attempt: WorkflowAttempt,
  afterCommit: Array<() => void>,
  caller?: AssignmentCaller
) {
  if (attempt.responseAssignment) return
  if (attempt.legacyAssignment) {
    if (attempt.legacyAssignment.disposition !== 'admit') return
    const agentId = run.attemptAgents[String(attempt.id)]
    if (!agentId || (await waitsForAttempt(tx, stream.id, attempt.id)).length) return
    const receipt = await InboxMessage.persistSystemAgentOnceInTransaction(
      tx,
      {
        recipientId: agentId,
        subject: `Work stream admitted: ${stream.title}`,
        content: flowMessage(stream, run, attempt, await stackNotice(tx, stream)),
        metadata: {
          source: 'workflow-legacy-assignment',
          workStreamId: stream.id,
          squadId: stream.squadId,
          attemptId: attempt.id,
        },
        wakeEligible: true,
      },
      `legacy-assignment:${stream.id}:${attempt.id}`,
      afterCommit
    )
    run.state.attempts.find((item) => item.id === attempt.id)!.legacyAssignment = {
      disposition: 'pending',
      inboxId: receipt.id,
    }
    await tx.update(workStreamFlowRuns).set({ state: run.state }).where(eq(workStreamFlowRuns.workStreamId, stream.id))
    return
  }

  const step = attempt.step ?? run.state.definition.steps.find((entry) => entry.id === attempt.stepId)!
  // A decision step that got no automatic decision waits for a person exactly like an approval.
  if (step.kind === 'human-approval' || (step.kind === 'decision' && attempt.decision?.awaitingPerson)) {
    const referenceId = flowWaitReference(stream.id, 'human', attempt.id)
    if (!(await listOpenWaits(tx, stream.id)).some((w) => w.referenceId === referenceId))
      await openWait(tx, {
        workStreamId: stream.id,
        type: 'manual',
        resolutionHandler: 'workflow',
        flowAttemptId: attempt.id,
        referenceId,
        message:
          step.kind === 'decision'
            ? `${step.instructions}\n\n${describeWorkflowDecision(step, attempt.decision!)}`
            : step.instructions,
      })
    return
  }
  // Core evaluates decision steps itself (decision-steps.ts); no agent is bound to them.
  if (step.kind === 'decision') return
  if ((await waitsForAttempt(tx, stream.id, attempt.id)).length > 0) return
  const [sent] = await tx
    .select({ id: inbox.id })
    .from(inbox)
    .where(eq(inbox.idempotencyKey, `flow:${stream.id}:${attempt.id}`))
  if (sent) return
  const participant = attempt.participant ?? run.state.definition.participants[step.participant]!
  const agentSnapshot = run.participantSnapshots[`attempt:${attempt.id}`] ?? run.participantSnapshots[step.participant]!
  const snapshotKey = workflowFingerprint(agentSnapshot)
  const restart =
    run.state.attempts.findLast(
      (entry) =>
        entry.freshSession &&
        entry.step?.kind === 'agent' &&
        entry.step.participant === step.participant &&
        JSON.stringify(entry.branch) === JSON.stringify(attempt.branch)
    )?.id ?? 0
  const bindingKey = `${attempt.branch ? `branch-${attempt.branch.forkId}-${attempt.branch.branchId}:` : ''}${step.participant}:${snapshotKey}:${participant.session === 'fresh-per-attempt' ? attempt.id : `reuse-${restart}`}`
  let [binding] = await tx
    .select()
    .from(workflowBindings)
    .where(and(eq(workflowBindings.workStreamId, stream.id), eq(workflowBindings.bindingKey, bindingKey)))
  if (!binding) {
    if (!agentSnapshot) throw new WorkflowError('Missing participant snapshot')
    const [agent] = await tx
      .insert(agents)
      .values({
        agentTypeId: agentSnapshot.id,
        squadId: stream.squadId,
        persist: false,
        // The binding snapshot carries the participant's tier or model; model resolution reads it
        // there, so the agent's own overrides stay free for a person to set.
        modelOverride: null,
        metadata: {
          // The same generated name every other agent gets (Agent.create): not held by any of the squad's
          // non-terminated agents until the name pool runs out, then the least-held name is shared.
          // Display shows the agent's purpose once it sets one.
          name: generateAgentName(await takenNamesInSquad(stream.squadId, tx)),
          resourceGeneration: crypto.randomUUID(),
        },
      })
      .returning()
    ;[binding] = await tx
      .insert(workflowBindings)
      .values({
        workStreamId: stream.id,
        participantId: step.participant,
        bindingKey,
        agentId: agent!.id,
        agentSnapshot,
      })
      .returning()
    // Clients add a new agent to their rosters and summary rows on agent.created (as Agent.create
    // emits it); without it a fresh worker shows as a bare id until a later refetch. After commit
    // only, so a rolled-back dispatch never announces an agent that does not exist.
    const created = { agentId: agent!.id, squadId: stream.squadId }
    afterCommit.push(() => eventEmitter.emit('agent.created', created))
  }
  const attemptAgents = { ...run.attemptAgents, [attempt.id]: binding!.agentId }
  // Repeat the work brief only when this agent's session has not already received the same one.
  const [assignee] = await tx.select({ metadata: agents.metadata }).from(agents).where(eq(agents.id, binding!.agentId))
  const briefContext = {
    digest: workStreamBriefDigest(stream),
    sessionResets: Number((assignee?.metadata as { sessionResetCount?: number } | null)?.sessionResetCount ?? 0),
  }
  const earlier = run.state.attempts.findLast(
    (entry) =>
      entry.id !== attempt.id &&
      (attemptAgents as Record<string, string>)[String(entry.id)] === binding!.agentId &&
      entry.briefContext
  )
  const briefSeenInAttempt =
    earlier?.briefContext?.digest === briefContext.digest &&
    earlier.briefContext.sessionResets === briefContext.sessionResets
      ? earlier.id
      : undefined
  // Answers to this agent's questions from an earlier attempt here that were passed on to whoever
  // held the work after its step ended; a reused agent sees them once, in this assignment.
  const { lateAnswersNotice } = await import('../agents/question-answer-routing')
  const lateAnswers = await lateAnswersNotice(tx, stream.id, binding!.agentId, attempt.id)
  // dispatchFlow reloads the run between parallel siblings; update that current state.
  run.state.attempts.find((entry) => entry.id === attempt.id)!.briefContext = briefContext
  await tx
    .update(workStreamFlowRuns)
    .set({ attemptAgents, state: run.state })
    .where(eq(workStreamFlowRuns.workStreamId, stream.id))
  const crew = [...new Set([...(stream.agentIds ?? []), binding!.agentId])]
  await tx.update(workStreams).set({ agentIds: crew, updatedAt: new Date() }).where(eq(workStreams.id, stream.id))
  if (caller?.agentId === binding!.agentId) {
    // An inline handoff is an authoritative continuation of the caller's one
    // running execution, not permission to adopt a stale/queued/foreign origin.
    // Rebind in the same transaction as the assignment receipt. Question and
    // recovery writers keep their normal exact-attempt stale-origin checks.
    // An origin with no flow context was started while the caller had no
    // running attempt, typically a delivery execution woken by a CI or review
    // event at completion-ready that then requests rework of its own attempt.
    // Bind it too, or the reworked attempt runs in an execution that names no
    // attempt at all (slot waits, questions and process ownership miss it).
    // An origin naming another stream or attempt is still never adopted.
    const running = await tx
      .select()
      .from(executions)
      .where(and(eq(executions.agentId, caller.agentId), eq(executions.status, 'running')))
      .limit(2)
      .for('update')
    const origin = running.length === 1 ? running[0] : undefined
    const originContext = origin?.flowContext
    const canBind =
      !!origin &&
      (originContext?.deliveryVersion !== undefined
        ? caller.sourceDelivery?.agentId === caller.agentId &&
          originContext.workStreamId === stream.id &&
          caller.sourceDelivery.attemptId === originContext.attemptId &&
          caller.sourceDelivery.version === originContext.deliveryVersion
        : (originContext === null ||
            (originContext?.workStreamId === stream.id && originContext.attemptId === caller.sourceAttemptId)) &&
          run.attemptAgents[String(caller.sourceAttemptId)] === caller.agentId)
    if (canBind)
      await tx
        .update(executions)
        .set({
          flowContext: { workStreamId: stream.id, attemptId: attempt.id, stepId: attempt.stepId },
        })
        .where(eq(executions.id, origin!.id))
    // dispatchFlow reloads the run between parallel siblings; update that current
    // state, not an attempt object from the loop's original snapshot.
    run.state.attempts.find((entry) => entry.id === attempt.id)!.responseAssignment = {
      requestId: caller.requestId,
      ...(canBind ? { executionId: origin!.id } : {}),
      agentId: binding!.agentId,
      version: run.version,
      content: flowMessage(
        stream,
        run,
        attempt,
        await stackNotice(tx, stream),
        (await loadReviewContexts(tx, stream.id, run.state, { attemptAgents, createdAt: run.createdAt }))[
          String(attempt.id)
        ],
        briefSeenInAttempt,
        await assignmentAssets(tx, stream.id, run.state, attempt),
        lateAnswers
      ),
    }
    await tx.update(workStreamFlowRuns).set({ state: run.state }).where(eq(workStreamFlowRuns.workStreamId, stream.id))
    return
  }
  await InboxMessage.persistSystemAgentOnceInTransaction(
    tx,
    {
      recipientId: binding!.agentId,
      subject: `Flow step: ${step.id}`,
      content: flowMessage(
        stream,
        run,
        attempt,
        await stackNotice(tx, stream),
        (await loadReviewContexts(tx, stream.id, run.state, { attemptAgents, createdAt: run.createdAt }))[
          String(attempt.id)
        ],
        briefSeenInAttempt,
        await assignmentAssets(tx, stream.id, run.state, attempt),
        lateAnswers
      ),
      metadata: { workStreamId: stream.id, squadId: stream.squadId, source: 'workflow', attemptId: attempt.id },
      wakeEligible: true,
      recordOnly: true,
    },
    `flow:${stream.id}:${attempt.id}`,
    afterCommit
  )
}

/** The stored inputs and incoming attachments an assignment lists for read_attachment. */
async function assignmentAssets(tx: DbTx, streamId: string, state: Run['state'], attempt: WorkflowAttempt) {
  const { loadAssignmentAssets } = await import('../work-streams/asset-attachments')
  const incoming = workflowIncomingAttempts(state, attempt)
  return loadAssignmentAssets(
    tx,
    streamId,
    incoming.map((entry) => entry.id),
    incoming
  )
}

export async function ensureFlowDispatch(id: string): Promise<boolean> {
  const flow = await getFlow(id)
  if (!flow?.activated) return false
  const callbacks: Array<() => void> = []
  await db.transaction(async (tx) => {
    const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, id)).for('update')
    const [run] = await tx
      .select()
      .from(workStreamFlowRuns)
      .where(eq(workStreamFlowRuns.workStreamId, id))
      .for('update')
    if (stream && run) await dispatchFlow(tx, stream, run, callbacks)
  })
  callbacks.forEach((callback) => callback())
  // A review that just opened (or whose head moved) gets its Changes snapshot.
  ensureReviewChangesInBackground(id)
  await deliverFlow(id)
  const { reconcileOutputDeliveriesSafely } = await import('../integrations/outputs/runtime')
  await reconcileOutputDeliveriesSafely(id)
  return true
}

/**
 * Who may request completion-ready rework and which attempt it must reference. `mergeReviewOpen` adds
 * the reviewers who may request changes from an open merge review, named as the merge review names them.
 */
function reworkRefusal(
  run: { state: WorkflowRun; attemptAgents: Record<string, string> },
  mergeReviewOpen = false
): string {
  const owner = completionDeliveryOwner(run)
  const expected = workflowReworkAttempt(run.state)
  const expectedOwner = expected && run.attemptAgents[String(expected.id)]
  const who = [
    `the delivery participant${owner ? ` (agent ${owner.agentId})` : ''}`,
    expected && expectedOwner && expectedOwner !== owner?.agentId
      ? `the agent that owns attempt ${expected.id} (agent ${expectedOwner})`
      : undefined,
    'a delivery approver while final delivery approval is open',
    mergeReviewOpen
      ? 'a reviewer of this work stream while its merge review is open (an assigned reviewer when it has any)'
      : undefined,
    'or a flow manager',
  ].filter(Boolean)
  const reference =
    run.state.status === 'completion-ready' ? ` The request must reference ${workflowReworkReference(run.state)}.` : ''
  return `Only ${who.join(', ')} can request rework.${reference}`
}

const LEGACY_IMPORT_DISPOSITION_HINT =
  'This legacy import needs a workflow decision. A flow manager may revise with active: restart and retireLegacyImport: true to replace the exact disputed attempt. If the scope cannot be isolated, cancel the stream and plan replacement work explicitly.'

function isLegacyImportWait(
  id: string,
  wait: { referenceId: string | null; flowAttemptId: number | null; resolutionHandler: string | null }
) {
  return (
    wait.resolutionHandler === 'workflow' &&
    (wait.referenceId === legacyAssignmentOwnerWaitRef(id) ||
      wait.referenceId === legacyContinuationOwnerWaitRef(id, wait.flowAttemptId))
  )
}

/** A versioned manager revision is an auditable decision, not permission to retry old work. */
async function retireLegacyImport(
  tx: DbTx,
  stream: Stream,
  run: Run,
  state: WorkflowRun,
  command: z.infer<typeof workflowCommandSchema>,
  canRevise: boolean
) {
  if (command.action !== 'revise' && command.action !== 'rework') return
  if (command.action === 'revise' && command.active !== 'restart' && !command.retireLegacyImport) return
  const active = activeWorkflowAttempts(run.state)
  const oldAttempt = active.find((attempt) => attempt.id === command.attemptId)
  const replaced =
    oldAttempt && state.attempts.some((attempt) => attempt.id === oldAttempt.id && attempt.status === 'canceled')
  const holds = (await listOpenWaits(tx, stream.id)).filter((wait) => isLegacyImportWait(stream.id, wait))
  const relevant = holds.filter(
    (wait) =>
      wait.flowAttemptId === null ||
      wait.flowAttemptId === oldAttempt?.id ||
      (command.action === 'rework' &&
        (run.state.status === 'completion-ready' || wait.flowAttemptId === command.attemptId))
  )
  if (command.action !== 'revise' || !command.retireLegacyImport) {
    if (relevant.length) throw new WorkflowError(LEGACY_IMPORT_DISPOSITION_HINT, 409)
    return
  }
  if (!canRevise) throw new WorkflowError('Flow management permission is required to retire a legacy import', 403)
  if (
    command.active !== 'restart' ||
    !oldAttempt ||
    !replaced ||
    !activeWorkflowAttempts(state).some(
      (attempt) => attempt.stepId === oldAttempt.stepId && !active.some((old) => old.id === attempt.id)
    ) ||
    !relevant.length ||
    (relevant.some((wait) => wait.flowAttemptId === null) && active.length !== 1)
  )
    throw new WorkflowError(
      'The legacy import cannot be isolated to the exact replaced attempt. Its wait and retry receipts were retained.',
      409
    )
  for (const wait of relevant)
    await closeOpenWaits(tx, { waitId: wait.id }, 'cleared', {
      note: `Legacy import retired with attempt ${oldAttempt.id}; old work was not replayed. ${command.reason}`,
    })
  // Keep the original snapshot and continue fencing the retired attempt. A
  // whole-stream hold may narrow only under the explicit singleton decision.
  if (relevant.some((wait) => wait.referenceId === legacyContinuationOwnerWaitRef(stream.id, null)))
    await tx
      .update(workflowContinuationImportHolds)
      .set({ blockedTargetKeys: [`attempt:${oldAttempt.id}`] })
      .where(
        and(
          eq(workflowContinuationImportHolds.workStreamId, stream.id),
          isNull(workflowContinuationImportHolds.blockedTargetKeys)
        )
      )
}

/** Why a completion is not worth reading its branch head for: a replay or a stale version. */
async function submittedHeadSkip(id: string, requestId: string, command: { expectedVersion: number }) {
  const [prior] = await db
    .select({ requestId: workStreamFlowTransitions.requestId })
    .from(workStreamFlowTransitions)
    .where(and(eq(workStreamFlowTransitions.workStreamId, id), eq(workStreamFlowTransitions.requestId, requestId)))
  if (prior) return `request ${requestId} was already answered`
  const [run] = await db
    .select({ version: workStreamFlowRuns.version })
    .from(workStreamFlowRuns)
    .where(eq(workStreamFlowRuns.workStreamId, id))
  if (!run) return 'the flow was not found'
  if (run.version !== command.expectedVersion)
    return `the flow is at version ${run.version}, not the expected ${command.expectedVersion}`
  return undefined
}

export async function advanceFlow(id: string, input: unknown, requestId: string, identity: Identity) {
  const command = workflowCommandSchema.parse(input)
  const streamBefore = await WorkStream.mustFind(id)
  const canRevise = await hasPermission(identity, 'workstreams:revise-flow', streamBefore.squadId)
  const canRespond = await hasPermission(identity, 'workstreams:respond', streamBefore.squadId)
  const canReview = identity.type === 'user' && (await isWorkflowReviewer(identity.userId, streamBefore.squadId))
  // Read before the transaction, from the stream as it was: a reviewer assigned since is not in
  // this inactive list, so the fallback fails closed rather than outliving the reassignment.
  const gateFallback = canReview ? await workflowGateFallbackFor(identity, streamBefore) : undefined
  const canUpdate = await hasPermission(identity, 'workstreams:update', streamBefore.squadId)
  // A human who may approve delivery (finishFlow) may also send it back.
  const canDecideDelivery = identity.type === 'user' && (canRespond || canUpdate)
  if (
    command.action === 'raise-limit'
      ? // Only identities that could qualify enter the transaction; the exact rule runs on the locked run.
        !(await mayAttemptRaiseLimit(identity, streamBefore.squadId, canRevise, canReview))
      : command.action === 'revise'
        ? !canRevise && !(identity.type === 'agent' && canRespond)
        : command.action === 'rework'
          ? // A reviewer may decide a merge review; the exact rule runs on the locked run.
            !canRevise && !canDecideDelivery && !canReview && !(identity.type === 'agent' && canRespond)
          : !canReview && !canRespond && !canUpdate
  )
    throw new WorkflowError('Forbidden', 403)
  // The branch head an agent submits its result at, read before the transaction so no lock waits
  // on the squad runtime. Recorded on the finished attempt below. A replay or a stale version is
  // answered without it, so neither waits on the runtime: an unlocked look first, which the
  // transaction then rechecks under its locks.
  let submittedHead: string | undefined
  if (command.action === 'complete' && identity.type === 'agent') {
    const skip = await submittedHeadSkip(id, requestId, command)
    const read: SubmittedHead = skip ? { skipped: skip, expected: true } : await readSubmittedHead(id, streamBefore)
    if ('head' in read) submittedHead = read.head
    // A stream with no repository, a replay and a stale version are normal: nothing to record, or
    // nothing recorded for this request. Only a read that should have found a head is a warning.
    else if (read.expected)
      log.debug(
        `No head read for attempt ${command.attemptId} of work stream ${id} (agent ${identity.agentId}): ${read.skipped}`
      )
    else
      log.warn(
        `Recording no head for attempt ${command.attemptId} of work stream ${id} (agent ${identity.agentId}): ${read.skipped}`
      )
  }
  const actor = actorKey(identity)
  const fingerprint = workflowFingerprint({ command, actor })
  const callbacks: Array<() => void> = []
  // Agent attempts this transition ends; set only by a committed, non-replayed transition.
  let endedAttempts: Array<{ attemptId: number; agentId: string }> = []
  let clearedHolds: RecoveryRecord[] = []
  const result = await db.transaction(async (tx) => {
    await tx.select({ id: squads.id }).from(squads).where(eq(squads.id, streamBefore.squadId)).for('update')
    const [stream] = await tx.select().from(workStreams).where(eq(workStreams.id, id)).for('update')
    const [run] = await tx
      .select()
      .from(workStreamFlowRuns)
      .where(eq(workStreamFlowRuns.workStreamId, id))
      .for('update')
    if (!stream || !run?.activated) throw new WorkflowError('Flow not found', 404)
    const [prior] = await tx
      .select()
      .from(workStreamFlowTransitions)
      .where(and(eq(workStreamFlowTransitions.workStreamId, id), eq(workStreamFlowTransitions.requestId, requestId)))
    if (prior) {
      if (prior.requestHash !== fingerprint) throw new WorkflowError('Request ID already used', 409)
      return {
        version: prior.version,
        stateStatus: prior.stateStatus,
        activeAttemptId: prior.activeAttemptId,
        ...responseAssignments(id, run, requestId, identity),
        ...(command.action === 'revise' ? revisionOutcomeUpdates(run, prior.version) : {}),
      }
    }
    // Authorize raise-limit before any check that reveals stream or flow state (terminal, version).
    if (command.action === 'raise-limit') {
      if (!workflowAttemptLimitPause(run.state))
        throw new WorkflowError('The flow is not paused at an attempt limit; there is no limit to raise', 409)
      if (!(await canRaiseFlowAttemptLimit(identity, stream, run, tx)))
        throw new WorkflowError(
          'Only a reviewer of this work stream, its owner agent, or the squad manager can raise the attempt limit; the agent that ran the paused step cannot',
          403
        )
    }
    assertStreamAcceptsHandoffs(stream, { paused: command.action === 'revise' || command.action === 'raise-limit' })
    const attempt = run.state.attempts.find((a) => a.id === command.attemptId)
    const step = attempt?.step ?? run.state.definition.steps.find((s) => s.id === attempt?.stepId)
    // Only the agent that completed an attempt may revise it; no management override.
    if (command.action === 'amend' && !isAttemptAgent(run, command.attemptId, identity))
      throw new WorkflowError(`Only the agent that completed attempt ${command.attemptId} can amend it.`, 403)
    // A decision must be on the revision the person saw. Checked before the version so a reviewer whose
    // screen predates an amend gets this plain refusal, and nothing is decided. A decision that names no
    // revisions fails closed once the work was amended: a refetching client cannot prove what was read.
    if ((command.action === 'complete' || command.action === 'return') && attempt) {
      if (isWorkflowHumanDecisionAttempt(run.state, attempt)) {
        const refusal = workflowReviewDecisionRefusal(
          command.reviewedRevisions,
          workflowGateRevisions(run.state, attempt),
          command.expectedVersion
        )
        if (refusal) throw new WorkflowError(refusal, 409, WORKFLOW_REVIEW_REVISED_CODE)
      }
    }
    if (command.expectedVersion !== run.version) throw new WorkflowError('Stale flow version', 409)
    // Parked work (queued, not paused) accepts a person's commands, and the attempt's own agent may record
    // its step result: parking is a capacity state, and recording a result needs no capacity. dispatchFlow
    // starts the next attempt only once admission makes the stream active, and admission is asked for
    // after this transaction commits. Paused streams were refused above. Delegation waits, as it would
    // start an agent; amend, revise and rework dispatch nothing themselves and stay accepted.
    if (stream.status === 'queued' && identity.type !== 'user') {
      if (command.action === 'delegate') throw new WorkflowError(PARKED_AGENT_DELEGATION_REFUSAL, 409)
      if (
        step?.kind === 'agent' &&
        command.action !== 'revise' &&
        command.action !== 'rework' &&
        command.action !== 'amend' &&
        !(
          (command.action === 'complete' || command.action === 'return') &&
          isAttemptAgent(run, command.attemptId, identity)
        )
      )
        throw new WorkflowError(PARKED_STEP_REFUSAL, 409)
    }
    if (
      command.action === 'revise' &&
      !canRevise &&
      (identity.type !== 'agent' ||
        run.state.definition.routing.mode !== 'adaptive' ||
        run.attemptAgents[String(command.attemptId)] !== identity.agentId)
    )
      throw new WorkflowError('Only the active participant of an adaptive flow can revise future work', 403)
    if (command.action === 'rework') {
      const deliveryWaitOpen = (await listOpenWaits(tx, id)).some((wait) => isDeliveryApprovalWait(id, wait))
      // A person who may decide a merge review may also request changes from it.
      const decidingMergeReview =
        deliveryWaitOpen &&
        identity.type === 'user' &&
        mayDecideFlowGate(
          identity,
          canReview,
          stream,
          { kind: 'human-approval', approver: 'assigned-reviewers' },
          gateFallback
        ) &&
        (await streamNeedsMergeReview(tx, stream, run))
      const decidingDelivery = (canDecideDelivery && deliveryWaitOpen) || decidingMergeReview
      // The delivery participant may rework even when changeEventsTo points the rework at an
      // attempt another agent owns (the engineer's implement attempt in reviewed flows).
      const deliveryOwner = completionDeliveryOwner(run)
      const agentMayRework =
        identity.type === 'agent' &&
        (run.attemptAgents[String(command.attemptId)] === identity.agentId ||
          deliveryOwner?.agentId === identity.agentId)
      if (!canRevise && !decidingDelivery && !agentMayRework)
        throw new WorkflowError(
          reworkRefusal(run, deliveryWaitOpen && (await streamNeedsMergeReview(tx, stream, run))),
          403
        )
    } else if (command.action !== 'revise' && command.action !== 'amend' && command.action !== 'raise-limit') {
      if (step?.kind === 'decision') {
        if (!attempt?.decision?.awaitingPerson)
          throw new WorkflowError('A decision model is deciding this step; wait for its decision', 409)
        if (identity.type !== 'user' || !canReview)
          throw new WorkflowError('A person with review permission must choose this outcome', 403)
      } else if (step?.kind === 'human-approval') {
        if (!mayDecideFlowGate(identity, canReview, stream, step, gateFallback))
          throw new WorkflowError('This step requires its designated human approver', 403)
      } else if (identity.type === 'agent' && !isAttemptAgent(run, command.attemptId, identity))
        throw new WorkflowError('Only the active participant can advance this attempt', 403)
      else if (
        identity.type !== 'agent' &&
        !(await hasPermission(identity, 'workstreams:revise-flow', stream.squadId, tx))
      )
        throw new WorkflowError('Flow intervention requires management permission', 403)
    }
    // Holds block decisions, not a refinement the reviewer asked for, so amend skips this check.
    if (command.action !== 'revise' && command.action !== 'amend' && command.action !== 'raise-limit' && attempt) {
      const waits =
        command.action === 'rework'
          ? (await listOpenWaits(tx, id)).filter(
              (wait) => wait.flowAttemptId == null && !isDeliveryApprovalWait(id, wait)
            )
          : await waitsForAttempt(tx, id, attempt.id)
      if (
        waits.some(
          (wait) =>
            !(
              (step?.kind === 'human-approval' || step?.kind === 'decision') &&
              wait.resolutionHandler === 'workflow' &&
              wait.referenceId === flowWaitReference(id, 'human', attempt.id)
            )
        )
      )
        throw new WorkflowError('Resolve the waits blocking this attempt before advancing', 409)
    }
    let state: WorkflowRun
    try {
      state = advanceWorkflowRun(run.state, command)
    } catch (error) {
      throw new WorkflowError((error as Error).message, 409)
    }
    await retireLegacyImport(tx, stream, run, state, command, canRevise)
    if (state.status === 'completion-ready' && run.state.status !== 'completion-ready') {
      const prior = currentWorkStreamRouting(stream, run, await listOpenWaits(tx, id))
      await recordCompletionReadyCompatibilityActor(
        tx,
        id,
        state.version,
        compatibilityPrimaryForRouting(prior, run.state.status === 'paused')
      )
    }
    if (submittedHead && command.action === 'complete' && step?.kind === 'agent') {
      const finished = state.attempts.find((entry) => entry.id === command.attemptId)
      if (finished && finished.status !== 'running') finished.headCommit = submittedHead
    }
    if (command.action === 'amend') {
      const receipt = await recordAmend(tx, id, run, state, command)
      await tx
        .insert(workStreamFlowTransitions)
        .values({ workStreamId: id, requestId, requestHash: fingerprint, command, actorKey: actor, ...receipt })
      if (identity.type === 'user') {
        const { recordPersonDecisionArrival } = await import('../work-streams/arrivals')
        await recordPersonDecisionArrival(tx, { workStreamId: id, requestId, attemptId: command.attemptId })
      }
      return { ...receipt, ...responseAssignments(id, run, requestId, identity) }
    }
    if ((command.action === 'complete' || command.action === 'return') && command.decisionBrief) {
      const contexts =
        (await loadReviewContexts(tx, id, run.state, { attemptAgents: run.attemptAgents, createdAt: run.createdAt }))[
          String(command.attemptId)
        ] ?? []
      const submission = state.attempts.find((a) => a.id === command.attemptId)?.decisionBrief
      if (submission)
        submission.contexts = submission.contexts.map((context) => {
          const current = contexts.find((entry) => entry.gateStepId === context.gateStepId)
          return current
            ? {
                ...context,
                previousDecisionAttemptId: current.previousDecisions[0]?.attemptId,
                returnIds: current.returns.map((r) => r.id),
                revisionVersions: current.revisions.map((r) => r.version),
                interruptedExecutions: current.interruptedExecutions,
              }
            : context
        })
    }
    if (command.action === 'rework') {
      for (const wait of await listOpenWaits(tx, id)) {
        if (isDeliveryApprovalWait(id, wait))
          await closeOpenWaits(tx, { workStreamId: id, waitId: wait.id }, 'sent_back', { note: command.feedback })
      }
      // Reworked changes need a new review before any local merge.
      await supersedeMergeApproval(tx, id, 'rework')
    }
    if (command.action === 'revise' && !canRevise) {
      const previous = run.state.definition
      const weakens = previous.steps.some((entry) => {
        const next = state.definition.steps.find((step) => step.id === entry.id)
        return (
          !next ||
          next.kind !== entry.kind ||
          (entry.kind === 'agent' &&
            workflowFingerprint(state.definition.participants[entry.participant]) !==
              workflowFingerprint(previous.participants[entry.participant])) ||
          workflowFingerprint({ ...next, outcomes: entry.outcomes }) !== workflowFingerprint(entry)
        )
      })
      if (
        weakens ||
        (state.revisions?.at(-1)?.affectedAttemptIds?.length ?? 0) > 0 ||
        command.active !== 'keep' ||
        canonicalCompletionMode(state.definition.completion.mode) !==
          canonicalCompletionMode(previous.completion.mode) ||
        (state.definition.limits.maxStepAttempts ?? Infinity) > (previous.limits.maxStepAttempts ?? Infinity) ||
        state.definition.limits.maxDelegations > previous.limits.maxDelegations ||
        (state.definition.limits.maxParallelAttempts ?? Infinity) > (previous.limits.maxParallelAttempts ?? Infinity) ||
        state.definition.routing.delegation !== previous.routing.delegation ||
        workflowDelegatesWidened(previous.routing, state.definition.routing)
      )
        throw new WorkflowError(
          'Changing existing steps, active work, limits, delegation policy, or delivery policy requires flow management permission',
          403
        )
    }
    const participantSnapshots = await snapshotParticipants(
      tx,
      state.definition,
      run.participantSnapshots,
      run.state.definition
    )
    if (command.action === 'revise') {
      for (const kept of activeWorkflowAttempts(run.state)) {
        if (kept.id === command.attemptId && command.active === 'restart') continue
        const keptStep = kept.step ?? run.state.definition.steps.find((entry) => entry.id === kept.stepId)
        if (keptStep?.kind === 'agent')
          participantSnapshots[`attempt:${kept.id}`] =
            run.participantSnapshots[`attempt:${kept.id}`] ?? run.participantSnapshots[keptStep.participant]!
      }
      for (const wait of await listOpenWaits(tx, id))
        if (
          wait.referenceId === flowWaitReference(id, 'limit', run.version) ||
          (command.active === 'restart' && attempt && wait.referenceId === flowWaitReference(id, 'human', attempt.id))
        )
          await closeOpenWaits(tx, { waitId: wait.id }, 'cleared', { note: command.reason })
      if (command.active === 'restart' && attempt) {
        const agentId = run.attemptAgents[String(attempt.id)]
        if (agentId)
          await tx
            .update(inbox)
            .set({ readAt: new Date() })
            .where(eq(inbox.idempotencyKey, `flow:${id}:${attempt.id}`))
      }
    } else if (command.action === 'raise-limit') {
      // The audit record names who unblocked the flow, in the revision history and on the wait.
      const revision = state.revisions!.at(-1)!
      revision.actor = actor
      revision.reason = `${revision.reason} (by ${await actorDisplayName(tx, identity)})`
      await closeOpenWaits(
        tx,
        { workStreamId: id, referenceId: flowWaitReference(id, 'limit', run.version) },
        'cleared',
        { note: revision.reason }
      )
    } else if (step?.kind === 'human-approval' || step?.kind === 'decision')
      await closeOpenWaits(
        tx,
        { workStreamId: id, referenceId: flowWaitReference(id, 'human', attempt!.id) },
        'approved',
        {
          // An approval may carry no notes; record none rather than an empty string.
          note: command.action === 'complete' ? command.evidence || null : 'Returned for rework',
        }
      )
    const activeIds = new Set(activeWorkflowAttempts(state).map((entry) => entry.id))
    for (const wait of await listOpenWaits(tx, id)) {
      if (wait.flowAttemptId != null && !activeIds.has(wait.flowAttemptId))
        await closeOpenWaits(tx, { waitId: wait.id }, 'cleared', {
          note: WAIT_SUPERSEDED_NOTE,
          allowStructured: true,
        })
    }
    const updated = { ...run, state, participantSnapshots, version: state.version }
    if (command.action === 'revise') {
      const revision = state.revisions!.at(-1)!
      // Freeze the accepted identities before dispatch can bind a previously queued attempt.
      revision.outcomeUpdates = structuredClone(
        activeOutcomeBindings(updated).filter((binding) => revision.affectedAttemptIds?.includes(binding.attemptId))
      )
    }
    await tx
      .update(workStreamFlowRuns)
      .set({ state, participantSnapshots, version: state.version, updatedAt: new Date() })
      .where(eq(workStreamFlowRuns.workStreamId, id))
    await tx
      .update(workStreams)
      .set({
        metadata: {
          ...(stream.metadata as object),
          // Keeps a recorded local merge while the flow is still a reviewed-merge or auto-merge flow.
          completion: completionMetadata(stream.metadata, state.definition.completion.mode),
        },
      })
      .where(eq(workStreams.id, id))
    const priorDelivery = completionDeliveryOwner(run)
    await dispatchFlow(
      tx,
      stream,
      updated,
      callbacks,
      identity.type === 'agent'
        ? {
            agentId: identity.agentId,
            requestId,
            sourceAttemptId: command.attemptId ?? null,
            ...(priorDelivery ? { sourceDelivery: { ...priorDelivery, version: run.version } } : {}),
          }
        : undefined
    )
    // After dispatch, so that the step that starts now is known: it may take a hold over, or go on without it.
    clearedHolds = await clearUnownedStreamHolds(tx, id, callbacks)
    const receipt = { version: state.version, stateStatus: state.status, activeAttemptId: state.activeAttemptId }
    await tx
      .insert(workStreamFlowTransitions)
      .values({ workStreamId: id, requestId, requestHash: fingerprint, command, actorKey: actor, ...receipt })
    // A person's command is recorded in the arrivals ledger as handled: the server applied it here.
    if (identity.type === 'user') {
      const { recordPersonDecisionArrival } = await import('../work-streams/arrivals')
      await recordPersonDecisionArrival(tx, {
        workStreamId: id,
        requestId,
        attemptId: 'attemptId' in command ? (command.attemptId ?? null) : null,
      })
    }
    const [dispatched] = await tx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, id))
    endedAttempts = endedAgentAttempts(
      activeWorkflowAttempts(run.state),
      activeWorkflowAttempts(dispatched?.state ?? state),
      run.attemptAgents
    )
    return {
      ...receipt,
      ...responseAssignments(id, dispatched!, requestId, identity),
      ...(command.action === 'revise' ? revisionOutcomeUpdates(dispatched!, state.version) : {}),
    }
  })
  callbacks.forEach((callback) => callback())
  if (clearedHolds.length) await finishClearedHolds(clearedHolds)
  // A gate or delivery review this command opened, or an amend, gets a current Changes snapshot.
  ensureReviewChangesInBackground(id)
  // Attempt-end trigger: stop what the ended attempts' commands left running.
  // In the background (the box allows a grace period) and never failing the advance.
  if (endedAttempts.length > 0)
    void stopLeftoversForEndedAttempts(id, streamBefore.squadId, endedAttempts).catch((error) =>
      log.warn(`Could not stop leftover processes of ended attempts in ${id}`, error)
    )
  if (command.action === 'amend') {
    // Open review screens refresh and show the new revision; nothing else moved.
    eventEmitter.emit('workStream.updated', { workStreamId: id, squadId: streamBefore.squadId })
    return result
  }
  // Streams waiting on this one through a `ready` dependency may now be admissible.
  if (result.stateStatus === 'completion-ready') await admitDependentsSafely(id)
  // A rework, or any command on parked work (a gate decision, a raised limit, a revision, a step result),
  // may have closed the wait that parked the stream: ask for admission now instead of waiting for the
  // reconciler. When the cap is full the stream stays queued and admission delivers the next attempt.
  if (command.action === 'rework' || streamBefore.status === 'queued') {
    const { promoteEligibleQueuedStreams } = await import('../work-streams/admission')
    await promoteEligibleQueuedStreams(streamBefore.squadId)
  }
  await deliverFlow(id)
  const { reconcileOutputDeliveriesSafely } = await import('../integrations/outputs/runtime')
  await reconcileOutputDeliveriesSafely(id)
  eventEmitter.emit('workStream.updated', { workStreamId: id, squadId: streamBefore.squadId })
  // An agent that recorded its result on parked work is told plainly that nothing follows yet.
  if (
    identity.type === 'agent' &&
    (command.action === 'complete' || command.action === 'return') &&
    streamBefore.status === 'queued' &&
    (await WorkStream.find(id))?.status === 'queued'
  )
    return { ...result, parkedNotice: PARKED_AGENT_RESULT_RECORDED }
  return result
}

/**
 * Persist an accepted amend. The run changes only by the amended attempt's new result revision and
 * the version: no wait closes or opens, nothing is dispatched, and no attempt starts or settles.
 */
async function recordAmend(
  tx: DbTx,
  id: string,
  run: Run,
  state: WorkflowRun,
  command: Extract<WorkflowCommand, { action: 'amend' }>
) {
  const { amendAttachmentManifest } = await import('./attachments')
  const before = run.state.attempts.find((a) => a.id === command.attemptId)!
  const manifest = await amendAttachmentManifest(tx, id, before, {
    attachPaths: command.attachmentPaths,
    removePaths: command.removeAttachmentPaths,
  })
  const amended = state.attempts.find((a) => a.id === command.attemptId)!
  amended.earlierResults!.at(-1)!.attachmentIds = manifest.previous
  amended.attachmentIds = manifest.next
  amended.resultRevisedAt = new Date().toISOString()
  await tx
    .update(workStreamFlowRuns)
    .set({ state, version: state.version, updatedAt: new Date() })
    .where(eq(workStreamFlowRuns.workStreamId, id))
  return { version: state.version, stateStatus: state.status, activeAttemptId: state.activeAttemptId }
}

async function admitDependentsSafely(id: string) {
  try {
    const { admitDependentsOfReadyStream } = await import('../work-streams/admission')
    await admitDependentsOfReadyStream(id)
  } catch {
    // The admission reconciler is the backstop.
  }
}

/** The stacked-dependency notice for a stream, from current statuses. */
export async function stackNotice(
  store: DbTx | typeof db,
  stream: { dependsOn: string[] | null; dependencyEdges: Stream['dependencyEdges'] | null; metadata: unknown }
) {
  if (!Object.keys(stream.dependencyEdges ?? {}).length) return undefined
  return stackedDependencyNotice(
    await loadStackedDependencies(store, stream),
    (stream.metadata as { git?: Record<string, unknown> } | null)?.git
  )
}

/**
 * Refusals for the pre-flow work stream verbs (handoff, done, approve, request-review, add-agent),
 * each naming the flow command that replaces it, so agents learn the replacement at the point of use.
 */
export const FLOW_REFUSALS = {
  ownership:
    "This work stream's flow owns its participants and gates: submit step outcomes and rework with ficus workstream advance",
  participants:
    "This work stream's flow owns its participants: change them with an authorized revise through ficus workstream advance",
  completionPolicy:
    'Flow completion policy is controlled by its definition: change it with an authorized revise through ficus workstream advance',
  reviewWait:
    'Review waits do not apply to a flow, whose review steps are part of the flow: submit your step outcome or return with ficus workstream advance',
  notReady:
    'Required flow steps and return obligations must finish first: submit step outcomes with ficus workstream advance',
} as const

/** Mandatory at the entity boundary, including callers outside HTTP routes. */
export async function guardFlowMutation(
  tx: DbTx,
  stream: Stream,
  input: Record<string, unknown>,
  approval = false,
  permit?: { version: number; metadataHash: string }
) {
  const [run] = await tx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, stream.id))
  if (!run?.activated) return
  if (stream.pause && input.status === 'done') throw new WorkflowError('Resume paused work before completing it', 409)
  if (approval || (input.assigneeAgentId !== undefined && input.status !== 'canceled') || input.agentIds !== undefined)
    throw new WorkflowError(FLOW_REFUSALS.ownership, 409)
  if (
    input.completionMode !== undefined ||
    (input.metadata && typeof input.metadata === 'object' && 'completion' in input.metadata)
  )
    throw new WorkflowError(FLOW_REFUSALS.completionPolicy, 409)
  if (input.status === 'done' && run.state.status !== 'completion-ready')
    throw new WorkflowError(FLOW_REFUSALS.notReady, 409)
  if (
    input.status === 'done' &&
    (!permit || permit.version !== run.version || permit.metadataHash !== workflowFingerprint(stream.metadata))
  )
    throw new WorkflowError(
      `Use flow completion to evaluate the configured delivery policy: ficus workstream finish ${stream.id} --version ${run.version}`,
      409
    )
  // The verified finish permit closes only the workflow's delivery approval wait,
  // in the same transaction as completion. Unrelated blockers still prevent finish.
  if (input.status === 'done' && permit)
    await closeOpenWaits(
      tx,
      { workStreamId: stream.id, referenceId: flowWaitReference(stream.id, 'delivery', 0) },
      'approved',
      { note: 'Human approved delivery.' }
    )
}

/** Doubt (a failed lookup) keeps the recorded local merge: never switch method on an error. */
async function squadHasGitHubAccount(squadId: string): Promise<boolean> {
  try {
    const { hasGitHubAssignment } = await import('../integrations/github/resolve-connection')
    return await hasGitHubAssignment(squadId)
  } catch {
    return false
  }
}

/**
 * Prove a local merge for finish. The repository, base branch and worktree come from the ownership
 * receipt Ficus recorded at setup, never from editable metadata, when the stream has one; metadata
 * is used only for streams set up by hand.
 */
async function proveLocalMerge(id: string, squadId: string, metadata: Record<string, any>) {
  const git = (metadata.git ?? {}) as Record<string, unknown>
  const [registered] = await db
    .select({ ownership: workStreamWorktrees.ownership })
    .from(workStreamWorktrees)
    .where(eq(workStreamWorktrees.workStreamId, id))
  const owned = registered?.ownership
  const repository = owned?.repository ?? git.repository
  const baseBranch = owned?.baseBranch ?? git.baseBranch
  const branch = owned?.branch ?? git.branch
  if (typeof repository !== 'string' || !repository || typeof baseBranch !== 'string' || !baseBranch.trim())
    throw new WorkflowError(
      `Local merge requires git.repository (the source checkout path) and git.baseBranch: record them with ficus workstream set-meta ${id} git.repository <path> and ficus workstream set-meta ${id} git.baseBranch <branch>, then finish again`,
      409
    )
  if (git.commit !== undefined && (typeof git.commit !== 'string' || !/^[a-f0-9]{40}$/.test(git.commit)))
    throw new WorkflowError('git.commit must be the full 40-character deliverable SHA', 409)
  const { exec, workspace } = await squadRepositoryExec(squadId)
  const proof = await verifyLocalMerge(exec, {
    workspace,
    repository,
    baseBranch,
    ...(typeof git.commit === 'string' ? { commit: git.commit } : {}),
    ...(typeof branch === 'string' && branch ? { branch } : {}),
    ...(owned?.worktree ? { worktree: owned.worktree } : {}),
    ...(typeof git.mergeCommit === 'string' ? { mergeCommit: git.mergeCommit } : {}),
  })
  return { proof, repository, baseBranch, mergeCommit: proof.mergeCommit }
}

/**
 * Prove that a delivery pull request pushed from a differently named branch carries this stream's
 * work, with local git in the stream's repository. Like the local merge proof, the repository,
 * branch, worktree and base commit come from the ownership receipt when there is one.
 */
async function proveChangeRequestCommit(
  id: string,
  squadId: string,
  metadata: Record<string, any>,
  change: { headBranch: string; headSha?: string }
) {
  const git = (metadata.git ?? {}) as Record<string, unknown>
  const [registered] = await db
    .select({ ownership: workStreamWorktrees.ownership })
    .from(workStreamWorktrees)
    .where(eq(workStreamWorktrees.workStreamId, id))
  const owned = registered?.ownership
  const repository = owned?.repository ?? git.repository
  const branch = owned?.branch ?? git.branch
  // A receipt is authoritative: editable metadata names the worktree only for hand-set-up streams.
  const worktree = registered ? owned?.worktree : git.worktree
  const baseCommit = owned?.baseCommit ?? git.baseCommit
  if (typeof repository !== 'string' || !repository)
    throw new ChangeRequestCommitUnprovenError(
      `The pull request's head branch '${change.headBranch}' is not this stream's branch, and the stream has no recorded repository to compare commits`
    )
  const { exec, workspace } = await squadRepositoryExec(squadId)
  return verifyChangeRequestCommit(exec, {
    workspace,
    repository,
    headSha: change.headSha,
    headBranch: change.headBranch,
    ...(typeof branch === 'string' && branch ? { branch } : {}),
    ...(typeof worktree === 'string' && worktree ? { worktree } : {}),
    ...(typeof baseCommit === 'string' && baseCommit ? { baseCommit } : {}),
  })
}

/**
 * What the stream's repository offers a pull request, read with git in the squad runtime: 'github'
 * when its selected remote could be GitHub, 'none' when it has no such remote or one that is clearly
 * not GitHub, 'unknown' when the repository cannot be read. The repository comes from the ownership
 * receipt when there is one, as for the local merge proof.
 */
async function localMergeRemote(
  id: string,
  squadId: string,
  metadata: Record<string, any>
): Promise<'github' | 'none' | 'unknown'> {
  const git = (metadata.git ?? {}) as Record<string, unknown>
  const [registered] = await db
    .select({ ownership: workStreamWorktrees.ownership })
    .from(workStreamWorktrees)
    .where(eq(workStreamWorktrees.workStreamId, id))
  const repository = registered?.ownership?.repository ?? git.repository
  if (typeof repository !== 'string' || !repository) return 'unknown'
  // Repository setup selects origin unless told otherwise, and records the remote it used.
  const remote = typeof git.remote === 'string' && git.remote ? git.remote : 'origin'
  try {
    const { exec } = await squadRepositoryExec(squadId)
    return (await repositoryHasPossibleGitHubRemote(exec, repository, remote)) ? 'github' : 'none'
  } catch {
    return 'unknown'
  }
}

/**
 * Finish's merge review check, before any merge proof: a current approval must exist and the
 * stream's live head, read in the squad runtime, must be the approved commit. A refusal opens the
 * review (or a new one, for a moved head) before it is returned, so the caller can see it.
 */
async function requireCurrentMergeApproval(id: string, stream: { metadata: unknown; squadId: string }) {
  const approval = await currentMergeApproval(db, id)
  if (!approval) {
    await ensureFlowDispatch(id)
    await ensureReviewChanges(id)
    throw new WorkflowError(
      "This stream merges locally and its delivery mode needs a review, so a person must approve the changes first. No approved review covers this stream's head. A review is open on the stream; do not merge, and finish again after it is approved.",
      409
    )
  }
  let head: string | undefined
  try {
    const target = await readStreamGitTarget(id, stream.metadata)
    const { exec } = await squadRepositoryExec(stream.squadId)
    head = await resolveReviewHead(exec, target)
  } catch {
    head = undefined
  }
  if (!head)
    throw new WorkflowError(
      "The stream's branch head could not be read in the squad runtime, so the approved review could not be checked. Try again.",
      409
    )
  if (head !== approval.headCommit) {
    const target = await readStreamGitTarget(id, stream.metadata)
    await refuseStaleMergeApproval(id, approval, head, target.baseBranch ?? 'the base branch')
  }
  // The branch is still the approved commit, so the approval stays: only the record is wrong.
  const recorded = (stream.metadata as { git?: { commit?: unknown } } | null)?.git?.commit
  if (typeof recorded === 'string' && recorded !== approval.headCommit)
    throw new WorkflowError(
      `git.commit records ${recorded}, but the approved commit and the stream's head are ${approval.headCommit}. Record the approved commit with ficus workstream set-meta ${id} git.commit ${approval.headCommit}, then finish again.`,
      409
    )
  return approval
}

/** A pull request bound after the merge review opened: the review still needs its decision. */
async function requirePullRequestMergeApproval(id: string) {
  const approval = await currentMergeApproval(db, id)
  if (approval) return approval
  await ensureFlowDispatch(id)
  await ensureReviewChanges(id)
  throw new WorkflowError(
    "A review of this stream's changes opened before a pull request was bound to it, so a person must approve the changes before it can finish. The review is open on the stream; finish again after it is approved.",
    409,
    FINISH_REFUSED
  )
}

/** The approval does not cover what would be delivered: retire it, open a new review, refuse. */
async function refuseStaleMergeApproval(id: string, approval: MergeApproval, head: string, baseBranch: string) {
  await supersedeMergeApproval(db, id, 'head-moved')
  await ensureFlowDispatch(id)
  await ensureReviewChanges(id)
  throw new WorkflowError(
    `The approved review covers commit ${approval.headCommit}, but the stream's head is ${head}. A new review has been opened for the current head; wait for its decision. If ${head} is already in ${baseBranch}, tell the owner; do not rewrite the base branch.`,
    409,
    FINISH_REFUSED
  )
}

/**
 * Codes on finish refusals that are not a judgement about the delivery: the flow moved, a stacked
 * dependency still holds delivery, or the code host could not confirm the merge yet. The server's
 * merge finish (merge-finish.ts) retries these instead of telling the delivery participant.
 */
export const FINISH_NOT_READY = 'FINISH_NOT_READY'
export const FINISH_STACK_HELD = 'FINISH_STACK_HELD'
export const FINISH_UNVERIFIED = 'FINISH_UNVERIFIED'
/**
 * A refusal that needs judgement: the delivery does not match the stream or is not approved. The
 * server's merge finish tells the delivery participant; every other refusal is retried.
 */
export const FINISH_REFUSED = 'FINISH_REFUSED'

/**
 * A reopened stream must not finish on the pull request that delivered an earlier pass
 * (delivery-passes.ts). The server never does: it leaves the decision to the delivery participant.
 * An agent may, when the pass changed nothing: the stream's branch head is the merged head or is
 * already contained in the base branch (a branch fast-forwarded to the base after the merge), so
 * the base already holds all of the stream's work.
 */
async function refuseEarlierPassDelivery(
  id: string,
  stream: { metadata: unknown; squadId: string },
  run: NonNullable<Awaited<ReturnType<typeof getFlow>>>,
  identity: Identity | undefined,
  binding: { reference: CodeHostReference; adapter: CodeHostingAdapter },
  key: string,
  change: {
    merged: boolean
    closed?: boolean
    headSha?: string
    baseBranch: string
    mergedAt?: string
    closedAt?: string
  }
) {
  if (!deliveredEarlierPass(run.state, key, change)) return
  // Found only by the live answer (nothing was settled at the reopen): recorded, so the binding can
  // move to the next pull request and the server stops treating this merge as this pass's.
  await recordSettledDelivery(db, id, run.version, {
    key,
    state: 'merged',
    ...(change.headSha ? { headSha: change.headSha } : {}),
  })
  const { reference } = binding
  const label = `${reference.repository}#${reference.changeRequest!.number}`
  const head = identity ? await passHead(id, stream, binding) : undefined
  if (head && (head === change.headSha || (await headInBase(stream, binding, change.baseBranch, head)))) return
  throw new WorkflowError(
    [
      `Delivery pull request ${label} merged before this stream was reopened, so it delivered an earlier pass, not this one.`,
      head
        ? `It merged ${change.headSha ?? 'an unknown head'} into ${change.baseBranch}, but the stream's head is now ${head}, which ${change.baseBranch} does not contain.`
        : identity
          ? "The stream's branch head could not be read, in the squad runtime or on the code host, to compare it with the base branch."
          : '',
      `Deliver this pass through a new pull request from the stream's branch: Ficus binds it when it is observed, or bind it with ficus workstream set-meta ${id} codeHost.changeRequest '{"number":N,"url":"<pr url>"}'.`,
      `If this pass changed nothing, finish again yourself: finish accepts the earlier merge while the stream's branch head is the merged head or is contained in the base branch.`,
    ]
      .filter(Boolean)
      .join(' '),
    409,
    FINISH_REFUSED
  )
}

/** The stream's branch head: read in the squad runtime, else the branch as the code host has it. */
async function passHead(
  id: string,
  stream: { metadata: unknown; squadId: string },
  { reference, adapter }: { reference: CodeHostReference; adapter: CodeHostingAdapter }
) {
  const local = await readStreamHead(id, stream)
  if (local) return local
  const git = (stream.metadata as { git?: { branch?: unknown } } | null)?.git
  const branch = typeof git?.branch === 'string' ? git.branch.trim() : ''
  if (!branch) return undefined
  try {
    return (await adapter.recoveryHead(reference, stream.squadId, { branch })) ?? undefined
  } catch {
    return undefined
  }
}

async function headInBase(
  stream: { squadId: string },
  { reference, adapter }: { reference: CodeHostReference; adapter: CodeHostingAdapter },
  base: string,
  head: string
) {
  try {
    return await adapter.containsCommit(reference, stream.squadId, base, head)
  } catch {
    return false
  }
}

/**
 * Refuse a finish when a delivery pull request was designated after verification read the stream.
 * `metadata` is the copy the finish permit hashes. The completing transaction compares that hash under
 * the stream's row lock, so with this check nothing designated before the stream is done goes unverified.
 */
function refuseUnverifiedDesignation(metadata: unknown, verified: ReadonlySet<string>) {
  const missed = deliveryPullRequests(metadata).filter((resource) => !verified.has(resource.key))
  if (!missed.length) return
  const labels = missed.map((resource) => `${resource.repository}#${resource.number}`).join(', ')
  throw new WorkflowError(
    `Delivery pull request ${labels} was designated while this finish was being verified, so the stream was not finished. Finish again once every delivery pull request is merged.`,
    409,
    FINISH_NOT_READY
  )
}

export async function finishFlow(id: string, version: number, identity: Identity) {
  const stream = await WorkStream.mustFind(id)
  if (
    !(await hasPermission(identity, 'workstreams:update', stream.squadId)) &&
    !(await hasPermission(identity, 'workstreams:respond', stream.squadId))
  )
    throw new WorkflowError('Forbidden', 403)
  return verifyAndFinishFlow(id, version, { identity })
}

/**
 * The server's finish on a verified pull request merge (merge-finish.ts): the same verification an
 * agent's finish runs, with no identity. `settleOpenWaits` runs in the transaction that marks the
 * stream done, before the open-waits check, so the crew's own waits close with the finish or not at all.
 */
export async function finishFlowOnVerifiedMerge(
  id: string,
  version: number,
  settleOpenWaits: NonNullable<Parameters<WorkStream['update']>[1]>['settleOpenWaits']
) {
  return verifyAndFinishFlow(id, version, { settleOpenWaits })
}

async function verifyAndFinishFlow(
  id: string,
  version: number,
  options: {
    identity?: Identity
    settleOpenWaits?: NonNullable<Parameters<WorkStream['update']>[1]>['settleOpenWaits']
  }
) {
  const { identity } = options
  let stream = await WorkStream.mustFind(id)
  const run = await getFlow(id)
  if (!run?.activated || run.version !== version || run.state.status !== 'completion-ready')
    throw new WorkflowError('Flow is not ready for completion or its version changed', 409, FINISH_NOT_READY)
  if (identity?.type === 'agent' && !(stream.agentIds ?? []).includes(identity.agentId))
    throw new WorkflowError('Only a participant can finish this flow', 403)
  // Checked first so the reason names the dependency, not this stream's own unmerged pull request.
  try {
    await assertNoStackedDeliveryHold(db, stream)
  } catch (error) {
    if (error instanceof WorkStreamStackedDeliveryHoldError)
      throw new WorkflowError(error.message, 409, FINISH_STACK_HELD)
    throw error
  }
  let deliveredHead: string | undefined
  const definitionMode = canonicalCompletionMode(run.state.definition.completion.mode)
  let metadata = stream.metadata as Record<string, any>
  const mode = effectiveCompletionMode(definitionMode, metadata)
  const recordCompletion = (completion: Record<string, unknown>) =>
    db
      .update(workStreams)
      .set({
        metadata: sql`jsonb_set(coalesce(${workStreams.metadata}, '{}'::jsonb), '{completion}', ${JSON.stringify(
          completion
        )}::jsonb)`,
      })
      .where(eq(workStreams.id, id))
  // The server finishes only a mode it has already resolved; switching delivery is the agent's turn.
  if (isMergeCompletionMode(mode) && identity) {
    // Last chance for a merge-mode stream that was never resolved (created before local merge
    // existed, or by an event and never set up) in a squad with no GitHub account at all. It
    // records the switch and does not finish on this call: the delivery participant was following
    // pull request instructions until now. A squad with any GitHub account is never converted here.
    const localMerge = await resolveLocalMerge(stream.squadId, mode, metadata)
    if (localMerge) {
      await recordCompletion(completionMetadata(metadata, definitionMode, localMerge))
      // A flow that now needs a merge review gets it at once, with its changes.
      await ensureFlowDispatch(id)
      await ensureReviewChanges(id)
      const recorded = (await WorkStream.mustFind(id)).metadata
      const reviewed = await streamNeedsMergeReview(db, { id, squadId: stream.squadId, metadata: recorded }, run)
      throw new WorkflowError(
        reviewed
          ? `${describeLocalMerge(mode, localMerge)} A review of this stream's changes is open: commit all your work, do not merge, and end your turn. You are told when a person approves the exact commit to merge; read the updated delivery instructions with ficus workstream flow ${id}, then merge that commit and finish again.`
          : `${describeLocalMerge(mode, localMerge)} Read the updated delivery instructions with ficus workstream flow ${id}, merge locally, then finish again.`,
        409
      )
    }
  } else if (mode === 'local-merge' && readLocalMergeResolution(metadata)?.reason === 'no-github-connection') {
    // A GitHub account connected since the local merge was recorded: merge through a pull request
    // again, unless the
    // work is already merged locally, which stays a finished local merge rather than being undone,
    // or the repository has no remote that could be GitHub, so no pull request could ever open.
    if (await squadHasGitHubAccount(stream.squadId)) {
      const merged = await proveLocalMerge(id, stream.squadId, metadata).then(
        () => true,
        () => false
      )
      const remote = merged ? undefined : await localMergeRemote(id, stream.squadId, metadata)
      if (remote === 'github') {
        await recordCompletion(completionMetadata(metadata, definitionMode, null))
        throw new WorkflowError(
          `A GitHub account is now connected to this squad, so this ${definitionMode} stream merges through a pull request again instead of a local merge. Read the updated delivery instructions with ficus workstream flow ${id}, then finish again.`,
          409
        )
      }
      // Recorded under the reason that still holds, so later finishes stop re-checking. A
      // repository git cannot read is doubt, and doubt keeps the recorded local merge unchanged.
      if (remote === 'none')
        await recordCompletion(
          completionMetadata(metadata, definitionMode, {
            ...readLocalMergeResolution(metadata)!,
            reason: 'no-code-host-remote',
            resolvedAt: new Date().toISOString(),
          })
        )
    }
  }
  if (mode === 'review-approval' && identity?.type !== 'user')
    throw new WorkflowError('A human must approve delivery', 403)
  if (mode === 'pr-review') {
    const binding = codeHostingRegistry.resolve(metadata)
    if (!binding?.reference.changeRequest)
      throw new WorkflowError(
        'PR review requires the original pull request in codeHost.changeRequest',
        409,
        FINISH_REFUSED
      )
    const change = await binding.adapter.changeRequest(binding.reference, stream.squadId)
    if (!change)
      throw new WorkflowError(
        'Could not verify the reviewed pull request through its integration',
        409,
        FINISH_UNVERIFIED
      )
    if (!change.merged && !change.closed)
      throw new WorkflowError(
        'Keep this reviewer available until the pull request merges or closes',
        409,
        FINISH_UNVERIFIED
      )
  }
  if (mode === 'local-merge') {
    // A reviewed local merge: a person must have approved exactly the commit
    // being delivered. Checked before the merge proof so each refusal names the real problem.
    const approval = (await streamNeedsMergeReview(db, stream, run))
      ? await requireCurrentMergeApproval(id, stream)
      : undefined
    let proven: Awaited<ReturnType<typeof proveLocalMerge>>
    try {
      proven = await proveLocalMerge(id, stream.squadId, metadata)
    } catch (error) {
      if (error instanceof LocalMergeUnprovenError) throw new WorkflowError(error.message, 409)
      throw error
    }
    // What was proven merged must be what was approved; the recorded commit was checked above, so
    // what is left is a worktree head that moved.
    if (approval && proven.proof.deliveredHead !== approval.headCommit)
      await refuseStaleMergeApproval(id, approval, proven.proof.deliveredHead, proven.baseBranch)
    deliveredHead = proven.proof.deliveredHead
    // Record the verified merge, then re-read so the finish permit hashes the stored metadata.
    await db
      .update(workStreams)
      .set({
        metadata: sql`jsonb_set(coalesce(${workStreams.metadata}, '{}'::jsonb), '{delivery}', coalesce(${workStreams.metadata}->'delivery', '{}'::jsonb) || ${JSON.stringify(
          {
            localMerge: {
              repository: proven.repository,
              baseBranch: proven.baseBranch,
              commit: proven.proof.commit,
              ...(proven.mergeCommit ? { mergeCommit: proven.mergeCommit } : {}),
              baseHead: proven.proof.baseHead,
              ...(approval
                ? {
                    review: {
                      headCommit: approval.headCommit,
                      approvedByUserId: approval.approvedByUserId,
                      approvedAt: approval.approvedAt.toISOString(),
                      waitId: approval.waitId,
                    },
                  }
                : {}),
              verifiedAt: new Date().toISOString(),
            },
          }
        )}::jsonb)`,
      })
      .where(eq(workStreams.id, id))
    stream = await WorkStream.mustFind(id)
    // A pull request designated meanwhile turns this back into pull request delivery.
    if (isMergeCompletionMode(definitionMode)) refuseUnverifiedDesignation(stream.metadata, new Set())
  }
  // A merge review that opened before a pull request was bound still needs its person.
  const pullRequestReview =
    isMergeCompletionMode(mode) && (await streamNeedsMergeReview(db, stream, run))
      ? await requirePullRequestMergeApproval(id)
      : undefined
  if (['reviewed-merge', 'auto-merge', 'direct-merge'].includes(mode)) {
    const binding = codeHostingRegistry.resolve(metadata)
    if (!binding) throw new WorkflowError(codeHostingRegistry.explainMissingBinding(metadata, id), 400, FINISH_REFUSED)
    let { reference, adapter } = binding
    if (mode === 'direct-merge') {
      const head = metadata.git?.commit,
        base = metadata.git?.baseBranch
      if (typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head) || typeof base !== 'string' || !base.trim())
        throw new WorkflowError('Direct merge requires codeHost.repository, git.commit (full SHA), and git.baseBranch')
      if (!(await adapter.containsCommit(reference, stream.squadId, base, head)))
        throw new WorkflowError('The deliverable commit must be included in the base branch', 409)
      deliveredHead = head
    } else {
      // Finish-time resolution: when the binding has no change request, ask the code host which
      // pull request the stream's branch carries (owner-namespace scoped, so forks never match)
      // and persist the answer. The manual bind remains an override, not a required step.
      // A bound pull request an earlier pass settled is resolved again the same way, among the pull
      // requests of this pass: not settled, and open or merged after the settled one
      // (delivery-passes.ts). Nothing new found keeps the old binding, which the earlier-pass check
      // below then judges.
      const settled = settledDeliveryKeys(run.state, metadata)
      const replaced =
        reference.changeRequest && settled.has(changeRequestKey(reference, reference.changeRequest.number))
          ? reference.changeRequest.number
          : undefined
      const rebind = replaced !== undefined
      if (!reference.changeRequest || rebind) {
        const branch = typeof metadata.git?.branch === 'string' ? metadata.git.branch.trim() : ''
        const candidates = branch ? await adapter.changeRequestsByHead(reference, stream.squadId, branch) : []
        const resolution = resolveBranchChangeRequest({
          branch: branch || undefined,
          baseBranch:
            typeof metadata.git?.baseBranch === 'string' && metadata.git.baseBranch.trim()
              ? metadata.git.baseBranch.trim()
              : undefined,
          repository: reference.repository,
          candidates:
            candidates?.filter(
              (candidate) =>
                !settledCandidate(run.state, changeRequestKey(reference, candidate.number), candidate) &&
                (replaced === undefined ||
                  candidate.number === replaced ||
                  mayReplaceSettled(run.state, replaced, candidate))
            ) ?? null,
        })
        if (resolution.status !== 'chosen' && !rebind)
          throw new WorkflowError(codeHostingRegistry.explainMissingChangeRequest(id, metadata, resolution))
        if (resolution.status === 'chosen') {
          await recordChangeRequestBinding(id, reference, resolution.candidate, { replaceSettled: rebind })
          // Re-read so the finish permit hashes the stored metadata, exactly like merge evidence.
          stream = await WorkStream.mustFind(id)
          metadata = stream.metadata as Record<string, any>
          const resolved = codeHostingRegistry.resolve(metadata)
          if (!resolved)
            throw new WorkflowError(codeHostingRegistry.explainMissingBinding(metadata, id), 400, FINISH_REFUSED)
          ;({ reference, adapter } = resolved)
        }
      }
      if (!reference.changeRequest) throw new WorkflowError('Delivery change request resolution produced no binding')
      const change = await adapter.changeRequest(reference, stream.squadId)
      // A null lookup is a distinct failure class from an unmerged change request: the binding
      // exists but cannot be verified at all, so the repair is connection/access, not merging.
      if (!change)
        throw new WorkflowError(
          `Could not verify delivery pull request ${reference.repository}#${reference.changeRequest.number} through the ${reference.integration} integration: it is missing, inaccessible to the squad's connection, or the connection is unavailable`,
          409,
          FINISH_UNVERIFIED
        )
      const liveState = (pr: { merged: boolean; closed?: boolean }) =>
        pr.merged ? ('merged' as const) : pr.closed ? ('closed' as const) : ('open' as const)
      const primaryKey = deliveryPullRequests(metadata).find((resource) => resource.source === 'delivery')?.key
      // The live answer replaces state derived from webhooks, even when finish refuses below: a
      // merged pull request must not keep showing open after missed events.
      if (primaryKey)
        await recordDeliveryVerification(id, [
          { key: primaryKey, state: liveState(change), ...(change.headSha ? { headSha: change.headSha } : {}) },
        ])
      if (!change.merged)
        throw new WorkflowError('The change request must be merged before completion', 409, FINISH_UNVERIFIED)
      if (primaryKey)
        await refuseEarlierPassDelivery(id, stream, run, identity, { reference, adapter }, primaryKey, change)
      if (change.headSha && /^[a-f0-9]{40}$/.test(change.headSha)) deliveredHead = change.headSha
      if (metadata.git?.baseBranch && change.baseBranch !== metadata.git.baseBranch)
        throw new WorkflowError('Change request does not match this work stream branch', 409, FINISH_REFUSED)
      // A head branch pushed under another name still delivers this stream when its head commit is
      // provably the stream's work; the record says it matched by commit, not by name.
      let matchedBy: 'commit' | undefined
      if (metadata.git?.branch && change.headBranch !== metadata.git.branch) {
        try {
          await proveChangeRequestCommit(id, stream.squadId, metadata, change)
        } catch (error) {
          if (error instanceof ChangeRequestCommitUnprovenError)
            throw new WorkflowError(
              `Change request does not match this work stream branch: ${error.message}`,
              409,
              FINISH_REFUSED
            )
          throw error
        }
        matchedBy = 'commit'
      }
      // A merge review that opened before this pull request was bound: whether the pull request matched
      // by branch name or by commit, the commit it merged must be the one a person approved.
      if (pullRequestReview && change.headSha !== pullRequestReview.headCommit)
        await refuseStaleMergeApproval(
          id,
          pullRequestReview,
          change.headSha ?? 'unknown',
          typeof metadata.git?.baseBranch === 'string' ? metadata.git.baseBranch : 'the base branch'
        )
      // Additional designated delivery pull requests only add a merge requirement: branch identity
      // and the delivered head stay the primary change request's alone.
      const verified: Parameters<typeof recordDeliveryVerification>[1] = []
      for (const resource of deliveryPullRequests(metadata)) {
        if (resource.source === 'delivery') {
          verified.push({
            key: resource.key,
            state: 'merged',
            ...(change.headSha ? { headSha: change.headSha } : {}),
            ...(matchedBy ? { matchedBy, headBranch: change.headBranch } : {}),
          })
          continue
        }
        // No adapter means no evidence, and no evidence means not merged.
        const additional = await codeHostingRegistry.adapterFor(resource.integration)?.changeRequest(
          {
            integration: resource.integration,
            repository: resource.repository,
            changeRequest: { number: resource.number },
            ...(resource.connectionId ? { connectionId: resource.connectionId } : {}),
          },
          stream.squadId
        )
        if (!additional)
          throw new WorkflowError(
            `Delivery pull request ${resource.repository}#${resource.number} could not be verified through the ${resource.integration} integration: it is missing, inaccessible to the squad's connection, or the connection is unavailable`,
            409,
            FINISH_UNVERIFIED
          )
        if (!additional.merged) {
          await recordDeliveryVerification(id, [
            {
              key: resource.key,
              state: liveState(additional),
              ...(additional.headSha ? { headSha: additional.headSha } : {}),
            },
          ])
          throw new WorkflowError(
            `Delivery pull request ${resource.repository}#${resource.number} must be merged before completion`,
            409,
            FINISH_REFUSED
          )
        }
        verified.push({
          key: resource.key,
          state: 'merged',
          ...(additional.headSha ? { headSha: additional.headSha } : {}),
        })
      }
      // Record before the finish permit is computed, then re-read so the permit hashes stored metadata.
      await recordDeliveryVerification(id, verified)
      stream = await WorkStream.mustFind(id)
      refuseUnverifiedDesignation(stream.metadata, new Set(verified.map((result) => result.key)))
    }
  }
  try {
    await stream.update(
      { status: 'done' },
      {
        actorAgentId: identity?.type === 'agent' ? identity.agentId : null,
        flowCompletion: { version, metadataHash: workflowFingerprint(stream.metadata), deliveredHead },
        ...(options.settleOpenWaits ? { settleOpenWaits: options.settleOpenWaits } : {}),
      }
    )
  } catch (error) {
    if (error instanceof WorkStreamOpenWaitsError) throw new WorkflowError(error.message, 409)
    if (error instanceof WorkStreamStackedDeliveryHoldError)
      throw new WorkflowError(error.message, 409, FINISH_STACK_HELD)
    throw error
  }
  return stream.toWireJson()
}

export async function reconcileFlows() {
  const { withGitHubOutputPass } = await import('../integrations/github/feedback-pass')
  return withGitHubOutputPass(reconcileFlowsInPass)
}

let githubReconcilePhase = 0
async function reconcileFlowsInPass() {
  const {
    reconcileUnmatchedOutputs,
    reconcileParkedOutputDeliveries,
    reconcileApprovedGitHubFeedback,
    reconcileSelectedOutputDeliveries,
    routeEarlierOutputs,
  } = await import('../integrations/outputs/runtime')
  const { reconcileGitHubInboxNotifications } = await import('../integrations/github/feedback-inbox')
  const phases = [
    reconcileApprovedGitHubFeedback,
    reconcileSelectedOutputDeliveries,
    reconcileUnmatchedOutputs,
    () => routeEarlierOutputs(),
    reconcileGitHubInboxNotifications,
  ]
  // Rotate priority as well as candidates: perpetually held releases cannot monopolize every pass.
  const start = githubReconcilePhase++ % phases.length
  for (let offset = 0; offset < phases.length; offset++) await phases[(start + offset) % phases.length]!()
  await reconcileParkedOutputDeliveries()
  // Merged streams the event path missed, or whose code host could not confirm the merge last time.
  const { reconcileMergeFinishes } = await import('./merge-finish')
  try {
    await reconcileMergeFinishes()
  } catch (error) {
    log.warn('Server merge finish reconciliation deferred', error)
  }
  const rows = await db
    .select({ id: workStreamFlowRuns.workStreamId })
    .from(workStreamFlowRuns)
    .innerJoin(workStreams, eq(workStreams.id, workStreamFlowRuns.workStreamId))
    .where(and(eq(workStreamFlowRuns.activated, true), eq(workStreams.status, 'active')))
  const { evaluateFlowDecisions } = await import('./decision-steps')
  await reconcileUnownedHolds()
  for (const row of rows) {
    try {
      await ensureFlowDispatch(row.id)
      // The backstop for decision steps whose change event was missed or whose evaluation crashed.
      await evaluateFlowDecisions(row.id)
    } catch (error) {
      log.warn(`Flow dispatch deferred for ${row.id}`, error)
    }
  }
}

export async function flowAgentType(agentId: string): Promise<AgentType | null> {
  const [binding] = await db.select().from(workflowBindings).where(eq(workflowBindings.agentId, agentId))
  if (!binding) return null
  const [current] = await db.select().from(agentTypes).where(eq(agentTypes.id, binding.agentSnapshot.id))
  if (!current || current.disabled) throw new WorkflowError('Flow participant agent type was disabled')
  let model = binding.agentSnapshot.model
  if (binding.agentSnapshot.tier) {
    const [tier] = await db.select().from(modelTiers).where(eq(modelTiers.slug, binding.agentSnapshot.tier))
    if (!tier || tier.disabled)
      throw new WorkflowError(`Model tier '${binding.agentSnapshot.tier}' does not exist or is disabled`)
    if (!tier.chain || tier.chain.length > 500)
      throw new WorkflowError('Workflow model tier needs a valid chain of at most 500 characters')
    model = tier.chain
  }
  const agentSnapshot = {
    ...binding.agentSnapshot,
    // The runner keeps this resolved copy for its execution; persisted bindings retain the tier.
    model,
    tier: null,
    skills: (binding.agentSnapshot.skills ?? []).filter(
      (skill) => !['subagent-driven-development', 'executing-plans'].includes(skill)
    ),
    toolsAllow: current.toolsAllow
      ? binding.agentSnapshot.toolsAllow
        ? binding.agentSnapshot.toolsAllow.filter((tool) => current.toolsAllow!.includes(tool))
        : current.toolsAllow
      : binding.agentSnapshot.toolsAllow,
    toolsDeny: [...new Set([...(binding.agentSnapshot.toolsDeny ?? []), ...(current.toolsDeny ?? [])])],
  }
  return new AgentType(agentSnapshot)
}

export async function flowWorkerContext(agentId: string, context?: WorkStreamExecutionContext | null) {
  const [binding] = context?.borrowedLegacyAssignment
    ? []
    : await db.select().from(workflowBindings).where(eq(workflowBindings.agentId, agentId))
  const workStreamId = context?.borrowedLegacyAssignment ? context.workStreamId : binding?.workStreamId
  if (!workStreamId) return null
  const run = await getFlow(workStreamId)
  if (!run) return null
  let participantId = binding?.participantId
  if (context?.borrowedLegacyAssignment) {
    const attempt = run.state.attempts.find(
      (item) => item.id === context.attemptId && item.stepId === context.stepId && item.legacyAssignment
    )
    if (!attempt || run.attemptAgents[String(attempt.id)] !== agentId) return null
    const step = attempt.step ?? run.state.definition.steps.find((item) => item.id === attempt.stepId)
    if (step?.kind !== 'agent') return null
    participantId = step.participant
  }
  if (!participantId) return null
  const stream = await WorkStream.find(workStreamId)
  return {
    workStreamId,
    participantId,
    state: run.state,
    deliveryInstructions: stream
      ? deliveryInstructionsForFlow(
          stream,
          run,
          await stackNotice(db, stream),
          agentId,
          mergeReviewGuidance(await mergeReviewState(db, stream, run))
        )
      : undefined,
  }
}

export async function forbidUntrackedDelegation(agentId: string) {
  const [binding] = await db
    .select({ id: workflowBindings.agentId })
    .from(workflowBindings)
    .where(eq(workflowBindings.agentId, agentId))
  if (binding) throw new WorkflowError('Use the workflow delegate transition so the result and return are tracked')
}

/** Retry committed inbox intents without creating agents for queued or future work. */
export async function deliverFlow(id: string) {
  const run = await getFlow(id)
  if (!run?.activated) return
  // A merge approved while the stream was parked: its wake waited for admission.
  if (run.state.status === 'completion-ready') {
    const stream = await WorkStream.mustFind(id)
    await deliverMergeApprovalWake(stream, run)
    // A merge the server could not finish while the stream was parked: its refusal waited too.
    const { deliverMergeRefusal } = await import('./merge-finish')
    return deliverMergeRefusal(stream, run)
  }
  if (run.state.status !== 'running') return
  for (const canceled of run.state.attempts.filter((entry) => entry.status === 'canceled')) {
    const oldId = run.attemptAgents[String(canceled.id)]
    if (!oldId) continue
    const old = await Agent.find(oldId)
    const execution = await old?.getActiveExecution()
    if (
      execution &&
      (!canceled.legacyAssignment ||
        (execution.flowContext?.workStreamId === id && execution.flowContext.attemptId === canceled.id))
    ) {
      await execution.requestStopWithSignal()
      if (await old!.getActiveExecution()) return
    }
  }
  const stream = await WorkStream.mustFind(id)
  if (stream.status !== 'active' || stream.pause) return
  for (const attempt of activeWorkflowAttempts(run.state)) {
    const agentId = run.attemptAgents[String(attempt.id)]
    if (agentId && (await waitsForAttempt(db, id, attempt.id)).length === 0) await deliverInboxMessagesToAgent(agentId)
  }
}

/**
 * Whether this mail may be accepted by its recipient now. `ignoreParked` asks only whether it is still
 * current, leaving out the rules that hold mail for a parked crew or an agent queued for a slot: for
 * settling stale arrivals, where either is a reason to wait, never a reason to drop.
 */
export async function isCurrentFlowMessage(
  message: FlowMessage,
  { ignoreParked = false }: { ignoreParked?: boolean } = {}
) {
  if (!ignoreParked && (await heldMessages([message], db)).has(message)) return false
  return isCurrentForItsSource(message, ignoreParked, db)
}

/**
 * The messages {@link isCurrentFlowMessage} accepts, in the same order, read through `store` only. The
 * rules that hold mail back are read for all recipients at once; for ordinary mail there is no other.
 * The rules of the other sources are read message by message.
 */
export async function currentFlowMessages<T extends FlowMessage>(messages: T[], store: DbHandle): Promise<T[]> {
  const held = await heldMessages(messages, store)
  const current: T[] = []
  for (const message of messages)
    if (!held.has(message) && (await isCurrentForItsSource(message, false, store))) current.push(message)
  return current
}

/** Mail that is current but stays pending for now. */
async function heldMessages(messages: FlowMessage[], store: DbHandle): Promise<Set<FlowMessage>> {
  return new Set([...(await heldForParkedCrew(messages, store)), ...(await heldForSlotWait(messages, store))])
}

/**
 * A message that starts or continues an attempt waits while its recipient is queued for a slot, as
 * `lockFlowInboxDelivery` decides again at acceptance. Saying so here keeps it out of the batch, which
 * would otherwise be refused whole, with the slot grant or other mail that may be delivered now.
 */
async function heldForSlotWait(messages: FlowMessage[], store: DbHandle): Promise<Set<FlowMessage>> {
  const recipients = new Map<FlowMessage, string>()
  for (const message of messages) {
    const kind = attemptMessageKind(message.metadata)
    const recipientId = z.uuid().safeParse(message.recipientId)
    if (kind && kind !== 'control' && recipientId.success) recipients.set(message, recipientId.data.toLowerCase())
  }
  const { listActiveSlotWaits } = await import('../slots/active-waits')
  const waits = await listActiveSlotWaits(store, [...new Set(recipients.values())])
  const waiting = new Set(waits.map((wait) => wait.agentId))
  return new Set([...recipients].filter(([, recipientId]) => waiting.has(recipientId)).map(([message]) => message))
}

/**
 * The single delivery rule (services/work-streams/parked-crew.ts), before any per-source check: mail
 * for an agent bound to a parked started flow is not accepted yet. It stays pending, not superseded.
 * The person's Assistant's own mail is the exception: it is accepted at once, as the person's turn.
 */
async function heldForParkedCrew(messages: FlowMessage[], store: DbHandle): Promise<Set<FlowMessage>> {
  const { isOwnersAssistantMail, parkedFlowStreamsForAgents } = await import('../work-streams/parked-crew')
  const recipients = new Map<FlowMessage, string>()
  for (const message of messages) {
    const recipientId = z.uuid().safeParse(message.recipientId)
    if (recipientId.success && !isOwnersAssistantMail(message)) recipients.set(message, recipientId.data.toLowerCase())
  }
  const parked = await parkedFlowStreamsForAgents([...new Set(recipients.values())], store)
  return new Set([...recipients].filter(([, recipientId]) => parked.has(recipientId)).map(([message]) => message))
}

async function streamTakesWork(workStreamId: string, store: DbHandle): Promise<boolean> {
  const [stream] = await store
    .select({ status: workStreams.status, pause: workStreams.pause })
    .from(workStreams)
    .where(eq(workStreams.id, workStreamId))
  return stream?.status === 'active' && !stream.pause
}

async function isCurrentForItsSource(message: FlowMessage, ignoreParked: boolean, store: DbHandle): Promise<boolean> {
  const metadata = message.metadata
  const workStreamId = flowMessageStreamId(message)
  if (
    metadata?.source === 'recovery-retry' ||
    metadata?.source === 'recovery-decision' ||
    (metadata?.source === 'workflow-wait-resolution' && metadata.recoveryId)
  ) {
    const { recoveryContinuationIsCurrent } = await import('../recovery/store')
    return Boolean(
      message.id && message.recipientId && (await recoveryContinuationIsCurrent(store, message.id, message.recipientId))
    )
  }
  if (metadata?.source === 'integration-notification') {
    if (!message.id || !message.recipientId) return false
    const { isCurrentIntegrationNotification } = await import('../integrations/outputs/runtime')
    return isCurrentIntegrationNotification(store, message.recipientId, message.id)
  }
  if (metadata?.source === 'integration-output') {
    if (typeof metadata.integrationDeliveryId !== 'string' || !message.id || !message.recipientId) return false
    const { isCurrentIntegrationDelivery } = await import('../integrations/outputs/runtime')
    return isCurrentIntegrationDelivery(store, metadata.integrationDeliveryId, message.recipientId, message.id)
  }
  if (metadata?.source === MERGE_REVIEW_APPROVAL_SOURCE) return isCurrentMergeApprovalMessage(message, store)
  if (metadata?.source === 'merge-finish') {
    const { isCurrentMergeFinishMessage } = await import('./merge-finish')
    return isCurrentMergeFinishMessage(message, store)
  }
  if (metadata?.source === 'delivery-readiness') {
    const { isCurrentDeliveryReadinessMessage } = await import('./delivery-readiness')
    return isCurrentDeliveryReadinessMessage(message, store)
  }
  if (metadata?.source === 'work-stream-resume' && metadata.workStreamId)
    return !!workStreamId && streamTakesWork(workStreamId, store)
  if (metadata?.source === 'agent-question-answer' && message.id && message.recipientId) {
    for (const target of await flowInboxTargets(store, [message.id]))
      if (!(await isCurrentQuestionAttempt(store, target.workStreamId, target.attemptId, message.recipientId)))
        return false
  }
  if (metadata?.source === 'workflow-wait-resolution')
    return (
      !!workStreamId &&
      typeof metadata.attemptId === 'number' &&
      !!message.recipientId &&
      // A resolution for the delivery participant stays current while it still owns delivery.
      (metadata.delivery ? isCurrentQuestionAttempt : isCurrentWaitAttempt)(
        store,
        workStreamId,
        metadata.attemptId,
        message.recipientId
      )
    )
  if (
    (metadata?.source === 'work-stream-continuation' || metadata?.source === 'work-stream-stack') &&
    metadata.attemptId
  ) {
    if (message.senderType !== 'system' || !workStreamId || !message.recipientId) return false
    const { currentRoutingFor } = await import('./current-routing-store')
    const routing = await currentRoutingFor(workStreamId, store)
    const stepMatches = (stepId: string) => metadata.source !== 'work-stream-stack' || metadata.stepId === stepId
    if (metadata.deliveryVersion !== undefined)
      return (
        routing?.delivery?.attemptId === metadata.attemptId &&
        routing.delivery.agentId === message.recipientId &&
        stepMatches(routing.delivery.stepId) &&
        routing.delivery.version === metadata.deliveryVersion &&
        (routing.delivery.state === 'actionable' ||
          (metadata.source === 'work-stream-stack' &&
            metadata.event === 'dependency_merged' &&
            (routing.delivery.state === 'external' || (ignoreParked && routing.delivery.state === 'queued'))))
      )
    return (
      routing?.attempts.some(
        (attempt) =>
          attempt.attemptId === metadata.attemptId &&
          attempt.agentId === message.recipientId &&
          stepMatches(attempt.stepId) &&
          attempt.state === 'actionable'
      ) ?? false
    )
  }
  if (metadata?.source !== 'workflow') return true
  if (!workStreamId || typeof metadata.attemptId !== 'number') return false
  if ((await waitsForAttempt(store, workStreamId, metadata.attemptId)).length > 0) return false
  const run = await getFlow(workStreamId, store)
  return !!(
    run?.activated &&
    run.state.status === 'running' &&
    activeWorkflowAttempts(run.state).some((attempt) => attempt.id === metadata.attemptId) &&
    run.attemptAgents[String(metadata.attemptId)] === message.recipientId &&
    (await streamTakesWork(workStreamId, store))
  )
}

/** Settle the flow's live attempts in the transaction that cancels the stream; a no-op when nothing is live. */
export async function cancelFlow(tx: DbTx, id: string) {
  const [run] = await tx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, id)).for('update')
  if (!run?.activated) return
  const state = cancelWorkflowRun(run.state)
  if (!state) return
  await tx
    .update(workStreamFlowRuns)
    .set({ state, version: state.version, updatedAt: new Date() })
    .where(eq(workStreamFlowRuns.workStreamId, id))
}

export async function reopenFlow(tx: DbTx, id: string) {
  const [locked] = await tx
    .select({
      run: workStreamFlowRuns,
      // The database clock, like everything the reopen is compared with on Core's side; the host
      // clock may drift from it (delivery-passes.ts).
      now: sql<string>`to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    })
    .from(workStreamFlowRuns)
    .where(eq(workStreamFlowRuns.workStreamId, id))
    .for('update')
  const run = locked?.run
  if (!run?.activated) return
  const state = reopenWorkflowRun(run.state)
  // A reopened stream delivers again, so an earlier merge approval no longer covers it.
  await supersedeMergeApproval(tx, id, 'reopened')
  // ...and a delivery pull request that already merged or closed delivered the earlier pass: the
  // server's merge finish must not finish this pass on it (merge-finish.ts).
  const [stream] = await tx.select({ metadata: workStreams.metadata }).from(workStreams).where(eq(workStreams.id, id))
  const settled = new Map((state.settledDeliveries ?? []).map((entry) => [entry.key, entry]))
  for (const [key, observed] of Object.entries(readDeliveryState(stream?.metadata).pullRequests))
    if (observed.state !== 'open')
      settled.set(key, { key, state: observed.state, ...(observed.headSha ? { headSha: observed.headSha } : {}) })
    // A pull request an earlier pass closed and the code host has reopened since is not settled.
    else if (settled.get(key)?.state === 'closed') settled.delete(key)
  if (settled.size) state.settledDeliveries = [...settled.values()]
  else delete state.settledDeliveries
  // What the reopen could not see (a pull request merged after a cancel, never observed) is found
  // at finish: a merge before this time delivered an earlier pass (delivery-passes.ts).
  state.reopenedAt = locked!.now
  await tx
    .update(workStreamFlowRuns)
    .set({ state, version: state.version, updatedAt: new Date() })
    .where(eq(workStreamFlowRuns.workStreamId, id))
}

export async function guardFlowWaitResolution(tx: DbTx | typeof db, id: string, waitId?: string) {
  const [run] = await tx.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, id))
  const open = (await listOpenWaits(tx, id)).filter((wait) => !waitId || wait.id === waitId)
  if (open.some((wait) => isLegacyImportWait(id, wait))) throw new WorkflowError(LEGACY_IMPORT_DISPOSITION_HINT, 409)
  if (!run?.activated) return
  const refs = new Set([
    flowWaitReference(id, 'delivery', 0),
    flowWaitReference(id, 'limit', run.version),
    ...activeWorkflowAttempts(run.state).map((attempt) => flowWaitReference(id, 'human', attempt.id)),
  ])
  const waits = open.filter((wait) => wait.referenceId && refs.has(wait.referenceId))
  if (waits.some((wait) => wait.referenceId === flowWaitReference(id, 'limit', run.version))) {
    const [stream] = await tx.select({ number: workStreams.number }).from(workStreams).where(eq(workStreams.id, id))
    throw new WorkflowError(attemptLimitResolutionHint(stream?.number ?? id), 409)
  }
  if (waits.length) throw new WorkflowError('Use the workflow decision or revision to resolve this flow wait', 409)
}
