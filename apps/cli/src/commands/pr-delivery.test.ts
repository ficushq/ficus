import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Command } from 'commander'
import { workflowPresetSchema, type WorkflowRun } from '@ficus/shared'
import { output, outputError } from '../output'
import { GitHubError, type GitHubRequest, registerPrCommands } from './pr'
import {
  checksGreen,
  decideMerge,
  NO_PR_CI_SETTLE_MS,
  readCiStart,
  exactHeadApprovers,
  hasWriteAccess,
  internalReviewCovers,
  readPullRequest,
  reviewStepIds,
  type CiStart,
  type LivePullRequest,
  type MergeFacts,
} from './pr-delivery'

type AnyMock = ReturnType<typeof mock>
const REPO = 'acme/app'
const HEAD = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const BRANCH = 'work/stream'
/** When the head was pushed, and a moment long enough after it for CI to have registered. */
const PUSHED = '2026-12-15T12:00:00.000Z'
const SETTLED = Date.parse(PUSHED) + NO_PR_CI_SETTLE_MS + 60_000
/** When the fixture reviewer approved: after the head was pushed, so it saw that head. */
const APPROVED_AT = '2026-12-15T12:30:00Z'
/** A time before the head was pushed: an approval then never saw the head. */
const BEFORE_PUSH = '2026-12-15T11:50:00Z'

