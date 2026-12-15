import { firstMessageTitle, publishAssistantTitleChange } from '../services/assistant-conversation-title'
import { listedAssistantConversation } from '../services/assistant-conversation-query'
import { ensureAssistantConversationAgent } from '../services/assistant-conversation-agent'
import {
  assistantMessageSchema,
  sendAssistantTaskRequest,
  assistantTaskCommandSchema,
  changeAssistantTask,
} from '../services/assistant-task-requests'
import {
  syncAssistantEditor,
  readAssistantEditor,
  proposeAssistantEditor,
  closeAssistantEditor,
} from '../services/assistant-editors'
import {
  assistantEditorSyncSchema,
  assistantEditorProposalSchema,
  assistantRoutingCorrectionRequestSchema,
  assistantRoutingPreviewRequestSchema,
} from '@ficus/shared'
import { correctAssistantRouting } from '../services/routing/assistant-routing-correction'
import { previewAssistantRouting } from '../services/routing/assistant-routing-preview'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { isDeepStrictEqual } from 'node:util'
import { zValidator } from '../lib/zod-validator'
import { and, asc, desc, eq, ilike, isNotNull, isNull, notInArray, sql } from 'drizzle-orm'
import {
  ASSISTANT_CONVERSATION_KINDS,
  assistantEntrySchema,
  type AssistantEntry,
  type AssistantMailbox,
} from '@ficus/shared'
import { assistantConversations, assistantEntries, assistantTasks, assistantUpdates, db, inbox, agents } from '../db'
import { findReviewGate } from '../services/workflows/review-reading'
import { ACTIVE_EXECUTION_STATUSES } from '../services/execution/status'
import { assistantActivityRouter } from './assistant-activity'
import { markAssistantUpdatesProcessed } from '../services/assistant-activity/acknowledge'
import { assistantUpdateSenderName } from '../services/assistant-activity/read'
import { hasPermission, resolveActingUser } from '../services/rbac'
import { requirePermission } from '../middleware/require-permission'

const uuid = z.uuid()
const createSchema = z.object({
  id: uuid,
  title: z.string().trim().min(1).max(120).optional(),
  kind: z.enum(ASSISTANT_CONVERSATION_KINDS).default('assistant'),
  /** The review this conversation is about: one conversation per person and review. */
  review: z.strictObject({ workStreamId: uuid, waitId: uuid }).optional(),
})
const MAX_REVIEW_THREADS = 8
const UNREAD_CAP = 99
const reviewThreadsQuery = z.object({
  waits: z
    .string()
    .transform((value) => value.split(','))
    .pipe(z.array(uuid).min(1).max(MAX_REVIEW_THREADS)),
})

export interface AssistantReviewThread {
  conversationId: string
  agentId: string | null
  /** A turn is running or waiting to run, or a task the conversation started is still working. */
  working: boolean
  /** Assistant replies since the person last read the conversation, to at most 99. */
  unread: number
  updatedAt: string
}

