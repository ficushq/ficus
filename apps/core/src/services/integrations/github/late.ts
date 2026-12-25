import type { IntegrationOutputFact } from '@ficus/shared'
import type { VerifiedIngressEvent } from '../types'

const record = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {}
const LATE_AFTER_MS = 10 * 60_000

/** When GitHub says the event happened; null when the payload has no clock for it (a review edit). */
function occurredAt(event: VerifiedIngressEvent): number | null {
  const payload = record(event.payload)
  const value =
    event.type === 'pull_request_review'
      ? payload.action === 'submitted'
        ? record(payload.review).submitted_at
        : null
      : event.type === 'issue_comment' || event.type === 'pull_request_review_comment'
        ? payload.action === 'deleted'
          ? null
          : record(payload.comment).updated_at
        : (record(payload.workflow_run).updated_at ??
          record(payload.pull_request).updated_at ??
          record(payload.issue).updated_at)
  const time = Date.parse(String(value))
  return Number.isFinite(time) ? time : null
}

/** For a transport that does not say when it received the event (the hosted relay). */
export function isLateGitHubEvent(event: VerifiedIngressEvent, now = Date.now()): boolean {
  const time = occurredAt(event)
  return time !== null && now - time > LATE_AFTER_MS
}

/**
 * What an agent is told above a review or comment that arrives late. Built from GitHub's clock and
 * commit only, never from what the author wrote.
 */
export function lateFeedbackNote(event: VerifiedIngressEvent): string {
  const payload = record(event.payload)
  const review = event.type === 'pull_request_review' && ['submitted', 'edited'].includes(payload.action)
  const inline = event.type === 'pull_request_review_comment'
  const comment = (inline || event.type === 'issue_comment') && ['created', 'edited'].includes(payload.action)
  if (!review && !comment) return ''
  const item = record(review ? payload.review : payload.comment)
  const [verb, clock] = review
    ? ['submitted', item.submitted_at]
    : payload.action === 'edited'
      ? ['edited', item.updated_at]
      : ['written', item.created_at]
  const time = Date.parse(String(clock))
  const when = Number.isFinite(time)
    ? ` It was ${verb} at ${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`
    : ''
  // GitHub moves a review comment's `commit_id` along with the branch; the original one is what it was about.
  const sha = review ? item.commit_id : inline ? (item.original_commit_id ?? item.commit_id) : null
  const commit = typeof sha === 'string' && /^[0-9a-f]{40,64}$/i.test(sha) ? sha.toLowerCase().slice(0, 12) : ''
  const about = commit
    ? when
      ? `, about commit ${commit}.`
      : ` It is about commit ${commit}.`
    : `${when ? '.' : ''} GitHub names no commit for it.`
  return `Ficus note: this ${review ? 'review' : 'comment'} arrived late.${when}${about} Check what has changed since then.`
}

/**
 * Mark a fact that arrived late, in every projection the author filter may deliver instead of it, so
 * that a backlog is delivered together (see outputs/late-delivery.ts) and feedback says it is late.
 */
export function markLate(event: VerifiedIngressEvent, fact: IntegrationOutputFact): IntegrationOutputFact {
  const note = lateFeedbackNote(event)
  const late = (value: IntegrationOutputFact): IntegrationOutputFact => ({
    ...value,
    late: true,
    ...(note ? { body: `${note}\n\n${value.body}` } : {}),
  })
  const github = fact.github
  if (!github) return late(fact)
  const content = github.content
  return {
    ...late(fact),
    github: {
      ...github,
      content: content && {
        ...content,
        delivery: content.delivery && late(content.delivery),
        ...(content.parentText
          ? { parentText: { ...content.parentText, delivery: late(content.parentText.delivery) } }
          : {}),
      },
      status: github.status && { ...github.status, late: true },
    },
  }
}
