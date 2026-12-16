import { and, eq, gte, inArray, sql } from 'drizzle-orm'
import { readDeliveryState, workStreamCiPullRequest, type WorkStream } from '@ficus/shared'
import {
  db,
  integrationConnectionAssignments,
  integrationConnections,
  integrationEventPollingCursors,
  integrationOutputEvents,
  workStreamFlowRuns,
} from '../../../db'
import { eventEmitter } from '../../../lib/infra/event-emitter'
import type { EventPollingWatch } from '../event-polling-runner'
import { prChecksResourceKey, readPendingPrChecks } from './pr-checks'
import { liveGitHubConnectionPredicate } from './resolve-connection'

/** Only refresh readers. In particular, do not emit workStream.updated (which can wake delivery). */
export function notifyPendingPrChecksChanged(watch: EventPollingWatch, previous: unknown, next: unknown) {
  if ((watch.connection.configuration as { kind?: unknown })?.kind !== 'pr-checks') return
  if (readPendingPrChecks(previous) || readPendingPrChecks(next)) {
    // A refreshed positive observation extends its expiry in clients already showing this row.
    eventEmitter.emit('workStream.pendingCiChanged', { squadId: watch.connection.squadId })
  }
}

/** The caller admits only streams and squad integrations the viewer can read. Local batch reads only. */
export async function loadPendingPrChecks(
  streams: Pick<WorkStream, 'id' | 'squadId' | 'status' | 'metadata'>[],
  canRead: (squadId: string) => Promise<boolean>
): Promise<Map<string, NonNullable<WorkStream['pendingCi']>>> {
  const result = new Map<string, NonNullable<WorkStream['pendingCi']>>()
  const candidates = streams.flatMap((stream) => {
    if (stream.status !== 'active' && stream.status !== 'queued') return []
    const pr = workStreamCiPullRequest(stream.metadata)
    return pr ? [{ ...stream, pr }] : []
  })
  const squadIds = [...new Set(candidates.map(({ squadId }) => squadId))]
  const readable = new Set(
    (await Promise.all(squadIds.map(async (id) => ((await canRead(id)) ? id : null)))).filter(Boolean)
  )
  const allowed = candidates.filter(({ squadId }) => readable.has(squadId))
  if (!allowed.length) return result

  const [flows, connections] = await Promise.all([
    db
      .select({ id: workStreamFlowRuns.workStreamId })
      .from(workStreamFlowRuns)
      .where(
        and(
          inArray(
            workStreamFlowRuns.workStreamId,
            allowed.map(({ id }) => id)
          ),
          eq(workStreamFlowRuns.activated, true),
          sql`${workStreamFlowRuns.state}->>'status' = 'running'`
        )
      ),
    db
      .select({
        squadId: integrationConnectionAssignments.squadId,
        id: integrationConnections.id,
        revision: integrationConnections.materialRevision,
        isDefault: integrationConnectionAssignments.isDefault,
      })
      .from(integrationConnectionAssignments)
      .innerJoin(integrationConnections, eq(integrationConnectionAssignments.connectionId, integrationConnections.id))
      .where(
        and(
          inArray(integrationConnectionAssignments.squadId, [...new Set(allowed.map(({ squadId }) => squadId))]),
          eq(integrationConnectionAssignments.providerKey, 'github'),
          liveGitHubConnectionPredicate()
        )
      ),
  ])
  const running = new Set(flows.map(({ id }) => id))
  const bySquad = new Map<string, typeof connections>()
  for (const connection of connections) {
    const assigned = bySquad.get(connection.squadId)
    if (assigned) assigned.push(connection)
    else bySquad.set(connection.squadId, [connection])
  }
  const targets = allowed.flatMap((stream) => {
    if (!running.has(stream.id)) return []
    const { pr, squadId } = stream
    const assignment = bySquad
      .get(squadId)
      ?.find(({ id, isDefault }) => (pr.connectionId ? id === pr.connectionId : isDefault))
    if (!assignment) return []
    return [{ ...stream, assignment, key: prChecksResourceKey(squadId, assignment.id, pr.repository, pr.number) }]
  })
  if (!targets.length) return result

  const cursors = await db
    .select({ key: integrationEventPollingCursors.resourceKey, cursor: integrationEventPollingCursors.cursor })
    .from(integrationEventPollingCursors)
    .where(
      and(
        eq(integrationEventPollingCursors.providerKey, 'github'),
        inArray(integrationEventPollingCursors.resourceKey, [...new Set(targets.map(({ key }) => key))])
      )
    )
  const now = Date.now()
  const byKey = new Map(cursors.map(({ key, cursor }) => [key, readPendingPrChecks(cursor, now)]))
  const pending = targets.flatMap((target) => {
    const snapshot = byKey.get(target.key)
    if (!snapshot || snapshot.connectionRevision !== target.assignment.revision) return []
    const ledger = readDeliveryState(target.metadata).pullRequests[target.pr.key]
    if (ledger?.state === 'merged' || (ledger?.state === 'closed' && Date.parse(ledger.at) >= snapshot.observedAt))
      return []
    return [{ ...target, snapshot, resource: `${target.pr.repository.toLowerCase()}#${target.pr.number}` }]
  })
  if (!pending.length) return result

  // A verified newer push/close can invalidate a poll before the next one. The resource index keeps
  // this read bounded to the exact pending PRs; CI outputs and late reviews cannot establish a head.
  const subject = sql<string>`${integrationOutputEvents.fact}->>'resourceKey'`
  const output = sql<string>`${integrationOutputEvents.fact}->>'output'`
  const oldestObservation = pending.reduce((oldest, { snapshot }) => Math.min(oldest, snapshot.observedAt), now)
  const lifecycle = await db
    .select({
      resource: subject,
      output,
      authority: integrationOutputEvents.authority,
      occurredAt: sql<string>`${integrationOutputEvents.fact}->>'occurredAt'`,
      receivedAt: integrationOutputEvents.createdAt,
      headSha: sql<string | null>`${integrationOutputEvents.fact}->'data'->'pullRequest'->>'headSha'`,
    })
    .from(integrationOutputEvents)
    .where(
      and(
        eq(integrationOutputEvents.integration, 'github'),
        inArray(subject, [...new Set(pending.map(({ resource }) => resource))]),
        gte(integrationOutputEvents.createdAt, new Date(oldestObservation)),
        inArray(output, ['pull_request.updated', 'pull_request.closed', 'pull_request.merged'])
      )
    )
  const byResource = new Map<string, typeof lifecycle>()
  for (const fact of lifecycle) {
    const events = byResource.get(fact.resource)
    if (events) events.push(fact)
    else byResource.set(fact.resource, [fact])
  }
  for (const { id, squadId, assignment, pr, resource, snapshot } of pending) {
    // GitHub timestamps are whole seconds. A same-second event received after the observation
    // is ambiguous; hide the claim rather than asserting pending CI for a possibly superseded head.
    const providerSecond = Math.floor(snapshot.observedAt / 1_000) * 1_000
    if (
      byResource
        .get(resource)
        ?.some(
          ({ authority, occurredAt, receivedAt, output, headSha }) =>
            (authority.kind === 'instance' ||
              (authority.squadId === squadId &&
                authority.connectionId === assignment.id &&
                (!authority.connectionRevision || authority.connectionRevision === assignment.revision))) &&
            receivedAt.getTime() >= snapshot.observedAt &&
            Date.parse(occurredAt) >= providerSecond &&
            (output !== 'pull_request.updated' || (headSha && headSha !== snapshot.headSha))
        )
    )
      continue
    result.set(id, { pullRequestKey: pr.key, expiresAt: new Date(snapshot.expiresAt).toISOString() })
  }
  return result
}
