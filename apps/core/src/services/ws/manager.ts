import type { ServerWebSocket } from 'bun'
import {
  parsePresenceFocus,
  parseWorkspaceVoiceUserId,
  parseAssistantInboxConversationId,
  SYSTEM_RECIPIENT_ID,
  type PresenceFocus,
  type PresencePerson,
  type AgentChatTypingEventData,
  type SquadActivityProjectionEventData,
  type CollectionTopic,
  type Topic,
} from '@ficus/shared'
import type { Identity } from '../rbac'
import { createLogger, type ScopedLogger } from '../../lib/infra/logger'
import { ReadGeneration } from '../../lib/infra/read-generation'
import { getAccessibleSquadIds, hasPermission } from '../rbac'
import { invalidatePermissionCache } from '../rbac/permissions'
import { announceAccessChange } from '../auth/access-events'
import { CONNECTION_ENDS } from '../auth/connection-checks'
import { assistantInboxOwner } from '../assistant-inbox'
import type { ClientMessage, ServerMessage } from './types'
import { isValidTopic } from './types'
import { agentChatTypingScope, agentTopicScope, eventSquadId, topicScope, type TopicScope } from './topic-scope'
import { AgentChatTypingRegistry } from './agent-chat-typing'
import type { SquadActivityAccess } from '../squad/activity'
import { loadActivityRowFacts, type ActivityRowFacts } from '../squad-activity/row-context'
import {
  PresenceRegistry,
  forgetPresenceProfile,
  personName,
  presenceProfile,
  type PresenceProfile,
  type PresentPerson,
} from './presence'
import { audienceOf, FarmChatError, roomFor } from '../farm-chat/rooms'
import {
  activityAccessSignature,
  activityEventVisible,
  redactActivityEvent,
  resolveSquadActivityAccess,
} from '../squad-activity/access'

/**
 * One Activity subscription of a client, or its request while that is pending. The object itself tells
 * it from a later subscription to the same topic.
 */
interface ActivityGeneration {
  /** Raised when access may have changed: a lookup that started before asks again. */
  accessEpoch: number
}

interface Client {
  id: string
  ws: ServerWebSocket<unknown>
  identity: Identity
  /** `now()` when the socket was registered, for the age in its close line. */
  openedAt: number
  subscriptions: Set<string>
  activityAccessSignatures: Map<string, string>
  activityTopicGenerations: Map<string, ActivityGeneration>
  accessCache?: { value: string[] | 'all'; expires: number }
  /** Raised when this connection's access may have changed, so nothing read before is cached or acted on after. */
  accessReads: ReadGeneration
  /** Farm events are checked and sent one after another, in the order they happened. */
  farmChain?: Promise<void>
  /** When this connection last said it was typing, per farm chat room (to keep it to one every few seconds). */
  typingAt?: Map<string, number>
  /** When this connection last said it's typing anywhere (a gap across rooms, too). */
  typedAt?: number
  /** Presence announcements allowed right now (a token bucket), and when it was last topped up. */
  presenceBucket?: { tokens: number; at: number }
  /** Presence announcements are applied one after another, in the order sent. */
  presenceChain?: Promise<void>
  /** When this connection last waved (waves are rate-limited). */
  wavedAt?: number
  /** Typing in agent chats is checked and delivered one message after another, in the order sent. */
  agentChatTypingChain?: Promise<void>
}

/** As long as the periodic check of open connections (connection-registry.ts), which clears it anyway. */
const ACCESS_CACHE_TTL_MS = 30_000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_PENDING_ACTIVITY_SUBSCRIPTIONS = 64
/** Typing pings from one connection for one room are passed on at most this often. */
const FARM_CHAT_TYPING_MIN_GAP_MS = 2000
const WAVE_MIN_GAP_MS = 1500
/** A connection may announce where it is this many times at once, refilling this many per second. */
const PRESENCE_BURST = 5
const PRESENCE_PER_SECOND = 5
/** Typing pings from one connection, across all rooms, at most this often; and at most this many rooms remembered. */
const FARM_CHAT_TYPING_ANY_GAP_MS = 250
const FARM_CHAT_TYPING_ROOMS = 20

/** Topics only people (never agents or tokens) may subscribe to: the farm's multiplayer. */
const PEOPLE_TOPICS = new Set<string>(['presence', 'farmChat'])

/**
 * Why the manager stopped tracking a socket. `closed` and `error` come from the
 * socket's own events (index.ts). `access-unknown` is the manager closing a
 * socket whose access it could not read. The rest are the manager noticing on
 * its own that a socket is unusable, which is exactly the half-open case a
 * stalled client cannot report itself.
 */
export type SocketCloseCause = 'closed' | 'error' | 'send-failed' | 'not-open' | 'removed' | 'access-unknown'

export interface WebSocketManagerOptions {
  /** Where open/close lines go; defaults to the `ws` logger. */
  log?: Pick<ScopedLogger, 'info' | 'warn' | 'error'>
  /** Clock for socket ages; defaults to `Date.now`. */
  now?: () => number
  /** How long a quiet typer in an agent's chat keeps typing; a test seam (see agent-chat-typing.ts). */
  agentChatTypingTtlMs?: number
}

/** Who holds a socket, for its log lines: the identity kind and its id, never a token or name. */
function describeIdentity(identity: Identity): string {
  switch (identity.type) {
    case 'user':
      return `user ${identity.userId}`
    case 'agent':
      return `agent ${identity.agentId}`
    case 'system':
      return `system ${identity.systemTokenId}`
    default:
      return identity.type
  }
}

export class WebSocketManager {
  private clients: Map<string, Client> = new Map()
  private clientIdCounter = 0
  private readonly presence = new PresenceRegistry()
  /** Farm actions still being applied (they wait on a permission check), for settled(). */
  private readonly pendingFarm = new Set<Promise<unknown>>()
  /** Who is typing in which agent's chat (people only; in memory, never stored). */
  private readonly agentChatTyping: AgentChatTypingRegistry

  private readonly log: Pick<ScopedLogger, 'info' | 'warn' | 'error'>
  private readonly now: () => number

