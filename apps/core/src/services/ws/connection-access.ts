import type { WSEvents } from 'hono/ws'
import type { AuthContext } from '../auth/resolve-token'
import { CONNECTION_ENDS, type ConnectionEnd } from '../auth/connection-checks'
import { connectionRegistry, type ConnectionHandle, type ConnectionRegistry } from '../auth/connection-registry'

type AdmissionState = 'pending' | 'open' | 'closed'

/** Messages a client may send before it is admitted (a page subscribes to every topic it shows at once). */
const MAX_PENDING_MESSAGES = 1000

/**
 * Ties a WebSocket to the credential that opened it: the socket is admitted once the credential is
 * checked again, and closes with a reason when the credential, or `authorize`, stops holding.
 */
export function withConnectionAccess<T extends { close(code?: number, reason?: string): void }>(
  auth: AuthContext,
  delegate: WSEvents<T>,
  options: { authorize?: () => Promise<boolean> } = {},
  registry: ConnectionRegistry = connectionRegistry
): WSEvents<T> {
  type OpenArgs = Parameters<NonNullable<WSEvents<T>['onOpen']>>
  type MessageArgs = Parameters<NonNullable<WSEvents<T>['onMessage']>>
  let state: AdmissionState = 'pending'
  let handle: ConnectionHandle | null = null
  let delegateStarted = false
  // Clients send as soon as the socket opens, before the check has answered: keep those in order.
  let pending: MessageArgs[] = []

  const close = (): boolean => {
    if (state === 'closed') return false
    state = 'closed'
    pending = []
    handle?.dispose()
    return true
  }
  const terminate = (end: ConnectionEnd, ws: OpenArgs[1]) => {
    if (!close()) return
    ws.raw?.close(end.code, end.reason)
    if (delegateStarted) delegate.onClose?.({ code: end.code, reason: end.reason } as CloseEvent, ws)
  }

  return {
    async onOpen(event: OpenArgs[0], ws: OpenArgs[1]) {
      // The registry may terminate before register() returns the handle.
      const registered = await registry.register(auth, (end) => terminate(end, ws), options)
      handle = registered
      if ((state as AdmissionState) === 'closed') {
        registered.dispose()
        return
      }
      if (!registered.isActive()) return
      state = 'open'
      delegateStarted = true
      try {
        const opening = delegate.onOpen?.(event, ws)
        const queued = pending
        pending = []
        for (const args of queued) if (registered.isActive()) void delegate.onMessage?.(...args)
        await opening
      } catch {
        terminate(CONNECTION_ENDS.failed, ws)
      }
    },
    onMessage(event, ws) {
      if (state === 'pending') {
        if (pending.length < MAX_PENDING_MESSAGES) pending.push([event, ws])
        else terminate(CONNECTION_ENDS.unavailable, ws)
        return
      }
      if (state !== 'open' || !handle?.isActive()) return
      return delegate.onMessage?.(event, ws)
    },
    onClose(event, ws) {
      if (close() && delegateStarted) return delegate.onClose?.(event, ws)
    },
    onError(event, ws) {
      if (state === 'closed') return
      if (delegateStarted) delegate.onError?.(event, ws)
      close()
      if (delegateStarted) return delegate.onClose?.({} as CloseEvent, ws)
    },
  }
}
