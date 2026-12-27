import type { Context } from 'hono'
import type { SSEStreamingApi } from 'hono/streaming'
import { requestStillAuthorized } from '../../middleware/access-checks'
import { connectionRegistry, type ConnectionRegistry } from '../auth/connection-registry'

/**
 * Runs an SSE response for as long as the request's credential, and every permission its route
 * guards checked, still hold. When they stop holding, the signal aborts and the response ends.
 */
export async function withStreamAccess<T>(
  c: Context,
  stream: SSEStreamingApi,
  callback: (signal: AbortSignal) => Promise<T>,
  registry: ConnectionRegistry = connectionRegistry
): Promise<T | undefined> {
  const controller = new AbortController()
  const auth = c.get('authContext')
  // Only routes mounted without the identity middleware (unit tests) have none.
  if (!auth) return callback(controller.signal)

  const handle = await registry.register(
    auth,
    () => {
      controller.abort()
      void stream.close()
    },
    { authorize: requestStillAuthorized(c) }
  )
  if (!handle.isActive()) return undefined
  try {
    return await callback(controller.signal)
  } finally {
    handle.dispose()
  }
}
