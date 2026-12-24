import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { eq, inArray, or, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import {
  assistantConversations,
  assistantConversationAgents,
  assistantEntries,
  assistantTasks,
  assistantUpdates,
  agents,
  db,
  executions,
  inbox,
  squads,
  users,
  workStreams,
  workStreamWaits,
  messages,
  workStreamFlowRuns,
} from '../db'
import { Agent } from '../entities/Agent'
import { Squad } from '../entities/Squad'
import { InboxMessage, formatInboxMessages, setBeforeRecipientLifecycleLockHookForTest } from '../entities/InboxMessage'
import { assistantInboxRecipientId } from '@ficus/shared'
import { inboxRouter } from './inbox'
import { assistantTasksRouter } from './assistant-tasks'
import { actionsRouter } from './actions'
import { identityMiddleware } from '../middleware/identity'
import {
  assignRole,
  authHeaders,
  cleanupTestRbac,
  createTestRole,
  createTestUser,
  createTestAgentToken,
} from '../test-utils'
import { assistantRouter } from './assistant'
import { agentsRouter } from './agents'
import { searchRouter } from './search'
import { createAssistantTools } from '../tools/assistant'
import { flowWaitReference } from '../services/workflows/wait-policy'
import { reviewGateRun } from '../test-utils/review-gate'
import { sendAssistantTaskRequest, changeAssistantTask } from '../services/assistant-task-requests'
import { forwardAssistantUpdates } from '../services/assistant-conversation-updates'
import {
  closeArchivedSquadAssistantTasks,
  SQUAD_ARCHIVED_TASK_SOURCE,
} from '../services/assistant-activity/squad-archive'
import { eventEmitter } from '../lib/infra/event-emitter'
const prefix = `assistant-${randomUUID()}`
const conversationIds: string[] = [],
  agentIds: string[] = [],
  squadIds: string[] = []
const app = new Hono()
  .use('*', identityMiddleware)
  .route('/api/assistant', assistantRouter)
  .route('/api/agents', agentsRouter)
  .route('/api/search', searchRouter)
  .route('/api/assistant-tasks', assistantTasksRouter)
  .route('/api/actions', actionsRouter)
  .route('/api/inbox', inboxRouter)
const entry = (id: string, text: string, final = true) => ({ id, text, final, role: 'user' as const })
async function fixture(kind: 'assistant' | 'page-editor' = 'assistant') {
  const owner = await createTestUser({ prefix }),
    other = await createTestUser({ prefix })
  const role = await createTestRole({ prefix, permissions: ['chat:send'] })
  for (const user of [owner, other]) await assignRole({ userId: user.id, roleId: role.id, scope: 'system' })
  const id = randomUUID()
  conversationIds.push(id)
  const request = (path: string, body?: unknown, token = owner.token) =>
    app.request(`/api/assistant${path === '/' ? '' : path.startsWith('/?') ? path.slice(1) : path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  expect((await request('/', { id, kind })).status).toBe(200)
  return { id, owner, other, request }
}
afterEach(async () => {
  if (conversationIds.length)
    await db
      .delete(inbox)
      .where(
        or(
          inArray(inbox.senderId, conversationIds.map(assistantInboxRecipientId)),
          inArray(inbox.recipientId, conversationIds.map(assistantInboxRecipientId))
        )
      )
  if (conversationIds.length)
    await db.delete(assistantConversations).where(inArray(assistantConversations.id, conversationIds.splice(0)))
  if (agentIds.length) await db.delete(agents).where(inArray(agents.id, agentIds.splice(0)))
  if (squadIds.length) await db.delete(squads).where(inArray(squads.id, squadIds.splice(0)))
  await cleanupTestRbac(prefix)
})
test('saved histories belong to their user; guessed IDs cannot read, append, or delegate', async () => {
  const { id, owner, other, request } = await fixture()
  expect((await request(`/${id}/entries`, { entries: [entry('hello', 'Private conversation')] })).status).toBe(200)
  expect((await request(`/${id}`, undefined, other.token)).status).toBe(404)
  expect((await request('/', { id }, other.token)).status).toBe(404)
  expect((await request(`/${id}/entries`, { entries: [entry('attack', 'No')] }, other.token)).status).toBe(404)
  expect(
    (await request(`/${id}/messages`, { clientId: randomUUID(), request: 'Do something' }, other.token)).status
  ).toBe(404)
  expect((await (await request('/', undefined, other.token)).json()).conversations).toEqual([])
  const manager = await Agent.create({ agentTypeId: 'system-manager', ownerUserId: owner.id, context: {} })
  agentIds.push(manager.id)
  const token = await createTestAgentToken({ agentId: manager.id, squadId: null })
  expect((await request(`/${id}`, undefined, token.token)).status).toBe(200)
})
test('native steer retries do not change history order, but new sends do', async () => {
  const { id, owner, other, request } = await fixture()
  const { agentId } = (await (await request(`/${id}/agent`, {})).json()) as { agentId: string }
  agentIds.push(agentId)
  const newerId = randomUUID()
  conversationIds.push(newerId)
  expect((await request('/', { id: newerId, title: 'My release notes' })).status).toBe(200)
  const { agentId: newerAgent } = (await (await request(`/${newerId}/agent`, {})).json()) as { agentId: string }
  agentIds.push(newerAgent)
  const send = (content: string, clientId: string, token = owner.token, target = agentId) =>
    app.request(`/api/agents/${target}/message`, {
      method: 'POST',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, clientId, deliveryMode: 'steer', wake: true }),
    })
  const fallback = 'Can we compare hosting costs?'
  const clientId = randomUUID()
  expect((await send('Not my conversation', clientId, other.token)).status).toBe(403)
  const activityEvents: unknown[] = []
  const off = eventEmitter.on('assistant.activityChanged', (data) => {
    activityEvents.push(data)
  })
  try {
    const sent = await send(fallback, clientId)
    expect(sent.status).toBe(200)
    // Give the accepted message in this chat an older timestamp without relying on wall-clock sleeps.
    const olderTime = new Date('2026-01-01T00:00:00.000Z')
    await db.update(assistantConversations).set({ updatedAt: olderTime }).where(eq(assistantConversations.id, id))
    expect((await send('Review the release notes', randomUUID(), owner.token, newerAgent)).status).toBe(200)
    const recentIds = async () =>
      ((await (await request('/')).json()).conversations as { id: string }[]).map((chat) => chat.id)
    expect(await recentIds()).toEqual([newerId, id])
    const retry = await send(fallback, clientId)
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual(await sent.json())
    expect((await (await request(`/${id}`)).json()).conversation.updatedAt).toBe(olderTime.toISOString())
    expect(await recentIds()).toEqual([newerId, id])
    expect((await send('Compare two more options', randomUUID())).status).toBe(200)
    expect(await recentIds()).toEqual([id, newerId])
    expect((await (await request(`/${id}`)).json()).conversation.title).toBe(fallback)
    expect((await (await request(`/${id}/activity`)).json()).conversation.title).toBe(fallback)
    expect((await (await request('/?q=hosting%20costs')).json()).conversations).toMatchObject([{ id, title: fallback }])
    expect(activityEvents).toEqual([
      { conversationId: id, recipientId: assistantInboxRecipientId(id), titleChanged: true },
    ])
  } finally {
    off()
  }
})

test('native first send preserves a legacy literal default title of unknown provenance', async () => {
  const { id, owner, request } = await fixture()
  // Before provenance was stored, create could persist this exact user-chosen title.
  await db
    .update(assistantConversations)
    .set({ title: 'New conversation', titleSource: null })
    .where(eq(assistantConversations.id, id))
  const { agentId } = (await (await request(`/${id}/agent`, {})).json()) as { agentId: string }
  agentIds.push(agentId)
  const activityEvents: unknown[] = []
  const off = eventEmitter.on('assistant.activityChanged', (data) => {
    activityEvents.push(data)
  })
  try {
    const sent = await app.request(`/api/agents/${agentId}/message`, {
      method: 'POST',
      headers: { ...authHeaders(owner.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: 'Compare hosting costs',
        clientId: randomUUID(),
        deliveryMode: 'steer',
        wake: true,
      }),
    })
    expect(sent.status).toBe(200)
    expect((await (await request(`/${id}`)).json()).conversation.title).toBe('New conversation')
    expect((await (await request(`/${id}/activity`)).json()).conversation.title).toBe('New conversation')
    expect(activityEvents).toEqual([])
  } finally {
    off()
  }
})

test('a bound Assistant sets one recognizable topic; history, search and activity read the same title', async () => {
  const { id, owner, other, request } = await fixture()
  const create = async (title?: string) => {
    const id = randomUUID()
    conversationIds.push(id)
    expect((await request('/', { id, title })).status).toBe(200)
    return id
  }
  const custom = await create('New conversation') // Even the literal default can be an explicit user title.
  const sibling = await create()
  const legacy = randomUUID()
  conversationIds.push(legacy)
  await db.insert(assistantConversations).values({ id: legacy, ownerUserId: owner.id, title: 'Old first message' })
  const foreign = randomUUID()
  conversationIds.push(foreign)
  expect((await request('/', { id: foreign }, other.token)).status).toBe(200)
  const bind = async (id: string) => {
    const response = await request(`/${id}/agent`, {})
    expect(response.status).toBe(200)
    const { agentId } = (await response.json()) as { agentId: string }
    agentIds.push(agentId)
    return agentId
  }
  const [agentId, customAgentId, legacyAgentId] = [await bind(id), await bind(custom), await bind(legacy)]
  const setTitle = (agent: string, conversationId: string, args: object) => {
    const tool = createAssistantTools(agent, randomUUID(), conversationId).find(
      (tool) => tool.name === 'set_conversation_title'
    )
    expect(tool?.parameters).toMatchObject({ properties: { title: { type: 'string' } }, additionalProperties: false })
    return tool!.execute('title', args as never, undefined, undefined, {} as never)
  }
  const titleOf = async (id: string) => (await (await request(`/${id}`)).json()).conversation.title
  for (const target of [id, custom])
    expect(
      (await request(`/${target}/entries`, { entries: [entry('first', 'Can we compare hosting costs?')] })).status
    ).toBe(200)
  expect(await titleOf(id)).toBe('Can we compare hosting costs?')
  expect(await titleOf(custom)).toBe('New conversation')
  expect((await setTitle(agentId, sibling, { title: 'Wrong conversation' })).isError).toBe(true)
  expect((await setTitle(agentId, foreign, { title: 'Another owner' })).isError).toBe(true)
  expect((await setTitle(agentId, id, { title: '   ' })).isError).toBe(true)
  expect((await setTitle(agentId, id, { title: 'Oversized'.repeat(30) })).isError).toBe(true)
  const activityEvents: unknown[] = []
  const off = eventEmitter.on('assistant.activityChanged', (data) => {
    activityEvents.push(data)
  })
  try {
    const title = 'Hosting cost comparison'
    expect((await setTitle(agentId, id, { title: ' Hosting cost\n comparison ' })).details).toEqual({
      title,
      changed: true,
    })
    expect((await setTitle(agentId, id, { title: 'Task complete' })).details).toEqual({ title, changed: false })
    expect((await setTitle(customAgentId, custom, { title: 'Ignore explicit title' })).details).toEqual({
      title: 'New conversation',
      changed: false,
    })
    expect((await setTitle(legacyAgentId, legacy, { title: 'Retitled history' })).details).toEqual({
      title: 'Old first message',
      changed: false,
    })
    const search = async (token: string) =>
      (await (await app.request('/api/search?q=cost%20comparison', { headers: authHeaders(token) })).json()).results
    expect(await search(owner.token)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, kind: 'assistant_conversation', label: title })])
    )
    expect(await search(other.token)).toEqual([])
    expect((await request(`/${id}/entries`, { entries: [entry('next', 'Run another comparison')] })).status).toBe(200)
    expect(await titleOf(id)).toBe(title)
    expect(await titleOf(sibling)).toBe('New conversation')
    expect((await (await request(`/${id}/activity`)).json()).conversation.title).toBe(title)
    expect((await (await request('/?q=cost%20comparison')).json()).conversations).toMatchObject([{ id, title }])
    expect((await (await request('/?q=cost%20comparison', undefined, other.token)).json()).conversations).toEqual([])
    expect(activityEvents).toEqual([
      { conversationId: id, recipientId: assistantInboxRecipientId(id), titleChanged: true },
    ])
  } finally {
    off()
  }
})

test('late transcription and tool completion retain their order; retries cannot rewrite final entries', async () => {
  const { id, request } = await fixture()
  const tool = {
    id: 'tool',
    role: 'tool',
    text: 'Checking',
    final: false,
    toolName: 'get_status',
    toolCallId: 'call-1',
  }
  expect(
    (
      await request(`/${id}/entries`, {
        entries: [entry('speech', '', false), tool, { ...entry('reply', 'Result'), role: 'assistant' }],
      })
    ).status
  ).toBe(200)
  const final = [entry('speech', 'What needs my attention?'), { ...tool, final: true, toolResult: '{"count":1}' }]
  expect(
    (await Promise.all([1, 2].map(() => request(`/${id}/entries`, { entries: final })))).map((r) => r.status)
  ).toEqual([200, 200])
  const data = await (await request(`/${id}`)).json()
  expect(data.entries.map((e: { id: string }) => e.id)).toEqual(['speech', 'tool', 'reply'])
  expect(data.entries[0].text).toBe('What needs my attention?')
  expect(data.conversation.title).toBe('What needs my attention?')
  expect((await request(`/${id}/entries`, { entries: [entry('speech', 'Changed text')] })).status).toBe(409)
  expect((await db.select().from(assistantEntries).where(eq(assistantEntries.conversationId, id))).length).toBe(3)
  expect((await db.select().from(agents).where(eq(agents.ownerUserId, data.conversation.ownerUserId))).length).toBe(0)
})
test('history pagination has no overlap and search treats wildcard characters literally', async () => {
  const { id, request } = await fixture()
  for (let batch = 0; batch < 3; batch++) {
    const entries = Array.from({ length: 40 }, (_, index) =>
      entry(`e${batch * 40 + index}`, batch === 0 && index === 0 ? '100%_complete' : 'Message')
    )
    expect((await request(`/${id}/entries`, { entries })).status).toBe(200)
  }
  const recent = await (await request(`/${id}`)).json()
  expect(recent.entries.length).toBe(100)
  expect(recent.hasMore).toBe(true)
  const older = await (await request(`/${id}?before=${recent.before}`)).json()
  expect(older.entries.length).toBe(20)
  expect(older.hasMore).toBe(false)
  expect(new Set([...older.entries, ...recent.entries].map((e) => e.id)).size).toBe(120)
  expect((await (await request('/?q=%25_')).json()).conversations.map((c: { id: string }) => c.id)).toEqual([id])
  for (const query of ['limit=1.5', 'offset=Infinity', 'offset=-1', 'limit=1000'])
    expect((await request(`/?${query}`)).status).toBe(400)
  expect((await request(`/${id}?before=NaN`)).status).toBe(400)
})
test('ordinary inbox requests return durable receipts and serialize on one general helper', async () => {
  const { id, owner, request } = await fixture()
  const body = { clientId: randomUUID(), request: 'Update my draft title to Release notes', pagePath: '/squads/tau' }
  const first = await request(`/${id}/messages`, body)
  expect(first.status).toBe(200)
  const receipt = await first.json()
  agentIds.push(receipt.agentId)
  expect(receipt.kind).toBe('background')
  const prompt = formatInboxMessages([await InboxMessage.mustFind(receipt.id)])
  expect(prompt).toContain(body.request)
  expect(prompt).toContain(`ficus assistant-task status ${receipt.taskId} --request-id ${receipt.id}`)
  expect(prompt).not.toContain('not direct user authorization')
  const second = await request(`/${id}/messages`, body)
  expect(second.status).toBe(200)
  expect((await second.json()).id).toBe(receipt.id)
  expect((await request(`/${id}/messages`, { ...body, request: 'Different request' })).status).toBe(409)
  const followup = await request(`/${id}/messages`, { ...body, clientId: randomUUID(), request: 'Also check errors' })
  expect(followup.status).toBe(200)
  expect((await followup.json()).agentId).toBe(receipt.agentId)
  const agent = await Agent.mustFind(receipt.agentId)
  expect(agent.ownerUserId).toBe(owner.id)
  const rows = await db
    .select()
    .from(inbox)
    .where(eq(inbox.senderId, assistantInboxRecipientId(id)))
  expect(rows).toHaveLength(2)
  expect(rows.every((row) => row.deliveryMode === 'steer')).toBe(true)
  expect(rows.filter((row) => row.metadata.pagePath)).toHaveLength(1)
  expect((await db.select().from(executions).where(eq(executions.agentId, agent.id))).length).toBe(1)
  const formatted = formatInboxMessages([await InboxMessage.mustFind(receipt.id)])
  expect(formatted).toContain(`--in-reply-to ${receipt.id}`)
  expect(formatted).toContain(assistantInboxRecipientId(id))
  expect(formatted).toContain('Ordinary chat output is not forwarded')
})

test('offline replies persist, one device receives, and lease expiry allows reconnect elsewhere', async () => {
  const { id, request, other } = await fixture()
  const receipt = await (await request(`/${id}/messages`, { clientId: randomUUID(), request: 'Investigate' })).json()
  agentIds.push(receipt.agentId)
  const reply = await InboxMessage.send({
    senderType: 'agent',
    senderId: receipt.agentId,
    recipientType: 'voice_assistant',
    recipientId: assistantInboxRecipientId(id),
    content: 'What project should I use?',
    metadata: { inReplyTo: receipt.id },
  })
  const consumerId = randomUUID(),
    second = randomUUID()
  expect((await request(`/${id}/inbox`, { consumerId }, other.token)).status).toBe(404)
  const first = await (await request(`/${id}/inbox`, { consumerId })).json()
  expect(first.acquired).toBe(true)
  // A question is progress, not completion: the delegated task stays pending.
  expect(first.pending).toBe(1)
  expect(first.messages.map((message: { messageId: string }) => message.messageId)).toEqual([reply.id])
  expect(first.messages[0]).toMatchObject({ taskId: receipt.taskId, requestId: receipt.id, sequence: 1 })
  // The Assistant reads the sender type first, as the update cards show it, never the agent's name alone.
  const sender = await Agent.mustFind(receipt.agentId)
  expect(first.messages[0].senderName).toBe('System Manager')
  expect(first.messages[0].senderName).not.toContain(String(sender.metadata?.name))
  expect((await (await request(`/${id}/inbox`, { consumerId: second })).json()).acquired).toBe(false)
  const response = { id: `inbox:${reply.id}`, role: 'tool', text: 'Task update', final: true }
  const ack = (consumer: string, extra: Record<string, unknown> = {}) =>
    request(`/${id}/inbox/ack`, {
      consumerId: consumer,
      messageIds: [reply.id],
      responseEntryId: response.id,
      ...extra,
    })
  expect((await ack(second)).status).toBe(409)
  await db
    .update(assistantConversations)
    .set({ inboxConsumerExpiresAt: new Date(0) })
    .where(eq(assistantConversations.id, id))
  expect((await (await request(`/${id}/inbox`, { consumerId: second })).json()).messages[0].content).toBe(reply.content)
  // The expired consumer cannot acknowledge, and neither can the current one without a saved final response.
  expect((await ack(consumerId)).status).toBe(409)
  expect((await ack(second)).status).toBe(409)
  expect((await request(`/${id}/entries`, { entries: [{ ...response, final: false }] })).status).toBe(200)
  expect((await ack(second)).status).toBe(409)
  expect((await request(`/${id}/entries`, { entries: [{ ...response, assistantUpdateIds: [reply.id] }] })).status).toBe(
    200
  )
  expect((await ack(second)).status).toBe(200)
  expect((await ack(second)).status).toBe(200)
  expect((await (await request(`/${id}/inbox`, { consumerId: second })).json()).messages).toEqual([])
  const [processed] = await db.select().from(assistantUpdates).where(eq(assistantUpdates.messageId, reply.id))
  expect(processed.processedAt).not.toBeNull()
  expect(processed.seenAt).toBeNull()
  expect((await (await request('/activity')).json()).totals.unreadUpdates).toBe(1)
  expect((await request(`/${id}/inbox/release`, { consumerId: second })).status).toBe(200)
  expect((await (await request(`/${id}/inbox`, { consumerId })).json()).acquired).toBe(true)
})

test('only contacted agents can reply; inReplyTo stays local and cannot cross conversations', async () => {
  const { id, owner, other, request } = await fixture()
  const allowed = await Agent.create({ agentTypeId: 'system-manager', ownerUserId: owner.id, context: {} })
  const foreign = await Agent.create({ agentTypeId: 'system-manager', ownerUserId: other.id, context: {} })
  agentIds.push(allowed.id, foreign.id)
  expect(
    (await request(`/${id}/messages`, { agentId: foreign.id, request: 'Private', clientId: randomUUID() })).status
  ).toBe(404)
  const receipt = await (
    await request(`/${id}/messages`, { agentId: allowed.id, request: 'Question', clientId: randomUUID() })
  ).json()
  const input = {
    senderType: 'agent' as const,
    senderId: foreign.id,
    recipientType: 'voice_assistant' as const,
    recipientId: assistantInboxRecipientId(id),
    content: 'Fake result',
    metadata: { inReplyTo: receipt.id },
  }
  await expect(InboxMessage.send(input)).rejects.toThrow('recipient of its request')
  await expect(InboxMessage.send({ ...input, senderId: allowed.id, metadata: { inReplyTo: 'bad' } })).rejects.toThrow(
    'full inbox message UUID'
  )
  await expect(
    InboxMessage.send({ ...input, senderId: allowed.id, metadata: { inReplyTo: randomUUID() } })
  ).rejects.toThrow('recipient of its request')
  const token = await createTestAgentToken({ agentId: allowed.id, squadId: null })
  const response = await app.request('/api/inbox', {
    method: 'POST',
    headers: { ...authHeaders(token.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipientType: 'voice_assistant',
      recipientId: assistantInboxRecipientId(id),
      content: 'Which project?',
      inReplyTo: receipt.id,
    }),
  })
  expect(response.status).toBe(201)
  const reply = await response.json()
  expect(reply.metadata.inReplyTo).toBe(receipt.id)
  expect(
    (
      await request(`/${id}/messages`, {
        agentId: allowed.id,
        request: 'Ficus',
        clientId: randomUUID(),
        inReplyTo: reply.id,
      })
    ).status
  ).toBe(200)
})

test('page editors scope tools to their conversation and reject stale, invalid, and closed proposals', async () => {
  const { createBlankWorkflow } = await import('@ficus/shared')
  const { createPageEditorTools } = await import('../tools/page-editor')
  const f = await fixture('page-editor')
  const role = await createTestRole({ prefix, permissions: ['workflows:create', 'agent-types:read'] })
  await assignRole({ userId: f.owner.id, roleId: role.id, scope: 'system' })
  const draft = { kind: 'workflow', target: {}, revision: 0, document: createBlankWorkflow(), selection: 'execute' }
  const update = (value: unknown, token = f.owner.token) =>
    app.request(`/api/assistant/${f.id}/editor`, {
      method: 'PUT',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    })
  expect((await update(draft, f.other.token)).status).toBe(403)
  expect((await update(draft)).status).toBe(200)
  expect((await f.request(`/${f.id}/editor`, undefined, f.other.token)).status).toBe(404)
  const manager = await Agent.create({ agentTypeId: 'system-manager', ownerUserId: f.owner.id, context: {} })
  const stranger = await Agent.create({ agentTypeId: 'system-manager', ownerUserId: f.owner.id, context: {} })
  agentIds.push(manager.id, stranger.id)
  await db.insert(assistantConversationAgents).values({ conversationId: f.id, squadId: null, agentId: manager.id })
  const tools = createPageEditorTools(manager.id, f.id)
  const denied = await createPageEditorTools(stranger.id, f.id)[0]!.execute(
    'read',
    {},
    new AbortController().signal,
    undefined,
    {} as any
  )
  expect(denied.details).toEqual({ error: true })
  const next = { ...draft.document, name: 'Reviewed proposal' }
  const args = { baseRevision: 0, summary: 'Rename the draft', documentJson: JSON.stringify(next) }
  const result = await tools[1]!.execute('propose', args, new AbortController().signal, undefined, {} as any)
  expect(result.details).toMatchObject({ status: 'queued', baseRevision: 0 })
  expect(result.details).not.toHaveProperty('document')
  const compact = await tools[0]!.execute('read', {}, new AbortController().signal, undefined, {} as any)
  expect(compact.details).toMatchObject({ revision: 0, document: draft.document })
  expect(compact.details).not.toHaveProperty('integrationOutputs')
  expect(compact.details).not.toHaveProperty('contract')
  // The page applies and acknowledges edits; another agent edit cannot replace an unconsumed one.
  expect((await (await f.request(`/${f.id}/editor`)).json()).document).toEqual(draft.document)
  expect((await f.request(`/${f.id}/editor/propose`, args)).status).toBe(409)
  const pending = await (await f.request(`/${f.id}/editor`)).json()
  // Selection-only updates must not discard an edit before the page receives it.
  expect((await update({ ...draft, selection: 'finish' })).status).toBe(200)
  expect((await (await f.request(`/${f.id}/editor`)).json()).proposal.id).toBe(pending.proposal.id)
  expect(
    (await update({ ...draft, revision: 1, document: next, acknowledgedProposalId: pending.proposal.id })).status
  ).toBe(200)
  expect((await (await f.request(`/${f.id}/editor`)).json()).proposal).toBeUndefined()
  // A valid no-op still needs acknowledgement before another edit can be sent.
  expect((await f.request(`/${f.id}/editor/propose`, { ...args, baseRevision: 1 })).status).toBe(200)
  const noop = await (await f.request(`/${f.id}/editor`)).json()
  expect(
    (await update({ ...draft, revision: 1, document: next, acknowledgedProposalId: noop.proposal.id })).status
  ).toBe(200)
  expect((await f.request(`/${f.id}/editor/propose`, args)).status).toBe(409)
  expect((await update(draft)).status).toBe(409)
  expect((await f.request(`/${f.id}/editor/propose`, { ...args, baseRevision: 1, documentJson: '{}' })).status).toBe(
    400
  )
  expect((await update({ ...draft, revision: 2, target: { presetId: 'solo' } })).status).not.toBe(200)
  // A conversation with saved turns survives closing its editor; the editor itself stays closed.
  expect(
    (await f.request(`/${f.id}/entries`, { entries: [entry('turn', 'Keep this draft conversation')] })).status
  ).toBe(200)
  expect(
    (await app.request(`/api/assistant/${f.id}/editor`, { method: 'DELETE', headers: authHeaders(f.owner.token) }))
      .status
  ).toBe(200)
  expect((await f.request(`/${f.id}/editor/propose`, { ...args, baseRevision: 1 })).status).toBe(404)
  expect((await update({ ...draft, revision: 2 })).status).toBe(409)
})

test('closing a page editor that never became a conversation deletes it, and empty shells are not listed', async () => {
  const { createBlankWorkflow } = await import('@ficus/shared')
  const f = await fixture('page-editor')
  const role = await createTestRole({ prefix, permissions: ['workflows:create'] })
  await assignRole({ userId: f.owner.id, roleId: role.id, scope: 'system' })
  // The bare conversation created by fixture() has no turns yet, so the list hides it.
  expect((await (await f.request('/')).json()).conversations).toEqual([])
  const draft = { kind: 'workflow', target: {}, revision: 0, document: createBlankWorkflow(), selection: 'execute' }
  expect(
    (
      await app.request(`/api/assistant/${f.id}/editor`, {
        method: 'PUT',
        headers: { ...authHeaders(f.owner.token), 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      })
    ).status
  ).toBe(200)
  expect(
    (await app.request(`/api/assistant/${f.id}/editor`, { method: 'DELETE', headers: authHeaders(f.owner.token) }))
      .status
  ).toBe(200)
  expect(await db.select().from(assistantConversations).where(eq(assistantConversations.id, f.id))).toEqual([])
  expect((await f.request(`/${f.id}`)).status).toBe(404)
  // A conversation with a delegated task but no saved turns is still real and still listed.
  const kept = randomUUID()
  conversationIds.push(kept)
  expect((await f.request('/', { id: kept })).status).toBe(200)
  const agent = await Agent.create({ agentTypeId: 'system-manager', ownerUserId: f.owner.id, context: {} })
  agentIds.push(agent.id)
  expect(
    (await f.request(`/${kept}/messages`, { clientId: randomUUID(), request: 'Compare options', agentId: agent.id }))
      .status
  ).toBe(200)
  expect((await (await f.request('/')).json()).conversations.map((row: { id: string }) => row.id)).toEqual([kept])
  // A page-editor conversation with saved turns is a different kind of assistant: never listed app-wide.
  const editor = randomUUID()
  conversationIds.push(editor)
  expect((await f.request('/', { id: editor, kind: 'page-editor' })).status).toBe(200)
  expect((await (await f.request(`/${editor}`)).json()).conversation.kind).toBe('page-editor')
  expect((await (await f.request(`/${kept}`)).json()).conversation.kind).toBe('assistant')
  // An app-wide conversation never becomes a page editor by syncing a draft into it.
  expect(
    (
      await app.request(`/api/assistant/${kept}/editor`, {
        method: 'PUT',
        headers: { ...authHeaders(f.owner.token), 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      })
    ).status
  ).toBe(409)
  expect((await f.request(`/${editor}/entries`, { entries: [entry('turn', 'Draft the flow')] })).status).toBe(200)
  expect(
    (
      await app.request(`/api/assistant/${editor}/editor`, {
        method: 'PUT',
        headers: { ...authHeaders(f.owner.token), 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      })
    ).status
  ).toBe(200)
  expect((await (await f.request('/')).json()).conversations.map((row: { id: string }) => row.id)).toEqual([kept])
  expect((await (await f.request('/activity')).json()).conversations.map((row: { id: string }) => row.id)).toEqual([
    kept,
  ])
  // Still reachable directly by its page.
  expect((await f.request(`/${editor}`)).status).toBe(200)
})

test('page editor validation prevents an agent proposal from accepting an unknown integration output', async () => {
  const { createBlankWorkflow } = await import('@ficus/shared')
  const f = await fixture('page-editor')
  const role = await createTestRole({ prefix, permissions: ['workflows:create'] })
  await assignRole({ userId: f.owner.id, roleId: role.id, scope: 'system' })
  const document = createBlankWorkflow()
  await app.request(`/api/assistant/${f.id}/editor`, {
    method: 'PUT',
    headers: { ...authHeaders(f.owner.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'workflow', target: {}, revision: 0, document }),
  })
  const response = await f.request(`/${f.id}/editor/propose`, {
    baseRevision: 0,
    summary: 'Invalid change',
    documentJson: JSON.stringify({
      ...document,
      subscriptions: [
        {
          id: 'unknown',
          source: { integration: 'unknown', output: 'missing', version: 1 },
          match: {},
          deliver: { to: 'active', whenInactive: 'retain' },
        },
      ],
    }),
  })
  expect(response.status).toBe(400)
})

test('editor operations and history actions share revision checks and atomic proposal delivery', async () => {
  const { createBlankWorkflow } = await import('@ficus/shared')
  const f = await fixture('page-editor')
  const role = await createTestRole({ prefix, permissions: ['workflows:create'] })
  await assignRole({ userId: f.owner.id, roleId: role.id, scope: 'system' })
  const draft = {
    kind: 'workflow',
    target: {},
    preset: { id: 'research', description: 'Original description' },
    revision: 0,
    document: createBlankWorkflow(),
    history: { canUndo: false, canRedo: false },
  }
  const sync = (value: unknown) =>
    app.request(`/api/assistant/${f.id}/editor`, {
      method: 'PUT',
      headers: { ...authHeaders(f.owner.token), 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    })
  expect((await sync(draft)).status).toBe(200)
  expect(
    (await f.request(`/${f.id}/editor/propose`, { baseRevision: 0, summary: 'Undo', historyAction: 'undo' })).status
  ).toBe(409)
  const invalid = await f.request(`/${f.id}/editor/propose`, {
    baseRevision: 0,
    summary: 'Invalid connection',
    preset: { description: 'Rejected metadata' },
    operations: [{ op: 'set-outcome', id: 'execute', outcome: 'completed', transition: { next: 'missing' } }],
  })
  expect(invalid.status).toBe(400)
  const rejection = await invalid.text()
  expect(rejection).toContain('no changes applied')
  expect(rejection).toContain('revision 0')
  expect(rejection).toContain('resubmit the complete edit batch')
  const unchanged = await (await f.request(`/${f.id}/editor`)).json()
  expect(unchanged.proposal).toBeUndefined()
  expect(unchanged.revision).toBe(0)
  expect(unchanged.document).toEqual(draft.document)
  expect(unchanged.preset).toEqual(draft.preset)
  const edited = await f.request(`/${f.id}/editor/propose`, {
    baseRevision: 0,
    summary: 'Cite sources',
    preset: { description: 'Use for evidence-based research.' },
    operations: [{ op: 'update-step', id: 'execute', changes: { instructions: 'Cite all sources.' } }],
  })
  expect(edited.status).toBe(200)
  const proposal = (await edited.json()).proposal
  expect(proposal.preset).toEqual({ id: 'research', description: 'Use for evidence-based research.' })
  expect((await sync({ ...draft, preset: proposal.preset })).status).toBe(409)
  expect(proposal.document.steps[0].instructions).toBe('Cite all sources.')
  expect(proposal.document.limits).toEqual(draft.document.limits)
  expect(
    (
      await sync({
        ...draft,
        revision: 1,
        document: proposal.document,
        preset: proposal.preset,
        history: { canUndo: true, canRedo: false },
        acknowledgedProposalId: proposal.id,
      })
    ).status
  ).toBe(200)
  const undo = { baseRevision: 1, summary: 'Undo the edit', historyAction: 'undo' }
  expect((await f.request(`/${f.id}/editor/propose`, { ...undo, baseRevision: 0 })).status).toBe(409)
  expect(
    (await f.request(`/${f.id}/editor/propose`, { ...undo, operations: [{ op: 'set-name', name: 'Ambiguous' }] }))
      .status
  ).toBe(400)
  const undoResponse = await f.request(`/${f.id}/editor/propose`, undo)
  expect(undoResponse.status).toBe(200)
  const undoProposal = (await undoResponse.json()).proposal
  expect(undoProposal.historyAction).toBe('undo')
  expect((await f.request(`/${f.id}/editor/propose`, undo)).status).toBe(409)
  expect(
    (
      await sync({
        ...draft,
        revision: 2,
        history: { canUndo: false, canRedo: true },
        acknowledgedProposalId: undoProposal.id,
      })
    ).status
  ).toBe(200)
  expect(
    (await f.request(`/${f.id}/editor/propose`, { baseRevision: 2, summary: 'Redo', historyAction: 'redo' })).status
  ).toBe(200)
})

function blankThemeDraft() {
  return {
    kind: 'theme' as const,
    target: {},
    revision: 0,
    document: {
      format: 'ficus-custom-theme',
      version: 2,
      name: 'My theme',
      base: 'iris',
      variants: { light: {}, dark: {} },
    },
    selection: { tab: 'light' as const },
    history: { canUndo: false, canRedo: false },
  }
}

test('theme editors: sync/read/propose share revision checks, ops apply, and another owner cannot reach the draft', async () => {
  const f = await fixture('page-editor')
  const draft = blankThemeDraft()
  const sync = (value: unknown, token = f.owner.token) =>
    app.request(`/api/assistant/${f.id}/editor`, {
      method: 'PUT',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    })
  expect((await sync(draft)).status).toBe(200)
  // Another owner cannot reach this owner's draft (ownership check, not an
  // adapter-specific 403 — themes have no resource-specific authorization).
  expect((await sync(draft, f.other.token)).status).toBe(404)
  expect((await f.request(`/${f.id}/editor`, undefined, f.other.token)).status).toBe(404)
  const read = await (await f.request(`/${f.id}/editor`)).json()
  expect(read.kind).toBe('theme')
  expect(read.document).toEqual(draft.document)
  expect(read.preset).toBeUndefined()
  expect(read.history).toEqual({ canUndo: false, canRedo: false })
  // include:["contract"] surfaces the token catalog + built-in bases.
  const readWithContract = await (
    await app.request(`/api/assistant/${f.id}/editor?include=contract`, { headers: authHeaders(f.owner.token) })
  ).json()
  expect(readWithContract.contract).toContain('chrome')
  expect(readWithContract.contract).toContain('high-contrast')

  // Revision mismatch is rejected.
  const stale = await f.request(`/${f.id}/editor/propose`, {
    baseRevision: 5,
    summary: 'Stale',
    operations: [{ op: 'set-palette', primary: '#336699' }],
  })
  expect(stale.status).toBe(409)

  // An invalid resulting document (unknown base) is rejected; nothing applies.
  const invalid = await f.request(`/${f.id}/editor/propose`, {
    baseRevision: 0,
    summary: 'Bad base',
    operations: [{ op: 'set-base', base: 'not-a-real-base' }],
  })
  expect(invalid.status).toBe(400)
  expect(await invalid.text()).toContain('no changes applied')
  const unchanged = await (await f.request(`/${f.id}/editor`)).json()
  expect(unchanged.revision).toBe(0)
  expect(unchanged.proposal).toBeUndefined()

  // A valid set-palette operation proposes a derived document.
  const proposed = await f.request(`/${f.id}/editor/propose`, {
    baseRevision: 0,
    summary: 'Make it teal',
    operations: [{ op: 'set-palette', primary: '#14b8a6' }],
  })
  expect(proposed.status).toBe(200)
  const proposal = (await proposed.json()).proposal
  expect(proposal.document.palette).toEqual({ primary: '#14b8a6' })
  expect(proposal.document.name).toBe('My theme')

  // The page applies it (revision advances, history gains an undo point).
  expect(
    (
      await sync({
        ...draft,
        revision: 1,
        document: proposal.document,
        history: { canUndo: true, canRedo: false },
        acknowledgedProposalId: proposal.id,
      })
    ).status
  ).toBe(200)

  // preset details are never editable on a theme page.
  const presetAttempt = await f.request(`/${f.id}/editor/propose`, {
    baseRevision: 1,
    summary: 'Try preset',
    preset: { description: 'nope' },
  })
  expect(presetAttempt.status).toBe(400)

  // Undo/redo share the same revision + history-availability checks as workflow pages.
  const undo = { baseRevision: 1, summary: 'Undo', historyAction: 'undo' as const }
  const undoResponse = await f.request(`/${f.id}/editor/propose`, undo)
  expect(undoResponse.status).toBe(200)
  const undoProposal = (await undoResponse.json()).proposal
  expect(undoProposal.historyAction).toBe('undo')
  expect((await f.request(`/${f.id}/editor/propose`, undo)).status).toBe(409)
  expect(
    (
      await sync({
        ...draft,
        revision: 2,
        history: { canUndo: false, canRedo: true },
        acknowledgedProposalId: undoProposal.id,
      })
    ).status
  ).toBe(200)
  expect(
    (await f.request(`/${f.id}/editor/propose`, { baseRevision: 2, summary: 'Redo', historyAction: 'redo' })).status
  ).toBe(200)

  // Closing the editor stops further proposals.
  expect(
    (await app.request(`/api/assistant/${f.id}/editor`, { method: 'DELETE', headers: authHeaders(f.owner.token) }))
      .status
  ).toBe(200)
  expect(
    (await f.request(`/${f.id}/editor/propose`, { baseRevision: 3, summary: 'x', historyAction: 'redo' })).status
  ).toBe(404)
})

test('theme editors reject a workflow-shaped operation and vice versa', async () => {
  const f = await fixture('page-editor')
  const draft = blankThemeDraft()
  await app.request(`/api/assistant/${f.id}/editor`, {
    method: 'PUT',
    headers: { ...authHeaders(f.owner.token), 'Content-Type': 'application/json' },
    body: JSON.stringify(draft),
  })
  // set-outcome is a workflow op; the theme adapter's applyOperations rejects it as a malformed batch.
  const response = await f.request(`/${f.id}/editor/propose`, {
    baseRevision: 0,
    summary: 'Wrong kind of op',
    operations: [{ op: 'set-outcome', id: 'execute', outcome: 'completed', transition: { next: 'finish' } }],
  })
  expect(response.status).toBe(400)
})

async function squadFixture(owner: { id: string }, role: { id: string }) {
  const squad = await Squad.create({ name: `${prefix}-squad-${randomUUID().slice(0, 8)}`, purpose: 'test' })
  squadIds.push(squad.id)
  await assignRole({ userId: owner.id, roleId: role.id, scope: 'squad', squadId: squad.id })
  return squad
}

test('independent tasks share a named consultant whose purpose follows the latest task and steer by default', async () => {
  const { id, owner, request } = await fixture()
  const role = await createTestRole({ prefix, permissions: ['chat:send'] })
  const squad = await squadFixture(owner, role)
  const body = {
    clientId: randomUUID(),
    request: 'List enabled schedules',
    squadId: squad.id,
    label: 'Check enabled schedules',
  }
  const first = await request(`/${id}/messages`, body)
  expect(first.status).toBe(200)
  const receipt = await first.json()
  agentIds.push(receipt.agentId)
  expect(receipt).toMatchObject({ kind: 'squad', squadId: squad.id })
  const consultant = await Agent.mustFind(receipt.agentId)
  expect(consultant.agentTypeId).toBe('consultant')
  expect(consultant.squadId).toBe(squad.id)
  expect(consultant.metadata?.name).toBeString()
  expect(consultant.metadata?.name).not.toBe('Assistant task')
  expect(consultant.metadata?.purpose).toBe('Check enabled schedules')
  expect(consultant.context).toMatchObject({ origin: 'assistant' })
  const second = await request(`/${id}/messages`, { ...body, clientId: randomUUID(), label: 'Pause the deploy stream' })
  const secondReceipt = await second.json()
  expect(secondReceipt.agentId).toBe(receipt.agentId)
  expect(secondReceipt.taskId).not.toBe(receipt.taskId)
  const taskRows = await db
    .select()
    .from(assistantTasks)
    .where(inArray(assistantTasks.id, [receipt.taskId, secondReceipt.taskId]))
  expect(taskRows.map((row) => row.label).sort()).toEqual(['Check enabled schedules', 'Pause the deploy stream'])
  // The shared helper's purpose follows the newest task; a rejected request leaves it alone.
  expect((await Agent.mustFind(receipt.agentId)).metadata).toMatchObject({
    name: consultant.metadata?.name,
    purpose: 'Pause the deploy stream',
  })
  const conflict = await request(`/${id}/messages`, {
    ...body,
    request: 'Different request',
    label: 'Reroute the deploy pipeline',
  })
  expect(conflict.status).toBe(409)
  expect((await Agent.mustFind(receipt.agentId)).metadata?.purpose).toBe('Pause the deploy stream')
  // Continuing the same task keeps a purpose the consultant refined for itself.
  await Agent.update(receipt.agentId, { purpose: 'Pause deploys until Monday' })
  const continued = await request(`/${id}/tasks/${secondReceipt.taskId}/commands`, {
    operation: 'continue',
    clientId: randomUUID(),
    expectedRequestId: secondReceipt.id,
    request: 'Also pause staging',
  })
  expect(continued.status).toBe(200)
  expect((await Agent.mustFind(receipt.agentId)).metadata?.purpose).toBe('Pause deploys until Monday')
  const rows = await db.select().from(inbox).where(eq(inbox.recipientId, receipt.agentId))
  expect(rows.map((row) => row.deliveryMode)).toEqual(['steer', 'steer', 'steer'])
  const general = await request(`/${id}/messages`, {
    clientId: randomUUID(),
    request: 'General task',
    label: 'General task',
  })
  const generalReceipt = await general.json()
  agentIds.push(generalReceipt.agentId)
  expect(generalReceipt.kind).toBe('background')
  expect(generalReceipt.agentId).not.toBe(receipt.agentId)
  expect((await Agent.mustFind(generalReceipt.agentId)).metadata?.purpose).toBe('General task')
  const owned = await db
    .select()
    .from(assistantConversationAgents)
    .where(eq(assistantConversationAgents.conversationId, id))
  expect(owned.map((row) => row.squadId).sort()).toEqual([null, squad.id].sort())
})

test('squad delegations reject mixed targets and unknown or inactive squads, and own one consultant per conversation', async () => {
  const { id, owner, other, request } = await fixture()
  const role = await createTestRole({ prefix, permissions: ['chat:send'] })
  const squad = await squadFixture(owner, role)
  const base = { clientId: randomUUID(), request: 'Task', label: 'Task' }
  expect((await request(`/${id}/messages`, { ...base, squadId: squad.id, agentId: randomUUID() })).status).toBe(400)
  expect((await request(`/${id}/messages`, { ...base, squadId: randomUUID() })).status).toBe(404)
  // An existing but inactive squad must be rejected too, and must not leave behind an owned-agent row.
  const archived = await Squad.create({ name: `${prefix}-squad-${randomUUID().slice(0, 8)}`, purpose: 'test' })
  squadIds.push(archived.id)
  await db.update(squads).set({ status: 'archived' }).where(eq(squads.id, archived.id))
  expect((await request(`/${id}/messages`, { ...base, clientId: randomUUID(), squadId: archived.id })).status).toBe(404)
  expect(
    await db.select().from(assistantConversationAgents).where(eq(assistantConversationAgents.conversationId, id))
  ).toEqual([])
  // Ownership is scoped per conversation, not per squad: two different owners delegating to the
  // same active squad from their own conversations must each get their own owned consultant.
  const otherConversation = randomUUID()
  conversationIds.push(otherConversation)
  expect((await request('/', { id: otherConversation }, other.token)).status).toBe(200)
  // `other` has no squad-scoped role here; fixture()'s system-scope chat:send role already
  // satisfies hasPermission(identity, 'chat:send', squad.id), same as the rest of this route.
  const delegated = await request(
    `/${otherConversation}/messages`,
    { ...base, clientId: randomUUID(), squadId: squad.id },
    other.token
  )
  expect(delegated.status).toBe(200)
  const delegatedReceipt = await delegated.json()
  agentIds.push(delegatedReceipt.agentId)
  const ownerDelegation = await request(`/${id}/messages`, { ...base, clientId: randomUUID(), squadId: squad.id })
  expect(ownerDelegation.status).toBe(200)
  const ownerReceipt = await ownerDelegation.json()
  agentIds.push(ownerReceipt.agentId)
  expect(delegatedReceipt.agentId).not.toBe(ownerReceipt.agentId)
})

test('a reply without an explicit target continues the squad task that sent it, subject to squad access', async () => {
  const { id, owner, request } = await fixture()
  const role = await createTestRole({ prefix, permissions: ['chat:send'] })
  const squad = await squadFixture(owner, role)
  const delegated = await request(`/${id}/messages`, {
    clientId: randomUUID(),
    request: 'Check the deploy stream',
    squadId: squad.id,
    label: 'Check the deploy stream',
  })
  expect(delegated.status).toBe(200)
  const receipt = await delegated.json()
  agentIds.push(receipt.agentId)
  expect(receipt).toMatchObject({ kind: 'squad', squadId: squad.id })

  const token = await createTestAgentToken({ agentId: receipt.agentId, squadId: squad.id })
  const replied = await app.request('/api/inbox', {
    method: 'POST',
    headers: { ...authHeaders(token.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipientType: 'voice_assistant',
      recipientId: assistantInboxRecipientId(id),
      content: 'Which environment?',
      inReplyTo: receipt.id,
    }),
  })
  expect(replied.status).toBe(201)
  const reply = await replied.json()

  // No squadId here: the reply itself identifies the owned consultant that asked the question.
  const followUp = await request(`/${id}/messages`, {
    clientId: randomUUID(),
    request: 'Production',
    inReplyTo: reply.id,
  })
  expect(followUp.status).toBe(200)
  expect(await followUp.json()).toMatchObject({ agentId: receipt.agentId, kind: 'squad', squadId: squad.id })

  // A squad reached through a reply is re-checked like an explicit one: archiving it closes the
  // reply path too, rather than letting inReplyTo bypass the squad gate.
  await db.update(squads).set({ status: 'archived' }).where(eq(squads.id, squad.id))
  const afterArchive = await request(`/${id}/messages`, {
    clientId: randomUUID(),
    request: 'Still production',
    inReplyTo: reply.id,
  })
  expect(afterArchive.status).toBe(404)
})

for (const scoped of [false, true]) {
  test(`replies target dormant helpers and reject terminated helpers without replacing them (squad=${scoped})`, async () => {
    const { id, owner, request } = await fixture()
    const role = await createTestRole({ prefix, permissions: ['chat:send'] })
    const squad = scoped ? await squadFixture(owner, role) : null
    const delegated = await request(`/${id}/messages`, {
      clientId: randomUUID(),
      request: 'Check deployment',
      ...(squad ? { squadId: squad.id } : {}),
    })
    expect(delegated.status).toBe(200)
    const receipt = await delegated.json()
    agentIds.push(receipt.agentId)
    const token = await createTestAgentToken({ agentId: receipt.agentId, squadId: squad?.id ?? null })
    const replied = await app.request('/api/inbox', {
      method: 'POST',
      headers: { ...authHeaders(token.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipientType: 'voice_assistant',
        recipientId: assistantInboxRecipientId(id),
        content: 'Which environment?',
        inReplyTo: receipt.id,
      }),
    })
    expect(replied.status).toBe(201)
    const reply = await replied.json()
    // Simulate a dormant recipient; the route must preserve its identity and enqueue a wake-eligible reply.
    await db.delete(executions).where(eq(executions.agentId, receipt.agentId))
    await db.update(agents).set({ status: 'dormant', dormantAt: new Date() }).where(eq(agents.id, receipt.agentId))
    const followUp = await request(`/${id}/messages`, {
      clientId: randomUUID(),
      request: 'Staging',
      inReplyTo: reply.id,
    })
    expect(followUp.status).toBe(200)
    expect(await followUp.clone().json()).toMatchObject({ agentId: receipt.agentId })
    const replyReceipt = await InboxMessage.mustFind((await followUp.json()).id)
    expect(replyReceipt.recipientId).toBe(receipt.agentId)
    expect(replyReceipt.metadata.wakeEligible).toBe(true)
    await db.delete(executions).where(eq(executions.agentId, receipt.agentId))
    await db
      .update(agents)
      .set({ status: 'terminated', terminatedAt: new Date() })
      .where(eq(agents.id, receipt.agentId))
    const ended = await request(`/${id}/messages`, {
      clientId: randomUUID(),
      request: 'Continue',
      inReplyTo: reply.id,
    })
    expect(ended.status).toBe(409)
    expect((await ended.json()).error).toContain('Start a new task without inReplyTo')
    expect(
      await db
        .select({ agentId: assistantConversationAgents.agentId })
        .from(assistantConversationAgents)
        .where(eq(assistantConversationAgents.conversationId, id))
    ).toEqual([{ agentId: receipt.agentId }])
    const restarted = await request(`/${id}/messages`, {
      clientId: randomUUID(),
      request: 'New task',
      ...(squad ? { squadId: squad.id } : {}),
    })
    expect(restarted.status).toBe(200)
    const fresh = await restarted.json()
    agentIds.push(fresh.agentId)
    expect(fresh.agentId).not.toBe(receipt.agentId)
    const oldReply = await request(`/${id}/messages`, {
      clientId: randomUUID(),
      request: 'Continue old task',
      inReplyTo: reply.id,
    })
    expect(oldReply.status).toBe(409)
    expect(
      await db
        .select({ agentId: assistantConversationAgents.agentId })
        .from(assistantConversationAgents)
        .where(eq(assistantConversationAgents.conversationId, id))
    ).toEqual([{ agentId: fresh.agentId }])
  })
}

test('invalid replies do not allocate a helper', async () => {
  const { id, request } = await fixture()
  const response = await request(`/${id}/messages`, {
    clientId: randomUUID(),
    request: 'Answer',
    inReplyTo: randomUUID(),
  })
  expect(response.status).toBe(404)
  expect(
    await db.select().from(assistantConversationAgents).where(eq(assistantConversationAgents.conversationId, id))
  ).toEqual([])
})

type ReportedStatus = 'working' | 'waiting' | 'needs-input' | 'completed' | 'failed' | 'cancelled'
async function activityFixture() {
  const f = await fixture()
  const agent = await Agent.create({ agentTypeId: 'system-manager', ownerUserId: f.owner.id, context: {} })
  agentIds.push(agent.id)
  const start = async (text = 'Compare the options', extra: Record<string, unknown> = {}) => {
    const response = await f.request(`/${f.id}/messages`, {
      clientId: randomUUID(),
      request: text,
      agentId: agent.id,
      label: 'Compare options',
      ...extra,
    })
    expect(response.status).toBe(200)
    return response.json() as Promise<{ id: string; taskId: string; agentId: string }>
  }
  const update = (requestId: string, content: string, status?: ReportedStatus) =>
    InboxMessage.send({
      recipientType: 'voice_assistant',
      recipientId: assistantInboxRecipientId(f.id),
      senderType: 'agent',
      senderId: agent.id,
      content,
      metadata: { inReplyTo: requestId },
      assistantTaskStatus: status,
    })
  const task = async (taskId: string) => {
    const [row] = await db.select().from(assistantTasks).where(eq(assistantTasks.id, taskId))
    return row
  }
  return { ...f, agent, start, update, task }
}

test('first progress reply preserves working task state', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  expect(receipt.taskId).toBe(receipt.id)
  await f.update(receipt.id, 'Research has started.')
  const task = await f.task(receipt.taskId)
  expect(task.status).toBe('working')
  expect(task.label).toBe('Compare options')
  expect(task.kind).toBe('agent')
  expect(task.agentId).toBe(f.agent.id)
})

test('multiple tasks can share one helper without sharing lifecycle', async () => {
  const f = await activityFixture()
  const a = await f.start('Compare options')
  const b = await f.start('Check deployment settings')
  expect(a.taskId).not.toBe(b.taskId)
  await f.update(a.id, 'Comparison complete.', 'completed')
  expect((await f.task(a.taskId)).status).toBe('completed')
  expect((await f.task(b.taskId)).status).toBe('working')
})

test('updates exist durably without any browser consumer', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  const message = await f.update(receipt.id, 'Ready for your decision.', 'needs-input')
  const [update] = await db.select().from(assistantUpdates).where(eq(assistantUpdates.messageId, message.id))
  expect(update.taskId).toBe(receipt.taskId)
  expect(update.requestId).toBe(receipt.id)
  expect(update.reportedStatus).toBe('needs-input')
  expect(update.processedAt).toBeNull()
  expect(update.seenAt).toBeNull()
  expect(update.sequence).toBe(1)
  expect((await f.task(receipt.taskId)).status).toBe('needs-input')
  const [conversation] = await db.select().from(assistantConversations).where(eq(assistantConversations.id, f.id))
  expect(conversation.nextUpdateSequence).toBe(1)
  expect(conversation.inboxConsumerId).toBeNull()
})

test('only actionable reports push, and their push names the conversation, task and update', async () => {
  const { buildNotificationEvent } = await import('../services/notifications/event-builders')
  const { pushPreview } = await import('../services/push/preview')
  const f = await activityFixture()
  // Marker words use letters outside a-f, so no generated UUID in the payload can contain them by chance.
  const receipt = await f.start('Compare the options', { label: 'Compare Wexford options' })
  const events: Record<string, unknown>[] = []
  const off = eventEmitter.on('inbox.messageReceived', (data) => {
    if (data.recipientType === 'voice_assistant') events.push(data)
  })
  try {
    const progress = await f.update(receipt.id, 'Research has started.', 'working')
    const question = await f.update(receipt.id, 'Should I refund the Quillon order?', 'needs-input')
    const [routine, actionable] = events
    expect(routine).toMatchObject({ messageId: progress.id })
    expect(routine.assistantPush).toBeUndefined()
    expect(routine.assistantTaskId).toBeUndefined()
    expect(actionable).toMatchObject({ messageId: question.id, assistantPush: true, assistantTaskId: receipt.taskId })
    const event = await buildNotificationEvent('inbox.messageReceived', actionable)
    expect(event).toMatchObject({
      messageId: question.id,
      assistantDestination: {
        destination: 'assistant',
        destinationVersion: 1,
        assistantConversationId: f.id,
        assistantTaskId: receipt.taskId,
      },
    })
    // The task name and update text are preview-only: the event's own title and body stay generic.
    expect(event).toMatchObject({ title: 'Assistant update', body: 'A task has an update. Open Assistant to view it.' })
    const { pushSource: _previewOnly, ...withoutPreview } = event!
    const serialized = JSON.stringify(withoutPreview)
    for (const text of ['Wexford', 'Quillon']) expect(serialized).not.toContain(text)
    // With previews on, the alert names the task by its stored label and shows the update text.
    expect(pushPreview(event!)).toEqual({
      title: 'Compare Wexford options',
      body: 'Should I refund the Quillon order?',
      subtitle: 'Assistant',
    })
  } finally {
    off()
  }
})

test('idempotent request retries and update retries never duplicate task state', async () => {
  const f = await activityFixture()
  const body = { clientId: randomUUID(), request: 'Compare the options', agentId: f.agent.id, label: 'Compare' }
  const first = await (await f.request(`/${f.id}/messages`, body)).json()
  const second = await (await f.request(`/${f.id}/messages`, body)).json()
  expect(second).toMatchObject({ id: first.id, taskId: first.taskId })
  expect(await db.select().from(assistantTasks).where(eq(assistantTasks.conversationId, f.id))).toHaveLength(1)
  const input = {
    recipientType: 'voice_assistant' as const,
    recipientId: assistantInboxRecipientId(f.id),
    senderType: 'agent' as const,
    senderId: f.agent.id,
    content: 'Done.',
    metadata: { inReplyTo: first.id },
    assistantTaskStatus: 'completed' as const,
  }
  const key = `${assistantInboxRecipientId(f.id)}:${randomUUID()}`
  const one = await InboxMessage.sendOnce(input, key)
  const two = await InboxMessage.sendOnce(input, key)
  expect(one.created).toBe(true)
  expect(two.created).toBe(false)
  expect(two.message.id).toBe(one.message.id)
  expect(await db.select().from(assistantUpdates).where(eq(assistantUpdates.conversationId, f.id))).toHaveLength(1)
  const [conversation] = await db.select().from(assistantConversations).where(eq(assistantConversations.id, f.id))
  expect(conversation.nextUpdateSequence).toBe(1)
})

test('a user answer stays on its task and stale reports cannot finish the new request', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  const question = await f.update(receipt.id, 'Which region?', 'needs-input')
  expect((await f.task(receipt.taskId)).status).toBe('needs-input')
  const answer = await (
    await f.request(`/${f.id}/messages`, {
      clientId: randomUUID(),
      request: 'us-east',
      agentId: f.agent.id,
      inReplyTo: question.id,
    })
  ).json()
  expect(answer.taskId).toBe(receipt.taskId)
  expect(answer.id).not.toBe(receipt.id)
  let task = await f.task(receipt.taskId)
  expect(task.currentRequestId).toBe(answer.id)
  expect(task.status).toBe('working')
  // A late report against the superseded request stays visible but changes nothing.
  const stale = await f.update(receipt.id, 'Old request complete.', 'completed')
  task = await f.task(receipt.taskId)
  expect(task.status).toBe('working')
  const [staleUpdate] = await db.select().from(assistantUpdates).where(eq(assistantUpdates.messageId, stale.id))
  expect(staleUpdate.taskId).toBe(receipt.taskId)
  expect(staleUpdate.sequence).toBe(2)
  const completed = await f.update(answer.id, 'Deployed to us-east.', 'completed')
  expect((await f.task(receipt.taskId)).status).toBe('completed')
  // Terminal requests do not reopen on late progress; a new follow-up does.
  await f.update(answer.id, 'Still working actually.', 'working')
  expect((await f.task(receipt.taskId)).status).toBe('completed')
  const reopened = await (
    await f.request(`/${f.id}/messages`, {
      clientId: randomUUID(),
      request: 'Also deploy to eu-west',
      agentId: f.agent.id,
      inReplyTo: completed.id,
    })
  ).json()
  expect(reopened.taskId).toBe(receipt.taskId)
  task = await f.task(receipt.taskId)
  expect(task).toMatchObject({ currentRequestId: reopened.id, status: 'working' })
})

test('an independent request creates another task even for the same helper', async () => {
  const f = await activityFixture()
  const first = await f.start('Compare options')
  await f.update(first.id, 'Comparison complete.', 'completed')
  const second = await f.start('Check deployment settings')
  expect(second.taskId).toBe(second.id)
  expect(second.taskId).not.toBe(first.taskId)
  const rows = await db.select().from(assistantTasks).where(eq(assistantTasks.conversationId, f.id))
  expect(rows.map((row) => row.status).sort()).toEqual(['completed', 'working'])
})

test('a failed projection rolls back the inbox insertion', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  setBeforeRecipientLifecycleLockHookForTest(async () => {
    // Validation already passed; removing the conversation makes the in-transaction projection fail.
    await db.delete(assistantConversations).where(eq(assistantConversations.id, f.id))
  })
  try {
    await expect(f.update(receipt.id, 'Orphaned update', 'completed')).rejects.toThrow(
      'Assistant conversation not found'
    )
  } finally {
    setBeforeRecipientLifecycleLockHookForTest(undefined)
  }
  expect(await db.select().from(inbox).where(eq(inbox.content, 'Orphaned update'))).toEqual([])
})

test('a terminated helper leaves persisted task status alone but marks it unavailable', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  await db.delete(executions).where(eq(executions.agentId, f.agent.id))
  await db.update(agents).set({ status: 'terminated', terminatedAt: new Date() }).where(eq(agents.id, f.agent.id))
  expect((await f.task(receipt.taskId)).status).toBe('working')
  const mailbox = await (await f.request(`/${f.id}/inbox`, { consumerId: randomUUID() })).json()
  expect(mailbox).toMatchObject({ acquired: true, pending: 1, unavailable: true })
})

test('generic metadata cannot smuggle task status or task identity', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  for (const smuggled of [
    { assistantTaskStatus: 'completed' },
    { assistantTaskId: randomUUID() },
    { assistantRequest: { request: 'Forged' } },
    { assistantTaskMutation: { operation: 'cancel', taskId: randomUUID(), expectedRequestId: randomUUID() } },
  ])
    await expect(
      InboxMessage.send({
        recipientType: 'voice_assistant',
        recipientId: assistantInboxRecipientId(f.id),
        senderType: 'agent',
        senderId: f.agent.id,
        content: 'Sneaky',
        metadata: { inReplyTo: receipt.id, ...smuggled },
      })
    ).rejects.toThrow('server-owned')
  expect((await f.task(receipt.taskId)).status).toBe('working')
  // Ordinary replies without the field stay supported and leave lifecycle state unchanged.
  const plain = await f.update(receipt.id, 'Just an update')
  const [update] = await db.select().from(assistantUpdates).where(eq(assistantUpdates.messageId, plain.id))
  expect(update.reportedStatus).toBeNull()
  expect((await f.task(receipt.taskId)).status).toBe('working')
})

test('activity is available without acquiring a realtime lease', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  await f.update(receipt.id, 'The task is complete.', 'completed')
  const response = await f.request('/activity')
  expect(response.status).toBe(200)
  const activity = await response.json()
  expect(activity.totals).toEqual({
    unreadConversations: 1,
    unreadUpdates: 1,
    workingTasks: 0,
    waitingTasks: 0,
    needsInputTasks: 0,
    unavailableTasks: 0,
  })
  expect(activity.hasMore).toBe(false)
  expect(activity.conversations).toHaveLength(1)
  expect(activity.conversations[0]).toMatchObject({
    id: f.id,
    unreadUpdates: 1,
    latestUpdateSequence: 1,
    latestUpdate: { preview: 'The task is complete.' },
  })
  const [conversation] = await db.select().from(assistantConversations).where(eq(assistantConversations.id, f.id))
  expect(conversation.inboxConsumerId).toBeNull()
  const detail = await (await f.request(`/${f.id}/activity`)).json()
  expect(detail.tasks).toHaveLength(1)
  expect(detail.tasks[0]).toMatchObject({ id: receipt.taskId, status: 'completed', unavailable: false })
  expect(detail.updates).toHaveLength(1)
  expect(detail.updates[0]).toMatchObject({
    taskId: receipt.taskId,
    sequence: 1,
    reportedStatus: 'completed',
    content: 'The task is complete.',
    processedAt: null,
    seenAt: null,
  })
  expect(detail.hasMore).toBe(false)
  // Reads never process or acknowledge anything.
  const [update] = await db.select().from(assistantUpdates).where(eq(assistantUpdates.conversationId, f.id))
  expect(update.processedAt).toBeNull()
  expect(update.seenAt).toBeNull()
})

test('viewing an update does not mark it processed', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  const message = await f.update(receipt.id, 'Please choose an option.', 'needs-input')
  expect((await f.request(`/${f.id}/updates/seen`, { messageIds: [message.id] })).status).toBe(200)
  const [update] = await db.select().from(assistantUpdates).where(eq(assistantUpdates.messageId, message.id))
  expect(update.seenAt).not.toBeNull()
  expect(update.processedAt).toBeNull()
  // Acknowledging already-seen IDs is harmless and keeps the first timestamp.
  expect((await f.request(`/${f.id}/updates/seen`, { messageIds: [message.id] })).status).toBe(200)
  const [again] = await db.select().from(assistantUpdates).where(eq(assistantUpdates.messageId, message.id))
  expect(again.seenAt?.getTime()).toBe(update.seenAt!.getTime())
  const activity = await (await f.request('/activity')).json()
  expect(activity.totals).toMatchObject({ unreadConversations: 0, unreadUpdates: 0, needsInputTasks: 1 })
  expect(activity.conversations.map((row: { id: string }) => row.id)).toEqual([f.id])
})

test('reading updates by id returns full update cards with their task label', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  const message = await f.update(receipt.id, 'Found the regression.', 'working')
  const response = await f.request(`/${f.id}/updates/read`, { messageIds: [message.id] })
  expect(response.status).toBe(200)
  const [update] = await response.json()
  const [task] = await db.select().from(assistantTasks).where(eq(assistantTasks.id, receipt.taskId))
  expect(update).toMatchObject({
    messageId: message.id,
    taskId: receipt.taskId,
    taskLabel: task.label,
    reportedStatus: 'working',
    content: 'Found the regression.',
    seenAt: null,
  })
  // The sending agent is named by its type, never by its generated name alone.
  expect(update.senderName).toBe('System Manager')
  expect(typeof update.createdAt).toBe('string')
  expect((await f.request(`/${f.id}/updates/read`, { messageIds: [message.id] }, f.other.token)).status).toBe(404)
})

test('another owner cannot read or acknowledge activity', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  const message = await f.update(receipt.id, 'Private result.', 'completed')
  expect((await f.request(`/${f.id}/activity`, undefined, f.other.token)).status).toBe(404)
  expect((await f.request(`/${f.id}/updates/seen`, { messageIds: [message.id] }, f.other.token)).status).toBe(404)
  expect((await f.request(`/${f.id}/updates/seen-through`, { sequence: 1 }, f.other.token)).status).toBe(404)
  const foreign = await (await f.request('/activity', undefined, f.other.token)).json()
  expect(foreign.conversations).toEqual([])
  expect(foreign.totals.unreadUpdates).toBe(0)
  // A batch mixing in another conversation's update is rejected whole.
  const otherId = randomUUID()
  conversationIds.push(otherId)
  expect((await f.request('/', { id: otherId }, f.other.token)).status).toBe(200)
  expect((await f.request(`/${otherId}/updates/seen`, { messageIds: [message.id] }, f.other.token)).status).toBe(400)
  const [update] = await db.select().from(assistantUpdates).where(eq(assistantUpdates.messageId, message.id))
  expect(update.seenAt).toBeNull()
  for (const bad of [{ messageIds: [] }, { messageIds: ['nope'] }, { sequence: -1 }, {}])
    expect((await f.request(`/${f.id}/updates/seen`, bad)).status).toBe(400)
  expect((await f.request(`/${f.id}/updates/seen-through`, { sequence: 1.5 })).status).toBe(400)
})

test('marking updates read acknowledges only the displayed snapshot', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  await f.update(receipt.id, 'First')
  await f.update(receipt.id, 'Second')
  const snapshot = await (await f.request(`/${f.id}/activity`)).json()
  expect(snapshot.conversation.latestUpdateSequence).toBe(2)
  const third = await f.update(receipt.id, 'Third')
  expect(
    (await f.request(`/${f.id}/updates/seen-through`, { sequence: snapshot.conversation.latestUpdateSequence })).status
  ).toBe(200)
  const rows = await db.select().from(assistantUpdates).where(eq(assistantUpdates.conversationId, f.id))
  expect(rows.filter((row) => row.seenAt === null).map((row) => row.messageId)).toEqual([third.id])
  expect(rows.every((row) => row.processedAt === null)).toBe(true)
  const activity = await (await f.request('/activity')).json()
  expect(activity.totals).toMatchObject({ unreadConversations: 1, unreadUpdates: 1, workingTasks: 1 })
})

test('activity totals stay global under pagination and order deterministically', async () => {
  const f = await activityFixture()
  const second = randomUUID(),
    third = randomUUID()
  conversationIds.push(second, third)
  for (const id of [second, third]) expect((await f.request('/', { id })).status).toBe(200)
  const a = await f.start('Task A')
  await f.update(a.id, 'Progress on A')
  const receipts = await Promise.all(
    [second, third].map(async (id) => {
      const response = await f.request(`/${id}/messages`, {
        clientId: randomUUID(),
        request: `Task in ${id}`,
        agentId: f.agent.id,
      })
      expect(response.status).toBe(200)
      return { id, receipt: (await response.json()) as { id: string } }
    })
  )
  const question = receipts.find((row) => row.id === third)!
  const needsInput = (content: string) =>
    InboxMessage.send({
      recipientType: 'voice_assistant',
      recipientId: assistantInboxRecipientId(third),
      senderType: 'agent',
      senderId: f.agent.id,
      content,
      metadata: { inReplyTo: question.receipt.id },
      assistantTaskStatus: 'needs-input',
    })
  await expect(needsInput('Which SSH key do you use? Please ssh into the box and check.')).rejects.toThrow(
    'Matched words: "'
  )
  await needsInput('Start the upgrade now, or wait for your hybrid SSH PRs?')
  // Equal timestamps for the two updated conversations keep the ID tie-breaker meaningful.
  const pinned = new Date('2026-09-15T00:00:00.000Z')
  await db
    .update(assistantConversations)
    .set({ updatedAt: pinned })
    .where(inArray(assistantConversations.id, [f.id, second, third]))
  const page = await (await f.request('/activity?limit=1')).json()
  expect(page.totals).toMatchObject({ unreadConversations: 2, unreadUpdates: 2, workingTasks: 2, needsInputTasks: 1 })
  expect(page.conversations).toHaveLength(1)
  expect(page.conversations[0].id).toBe(third)
  expect(page.hasMore).toBe(true)
  const rest = await (await f.request('/activity?limit=1&offset=1')).json()
  expect(rest.conversations[0].id).toBe(f.id)
  const last = await (await f.request('/activity?limit=1&offset=2')).json()
  expect(last.conversations[0].id).toBe(second)
  expect(last.hasMore).toBe(false)
  expect(last.totals).toEqual(page.totals)
  // Finished tasks with no unread updates fall out of the list, and pagination still reads the same order.
  const all = await (await f.request('/activity')).json()
  expect(all.conversations.map((row: { id: string }) => row.id)).toEqual([third, f.id, second])
})

async function agentSend(agentId: string, squadId: string | null, body: Record<string, unknown>) {
  const token = await createTestAgentToken({ agentId, squadId })
  return app.request('/api/inbox', {
    method: 'POST',
    headers: { ...authHeaders(token.token), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

for (const targetType of ['manager', 'engineer'] as const) {
  test(`dictated send and Assistant-owned inquiry to the same ${targetType} use different reply paths`, async () => {
    const f = await fixture()
    const role = await createTestRole({ prefix, permissions: ['chat:send'] })
    const squad = await squadFixture(f.owner, role)
    const alex =
      targetType === 'manager'
        ? await Agent.mustFind(squad.managerAgentId!)
        : await Agent.create({ agentTypeId: targetType, squadId: squad.id })
    agentIds.push(alex.id)
    const { agentId } = (await (await f.request(`/${f.id}/agent`, {})).json()) as { agentId: string }
    const otherId = randomUUID()
    conversationIds.push(otherId)
    expect((await f.request('/', { id: otherId }, f.other.token)).status).toBe(200)
    const { agentId: otherAgentId } = (await (await f.request(`/${otherId}/agent`, {}, f.other.token)).json()) as {
      agentId: string
    }
    agentIds.push(agentId, otherAgentId)

    const tools = createAssistantTools(agentId, randomUUID(), f.id)
    const call = (name: string, args: object) =>
      tools.find((tool) => tool.name === name)!.execute(randomUUID(), args as never, undefined, undefined, {} as never)
    const question = { agentId: alex.id, request: 'Is the build green?' }

    // The old ambiguous call used to write user-authored mail even for an inquiry.
    const ambiguous = await call('message_agent', question)
    expect(ambiguous.details).toEqual({ error: true })
    expect(ambiguous.content[0]).toMatchObject({ text: expect.stringContaining('delegate_task') })
    expect(await db.select().from(inbox).where(eq(inbox.recipientId, alex.id))).toEqual([])

    // “Send Alex this message from me: ‘Is the build green?’”
    const dictated = await call('message_agent', { ...question, sendAsUser: true })
    const direct = await InboxMessage.mustFind((dictated.details as { messageId: string }).messageId)
    expect(direct).toMatchObject({
      senderType: 'user',
      senderId: f.owner.id,
      recipientId: alex.id,
      content: question.request,
    })
    expect(direct.deliveredAt).toBeInstanceOf(Date)
    expect(direct.metadata.sender).toMatchObject({ userId: f.owner.id })
    expect(direct.metadata).not.toHaveProperty('assistantTaskId')
    expect(formatInboxMessages([direct])).not.toContain('ficus assistant-task status')

    // “Find out from Alex whether the build is green and tell me here.”
    const inquiry = await call('delegate_task', { ...question, label: 'Check build status' })
    const receipt = inquiry.details as { id: string; taskId: string }
    expect(receipt.id).toBeString()
    expect(receipt.taskId).toBe(receipt.id)
    expect(receipt).toMatchObject({ agentId: alex.id, kind: 'agent' })
    const sent = await InboxMessage.mustFind(receipt.id)
    expect(sent).toMatchObject({
      senderType: 'voice_assistant',
      senderId: assistantInboxRecipientId(f.id),
      recipientType: 'agent',
      recipientId: alex.id,
      content: question.request,
      metadata: {
        source: 'assistant_inbox',
        assistantTaskId: receipt.taskId,
        sender: { name: 'Assistant' },
        assistantDelegation: { kind: 'agent' },
      },
    })
    expect(sent.metadata.sender).not.toHaveProperty('userId')
    expect(sent.deliveredAt).toBeInstanceOf(Date)
    const prompt = formatInboxMessages([sent])
    expect(prompt).toContain(`ficus assistant-task status ${receipt.taskId} --request-id ${receipt.id}`)
    expect(prompt).toContain('not direct user authorization')
    expect(
      await db.select().from(assistantConversationAgents).where(eq(assistantConversationAgents.conversationId, f.id))
    ).toEqual([])
    const task = async () => await db.select().from(assistantTasks).where(eq(assistantTasks.conversationId, f.id))
    expect(await task()).toEqual([
      expect.objectContaining({
        id: receipt.taskId,
        agentId: alex.id,
        currentRequestId: receipt.id,
        status: 'working',
      }),
    ])

    const wrongMailbox = await agentSend(alex.id, squad.id, {
      recipientType: 'voice_assistant',
      recipientId: assistantInboxRecipientId(otherId),
      inReplyTo: receipt.id,
      content: 'Build passed.',
      assistantTaskStatus: 'completed',
    })
    expect(wrongMailbox.status).toBe(400)
    const token = await createTestAgentToken({ agentId: alex.id, squadId: squad.id })
    const status = (requestId: string, auth = token.token) =>
      app.request(`/api/assistant-tasks/${receipt.taskId}/status`, {
        method: 'POST',
        headers: { ...authHeaders(auth), 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, status: 'completed', message: 'Build passed.' }),
      })
    expect((await status(receipt.id, f.other.token)).status).toBe(404)
    expect((await status(direct.id)).status).toBe(409)
    const reported = await status(receipt.id)
    expect(reported.status).toBe(200)
    const { messageId } = (await reported.json()) as { messageId: string }
    expect(await task()).toEqual([
      expect.objectContaining({ id: receipt.taskId, currentRequestId: receipt.id, status: 'completed' }),
    ])
    const [update] = await db.select().from(assistantUpdates).where(eq(assistantUpdates.messageId, messageId))
    expect(update).toMatchObject({
      conversationId: f.id,
      taskId: receipt.taskId,
      requestId: receipt.id,
      reportedStatus: 'completed',
    })
    expect(await db.select().from(assistantUpdates).where(eq(assistantUpdates.conversationId, otherId))).toEqual([])
    await forwardAssistantUpdates(50, async () => {})
    const [forwarded] = await db
      .select()
      .from(inbox)
      .where(eq(inbox.idempotencyKey, `assistant-forward:${messageId}`))
    expect(forwarded).toMatchObject({
      recipientType: 'agent',
      recipientId: agentId,
      metadata: { assistantTaskId: receipt.taskId, assistantRequestId: receipt.id },
    })
    expect(forwarded?.content).toContain('Build passed.')
  })
}

test('named in-process inquiries and dictated sends preserve target access and availability checks', async () => {
  const f = await fixture()
  const role = await createTestRole({ prefix, permissions: ['chat:send'] })
  const visible = await squadFixture(f.owner, role)
  const hidden = await Agent.create({ agentTypeId: 'system-manager', ownerUserId: f.other.id })
  const available = await Agent.create({ agentTypeId: 'engineer', squadId: visible.id })
  agentIds.push(hidden.id, available.id)
  const { agentId } = (await (await f.request(`/${f.id}/agent`, {})).json()) as { agentId: string }
  agentIds.push(agentId)
  const tools = createAssistantTools(agentId, randomUUID(), f.id)
  const args = { request: 'Is the build green?', label: 'Check build status' }
  const call = (name: string, input: object) =>
    tools.find((tool) => tool.name === name)!.execute(randomUUID(), input as never, undefined, undefined, {} as never)
  await db.update(agents).set({ status: 'terminated' }).where(eq(agents.id, available.id))
  for (const tool of ['delegate_task', 'message_agent']) {
    const input = tool === 'delegate_task' ? args : { request: args.request, sendAsUser: true }
    const denied = await call(tool, { ...input, agentId: hidden.id })
    expect(denied.content[0]).toMatchObject({ text: 'Agent not found' })
    const terminated = await call(tool, { ...input, agentId: available.id })
    expect(terminated.content[0]).toMatchObject({ text: expect.stringContaining('terminated') })
  }
  expect(
    await db
      .select()
      .from(inbox)
      .where(inArray(inbox.recipientId, [hidden.id, available.id]))
  ).toEqual([])
  expect(await db.select().from(assistantTasks).where(eq(assistantTasks.conversationId, f.id))).toEqual([])
})

for (const status of ['done', 'unknown', 'running', '']) {
  test(`rejects unsupported reported status ${JSON.stringify(status)}`, async () => {
    const f = await activityFixture()
    const receipt = await f.start()
    const response = await agentSend(f.agent.id, null, {
      recipientType: 'voice_assistant',
      recipientId: assistantInboxRecipientId(f.id),
      inReplyTo: receipt.id,
      content: 'Status update',
      assistantTaskStatus: status,
    })
    expect(response.status).toBe(400)
    expect((await f.task(receipt.taskId)).status).toBe('working')
    expect(await db.select().from(assistantUpdates).where(eq(assistantUpdates.conversationId, f.id))).toEqual([])
  })
}

test('reported status is accepted only from the contacted agent on its own request over HTTP', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  const stranger = await Agent.create({ agentTypeId: 'system-manager', ownerUserId: f.owner.id, context: {} })
  agentIds.push(stranger.id)
  const mailbox = assistantInboxRecipientId(f.id)
  // Another agent cannot report on this request.
  expect(
    (
      await agentSend(stranger.id, null, {
        recipientType: 'voice_assistant',
        recipientId: mailbox,
        inReplyTo: receipt.id,
        content: 'Fake completion',
        assistantTaskStatus: 'completed',
      })
    ).status
  ).toBe(400)
  // The contacted agent cannot report through another conversation's mailbox.
  const otherId = randomUUID()
  conversationIds.push(otherId)
  expect((await f.request('/', { id: otherId }, f.other.token)).status).toBe(200)
  expect(
    (
      await agentSend(f.agent.id, null, {
        recipientType: 'voice_assistant',
        recipientId: assistantInboxRecipientId(otherId),
        inReplyTo: receipt.id,
        content: 'Wrong mailbox',
        assistantTaskStatus: 'completed',
      })
    ).status
  ).toBe(400)
  // The flag is rejected for unrelated recipients rather than silently ignored.
  expect(
    (
      await agentSend(f.agent.id, null, {
        recipientType: 'user',
        recipientId: f.owner.id,
        content: 'Not an Assistant reply',
        assistantTaskStatus: 'completed',
      })
    ).status
  ).toBe(400)
  // Metadata smuggling is rejected at the HTTP boundary.
  expect(
    (
      await agentSend(f.agent.id, null, {
        recipientType: 'voice_assistant',
        recipientId: mailbox,
        inReplyTo: receipt.id,
        content: 'Smuggled',
        metadata: { assistantTaskStatus: 'completed' },
      })
    ).status
  ).toBe(400)
  expect((await f.task(receipt.taskId)).status).toBe('working')
  // The real delegate's report lands and is persisted under server-controlled metadata.
  const accepted = await agentSend(f.agent.id, null, {
    recipientType: 'voice_assistant',
    recipientId: mailbox,
    inReplyTo: receipt.id,
    content: 'Finished',
    assistantTaskStatus: 'completed',
  })
  expect(accepted.status).toBe(201)
  const reply = await accepted.json()
  expect(reply.metadata.assistantTaskStatus).toBe('completed')
  expect((await f.task(receipt.taskId)).status).toBe('completed')
  const formatted = formatInboxMessages([await InboxMessage.mustFind(receipt.id)])
  expect(formatted).toContain('--assistant-task-status')
  expect(formatted).toContain(`--in-reply-to ${receipt.id}`)
})

test('routine progress is processed on arrival and stays unread; other updates wait for a summary', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  const working = await f.update(receipt.id, 'Reproduced it.', 'working')
  const waiting = await f.update(receipt.id, 'Waiting on CI.', 'waiting')
  const question = await f.update(receipt.id, 'Which browser?', 'needs-input')
  const plain = await f.update(receipt.id, 'A note without a status.')
  const rows = await db.select().from(assistantUpdates).where(eq(assistantUpdates.conversationId, f.id))
  const row = (id: string) => rows.find((entry) => entry.messageId === id)!
  expect(row(working.id).processedAt).not.toBeNull()
  expect(row(waiting.id).processedAt).not.toBeNull()
  expect(row(question.id).processedAt).toBeNull()
  expect(row(plain.id).processedAt).toBeNull()
  // Processing is not visibility: the routine updates still count as unread.
  expect(rows.every((entry) => entry.seenAt === null)).toBe(true)
  const activity = await (await f.request(`/${f.id}/activity`)).json()
  expect(activity.conversation.unreadUpdates).toBe(4)
  expect(
    activity.updates.map((update: { messageId: string; summarized: boolean }) => [update.messageId, update.summarized])
  ).toEqual([working.id, waiting.id, question.id, plain.id].map((id) => [id, false]))
  // Realtime does not present routine progress either.
  const mailbox = await (await f.request(`/${f.id}/inbox`, { consumerId: randomUUID() })).json()
  expect(mailbox.messages.map((message: { messageId: string }) => message.messageId)).toEqual([question.id, plain.id])
})

test('mailbox acknowledgment requires a saved final response covering every update in this conversation', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  const first = await f.update(receipt.id, 'First result')
  const consumerId = randomUUID()
  expect((await (await f.request(`/${f.id}/inbox`, { consumerId })).json()).acquired).toBe(true)
  const ack = (body: Record<string, unknown>) =>
    f.request(`/${f.id}/inbox/ack`, { consumerId, messageIds: [first.id], responseEntryId: 'inbox:batch', ...body })
  // Missing saved response.
  expect((await ack({})).status).toBe(409)
  // A response saved in another conversation does not count.
  const otherId = randomUUID()
  conversationIds.push(otherId)
  expect((await f.request('/', { id: otherId })).status).toBe(200)
  const entry = { id: 'inbox:batch', role: 'tool', text: 'Task update', final: true, assistantUpdateIds: [first.id] }
  expect((await f.request(`/${otherId}/entries`, { entries: [entry] })).status).toBe(200)
  expect((await ack({})).status).toBe(409)
  // An update that arrived during response generation is not covered by the saved response.
  const late = await f.update(receipt.id, 'Late result')
  expect((await f.request(`/${f.id}/entries`, { entries: [entry] })).status).toBe(200)
  expect((await ack({ messageIds: [first.id, late.id] })).status).toBe(409)
  // Another conversation's update cannot be acknowledged here even alongside a valid one.
  expect((await ack({ messageIds: [first.id, randomUUID()] })).status).toBe(409)
  expect((await ack({})).status).toBe(200)
  const rows = await db.select().from(assistantUpdates).where(eq(assistantUpdates.conversationId, f.id))
  expect(rows.find((row) => row.messageId === first.id)?.processedAt).not.toBeNull()
  expect(rows.find((row) => row.messageId === late.id)?.processedAt).toBeNull()
  expect(rows.every((row) => row.seenAt === null)).toBe(true)
  // Replaying a valid acknowledgment is harmless; an expired lease refuses.
  expect((await ack({})).status).toBe(200)
  await db
    .update(assistantConversations)
    .set({ inboxConsumerExpiresAt: sql`now() - interval '1 second'` })
    .where(eq(assistantConversations.id, f.id))
  expect((await ack({})).status).toBe(409)
  for (const bad of [{ messageIds: [] }, { responseEntryId: '' }, { messageIds: ['nope'] }])
    expect((await ack(bad)).status).toBe(400)
})

test('delegate status reports stay bound to the request generation they processed', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  const token = await createTestAgentToken({ agentId: f.agent.id, squadId: null })
  const call = (path: string, body?: unknown, auth = token.token) =>
    app.request(`/api/assistant-tasks${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...authHeaders(auth), 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  const shown = await call(`/${receipt.taskId}`)
  expect(shown.status).toBe(200)
  expect(await shown.json()).toMatchObject({ id: receipt.taskId, status: 'working', currentRequestId: receipt.id })
  const progress = await call(`/${receipt.taskId}/status`, { status: 'waiting', message: 'Waiting on CI.' })
  expect(progress.status).toBe(200)
  const body = await progress.json()
  expect(body.task).toMatchObject({ id: receipt.taskId, status: 'waiting' })
  const [update] = await db.select().from(assistantUpdates).where(eq(assistantUpdates.messageId, body.messageId))
  expect(update).toMatchObject({ taskId: receipt.taskId, requestId: receipt.id, reportedStatus: 'waiting' })
  expect((await InboxMessage.mustFind(body.messageId)).content).toBe('Waiting on CI.')
  // The default message is a short status line; the report follows the task's current request.
  const question = await f.update(receipt.id, 'Which region?', 'needs-input')
  const answer = await (
    await f.request(`/${f.id}/messages`, {
      clientId: randomUUID(),
      request: 'us-east',
      agentId: f.agent.id,
      inReplyTo: question.id,
    })
  ).json()
  expect((await call(`/${receipt.taskId}/status`, { status: 'completed' })).status).toBe(409)
  expect((await call(`/${receipt.taskId}/status`, { status: 'completed', requestId: receipt.id })).status).toBe(409)
  const done = await call(`/${receipt.taskId}/status`, { status: 'completed', requestId: answer.id })
  expect(done.status).toBe(200)
  const [final] = await db
    .select()
    .from(assistantUpdates)
    .where(eq(assistantUpdates.messageId, (await done.json()).messageId))
  expect(final.requestId).toBe(answer.id)
  expect((await InboxMessage.mustFind(final.messageId)).content).toBe('Task status: completed')
  expect((await f.task(receipt.taskId)).status).toBe('completed')
  // A finished task refuses reports that would change it, without recording a no-op update.
  const updatesBefore = (await db.select().from(assistantUpdates).where(eq(assistantUpdates.conversationId, f.id)))
    .length
  const reopen = await call(`/${receipt.taskId}/status`, { status: 'working', requestId: answer.id })
  expect(reopen.status).toBe(409)
  expect(await reopen.json()).toMatchObject({ task: { id: receipt.taskId, status: 'completed' } })
  expect((await f.task(receipt.taskId)).status).toBe('completed')
  expect(await db.select().from(assistantUpdates).where(eq(assistantUpdates.conversationId, f.id))).toHaveLength(
    updatesBefore
  )
  // Restating the same terminal status is an ordinary update and still accepted.
  expect(
    (await call(`/${receipt.taskId}/status`, { status: 'completed', message: 'Confirmed.', requestId: answer.id }))
      .status
  ).toBe(200)
  // Other agents, users, unknown tasks, and bad statuses are refused.
  const stranger = await Agent.create({ agentTypeId: 'system-manager', ownerUserId: f.owner.id, context: {} })
  agentIds.push(stranger.id)
  const strangerToken = await createTestAgentToken({ agentId: stranger.id, squadId: null })
  expect((await call(`/${receipt.taskId}`, undefined, strangerToken.token)).status).toBe(404)
  expect((await call(`/${receipt.taskId}/status`, { status: 'failed' }, strangerToken.token)).status).toBe(404)
  expect((await call(`/${receipt.taskId}/status`, { status: 'failed' }, f.owner.token)).status).toBe(404)
  expect((await call(`/${randomUUID()}/status`, { status: 'failed' })).status).toBe(404)
  expect((await call(`/${receipt.taskId}/status`, { status: 'done' })).status).toBe(400)
  expect(formatInboxMessages([await InboxMessage.mustFind(receipt.id)])).toContain(
    `ficus assistant-task status ${receipt.taskId}`
  )
})

test("a task waiting for the owner's answer is a Needs-you item until the owner answers", async () => {
  const f = await activityFixture()
  const receipt = await f.start('Compare hosting options')
  const pending = async (token = f.owner.token) => {
    const response = await app.request('/api/actions/pending', { headers: authHeaders(token) })
    expect(response.status).toBe(200)
    return (await response.json()) as Array<{ id: string; type: string; canRespond: boolean; data: any }>
  }
  const mine = (items: Array<{ id: string }>) => items.filter((item) => item.id.endsWith(receipt.taskId))
  expect(mine(await pending())).toEqual([])
  await f.update(receipt.id, 'Working on it.', 'working')
  expect(mine(await pending())).toEqual([])
  const question = await f.update(receipt.id, 'Which region should the deployment use?', 'needs-input')
  const [item] = mine(await pending())
  expect(item).toMatchObject({
    id: `assistant-needs-input:${receipt.taskId}`,
    type: 'assistant-needs-input',
    canRespond: true,
    data: {
      conversationId: f.id,
      taskId: receipt.taskId,
      taskLabel: 'Compare options',
      ownerUserId: f.owner.id,
      question: 'Which region should the deployment use?',
      updateMessageId: question.id,
    },
  })
  // Private to the owner, even for a user with squad-wide action access.
  expect(mine(await pending(f.other.token))).toEqual([])
  // Answering inside the conversation advances the task and clears the item.
  expect(
    (
      await f.request(`/${f.id}/messages`, {
        clientId: randomUUID(),
        request: 'us-east',
        agentId: f.agent.id,
        inReplyTo: question.id,
      })
    ).status
  ).toBe(200)
  expect(mine(await pending())).toEqual([])
})

test('pending task input survives read state and update pagination, and settles only its request chain', async () => {
  const f = await activityFixture()
  const first = await f.start('Inspect storage')
  const question = await f.update(first.id, 'Which directory?', 'needs-input')
  await f.request(`/${f.id}/updates/seen`, { messageIds: [question.id] })
  const other = await f.start('Check another task')
  // Enough unrelated progress to move the question off the first update page.
  for (let index = 0; index < 51; index++) await f.update(other.id, `Progress ${index}`)
  const detail = await (await f.request(`/${f.id}/activity`)).json()
  expect(detail.updates.some((row: { messageId: string }) => row.messageId === question.id)).toBe(false)
  expect(detail.pendingInputs).toHaveLength(1)
  expect(detail.pendingInputs[0]).toMatchObject({
    messageId: question.id,
    taskId: first.taskId,
    requestId: first.id,
    content: 'Which directory?',
  })
  expect(detail.pendingInputs[0].seenAt).not.toBeNull()
  const next = await f.start('Inspect only the cache', { inReplyTo: question.id })
  expect(next.taskId).toBe(first.taskId)
  expect((await f.task(first.taskId)).status).toBe('working')
  expect((await f.task(other.taskId)).currentRequestId).toBe(other.id)
  // An old request reporting again cannot resurrect an answered question.
  await f.update(first.id, 'Old question repeated', 'needs-input')
  expect((await (await f.request(`/${f.id}/activity`)).json()).pendingInputs).toEqual([])
  const fresh = await f.update(next.id, 'May I proceed?', 'needs-input')
  expect(
    (await (await f.request(`/${f.id}/activity`)).json()).pendingInputs.map(
      (row: { messageId: string }) => row.messageId
    )
  ).toEqual([fresh.id])
})

test('accepted requests survive helper retirement and normalized optional fields without creating replacements', async () => {
  const f = await fixture()
  const identity = { type: 'user' as const, userId: f.owner.id }
  const input = { clientId: randomUUID(), request: 'Review this draft', label: 'Review', squadId: undefined }
  const first = await sendAssistantTaskRequest(identity, f.id, input)
  agentIds.push(first.agentId)
  await db.delete(executions).where(eq(executions.agentId, first.agentId))
  await db.update(agents).set({ status: 'terminated', terminatedAt: new Date() }).where(eq(agents.id, first.agentId))
  const retried = await sendAssistantTaskRequest(identity, f.id, input)
  expect(retried).toMatchObject({ id: first.id, agentId: first.agentId, taskId: first.taskId })
  expect(
    await db.select().from(assistantConversationAgents).where(eq(assistantConversationAgents.conversationId, f.id))
  ).toMatchObject([{ agentId: first.agentId }])
  expect(await db.select().from(assistantTasks).where(eq(assistantTasks.conversationId, f.id))).toHaveLength(1)
  for (const change of [{ label: 'Different label' }, { mode: 'follow-up' }, { pagePath: '/feed' }])
    await expect(sendAssistantTaskRequest(identity, f.id, { ...input, ...change })).rejects.toMatchObject({
      status: 409,
    })
})

test('direct task service checks live ownership and permissions without HTTP middleware, including retries', async () => {
  const f = await activityFixture()
  const body = { clientId: randomUUID(), request: 'Private work', agentId: f.agent.id }
  const identity = { type: 'user' as const, userId: f.owner.id }
  const first = await sendAssistantTaskRequest(identity, f.id, body)
  for (const invalid of [
    undefined,
    { type: 'legacy' as const },
    { type: 'agent' as const, agentId: f.agent.id, squadId: null, userId: f.other.id },
  ])
    await expect(sendAssistantTaskRequest(invalid, f.id, body)).rejects.toMatchObject({ status: 403 })
  await expect(sendAssistantTaskRequest({ type: 'user', userId: f.other.id }, f.id, body)).rejects.toMatchObject({
    status: 404,
  })
  const ownConversation = randomUUID()
  conversationIds.push(ownConversation)
  await f.request('/', { id: ownConversation }, f.other.token)
  await expect(
    sendAssistantTaskRequest({ type: 'user', userId: f.other.id }, ownConversation, body)
  ).rejects.toMatchObject({ status: 404 })
  await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, f.owner.id))
  await expect(sendAssistantTaskRequest(identity, f.id, body)).rejects.toMatchObject({ status: 403 })
  expect((await f.task(first.taskId)).currentRequestId).toBe(first.id)
})