/** The owner's review conversations among these waits, keyed by wait. Reads only. */
async function reviewThreads(ownerUserId: string, waits: string[]): Promise<Record<string, AssistantReviewThread>> {
  const rows = await db.execute<{
    waitId: string
    conversationId: string
    agentId: string | null
    working: boolean
    unread: number
    updatedAt: Date | string
  }>(sql`
    SELECT c.review_wait_id AS "waitId", c.id AS "conversationId", c.agent_id AS "agentId", c.updated_at AS "updatedAt",
      (
        EXISTS (SELECT 1 FROM executions e WHERE e.agent_id = c.agent_id AND e.status IN (${sql.join(
          ACTIVE_EXECUTION_STATUSES.map((status) => sql`${status}`),
          sql`, `
        )}))
        OR EXISTS (SELECT 1 FROM messages m WHERE m.agent_id = c.agent_id AND m.pending)
        OR EXISTS (SELECT 1 FROM assistant_tasks t WHERE t.conversation_id = c.id AND t.status = 'working')
      ) AS working,
      (
        SELECT count(*)::int FROM (
          SELECT 1 FROM messages m
          WHERE m.agent_id = c.agent_id AND m.role = 'assistant' AND NOT m.pending AND m.content <> ''
            AND m.metadata->>'replacedAt' IS NULL
            -- messages.created_at is UTC wall time with no zone (db/clock.ts).
            AND (c.review_seen_at IS NULL OR m.created_at > c.review_seen_at at time zone 'utc')
          LIMIT ${UNREAD_CAP}
        ) recent
      ) AS unread
    FROM assistant_conversations c
    WHERE c.owner_user_id = ${ownerUserId} AND c.review_wait_id IN (${sql.join(
      waits.map((wait) => sql`${wait}::uuid`),
      sql`, `
    )})
  `)
  return Object.fromEntries(
    [...rows].map(({ waitId, updatedAt, ...thread }) => [
      waitId,
      { ...thread, updatedAt: new Date(updatedAt).toISOString() },
    ])
  )
}

/**
 * Whether a review conversation may be about this: a flow's human review, open or decided, of a work
 * stream the person can read, by the same reading read_review uses. Anything else reads as not found,
 * so a guess learns nothing.
 */
