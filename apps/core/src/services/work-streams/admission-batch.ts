import { activeWorkflowAttempts } from '@ficus/shared'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { db, inbox, workStreamFlowRuns, workStreams } from '../../db'
import { createLogger } from '../../lib/infra/logger'
import { listPendingArrivals, supersedeStaleArrivals } from './arrivals'

const log = createLogger('work-stream-admission-batch')

/**
 * The admission batch (docs/wiki/workflows.md, "Arrivals and capacity"): when a parked stream is
 * admitted, each recipient gets one turn with the readmission notice first and then everything that
 * arrived for it while parked, in arrival order.
 *
 * 1. The stream's held code-host events go through the ordinary delivery pass, with every fence it
 *    applies (subscription, binding, newer event, recipient attempt, unrelated wait), but are not
 *    accepted on their own.
 * 2. Each recipient's batch is one inbox delivery: its pending inbox rows (the readmission notice,
 *    answers, mail) plus the prepared events. Each event's own receipt is accepted in the same
 *    transaction as the batch, so its regular recovery never sends it again.
 * 3. What is left pending that nothing holds but is no longer current is settled superseded, so it
 *    does not ask for capacity again.
 *
 * Runs after the promotion commit and before ordinary dispatch. Best-effort: anything it does not
 * deliver stays pending for the ordinary paths, which deliver it item by item.
 */
export async function deliverAdmissionBatch(workStreamId: string): Promise<void> {
  try {
    const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, workStreamId))
    if (!stream || stream.status !== 'active' || stream.pause) return
    const [run] = await db.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, workStreamId))
    if (!run?.activated) return

    const { prepareHeldOutputDeliveries } = await import('../integrations/outputs/runtime')
    const prepared = await prepareHeldOutputDeliveries(workStreamId)

    const recipients = new Set(prepared.map((row) => row.agentId))
    const answers = new Map<string, Array<{ inboxId: string; questionId: string }>>()
    for (const arrival of await listPendingArrivals(workStreamId)) {
      if (!arrival.inboxMessageId || !arrival.recipientAgentId) continue
      recipients.add(arrival.recipientAgentId)
      if (arrival.kind === 'answer' && arrival.questionId)
        answers.set(arrival.recipientAgentId, [
          ...(answers.get(arrival.recipientAgentId) ?? []),
          { inboxId: arrival.inboxMessageId, questionId: arrival.questionId },
        ])
    }
    // A readmission notice is recorded as an arrival too; this covers one recorded before the ledger.
    for (const attempt of activeWorkflowAttempts(run.state)) {
      const agentId = run.attemptAgents[String(attempt.id)]
      if (!agentId || recipients.has(agentId)) continue
      const [pending] = await db
        .select({ id: inbox.id })
        .from(inbox)
        .where(
          and(
            eq(inbox.recipientId, agentId),
            isNull(inbox.readAt),
            isNull(inbox.deliveredAt),
            sql`${inbox.metadata}->>'workStreamId' = ${workStreamId}`
          )
        )
        .limit(1)
      if (pending) recipients.add(agentId)
    }

    const { deliverInboxMessagesToAgent } = await import('../inbox/inboxDelivery')
    for (const agentId of recipients) {
      try {
        await deliverInboxMessagesToAgent(agentId, [], {
          workStreamId,
          prepared: prepared.filter((row) => row.agentId === agentId),
          answers: answers.get(agentId) ?? [],
        })
      } catch (error) {
        log.warn(`Admission batch for agent ${agentId} of work stream ${workStreamId} was not delivered`, error)
      }
    }
    // Held answers settle by the receipt the batch accepted, or are delivered now if it could not
    // carry them (their attempt ended, say, and the answer protocol passes them on).
    const { releaseHeldAnswers } = await import('../agents/question-answer-delivery')
    await releaseHeldAnswers([
      ...recipients,
      ...activeWorkflowAttempts(run.state).flatMap((attempt) => run.attemptAgents[String(attempt.id)] ?? []),
    ])
    await supersedeStaleArrivals(workStreamId)
  } catch (error) {
    log.warn(`Admission batch for work stream ${workStreamId} failed; ordinary delivery will retry`, error)
  }
}
