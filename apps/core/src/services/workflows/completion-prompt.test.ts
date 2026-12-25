import { describe, expect, test } from 'bun:test'
import {
  PR_MERGE_COMMAND_GUIDANCE,
  CI_NOTIFICATION_GUIDANCE,
  COMPLETION_READY_REWORK_GUIDANCE,
  deliveryBindingSelfCheck,
  deliveryInstructionsForFlow,
  deliveryInstructionsForRun,
  deliveryParticipantView,
  finishesDeliverableAutomatically,
  flowCompletionInstructions,
} from './completion-prompt'
import {
  advanceWorkflowRun,
  createBlankWorkflow,
  createWorkflowRun,
  type WorkflowDecisionBrief,
  type WorkflowRun,
} from '@ficus/shared'

const stream = (id: string, metadata?: unknown) => ({ id, metadata })
const run = (mode: 'reviewed-merge' | 'auto-merge' | 'deliverable') => {
  const definition = createBlankWorkflow()
  definition.completion.mode = mode
  const state = createWorkflowRun(definition)
  state.status = 'completion-ready'
  return state
}

describe('deliverable auto-finish', () => {
  test('finishes completion-ready deliverable work that is active or parked, never paused or ended', () => {
    const ready = run('deliverable')
    expect(finishesDeliverableAutomatically({ status: 'active' }, ready)).toBe(true)
    expect(finishesDeliverableAutomatically({ status: 'queued' }, ready)).toBe(true)
    expect(finishesDeliverableAutomatically({ status: 'queued', pause: { reason: 'hold' } }, ready)).toBe(false)
    expect(finishesDeliverableAutomatically({ status: 'active', pause: { reason: 'hold' } }, ready)).toBe(false)
    expect(finishesDeliverableAutomatically({ status: 'done' }, ready)).toBe(false)
    expect(finishesDeliverableAutomatically({ status: 'canceled' }, ready)).toBe(false)
    expect(finishesDeliverableAutomatically({ status: 'queued' }, run('reviewed-merge'))).toBe(false)
    expect(finishesDeliverableAutomatically({ status: 'queued' }, { ...ready, status: 'running' })).toBe(false)
  })
})

