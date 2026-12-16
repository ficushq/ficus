import type {
  GitHubAccountIdentity,
  GitHubFeedbackListItem,
  GitHubFeedbackScreening,
  GitHubTrustOrigin,
} from '@ficus/shared'
import type { ModerateGitHubFeedback } from '@ficus/shared'

type Action = ModerateGitHubFeedback['action']

const KIND_LABELS: Record<NonNullable<GitHubFeedbackListItem['objectKind']>, string> = {
  issue: 'Issue',
  pull_request: 'Pull request',
  issue_comment: 'Comment',
  review: 'Review',
  review_comment: 'Review comment',
  action: 'Issue or pull request action',
}

const REASON_LABELS: Record<string, string> = {
  untrusted_author: 'Author is not trusted in this squad',
  unknown_identity: 'Author or event could not be identified',
  unknown_editor: 'Who made or edited this could not be verified',
  untrusted_editor: 'Edited by someone who is not trusted in this squad',
  source_unverified: 'GitHub could not confirm this event belongs to the connected repository',
  previously_held: 'An earlier version of this event was held',
  stale_observation: 'Observed out of order; a newer version may exist',
  ambiguous_observation: 'Who made this change could not be verified',
  content_unavailable: 'Content could not be read from GitHub',
  dismissal_unverified: 'Review dismissal: who dismissed it and why could not be read from GitHub',
  dismissed_by_push: 'Review dismissed by GitHub because a commit was pushed; recorded only, never delivered',
  legacy_dismissal:
    'Review dismissal held before dismissals were recognized; it carried only the old review text, so it was recorded and never delivered',
  parent_content_stale: 'Quoted parent text changed or cannot be verified; this event can only be denied',
  trust_revoked: 'Author was trusted when sent, but trust was removed before delivery',
  filter_disabled: 'Released when the squad turned author filtering off',
  decision_model_allowed: 'A decision model screened it as safe; its author is still not trusted',
  trusted_author: 'Author is trusted',
  recipient_waiting: 'Waiting for the recipient to be ready',
  no_current_recipient: 'No current recipient matches this event',
  work_stream_ended: 'The work stream it was routed to has ended',
  release_routing_failed: 'Routing failed; will retry',
  transient: 'Temporary delivery failure; will retry',
}

export const RELEASE_LABELS: Record<GitHubFeedbackListItem['releaseState'], string> = {
  held: 'Held',
  ready: 'Queued for release',
  retry: 'Retrying',
  retained: 'Waiting for recipient',
  delivered: 'Delivered',
  obsolete: 'No longer deliverable',
}

export const ACTION_DONE: Record<Action, string> = {
  allow_once: 'allowed once',
  deny: 'denied',
  allow_trust: 'allowed, and their authors are now trusted in this squad',
}

export const reasonLabel = (reason: string | null) => (reason ? (REASON_LABELS[reason] ?? reason) : null)
export const kindLabel = (row: Pick<GitHubFeedbackListItem, 'objectKind'> & { dismissal?: unknown }) =>
  row.dismissal ? 'Review dismissal' : row.objectKind ? KIND_LABELS[row.objectKind] : 'Event'
export const authorLabel = (author: GitHubAccountIdentity | null) =>
  author ? `@${author.login}${author.accountType === 'Bot' ? ' (bot)' : ''}` : 'Unknown author'

const REVIEW_STATE_NOUNS: Record<string, string> = {
  approved: 'Approval',
  changes_requested: 'Change request',
  commented: 'Review comment',
}

/**
 * One line naming the event and who is behind it, such as "Review by @a" or, for a review
 * dismissal, "Approval by @a dismissed by @b". A dismissal row's author is who dismissed it.
 */
export function eventTitle(row: Pick<GitHubFeedbackListItem, 'objectKind' | 'author' | 'dismissal'>): string {
  const dismissal = row.dismissal
  if (!dismissal) return `${kindLabel(row)} by ${authorLabel(row.author)}`
  const noun = (dismissal.previousState && REVIEW_STATE_NOUNS[dismissal.previousState]) || 'Review'
  const reviewed = `${noun} by ${dismissal.reviewer ? `@${dismissal.reviewer}` : 'an unknown reviewer'}`
  if (!dismissal.verified) return `${reviewed} dismissed by someone Ficus could not verify`
  if (dismissal.byPush) return `${reviewed} dismissed by GitHub after a push`
  return `${reviewed} dismissed by ${authorLabel(row.author)}`
}
export const target = (row: Pick<GitHubFeedbackListItem, 'repository' | 'number' | 'isPullRequest'>) =>
  row.repository ? `${row.repository}${row.number ? ` ${row.isPullRequest ? 'PR' : 'issue'} #${row.number}` : ''}` : ''
export const formatTime = (value: string) => new Date(value).toLocaleString()
/** Only canonical GitHub links are ever rendered as links. */
export const safeGitHubUrl = (url: string | null) => {
  if (!url) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com' ? parsed.href : null
  } catch {
    return null
  }
}

export function trustOriginLabel(origin: GitHubTrustOrigin) {
  return origin.kind === 'manual'
    ? 'Added to this squad’s trusted authors'
    : 'Linked Ficus user who can update this squad'
}

const percent = (value: number) => `${Math.round(value * 100)}%`
/** At or above this, an unsafe verdict reads as prompt injection (matches Core's display threshold). */
const INJECTION_LABEL_AT = 0.5

/**
 * One line summarising a decision model's verdict for a moderator, such as
 * "Decision model: likely prompt injection, 94%". Null when the item was never screened.
 */
export function screeningLabel(screening: GitHubFeedbackScreening | null): string | null {
  if (!screening) return null
  if (screening.state === 'queued' && screening.outcome === 'unavailable')
    return 'Decision model: didn’t answer; trying again'
  if (screening.state === 'queued' || screening.state === 'running') return 'Decision model: screening…'
  const { instructsAgent, intent, intentConfidence } = screening
  const confidence = intentConfidence === null ? '' : `, ${percent(intentConfidence)}`
  switch (screening.outcome) {
    case 'safe':
      return `Decision model: likely safe${confidence}`
    case 'unsafe':
      if (instructsAgent !== null && instructsAgent >= INJECTION_LABEL_AT)
        return `Decision model: likely prompt injection, ${percent(instructsAgent)}`
      if (intent === 'malicious') return `Decision model: likely malicious${confidence}`
      if (intent === 'suspicious') return `Decision model: suspicious${confidence}`
      return 'Decision model: may be unsafe'
    case 'uncertain':
      return intent === 'benign' && intentConfidence !== null
        ? `Decision model: not confident it’s safe (benign, ${percent(intentConfidence)})`
        : 'Decision model: not confident it’s safe'
    case 'unavailable':
      return 'Decision model: didn’t answer'
    case 'unconfigured':
      return 'Decision model: none set up'
    case 'too_long':
      return 'Decision model: too long to screen'
    case 'source_unavailable':
      return 'Decision model: not screened; the squad’s GitHub connection can’t read this any more'
    default:
      return 'Decision model: not screened'
  }
}
