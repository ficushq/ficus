import { and, eq, sql, type SQLWrapper } from 'drizzle-orm'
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
 *
 * For reads of a whole history or its newest rows, whatever they are. Beside a condition that picks a
 * few rows of a history (the human ones, one turn's), use {@link fewNotReplacedMessagesSql}.
 */
export const notReplacedMessageSql = sql`(${messages.metadata}->>'replacedAt') IS NULL`

/**
 * The rows of {@link notReplacedMessageSql}, for a query that looks for a few rows of a history.
 *
 * Postgres has no statistics for `metadata->>'replacedAt'` and takes `IS NULL` to hold for 0.5% of
 * rows, though it holds for nearly all. idx_messages_agent_visible then looks cheapest, and the whole
 * history is read to find the few rows. `?` is estimated from the metadata column, so nearly every row
 * is expected to pass, and this form cannot use that index: the other conditions choose how rows are
 * found. Unlike a subquery with `OFFSET 0`, it lets `ORDER BY ... LIMIT` stop at the newest rows.
 */
export const fewNotReplacedMessagesSql = (metadata: SQLWrapper = messages.metadata) =>
  sql`(${metadata} ? 'replacedAt') IS NOT TRUE`

/** Delivered transcript/activity rows; pending rows render only in queue UI, replaced rows nowhere. */
export const visibleMessageSql = and(eq(messages.pending, false), notReplacedMessageSql)!