describe('delivery binding self-check', () => {
  test('absent binding names the exact integration/repository repair', () => {
    const check = deliveryBindingSelfCheck(stream('11111111-1111-4111-8111-111111111111'), 'reviewed-merge')
    expect(check).toContain('codeHost is not configured for this work stream')
    expect(check).toContain(
      `ficus workstream set-meta 11111111-1111-4111-8111-111111111111 codeHost '{"integration":"github","repository":"<owner/repo>"}'`
    )
  })

  test('missing change request names the exact bind command and the finish-time resolution', () => {
    const id = '22222222-2222-4222-8222-222222222222'
    const check = deliveryBindingSelfCheck(
      stream(id, { codeHost: { integration: 'github', repository: 'owner/repo' }, git: { branch: 'work/x' } }),
      'auto-merge'
    )
    expect(check).toContain('codeHost.changeRequest is absent')
    expect(check).toContain(
      `ficus workstream set-meta ${id} codeHost.changeRequest '{"number":<pr-number>,"url":"<pr-url>"}'`
    )
    expect(check).toContain("stream's branch work/x")
    expect(check).toContain('binds automatically when the code host reports it')
    expect(check).toContain('fork pull requests never match')
    expect(check).toContain('only when the delivery pull request comes from a different branch')
    expect(check).toContain("finish accepts such a pull request only when its head commit is this stream's branch head")
  })

  test('PR delivery guidance says to push the stream branch under its own name', () => {
    for (const mode of ['reviewed-merge', 'auto-merge'] as const) {
      const text = flowCompletionInstructions(mode)
      expect(text).toContain('Push this stream’s branch under its own name (git push -u origin <metadata.git.branch>')
      expect(text).toContain('never push it to a remote branch with another name')
      expect(text).toContain('head commit is this stream’s branch head (or one of its commits)')
    }
  })

  test('a branchless stream is told the manual bind is required; legacy shapes get github.pr', () => {
    const id = '44444444-4444-4444-8444-444444444444'
    const branchless = deliveryBindingSelfCheck(
      stream(id, { codeHost: { integration: 'github', repository: 'owner/repo' } }),
      'reviewed-merge'
    )
    expect(branchless).toContain('records no branch (metadata.git.branch)')
    expect(branchless).toContain('bind it manually')
    const legacy = deliveryBindingSelfCheck(
      stream(id, { github: { repo: 'owner/repo' }, git: { branch: 'work/x' } }),
      'reviewed-merge'
    )
    expect(legacy).toContain(`ficus workstream set-meta ${id} github.pr '{"number":<pr-number>,"url":"<pr-url>"}'`)
  })

  test('bound pull request is reported with its identity, and invalid metadata is named', () => {
    expect(
      deliveryBindingSelfCheck(
        stream('id-1', {
          codeHost: { integration: 'github', repository: 'owner/repo', changeRequest: { number: 7 } },
        }),
        'reviewed-merge'
      )
    ).toContain('bound to owner/repo#7')
    expect(
      deliveryBindingSelfCheck(
        stream('id-2', { codeHost: { integration: 'github', repository: 'owner/repo', changeRequest: { extra: 1 } } }),
        'reviewed-merge'
      )
    ).toContain('codeHost metadata is invalid')
  })

  test('non-PR completion modes need no binding self-check', () => {
    expect(deliveryBindingSelfCheck(stream('id-3'), 'deliverable')).toBe('')
    expect(deliveryBindingSelfCheck(stream('id-4'), 'direct-merge')).toBe('')
    expect(flowCompletionInstructions('deliverable')).not.toContain('Delivery binding self-check')
  })
})

describe('delivery instructions composition', () => {
  test('completion-ready PR flows append the self-check; other statuses stay silent', () => {
    const id = '33333333-3333-4333-8333-333333333333'
    const instructions = deliveryInstructionsForRun(
      { id, status: 'active', metadata: { codeHost: { integration: 'github', repository: 'owner/repo' } } },
      run('reviewed-merge'),
      4
    )
    expect(instructions).toContain('Delivery policy: reviewed-merge, through a pull request.')
    expect(instructions).toContain('codeHost.changeRequest is absent')
    expect(instructions).toContain(`When the condition is met: ficus workstream finish ${id} --version 4.`)
    expect(deliveryInstructionsForRun({ id, status: 'active', metadata: {} }, run('deliverable'), 4)).not.toContain(
      'Delivery binding self-check'
    )
    expect(deliveryInstructionsForRun({ id, status: 'done' }, run('reviewed-merge'), 4)).toBeUndefined()
    expect(
      deliveryInstructionsForRun({ id, status: 'active', pause: { reason: 'hold' } }, run('reviewed-merge'), 4)
    ).toBeUndefined()
  })
})

