/**
 * The raw actions behind Squad People: every record that already names the acting user and belongs
 * to one squad, merged into one list. Each source is bounded by the squad and the window and reads a
 * by-user index (see query-scan-cost.test.ts); nothing here reads another squad's rows.
 *
 * Left out by design, because a squad reader may not see them: private Assistant conversations (the
 * owner's agents and the consultants an Assistant conversation owns), farm chat (not in any squad),
 * inbox message content, and anything from another squad.
 */
import { sql, type SQL } from 'drizzle-orm'
import type { SquadPersonActionKind } from '@ficus/shared'
import { db } from '../../db'

export interface PersonActionRow {
  userId: string
  kind: SquadPersonActionKind
  at: Date
  workStreamId: string | null
  agentId: string | null
  /** The source row (message, question, wait, ...), for stable timeline ids. */
  refId: string
  /** Content-free qualifier: a recovery or GitHub decision's action. */
  detail: string | null
}

export interface PersonActionQuery {
  squadId: string
  since: Date
  /** Only this person's actions. */
  userId?: string
  /** Newest rows kept. */
  limit: number
}

/**
 * The squad's shared agents: never a private agent (an owner's system-manager or Assistant worker)
 * or a consultant an Assistant conversation owns, whose chats belong to that conversation's owner.
 */
export function squadSharedAgentsSql(squadId: string): SQL {
  return sql`
    SELECT a.id, a.agent_type_id FROM agents a
    WHERE a.squad_id=${squadId}::uuid AND a.owner_user_id IS NULL
      AND COALESCE(a.context->>'origin','')<>'assistant'
      AND NOT EXISTS (SELECT 1 FROM assistant_conversation_agents aca WHERE aca.agent_id=a.id)`
}

/** A uuid literal, or no condition. */
const byUser = (column: SQL, userId: string | undefined) => (userId ? sql`AND ${column}=${userId}::uuid` : sql``)

/**
 * Human chat messages the person typed in a shared squad chat (`source: 'user_chat'` with the
 * server-stamped sender), delivered and not replaced by an edit (see notReplacedMessageSql). One probe
 * of idx_messages_agent_chat_sender per shared agent, bounded by the window.
 *
 * `OFFSET 0` keeps the other conditions, and the join, out of that probe. Postgres has no statistics
 * for a jsonb key and takes `replacedAt IS NULL` to be rare, so beside the probe that condition made
 * idx_messages_agent_visible look cheapest and every message of the window was read. Postgres may
 * still take idx_messages_agent_id_role_created_at, which adds only the agent's deliveries.
 */
export function personChatMessagesSql(input: { squadId: string; since: Date; userId?: string }): SQL {
  const since = input.since.toISOString()
  return sql`
    SELECT (m.metadata->'sender'->>'userId')::uuid user_id, m.created_at AT TIME ZONE 'UTC' at, m.agent_id, m.id ref_id,
      m.content, sa.agent_type_id
    FROM shared_agents sa
    CROSS JOIN LATERAL (
      SELECT * FROM messages
      WHERE agent_id=sa.id AND role='human' AND (metadata->'sender'->>'userId') IS NOT NULL
        AND created_at>=${since}::timestamptz AT TIME ZONE 'UTC'
      OFFSET 0
    ) m
    WHERE m.metadata->>'source'='user_chat'
      -- Only delivered messages an edit has not replaced: a replaced original is hidden from every
      -- reader, and its edit is a new row, so counting both would count one message twice.
      AND m.pending=false AND (m.metadata->>'replacedAt') IS NULL
      AND (m.metadata->'sender'->>'userId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      ${input.userId ? sql`AND (m.metadata->'sender'->>'userId')=${input.userId}` : sql``}`
}

/**
 * The squad's questions decided in the window, from idx_agent_questions_squad_decided. `OFFSET 0`
 * keeps a join on the asking agent out of it: with missing or old statistics Postgres otherwise also
 * reads every question those agents ever asked.
 */
export function decidedQuestionsSql(input: { squadId: string; since: Date }): SQL {
  return sql`
    SELECT * FROM agent_questions
    WHERE squad_id=${input.squadId}::uuid
      AND (answered_by_user_id IS NOT NULL OR dismissed_by_user_id IS NOT NULL)
      AND COALESCE(answered_at, dismissed_at AT TIME ZONE 'UTC')>=${input.since.toISOString()}::timestamptz AT TIME ZONE 'UTC'
    OFFSET 0`
}

