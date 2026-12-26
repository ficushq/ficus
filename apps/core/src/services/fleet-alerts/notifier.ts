import { SYSTEM_RECIPIENT_ID } from '@ficus/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { agents, db, squads, workStreams } from '../../db'
import type { FleetIncidentKind } from '../../db/schema'
import { InboxMessage } from '../../entities/InboxMessage'
import { getUserIdsWithPermission, hasPermission } from '../rbac'
import { renderFleetIncidentMessage, type FleetIncidentNames } from './message'
import { parseStalledWork } from './stalled-work'
import {
  bindFleetIncidentManagerTarget,
  claimDueFleetIncidentNotifications,
  markFleetIncidentNotificationDelivered,
  retryFleetIncidentNotification,
  type FleetIncidentNotificationClaim,
} from './store'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Whether everyone who reads this alert may see the squad's agents and work streams. The manager's copy
 * has one reader. The human copy is one row that every `inbox:system` holder reads, and that permission
 * says nothing about a particular squad, so one reader without access keeps the names out of it.
 */
async function readersMaySeeSquadWork(
  audience: FleetIncidentNotificationClaim['audience'],
  recipientId: string,
  squadId: string
): Promise<boolean> {
  const permissions = ['agents:read', 'workstreams:read']
  if (audience === 'manager') {
    const manager = { type: 'agent' as const, agentId: recipientId, squadId }
    return (await Promise.all(permissions.map((permission) => hasPermission(manager, permission, squadId)))).every(
      Boolean
    )
  }
  const readers = await getUserIdsWithPermission('inbox:system')
  const allowed = await Promise.all(
    permissions.map(async (permission) => new Set(await getUserIdsWithPermission(permission, squadId)))
  )
  return readers.every((reader) => allowed.every((users) => users.has(reader)))
}

async function loadStalledNames(
  claim: FleetIncidentNotificationClaim,
  recipientId: string
): Promise<FleetIncidentNames['stalled']> {
  if (claim.incidentKind !== 'squad_dead_fleet' || claim.phase !== 'alert' || !claim.squadId) return undefined
  const { items } = parseStalledWork(claim.details)
  if (!items.length || !(await readersMaySeeSquadWork(claim.audience, recipientId, claim.squadId))) return undefined
  const agentIds = items.flatMap((item) => item.agentId ?? [])
  const streamIds = items.flatMap((item) => item.workStreamId ?? [])
  const agentRows = agentIds.length
    ? await db
        .select({ id: agents.id, metadata: agents.metadata, agentTypeId: agents.agentTypeId })
        .from(agents)
        .where(and(inArray(agents.id, agentIds), eq(agents.squadId, claim.squadId)))
    : []
  const streamRows = streamIds.length
    ? await db
        .select({ id: workStreams.id, number: workStreams.number, title: workStreams.title })
        .from(workStreams)
        .where(and(inArray(workStreams.id, streamIds), eq(workStreams.squadId, claim.squadId)))
    : []
  return {
    agents: new Map(agentRows.map((agent) => [agent.id, agentDisplayName(agent)])),
    workStreams: new Map(streamRows.map((stream) => [stream.id, stream])),
  }
}

function agentDisplayName(agent: { metadata: unknown; agentTypeId: string }): string {
  const name = (agent.metadata as { name?: unknown } | null)?.name
  return typeof name === 'string' && name.trim() ? name.trim() : agent.agentTypeId
}

/** Sandbox scopes are `sandbox:squad_<id>` or `sandbox:agent_<id>`; names are looked up now, not stored. */
async function loadFleetIncidentNames(claim: FleetIncidentNotificationClaim): Promise<FleetIncidentNames> {
  const sandboxKind = claim.incidentKind === 'sandbox_degraded' || claim.incidentKind === 'sandbox_overloaded'
  const sandbox = sandboxKind ? /^sandbox:(squad|agent)_(.+)$/.exec(claim.scopeKey) : null
  const agentId = sandbox?.[1] === 'agent' && UUID.test(sandbox[2]!) ? sandbox[2]! : undefined
  const [agent] = agentId
    ? await db
        .select({ metadata: agents.metadata, agentTypeId: agents.agentTypeId, squadId: agents.squadId })
        .from(agents)
        .where(eq(agents.id, agentId))
    : []
  const squadId =
    claim.squadId ??
    (sandbox?.[1] === 'squad' && UUID.test(sandbox[2]!) ? sandbox[2] : undefined) ??
    agent?.squadId ??
    undefined
  const [squad] = squadId ? await db.select({ name: squads.name }).from(squads).where(eq(squads.id, squadId)) : []
  return {
    ...(squad ? { squadName: squad.name } : {}),
    ...(agent ? { agentName: agentDisplayName(agent) } : {}),
  }
}

export interface FleetIncidentNotifierAdapter {
  /** Test-only crash seam after durable sendOnce and before token-gated settlement. */
  afterSendOnce?: (input: { claim: FleetIncidentNotificationClaim; inboxMessageId: string }) => Promise<void>
}