  constructor(
    private readonly resolveActivityAccess: typeof resolveSquadActivityAccess = resolveSquadActivityAccess,
    options: WebSocketManagerOptions = {}
  ) {
    this.log = options.log ?? createLogger('ws')
    this.now = options.now ?? Date.now
    this.agentChatTyping = new AgentChatTypingRegistry({
      ttlMs: options.agentChatTypingTtlMs,
      onExpire: (clientId, stop) => {
        const client = this.clients.get(clientId)
        if (client)
          this.queueAgentChatTyping(client, () => this.deliverAgentChatTyping(stop.agentId, stop.userId, false))
      },
    })
  }

  addClient(ws: ServerWebSocket<unknown>, identity: Identity): string {
    const id = `client-${++this.clientIdCounter}`
    this.clients.set(id, {
      id,
      ws,
      identity,
      openedAt: this.now(),
      subscriptions: new Set(),
      activityAccessSignatures: new Map(),
      activityTopicGenerations: new Map(),
      accessReads: new ReadGeneration(),
    })
    this.log.info('Socket opened', { clientId: id, identity: describeIdentity(identity), open: this.clients.size })
    return id
  }

  removeClient(clientId: string): void {
    const client = this.clients.get(clientId)
    if (client) this.forget(client, 'removed')
  }

  /**
   * Drops the socket when its own close or error event arrives. `close` carries
   * the close frame when there was one; `cause` says which event it was.
   */
  removeByWs(
    ws: ServerWebSocket<unknown>,
    close?: { code: number; reason: string },
    cause: Extract<SocketCloseCause, 'closed' | 'error'> = 'closed'
  ): void {
    const client = this.getClientByWs(ws)
    if (client) this.forget(client, cause, close)
  }

  /**
   * Drops a connection, and its person from the farm when it was their last.
   * The close line is written once, while the socket is still tracked, so a
   * later duplicate forget (an error followed by a close) stays silent.
   */
  private forget(client: Client, cause: SocketCloseCause, close?: { code: number; reason: string }): void {
    if (this.clients.get(client.id) === client) {
      this.clients.delete(client.id)
      this.log.info('Socket closed', {
        clientId: client.id,
        identity: describeIdentity(client.identity),
        cause,
        code: close?.code ?? null,
        reason: close?.reason ?? null,
        ageSeconds: Math.round((this.now() - client.openedAt) / 1000),
        subscriptions: client.subscriptions.size,
        open: this.clients.size,
      })
    }
    const change = this.presence.withdraw(client.id)
    if (change)
      void this.track(this.deliverPresence(change)).catch((error) =>
        console.error('[ws] presence delivery failed:', error)
      )
    // Whatever this connection was typing in stops for everyone else.
    for (const stop of this.agentChatTyping.withdraw(client.id))
      this.queueAgentChatTyping(client, () => this.deliverAgentChatTyping(stop.agentId, stop.userId, false))
  }

  getClientByWs(ws: ServerWebSocket<unknown>): Client | undefined {
    for (const client of this.clients.values()) {
      if (client.ws === ws) return client
    }
    return undefined
  }

  getDiagnostics(): {
    clients: number
    subscriptions: number
    activityAccessSignatures: number
    activityTopicGenerations: number
  } {
    let subscriptions = 0
    let activityAccessSignatures = 0
    let activityTopicGenerations = 0
    for (const client of this.clients.values()) {
      subscriptions += client.subscriptions.size
      activityAccessSignatures += client.activityAccessSignatures.size
      activityTopicGenerations += client.activityTopicGenerations.size
    }
    return { clients: this.clients.size, subscriptions, activityAccessSignatures, activityTopicGenerations }
  }

  async subscribe(clientId: string, topic: string): Promise<void> {
    const client = this.clients.get(clientId)
    if (!client) return

    if (!isValidTopic(topic)) {
      this.send(client.ws, { type: 'error', message: `Invalid topic: ${topic}` })
      return
    }

    if (PEOPLE_TOPICS.has(topic)) {
      // People only, who may see the farm (farm:read); see routes/farm-chat.ts.
      const subscribed = await this.withCurrentAccess(
        client,
        () => this.maySeeFarm(client),
        (allowed) => this.answerSubscription(client, topic, allowed)
      )
      if (topic === 'presence' && subscribed) await this.sendPresenceSnapshot(client)
      return
    }

    if (topic === 'actions') {
      if (client.identity.type !== 'user') {
        this.send(client.ws, { type: 'error', code: 'FORBIDDEN_TOPIC', topic, message: 'Forbidden topic' })
        return
      }
      client.subscriptions.add(topic)
      this.send(client.ws, { type: 'subscribed', topic })
      this.send(client.ws, { type: 'event', topic, event: 'actions.invalidated', data: {} })
      return
    }

    if (topic.startsWith('squadActivity:')) {
      const squadId = topic.slice('squadActivity:'.length)
      if (!UUID_PATTERN.test(squadId)) {
        this.send(client.ws, { type: 'error', message: 'Invalid Activity topic' })
        return
      }
      if (client.subscriptions.has(topic)) {
        this.send(client.ws, { type: 'subscribed', topic })
        return
      }
      if (client.activityTopicGenerations.has(topic)) return
      const pending = [...client.activityTopicGenerations.keys()].filter(
        (pendingTopic) => !client.subscriptions.has(pendingTopic)
      ).length
      if (!client.activityTopicGenerations.has(topic) && pending >= MAX_PENDING_ACTIVITY_SUBSCRIPTIONS) {
        this.send(client.ws, { type: 'error', message: 'Too many pending Activity subscriptions' })
        return
      }
      const generation: ActivityGeneration = { accessEpoch: 0 }
      client.activityTopicGenerations.set(topic, generation)
      let epoch: number
      let access: SquadActivityAccess | null
      do {
        epoch = generation.accessEpoch
        try {
          access = await this.resolveActivityAccess(client.identity, squadId)
        } catch (error) {
          if (client.activityTopicGenerations.get(topic) === generation) client.activityTopicGenerations.delete(topic)
          throw error
        }
        if (!this.isCurrentActivityGeneration(client, topic, generation)) return
        // Access changed during the lookup: ask again, so the page still gets an answer.
      } while (generation.accessEpoch !== epoch)
      if (!access) {
        client.activityTopicGenerations.delete(topic)
        this.send(client.ws, { type: 'error', code: 'FORBIDDEN_TOPIC', topic, message: 'Forbidden topic' })
        return
      }
      client.activityAccessSignatures.set(topic, activityAccessSignature(client.identity, squadId, access))
      this.answerSubscription(client, topic, true)
      return
    }

    await this.withCurrentAccess(
      client,
      () => this.canSubscribe(client, topic),
      (allowed) => this.answerSubscription(client, topic, allowed)
    )
  }

