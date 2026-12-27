/**
 * The saved tool calls of running executions, and those that are far past their limit.
 *
 * Core ends an overdue call by itself (tools/tool-deadline.ts), so none should ever show up here. This
 * is the safety net for when that did not work: it reads only saved rows, so it also sees a run that was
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

/** A tool call that holds up its run. */
export interface StuckToolCall {
  executionId: string
  agentId: string
  squadId: string | null
  toolCallId: string
  toolName: string
  /** When the message that made the call was saved. */
  since: Date
  /** The call is within its limit, but no box answers for its command. */
  noAnswer?: true
}

/** The newest saved assistant message of a running execution. */
export interface SavedStep extends Record<string, unknown> {
  executionId: string
  agentId: string
  squadId: string | null
  status: 'running' | 'stopping'
  since: Date
  content: ContentBlock[] | null
}

const toolCallsOf = (content: ContentBlock[] | null) =>
  (content ?? []).flatMap((block) => (block.type === 'tool_use' ? [block.toolCall] : []))

/** How long the call may take, from its start until Core has surely ended it. Undefined without a known limit. */
function allowedCallMs(call: { toolName: string; args: string }): number | undefined {
  let params: unknown
  try {
    params = JSON.parse(call.args)
  } catch {
    params = undefined
  }
  const limitMs = toolTimeLimitMs(call.toolName, params)
  return limitMs === undefined ? undefined : limitMs + TOOL_DEADLINE_MARGIN_MS
}

/** The calls without a saved result, each with the time after its start at which it counts as overdue. */
export function unansweredCalls(content: ContentBlock[] | null) {
  return toolCallsOf(content)
    .filter((call) => call.result === '')
    .map((call) => {
      const allowedMs = allowedCallMs(call)
      return { ...call, overdueAfterMs: allowedMs === undefined ? undefined : allowedMs + OVERDUE_TOOL_CALL_GRACE_MS }
    })
}

/**
 * The first unanswered call of a message made `ageMs` ago, if all its calls together should long have
 * ended. Calls of one message may run one after another, so their limits add up; a call without a
 * known limit (a question to a person, a dispatch) may legitimately still run or have run for long.
 */
export function overdueCall(content: ContentBlock[] | null, ageMs: number) {
  const calls = toolCallsOf(content)
  const unanswered = calls.find((call) => call.result === '')
  if (!unanswered) return undefined
  let allowedMs = OVERDUE_TOOL_CALL_GRACE_MS
  for (const call of calls) {
    const callMs = allowedCallMs(call)
    if (callMs === undefined) return undefined
    allowedMs += callMs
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
      execution.status, latest.created_at AS since, latest.content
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

export async function readSavedSteps(now: Date, limit = new SnapshotTimeLimit()): Promise<SavedStep[]> {
  const rows = await limit.read<SavedStep>(overdueCandidatesQuery(now))
  return rows.map((row) => ({ ...row, since: new Date(row.since) }))
}

export function findOverdueToolCalls(steps: readonly SavedStep[], now: Date): StuckToolCall[] {
  const overdue = steps.flatMap(({ executionId, agentId, squadId, since, content }) => {
    const call = overdueCall(content, now.getTime() - since.getTime())
    if (!call) return []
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
