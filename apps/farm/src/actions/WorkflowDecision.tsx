import { WorkflowBriefDocuments } from './WorkflowBriefDocuments'
import { useEffect, useId, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { WorkflowRunDetail } from '@ficus/client-core'
import {
  mayRespondToWorkStreamWaits,
  activeWorkflowAttempts,
  describeWorkflowAttemptLimitPause,
  humanGateSubtitle,
  workflowReviewBlockingWaits,
  workflowReviewBriefForAttempt,
  workflowIncomingAttempts,
  workStreamWaitActor,
  isWorkflowHumanGateWait,
  workflowGateAssignedDeciders,
  workflowGateDecisionBasis,
  workflowGateFallbackForViewer,
  workflowGateFallbackNote,
  workflowGateHasNoActiveAssignedReviewer,
  WORKFLOW_GATE_FALLBACK_ELIGIBILITY,
  effectiveWorkflowStep,
  deliveryPullRequests,
  workflowReworkAttempt,
  workflowAttemptLimitPause,
  workflowGateRevisions,
  workflowMarkRevisionsSeen,
  workflowResultRevision,
  workflowReviewSeenState,
  workflowReviewUnseenMessage,
  workflowSeenRevisionsAtOpen,
  workflowUnseenLabel,
  workflowApprovalStatement,
  workflowDecisionNotesHint,
  workflowOutcomeActionLabel,
  workflowOutcomeEffect,
  workflowOutcomeRequiresEvidence,
  WORKFLOW_REVIEW_REVISED_MESSAGE,
  type ResolvedTrackedResource,
  type WorkflowAttemptLimitPause,
  type WorkflowAttempt,
  type WorkflowRun,
  type WorkflowStep,
  type WorkStream,
} from '@ficus/shared'
import { webAppUrl } from '../api/base'
import { useStableRef } from '../hooks/useStableRef'
import { useActionsApi } from './ActionsApiProvider'
import { refreshWorkflow } from './cache'
import { usePermissions } from './permissions'
import { actionQueries } from './queries'
import { AttemptByline, useReviewPeople, WaitingTime, type AttemptAuthorOf } from './reviewPeople'
import { ActionText, ErrorNote, VerbButton } from './ui'

/**
 * Human decisions owned by a work stream's workflow (mirrors the web's
 * WorkflowReviewCallout): a human-approval step is decided with
 * `workflows.advance({ action: 'complete', ... })`; final delivery approval is
 * `workflows.finish(version)` or `workflows.advance({ action: 'rework', ... })`.
 * Every command carries the run's `expectedVersion` and a fresh request id.
 */

const stepOf = (run: WorkflowRun, attempt: WorkflowAttempt): WorkflowStep | undefined =>
  effectiveWorkflowStep(run, attempt)

/** Delivery pull requests, codeHost-bound first (mirrors apps/web/src/lib/workStreamGithub.ts). */
export function streamPullRequests(metadata: unknown): ResolvedTrackedResource[] {
  const bound =
    !!metadata &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>).codeHost !== undefined
  return deliveryPullRequests(metadata).filter((pr) => bound || pr.source !== 'delivery')
}

/** The web app's page for a work stream, for anything the farm can't do in place. */
export function webStreamUrl(squadId: string, workStreamId: string): string {
  return webAppUrl(`/squads/${encodeURIComponent(squadId)}/work?ws=${encodeURIComponent(workStreamId)}`)
}

/** An approval, or a decision step that got no automatic decision and waits for a person. */
function isPersonGate(state: WorkflowRunDetail['state'], attempt: WorkflowAttempt): boolean {
  const step = stepOf(state, attempt)
  return step?.kind === 'human-approval' || (step?.kind === 'decision' && !!attempt.decision?.awaitingPerson)
}

/** Which decisions a run is waiting on (WorkflowReviewCallout's conditions). */
export function workflowDecisions(run: WorkflowRunDetail, stream: WorkStream, focusWaitId?: string) {
  if (stream.pause || stream.status === 'done' || stream.status === 'canceled') return { gates: [], delivery: false }
  const waits = run.openWaits ?? stream.openWaits ?? []
  const focusedAttemptId = waits.find((wait) => wait.id === focusWaitId)?.flowAttemptId
  const gates =
    run.state.status === 'running'
      ? activeWorkflowAttempts(run.state)
          .filter((attempt) => isPersonGate(run.state, attempt))
          .sort((a, b) => Number(b.id === focusedAttemptId) - Number(a.id === focusedAttemptId))
      : []
  const delivery = run.state.status === 'completion-ready' && run.state.definition.completion.mode === 'review-approval'
  return { gates, delivery }
}