  private answerSubscription(client: Client, topic: Topic, allowed: boolean): boolean {
    if (!allowed) {
      this.send(client.ws, { type: 'error', code: 'FORBIDDEN_TOPIC', topic, message: 'Forbidden topic' })
      return false
    }
    client.subscriptions.add(topic)
    this.send(client.ws, { type: 'subscribed', topic })
    return true
  }

  /**
   * Checks a connection's access and acts on the answer. When its access changes while the check is running
   * (see {@link dropAccess}), the answer may be from before the change, so it is asked again.
   * `act` runs in the same tick as the last look at the generation: no change can come in between.
   */
  private async withCurrentAccess<T, R>(
    client: Client,
    check: () => Promise<T>,
    act: (answer: T) => R | Promise<R>
  ): Promise<R> {
    for (;;) {
      const isCurrent = client.accessReads.start()
      const answer = await check()
      if (isCurrent()) return act(answer)
    }
  }

  unsubscribe(clientId: string, topic: string): void {
    const client = this.clients.get(clientId)
    if (!client) return
    if (!isValidTopic(topic)) return

    client.subscriptions.delete(topic)
    client.activityAccessSignatures.delete(topic)
    if (topic.startsWith('squadActivity:')) client.activityTopicGenerations.delete(topic)
    this.send(client.ws, { type: 'unsubscribed', topic })
  }

  /** Whether the client's subscription (or its pending request) is still the one `generation` stands for. */
  private isCurrentActivityGeneration(client: Client, topic: string, generation: ActivityGeneration): boolean {
    return this.clients.get(client.id) === client && client.activityTopicGenerations.get(topic) === generation
  }

  private isActiveSubscriber(client: Client, topic: Topic): boolean {
    return (
      this.clients.get(client.id) === client &&
      client.subscriptions.has(topic) &&
      (client.ws.readyState === undefined || client.ws.readyState === WebSocket.OPEN)
    )
  }

  private resolveTopicScope(topic: Topic): Promise<TopicScope> {
    return topicScope(topic)
  }

  private async resolveAgentBroadcastScope(topic: Topic, event: string, data: unknown): Promise<TopicScope | null> {
    if (!data || typeof data !== 'object') return topic.startsWith('agents:') ? this.resolveTopicScope(topic) : null

    const payload = data as Record<string, unknown>
    let scope: TopicScope | null = null
    if (topic.startsWith('agents:')) scope = await this.resolveTopicScope(topic)
    else if (topic === 'agents' && typeof payload.agentId === 'string') scope = await agentTopicScope(payload.agentId)
    else if (topic === 'agents' && event === 'sandbox.status' && typeof payload.sandboxId === 'string') {
      if (payload.sandboxId.startsWith('agent_')) {
        scope = await agentTopicScope(payload.sandboxId.slice('agent_'.length))
      } else if (payload.sandboxId.startsWith('consultants_')) {
        scope = { kind: 'squad', squadId: payload.sandboxId.slice('consultants_'.length) }
      } else if (payload.sandboxId.startsWith('system_manager_')) {
        scope = { kind: 'owner', ownerUserId: payload.sandboxId.slice('system_manager_'.length) }
      }
    }

    if (scope?.kind !== 'unavailable' || event !== 'agent.deleted') return scope
    if (topic.startsWith('agents:') && payload.agentId !== topic.slice('agents:'.length)) return scope
    if (typeof payload.squadId === 'string') return { kind: 'squad', squadId: payload.squadId }
    if (typeof payload.ownerUserId === 'string') return { kind: 'owner', ownerUserId: payload.ownerUserId }
    return { kind: 'permission', permission: 'agents:read' }
  }

  broadcastActionCenterInvalidation(userIds: Iterable<string>): void {
    const audience = new Set(userIds)
    const json = JSON.stringify({
      type: 'event',
      topic: 'actions',
      event: 'actions.invalidated',
      data: {},
    } satisfies ServerMessage)

    for (const client of this.clients.values()) {
      if (client.identity.type !== 'user' || !audience.has(client.identity.userId)) continue
      if (!this.isActiveSubscriber(client, 'actions')) continue
      try {
        client.ws.send(json)
      } catch {
        this.forget(client, 'send-failed')
      }
    }
  }

  /**
   * Private per-user event on a collection topic: only that human's own sockets receive it, never
   * agents (even with a delegated userId) or administrators with full squad access.
   */
  broadcastToUser(userId: string, topic: CollectionTopic, event: string, data: unknown): void {
    const json = JSON.stringify({ type: 'event', topic, event, data } satisfies ServerMessage)
    for (const client of this.clients.values()) {
      if (client.identity.type !== 'user' || client.identity.userId !== userId) continue
      if (!this.isActiveSubscriber(client, topic)) continue
      try {
        client.ws.send(json)
      } catch {
        this.forget(client, 'send-failed')
      }
    }
  }