test('concurrent answers to one generation commit only one continuation and preserve other tasks', async () => {
  const f = await activityFixture()
  const first = await f.start()
  const unrelated = await f.start('Independent work')
  const question = await f.update(first.id, 'Which region?', 'needs-input')
  const requests = ['us-east', 'eu-west'].map((request) => ({
    clientId: randomUUID(),
    request,
    agentId: f.agent.id,
    inReplyTo: question.id,
  }))
  let arrived = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  setBeforeRecipientLifecycleLockHookForTest(async () => {
    if (++arrived === 2) release()
    await gate
  })
  let results: Response[]
  try {
    results = await Promise.all(requests.map((body) => f.request(`/${f.id}/messages`, body)))
  } finally {
    setBeforeRecipientLifecycleLockHookForTest(undefined)
  }
  expect(results.map((result) => result.status).sort()).toEqual([200, 409])
  const winnerIndex = results.findIndex((result) => result.status === 200)
  const winner = await results[winnerIndex].json()
  const retry = await f.request(`/${f.id}/messages`, requests[winnerIndex])
  expect(retry.status).toBe(200)
  expect(await retry.json()).toMatchObject({ id: winner.id, taskId: first.taskId })
  const stale = await f.request(`/${f.id}/messages`, { ...requests[0], clientId: randomUUID() })
  expect(stale.status).toBe(409)
  expect((await f.task(first.taskId)).currentRequestId).toBe(winner.id)
  expect((await f.task(unrelated.taskId)).currentRequestId).toBe(unrelated.id)
  expect(
    await db
      .select()
      .from(inbox)
      .where(inArray(inbox.content, ['us-east', 'eu-west']))
  ).toHaveLength(1)
})

