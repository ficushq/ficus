import { and, desc, eq, gt, ilike, inArray, isNull, lt, or, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import type {
  MessageSearchMatch,
  MessageSearchQuery,
  MessageSearchResponse,
  MessageSearchResult,
  MessageSearchScope,
  MessageSearchSnippet,
  SquadMessageSearchResponse,
} from '@ficus/shared'
import { agents, db, messages, type DbTx } from '../../db'
import { getPostgresError } from '../../db/errors'
import { currentQueryCancellationScope } from '../../db/query-cancellation'
import { buildAgentListConditions } from '../../entities/agent-queries'
import { notReplacedMessageSql } from '../../entities/message-time'
import { decodeMessageCursor, encodeMessageCursor } from './message-cursor'
import { buildMessageSnippet, containsQuery } from './message-snippet'
import { createLogger } from '../../lib/infra/logger'

const log = createLogger('message-search')

/**
 * Search the full message history of one conversation, or of a squad's live and dormant agents.
 * This is the only message-search implementation: the chat view's history search, `ficus agent
 * search`, `ficus squad search-messages` and the `search` filter of message listing (`ficus agent
 * messages --search`) all use its matching rule.
 *
 * A match is a case-insensitive, literal substring: `%`, `_` and `\` in the query match
 * themselves. The scope decides where it looks:
 * - `text` (the default) is the visible message text, `messages.content`: what a person
 *   wrote and the visible text of the agent's reply. The chat view uses it because it
 *   collapses tool calls, so a hit there would jump to a message whose visible text does
 *   not contain the query.
 * - `tools` is every tool call's name, arguments and result, stored as `tool_use` blocks in
 *   `metadata.content`. Thinking is never searched.
 * - `all` is both.
 *
 * Tool matching is not indexed. It is a jsonpath filter over the agents' rows, found
 * through the (agent_id, created_at) index in short slices of time; "Conversation history search" in
 * docs/wiki/agents-and-executions.md has the measurements behind that choice.
 *
 * Routes run searches through services/agent/message-search-limit.ts, which bounds how many run at once.
 */

/** Cursor scope marker so a search cursor is never valid for message listing, and vice versa. */
const CURSOR_ROLE = 'message-search'

/** Escape LIKE wildcards so `%`, `_` and `\` match themselves (Postgres' default escape is `\`). */
export const escapeLike = (value: string) => value.replace(/[\\%_]/g, '\\$&')

/**
 * Tool arguments are stored as JSON text, so a quote, backslash or newline in an argument is
 * escaped there. Arguments also match the query in that escaped form, so `-m "fix"` finds
 * `{"command":"git commit -m \\"fix\\""}`. Null when escaping changes nothing.
 */
export function jsonEscapedQuery(query: string): string | null {
  const escaped = JSON.stringify(query).slice(1, -1)
  return escaped === query ? null : escaped
}

/**
 * A jsonpath that is true when any tool call's name, arguments or result contains the query.
 * `like_regex ... flag "q"` takes the pattern literally and `"i"` ignores case. Each pattern
 * becomes a jsonpath string literal through JSON string escaping, whose escapes jsonpath
 * accepts, and the whole path is sent as a bound parameter.
 */
export function toolCallJsonPath(query: string): string {
  const contains = (field: string, pattern: string) => `@.${field} like_regex ${JSON.stringify(pattern)} flag "iq"`
  const escaped = jsonEscapedQuery(query)
  const checks = [
    contains('toolName', query),
    contains('args', query),
    ...(escaped ? [contains('args', escaped)] : []),
    contains('result', query),
  ]
  return `$.content[*] ? (@.type == "tool_use").toolCall ? (${checks.join(' || ')})`
}

/**
 * Log how long a search took, without the query text. Tool search is not indexed, so these
 * lines are what tells us when long histories make it slow enough to need the trigram index.
 */
export function logMessageSearch(entry: {
  target: string
  via: 'search' | 'list'
  scope: MessageSearchScope
  durationMs: number
  results: number
  searchedBackTo?: string
}): void {
  log.info(
    `Searched ${entry.target} via ${entry.via} (in=${entry.scope}): ${entry.results} result(s) in ${Math.round(entry.durationMs)} ms${entry.searchedBackTo ? `, stopped at its time budget back to ${entry.searchedBackTo}` : ''}`
  )
}

/** The SQL condition for "this message matches the query in this scope". */
export function messageSearchCondition(query: string, scope: MessageSearchScope = 'text'): SQL {
  const text = ilike(messages.content, `%${escapeLike(query)}%`)
  if (scope === 'text') return text
  const tools = sql`${messages.metadata} @? ${toolCallJsonPath(query)}::jsonpath`
  return scope === 'tools' ? tools : or(text, tools)!
}

interface ToolCallLike {
  toolCallId?: unknown
  toolName?: unknown
  args?: unknown
  result?: unknown
}

const TOOL_FIELDS = [
  ['tool_name', 'toolName'],
  ['tool_args', 'args'],
  ['tool_result', 'result'],
] as const

/** Find where a matching row matched, preferring visible text, then tool calls in order. */
export function locateMessageMatch(
  row: { content: string; metadata: unknown },
  query: string,
  scope: MessageSearchScope
): { match: MessageSearchMatch; snippet: MessageSearchSnippet } {
  if (scope !== 'tools' && containsQuery(row.content, query))
    return { match: { field: 'text' }, snippet: buildMessageSnippet(row.content, query) }
  if (scope !== 'text') {
    const metadata = (row.metadata ?? {}) as { content?: unknown }
    const blocks = Array.isArray(metadata.content) ? metadata.content : []
    for (const block of blocks as Array<{ type?: unknown; id?: unknown; toolCall?: ToolCallLike } | null>) {
      if (block?.type !== 'tool_use' || !block.toolCall || typeof block.toolCall !== 'object') continue
      const call = block.toolCall
      const toolName = typeof call.toolName === 'string' ? call.toolName : ''
      const toolCallId =
        typeof call.toolCallId === 'string' ? call.toolCallId : typeof block.id === 'string' ? block.id : ''
      for (const [field, key] of TOOL_FIELDS) {
        const value = call[key]
        if (typeof value !== 'string') continue
        const escaped = key === 'args' ? jsonEscapedQuery(query) : null
        const pattern = containsQuery(value, query) ? query : escaped && containsQuery(value, escaped) ? escaped : null
        if (pattern) return { match: { field, toolName, toolCallId }, snippet: buildMessageSnippet(value, pattern) }
      }
    }
  }
  // Postgres and JavaScript case folding can differ for a few characters; show the text then.
  return { match: { field: 'text' }, snippet: buildMessageSnippet(row.content, query) }
}

/** Messages scanned per statement: about a tenth of a second for messages averaging 2 KB of tool text. */
const SLICE_ROWS = 5_000
/** Postgres cancels a search statement after this long, so one search never holds a connection longer. */
const STATEMENT_TIMEOUT_MS = 2_000
/** How far back the first listing goes when the whole history is too long to list in one statement. */
const FIRST_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000
/** A search that has run this long answers with what it found and a cursor to continue from. */
const SEARCH_BUDGET_MS = 5_000

/** Test seam and the defaults above. */
export interface MessageSearchBounds {
  sliceRows?: number
  statementTimeoutMs?: number
  budgetMs?: number
}

/** The database could not scan even the smallest part of the history within the statement timeout. */
export class MessageSearchTimeoutError extends Error {}

/** Which conversations to search. The caller must have authorized every one of them. */
interface SearchTarget {
  /** Binds cursors to this target. */
  key: string
  /** Condition on `messages.agent_id`. */
  agents: SQL
  label: string
}

/** Rows created from `from` (inclusive) up to `to` (exclusive); null is unbounded. */
interface Slice {
  from: string | null
  to: string | null
  /** About how many messages it holds; null until its timestamps have been listed. */
  rows: number | null
}

/** The cursor position before every message of an instant: where a search that ran out of time continues. */
const POSTGRES_BIGINT_MIN = -(1n << 63n)
/** A timestamp as an ISO string with every microsecond Postgres stores. */
const isoMicrosSql = (column: AnyColumn) => sql<string>`to_char(${column}, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
const timestampSql = (iso: string) => sql`${iso}::timestamp`

/**
 * Run one search statement in its own short transaction: with a server-side timeout (transaction-local, so it
 * is safe behind a transaction pooler) and without parallel workers, so a search uses one connection and at
 * most one database CPU. The connection goes back to the pool between statements.
 */
async function searchStatement<T>(timeoutMs: number, run: (tx: DbTx) => Promise<T>): Promise<T> {
  const scope = currentQueryCancellationScope()
  if (scope?.state === 'abandoned') throw scope.reason ?? new Error('the search was abandoned')
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('statement_timeout', ${String(timeoutMs)}, true), set_config('max_parallel_workers_per_gather', '0', true)`
    )
    return run(tx)
  })
}

