import { createLogger } from '../lib/infra/logger'
import { CONNECTION_ENDS } from './auth/connection-checks'
import { connectionRegistry, type ConnectionRegistry } from './auth/connection-registry'
import type { AuthContext } from './auth/resolve-token'
import { getOpenAIServiceKey } from './integrations/openai-services/settings'

const log = createLogger('voice-calls')

/** OpenAI ends a Realtime session after 60 minutes, so a call is forgotten shortly after that. */
const CALL_MAX_MS = 65 * 60_000

/** The call id in the `Location` header OpenAI answers a new call with, e.g. `/v1/realtime/calls/rtc_…`. */
export function realtimeCallId(location: string | null): string | null {
  return location?.match(/\/realtime\/calls\/([A-Za-z0-9_-]+)\/?(?:\?.*)?$/)?.[1] ?? null
}

async function hangUp(callId: string): Promise<void> {
  const apiKey = getOpenAIServiceKey()
  if (!apiKey) return
  const response = await fetch(`https://api.openai.com/v1/realtime/calls/${callId}/hangup`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(10_000),
  })
  // 404: the call had already ended.
  if (!response.ok && response.status !== 404) log.warn('Ending a voice call failed', { status: response.status })
}

/**
 * Ends a voice call when the credential that started it, or its permission, ends. The audio goes
 * straight between the browser and OpenAI, so Core cannot close it; it asks OpenAI to hang up.
 * Resolves to false when access ended before the call was handed to the browser.
 *
 * Calls are remembered in memory only: a call open across a Core restart is not ended by a later change.
 */
export async function endCallWithAccess(
  auth: AuthContext,
  callId: string,
  authorize: () => Promise<boolean>,
  registry: ConnectionRegistry = connectionRegistry
): Promise<boolean> {
  const handle = await registry.register(
    auth,
    (end) => {
      // A restart ends nobody's access.
      if (end === CONNECTION_ENDS.restarting) return
      void hangUp(callId).catch((error) => log.warn('Ending a voice call failed:', error))
    },
    { authorize }
  )
  if (!handle.isActive()) return false
  const forget = setTimeout(() => handle.dispose(), CALL_MAX_MS)
  forget.unref?.()
  return true
}