const green = [
  { name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { name: 'Proof', status: 'COMPLETED', conclusion: 'SKIPPED' },
]

function pullRequest(overrides: Partial<LivePullRequest> = {}): LivePullRequest {
  return {
    id: 'PR_node',
    number: 42,
    url: `https://github.com/${REPO}/pull/42`,
    state: 'OPEN',
    isDraft: false,
    author: 'ficusagent',
    baseRefName: 'main',
    headRefName: BRANCH,
    headRefOid: HEAD,
    isCrossRepository: false,
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'REVIEW_REQUIRED',
    reviews: [],
    checksState: 'SUCCESS',
    checks: green,
    ...overrides,
  }
}

type Attempt = WorkflowRun['attempts'][number]
type Step = { id: string; participant: string; outcomes: Record<string, unknown> }
const SOLO: Step[] = [{ id: 'execute', participant: 'worker', outcomes: { completed: { next: 'finish' } } }]
const REVIEWED: Step[] = [
  { id: 'implement', participant: 'engineer', outcomes: { completed: { next: 'review' } } },
  {
    id: 'review',
    participant: 'reviewer',
    outcomes: { approved: { next: 'finish' }, 'changes-requested': { returnTo: 'implement' } },
  },
]

/** A completion-ready run; each attempt is run by agent-<stepId> unless `agent` says otherwise. */
function runOf(
  steps: Step[],
  attempts: Array<Partial<Attempt> & { agent?: string }>,
  mode = 'auto-merge'
): MergeFacts['flow'] {
  // Each attempt takes its step's forward outcome (approved for a review) or, when returned, its return.
  const outcomeOf = (stepId: string | undefined, returned: boolean) =>
    Object.entries(steps.find((step) => step.id === stepId)?.outcomes ?? {}).find(
      ([, transition]) => returned === 'returnTo' in (transition as object)
    )?.[0]
  const list = attempts.map(({ agent: _agent, ...attempt }, index) => {
    const status = attempt.status ?? 'completed'
    const outcome = attempt.outcome ?? outcomeOf(attempt.stepId, status === 'returned')
    return { id: index + 1, status, ...(outcome ? { outcome } : {}), ...attempt } as Attempt
  })
  return {
    status: 'completion-ready',
    definition: {
      steps: steps.map((step) => ({ kind: 'agent', ...step })),
      completion: { mode },
    } as unknown as WorkflowRun['definition'],
    attempts: list,
    attemptAgents: Object.fromEntries(
      attempts.map((attempt, index) => [String(index + 1), attempt.agent ?? `agent-${attempt.stepId}`])
    ),
  }
}

const solo = (attempts: Array<Partial<Attempt> & { agent?: string }> = [{ stepId: 'execute' }]) => runOf(SOLO, attempts)
/** Implementation submitted at `head`, then reviewed at `head`; both heads unset when undefined. */
const reviewedAt = (head?: string) =>
  runOf(REVIEWED, [
    { stepId: 'implement', ...(head ? { headCommit: head } : {}) },
    { stepId: 'review', ...(head ? { headCommit: head } : {}) },
  ])

function facts(overrides: Partial<MergeFacts> = {}): MergeFacts {
  return {
    pr: pullRequest(),
    expectedHead: HEAD,
    flow: reviewedAt(HEAD),
    stream: { baseBranch: 'main', branch: BRANCH, changeRequestNumber: 42 },
    allowAutoMerge: true,
    writeAccess: { noahsaso: true },
    callerLogin: 'ficusagent',
    freshApprovalRequired: false,
    headPushedAt: PUSHED,
    ...overrides,
  }
}

const noah = (commit: string, state = 'APPROVED', submittedAt = APPROVED_AT) => ({
  author: 'noahsaso',
  isBot: false,
  state,
  commit,
  submittedAt,
})
const blocked = (overrides: Partial<LivePullRequest> = {}) =>
  pullRequest({ mergeStateStatus: 'BLOCKED', checksState: 'PENDING', ...overrides })
const reasons = (decision: ReturnType<typeof decideMerge>) => decision.reasons.join(' ')
const UNNAMED = '(a ruleset rule that requires status checks without naming any)'

async function preset(name: string): Promise<WorkflowRun['definition']> {
  const file = Bun.file(new URL(`../../../../config/workflows/${name}.yaml`, import.meta.url))
  return workflowPresetSchema.parse(Bun.YAML.parse(await file.text())).definition as WorkflowRun['definition']
}

describe('which steps are internal reviews', () => {
  test("the bundled presets: only the step that checks another participant's work", async () => {
    expect(reviewStepIds(await preset('solo-coding'))).toEqual([])
    expect(reviewStepIds(await preset('solo'))).toEqual([])
    expect(reviewStepIds(await preset('reviewed-coding'))).toEqual(['review'])
    expect(reviewStepIds(await preset('builder-reviewer'))).toEqual(['review'])
    // implement declares redesign-needed (returnTo design), but review sends work back to it.
    expect(reviewStepIds(await preset('engineering'))).toEqual(['review'])
  })

  test('a delegation does not turn a Solo step into a review of its own work', () => {
    // What the delegate action leaves in the run's definition (workflow-runtime.ts).
    const steps: Step[] = [
      {
        id: 'implement',
        participant: 'engineer',
        outcomes: {
          completed: { next: 'finish' },
          'delegation-1': { returnTo: 'delegation-1', afterRework: 'return-to-requester' },
        },
      },
      { id: 'delegation-1', participant: 'delegation-1', outcomes: { completed: { next: 'implement' } } },
    ]
    const run = runOf(steps, [
      { stepId: 'implement', status: 'returned' },
      { stepId: 'delegation-1' },
      { stepId: 'implement', headCommit: HEAD, agent: 'agent-implement' },
    ])
    expect(reviewStepIds(run.definition)).toEqual([])
    const decision = decideMerge(facts({ flow: run, pr: pullRequest({ reviews: [noah(OLD)] }) }))
    expect(decision.action).toBe('refuse')
    expect(reasons(decision)).toContain('this flow has no internal review step')
  })

  test('a review run by the agent that authored the work does not count', () => {
    const run = runOf(REVIEWED, [
      { stepId: 'implement', agent: 'same' },
      { stepId: 'review', headCommit: HEAD, agent: 'same' },
    ])
    expect(internalReviewCovers(run, HEAD)).toBe(false)
    const decision = decideMerge(facts({ flow: run }))
    expect(decision.action).toBe('refuse')
    expect(reasons(decision)).toContain('was run by the agent whose work it reviews')
    // Without a record of who ran it, it cannot count either.
    expect(internalReviewCovers({ ...reviewedAt(HEAD), attemptAgents: {} }, HEAD)).toBe(false)
  })

  test('a worker step that only declares a return never approves its own head', () => {
    // design (architect), then implement (engineer) with redesign-needed back to design; no review.
    const steps: Step[] = [
      { id: 'design', participant: 'architect', outcomes: { completed: { next: 'implement' } } },
      {
        id: 'implement',
        participant: 'engineer',
        outcomes: { completed: { next: 'finish' }, 'redesign-needed': { returnTo: 'design' } },
      },
    ]
    const run = runOf(steps, [
      { stepId: 'design', headCommit: OLD },
      { stepId: 'implement', headCommit: HEAD },
    ])
    expect(internalReviewCovers(run, HEAD)).toBe(false)
    const clean = decideMerge(facts({ flow: run }))
    expect(clean.action).toBe('refuse')
    expect(reasons(clean)).toContain(
      'the latest decision of the internal review (step implement, attempt 2) was completed, not an approval'
    )
    expect(decideMerge(facts({ flow: run, pr: blocked() })).action).toBe('refuse')
    // Only an approval of the exact head on GitHub can release it.
    expect(decideMerge(facts({ flow: run, pr: pullRequest({ reviews: [noah(HEAD)] }) })).action).toBe('merge')
  })

  test("a redesign bounce in a flow with no reviewer does not approve the engineer's own head", () => {
    const steps: Step[] = [
      { id: 'design', participant: 'architect', outcomes: { completed: { next: 'implement' } } },
      {
        id: 'implement',
        participant: 'engineer',
        outcomes: { approved: { next: 'finish' }, 'redesign-needed': { returnTo: 'design' } },
      },
    ]
    // The engineer pushes H and bounces; the architect completes without committing, so Core records H.
    const run = runOf(steps, [
      { stepId: 'design', headCommit: OLD },
      { stepId: 'implement', status: 'returned', headCommit: HEAD },
      { stepId: 'design', headCommit: HEAD },
      { stepId: 'implement', headCommit: HEAD },
    ])
    expect(internalReviewCovers(run, HEAD)).toBe(false)
    const decision = decideMerge(facts({ flow: run }))
    expect(decision.action).toBe('refuse')
    expect(reasons(decision)).toContain('had itself submitted this head earlier, so it reviewed its own work')
    expect(decideMerge(facts({ flow: run, pr: blocked() })).action).toBe('refuse')
  })

  test('only an approving outcome approves: an escalation that moves forward does not', () => {
    const steps: Step[] = [
      REVIEWED[0]!,
      {
        id: 'review',
        participant: 'reviewer',
        outcomes: {
          approved: { next: 'finish' },
          escalate: { next: 'finish' },
          'changes-requested': { returnTo: 'implement' },
        },
      },
    ]
    const run = (outcome: string) =>
      runOf(steps, [
        { stepId: 'implement', headCommit: HEAD },
        { stepId: 'review', headCommit: HEAD, outcome },
      ])
    expect(internalReviewCovers(run('escalate'), HEAD)).toBe(false)
    expect(reasons(decideMerge(facts({ flow: run('escalate') })))).toContain('was escalate, not an approval')
    expect(internalReviewCovers(run('approved'), HEAD)).toBe(true)
  })

  test('a review covers a head only when the work it reviewed was submitted at that head', () => {
    // The reviewer pushed its own fix after the implementation and approved that.
    const ownFix = runOf(REVIEWED, [
      { stepId: 'implement', headCommit: OLD },
      { stepId: 'review', headCommit: HEAD },
    ])
    expect(internalReviewCovers(ownFix, HEAD)).toBe(false)
    expect(reasons(decideMerge(facts({ flow: ownFix })))).toContain(
      `the work it reviewed (step implement, attempt 1) was submitted at ${OLD.slice(0, 12)}`
    )
    const unrecorded = runOf(REVIEWED, [{ stepId: 'implement' }, { stepId: 'review', headCommit: HEAD }])
    expect(internalReviewCovers(unrecorded, HEAD)).toBe(false)
    expect(reasons(decideMerge(facts({ flow: unrecorded })))).toContain('no recorded head')
    // A rework round: the latest implementation before the approving review is the one that counts.
    const reworked = runOf(REVIEWED, [
      { stepId: 'implement', headCommit: OLD },
      { stepId: 'review', status: 'returned', headCommit: OLD },
      { stepId: 'implement', headCommit: HEAD },
      { stepId: 'review', headCommit: HEAD },
    ])
    expect(internalReviewCovers(reworked, HEAD)).toBe(true)
  })

  test('every refusal while auto-merge is queued says to disable it', () => {
    const queued = { autoMerge: { mergeMethod: 'MERGE' } }
    for (const overrides of [
      { flow: { ...reviewedAt(HEAD), status: 'running' as const }, pr: blocked(queued) },
      { allowAutoMerge: false, pr: blocked(queued) },
      { pr: blocked({ ...queued, isDraft: true }) },
    ]) {
      const decision = decideMerge(facts(overrides))
      expect(decision.action).toBe('refuse')
      expect(reasons(decision).match(/--disable-auto/g)).toHaveLength(1)
    }
  })

  test('with parallel review steps, every step must approve this head', () => {
    const steps: Step[] = [
      { id: 'implement', participant: 'engineer', outcomes: { completed: { parallel: ['security', 'code'] } } },
      ...['security', 'code'].map((id) => ({
        id,
        participant: id,
        outcomes: { approved: { next: 'finish' }, 'changes-requested': { returnTo: 'implement' } },
      })),
    ]
    const run = (security: string) =>
      runOf(steps, [
        { stepId: 'implement', headCommit: HEAD },
        { stepId: 'security', headCommit: security },
        { stepId: 'code', headCommit: HEAD },
      ])
    expect(internalReviewCovers(run(OLD), HEAD)).toBe(false)
    const refused = decideMerge(facts({ flow: run(OLD) }))
    expect(refused.action).toBe('refuse')
    expect(reasons(refused)).toContain(
      `the internal review (step security, attempt 2) approved ${OLD.slice(0, 12)}, not this head`
    )
    expect(internalReviewCovers(run(HEAD), HEAD)).toBe(true)
    expect(decideMerge(facts({ flow: run(HEAD) })).action).toBe('merge')
  })

  test('the latest internal review decides: a later change request outweighs an earlier approval', () => {
    const run = runOf(REVIEWED, [
      { stepId: 'implement' },
      { stepId: 'review', headCommit: HEAD },
      { stepId: 'review', status: 'returned', headCommit: HEAD },
    ])
    const decision = decideMerge(facts({ flow: run }))
    expect(decision.action).toBe('refuse')
    expect(reasons(decision)).toContain(
      'the latest decision of the internal review (step review, attempt 3) requested changes'
    )
  })
})

describe('CLEAN pull requests', () => {
  test('Solo CLEAN without an approval on the exact head is refused, as on PR 1291', () => {
    const decision = decideMerge(
      facts({
        pr: pullRequest({ reviews: [noah(OLD)], reviewDecision: 'APPROVED' }),
        flow: solo([{ stepId: 'execute', headCommit: HEAD }]),
      })
    )
    expect(decision.action).toBe('refuse')
    const text = reasons(decision)
    expect(text).toContain('already CLEAN, so GitHub would merge it at once')
    expect(text).toContain('this flow has no internal review step')
    expect(text).toContain(`noahsaso on ${OLD.slice(0, 12)}`)
    expect(text).toContain('Ask the required reviewer to approve this exact head')
    expect(text).toContain('The pull request was left untouched.')
  })

  test('Solo CLEAN with a write-access approval on the exact head merges', () => {
    const decision = decideMerge(facts({ pr: pullRequest({ reviews: [noah(HEAD)] }), flow: solo() }))
    expect(decision).toMatchObject({ action: 'merge', basis: 'approved on GitHub by noahsaso on the exact head' })
  })

  test('an exact-head approval without write access, by a bot, by the author or by the caller does not count', () => {
    for (const [pr, extra] of [
      [pullRequest({ reviews: [noah(HEAD)] }), { writeAccess: {} }],
      [pullRequest({ reviews: [{ author: 'helper[bot]', isBot: true, state: 'APPROVED', commit: HEAD }] }), {}],
      [pullRequest({ author: 'noahsaso', reviews: [noah(HEAD)] }), {}],
      [pullRequest({ reviews: [noah(HEAD)] }), { callerLogin: 'noahsaso' }],
    ] as const)
      expect(decideMerge(facts({ pr, flow: solo(), ...extra })).action).toBe('refuse')
    expect(exactHeadApprovers(pullRequest({ reviews: [noah(HEAD)] }), HEAD, PUSHED, 'noahsaso')).toEqual([])
  })

  test('CLEAN merges when every internal review step approved this exact head, even with an older human approval', () => {
    const decision = decideMerge(facts({ pr: pullRequest({ reviews: [noah(OLD)] }) }))
    expect(decision).toMatchObject({
      action: 'merge',
      basis: 'every internal review step (review attempt 2) approved the exact head',
    })
  })

  test('CLEAN is refused when the internal review approved another head or recorded none', () => {
    const other = decideMerge(facts({ flow: reviewedAt(OLD), pr: pullRequest({ reviews: [noah(OLD)] }) }))
    expect(other.action).toBe('refuse')
    expect(reasons(other)).toContain(`approved ${OLD.slice(0, 12)}, not this head`)
    expect(reasons(other)).toContain('Request tracked rework so the review step reviews this head')
    const unknown = decideMerge(facts({ flow: reviewedAt(undefined) }))
    expect(unknown.action).toBe('refuse')
    expect(reasons(unknown)).toContain('Ficus recorded no head for the internal review')
  })

  test('CLEAN is refused while CI is not green on the head, even with every approval', () => {
    const approved = { pr: pullRequest({ reviews: [noah(HEAD)] }) }
    const failing = decideMerge(
      facts({
        ...approved,
        pr: {
          ...approved.pr,
          checksState: 'FAILURE',
          checks: [...green, { name: 'core', status: 'COMPLETED', conclusion: 'FAILURE' }],
        },
      })
    )
    expect(failing.action).toBe('refuse')
    expect(reasons(failing)).toContain('failing checks: core (FAILURE)')
    const running = decideMerge(
      facts({
        ...approved,
        pr: { ...approved.pr, checksState: 'PENDING', checks: [...green, { name: 'core', status: 'IN_PROGRESS' }] },
      })
    )
    expect(reasons(running)).toContain('checks still running: core')
    const none = decideMerge(facts({ ...approved, pr: { ...approved.pr, checks: [], checksState: undefined } }))
    expect(reasons(none)).toContain('no CI check has reported on this head yet')
  })

  test('skipped checks are named and not counted as passes, and all-skipped CI is not green', () => {
    expect(checksGreen(pullRequest())).toEqual({
      green: true,
      noPrCi: false,
      detail: 'all 2 checks that ran passed; skipped, not counted as passes: Proof',
    })
    const skippedOnly = pullRequest({
      checks: [
        { name: 'Proof', status: 'COMPLETED', conclusion: 'SKIPPED' },
        { name: 'info', status: 'COMPLETED', conclusion: 'NEUTRAL' },
      ],
    })
    expect(checksGreen(skippedOnly).green).toBe(false)
    const decision = decideMerge(facts({ pr: { ...skippedOnly, reviews: [noah(HEAD)] } }))
    expect(decision.action).toBe('refuse')
    expect(reasons(decision)).toContain('no check on this head succeeded')
  })
})

describe('a repository without PR CI', () => {
  const none = { checks: [], checksState: undefined }
  const skippedOnly = {
    checksState: 'SUCCESS',
    checks: [
      { name: 'Proof', status: 'COMPLETED', conclusion: 'SKIPPED' },
      { name: 'info', status: 'COMPLETED', conclusion: 'NEUTRAL' },
    ],
  }
  /** Approved on GitHub at the head, CLEAN, a base that requires no status check, and a settled head. */
  const noCi = (checks: Partial<LivePullRequest>, overrides: Partial<MergeFacts> = {}) =>
    facts({
      pr: pullRequest({ reviews: [noah(HEAD)], ...checks }),
      requiredStatusChecks: [],
      ciStart: { suites: [], pendingStatuses: [], headSince: PUSHED, readAt: SETTLED },
      ...overrides,
    })

  test('merges a CLEAN, approved head with no check at all and says there is no PR CI', () => {
    const decision = decideMerge(noCi(none))
    expect(decision).toMatchObject({ action: 'merge', ci: 'no-pr-ci' })
    expect(reasons(decision)).toContain('the repository has no PR CI on this head (no check ran')
    expect(reasons(decision)).toContain('the base branch requires no status check')
    expect(reasons(decision)).toContain('nothing started on the head in the 5 minutes after it arrived')
    expect(reasons(decision)).not.toContain('passed')
    // The internal review alone is approval enough, as with CI.
    expect(decideMerge(noCi(none, { pr: pullRequest(none) }))).toMatchObject({ action: 'merge', ci: 'no-pr-ci' })
  })

  test('merges when every reported check was skipped or neutral, and names them', () => {
    const decision = decideMerge(noCi(skippedOnly))
    expect(decision).toMatchObject({ action: 'merge', ci: 'no-pr-ci' })
    expect(reasons(decision)).toContain('only skipped or neutral checks reported: Proof (SKIPPED), info (NEUTRAL)')
  })

  test('refuses when the base requires a status check, or its required checks could not be read', () => {
    for (const checks of [none, skippedOnly]) {
      const required = decideMerge(noCi(checks, { requiredStatusChecks: ['build'] }))
      expect(required.action).toBe('refuse')
      expect(reasons(required)).toContain('the base branch requires the status checks build')
      const unread = decideMerge(noCi(checks, { requiredStatusChecks: undefined }))
      expect(unread.action).toBe('refuse')
      expect(reasons(unread)).toContain('required status checks could not be read')
    }
  })

  test('a ruleset rule that requires status checks without naming any refuses and says so', () => {
    const unnamed = decideMerge(noCi(none, { requiredStatusChecks: [UNNAMED] }))
    expect(unnamed.action).toBe('refuse')
    expect(reasons(unnamed)).toContain(
      'no CI check has reported on this head yet, and a ruleset rule on the base branch requires status checks without naming any, so Ficus treats the base as running PR CI.'
    )
    expect(reasons(unnamed)).not.toContain(UNNAMED)
    const both = decideMerge(noCi(none, { requiredStatusChecks: ['build', UNNAMED] }))
    expect(reasons(both)).toContain(
      'the base branch requires the status checks build, and a ruleset rule on the base branch requires status checks without naming any'
    )
  })

  test('a failing or pending check still refuses, however the base is configured', () => {
    const failing = decideMerge(
      noCi({
        checksState: 'FAILURE',
        checks: [...skippedOnly.checks, { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }],
      })
    )
    expect(failing.action).toBe('refuse')
    expect(reasons(failing)).toContain('failing checks: test (FAILURE)')
    const pending = decideMerge(
      noCi({ checksState: 'PENDING', checks: [...skippedOnly.checks, { name: 'test', status: 'QUEUED' }] })
    )
    expect(pending.action).toBe('refuse')
    expect(reasons(pending)).toContain('checks still running: test')
    // A pending rollup with no check listed yet is not "no CI" either.
    const starting = decideMerge(noCi({ checksState: 'PENDING', checks: [] }))
    expect(starting.action).toBe('refuse')
    expect(reasons(starting)).toContain('checks still running')
  })

  test('passing checks merge as before, reported as CI that passed', () => {
    const decision = decideMerge(noCi({}))
    expect(decision).toMatchObject({ action: 'merge', ci: 'passed' })
    expect(reasons(decision)).toContain('all 2 checks that ran passed')
    expect(reasons(decision)).not.toContain('no PR CI')
  })

  test('every other guard still applies: approval, CLEAN, completion-ready and the exact head', () => {
    const unapproved = decideMerge(noCi(none, { flow: solo(), pr: pullRequest({ ...none, reviews: [noah(OLD)] }) }))
    expect(unapproved.action).toBe('refuse')
    expect(reasons(unapproved)).toContain('nobody approved the exact head')
    for (const mergeStateStatus of ['UNSTABLE', 'DIRTY', 'UNKNOWN']) {
      const notClean = decideMerge(noCi({ ...none, mergeStateStatus }))
      expect(notClean.action).toBe('refuse')
      expect(reasons(notClean)).toContain(`merge state is ${mergeStateStatus}`)
    }
    const running = decideMerge(noCi(none, { flow: { ...reviewedAt(HEAD), status: 'running' } }))
    expect(reasons(running)).toContain('not completion-ready')
    const moved = decideMerge(noCi({ ...none, headRefOid: OLD }))
    expect(reasons(moved)).toContain(`not the validated head ${HEAD}`)
    const unknown = decideMerge(noCi({ ...none, checksUnread: true }))
    expect(unknown.action).toBe('refuse')
    expect(reasons(unknown)).toContain("the head's checks could not be read")
  })
})

describe('CI that has not started yet on a head without checks', () => {
  /** A CLEAN head approved on GitHub, no check reported, a base requiring none, and these CI-start facts. */
  const decide = (ciStart: Partial<CiStart> | undefined) =>
    decideMerge(
      facts({
        pr: pullRequest({ reviews: [noah(HEAD)], checks: [], checksState: undefined }),
        requiredStatusChecks: [],
        ...(ciStart
          ? { ciStart: { suites: [], pendingStatuses: [], headSince: PUSHED, readAt: SETTLED, ...ciStart } }
          : {}),
      })
    )
  const idleClaude = { app: 'claude', status: 'queued', checkRuns: 0 }

  test('a queued or requested GitHub Actions suite refuses, even with no check run and a settled head', () => {
    for (const status of ['queued', 'requested', 'waiting']) {
      const decision = decide({ suites: [{ app: 'github-actions', status, checkRuns: 0 }] })
      expect(decision.action).toBe('refuse')
      expect(reasons(decision)).toContain(`CI may not have started yet on ${HEAD}, or it is still running`)
      expect(reasons(decision)).toContain(
        `check suites on the head are not complete: github-actions (${status}, 0 check runs)`
      )
      expect(reasons(decision)).toContain('left untouched')
    }
  })

  test('an in-progress suite refuses, from Actions or from any app that started a check run', () => {
    for (const suite of [
      { app: 'github-actions', status: 'in_progress', checkRuns: 3 },
      { app: 'circleci-checks', status: 'in_progress', checkRuns: 1 },
      { app: 'buildkite', status: 'queued', checkRuns: 2 },
    ]) {
      const decision = decide({ suites: [idleClaude, suite] })
      expect(decision.action).toBe('refuse')
      expect(reasons(decision)).toContain(`not complete: ${suite.app} (${suite.status}`)
      expect(reasons(decision)).not.toContain('claude')
    }
  })

  test('a GitHub Actions run that failed to start or waits for approval refuses: CI exists but did not run', () => {
    for (const conclusion of ['startup_failure', 'action_required']) {
      const decision = decide({
        suites: [idleClaude, { app: 'github-actions', status: 'completed', conclusion, checkRuns: 0 }],
      })
      expect(decision.action).toBe('refuse')
      expect(reasons(decision)).toContain(`CI did not run on ${HEAD}`)
      expect(reasons(decision)).toContain(`github-actions (${conclusion}, 0 check runs)`)
      expect(reasons(decision)).toContain('left untouched')
    }
  })

  test('any complete suite without a passing conclusion refuses; only an idle app that went stale does not', () => {
    for (const suite of [
      { app: 'github-actions', status: 'completed', conclusion: 'failure', checkRuns: 0 },
      { app: 'github-actions', status: 'completed', conclusion: 'cancelled', checkRuns: 0 },
      { app: 'github-actions', status: 'completed', conclusion: 'timed_out', checkRuns: 0 },
      { app: 'github-actions', status: 'completed', conclusion: 'stale', checkRuns: 0 },
      { app: 'circleci-checks', status: 'completed', conclusion: 'failure', checkRuns: 0 },
      { app: 'github-actions', status: 'completed', checkRuns: 0 },
    ]) {
      const decision = decide({ suites: [suite] })
      expect(decision.action).toBe('refuse')
      expect(reasons(decision)).toContain(`CI did not run on ${HEAD}`)
      expect(reasons(decision)).toContain(`${suite.app} (${suite.conclusion ?? 'no conclusion'}, 0 check runs)`)
    }
    for (const conclusion of ['success', 'neutral', 'skipped'])
      expect(
        decide({ suites: [{ app: 'github-actions', status: 'completed', conclusion, checkRuns: 0 }] })
      ).toMatchObject({
        action: 'merge',
        ci: 'no-pr-ci',
      })
    // GitHub closes an idle app's queued suite as stale after 14 days; that is still not CI.
    expect(decide({ suites: [{ ...idleClaude, status: 'completed', conclusion: 'stale' }] })).toMatchObject({
      action: 'merge',
      ci: 'no-pr-ci',
    })
  })

  test('a pending commit status refuses', () => {
    const decision = decide({ pendingStatuses: ['ci/jenkins'] })
    expect(decision.action).toBe('refuse')
    expect(reasons(decision)).toContain('commit statuses on the head are pending: ci/jenkins')
  })

  test('a fresh head inside the settling window refuses and says when to run again', () => {
    const fresh = decide({ readAt: Date.parse(PUSHED) + 90_000 })
    expect(fresh.action).toBe('refuse')
    expect(reasons(fresh)).toContain(
      `CI may not have started yet on ${HEAD}: the head arrived on the pull request 90 seconds ago`
    )
    expect(reasons(fresh)).toContain('Run this again after 2026-12-15T12:05:00.000Z')
    // Just inside the window still refuses; an idle app's queued suite is named as waiting.
    const edge = decide({ readAt: Date.parse(PUSHED) + NO_PR_CI_SETTLE_MS - 1, suites: [idleClaude] })
    expect(edge.action).toBe('refuse')
    expect(reasons(edge)).toContain('check suites still waiting to start: claude (queued, 0 check runs)')
    // A clock behind GitHub's never reads as settled.
    expect(decide({ readAt: Date.parse(PUSHED) - 30_000 }).action).toBe('refuse')
  })

  test('a settled head with no suite, or only completed or idle ones, merges as no PR CI', () => {
    expect(decide({ suites: [] })).toMatchObject({ action: 'merge', ci: 'no-pr-ci' })
    const exact = decide({ readAt: Date.parse(PUSHED) + NO_PR_CI_SETTLE_MS })
    expect(exact).toMatchObject({ action: 'merge', ci: 'no-pr-ci' })
    // ficushq/ficus-paper: a skipped blacksmith-sh suite and the claude app's suite, queued forever.
    const paper = decide({
      suites: [{ app: 'blacksmith-sh', status: 'completed', conclusion: 'skipped', checkRuns: 1 }, idleClaude],
    })
    expect(paper).toMatchObject({ action: 'merge', ci: 'no-pr-ci' })
    expect(reasons(paper)).toContain('idle check suites with no check run ignored: claude (queued, 0 check runs)')
    expect(reasons(paper)).not.toContain('blacksmith-sh')
  })

  test('unread suites or statuses, or an unknown push time, refuse', () => {
    const unread = decide(undefined)
    expect(unread.action).toBe('refuse')
    expect(reasons(unread)).toContain('its check suites or commit statuses could not be read')
    const unknown = decide({ headSince: undefined })
    expect(unknown.action).toBe('refuse')
    expect(reasons(unknown)).toContain('could not show when the head was pushed')
    expect(decide({ headSince: 'not a date' }).action).toBe('refuse')
    const noClock = decide({ readAt: undefined })
    expect(noClock.action).toBe('refuse')
    expect(reasons(noClock)).toContain("GitHub's current time could not be read")
  })

  test('repositories with checks never depend on it: passing CI merges without it, failing CI refuses', () => {
    expect(decideMerge(facts({ pr: pullRequest({ reviews: [noah(HEAD)] }) }))).toMatchObject({
      action: 'merge',
      ci: 'passed',
    })
    const failing = decideMerge(
      facts({
        pr: pullRequest({
          reviews: [noah(HEAD)],
          checksState: 'FAILURE',
          checks: [{ name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }],
        }),
        requiredStatusChecks: [],
        ciStart: { suites: [], pendingStatuses: [], headSince: PUSHED, readAt: SETTLED },
      })
    )
    expect(failing.action).toBe('refuse')
    expect(reasons(failing)).toContain('failing checks: test (FAILURE)')
  })
})

describe('queueing native auto-merge', () => {
  /** A base whose rules make GitHub require an approval of the latest push. */
  const fresh = { freshApprovalRequired: true }

  test('queues while blocked when the internal review approved this exact head and the base requires fresh approval', () => {
    for (const mergeStateStatus of ['BLOCKED', 'BEHIND']) {
      for (const reviewDecision of [null, 'REVIEW_REQUIRED', 'APPROVED']) {
        const decision = decideMerge(
          facts({ ...fresh, pr: blocked({ mergeStateStatus, reviewDecision, reviews: [noah(OLD)] }) })
        )
        expect(decision.action).toBe('queue')
        expect(reasons(decision)).toContain(`GitHub checked the head was ${HEAD} when queueing`)
        // GitHub checks the head only when queueing, so the message never claims more.
        expect(reasons(decision)).not.toContain('pinned')
        expect(reasons(decision)).toContain('disable it (gh pr merge 42 --disable-auto) before any push')
      }
    }
  })

  test('approve, then queue, then push: without a fresh-approval rule nothing is queued, even with an exact-head approval', () => {
    // A reviewer approved H while CI ran; a later push H2 would merge on that approval of H.
    for (const freshApprovalRequired of [false, undefined]) {
      for (const overrides of [
        { pr: blocked({ reviews: [noah(HEAD)], reviewDecision: 'APPROVED' }), flow: solo() },
        { pr: blocked({ reviews: [noah(OLD)], reviewDecision: 'APPROVED' }) },
      ]) {
        const decision = decideMerge(facts({ ...overrides, freshApprovalRequired }))
        expect(decision.action).toBe('refuse')
        expect(reasons(decision)).toContain('run this again once the pull request is CLEAN')
      }
    }
    expect(
      reasons(
        decideMerge(facts({ pr: blocked({ reviews: [noah(HEAD)] }), flow: solo(), freshApprovalRequired: false }))
      )
    ).toContain('neither dismisses stale approvals on push nor requires approval of the latest push')
    // The same approval merges once the pull request is CLEAN, pinned by sha.
    expect(decideMerge(facts({ pr: pullRequest({ reviews: [noah(HEAD)] }), flow: solo() })).action).toBe('merge')
  })

  test('Solo queues on an exact-head approval, or while GitHub still requires an approval it does not have', () => {
    expect(
      decideMerge(facts({ ...fresh, pr: blocked({ reviews: [noah(HEAD)], reviewDecision: 'APPROVED' }), flow: solo() }))
        .action
    ).toBe('queue')
    const waiting = decideMerge(facts({ ...fresh, pr: blocked({ reviewDecision: 'REVIEW_REQUIRED' }), flow: solo() }))
    expect(waiting.action).toBe('queue')
    expect(reasons(waiting)).toContain('a required approval pass')
  })

  test('Solo does not queue with no approval while the base keeps stale approvals, or its rules are unreadable', () => {
    // ficushq/ficus today: one approval required, stale approvals kept, no last-push approval.
    const stale = decideMerge(
      facts({ pr: blocked({ reviewDecision: 'REVIEW_REQUIRED' }), flow: solo(), freshApprovalRequired: false })
    )
    expect(stale.action).toBe('refuse')
    expect(reasons(stale)).toContain(
      'neither dismisses stale approvals on push nor requires approval of the latest push'
    )
    expect(reasons(stale)).toContain('nobody approved it yet')
    const unknown = decideMerge(
      facts({ pr: blocked({ reviewDecision: 'REVIEW_REQUIRED' }), flow: solo(), freshApprovalRequired: undefined })
    )
    expect(unknown.action).toBe('refuse')
    expect(reasons(unknown)).toContain("The base branch's rules could not be read")
  })

  test('Solo does not queue on a base that requires checks but no review', () => {
    const decision = decideMerge(facts({ ...fresh, pr: blocked({ reviewDecision: null }), flow: solo() }))
    expect(decision.action).toBe('refuse')
    expect(reasons(decision)).toContain(
      'the base branch does not require an approving review, so GitHub would merge it once CI passes'
    )
  })

  test('does not queue when GitHub would merge on an approval of an earlier commit nobody re-reviewed', () => {
    const stale = blocked({ reviews: [noah(OLD)], reviewDecision: 'APPROVED' })
    const soloDecision = decideMerge(facts({ ...fresh, pr: stale, flow: solo() }))
    expect(soloDecision.action).toBe('refuse')
    expect(reasons(soloDecision)).toContain('GitHub already counts an approval of another commit')
    // The reviewer approved A, the engineer pushed B: queueing B would merge it unreviewed.
    const reviewed = decideMerge(facts({ ...fresh, pr: stale, flow: reviewedAt(OLD) }))
    expect(reviewed.action).toBe('refuse')
    expect(reasons(reviewed)).toContain(`approved ${OLD.slice(0, 12)}, not this head`)
    // Even while GitHub still requires an approval, a reviewed flow needs its review of this head.
    expect(decideMerge(facts({ ...fresh, pr: blocked(), flow: reviewedAt(OLD) })).action).toBe('refuse')
  })

  test('an already queued auto-merge is checked again, and a head that moved says to disable it', () => {
    const queued = { autoMerge: { mergeMethod: 'MERGE' } }
    expect(decideMerge(facts({ ...fresh, pr: blocked(queued) })).action).toBe('none')
    // Queued at A, the review approved A, then B was pushed: the head no longer matches.
    const moved = decideMerge(facts({ ...fresh, pr: blocked({ ...queued, headRefOid: OLD }) }))
    expect(moved.action).toBe('refuse')
    expect(reasons(moved)).toContain('gh pr merge 42 --disable-auto')
    // Re-run for B: the review covers A only, and GitHub counts the approval of A.
    const rerun = decideMerge(
      facts({
        ...fresh,
        pr: blocked({ ...queued, reviews: [noah(OLD)], reviewDecision: 'APPROVED' }),
        flow: reviewedAt(OLD),
      })
    )
    expect(rerun.action).toBe('refuse')
    expect(reasons(rerun)).toContain('Native auto-merge is queued, but it no longer holds')
    expect(reasons(rerun)).toContain('Disable it now (gh pr merge 42 --disable-auto)')
    // A change request on a queued pull request also says to disable it.
    expect(
      reasons(decideMerge(facts({ ...fresh, pr: blocked({ ...queued, reviews: [noah(HEAD, 'CHANGES_REQUESTED')] }) })))
    ).toContain('--disable-auto')
  })

  test('an auto-merge queued with an exact-head approval is refused, and disabled, without a fresh-approval rule', () => {
    const queued = blocked({ autoMerge: { mergeMethod: 'MERGE' }, reviews: [noah(HEAD)], reviewDecision: 'APPROVED' })
    for (const freshApprovalRequired of [false, undefined]) {
      const decision = decideMerge(facts({ pr: queued, flow: solo(), freshApprovalRequired }))
      expect(decision.action).toBe('refuse')
      expect(reasons(decision)).toContain('Native auto-merge is queued, but it no longer holds')
      expect(reasons(decision)).toContain(
        'Disable it now (gh pr merge 42 --disable-auto), then run this again once the pull request is CLEAN'
      )
    }
  })
})

describe('refusals that do not depend on approvals', () => {
  test('refuses when the facts do not match the stream or its delivery', () => {
    const cases: Array<[Partial<MergeFacts>, string]> = [
      [
        {
          flow: {
            ...reviewedAt(HEAD),
            definition: { ...reviewedAt(HEAD).definition, completion: { mode: 'reviewed-merge' } } as never,
          },
        },
        'not auto-merge',
      ],
      [{ flow: { ...reviewedAt(HEAD), status: 'running' } }, 'not completion-ready'],
      [{ allowAutoMerge: false }, 'allowAutoMerge is not true'],
      [{ pr: pullRequest({ state: 'CLOSED' }) }, 'is closed'],
      [{ pr: pullRequest({ isDraft: true }) }, 'is a draft'],
      [{ stream: { branch: BRANCH } }, 'records no base branch or branch'],
      [{ stream: { baseBranch: 'main' } }, 'records no base branch or branch'],
      [
        { stream: { baseBranch: 'main', branch: BRANCH, changeRequestNumber: 7 } },
        'delivery pull request is 7, not 42',
      ],
      [{ stream: { baseBranch: 'main', branch: BRANCH } }, 'has no bound delivery pull request'],
      [{ pr: pullRequest({ isCrossRepository: true }) }, 'comes from a fork'],
      [{ pr: pullRequest({ baseRefName: 'release' }) }, 'targets release'],
      [{ pr: pullRequest({ headRefName: 'other' }) }, 'head branch is other'],
      [{ pr: pullRequest({ headRefOid: OLD }) }, `not the validated head ${HEAD}`],
      [{ pr: pullRequest({ reviews: [noah(HEAD, 'CHANGES_REQUESTED')] }) }, 'noahsaso requested changes'],
      [{ pr: pullRequest({ autoMerge: { mergeMethod: 'SQUASH' } }) }, 'enabled with the SQUASH method'],
      [{ pr: pullRequest({ mergeStateStatus: 'DIRTY' }) }, 'merge conflicts'],
      [{ pr: pullRequest({ mergeStateStatus: 'UNSTABLE' }) }, 'merge state is UNSTABLE'],
      [{ pr: pullRequest({ mergeStateStatus: 'UNKNOWN' }) }, 'has not finished computing mergeability'],
    ]
    for (const [overrides, reason] of cases) {
      const decision = decideMerge(facts(overrides))
      expect(decision.action).toBe('refuse')
      expect(reasons(decision)).toContain(reason)
    }
  })

  test("each reviewer's standing review counts: a later change request after an approval refuses", () => {
    const decision = decideMerge(facts({ pr: pullRequest({ reviews: [noah(HEAD), noah(HEAD, 'CHANGES_REQUESTED')] }) }))
    expect(decision.action).toBe('refuse')
    expect(reasons(decision)).toContain('noahsaso requested changes')
  })

  test('a later approval by the same reviewer replaces their change request', () => {
    const pr = pullRequest({ reviews: [noah(OLD, 'CHANGES_REQUESTED'), noah(HEAD)] })
    expect(exactHeadApprovers(pr, HEAD, PUSHED)).toEqual(['noahsaso'])
    expect(decideMerge(facts({ pr, flow: solo() })).action).toBe('merge')
  })

  test('a dismissed approval no longer counts', () => {
    const pr = pullRequest({ reviews: [noah(HEAD), noah(HEAD, 'DISMISSED')] })
    expect(exactHeadApprovers(pr, HEAD, PUSHED)).toEqual([])
    expect(decideMerge(facts({ pr, flow: solo() })).action).toBe('refuse')
  })

  test('nothing to do when already merged', () => {
    expect(decideMerge(facts({ pr: pullRequest({ state: 'MERGED' }) })).action).toBe('none')
  })
})

describe('approvals submitted before the head was pushed', () => {
  // PR 1350: an approval at 57a1af40, then a merge of main that left the diff unchanged. GitHub moved
  // the approval's commit to the merge commit although the reviewer never saw it.
  const rebound = () => pullRequest({ reviews: [noah(HEAD, 'APPROVED', BEFORE_PUSH)], reviewDecision: 'APPROVED' })

  test('an approval GitHub rebinds to a head merged in from the base does not count, and says to request a re-review', () => {
    const decision = decideMerge(facts({ pr: rebound(), flow: solo() }))
    expect(decision.action).toBe('refuse')
    const text = reasons(decision)
    expect(text).toContain(`GitHub reports the approval by noahsaso (submitted ${BEFORE_PUSH}) on ${HEAD}`)
    expect(text).toContain(`that head was pushed at ${PUSHED}, after the approval, so the reviewer never saw it`)
    expect(text).toContain(`Request a re-review from noahsaso so they approve ${HEAD} itself, then run this again.`)
    expect(text).not.toContain('approved on GitHub by noahsaso')
    expect(exactHeadApprovers(rebound(), HEAD, PUSHED)).toEqual([])
  })

  test('a rebound approval neither queues auto-merge nor keeps a queued one', () => {
    const fresh = { flow: solo(), freshApprovalRequired: true }
    const queue = decideMerge(facts({ ...fresh, pr: { ...rebound(), mergeStateStatus: 'BLOCKED' } }))
    expect(queue.action).toBe('refuse')
    expect(reasons(queue)).toContain('Request a re-review from noahsaso')
    expect(reasons(queue)).toContain('GitHub already counts an approval submitted before this head was pushed')
    const queued = decideMerge(
      facts({ ...fresh, pr: { ...rebound(), mergeStateStatus: 'BLOCKED', autoMerge: { mergeMethod: 'MERGE' } } })
    )
    expect(queued.action).toBe('refuse')
    expect(reasons(queued)).toContain('Disable it now (gh pr merge 42 --disable-auto)')
  })

  test('with a review step that did not cover the head, the refusal offers rework or a re-review', () => {
    const decision = decideMerge(facts({ pr: rebound(), flow: reviewedAt(OLD) }))
    expect(decision.action).toBe('refuse')
    expect(reasons(decision)).toContain(
      `Request tracked rework so the review step reviews this head, or request a re-review from noahsaso so they approve ${HEAD} itself`
    )
  })

  test('an approval submitted after the head was pushed merges', () => {
    const pr = pullRequest({ reviews: [noah(HEAD, 'APPROVED', '2026-12-15T12:00:01Z')] })
    expect(decideMerge(facts({ pr, flow: solo() }))).toMatchObject({
      action: 'merge',
      basis: 'approved on GitHub by noahsaso on the exact head',
    })
  })

  test('a missing or unparseable push time refuses an exact-head approval', () => {
    for (const headPushedAt of [undefined, 'not a time']) {
      const decision = decideMerge(facts({ pr: pullRequest({ reviews: [noah(HEAD)] }), flow: solo(), headPushedAt }))
      expect(decision.action).toBe('refuse')
      expect(reasons(decision)).toContain(
        `GitHub reports the approval by noahsaso (submitted ${APPROVED_AT}) on ${HEAD}, but Ficus could not read when that head was pushed`
      )
      expect(reasons(decision)).toContain('Request a re-review from noahsaso')
    }
  })

  test('an approval with no submission time, or submitted the same moment as the push, does not count', () => {
    const unknown = { author: 'noahsaso', isBot: false, state: 'APPROVED', commit: HEAD }
    const unknownDecision = decideMerge(facts({ pr: pullRequest({ reviews: [unknown] }), flow: solo() }))
    expect(unknownDecision.action).toBe('refuse')
    expect(reasons(unknownDecision)).toContain('noahsaso (submitted at an unknown time)')
    expect(
      decideMerge(facts({ pr: pullRequest({ reviews: [noah(HEAD, 'APPROVED', PUSHED)] }), flow: solo() })).action
    ).toBe('refuse')
  })

  test('the internal review still covers the head when a GitHub approval is stale', () => {
    const decision = decideMerge(facts({ pr: rebound() }))
    expect(decision).toMatchObject({ action: 'merge' })
    if (decision.action === 'merge') expect(decision.basis).toContain('every internal review step')
  })

  test('a fresh approval by another reviewer counts beside a stale one', () => {
    const pr = pullRequest({
      reviews: [noah(HEAD, 'APPROVED', BEFORE_PUSH), { ...noah(HEAD), author: 'photon' }],
    })
    expect(decideMerge(facts({ pr, flow: solo(), writeAccess: { noahsaso: true, photon: true } }))).toMatchObject({
      action: 'merge',
      basis: 'approved on GitHub by photon on the exact head',
    })
  })
})

describe('write access', () => {
  test('a 404 means not a collaborator; any other failure refuses instead of guessing', async () => {
    const failing =
      (status: number): GitHubRequest =>
      async () => {
        throw new GitHubError(status, `failed (${status})`)
      }
    expect(await hasWriteAccess(failing(404), REPO, 'someone')).toBe(false)
    for (const status of [403, 429, 502])
      await expect(hasWriteAccess(failing(status), REPO, 'noahsaso')).rejects.toThrow(
        "Could not read noahsaso's permission on acme/app, so nothing was queued or merged"
      )
  })
})

/** A fake GitHub for one pull request: GraphQL reads and the auto-merge mutation, permissions and merge. */
function fakeGitHub(
  live: LivePullRequest,
  permissions: Record<string, string | number> = { noahsaso: 'admin' },
  viewer: string | number = 'ficusagent',
  rules: 'fresh' | 'stale' | 'unreadable' = 'stale',
  /** Status checks the base requires through a ruleset and through classic branch protection. */
  required: { ruleset?: string[]; classic?: string[]; branchUnreadable?: boolean } = {},
  /** The head's check suites and statuses, its pushes to the branch and the pull request's timeline. */
  ci: {
    suites?: Array<{ app: string; status: string; conclusion?: string; runs: number }>
    pendingStatuses?: string[]
    pushes?: Array<{ after: string; timestamp: string }>
    createdAt?: string
    events?: string[]
    suitesUnreadable?: boolean
    activityUnreadable?: boolean
  } = {}
) {
  const calls: Array<{ method: string; path: string; body?: any }> = []
  let enableError: string | undefined
  const github: GitHubRequest = async <T>(method: string, path: string, body?: any): Promise<T> => {
    calls.push({ method, path, body })
    if (method === 'POST' && path === '/graphql') {
      if (body.query.includes('timelineItems'))
        return {
          data: {
            repository: {
              pullRequest: {
                createdAt: ci.createdAt ?? PUSHED,
                timelineItems: { nodes: (ci.events ?? []).map((createdAt) => ({ createdAt })) },
              },
            },
          },
        } as T
      if (body.query.includes('enablePullRequestAutoMerge')) {
        if (enableError) return { errors: [{ message: enableError }] } as T
        return {
          data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { mergeMethod: 'MERGE' } } } },
        } as T
      }
      return {
        data: {
          repository: {
            pullRequest: {
              ...live,
              author: { login: live.author },
              autoMergeRequest: live.autoMerge ?? null,
              latestOpinionatedReviews: {
                nodes: live.reviews.map((review) => ({
                  state: review.state,
                  submittedAt: review.submittedAt ?? null,
                  author: { __typename: review.isBot ? 'Bot' : 'User', login: review.author },
                  commit: review.commit ? { oid: review.commit } : null,
                })),
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: live.headRefOid,
                      statusCheckRollup: live.checksState
                        ? {
                            state: live.checksState,
                            contexts: {
                              nodes: live.checks.map((check) => ({
                                __typename: 'CheckRun',
                                name: check.name,
                                status: check.status,
                                conclusion: check.conclusion ?? null,
                              })),
                            },
                          }
                        : null,
                    },
                  },
                ],
              },
            },
          },
        },
      } as T
    }
    if (method === 'GET' && path === '/repos/acme/app/rules/branches/main') {
      if (rules === 'unreadable') throw new GitHubError(403, 'Resource not accessible by integration')
      return [
        {
          type: 'pull_request',
          parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: rules === 'fresh' },
        },
        ...(required.ruleset
          ? [
              {
                type: 'required_status_checks',
                parameters: { required_status_checks: required.ruleset.map((context) => ({ context })) },
              },
            ]
          : []),
      ] as T
    }
    if (method === 'GET' && path === '/repos/acme/app/branches/main') {
      if (required.branchUnreadable) throw new GitHubError(502, 'Bad Gateway')
      return (
        required.classic
          ? {
              protected: true,
              protection: {
                enabled: true,
                required_status_checks: { enforcement_level: 'everyone', contexts: required.classic, checks: [] },
              },
            }
          : { protected: false }
      ) as T
    }
    if (method === 'GET' && path.startsWith(`/repos/acme/app/commits/${live.headRefOid}/check-suites?`)) {
      if (ci.suitesUnreadable) throw new GitHubError(502, 'Bad Gateway')
      const suites = ci.suites ?? []
      return {
        total_count: suites.length,
        check_suites: path.endsWith('page=1')
          ? suites.map((suite) => ({
              status: suite.status,
              conclusion: suite.conclusion ?? null,
              latest_check_runs_count: suite.runs,
              app: { slug: suite.app },
            }))
          : [],
      } as T
    }
    if (method === 'GET' && path.startsWith(`/repos/acme/app/commits/${live.headRefOid}/status?`)) {
      const statuses = (ci.pendingStatuses ?? []).map((context) => ({ context, state: 'pending' }))
      return {
        state: 'pending',
        total_count: statuses.length + 1,
        statuses: path.endsWith('page=1') ? [...statuses, { context: 'docs', state: 'success' }] : [],
      } as T
    }
    if (
      method === 'GET' &&
      path === `/repos/acme/app/activity?ref=${encodeURIComponent(`refs/heads/${BRANCH}`)}&per_page=100`
    ) {
      if (ci.activityUnreadable) throw new GitHubError(403, 'Resource not accessible by integration')
      return (ci.pushes ?? [{ after: live.headRefOid, timestamp: PUSHED }]) as T
    }
    if (method === 'GET' && path === '/user') {
      if (typeof viewer === 'number') throw new GitHubError(viewer, 'Resource not accessible by integration')
      return { login: viewer } as T
    }
    const permission = /^\/repos\/acme\/app\/collaborators\/([^/]+)\/permission$/.exec(path)
    if (method === 'GET' && permission) {
      const level = permissions[decodeURIComponent(permission[1]!)]
      if (!level) throw new GitHubError(404, 'Not Found')
      if (typeof level === 'number') throw new GitHubError(level, 'API rate limit exceeded')
      return { permission: level } as T
    }
    if (method === 'PUT' && path === '/repos/acme/app/pulls/42/merge') return { sha: 'c'.repeat(40), merged: true } as T
    throw new Error(`unexpected ${method} ${path}`)
  }
  const mutations = () =>
    calls.filter(
      (call) => call.method === 'PUT' || (call.path === '/graphql' && call.body.query.startsWith('mutation'))
    )
  // GitHub's Date header, at the clock the test sets (whole seconds, as GitHub sends it).
  github.serverDate = () => new Date(now).toUTCString()
  return { github, calls, mutations, refuseEnable: (message: string) => (enableError = message) }
}