/**
 * Statement timeout for message listing with a `search` filter. A list page and its count each match the whole
 * conversation in one statement and cannot stop with a cursor, so this is the time a sliced search gets in
 * total, not per statement: over ten times what a conversation of 25,000 messages took (about 0.3 s).
 */
const LIST_SEARCH_TIMEOUT_MS = SEARCH_BUDGET_MS

/** Run one statement of a message listing that has a `search` filter, bounded like a search statement. */
export async function listSearchStatement<T>(
  run: (tx: DbTx) => Promise<T>,
  timeoutMs = LIST_SEARCH_TIMEOUT_MS
): Promise<T> {
  try {
    return await searchStatement(timeoutMs, run)
  } catch (error) {
    if (isStatementTimeout(error)) throw new MessageSearchTimeoutError('message search timed out', { cause: error })
    throw error
  }
}

/** Whether Postgres cancelled the statement for its timeout, rather than because nobody waits for it any more. */
const isStatementTimeout = (error: unknown) =>
  getPostgresError(error)?.code === '57014' && currentQueryCancellationScope()?.state !== 'abandoned'

/**
 * Search the target's messages, newest first, in time slices of about SLICE_ROWS messages, until the page is
 * full, the history ends or the time budget is used up. A slice that hits the statement timeout (very large
 * tool output, or a busy database) is retried in smaller slices.
 */
