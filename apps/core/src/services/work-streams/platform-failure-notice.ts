import { and, arrayContains, eq, sql } from 'drizzle-orm'
import { db } from '../../db'
import { executions, workStreams } from '../../db/schema'
import { InboxMessage } from '../../entities/InboxMessage'
import { SAFETY_STOP_FAILURE } from '../execution/failure-classification'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { listOpenWaitsForStreams } from './waits'
import { borrowedWorkflowActorSql } from '../workflows/membership-sql'
import { currentRoutingFor } from '../workflows/current-routing-store'
import { workStreamTargetForExecution } from '../workflows/current-routing'

const log = createLogger('work-stream-platform-failure-notice')

/** The additive payload fields execution.failed may carry (older emit sites omit them). */
export interface PlatformFailureNoticeEvent {
  executionId: string
  agentId: string
  status?: string
  failureClass?: string | null
  failureReason?: string | null
  /**
   * True only when Execution.fail handed this failure to execution recovery
   * (a bounded retry wake, or a visible hold once the budget is spent). Absent
   * on older emit sites and on failures recovery does not take.
   */
  recoveryCounted?: boolean
  /**
   * True when that recovery opens its visible hold at once instead of waking a
   * retry: an exhausted startup retry for a condition someone has to act on.
   */
  recoveryHold?: boolean
}

let unsubscribe: (() => void) | null = null

/**
 * Subscribe `execution.failed` to the exactly-once owner notice. The event
 * fires AFTER the terminal transaction commits (no locks held), so the
 * global-pool `InboxMessage.sendOnce` inside is safe. Registered in the same
 * worker startup path as the continuation event handlers.
 */
export function registerWorkStreamPlatformFailureNoticeHandlers(): void {
  if (unsubscribe) return
  unsubscribe = eventEmitter.on('execution.failed', (payload) => {
    void notifyWorkStreamOwnersOfPlatformRefusal(payload).catch((error) =>
      log.error('Failed to notify work-stream owner of platform refusal', {
        executionId: payload.executionId,
        agentId: payload.agentId,
        error,
      })
    )
  })
}

/** Test seam: detach the listener. */
export function unregisterWorkStreamPlatformFailureNoticeHandlersForTests(): void {
  unsubscribe?.()
  unsubscribe = null
}

/** Longest stream-title fragment embedded in the bounded notice text. */
const TITLE_LIMIT = 80
/** Longest provider explanation of a safety stop embedded in the notice. */
const EXPLANATION_LIMIT = 500

/**
 * Notify the owner of every affected active, wait-free work stream exactly
 * once when an execution failed as a pre-tool platform refusal, or because the
 * provider safety-stopped the reply. Returns the number of notices sent
 * (existing or new).
 *
 * Content is a fixed sanitized template: stream id/title, execution id,
 * failure class + reason code, and occurrence time. Never prompt bodies, tool
 * arguments, environments, process data, secrets, or the raw error text. The
 * one exception is a safety stop, whose stored error is only the provider's stop
 * reason and explanation, which the owner needs to decide what happens next.
 */