let gh: ReturnType<typeof fakeGitHub>
let run: MergeFacts['flow']
let allowAutoMerge: unknown
let githubOptions: AnyMock
let codeHostRepository: string | undefined
let now = SETTLED

async function cli(...args: string[]) {
  const program = new Command().exitOverride()
  githubOptions = mock(async () => gh.github)
  registerPrCommands(program, {
    github: githubOptions as never,
    originRepo: async () => 'other/repo',
    readBodyFile: async () => '',
    ficusGet: async <T>(path: string): Promise<T> => {
      if (path === '/api/workstreams/1899')
        return {
          id: 'stream-uuid',
          squadId: 'squad-uuid',
          metadata: {
            git: { baseBranch: 'main', branch: BRANCH },
            codeHost: { integration: 'github', repository: codeHostRepository, changeRequest: { number: 42 } },
          },
        } as T
      if (path === '/api/workflows/runs/1899') {
        const { attemptAgents, ...state } = run
        return { state, attemptAgents } as T
      }
      if (path === '/api/squads/squad-uuid') return { metadata: { policies: { allowAutoMerge } } } as T
      throw new Error(`unexpected Ficus read ${path}`)
    },
  })
  await program.parseAsync(args, { from: 'user' })
}

const lastOutput = () => (output as AnyMock).mock.calls.at(-1)
const lastError = () => ((outputError as AnyMock).mock.calls.at(-1)?.[0] as Error | undefined)?.message