async function searchMessages(target: SearchTarget, input: MessageSearchQuery, bounds: MessageSearchBounds) {
  const startedAt = performance.now()
  const startedAtDate = Date.now()
  const { sliceRows = SLICE_ROWS, statementTimeoutMs = STATEMENT_TIMEOUT_MS, budgetMs = SEARCH_BUDGET_MS } = bounds
  const query = input.q
  const scope = input.in ?? 'text'
  const cursorContext = {
    agentId: target.key,
    role: input.role ? `${CURSOR_ROLE}:${input.role}` : CURSOR_ROLE,
    search: query,
    before: input.before,
    after: input.after,
    scope,
  }
  // Rows an edit replaced are hidden from history, so search does not surface them either.
  const range: SQL[] = [target.agents, notReplacedMessageSql]
  if (input.before) range.push(lt(messages.createdAt, new Date(input.before)))
  if (input.after) range.push(gt(messages.createdAt, new Date(input.after)))
  const matching: SQL[] = [messageSearchCondition(query, scope)]
  if (input.role) matching.push(eq(messages.role, input.role))
  if (input.cursor) {
    const keyset = decodeMessageCursor(input.cursor, cursorContext)
    const at = timestampSql(keyset.createdAtMicros ?? keyset.createdAt.toISOString())
    if (keyset.enqueueOrder === POSTGRES_BIGINT_MIN) {
      // A search that ran out of time finished this whole instant. Leaving it out of the range, not just out
      // of the matches, is what makes every page move on.
      range.push(sql`${messages.createdAt} < ${at}`)
    } else {
      range.push(sql`${messages.createdAt} <= ${at}`)
      matching.push(sql`(${messages.createdAt} < ${at} OR ${messages.enqueueOrder} < ${keyset.enqueueOrder})`)
    }
  }
  const within = (slice: Slice) => [
    ...range,
    ...(slice.to ? [sql`${messages.createdAt} < ${timestampSql(slice.to)}`] : []),
    ...(slice.from ? [sql`${messages.createdAt} >= ${timestampSql(slice.from)}`] : []),
  ]

  /** Cut a slice into slices of about `rows` messages, newest first. Reads only the (agent_id, created_at) index. */
  const split = async (slice: Slice, rows: number): Promise<Slice[]> => {
    const ordered = db.$with('ordered').as(
      db
        .select({
          createdAt: messages.createdAt,
          position: sql<number>`row_number() OVER (ORDER BY ${messages.createdAt} DESC)`.as('position'),
        })
        .from(messages)
        .where(and(...within(slice)))
    )
    const cuts = await searchStatement(statementTimeoutMs, (tx) =>
      tx
        .with(ordered)
        .select({ at: isoMicrosSql(ordered.createdAt) })
        .from(ordered)
        .where(sql`${ordered.position} % ${rows} = 0`)
        .orderBy(ordered.position)
    )
    const slices: Slice[] = []
    let to = slice.to
    // Messages created at the same instant share a cut and stay in one slice.
    for (const at of new Set(cuts.map((cut) => cut.at))) {
      if (at === slice.from) break
      slices.push({ from: at, to, rows })
      to = at
    }
    slices.push({ from: slice.from, to, rows })
    return slices
  }

  /** The part of the history a timed-out slice covers, as smaller slices, or null when it cannot get smaller. */
  const shrink = async (slice: Slice): Promise<Slice[] | null> => {
    if (slice.rows !== null) {
      const rows = Math.ceil(slice.rows / 8)
      return rows < slice.rows ? split(slice, rows) : null
    }
    // Even listing the history's timestamps took too long: list its recent part first, halving that as needed.
    const end = slice.to ? Date.parse(slice.to) : startedAtDate
    const span = slice.from ? (end - Date.parse(slice.from)) / 2 : FIRST_WINDOW_MS
    if (span < 1_000) return null
    const middle = new Date(end - span).toISOString()
    return [
      { from: middle, to: slice.to, rows: null },
      { from: slice.from, to: middle, rows: null },
    ]
  }

  const wanted = input.limit + 1
  const scan = (slice: Slice, limit: number) =>
    searchStatement(statementTimeoutMs, (tx) =>
      tx
        .select({
          id: messages.id,
          agentId: messages.agentId,
          role: messages.role,
          content: messages.content,
          metadata: messages.metadata,
          createdAt: messages.createdAt,
          createdAtMicros: isoMicrosSql(messages.createdAt),
          enqueueOrder: messages.enqueueOrder,
        })
        .from(messages)
        .where(and(...within(slice), ...matching))
        .orderBy(desc(messages.createdAt), desc(messages.enqueueOrder))
        .limit(limit)
    )

  const rows: Awaited<ReturnType<typeof scan>> = []
  let searchedBackTo: string | undefined
  // The budget only ends a search that got somewhere, so every page moves the cursor.
  let scanned = false
  try {
    const pending: Slice[] = [{ from: null, to: null, rows: null }]
    while (pending.length > 0 && rows.length < wanted) {
      const slice = pending[0]!
      if (slice.to && scanned && performance.now() - startedAt >= budgetMs) {
        searchedBackTo = slice.to
        break
      }
      try {
        if (slice.rows === null) {
          pending.splice(0, 1, ...(await split(slice, sliceRows)))
          continue
        }
        rows.push(...(await scan(slice, wanted - rows.length)))
        pending.shift()
        scanned = true
      } catch (error) {
        if (!isStatementTimeout(error)) throw error
        const inTime = performance.now() - startedAt < budgetMs
        const smaller = inTime
          ? await shrink(slice).catch((failure: unknown) => {
              if (isStatementTimeout(failure)) return null
              throw failure
            })
          : null
        if (smaller) {
          pending.splice(0, 1, ...smaller)
        } else {
          if (!scanned || !slice.to) throw error
          // The slices already searched are worth answering with; the cursor retries this one.
          searchedBackTo = slice.to
          break
        }
      }
    }
  } catch (error) {
    if (isStatementTimeout(error)) throw new MessageSearchTimeoutError('message search timed out', { cause: error })
    throw error
  }

  const hasMore = rows.length > input.limit
  const page = hasMore ? rows.slice(0, input.limit) : rows
  const last = page.at(-1)
  let nextCursor: string | null = null
  if (hasMore && last?.enqueueOrder != null)
    nextCursor = encodeMessageCursor({ ...last, enqueueOrder: last.enqueueOrder }, cursorContext)
  else if (searchedBackTo)
    // Everything from this instant on has been searched: continue strictly before it.
    nextCursor = encodeMessageCursor(
      { createdAt: new Date(searchedBackTo), createdAtMicros: searchedBackTo, enqueueOrder: POSTGRES_BIGINT_MIN },
      cursorContext
    )

  const newerCounts = new Map<string, number>()
  if (page.length > 0) {
    // Same ordering as message listing (created_at, then enqueue order), so the count is exactly how many
    // listed messages precede this one, newest first. Outer columns are written qualified by hand: Drizzle
    // renders single-table columns unqualified, which would bind them to the inner alias.
    const counts = await searchStatement(statementTimeoutMs, (tx) =>
      tx
        .select({
          id: messages.id,
          newerCount: sql<number>`(
            SELECT count(*)::int FROM messages newer
            WHERE newer.agent_id = messages.agent_id
              AND newer.created_at >= messages.created_at
              AND (newer.created_at > messages.created_at OR newer.enqueue_order > messages.enqueue_order)
          )`,
        })
        .from(messages)
        .where(
          inArray(
            messages.id,
            page.map((row) => row.id)
          )
        )
    ).catch((error: unknown) => {
      if (isStatementTimeout(error)) throw new MessageSearchTimeoutError('message search timed out', { cause: error })
      throw error
    })
    for (const row of counts) newerCounts.set(row.id, Number(row.newerCount))
  }
  logMessageSearch({
    target: target.label,
    via: 'search',
    scope,
    durationMs: performance.now() - startedAt,
    results: page.length,
    ...(searchedBackTo ? { searchedBackTo } : {}),
  })

  return {
    page: page.map((row) => ({
      row,
      result: toSearchResult(row, query, scope, newerCounts.get(row.id) ?? 0),
    })),
    nextCursor,
    ...(searchedBackTo ? { searchedBackTo } : {}),
  }
}