describe('the delivery participant is named at completion-ready', () => {
  const BUILDER = 'builder-agent'
  const REVIEWER = 'reviewer-agent'
  const finish = (state: WorkflowRun, outcome: string) =>
    advanceWorkflowRun(state, {
      action: 'complete',
      expectedVersion: state.version,
      attemptId: state.activeAttemptId,
      outcome,
      evidence: 'Done.',
    })
  /** A two-step build then review flow, as the builder-reviewer preset ships it, approved by the reviewer. */
  function withReview() {
    const definition = createBlankWorkflow()
    definition.completion = { mode: 'auto-merge', followChanges: true }
    const build = definition.steps[0]!
    definition.participants.reviewer = structuredClone(definition.participants.worker!)
    build.outcomes = { completed: { next: 'review' } }
    definition.steps.push({
      kind: 'agent',
      id: 'review',
      participant: 'reviewer',
      instructions: 'Review the deliverable.',
      output: 'A verdict.',
      outcomes: { approved: { next: 'finish' }, 'changes-requested': { returnTo: build.id } },
    })
    const state = finish(finish(createWorkflowRun(definition), 'completed'), 'approved')
    expect(state.status).toBe('completion-ready')
    return { state, version: state.version, attemptAgents: { '1': BUILDER, '2': REVIEWER } }
  }
  const stream = { id: 'ws', status: 'active' }

  test('the reviewer of a two-step flow is told it is the delivery participant', () => {
    const run = withReview()
    const mine = deliveryInstructionsForFlow(stream, run, undefined, REVIEWER)!
    expect(mine).toContain('Delivery participant: you (step review, attempt 2, participant reviewer).')
    expect(mine).toContain('delivery is your job: follow these delivery instructions and finish the stream yourself')
    expect(mine).not.toContain('no agent role intrinsically owns')
    expect(deliveryParticipantView(run, REVIEWER)).toEqual({
      agentId: REVIEWER,
      attemptId: 2,
      stepId: 'review',
      participantId: 'reviewer',
      you: true,
    })
    // Anyone else (the builder, a human) is told who delivers instead.
    const theirs = deliveryInstructionsForFlow(stream, run, undefined, BUILDER)!
    expect(theirs).toContain(`Delivery participant: agent ${REVIEWER} (step review, attempt 2, participant reviewer).`)
    expect(theirs).not.toContain('Delivery participant: you')
    expect(deliveryParticipantView(run)).toMatchObject({ agentId: REVIEWER, you: false })
  })

  test('a Solo flow names its only agent', () => {
    const state = finish(createWorkflowRun(createBlankWorkflow()), 'completed')
    const run = { state, version: state.version, attemptAgents: { '1': BUILDER } }
    expect(deliveryInstructionsForFlow(stream, run, undefined, BUILDER)).toContain(
      'Delivery participant: you (step execute, attempt 1, participant worker).'
    )
  })

  test('nothing is named before completion-ready or without a bound agent', () => {
    const running = createWorkflowRun(createBlankWorkflow())
    expect(deliveryParticipantView({ state: running, attemptAgents: { '1': BUILDER } }, BUILDER)).toBeUndefined()
    const state = finish(running, 'completed')
    expect(deliveryParticipantView({ state, attemptAgents: {} })).toBeUndefined()
    expect(deliveryInstructionsForFlow(stream, { state, version: state.version, attemptAgents: {} })).not.toContain(
      'Delivery participant:'
    )
  })

  test('the opening no longer suggests delivery belongs to someone else', () => {
    for (const mode of ['deliverable', 'review-approval', 'reviewed-merge', 'auto-merge', 'direct-merge'] as const) {
      const text = flowCompletionInstructions(mode)
      expect(text).toContain('The flow, not an agent role, assigns delivery')
      expect(text).toContain('If that is you, delivery is your job whatever your role.')
    }
  })
})

