import { describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { CONNECTION_ENDS, type ConnectionEnd, type FindEndedConnections } from '../auth/connection-checks'
import { ConnectionRegistry } from '../auth/connection-registry'
import { withConnectionAccess } from './connection-access'
import { createSystemLogsWebSocketHandlers } from './system-logs'

const noneEnded: FindEndedConnections = async (auths) => auths.map(() => null)
const revoke = (registry: ConnectionRegistry, id: string) =>
  registry.apply({ kind: 'ended', subject: 'device', ids: [id] })

function fixture(findEnded = noneEnded, authorize?: () => Promise<boolean>) {
  const deviceTokenId = randomUUID()
  const registry = new ConnectionRegistry({ findEnded })
  const raw = { close: mock(() => {}) }
  const ws = { raw } as any
  const delegate = {
    onOpen: mock(async () => {}),
    onMessage: mock(() => {}),
    onClose: mock(() => {}),
    onError: mock(() => {}),
  }
  const handlers = withConnectionAccess(
    { identity: { type: 'user', userId: randomUUID() }, deviceTokenId },
    delegate,
    { authorize },
    registry
  )
  return { deviceTokenId, registry, raw, ws, delegate, handlers }
}

describe('withConnectionAccess', () => {
  test('holds early messages until the credential is checked, then delivers them in order', async () => {
    let release!: (ended: (ConnectionEnd | null)[]) => void
    const lookup = new Promise<(ConnectionEnd | null)[]>((resolve) => (release = resolve))
    const f = fixture(() => lookup)
    const opening = f.handlers.onOpen?.({} as any, f.ws)
    f.handlers.onMessage?.({ data: 'pending' } as any, f.ws)
    expect(f.delegate.onMessage).not.toHaveBeenCalled()
    release([null])
    await opening
    f.handlers.onMessage?.({ data: 'active' } as any, f.ws)
    expect((f.delegate.onMessage.mock.calls as any[]).map(([event]) => event.data)).toEqual(['pending', 'active'])
  })

  test('never delivers messages sent before a refused admission', async () => {
    const f = fixture(async () => [CONNECTION_ENDS.session])
    const opening = f.handlers.onOpen?.({} as any, f.ws)
    f.handlers.onMessage?.({ data: 'early' } as any, f.ws)
    await opening
    expect(f.raw.close).toHaveBeenCalledWith(4401, CONNECTION_ENDS.session.reason)
    expect(f.delegate.onOpen).not.toHaveBeenCalled()
    expect(f.delegate.onMessage).not.toHaveBeenCalled()
    expect(f.delegate.onClose).not.toHaveBeenCalled()
  })

  test('closes with its own code when only the permission is gone', async () => {
    let allowed = true
    const f = fixture(noneEnded, async () => allowed)
    await f.handlers.onOpen?.({} as any, f.ws)
    allowed = false
    await f.registry.recheckPermissions()
    expect(f.raw.close).toHaveBeenCalledWith(4403, CONNECTION_ENDS.access.reason)
    expect(f.delegate.onClose).toHaveBeenCalledTimes(1)
  })

  test('a log search asks for its message only once messages are admitted', async () => {
    const deviceTokenId = randomUUID()
    const sent: Array<Record<string, unknown>> = []
    let answer: unknown
    const ws = {
      raw: {
        close: mock(() => {}),
        send(data: string) {
          const message = JSON.parse(data)
          sent.push(message)
          // The caller answers from another turn of the event loop, like a real connection.
          if (message.type === 'search-ready') {
            answer = new Promise<void>((resolve) =>
              setImmediate(async () => {
                await handlers.onMessage?.({ data: '{"since":"9d"}' } as any, ws)
                resolve()
              })
            )
          }
        },
      },
    } as any
    const handlers = withConnectionAccess(
      { identity: { type: 'user', userId: randomUUID() }, deviceTokenId },
      createSystemLogsWebSocketHandlers({ components: ['api'], tailLines: 1, follow: false, search: 'message' }),
      {},
      new ConnectionRegistry({ findEnded: noneEnded })
    )
    await handlers.onOpen?.({} as any, ws)
    await answer
    expect(sent.at(-1)).toMatchObject({ type: 'error', code: 'SEARCH_INVALID' })
    expect(ws.raw.close).toHaveBeenCalledTimes(1)
    await handlers.onClose?.({} as any, ws)
  })

  test('disposes registration that resolves after the socket already closed', async () => {
    let release!: (ended: (ConnectionEnd | null)[]) => void
    const lookup = new Promise<(ConnectionEnd | null)[]>((resolve) => (release = resolve))
    const f = fixture(() => lookup)
    const opening = f.handlers.onOpen?.({} as any, f.ws)

    f.handlers.onClose?.({} as any, f.ws)
    release([null])
    await opening

    expect(f.registry.connectionCount('device', f.deviceTokenId)).toBe(0)
    expect(f.delegate.onOpen).not.toHaveBeenCalled()
  })

  test('revocation closes with a reason and denies messages before onClose', async () => {
    const f = fixture()
    await f.handlers.onOpen?.({} as any, f.ws)
    revoke(f.registry, f.deviceTokenId)
    f.handlers.onMessage?.({ data: 'late' } as any, f.ws)
    expect(f.raw.close).toHaveBeenCalledWith(4401, CONNECTION_ENDS.device.reason)
    expect(f.delegate.onMessage).not.toHaveBeenCalled()
    expect(f.delegate.onClose).toHaveBeenCalledTimes(1)
    f.handlers.onClose?.({} as any, f.ws)
    expect(f.delegate.onClose).toHaveBeenCalledTimes(1)
  })

  test('cleans up once when async delegate open rejects', async () => {
    const f = fixture()
    f.delegate.onOpen.mockImplementation(async () => {
      throw new Error('open failed')
    })

    await f.handlers.onOpen?.({} as any, f.ws)
    f.handlers.onClose?.({} as any, f.ws)

    expect(f.raw.close).toHaveBeenCalledWith(1011, CONNECTION_ENDS.failed.reason)
    expect(f.delegate.onClose).toHaveBeenCalledTimes(1)
    expect(f.registry.connectionCount('device', f.deviceTokenId)).toBe(0)
  })

  test('revoke wins while async delegate open is awaiting', async () => {
    let finishOpen!: () => void
    const openingDelegate = new Promise<void>((resolve) => (finishOpen = resolve))
    const f = fixture()
    f.delegate.onOpen.mockImplementation(() => openingDelegate)
    const opening = f.handlers.onOpen?.({} as any, f.ws)
    await new Promise((resolve) => queueMicrotask(resolve))

    revoke(f.registry, f.deviceTokenId)
    finishOpen()
    await opening
    f.handlers.onMessage?.({ data: 'late' } as any, f.ws)

    expect(f.delegate.onMessage).not.toHaveBeenCalled()
    expect(f.delegate.onClose).toHaveBeenCalledTimes(1)
  })

  test('lets an admitted async message finish but denies the next message after revoke', async () => {
    let finishMessage!: () => void
    const admitted = new Promise<void>((resolve) => (finishMessage = resolve))
    const f = fixture()
    f.delegate.onMessage.mockImplementation(() => admitted)
    await f.handlers.onOpen?.({} as any, f.ws)

    const inFlight = f.handlers.onMessage?.({ data: 'admitted' } as any, f.ws)
    revoke(f.registry, f.deviceTokenId)
    f.handlers.onMessage?.({ data: 'denied' } as any, f.ws)
    let settled = false
    void Promise.resolve(inFlight).then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    finishMessage()
    await inFlight

    expect(settled).toBe(true)
    expect(f.delegate.onMessage).toHaveBeenCalledTimes(1)
  })

  test('error disposes and delegates cleanup only once', async () => {
    const f = fixture()
    await f.handlers.onOpen?.({} as any, f.ws)
    f.handlers.onError?.({} as any, f.ws)
    f.handlers.onClose?.({} as any, f.ws)

    expect(f.delegate.onError).toHaveBeenCalledTimes(1)
    expect(f.delegate.onClose).toHaveBeenCalledTimes(1)
    expect(f.registry.connectionCount('device', f.deviceTokenId)).toBe(0)
  })
})
