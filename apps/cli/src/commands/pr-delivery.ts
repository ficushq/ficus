/**
 * `ficus pr merge`: the one supported way for a delivery agent to enable auto-merge or merge an
 * auto-merge flow's pull request.
 *
 * `gh pr merge --auto` merges at once when the pull request is already mergeable (merge state
 * CLEAN), which repeatedly merged heads nobody had approved. This command never does that by
 * accident. It reads the pull request live and the stream's flow, then:
 *
 * - merges a CLEAN pull request only when CI is green on the head, or the repository has no PR CI
 *   there (no check passed, failed or is pending, the base branch requires no status check, no check
 *   suite or commit status on the head is still starting or running or ended without a passing
 *   result, and the head has been on the pull request for the settling window by GitHub's clock, so
 *   CI that has not registered yet, or failed to start, is not read as none), and
 *   the approval policy allows it: every internal review step
 *   (run by an agent other than the one whose work it approves) approved this exact head (Core
 *   records the head a result was submitted at), or a reviewer with write access approved this exact
 *   head on GitHub after it was pushed (the only basis for flows without a review step; GitHub moves an
 *   older approval onto a head merged in from the base, which never counts);
 * - queues native auto-merge (GraphQL `enablePullRequestAutoMerge`, which GitHub refuses on a CLEAN
 *   pull request instead of merging it) while the pull request is not yet mergeable, but only when
 *   that same approval already holds, or, for a flow without a review step, when GitHub still
 *   requires an approval it does not have and the base's rules dismiss stale approvals or require
 *   approval of the latest push (GitHub checks the head only when queueing, so a later push would
 *   otherwise ride an approval of this one);
 * - checks an auto-merge that is already queued the same way, and says to disable it when it no
 *   longer holds;
 * - otherwise refuses with the reason and leaves the pull request untouched.
 *
 * Always the merge-commit method, checked against the head the caller validated, never administrator
 * powers. Dependabot's exception path is not handled here.
 */
import { canonicalCompletionMode, workflowDelegationRequester, type WorkflowRun } from '@ficus/shared'
import type { GitHubRequest } from './pr'
import { GitHubError } from './pr'

const SHA = /^[0-9a-f]{40}$/

/** Merge states in which GitHub would merge at once instead of queueing auto-merge. */
export const MERGEABLE_NOW = new Set(['CLEAN', 'HAS_HOOKS'])
/** Merge states in which native auto-merge waits for GitHub to require what is still missing. */
const QUEUEABLE = new Set(['BLOCKED', 'BEHIND'])
const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
/**
 * GitHub marks an idle app's check suite stale once it has stayed incomplete for 14 days; only a
 * GitHub Actions suite that ended stale counts as CI that did not run.
 */
const IDLE_CONCLUSION = 'STALE'
/** GitHub's review decision when the base requires an approving review the head does not have. */
const REVIEW_REQUIRED = 'REVIEW_REQUIRED'
const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write'])
/**
 * How long a head must have been on the pull request before a head with no checks counts as having no
 * PR CI: GitHub creates check suites and Actions runs a little after a push, sometimes minutes later.
 */
export const NO_PR_CI_SETTLE_MS = 5 * 60_000
/** The app whose check suites are GitHub Actions workflow runs: one not yet complete is CI starting. */
const ACTIONS_APP = 'github-actions'
/** What a required_status_checks ruleset rule that names no check is reported as. */
const UNNAMED_REQUIRED_CHECK = '(a ruleset rule that requires status checks without naming any)'

export interface LiveReview {
  author: string
  /** Bots and apps never count as a required reviewer. */
  isBot: boolean
  state: string
  commit?: string
  /** When the review was submitted; GitHub can rebind its commit to a head pushed after this. */
  submittedAt?: string
}

export interface LiveCheck {
  name: string
  /** COMPLETED, IN_PROGRESS, QUEUED, … for check runs; PENDING, SUCCESS, … for statuses. */
  status: string
  /** Check-run conclusion or status state; absent while a check runs. */
  conclusion?: string
}

export interface LivePullRequest {
  id: string
  number: number
  url: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  isDraft: boolean
  author?: string
  baseRefName: string
  headRefName: string
  headRefOid: string
  /** A pull request from a fork; never this stream's delivery. */
  isCrossRepository: boolean
  mergeStateStatus: string
  /**
   * GitHub's review decision: null when the base requires no approving review, REVIEW_REQUIRED while
   * a required approval is missing, APPROVED once enough approvals count (retained ones included).
   */
  reviewDecision: string | null
  autoMerge?: { mergeMethod: string }
  reviews: LiveReview[]
  /** Combined state of every check on the head, or undefined when none has reported. */
  checksState?: string
  checks: LiveCheck[]
  /** The check rollup read belonged to another commit than the head, so the head's checks are unknown. */
  checksUnread?: boolean
}

export interface MergeFacts {
  pr: LivePullRequest
  /** The head the caller validated and wants merged. */
  expectedHead: string
  flow: Pick<WorkflowRun, 'status' | 'definition' | 'attempts'> & {
    /** Which agent ran each attempt, by attempt id, as the run API reports it. */
    attemptAgents: Record<string, string>
  }
  /** What the stream binds: its base and branch, and the delivery pull request number when bound. */
  stream: { baseBranch?: string; branch?: string; changeRequestNumber?: number }
  allowAutoMerge: boolean
  /** Write-level permission per human approver login. */
  writeAccess: Record<string, boolean>
  /** The login of the credential running the command, which never counts as an approver. */
  callerLogin?: string
  /**
   * Whether the base branch's rules make GitHub require an approval of the latest push (stale
   * approvals dismissed on push, or last-push approval required); undefined when they could not be
   * read. Queueing with no approval of this head relies on it.
   */
  freshApprovalRequired?: boolean
  /**
   * The status checks the base branch's rules and classic branch protection require, read only when
   * the head has no PR CI; undefined when they were not or could not be read. A CLEAN merge without
   * PR CI needs it read and empty.
   */
  requiredStatusChecks?: string[]
  /**
   * When the head was last pushed to the pull request's branch (the repository activity's push
   * timestamp), read only when GitHub reports a human approval on the head; undefined when it was not
   * or could not be read. A GitHub approval of the head counts only when submitted after it.
   */
  headPushedAt?: string
  /**
   * Whether CI is starting on the head, read only when a CLEAN head has no PR CI and the base requires
   * no status check; undefined when it was not or could not be read. A merge without PR CI needs it.
   */
  ciStart?: CiStart
}

