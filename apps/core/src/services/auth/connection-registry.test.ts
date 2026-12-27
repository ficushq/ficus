import { describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { CONNECTION_ENDS, type ConnectionEnd } from './connection-checks'
import { CONNECTION_RECHECK_INTERVAL_MS, ConnectionRegistry, type ConnectionRegistryDeps } from './connection-registry'
import type { AccessChangeHandler } from './access-events'
import type { AuthContext, CredentialRef } from './resolve-token'

function auth(options: { userId?: string; deviceTokenId?: string; credential?: CredentialRef } = {}): AuthContext {
  return {
    identity: { type: 'user', userId: options.userId ?? randomUUID() },
    deviceTokenId: options.deviceTokenId ?? null,
    credential: options.credential,
  }
}
const session = (id = randomUUID(), expiresAt: Date | null = null): CredentialRef => ({
  kind: 'session',
  id,
  expiresAt,
})
const noneEnded = async (auths: AuthContext[]) => auths.map(() => null)
const registryWith = (deps: Partial<ConnectionRegistryDeps> = {}) =>
  new ConnectionRegistry({ findEnded: noneEnded, ...deps })
const closer = () => mock((_end: ConnectionEnd) => {})

describe('ConnectionRegistry', () => {
  test('ends only the connections of what ended, before apply returns', async () => {
    const userId = randomUUID()
    const here = session()
    const elsewhere = session()
    const system: AuthContext = {
      identity: { type: 'system', systemTokenId: 'x', name: 'x', scopes: [] },
      deviceTokenId: null,
      credential: { kind: 'system-token', id: randomUUID(), expiresAt: null },
    }
    const [closeHere, closeElsewhere, closeOther, closeSystem] = [closer(), closer(), closer(), closer()]
    const registry = registryWith()
    await registry.register(auth({ userId, credential: here }), closeHere)
    await registry.register(auth({ userId, credential: elsewhere }), closeElsewhere)
    await registry.register(auth({ credential: session() }), closeOther)
    await registry.register(system, closeSystem)

    registry.apply({ kind: 'ended', subject: 'session', ids: [here.id] })
    expect(closeHere).toHaveBeenCalledWith(CONNECTION_ENDS.session)
    expect(closeElsewhere).not.toHaveBeenCalled()

    registry.apply({ kind: 'ended', subject: 'user', ids: [userId] })
    expect(closeHere).toHaveBeenCalledTimes(1)
    expect(closeElsewhere).toHaveBeenCalledWith(CONNECTION_ENDS.account)

    registry.apply({ kind: 'ended', subject: 'system-token', ids: [system.credential!.id] })
    expect(closeSystem).toHaveBeenCalledWith(CONNECTION_ENDS.token)
    expect(closeOther).not.toHaveBeenCalled()
  })

  test('a connection that cannot close does not keep the others open', async () => {
    const userId = randomUUID()
    const later = closer()
    const registry = registryWith()
    await registry.register(auth({ userId }), () => {
      throw new Error('close failed')
    })
    await registry.register(auth({ userId }), later)
    registry.apply({ kind: 'ended', subject: 'user', ids: [userId] })
    expect(later).toHaveBeenCalledTimes(1)
    expect(registry.connectionCount('user', userId)).toBe(0)
  })

  test('ending while admission is still being checked cannot be undone by the check', async () => {
    const checked = Promise.withResolvers<(ConnectionEnd | null)[]>()
    const deviceTokenId = randomUUID()
    const close = closer()
    const registry = registryWith({ findEnded: () => checked.promise })
    const registering = registry.register(auth({ deviceTokenId }), close)
    registry.apply({ kind: 'ended', subject: 'device', ids: [deviceTokenId] })
    checked.resolve([null])
    const handle = await registering
    expect(handle.isActive()).toBe(false)
    expect(close).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith(CONNECTION_ENDS.device)
  })

  test('refuses a credential that ended, or access that was removed, just before it registered', async () => {
    const ended = closer()
    const refused = await registryWith({ findEnded: async () => [CONNECTION_ENDS.session] }).register(auth(), ended)
    expect(refused.isActive()).toBe(false)
    expect(ended).toHaveBeenCalledWith(CONNECTION_ENDS.session)

    const removed = closer()
    const handle = await registryWith().register(auth(), removed, { authorize: async () => false })
    expect(handle.isActive()).toBe(false)
    expect(removed).toHaveBeenCalledWith(CONNECTION_ENDS.access)
  })

  test('fails closed when a new connection cannot be checked', async () => {
    const close = closer()
    const registry = registryWith({
      findEnded: async () => {
        throw new Error('database unavailable')
      },
    })
    expect((await registry.register(auth(), close)).isActive()).toBe(false)
    expect(close).toHaveBeenCalledWith(CONNECTION_ENDS.unavailable)
  })

  test('changed permissions close only connections that lost them', async () => {
    let allowed = true
    const [kept, lost, unscoped] = [closer(), closer(), closer()]
    const registry = registryWith()
    await registry.register(auth(), kept, { authorize: async () => true })
    await registry.register(auth(), lost, { authorize: async () => allowed })
    await registry.register(auth(), unscoped)
    allowed = false
    await registry.recheckPermissions()
    expect(lost).toHaveBeenCalledWith(CONNECTION_ENDS.access)
    expect(kept).not.toHaveBeenCalled()
    expect(unscoped).not.toHaveBeenCalled()
  })

  test('the periodic check finds an end nobody announced, and keeps connections when it cannot read', async () => {
    const credential = session()
    const close = closer()
    let answer: () => Promise<(ConnectionEnd | null)[]> = async () => [null]
    let task!: () => Promise<void>
    let intervalMs = 0
    const beforeRecheck = mock(() => {})
    const registry = registryWith({
      findEnded: () => answer(),
      onPeerChange: async () => async () => {},
      createRunner: ((options: { intervalMs: number; task: () => Promise<void> }) => {
        ;({ intervalMs, task } = options)
        return { start() {}, async stop() {} }
      }) as any,
    })
    await registry.start({ beforeRecheck })
    expect(intervalMs).toBe(CONNECTION_RECHECK_INTERVAL_MS)
    expect(CONNECTION_RECHECK_INTERVAL_MS).toBe(30_000)
    await task()
    expect(beforeRecheck).not.toHaveBeenCalled()

    await registry.register(auth({ credential }), close)
    answer = async () => {
      throw new Error('database unavailable')
    }
    await expect(task()).rejects.toThrow('database unavailable')
    expect(close).not.toHaveBeenCalled()

    answer = async () => [CONNECTION_ENDS.session]
    await task()
    expect(beforeRecheck).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledWith(CONNECTION_ENDS.session)
    await registry.stop()
  })

  test('acts on a change from the other process', async () => {
    let peer!: AccessChangeHandler
    const deviceTokenId = randomUUID()
    const close = closer()
    const onPeerPermissionsChanged = mock(() => {})
    const registry = registryWith({
      onPeerChange: async (handler) => {
        peer = handler
        return async () => {}
      },
    })
    await registry.start({ onPeerPermissionsChanged })
    await registry.register(auth({ deviceTokenId }), close)
    peer({ kind: 'ended', subject: 'device', ids: [deviceTokenId] })
    expect(close).toHaveBeenCalledWith(CONNECTION_ENDS.device)
    expect(onPeerPermissionsChanged).not.toHaveBeenCalled()
    peer({ kind: 'permissions' })
    expect(onPeerPermissionsChanged).toHaveBeenCalledTimes(1)
    await registry.stop()
  })

  test('ends a session the moment it expires, even one longer than a timer can wait', async () => {
    let now = 1_000_000
    const timers: { task: () => void; ms: number; canceled: boolean }[] = []
    const registry = registryWith({
      now: () => now,
      schedule: (task, ms) => {
        const timer = { task, ms, canceled: false }
        timers.push(timer)
        return () => (timer.canceled = true)
      },
    })
    const close = closer()
    const days = 24 * 60 * 60_000
    await registry.register(auth({ credential: session(undefined, new Date(now + 30 * days)) }), close)
    expect(timers[0]!.ms).toBe(2 ** 31 - 1)
    now += timers[0]!.ms
    timers[0]!.task()
    expect(close).not.toHaveBeenCalled()
    now += timers[1]!.ms
    timers[1]!.task()
    expect(close).toHaveBeenCalledWith(CONNECTION_ENDS.session)

    const handle = await registry.register(auth({ credential: session(undefined, new Date(now + 1000)) }), closer())
    handle.dispose()
    expect(timers[2]!.canceled).toBe(true)
  })

  test('stopping closes everything as a restart, not as a sign-out', async () => {
    const checked = Promise.withResolvers<(ConnectionEnd | null)[]>()
    const [active, pending, late] = [closer(), closer(), closer()]
    let first = true
    const registry = registryWith({
      findEnded: () => {
        if (!first) return checked.promise
        first = false
        return Promise.resolve([null])
      },
    })
    await registry.register(auth(), active)
    const registering = registry.register(auth(), pending)
    await registry.stop()
    checked.resolve([null])
    expect((await registering).isActive()).toBe(false)
    await registry.register(auth(), late)
    for (const close of [active, pending, late]) {
      expect(close).toHaveBeenCalledTimes(1)
      expect(close).toHaveBeenCalledWith(CONNECTION_ENDS.restarting)
    }
  })
})
