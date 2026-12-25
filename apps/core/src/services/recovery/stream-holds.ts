import { and, eq, isNull, sql } from 'drizzle-orm'
import { activeWorkflowAttempts, type WorkflowRecoveryHold } from '@ficus/shared'
import { db, recoveryEpisodes, workStreamFlowRuns, workStreamWaits } from '../../db'
import { currentRoutingFor } from '../workflows/current-routing-store'
import { recoveryDecisionText } from './decision'
import { describeRecoveryDecision } from './store'

/**
 * The recovery holds that stop work in a stream now, for the flow output. An attempt keeps its
 * `running` status while it is held, so the hold has to be named next to it. A hold whose wait has not
 * opened yet counts only while its agent has current work here; an older one stops nobody.
 */
export async function listStreamRecoveryHolds(
  run: typeof workStreamFlowRuns.$inferSelect
): Promise<WorkflowRecoveryHold[]> {
  const rows = await db
    .select({ record: recoveryEpisodes, wait: workStreamWaits })
    .from(recoveryEpisodes)
    .leftJoin(workStreamWaits, and(eq(workStreamWaits.id, recoveryEpisodes.waitId), isNull(workStreamWaits.closedAt)))
    .where(
      and(
        eq(recoveryEpisodes.workStreamId, run.workStreamId),
        sql`${recoveryEpisodes.state}->>'state' IN ('waiting-manager', 'waiting-owner', 'stopped')`
      )
    )
    .orderBy(recoveryEpisodes.createdAt)
  if (!rows.length) return []
  const working = new Set(activeWorkflowAttempts(run.state).map((attempt) => run.attemptAgents[String(attempt.id)]))
  const delivery = (await currentRoutingFor(run.workStreamId))?.delivery
  if (delivery) working.add(delivery.agentId)
  return Promise.all(
    rows
      .filter(({ record, wait }) => wait || working.has(record.agentId))
      .map(async ({ record, wait }) => {
        const view = await describeRecoveryDecision(record)
        const wholeStream = !!wait && wait.flowAttemptId == null
        const scope = !wait
          ? `Agent ${record.agentId} is held; the wait opens when its next call or run is refused.`
          : wholeStream
            ? `The whole work stream is held by wait ${wait.id}; no attempt can proceed, whatever its status says.`
            : `Attempt ${wait.flowAttemptId} is held by wait ${wait.id}; it cannot proceed, whatever its status says.`
        return {
          recoveryId: record.id,
          version: record.version,
          agentId: record.agentId,
          waitId: wait?.id ?? null,
          flowAttemptId: wait?.flowAttemptId ?? null,
          wholeStream,
          decidedBy: view.target,
          actions: view.actions,
          message: `${scope} ${recoveryDecisionText(view)}`,
        }
      })
  )
}