/** What GitHub shows of CI starting on a head that has no check result yet. */
export interface CiStart {
  /**
   * Every check suite on the head, with its app, status, conclusion (once complete) and how many
   * check runs it has.
   */
  suites: Array<{ app: string; status: string; conclusion?: string; checkRuns: number }>
  /** Commit statuses on the head that are still pending. */
  pendingStatuses: string[]
  /**
   * When the head last arrived on the pull request: the later of its push to the branch, the pull
   * request's creation and its latest reopen, ready-for-review, force push or base change. Undefined
   * when Ficus could not show when the head was pushed.
   */
  headSince?: string
  /**
   * When these facts were read, in milliseconds since the epoch, by GitHub's clock (the Date header of
   * its responses), so a local clock running ahead cannot shorten the settling window. Undefined when
   * GitHub's time could not be read.
   */
  readAt?: number
}

export type MergeDecision =
  | { action: 'queue'; reasons: string[] }
  | {
      action: 'merge'
      basis: string
      /** `passed`: CI ran and is green on the head. `no-pr-ci`: the repository runs no PR CI there. */
      ci: 'passed' | 'no-pr-ci'
      reasons: string[]
    }
  | { action: 'none'; reasons: string[] }
  | { action: 'refuse'; reasons: string[] }

type FlowFacts = MergeFacts['flow']
type Attempt = WorkflowRun['attempts'][number]

/** Steps a declared (not delegation-added) `returnTo` outcome of `stepId` sends work back to. */
function declaredReturnTargets(definition: WorkflowRun['definition'], stepId: string): string[] {
  const step = definition.steps.find((entry) => entry.id === stepId)
  if (step?.kind !== 'agent') return []
  return Object.values(step.outcomes)
    .filter((outcome): outcome is { returnTo: string } => 'returnTo' in outcome)
    .map((outcome) => outcome.returnTo)
    .filter((target) => !workflowDelegationRequester(definition, target))
}

/**
 * The flow's internal review steps. A review step checks someone else's work: it is an agent step
 * that can send work back (a declared `returnTo`, not one a delegation added) to a step run by a
 * different participant, and no step sends work back to it. So the engineer's `implement` is never
 * a review step, not after a delegation and not with its own `redesign-needed` return: the review
 * step returns work to it.
 */
export function reviewStepIds(definition: WorkflowRun['definition']): string[] {
  const agentSteps = definition.steps.filter((step) => step.kind === 'agent')
  const returnedTo = new Set(agentSteps.flatMap((step) => declaredReturnTargets(definition, step.id)))
  return agentSteps
    .filter((step) => {
      if (returnedTo.has(step.id) || workflowDelegationRequester(definition, step.id)) return false
      return declaredReturnTargets(definition, step.id).some((target) => {
        const other = definition.steps.find((entry) => entry.id === target)
        return other?.kind === 'agent' && other.participant !== step.participant
      })
    })
    .map((step) => step.id)
}

/** The latest finished attempt of each review step that has decided, in attempt order. */
function latestPerReviewStep(flow: Pick<FlowFacts, 'definition' | 'attempts'>) {
  const latest = new Map<string, Attempt>()
  const steps = new Set(reviewStepIds(flow.definition))
  for (const attempt of [...flow.attempts].sort((a, b) => a.id - b.id))
    if (steps.has(attempt.stepId) && (attempt.status === 'completed' || attempt.status === 'returned'))
      latest.set(attempt.stepId, attempt)
  return [...latest.values()].sort((a, b) => a.id - b.id)
}

/** Whether the agent that ran `review` also ran a step it reviews: that is self-approval, not review. */
function reviewedOwnWork(flow: FlowFacts, review: Attempt): boolean {
  const reviewer = flow.attemptAgents[String(review.id)]
  if (!reviewer) return true
  const reviewed = new Set(declaredReturnTargets(flow.definition, review.stepId))
  return flow.attempts.some(
    (attempt) => reviewed.has(attempt.stepId) && flow.attemptAgents[String(attempt.id)] === reviewer
  )
}

/**
 * The work a review attempt approved: the latest completed attempt, finished before it, of a step it
 * can return work to. A review covers a head only when that work was submitted at the same head by
 * another agent, so a step that merely declares a return (a worker sending work back to design)
 * never approves its own head, and a reviewer that pushes its own fix does not approve that fix.
 */
function reviewedWork(flow: FlowFacts, review: Attempt): Attempt | undefined {
  const targets = new Set(declaredReturnTargets(flow.definition, review.stepId))
  return flow.attempts
    .filter((attempt) => targets.has(attempt.stepId) && attempt.status === 'completed' && attempt.id < review.id)
    .sort((a, b) => a.id - b.id)
    .at(-1)
}

/**
 * Whether a finished review attempt approved: it completed through an outcome named as an approval
 * (`approved` in the bundled presets) that does not send work back. Any other forward outcome, such
 * as an escalation, is not an approval.
 */
function approved(flow: FlowFacts, attempt: Attempt): boolean {
  if (attempt.status !== 'completed' || !attempt.outcome || !/^approv/i.test(attempt.outcome)) return false
  const step = attempt.step ?? flow.definition.steps.find((entry) => entry.id === attempt.stepId)
  const transition = step?.outcomes[attempt.outcome]
  return !!transition && !('returnTo' in transition)
}

/**
 * Whether the reviewing agent itself submitted `head` before its review: then the head is its own
 * work (for example a redesign bounce, where the reviewed step recorded a head the reviewer had
 * already pushed), not someone else's. This also refuses the rare pushback round in which a reviewer
 * that requested changes at a head approves that same head unchanged; GitHub approval still works.
 */
function reviewerSubmittedHead(flow: FlowFacts, review: Attempt, head: string): boolean {
  const reviewer = flow.attemptAgents[String(review.id)]
  return flow.attempts.some(
    (attempt) =>
      attempt.id < review.id && attempt.headCommit === head && flow.attemptAgents[String(attempt.id)] === reviewer
  )
}

function coversHead(flow: FlowFacts, attempt: Attempt, head: string) {
  const work = reviewedWork(flow, attempt)
  return (
    approved(flow, attempt) &&
    attempt.headCommit === head &&
    !reviewedOwnWork(flow, attempt) &&
    !reviewerSubmittedHead(flow, attempt, head) &&
    !!work &&
    work.headCommit === head
  )
}

