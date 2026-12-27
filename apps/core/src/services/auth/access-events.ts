import { z } from 'zod'
import { listen, notify } from '../../lib/infra/local-events'
import { createLogger } from '../../lib/infra/logger'

const log = createLogger('access-events')

/** What can end, and take the connections it opened with it. */
const ENDABLE = ['user', 'session', 'device', 'agent-token', 'system-token'] as const
export type EndedSubject = (typeof ENDABLE)[number]

/**
 * A committed change to who may reach Core. It carries row ids only, never a token or its hash.
 * - `ended`: these accounts, sessions, devices or tokens no longer authenticate.
 * - `permissions`: roles, assignments or scopes changed, so what was allowed must be asked again.
 */
export type AccessChange = { kind: 'ended'; subject: EndedSubject; ids: string[] } | { kind: 'permissions' }

export const ACCESS_CHANGED_CHANNEL = 'access_changed'

const wireSchema = z.object({
  /** The sending process, which has already acted on its own change. */
  source: z.string(),
  change: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('ended'), subject: z.enum(ENDABLE), ids: z.array(z.uuid()) }),
    z.object({ kind: z.literal('permissions') }),
  ]),
})

export type AccessChangeHandler = (change: AccessChange) => void

const processId = crypto.randomUUID()
const localHandlers = new Set<AccessChangeHandler>()

/** Changes made in this process, delivered synchronously from {@link announceAccessChange}. */
export function onLocalAccessChange(handler: AccessChangeHandler): () => void {
  localHandlers.add(handler)
  return () => {
    localHandlers.delete(handler)
  }
}

/** Changes made in the other Core process. Best effort: every listener also needs a periodic check. */
export function onPeerAccessChange(handler: AccessChangeHandler): Promise<() => Promise<void>> {
  return listen(ACCESS_CHANGED_CHANNEL, (payload) => {
    const change = parsePeerAccessChange(payload)
    if (change) handler(change)
  })
}

/** The change in a wire payload, or null when it is this process's own or malformed. */
export function parsePeerAccessChange(payload: string, self: string = processId): AccessChange | null {
  let value: unknown
  try {
    value = JSON.parse(payload)
  } catch {
    return null
  }
  const parsed = wireSchema.safeParse(value)
  return parsed.success && parsed.data.source !== self ? parsed.data.change : null
}

/**
 * Call right after the change commits, before anything slow. Connections in this process have ended
 * (or are being asked again) when this returns. The promise settles once the other process has been
 * told, which is best effort and never rejects; most callers do not wait for it.
 */
export function announceAccessChange(change: AccessChange): Promise<void> {
  if (change.kind === 'ended' && change.ids.length === 0) return Promise.resolve()
  for (const handler of [...localHandlers]) {
    try {
      handler(change)
    } catch (error) {
      log.error('An access change handler failed:', error)
    }
  }
  return notify(ACCESS_CHANGED_CHANNEL, JSON.stringify({ source: processId, change }))
}

/** {@link announceAccessChange} for things that ended. */
export function announceEnded(subject: EndedSubject, ids: string[]): Promise<void> {
  return announceAccessChange({ kind: 'ended', subject, ids })
}