function toSearchResult(
  row: { id: string; role: 'human' | 'assistant'; content: string; metadata: unknown; createdAt: Date },
  query: string,
  scope: MessageSearchScope,
  newerCount: number
): MessageSearchResult {
  const metadata = (row.metadata ?? {}) as Record<string, unknown>
  const sender = metadata.sender as { userId?: unknown; name?: unknown } | undefined
  const { match, snippet } = locateMessageMatch(row, query, scope)
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    role: row.role,
    sender:
      sender && typeof sender.userId === 'string' && typeof sender.name === 'string'
        ? { userId: sender.userId, name: sender.name }
        : null,
    source: typeof metadata.source === 'string' ? metadata.source : null,
    isSystem: metadata.isSystem === true,
    match,
    snippet,
    newerCount,
  }
}

/** Search one conversation. The caller must already have authorized reading this agent's messages. */
export async function searchAgentMessages(
  agentId: string,
  input: MessageSearchQuery,
  bounds: MessageSearchBounds = {}
): Promise<MessageSearchResponse> {
  const { page, ...rest } = await searchMessages(
    { key: agentId, agents: eq(messages.agentId, agentId), label: `agent ${agentId}` },
    input,
    bounds
  )
  return { results: page.map(({ result }) => result), ...rest }
}

