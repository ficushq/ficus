import { RECOVERY_ATTEMPT_BUDGET } from '@ficus/shared'
import type { WorkStream } from '../../entities/WorkStream'

export const CONTINUATION_SWEEP_MS = 30_000
export const CONTINUATION_BASE_BACKOFF_MS = 30_000
export const CONTINUATION_MAX_BACKOFF_MS = 5 * 60_000
export const TRANSPORT_CONTINUATION_MAX_ATTEMPTS = 3
export const CONTINUATION_MAX_ATTEMPTS = TRANSPORT_CONTINUATION_MAX_ATTEMPTS
export const CONTINUATION_CLAIM_LEASE_MS = 2 * 60_000
export const CONTINUATION_MAX_DELIVERY_ATTEMPTS = RECOVERY_ATTEMPT_BUDGET
export const NORMAL_IDLE_NOTICE_DELAY_MS = 60_000

export function continuationDelay(attempt: number): number {
  return Math.min(CONTINUATION_BASE_BACKOFF_MS * 2 ** (attempt - 1), CONTINUATION_MAX_BACKOFF_MS)
}

function stableHash(value: string): number {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

export function transportContinuationDelay(attempt: number, seed: string): number {
  const base = continuationDelay(attempt)
  const jitterWindow = Math.floor(base * 0.2)
  return Math.min(CONTINUATION_MAX_BACKOFF_MS, base + (stableHash(seed) % (jitterWindow + 1)))
}

export function buildNormalContinuationPrompt(workStream: Pick<WorkStream, 'id' | 'title'>): string {
  return `It seems like you stopped working on work stream ${workStream.id}: ${workStream.title} without handing it off. If you are intentionally waiting for an event, keep waiting; otherwise continue working.`
}