describe('ficus pr merge', () => {
  beforeEach(() => {
    ;(output as AnyMock).mockClear()
    ;(outputError as AnyMock).mockClear()
    run = reviewedAt(HEAD)
    allowAutoMerge = true
    codeHostRepository = REPO
  })

  test('queues native auto-merge with merge commits pinned to the head while the PR is blocked', async () => {
    gh = fakeGitHub(blocked(), undefined, 'ficusagent', 'fresh')
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toBeUndefined()
    const [mutation] = gh.mutations()
    expect(gh.mutations()).toHaveLength(1)
    expect(mutation!.body.query).toContain('mergeMethod:MERGE')
    expect(mutation!.body.variables).toEqual({ id: 'PR_node', head: HEAD })
    expect(lastOutput()?.[0]).toMatchObject({ action: 'queue', queued: true, repo: REPO })
    // The stream's squad credential and codeHost repository are used, not the origin remote.
    expect(githubOptions.mock.calls[0]?.[0]).toMatchObject({ squad: 'squad-uuid' })
  })

  test('refuses a stream without a GitHub codeHost repository before reading GitHub', async () => {
    codeHostRepository = undefined
    gh = fakeGitHub(pullRequest())
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain('has no GitHub codeHost.repository')
    expect(gh.calls).toEqual([])
  })

  test('refuses a pull request other than the one bound to the stream', async () => {
    gh = fakeGitHub(pullRequest({ number: 43 }))
    await cli('pr', 'merge', '43', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain("This stream's delivery pull request is 42, not 43")
    expect(gh.mutations()).toEqual([])
  })

  test("reads the base branch's rules: Solo queues with no approval only when stale approvals are dismissed", async () => {
    run = solo()
    for (const [rules, expected] of [
      ['fresh', undefined],
      ['stale', 'neither dismisses stale approvals'],
      ['unreadable', 'rules could not be read'],
    ] as const) {
      ;(outputError as AnyMock).mockClear()
      gh = fakeGitHub(blocked({ reviewDecision: 'REVIEW_REQUIRED' }), {}, 'ficusagent', rules)
      await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
      if (expected) {
        expect(lastError()).toContain(expected)
        expect(gh.mutations()).toEqual([])
      } else {
        expect(lastError()).toBeUndefined()
        expect(gh.mutations()).toHaveLength(1)
      }
    }
  })

  test('a failure after reading a pull request with auto-merge queued says to disable it', async () => {
    gh = fakeGitHub(blocked({ autoMerge: { mergeMethod: 'MERGE' }, reviews: [noah(HEAD)] }), { noahsaso: 502 })
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain("Could not read noahsaso's permission")
    expect(lastError()).toContain('disable it now (gh pr merge 42 --disable-auto)')
  })

  test('a failed permission lookup refuses instead of queueing', async () => {
    run = solo()
    gh = fakeGitHub(blocked({ reviews: [noah(OLD)], reviewDecision: 'APPROVED' }), { noahsaso: 403 })
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain("Could not read noahsaso's permission")
    expect(gh.mutations()).toEqual([])
  })

  test("the credential's own approval never counts, and an app token without a user still works", async () => {
    run = solo()
    gh = fakeGitHub(pullRequest({ author: 'someone', reviews: [{ ...noah(HEAD), author: 'ficusagent' }] }), {
      ficusagent: 'write',
    })
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain('nobody approved the exact head')
    expect(gh.mutations()).toEqual([])
    ;(outputError as AnyMock).mockClear()
    gh = fakeGitHub(pullRequest({ reviews: [noah(HEAD)] }), { noahsaso: 'write' }, 403)
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toBeUndefined()
    expect(lastOutput()?.[0]).toMatchObject({ action: 'merge' })
  })

  test('merges a CLEAN PR the internal review approved at this head with a head-pinned merge commit', async () => {
    gh = fakeGitHub(pullRequest({ reviews: [noah(OLD)] }))
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toBeUndefined()
    expect(gh.mutations()).toEqual([
      { method: 'PUT', path: `/repos/${REPO}/pulls/42/merge`, body: { merge_method: 'merge', sha: HEAD } },
    ])
    expect(lastOutput()?.[0]).toMatchObject({ action: 'merge', merged: true, mergeCommit: 'c'.repeat(40) })
  })

  test('refuses a Solo CLEAN PR approved only on an earlier head and changes nothing', async () => {
    run = solo([{ stepId: 'execute', headCommit: HEAD }])
    gh = fakeGitHub(pullRequest({ reviews: [noah(OLD)] }))
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain('nobody approved the exact head')
    expect(lastError()).toContain('left untouched')
    expect(gh.mutations()).toEqual([])
  })

  test('checks write access once per human approver and merges a Solo PR approved on its head', async () => {
    run = solo()
    gh = fakeGitHub(
      pullRequest({
        reviews: [
          noah(OLD),
          noah(HEAD),
          { author: 'drive-by', isBot: false, state: 'APPROVED', commit: OLD },
          { author: 'helper[bot]', isBot: true, state: 'APPROVED', commit: HEAD },
        ],
      }),
      { noahsaso: 'write' }
    )
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toBeUndefined()
    expect(lastOutput()?.[0]).toMatchObject({
      action: 'merge',
      basis: 'approved on GitHub by noahsaso on the exact head',
    })
    expect(gh.calls.filter((call) => call.path.includes('/permission')).map((call) => call.path)).toEqual([
      `/repos/${REPO}/collaborators/noahsaso/permission`,
      `/repos/${REPO}/collaborators/drive-by/permission`,
    ])
  })

  test('--dry-run reports the decision without changing anything', async () => {
    gh = fakeGitHub(pullRequest())
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD, '--dry-run')
    expect(lastError()).toBeUndefined()
    expect(lastOutput()?.[1]).toStartWith('Would merge: ')
    expect(gh.mutations()).toEqual([])
  })

  test('a refused auto-merge enable changes nothing and says to run again', async () => {
    gh = fakeGitHub(pullRequest({ mergeStateStatus: 'BLOCKED' }), undefined, 'ficusagent', 'fresh')
    gh.refuseEnable('Pull request is in clean status')
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain('GitHub refused to queue auto-merge, so nothing changed')
    expect(lastError()).toContain('run this command again so the CLEAN rules apply')
    expect(gh.calls.some((call) => call.method === 'PUT')).toBe(false)
  })

  test('refuses without the squad policy, and rejects an abbreviated head before reading anything', async () => {
    allowAutoMerge = 'true'
    gh = fakeGitHub(pullRequest({ mergeStateStatus: 'BLOCKED' }))
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain('allowAutoMerge is not true')
    expect(gh.mutations()).toEqual([])
    gh = fakeGitHub(pullRequest())
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD.slice(0, 8))
    expect(lastError()).toContain('--head must be the full 40-character commit SHA')
    expect(gh.calls).toEqual([])
  })
  test('reads when the head was pushed and refuses an approval GitHub rebound to it after a merge from the base', async () => {
    run = solo()
    gh = fakeGitHub(pullRequest({ reviews: [noah(HEAD, 'APPROVED', BEFORE_PUSH)], reviewDecision: 'APPROVED' }))
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD, '--dry-run')
    expect(lastError()).toContain(`that head was pushed at ${PUSHED}, after the approval`)
    expect(lastError()).toContain('Request a re-review from noahsaso')
    expect(gh.calls.map((call) => call.path)).toContain(
      `/repos/${REPO}/activity?ref=${encodeURIComponent(`refs/heads/${BRANCH}`)}&per_page=100`
    )
    expect(gh.mutations()).toEqual([])
  })

  test('refuses an exact-head approval when the push time cannot be read or found', async () => {
    run = solo()
    for (const ci of [{ activityUnreadable: true }, { pushes: [{ after: OLD, timestamp: PUSHED }] }]) {
      ;(outputError as AnyMock).mockClear()
      gh = fakeGitHub(pullRequest({ reviews: [noah(HEAD)] }), undefined, 'ficusagent', 'stale', {}, ci)
      await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
      expect(lastError()).toContain('Ficus could not read when that head was pushed')
      expect(gh.mutations()).toEqual([])
    }
  })

  test('does not read the push time when no human approved the head on GitHub', async () => {
    gh = fakeGitHub(pullRequest({ reviews: [noah(OLD)] }))
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toBeUndefined()
    expect(gh.calls.some((call) => call.path.includes('/activity'))).toBe(false)
  })
})