async function isReadableReview(userId: string, review: { workStreamId: string; waitId: string }): Promise<boolean> {
  const found = await findReviewGate(review)
  return !!found && (await hasPermission({ type: 'user', userId }, 'workstreams:read', found.stream.squadId))
}
const appendSchema = z.object({ entries: z.array(assistantEntrySchema).min(1).max(50) })
// Every lookup includes the current human owner, including when called by their system manager.
async function owned(id: string, userId: string) {
  if (!uuid.safeParse(id).success) return null
  const [conversation] = await db
    .select()
    .from(assistantConversations)
    .where(and(eq(assistantConversations.id, id), eq(assistantConversations.ownerUserId, userId)))
  return conversation ?? null
}
export const assistantRouter = new Hono<{ Variables: { assistantOwner: string } }>()
  .use('*', requirePermission('chat:send'))
  .use('*', async (c, next) => {
    const user = await resolveActingUser(c.get('identity'))
    if (!user) return c.json({ error: 'Forbidden' }, 403)
    c.set('assistantOwner', user.userId)
    await next()
  })
  .get(
    '/',
    zValidator(
      'query',
      z.object({
        q: z.string().max(120).default(''),
        limit: z.coerce.number().int().min(1).max(100).default(30),
        offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
      })
    ),
    async (c) => {
      const { q: query, limit, offset } = c.req.valid('query')
      const rows = await db
        .select()
        .from(assistantConversations)
        .where(
          and(
            eq(assistantConversations.ownerUserId, c.get('assistantOwner')),
            query ? ilike(assistantConversations.title, `%${query.replace(/[\\%_]/g, '\\$&')}%`) : undefined,
            // Page-editor conversations belong to their page, not the app-wide Assistant, and empty
            // shells (unused drafts) are not conversations yet.
            listedAssistantConversation()
          )
        )
        .orderBy(desc(assistantConversations.updatedAt), desc(assistantConversations.id))
        .limit(limit + 1)
        .offset(offset)
      return c.json({ conversations: rows.slice(0, limit), hasMore: rows.length > limit })
    }
  )
  // Which of these reviews the caller has a conversation for, for a small client's home screen.
  .get('/review-threads', zValidator('query', reviewThreadsQuery), async (c) =>
    c.json(await reviewThreads(c.get('assistantOwner'), c.req.valid('query').waits))
  )
  .post('/', zValidator('json', createSchema), async (c) => {
    const { review, ...input } = c.req.valid('json')
    const titleSource = input.title === undefined ? 'untitled' : 'user'
    const ownerUserId = c.get('assistantOwner')
    if (review) {
      if (input.kind !== 'assistant')
        return c.json({ error: 'Only an Assistant conversation can be about a review' }, 400)
      if (!(await isReadableReview(ownerUserId, review))) return c.json({ error: 'Review not found' }, 404)
      const values = {
        ...input,
        ownerUserId,
        titleSource,
        reviewWorkStreamId: review.workStreamId,
        reviewWaitId: review.waitId,
      } satisfies typeof assistantConversations.$inferInsert
      const mine = () =>
        db
          .select()
          .from(assistantConversations)
          .where(
            and(
              eq(assistantConversations.ownerUserId, ownerUserId),
              eq(assistantConversations.reviewWaitId, review.waitId)
            )
          )
      // The unique index on (owner, wait) settles two requests at once: one inserts, both read it.
      await db.insert(assistantConversations).values(values).onConflictDoNothing()
      let [existing] = await mine()
      if (!existing) {
        // Nothing for this review, so the id itself was taken (the client sent one it already uses).
        await db
          .insert(assistantConversations)
          .values({ ...values, id: randomUUID() })
          .onConflictDoNothing()
        ;[existing] = await mine()
      }
      if (!existing) return c.json({ error: 'Conversation not found' }, 404)
      return c.json(existing)
    }
    await db
      .insert(assistantConversations)
      .values({ ...input, ownerUserId, titleSource })
      .onConflictDoNothing()
    const row = await owned(input.id, ownerUserId)
    if (!row) return c.json({ error: 'Conversation not found' }, 404)
    return c.json(row)
  })
  // Activity discovery registers before `/:id` so `/activity` is never read as a conversation ID.
  .route('/', assistantActivityRouter)
  .get('/:id', zValidator('query', z.object({ before: z.coerce.number().int().positive().optional() })), async (c) => {
    const conversation = await owned(c.req.param('id'), c.get('assistantOwner'))
    if (!conversation) return c.json({ error: 'Conversation not found' }, 404)
    const before = c.req.valid('query').before
    const rows = await db
      .select()
      .from(assistantEntries)
      .where(
        and(
          eq(assistantEntries.conversationId, conversation.id),
          before !== undefined ? sql`${assistantEntries.position} < ${before}` : undefined
        )
      )
      .orderBy(desc(assistantEntries.position))
      .limit(101)
    const history = rows.slice(0, 100).reverse()
    return c.json({
      conversation,
      entries: history.map((row) => row.entry),
      hasMore: rows.length > 100,
      before: history[0]?.position,
    })
  })
  .put('/:id/editor', zValidator('json', assistantEditorSyncSchema), async (c) =>
    c.json(
      await syncAssistantEditor(
        c.req.param('id'),
        { userId: c.get('assistantOwner'), identity: c.get('identity') },
        c.req.valid('json')
      )
    )
  )
  .get('/:id/editor', async (c) =>
    c.json(
      await readAssistantEditor(c.req.param('id'), { userId: c.get('assistantOwner'), identity: c.get('identity') })
    )
  )
  .post('/:id/editor/propose', zValidator('json', assistantEditorProposalSchema), async (c) =>
    c.json(
      await proposeAssistantEditor(
        c.req.param('id'),
        { userId: c.get('assistantOwner'), identity: c.get('identity') },
        c.req.valid('json')
      )
    )
  )
  .delete('/:id/editor', async (c) =>
    c.json(
      await closeAssistantEditor(c.req.param('id'), { userId: c.get('assistantOwner'), identity: c.get('identity') })
    )
  )
  .post('/:id/entries', zValidator('json', appendSchema), async (c) => {
    const conversation = await owned(c.req.param('id'), c.get('assistantOwner'))
    if (!conversation) return c.json({ error: 'Conversation not found' }, 404)
    const input = c.req.valid('json')
    const titleChanged = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(assistantConversations)
        .where(eq(assistantConversations.id, conversation.id))
        .for('update')
      if (!locked) return false
      const [last] = await tx
        .select({ position: assistantEntries.position })
        .from(assistantEntries)
        .where(eq(assistantEntries.conversationId, conversation.id))
        .orderBy(desc(assistantEntries.position))
        .limit(1)
      let position = last?.position ?? 0
      let changed = false
      for (const entry of input.entries) {
        const [previous] = await tx
          .select()
          .from(assistantEntries)
          .where(and(eq(assistantEntries.conversationId, conversation.id), eq(assistantEntries.clientId, entry.id)))
        if (previous) {
          const prior = previous.entry as AssistantEntry
          if (isDeepStrictEqual(prior, entry)) continue
          // Partial entries reserve their place. Completing them cannot rewrite a saved turn's identity.
          if (
            prior.final ||
            !entry.final ||
            prior.role !== entry.role ||
            prior.toolCallId !== entry.toolCallId ||
            prior.toolName !== entry.toolName
          ) {
            throw new HTTPException(409, { message: 'Saved entry conflicts with this request' })
          }
          await tx.update(assistantEntries).set({ entry }).where(eq(assistantEntries.id, previous.id))
        } else {
          await tx
            .insert(assistantEntries)
            .values({ conversationId: conversation.id, clientId: entry.id, position: ++position, entry })
        }
        changed = true
      }
      if (!changed) return false
      const firstUser = input.entries.find((entry) => entry.role === 'user' && entry.final && entry.text.trim())
      const fallback = firstUser && firstMessageTitle(locked, firstUser.text)
      await tx
        .update(assistantConversations)
        .set({ updatedAt: new Date(), ...fallback })
        .where(eq(assistantConversations.id, locked.id))
      return !!fallback && fallback.title !== locked.title
    })
    if (titleChanged) publishAssistantTitleChange(conversation.id)
    return c.json({ success: true })
  })
  // The person has read a review's conversation up to now.
  .post('/:id/seen', async (c) => {
    const [seen] = uuid.safeParse(c.req.param('id')).success
      ? await db
          .update(assistantConversations)
          .set({ reviewSeenAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(assistantConversations.id, c.req.param('id')),
              eq(assistantConversations.ownerUserId, c.get('assistantOwner')),
              isNotNull(assistantConversations.reviewWaitId)
            )
          )
          .returning({ id: assistantConversations.id })
      : []
    return seen ? c.json({ ok: true }) : c.json({ error: 'Conversation not found' }, 404)
  })
  .post('/:id/agent', async (c) => c.json(await ensureAssistantConversationAgent(c.get('identity'), c.req.param('id'))))
  .post('/:id/routing', zValidator('json', assistantRoutingCorrectionRequestSchema), async (c) =>
    c.json(await correctAssistantRouting(c.get('identity'), c.req.param('id'), c.req.valid('json')))
  )
  .post('/:id/routing/preview', zValidator('json', assistantRoutingPreviewRequestSchema), async (c) =>
    c.json(await previewAssistantRouting(c.get('identity'), c.req.param('id'), c.req.valid('json').draft))
  )
  .post('/:id/messages', zValidator('json', assistantMessageSchema), async (c) =>
    c.json(await sendAssistantTaskRequest(c.get('identity'), c.req.param('id'), c.req.valid('json')))
  )
  .post('/:id/tasks/:taskId/commands', zValidator('json', assistantTaskCommandSchema), async (c) => {
    try {
      return c.json(
        await changeAssistantTask(c.get('identity'), c.req.param('id'), c.req.param('taskId'), c.req.valid('json'))
      )
    } catch (error) {
      if (error instanceof HTTPException) return c.json({ error: error.message }, error.status)
      throw error
    }
  })
  .post('/:id/inbox', zValidator('json', z.object({ consumerId: uuid })), async (c) => {
    const conversation = await owned(c.req.param('id'), c.get('assistantOwner'))
    if (!conversation) return c.json({ error: 'Conversation not found' }, 404)
    const { consumerId } = c.req.valid('json')
    // One active receiver across devices. DB time owns both lease creation and expiry.
    const [lease] = await db
      .update(assistantConversations)
      .set({
        inboxConsumerId: consumerId,
        inboxConsumerExpiresAt: sql`now() + interval '30 seconds'`,
      })
      .where(
        and(
          eq(assistantConversations.id, conversation.id),
          sql`(
      ${assistantConversations.inboxConsumerId} = ${consumerId} OR
      ${assistantConversations.inboxConsumerExpiresAt} IS NULL OR
      ${assistantConversations.inboxConsumerExpiresAt} <= now()
    )`
        )
      )
      .returning({ id: assistantConversations.id })
    if (!lease) return c.json({ acquired: false, messages: [], pending: 0, unavailable: false })
    // Unprocessed means Realtime has not presented it; it says nothing about whether the human saw it.
    const incoming = await db
      .select({ update: assistantUpdates, inbox })
      .from(assistantUpdates)
      .innerJoin(inbox, eq(inbox.id, assistantUpdates.messageId))
      .where(and(eq(assistantUpdates.conversationId, conversation.id), isNull(assistantUpdates.processedAt)))
      .orderBy(asc(assistantUpdates.sequence))
      .limit(50)
    // A task stays pending until its delegate explicitly finishes it; progress replies do not end it.
    const pending = await db
      .select({ id: assistantTasks.id, status: agents.status })
      .from(assistantTasks)
      .leftJoin(agents, eq(agents.id, assistantTasks.agentId))
      .where(
        and(
          eq(assistantTasks.conversationId, conversation.id),
          notInArray(assistantTasks.status, ['completed', 'failed', 'cancelled'])
        )
      )
    const mailbox: AssistantMailbox = {
      acquired: true,
      messages: incoming.map(({ update, inbox: message }) => ({
        messageId: message.id,
        taskId: update.taskId,
        requestId: update.requestId,
        sequence: update.sequence,
        reportedStatus: update.reportedStatus,
        content: message.content,
        subject: message.subject,
        senderId: message.senderId,
        // Type first, as the update cards show it; this text is also what the Assistant model reads.
        senderName: assistantUpdateSenderName(message.metadata),
        processedAt: null,
        summarized: update.summarizedMessageId !== null,
        seenAt: update.seenAt?.toISOString() ?? null,
        createdAt: message.createdAt.toISOString(),
      })),
      pending: pending.length,
      unavailable: pending.some((row) => !row.status || row.status === 'terminated'),
    }
    return c.json(mailbox)
  })
  .post(
    '/:id/inbox/ack',
    zValidator(
      'json',
      z.object({
        consumerId: uuid,
        messageIds: z.array(uuid).min(1).max(10),
        responseEntryId: z.string().min(1).max(160),
      })
    ),
    async (c) => {
      const conversation = await owned(c.req.param('id'), c.get('assistantOwner'))
      if (!conversation) return c.json({ error: 'Conversation not found' }, 404)
      const result = await markAssistantUpdatesProcessed(conversation.id, c.req.valid('json'))
      return result.ok ? c.json({ success: true }) : c.json({ error: result.message, reason: result.reason }, 409)
    }
  )
  .post('/:id/inbox/release', zValidator('json', z.object({ consumerId: uuid })), async (c) => {
    const conversation = await owned(c.req.param('id'), c.get('assistantOwner'))
    if (!conversation) return c.json({ error: 'Conversation not found' }, 404)
    await db
      .update(assistantConversations)
      .set({ inboxConsumerId: null, inboxConsumerExpiresAt: null })
      .where(
        and(
          eq(assistantConversations.id, conversation.id),
          eq(assistantConversations.inboxConsumerId, c.req.valid('json').consumerId)
        )
      )
    return c.json({ success: true })
  })