/**
 * Whether the flow's internal review covers `head`: every review step that has decided has its
 * latest decision approving at exactly that head, by an agent that did not author the work. With
 * parallel review steps, one step's newer approval cannot hide another step's approval of an older
 * head.
 */
export function internalReviewCovers(flow: FlowFacts, head: string): boolean {
  const latest = latestPerReviewStep(flow)
  return latest.length > 0 && latest.every((attempt) => coversHead(flow, attempt, head))
}

/** Why the internal review does not cover `head`, for a refusal; undefined when it does. */
function internalReviewGap(flow: FlowFacts, head: string): string | undefined {
  const latest = latestPerReviewStep(flow)
  const attempt = latest.filter((entry) => !coversHead(flow, entry, head)).at(-1)
  if (!attempt) return latest.length ? undefined : 'no internal review has finished'
  const label = `the internal review (step ${attempt.stepId}, attempt ${attempt.id})`
  if (attempt.status !== 'completed') return `the latest decision of ${label} requested changes`
  if (!approved(flow, attempt))
    return `the latest decision of ${label} was ${attempt.outcome ?? 'unrecorded'}, not an approval`
  if (reviewedOwnWork(flow, attempt))
    return `${label} was run by the agent whose work it reviews, or Ficus cannot tell who ran it`
  if (!attempt.headCommit) return `Ficus recorded no head for ${label}, so it cannot show it covered this head`
  if (attempt.headCommit === head && reviewerSubmittedHead(flow, attempt, head))
    return `the agent that ran ${label} had itself submitted this head earlier, so it reviewed its own work`
  const work = reviewedWork(flow, attempt)
  if (attempt.headCommit === head && !work)
    return `${label} has no earlier completed work to review, so it approved nothing but itself`
  if (attempt.headCommit === head && work && work.headCommit !== head)
    return `${label} approved ${short(head)}, but the work it reviewed (step ${work.stepId}, attempt ${work.id}) was submitted at ${work.headCommit ? short(work.headCommit) : 'no recorded head'}, so nobody else's work at this head was reviewed`
  return `${label} approved ${short(attempt.headCommit)}, not this head`
}