  async broadcast(topic: Topic, event: string, data: unknown): Promise<void> {
    if (topic === 'actions') return

    const message: ServerMessage = { type: 'event', topic, event, data }
    const json = JSON.stringify(message)
    const scope = eventSquadId(event, data)
    const clients = [...this.clients.values()]
    const candidates = clients.filter((client) => {
      if (client.ws.readyState !== undefined && client.ws.readyState !== WebSocket.OPEN) {
        this.forget(client, 'not-open')
        return false
      }
      return client.subscriptions.has(topic)
    })
    const currentTopicScope =
      candidates.length > 0 && !parseInboxRecipient(topic)
        ? await this.resolveAgentBroadcastScope(topic, event, data)
        : null
    // Saved Assistant mailboxes are private to their owner even on the collection topic: full
    // squad access (administrators included) never widens delivery of another user's activity.
    const privateRecipient = privateAssistantRecipient(event, data)

    // Keep Promise.all so the first send rejection still rejects broadcast, matching its existing contract.
    await Promise.all(
      candidates.map(async (client) => {
        if (!this.isActiveSubscriber(client, topic)) return

        await this.withCurrentAccess(
          client,
          async () => {
            const authorized = privateRecipient
              ? await this.canAccessInboxRecipient(privateRecipient, client)
              : await this.canReceive(client, topic, scope, currentTopicScope)
            if (!authorized || topic !== 'workStreamPendingCi') return authorized
            // Even timing-only CI invalidation follows the list fact's read permissions.
            return (
              !!scope &&
              scope !== 'global' &&
              (await hasPermission(client.identity, 'workstreams:read', scope)) &&
              (await hasPermission(client.identity, 'integrations:read:github', scope))
            )
          },
          (allowed) => {
            if (allowed && this.isActiveSubscriber(client, topic)) client.ws.send(json)
          }
        )
      })
    )
  }

  /**
   * Checks Activity access again after a change that may affect it: in one squad or in all of them, for
   * every client or only those with one type of identity. A lookup already running, for a pending
   * subscription or a row being delivered, asks again and acts on the new answer.
   */
  async revalidateActivitySubscriptions(squadId?: string, identityType?: Identity['type']): Promise<void> {
    const clients = [...this.clients.values()].filter(
      (client) => !identityType || client.identity.type === identityType
    )
    await Promise.all(
      clients.flatMap((client) =>
        [...client.activityTopicGenerations]
          .filter(([topic]) => !squadId || topic === `squadActivity:${squadId}`)
          .map(async ([topic, generation]) => {
            const epoch = ++generation.accessEpoch
            // A pending request answers for itself.
            if (!client.subscriptions.has(topic)) return
            const subscribedSquadId = topic.slice('squadActivity:'.length)
            const access = await this.resolveActivityAccess(client.identity, subscribedSquadId)
            // A newer revalidation answers for this one.
            if (!this.isCurrentActivityGeneration(client, topic, generation) || generation.accessEpoch !== epoch) return
            const previous = client.activityAccessSignatures.get(topic)
            if (!access) {
              client.subscriptions.delete(topic)
              client.activityAccessSignatures.delete(topic)
              client.activityTopicGenerations.delete(topic)
            } else {
              const next = activityAccessSignature(client.identity, subscribedSquadId, access)
              if (previous === next) return
              client.activityAccessSignatures.set(topic, next)
            }
            this.send(client.ws, {
              type: 'event',
              topic: topic as Topic,
              event: 'squadActivity.accessRevoked',
              data: { squadId: subscribedSquadId },
            })
          })
      )
    )
  }

  async purgeActivitySubscriptions(squadId: string): Promise<void> {
    const topic = `squadActivity:${squadId}` as Topic
    for (const client of this.clients.values())
      if (this.isActiveSubscriber(client, topic)) {
        client.activityTopicGenerations.set(topic, { accessEpoch: 0 })
        this.send(client.ws, {
          type: 'event',
          topic,
          event: 'squadActivity.accessRevoked',
          data: { squadId },
        })
      }
  }

  async broadcastActivity(data: SquadActivityProjectionEventData): Promise<void> {
    const topic = `squadActivity:${data.squadId}` as Topic
    // Read-time row context for agent rows, loaded once per event alongside the access checks
    // and reduced per subscriber below. Presentation only: a failed load still delivers the row.
    const needsFacts =
      data.operation === 'upsert' &&
      data.item.ref?.type === 'agent' &&
      [...this.clients.values()].some((client) => this.isActiveSubscriber(client, topic))
    const factsPromise: Promise<ActivityRowFacts | undefined> = needsFacts
      ? loadActivityRowFacts([{ squadId: data.squadId, item: data.item }])
          .then((loaded) => loaded.get(`${data.squadId}|${data.item.id}`))
          .catch((error) => {
            console.error('[ws] Activity row context failed:', error)
            return undefined
          })
      : Promise.resolve(undefined)
    await Promise.all(
      [...this.clients.values()].map(async (client) => {
        if (!this.isActiveSubscriber(client, topic)) return
        const generation = client.activityTopicGenerations.get(topic)!
        let epoch: number
        let access: SquadActivityAccess | null
        let facts: ActivityRowFacts | undefined
        do {
          epoch = generation.accessEpoch
          ;[access, facts] = await Promise.all([
            this.resolveActivityAccess(client.identity, data.squadId),
            factsPromise,
          ])
          if (!this.isActiveSubscriber(client, topic) || !this.isCurrentActivityGeneration(client, topic, generation))
            return
          // Access changed during the lookup: ask again, so the row is neither sent on old access nor lost.
        } while (generation.accessEpoch !== epoch)
        if (!access) {
          client.subscriptions.delete(topic)
          client.activityAccessSignatures.delete(topic)
          client.activityTopicGenerations.delete(topic)
          this.send(client.ws, {
            type: 'event',
            topic,
            event: 'squadActivity.accessRevoked',
            data: { squadId: data.squadId },
          })
          return
        }
        const signature = activityAccessSignature(client.identity, data.squadId, access)
        if (client.activityAccessSignatures.get(topic) !== signature) {
          client.activityAccessSignatures.set(topic, signature)
          this.send(client.ws, {
            type: 'event',
            topic,
            event: 'squadActivity.accessRevoked',
            data: { squadId: data.squadId },
          })
          if (data.operation === 'delete') return
        }
        if (!activityEventVisible(access, data)) return
        this.send(client.ws, {
          type: 'event',
          topic,
          event: 'squadActivity.projected',
          data: redactActivityEvent(access, data, facts),
        })
      })
    )
  }