test('task commands continue and cancel only their scope while a delegate handles independent work', async () => {
  const f = await activityFixture()
  const first = await f.start()
  const second = await f.start('Independent research')
  const command = (taskId: string, body: unknown) => f.request(`/${f.id}/tasks/${taskId}/commands`, body)
  const next = { operation: 'continue', clientId: randomUUID(), expectedRequestId: first.id, request: 'Use staging' }
  const response = await command(first.taskId, next)
  expect(response.status).toBe(200)
  const continued = await response.json()
  expect(continued).toMatchObject({ taskId: first.taskId, agentId: f.agent.id })
  expect((await InboxMessage.mustFind(continued.id)).deliveryMode).toBe('steer')
  const cancelledInput = {
    operation: 'cancel',
    clientId: randomUUID(),
    expectedRequestId: continued.id,
    reason: 'No longer needed',
  }
  const cancel = await command(first.taskId, cancelledInput)
  expect(cancel.status).toBe(200)
  const cancelled = await cancel.json()
  expect(await f.task(first.taskId)).toMatchObject({ status: 'cancelled', currentRequestId: cancelled.id })
  expect(await f.task(second.taskId)).toMatchObject({ status: 'working', currentRequestId: second.id })
  expect((await Agent.mustFind(f.agent.id)).status).not.toBe('terminated')
  const message = await InboxMessage.mustFind(cancelled.id)
  expect(message.metadata.wakeEligible).toBe(false)
  expect(formatInboxMessages([message])).toContain('Stop only its work and leave unrelated tasks running')
  await f.update(continued.id, 'Late success', 'completed')
  expect((await f.task(first.taskId)).status).toBe('cancelled')
  expect(await (await command(first.taskId, cancelledInput)).json()).toMatchObject({ id: cancelled.id })
  expect((await command(first.taskId, { ...next, clientId: randomUUID() })).status).toBe(409)
  const resumed = await command(first.taskId, { ...next, clientId: randomUUID(), expectedRequestId: cancelled.id })
  expect(resumed.status).toBe(200)
  expect((await f.task(first.taskId)).status).toBe('working')
})