/** Each human reviewer's standing review: their latest approval, change request or dismissal. */
export function standingReviews(reviews: LiveReview[]): LiveReview[] {
  const standing = new Map<string, LiveReview>()
  for (const review of reviews) {
    if (review.isBot) continue
    if (review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED' || review.state === 'DISMISSED')
      standing.set(review.author, review)
  }
  return [...standing.values()]
}

/**
 * Standing human approvals GitHub reports on exactly `head`, other than by the pull request's author
 * and the account running the command. GitHub can report an approval on a head it never saw: after a
 * merge from the base that leaves the diff unchanged, it moves the approval's commit to the new head.
 * Only `approvedAfterPush` shows the reviewer saw the head.
 */
export function exactHeadApprovals(
  pr: Pick<LivePullRequest, 'reviews' | 'author'>,
  head: string,
  callerLogin?: string
): LiveReview[] {
  return standingReviews(pr.reviews).filter(
    (review) =>
      review.state === 'APPROVED' &&
      review.commit === head &&
      review.author !== pr.author &&
      review.author !== callerLogin
  )
}

/**
 * Whether `review` was submitted after the head was pushed (`headPushedAt`), so the reviewer can have
 * seen it. An unknown push or submission time is never after.
 */
export function approvedAfterPush(review: Pick<LiveReview, 'submittedAt'>, headPushedAt: string | undefined): boolean {
  const pushed = headPushedAt ? Date.parse(headPushedAt) : Number.NaN
  const submitted = review.submittedAt ? Date.parse(review.submittedAt) : Number.NaN
  return !Number.isNaN(pushed) && !Number.isNaN(submitted) && submitted > pushed
}

/**
 * Human approvers whose standing review approves exactly `head` and was submitted after the head was
 * pushed, other than the pull request's author and the account running the command.
 */
export function exactHeadApprovers(
  pr: Pick<LivePullRequest, 'reviews' | 'author'>,
  head: string,
  headPushedAt: string | undefined,
  callerLogin?: string
): string[] {
  return exactHeadApprovals(pr, head, callerLogin)
    .filter((review) => approvedAfterPush(review, headPushedAt))
    .map((review) => review.author)
}

function short(sha: string | undefined) {
  return sha ? sha.slice(0, 12) : 'none'
}

/**
 * Whether every check on the head finished without failing; skips are listed, not counted as passes.
 * `noPrCi` is true when nothing ran as CI: no check passed, failed or is pending, and every reported
 * check (if any) was skipped or neutral. Then only `decideMerge`, with the base's required status
 * checks, can decide a merge needs no CI.
 */
export function checksGreen(pr: Pick<LivePullRequest, 'checks' | 'checksState' | 'checksUnread'>): {
  green: boolean
  noPrCi: boolean
  detail: string
} {
  if (pr.checksUnread)
    return { green: false, noPrCi: false, detail: "the head's checks could not be read; run this again shortly" }
  if (pr.checks.length === 0 && (!pr.checksState || pr.checksState === 'SUCCESS'))
    return { green: false, noPrCi: true, detail: 'no CI check has reported on this head yet' }
  if (!pr.checksState) return { green: false, noPrCi: false, detail: 'no CI check has reported on this head yet' }
  const pending = pr.checks.filter((check) => !check.conclusion)
  const failing = pr.checks.filter((check) => check.conclusion && !PASSING_CONCLUSIONS.has(check.conclusion))
  const skipped = pr.checks.filter((check) => check.conclusion === 'SKIPPED')
  const succeeded = pr.checks.filter((check) => check.conclusion === 'SUCCESS')
  if (failing.length)
    return {
      green: false,
      noPrCi: false,
      detail: `failing checks: ${failing.map((check) => `${check.name} (${check.conclusion})`).join(', ')}`,
    }
  if (pending.length || pr.checksState !== 'SUCCESS')
    return {
      green: false,
      noPrCi: false,
      detail: `checks still running: ${pending.map((check) => check.name).join(', ') || `combined state ${pr.checksState}`}`,
    }
  if (!succeeded.length)
    return {
      green: false,
      noPrCi: true,
      detail: 'no check on this head succeeded (skipped and neutral checks are not passes)',
    }
  return {
    green: true,
    noPrCi: false,
    detail: `all ${pr.checks.length - skipped.length} checks that ran passed${skipped.length ? `; skipped, not counted as passes: ${skipped.map((check) => check.name).join(', ')}` : ''}`,
  }
}

/**
 * Whether CI may still be starting on a head that has no check result: a refusal reason, or the idle
 * suites the merge ignores. A suite not yet complete blocks when it is a GitHub Actions run or already
 * has a check run. A suite from another app with no check run blocks only inside the settling window:
 * GitHub creates one for every app with checks permission, and an app that never runs anything leaves
 * it queued forever, so after the window it is an idle app, not CI. A complete suite that concluded
 * anything but success, neutral or skipped always blocks: a GitHub Actions run that failed to start
 * (startup_failure, an invalid workflow file) or waits for approval (action_required) has no check run,
 * so nothing shows in the rollup, but the repository does have PR CI and it did not run.
 */
export function ciStartGap(
  start: CiStart | undefined,
  head: string
): { refusal: string; idle?: undefined } | { refusal?: undefined; idle: string[] } {
  const prefix = `CI may not have started yet on ${head}`
  if (!start)
    return {
      refusal: `${prefix}: its check suites or commit statuses could not be read, so Ficus cannot show the repository has no PR CI. Run this again shortly.`,
    }
  const unfinished = start.suites.filter((suite) => suite.status.toLowerCase() !== 'completed')
  const running = unfinished.filter((suite) => suite.app === ACTIONS_APP || suite.checkRuns > 0)
  const describe = (suite: CiStart['suites'][number]) =>
    `${suite.app} (${(suite.status.toLowerCase() === 'completed' ? (suite.conclusion ?? 'no conclusion') : suite.status).toLowerCase()}, ${suite.checkRuns} check run${suite.checkRuns === 1 ? '' : 's'})`
  const notRun = start.suites.filter((suite) => {
    if (suite.status.toLowerCase() !== 'completed') return false
    const conclusion = suite.conclusion?.toUpperCase()
    if (conclusion && PASSING_CONCLUSIONS.has(conclusion)) return false
    return !(conclusion === IDLE_CONCLUSION && suite.app !== ACTIONS_APP)
  })
  if (notRun.length)
    return {
      refusal: `CI did not run on ${head}: check suites on the head finished without a passing result, so the repository has PR CI that produced no check result here: ${notRun.map(describe).join(', ')}. Fix what stopped it (for a GitHub Actions startup_failure, the workflow file; for action_required, approve the run), then run this again.`,
    }
  if (running.length)
    return {
      refusal: `${prefix}, or it is still running: check suites on the head are not complete: ${running.map(describe).join(', ')}. Wait for them and run this again.`,
    }
  if (start.pendingStatuses.length)
    return {
      refusal: `${prefix}, or it is still running: commit statuses on the head are pending: ${start.pendingStatuses.join(', ')}. Wait for them and run this again.`,
    }
  const since = start.headSince ? Date.parse(start.headSince) : Number.NaN
  if (Number.isNaN(since))
    return {
      refusal: `${prefix}: Ficus could not show when the head was pushed to the pull request's branch, so it cannot tell whether CI has had time to register. Run this again shortly.`,
    }
  if (start.readAt === undefined || Number.isNaN(start.readAt))
    return {
      refusal: `${prefix}: GitHub's current time could not be read, so Ficus cannot tell how long the head has been on the pull request. Run this again shortly.`,
    }
  const age = start.readAt - since
  if (age < NO_PR_CI_SETTLE_MS) {
    const waiting = unfinished.length
      ? `; check suites still waiting to start: ${unfinished.map(describe).join(', ')}`
      : ''
    return {
      refusal: `${prefix}: the head arrived on the pull request ${Math.max(0, Math.round(age / 1000))} seconds ago (${start.headSince}), and a head with no checks counts as having no PR CI only ${NO_PR_CI_SETTLE_MS / 60_000} minutes after that${waiting}. Run this again after ${new Date(since + NO_PR_CI_SETTLE_MS).toISOString()}.`,
    }
  }
  return { idle: unfinished.map(describe) }
}

/** The policy, applied to live facts. Pure, so every branch is testable without GitHub. */
export function decideMerge(facts: MergeFacts): MergeDecision {
  const { pr, expectedHead, flow, stream } = facts
  const untouched = 'The pull request was left untouched.'
  const refuse = (...reasons: string[]): MergeDecision => {
    // While auto-merge is queued, GitHub can still merge whatever this refusal is about.
    const queued =
      pr.autoMerge && !reasons.some((reason) => reason.includes('--disable-auto'))
        ? [
            `Native auto-merge is queued on this pull request; disable it now (gh pr merge ${pr.number} --disable-auto) so GitHub cannot merge it meanwhile.`,
          ]
        : []
    return { action: 'refuse', reasons: [...reasons, ...queued, untouched] }
  }

  const mode = canonicalCompletionMode(flow.definition.completion.mode)
  if (mode !== 'auto-merge')
    return refuse(
      `This flow's delivery policy is ${mode}, not auto-merge, so merging is left to a person unless the delivery instructions' explicit human authorization applies.`
    )
  if (flow.status !== 'completion-ready')
    return refuse(`The flow is ${flow.status}, not completion-ready: finish every step and review before delivery.`)
  if (!facts.allowAutoMerge)
    return refuse(
      'The squad policy metadata.policies.allowAutoMerge is not true, so leave the pull request for a person to merge.'
    )
  if (pr.state === 'MERGED') return { action: 'none', reasons: [`Pull request ${pr.number} is already merged.`] }
  if (pr.state !== 'OPEN') return refuse(`Pull request ${pr.number} is ${pr.state.toLowerCase()}.`)
  if (pr.isDraft)
    return refuse('The pull request is a draft: mark it ready for review once CI is green, then run this again.')
  if (!stream.baseBranch || !stream.branch)
    return refuse(
      'This stream records no base branch or branch (metadata.git.baseBranch and metadata.git.branch), so the pull request cannot be matched to it.'
    )
  if (stream.changeRequestNumber === undefined)
    return refuse(
      `This stream has no bound delivery pull request (codeHost.changeRequest), so pull request ${pr.number} cannot be matched to it; bind it first.`
    )
  if (stream.changeRequestNumber !== pr.number)
    return refuse(`This stream's delivery pull request is ${stream.changeRequestNumber}, not ${pr.number}.`)
  if (pr.isCrossRepository) return refuse("The pull request comes from a fork, so it is not this stream's delivery.")
  if (pr.baseRefName !== stream.baseBranch)
    return refuse(`The pull request targets ${pr.baseRefName}, but this stream's base branch is ${stream.baseBranch}.`)
  if (pr.headRefName !== stream.branch)
    return refuse(`The pull request's head branch is ${pr.headRefName}, but this stream's branch is ${stream.branch}.`)
  if (pr.headRefOid !== expectedHead)
    return refuse(
      `The pull request's head is ${pr.headRefOid}, not the validated head ${expectedHead}. New commits need tracked rework and review again.`
    )
  const changesRequested = standingReviews(pr.reviews).filter((review) => review.state === 'CHANGES_REQUESTED')
  if (changesRequested.length)
    return refuse(
      `${changesRequested.map((review) => review.author).join(', ')} requested changes; route them to tracked rework first.`
    )
  if (pr.autoMerge && pr.autoMerge.mergeMethod !== 'MERGE')
    return refuse(
      `Native auto-merge is enabled with the ${pr.autoMerge.mergeMethod} method; disable it (gh pr merge ${pr.number} --disable-auto) and run this again to use merge commits.`
    )

  const hasReviewSteps = reviewStepIds(flow.definition).length > 0
  const onHead = exactHeadApprovals(pr, expectedHead, facts.callerLogin).filter(
    (review) => facts.writeAccess[review.author]
  )
  const approvers = onHead
    .filter((review) => approvedAfterPush(review, facts.headPushedAt))
    .map((review) => review.author)
  // Approvals GitHub reports on this head that cannot be shown to have seen it.
  const stale = onHead.filter((review) => !approvedAfterPush(review, facts.headPushedAt))
  const reviewedHere = hasReviewSteps && internalReviewCovers(flow, expectedHead)
  const basis = approvers.length
    ? `approved on GitHub by ${approvers.join(', ')} on the exact head`
    : reviewedHere
      ? `every internal review step (${latestPerReviewStep(flow)
          .map((attempt) => `${attempt.stepId} attempt ${attempt.id}`)
          .join(', ')}) approved the exact head`
      : undefined
  const earlier = standingReviews(pr.reviews)
    .filter((entry) => entry.state === 'APPROVED' && !stale.includes(entry))
    .map((entry) => `${entry.author} on ${short(entry.commit)}`)
  const staleText = stale
    .map((review) => `${review.author} (submitted ${review.submittedAt ?? 'at an unknown time'})`)
    .join(', ')
  const staleGap = !stale.length
    ? undefined
    : facts.headPushedAt && !Number.isNaN(Date.parse(facts.headPushedAt))
      ? `GitHub reports the approval by ${staleText} on ${expectedHead}, but that head was pushed at ${facts.headPushedAt}, after the approval, so the reviewer never saw it (GitHub moves an approval to a head merged in from the base when the diff is unchanged)`
      : `GitHub reports the approval by ${staleText} on ${expectedHead}, but Ficus could not read when that head was pushed to the pull request's branch, so it cannot show the approval came after it`
  const github = staleGap
    ? `no GitHub approval of this exact head counts: ${staleGap}${earlier.length ? ` (other approvals seen: ${earlier.join(', ')})` : ''}`
    : earlier.length
      ? `no GitHub approval of this exact head counts (approvals seen: ${earlier.join(', ')}; an approval counts only on this head, submitted after it was pushed, by a reviewer with write access other than the author and this credential)`
      : 'no reviewer with write access approved it on GitHub'
  const missing = hasReviewSteps
    ? `${internalReviewGap(flow, expectedHead) ?? 'the internal review does not cover it'}, and ${github}`
    : `this flow has no internal review step and ${github}`
  const reReview = stale.length
    ? `request a re-review from ${stale.map((review) => review.author).join(', ')} so they approve ${expectedHead} itself`
    : undefined
  const next = hasReviewSteps
    ? `Request tracked rework so the review step reviews this head, or ${reReview ?? 'ask the required reviewer to approve it'}, then run this again.`
    : reReview
      ? `${reReview.charAt(0).toUpperCase()}${reReview.slice(1)}, then run this again.`
      : 'Ask the required reviewer to approve this exact head, then run this again.'

  /**
   * Whether GitHub may be left to merge this head later. The approval the CLEAN path needs already
   * holds, or, without an internal review, GitHub itself still requires an approval it does not
   * have: then only an approval of this head can release the merge. Otherwise a retained approval
   * of an earlier commit, or a base that requires checks but no review, would merge an unapproved
   * head as soon as CI passes.
   */
  const mayQueue = (): string | undefined => {
    // GitHub checks the head only when queueing. Unless the base makes it require an approval of the
    // latest push, a later push would merge on an approval of this head, whatever approved it.
    if (facts.freshApprovalRequired !== true)
      return facts.freshApprovalRequired === undefined
        ? `The base branch's rules could not be read to show GitHub requires an approval of the latest push, so a queued auto-merge could merge a later push on an approval of ${expectedHead}.`
        : `The base branch neither dismisses stale approvals on push nor requires approval of the latest push, so a queued auto-merge would merge any later push on an approval of ${expectedHead}${basis ? '' : ` (and nobody approved it yet: ${missing})`}.`
    if (basis) return undefined
    if (!hasReviewSteps && pr.reviewDecision === REVIEW_REQUIRED) return undefined
    const why =
      pr.reviewDecision === null
        ? 'the base branch does not require an approving review, so GitHub would merge it once CI passes'
        : pr.reviewDecision === 'APPROVED'
          ? `GitHub already counts ${stale.length ? 'an approval submitted before this head was pushed' : 'an approval of another commit'}, so it would merge this head once CI passes`
          : 'GitHub would merge it on any later approval although the internal review has not covered it'
    return `Nobody approved the exact head ${expectedHead} (${missing}), and ${why}.`
  }

  // With the approval but no fresh-approval rule, the merge waits for CLEAN, where it is pinned by sha.
  const waitForClean = `Do not queue it: run this again once the pull request is CLEAN, when the merge itself is pinned to ${expectedHead}.`
  if (pr.autoMerge) {
    const gap = mayQueue()
    if (gap)
      return refuse(
        `Native auto-merge is queued, but it no longer holds: ${gap}`,
        basis
          ? `Disable it now (gh pr merge ${pr.number} --disable-auto), then run this again once the pull request is CLEAN, when the merge itself is pinned to ${expectedHead}.`
          : `Disable it now (gh pr merge ${pr.number} --disable-auto), then ${next.charAt(0).toLowerCase()}${next.slice(1)}`
      )
    return {
      action: 'none',
      reasons: [
        `Native auto-merge is already enabled with the merge-commit method${basis ? ` and ${basis}` : ', and GitHub still requires an approval of this head'}.`,
      ],
    }
  }

  if (QUEUEABLE.has(pr.mergeStateStatus)) {
    const gap = mayQueue()
    if (gap) return refuse(gap, basis ? waitForClean : next)
    return {
      action: 'queue',
      reasons: [
        `The pull request is ${pr.mergeStateStatus}, so native auto-merge is queued; GitHub checked the head was ${expectedHead} when queueing, ${basis ? `${basis}, ` : ''}and merges once its required checks${basis ? '' : ' and a required approval'} pass. It stays queued across later pushes, so disable it (gh pr merge ${pr.number} --disable-auto) before any push.`,
      ],
    }
  }
  if (!MERGEABLE_NOW.has(pr.mergeStateStatus)) {
    const why: Record<string, string> = {
      DIRTY: 'it has merge conflicts: request tracked rework to merge the base branch in',
      DRAFT: 'it is a draft',
      UNSTABLE: 'a check on the head is failing or still running; wait for CI and run this again',
      UNKNOWN: 'GitHub has not finished computing mergeability; run this again shortly',
    }
    return refuse(
      `The pull request's merge state is ${pr.mergeStateStatus}: ${why[pr.mergeStateStatus] ?? 'it can be neither queued nor merged'}.`
    )
  }

  // CLEAN: GitHub would merge now, so the approval policy decides.
  // Without PR CI (nothing passed, failed or is pending, the base requires no status check, nothing is
  // starting on the head and the head has settled), the approval and CLEAN alone decide; the result
  // says so instead of calling CI green.
  const checks = checksGreen(pr)
  let ci: { kind: 'passed' | 'no-pr-ci'; detail: string } = { kind: 'passed', detail: checks.detail }
  if (!checks.green) {
    if (!checks.noPrCi)
      return refuse(`The pull request is CLEAN but CI is not green on ${expectedHead}: ${checks.detail}.`)
    const required = facts.requiredStatusChecks
    if (required === undefined)
      return refuse(
        `The pull request is CLEAN but no CI passed on ${expectedHead} (${checks.detail}), and the base branch's required status checks could not be read, so Ficus cannot show the repository has no PR CI.`
      )
    if (required.length) {
      const named = required.filter((context) => context !== UNNAMED_REQUIRED_CHECK)
      const unnamed = required.includes(UNNAMED_REQUIRED_CHECK)
        ? 'a ruleset rule on the base branch requires status checks without naming any, so Ficus treats the base as running PR CI'
        : undefined
      const requirements = [
        ...(named.length ? [`the base branch requires the status checks ${named.join(', ')}`] : []),
        ...(unnamed ? [unnamed] : []),
      ]
      return refuse(
        `The pull request is CLEAN but CI is not green on ${expectedHead}: ${checks.detail}, and ${requirements.join(', and ')}.`
      )
    }
    const start = ciStartGap(facts.ciStart, expectedHead)
    if (start.refusal !== undefined) return refuse(`The pull request is CLEAN, but ${start.refusal}`)
    const ignored = pr.checks.map((check) => `${check.name} (${check.conclusion})`)
    ci = {
      kind: 'no-pr-ci',
      detail: `the repository has no PR CI on this head (no check ran${ignored.length ? `; only skipped or neutral checks reported: ${ignored.join(', ')}` : ''}, the base branch requires no status check, and nothing started on the head in the ${NO_PR_CI_SETTLE_MS / 60_000} minutes after it arrived${start.idle.length ? `; idle check suites with no check run ignored: ${start.idle.join(', ')}` : ''}), so no CI result was used`,
    }
  }
  if (basis)
    return {
      action: 'merge',
      basis,
      ci: ci.kind,
      reasons: [`The pull request is CLEAN, ${ci.detail}, and ${basis}.`],
    }
  return refuse(
    `The pull request is already CLEAN, so GitHub would merge it at once, but nobody approved the exact head ${expectedHead}: ${missing}.`,
    next
  )
}

const PULL_REQUEST_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
id number url state isDraft author{login} baseRefName headRefName headRefOid isCrossRepository mergeStateStatus
reviewDecision autoMergeRequest{mergeMethod}
latestOpinionatedReviews(first:100){nodes{state submittedAt author{__typename login} commit{oid}}}
commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:100){pageInfo{hasNextPage endCursor} nodes{__typename
... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}}}}`

/** The next page of a head's check rollup, when it has more than one page of checks. */
const ROLLUP_PAGE_QUERY = `query($owner:String!,$name:String!,$oid:GitObjectID!,$after:String!){repository(owner:$owner,name:$name){object(oid:$oid){
... on Commit{statusCheckRollup{contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename
... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}}`

type RollupContext =
  | { __typename: 'CheckRun'; name: string; status: string; conclusion: string | null }
  | { __typename: 'StatusContext'; context: string; state: string }

interface RollupContexts {
  pageInfo?: { hasNextPage: boolean; endCursor: string | null }
  nodes: RollupContext[]
}

interface GraphQLPullRequest {
  id: string
  number: number
  url: string
  state: LivePullRequest['state']
  isDraft: boolean
  author: { login: string } | null
  baseRefName: string
  headRefName: string
  headRefOid: string
  isCrossRepository: boolean
  mergeStateStatus: string
  reviewDecision: string | null
  autoMergeRequest: { mergeMethod: string } | null
  latestOpinionatedReviews: {
    nodes: Array<{
      state: string
      submittedAt: string | null
      author: { __typename: string; login: string } | null
      commit: { oid: string } | null
    }>
  }
  commits: {
    nodes: Array<{
      commit: {
        oid: string
        statusCheckRollup: { state: string; contexts: RollupContexts } | null
      }
    }>
  }
}

export async function graphql<T>(github: GitHubRequest, query: string, variables: Record<string, unknown>): Promise<T> {
  const response = await github<{ data?: T; errors?: Array<{ message: string }> }>('POST', '/graphql', {
    query,
    variables,
  })
  if (response.errors?.length) throw new Error(`GitHub GraphQL: ${response.errors.map((e) => e.message).join('; ')}`)
  if (!response.data) throw new Error('GitHub GraphQL returned no data')
  return response.data
}

export async function readPullRequest(github: GitHubRequest, repo: string, number: number): Promise<LivePullRequest> {
  const [owner, name] = repo.split('/')
  const data = await graphql<{ repository: { pullRequest: GraphQLPullRequest | null } | null }>(
    github,
    PULL_REQUEST_QUERY,
    { owner, name, number }
  )
  const pr = data.repository?.pullRequest
  if (!pr) throw new Error(`No pull request ${number} in ${repo} (or the squad's GitHub account cannot see it)`)
  const head = pr.commits.nodes[0]?.commit
  // The rollup belongs to the last commit; read it only when that commit is the head.
  const rollup = head?.oid === pr.headRefOid ? head.statusCheckRollup : null
  // Read every check, not the first 100, so a head with more is never judged on part of its CI. A
  // failed page throws, so the command refuses.
  const contexts = [...(rollup?.contexts.nodes ?? [])]
  for (let page = rollup?.contexts.pageInfo; page?.hasNextPage;) {
    if (!page.endCursor) throw new Error(`GitHub reported more checks on ${pr.headRefOid} without a page cursor`)
    const next = await graphql<{
      repository: { object: { statusCheckRollup?: { contexts: RollupContexts } | null } | null } | null
    }>(github, ROLLUP_PAGE_QUERY, { owner, name, oid: pr.headRefOid, after: page.endCursor })
    const more = next.repository?.object?.statusCheckRollup?.contexts
    if (!more) throw new Error(`Could not read the remaining checks on ${pr.headRefOid}`)
    contexts.push(...more.nodes)
    page = more.pageInfo
  }
  return {
    id: pr.id,
    number: pr.number,
    url: pr.url,
    state: pr.state,
    isDraft: pr.isDraft,
    ...(pr.author ? { author: pr.author.login } : {}),
    baseRefName: pr.baseRefName,
    headRefName: pr.headRefName,
    headRefOid: pr.headRefOid,
    isCrossRepository: pr.isCrossRepository,
    mergeStateStatus: pr.mergeStateStatus,
    reviewDecision: pr.reviewDecision ?? null,
    ...(pr.autoMergeRequest ? { autoMerge: { mergeMethod: pr.autoMergeRequest.mergeMethod } } : {}),
    reviews: pr.latestOpinionatedReviews.nodes.map((review) => ({
      author: review.author?.login ?? 'ghost',
      isBot: review.author?.__typename !== 'User',
      state: review.state,
      ...(review.commit ? { commit: review.commit.oid } : {}),
      ...(review.submittedAt ? { submittedAt: review.submittedAt } : {}),
    })),
    ...(rollup ? { checksState: rollup.state } : {}),
    ...(head?.oid === pr.headRefOid ? {} : { checksUnread: true }),
    checks: contexts.map((node) =>
      node.__typename === 'CheckRun'
        ? { name: node.name, status: node.status, ...(node.conclusion ? { conclusion: node.conclusion } : {}) }
        : {
            name: node.context,
            status: node.state,
            ...(node.state === 'PENDING' || node.state === 'EXPECTED' ? {} : { conclusion: node.state }),
          }
    ),
  }
}

/**
 * Whether `login` has write, maintain or admin permission on `repo`. Only a 404 (not a collaborator)
 * means no; any other failure throws, so the command refuses instead of guessing.
 */
export async function hasWriteAccess(github: GitHubRequest, repo: string, login: string): Promise<boolean> {
  try {
    const result = await github<{ permission?: string; role_name?: string }>(
      'GET',
      `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`
    )
    return WRITE_PERMISSIONS.has(result.permission ?? '') || WRITE_PERMISSIONS.has(result.role_name ?? '')
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return false
    throw new Error(
      `Could not read ${login}'s permission on ${repo}, so nothing was queued or merged: ${(error as Error).message}`,
      { cause: error }
    )
  }
}

/**
 * The login of the account the credential acts as, which must never count as an approver. A GitHub
 * App installation token has no user (401 or 403); its own reviews are bot reviews, which never count.
 */
/**
 * Whether the base branch's rules require an approval of the latest push: a pull_request rule that
 * requires an approval and dismisses stale approvals on push or requires last-push approval.
 */
export async function readFreshApprovalRequired(github: GitHubRequest, repo: string, base: string): Promise<boolean> {
  const rules = await github<
    Array<{
      type: string
      parameters?: {
        required_approving_review_count?: number
        dismiss_stale_reviews_on_push?: boolean
        require_last_push_approval?: boolean
      } | null
    }>
  >('GET', `/repos/${repo}/rules/branches/${encodeURIComponent(base)}`)
  return rules.some(
    (rule) =>
      rule.type === 'pull_request' &&
      (rule.parameters?.required_approving_review_count ?? 0) > 0 &&
      (rule.parameters?.dismiss_stale_reviews_on_push === true || rule.parameters?.require_last_push_approval === true)
  )
}

/**
 * The status checks the base branch requires, from its rulesets (`required_status_checks` rules)
 * and classic branch protection. Throws when either cannot be read, so the caller refuses instead of
 * assuming none.
 */
export async function readRequiredStatusChecks(github: GitHubRequest, repo: string, base: string): Promise<string[]> {
  const ref = encodeURIComponent(base)
  const [rules, branch] = await Promise.all([
    github<Array<{ type: string; parameters?: { required_status_checks?: Array<{ context: string }> } | null }>>(
      'GET',
      `/repos/${repo}/rules/branches/${ref}`
    ),
    github<{
      protected?: boolean
      protection?: {
        enabled?: boolean
        required_status_checks?: {
          enforcement_level?: string
          contexts?: string[]
          checks?: Array<{ context: string }>
        } | null
      }
    }>('GET', `/repos/${repo}/branches/${ref}`),
  ])
  const required = new Set<string>()
  for (const rule of rules) {
    if (rule.type !== 'required_status_checks') continue
    const contexts = rule.parameters?.required_status_checks ?? []
    if (!contexts.length) required.add(UNNAMED_REQUIRED_CHECK)
    for (const entry of contexts) required.add(entry.context)
  }
  if (branch.protected) {
    if (!branch.protection) throw new Error(`The branch protection of ${base} in ${repo} could not be read`)
    const classic = branch.protection.required_status_checks
    if (classic && classic.enforcement_level !== 'off')
      for (const context of [...(classic.contexts ?? []), ...(classic.checks ?? []).map((check) => check.context)])
        required.add(context)
  }
  return [...required]
}

const PULL_REQUEST_ARRIVALS = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
createdAt timelineItems(last:50,itemTypes:[READY_FOR_REVIEW_EVENT,REOPENED_EVENT,HEAD_REF_FORCE_PUSHED_EVENT,BASE_REF_CHANGED_EVENT]){nodes{
... on ReadyForReviewEvent{createdAt} ... on ReopenedEvent{createdAt} ... on HeadRefForcePushedEvent{createdAt} ... on BaseRefChangedEvent{createdAt}}}}}}`

/**
 * Every page of a REST list that reports `total_count`, 100 at a time, from the array under `key`. A
 * page without that array throws, so an unexpected response is never read as an empty list.
 */
async function allPages<T>(github: GitHubRequest, path: string, key: string): Promise<T[]> {
  const all: T[] = []
  for (let page = 1; ; page++) {
    const result = await github<Record<string, unknown>>(
      'GET',
      `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`
    )
    const entries = result?.[key]
    if (!Array.isArray(entries)) throw new Error(`GitHub GET ${path} returned no ${key} list`)
    all.push(...(entries as T[]))
    const total = typeof result.total_count === 'number' ? result.total_count : all.length
    if (!entries.length || all.length >= total) return all
  }
}

/**
 * When `head` was last pushed to `branch`, from the repository's activity (newest first); undefined
 * when no push, force push or branch creation there left the branch at `head` in the latest 100.
 * Throws when the activity cannot be read.
 */
export async function headPushedAt(
  github: GitHubRequest,
  repo: string,
  branch: string,
  head: string
): Promise<string | undefined> {
  const activity = await github<Array<{ after?: string; timestamp?: string }>>(
    'GET',
    `/repos/${repo}/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=100`
  )
  return activity.find((entry) => entry.after === head)?.timestamp
}

/**
 * What GitHub shows of CI starting on a CLEAN head that has no check result: every check suite on the
 * head, its pending commit statuses, and when the head arrived on the pull request. Throws when the
 * suites, statuses or pull request timeline cannot be read, so the caller refuses; a push time that
 * cannot be read or found leaves `headSince` undefined, and a client that cannot report GitHub's time
 * leaves `readAt` undefined, which refuse too.
 */
export async function readCiStart(
  github: GitHubRequest,
  repo: string,
  pr: Pick<LivePullRequest, 'number' | 'headRefName' | 'headRefOid'>
): Promise<CiStart> {
  const [owner, name] = repo.split('/')
  const head = pr.headRefOid
  const [suites, statuses, arrivals, pushedAt] = await Promise.all([
    allPages<{
      status?: string | null
      conclusion?: string | null
      latest_check_runs_count?: number
      app?: { slug?: string } | null
    }>(github, `/repos/${repo}/commits/${head}/check-suites`, 'check_suites'),
    allPages<{ context: string; state: string }>(github, `/repos/${repo}/commits/${head}/status`, 'statuses'),
    graphql<{
      repository: {
        pullRequest: { createdAt: string; timelineItems: { nodes: Array<{ createdAt?: string }> } } | null
      } | null
    }>(github, PULL_REQUEST_ARRIVALS, { owner, name, number: pr.number }),
    headPushedAt(github, repo, pr.headRefName, head).catch(() => undefined),
  ])
  const readAt = Date.parse(github.serverDate?.() ?? '')
  const timeline = arrivals.repository?.pullRequest
  if (!timeline) throw new Error(`Could not read the timeline of pull request ${pr.number} in ${repo}`)
  const moments = [pushedAt, timeline.createdAt, ...timeline.timelineItems.nodes.map((node) => node.createdAt)]
  const latest = moments
    .filter((moment): moment is string => !!moment && !Number.isNaN(Date.parse(moment)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .at(-1)
  return {
    suites: suites.map((suite) => ({
      app: suite.app?.slug ?? 'unknown app',
      // A suite without a status is not known to be complete.
      status: suite.status ?? 'unknown',
      ...(suite.conclusion ? { conclusion: suite.conclusion } : {}),
      checkRuns: suite.latest_check_runs_count ?? 0,
    })),
    pendingStatuses: statuses.filter((status) => status.state === 'pending').map((status) => status.context),
    // Without the push time, the head may have arrived after every other moment, so nothing is known.
    ...(pushedAt && latest ? { headSince: latest } : {}),
    // GitHub's time from the reads just made, never the local clock.
    ...(Number.isNaN(readAt) ? {} : { readAt }),
  }
}

export async function callerLogin(github: GitHubRequest): Promise<string | undefined> {
  try {
    return (await github<{ login?: string }>('GET', '/user')).login
  } catch (error) {
    if (error instanceof GitHubError && (error.status === 401 || error.status === 403)) return undefined
    throw new Error(`Could not read which GitHub account this credential acts as: ${(error as Error).message}`, {
      cause: error,
    })
  }
}

const ENABLE_AUTO_MERGE = `mutation($id:ID!,$head:GitObjectID!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:MERGE,expectedHeadOid:$head}){pullRequest{autoMergeRequest{mergeMethod enabledAt}}}}`

/**
 * Queue native auto-merge. Unlike `gh pr merge --auto`, the mutation itself never merges: GitHub
 * refuses it on a pull request that became mergeable meanwhile, and nothing changes.
 */
export async function enableAutoMerge(github: GitHubRequest, pr: Pick<LivePullRequest, 'id'>, head: string) {
  await graphql(github, ENABLE_AUTO_MERGE, { id: pr.id, head })
}

/** Merge with a merge commit, refused by GitHub (409) if the head is no longer `head`. No admin bypass exists here. */
export async function mergePullRequest(github: GitHubRequest, repo: string, number: number, head: string) {
  return github<{ sha: string; merged: boolean; message: string }>('PUT', `/repos/${repo}/pulls/${number}/merge`, {
    merge_method: 'merge',
    sha: head,
  })
}

export function parseHead(value: string): string {
  const head = value.trim().toLowerCase()
  if (!SHA.test(head)) throw new Error(`--head must be the full 40-character commit SHA you validated, not ${value}`)
  return head
}
