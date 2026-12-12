import { and, eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { databaseClockNow } from '../../db/clock'
import { workflowContinuations } from '../../db/schema'

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Only a typed Continue for this workflow target may open a new retry generation. */
export async function resetWorkflowContinuationCycle(tx: DbTransaction, workStreamId: string, targetKey: string) {
  const now = databaseClockNow()
  await tx
    .update(workflowContinuations)
    .set({
      generation: sql`${workflowContinuations.generation} + 1`,
      status: 'idle',
      cycleStartedAt: now,
      progressExecutionId: null,
      triggerExecutionId: null,
      normalAttemptCount: 0,
      transportAttemptCount: 0,
      deliveryAttemptCount: 0,
      clientId: null,
      nextAttemptAt: null,
      claimToken: null,
      claimedAt: null,
      deliveryPrompt: null,
      deliveryMessageId: null,
      deliveryExecutionId: null,
      lastDeliveredAt: null,
      lastError: null,
      updatedAt: now,
    })
    .where(and(eq(workflowContinuations.workStreamId, workStreamId), eq(workflowContinuations.targetKey, targetKey)))
}