export interface WorkflowDecisionProps {
  workStreamId: string
  /** A snapshot the caller already holds; the detail query keeps it fresh. */
  stream?: WorkStream
  focusWaitId?: string
  /** When the caller came from a workflow-owned wait, explain (and link out) if nothing is decidable here. */
  explainWhenIdle?: boolean
  onOpenAgent?: (agentId: string) => void
  onDecided?: () => void
}

export function WorkflowDecision({
  workStreamId,
  stream: snapshot,
  focusWaitId,
  explainWhenIdle = false,
  onOpenAgent,
  onDecided,
}: WorkflowDecisionProps) {
  const api = useActionsApi()
  const runQuery = useQuery(actionQueries.workflowRun(api, workStreamId))
  const streamQuery = useQuery(actionQueries.workStream(api, workStreamId))
  const stream = streamQuery.data ?? snapshot
  const run = runQuery.data

  if (runQuery.isError) {
    return explainWhenIdle ? (
      <ErrorNote error={runQuery.error} message="Couldn't load this work stream's flow." />
    ) : null
  }
  if (!run || !stream) {
    if (!explainWhenIdle) return null
    if (runQuery.isPending || (!stream && streamQuery.isPending)) {
      return <p className="g-action-note">Checking the flow…</p>
    }
    return <ErrorNote error message="Couldn't find this work stream's flow. Try it in the Ficus web app." />
  }
  const limitPause =
    !stream.pause && stream.status !== 'done' && stream.status !== 'canceled'
      ? workflowAttemptLimitPause(run.state)
      : null
  if (limitPause)
    return (
      <div className="g-action">
        <AttemptLimit stream={stream} run={run} pause={limitPause} onDecided={onDecided} />
      </div>
    )
  const { gates, delivery } = workflowDecisions(run, stream, focusWaitId)
  if (!gates.length && !delivery) {
    if (!explainWhenIdle) return null
    return (
      <div className="g-action">
        <p className="g-action-note">
          {stream.pause
            ? 'This work is paused. Resume it to make this decision.'
            : run.mergeReview?.required && run.state.status === 'completion-ready'
              ? 'Review the changes in the Ficus web app before this merge: the farm cannot show them.'
              : run.state.status === 'paused'
                ? 'The flow hit a limit and needs a flow revision, which you can make in the Ficus web app.'
                : 'The flow owns this step. Review it in the Ficus web app.'}
        </p>
        <a className="g-button g-button-quiet g-verb" href={webStreamUrl(stream.squadId, stream.id)}>
          <span className="g-verb-label">Open in Ficus</span>
          <span className="g-verb-help">
            {run.mergeReview?.required ? 'Review the changes and decide' : 'See the whole work stream'}
          </span>
        </a>
      </div>
    )
  }
  return (
    <div className="g-action">
      {gates.map((attempt) => (
        <HumanGate
          key={attempt.id}
          stream={stream}
          run={run}
          attempt={attempt}
          onOpenAgent={onOpenAgent}
          onDecided={onDecided}
        />
      ))}
      {delivery && <DeliveryApproval stream={stream} run={run} onOpenAgent={onOpenAgent} onDecided={onDecided} />}
    </div>
  )
}

/** The most attempts a step may allow (the workflow limits schema maximum). */
const MAX_STEP_ATTEMPTS = 100

/**
 * A flow paused at its attempt limit (mirrors the web's AttemptLimitActions): raise the limit to a
 * chosen number, or remove it, with the `raise-limit` command. The server decides who may.
 */
