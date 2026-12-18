import { Hono } from 'hono'
import { and, eq, gt, isNull, sql, asc, desc } from 'drizzle-orm'
import { z } from 'zod'
import { db, deviceTokens, streamLinks as links, streamTurns as turns, users } from '../db'
import { parseJsonObjectBody } from '../middleware/json-body-errors'
import { requirePermission } from '../middleware/require-permission'
import { createLogger } from '../lib/infra/logger'
import { resolvePublicAppUrl } from '../lib/public-app-url'
import { streamContext, viewKey } from '../services/stream-ring/context'
import {
  addressed,
  forwardedFollowUp,
  interaction,
  paperView,
  paperViewLeaseMs,
  lateDictationGuardMs,
  signed,
} from '../services/stream-ring/protocol'
import {
  StreamSetupError,
  begin,
  finish,
  instruction,
  revoke,
  seal,
  unseal,
  type Grant,
  type Pending,
} from '../services/stream-ring/sandbar'

const log = createLogger('stream-ring')
const path = '/api/webhooks/stream/'
const activePaper = (owner: string, id: string) =>
  and(
    eq(deviceTokens.id, id),
    eq(deviceTokens.userId, owner),
    eq(deviceTokens.platform, 'paper'),
    isNull(deviceTokens.revokedAt)
  )
const settings = z.strictObject({
  secret: z
    .string()
    .trim()
    .regex(/^swh_\S{12,500}$/)
    .optional(),
  paperId: z.uuid().nullable().optional(),
})
const sync = z.strictObject({ view: paperView.nullable(), ack: z.uuid().optional() })
function publicBase() {
  const base = resolvePublicAppUrl()
  return base?.startsWith('https://') ? base : null
}

// Sandbar sends every interaction. Never log the payload or persist unrouted exchanges.
export const streamWebhook = new Hono().post('/:id', async (c) => {
  const id = c.req.param('id')
  if (!z.uuid().safeParse(id).success) return c.body(null, 401)
  const body = new Uint8Array(await c.req.arrayBuffer())
  const header = c.req.header('X-Stream-Signature') ?? ''
  const status = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ link: links })
      .from(links)
      .innerJoin(users, eq(users.id, links.userId))
      .where(and(eq(links.id, id), isNull(users.disabledAt)))
      .for('update', { of: links })
    const link = row?.link
    if (!link?.signingKey || !signed(body, header, unseal<string>(link.signingKey))) return 401
    let payload
    try {
      payload = interaction.parse(JSON.parse(new TextDecoder().decode(body)))
    } catch {
      return 400
    }
    const direct = addressed(payload.text)
    const request = direct ?? forwardedFollowUp(payload.text, payload.reply)
    if (!direct && (!link.lastReceived || Date.now() - link.lastReceived.getTime() >= 15 * 60_000)) return 204
    let view = link.viewUntil && link.viewUntil.getTime() > Date.now() ? link.view : null
    if (
      view &&
      (!link.paperId ||
        !(await tx.select({ id: deviceTokens.id }).from(deviceTokens).where(activePaper(link.userId, link.paperId)))
          .length)
    )
      view = null
    const scope = viewKey(link.paperId, view)
    if (!direct) {
      // A generated acknowledgment can continue a recent conversation, never
      // open one or move it to a different review, display, or dictation mode.
      const [previous] = await tx
        .select({ phase: turns.phase, view: turns.view, paperId: turns.paperId })
        .from(turns)
        .where(and(eq(turns.linkId, id), gt(turns.createdAt, sql`now() - interval '15 minutes'`)))
        .orderBy(desc(turns.createdAt), desc(turns.id))
        .limit(1)
      if (
        !previous ||
        previous.phase === 'draft' ||
        previous.phase === 'failed' ||
        view?.armed ||
        viewKey(previous.paperId, previous.view) !== scope
      )
        return 204
    }
    if (!request) {
      streamContext.remember(link.conversationId, scope, payload)
      return 204
    }
    // Paper chooses dictation mode. An expired selection must never supply
    // context, but briefly suppress late speech after a dropped connection.
    if (!view && link.view?.armed && link.viewUntil && Date.now() < link.viewUntil.getTime() + lateDictationGuardMs)
      return 409
    const draft = !!view?.armed
    // Earlier firmware prompts for a leading "draft". Keep accepting it.
    const words = /^draft[\s,:.-]+([\s\S]+)$/i.exec(request)?.[1]?.trim()
    if (/^draft\b/i.test(request) && (!words || !draft)) return 409
    const inserted = await tx
      .insert(turns)
      .values({
        linkId: id,
        interaction: payload.interaction_id,
        request: words ?? request,
        phase: draft ? 'draft' : 'queued',
        view,
        paperId: view ? link.paperId : null,
      })
      .onConflictDoNothing()
      .returning({ id: turns.id })
    if (inserted.length) {
      await tx.update(links).set({ lastReceived: new Date() }).where(eq(links.id, id))
      streamContext.accept(link.conversationId, scope, direct ? undefined : inserted[0].id)
    }
    return 202
  })
  return c.body(null, status)
})

