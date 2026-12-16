import { record } from './bundle'
import { contains, readJson } from './http'

const ANTHROPIC_MESSAGES = 'https://api.anthropic.com/v1/messages'
// A ten-step scenario resends the system prompt, tools and every earlier reply (up to 16,000 output
// tokens each), so the caps leave room for that history; Anthropic's own request limit is far higher.
export const MAX_MODEL_REQUEST_BYTES = 4 * 1024 * 1024
export const MAX_MODEL_RESPONSE_BYTES = 1024 * 1024

export type Failure =
  | 'cancelled'
  | 'cleared'
  | 'expired'
  | 'shutdown'
  | 'deadline'
  | 'budget_exhausted'
  | 'provider_auth'
  | 'provider_error'
  | 'provider_protocol'
  | 'harness_error'

export class RunFailure extends Error {
  constructor(readonly reason: Failure) {
    super(reason)
  }
}

type ToolUse = { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
type AssistantContent = ToolUse | { type: 'text' | 'thinking' | 'redacted_thinking'; [key: string]: unknown }
export type Turn = { content: AssistantContent[]; calls: ToolUse[] }
export type Transport = (url: string, options: RequestInit) => Promise<Response>
export type WireRequest = (payload: Record<string, unknown>) => Promise<Turn>

function decodeTurn(raw: unknown): Turn {
  if (!record(raw) || typeof raw.stop_reason !== 'string' || !Array.isArray(raw.content) || raw.content.length > 128) {
    throw new RunFailure('provider_protocol')
  }
  const calls: ToolUse[] = []
  const content: AssistantContent[] = raw.content.map((item: unknown) => {
    if (record(item)) {
      const { type } = item
      if (
        type === 'tool_use' &&
        typeof item.id === 'string' &&
        /^toolu_[A-Za-z0-9_-]{1,96}$/.test(item.id) &&
        typeof item.name === 'string' &&
        record(item.input)
      ) {
        const call: ToolUse = { type, id: item.id, name: item.name, input: item.input }
        calls.push(call)
        return call
      }
      if (type === 'text' && typeof item.text === 'string') return { type, text: item.text }
      if (type === 'thinking' && typeof item.thinking === 'string' && typeof item.signature === 'string')
        return { type, thinking: item.thinking, signature: item.signature }
      if (type === 'redacted_thinking' && typeof item.data === 'string') return { type, data: item.data }
    }
    throw new RunFailure('provider_protocol')
  })
  if (
    calls.length > 32 ||
    new Set(calls.map(({ id }) => id)).size !== calls.length ||
    !['tool_use', 'end_turn', 'max_tokens'].includes(raw.stop_reason) ||
    // As in the CLI, a reply cut off at the output limit keeps whatever tool calls it made.
    (raw.stop_reason === 'tool_use' && calls.length === 0) ||
    (raw.stop_reason === 'end_turn' && calls.length > 0)
  ) {
    throw new RunFailure('provider_protocol')
  }
  return { content, calls }
}

/** The only credential consumer. No SDK discovery, redirects, retries, or network tool definitions. */
export async function requestTurn(input: {
  key: string
  payload: Record<string, unknown>
  signal: AbortSignal
  transport: Transport
  spend: () => void
}): Promise<Turn> {
  input.signal.throwIfAborted()
  const body = JSON.stringify(input.payload)
  if (Buffer.byteLength(body) > MAX_MODEL_REQUEST_BYTES || body.includes(input.key))
    throw new RunFailure('provider_protocol')
  input.spend()
  let response: Response
  try {
    response = await input.transport(ANTHROPIC_MESSAGES, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': input.key,
      },
      body,
      signal: input.signal,
      redirect: 'error',
      keepalive: false,
    })
  } catch {
    throw new RunFailure('provider_error')
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw new RunFailure(response.status === 401 || response.status === 403 ? 'provider_auth' : 'provider_error')
  }
  try {
    const data = await readJson(response, MAX_MODEL_RESPONSE_BYTES)
    if (contains(data, input.key)) throw new RunFailure('provider_protocol')
    return decodeTurn(data)
  } catch {
    throw new RunFailure('provider_protocol')
  }
}