function AttemptLimit({
  stream,
  run,
  pause,
  onDecided,
}: {
  stream: WorkStream
  run: WorkflowRunDetail
  pause: WorkflowAttemptLimitPause
  onDecided?: () => void
}) {
  const api = useActionsApi()
  const queryClient = useQueryClient()
  const onDecidedRef = useStableRef(onDecided)
  const { can, identity } = usePermissions(stream.squadId)
  const inputId = useId()
  const [limit, setLimit] = useState(String(Math.min(MAX_STEP_ATTEMPTS, pause.attemptsUsed + 3)))
  const raise = useMutation({
    mutationFn: (maxStepAttempts: number | null) =>
      api.advanceWorkflow(
        stream.id,
        { action: 'raise-limit', expectedVersion: run.version, maxStepAttempts },
        api.newRequestId()
      ),
    onSuccess: async () => {
      await refreshWorkflow(queryClient, stream.id)
      onDecidedRef.current?.()
    },
  })
  const parsed = Number(limit)
  const valid = Number.isInteger(parsed) && parsed > pause.attemptsUsed && parsed <= MAX_STEP_ATTEMPTS
  const assigned = stream.assignedReviewerIds ?? []
  // Mirrors the server rule for people (assigned reviewers when any are assigned); the server decides.
  const allowed =
    can('workstreams:revise-flow') ||
    (can('workstreams:review') &&
      (!assigned.length || (identity?.type === 'user' && assigned.includes(identity.userId))))
  return (
    <section className="g-decision" aria-label="Attempt limit reached">
      <p className="g-decision-tag">Attempt limit reached</p>
      <h3 className="g-decision-title">{pause.stepName}</h3>
      <ActionText>{describeWorkflowAttemptLimitPause(pause)}</ActionText>
      {allowed ? (
        <>
          <label className="g-field" htmlFor={inputId}>
            New attempt limit
          </label>
          <input
            id={inputId}
            className="g-input"
            type="number"
            inputMode="numeric"
            min={pause.attemptsUsed + 1}
            max={MAX_STEP_ATTEMPTS}
            value={limit}
            onChange={(event) => setLimit(event.target.value)}
          />
          <div className="g-action-row">
            <VerbButton
              verb="Raise limit"
              help={valid ? `Allow ${parsed} attempts and continue` : 'Choose a higher number'}
              tone="primary"
              busy={raise.isPending && raise.variables !== null}
              disabled={!valid || raise.isPending}
              onClick={() => raise.mutate(parsed)}
            />
            <VerbButton
              verb="Remove limit"
              help="No attempt limit; continue now"
              busy={raise.isPending && raise.variables === null}
              disabled={raise.isPending}
              onClick={() => raise.mutate(null)}
            />
          </div>
        </>
      ) : (
        <p className="g-action-note">
          A reviewer of this work stream, its owner agent, or the squad manager can raise the limit.
        </p>
      )}
      <ErrorNote error={raise.error} />
    </section>
  )
}