describe('ficus pr merge without PR CI', () => {
  beforeEach(() => {
    ;(output as AnyMock).mockClear()
    ;(outputError as AnyMock).mockClear()
    run = reviewedAt(HEAD)
    allowAutoMerge = true
    codeHostRepository = REPO
    now = SETTLED
  })
  const noCi = () =>
    pullRequest({
      reviews: [noah(HEAD)],
      checksState: 'SUCCESS',
      checks: [{ name: 'Proof', status: 'COMPLETED', conclusion: 'SKIPPED' }],
    })

  test('reads the base rules and branch protection, merges pinned to the head and says there is no PR CI', async () => {
    gh = fakeGitHub(noCi())
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toBeUndefined()
    expect(gh.calls.map((call) => call.path)).toContain(`/repos/${REPO}/branches/main`)
    expect(gh.mutations()).toEqual([
      { method: 'PUT', path: `/repos/${REPO}/pulls/42/merge`, body: { merge_method: 'merge', sha: HEAD } },
    ])
    expect(lastOutput()?.[0]).toMatchObject({ action: 'merge', ci: 'no-pr-ci', merged: true })
    expect(lastOutput()?.[1]).toContain('The repository has no PR CI on this head: no CI ran, so none passed.')
    // It read the head's check suites, statuses and push time before merging.
    expect(gh.calls.map((call) => call.path)).toEqual(
      expect.arrayContaining([
        `/repos/${REPO}/commits/${HEAD}/check-suites?per_page=100&page=1`,
        `/repos/${REPO}/commits/${HEAD}/status?per_page=100&page=1`,
        `/repos/${REPO}/activity?ref=${encodeURIComponent(`refs/heads/${BRANCH}`)}&per_page=100`,
      ])
    )
  })

  test('a queued or in-progress suite, a pending status or a fresh head refuses and changes nothing', async () => {
    for (const [ci, at, expected] of [
      [
        { suites: [{ app: 'github-actions', status: 'queued', runs: 0 }] },
        SETTLED,
        'github-actions (queued, 0 check runs)',
      ],
      [
        { suites: [{ app: 'github-actions', status: 'in_progress', runs: 2 }] },
        SETTLED,
        'github-actions (in_progress, 2 check runs)',
      ],
      [{ pendingStatuses: ['ci/jenkins'] }, SETTLED, 'commit statuses on the head are pending: ci/jenkins'],
      [{}, Date.parse(PUSHED) + 60_000, 'the head arrived on the pull request 60 seconds ago'],
      // Marked ready for review a minute ago: pull_request CI may only be starting now.
      [
        { events: [new Date(SETTLED - 60_000).toISOString()] },
        SETTLED,
        'the head arrived on the pull request 60 seconds ago',
      ],
      [{ pushes: [{ after: OLD, timestamp: PUSHED }] }, SETTLED, 'could not show when the head was pushed'],
      [{ activityUnreadable: true }, SETTLED, 'could not show when the head was pushed'],
      [{ suitesUnreadable: true }, SETTLED, 'its check suites or commit statuses could not be read'],
    ] as const) {
      ;(outputError as AnyMock).mockClear()
      now = at
      gh = fakeGitHub(noCi(), undefined, 'ficusagent', 'stale', {}, ci)
      await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
      expect(lastError()).toContain(`CI may not have started yet on ${HEAD}`)
      expect(lastError()).toContain(expected)
      expect(gh.mutations()).toEqual([])
    }
  })

  test('a GitHub Actions run that failed to start refuses with what to fix, and changes nothing', async () => {
    for (const conclusion of ['startup_failure', 'action_required']) {
      ;(outputError as AnyMock).mockClear()
      gh = fakeGitHub(
        noCi(),
        undefined,
        'ficusagent',
        'stale',
        {},
        {
          suites: [{ app: 'github-actions', status: 'completed', conclusion, runs: 0 }],
        }
      )
      await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
      expect(lastError()).toContain(`CI did not run on ${HEAD}`)
      expect(lastError()).toContain(`github-actions (${conclusion}, 0 check runs)`)
      expect(gh.mutations()).toEqual([])
    }
  })

  test("the settling window runs on GitHub's clock, and a client that cannot report it refuses", async () => {
    // GitHub says one minute has passed since the push, however far ahead this machine's clock is.
    gh = fakeGitHub(noCi())
    gh.github.serverDate = () => new Date(Date.parse(PUSHED) + 60_000).toUTCString()
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain('the head arrived on the pull request 60 seconds ago')
    expect(gh.mutations()).toEqual([])
    ;(outputError as AnyMock).mockClear()
    gh = fakeGitHub(noCi())
    gh.github.serverDate = undefined
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain("GitHub's current time could not be read")
    expect(gh.mutations()).toEqual([])
  })

  test("a settled head with only an idle app's queued suite merges and names it", async () => {
    gh = fakeGitHub(
      noCi(),
      undefined,
      'ficusagent',
      'stale',
      {},
      {
        suites: [
          { app: 'blacksmith-sh', status: 'completed', conclusion: 'skipped', runs: 1 },
          { app: 'claude', status: 'queued', runs: 0 },
        ],
      }
    )
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toBeUndefined()
    expect(lastOutput()?.[0]).toMatchObject({ action: 'merge', ci: 'no-pr-ci', merged: true })
    expect(lastOutput()?.[0].reasons.join(' ')).toContain(
      'idle check suites with no check run ignored: claude (queued, 0 check runs)'
    )
  })

  test('a ruleset or classic protection requiring a check, or an unreadable branch, refuses and changes nothing', async () => {
    for (const [required, expected] of [
      [{ ruleset: ['test'] }, 'requires the status checks test'],
      [{ classic: ['build'] }, 'requires the status checks build'],
      [{ branchUnreadable: true }, 'required status checks could not be read'],
    ] as const) {
      ;(outputError as AnyMock).mockClear()
      gh = fakeGitHub(noCi(), undefined, 'ficusagent', 'stale', required)
      await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
      expect(lastError()).toContain(expected)
      expect(gh.mutations()).toEqual([])
      // A base that requires checks never needs the suites read.
      expect(gh.calls.some((call) => call.path.includes('/check-suites'))).toBe(false)
    }
  })

  test('a head with passing CI never reads the required checks and says CI passed', async () => {
    gh = fakeGitHub(pullRequest({ reviews: [noah(HEAD)] }))
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toBeUndefined()
    expect(gh.calls.map((call) => call.path)).not.toContain(`/repos/${REPO}/branches/main`)
    expect(gh.calls.some((call) => call.path.includes('/check-suites'))).toBe(false)
    expect(lastOutput()?.[0]).toMatchObject({ action: 'merge', ci: 'passed' })
    expect(lastOutput()?.[1]).toContain('CI passed on this head.')
  })
})

