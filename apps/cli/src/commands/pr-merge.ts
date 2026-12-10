/**
 * `ficus pr merge`: the one supported way for a delivery agent to enable auto-merge or merge an
 * auto-merge flow's pull request.
 *
 * `gh pr merge --auto` merges at once when the pull request is already mergeable (merge state
 * CLEAN), which repeatedly merged heads nobody had approved. This command never does that by
 * accident. It reads the pull request live and the stream's flow, then:
 *
 * - queues native auto-merge (GraphQL `enablePullRequestAutoMerge`, which GitHub refuses on a CLEAN
 *   pull request instead of merging it) while the pull request is not yet mergeable;
 * - merges a CLEAN pull request only when the approval policy allows it: the flow's internal review
 *   approved this exact head (Core records the head a review was submitted at), or a reviewer with
 *   write access approved this exact head on GitHub (the only basis for flows without a review step);
 * - otherwise refuses with the reason and leaves the pull request untouched.
 *
 * Always the merge-commit method, pinned to the head the caller validated, never administrator
 * powers. Dependabot's exception path is not handled here.
 */
import { canonicalCompletionMode, type WorkflowRun } from '@ficus/shared'
import type { GitHubRequest } from './pr'
import { GitHubError } from './pr'

const SHA = /^[0-9a-f]{40}$/

/** Merge states in which GitHub would merge at once instead of queueing auto-merge. */
const MERGEABLE_NOW = new Set(['CLEAN', 'HAS_HOOKS'])
/** Merge states in which native auto-merge waits for GitHub to require what is still missing. */
const QUEUEABLE = new Set(['BLOCKED', 'BEHIND'])
const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write'])

export interface LiveReview {
  author: string
  /** Bots and apps never count as a required reviewer. */
  isBot: boolean
  state: string
  commit?: string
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
  mergeStateStatus: string
  autoMerge?: { mergeMethod: string }
  reviews: LiveReview[]
  /** Combined state of every check on the head, or undefined when none has reported. */
  checksState?: string
  checks: LiveCheck[]
}

export interface MergeFacts {
  pr: LivePullRequest
  /** The head the caller validated and wants merged. */
  expectedHead: string
  flow: Pick<WorkflowRun, 'status' | 'definition' | 'attempts'>
  stream: { baseBranch?: string; branch?: string }
  allowAutoMerge: boolean
  /** Write-level permission per human approver login. */
  writeAccess: Record<string, boolean>
}

export type MergeDecision =
  | { action: 'queue'; reasons: string[] }
  | { action: 'merge'; basis: string; reasons: string[] }
  | { action: 'none'; reasons: string[] }
  | { action: 'refuse'; reasons: string[] }

/** Agent steps that can send work back: the flow's internal review steps. */
export function reviewStepIds(definition: WorkflowRun['definition']): string[] {
  return definition.steps
    .filter((step) => step.kind === 'agent' && Object.values(step.outcomes).some((outcome) => 'returnTo' in outcome))
    .map((step) => step.id)
}

/**
 * The flow's latest internal review decision: the last finished attempt of a review step. A review
 * that requested changes is `returned`; an approving one is `completed` and names the head it was
 * submitted at when Core could read it.
 */
export function latestInternalReview(
  flow: Pick<WorkflowRun, 'definition' | 'attempts'>
): { stepId: string; attemptId: number; approved: boolean; headCommit?: string } | undefined {
  const steps = new Set(reviewStepIds(flow.definition))
  const last = flow.attempts
    .filter((attempt) => steps.has(attempt.stepId) && (attempt.status === 'completed' || attempt.status === 'returned'))
    .sort((a, b) => a.id - b.id)
    .at(-1)
  if (!last) return undefined
  return {
    stepId: last.stepId,
    attemptId: last.id,
    approved: last.status === 'completed',
    ...(last.headCommit ? { headCommit: last.headCommit } : {}),
  }
}

/** The latest finished attempt of each review step that has decided, in attempt order. */
function latestPerReviewStep(flow: Pick<WorkflowRun, 'definition' | 'attempts'>) {
  const latest = new Map<string, WorkflowRun['attempts'][number]>()
  const steps = new Set(reviewStepIds(flow.definition))
  for (const attempt of [...flow.attempts].sort((a, b) => a.id - b.id))
    if (steps.has(attempt.stepId) && (attempt.status === 'completed' || attempt.status === 'returned'))
      latest.set(attempt.stepId, attempt)
  return [...latest.values()].sort((a, b) => a.id - b.id)
}

/**
 * Whether the flow's internal review covers `head`: every review step that has decided has its
 * latest decision approving at exactly that head. With parallel review steps, one step's newer
 * approval cannot hide another step's approval of an older head.
 */
