import {
  effectiveCompletion,
  workflowCompletionReviewTargets,
  workflowReturnReviewTargets,
  workflowEarlierHumanDecisions,
  WORKFLOW_DECISION_BRIEF_LIMITS,
  effectiveWorkflowStep,
  isEarlierWorkflowStep,
  activeWorkflowAttempts,
  describeWorkflowDelegates,
  workflowDelegationRequester,
  workflowDelegationHasRun,
  type WorkflowAttempt,
  type WorkflowRun,
  canonicalCompletionMode,
  isMergeCompletionMode,
} from '@ficus/shared'
import { changeEventsElsewhere } from './completion-prompt'

type Transition = WorkflowRun['definition']['steps'][number]['outcomes'][string]

/**
 * Whether following `target` can bring the flow to completion-ready without another agent step
 * completing first: directly to finish, or only through human approvals or decision steps that can
 * finish. Completing such an outcome makes this attempt the last completed agent attempt, which is
 * exactly how `completionDeliveryOwner` resolves the delivery participant.
 */
function reachesCompletionWithoutAgent(state: WorkflowRun, target: Transition, seen = new Set<string>()): boolean {
  if ('returnTo' in target) return false
  const reaches = (stepId: string): boolean => {
    if (stepId === 'finish') return true
    if (seen.has(stepId)) return false
    const step = state.definition.steps.find((entry) => entry.id === stepId)
    if (!step || step.kind === 'agent') return false
    seen.add(stepId)
    return Object.values(step.outcomes).some((next) => reachesCompletionWithoutAgent(state, next, seen))
  }
  if ('next' in target) return reaches(target.next)
  return target.parallel.every(reaches) && (!target.join || reaches(target.join))
}

/** Tell the agent which outcomes make it the delivery participant, and what that obliges it to do. */
export function deliveryOwnershipInstructions(
  state: WorkflowRun,
  attempt: WorkflowAttempt,
  /** The stream's metadata, so a merge-mode stream that merges locally is described as such. */
  metadata?: unknown
): string[] {
  const step = effectiveWorkflowStep(state, attempt)
  if (step.kind !== 'agent') return []
  const outcomes = Object.entries(step.outcomes)
    .filter(([, target]) => reachesCompletionWithoutAgent(state, target))
    .map(([name]) => `'${name}'`)
  if (!outcomes.length) return []
  const completion = effectiveCompletion(state.definition.completion, metadata)
  const pullRequest = completion.mode === 'reviewed-merge' || completion.mode === 'auto-merge'
  // Name the flow's own mode and, for the merge modes, how this stream merges, as the delivery
  // instructions do; the effective mode (local-merge) is only the name of the procedure.
  const flowMode = canonicalCompletionMode(state.definition.completion.mode)
  const policy = isMergeCompletionMode(flowMode)
    ? `${flowMode}, ${completion.mode === 'local-merge' ? 'by local merge' : 'through a pull request'}`
    : flowMode
  const others = activeWorkflowAttempts(state).some((entry) => entry.id !== attempt.id)
  return [
    [
      `Delivery: if you complete with outcome ${outcomes.join(' or ')}, no later agent step runs before this flow reaches completion-ready, so you are the delivery participant for this stream (delivery policy: ${policy}).`,
      completion.mode === 'review-approval'
        ? 'Delivery is your job: follow the deliveryInstructions in the advance response (also shown by ficus workstream flow) and present the result and evidence; under review-approval a human approves and finishes delivery.'
        : `Ficus then routes the stream's delivery to you${pullRequest ? ', including the delivery pull request’s merge and close events and approvals of its current head' : ''}, and delivery is your job: follow the deliveryInstructions in the advance response (also shown by ficus workstream flow) and finish the stream yourself; do not wait for another agent to deliver it.${completion.mode === 'local-merge' && completion !== state.definition.completion ? ' For a reviewed-merge or auto-merge stream that merges locally, a person may first have to approve the exact commit: the deliveryInstructions say so, and you merge only after that approval.' : ''}`,
      pullRequest
        ? 'If other pull requests are part of this delivery, designate each one with `ficus workstream track <ws-id> --pr <owner/repo#n> --delivery` before you submit that outcome: once the flow is completion-ready, Ficus finishes the stream as soon as every designated pull request is merged, which can be immediately.'
        : '',
      changeEventsElsewhere(completion, step.id).trim(),
      others
        ? 'Another branch of this flow is still running: if its agent completes after you, that agent delivers instead.'
        : '',
    ]
      .filter(Boolean)
      .join(' '),
  ]
}