describe('auto-merge enabling versus delivery', () => {
  test('generated enabling instructions stay unavailable until all declared internal gates complete', () => {
    const definition = createBlankWorkflow()
    definition.completion.mode = 'auto-merge'
    definition.participants.reviewer = { agentTypeId: 'reviewer', session: 'fresh-per-attempt' }
    definition.steps[0]!.outcomes.completed = { next: 'review' }
    definition.steps.push(
      {
        id: 'review',
        kind: 'agent',
        participant: 'reviewer',
        instructions: 'Independently review the change.',
        output: 'Review evidence.',
        outcomes: { approved: { next: 'human' } },
      },
      {
        id: 'human',
        kind: 'human-approval',
        approver: 'assigned-reviewers',
        instructions: 'Approve the reviewed change.',
        output: 'Human approval.',
        outcomes: { approved: { next: 'finish' } },
      }
    )
    const activeStream = { id: 'internal-gates', status: 'active' }
    let state = createWorkflowRun(definition)
    const complete = (current: WorkflowRun, outcome: string, decisionBrief?: WorkflowDecisionBrief) =>
      advanceWorkflowRun(current, {
        action: 'complete',
        expectedVersion: current.version,
        attemptId: current.activeAttemptId,
        outcome,
        evidence: 'Verified internal step.',
        decisionBrief,
      })
    expect(deliveryInstructionsForRun(activeStream, state, state.version)).toBeUndefined()
    state = complete(state, 'completed')
    expect(state.attempts.at(-1)!.stepId).toBe('review')
    expect(deliveryInstructionsForRun(activeStream, state, state.version)).toBeUndefined()
    expect(() => complete(state, 'approved')).toThrow('decisionBrief')
    state = complete(state, 'approved', {
      what: 'The independently reviewed synthetic change.',
      why: 'Independent review verified the change.',
      limits:
        'Approval allows this synthetic workflow to reach its configured delivery policy, not bypass checks or protections.',
      risks: 'CI or external review may still prevent merging.',
    })
    expect(state.attempts.at(-1)!.stepId).toBe('human')
    expect(deliveryInstructionsForRun(activeStream, state, state.version)).toBeUndefined()
    // The pure runtime routes gates; the server separately authorizes the human actor.
    state = complete(state, 'approved')
    expect(deliveryInstructionsForRun(activeStream, state, state.version)).toContain('enable native auto-merge now')
  })

  test('Solo reaches delivery through its own evidence without inserting an independent review', () => {
    const definition = createBlankWorkflow()
    definition.completion.mode = 'auto-merge'
    const initial = createWorkflowRun(definition)
    const ready = advanceWorkflowRun(initial, {
      action: 'complete',
      expectedVersion: initial.version,
      attemptId: initial.activeAttemptId,
      outcome: 'completed',
      evidence: 'Implementation, validation, and self-review verified.',
    })
    expect(ready.attempts).toHaveLength(1)
    expect(deliveryInstructionsForRun({ id: 'solo', status: 'active' }, ready, ready.version)).toContain(
      'Do not add an independent reviewer to a Solo flow or skip a declared gate'
    )
  })

  test('internal workflow prerequisites precede enabling, not external GitHub gates', () => {
    const instructions = flowCompletionInstructions('auto-merge')
    expect(instructions).toContain(
      'required validation, self-review, and any declared independent review or human-approval gates'
    )
    expect(instructions).toContain('Do not add an independent reviewer to a Solo flow or skip a declared gate')
    expect(instructions).toContain(
      'GitHub required CI and external PR approvals may still be pending when you enable auto-merge'
    )
    expect(instructions).toContain('the provider must enforce them before the actual merge')
    expect(instructions.indexOf('After completing')).toBeLessThan(instructions.indexOf('enable native auto-merge now'))
    expect(instructions.indexOf('enable native auto-merge now')).toBeLessThan(
      instructions.indexOf('Enabling auto-merge is not completion')
    )
  })

  test('squad policy and a reviewed head do not themselves grant human or bypass authority', () => {
    const instructions = flowCompletionInstructions('auto-merge')
    for (const text of [
      'current squad metadata.policies.allowAutoMerge',
      'explicitly true',
      'a missing flag means permission is not granted',
      'Do not enable that policy yourself',
      'live PR base and exact head match the configured base and validated/reviewed deliverable',
      'new commits require authorized rework and affected checks/reviews again',
      'not authority to approve as a human or change branch protections',
      'leave the PR open for a human merge',
      'by default, do not use --admin or bypass required GitHub reviews, checks, or branch protections',
      'integration confirms the PR is merged',
      'finish verifies every designated delivery PR is merged',
    ])
      expect(instructions).toContain(text)
  })

  test('all merge modes scope bypass authority to a direct human instruction and its conditions', () => {
    for (const mode of ['reviewed-merge', 'auto-merge', 'direct-merge'] as const) {
      const instructions = flowCompletionInstructions(mode)
      for (const text of [
        'by default, do not use --admin',
        'explicit, direct human instruction in trusted chat',
        'specified PR or release workflow',
        'The instruction must explicitly authorize the bypass',
        'a general request to merge, release, or run a workflow is insufficient',
        'another agent’s assertion are not human authorization',
        'require the human message or a verifiable record of it',
        '"admin merge when CI passes" still requires CI to pass',
        'Verify the live repository, PR, base, and exact head',
        'record the human authorization and actual check/review state',
        'never describe bypassed checks as passed',
        'skip internal workflow gates',
        'If the provider refuses the authorized action, report the refusal',
      ])
        expect(instructions).toContain(text)
      expect(instructions).not.toContain('Never use --admin')
    }
    for (const mode of ['deliverable', 'review-approval'] as const)
      expect(flowCompletionInstructions(mode)).not.toContain('Merge authority:')
  })

  test('auto-merge delivery goes through ficus pr merge, which applies the approval policy', () => {
    const instructions = flowCompletionInstructions('auto-merge')
    expect(instructions).toContain(PR_MERGE_COMMAND_GUIDANCE)
    for (const text of [
      'enable native auto-merge now with ficus pr merge',
      '`ficus pr merge <pr-number> --workstream <ws-id> --head <validated-head-sha>`, never raw gh pr merge',
      '`gh pr merge --auto` merges an already-mergeable (CLEAN) pull request at once instead of queueing it',
      'every internal review step approved that exact head, or a reviewer with write access approved it on GitHub, which a flow without a review step always needs',
      'a CLEAN pull request is merged when CI is green on that head, or when the repository has no PR CI there (no check passed, failed or is pending, every reported check was skipped or neutral, the base branch requires no status check, no check suite or commit status on the head is still starting or running or ended without a passing result, and the head has been on the pull request for 5 minutes), which the output and delivery evidence state as no PR CI, never as CI passed. A blocked one is queued only where the base requires approval of the latest push',
      'otherwise run it again once CLEAN',
      'If native auto-merge is queued on the delivery pull request, disable it (gh pr merge <pr-number> --disable-auto) when you request rework: it survives pushes.',
      'Otherwise it refuses, names what is missing, and changes nothing',
      'read every review and comment body and route any unresolved request to tracked rework',
      'Never work around a refusal with gh, --admin',
      'Record its result (head, basis, check state, or that the repository has no PR CI) in delivery evidence',
    ])
      expect(instructions).toContain(text)
    // The old guidance let the agent run the CLEAN merge itself with gh.
    expect(instructions).not.toContain('Already-mergeable refusal')
    expect(instructions).not.toContain('--match-head-commit')
    // Every other refusal keeps the human fallback, stated after the command.
    const other = 'If the provider refuses auto-merge for any other reason, leave the PR open for a human merge'
    expect(instructions).toContain(other)
    expect(instructions.indexOf('ficus pr merge <pr-number>')).toBeLessThan(instructions.indexOf(other))
  })

  test('the ficus pr merge procedure belongs to auto-merge only', () => {
    for (const mode of ['reviewed-merge', 'direct-merge', 'review-approval', 'deliverable', 'pr-review'] as const)
      expect(flowCompletionInstructions(mode)).not.toContain('ficus pr merge')
  })

  test('provider state, not a historical autoMergeRequest, proves delivery', () => {
    const instructions = flowCompletionInstructions('auto-merge')
    expect(instructions).toContain('autoMergeRequest can be null after an immediate merge')
    expect(instructions).toContain('inspect the live merged state rather than treating null as a failed enable')
  })

  test('explicit other modes retain their distinct authority and delivery conditions', () => {
    expect(flowCompletionInstructions('reviewed-merge')).toContain(
      'By default, leave merging to the human; do not merge it yourself unless'
    )
    expect(flowCompletionInstructions('direct-merge')).toContain('metadata.policies.allowDirectMerge')
    expect(flowCompletionInstructions('direct-merge')).toContain('commit is included in the remote base branch')
    expect(flowCompletionInstructions('review-approval')).toContain('A human must invoke flow finish')
    expect(flowCompletionInstructions('deliverable')).toContain('No PR, repository mutation, or additional reviewer')
    for (const mode of ['reviewed-merge', 'direct-merge', 'review-approval', 'deliverable'] as const)
      expect(flowCompletionInstructions(mode)).not.toContain('enable native auto-merge now')
  })
})

