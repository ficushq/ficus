import { nudgeGitHubChecks } from '../github/checks-nudge'
import { logReviewIgnored, logReviewReceived } from '../github/review-trace'
import { canObserveGitHubDependabot, publishDeliveredGitHubEvent } from '../github/ingress'
import { isLateGitHubEvent } from '../github/late'
import { isPlatformManaged } from '../../secrets/managed'
import { platformRequest, PlatformRequestError } from '../../platform/instance-client'
import { relayPullResponse } from '@ficus/shared/integration-relay'
import {
  resolveGitHubConnection,
  resolveGitHubRelayInterest,
  resolveInstanceGitHubConnection,
} from '../github/resolve-connection'
import { listGitHubPrWorkStreamCandidates, listGitHubTriggerSquads } from '../github/database-watch-source'
import { expandGitHubRepositories } from '../github/repository-enumeration-runtime'
import { DbEventPollingDispatchStore } from '../db-event-polling-dispatch-store'
import { extractGitHubPrDispatchFact } from '../../squad-activity/github-pr-fact'
import { materializeGitHubDispatch } from '../../squad-activity/materialize'
import { createLogger } from '../../../lib/infra/logger'
import { discoverGitHubRelayInterests } from './github-interests'
import { githubRelayLivenessRepository, recordGitHubRelayDelivery } from '../github/relay-deliveries'
import { HostedIntegrationRelayRunner, type HostedRelayProvider } from './runner'
import type { RelayDelivery } from '@ficus/shared/integration-relay'
import type { VerifiedIngressEvent } from '../types'
import type { RepositoryInterest } from './github-interests'

const log = createLogger('hosted-integration-relay')
const receipts = new DbEventPollingDispatchStore()

export const githubRelayProvider: HostedRelayProvider<RepositoryInterest, RelayDelivery> = {
  key: 'github',
  runnerName: 'hosted-integration-relay',
  intervalMs: 5_000,
  pullResponseSchema: relayPullResponse,
  subscribeExtra: (interests) => {
    const repositories = [...new Set(interests.map((interest) => interest.repository))].sort()
    // Fail closed instead of silently watching an arbitrary subset.
    if (repositories.length > 100) throw new PlatformRequestError('repository_limit', false)
    return { repositories }
  },
  matchesDelivery: (interest, delivery) => interest.repository === delivery.resourceKey,
}

export const hostedIntegrationRelayRuntime = new HostedIntegrationRelayRunner(githubRelayProvider, {
  managed: isPlatformManaged,
  interests: () =>
    discoverGitHubRelayInterests({
      listWorkStreams: listGitHubPrWorkStreamCandidates,
      listSquads: listGitHubTriggerSquads,
      resolveConnection: resolveGitHubRelayInterest,
      expandRepositories: expandGitHubRepositories,
    }),
  resolve: async (id) => {
    const resolved = await resolveInstanceGitHubConnection(id)
    return (
      resolved && { id, revision: resolved.connection.materialRevision, accessToken: resolved.credential.accessToken }
    )
  },
  request: platformRequest,
  dispatch: dispatchHostedGitHubDelivery,
  onIgnored: (delivery) =>
    logReviewIgnored(relayedEvent(delivery), 'no squad follows the repository through this GitHub account'),
  onError: (code) => log.warn(`Hosted GitHub delivery deferred: ${code}`),
})

function relayedEvent(delivery: RelayDelivery): VerifiedIngressEvent {
  const native = { type: delivery.eventType, payload: delivery.payload }
  return {
    ...native,
    metadata: { providerDeliveryId: delivery.deliveryId },
    githubObservation: {
      kind: 'webhook',
      deliveryId: delivery.deliveryId,
      // Platform keeps deliveries while this instance is away; the envelope does not say for how long.
      ...(isLateGitHubEvent(native) ? { late: true } : {}),
    },
  }
}

export async function dispatchHostedGitHubDelivery(delivery: RelayDelivery, interests: RepositoryInterest[]) {
  const event = relayedEvent(delivery)
  logReviewReceived(event, 'received from the hosted relay')
  await nudgeGitHubChecks(event)
  // Live webhook evidence for poll suppression: recorded once, only for a delivery a live
  // connection at the delivered revision accepted.
  let liveness = githubRelayLivenessRepository(delivery)
  // Connection-scoped output facts own agent routing. Instance-wide legacy shell rules
  // are deliberately not an authority path for a shared App's tenant-scoped events.
  for (const squadId of new Set(interests.map((interest) => interest.squadId))) {
    const live = await resolveGitHubConnection(squadId, delivery.connectionId)
    // Expiry may race a successful pull. Leave the lease unacknowledged so fresh authorization can retry.
    if (!live) throw new Error('relay_authorization_unavailable')
    if (live.connection.materialRevision !== delivery.connectionRevision) {
      logReviewIgnored(event, 'the GitHub account was reconnected after the delivery was queued', squadId)
      continue
    }
    if (delivery.eventType === 'dependabot_alert') {
      const repository = delivery.payload.repository as { id?: number; full_name?: string } | undefined
      if (
        String(repository?.id) !== delivery.resourceId ||
        repository?.full_name?.toLowerCase() !== delivery.resourceKey ||
        !(await canObserveGitHubDependabot(event, { squadId, connectionId: delivery.connectionId }))
      )
        continue
    }
    await publishDeliveredGitHubEvent(event, {
      kind: 'connection',
      connectionId: delivery.connectionId,
      connectionRevision: delivery.connectionRevision,
      squadId,
    })
    if (liveness) {
      await recordGitHubRelayDelivery(delivery.connectionId, liveness)
      liveness = null
    }
    const fact = extractGitHubPrDispatchFact('github', event)
    if (!fact || fact.repository !== delivery.resourceKey) continue
    const key = `relay:${delivery.connectionId}:${squadId}:${fact.logicalRowId}`
    const claim = await receipts.claim('github', key, 120_000)
    if (claim.status === 'busy') throw new Error('relay_receipt_busy')
    const completed =
      claim.status === 'completed'
        ? claim.dispatch
        : await receipts.complete('github', key, claim.leaseToken, {
            eventFact: fact,
            eventOccurredAt: new Date(fact.occurredAt),
            activitySquadId: squadId,
          })
    if (completed) await materializeGitHubDispatch(completed.activityId, squadId)
  }
}