describe('readPullRequest', () => {
  test("reads each review's submission time", async () => {
    const read = await readPullRequest(fakeGitHub(pullRequest({ reviews: [noah(HEAD)] })).github, REPO, 42)
    expect(read.reviews).toEqual([noah(HEAD)])
  })

  test('ignores a check rollup that belongs to another commit than the head', async () => {
    const live = pullRequest()
    const fake = fakeGitHub(live)
    const github: GitHubRequest = async <T>(method: string, path: string, body?: any): Promise<T> => {
      const result = (await fake.github(method, path, body)) as any
      result.data.repository.pullRequest.commits.nodes[0].commit.oid = OLD
      return result as T
    }
    const read = await readPullRequest(github, REPO, 42)
    expect(read.checks).toEqual([])
    expect(read.checksState).toBeUndefined()
    expect(read.checksUnread).toBe(true)
    // Unknown checks are neither green nor proof that the repository has no PR CI.
    expect(checksGreen(read)).toMatchObject({ green: false, noPrCi: false })
  })

  test('reads every page of a check rollup with more than 100 checks, and a failed page throws', async () => {
    const skipped = (index: number) => ({
      __typename: 'CheckRun',
      name: `skip-${index}`,
      status: 'COMPLETED',
      conclusion: 'SKIPPED',
    })
    const pages: string[] = []
    const paged = (failPage: boolean): GitHubRequest => {
      const fake = fakeGitHub(pullRequest({ checksState: 'FAILURE', checks: [] }))
      return async <T>(method: string, path: string, body?: any): Promise<T> => {
        if (body?.query?.includes('after:$after')) {
          pages.push(body.variables.after)
          if (failPage) return { errors: [{ message: 'Something went wrong' }] } as T
          return {
            data: {
              repository: {
                object: {
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }],
                    },
                  },
                },
              },
            },
          } as T
        }
        const result = (await fake.github(method, path, body)) as any
        result.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts = {
          pageInfo: { hasNextPage: true, endCursor: 'cursor-100' },
          nodes: Array.from({ length: 100 }, (_, index) => skipped(index)),
        }
        return result as T
      }
    }
    const read = await readPullRequest(paged(false), REPO, 42)
    expect(pages).toEqual(['cursor-100'])
    expect(read.checks).toHaveLength(101)
    // The failure on page two is seen, so 100 skipped checks are never read as no PR CI.
    expect(checksGreen(read)).toMatchObject({ green: false, noPrCi: false })
    expect(checksGreen(read).detail).toContain('failing checks: test (FAILURE)')
    await expect(readPullRequest(paged(true), REPO, 42)).rejects.toThrow('Something went wrong')
  })
})

