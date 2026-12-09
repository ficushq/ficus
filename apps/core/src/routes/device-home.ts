import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'

/**
 * `GET /api/device/home`: everything a small always-on client (Ficus Paper) draws on its home
 * screen, in one response instead of five requests:
 *
 *   presence   GET /api/activity/presence[?steps=1]
 *   pending    GET /api/actions/pending
 *   finished   GET /api/workstreams?statuses=done&omitDescription=true&completedAfter=…&limit=…
 *   voice      GET /api/voice/status
 *   publicUrl  GET /api/public-url
 *
 * Each part is the body its own route answers this caller, produced by dispatching to that route
 * with the caller's own credentials. So the parts never drift from the routes, and every
 * permission check is the route's own. `presence` and `pending` are required: if either refuses,
 * the whole response is that refusal. Any other part is null when its route refuses (a caller
 * without voice permission) or when it was not asked for (`finished` without `finishedAfter`).
 */

const query = z.object({
  steps: z.literal('1').optional(),
  finishedAfter: z.string().datetime().optional(),
  finishedLimit: z.coerce.number().int().min(1).max(20).optional(),
})

/** Headers that identify the caller. Everything else belongs to this request, not the inner ones. */
const FORWARDED = ['authorization', 'cookie', 'x-forwarded-for', 'user-agent']

export type RouteDispatch = (path: string, headers: Headers) => Response | Promise<Response>

export function createDeviceHomeRouter(dispatch: RouteDispatch) {
  return new Hono().get('/home', zValidator('query', query), async (c) => {
    if (!c.get('identity')) return c.json({ error: 'Unauthorized' }, 401)
    // Every part is authorized by the route that produces it.
    c.set('authzChecked', true)
    const { steps, finishedAfter, finishedLimit } = c.req.valid('query')
    const headers = new Headers()
    for (const name of FORWARDED) {
      const value = c.req.header(name)
      if (value) headers.set(name, value)
    }
    const read = (path: string) => dispatch(path, headers)
    const finishedPath = finishedAfter
      ? `/api/workstreams?statuses=done&limit=${finishedLimit ?? 7}&omitDescription=true&completedAfter=${encodeURIComponent(finishedAfter)}`
      : null
    const [presence, pending, finished, voice, publicUrl] = await Promise.all([
      read(`/api/activity/presence${steps ? '?steps=1' : ''}`),
      read('/api/actions/pending'),
      finishedPath ? read(finishedPath) : null,
      read('/api/voice/status'),
      read('/api/public-url'),
    ])
    for (const required of [presence, pending]) if (!required.ok) return required
    const optional = async (response: Response | null) => (response?.ok ? ((await response.json()) as unknown) : null)
    return c.json({
      presence: (await presence.json()) as unknown,
      pending: (await pending.json()) as unknown,
      finished: await optional(finished),
      voice: await optional(voice),
      publicUrl: await optional(publicUrl),
    })
  })
}
