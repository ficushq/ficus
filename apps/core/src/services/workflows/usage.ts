import { completionDeliveryOwner } from '../integrations/outputs/routing-audience'
import type { WorkStreamExecutionContext } from '../../db/schema'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import { unionAll } from 'drizzle-orm/pg-core'
import { activeWorkflowAttempts, summarizeWorkflowUsage, type SessionUsage, type WorkflowRun } from '@ficus/shared'
import { db, executions, workflowBindings, workStreamFlowRuns, type DbTx } from '../../db'

/** Capture at acceptance, never at settlement: an agent may hand off before its turn's usage arrives. */
export async function executionFlowContext(agentId: string, tx: DbTx): Promise<WorkStreamExecutionContext | null> {
  const [row] = await tx
    .select({ run: workStreamFlowRuns })
    .from(workflowBindings)
    .innerJoin(workStreamFlowRuns, eq(workflowBindings.workStreamId, workStreamFlowRuns.workStreamId))
    .where(eq(workflowBindings.agentId, agentId))
  const run = row?.run
  if (!run?.activated) return null
  const delivery = completionDeliveryOwner(run)
  if (delivery?.agentId === agentId)
    return {
      workStreamId: run.workStreamId,
      attemptId: delivery.attemptId,
      stepId: delivery.stepId,
      deliveryVersion: run.version,
    }
  if (run.state.status !== 'running') return null
  const attempt = activeWorkflowAttempts(run.state).find((entry) => run.attemptAgents[String(entry.id)] === agentId)
  return attempt ? { workStreamId: run.workStreamId, attemptId: attempt.id, stepId: attempt.stepId } : null
}

export async function getFlowUsage(workStreamId: string, state: WorkflowRun) {
  const facts = { agentId: executions.agentId, context: executions.flowContext, usage: executions.usage }
  const rows = await unionAll(
    db
      .select(facts)
      .from(executions)
      .where(and(isNotNull(executions.flowContext), sql`${executions.flowContext}->>'workStreamId' = ${workStreamId}`)),
    // Pre-context usage on an exclusively owned session is still historical
    // workflow usage. An execution explicitly scoped elsewhere is not.
    db
      .select(facts)
      .from(executions)
      .innerJoin(workflowBindings, eq(executions.agentId, workflowBindings.agentId))
      .where(and(eq(workflowBindings.workStreamId, workStreamId), isNull(executions.flowContext)))
  )
  return summarizeWorkflowUsage(
    state,
    rows.map((row) => ({
      agentId: row.agentId,
      attemptId: row.context?.attemptId ?? null,
      usage: row.usage as SessionUsage | null,
    }))
  )
}
