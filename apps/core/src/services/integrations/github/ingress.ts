import { githubNativeId } from './feedback-envelope'
import { nudgeGitHubChecks } from './checks-nudge'
import { normalizeDependabot } from './dependabot-output'
import { dependabotRepositoryInterest } from './dependabot-authority'
import { listGitHubPrWorkStreamCandidates, listGitHubTriggerSquads } from './database-watch-source'
import { integrationEnabledPredicate } from '../provider-state'
import { and, eq } from 'drizzle-orm'
import { db, integrationConnectionAssignments, integrationConnections } from '../../../db'
import { githubApiGet } from '../../github/api-client'
import { githubOutputAdapter } from '../outputs/github'
import { isMissedGitHubEvent, oneAtATime, wasReadBack } from './webhook-catch-up'
import { logReviewIgnored, logReviewReceived } from './review-trace'
import { publishIntegrationOutputs } from '../outputs/runtime'
import type { IntegrationOutputAuthority } from '../outputs/types'
import type { VerifiedIngressEvent } from '../types'

/** A signed tenant webhook proves origin, not which connected account can read its repository. */
export async function publishGitHubWebhookOutputs(event: VerifiedIngressEvent): Promise<string[]> {
  const repository = (event.payload as { repository?: { full_name?: unknown } } | null)?.repository?.full_name
  if (typeof repository !== 'string' || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) {
    logReviewIgnored(event, 'the delivery names no valid repository')
    return []
  }
  // First: a run that names no pull request publishes nothing, but its commit still has a checks watch.
  await nudgeGitHubChecks(event)
  // Nothing to publish (a push, a ping): do not make its handlers depend on reading GitHub.
  if (!githubOutputAdapter.normalize(event).length) {
    logReviewIgnored(event, 'the payload or its action has nothing to publish')
    return []
  }
  const assignments = await db
    .select({
      squadId: integrationConnectionAssignments.squadId,
      connectionId: integrationConnections.id,
      authState: integrationConnections.authState,
      healthState: integrationConnections.healthState,
    })
    .from(integrationConnectionAssignments)
    .innerJoin(integrationConnections, eq(integrationConnections.id, integrationConnectionAssignments.connectionId))
    .where(
      and(
        eq(integrationConnections.providerKey, 'github'),
        eq(integrationConnections.enabled, true),
        integrationEnabledPredicate()
      )
    )
  if (!assignments.length) logReviewIgnored(event, 'no squad has an enabled GitHub account')
  const fact = event.type === 'dependabot_alert' ? normalizeDependabot(event)[0] : undefined
  if (event.type === 'dependabot_alert' && !fact) return []
  const scopedSquads = fact ? await listGitHubTriggerSquads() : []
  const streams = fact ? await listGitHubPrWorkStreamCandidates() : []
  const handled = new Set<string>()
  const publish = async ({ authState, healthState, ...assignment }: (typeof assignments)[number]) => {
    let observation = event
    if (fact) {
      if (!(await canObserveGitHubDependabot(event, assignment, { squads: scopedSquads, streams }))) return
    } else {
      // The API helper rechecks live assignment and credential. Correlation never grants access.
      const access = await githubApiGet<{ id: number; full_name: string }>(
        `/repos/${repository}`,
        assignment.squadId,
        assignment.connectionId,
        // GitHub or the token being briefly unavailable is not a denial: the delivery is retried.
        // An account GitHub rejected cannot come back by itself, so it is skipped as before.
        { distinguishUnavailable: authState === 'authenticated' && healthState !== 'unreachable' }
      )
      if (!access || access.full_name.toLowerCase() !== repository.toLowerCase()) {
        logReviewIgnored(event, "the squad's GitHub account cannot read the repository", assignment.squadId)
        return
      }
      const payload = event.payload as Record<string, unknown>
      // Never transplant a terminal deletion onto a new repository that reused the old name.
      // Unlike ordinary content quarantine, a tombstone must retain the signed numeric identity.
      if (
        payload.action === 'deleted' &&
        ['issue_comment', 'pull_request_review_comment'].includes(event.type) &&
        githubNativeId((payload.repository as { id?: unknown })?.id) !== githubNativeId(access.id)
      )
        return
      observation = {
        ...event,
        payload: { ...payload, repository: { ...(payload.repository as object), id: access.id } },
      }
    }
    const published = await publishDeliveredGitHubEvent(observation, { kind: 'connection', ...assignment })
    for (const squadId of published) handled.add(squadId)
  }
  // One squad's failure does not hold back the others; repeating the ones that worked changes nothing.
  const errors: unknown[] = []
  for (const assignment of assignments) {
    try {
      await publish(assignment)
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw errors[0]
  return [...handled]
}

/** Publish an event a delivery brought, direct or relayed, unless it had been read back before. */
export async function publishDeliveredGitHubEvent(
  event: VerifiedIngressEvent,
  authority: Extract<IntegrationOutputAuthority, { kind: 'connection' }>
): Promise<string[]> {
  return oneAtATime(authority.squadId, event, async () => {
    if (await wasReadBack(event, authority.squadId)) {
      logReviewIgnored(event, 'it was read back from GitHub before this delivery', authority.squadId)
      return []
    }
    return publishIntegrationOutputs('github', event, authority)
  })
}

/** Publish an event read back from GitHub, unless a delivery had brought it. */
export async function publishReadBackGitHubEvent(
  event: VerifiedIngressEvent,
  assignment: { squadId: string; connectionId: string }
): Promise<string[]> {
  return oneAtATime(assignment.squadId, event, async () => {
    if (!(await isMissedGitHubEvent(event, assignment.squadId))) return []
    const observation: VerifiedIngressEvent = { ...event, githubObservation: { kind: 'poll', late: true } }
    logReviewReceived(observation, `was not delivered to squad ${assignment.squadId}; it was read back from GitHub`)
    return publishIntegrationOutputs('github', observation, { kind: 'connection', ...assignment })
  })
}

/**
 * Publish an event a poll found. One that a delivery may have brought already, because it is read back
 * (the poll marks it late, or reads a whole gap), is checked against what was received.
 */
export async function publishPolledGitHubEvent(
  event: VerifiedIngressEvent,
  assignment: { squadId: string; connectionId: string },
  readsGap: boolean
): Promise<string[]> {
  if (readsGap || event.githubObservation?.late) return publishReadBackGitHubEvent(event, assignment)
  return publishIntegrationOutputs(
    'github',
    { ...event, githubObservation: { kind: 'poll' } },
    { kind: 'connection', ...assignment }
  )
}

/** Common direct / hosted ingress gate; a Platform envelope is not squad security authorization. */
export async function canObserveGitHubDependabot(
  event: VerifiedIngressEvent,
  assignment: { squadId: string; connectionId: string },
  scope?: {
    squads: Awaited<ReturnType<typeof listGitHubTriggerSquads>>
    streams: Awaited<ReturnType<typeof listGitHubPrWorkStreamCandidates>>
  }
): Promise<boolean> {
  const fact = normalizeDependabot(event)[0]
  if (!fact) return false
  const scoped = scope ?? { squads: await listGitHubTriggerSquads(), streams: await listGitHubPrWorkStreamCandidates() }
  if (
    !dependabotRepositoryInterest(
      scoped.squads.find((squad) => squad.id === assignment.squadId)?.metadata,
      scoped.streams.filter((stream) => stream.squadId === assignment.squadId),
      fact,
      assignment.connectionId
    )
  )
    return false
  const repository = await githubApiGet<{ id: number; full_name: string }>(
    `/repositories/${fact.data.repositoryId}`,
    assignment.squadId,
    assignment.connectionId
  )
  if (!repository || repository.id !== fact.data.repositoryId || !/^[\w.-]+\/[\w.-]+$/.test(repository.full_name))
    return false
  const number = (fact.data.alert as { number: number }).number
  const alert = await githubApiGet<{ number: number }>(
    `/repos/${repository.full_name}/dependabot/alerts/${number}`,
    assignment.squadId,
    assignment.connectionId
  )
  // Authorization failures are silent: no manager health/permission notices.
  return alert?.number === number
}
