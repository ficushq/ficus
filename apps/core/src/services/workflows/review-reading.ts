import { and, eq, inArray } from 'drizzle-orm'
import {
  isWorkflowHumanDecisionAttempt,
  workflowHistoricalStep,
  workflowIncomingAttempts,
  workflowDecisionBriefValue,
  workflowResultRevision,
  workflowReviewBriefForAttempt,
  workStreamLabel,
  type WorkflowDecisionBrief,
} from '@ficus/shared'
import { agents, db, workStreamWaits } from '../../db'
import { WorkStream } from '../../entities/WorkStream'
import { hasPermission, type Identity } from '../rbac'
import { listWorkflowAttachments } from './attachments'
import { getFlow } from './execution'
import { isHumanFlowWait } from './wait-policy'

/** The most of one source's evidence a reading carries. */
export const REVIEW_EVIDENCE_MAX = 4000

/** A flow's human review as a reader needs it: what is asked, the work behind it and its files. */
export interface ReviewReading {
  workStream: { id: string; ref: string; title: string; squadId: string }
  gate: { stepId: string; name: string; attemptId: number; open: boolean }
  brief: (WorkflowDecisionBrief & { carriedForward?: true }) | null
  /** The agent results under review, at their current revisions. */
  sources: {
    attemptId: number
    stepId: string
    revision: number
    agentId: string | null
    agentType: string | null
    evidence: string
  }[]
  /** The sources' current files; each id reads with read_attachment as a workflow-attachment. */
  attachments: { id: string; filename: string; contentType: string; size: number; attemptId: number }[]
}

/**
 * The stream, wait, flow and gate attempt of a flow's human review, with no access check: callers
 * decide who may see it. Null unless the wait is that stream's flow-owned human review.
 */
export async function findReviewGate(input: { workStreamId: string; waitId: string }) {
  const stream = await WorkStream.find(input.workStreamId)
  if (!stream) return null
  const [wait] = await db
    .select()
    .from(workStreamWaits)
    .where(and(eq(workStreamWaits.id, input.waitId), eq(workStreamWaits.workStreamId, stream.id)))
  if (!wait || !isHumanFlowWait(wait)) return null
  const flow = await getFlow(stream.id)
  if (!flow?.activated) return null
  const gate = flow.state.attempts.find((attempt) => attempt.id === wait.flowAttemptId)
  if (!gate || !isWorkflowHumanDecisionAttempt(flow.state, gate)) return null
  return { stream, wait, flow, gate, name: workflowHistoricalStep(flow.state, gate)?.name ?? gate.stepId }
}

/**
 * Read one review of a flow, open or decided, as `user` may see it. Null when the stream is not
 * theirs to read, has no activated flow, or the wait is not that flow's human review: one answer
 * for all three, so ids cannot be probed.
 */
export async function readReview(
  user: Identity,
  input: { workStreamId: string; waitId: string }
): Promise<ReviewReading | null> {
  const found = await findReviewGate(input)
  if (!found || !(await hasPermission(user, 'workstreams:read', found.stream.squadId))) return null
  const { stream, wait, flow, gate } = found
  const { state } = flow

  // The brief the person decides from: the one written for this gate, or the one carried to it.
  const binding = workflowReviewBriefForAttempt(state, gate)
  const direct = workflowIncomingAttempts(state, gate).filter(
    (source) => workflowHistoricalStep(state, source)?.kind === 'agent'
  )
  // A gate no agent step leads into (one after another gate, say) is decided from a brief carried to
  // it: the work under review, the agent to ask and the files are then that earlier step's.
  const sources = direct.length
    ? direct
    : binding.kind === 'carried-forward'
      ? binding.sources
      : (binding.carriedSources ?? [])
  const agentIds = [...new Set(sources.flatMap((source) => flow.attemptAgents[String(source.id)] ?? []))]
  const types = new Map(
    agentIds.length
      ? (
          await db
            .select({ id: agents.id, agentTypeId: agents.agentTypeId })
            .from(agents)
            .where(inArray(agents.id, agentIds))
        ).map((agent) => [agent.id, agent.agentTypeId])
      : []
  )
  const { attachments } = await listWorkflowAttachments(stream.id, state)

  // A brief recorded before the fields were renamed is read with the current names.
  const authored =
    binding.kind === 'authored' || binding.kind === 'carried-forward'
      ? binding.sources[0]?.decisionBrief?.value
      : undefined
  const carried = authored ? undefined : binding.carriedSources?.[0]?.decisionBrief?.value
  const stored = authored ?? carried
  const brief = stored ? (workflowDecisionBriefValue(stored) as WorkflowDecisionBrief) : undefined
  return {
    workStream: { id: stream.id, ref: workStreamLabel(stream), title: stream.title, squadId: stream.squadId },
    gate: { stepId: gate.stepId, name: found.name, attemptId: gate.id, open: !wait.closedAt },
    brief: brief
      ? { ...brief, ...(carried || binding.kind === 'carried-forward' ? { carriedForward: true as const } : {}) }
      : null,
    sources: sources.map((source) => {
      const agentId = flow.attemptAgents[String(source.id)] ?? null
      const evidence = source.evidence ?? ''
      return {
        attemptId: source.id,
        stepId: source.stepId,
        revision: workflowResultRevision(source),
        agentId,
        agentType: (agentId && types.get(agentId)) || null,
        evidence: evidence.length > REVIEW_EVIDENCE_MAX ? `${evidence.slice(0, REVIEW_EVIDENCE_MAX)}… (cut)` : evidence,
      }
    }),
    attachments: sources.flatMap((source) =>
      (attachments[String(source.id)] ?? []).map((file) => ({
        id: file.id,
        filename: file.filename,
        contentType: file.contentType,
        size: file.byteSize,
        attemptId: file.attemptId,
      }))
    ),
  }
}