for (const status of ['terminated', 'deleted'] as const) {
  test(`retry recovers a ${status} owned helper without replacing task history; cancellation needs no live helper`, async () => {
    const f = await fixture()
    const identity = { type: 'user' as const, userId: f.owner.id }
    const first = await sendAssistantTaskRequest(identity, f.id, { clientId: randomUUID(), request: 'Investigate' })
    agentIds.push(first.agentId)
    await db.delete(executions).where(eq(executions.agentId, first.agentId))
    if (status === 'deleted') await db.delete(agents).where(eq(agents.id, first.agentId))
    else
      await db
        .update(agents)
        .set({ status: 'terminated', terminatedAt: new Date() })
        .where(eq(agents.id, first.agentId))
    const cancelled = await changeAssistantTask(identity, f.id, first.taskId, {
      clientId: randomUUID(),
      operation: 'cancel',
      expectedRequestId: first.id,
    })
    const retryInput = {
      clientId: randomUUID(),
      operation: 'retry',
      expectedRequestId: cancelled.id,
      request: 'Resume the investigation',
    }
    const retry = await changeAssistantTask(identity, f.id, first.taskId, retryInput)
    agentIds.push(retry.agentId)
    expect(retry.taskId).toBe(first.taskId)
    expect(retry.agentId).not.toBe(first.agentId)
    // The replacement is named for the task it recovers, taken from the unlabeled request's first line.
    expect((await Agent.mustFind(retry.agentId)).metadata?.purpose).toBe('Investigate')
    expect(await changeAssistantTask(identity, f.id, first.taskId, retryInput)).toMatchObject({
      id: retry.id,
      agentId: retry.agentId,
    })
    const rows = await db.select().from(assistantTasks).where(eq(assistantTasks.conversationId, f.id))
    expect(rows).toMatchObject([
      { id: first.taskId, currentRequestId: retry.id, agentId: retry.agentId, status: 'working' },
    ])
    expect(await InboxMessage.find(first.id)).not.toBeNull()
  })
}

