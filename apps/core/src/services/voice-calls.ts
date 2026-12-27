import { createLogger } from '../lib/infra/logger'
import { ACCESS_ENDED_CLOSE_CODE, ACCESS_REMOVED_CLOSE_CODE } from '@ficus/shared'
import { CONNECTION_ENDS, type ConnectionEnd } from './auth/connection-checks'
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
 * Resolves to why the call may not go ahead, or null when it may. A refused call is hung up at once,
 * because the browser never gets its answer.
 *
 * Calls are remembered in memory only: a call open across a Core restart is not ended by a later change.
 */
export async function endCallWithAccess(
  auth: AuthContext,
  callId: string,
  authorize: () => Promise<boolean>,
  registry: ConnectionRegistry = connectionRegistry
): Promise<ConnectionEnd | null> {
  let started = false
  let refused: ConnectionEnd | null = null
  const handle = await registry.register(
    auth,
    (end) => {
      // A restart ends nobody's access, so a call under way goes on.
      if (started && end === CONNECTION_ENDS.restarting) return
      refused = end
      void hangUp(callId).catch((error) => log.warn('Ending a voice call failed:', error))
    },
    { authorize }
  )
  if (!handle.isActive()) return refused ?? CONNECTION_ENDS.unavailable
  started = true
  const forget = setTimeout(() => handle.dispose(), CALL_MAX_MS)
  forget.unref?.()
  return null
}

/** The HTTP status for a call refused for `end`: only ended or removed access tells the browser to stop trying. */
export function refusedCallStatus(end: ConnectionEnd): 401 | 403 | 503 {
  if (end.code === ACCESS_ENDED_CLOSE_CODE) return 401
  return end.code === ACCESS_REMOVED_CLOSE_CODE ? 403 : 503
}
