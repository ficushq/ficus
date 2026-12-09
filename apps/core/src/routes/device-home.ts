import { zValidator } from '../lib/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'

/**
 * `GET /api/device/home`: what a small always-on client (Ficus Paper) draws on its home screen,
 * in one response. Each part is the body its own route answers this caller:
 *
 *   presence   GET /api/activity/presence?steps=1
 *   pending    GET /api/actions/pending
 *   finished   GET /api/workstreams?statuses=done&omitDescription=true&completedAfter=…&limit=…
 *   voice      GET /api/voice/status
 *   publicUrl  GET /api/public-url
 *
 * `parts` (comma-separated) names the parts wanted; without it, all of them. A part that was not
 * asked for is absent from the response.
 *
 * Every part is produced by dispatching to its route with the caller's own credentials, so the
 * parts never drift from the routes and every permission check is the route's own. `presence` and
 * `pending` are required when asked for: if either refuses, the whole response is that refusal.
 * Any other part is null when its route refuses (a caller without voice permission), and
 * `finished` is null without `finishedAfter`.
 */

const PARTS = ['presence', 'pending', 'finished', 'voice', 'publicUrl'] as const
type Part = (typeof PARTS)[number]
const REQUIRED: ReadonlySet<Part> = new Set(['presence', 'pending'])

const query = z.object({
  parts: z
    .string()
    .transform((value) => value.split(','))
    .pipe(z.array(z.enum(PARTS)).min(1))
    .optional(),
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
    const { parts, finishedAfter, finishedLimit } = c.req.valid('query')
    const headers = new Headers()
    for (const name of FORWARDED) {
      const value = c.req.header(name)
      if (value) headers.set(name, value)
    }
    const paths: Record<Part, string | null> = {
      presence: '/api/activity/presence?steps=1',
      pending: '/api/actions/pending',
      finished: finishedAfter
        ? `/api/workstreams?statuses=done&limit=${finishedLimit ?? 7}&omitDescription=true&completedAfter=${encodeURIComponent(finishedAfter)}`
        : null,
      voice: '/api/voice/status',
      publicUrl: '/api/public-url',
    }
    const wanted = [...new Set(parts ?? PARTS)]
    const answers = await Promise.all(
      wanted.map(async (part) => {
        const path = paths[part]
        return { part, response: path ? await dispatch(path, headers) : null }
      })
    )
    const body: Partial<Record<Part, unknown>> = {}
    for (const { part, response } of answers) {
      if (response && !response.ok && REQUIRED.has(part)) return response
      body[part] = response?.ok ? ((await response.json()) as unknown) : null
    }
    return c.json(body)
  })
}