  handleMessage(ws: ServerWebSocket<unknown>, rawData: string): void {
    const client = this.getClientByWs(ws)
    if (!client) return

    try {
      const message: ClientMessage = JSON.parse(rawData)
      switch (message.type) {
        case 'subscribe':
          void this.subscribe(client.id, message.topic).catch((error) => {
            console.error('[ws] subscription failed:', error)
            if (this.clients.get(client.id) === client) this.send(ws, { type: 'error', message: 'Subscription failed' })
          })
          break
        case 'unsubscribe':
          this.unsubscribe(client.id, message.topic)
          break
        case 'presence':
          this.announcePresence(client, message.focus)
          break
        case 'presence.wave':
          void this.track(this.wave(client, message.toUserId)).catch((error) =>
            console.error('[ws] wave failed:', error)
          )
          break
        case 'farmChat.typing':
          void this.track(this.farmChatTyping(client, message.roomId)).catch((error) =>
            console.error('[ws] farm chat typing failed:', error)
          )
          break
        case 'agentChat.typing':
          this.agentChatTypingMessage(client, message.agentId, message.typing)
          break
        case 'ping':
          this.send(ws, { type: 'pong' })
          break
        case 'presence.leave': {
          const change = this.presence.withdraw(client.id)
          if (change)
            void this.track(this.deliverPresence(change)).catch((error) =>
              console.error('[ws] presence delivery failed:', error)
            )
          break
        }
        default:
          this.send(ws, { type: 'error', message: 'Unknown message type' })
      }
    } catch {
      this.send(ws, { type: 'error', message: 'Invalid JSON' })
    }
  }

  /**
   * Call after a change to access (roles, assignments, scopes) has committed. The next check reads the
   * new state instead of waiting for a cache's TTL, and a check already running is asked again.
   * Terminals, logs and streams are asked again too, and the other Core process is told
   * (services/auth/access-events.ts).
   * Changes of agents, which either process makes, go through {@link invalidateAgentAccess}.
   */
  invalidateAccessCache(): void {
    this.refreshAccess()
    void announceAccessChange({ kind: 'permissions' })
  }

  /** This process's part of {@link invalidateAccessCache}, also run for the other process and periodically. */
  refreshAccess(): void {
    invalidatePermissionCache()
    for (const client of this.clients.values()) this.dropAccess(client)
    void this.revalidateActivitySubscriptions().catch((error) =>
      console.error('[ws] Activity subscription revalidation failed:', error)
    )
    void this.track(this.revalidateFarm()).catch((error) => console.error('[ws] farm revalidation failed:', error))
  }

  /**
   * Call after an agent changed (its status, or its deletion), whichever process changed it: the bridge does,
   * for the agent events of both. An agent's access follows its chain of parents, which all share its squad
   * (or have none), so every connected agent of that squad is asked again.
   */
  invalidateAgentAccess(squadId: string | null): void {
    for (const client of this.clients.values())
      if (client.identity.type === 'agent' && client.identity.squadId === squadId) this.dropAccess(client)
  }

  /** Forgets what is known of a connection's access, also what a check still running is about to answer. */
  private dropAccess(client: Client): void {
    client.accessCache = undefined
    client.accessReads.invalidate()
  }

  /**
   * After access changes: whoever may no longer see the farm (farm:read) stops
   * hearing its presence and chat, and whoever may no longer be on it
   * (farm:chat) is taken off it, without waiting for them to reconnect.
   */
  private async revalidateFarm(): Promise<void> {
    await Promise.all(
      [...this.clients.values()]
        .filter(
          (client) =>
            this.presence.isAnnounced(client.id) || [...PEOPLE_TOPICS].some((t) => client.subscriptions.has(t))
        )
        .map(async (client) => {
          const change = await this.withCurrentAccess(
            client,
            () => Promise.all([this.maySeeFarm(client), this.mayTalk(client)]),
            ([reads, talks]) => {
              if (this.clients.get(client.id) !== client) return null
              if (!reads) {
                for (const topic of ['presence', 'farmChat'] as const)
                  if (client.subscriptions.delete(topic)) this.send(client.ws, { type: 'unsubscribed', topic })
              }
              return talks ? null : this.presence.withdraw(client.id)
            }
          ).catch((error) => {
            this.closeUnchecked(client, error)
            return null
          })
          if (change) await this.deliverPresence(change)
        })
    )
  }

  /**
   * Ends a connection on the farm whose access could not be read, so it hears nothing it may no longer hear.
   * The socket is closed rather than only unsubscribed: the page then reconnects, which checks its access
   * again, and catches up on what it missed.
   */
  private closeUnchecked(client: Client, error: unknown): void {
    if (this.clients.get(client.id) !== client) return
    console.error('[ws] farm access check failed:', error)
    this.forget(client, 'access-unknown')
    client.ws.close(CONNECTION_ENDS.unavailable.code, CONNECTION_ENDS.unavailable.reason)
  }

  private async getAccessible(client: Client): Promise<string[] | 'all'> {
    const now = Date.now()
    if (client.accessCache && client.accessCache.expires > now) return client.accessCache.value
    const isCurrent = client.accessReads.start()
    const value = await getAccessibleSquadIds(client.identity)
    // A dormant agent has no access until it wakes up, which no agent event announces: ask again each time.
    const mayWake = client.identity.type === 'agent' && value.length === 0
    if (isCurrent() && !mayWake) client.accessCache = { value, expires: now + ACCESS_CACHE_TTL_MS }
    return value
  }

  // Inbox recipient access for WS topics: own personal/voice inbox, or the shared system inbox
  // when the client holds inbox:system. Falls back to identity matching for agent/user/voice.
  private async canAccessInboxRecipient(recipientId: string, client: Client): Promise<boolean> {
    if (parseAssistantInboxConversationId(recipientId))
      return (
        (await assistantInboxOwner(recipientId)) === identityUserId(client.identity) &&
        identityUserId(client.identity) !== null
      )
    if (recipientMatchesIdentity(recipientId, client.identity)) return true
    if (recipientId === SYSTEM_RECIPIENT_ID) return hasPermission(client.identity, 'inbox:system')
    return false
  }

