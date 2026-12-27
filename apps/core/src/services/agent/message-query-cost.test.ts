import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import {
  agents,
  agentTypes,
  chatSendReceipts,
  executionAdmissionReservations,
  executions,
  messages,
} from '../../db/schema'
import { Agent } from '../../entities/Agent'
import { AgentType } from '../../entities/AgentType'
import { fewNotReplacedMessagesSql, notReplacedMessageSql } from '../../entities/message-time'
import { explainSent, mostRowsRead, sentQueries, withShadowTables, type SentQuery } from '../../test-utils/query-plans'
import { buildComposerDeliveryState } from '../composer/delivery-suggestion'
import { replySuggestionRuntimeDeps } from '../reply-suggestions/runtime'
import { findInheritedRouting, loadRoutingContext } from '../routing/assistant-routing'
import { replyFor } from '../stream-ring/worker'
import { editLatestMessage } from './message-edit'
import { sessionDeliveryStreamGroup } from './pending-delivery'

const HISTORY = 12_000
const HUMAN_EVERY = 120
/** The end of the history is one long turn, without a human message. */
const LONG_TURN = HISTORY / 5
const HUMAN_ROWS = (HISTORY - LONG_TURN) / HUMAN_EVERY

let typeId: string
let agent: Agent

beforeEach(async () => {
  typeId = `message-cost-${crypto.randomUUID()}`
  await AgentType.create({ id: typeId, name: 'Message cost', model: 'test:model', systemPrompt: 'test' })
  agent = await Agent.create({ agentTypeId: typeId })
})

afterEach(async () => {
  await db.delete(chatSendReceipts).where(eq(chatSendReceipts.agentId, agent.id))
  await db.delete(messages).where(eq(messages.agentId, agent.id))
  await db.delete(executionAdmissionReservations).where(eq(executionAdmissionReservations.agentId, agent.id))
  await db.delete(executions).where(eq(executions.agentId, agent.id))
  await db.delete(agents).where(eq(agents.agentTypeId, typeId))
  await db.delete(agentTypes).where(eq(agentTypes.id, typeId))
})

/** The statements that look for a few rows an edit has not replaced, as Core sends them for one delivered turn. */
async function lookups(): Promise<Record<string, SentQuery[]>> {
  const sender = { userId: crypto.randomUUID(), name: 'Alice' }
  const clientId = crypto.randomUUID()
  const execution = await agent.queueExecution({
    message: 'question',
    attachmentActorUserId: sender.userId,
    metadata: { source: 'user_chat', sender, deliveryMode: 'steer', clientId },
  })
  await execution.start()
  const owner = { generation: crypto.randomUUID(), executionId: execution.id }
  const [claimed] = await agent.claimInitialPendingMessagesForSessionDelivery(owner)
  await agent.confirmSessionDelivery(claimed!.metadata!.sessionDelivery!.id, owner, 'entry', {
    executionId: execution.id,
    streamGroupId: sessionDeliveryStreamGroup(execution.id, 'entry'),
  })
  await agent.recordMessage({
    role: 'assistant',
    content: 'answer',
    metadata: { executionId: execution.id, streamGroupId: sessionDeliveryStreamGroup(execution.id, 'entry') },
  })
  // A run started without a message looks for the human message it answers.
  await db.update(executions).set({ message: null }).where(eq(executions.id, execution.id))

  const sent = (run: () => Promise<unknown>) => sentQueries(/'replacedAt'\) IS/, run)
  const at = { id: crypto.randomUUID(), agentId: agent.id, createdAt: new Date(Date.now() + 60_000) }
  const found = {
    'delivery suggestion': await sent(() => buildComposerDeliveryState(agent.id, 'a draft for the agent')),
    'latest human message': await sent(() => replySuggestionRuntimeDeps.loadLatestHuman(agent.id)),
    'latest chat message': await sent(() => replySuggestionRuntimeDeps.loadLatestUserChat(agent.id)),
    'recent replies': await sent(() => replySuggestionRuntimeDeps.loadRecentAssistant(agent.id)),
    'routing context': await sent(() => loadRoutingContext(at)),
    'inherited routing': await sent(() => findInheritedRouting(at)),
    'human messages': await sent(() => agent.listMessages({ role: 'human', limit: 20 })),
  }
  await execution.complete()
  const reply = await sent(() => replyFor({ id: clientId, agentId: agent.id }))
  const edit = await sent(() =>
    editLatestMessage(agent, claimed!.id, { userId: sender.userId, senderName: sender.name, content: 'edited' })
  )
  return { ...found, 'Stream Ring reply': reply, edit }
}

/** The same statement with the condition that idx_messages_agent_visible is built on. */
const former = ({ query, params }: SentQuery): SentQuery => ({
  query: query.replace(/\((\S+) \? 'replacedAt'\) IS NOT TRUE/g, `($1->>'replacedAt') IS NULL`),
  params,
})

