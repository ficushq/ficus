import { stripVTControlCharacters } from 'node:util'
import { getContentSafetyRegistry } from '../security/content-safety-registry'

/** Links of a cause chain kept in a stored failure (outermost first). */
const MAX_CHAIN_LINKS = 4
/** Each link's bound, and the whole description's, in characters. */
const MAX_LINK_CHARS = 300
const MAX_DESCRIPTION_CHARS = 1_000

/**
 * The stored-error prefix for a failure inside a platform setup phase. The
 * phrase is registered as sandbox-infrastructure text in lib/error.ts, so a
 * stored failure that carries a deeper cause is never read as a provider's
 * rate limit or authentication error by the prose classifiers.
 */
export const SETUP_PHASE_FAILURE_PREFIX = 'Sandbox setup failed in phase'

function redactLink(text: string): string {
  return getContentSafetyRegistry()
    .redact(stripVTControlCharacters(text))
    .replace(/\/(?:home|tmp|run|proc|var)\/[^\s"'<>),;]+/g, '[internal path]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LINK_CHARS)
}

/**
 * A bounded, redacted, one-line description of an error and its cause chain:
 * `Name: message <- caused by Name: message`. Plain `Error` names are left out.
 * Secrets registered with the content-safety registry and internal host paths
 * are removed, so the text is safe for the execution row and the logs.
 */
export function describeErrorCauseChain(error: unknown): string {
  const links: string[] = []
  const seen = new Set<object>()
  let current: unknown = error
  while (links.length < MAX_CHAIN_LINKS && current !== undefined && current !== null) {
    if (typeof current === 'object') {
      if (seen.has(current)) break
      seen.add(current)
    }
    if (current instanceof Error) {
      const name = current.name && current.name !== 'Error' ? `${current.name}: ` : ''
      const link = redactLink(`${name}${current.message}`)
      if (link) links.push(link)
      current = current.cause
    } else {
      const link = redactLink(String(current))
      if (link) links.push(link)
      break
    }
  }
  return (links.join(' <- caused by ') || 'unknown error').slice(0, MAX_DESCRIPTION_CHARS)
}

/**
 * The stored error for a setup failure inside a platform effect phase
 * (sandbox-ensure and friends): the phase plus the redacted cause chain, so the
 * failure record says where setup stopped and why, not only the innermost
 * message (for example a bare `ssh command timed out after 30000ms`).
 */
export function describeSetupPhaseFailure(phase: string, error: unknown): string {
  return `${SETUP_PHASE_FAILURE_PREFIX} ${phase}: ${describeErrorCauseChain(error)}`
}
