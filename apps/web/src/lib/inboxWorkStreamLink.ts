import { feedActionPath } from './feedActionPath'

/**
 * Extracts a navigation path for an inbox message: the pending action it names, focused in the
 * Feed's Needs you, or else the work stream detail when the message carries work-stream status
 * metadata. Returns null otherwise.
 *
 * Work-stream status messages set `metadata.workStreamId` and `metadata.squadId`
 * (see apps/core/src/services/squad/work-stream-notifications.ts).
 */
export function getWorkStreamLink(metadata: Record<string, unknown>): string | null {
  const actionId = metadata.actionId
  if (typeof actionId === 'string' && actionId.trim()) return feedActionPath(actionId)

  const workStreamId =
    typeof metadata.workStreamNumber === 'number' ? String(metadata.workStreamNumber) : metadata.workStreamId
  const squadId = metadata.squadId

  if (typeof workStreamId !== 'string' || !workStreamId) return null
  if (typeof squadId !== 'string' || !squadId) return null

  return `/squads/${squadId}/work?ws=${encodeURIComponent(workStreamId)}`
}
