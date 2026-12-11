import { eq } from 'drizzle-orm'
import { workStreams, type WorkStreamExecutionContext } from '../../../db/schema'
import { currentRoutingFor } from '../../workflows/current-routing-store'
import {
  runnableWorkStreamTargets,
  workStreamTargetForExecution,
  workflowContinuationKey,
} from '../../workflows/current-routing'
import type { DbHandle } from '../../work-streams/waits'

/** An old receipt may omit the stream id, but it may never override the execution's captured scope. */
export async function sandboxRecoveryBindingState(
  store: DbHandle,
  recordedStreamId: string | null,
  agentId: string,
  context: WorkStreamExecutionContext | null
): Promise<'ready' | 'held' | 'obsolete'> {
  const streamId = context?.workStreamId ?? recordedStreamId
  if (!streamId) return 'ready'
  if (context && recordedStreamId && recordedStreamId !== streamId) return 'obsolete'
  const [stream] = await store
    .select({ status: workStreams.status, pause: workStreams.pause, legacyAssignee: workStreams.assigneeAgentId })
    .from(workStreams)
    .where(eq(workStreams.id, streamId))
  if (!stream || stream.status === 'done' || stream.status === 'canceled') return 'obsolete'
  const routing = await currentRoutingFor(streamId, store)
  // An older pre-flow receipt may carry its original stream assignment, but an
  // activated workflow cannot use that bridge to infer an attempt.
  if (!routing && !context) {
    if (stream.legacyAssignee !== agentId) return 'obsolete'
    return stream.pause || stream.status !== 'active' ? 'held' : 'ready'
  }
  if (!context) return 'held'
  const pinned = workStreamTargetForExecution(routing, streamId, agentId, context)
  if (!pinned) return 'obsolete'
  return runnableWorkStreamTargets(routing).some(
    (target) =>
      target.agentId === agentId &&
      target.stepId === context.stepId &&
      workflowContinuationKey(target) === workflowContinuationKey(pinned)
  )
    ? 'ready'
    : 'held'
}