export async function notifyWorkStreamOwnersOfPlatformRefusal(event: PlatformFailureNoticeEvent): Promise<number> {
  // Authoritative re-read: legacy emit sites carry no class fields, and the
  // row — not the event — is the durable classification record.
  const [execution] = await db
    .select({
      id: executions.id,
      agentId: executions.agentId,
      status: executions.status,
      failureClass: executions.failureClass,
      failureReason: executions.failureReason,
      error: executions.error,
      endedAt: executions.endedAt,
      scope: executions.flowContext,
    })
    .from(executions)
    .where(eq(executions.id, event.executionId))
  if (!execution || execution.status !== 'failed') return 0
  const safetyStop = execution.failureReason === SAFETY_STOP_FAILURE.failureReason
  if (!safetyStop && execution.failureClass !== 'platform_pre_tool_refusal') return 0

  const candidates = await db
    .select({
      id: workStreams.id,
      title: workStreams.title,
      squadId: workStreams.squadId,
      ownerAgentId: workStreams.ownerAgentId,
    })
    .from(workStreams)
    .where(
      and(
        eq(workStreams.status, 'active'),
        execution.scope
          ? eq(workStreams.id, execution.scope.workStreamId)
          : and(
              arrayContains(workStreams.agentIds, [execution.agentId]),
              sql`NOT ${borrowedWorkflowActorSql(sql`${workStreams.id}`, sql`${execution.agentId}`)}`
            )
      )
    )
  if (candidates.length === 0) return 0

  // A stream with an open wait is already actionable through that wait; its
  // owner does not need an interruption about a concurrent platform refusal.
  const openWaits = await listOpenWaitsForStreams(candidates.map((stream) => stream.id))

  let notified = 0
  for (const stream of candidates) {
    if (!stream.ownerAgentId) continue // unowned streams have no one to notify
    if ((openWaits.get(stream.id)?.length ?? 0) > 0) continue

    const occurredAt = (execution.endedAt ?? new Date()).toISOString()
    const title = stream.title.length > TITLE_LIMIT ? `${stream.title.slice(0, TITLE_LIMIT)}…` : stream.title
    const failureReason = execution.failureReason ?? 'unknown'
    const lines = safetyStop
      ? [
          `The model provider stopped a reply on work stream "${title}" (${stream.id}).`,
          (execution.error ?? '').slice(0, EXPLANATION_LIMIT),
          `Execution ${execution.id} failed (reason code: ${failureReason}). It was not retried, moved to another model or account, or continued automatically.`,
          `Occurred at: ${occurredAt}.`,
          'The stream remains admitted but is not progressing. Read what was asked before deciding how it proceeds; do not resend the same request to get past the stop.',
        ]
      : [
          `Work stream "${title}" (${stream.id}) was refused by the platform before its assigned agent produced any output.`,
          `Execution ${execution.id} terminally failed with failure class ${execution.failureClass} (reason code: ${failureReason}).`,
          `Occurred at: ${occurredAt}.`,
          // Only what fail() actually did decides this. Every exhausted startup
          // retry is now counted; failures recovery does not take (an admission
          // refusal, an older emit site) keep the old advice.
          event.recoveryCounted === true && event.recoveryHold === true
            ? 'The startup kept failing after its automatic retries, so automatic recovery opened a recovery hold as a visible wait instead of retrying again. ' +
              'Check the cause in the execution error, then continue or stop the run through that wait; parking and re-admitting the stream is not needed.'
            : event.recoveryCounted === true
              ? 'This setup failure is handled by automatic recovery: a bounded retry of the startup request is queued while the recovery budget allows, and a recovery hold opens as a visible wait once it is spent. ' +
                'No action is needed unless no new execution starts within a few minutes.'
              : 'The stream remains admitted but is not progressing. Park and re-admit it, or take corrective action.',
        ]
    const content = lines.join('\n')

    try {
      const current = execution.scope
        ? workStreamTargetForExecution(
            await currentRoutingFor(stream.id),
            stream.id,
            execution.agentId,
            execution.scope
          )
        : undefined
      // Waking the agent that was stopped would continue it, so a safety stop never does.
      const wakeOwner = execution.scope
        ? !!current && execution.agentId !== stream.ownerAgentId
        : !safetyStop || execution.agentId !== stream.ownerAgentId
      await InboxMessage.sendOnce(
        {
          recipientType: 'agent',
          recipientId: stream.ownerAgentId,
          senderType: 'system',
          wakeEligible: wakeOwner,
          deferDelivery: !wakeOwner,
          subject: `Work stream execution failed: ${title}`,
          content,
          metadata: {
            workStreamId: stream.id,
            squadId: stream.squadId,
            executionId: execution.id,
            failureClass: execution.failureClass,
            failureReason: execution.failureReason,
            occurredAt,
            source: 'work-stream-platform-failure',
          },
        },
        // One durable notice per failure episode per stream.
        `ws-platform-failure:${execution.id}:${stream.id}`
      )
      notified += 1
    } catch (error) {
      log.error('Failed to send work-stream platform failure notice', {
        workStreamId: stream.id,
        executionId: execution.id,
        error,
      })
    }
  }
  return notified
}