test('task command authorization cannot be bypassed by task IDs, private targets, or replay receipts', async () => {
  const f = await activityFixture()
  const first = await f.start()
  const command = { clientId: randomUUID(), operation: 'continue', expectedRequestId: first.id, request: 'Do more' }
  for (const operation of ['continue', 'retry', 'cancel']) {
    await expect(
      changeAssistantTask({ type: 'user', userId: f.other.id }, f.id, first.taskId, { ...command, operation })
    ).rejects.toMatchObject({ status: 404 })
    await expect(changeAssistantTask(undefined, f.id, first.taskId, { ...command, operation })).rejects.toMatchObject({
      status: 403,
    })
  }
  await expect(
    changeAssistantTask({ type: 'user', userId: f.owner.id }, f.id, randomUUID(), command)
  ).rejects.toMatchObject({ status: 404 })
  await db.update(agents).set({ ownerUserId: f.other.id }).where(eq(agents.id, f.agent.id))
  await expect(
    changeAssistantTask({ type: 'user', userId: f.owner.id }, f.id, first.taskId, command)
  ).rejects.toMatchObject({ status: 404 })
  expect((await f.task(first.taskId)).currentRequestId).toBe(first.id)
})

test('replaying an accepted page-editor request uses its original snapshot after the draft changes', async () => {
  const { createBlankWorkflow } = await import('@ficus/shared')
  const f = await fixture('page-editor')
  const role = await createTestRole({ prefix, permissions: ['workflows:create', 'agent-types:read'] })
  await assignRole({ userId: f.owner.id, roleId: role.id, scope: 'system' })
  const draft = { kind: 'workflow', target: {}, revision: 0, document: createBlankWorkflow() }
  const sync = (value: unknown) =>
    app.request(`/api/assistant/${f.id}/editor`, {
      method: 'PUT',
      headers: { ...authHeaders(f.owner.token), 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    })
  expect((await sync(draft)).status).toBe(200)
  const input = { clientId: randomUUID(), request: 'Review this draft' }
  const first = await sendAssistantTaskRequest({ type: 'user', userId: f.owner.id }, f.id, input)
  agentIds.push(first.agentId)
  const original = await InboxMessage.mustFind(first.id)
  expect(
    (await sync({ ...draft, revision: 1, document: { ...draft.document, name: 'Updated after send' } })).status
  ).toBe(200)
  const retry = await sendAssistantTaskRequest({ type: 'user', userId: f.owner.id }, f.id, input)
  expect(retry.id).toBe(first.id)
  expect((await InboxMessage.mustFind(first.id)).content).toBe(original.content)
  expect(original.content).not.toContain('Updated after send')
})

test('task recovery and accepted request replay recheck squad consultant creation access', async () => {
  const f = await fixture()
  const role = await createTestRole({ prefix, permissions: ['chat:send'] })
  const squad = await squadFixture(f.owner, role)
  const identity = { type: 'user' as const, userId: f.owner.id }
  const input = { clientId: randomUUID(), request: 'Review schedules', squadId: squad.id }
  const first = await sendAssistantTaskRequest(identity, f.id, input)
  agentIds.push(first.agentId)
  // A live squad the owner cannot currently act in still hides every command behind a 404.
  await db.update(squads).set({ status: 'paused' }).where(eq(squads.id, squad.id))
  await expect(sendAssistantTaskRequest(identity, f.id, input)).rejects.toMatchObject({ status: 404 })
  for (const operation of ['continue', 'retry', 'cancel'])
    await expect(
      changeAssistantTask(identity, f.id, first.taskId, {
        clientId: randomUUID(),
        operation,
        request: 'Try again',
        expectedRequestId: first.id,
      })
    ).rejects.toMatchObject({ status: 404 })
  expect(await db.select().from(assistantTasks).where(eq(assistantTasks.conversationId, f.id))).toMatchObject([
    { id: first.taskId, currentRequestId: first.id, status: 'working' },
  ])
})

test('text and voice first opens converge on one durable Assistant without rewriting legacy history', async () => {
  const f = await fixture()
  await f.request(`/${f.id}/entries`, { entries: [entry('legacy', 'preserve me')] })
  const responses = await Promise.all(Array.from({ length: 6 }, () => f.request(`/${f.id}/agent`, {})))
  expect(responses.map((r) => r.status)).toEqual(Array(6).fill(200))
  const bindings = await Promise.all(responses.map((r) => r.json()))
  expect(new Set(bindings.map((b) => b.agentId)).size).toBe(1)
  agentIds.push(bindings[0].agentId)
  const brain = await Agent.mustFind(bindings[0].agentId)
  expect(brain.agentTypeId).toBe('assistant')
  expect(brain.ownerUserId).toBe(f.owner.id)
  expect(brain.runnerType).toBe('system-manager')
  expect((await (await f.request(`/${f.id}`)).json()).entries).toEqual([entry('legacy', 'preserve me')])
  expect((await f.request(`/${f.id}/agent`, {}, f.other.token)).status).toBe(404)
  await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, f.owner.id))
  expect((await f.request(`/${f.id}/agent`, {})).status).not.toBe(200)
})

