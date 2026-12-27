import { describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { Context } from 'hono'
import { rememberAccessCheck } from '../../middleware/access-checks'
import { ConnectionRegistry } from '../auth/connection-registry'
import { CONNECTION_ENDS, type ConnectionEnd } from '../auth/connection-checks'
import type { AuthContext } from '../auth/resolve-token'
import { withStreamAccess } from './connection-access'

const noneEnded = async (auths: AuthContext[]) => auths.map(() => null)
const revoke = (registry: ConnectionRegistry, id: string) =>
  registry.apply({ kind: 'ended', subject: 'device', ids: [id] })

function contextFor(auth: AuthContext): Context {
  const values = new Map<string, unknown>([['authContext', auth]])
  return { get: (key: string) => values.get(key), set: (key: string, value: unknown) => values.set(key, value) } as any
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe('withStreamAccess', () => {
  test('aborts and closes an active stream when its device is revoked', async () => {
    const deviceTokenId = randomUUID()
    const registry = new ConnectionRegistry({ findEnded: noneEnded })
    const stream = { close: mock(() => {}) } as any
    let signal!: AbortSignal
    let release!: () => void
    let started!: () => void
    const work = new Promise<void>((resolve) => (release = resolve))
    const callbackStarted = new Promise<void>((resolve) => (started = resolve))
    const running = withStreamAccess(
      contextFor({ identity: { type: 'user', userId: randomUUID() }, deviceTokenId }),
      stream,
      async (value) => {
        signal = value
        started()
        await work
      },
      registry
    )
    await callbackStarted

    revoke(registry, deviceTokenId)

    expect(signal.aborted).toBe(true)
    expect(stream.close).toHaveBeenCalledTimes(1)
    expect(registry.connectionCount('device', deviceTokenId)).toBe(0)
    let settled = false
    void running.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    release()
    await running
    expect(settled).toBe(true)
  })

  test('a revoke during authoritative lookup prevents callback admission', async () => {
    const lookup = deferred<(ConnectionEnd | null)[]>()
    const deviceTokenId = randomUUID()
    const registry = new ConnectionRegistry({ findEnded: () => lookup.promise })
    const callback = mock(async () => {})
    const stream = { close: mock(() => {}) } as any
    const running = withStreamAccess(
      contextFor({ identity: { type: 'user', userId: randomUUID() }, deviceTokenId }),
      stream,
      callback,
      registry
    )

    expect(registry.connectionCount('device', deviceTokenId)).toBe(1)
    revoke(registry, deviceTokenId)
    lookup.resolve([null])
    await running

    expect(callback).not.toHaveBeenCalled()
    expect(stream.close).toHaveBeenCalledTimes(1)
    expect(registry.connectionCount('device', deviceTokenId)).toBe(0)
  })

  test('does not invoke the callback when admission is denied', async () => {
    const callback = mock(async () => {})
    const stream = { close: mock(() => {}) } as any
    const registry = new ConnectionRegistry({ findEnded: async () => [CONNECTION_ENDS.device] })
    const deviceTokenId = randomUUID()

    await withStreamAccess(
      contextFor({ identity: { type: 'user', userId: randomUUID() }, deviceTokenId }),
      stream,
      callback,
      registry
    )

    expect(callback).not.toHaveBeenCalled()
    expect(stream.close).toHaveBeenCalledTimes(1)
    expect(registry.connectionCount('device', deviceTokenId)).toBe(0)
  })

  test('disposes the lease after success and callback failure', async () => {
    const deviceTokenId = randomUUID()
    const registry = new ConnectionRegistry({ findEnded: noneEnded })
    const auth = contextFor({ identity: { type: 'user', userId: randomUUID() }, deviceTokenId })
    const stream = { close: mock(() => {}) } as any

    await withStreamAccess(auth, stream, async () => 'done', registry)
    expect(registry.connectionCount('device', deviceTokenId)).toBe(0)

    await expect(
      withStreamAccess(
        auth,
        stream,
        async () => {
          throw new Error('stream failed')
        },
        registry
      )
    ).rejects.toThrow('stream failed')
    expect(registry.connectionCount('device', deviceTokenId)).toBe(0)
  })

  test('removes a completed lease before a later revoke', async () => {
    const deviceTokenId = randomUUID()
    const registry = new ConnectionRegistry({ findEnded: noneEnded })
    const stream = { close: mock(() => {}) } as any

    await withStreamAccess(
      contextFor({ identity: { type: 'user', userId: randomUUID() }, deviceTokenId }),
      stream,
      async () => {},
      registry
    )
    expect(registry.connectionCount('device', deviceTokenId)).toBe(0)

    revoke(registry, deviceTokenId)
    expect(stream.close).not.toHaveBeenCalled()
  })

  test('another device revoke does not affect a non-device session stream', async () => {
    const otherDeviceId = randomUUID()
    const registry = new ConnectionRegistry({ findEnded: noneEnded })
    const stream = { close: mock(() => {}) } as any
    const otherClose = mock(() => {})
    await registry.register({ identity: { type: 'legacy' }, deviceTokenId: otherDeviceId }, otherClose)
    let signal!: AbortSignal
    const callback = mock(async (value: AbortSignal) => {
      signal = value
    })

    await withStreamAccess(
      contextFor({ identity: { type: 'legacy' }, deviceTokenId: null }),
      stream,
      callback,
      registry
    )
    revoke(registry, otherDeviceId)

    expect(callback).toHaveBeenCalledTimes(1)
    expect(signal.aborted).toBe(false)
    expect(stream.close).not.toHaveBeenCalled()
    expect(otherClose).toHaveBeenCalledTimes(1)
    expect(registry.connectionCount('device', otherDeviceId)).toBe(0)
  })

  test('ends the response when any permission its route checked is removed', async () => {
    const registry = new ConnectionRegistry({ findEnded: noneEnded })
    const c = contextFor({ identity: { type: 'user', userId: randomUUID() }, deviceTokenId: null })
    let second = true
    rememberAccessCheck(c, async () => true)
    rememberAccessCheck(c, async () => second)
    const stream = { close: mock(() => {}) } as any
    const aborted = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const running = withStreamAccess(
      c,
      stream,
      async (signal) => {
        signal.addEventListener('abort', () => aborted.resolve())
        started.resolve()
        await aborted.promise
      },
      registry
    )
    await started.promise
    await registry.recheckPermissions()
    expect(stream.close).not.toHaveBeenCalled()
    second = false
    await registry.recheckPermissions()
    await running
    expect(stream.close).toHaveBeenCalledTimes(1)
  })
})
