import { AsyncLocalStorage } from 'node:async_hooks'
import type { RecoveryRecord } from './store'

/** Safe inner transport retries share their enclosing tool's durable budget. */
export interface ToolRecoveryContext {
  beforeAttempt(): Promise<void>
  failed(error: unknown): Promise<RecoveryRecord | undefined>
  observed(error: unknown): boolean
  latest?: RecoveryRecord
  /** The hold this call was let through; only a slot release or the hold's one contact notice is. */
  held?: RecoveryRecord
}
export const toolRecoveryContext = new AsyncLocalStorage<ToolRecoveryContext>()