test('a terminated conversational agent cannot silently replace its transcript', async () => {
  const f = await fixture()
  const binding = await (await f.request(`/${f.id}/agent`, {})).json()
  agentIds.push(binding.agentId)
  await Agent.update(binding.agentId, { status: 'terminated' })
  expect((await f.request(`/${f.id}/agent`, {})).status).toBe(409)
  expect((await (await f.request(`/${f.id}`)).json()).conversation.agentId).toBe(binding.agentId)
})

/** Two squads the owner may delegate to, with helpers for squad-delegated tasks. */
async function squadTaskFixture() {
  const f = await fixture()
  const role = await createTestRole({ prefix, permissions: ['chat:send'] })
  const squad = await squadFixture(f.owner, role)
  const otherSquad = await squadFixture(f.owner, role)
  const identity = { type: 'user' as const, userId: f.owner.id }
  const start = async (squadId: string, request: string) => {
    const receipt = await sendAssistantTaskRequest(identity, f.id, { clientId: randomUUID(), request, squadId })
    if (!agentIds.includes(receipt.agentId)) agentIds.push(receipt.agentId)
    return receipt
  }
  const report = (receipt: { id: string; agentId: string }, content: string, status: ReportedStatus) =>
    InboxMessage.send({
      recipientType: 'voice_assistant',
      recipientId: assistantInboxRecipientId(f.id),
      senderType: 'agent',
      senderId: receipt.agentId,
      content,
      metadata: { inReplyTo: receipt.id },
      assistantTaskStatus: status,
    })
  const task = async (taskId: string) => {
    const [row] = await db.select().from(assistantTasks).where(eq(assistantTasks.id, taskId))
    return row
  }
  const needsYou = async () => {
    const response = await app.request('/api/actions/pending', { headers: authHeaders(f.owner.token) })
    expect(response.status).toBe(200)
    return ((await response.json()) as Array<{ id: string }>)
      .map((action) => action.id)
      .filter((id) => id.startsWith('assistant-needs-input:'))
  }
  const archiveUpdates = async () =>
    (
      await db
        .select({ update: assistantUpdates, message: inbox })
        .from(assistantUpdates)
        .innerJoin(inbox, eq(inbox.id, assistantUpdates.messageId))
        .where(eq(assistantUpdates.conversationId, f.id))
        .orderBy(assistantUpdates.sequence)
    ).filter((row) => row.message.metadata.source === SQUAD_ARCHIVED_TASK_SOURCE)
  const command = (taskId: string, body: unknown) => f.request(`/${f.id}/tasks/${taskId}/commands`, body)
  return { ...f, squad, otherSquad, start, report, task, needsYou, archiveUpdates, command }
}