  private async canAccessTopicScope(client: Client, scope: TopicScope): Promise<boolean> {
    if (scope.kind === 'owner') return identityUserId(client.identity) === scope.ownerUserId
    if (scope.kind === 'permission') {
      if (client.identity.type === 'agent' && !client.identity.userId) return false
      return hasPermission(client.identity, scope.permission)
    }
    if (scope.kind === 'unavailable') return false

    const accessible = await this.getAccessible(client)
    if (accessible === 'all') return true
    if (scope.kind === 'squad') return accessible.includes(scope.squadId)
    if (scope.kind === 'recipient') return this.canAccessInboxRecipient(scope.recipientId, client)
    return false
  }

  private async canSubscribe(client: Client, topic: Topic): Promise<boolean> {
    if (topic.startsWith('squadActivity:'))
      return (await resolveSquadActivityAccess(client.identity, topic.slice('squadActivity:'.length))) !== null
    const scope = await topicScope(topic)
    if (scope.kind === 'collection') return true
    return this.canAccessTopicScope(client, scope)
  }

  private async canReceive(
    client: Client,
    topic: Topic,
    scope: string | 'global' | null,
    currentTopicScope: TopicScope | null
  ): Promise<boolean> {
    if (currentTopicScope && currentTopicScope.kind !== 'collection' && currentTopicScope.kind !== 'unresolved') {
      return this.canAccessTopicScope(client, currentTopicScope)
    }

    const accessible = await this.getAccessible(client)
    if (accessible === 'all') return true
    if (scope === 'global') return true
    if (typeof scope === 'string') return accessible.includes(scope)

    const topicRecipient = parseInboxRecipient(topic)
    if (topicRecipient) return this.canAccessInboxRecipient(topicRecipient, client)

    // Null-scope agent resources were authorized against their current DB scope above.
    // Unrelated null-scope collections and unresolved instance resources remain fail-closed.
    return false
  }

  /* ---- The farm's multiplayer: presence and chat ---- */

  /** Tracks a farm action until it's applied, so settled() can wait for it. */
  private track<T>(work: Promise<T>): Promise<T> {
    this.pendingFarm.add(work)
    void work.finally(() => this.pendingFarm.delete(work)).catch(() => {})
    return work
  }

  /** Resolves once every farm action sent so far (presence, waves, typing) has been applied. Used by tests. */
  async settled(): Promise<void> {
    while (this.pendingFarm.size) await Promise.allSettled([...this.pendingFarm])
  }

  /** Whether this connection may see the farm (who's on it, and farm chat): a person holding farm:read. */
  private async maySeeFarm(client: Client): Promise<boolean> {
    return client.identity.type === 'user' && hasPermission(client.identity, 'farm:read')
  }

  /**
   * Sends one connection a farm event, if it may see the farm at that moment. Events are checked and sent one
   * after another, in the order they happened: an edit never overtakes its message. `read` gives the message
   * as this person may see it; `holds` says, right before sending, whether it's still true.
   */
  private queueFarmEvent(
    client: Client,
    topic: 'presence' | 'farmChat',
    read: () => string | Promise<string>,
    holds: () => boolean = () => true
  ): Promise<void> {
    client.farmChain = (client.farmChain ?? Promise.resolve())
      .then(async () => {
        if (!this.isActiveSubscriber(client, topic)) return
        await this.withCurrentAccess(
          client,
          async () => ((await this.maySeeFarm(client)) ? read() : null),
          (json) => {
            if (json === null || !this.isActiveSubscriber(client, topic) || !holds()) return
            try {
              client.ws.send(json)
            } catch {
              this.forget(client, 'send-failed')
            }
          }
        )
      })
      .catch((error) => this.closeUnchecked(client, error))
    return this.track(client.farmChain)
  }

  /**
   * Whether this connection may act on the farm (appear, wave, type): a person
   * holding farm:chat. Checked per message (permissions are cached).
   */
  private async mayTalk(client: Client): Promise<boolean> {
    return client.identity.type === 'user' && hasPermission(client.identity, 'farm:chat')
  }

  /**
   * Records where someone is. Rate-limited per connection (a small token
   * bucket), and applied in the order sent, since the permission check is async.
   */
  private announcePresence(client: Client, focusInput: unknown): void {
    if (client.identity.type !== 'user') {
      this.send(client.ws, { type: 'error', message: 'Only people can be on the farm' })
      return
    }
    const parsed = parsePresenceFocus(focusInput)
    if (!parsed.ok) {
      this.send(client.ws, { type: 'error', message: 'Invalid presence' })
      return
    }
    const now = Date.now()
    const bucket = client.presenceBucket ?? { tokens: PRESENCE_BURST, at: now }
    bucket.tokens = Math.min(PRESENCE_BURST, bucket.tokens + ((now - bucket.at) / 1000) * PRESENCE_PER_SECOND)
    bucket.at = now
    client.presenceBucket = bucket
    if (bucket.tokens < 1) return
    bucket.tokens -= 1
    const userId = client.identity.userId
    client.presenceChain = (client.presenceChain ?? Promise.resolve())
      .then(() =>
        this.withCurrentAccess(
          client,
          () => this.mayTalk(client),
          async (allowed) => {
            if (!allowed) {
              this.send(client.ws, { type: 'error', message: 'You can’t appear on the farm' })
              return
            }
            if (this.clients.get(client.id) !== client) return
            const person = this.presence.announce(client.id, userId, parsed.focus)
            if (person) await this.deliverPresence({ person })
          }
        )
      )
      .catch((error) => console.error('[ws] presence delivery failed:', error))
    void this.track(client.presenceChain)
  }

  /** The scope a focus lives in, so each recipient sees it only if they may see that thing. */
  private async focusScope(focus: PresenceFocus): Promise<TopicScope> {
    switch (focus.kind) {
      case 'agent':
        return topicScope(`agents:${focus.agentId}`)
      case 'workstream':
        return topicScope(`workstreams:${focus.workstreamId}`)
      case 'squad':
        return { kind: 'squad', squadId: focus.squadId }
    }
  }

