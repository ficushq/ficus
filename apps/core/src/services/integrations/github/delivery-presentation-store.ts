import { and, eq, inArray } from 'drizzle-orm'
import { deliveryPullRequests } from '@ficus/shared'
import { db, workStreams, workStreamFlowRuns } from '../../../db'
import { eventEmitter } from '../../../lib/infra/event-emitter'
import { awaitsCodeHostDelivery } from '../../workflows/delivery-state'
import type { EventPollingWatch } from '../event-polling-runner'
import { nudgeChecksWatch } from './checks-nudge'
import { prChecksResourceKey } from './pr-checks'
import { readGitHubDeliverySnapshot, type GitHubDeliverySnapshot } from './delivery-presentation'

/**
 * Notify read models. Snapshots never enter activity, agent inboxes or flow transitions; the
 * only agent-facing effect is the fixed-format delivery readiness wake, which carries server-owned
 * facts (pull request, head, approval commit, check state) and never snapshot or provider prose.
 */
export async function notifyDeliverySnapshotChanged(
  watch: EventPollingWatch,
  previous: unknown,
  next: unknown
): Promise<void> {
  if (watch.providerKey !== 'github') return
  // A retained observation (no new provider evidence this poll) changes nothing.
  const previousValue = (previous as { deliveryPresentation?: unknown } | null)?.deliveryPresentation
  const nextValue = (next as { deliveryPresentation?: unknown } | null)?.deliveryPresentation
  if (previousValue !== undefined && JSON.stringify(previousValue) === JSON.stringify(nextValue)) return
  const current = readGitHubDeliverySnapshot(next)
  // A cleared/unavailable observation must also invalidate a previous human gate.
  // Stale identity is used only for invalidation, never to classify readiness.
  const snapshot = current ?? readGitHubDeliverySnapshot(previous, Date.now(), true)
  if (!snapshot || snapshot.squadId !== watch.connection.squadId || snapshot.connectionId !== watch.connection.id)
    return
  const before = readGitHubDeliverySnapshot(previous)
  const semantic = (value: GitHubDeliverySnapshot) => {
    const { observedAt: _observedAt, ...fields } = value
    return JSON.stringify(fields)
  }
  if (before && current && semantic(before) === semantic(current)) return
  // A review or the end of the pull request shows here first. The checks poll finds out whether its
  // event arrived (delivery-read-back.ts), and may otherwise not be due for ten minutes.
  if (current && (before?.reviewDecision !== current.reviewDecision || before.state !== current.state))
    await nudgeChecksWatch(
      prChecksResourceKey(current.squadId, current.connectionId, current.repository, current.number)
    )
  const candidates = await db
    .select({
      id: workStreams.id,
      squadId: workStreams.squadId,
      metadata: workStreams.metadata,
      state: workStreamFlowRuns.state,
    })
    .from(workStreams)
    .innerJoin(workStreamFlowRuns, eq(workStreamFlowRuns.workStreamId, workStreams.id))
    .where(
      and(
        eq(workStreams.squadId, snapshot.squadId),
        inArray(workStreams.status, ['active', 'queued']),
        eq(workStreamFlowRuns.activated, true)
      )
    )
  for (const stream of candidates) {
    if (!awaitsCodeHostDelivery(stream.state, stream.metadata)) continue
    if (
      !deliveryPullRequests(stream.metadata).some(
        (resource) =>
          resource.integration === 'github' &&
          resource.repository.toLowerCase() === snapshot.repository &&
          resource.number === snapshot.number &&
          (!resource.connectionId || resource.connectionId === snapshot.connectionId)
      )
    )
      continue
    eventEmitter.emit('workStream.updated', { workStreamId: stream.id, squadId: stream.squadId })
    // Mergeability turning clean is observed only here: GitHub sends no webhook for it.
    const { wakeDeliveryParticipantIfReady } = await import('../../workflows/delivery-readiness')
    await wakeDeliveryParticipantIfReady(stream.id)
  }
}