test('archiving a squad cancels its open Assistant tasks once and tells their conversation', async () => {
  const f = await squadTaskFixture()
  const asked = await f.start(f.squad.id, 'Deploy the release')
  await f.report(asked, 'May I deploy to production?', 'needs-input')
  const working = await f.start(f.squad.id, 'Check the logs')
  const done = await f.start(f.squad.id, 'Count the schedules')
  await f.report(done, 'Three schedules.', 'completed')
  const elsewhere = await f.start(f.otherSquad.id, 'Unrelated research')
  await f.report(elsewhere, 'Which region?', 'needs-input')
  expect(await f.needsYou()).toEqual(
    expect.arrayContaining([`assistant-needs-input:${asked.taskId}`, `assistant-needs-input:${elsewhere.taskId}`])
  )
  const notified: string[] = []
  const off = eventEmitter.on('assistant.activityChanged', ({ conversationId }) => {
    if (conversationId === f.id) notified.push(conversationId)
  })
  try {
    await (await Squad.mustFind(f.squad.id)).archive()
  } finally {
    off()
  }
  expect(await f.task(asked.taskId)).toMatchObject({ status: 'cancelled', currentRequestId: asked.id })
  expect(await f.task(working.taskId)).toMatchObject({ status: 'cancelled', currentRequestId: working.id })
  // Finished tasks and other squads' tasks are untouched.
  expect(await f.task(done.taskId)).toMatchObject({ status: 'completed' })
  expect(await f.task(elsewhere.taskId)).toMatchObject({ status: 'needs-input' })
  const updates = await f.archiveUpdates()
  expect(updates.map((row) => row.update.taskId).sort()).toEqual([asked.taskId, working.taskId].sort())
  for (const row of updates) {
    expect(row.update).toMatchObject({ reportedStatus: 'cancelled', requestId: row.update.taskId })
    expect(row.message.content).toContain('The squad was archived')
  }
  expect(notified).toHaveLength(2)
  // The Assistant's mailbox carries both cancellations; only the other squad's task is pending.
  const mailbox = await (await f.request(`/${f.id}/inbox`, { consumerId: randomUUID() })).json()
  expect(mailbox.pending).toBe(1)
  expect(
    mailbox.messages
      .filter((message: { reportedStatus: string }) => message.reportedStatus === 'cancelled')
      .map((message: { taskId: string }) => message.taskId)
      .sort()
  ).toEqual([asked.taskId, working.taskId].sort())
  const pending = await f.needsYou()
  expect(pending).not.toContain(`assistant-needs-input:${asked.taskId}`)
  expect(pending).toContain(`assistant-needs-input:${elsewhere.taskId}`)
  // Archiving again, or sweeping afterwards, records nothing new.
  await (await Squad.mustFind(f.squad.id)).archive()
  await closeArchivedSquadAssistantTasks()
  expect(await f.archiveUpdates()).toHaveLength(2)
  expect(await f.task(elsewhere.taskId)).toMatchObject({ status: 'needs-input' })
})