export function internalReviewCovers(flow: Pick<WorkflowRun, 'definition' | 'attempts'>, head: string): boolean {
  const latest = latestPerReviewStep(flow)
  return latest.length > 0 && latest.every((attempt) => attempt.status === 'completed' && attempt.headCommit === head)
}

/** The newest review decision that does not cover `head`, to explain a refusal. */
function uncoveredInternalReview(flow: Pick<WorkflowRun, 'definition' | 'attempts'>, head: string) {
  const attempt = latestPerReviewStep(flow)
    .filter((entry) => !(entry.status === 'completed' && entry.headCommit === head))
    .at(-1)
  return attempt
    ? {
        stepId: attempt.stepId,
        attemptId: attempt.id,
        approved: attempt.status === 'completed',
        ...(attempt.headCommit ? { headCommit: attempt.headCommit } : {}),
      }
    : undefined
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

/** Human approvers whose standing review approves exactly `head`. */
export function exactHeadApprovers(pr: Pick<LivePullRequest, 'reviews' | 'author'>, head: string): string[] {
  return standingReviews(pr.reviews)
    .filter((review) => review.state === 'APPROVED' && review.commit === head && review.author !== pr.author)
    .map((review) => review.author)
}

function short(sha: string | undefined) {
  return sha ? sha.slice(0, 12) : 'none'
}

/** Whether every check on the head finished without failing; skips are listed, not counted as passes. */
export function checksGreen(pr: Pick<LivePullRequest, 'checks' | 'checksState'>): { green: boolean; detail: string } {
  if (pr.checks.length === 0 || !pr.checksState)
    return { green: false, detail: 'no CI check has reported on this head yet' }
  const pending = pr.checks.filter((check) => !check.conclusion)
  const failing = pr.checks.filter((check) => check.conclusion && !PASSING_CONCLUSIONS.has(check.conclusion))
  const skipped = pr.checks.filter((check) => check.conclusion === 'SKIPPED')
  if (failing.length)
    return {
      green: false,
      detail: `failing checks: ${failing.map((check) => `${check.name} (${check.conclusion})`).join(', ')}`,
    }
  if (pending.length || pr.checksState !== 'SUCCESS')
    return {
      green: false,
      detail: `checks still running: ${pending.map((check) => check.name).join(', ') || `combined state ${pr.checksState}`}`,
    }
  return {
    green: true,
    detail: `all ${pr.checks.length - skipped.length} checks that ran passed${skipped.length ? `; skipped, not counted as passes: ${skipped.map((check) => check.name).join(', ')}` : ''}`,
  }
}

/** The policy, applied to live facts. Pure, so every branch is testable without GitHub. */
export function decideMerge(facts: MergeFacts): MergeDecision {
  const { pr, expectedHead, flow, stream } = facts
  const untouched = 'The pull request was left untouched.'
  const refuse = (...reasons: string[]): MergeDecision => ({ action: 'refuse', reasons: [...reasons, untouched] })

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
  if (stream.baseBranch && pr.baseRefName !== stream.baseBranch)
    return refuse(`The pull request targets ${pr.baseRefName}, but this stream's base branch is ${stream.baseBranch}.`)
  if (stream.branch && pr.headRefName !== stream.branch)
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
  if (pr.autoMerge) {
    if (pr.autoMerge.mergeMethod === 'MERGE')
      return { action: 'none', reasons: ['Native auto-merge is already enabled with the merge-commit method.'] }
    return refuse(
      `Native auto-merge is enabled with the ${pr.autoMerge.mergeMethod} method; disable it (gh pr merge ${pr.number} --disable-auto) and run this again to use merge commits.`
    )
  }

  const review = latestInternalReview(flow)
  const reviewedHere = internalReviewCovers(flow, expectedHead)
  const approvers = exactHeadApprovers(pr, expectedHead).filter((login) => facts.writeAccess[login])
  if (QUEUEABLE.has(pr.mergeStateStatus)) {
    // Queueing relies on GitHub requiring an approving review (ficushq/ficus does): auto-merge then
    // waits for one. GitHub keeps approvals of earlier commits, though, so a queued auto-merge would
    // merge this head on one of them as soon as CI passes: the same unapproved merge, only later.
    // In a repository that requires checks but no review, a queued head merges once CI passes.
    const stale = standingReviews(pr.reviews).filter(
      (entry) =>
        entry.state === 'APPROVED' &&
        entry.commit !== expectedHead &&
        entry.author !== pr.author &&
        facts.writeAccess[entry.author]
    )
    if (!reviewedHere && !approvers.length && stale.length)
      return refuse(
        `GitHub still counts the approval by ${stale.map((entry) => `${entry.author} of ${short(entry.commit)}`).join(', ')}, so a queued auto-merge would merge ${expectedHead} once CI passes although nobody approved this head${reviewStepIds(flow.definition).length ? ' and the internal review did not approve it either' : ' and this flow has no internal review step'}.`,
        'Ask the required reviewer to approve this exact head, then run this again.'
      )
    return {
      action: 'queue',
      reasons: [
        `The pull request is ${pr.mergeStateStatus}, so native auto-merge is queued pinned to ${expectedHead}; GitHub merges it only once its required checks and approvals pass.`,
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
  const checks = checksGreen(pr)
  if (!checks.green)
    return refuse(`The pull request is CLEAN but CI is not green on ${expectedHead}: ${checks.detail}.`)
  if (approvers.length)
    return {
      action: 'merge',
      basis: `approved on GitHub by ${approvers.join(', ')} on the exact head`,
      reasons: [`The pull request is CLEAN, ${checks.detail}, and ${approvers.join(', ')} approved ${expectedHead}.`],
    }
  if (review && reviewedHere)
    return {
      action: 'merge',
      basis: `internal review step ${review.stepId} (attempt ${review.attemptId}) approved the exact head`,
      reasons: [
        `The pull request is CLEAN, ${checks.detail}, and the internal review (step ${review.stepId}, attempt ${review.attemptId}) approved ${expectedHead}.`,
      ],
    }
  const earlier = standingReviews(pr.reviews)
    .filter((entry) => entry.state === 'APPROVED')
    .map((entry) => `${entry.author} on ${short(entry.commit)}`)
  const github = earlier.length
    ? `GitHub approvals are on other commits (${earlier.join(', ')})`
    : 'no reviewer with write access approved it on GitHub'
  if (reviewStepIds(flow.definition).length === 0)
    return refuse(
      `The pull request is already CLEAN, so GitHub would merge it at once, but nobody approved the exact head ${expectedHead}: this flow has no internal review step and ${github}.`,
      'Ask the required reviewer to approve this exact head, then run this again.'
    )
  const blocking = uncoveredInternalReview(flow, expectedHead)
  const internal = !blocking
    ? 'no internal review has finished'
    : !blocking.approved
      ? `the latest internal review (step ${blocking.stepId}, attempt ${blocking.attemptId}) requested changes`
      : blocking.headCommit
        ? `the internal review (step ${blocking.stepId}, attempt ${blocking.attemptId}) approved ${short(blocking.headCommit)}, not this head`
        : `Ficus recorded no head for the internal review (step ${blocking.stepId}, attempt ${blocking.attemptId}), so it cannot show it covered this head`
  return refuse(
    `The pull request is already CLEAN, so GitHub would merge it at once, but nobody approved the exact head ${expectedHead}: ${internal}, and ${github}.`,
    'Request tracked rework so the review step reviews this head, or ask the required reviewer to approve it, then run this again.'
  )
}

const PULL_REQUEST_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
id number url state isDraft author{login} baseRefName headRefName headRefOid mergeStateStatus
autoMergeRequest{mergeMethod}
reviews(last:100){nodes{state author{__typename login} commit{oid}}}
commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:100){nodes{__typename
... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}}}}`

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
  mergeStateStatus: string
  autoMergeRequest: { mergeMethod: string } | null
  reviews: {
    nodes: Array<{
      state: string
      author: { __typename: string; login: string } | null
      commit: { oid: string } | null
    }>
  }
  commits: {
    nodes: Array<{
      commit: {
        oid: string
        statusCheckRollup: {
          state: string
          contexts: {
            nodes: Array<
              | { __typename: 'CheckRun'; name: string; status: string; conclusion: string | null }
              | { __typename: 'StatusContext'; context: string; state: string }
            >
          }
        } | null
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
    mergeStateStatus: pr.mergeStateStatus,
    ...(pr.autoMergeRequest ? { autoMerge: { mergeMethod: pr.autoMergeRequest.mergeMethod } } : {}),
    reviews: pr.reviews.nodes.map((review) => ({
      author: review.author?.login ?? 'ghost',
      isBot: review.author?.__typename !== 'User',
      state: review.state,
      ...(review.commit ? { commit: review.commit.oid } : {}),
    })),
    ...(rollup ? { checksState: rollup.state } : {}),
    checks: (rollup?.contexts.nodes ?? []).map((node) =>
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

/** Whether `login` has write, maintain or admin permission on `repo`; false when it cannot be read. */
export async function hasWriteAccess(github: GitHubRequest, repo: string, login: string): Promise<boolean> {
  try {
    const result = await github<{ permission?: string; role_name?: string }>(
      'GET',
      `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`
    )
    return WRITE_PERMISSIONS.has(result.permission ?? '') || WRITE_PERMISSIONS.has(result.role_name ?? '')
  } catch (error) {
    if (error instanceof GitHubError) return false
    throw error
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
