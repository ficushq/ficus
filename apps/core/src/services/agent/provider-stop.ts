/**
 * How the provider ended a reply, beyond pi's normalized stop reason.
 *
 * A refusal or other safety stop is final: Ficus never retries it, never moves it to another model or
 * account, and never prompts the agent to carry on past it. Its text starts with a fixed prefix so
 * every reader of an error string (pi's retry and overflow checks, health classification, failure
 * routing) recognises it before looking at the provider's free-text explanation, which may well
 * mention a "limit" or a "server error". The pi-ai patch writes the same prefix on the API path.
 */
const SAFETY_STOP = /\bProvider stopped the reply \((?:refusal|sensitive)\): /

const SAFETY_STOP_DEFAULTS: Record<string, string> = {
  refusal: 'The model refused to complete the request',
  sensitive: "The provider's safety filters flagged it",
}

/** The error text of a safety stop, or undefined when the raw stop reason is not one. */
export function safetyStopText(rawStopReason: string | null | undefined, explanation?: string | null) {
  const fallback = rawStopReason ? SAFETY_STOP_DEFAULTS[rawStopReason] : undefined
  return fallback && `Provider stopped the reply (${rawStopReason}): ${explanation?.trim() || fallback}`
}

/** Whether an error, or its text (possibly wrapped, as in "Summarization failed: ..."), is a safety stop. */
export function isSafetyStop(error: unknown): boolean {
  const text = error instanceof Error ? error.message : error
  return typeof text === 'string' && SAFETY_STOP.test(text)
}

/** Raw stop reasons are short codes; the bound keeps an unexpected value out of logs and the ledger. */
export function boundedStopReason(rawStopReason: string | undefined): string | undefined {
  return rawStopReason?.slice(0, 64)
}

/** How a run's last model reply ended. Carries no prompt or reply text. */
export interface FinalReply {
  stopReason: string
  rawStopReason?: string
  /** No visible text and no tool call: at most thinking. */
  empty: boolean
  /** Set when the reply ended in an error. */
  error?: string
}

type ReplyMessage = {
  role?: string
  content?: unknown
  stopReason?: string
  rawStopReason?: string
  errorMessage?: string
}

/** The last assistant message of a run, or undefined when it has none. */
export function finalReplyOf(messages: readonly unknown[]): FinalReply | undefined {
  const last = (messages as readonly ReplyMessage[]).findLast((message) => message.role === 'assistant')
  if (!last?.stopReason) return undefined
  const blocks = Array.isArray(last.content) ? (last.content as { type?: string; text?: string }[]) : []
  return {
    stopReason: last.stopReason,
    rawStopReason: boundedStopReason(last.rawStopReason),
    empty: !blocks.some((block) => block.type === 'toolCall' || (block.type === 'text' && !!block.text?.trim())),
    ...(last.stopReason === 'error' ? { error: last.errorMessage || 'Unknown assistant error' } : {}),
  }
}

/** The chat note for a run that completed on a reply with nothing in it, or one the provider paused. */
export function finalReplyNote(reply: FinalReply | undefined): string | undefined {
  if (!reply || reply.stopReason === 'error' || reply.stopReason === 'aborted') return undefined
  if (reply.rawStopReason === 'pause_turn')
    return '[System] The provider paused this reply before it was finished (stop reason: pause_turn).'
  if (!reply.empty) return undefined
  return `[System] The model ended its turn without a reply (stop reason: ${reply.rawStopReason ?? reply.stopReason}).`
}
