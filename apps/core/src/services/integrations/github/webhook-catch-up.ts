import type { GitHubFeedbackContent, IntegrationOutputFact } from '@ficus/shared'
import { and, eq, sql } from 'drizzle-orm'
import { db, integrationOutputEvents } from '../../../db'
import { githubOutputAdapter } from '../outputs/github'
import type { VerifiedIngressEvent } from '../types'
import { observedChange, observedChanges, type ObservedChange } from './overtaken'

/** The same version of the same comment or review was received, by webhook or by an earlier read. */
async function hasContent(squadId: string, fact: IntegrationOutputFact, content: GitHubFeedbackContent) {
  const field = (path: string) => sql`${integrationOutputEvents.fact} #> ${path}`
  const data = content.delivery?.data
  const [row] = await db
    .select({ id: integrationOutputEvents.id })
    .from(integrationOutputEvents)
    .where(
      and(
        eq(integrationOutputEvents.integration, 'github'),
        sql`${integrationOutputEvents.fact}->>'resourceKey' = ${fact.resourceKey}`,
        sql`${integrationOutputEvents.authority}->>'squadId' = ${squadId}`,
        sql`${integrationOutputEvents.fact} #>> '{github,content,objectKind}' = ${content.objectKind}`,
        sql`${integrationOutputEvents.fact} #>> '{github,content,nativeId}' = ${content.nativeId}`,
        // The two transports attribute the same text differently, so their content hashes differ.
        data
          ? sql`(${field('{github,content,delivery,data,content}')} = ${JSON.stringify(data.content)}::jsonb
              AND ${field('{github,content,delivery,data,state}')} = ${JSON.stringify(data.state)}::jsonb)`
          : sql`${integrationOutputEvents.fact}->>'occurredAt' = ${fact.occurredAt}`
      )
    )
    .limit(1)
  return !!row
}

/** Whether a state change that was read back is news, given everything recorded for its resource. */
export function isNews(change: ObservedChange, recorded: readonly ObservedChange[]): boolean {
  const same = recorded.filter((other) => other.action === change.action && other.output === change.output)
  switch (change.action) {
    case 'opened':
      return !same.length
    case 'synchronize': {
      // Only a head that differs from the recorded ones is a push that was missed; without any
      // recorded head there is nothing that says the head changed at all.
      const heads = recorded.flatMap((other) => (other.headSha ? [other.headSha] : []))
      return heads.length > 0 && !heads.includes(change.headSha)
    }
    case 'review_requested':
      // The webhook's clock is the pull request's, which GitHub updates within the same moment.
      return !same.some(
        (other) =>
          other.reviewer === change.reviewer && other.team === change.team && Math.abs(other.at - change.at) < 60_000
      )
    default:
      return !same.some((other) => other.at === change.at)
  }
}

/**
 * Keeps an event read back after a gap only when no delivery brought it. Most of what a gap contains was
 * received normally, because the start of the gap is deliberately early.
 */
export async function isMissedGitHubEvent(event: VerifiedIngressEvent, squadId: string): Promise<boolean> {
  for (const fact of githubOutputAdapter.normalize(event)) {
    const recorded = await observedChanges(squadId, fact.resourceKey)
    const content = fact.github?.content
    if (event.type === 'pull_request_review' && fact.data.action === 'dismissed') {
      // GitHub gives a dismissal no time, so it is news only next to the review it removes.
      const reviews = recorded.filter((other) => other.nativeId && other.nativeId === content?.nativeId)
      if (reviews.length && !reviews.some((other) => other.action === 'dismissed')) return true
    } else if (content && !['action', 'pull_request', 'issue'].includes(content.objectKind)) {
      if (!(await hasContent(squadId, fact, content))) return true
    } else if (isNews(observedChange(fact), recorded)) return true
  }
  return false
}
