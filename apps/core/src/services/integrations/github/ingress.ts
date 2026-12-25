import { githubNativeId } from './feedback-envelope'
import { nudgeGitHubChecks } from './checks-nudge'
import { normalizeDependabot } from './dependabot-output'
import { dependabotRepositoryInterest } from './dependabot-authority'
import { listGitHubPrWorkStreamCandidates, listGitHubTriggerSquads } from './database-watch-source'
import { integrationEnabledPredicate } from '../provider-state'
import { and, eq } from 'drizzle-orm'
import { db, integrationConnectionAssignments, integrationConnections } from '../../../db'
import { githubApiGet } from '../../github/api-client'
import { publishIntegrationOutputs } from '../outputs/runtime'
import type { VerifiedIngressEvent } from '../types'

/** A signed tenant webhook proves origin, not which connected account can read its repository. */
export async function publishGitHubWebhookOutputs(event: VerifiedIngressEvent): Promise<string[]> {
  const repository = (event.payload as { repository?: { full_name?: unknown } } | null)?.repository?.full_name
  if (typeof repository !== 'string' || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) return []
  await nudgeGitHubChecks(event)
  const assignments = await db
    .select({ squadId: integrationConnectionAssignments.squadId, connectionId: integrationConnections.id })
    .from(integrationConnectionAssignments)
    .innerJoin(integrationConnections, eq(integrationConnections.id, integrationConnectionAssignments.connectionId))
    .where(
      and(
        eq(integrationConnections.providerKey, 'github'),
        eq(integrationConnections.enabled, true),
        integrationEnabledPredicate()
      )
    )
  const fact = event.type === 'dependabot_alert' ? normalizeDependabot(event)[0] : undefined
  if (event.type === 'dependabot_alert' && !fact) return []
  const scopedSquads = fact ? await listGitHubTriggerSquads() : []
  const streams = fact ? await listGitHubPrWorkStreamCandidates() : []
  const handled = new Set<string>()
  for (const assignment of assignments) {
    let observation = event
    if (fact) {
      if (!(await canObserveGitHubDependabot(event, assignment, { squads: scopedSquads, streams }))) continue
    } else {
      // The API helper rechecks live assignment and credential. Correlation never grants access.
      const access = await githubApiGet<{ id: number; full_name: string }>(
        `/repos/${repository}`,
        assignment.squadId,
        assignment.connectionId
      )
      if (!access || access.full_name.toLowerCase() !== repository.toLowerCase()) continue
      const payload = event.payload as Record<string, unknown>
      // Never transplant a terminal deletion onto a new repository that reused the old name.
      // Unlike ordinary content quarantine, a tombstone must retain the signed numeric identity.
      if (
        payload.action === 'deleted' &&
        ['issue_comment', 'pull_request_review_comment'].includes(event.type) &&
        githubNativeId((payload.repository as { id?: unknown })?.id) !== githubNativeId(access.id)
      )
        continue
      observation = {
        ...event,
        payload: { ...payload, repository: { ...(payload.repository as object), id: access.id } },
      }
    }
    for (const squadId of await publishIntegrationOutputs('github', observation, { kind: 'connection', ...assignment }))
      handled.add(squadId)
  }
  return [...handled]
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
