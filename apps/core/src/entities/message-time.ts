import { and, eq, sql } from 'drizzle-orm'
import { messages } from '../db/schema'

/** SQL mirror of @ficus/shared messageSortAt, normalized to JavaScript Date precision. */
export const messageSortAtSql = sql<Date>`
  date_trunc(
    'milliseconds',
    CASE
      WHEN ${messages.role} = 'human'
        AND (${messages.metadata}->>'consumedAt') IS NOT NULL
      THEN (${messages.metadata}->>'consumedAt')::timestamptz
      ELSE ${messages.createdAt} AT TIME ZONE 'UTC'
    END
  ) AT TIME ZONE 'UTC'
`.mapWith(messages.createdAt)

/**
 * Rows an edit of the latest message has not replaced. Replaced rows (the original message and its
 * reply) stay stored but are hidden from every reader of the conversation, so filter with this
 * wherever messages are read as chat history. Matches the partial index idx_messages_agent_visible.
 */
export const notReplacedMessageSql = sql`(${messages.metadata}->>'replacedAt') IS NULL`

/** Delivered transcript/activity rows; pending rows render only in queue UI, replaced rows nowhere. */
export const visibleMessageSql = and(eq(messages.pending, false), notReplacedMessageSql)!
