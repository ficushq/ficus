import type { GitHubAccountIdentity, GitHubFeedbackContent, GitHubReviewDismissal } from '@ficus/shared'
import type { IntegrationOutputAuthority } from '../outputs/types'
import { githubApiGraphql } from '../../github/api-client'
import { githubDeliveryDismissal, githubNativeId, isGitHubDismissal } from './feedback-envelope'
import { GITHUB_ACTOR_FIELDS, githubActorIdentity } from './feedback-edit-history'

/**
 * Who dismissed a pull request review, and why, from GitHub's own record.
 *
 * A `pull_request_review` `dismissed` webhook carries the ORIGINAL review (author, text, commit)
 * and the sender, but neither the dismissal message nor the review's previous state. GitHub records
 * both on the pull request's timeline (GraphQL `ReviewDismissedEvent`): the actor, the optional
 * message, the previous state, and, when a push made the review stale, the pushed commit. One
 * bounded query through the squad's authorized connection reads it at capture:
 * - a push-caused stale dismissal (`pullRequestCommit`, no message) is GitHub's own action, whoever
 *   pushed; capture records it as informational and never holds or delivers it;
 * - a person's dismissal (GitHub always requires a message) is attributed to its actor, whose trust
 *   decides delivery exactly like any other feedback; a signed webhook sender must be that actor;
 * - anything uncertain (another review, repository or reviewer, a review that is not dismissed, no
 *   matching or several matching records, a truncated timeline, an unidentifiable actor of a
 *   person's dismissal, a refused query): null, and the dismissal stays held for a person.
 * GitHub not answering at all throws {@link import('../../github/api-client').GitHubApiUnavailableError}
 * so capture retries later instead of deciding.
 */

/** The newest dismissal records read; a review dismissed further back is unverifiable (held). */
export const GITHUB_DISMISSAL_TIMELINE_LIMIT = 50

export const GITHUB_REVIEW_DISMISSAL_QUERY = `query FicusReviewDismissal($id: ID!) {
  node(id: $id) {
    __typename
    ... on PullRequestReview {
      databaseId state
      author { ${GITHUB_ACTOR_FIELDS} }
      repository { databaseId }
      pullRequest {
        timelineItems(itemTypes: [REVIEW_DISMISSED_EVENT], last: ${GITHUB_DISMISSAL_TIMELINE_LIMIT}) {
          pageInfo { hasPreviousPage }
          nodes {
            ... on ReviewDismissedEvent {
              actor { ${GITHUB_ACTOR_FIELDS} }
              dismissalMessage
              previousReviewState
              pullRequestCommit { commit { oid } }
              review { databaseId }
            }
          }
        }
      }
    }
  }
}`

export interface GitHubDismissalTarget {
  nodeId: string
  nativeId: string
  repositoryId: string
  /** Whose review was dismissed. */
  reviewer: GitHubAccountIdentity
  /** The commit the review was submitted on, per the observation; must match when both are known. */
  commitId: string | null
  /** The signed webhook sender; a person's dismissal must have been made by this account. */
  dismissedBy?: GitHubAccountIdentity
}

const record = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {}
const sha = (value: unknown) =>
  typeof value === 'string' && /^[0-9a-f]{40,64}$/i.test(value) ? value.toLowerCase() : null
const STATES = ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'PENDING', 'DISMISSED']

/** The GitHub record a dismissal capture must read, or null when the content is not an unread dismissal. */
export function githubDismissalTarget(content: GitHubFeedbackContent): GitHubDismissalTarget | null {
  const data = record(content.delivery?.data)
  const reviewer = record(data.reviewer)
  if (
    content.objectKind !== 'review' ||
    !isGitHubDismissal(content.delivery) ||
    githubDeliveryDismissal(content.delivery) ||
    content.reason ||
    !content.nodeId ||
    !content.nativeId ||
    !content.repositoryId ||
    typeof reviewer.accountId !== 'string' ||
    typeof reviewer.login !== 'string'
  )
    return null
  return {
    nodeId: content.nodeId,
    nativeId: content.nativeId,
    repositoryId: content.repositoryId,
    reviewer: reviewer as GitHubAccountIdentity,
    commitId: sha(data.reviewCommit),
    ...(content.dismissedBy ? { dismissedBy: content.dismissedBy } : {}),
  }
}

/** Pure decision over one GraphQL `node` response. Exported for tests. */
export function decideGitHubReviewDismissal(
  target: GitHubDismissalTarget,
  response: unknown
): GitHubReviewDismissal | null {
  const node = record(record(response).node)
  if (
    node.__typename !== 'PullRequestReview' ||
    githubNativeId(node.databaseId) !== target.nativeId ||
    githubNativeId(record(node.repository).databaseId) !== target.repositoryId ||
    githubActorIdentity(node.author)?.accountId !== target.reviewer.accountId ||
    node.state !== 'DISMISSED'
  )
    return null
  const timeline = record(record(node.pullRequest).timelineItems)
  if (!Array.isArray(timeline.nodes)) return null
  const matches = timeline.nodes.filter(
    (item: unknown) => githubNativeId(record(record(item).review).databaseId) === target.nativeId
  )
  // Not in the newest page: it may be further back, so nothing here proves who dismissed it.
  if (matches.length !== 1) return null
  const event = record(matches[0])
  const state = typeof event.previousReviewState === 'string' ? event.previousReviewState : ''
  if (!STATES.includes(state)) return null
  const message = typeof event.dismissalMessage === 'string' ? event.dismissalMessage : ''
  const staleByCommit = sha(record(record(event.pullRequestCommit).commit).oid)
  const actor = githubActorIdentity(event.actor)
  const dismissal: GitHubReviewDismissal = {
    actor,
    previousState: state.toLowerCase(),
    commitId: target.commitId,
    staleByCommit,
    message,
  }
  // GitHub's own stale dismissal: no person decided it, so whoever pushed does not matter.
  if (staleByCommit && message.trim() === '') return dismissal
  // A person's dismissal is attributed to exactly one identifiable account, the signed sender's.
  if (!actor || (target.dismissedBy && target.dismissedBy.accountId !== actor.accountId)) return null
  return dismissal
}

/**
 * One GraphQL query through the observing squad's connection (the caller has already authorized the
 * exact source). Null when GitHub refuses it or the answer does not prove the dismissal.
 */
export async function readGitHubReviewDismissal(
  authority: IntegrationOutputAuthority,
  target: GitHubDismissalTarget,
  graphql: typeof githubApiGraphql = githubApiGraphql
): Promise<GitHubReviewDismissal | null> {
  if (authority.kind !== 'connection') return null
  const response = await graphql(
    GITHUB_REVIEW_DISMISSAL_QUERY,
    { id: target.nodeId },
    authority.squadId,
    authority.connectionId
  )
  return response ? decideGitHubReviewDismissal(target, response) : null
}