  /** A person as one recipient may see them: their focus only when the recipient can see it too. */
  private async personFor(
    client: Client,
    person: PresentPerson,
    profile: PresenceProfile,
    scope: TopicScope | null
  ): Promise<PresencePerson> {
    const visible = person.focus && scope ? await this.canAccessTopicScope(client, scope) : false
    return {
      userId: person.userId,
      name: personName(profile, await hasPermission(client.identity, 'users:read')),
      focus: visible ? person.focus : null,
      since: new Date(person.since).toISOString(),
      look: profile.look,
    }
  }

  /** Everyone else on the farm, for a person who just subscribed to presence. */
  private async sendPresenceSnapshot(client: Client): Promise<void> {
    const self = client.identity.type === 'user' ? client.identity.userId : null
    await this.queueFarmEvent(client, 'presence', async () => {
      const people = await Promise.all(
        this.presence
          .people()
          .filter((person) => person.userId !== self)
          .map(async (person) =>
            this.personFor(
              client,
              person,
              await presenceProfile(person.userId),
              person.focus ? await this.focusScope(person.focus) : null
            )
          )
      )
      return JSON.stringify({
        type: 'event',
        topic: 'presence',
        event: 'presence.snapshot',
        data: { people },
      } satisfies ServerMessage)
    })
  }

  /** Tells everyone else subscribed to presence that someone moved, arrived or left. */
  private async deliverPresence(change: { person: PresentPerson } | { left: string }): Promise<void> {
    const userId = 'left' in change ? change.left : change.person.userId
    const audience = [...this.clients.values()].filter(
      (client) =>
        client.identity.type === 'user' &&
        client.identity.userId !== userId &&
        this.isActiveSubscriber(client, 'presence')
    )
    if (!audience.length) return
    if ('left' in change) {
      const json = JSON.stringify({
        type: 'event',
        topic: 'presence',
        event: 'presence.left',
        data: { userId },
      } satisfies ServerMessage)
      await Promise.all(audience.map((client) => this.queueFarmEvent(client, 'presence', () => json)))
      return
    }
    const { person } = change
    const [profile, scope] = await Promise.all([
      presenceProfile(person.userId),
      person.focus ? this.focusScope(person.focus) : null,
    ])
    await Promise.all(
      audience.map((client) =>
        this.queueFarmEvent(
          client,
          'presence',
          async () =>
            JSON.stringify({
              type: 'event',
              topic: 'presence',
              event: 'presence.updated',
              data: { person: await this.personFor(client, person, profile, scope) },
            } satisfies ServerMessage),
          // They may have left or moved on while this was read. That has been, or will be, told on its own.
          () => this.presence.isCurrent(person)
        )
      )
    )
  }

  /** Shows everyone someone's new look straight away (after they save it), if they're on the farm. */
  refreshPresence(userId: string): void {
    forgetPresenceProfile(userId)
    const person = this.presence.person(userId)
    if (person)
      void this.track(this.deliverPresence({ person })).catch((error) =>
        console.error('[ws] presence delivery failed:', error)
      )
  }

  /**
   * Passes on a wave from someone on the farm to someone else on it, to
   * everyone on the farm but the waver (whose farm shows it straight away).
   * At most one every WAVE_MIN_GAP_MS per connection.
   */
  private async wave(client: Client, toUserId: unknown): Promise<void> {
    if (client.identity.type !== 'user' || !this.presence.isAnnounced(client.id)) return
    if (typeof toUserId !== 'string' || !this.presence.person(toUserId)) return
    const fromUserId = client.identity.userId
    if (toUserId === fromUserId) return
    const now = Date.now()
    if (now - (client.wavedAt ?? 0) < WAVE_MIN_GAP_MS) return
    client.wavedAt = now
    await this.withCurrentAccess(
      client,
      () => this.mayTalk(client),
      (allowed) => {
        if (!allowed || this.clients.get(client.id) !== client) return
        const json = JSON.stringify({
          type: 'event',
          topic: 'presence',
          event: 'presence.waved',
          data: { fromUserId, toUserId },
        } satisfies ServerMessage)
        for (const other of this.clients.values())
          if (
            other.identity.type === 'user' &&
            other.identity.userId !== fromUserId &&
            this.isActiveSubscriber(other, 'presence')
          )
            void this.queueFarmEvent(other, 'presence', () => json)
      }
    )
  }

  /** Passes on that someone is typing in a room they can use, at most every couple of seconds per room. */
  private async farmChatTyping(client: Client, roomId: unknown): Promise<void> {
    if (client.identity.type !== 'user' || typeof roomId !== 'string' || !UUID_PATTERN.test(roomId)) return
    const now = Date.now()
    client.typingAt ??= new Map()
    if (now - (client.typedAt ?? 0) < FARM_CHAT_TYPING_ANY_GAP_MS) return
    if (now - (client.typingAt.get(roomId) ?? 0) < FARM_CHAT_TYPING_MIN_GAP_MS) return
    client.typedAt = now
    client.typingAt.delete(roomId)
    client.typingAt.set(roomId, now)
    // Only the most recent rooms are remembered (Maps keep insertion order).
    while (client.typingAt.size > FARM_CHAT_TYPING_ROOMS) client.typingAt.delete(client.typingAt.keys().next().value!)
    const userId = client.identity.userId
    await this.withCurrentAccess(
      client,
      async () => {
        if (!(await this.mayTalk(client))) return null
        try {
          return await roomFor(roomId, userId)
        } catch (error) {
          if (error instanceof FarmChatError) return null
          throw error
        }
      },
      (room) => {
        if (room && this.clients.get(client.id) === client)
          this.sendFarmChat('farmChat.typing', { roomId, userId }, audienceOf(room) ?? undefined, userId)
      }
    )
  }

  /* ---- Typing in agent chats (see agent-chat-typing.ts) ---- */