/** Every action of the window, newest first. */
export function personActionsSql(query: PersonActionQuery): SQL {
  const since = query.since.toISOString()
  const { squadId, userId } = query
  return sql`
    WITH shared_agents AS MATERIALIZED (${squadSharedAgentsSql(squadId)}),
    actions AS (
      SELECT c.user_id, 'chat'::text kind, c.at, NULL::uuid work_stream_id, c.agent_id, c.ref_id, NULL::text detail
      FROM (${personChatMessagesSql({ squadId, since: query.since, userId })}) c
      UNION ALL
      SELECT COALESCE(q.answered_by_user_id, q.dismissed_by_user_id),
        CASE WHEN q.answered_by_user_id IS NOT NULL THEN 'question_answered' ELSE 'question_dismissed' END,
        COALESCE(q.answered_at AT TIME ZONE 'UTC', q.dismissed_at), q.flow_work_stream_id, q.agent_id, q.id, NULL
      FROM (${decidedQuestionsSql({ squadId, since: query.since })}) q
      JOIN shared_agents sa ON sa.id=q.agent_id
      ${userId ? sql`WHERE COALESCE(q.answered_by_user_id, q.dismissed_by_user_id)=${userId}::uuid` : sql``}
      UNION ALL
      -- A merge review stamps its wait too; that approval is counted once, from the review below.
      SELECT w.resolved_by_user_id, 'input_provided', w.closed_at, w.work_stream_id, NULL, w.id, NULL
      FROM work_stream_waits w
      JOIN work_streams ws ON ws.id=w.work_stream_id
      WHERE w.resolved_by_user_id IS NOT NULL AND w.closed_at>=${since}::timestamptz
        AND ws.squad_id=${squadId}::uuid AND w.type<>'review'
        ${byUser(sql`w.resolved_by_user_id`, userId)}
      UNION ALL
      SELECT r.approved_by_user_id, 'review_approved', r.approved_at, r.work_stream_id, NULL, r.wait_id, NULL
      FROM work_stream_review_changes r
      JOIN work_streams ws ON ws.id=r.work_stream_id
      WHERE r.approved_by_user_id IS NOT NULL AND r.approved_at>=${since}::timestamptz
        AND ws.squad_id=${squadId}::uuid
        ${byUser(sql`r.approved_by_user_id`, userId)}
      UNION ALL
      SELECT ws.requesting_user_id, 'work_started', ws.created_at AT TIME ZONE 'UTC', ws.id, NULL, ws.id, NULL
      FROM work_streams ws
      WHERE ws.squad_id=${squadId}::uuid AND ws.requesting_user_id IS NOT NULL
        AND ws.created_at>=${since}::timestamptz AT TIME ZONE 'UTC'
        ${byUser(sql`ws.requesting_user_id`, userId)}
      UNION ALL
      SELECT d.user_id, 'recovery_decision', d.created_at, e.work_stream_id, e.agent_id, d.id, d.action
      FROM recovery_decisions d
      JOIN recovery_episodes e ON e.id=d.recovery_id
      JOIN shared_agents sa ON sa.id=e.agent_id
      WHERE d.user_id IS NOT NULL AND d.created_at>=${since}::timestamptz
        ${byUser(sql`d.user_id`, userId)}
      UNION ALL
      SELECT g.user_id, 'github_feedback_decision', g.created_at, NULL, NULL, g.revision_id, g.action
      FROM github_feedback_decisions g
      WHERE g.squad_id=${squadId}::uuid AND g.created_at>=${since}::timestamptz
        ${byUser(sql`g.user_id`, userId)}
    )
    SELECT actions.* FROM actions
    -- A disabled account is gone from the team: its cards and summaries go with it.
    JOIN users u ON u.id=actions.user_id AND u.disabled_at IS NULL
    ORDER BY actions.at DESC, actions.ref_id DESC
    LIMIT ${query.limit}`
}

type Raw = {
  user_id: string
  kind: SquadPersonActionKind
  at: Date | string
  work_stream_id: string | null
  agent_id: string | null
  ref_id: string
  detail: string | null
}

export async function loadPersonActions(query: PersonActionQuery): Promise<PersonActionRow[]> {
  const rows = (await db.execute(personActionsSql(query))) as unknown as Raw[]
  return rows.map((row) => ({
    userId: row.user_id,
    kind: row.kind,
    at: new Date(row.at),
    workStreamId: row.work_stream_id,
    agentId: row.agent_id,
    refId: row.ref_id,
    detail: row.detail,
  }))
}
