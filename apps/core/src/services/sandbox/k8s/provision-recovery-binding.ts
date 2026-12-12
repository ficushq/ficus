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
    .select({ status: workStreams.status })
    .from(workStreams)
    .where(eq(workStreams.id, streamId))
  if (!stream || stream.status === 'done' || stream.status === 'canceled') return 'obsolete'
  // An old stream ID isn't proof of an execution's assignment, even if the
  // former primary happens to match. Keep the lease without starting work.
  if (!context) return 'held'
  const routing = await currentRoutingFor(streamId, store)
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
