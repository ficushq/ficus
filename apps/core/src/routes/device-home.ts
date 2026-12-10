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
 *   briefs     GET /api/workflows/runs/:streamId/brief?wait=…  for each pending action that names a wait
 *
 * `parts` (comma-separated) names the parts wanted; without it, all of them. A part that was not
 * asked for is absent from the response.
 *
 * Every part is produced by dispatching to its route with the caller's own credentials, so the
 * parts never drift from the routes and every permission check is the route's own. `presence` and
 * `pending` are required when asked for: if either refuses, the whole response is that refusal.
 * Any other part is null when its route refuses (a caller without voice permission), and
 * `finished` is null without `finishedAfter`.
 *
 * `briefs` is what a person needs to decide each pending review, so opening one needs no further
 * request: an object keyed `<workStreamId>:<waitId>`, for at most the first eight pending actions
 * that name both, in the list's order. One its route refuses is left out. The pending list is read
 * for it even when `pending` itself was not asked for.
 */

const PARTS = ['presence', 'pending', 'finished', 'voice', 'publicUrl', 'briefs'] as const
const MAX_BRIEFS = 8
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
    const paths: Record<Exclude<Part, 'briefs'>, string | null> = {
      presence: '/api/activity/presence?steps=1',
      pending: '/api/actions/pending',
      finished: finishedAfter
        ? `/api/workstreams?statuses=done&limit=${finishedLimit ?? 7}&omitDescription=true&completedAfter=${encodeURIComponent(finishedAfter)}`
        : null,
      voice: '/api/voice/status',
      publicUrl: '/api/public-url',
    }
    const wanted = new Set<Part>(parts ?? PARTS)
    // The briefs are read off the pending list, so it is read for them even when it is not returned.
    const read = [...wanted].filter((part): part is Exclude<Part, 'briefs'> => part !== 'briefs')
    if (wanted.has('briefs') && !wanted.has('pending')) read.push('pending')
    const answers = await Promise.all(
      read.map(async (part) => {
        const path = paths[part]
        const response = path ? await dispatch(path, headers) : null
        if (response && !response.ok && REQUIRED.has(part) && wanted.has(part)) return { part, refusal: response }
        return { part, value: response?.ok ? ((await response.json()) as unknown) : null }
      })
    )
    const body: Partial<Record<Part, unknown>> = {}
    for (const answer of answers) {
      if (answer.refusal) return answer.refusal
      if (wanted.has(answer.part)) body[answer.part] = answer.value
    }
    if (wanted.has('briefs')) {
      const pending = answers.find((answer) => answer.part === 'pending')?.value
      const waits = (Array.isArray(pending) ? pending : [])
        .map((action: { data?: { workStreamId?: unknown; waitId?: unknown } }) => action?.data)
        .filter(
          (data): data is { workStreamId: string; waitId: string } =>
            typeof data?.workStreamId === 'string' && typeof data.waitId === 'string'
        )
        .slice(0, MAX_BRIEFS)
      const briefs: Record<string, unknown> = {}
      const read = await Promise.all(
        waits.map(async ({ workStreamId, waitId }) => {
          const response = await dispatch(
            `/api/workflows/runs/${encodeURIComponent(workStreamId)}/brief?wait=${encodeURIComponent(waitId)}`,
            headers
          )
          return { key: `${workStreamId}:${waitId}`, value: response.ok ? ((await response.json()) as unknown) : null }
        })
      )
      for (const { key, value } of read) if (value !== null) briefs[key] = value
      body.briefs = briefs
    }
    return c.json(body)
  })
}
