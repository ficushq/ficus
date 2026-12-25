import type { IntegrationOutputFact } from '@ficus/shared'
import { and, desc, eq, sql } from 'drizzle-orm'
import { db, integrationOutputEvents } from '../../../db'

type Event = typeof integrationOutputEvents.$inferSelect

/** What the check needs from an event; never its text. */
export interface ObservedChange {
  output: string
  action: string
  at: number
  actor: string
  assignee: string
  reviewer: string
  team: string
  headSha: string
  nativeId: string
}

const text = (value: unknown) => (typeof value === 'string' ? value : '')
const CI = 'pull_request.ci_completed'
const STATE_NOTICES = [
  CI,
  'pull_request.updated',
  'pull_request.closed',
  'pull_request.review_requested',
  'issue.assigned',
  'issue.unassigned',
  'issue.updated',
]
/** These carry a title and description somebody wrote. */
const WRITTEN = ['opened', 'edited']
const OPPOSITE: Record<string, string> = {
  assigned: 'unassigned',
  unassigned: 'assigned',
  ready_for_review: 'converted_to_draft',
  converted_to_draft: 'ready_for_review',
}

export function observedChange(fact: IntegrationOutputFact): ObservedChange {
  const data = fact.data
  return {
    output: fact.output,
    action: text(data.action),
    at: Date.parse(fact.occurredAt ?? ''),
    actor: text(data.actor),
    assignee: text(data.assignee),
    reviewer: text(data.requestedReviewer),
    team: text(data.requestedTeam),
    headSha: text((data.pullRequest as { headSha?: unknown } | undefined)?.headSha),
    nativeId: fact.github?.content?.nativeId ?? '',
  }
}

function openOrClosed(change: ObservedChange): 'open' | 'closed' | null {
  if (['pull_request.closed', 'pull_request.merged'].includes(change.output)) return 'closed'
  if (!['pull_request.updated', 'issue.updated'].includes(change.output)) return null
  return change.action === 'reopened' ? 'open' : change.action === 'closed' ? 'closed' : null
}

/**
 * Whether something recorded later on the same pull request or issue has already undone this event, so
 * telling anyone now would mislead them. State notices only: what a person wrote (a review, a comment,
 * a new or edited title and description) is always delivered, however late. A merge is final.
 */
export function isOvertaken(change: ObservedChange, others: readonly ObservedChange[]): boolean {
  if (!Number.isFinite(change.at) || !STATE_NOTICES.includes(change.output) || WRITTEN.includes(change.action))
    return false
  const later = others.filter((other) => other.at > change.at)
  const newerHead = () =>
    later.some(
      // CI can name an older commit; every other event carries the head at its time.
      (other) => other.output !== CI && !!other.headSha && other.headSha !== change.headSha
    )
  if (change.output === CI) return !!change.headSha && newerHead()
  const latest = later
    .filter((other) => openOrClosed(other))
    .reduce<ObservedChange | null>((newest, other) => (!newest || other.at > newest.at ? other : newest), null)
  if (latest && (openOrClosed(latest) === 'closed' || openOrClosed(change))) return true
  if (change.action === 'synchronize') return newerHead()
  if (change.action === 'review_requested')
    return later.some(
      (other) =>
        (other.action === 'review_request_removed' &&
          other.reviewer === change.reviewer &&
          other.team === change.team) ||
        (other.output === 'pull_request.reviewed' && !!change.reviewer && other.actor === change.reviewer)
    )
  return later.some((other) => other.action === OPPOSITE[change.action] && other.assignee === change.assignee)
}

/** The squad's raw observations of one pull request or issue, newest first. */
export async function observedChanges(squadId: string, resourceKey: string): Promise<ObservedChange[]> {
  const field = (path: string) => sql<string | null>`${integrationOutputEvents.fact} #>> ${path}`
  const rows = await db
    .select({
      output: field('{output}'),
      at: field('{occurredAt}'),
      action: field('{data,action}'),
      actor: field('{data,actor}'),
      assignee: field('{data,assignee}'),
      reviewer: field('{data,requestedReviewer}'),
      team: field('{data,requestedTeam}'),
      headSha: field('{data,pullRequest,headSha}'),
      nativeId: field('{github,content,nativeId}'),
    })
    .from(integrationOutputEvents)
    .where(
      and(
        eq(integrationOutputEvents.integration, 'github'),
        sql`${integrationOutputEvents.fact}->>'resourceKey' = ${resourceKey}`,
        sql`${integrationOutputEvents.authority}->>'squadId' = ${squadId}`,
        sql`${integrationOutputEvents.sourceKey} NOT LIKE 'github-%'`
      )
    )
    .orderBy(desc(integrationOutputEvents.createdAt))
    .limit(500)
  return rows.map((row) => ({
    output: row.output ?? '',
    action: row.action ?? '',
    at: Date.parse(row.at ?? ''),
    actor: row.actor ?? '',
    assignee: row.assignee ?? '',
    reviewer: row.reviewer ?? '',
    team: row.team ?? '',
    headSha: row.headSha ?? '',
    nativeId: row.nativeId ?? '',
  }))
}

/** Raw provider events only: reviewed and factual projections were checked as their source. */
export async function isOvertakenGitHubEvent(event: Event): Promise<boolean> {
  if (
    event.integration !== 'github' ||
    event.matchedAt ||
    event.authority.kind !== 'connection' ||
    event.sourceKey.startsWith('github-')
  )
    return false
  return isOvertaken(observedChange(event.fact), await observedChanges(event.authority.squadId, event.fact.resourceKey))
}
