import { GHCR_SERVER_TIMEOUT_S } from '@ficus/shared'
import { readBoundedBody, RequestBodyTooLargeError } from '@ficus/shared/read-bounded-body'
import { Hono } from 'hono'
import { extendIdleTimeout } from '../middleware/read-deadline'
import { isGhcrAgent, type GhcrPull } from '../services/integrations/ghcr/pull'
import type { Identity } from '../services/rbac'

export function createGhcrPullRouter(pull: GhcrPull) {
  const router = new Hono()
  router.post('/pull', async (c) => {
    const identity: Identity | undefined = c.get('identity')
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    c.set('authzChecked', true)
    if (!isGhcrAgent(identity)) return c.json({ error: 'A squad agent is required' }, 403)
    if (c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json')
      return c.json({ error: 'A JSON image request is required' }, 400)
    let body: unknown
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedBody(c.req.raw, 1024)))
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) return c.json({ error: 'Image request is too large' }, 413)
      return c.json({ error: 'Invalid JSON image request' }, 400)
    }
    // Keep the real request, not a reconstructed body, so Bun extends this socket.
    extendIdleTimeout(c, GHCR_SERVER_TIMEOUT_S)
    const { status, ...result } = await pull(identity, body, c.req.raw.signal)
    return c.json(result, status, { 'Cache-Control': 'no-store' })
  })
  return router
}
