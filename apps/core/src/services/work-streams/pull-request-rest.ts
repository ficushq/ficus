import { and, eq, inArray, sql } from 'drizzle-orm'
import { effectiveCompletionMode, type WorkflowRun } from '@ficus/shared'
import { workStreamFlowRuns, workStreams } from '../../db'
import { codeHostingRegistry } from '../integrations/code-hosting'
import type { DbHandle } from './waits'
import { settledPrimaryKey } from '../workflows/delivery-passes'

/**
 * A completion-ready stream that waits only for its pull request (docs/wiki/workflows.md, "Pause,
 * park, and resume"). Its delivery is in the code host's hands: the server finishes it on a verified
 * merge (merge-finish.ts), and every event that needs its delivery participant (a failed CI run, a
 * review, a merge-ready notice) is recorded as an arrival that asks for capacity. Nothing an agent
 * could do is left, so it rests, and parks after the grace like any other stream. Parked, it is
 * admitted again only by such an arrival, never because capacity is free.
 *
 * The delivery modes the server finishes through a pull request. Local and direct merges finish
 * in the agent's own turn, and `review-approval` needs a person.
 */
export const PULL_REQUEST_DELIVERY_MODES = ['reviewed-merge', 'auto-merge', 'pr-review'] as const

/**
 * Whether a flow rests on its pull request: activated, completion-ready under a pull request
 * delivery mode, with a delivery pull request bound whose delivery events reach the stream and that
 * no earlier pass settled. A stream without the binding or the subscription still has work (open the
 * pull request) or would never hear about it, so it does not rest here. Pure.
 */
export function restsOnPullRequest(
  run: { activated: boolean; state: Pick<WorkflowRun, 'status' | 'definition' | 'settledDeliveries'> } | undefined,
  metadata: unknown
): boolean {
  if (!run?.activated || run.state.status !== 'completion-ready') return false
  const mode = effectiveCompletionMode(run.state.definition.completion.mode, metadata)
  if (!(PULL_REQUEST_DELIVERY_MODES as readonly string[]).includes(mode)) return false
  if (!codeHostingRegistry.resolve(metadata)?.reference.changeRequest) return false
  // A reopened stream still bound to the pull request an earlier pass settled has nothing to rest
  // on: the server never finishes a pass on it, so it stays admitted until the binding moves to the
  // pass's own pull request (delivery-passes.ts). A pr-review stream never moves (the reviewed pull
  // request is not its own branch's), so it rests on the reviewed one as it always did.
  if (mode !== 'pr-review' && settledPrimaryKey(run.state, metadata)) return false
  return codeHostingRegistry
    .subscriptions(run.state.definition, metadata)
    .some((subscription) => codeHostingRegistry.isDeliveryEvent(subscription))
}

/** The given streams whose flow rests on its pull request. One read of runs and stream metadata. */
export async function pullRequestRestingStreamIds(store: DbHandle, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set()
  const rows = await store
    .select({
      id: workStreams.id,
      metadata: workStreams.metadata,
      activated: workStreamFlowRuns.activated,
      state: workStreamFlowRuns.state,
    })
    .from(workStreamFlowRuns)
    .innerJoin(workStreams, eq(workStreams.id, workStreamFlowRuns.workStreamId))
    .where(
      and(
        inArray(workStreamFlowRuns.workStreamId, ids),
        eq(workStreamFlowRuns.activated, true),
        sql`${workStreamFlowRuns.state}->>'status' = 'completion-ready'`
      )
    )
  return new Set(rows.filter((row) => restsOnPullRequest(row, row.metadata)).map((row) => row.id))
}