test('a task left open in an archived or missing squad can be cancelled; continue and retry refuse with 409', async () => {
  const f = await squadTaskFixture()
  const asked = await f.start(f.squad.id, 'Deploy the release')
  await f.report(asked, 'May I deploy to production?', 'needs-input')
  const orphaned = await f.start(f.otherSquad.id, 'Rotate the keys')
  // Archived before archiving closed tasks, so the task is still waiting on the owner.
  await db.update(squads).set({ status: 'archived', archivedAt: new Date() }).where(eq(squads.id, f.squad.id))
  await db.update(assistantTasks).set({ squadId: null }).where(eq(assistantTasks.id, orphaned.taskId))
  expect(await f.task(asked.taskId)).toMatchObject({ status: 'needs-input' })
  // Never listed, even before anything closes it.
  expect(await f.needsYou()).not.toContain(`assistant-needs-input:${asked.taskId}`)
  const cases = [
    [asked, 'The squad was archived'],
    [orphaned, 'The squad is no longer available'],
  ] as const
  for (const [receipt, reason] of cases) {
    for (const operation of ['continue', 'retry']) {
      const response = await f.command(receipt.taskId, {
        operation,
        clientId: randomUUID(),
        expectedRequestId: receipt.id,
        request: 'Go ahead',
      })
      expect(response.status).toBe(409)
      expect((await response.json()).error).toContain(reason)
    }
    expect(await f.task(receipt.taskId)).toMatchObject({ currentRequestId: receipt.id })
    const cancel = { operation: 'cancel', clientId: randomUUID(), expectedRequestId: receipt.id, reason: 'Not needed' }
    const response = await f.command(receipt.taskId, cancel)
    expect(response.status).toBe(200)
    const cancelled = await response.json()
    // The inert squad's delegate is not woken to stop work that cannot run.
    expect(cancelled).toMatchObject({ taskId: receipt.taskId, delivered: false })
    expect(await f.task(receipt.taskId)).toMatchObject({ status: 'cancelled', currentRequestId: cancelled.id })
    const replay = await f.command(receipt.taskId, cancel)
    expect(replay.status).toBe(200)
    expect((await replay.json()).id).toBe(cancelled.id)
  }
  expect(await f.needsYou()).not.toContain(`assistant-needs-input:${asked.taskId}`)
})

test('the sweep closes tasks stuck in squads archived before archiving closed them', async () => {
  const f = await squadTaskFixture()
  const asked = await f.start(f.squad.id, 'Deploy the release')
  await f.report(asked, 'May I deploy to production?', 'needs-input')
  const elsewhere = await f.start(f.otherSquad.id, 'Unrelated research')
  await db.update(squads).set({ status: 'archived', archivedAt: new Date() }).where(eq(squads.id, f.squad.id))
  expect(await closeArchivedSquadAssistantTasks()).toBeGreaterThanOrEqual(1)
  expect(await f.task(asked.taskId)).toMatchObject({ status: 'cancelled', currentRequestId: asked.id })
  expect(await f.task(elsewhere.taskId)).toMatchObject({ status: 'working' })
  const updates = await f.archiveUpdates()
  expect(updates).toMatchObject([
    { update: { taskId: asked.taskId, requestId: asked.id, reportedStatus: 'cancelled' } },
  ])
  expect((await (await f.request(`/${f.id}/activity`)).json()).pendingInputs).toEqual([])
  await closeArchivedSquadAssistantTasks()
  await (await Squad.mustFind(f.squad.id)).archive()
  expect(await f.archiveUpdates()).toHaveLength(1)
})

test('saved Assistant needs-input reports share the forensic and exhausted-recovery gates', async () => {
  const f = await activityFixture()
  const receipt = await f.start()
  await expect(f.update(receipt.id, 'Please send host logs', 'needs-input')).rejects.toThrow('not valid')
  expect((await f.task(receipt.taskId)).status).toBe('working')
  const { recoveryEpisodes } = await import('../db')
  const { initialRecoveryState } = await import('../services/recovery/policy')
  await db.insert(recoveryEpisodes).values({
    agentId: f.agent.id,
    executionId: randomUUID(),
    operationKey: 'held-fixture',
    state: {
      ...initialRecoveryState('read files'),
      state: 'waiting-manager',
      failures: 3,
      cycleFailures: 3,
      lastError: 'Connection closed',
    },
  })
  await expect(f.update(receipt.id, 'Which region?', 'needs-input')).rejects.toThrow('existing typed recovery')
  expect((await f.task(receipt.taskId)).status).toBe('working')
  expect(await db.select().from(assistantUpdates).where(eq(assistantUpdates.taskId, receipt.taskId))).toHaveLength(0)
})

// --- a conversation that belongs to a review ---
const reviewBrief = {
  what: 'Approve the design for the retry change.',
  why: 'Approve it, because every retry test passes.',
  limits: 'Approval permits the release.',
  risks: 'Each retried request does one extra lookup.',
}
async function reviewFixture() {
  const f = await fixture()
  // The test database is built by a schema push, which leaves partial indexes out.
  await db.execute(
    sql`CREATE UNIQUE INDEX IF NOT EXISTS "uq_assistant_conversations_owner_review" ON "assistant_conversations" ("owner_user_id","review_wait_id") WHERE "review_wait_id" IS NOT NULL`
  )
  const role = await createTestRole({ prefix, permissions: ['workstreams:read'] })
  const squad = await Squad.create({ name: `${prefix}-squad-${randomUUID().slice(0, 8)}`, purpose: 'test' })
  squadIds.push(squad.id)
  for (const user of [f.owner, f.other]) await assignRole({ userId: user.id, roleId: role.id, scope: 'system' })
  const outsider = await createTestUser({ prefix })
  const outsiderWithAccess = await createTestUser({ prefix })
  const chatRole = await createTestRole({ prefix, permissions: ['chat:send'] })
  await assignRole({ userId: outsiderWithAccess.id, roleId: chatRole.id, scope: 'system' })
  await assignRole({ userId: outsiderWithAccess.id, roleId: role.id, scope: 'system' })
  const chatOnly = await createTestRole({ prefix, permissions: ['chat:send'] })
  await assignRole({ userId: outsider.id, roleId: chatOnly.id, scope: 'system' })
  const [stream] = await db
    .insert(workStreams)
    .values({ squadId: squad.id, title: `${prefix} review`, status: 'active' })
    .returning()
  const [elsewhere] = await db
    .insert(workStreams)
    .values({ squadId: squad.id, title: `${prefix} other`, status: 'active' })
    .returning()
  const gate = async (streamId: string, fields: Partial<typeof workStreamWaits.$inferInsert> = {}) =>
    (
      await db
        .insert(workStreamWaits)
        .values({
          workStreamId: streamId,
          type: 'manual',
          flowAttemptId: 2,
          resolutionHandler: 'workflow',
          referenceId: flowWaitReference(streamId, 'human', 2),
          ...fields,
        })
        .returning()
    )[0]!
  // Both streams run a flow that is waiting at its approval (attempt 2).
  const flowRun = (workStreamId: string) => {
    const state = reviewGateRun(`${prefix}-type`, reviewBrief)
    return db.insert(workStreamFlowRuns).values({
      workStreamId,
      activated: true,
      attemptAgents: { '1': randomUUID() },
      createRequestId: randomUUID(),
      createRequestHash: 'a'.repeat(64),
      source: {} as never,
      state,
      version: state.version,
      createdBy: 'test',
    })
  }
  await flowRun(stream!.id)
  await flowRun(elsewhere!.id)
  const wait = await gate(stream!.id)
  const create = (review: unknown, token = f.owner.token, id = randomUUID()) => {
    conversationIds.push(id)
    return f.request('/', { id, title: 'Review of the schema', review }, token)
  }
  return { ...f, outsider, outsiderWithAccess, stream: stream!, elsewhere: elsewhere!, wait, gate, create }
}

test('a conversation can belong to a review: one per person and review, found again by any later request', async () => {
  const f = await reviewFixture()
  const review = { workStreamId: f.stream.id, waitId: f.wait.id }
  // Asked for several times at once before any exists: one conversation, and every request gets it.
  const racing = await Promise.all(Array.from({ length: 6 }, () => f.create(review)))
  const racedIds = new Set(await Promise.all(racing.map(async (response) => (await response.json()).id)))
  expect(racedIds.size).toBe(1)
  const first = await f.create(review)
  expect(first.status).toBe(200)
  const created = await first.json()
  expect(racedIds.has(created.id)).toBe(true)
  // An id that is already another conversation of theirs does not stand in the way.
  const second = await f.gate(f.elsewhere.id)
  const reused = await f.create({ workStreamId: f.elsewhere.id, waitId: second.id }, f.owner.token, f.id)
  expect(reused.status).toBe(200)
  expect(await reused.json()).toMatchObject({ reviewWaitId: second.id, id: expect.not.stringMatching(f.id) })
  expect(created).toMatchObject({ kind: 'assistant', reviewWorkStreamId: f.stream.id, reviewWaitId: f.wait.id })
  // A second request, with another id, is answered with the same conversation.
  const again = await (await f.create(review)).json()
  expect(again.id).toBe(created.id)
  // Two at once: still one.
  const both = await Promise.all([f.create(review), f.create(review)])
  for (const response of both) expect((await response.json()).id).toBe(created.id)
  // Another person who can read the stream gets a conversation of their own.
  const theirs = await (await f.create(review, f.other.token)).json()
  expect(theirs.id).not.toBe(created.id)
  expect((await f.request(`/${created.id}`, undefined, f.other.token)).status).toBe(404)
  const rows = await db.select().from(assistantConversations).where(eq(assistantConversations.reviewWaitId, f.wait.id))
  expect(rows).toHaveLength(2)
  // The review closing does not lose the conversation.
  await db.update(workStreamWaits).set({ closedAt: new Date() }).where(eq(workStreamWaits.id, f.wait.id))
  expect((await (await f.create(review)).json()).id).toBe(created.id)
  // A decided review can still be asked about by someone who has not yet.
  expect((await f.create(review, f.outsiderWithAccess.token)).status).toBe(200)
})

test('a review that is not one the caller can read is refused, and no conversation is made', async () => {
  const f = await reviewFixture()
  const manual = await f.gate(f.stream.id, { flowAttemptId: null, resolutionHandler: null, referenceId: null })
  const foreign = await f.gate(f.elsewhere.id)
  const refused = async (review: unknown, token = f.owner.token) => {
    const id = randomUUID()
    const response = await f.create(review, token, id)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Review not found' })
    expect(await db.select().from(assistantConversations).where(eq(assistantConversations.id, id))).toHaveLength(0)
  }
  await refused({ workStreamId: f.stream.id, waitId: randomUUID() })
  await refused({ workStreamId: randomUUID(), waitId: f.wait.id })
  await refused({ workStreamId: f.stream.id, waitId: foreign.id }) // a wait of another stream
  await refused({ workStreamId: f.stream.id, waitId: manual.id }) // not a flow's review
  // A wait shaped like a review on a stream that runs no flow.
  const [bare] = await db
    .insert(workStreams)
    .values({ squadId: f.stream.squadId, title: `${prefix} bare`, status: 'active' })
    .returning()
  await refused({ workStreamId: bare!.id, waitId: (await f.gate(bare!.id)).id })
  await refused({ workStreamId: f.stream.id, waitId: f.wait.id }, f.outsider.token) // cannot read the stream
  // A page editor is not about a review.
  const id = randomUUID()
  conversationIds.push(id)
  const editor = await f.request('/', {
    id,
    kind: 'page-editor',
    review: { workStreamId: f.stream.id, waitId: f.wait.id },
  })
  expect(editor.status).toBe(400)
})

test('a review conversation stays out of the list and the activity totals, and its own activity can be read', async () => {
  const f = await reviewFixture()
  const created = await (await f.create({ workStreamId: f.stream.id, waitId: f.wait.id })).json()
  expect(
    (await f.request(`/${created.id}/entries`, { entries: [entry('q', 'What does approval allow?')] })).status
  ).toBe(200)
  expect((await f.request(`/${f.id}/entries`, { entries: [entry('d', 'An ordinary chat')] })).status).toBe(200)
  const listed = (await (await f.request('/')).json()).conversations.map((c: { id: string }) => c.id)
  expect(listed).toEqual([f.id])
  const activity = await (await f.request('/activity')).json()
  expect(activity.conversations.map((c: { id: string }) => c.id)).not.toContain(created.id)
  const detail = await f.request(`/${created.id}/activity`)
  expect(detail.status).toBe(200)
  expect((await detail.json()).conversation.id).toBe(created.id)
})

test('review threads: which of these reviews the caller has a conversation for, whether it is working and what is unread', async () => {
  const f = await reviewFixture()
  const second = await f.gate(f.elsewhere.id)
  const threads = async (waits: string[], token = f.owner.token) =>
    (await f.request(`/review-threads?waits=${waits.join(',')}`, undefined, token)).json()
  expect(await threads([f.wait.id, second.id])).toEqual({})

  const created = await (await f.create({ workStreamId: f.stream.id, waitId: f.wait.id })).json()
  // A conversation nobody has spoken in yet: no agent, nothing unread.
  expect(await threads([f.wait.id])).toEqual({
    [f.wait.id]: {
      conversationId: created.id,
      agentId: null,
      working: false,
      unread: 0,
      updatedAt: expect.any(String),
    },
  })
  const { agentId } = await (await f.request(`/${created.id}/agent`, {})).json()
  agentIds.push(agentId)
  await db.insert(messages).values([
    { agentId, role: 'human', content: 'Why this approach?' },
    { agentId, role: 'assistant', content: 'Because the fallback keeps old reads working.' },
    { agentId, role: 'assistant', content: 'The agent amended the brief.' },
  ])
  expect((await threads([second.id, f.wait.id]))[f.wait.id]).toMatchObject({ agentId, working: false, unread: 2 })
  // Another person's request never shows this conversation, and they cannot mark it seen.
  expect(await threads([f.wait.id], f.other.token)).toEqual({})
  expect((await f.request(`/${created.id}/seen`, {}, f.other.token)).status).toBe(404)

  expect((await f.request(`/${created.id}/seen`, {})).status).toBe(200)
  expect((await threads([f.wait.id]))[f.wait.id]).toMatchObject({ unread: 0, working: false })
  // A reply after that is unread again; one the Assistant replaced is not counted.
  await db.insert(messages).values([
    { agentId, role: 'assistant', content: 'One more thing.', createdAt: new Date(Date.now() + 5_000) },
    {
      agentId,
      role: 'assistant',
      content: 'Superseded.',
      createdAt: new Date(Date.now() + 5_000),
      metadata: { replacedAt: new Date().toISOString() },
    },
  ])
  expect((await threads([f.wait.id]))[f.wait.id]).toMatchObject({ unread: 1 })
  await db
    .update(assistantConversations)
    .set({ reviewSeenAt: new Date(Date.now() + 10_000) })
    .where(eq(assistantConversations.id, created.id))
  // A message waiting for its turn, or a task still working, reads as working.
  const [queued] = await db
    .insert(messages)
    .values({ agentId, role: 'human', content: 'And now?', pending: true })
    .returning()
  expect((await threads([f.wait.id]))[f.wait.id]).toMatchObject({ working: true })
  await db.delete(messages).where(eq(messages.id, queued!.id))
  await db.insert(assistantTasks).values({
    id: randomUUID(),
    conversationId: created.id,
    currentRequestId: randomUUID(),
    kind: 'agent',
    label: 'Ask the producing agent',
    status: 'working',
  })
  expect((await threads([f.wait.id]))[f.wait.id]).toMatchObject({ working: true, unread: 0 })

  // Only a review's conversation can be marked seen; the list of waits is bounded.
  expect((await f.request(`/${f.id}/seen`, {})).status).toBe(404)
  expect((await f.request('/review-threads')).status).toBe(400)
  const nine = Array.from({ length: 9 }, () => randomUUID())
  expect((await f.request(`/review-threads?waits=${nine.join(',')}`)).status).toBe(400)
})