function HumanGate({
  stream,
  run,
  attempt,
  onOpenAgent,
  onDecided,
}: {
  stream: WorkStream
  run: WorkflowRunDetail
  attempt: WorkflowAttempt
  onOpenAgent?: (agentId: string) => void
  onDecided?: () => void
}) {
  const api = useActionsApi()
  const queryClient = useQueryClient()
  const onDecidedRef = useStableRef(onDecided)
  const { can, identity } = usePermissions(stream.squadId)
  const [evidence, setEvidence] = useState('')
  const notesId = useId()
  // The sources shown when this review opened count as seen at their revisions then; a later amend,
  // or a source that was not on screen at opening, must be looked at first (workflowReviewSeenState).
  const current = workflowGateRevisions(run.state, attempt)
  const [seen, setSeen] = useState(() => workflowSeenRevisionsAtOpen(current))
  const { unseen, reviewed } = workflowReviewSeenState(current, seen)
  const unseenMessage = workflowReviewUnseenMessage(unseen)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!unseen.length) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [unseen.length])
  const advance = useMutation({
    mutationFn: (outcome: string) =>
      api.advanceWorkflow(
        stream.id,
        {
          action: 'complete',
          expectedVersion: run.version,
          attemptId: attempt.id,
          outcome,
          evidence,
          resume: false,
          // Core refuses the decision unless every current source is named at its current revision.
          reviewedRevisions: reviewed,
        },
        api.newRequestId()
      ),
    onError: async (error) => {
      // Revised while open: load the latest revision and keep the notes.
      if (error instanceof Error && error.message.includes(WORKFLOW_REVIEW_REVISED_MESSAGE))
        await refreshWorkflow(queryClient, stream.id)
    },
    onSuccess: async () => {
      setEvidence('')
      await refreshWorkflow(queryClient, stream.id)
      onDecidedRef.current?.()
    },
  })
  const people = useReviewPeople(stream.squadId, run)
  const step = stepOf(run.state, attempt)
  if (!step || step.kind === 'agent' || !isPersonGate(run.state, attempt)) return null
  const waits = run.openWaits ?? stream.openWaits ?? []
  const gateWait = waits.find((wait) => wait.flowAttemptId === attempt.id && isWorkflowHumanGateWait(wait))
  const blockingWaits = workflowReviewBlockingWaits(gateWait ?? { type: 'manual', flowAttemptId: attempt.id }, waits)
  // The shared rule Core enforces: when no assigned reviewer is active, fallback still requires review permission.
  const basis = workflowGateDecisionBasis(
    identity,
    can('workstreams:review'),
    stream.assignedReviewerIds,
    step,
    workflowGateFallbackForViewer(stream, can)
  )
  const canDecide = basis !== null
  const fallbackNote = workflowGateFallbackNote(basis)
  const noActiveAssignedReviewer =
    !!workflowGateAssignedDeciders(stream.assignedReviewerIds, step) &&
    workflowGateHasNoActiveAssignedReviewer(stream.assignedReviewerIds, stream.inactiveAssignedReviewerIds)
  const brief = workflowReviewBriefForAttempt(run.state, attempt)
  const sources = [
    ...new Map(
      [...workflowIncomingAttempts(run.state, attempt), ...brief.sources, ...(brief.carriedSources ?? [])].map(
        (source) => [source.id, source]
      )
    ).values(),
  ]
  const materials = (
    <>
      <ActionText>{step.instructions}</ActionText>
      <ReviewMaterials
        stream={stream}
        run={run}
        attempts={sources}
        authorOf={people.authorOf}
        onOpenAgent={onOpenAgent}
      />
    </>
  )
  const firstForward = Object.entries(step.outcomes).find(([, transition]) => !('returnTo' in transition))?.[0]
  const title = step.name ?? step.id
  const effectOf = (outcome: string) =>
    workflowOutcomeEffect(run.state, step.outcomes[outcome]!, attempt, outcome, { typeName: people.typeName })
  const approvalStatement = workflowApprovalStatement(run.state, attempt)

  return (
    <section className="g-decision" aria-label={`Review ${title}`}>
      <p className="g-decision-tag">
        {blockingWaits.length ? 'Review queued' : canDecide ? 'Your review' : 'Awaiting review'}
      </p>
      <h3 className="g-decision-title">{title}</h3>
      {brief.kind !== 'legacy' && (
        <p className="g-action-note">
          {step.kind === 'human-approval'
            ? humanGateSubtitle(step.instructions, title)
            : 'Decision awaiting your choice'}
        </p>
      )}
      {gateWait && <WaitingTime openedAt={gateWait.openedAt} />}
      {sources.flatMap((source) =>
        unseen
          .filter((entry) => entry.attemptId === source.id)
          .map((entry) => (
            <p key={source.id} role="status" className="g-action-note">
              <AttemptByline run={run} source={source} authorOf={people.authorOf} /> · Revision{' '}
              {workflowResultRevision(source)} · {workflowUnseenLabel(entry, source.resultRevisedAt, now)}
            </p>
          ))
      )}
      <WorkflowBriefDocuments
        run={run}
        attempt={attempt}
        instructions={step.instructions}
        unseen={unseen}
        inputs={stream.assetAttachments}
        preparedBy={people.authorOf}
        approvalShownWithDecision={approvalStatement}
      >
        {materials}
      </WorkflowBriefDocuments>
      {blockingWaits.length > 0 && (
        <section aria-label="Review blockers" className="g-action-note">
          <p>
            This review is queued. You can read it now, but you cannot decide until the following blockers are cleared.
          </p>
          <ul>
            {blockingWaits.map((wait) => (
              <li key={wait.id}>
                {wait.type === 'manual'
                  ? workStreamWaitActor(wait) === 'owner'
                    ? 'Waiting on owner:'
                    : workStreamWaitActor(wait) === 'manager'
                      ? 'Waiting on manager:'
                      : 'Waiting on input:'
                  : wait.type === 'question'
                    ? 'Waiting for an answer:'
                    : wait.type === 'dependency'
                      ? 'Waiting on a dependency:'
                      : 'Waiting on another review:'}{' '}
                {wait.message || 'No details were provided.'}
              </li>
            ))}
          </ul>
        </section>
      )}
      {fallbackNote && (
        <p role="note" className="g-action-note">
          {fallbackNote} Assign an active reviewer to this work stream.
        </p>
      )}
      {canDecide ? (
        <>
          <ApprovalStatement statement={approvalStatement} />
          <label className="g-field" htmlFor={`${notesId}-notes`}>
            Decision notes
          </label>
          <textarea
            id={`${notesId}-notes`}
            className="g-textarea"
            rows={3}
            aria-describedby={`${notesId}-hint`}
            placeholder="What you checked and why you decided"
            value={evidence}
            onChange={(event) => setEvidence(event.target.value)}
          />
          <p id={`${notesId}-hint`} className="g-action-note">
            {workflowDecisionNotesHint(step, Object.entries(step.outcomes))}
          </p>
          {unseenMessage && (
            <div className="g-action-row">
              <p id={`${notesId}-revised`} role="status" className="g-action-note">
                {unseenMessage}
              </p>
              <button
                type="button"
                className="g-button g-button-quiet"
                onClick={() => setSeen(workflowMarkRevisionsSeen(seen, current))}
              >
                Mark as reviewed
              </button>
            </div>
          )}
          <div className="g-action-row">
            {Object.entries(step.outcomes).map(([outcome, transition]) => (
              <VerbButton
                key={outcome}
                verb={workflowOutcomeActionLabel(outcome)}
                busyVerb={`${workflowOutcomeActionLabel(outcome)}…`}
                help={effectOf(outcome)}
                tone={outcome === firstForward ? 'harvest' : 'returnTo' in transition ? 'prune' : 'plain'}
                busy={advance.isPending && advance.variables === outcome}
                disabled={
                  advance.isPending ||
                  // Notes are required only where Core requires them: a send-back's rework feedback.
                  (workflowOutcomeRequiresEvidence(step, transition) && !evidence.trim()) ||
                  blockingWaits.length > 0 ||
                  unseen.length > 0
                }
                onClick={() => advance.mutate(outcome)}
              />
            ))}
          </div>
        </>
      ) : (
        <>
          <p className="g-action-note">
            {!can('workstreams:review')
              ? 'You need review permission in this squad to decide.'
              : noActiveAssignedReviewer
                ? `No assigned reviewer of this work stream is still active. ${WORKFLOW_GATE_FALLBACK_ELIGIBILITY} Ask a work stream editor to assign an active reviewer.`
                : 'Only the reviewers assigned to this work stream can decide.'}
          </p>
          <ApprovalStatement statement={approvalStatement} />
          <ul aria-label="Outcomes" className="g-action-note">
            {Object.keys(step.outcomes).map((outcome) => (
              <li key={outcome}>
                <span className="g-byline-author">{workflowOutcomeActionLabel(outcome)}</span> · {effectOf(outcome)}
              </li>
            ))}
          </ul>
        </>
      )}
      <ErrorNote error={advance.error} />
    </section>
  )
}