/** Explain the actual run's capabilities, including the active attempt's pinned handoffs. */
export function flowCapabilityInstructions(
  state: WorkflowRun,
  attempt: WorkflowAttempt,
  version = state.version,
  metadata?: unknown
) {
  const { definition } = state
  const step = effectiveWorkflowStep(state, attempt)
  const remaining = Math.max(0, definition.limits.maxDelegations - (state.delegationCount ?? 0))
  const lines = [
    'Outcomes:\n',
    // A delegation's return outcome stays on the requester for history but cannot run again.
    ...Object.entries(step.outcomes)
      .filter(([name]) => !workflowDelegationHasRun(state, name))
      .map(([name, target]) =>
        'next' in target
          ? `- ${name}: ${target.next === 'finish' ? 'delivery policy' : target.next}`
          : 'parallel' in target
            ? `- ${name}: ${target.parallel.join(' + ')} in parallel${target.join ? `, then join at ${target.join}` : ''}`
            : `- ${name}: revise ${target.returnTo}, then ${target.afterRework === 'return-to-requester' ? `return directly to ${step.id}` : 'follow that step’s normal arrows'}`
      ),
  ]
  lines.push(...deliveryOwnershipInstructions(state, attempt, metadata))
  if (step.kind === 'agent') {
    let humanNext = false
    for (const outcome of Object.keys(step.outcomes)) {
      for (const resume of [false, true]) {
        let targets: string[]
        try {
          targets = workflowCompletionReviewTargets(state, attempt, outcome, resume)
        } catch {
          continue
        }
        if (!targets.length) continue
        humanNext = true
        lines.push(
          `For outcome '${outcome}'${resume ? ' with resume=true' : ''}, a human decides next at ${targets.join(', ')}. The completing producing agent writes decisionBrief; no manager authors it.`
        )
        for (const gate of targets) {
          const previous = workflowEarlierHumanDecisions(state, gate)[0]
          lines.push(
            previous
              ? `Gate '${gate}' has an earlier decision (attempt ${previous.id}); changes is required.`
              : `Gate '${gate}' has no earlier decision, so this is a first review: omit changes.`
          )
        }
      }
    }
    if (humanNext)
      lines.push(
        'While that gate is open, the reviewer may chat with you from the review screen; refine your result only with action amend, and recommend Changes requested for anything bigger.'
      )
    const returnGates = definition.steps.flatMap((gate) => {
      if (gate.kind !== 'human-approval') return []
      try {
        if (!workflowReturnReviewTargets(state, attempt, gate.id).length) return []
      } catch {
        return []
      }
      return [{ id: gate.id, previousDecision: workflowEarlierHumanDecisions(state, gate.id)[0] }]
    })
    for (const { id, previousDecision } of returnGates) {
      lines.push(
        `For action=return to '${id}', a human decides next. The completing producing agent writes decisionBrief; keep feedback as the separate return explanation.`,
        previousDecision
          ? `Gate '${id}' has an earlier decision (attempt ${previousDecision.id}); changes is required.`
          : `Gate '${id}' has no earlier decision, so this is a first review: omit changes.`
      )
    }
    // Show a repeat-review example if any eligible gate has history, but an explicit return names only one gate.
    const exampleGate = returnGates.find((gate) => gate.previousDecision) ?? returnGates[0]
    if (returnGates.length > 1)
      lines.push(
        'If you change targetStepId in the example below, include changes if the new target has an earlier decision, and omit it otherwise.'
      )
    if (exampleGate)
      lines.push(
        'For an explicit human-directed return, replace every example field with what is being approved, why, and its risks:',
        '```bash',
        "ficus workstream advance STREAM_ID --stdin <<'FICUS_COMMAND'",
        JSON.stringify(
          {
            expectedVersion: version,
            attemptId: attempt.id,
            action: 'return',
            targetStepId: exampleGate.id,
            resumeAt: step.id,
            feedback: 'Review the revised staging scope before work resumes.',
            decisionBrief: {
              what: 'The revised staging design, which keeps the existing reader during the cut-over.',
              why: 'The documented fallback preserves existing reads, and the staging rehearsal passed.',
              risks: 'Temporary parallel read paths increase maintenance work.',
              ...(exampleGate.previousDecision
                ? { changes: 'State the earlier decision, why work returned or stopped, and what changed.' }
                : {}),
            },
          },
          null,
          2
        ),
        'FICUS_COMMAND',
        '```'
      )
    lines.push(
      "A decisionBrief is mandatory on agent-produced human-directed completions and explicit returns, and optional otherwise. Keep evidence or return feedback as the separate agent and audit handoff. The fields are what (one or two history-independent sentences: the change and what it does), why (the reasoning and supporting evidence only, with no verdict such as Approve), risks (tradeoffs), limits (optional: what approval does not allow beyond the gate's normal effect, or exact resource IDs when the scope is not obvious; omit it when there is nothing to add), and changes (the last decision, why work returned or an execution failed, and what changed; required after an earlier decision on the gate, and refused on a first review).",
      `Field limits in characters: ${Object.entries(WORKFLOW_DECISION_BRIEF_LIMITS)
        .map(([name, limit]) => `${name}: ${limit}`)
        .join('; ')}.`,
      'Refresh ficus workstream flow immediately before submission to inspect earlier decisions, return reasons and failed or stopped executions, including retries on this same attempt. Do not rewrite gate instructions or infer permission to bypass an outstanding hold.'
    )
  }
  lines.push('')
  if (definition.routing.mode !== 'guided' && definition.routing.returnTo === 'earlier-steps') {
    const declaredReturns = new Set(
      Object.values(step.outcomes).flatMap((target) => ('returnTo' in target ? [target.returnTo] : []))
    )
    const earlier = definition.steps.filter(
      (entry) =>
        !declaredReturns.has(entry.id) &&
        !workflowDelegationHasRun(state, entry.id) &&
        isEarlierWorkflowStep(state, entry.id, step.id)
    )
    if (earlier.length)
      lines.push(
        `Additional return targets: ${earlier.map((step) => step.id).join(', ')}. Use action=return, targetStepId, resumeAt=${step.id}, and feedback.`
      )
  }
  const requester = workflowDelegationRequester(definition, step.id)
  if (requester)
    lines.push(
      `Delegated assignment: step '${requester}' asked for this help through tracked delegation. You advise that step: do what the task asks and return your findings, diagnosis and recommendation as evidence; your result goes back to '${requester}', whose agent stays responsible for the work and for delivering it. You share its worktree, so do not edit files unless the task explicitly asks you to, and do not delegate further.`
    )
  else if (definition.routing.delegation === 'allowed' && remaining > 0) {
    const permitted = definition.routing.delegates
    lines.push(
      `Delegation: enabled, ${remaining} of ${definition.limits.maxDelegations} specialist assignments remain across the whole flow.`,
      'When to delegate: nothing else will notice for you that you are stuck, so watch for it yourself. Keep count of your attempts at the same failure; after about three failed attempts at the same problem, stop retrying and delegate a diagnosis instead. Also delegate before asking the owner a technical question a delegate could answer; product, scope and authorization questions still go to the owner. Delegation is for getting unstuck, not for splitting up ordinary work.',
      permitted
        ? `Permitted delegates: ${describeWorkflowDelegates(permitted)}. Set participant.agentTypeId to one of them and omit tier unless a tier override is listed; any other agent type or tier is rejected.`
        : 'Use a worker agent type from ficus agent-type list (exclude systemOnly or disabled types). Set agentTypeId to its agent-type ID.',
      'How to brief: the delegate is a full worker in this same worktree and sees only your task, so make it self-contained. State the failure, what you tried and the evidence, ask it to diagnose and recommend, and tell it not to edit files. A new participant starts on demand and its result returns to this step. You stay responsible for the work and for this step’s final result. Do not manually spawn an untracked helper.',
      `Prefer --content with single-quoted JSON for short commands, or --stdin with a quoted heredoc for longer JSON/YAML; no temporary file is needed. Replace STREAM_ID with this work stream ID${permitted ? '' : ', agentTypeId with the chosen worker type'}, and task with your brief:`,
      '```bash',
      "ficus workstream advance STREAM_ID --stdin <<'FICUS_COMMAND'",
      JSON.stringify(
        {
          expectedVersion: version,
          attemptId: attempt.id,
          action: 'delegate',
          participant: { agentTypeId: permitted?.[0]?.agentTypeId ?? 'general', session: 'reuse-within-stream' },
          task: 'Failure: <what fails and how>. Tried: <each attempt and its result>. Evidence: <errors, logs, paths>. Diagnose the cause and recommend a fix with evidence. Do not edit files; you share this worktree with the requesting step.',
        },
        null,
        2
      ),
      'FICUS_COMMAND',
      '```'
    )
  } else
    lines.push(
      definition.routing.delegation === 'disabled'
        ? 'Delegation: disabled.'
        : 'Delegation: budget exhausted. Ask the manager for an authorized revision; do not bypass the limit with a new agent or stream.'
    )
  lines.push(
    definition.routing.mode === 'adaptive'
      ? 'Live revision: use action=revise, operations, reason, and active=keep. Live outcome changes require flow management permission; workers may revise permitted future work. Preserve existing steps, current attempts and their outcomes, participants, and delivery policy; do not increase limits. A new step may be a decision step (kind decision: a decision model routes on typed questions, no participant; see the setup-workflows skill), which cannot be a returnTo target. Other changes require the manager.'
      : 'Other flow changes: flow-management permission is required; ask the manager.'
  )
  const limits = [
    definition.limits.maxStepAttempts === undefined ? '' : `${definition.limits.maxStepAttempts} attempts per step`,
    definition.limits.maxParallelAttempts === undefined
      ? ''
      : `${definition.limits.maxParallelAttempts} concurrent attempts (extra starts queue)`,
  ].filter(Boolean)
  if (limits.length)
    lines.push(
      `Limits: ${limits.join('; ')}.${definition.limits.maxStepAttempts === undefined ? '' : ' When a step uses its last attempt the flow pauses; a reviewer, the stream owner, or the squad manager can raise or remove the limit with ficus workstream raise-limit.'}`
    )
  return lines.join('\n')
}