describe('completion-ready rework and CI reading arrive with the delivery instructions', () => {
  // The always-loaded squad rules keep only the invariant (never edit a completed attempt; use the
  // tracked rework action). The procedure and the CI-reading rule live here, where they are used.
  test('every mode that can change its deliverable explains tracked rework once', () => {
    for (const mode of ['deliverable', 'review-approval', 'reviewed-merge', 'auto-merge', 'direct-merge'] as const) {
      const text = flowCompletionInstructions(mode)
      expect(text.split(COMPLETION_READY_REWORK_GUIDANCE)).toHaveLength(2)
    }
    expect(COMPLETION_READY_REWORK_GUIDANCE).toContain('action rework, the current expectedVersion')
    expect(COMPLETION_READY_REWORK_GUIDANCE).toContain('the last agent attempt by default')
    expect(COMPLETION_READY_REWORK_GUIDANCE).toContain('Never edit against the completed attempt')
    expect(COMPLETION_READY_REWORK_GUIDANCE).toContain('final delivery approval is requested again')
  })

  test('a pr-review stream, which changes nothing itself, is not told to rework', () => {
    expect(flowCompletionInstructions('pr-review')).not.toContain('Rework at completion-ready')
  })

  test('only pull request modes explain how to read CI notifications', () => {
    for (const mode of ['reviewed-merge', 'auto-merge'] as const)
      expect(flowCompletionInstructions(mode).split(CI_NOTIFICATION_GUIDANCE)).toHaveLength(2)
    for (const mode of ['deliverable', 'review-approval', 'direct-merge', 'pr-review'] as const)
      expect(flowCompletionInstructions(mode)).not.toContain('one CI notice per commit')
    expect(CI_NOTIFICATION_GUIDANCE).toContain('A notice covers only the commit it names')
    expect(CI_NOTIFICATION_GUIDANCE).toContain('when Ficus cannot confirm that CI is complete')
  })

  test('the agent reading completion-ready instructions receives the rework procedure', () => {
    const state = run('auto-merge')
    const text = deliveryInstructionsForRun({ id: '55555555-5555-4555-8555-555555555555', status: 'active' }, state, 3)!
    expect(text).toContain(COMPLETION_READY_REWORK_GUIDANCE)
    expect(text).toContain(CI_NOTIFICATION_GUIDANCE)
  })
})

