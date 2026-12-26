/**
 * Running executions whose tool call is far past its limit.
 *
 * Core ends such a call by itself (tools/tool-deadline.ts), so nothing should ever show up here. It is
 * the safety net for when that did not work: it reads only saved rows, so it also sees a run that was
 * already stuck when the worker restarted. The squad stall check reports what it finds; nothing is
 * stopped or run again, because the command's outcome is unknown.
 */
import { sql } from 'drizzle-orm'
import type { ContentBlock } from '@ficus/shared'
import { createLogger } from '../../lib/infra/logger'
import { TOOL_DEADLINE_MARGIN_MS, toolTimeLimitMs } from '../../tools/tool-deadline'
import { SnapshotTimeLimit } from './snapshot-time-limit'

const log = createLogger('overdue-tool-calls')

/** Time past the moment Core should have ended the call: covers a save that lags behind the run. */
export const OVERDUE_TOOL_CALL_GRACE_MS = 7 * 60_000

export interface OverdueToolCall {
  executionId: string
  agentId: string
  squadId: string | null
  toolCallId: string
  toolName: string
  /** When the message that made the call was saved. */
  since: Date
}

interface CandidateRow extends Record<string, unknown> {
  executionId: string
  agentId: string
  squadId: string | null
  since: Date | string
  content: ContentBlock[] | null
}

/**
 * The first unanswered call of a message made `ageMs` ago, if all its calls together should long have
 * ended. Calls of one message may run one after another, so their limits add up; a call without a
 * known limit (a question to a person, a dispatch) may legitimately still run or have run for long.
 */
export function overdueCall(content: ContentBlock[] | null, ageMs: number) {
  const calls = (content ?? []).flatMap((block) => (block.type === 'tool_use' ? [block.toolCall] : []))
  const unanswered = calls.find((call) => call.result === '')
  if (!unanswered) return undefined
  let allowedMs = OVERDUE_TOOL_CALL_GRACE_MS
  for (const call of calls) {
    let params: unknown
    try {
      params = JSON.parse(call.args)
    } catch {
      params = undefined
    }
    const limitMs = toolTimeLimitMs(call.toolName, params)
    if (limitMs === undefined) return undefined
    allowedMs += limitMs + TOOL_DEADLINE_MARGIN_MS
  }
  return ageMs > allowedMs ? unanswered : undefined
}

let reported = new Set<string>()

/**
 * One statement per sweep. It reads at most one message per long-running execution, whose number the
 * worker's concurrency limit bounds, through `idx_messages_agent_execution`.
 */
export function overdueCandidatesQuery(now: Date) {
  const cutoff = new Date(now.getTime() - OVERDUE_TOOL_CALL_GRACE_MS - TOOL_DEADLINE_MARGIN_MS).toISOString()
  return sql`
    SELECT execution.id AS "executionId", execution.agent_id AS "agentId", agent.squad_id AS "squadId",
      latest.created_at AS since, latest.content
    FROM executions AS execution
    -- OFFSET 0 keeps this a lookup by ID; as a join, Postgres may read every agent there is.
    CROSS JOIN LATERAL (SELECT squad_id FROM agents WHERE id = execution.agent_id OFFSET 0) AS agent
    JOIN LATERAL (
      SELECT message.created_at, message.metadata->'content' AS content
      FROM messages AS message
      WHERE message.agent_id = execution.agent_id AND message.role = 'assistant'
        AND message.metadata->>'executionId' = execution.id::text
        -- A resumed run starts over; calls from before its restart are already marked as cut off.
        AND message.created_at >= execution.run_started_at
      ORDER BY message.created_at DESC
      LIMIT 1
    ) AS latest ON true
    WHERE execution.status IN ('running', 'stopping')
      AND execution.run_started_at <= ${cutoff}::timestamptz
      AND latest.created_at <= ${cutoff}::timestamptz
  `
}

export async function findOverdueToolCalls(now: Date, limit = new SnapshotTimeLimit()): Promise<OverdueToolCall[]> {
  const rows = await limit.read<CandidateRow>(overdueCandidatesQuery(now))
  const overdue = rows.flatMap((row) => {
    const since = new Date(row.since)
    const call = overdueCall(row.content, now.getTime() - since.getTime())
    if (!call) return []
    const { executionId, agentId, squadId } = row
    return [{ executionId, agentId, squadId, toolCallId: call.toolCallId, toolName: call.toolName, since }]
  })
  // One line per call, also for agents without a squad, which no squad alert covers.
  for (const call of overdue) {
    if (reported.has(call.toolCallId)) continue
    log.error(
      `Tool call still has no result far past its limit ${JSON.stringify({
        tool: call.toolName,
        toolCallId: call.toolCallId,
        executionId: call.executionId,
        agentId: call.agentId,
        squadId: call.squadId,
        since: call.since.toISOString(),
      })}`
    )
  }
  reported = new Set(overdue.map((call) => call.toolCallId))
  return overdue
}