/**
 * Search the conversations of a squad's live and dormant agents. The caller must already have authorized
 * `agents:read` in this squad, the rule for reading each of its agents' messages one at a time.
 *
 * An agent that also has an owner is a private one, so only that owner's searches include it. Personal
 * Assistant agents have no squad and are never included; subagents and terminated agents are not either.
 */
export async function searchSquadMessages(
  squadId: string,
  input: MessageSearchQuery,
  viewer: { userId: string | null },
  bounds: MessageSearchBounds = {}
): Promise<SquadMessageSearchResponse & { contents: Map<string, string> }> {
  const searchable = and(
    ...buildAgentListConditions({ squadId, addressable: true, topLevelOnly: true }),
    viewer.userId ? or(isNull(agents.ownerUserId), eq(agents.ownerUserId, viewer.userId)) : isNull(agents.ownerUserId)
  )
  const { page, ...rest } = await searchMessages(
    {
      key: `squad:${squadId}`,
      agents: inArray(messages.agentId, db.select({ id: agents.id }).from(agents).where(searchable)),
      label: `squad ${squadId}`,
    },
    input,
    bounds
  )
  const agentIds = [...new Set(page.map(({ row }) => row.agentId))]
  const names = agentIds.length
    ? await db
        .select({
          id: agents.id,
          name: sql<string | null>`${agents.metadata}->>'name'`,
          agentTypeId: agents.agentTypeId,
        })
        .from(agents)
        .where(inArray(agents.id, agentIds))
    : []
  const byId = new Map(names.map((agent) => [agent.id, agent]))
  return {
    // An agent deleted since the scan took its messages with it.
    results: page.flatMap(({ row, result }) => {
      const agent = byId.get(row.agentId)
      return agent ? [{ ...result, agent }] : []
    }),
    ...rest,
    contents: new Map(page.map(({ row }) => [row.id, row.content])),
  }
}