export class FleetIncidentNotifier {
  constructor(private readonly adapter: FleetIncidentNotifierAdapter = {}) {}

  claimDue(input: {
    now: Date
    limit?: number
    incidentIds?: readonly string[]
    holdAlertsOf?: FleetIncidentKind
  }): Promise<FleetIncidentNotificationClaim[]> {
    return claimDueFleetIncidentNotifications(input)
  }

  markDelivered(input: {
    notificationId: string
    claimToken: string
    inboxMessageId: string
    now: Date
  }): Promise<boolean> {
    return markFleetIncidentNotificationDelivered(input)
  }

  async drain(input: {
    now: Date
    limit?: number
    incidentIds?: readonly string[]
    holdAlertsOf?: FleetIncidentKind
  }): Promise<void> {
    const claims = await this.claimDue(input)
    await Promise.all(claims.map((claim) => this.deliver(claim, input.now)))
  }

  private async deliver(claim: FleetIncidentNotificationClaim, now: Date): Promise<void> {
    let message: InboxMessage
    try {
      const target =
        claim.audience === 'manager'
          ? await bindFleetIncidentManagerTarget(claim)
          : {
              recipientId: claim.recipientId ?? SYSTEM_RECIPIENT_ID,
              idempotencyKey: claim.idempotencyKey ?? `fleet-incident:${claim.incidentId}:${claim.phase}:human:system`,
            }
      const input = await this.messageInput(claim, target.recipientId, now)
      const existing = await InboxMessage.findByIdempotencyKey(target.idempotencyKey)
      message = existing ?? (await InboxMessage.sendOnce(input, target.idempotencyKey)).message
      this.assertDurableWinner(message, claim, target.recipientId)
    } catch {
      await retryFleetIncidentNotification({ claim, now })
      return
    }

    // This intentional crash seam remains outside ordinary failure handling so
    // an expired lease can adopt the already-created durable inbox winner.
    await this.adapter.afterSendOnce?.({ claim, inboxMessageId: message.id })
    await this.markDelivered({
      notificationId: claim.notificationId,
      claimToken: claim.claimToken,
      inboxMessageId: message.id,
      now,
    })
  }

  private async messageInput(claim: FleetIncidentNotificationClaim, recipientId: string, now: Date) {
    const [names, stalled] = [await loadFleetIncidentNames(claim), await loadStalledNames(claim, recipientId)]
    const rendered = renderFleetIncidentMessage(claim, { ...names, ...(stalled ? { stalled } : {}) }, now)
    const subject = rendered.subject
    const managerInstruction =
      claim.audience === 'manager' && claim.phase === 'alert'
        ? claim.incidentKind === 'slot_capacity_wait'
          ? "\n\nQueued agents are waiting for capacity, not stuck: do not restart them or cancel their subscriptions. Check this squad's own holders, and escalate only when the host budget or another squad's use needs an operator."
          : '\n\nDiagnose this incident, attempt safe recovery or rerouting, and escalate only when credentials, approval, billing, or other external/operator action is required.'
        : ''
    const content = `${rendered.content}${managerInstruction}`

    if (claim.audience === 'manager') {
      return {
        recipientType: 'agent' as const,
        recipientId,
        senderType: 'system' as const,
        deliveryMode: 'steer' as const,
        wakeEligible: true,
        subject,
        content,
        metadata: {
          source: 'fleet-incident-manager',
          audience: 'manager',
          incidentId: claim.incidentId,
          incidentKind: claim.incidentKind,
          phase: claim.phase,
          squadId: claim.squadId,
        },
      }
    }
    return {
      recipientType: 'system' as const,
      recipientId: SYSTEM_RECIPIENT_ID,
      senderType: 'system' as const,
      wakeEligible: false,
      subject,
      content,
      metadata: {
        source: 'fleet-alert',
        audience: 'human',
        incidentId: claim.incidentId,
        incidentKind: claim.incidentKind,
        phase: claim.phase,
        squadId: claim.squadId,
        provider: claim.provider,
        push: rendered.push,
      },
    }
  }

  private assertDurableWinner(message: InboxMessage, claim: FleetIncidentNotificationClaim, recipientId: string): void {
    const metadata = message.metadata
    const expectedSource = claim.audience === 'manager' ? 'fleet-incident-manager' : 'fleet-alert'
    const legacyHuman = claim.audience === 'human' && metadata.audience == null
    if (
      message.recipientType !== (claim.audience === 'manager' ? 'agent' : 'system') ||
      message.recipientId !== recipientId ||
      message.senderType !== 'system' ||
      metadata.source !== expectedSource ||
      metadata.incidentId !== claim.incidentId ||
      metadata.phase !== claim.phase ||
      (claim.audience === 'manager' && metadata.wakeEligible !== true) ||
      (!legacyHuman && metadata.audience !== claim.audience)
    ) {
      throw new Error('Fleet inbox idempotency key belongs to a different delivery')
    }
  }
}