describe('readCiStart', () => {
  const pr = { number: 42, headRefName: BRANCH, headRefOid: HEAD }

  test('reads every suite page and the latest moment the head arrived on the pull request', async () => {
    const suites = Array.from({ length: 150 }, (_, index) => ({
      status: index === 149 ? 'queued' : 'completed',
      latest_check_runs_count: 1,
      app: { slug: index === 149 ? 'github-actions' : `app-${index}` },
    }))
    const fake = fakeGitHub(
      pullRequest(),
      undefined,
      'ficusagent',
      'stale',
      {},
      {
        pushes: [
          { after: OLD, timestamp: '2026-12-15T13:00:00Z' },
          { after: HEAD, timestamp: '2026-12-15T12:30:00Z' },
          { after: HEAD, timestamp: '2026-12-15T11:00:00Z' },
        ],
        createdAt: '2026-12-15T10:00:00Z',
        events: ['2026-12-15T12:40:00Z', '2026-12-15T12:10:00Z'],
        pendingStatuses: ['ci/jenkins'],
      }
    )
    const github: GitHubRequest = async <T>(method: string, path: string, body?: any): Promise<T> => {
      const page = /check-suites\?per_page=100&page=(\d+)$/.exec(path)
      if (page) {
        const index = Number(page[1]) - 1
        return { total_count: 150, check_suites: suites.slice(index * 100, index * 100 + 100) } as T
      }
      return fake.github(method, path, body)
    }
    github.serverDate = () => 'Tue, 15 Dec 2026 12:45:00 GMT'
    const start = await readCiStart(github, REPO, pr)
    expect(start.suites).toHaveLength(150)
    expect(start.suites.at(-1)).toEqual({ app: 'github-actions', status: 'queued', checkRuns: 1 })
    expect(start.pendingStatuses).toEqual(['ci/jenkins'])
    // The latest push of this head, after the pull request opened but before it was marked ready.
    expect(start.headSince).toBe('2026-12-15T12:40:00Z')
    // GitHub's time, from the Date header of its responses.
    expect(start.readAt).toBe(Date.parse('2026-12-15T12:45:00Z'))
  })

  test('no push of the head leaves its arrival unknown; an unreadable timeline or suite list throws', async () => {
    const unpushed = fakeGitHub(pullRequest(), undefined, 'ficusagent', 'stale', {}, { pushes: [] })
    expect((await readCiStart(unpushed.github, REPO, pr)).headSince).toBeUndefined()
    const suites = fakeGitHub(pullRequest(), undefined, 'ficusagent', 'stale', {}, { suitesUnreadable: true })
    await expect(readCiStart(suites.github, REPO, pr)).rejects.toThrow('Bad Gateway')
    const fake = fakeGitHub(pullRequest())
    const noTimeline: GitHubRequest = async <T>(method: string, path: string, body?: any): Promise<T> =>
      body?.query?.includes('timelineItems')
        ? ({ data: { repository: { pullRequest: null } } } as T)
        : fake.github(method, path, body)
    await expect(readCiStart(noTimeline, REPO, pr)).rejects.toThrow('Could not read the timeline of pull request 42')
  })

  test('a response without its suite or status list throws instead of reading as empty', async () => {
    for (const key of ['check-suites', 'status']) {
      const fake = fakeGitHub(pullRequest())
      const github: GitHubRequest = async <T>(method: string, path: string, body?: any): Promise<T> =>
        path.includes(`/commits/${HEAD}/${key}?`) ? ({ total_count: 0 } as T) : fake.github(method, path, body)
      await expect(readCiStart(github, REPO, pr)).rejects.toThrow(
        `/commits/${HEAD}/${key} returned no ${key === 'status' ? 'statuses' : 'check_suites'} list`
      )
    }
  })
})
