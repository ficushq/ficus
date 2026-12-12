import type { WorkflowAttempt, WorkflowRun, WorkflowStep } from '@ficus/shared'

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
export type RoutingAttemptFact = Pick<WorkflowAttempt, 'id' | 'stepId' | 'status'> & {
  step?: { kind: WorkflowStep['kind']; participant?: string }
  decision?: { awaitingPerson?: boolean }
}

interface DeliveryOwnerFacts {
  attemptAgents: Record<string, string>
  state: {
    status: WorkflowRun['status']
    attempts: RoutingAttemptFact[]
    definition: Pick<WorkflowRun['definition'], 'steps'>
  }
}

export function completionDeliveryOwner(run: DeliveryOwnerFacts): DeliveryOwner | undefined {
  if (run.state.status !== 'completion-ready') return undefined
  for (const attempt of [...run.state.attempts].reverse()) {
    if (attempt.status !== 'completed') continue
    const step = attempt.step ?? run.state.definition.steps.find((step) => step.id === attempt.stepId)
    const agentId = run.attemptAgents[String(attempt.id)]
    if (step?.kind === 'agent' && step.participant && agentId)
      return { agentId, attemptId: attempt.id, stepId: attempt.stepId, participantId: step.participant }
  }
  return undefined
}
