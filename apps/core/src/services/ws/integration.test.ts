import { afterEach, describe, test, expect, beforeEach, mock, spyOn } from 'bun:test'
import { WebSocketManager } from './manager'
import { setupEventBridge } from './bridge'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { cleanupTestRbac, createTestAdmin } from '../../test-utils'
import { createDeviceToken, revokeDeviceToken } from '../auth/device-tokens'
import { createWsTicket, consumeWsTicket } from '../auth/ws-ticket'
import { resolveTokenContext } from '../auth/resolve-token'
import { app } from '../../index'
import { websocket } from '@hono/bun'
import { withConnectionAccess } from './connection-access'
import { db } from '../../db'
import { agents, squads, users } from '../../db/schema'
import { eq } from 'drizzle-orm'
import { holdNextSelects } from '../../test-utils/held-select'

const REVOCATION_PREFIX = 'ws-revocation-integration'
const privateAgentId = '11111111-1111-4111-8111-111111111111'
const ownerUserId = '22222222-2222-4222-8222-222222222222'

async function withRbacCleanup<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } finally {
    await cleanupTestRbac(REVOCATION_PREFIX)
  }
}

afterEach(async () => {
  await db.delete(agents).where(eq(agents.id, privateAgentId))
  await db.delete(users).where(eq(users.id, ownerUserId))
})

