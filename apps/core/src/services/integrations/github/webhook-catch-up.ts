import type { GitHubFeedbackContent, IntegrationOutputFact } from '@ficus/shared'
import { and, eq, sql } from 'drizzle-orm'
import { db, integrationOutputEvents } from '../../../db'
import { githubOutputAdapter } from '../outputs/github'
import type { VerifiedIngressEvent } from '../types'
import { isGitHubAuthorFilterEnabled } from './author-filter'
import { CHECKS_OUTPUT } from './feedback-status'
import { observedChange, observedChanges, type ObservedChange } from './overtaken'

/** The same version of the same comment or review was recorded, by any transport or by a read-back only. */
async function hasContent(
  squadId: string,
  fact: IntegrationOutputFact,
  content: GitHubFeedbackContent,
  readBackOnly = false
) {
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
          : sql`${integrationOutputEvents.fact}->>'occurredAt' = ${fact.occurredAt}`,
        readBackOnly
          ? sql`${integrationOutputEvents.fact}->'late' IS NOT NULL
              AND ${integrationOutputEvents.fact} #>> '{github,observation,kind}' = 'poll'`
          : undefined
      )
    )
    .limit(1)
  return !!row
}

/** The same state change seen through webhook and poll, whose clocks and keys can differ. */
function sameChange(a: ObservedChange, b: ObservedChange): boolean {
  if (a.output !== b.output || a.action !== b.action) return false
  switch (a.action) {
    case 'opened':
      return true
    case 'synchronize':
      return a.headSha === b.headSha
    case 'review_requested':
      // The webhook's clock is the pull request's, which GitHub updates within the same moment.
      return a.reviewer === b.reviewer && a.team === b.team && Math.abs(a.at - b.at) < 60_000
    default:
      return a.at === b.at
  }
}

/** CI names a commit without saying that its push was received. */
const CI_OUTPUTS = ['pull_request.ci_completed', CHECKS_OUTPUT]

/** Whether a state change that was read back is news, given everything recorded for its resource. */
export function isNews(change: ObservedChange, recorded: readonly ObservedChange[]): boolean {
  if (change.action !== 'synchronize') return !recorded.some((other) => sameChange(change, other))
  // Only a head that differs from the recorded ones is a push that was missed; without any recorded
  // head there is nothing that says the head changed at all.
  const heads = recorded.flatMap((other) =>
    other.headSha && !CI_OUTPUTS.includes(other.output) ? [other.headSha] : []
  )
  return heads.length > 0 && !heads.includes(change.headSha)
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

/**
 * The other direction: a stored delivery that is processed after the gap it fell into was read back.
 * The read-back copy is recorded and routed on its own, so this one would tell everyone twice.
 *
 * Only with the author filter off. With it on, both copies of a text become one reviewed revision, and
 * the webhook's copy is the one that proves who acted, so it must not give way to the read-back.
 */
export async function wasReadBack(event: VerifiedIngressEvent, squadId: string): Promise<boolean> {
  const facts = githubOutputAdapter.normalize(event)
  if (!facts.length) return false
  for (const fact of facts) {
    const change = observedChange(fact)
    const recorded = await observedChanges(squadId, fact.resourceKey)
    // Recorded before under its own key: publishing again only finishes its routing.
    if (recorded.some((other) => other.eventKey === change.eventKey)) return false
    const readBack = recorded.filter((other) => other.readBack && other.output === change.output)
    if (!readBack.length) return false
    const content = fact.github?.content
    const sameObject = readBack.filter((other) => !!change.nativeId && other.nativeId === change.nativeId)
    let covered: boolean
    if (event.type === 'pull_request_review')
      covered =
        change.action === 'edited'
          ? !!content && (await hasContent(squadId, fact, content, true))
          : sameObject.some((other) => other.action === change.action)
    else if (event.type === 'issue_comment' || event.type === 'pull_request_review_comment')
      // The read-back carries the text as it is today, so it covers every earlier version.
      covered = change.action !== 'deleted' && sameObject.some((other) => other.at >= change.at)
    else covered = readBack.some((other) => sameChange(change, other))
    if (!covered) return false
  }
  return !(await isGitHubAuthorFilterEnabled(db, squadId))
}

const running = new Map<string, Promise<unknown>>()

/**
 * Runs the check and the publishing of one resource's events one after another, so a read-back and a
 * stored delivery of the same event cannot both find that the other has not been published. Both run in
 * the API process.
 */
export async function oneAtATime<T>(squadId: string, event: VerifiedIngressEvent, task: () => Promise<T>): Promise<T> {
  const resource = githubOutputAdapter.normalize(event)[0]?.resourceKey
  if (!resource) return task()
  const key = `${squadId}:${resource}`
  const previous = running.get(key)
  const current = (async () => {
    await previous?.catch(() => undefined)
    return task()
  })()
  running.set(key, current)
  try {
    return await current
  } finally {
    if (running.get(key) === current) running.delete(key)
  }
}
