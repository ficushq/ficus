import { githubPullRequestAuthor, githubWorkflowPullRequestAuthor } from '../github/pull-request-author'
import { normalizeDependabot, DEPENDABOT_OUTPUT, DEPENDABOT_ACTIONS } from '../github/dependabot-output'
import { normalizeGitHubFeedback, safeGitHubPath, githubNativeId, githubContentHash } from '../github/feedback-envelope'
import { createHash } from 'node:crypto'
import {
  githubOutputCatalog,
  isGitHubSelfComment,
  type GitHubCommentApp,
  type IntegrationOutputFact,
} from '@ficus/shared'
import type { IntegrationOutputAdapter } from './types'
import { isFicusGitHubAppClientId } from '../github/ficus-app'
import { markLate } from '../github/late'
import { asksToMarkReady, normalizeGitHubChecks } from '../github/checks-output'
import { PULL_REQUEST_CHECKS_EVENT } from '../github/pr-checks'

const outputTitles = Object.fromEntries(githubOutputCatalog.map((event) => [event.output, event.title]))

function record(value: unknown): Record<string, any> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : undefined
}

/**
 * Ficus-authored caveat appended to a single workflow run's notification. Flows are told about CI once
 * per commit (`pull_request.checks_reported`); one run is sent only to a flow that explicitly
 * subscribes to `pull_request.ci_completed`, and says that it is not the overall result.
 */
export const CI_RUN_NOTICE =
  'This is one workflow run, not the pull request’s overall check result: check the current head and every required check before calling CI green. A successful run needs no acknowledgment.'

/**
 * Appended when nothing failed on a draft. The notice reaches the agent that acts next, and only the
 * delivery participant of a completion-ready flow marks its pull request ready, so the sentence names
 * that condition: the text is a pure function of the fact and cannot know the flow's state.
 */
export const CI_DRAFT_NOTICE =
  'The pull request is still a draft. If this flow is at completion-ready, you deliver it: mark the pull request ready for review when your delivery instructions allow it.'

/**
 * Ficus-authored guidance appended to a changes-requested review notification. That notification is
 * what reaches whichever agent owns the rework (the active attempt, or the `changeEventsTo` step at
 * completion-ready), so the reminder lives here once rather than in every delivery prompt. The
 * reviewer login comes from the normalized, format-validated review author, never from review text.
 */
function changesRequestedReReviewGuidance(fact: IntegrationOutputFact): string {
  const data = fact.data
  const number = record(data.pullRequest)?.number
  if (fact.output !== 'pull_request.reviewed' || data.state !== 'changes_requested' || !Number.isSafeInteger(number))
    return ''
  const repository =
    typeof data.repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(data.repository) ? data.repository : ''
  const known = typeof data.actor === 'string' && /^[a-z0-9-]+(?:\[bot\])?$/i.test(data.actor)
  const login = known ? (data.actor as string) : '<reviewer-login>'
  // The REST endpoint, not `gh pr edit --add-reviewer`: older gh releases fail that command on
  // GitHub's Projects (classic) deprecation and request nobody.
  return `Ficus guidance (not part of the GitHub review): once your fixes for this review are pushed and ready for re-review, re-request review from ${known ? login : 'the reviewer who requested changes'} so GitHub notifies them: \`gh api -X POST repos/${repository || '<owner>/<repo>'}/pulls/${number}/requested_reviewers -f 'reviewers[]=${login}'\`.`
}

