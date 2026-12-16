import { and, eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { agents, executions, messages } from '../../db/schema'
import { getSecretStore } from '../secrets'
import { extractSignals } from './heuristics'
import { persistAnalysis } from './repository'
import type { TaintedInboxMessage, TaintedToolCall } from './types'

/** Upper bound of the PostgreSQL `integer` columns the analysis counters are stored in. */
const MAX_STORED_COUNT = 2_147_483_647

/**
 * Fit a counter into an `integer` column. An out-of-range value made the whole
 * analysis insert fail with SQLSTATE 22003, and because the failure repeats
 * deterministically the execution was re-analysed on every sweep.
 */
export function storedCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(MAX_STORED_COUNT, Math.round(value))
}

/**
 * Tokens this execution consumed. `usage.stats` is the session's running total
 * (see `SessionUsage`), which passes 2^31 on long-lived sessions; `usage.delta`
 * is this execution's own share. Rows written before deltas existed fall back
 * to the snapshot, as before.
 */
export function executionTokenCount(usage: unknown): number {
  const value = usage as {
    stats?: { tokens?: { total?: unknown } }
    delta?: { tokens?: { total?: unknown } }
  } | null
  const delta = value?.delta?.tokens?.total
  return storedCount(typeof delta === 'number' ? delta : value?.stats?.tokens?.total)
}

async function getKnownSecrets(): Promise<string[]> {
  const store = getSecretStore()
  return (await store.list())
    .filter((m) => m.isSet)
    .map((m) => store.get(m.key))
    .filter((v): v is string => typeof v === 'string' && v.length >= 4)
}
export async function analyzeExecution(
  executionId: string,
  deps: { getKnownSecrets?: () => Promise<string[]> } = {}
): Promise<'analyzed' | 'skipped' | 'already-analyzed'> {
  const row = (
    await db
      .select({ execution: executions, squadId: agents.squadId })
      .from(executions)
      .innerJoin(agents, eq(executions.agentId, agents.id))
      .where(eq(executions.id, executionId))
      .limit(1)
  )[0]
  if (!row) return 'skipped'
  const execution = row.execution
  if (execution.status !== 'completed') return 'skipped'
  const assistant = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.agentId, execution.agentId),
        eq(messages.role, 'assistant'),
        eq(sql`${messages.metadata}->>'executionId'`, execution.id)
      )
    )
  const inbox = execution.endedAt
    ? await db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.agentId, execution.agentId),
            sql`${messages.metadata}->>'source' = 'inbox'`,
            sql`(${messages.metadata}->>'consumedAt')::timestamptz >= ${execution.startedAt.toISOString()}::timestamptz`,
            sql`(${messages.metadata}->>'consumedAt')::timestamptz <= ${execution.endedAt.toISOString()}::timestamptz`
          )
        )
    : []
  const tools: TaintedToolCall[] = []
  for (const message of assistant) {
    const metadata = message.metadata as { content?: unknown[] } | null
    for (const item of Array.isArray(metadata?.content) ? metadata.content : []) {
      const value = item as { type?: string; toolCall?: Record<string, unknown> }
      const call = value.type === 'tool_use' ? value.toolCall : undefined
      if (!call || typeof call.toolName !== 'string') continue
      tools.push({
        messageId: message.id,
        toolName: call.toolName,
        args: typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {}),
        result: typeof call.result === 'string' ? call.result : '',
        isError: call.isError === true,
        observedAt: message.createdAt,
      })
    }
  }
  const inboxMessages: TaintedInboxMessage[] = inbox.map((m) => ({
    messageId: m.id,
    content: m.content,
    consumedAt: new Date(String((m.metadata as { consumedAt: string }).consumedAt)),
  }))
  const signals = extractSignals({
    tools,
    inbox: inboxMessages,
    knownSecrets: await (deps.getKnownSecrets ?? getKnownSecrets)(),
  })
  return persistAnalysis({
    executionId: execution.id,
    squadId: row.squadId,
    agentId: execution.agentId,
    signals,
    toolCallCount: tools.length,
    failedToolCallCount: tools.filter((t) => t.isError).length,
    durationMs: execution.endedAt ? storedCount(execution.endedAt.getTime() - execution.startedAt.getTime()) : 0,
    tokenCount: executionTokenCount(execution.usage),
  })
}