describe('WebSocket Integration', () => {
  let manager: WebSocketManager
  let receivedMessages: string[]
  let mockWs: any
  let removeBridge: () => void

  beforeEach(() => {
    manager = new WebSocketManager()
    eventEmitter.removeAllListeners()
    removeBridge = setupEventBridge(manager)

    receivedMessages = []
    mockWs = {
      send: (data: string) => {
        receivedMessages.push(data)
      },
    }
  })

  afterEach(() => removeBridge())

  test('production /ws upgrade preserves direct and ticket device provenance through committed revoke', () =>
    withRbacCleanup(async () => {
      const user = await createTestAdmin({ prefix: REVOCATION_PREFIX, canonicalAdmin: true })
      const device = await createDeviceToken({ userId: user.id, name: 'Production WS', platform: 'cli' })
      const ticket = await createWsTicket(user.id, device.id)
      const server = Bun.serve({ port: 0, fetch: app.fetch, websocket })
      const open = (query: string) =>
        new Promise<WebSocket>((resolve, reject) => {
          const socket = new WebSocket(`ws://localhost:${server.port}/ws?${query}`)
          socket.addEventListener('open', () => resolve(socket), { once: true })
          socket.addEventListener('error', () => reject(new Error('websocket failed to open')), { once: true })
        })
      const direct = await open(`token=${encodeURIComponent(device.token)}`)
      const ticketSocket = await open(`ticket=${encodeURIComponent(ticket)}`)
      const session = await open(`token=${encodeURIComponent(user.token)}`)
      const closed = (socket: WebSocket) =>
        new Promise<CloseEvent>((resolve) =>
          socket.addEventListener('close', (event) => resolve(event), { once: true })
        )
      const directClosed = closed(direct)
      const ticketClosed = closed(ticketSocket)

      await revokeDeviceToken(user.id, device.id)

      expect((await directClosed).code).toBe(4401)
      expect((await ticketClosed).code).toBe(4401)
      expect(session.readyState).toBe(WebSocket.OPEN)
      const sessionClosed = closed(session)
      session.close()
      await sessionClosed
      void server.stop(true)
    }))

  test('committed revoke closes all sockets for one device while other device and session sockets survive', () =>
    withRbacCleanup(async () => {
      const user = await createTestAdmin({ prefix: REVOCATION_PREFIX, canonicalAdmin: true })
      const deviceA = await createDeviceToken({ userId: user.id, name: 'A', platform: 'cli' })
      const deviceB = await createDeviceToken({ userId: user.id, name: 'B', platform: 'cli' })
      const closeA1 = mock(() => {})
      const closeA2 = mock(() => {})
      const closeB = mock(() => {})
      const closeSession = mock(() => {})
      const delegate = { onOpen() {}, onMessage() {}, onClose() {}, onError() {} }
      const makeSocket = async (deviceTokenId: string | null, close: () => void) => {
        const handlers = withConnectionAccess(
          { identity: { type: 'user', userId: user.id }, deviceTokenId },
          delegate as any
        )
        await handlers.onOpen?.({} as any, { raw: { close } } as any)
        return handlers
      }
      const outstandingTicket = await createWsTicket(user.id, deviceA.id)
      await makeSocket(deviceA.id, closeA1)
      await makeSocket(deviceA.id, closeA2)
      await makeSocket(deviceB.id, closeB)
      await makeSocket(null, closeSession)

      await revokeDeviceToken(user.id, deviceA.id)

      expect(closeA1).toHaveBeenCalledWith(4401, 'This device is no longer paired. Pair it again.')
      expect(closeA2).toHaveBeenCalledWith(4401, 'This device is no longer paired. Pair it again.')
      expect(closeB).not.toHaveBeenCalled()
      expect(closeSession).not.toHaveBeenCalled()
      expect(await resolveTokenContext(deviceA.token)).toBeNull()
      expect(await consumeWsTicket(outstandingTicket)).toBeNull()

      const reconnect = await makeSocket(
        deviceA.id,
        mock(() => {})
      )
      const lateMessage = mock(() => {})
      ;(delegate as any).onMessage = lateMessage
      reconnect.onMessage?.({ data: 'late' } as any, {} as any)
      expect(lateMessage).not.toHaveBeenCalled()
    }))

  test('message events reach a private owner on collection and instance topics only', async () => {
    await db.insert(users).values({ id: ownerUserId, email: 'ws-integration-owner@example.com' })
    await db.insert(agents).values({ id: privateAgentId, agentTypeId: 'system-manager', ownerUserId })
    const foreignMessages: string[] = []
    const foreignWs = { send: (data: string) => foreignMessages.push(data) } as any
    const ownerClient = manager.addClient(mockWs, { type: 'user', userId: ownerUserId })
    const foreignClient = manager.addClient(foreignWs, { type: 'legacy' })
    await manager.subscribe(ownerClient, `agents:${privateAgentId}`)
    await manager.subscribe(ownerClient, 'agents')
    await manager.subscribe(foreignClient, 'agents')
    expect(receivedMessages.map((message) => JSON.parse(message))).toEqual([
      { type: 'subscribed', topic: `agents:${privateAgentId}` },
      { type: 'subscribed', topic: 'agents' },
    ])
    receivedMessages = []
    foreignMessages.length = 0
    const framesReceived = Promise.withResolvers<void>()
    const originalSend = mockWs.send
    mockWs.send = (data: string) => {
      originalSend(data)
      if (receivedMessages.length === 2) framesReceived.resolve()
    }

    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      eventEmitter.emit('message.created', { messageId: 'msg-1', agentId: privateAgentId })
      await Promise.race([
        framesReceived.promise,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error(`Timed out waiting for 2 owner frames; received ${receivedMessages.length}`)),
            2_000
          )
        }),
      ])
    } finally {
      if (timeout) clearTimeout(timeout)
    }

    expect(receivedMessages).toHaveLength(2)
    expect(receivedMessages.map((message) => JSON.parse(message).topic).sort()).toEqual([
      'agents',
      `agents:${privateAgentId}`,
    ])
    expect(
      receivedMessages.every((message) => {
        const frame = JSON.parse(message)
        return (
          frame.event === 'message.created' && frame.data.agentId === privateAgentId && frame.data.messageId === 'msg-1'
        )
      })
    ).toBe(true)
    expect(foreignMessages).toHaveLength(0)
  })

  describe("an agent's access follows the agent", () => {
    const squadId = crypto.randomUUID()
    const parentId = crypto.randomUUID()
    const childId = crypto.randomUUID()
    const topic = `squads:${squadId}` as const

    beforeEach(async () => {
      await db.insert(squads).values({ id: squadId, name: `Agent access ${squadId}`, purpose: 'test' })
      await db.insert(agents).values([
        { id: parentId, agentTypeId: 'worker', squadId },
        { id: childId, agentTypeId: 'worker', squadId, parentAgentId: parentId },
      ])
    })
    afterEach(async () => {
      await db.delete(agents).where(eq(agents.id, parentId)) // and its child
      await db.delete(squads).where(eq(squads.id, squadId))
    })

    async function connect(agentId: string) {
      await manager.subscribe(manager.addClient(mockWs, { type: 'agent', agentId, squadId }), topic)
      expect(receivedMessages.splice(0).map((message) => JSON.parse(message).type)).toEqual(['subscribed'])
    }
    const deliver = () => manager.broadcast(topic, 'squad.updated', { squadId })
    const setStatus = (id: string, status: 'idle' | 'dormant' | 'terminated') =>
      db.update(agents).set({ status }).where(eq(agents.id, id))

    /** Announces that an agent changed, as this process does or as the worker process does. */
    async function announce(by: 'this process' | 'the worker', event: 'agent.updated' | 'agent.terminated') {
      const data = { agentId: parentId, squadId }
      if (by === 'this process') return eventEmitter.emit(event, data)
      let receive!: (payload: string) => void
      const stop = await eventEmitter.startListening(async (_channel, callback) => {
        receive = callback
        return async () => {}
      })
      receive(JSON.stringify({ event, data, source: 'worker' }))
      await stop()
    }

    test.each([
      { by: 'this process', event: 'agent.updated', agentId: parentId },
      { by: 'the worker', event: 'agent.updated', agentId: parentId },
      { by: 'the worker', event: 'agent.terminated', agentId: parentId },
      { by: 'the worker', event: 'agent.updated', agentId: childId },
    ] as const)('terminated by $by ($event)', async ({ by, event, agentId }) => {
      await connect(agentId)
      await deliver() // its access is cached now
      expect(receivedMessages).toHaveLength(1)
      await setStatus(parentId, 'terminated')
      await announce(by, event)
      await deliver()
      expect(receivedMessages).toHaveLength(1)
    })

    test('terminated while its access is being read', async () => {
      await connect(parentId)
      await announce('the worker', 'agent.updated') // nothing cached: the next delivery reads
      const held = holdNextSelects()
      try {
        const delivery = deliver()
        await held.read
        await setStatus(parentId, 'terminated')
        await announce('the worker', 'agent.updated')
        held.release()
        await delivery
      } finally {
        held.release()
      }
      await deliver()
      expect(receivedMessages).toEqual([])
    })

    test('an agent that wakes up hears again, though no event says it woke', async () => {
      await connect(parentId)
      await setStatus(parentId, 'dormant')
      await announce('the worker', 'agent.updated')
      await deliver()
      expect(receivedMessages).toEqual([])
      await setStatus(parentId, 'idle')
      await deliver()
      expect(receivedMessages).toHaveLength(1)
    })

    test('agents of another squad keep their cached access', async () => {
      await connect(parentId)
      const reads = spyOn(db, 'select')
      try {
        eventEmitter.emit('agent.updated', { agentId: crypto.randomUUID(), squadId: crypto.randomUUID() })
        await deliver()
        expect(reads).not.toHaveBeenCalled()
      } finally {
        reads.mockRestore()
      }
      expect(receivedMessages).toHaveLength(1)
    })
  })
})
