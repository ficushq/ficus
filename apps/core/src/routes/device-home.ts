import { zValidator } from '../lib/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'

/**
 * `GET /api/device/home`: what a small always-on client (Ficus Paper) draws on its home screen,
 * in one response. Each part is the body its own route answers this caller:
 *
 *   presence   GET /api/activity/presence?steps=1&order=canonical  (streams in the lists' order)
 *   pending    GET /api/actions/pending
 *   finished   GET /api/workstreams?statuses=done&omitDescription=true&completedAfter=…&limit=…
 *   voice      GET /api/voice/status
 *   publicUrl  GET /api/public-url
 *   briefs     GET /api/workflows/runs/:streamId/brief?wait=…  for each pending action that names a wait
 *   threads    GET /api/assistant/review-threads?waits=…       for those same waits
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
 *
 * `threads` says which of those same reviews the caller has an Assistant conversation for, whether
 * it is working and how much of it is unread: the route's answer, rekeyed `<workStreamId>:<waitId>`
 * like the briefs. A review with no conversation is absent. Null when the route refuses.
 */

const PARTS = ['presence', 'pending', 'finished', 'voice', 'publicUrl', 'briefs', 'threads'] as const
/** Parts read off the pending list rather than from a route of their own path. */
type Derived = 'briefs' | 'threads'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_BRIEFS = 8
type Part = (typeof PARTS)[number]
const REQUIRED: ReadonlySet<Part> = new Set(['presence', 'pending'])

const query = z.object({
  parts: z
    .string()
    .transform((value) => value.split(','))
    .pipe(z.array(z.enum(PARTS)).min(1))
    .optional(),
  // Optional capability outside parts so older servers can ignore it.
  ring: z.literal('1').optional(),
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
    const paths: Record<Exclude<Part, Derived>, string | null> = {
      presence: '/api/activity/presence?steps=1&order=canonical',
      pending: '/api/actions/pending',
      finished: finishedAfter
        ? `/api/workstreams?statuses=done&limit=${finishedLimit ?? 7}&omitDescription=true&completedAfter=${encodeURIComponent(finishedAfter)}`
        : null,
      voice: '/api/voice/status',
      publicUrl: '/api/public-url',
    }
    const wanted = new Set<Part>(parts ?? PARTS)
    // The briefs are read off the pending list, so it is read for them even when it is not returned.
    const read = [...wanted].filter((part): part is Exclude<Part, Derived> => part !== 'briefs' && part !== 'threads')
    if ((wanted.has('briefs') || wanted.has('threads')) && !wanted.has('pending')) read.push('pending')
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
    const pending = answers.find((answer) => answer.part === 'pending')?.value
    const waits = (Array.isArray(pending) ? pending : [])
      .map((action: { data?: { workStreamId?: unknown; waitId?: unknown } }) => action?.data)
      .filter(
        (data): data is { workStreamId: string; waitId: string } =>
          typeof data?.workStreamId === 'string' && typeof data.waitId === 'string'
      )
      .slice(0, MAX_BRIEFS)
    if (wanted.has('briefs')) {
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
    if (wanted.has('threads')) {
      const asked = waits.filter(({ waitId }) => UUID.test(waitId))
      const response = asked.length
        ? await dispatch(`/api/assistant/review-threads?waits=${asked.map(({ waitId }) => waitId).join(',')}`, headers)
        : null
      const byWait = response?.ok ? ((await response.json()) as Record<string, unknown>) : {}
      body.threads =
        response && !response.ok
          ? null
          : Object.fromEntries(
              asked.flatMap(({ workStreamId, waitId }) =>
                byWait[waitId] !== undefined ? [[`${workStreamId}:${waitId}`, byWait[waitId]]] : []
              )
            )
    }
    if (c.req.valid('query').ring) {
      const selection = await dispatch('/api/stream-ring/paper', headers)
      const enabled = selection.ok && ((await selection.json()) as { enabled?: boolean }).enabled === true
      return c.json({ ...body, ringSelected: enabled })
    }
    return c.json(body)
  })
}
