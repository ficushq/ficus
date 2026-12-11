import { randomUUID } from 'node:crypto'
import {
  advanceWorkflowRun,
  createBlankWorkflow,
  createWorkflowRun,
  workflowDefinitionSchema,
  type WorkflowDecisionBrief,
  type WorkflowRun,
} from '@ficus/shared'
import { db, workStreamFlowRuns, workStreams, workStreamWaits } from '../db'
import { flowWaitReference } from '../services/workflows/wait-policy'

/** implement (an agent) → Approve design (a person) → finish, waiting at the approval. */
export function reviewGateRun(
  agentTypeId: string,
  brief: WorkflowDecisionBrief,
  evidence = 'Built.',
  /** A second approval after the first, which no agent step leads into: its brief is carried to it. */
  secondGate = false
): WorkflowRun {
  const definition = createBlankWorkflow()
  definition.participants.builder = { agentTypeId, session: 'reuse-within-stream' }
  definition.steps = [
    {
      id: 'implement',
      kind: 'agent',
      participant: 'builder',
      instructions: 'Do it.',
      output: 'Evidence.',
      outcomes: { completed: { next: 'approve' } },
    },
    {
      id: 'approve',
      kind: 'human-approval',
      name: 'Approve design',
      approver: 'reviewers',
      instructions: 'Decide.',
      output: 'Decision.',
      outcomes: {
        approved: { next: secondGate ? 'release' : 'finish' },
        'changes-requested': { returnTo: 'implement' },
      },
    },
    ...(secondGate
      ? [
          {
            id: 'release',
            kind: 'human-approval' as const,
            name: 'Approve release',
            approver: 'reviewers' as const,
            instructions: 'Decide.',
            output: 'Decision.',
            outcomes: { approved: { next: 'finish' }, 'changes-requested': { returnTo: 'implement' } },
          },
        ]
      : []),
  ]
  definition.entry = 'implement'
  definition.completion = { mode: 'review-approval' }
  return advanceWorkflowRun(createWorkflowRun(workflowDefinitionSchema.parse(definition)), {
    action: 'complete',
    expectedVersion: 0,
    attemptId: 1,
    outcome: 'completed',
    evidence,
    decisionBrief: brief,
  })
}

/** A stream with that run (when given) and its approval's wait. Deleting the stream removes all of it. */
export async function insertReview(input: {
  squadId: string
  agentId: string
  title: string
  state: WorkflowRun | null
  wait?: Partial<typeof workStreamWaits.$inferInsert>
}) {
  const [stream] = await db
    .insert(workStreams)
    .values({ squadId: input.squadId, title: input.title, status: 'active' })
    .returning()
  if (input.state)
    await db.insert(workStreamFlowRuns).values({
      workStreamId: stream!.id,
      activated: true,
      attemptAgents: { '1': input.agentId },
      createRequestId: randomUUID(),
      createRequestHash: 'a'.repeat(64),
      source: {} as never,
      state: input.state,
      version: input.state.version,
      createdBy: 'test',
    })
  const [row] = await db
    .insert(workStreamWaits)
    .values({
      workStreamId: stream!.id,
      type: 'manual',
      flowAttemptId: 2,
      resolutionHandler: 'workflow',
      referenceId: flowWaitReference(stream!.id, 'human', 2),
      ...input.wait,
    })
    .returning()
  return { stream: stream!, wait: row!, ids: { workStreamId: stream!.id, waitId: row!.id } }
}