function githubCommentApp(app: unknown): GitHubCommentApp {
  if (app === null) return 'none'
  return isFicusGitHubAppClientId(record(app)?.client_id) ? 'ficus' : 'other'
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** The adapter describes GitHub facts. It knows nothing about Ficus agents or flow routing. */
export const githubOutputAdapter: IntegrationOutputAdapter = {
  integration: 'github',
  catalog: githubOutputCatalog,
  workStreamBindings(fact) {
    if (fact.output === DEPENDABOT_OUTPUT) return {}
    // Issues are linked through `metadata.tracked`, so only pull requests bind an identity here.
    return {
      'github.repo': { event: 'repository' },
      ...(fact.data.pullRequest ? { 'github.pr.number': { event: 'pullRequest.number' } } : {}),
    }
  },
  workStreamMatch(fact) {
    return fact.output === DEPENDABOT_OUTPUT
      ? { 'alert.externalId': { value: String(record(fact.data.alert)?.externalId ?? '') } }
      : undefined
  },
  trackedResource(fact) {
    const repository = typeof fact.data.repository === 'string' ? fact.data.repository : ''
    if (fact.output === DEPENDABOT_OUTPUT) {
      const alert = record(fact.data.alert)
      if (!alert || !Number.isSafeInteger(alert.number) || !Number.isSafeInteger(fact.data.repositoryId)) return null
      return {
        integration: 'github',
        repository,
        kind: 'dependabot_alert',
        number: alert.number,
        externalId: alert.externalId,
        url: fact.url,
      }
    }
    const pullRequest = record(fact.data.pullRequest)
    const issue = record(fact.data.issue)
    const number = pullRequest?.number ?? issue?.number
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isSafeInteger(number) || number <= 0) return null
    const kind = pullRequest ? 'pull_request' : 'issue'
    return {
      integration: 'github',
      repository,
      kind,
      number,
      url: `https://github.com/${repository}/${kind === 'issue' ? 'issues' : 'pull'}/${number}`,
    }
  },
  shouldNotify(fact, configuration) {
    // Migration-free retirement: durable poll observations/pending deliveries are history,
    // not a backfill queue. A real webhook can still refine the same stored identity.
    if (fact.output === DEPENDABOT_OUTPUT && !DEPENDABOT_ACTIONS.includes(String(fact.data.action))) return false
    return !isGitHubSelfComment(fact, String(record(configuration)?.login ?? ''))
  },
  notificationBody(fact) {
    const reReview = changesRequestedReReviewGuidance(fact)
    if (reReview) return `${fact.body}\n\n${reReview}`
    if (fact.output === 'pull_request.ci_completed') return `${fact.body}\n\n${CI_RUN_NOTICE}`
    if (asksToMarkReady(fact)) return `${fact.body}\n\n${CI_DRAFT_NOTICE}`
    // Feedback and CI already describe the event itself, not the parent resource.
    // Keep their text intact (including edited comments and review-thread links).
    if (
      ![
        'issue.assigned',
        'issue.unassigned',
        'issue.updated',
        'pull_request.review_requested',
        'pull_request.updated',
        'pull_request.closed',
        'pull_request.merged',
      ].includes(fact.output)
    )
      return fact.body
    const resource = githubOutputAdapter.trackedResource?.(fact)
    if (!resource?.url) return fact.body
    const data = fact.data
    // An initial assignment/request can start work without any earlier context.
    if (['issue.assigned', 'pull_request.review_requested'].includes(fact.output) || data.action === 'opened')
      return fact.body.includes(resource.url) ? fact.body : `${fact.body}\n${resource.url}`

    // Stateless presentation also compacts facts retained before this policy existed.
    // Never parse/truncate the canonical body: it remains evidence for rules/audit.
    const state = data.pullRequestState ?? data.state
    const detail = [...new Set([data.action, state].filter(Boolean))].join('; ')
    const head = record(data.pullRequest)?.headSha
    return [
      `${outputTitles[fact.output]}${data.actor ? ` by ${data.actor}` : ''}${detail ? ` (${detail})` : ''}.`,
      data.action === 'edited' ? 'Details edited; view the current title and description at the resource link.' : '',
      head ? `Head: ${head}` : '',
      data.mergeConflict ? 'Merge conflicts need resolution.' : '',
      resource.url,
    ]
      .filter(Boolean)
      .join('\n')
  },
  shouldRefineFact(current, incoming) {
    return (
      current.output === DEPENDABOT_OUTPUT &&
      incoming.output === DEPENDABOT_OUTPUT &&
      current.data.action === 'observed' &&
      DEPENDABOT_ACTIONS.includes(String(incoming.data.action))
    )
  },
  normalize(event) {
    if (event.type === 'dependabot_alert')
      return normalizeDependabot(event).map((fact) => ({
        ...fact,
        github: {
          ...normalizeGitHubFeedback(event, fact),
          ...(event.githubObservation ? { observation: event.githubObservation } : {}),
        },
      }))
    if (event.type === PULL_REQUEST_CHECKS_EVENT) return normalizeGitHubChecks(event)
    const payload = record(event.payload)
    const repository = payload?.repository?.full_name
    if (typeof repository !== 'string' || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) return []
    const repo = repository.toLowerCase()
    const native = record(payload!.pull_request) ?? record(payload!.issue)
    const nestedRepo = native?.base?.repo?.full_name
    if (nestedRepo && (typeof nestedRepo !== 'string' || nestedRepo.toLowerCase() !== repo)) return []
    if (payload!.number !== undefined && native?.number !== undefined && payload!.number !== native.number) return []
    const action = typeof payload!.action === 'string' ? payload!.action : ''
    let output: string
    let item = native
    let numbers = [native?.number]
    if (event.type === 'workflow_run') {
      item = record(payload!.workflow_run)
      if (!item || action !== 'completed') return []
      if (typeof item.conclusion !== 'string' || !/^[a-z0-9_-]+$/.test(item.conclusion)) return []
      output = 'pull_request.ci_completed'
      numbers = Array.isArray(item.pull_requests)
        ? item.pull_requests
            .filter(
              (pr: any) =>
                pr &&
                (!pr.base?.repo?.full_name ||
                  (typeof pr.base.repo.full_name === 'string' && pr.base.repo.full_name.toLowerCase() === repo))
            )
            .map((pr: any) => pr.number)
        : []
    } else if (event.type === 'issues' && native && !native.pull_request) {
      output = action === 'assigned' ? 'issue.assigned' : action === 'unassigned' ? 'issue.unassigned' : 'issue.updated'
    } else if (event.type === 'pull_request') {
      if (!native) return []
      output =
        action === 'review_requested'
          ? 'pull_request.review_requested'
          : action === 'closed'
            ? native.merged
              ? 'pull_request.merged'
              : 'pull_request.closed'
            : 'pull_request.updated'
    } else if (event.type === 'pull_request_review') {
      if (!['submitted', 'edited', 'dismissed'].includes(action)) return []
      output = 'pull_request.reviewed'
      item = record(payload!.review)
    } else if (event.type === 'pull_request_review_comment') {
      if (!['created', 'edited', 'deleted'].includes(action)) return []
      output = 'pull_request.review_comment'
      item = record(payload!.comment)
    } else if (event.type === 'issue_comment' && native) {
      if (!['created', 'edited', 'deleted'].includes(action)) return []
      output = native.pull_request ? 'pull_request.comment' : 'issue.comment'
      item = record(payload!.comment)
    } else return []
    if (!item) return []
    if (action === 'deleted' && ['issue_comment', 'pull_request_review_comment'].includes(event.type)) {
      // Deletion is a terminal native fact, not the deleted author's instructions. Never retain
      // its body, login, parent title, path or other provider prose in an output/review envelope.
      const repositoryId = githubNativeId(payload!.repository.id)
      const nativeId = githubNativeId(item.id)
      const number = native?.number
      const inline = event.type === 'pull_request_review_comment'
      const isPR = inline || !!native?.pull_request
      if (
        event.githubObservation?.kind !== 'webhook' ||
        !repositoryId ||
        !nativeId ||
        !Number.isSafeInteger(number) ||
        number <= 0
      )
        return []
      const url = `https://github.com/${repo}/${isPR ? 'pull' : 'issues'}/${number}#${inline ? 'discussion_r' : 'issuecomment-'}${nativeId}`
      // The signed payload must bind the comment to this repository, parent and native ID.
      if (typeof item.html_url !== 'string' || item.html_url.toLowerCase() !== url) return []
      if (native?.base?.repo?.id !== undefined && githubNativeId(native.base.repo.id) !== repositoryId) return []
      const objectKind = inline ? ('review_comment' as const) : ('issue_comment' as const)
      const contentHash = githubContentHash({ repositoryId, objectKind, nativeId, deleted: true })
      return [
        {
          output,
          version: 1,
          resourceKey: `${repo}#${number}`,
          eventKey: `comment-deleted:${contentHash}`,
          // Only a display clock. GitHub supplies no deletion clock; currentness uses terminality.
          occurredAt: new Date().toISOString(),
          data: {
            repository: repo,
            repositoryId: Number(repositoryId),
            action: 'deleted',
            ...(isPR ? { pullRequest: { number } } : { issue: { number } }),
            projection: 'invalidation',
          },
          subject: 'GitHub comment deleted',
          body: 'GitHub comment deleted.',
          url,
          github: {
            observation: event.githubObservation,
            status: null,
            content: {
              normalizationVersion: 1,
              repositoryId,
              nativeId,
              objectKind,
              providerVersion: null,
              author: null,
              editor: null,
              attribution: 'unknown',
              contentHash,
              byteCount: 0,
              reason: 'comment_deleted',
              delivery: null,
            },
          },
        },
      ]
    }
    const timestamp =
      (output === 'pull_request.reviewed'
        ? item.submitted_at
        : output === 'pull_request.merged'
          ? native?.merged_at
          : output === 'pull_request.closed'
            ? native?.closed_at
            : undefined) ??
      item.updated_at ??
      item.submitted_at ??
      item.completed_at ??
      item.created_at
    if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) return []
    const contentObject = ['issue_comment', 'pull_request_review', 'pull_request_review_comment'].includes(event.type)
    const actor = contentObject ? (item.user?.login ?? '') : (payload!.sender?.login ?? item.user?.login ?? '')
    const url =
      typeof item.html_url === 'string' && item.html_url.startsWith('https://github.com/') ? item.html_url : undefined
    const body = typeof item.body === 'string' ? item.body.slice(0, 24000) : ''
    return [...new Set(numbers)].flatMap((number): IntegrationOutputFact[] => {
      if (!Number.isSafeInteger(number) || number <= 0) return []
      const data = {
        repository: repo,
        ...(output.startsWith('issue.')
          ? { issue: { number, title: String(native?.title ?? '') } }
          : {
              pullRequest: {
                number,
                ...(event.type === 'workflow_run'
                  ? githubWorkflowPullRequestAuthor(item!.pull_requests, number, repo)
                  : githubPullRequestAuthor(native?.user)),
                ...(typeof (native?.head?.sha ?? item!.head_sha) === 'string'
                  ? { headSha: native?.head?.sha ?? item!.head_sha }
                  : {}),
              },
            }),
        assignee: String(payload!.assignee?.login ?? ''),
        // The label an event added or removed; `labels` below are the ones there are now.
        ...(typeof payload!.label?.name === 'string' ? { label: payload!.label.name.slice(0, 100) } : {}),
        action,
        actor: String(actor),
        state: String(item!.conclusion ?? item!.state ?? ''),
        ...(payload!.requested_reviewer?.type
          ? { requestedReviewerType: String(payload!.requested_reviewer.type) }
          : {}),
        ...(typeof native?.head?.ref === 'string' ? { headBranch: native.head.ref } : {}),
        ...(typeof native?.base?.ref === 'string' ? { baseBranch: native.base.ref } : {}),
        // Where the head ref lives: a fork reusing a stream's branch name reports its own repository.
        ...(typeof native?.head?.repo?.full_name === 'string' && /^[\w.-]+\/[\w.-]+$/.test(native.head.repo.full_name)
          ? { headRepository: native.head.repo.full_name.toLowerCase() }
          : {}),
        ...(Array.isArray(native?.requested_reviewers) || Array.isArray(native?.requested_teams)
          ? {
              pendingHumanReview:
                (Array.isArray(native?.requested_reviewers) &&
                  native.requested_reviewers.some((reviewer: any) => reviewer?.type === 'User')) ||
                (Array.isArray(native?.requested_teams) &&
                  native.requested_teams.some((team: any) => typeof team?.slug === 'string' && team.slug.length > 0)),
            }
          : {}),
        ...(typeof native?.updated_at === 'string' && Number.isFinite(Date.parse(native.updated_at))
          ? { snapshotAt: new Date(native.updated_at).toISOString() }
          : {}),
        ...(native && !output.startsWith('issue.')
          ? { pullRequestState: native.merged === true ? 'merged' : String(native.state ?? 'unknown') }
          : {}),
        ...(typeof native?.draft === 'boolean' ? { draft: native.draft } : {}),
        // Whether native auto-merge is enabled on the pull request as of this payload's head.
        // Present only when the payload carries the pull request object (not issue comments or CI).
        ...(native && !output.startsWith('issue.') && 'auto_merge' in native
          ? { autoMerge: !!native.auto_merge && typeof native.auto_merge === 'object' }
          : {}),
        ...(output === 'pull_request.reviewed' && typeof item!.commit_id === 'string'
          ? { reviewedHeadSha: item!.commit_id }
          : {}),
        // The reviewer's relationship to the repository (OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR,
        // NONE, ...), as GitHub reports it on webhook and REST review objects. A fixed enum only.
        ...(output === 'pull_request.reviewed' &&
        typeof item!.author_association === 'string' &&
        /^[A-Z_]{1,40}$/.test(item!.author_association)
          ? { authorAssociation: item!.author_association }
          : {}),
        requestedReviewer: String(payload!.requested_reviewer?.login ?? ''),
        requestedTeam: String(payload!.requested_team?.slug ?? ''),
        actorType: String(contentObject ? (item!.user?.type ?? '') : (payload!.sender?.type ?? item!.user?.type ?? '')),
        // Which app wrote an issue or pull request comment: `none` (a person), `ficus`, or `other`. Ficus writes
        // as the connected account, so this, not the login, separates its own comments from the account
        // owner's. GitHub sends the field (null for a person) on these comments only; absent means unknown.
        ...(event.type === 'issue_comment' && 'performed_via_github_app' in item!
          ? { viaApp: githubCommentApp(item!.performed_via_github_app) }
          : {}),
        labels: Array.isArray(native?.labels)
          ? native.labels.map((label: any) => String(label?.name ?? label)).slice(0, 100)
          : [],
        assignees: Array.isArray(native?.assignees)
          ? native.assignees.map((user: any) => String(user?.login ?? '')).slice(0, 100)
          : [],
        ...(output === 'pull_request.ci_completed'
          ? {
              ci: {
                workflowId: String(item!.workflow_id ?? ''),
                runId: String(item!.id ?? ''),
                runNumber: String(item!.run_number ?? ''),
                runAttempt: String(item!.run_attempt ?? ''),
              },
            }
          : {}),
        ...(output === 'pull_request.review_comment'
          ? { path: safeGitHubPath(item!.path), line: item!.line ?? item!.original_line ?? null }
          : {}),
        ...(typeof native?.mergeable_state === 'string' ? { mergeState: native.mergeable_state } : {}),
        ...(native?.mergeable_state === 'dirty' ? { mergeConflict: true } : {}),
        workflow: String(item!.name ?? ''),
      }
      const ordering =
        output === 'pull_request.ci_completed' &&
        Number.isSafeInteger(item!.run_number) &&
        Number.isSafeInteger(item!.run_attempt)
          ? { key: String(item!.workflow_id ?? item!.name), position: [item!.run_number, item!.run_attempt] }
          : undefined
      const ci = output === 'pull_request.ci_completed'
      const workflow = data.workflow.trim() || 'Workflow'
      const ciDetails = ci
        ? [
            `${workflow}: ${data.state}`,
            [
              'pullRequest' in data && data.pullRequest.headSha ? `Head: ${data.pullRequest.headSha}` : '',
              // No `#`: in Ficus chat `#<n>` is a work stream.
              data.ci?.runNumber ? `Run ${data.ci.runNumber}` : '',
              data.ci?.runAttempt ? `Attempt ${data.ci.runAttempt}` : '',
            ]
              .filter(Boolean)
              .join(' · '),
            url,
          ]
            .filter(Boolean)
            .join('\n')
        : ''
      const fact: IntegrationOutputFact = {
        output,
        version: 1,
        resourceKey: `${repo}#${number}`,
        occurredAt: new Date(timestamp).toISOString(),
        eventKey: digest([
          output,
          repo,
          number,
          action,
          item!.id,
          output === 'pull_request.updated' && action === 'synchronize' ? (native?.head?.sha ?? timestamp) : timestamp,
          data.state,
          data.requestedReviewer,
          data.assignee,
          ordering,
          ...(data.requestedTeam ? [data.requestedTeam] : []),
        ]),
        data,
        subject: ci
          ? `CI ${data.state}: ${repo}#${number} · ${workflow}`
          : `${outputTitles[output]}: ${repo}#${number}`,
        body: ci
          ? ciDetails
          : `${outputTitles[output]}${actor ? ` by ${actor}` : ''}${data.state ? ` (${data.state})` : ''}.${data.mergeConflict ? '\nMerge conflicts need resolution.' : ''}${output === 'pull_request.review_comment' ? `\n${data.path}:${data.line ?? '?'} — reply in this review thread.` : ''}${url ? `\n${url}` : ''}${body ? `\n\n${body}` : ''}`,
        ...(url ? { url } : {}),
        ...(ordering ? { ordering } : {}),
      }
      fact.github = {
        ...normalizeGitHubFeedback(event, fact),
        ...(event.githubObservation ? { observation: event.githubObservation } : {}),
      }
      if (fact.github.content?.objectKind === 'action') {
        // Raw OFF actions carry the parent's prose regardless of actor trust. Bind its version
        // independently of the optional, trust-gated parent quote used by filtered delivery.
        const parent = normalizeGitHubFeedback({ ...event, payload: { ...payload, action: 'edited' } }, fact).content
        if (parent) fact.github.rawParent = parent
      }
      if (contentObject && fact.github.content) fact.eventKey = digest([fact.eventKey, fact.github.content.contentHash])
      return [event.githubObservation?.late ? markLate(event, fact) : fact]
    })
  },
}
