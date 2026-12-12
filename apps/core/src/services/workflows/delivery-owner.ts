import type { WorkflowRun } from '@ficus/shared'

/** The agent that owns delivery of a completion-ready flow. */
export interface DeliveryOwner {
  agentId: string
  attemptId: number
  stepId: string
  participantId: string
}

/**
 * The delivery participant of a completion-ready flow: the last completed agent attempt that has a
 * bound agent. This is the single resolution behind `delivery-owner` routing (merged and closed
 * events always, and change events unless the flow sends them to a named step), so every prompt
 * that names the delivery participant agrees with where code-host and merge events go.
 */
export function completionDeliveryOwner(run: {
  state: Pick<WorkflowRun, 'status' | 'attempts'> & { definition: Pick<WorkflowRun['definition'], 'steps'> }
  attemptAgents: Record<string, string>
}): DeliveryOwner | undefined {
  if (run.state.status !== 'completion-ready') return undefined
  for (const attempt of [...run.state.attempts].reverse()) {
    if (attempt.status !== 'completed') continue
    const step = attempt.step ?? run.state.definition.steps.find((step) => step.id === attempt.stepId)
    const agentId = run.attemptAgents[String(attempt.id)]
    if (step?.kind === 'agent' && agentId)
      return { agentId, attemptId: attempt.id, stepId: attempt.stepId, participantId: step.participant }
  }
  return undefined
}