  /**
   * A person says they're typing in an agent's chat, or stopped. Agents and
   * tokens are ignored. The sender must be allowed to read that conversation,
   * and it must be one several people may read (never a private one); each
   * recipient is checked too (deliverAgentChatTyping).
   */
  private agentChatTypingMessage(client: Client, agentId: unknown, typing: unknown): void {
    if (client.identity.type !== 'user') return
    if (typeof agentId !== 'string' || !UUID_PATTERN.test(agentId) || typeof typing !== 'boolean') {
      this.send(client.ws, { type: 'error', message: 'Invalid typing' })
      return
    }
    if (!typing) {
      const stop = this.agentChatTyping.stop(client.id, agentId)
      if (stop) this.queueAgentChatTyping(client, () => this.deliverAgentChatTyping(stop.agentId, stop.userId, false))
      return
    }
    const userId = client.identity.userId
    const entry = this.agentChatTyping.typing(client.id, userId, agentId)
    if (!entry) return
    this.queueAgentChatTyping(client, () =>
      this.withCurrentAccess(
        client,
        async () => {
          const scope = await agentChatTypingScope(agentId)
          return scope !== null && (await this.canAccessTopicScope(client, scope)) ? scope : null
        },
        async (scope) => {
          // Stopped (or closed) while the check ran: its stop is already queued, or nothing was shown.
          if (!this.agentChatTyping.isCurrent(client.id, entry)) return
          if (!scope) {
            // No access (any more): stop, and take back anything shown before access was lost.
            const stop = this.agentChatTyping.stop(client.id, agentId)
            if (stop) await this.deliverAgentChatTyping(stop.agentId, stop.userId, false)
            return
          }
          this.agentChatTyping.delivered(entry)
          await this.deliverAgentChatTyping(agentId, userId, true, scope)
        }
      )
    )
  }

  /** Runs a connection's typing work in the order its messages arrived (the access checks are async). */
  private queueAgentChatTyping(client: Client, work: () => Promise<void>): void {
    client.agentChatTypingChain = (client.agentChatTypingChain ?? Promise.resolve())
      .then(work)
      .catch((error) => console.error('[ws] agent chat typing failed:', error))
    void this.track(client.agentChatTypingChain)
  }

  /**
   * Tells the other people reading an agent's chat (subscribed to its topic and
   * allowed to read it now) that someone is typing there, with their name as
   * each may see it, or stopped. Never the typer's own connections, never agents.
   */
  private async deliverAgentChatTyping(
    agentId: string,
    userId: string,
    typing: boolean,
    knownScope?: TopicScope
  ): Promise<void> {
    const topic: Topic = `agents:${agentId}`
    const audience = [...this.clients.values()].filter(
      (client) =>
        client.identity.type === 'user' && client.identity.userId !== userId && this.isActiveSubscriber(client, topic)
    )
    if (!audience.length) return
    const scope = knownScope ?? (await agentChatTypingScope(agentId))
    if (!scope) return
    const profile = typing ? await presenceProfile(userId) : null
    await Promise.all(
      audience.map((client) =>
        this.withCurrentAccess(
          client,
          async (): Promise<AgentChatTypingEventData | null> => {
            if (!(await this.canAccessTopicScope(client, scope))) return null
            if (!profile) return { agentId, userId, typing: false }
            const name = personName(profile, await hasPermission(client.identity, 'users:read'))
            return { agentId, userId, typing: true, name }
          },
          (data) => {
            if (data && this.isActiveSubscriber(client, topic))
              this.send(client.ws, { type: 'event', topic, event: 'agentChat.typing', data })
          }
        )
      )
    )
  }

  /**
   * Sends a farm chat event to the people subscribed to farmChat who may see the
   * farm now: everyone for the general room and public rooms, only the given
   * people for a DM; never back to `except` (someone's own typing).
   */
  sendFarmChat(
    event:
      | 'farmChat.messageCreated'
      | 'farmChat.messageUpdated'
      | 'farmChat.messageDeleted'
      | 'farmChat.roomsChanged'
      | 'farmChat.typing',
    data: unknown,
    only?: Iterable<string>,
    except?: string
  ): void {
    const audience = only ? new Set(only) : null
    const json = JSON.stringify({ type: 'event', topic: 'farmChat', event, data } satisfies ServerMessage)
    for (const client of this.clients.values()) {
      if (client.identity.type !== 'user' || !this.isActiveSubscriber(client, 'farmChat')) continue
      if (audience && !audience.has(client.identity.userId)) continue
      if (except && client.identity.userId === except) continue
      void this.queueFarmEvent(client, 'farmChat', () => json)
    }
  }

  private send(ws: ServerWebSocket<unknown>, message: ServerMessage): void {
    if (ws.readyState !== undefined && ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify(message))
  }
}

function parseInboxRecipient(topic: string): string | null {
  return topic.startsWith('inbox:') ? topic.slice('inbox:'.length) : null
}

/** Recipient of an inbox-family event addressed to a saved Assistant conversation, else null. */
function privateAssistantRecipient(event: string, data: unknown): string | null {
  if (event !== 'assistant.activityChanged' && !event.startsWith('inbox.')) return null
  const recipientId = (data as { recipientId?: unknown } | null)?.recipientId
  return typeof recipientId === 'string' && parseAssistantInboxConversationId(recipientId) ? recipientId : null
}

function identityUserId(identity: Identity): string | null {
  if (identity.type === 'user') return identity.userId
  if (identity.type === 'agent') return identity.userId ?? null
  return null
}

function recipientMatchesIdentity(recipientId: string, identity: Identity): boolean {
  if (identity.type === 'user') {
    // A user matches only their own personal inbox id or their per-user voice
    // (workspace:<userId>) inbox. The shared system inbox topic is permission-gated
    // separately (see canReceive); it is never matched here.
    if (recipientId === identity.userId) return true
    return parseWorkspaceVoiceUserId(recipientId) === identity.userId
  }
  if (identity.type === 'agent') return identity.agentId === recipientId
  return false
}

export const wsManager = new WebSocketManager()