/**
 * What approval allows, word for word, beside the outcomes: a person decides by reading it, on touch
 * screens too, so it is never shortened or left to a tooltip (a long one scrolls in its box).
 */
function ApprovalStatement({ statement }: { statement?: string }) {
  if (!statement) return null
  return (
    <section aria-label="What approval allows" className="g-materials">
      <h4 className="g-materials-title">What approval allows</h4>
      <ActionText>{statement}</ActionText>
    </section>
  )
}

function DeliveryApproval({
  stream,
  run,
  onOpenAgent,
  onDecided,
}: {
  stream: WorkStream
  run: WorkflowRunDetail
  onOpenAgent?: (agentId: string) => void
  onDecided?: () => void
}) {
  const api = useActionsApi()
  const queryClient = useQueryClient()
  const onDecidedRef = useStableRef(onDecided)
  const { can, identity } = usePermissions(stream.squadId)
  const [pruning, setPruning] = useState(false)
  const [feedback, setFeedback] = useState('')
  const feedbackId = useId()
  const reworkAttempt = workflowReworkAttempt(run.state)
  const people = useReviewPeople(stream.squadId, run)
  const done = async () => {
    await refreshWorkflow(queryClient, stream.id)
    onDecidedRef.current?.()
  }
  const finish = useMutation({
    mutationFn: () => api.finishWorkflow(stream.id, run.version),
    onSuccess: done,
  })
  const sendBack = useMutation({
    mutationFn: (attemptId: number) =>
      api.advanceWorkflow(
        stream.id,
        { action: 'rework', expectedVersion: run.version, attemptId, feedback },
        api.newRequestId()
      ),
    onSuccess: async () => {
      setFeedback('')
      setPruning(false)
      await done()
    },
  })
  const canDecide = identity?.type === 'user' && mayRespondToWorkStreamWaits(can)
  const pending = finish.isPending || sendBack.isPending

  return (
    <section className="g-decision" aria-label="Delivery approval">
      <p className="g-decision-tag">{canDecide ? 'Ready to harvest' : 'Awaiting approval'}</p>
      <h3 className="g-decision-title">Approve delivery</h3>
      <p className="g-action-note">
        The work is complete. Look it over, then harvest to finish the work stream, or prune to send it back with what
        needs to change.
      </p>
      <ReviewMaterials
        stream={stream}
        run={run}
        attempts={reworkAttempt ? [reworkAttempt] : []}
        authorOf={people.authorOf}
        onOpenAgent={onOpenAgent}
      />
      {!canDecide ? (
        <p className="g-action-note">You need permission to respond to this work stream to approve delivery.</p>
      ) : pruning && reworkAttempt ? (
        <>
          <label className="g-field" htmlFor={`${feedbackId}-feedback`}>
            What needs to change
          </label>
          <textarea
            id={`${feedbackId}-feedback`}
            className="g-textarea"
            rows={3}
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
          />
          <div className="g-action-row">
            <VerbButton
              verb="Prune"
              busyVerb="Pruning…"
              help="Send back with this note"
              tone="prune"
              busy={sendBack.isPending}
              disabled={pending || !feedback.trim()}
              onClick={() => sendBack.mutate(reworkAttempt.id)}
            />
            <VerbButton verb="Cancel" help="Keep it as it is" tone="quiet" onClick={() => setPruning(false)} />
          </div>
        </>
      ) : (
        <div className="g-action-row">
          <VerbButton
            verb="Harvest"
            busyVerb="Harvesting…"
            help="Approve and deliver"
            tone="harvest"
            busy={finish.isPending}
            disabled={pending}
            onClick={() => finish.mutate()}
          />
          {reworkAttempt && (
            <VerbButton
              verb="Prune"
              help="Send back with a note"
              tone="prune"
              disabled={pending}
              onClick={() => setPruning(true)}
            />
          )}
        </div>
      )}
      <ErrorNote error={finish.error ?? sendBack.error} />
    </section>
  )
}

