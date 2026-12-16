import { readBoundedBody, RequestBodyTooLargeError } from '@ficus/shared/read-bounded-body'
import { Hono } from 'hono'
import { z } from 'zod'
import { requirePermission } from '../middleware/require-permission'
import {
  GhcrSettingsConflict,
  ghcrUpdateSchema,
  readGitHubGhcrSettings,
  updateGitHubGhcrSettings,
} from '../services/integrations/ghcr/accounts'
import { auditActor } from '../services/rbac'

export function createGhcrSettingsRouter() {
  return new Hono()
    .get('/:connectionId/ghcr', requirePermission('integrations:read:github'), async (c) => {
      c.header('Cache-Control', 'no-store')
      const id = z.uuid().safeParse(c.req.param('connectionId'))
      if (!id.success) return c.json({ error: 'GitHub connection not found' }, 404)
      const result = await readGitHubGhcrSettings(id.data)
      return result ? c.json(result) : c.json({ error: 'GitHub connection not found' }, 404)
    })
    .patch('/:connectionId/ghcr', requirePermission('integrations:write:github'), async (c) => {
      c.header('Cache-Control', 'no-store')
      const id = z.uuid().safeParse(c.req.param('connectionId'))
      if (!id.success) return c.json({ error: 'GitHub connection not found' }, 404)
      if (c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json')
        return c.json({ error: 'A JSON GHCR settings request is required' }, 400)
      let body: unknown
      try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedBody(c.req.raw, 32 * 1024)))
      } catch (error) {
        return error instanceof RequestBodyTooLargeError
          ? c.json({ error: 'GHCR settings request is too large' }, 413)
          : c.json({ error: 'Invalid JSON GHCR settings request' }, 400)
      }
      const parsed = ghcrUpdateSchema.safeParse(body)
      if (!parsed.success)
        return c.json(
          {
            error:
              'Invalid GHCR settings. Check the registry login, GHCR tag or digest references, and the classic PAT and its optional ISO expiry.',
          },
          400
        )
      try {
        const result = await updateGitHubGhcrSettings(id.data, parsed.data, auditActor(c.get('identity')))
        return result ? c.json(result) : c.json({ error: 'GitHub connection not found' }, 404)
      } catch (error) {
        // Never pass request-bearing exceptions or validation input to the HTTP logger.
        return error instanceof GhcrSettingsConflict
          ? c.json({ error: error.message }, 409)
          : c.json({ error: 'Could not save GHCR settings' }, 503)
      }
    })
}
