import { eq } from 'drizzle-orm'
import { createBlankWorkflow, createWorkflowRun, resolveWorkflow } from '@ficus/shared'
import { agentTypes, inbox, db, workflowBindings, workStreamFlowRuns } from '../db'
import type { Agent } from '../entities/Agent'

/** Set up a running attempt on an existing test worker without dispatching a turn. */
export async function bindWorkflowAttempt(streamId: string, agent: Agent, { assigned = false } = {}) {
  const definition = createBlankWorkflow()
  const participantId = Object.keys(definition.participants)[0]!
  definition.participants[participantId]!.agentTypeId = agent.agentTypeId
  const state = createWorkflowRun(definition)
  const [snapshot] = await db.select().from(agentTypes).where(eq(agentTypes.id, agent.agentTypeId))
  if (!snapshot) throw new Error(`Missing fixture agent type ${agent.agentTypeId}`)
  await db.transaction(async (tx) => {
    await tx.insert(workStreamFlowRuns).values({
      workStreamId: streamId,
      activated: true,
      version: state.version,
      state,
      source: resolveWorkflow({ kind: 'inline', definition }),
      attemptAgents: { '1': agent.id },
      createRequestId: crypto.randomUUID(),
      createRequestHash: 'fixture',
      createdBy: 'test',
    })
    await tx.insert(workflowBindings).values({
      workStreamId: streamId,
      bindingKey: 'test',
      participantId,
      agentId: agent.id,
      agentSnapshot: snapshot,
    })
    if (assigned)
      await tx.insert(inbox).values({
        recipientType: 'agent',
        recipientId: agent.id,
        senderType: 'system',
        content: 'Already accepted the fixture assignment',
        metadata: { source: 'workflow', workStreamId: streamId, attemptId: 1 },
        deliveredAt: new Date(),
        idempotencyKey: `flow:${streamId}:1`,
      })
  })
  return { workStreamId: streamId, attemptId: 1, stepId: definition.entry }
}