// Whatever the statistics know: Postgres takes `metadata->>'replacedAt' IS NULL` to be rare, and read a
// whole history through idx_messages_agent_visible to find a few rows.
for (const statistics of ['missing', 'stale', 'fresh'] as const)
  test(`lookups of a few messages do not read a long history (${statistics} statistics)`, async () => {
    const sent = await lookups()
    await withShadowTables([messages], async (session) => {
      const addHistory = (agentId: string, rows: number) =>
        session.execute(sql`INSERT INTO pg_temp.messages (agent_id, role, content, created_at, metadata)
          SELECT ${agentId}::uuid, CASE WHEN human THEN 'human' ELSE 'assistant' END::message_role,
            repeat(md5(n::text), 10), '2026-01-01'::timestamp + n * interval '1 second',
            CASE WHEN human
              THEN jsonb_build_object('source', CASE WHEN n % 360 = 0 THEN 'user_chat' ELSE 'inbox' END,
                'consumedAt', '2026-01-01'::timestamptz + n * interval '1 second')
              ELSE jsonb_build_object('executionId', md5((n / 300)::text), 'streamGroupId', md5((n / 300)::text)) END
          FROM (SELECT n, n % ${HUMAN_EVERY}::int = 0 AND n <= ${rows}::int - ${LONG_TURN}::int AS human
            FROM generate_series(1, ${rows}::int) n) history`)
      await addHistory(crypto.randomUUID(), 3000)
      if (statistics === 'stale') await session.execute(sql`ANALYZE pg_temp.messages`)
      await addHistory(agent.id, HISTORY)
      // The delivered turn, as it was before the edit replaced it.
      const turn = await db.select().from(messages).where(eq(messages.agentId, agent.id))
      const original = turn.filter((row) => !(row.metadata as { editOf?: unknown }).editOf)
      expect(original.length).toBeGreaterThanOrEqual(2)
      for (const { id } of original)
        await session.execute(sql`INSERT INTO pg_temp.messages (id, agent_id, role, content, metadata, created_at, enqueue_order)
          SELECT id, agent_id, role, content, metadata - 'replacedAt' - 'replacedByMessageId', created_at, enqueue_order
          FROM public.messages WHERE id = ${id}`)

      // With the turn's own human message, and as after a very long turn that nobody wrote in.
      for (const latest of ['recent', 'old']) {
        if (latest === 'old')
          await session.execute(
            sql`DELETE FROM pg_temp.messages WHERE role = 'human' AND id IN (${sql.join(
              original.map((row) => sql`${row.id}::uuid`),
              sql`, `
            )})`
          )
        if (statistics === 'fresh') await session.execute(sql`ANALYZE pg_temp.messages`)
        for (const [name, queries] of Object.entries(sent)) {
          expect(queries.length).toBeGreaterThan(0)
          const read = async (query: SentQuery) => mostRowsRead(await explainSent(session, query), 'messages')
          for (const query of queries) {
            const rows = await read(query)
            if (rows > HUMAN_ROWS + 10)
              throw new Error(`${name}, ${latest} human message: read ${rows} rows for ${query.query}`)
          }
          // Negative control: with the former condition these read the long turn or the whole history.
          if (latest === 'old' && !['recent replies', 'routing context', 'Stream Ring reply'].includes(name)) {
            const before = await Promise.all(queries.map(former).map(read))
            expect({ name, before: Math.max(...before) >= LONG_TURN }).toEqual({ name, before: true })
          }
        }
      }
    })
  })

test('both conditions keep the same messages, whatever shape their metadata has', async () => {
  const replaced = { replacedAt: '2026-01-01T00:00:00.000Z', replacedByMessageId: crypto.randomUUID() }
  await db.execute(sql`INSERT INTO messages (agent_id, role, content, metadata) VALUES
    (${agent.id}, 'human', 'none', NULL),
    (${agent.id}, 'human', 'json null', 'null'::jsonb),
    (${agent.id}, 'human', 'object', '{"source":"user_chat"}'::jsonb),
    (${agent.id}, 'human', 'legacy string', to_jsonb('{"source":"user_chat"}'::text)),
    (${agent.id}, 'human', 'replaced', ${JSON.stringify(replaced)}::jsonb)`)
  for (const condition of [notReplacedMessageSql, fewNotReplacedMessagesSql()]) {
    const rows = await db
      .select({ content: messages.content })
      .from(messages)
      .where(sql`${eq(messages.agentId, agent.id)} AND ${condition}`)
    expect(rows.map((row) => row.content).sort()).toEqual(['json null', 'legacy string', 'none', 'object'])
  }
})