/** What to look at: the pull requests and the handoffs that produced the work. */
function ReviewMaterials({
  stream,
  run,
  attempts,
  authorOf,
  onOpenAgent,
}: {
  stream: WorkStream
  run: WorkflowRunDetail
  attempts: WorkflowAttempt[]
  authorOf: AttemptAuthorOf
  onOpenAgent?: (agentId: string) => void
}) {
  const pullRequests = streamPullRequests(stream.metadata ?? {})
  const files = stream.files?.length ?? 0
  if (!pullRequests.length && !attempts.length && !files) return null
  return (
    <div className="g-materials">
      <h4 className="g-materials-title">What to review</h4>
      {pullRequests.map((pr) => {
        const label = `Pull request #${pr.number} · ${pr.repository}`
        return pr.url ? (
          <a key={pr.key} className="g-link" href={pr.url} target="_blank" rel="noopener noreferrer">
            {label}
          </a>
        ) : (
          <span key={pr.key}>{label}</span>
        )
      })}
      {attempts.map((attempt) => {
        const agentId = run.attemptAgents[attempt.id]
        return (
          <div key={attempt.id} className="g-material">
            <p className="g-material-head">
              <AttemptByline run={run} source={attempt} authorOf={authorOf} />
              {agentId && onOpenAgent && (
                <button
                  type="button"
                  className="g-link-button"
                  aria-label={`Open ${attempt.stepId} attempt ${attempt.id} robot chat`}
                  onClick={() => onOpenAgent(agentId)}
                >
                  Open chat
                </button>
              )}
            </p>
            {attempt.evidence && <ActionText>{attempt.evidence}</ActionText>}
            {attempt.feedback && <ActionText>{attempt.feedback}</ActionText>}
          </div>
        )
      })}
      {files > 0 && (
        <p className="g-action-note">
          {files === 1 ? '1 attached file' : `${files} attached files`} (open the work stream in Ficus to view).
        </p>
      )}
    </div>
  )
}
