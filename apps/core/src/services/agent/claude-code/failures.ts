import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

/**
 * Claude Code failures that need the user to act on this machine. The bridge labels them so Core
 * records them against the Claude Code account and fails the turn over to the next account,
 * instead of stopping on a generic authentication error.
 */
export const CLAUDE_CODE_SIGN_IN_FAILED = 'Claude Code sign-in failed'
export const CLAUDE_CODE_TOO_OLD = 'Claude Code is too old'

const TOO_OLD = /does not support this model|or newer is required/i
const SIGN_IN = /failed to authenticate|oauth session expired|please run \/login|invalid api key|not logged in/i
/**
 * Several `claude` processes sharing one sign-in refresh its expired token together: one holds the
 * refresh lock and the rest give up, as does every run after one killed mid-refresh left the lock.
 * It clears once a refresh finishes, so it is a transient failure, not a sign-in to fix.
 */
const REFRESH_BUSY = /failed to refresh oauth token|another claude code process is refreshing/i
/** Wording pi's transient-failure retry recognizes ("connection lost"), as for a closed session. */
export const CLAUDE_CODE_REFRESH_BUSY = 'Claude Code sign-in refresh was busy (connection lost)'

/**
 * A refusal Claude Code reports outside the response stream: its own notice, the synthetic error
 * message it answers with, or the turn's result. The wording around it is Claude Code's advice to a
 * person at a terminal (rephrase, switch models), so only the provider's explanation is kept.
 */
export function claudeCodeRefusal(message: SDKMessage): { explanation?: string | null } | undefined {
  if (message.type === 'system')
    // A fallback notice means another model answered instead; the reply was still refused.
    return message.subtype === 'model_refusal_no_fallback' || message.subtype === 'model_refusal_fallback'
      ? { explanation: message.api_refusal_explanation }
      : undefined
  if (message.type === 'assistant')
    return !message.parent_tool_use_id && message.message.stop_reason === 'refusal'
      ? { explanation: message.message.stop_details?.explanation }
      : undefined
  return message.type === 'result' && message.stop_reason === 'refusal' ? {} : undefined
}

/** Only a provider refusal, not a quotation or ordinary assistant/tool output. */
export function isClaudeCodePlanLimit(text: string): boolean {
  return /^(?:Claude Code (?:rate limit|usage limit exhausted):\s*)?you['’]ve hit your (?:session|weekly) limit\b/i.test(
    text.trim()
  )
}

/** The error text a failed Claude Code turn reports, naming the `claude` it ran. */
export function describeClaudeCodeFailure(text: string, code?: string, executable?: string): string {
  const ran = executable ? ` (ran ${executable})` : ''
  if (REFRESH_BUSY.test(text)) return `${CLAUDE_CODE_REFRESH_BUSY}${ran}: ${text}`
  if (TOO_OLD.test(text)) return `${CLAUDE_CODE_TOO_OLD}${ran}: ${text} Update it with \`claude update\`.`
  if (code === 'authentication_failed' || SIGN_IN.test(text))
    return `${CLAUDE_CODE_SIGN_IN_FAILED}${ran}: ${text} Sign in again with \`claude auth login\`.`
  // Pi retries the generic rate-limit label before Core sees the settled error. Use its
  // existing terminal 'limit exhausted' signal for known hard windows, keeping the reset prose.
  if (isClaudeCodePlanLimit(text)) return `Claude Code usage limit exhausted: ${text}`
  // Keep the structured upstream code when its prose alone is not recognizable.
  if (code === 'rate_limit') return `Claude Code rate limit: ${text}`
  return text
}
