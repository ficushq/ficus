import { z } from 'zod'

/** Longest query accepted by message search. */
export const MESSAGE_SEARCH_MAX_QUERY_LENGTH = 200
/** Largest page of results message search returns. */
export const MESSAGE_SEARCH_MAX_LIMIT = 50

/**
 * What message search looks at:
 * - `text`: the visible message text (what a person wrote, the agent's reply text). The default,
 *   and what the chat view uses, because it collapses tool calls.
 * - `tools`: tool calls (tool name and arguments) and tool results.
 * - `all`: both.
 */
export const MESSAGE_SEARCH_SCOPES = ['text', 'tools', 'all'] as const
export type MessageSearchScope = (typeof MESSAGE_SEARCH_SCOPES)[number]
export const messageSearchScopeSchema = z.enum(MESSAGE_SEARCH_SCOPES)

const timestampSchema = z
  .string()
  .max(100)
  .refine((value) => !Number.isNaN(new Date(value).valueOf()), 'Expected an ISO timestamp')

/** C0 control characters other than tab, line feed and carriage return, and DEL. */
// eslint-disable-next-line no-control-regex
const MESSAGE_SEARCH_CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

/**
 * Message search text: trimmed, 1 to 200 characters, and free of control characters
 * (Postgres text cannot hold NUL). Tab and line breaks are allowed. `GET /api/agents/:id/messages/search?q=`,
 * `GET /api/squads/:id/messages/search?q=` and `GET /api/agents/:id/messages?search=` validate with it.
 */
export const messageSearchTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(MESSAGE_SEARCH_MAX_QUERY_LENGTH)
  .refine((value) => !MESSAGE_SEARCH_CONTROL_CHARACTERS.test(value), 'The query cannot contain control characters')

/**
 * Query for `GET /api/agents/:id/messages/search` (one conversation) and
 * `GET /api/squads/:id/messages/search` (a squad's conversations): a case-insensitive,
 * literal substring search, newest first.
 */
export const messageSearchQuerySchema = z.object({
  q: messageSearchTextSchema,
  limit: z.coerce.number().int().min(1).max(MESSAGE_SEARCH_MAX_LIMIT).default(20),
  /** Opaque cursor from the previous page's `nextCursor`; bound to the agent or squad, query and filters. */
  cursor: z.string().max(1000).optional(),
  /** Where to look; defaults to the visible message text. */
  in: messageSearchScopeSchema.default('text'),
  /** Only messages with this role. */
  role: z.enum(['human', 'assistant']).optional(),
  /** Only messages created before this timestamp. */
  before: timestampSchema.optional(),
  /** Only messages created after this timestamp. */
  after: timestampSchema.optional(),
})
export type MessageSearchQuery = z.infer<typeof messageSearchQuerySchema>
export type MessageSearchQueryInput = z.input<typeof messageSearchQuerySchema>

/** A short excerpt of a matching message with the matched ranges. */
export interface MessageSearchSnippet {
  text: string
  /** True when text was cut at the start or end of the message. */
  truncatedStart: boolean
  truncatedEnd: boolean
  /** Half-open [start, end) character ranges in `text` that match the query. */
  highlights: Array<[number, number]>
}

/** Where the snippet's match is: the message text, or one tool call's name, arguments or result. */
export type MessageSearchMatch =
  { field: 'text' } | { field: 'tool_name' | 'tool_args' | 'tool_result'; toolName: string; toolCallId: string }

export interface MessageSearchResult {
  /** Message id: the value chat views carry in data-message-id. */
  id: string
  createdAt: string
  role: 'human' | 'assistant'
  /** The person who sent a chat message, when recorded. */
  sender: { userId: string; name: string } | null
  /** Where a non-chat human row came from (inbox, monitor), when recorded. */
  source: string | null
  isSystem: boolean
  /** Where the snippet comes from. Always `text` for a `text` search. */
  match: MessageSearchMatch
  snippet: MessageSearchSnippet
  /**
   * How many messages in this conversation are newer than this one, whatever the
   * search filters. A chat view uses it to load enough history to reach the
   * message; the CLI uses it to fetch the messages around a hit.
   */
  newerCount: number
}

export interface MessageSearchResponse {
  results: MessageSearchResult[]
  /** Pass as `cursor` for the next page; null when the whole history has been searched. */
  nextCursor: string | null
  /**
   * Set when the search used up its time before it filled the page or reached the start of the
   * history: only messages from this time on have been searched, so an empty page does not mean
   * there is no match. `nextCursor` continues from here.
   */
  searchedBackTo?: string
}

/** One match in a squad's history, with the agent whose conversation it is in. */
export interface SquadMessageSearchResult extends MessageSearchResult {
  agent: { id: string; name: string | null; agentTypeId: string }
}

export interface SquadMessageSearchResponse extends Omit<MessageSearchResponse, 'results'> {
  results: SquadMessageSearchResult[]
}

/** Error code of the 429 answered when too many message searches are already running. */
export const MESSAGE_SEARCH_BUSY_CODE = 'message_search_busy'
/** Error code of the 503 answered when the database did not finish a search in time and there is nothing to show for it. */
export const MESSAGE_SEARCH_TIMEOUT_CODE = 'message_search_timeout'
/** Error code of the 422 answered to an old CLI whose response format cannot say that a search is unfinished. */
export const MESSAGE_SEARCH_INCOMPLETE_CODE = 'message_search_incomplete'