export const streamRingRouter = new Hono<{ Variables: { owner: string } }>()
  .use('*', requirePermission('chat:send'))
  .use('*', async (c, next) => {
    const user = c.get('identity')
    if (user?.type !== 'user') return c.json({ error: 'Sign in as a person.' }, 403)
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.set('owner', user.userId)
    await next()
  })
  .get('/paper', async (c) => {
    const id = c.get('authContext')?.deviceTokenId
    if (!id) return c.json({ enabled: false })
    const [selected] = await db
      .select({ id: links.id })
      .from(links)
      .innerJoin(deviceTokens, eq(deviceTokens.id, links.paperId))
      .where(
        and(eq(links.userId, c.get('owner')), activePaper(c.get('owner'), id), sql`${links.signingKey} is not null`)
      )
    return c.json({ enabled: !!selected })
  })
  .post('/paper', async (c) => {
    const owner = c.get('owner')
    const id = c.get('authContext')?.deviceTokenId
    if (!id) return c.json({ error: 'Paper token required' }, 403)
    const input = sync.safeParse(await parseJsonObjectBody(c))
    if (!input.success) return c.json({ error: 'Invalid Paper view' }, 400)
    const { view, ack } = input.data
    return c.json(
      await db.transaction(async (tx) => {
        const [link] = await tx
          .select({ id: links.id, key: sql<boolean>`signing_key is not null` })
          .from(links)
          .innerJoin(deviceTokens, eq(deviceTokens.id, links.paperId))
          .where(and(eq(links.userId, owner), activePaper(owner, id)))
          .for('update', { of: links })
        if (!link?.key) return { enabled: false }
        await tx
          .update(links)
          .set({ view, viewUntil: view ? new Date(Date.now() + paperViewLeaseMs) : null })
          .where(eq(links.id, link.id))
        const mine = and(eq(turns.linkId, link.id), eq(turns.paperId, id))
        if (ack)
          await tx
            .update(turns)
            .set({ seen: true })
            .where(and(mine, eq(turns.id, ack)))
        if (!view) return { enabled: true }
        const [turn] = await tx
          .select()
          .from(turns)
          .where(
            and(
              mine,
              eq(turns.seen, false),
              gt(turns.createdAt, new Date(Date.now() - (view.armed ? 90000 : 600000))),
              sql`${turns.view}->>'session' = ${view.session}`,
              sql`${turns.view}->>'screen' = ${view.screen}`,
              sql`${turns.view}->>'item' IS NOT DISTINCT FROM ${view.item ?? null}::text`,
              sql`${turns.view}->>'streamId' IS NOT DISTINCT FROM ${view.streamId ?? null}::text`,
              sql`${turns.view}->>'waitId' IS NOT DISTINCT FROM ${view.waitId ?? null}::text`,
              view.armed
                ? eq(turns.phase, 'draft')
                : sql`${turns.phase} IN ('queued','waiting','ready','writing','done','failed')`
            )
          )
          .orderBy(asc(turns.createdAt))
          .limit(1)
        if (!turn) return view.armed ? { enabled: true, dictation: true } : { enabled: true }
        if (turn.phase === 'draft') return { enabled: true, id: turn.id, draft: turn.request }
        if (turn.answer || turn.phase === 'failed')
          return {
            enabled: true,
            id: turn.id,
            answer: (turn.answer ?? 'Could not get a reply. Check Ficus.').slice(0, 4000),
          }
        return { enabled: true, working: true }
      })
    )
  })
  .use('*', async (c, next) => {
    if (c.get('authContext')?.deviceTokenId) return c.json({ error: 'Use the web app to manage Stream.' }, 403)
    await next()
  })
  .get('/', async (c) => {
    const [link] = await db
      .select()
      .from(links)
      .where(eq(links.userId, c.get('owner')))
    const base = publicBase()
    return c.json({
      available: !!base,
      url: base && link?.grant ? base + path + link.id : null,
      connected: !!link?.grant,
      signed: !!link?.signingKey,
      paperId: link?.paperId ?? null,
      problem: link?.problem ?? null,
      received: link?.lastReceived ?? null,
      delivered: link?.lastDelivered ?? null,
    })
  })
  .post('/connect', async (c) => {
    const base = publicBase()
    if (!base) return c.json({ error: 'Configure a public HTTPS address first.' }, 400)
    const userId = c.get('owner')
    try {
      const { url, pending } = await begin(base + '/api/stream-ring/callback')
      const pendingGrant = seal(pending)
      await db
        .insert(links)
        .values({ userId, pendingGrant })
        .onConflictDoUpdate({ target: links.userId, set: { pendingGrant } })
      return c.json({ url })
    } catch {
      return c.json(
        { error: 'Could not start Stream sign-in. Check the public address and encryption configuration.' },
        502
      )
    }
  })
  .get('/callback', async (c) => {
    const base = publicBase()
    const owner = c.get('owner')
    const [link] = await db.select().from(links).where(eq(links.userId, owner))
    if (!base || !link?.pendingGrant) return c.text('Start again in Paired Devices.', 400)
    const pending = unseal<Pending>(link.pendingGrant)
    if (
      pending.state !== c.req.query('state') ||
      pending.until <= Date.now() ||
      pending.redirect !== base + '/api/stream-ring/callback'
    )
      return c.text('Expired Stream sign-in.', 400)
    const [used] = await db
      .update(links)
      .set({ pendingGrant: null })
      .where(and(eq(links.id, link.id), eq(links.pendingGrant, link.pendingGrant)))
      .returning({ id: links.id })
    if (!used) return c.text('Expired Stream sign-in.', 400)
    const code = c.req.query('code')
    try {
      if (!code) throw new Error('declined')
      const grant = seal(await finish(pending, code))
      // A new authorization may belong to a different Sandbar account. Never forward
      // pending messages or accept the previous account's webhook under a new grant.
      await db.transaction(async (tx) => {
        const [changed] = await tx
          .update(links)
          .set({
            grant,
            problem: null,
            signingKey: null,
            view: null,
            viewUntil: null,
            conversationId: crypto.randomUUID(),
            lastReceived: null,
            lastDelivered: null,
          })
          .where(and(eq(links.id, link.id), isNull(links.pendingGrant)))
          .returning({ id: links.id })
        if (changed) await tx.delete(turns).where(eq(turns.linkId, changed.id))
      })
    } catch (err) {
      let problem = 'Ficus could not save the Stream connection. Try connecting again.'
      if (!code) problem = 'Stream sign-in was canceled or declined. Try connecting again.'
      else if (err instanceof StreamSetupError) {
        problem = err.message
        log.warn('Stream setup failed', { stage: err.stage, reason: err.reason })
      } else if (err instanceof Error && err.message === 'folder conflict')
        problem = 'Set the Ficus folder instruction in Stream, then reconnect. ' + instruction
      else log.warn('Stream setup failed', { stage: 'save' })
      await db
        .update(links)
        .set({ problem })
        .where(and(eq(links.id, link.id), isNull(links.pendingGrant)))
    }
    return c.redirect(base + '/settings?section=devices&setting=sandbar-stream')
  })
  .put('/', async (c) => {
    const data = settings.safeParse(await parseJsonObjectBody(c))
    if (!data.success) return c.json({ error: 'Use the full signing secret starting with swh_.' }, 400)
    const { secret, paperId } = data.data
    const owner = c.get('owner')
    if (
      paperId &&
      !(await db.select({ id: deviceTokens.id }).from(deviceTokens).where(activePaper(owner, paperId))).length
    )
      return c.json({ error: 'Choose a paired Paper device.' }, 400)
    const [row] = await db
      .update(links)
      .set({ ...(secret ? { signingKey: seal(secret) } : {}), paperId, view: null, viewUntil: null, problem: null })
      .where(and(eq(links.userId, owner), sql`${links.grant} IS NOT NULL`))
      .returning({ id: links.id })
    return row ? c.json({ ok: true }) : c.json({ error: 'Connect Stream first.' }, 409)
  })
  .delete('/', async (c) => {
    const [removed] = await db
      .delete(links)
      .where(eq(links.userId, c.get('owner')))
      .returning({ grant: links.grant, conversationId: links.conversationId })
    if (removed) streamContext.clear(removed.conversationId)
    let revoked = !removed?.grant
    if (removed?.grant) {
      try {
        revoked = await revoke(unseal<Grant>(removed.grant))
      } catch {
        // The local credentials are gone even if the encryption key changed.
        revoked = false
      }
    }
    return c.json({ ok: true, revoked })
  })