test('PR review policy keeps the reviewer available without granting merge authority', () => {
  const text = flowCompletionInstructions('pr-review')
  expect(text).toContain('dedicated reviewer')
  expect(text).toContain('wait for integration events')
  expect(text).toContain('merged or closed')
  expect(text).not.toContain('enable native auto-merge now')
})

describe('local merge delivery', () => {
  const id = '44444444-4444-4444-8444-444444444444'
  const merge = { method: 'local', reason: 'no-github-connection', resolvedAt: '2026-12-02T00:00:00.000Z' }

  test('explains the merge procedure, its safety rules, its authority and rework, without pull requests', () => {
    const text = flowCompletionInstructions('local-merge', 'reviewed-merge')
    expect(text).toContain('Delivery policy: reviewed-merge, by local merge.')
    expect(text).toContain('a local merge never pushes')
    expect(text).toContain('never discard, overwrite, or desynchronize uncommitted work')
    expect(text).toContain('fetch . M:refs/heads/<base>')
    expect(text).toContain('Never use `git update-ref` or `git branch -f` on the base')
    expect(text).toContain('diff --name-only --diff-filter=A HEAD...H')
    expect(text).toContain('ls-files --others --ignored --exclude-standard')
    expect(text).toContain('"checked out at" refusal means a working tree is using the base')
    expect(text).not.toContain('--no-overwrite-ignore')
    expect(text).toContain('git.mergeCommit M')
    expect(text).toContain('upstream commits into the local base branch')
    expect(text).toContain('status --porcelain')
    expect(text).toContain('git merge --abort')
    expect(text.split(COMPLETION_READY_REWORK_GUIDANCE)).toHaveLength(2)
    expect(text).not.toContain('one CI notice per commit')
    expect(text).not.toContain('Open the delivery PR')
    expect(text).not.toContain('Merge authority: by default, do not use --admin')
  })

  test('a reviewed-merge stream that merges locally is told so, with local instructions only', () => {
    const metadata = { completion: { mode: 'reviewed-merge', merge }, git: { branch: 'work/x' } }
    const instructions = deliveryInstructionsForRun({ id, status: 'active', metadata }, run('reviewed-merge'), 2)!
    expect(instructions).toContain(
      'This flow delivers with reviewed-merge. Because this squad has no GitHub account connected, this stream merges locally instead of through a pull request'
    )
    expect(instructions).toContain('Delivery policy: reviewed-merge, by local merge.')
    expect(instructions).not.toContain('Delivery binding self-check')
    expect(instructions).not.toContain('create or reuse its PR')
  })

  test('a pending merge review tells the delivery participant to commit and wait, never to merge yet', () => {
    const metadata = { completion: { mode: 'reviewed-merge', merge }, git: { branch: 'work/x' } }
    const pending = deliveryInstructionsForRun(
      { id, status: 'active', metadata },
      run('reviewed-merge'),
      2,
      undefined,
      {
        mergeReview: { required: true },
      }
    )!
    expect(pending).toContain('Merge review pending: a person must approve')
    expect(pending).toContain('attach no diff')
    expect(pending.indexOf('Merge review pending')).toBeLessThan(pending.indexOf('Procedure: (1)'))
    const approved = deliveryInstructionsForRun(
      { id, status: 'active', metadata },
      run('reviewed-merge'),
      2,
      undefined,
      {
        mergeReview: { required: true, approvedHeadCommit: 'a'.repeat(40), approvedByName: 'Noah' },
      }
    )!
    expect(approved).toContain(
      `Merge review: approved for commit ${'a'.repeat(40)} by Noah. Merge exactly that commit.`
    )
    expect(approved).not.toContain('Merge review pending')
    // Neither text appears when no review is needed.
    const none = deliveryInstructionsForRun({ id, status: 'active', metadata }, run('reviewed-merge'), 2, undefined, {
      mergeReview: { required: false },
    })!
    expect(none).not.toContain('Merge review')
  })

  test('streams without a fallback get byte-for-byte the same pull request instructions', () => {
    const metadata = {
      codeHost: { integration: 'github', repository: 'owner/repo' },
      completion: { mode: 'reviewed-merge' },
    }
    const withoutCompletion = { codeHost: metadata.codeHost }
    expect(deliveryInstructionsForRun({ id, status: 'active', metadata }, run('reviewed-merge'), 2)).toBe(
      deliveryInstructionsForRun({ id, status: 'active', metadata: withoutCompletion }, run('reviewed-merge'), 2)
    )
    expect(deliveryInstructionsForRun({ id, status: 'active', metadata }, run('reviewed-merge'), 2)).toContain(
      'Delivery policy: reviewed-merge'
    )
  })
})

test('no delivery instruction text names a former delivery mode', () => {
  for (const mode of [
    'deliverable',
    'pr-review',
    'reviewed-merge',
    'auto-merge',
    'direct-merge',
    'local-merge',
    'review-approval',
  ] as const) {
    const text = flowCompletionInstructions(mode, mode === 'local-merge' ? 'auto-merge' : mode)
    expect(text).not.toMatch(/\bpr-(auto-)?merge\b/)
  }
})
