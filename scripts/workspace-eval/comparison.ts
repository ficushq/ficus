import { canonical, record, TIERS, variants, type Bundle, type Tier } from './bundle'
import { contains, readJson } from './http'

const ANTHROPIC_MESSAGES = 'https://api.anthropic.com/v1/messages'
const MAX_MODEL_REQUEST_BYTES = 192 * 1024
const MAX_MODEL_RESPONSE_BYTES = 128 * 1024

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
export type Turn = { content: AssistantContent[]; calls: ToolUse[]; stop: string }
export type Transport = (url: string, options: RequestInit) => Promise<Response>
export type WireRequest = (payload: Record<string, unknown>) => Promise<Turn>

function decodeTurn(raw: unknown): Turn {
  if (!record(raw) || typeof raw.stop_reason !== 'string' || !Array.isArray(raw.content) || raw.content.length > 24) {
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
    calls.length > 8 ||
    new Set(calls.map(({ id }) => id)).size !== calls.length ||
    (raw.stop_reason === 'tool_use') !== calls.length > 0 ||
    !['tool_use', 'end_turn', 'max_tokens'].includes(raw.stop_reason)
  ) {
    throw new RunFailure('provider_protocol')
  }
  return { content, calls, stop: raw.stop_reason }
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

const counters = () => ({ pass: 0, missing_action: 0, unexpected_action: 0, turn_limit: 0 })
type Grade = keyof ReturnType<typeof counters>
export type Row = { case: string; tier: Tier; model: string; effort: string; must: boolean } & Record<
  (typeof variants)[number],
  ReturnType<typeof counters>
>

async function runCase(
  scenario: Bundle['cases'][number],
  variant: (typeof variants)[number],
  tier: Tier,
  maxTokens: number,
  turn: WireRequest
): Promise<Grade> {
  const { system, user, tools } = scenario.prompts[variant]
  const { model, effort } = TIERS[tier]
  const messages: { role: 'user' | 'assistant'; content: unknown }[] = [{ role: 'user', content: user }]
  let matched = 0
  for (let i = 0; i < scenario.maxTurns; i++) {
    const reply = await turn({
      model,
      system,
      tools,
      messages,
      max_tokens: maxTokens,
      thinking: { type: 'adaptive' },
      output_config: { effort },
    })
    if (reply.stop === 'max_tokens') return 'turn_limit'
    if (reply.calls.length === 0) return matched === scenario.expected.length ? 'pass' : 'missing_action'
    const results = []
    for (const call of reply.calls) {
      const fixture =
        tools.some(({ name }) => name === call.name) &&
        scenario.fixtures.find(({ tool, input }) => tool === call.name && canonical(input) === canonical(call.input))
      // Fixed synthetic reply data only. Unknown, wrong-order and unauthorized actions never execute.
      if (!fixture || fixture.id !== scenario.expected[matched]) return 'unexpected_action'
      matched++
      results.push({ type: 'tool_result', tool_use_id: call.id, content: fixture.reply })
    }
    messages.push({ role: 'assistant', content: reply.content }, { role: 'user', content: results })
  }
  return 'turn_limit'
}

export async function compare(bundle: Bundle, turn: WireRequest): Promise<Row[]> {
  const rows: Row[] = []
  for (const scenario of bundle.cases) {
    for (const tier of bundle.tiers) {
      const row = {
        case: scenario.id,
        tier,
        ...TIERS[tier],
        must: scenario.must,
        baseline: counters(),
        candidate: counters(),
      }
      for (const variant of variants) {
        for (let i = 0; i < bundle.repeats; i++) {
          row[variant][await runCase(scenario, variant, tier, bundle.budget.outputTokensPerRequest, turn)]++
        }
      }
      rows.push(row)
    }
  }
  return rows
}
