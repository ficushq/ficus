import { and, eq, sql } from 'drizzle-orm'
import { primaryDeliveryPullRequest, trackedResourceKey, type WorkflowRun } from '@ficus/shared'
import { workStreamFlowRuns, type DbTx, type db } from '../../db'
import { readStreamGitTarget } from '../work-streams/review-changes-store'
import { resolveReviewHead } from '../work-streams/review-changes'
import { squadRepositoryExec } from './local-merge'

/**
 * Which pass a delivery pull request delivered.
 *
 * A reopened stream keeps its binding, so the pull request that delivered an earlier pass stays
 * bound and merged. Only a delivery of the current pass may finish it. A pull request delivered an
 * earlier pass when the reopen recorded it as settled (`settledDeliveries`), or when the code host
 * says it merged or closed before the latest reopen (`reopenedAt`): a stream canceled with its pull
 * request open, merged anyway and then reopened has nothing settled at the reopen.
 */

type SettledDelivery = NonNullable<WorkflowRun['settledDeliveries']>[number]

export function settledDeliveryKeys(state: Pick<WorkflowRun, 'settledDeliveries'>) {
  return new Set((state.settledDeliveries ?? []).map((entry) => entry.key))
}

/** The key of a pull request bound as `codeHost.changeRequest`, in the form delivery state uses. */
export function changeRequestKey(reference: { integration: string; repository: string }, number: number) {
  return trackedResourceKey({ ...reference, kind: 'pull_request', number })
}

/** The primary delivery pull request's key when an earlier pass settled it. */
export function settledPrimaryKey(state: Pick<WorkflowRun, 'settledDeliveries'>, metadata: unknown) {
  const primary = primaryDeliveryPullRequest(metadata)
  return primary && settledDeliveryKeys(state).has(primary.key) ? primary.key : undefined
}

/**
 * Whether the pull request under `key` delivered an earlier pass: settled at a reopen, or merged
 * (closed, when it did not merge) before the latest reopen according to the code host's live answer.
 */
export function deliveredEarlierPass(
  state: Pick<WorkflowRun, 'settledDeliveries' | 'reopenedAt'>,
  key: string,
  live?: { merged: boolean; mergedAt?: string; closedAt?: string }
) {
  if (settledDeliveryKeys(state).has(key)) return true
  const reopenedAt = state.reopenedAt ? Date.parse(state.reopenedAt) : NaN
  const endedAt = Date.parse((live?.merged ? live.mergedAt : live?.closedAt) ?? '')
  return Number.isFinite(reopenedAt) && Number.isFinite(endedAt) && endedAt < reopenedAt
}

/**
 * Record on the flow run that a pull request delivered an earlier pass, found only by the live
 * check. Atomic, version-guarded and idempotent; it does not change the flow version.
 */
export async function recordSettledDelivery(
  store: DbTx | typeof db,
  workStreamId: string,
  version: number,
  entry: SettledDelivery
) {
  await store
    .update(workStreamFlowRuns)
    .set({
      state: sql`jsonb_set(${workStreamFlowRuns.state}, '{settledDeliveries}', coalesce(${workStreamFlowRuns.state}->'settledDeliveries', '[]'::jsonb) || ${JSON.stringify([entry])}::jsonb)`,
    })
    .where(
      and(
        eq(workStreamFlowRuns.workStreamId, workStreamId),
        eq(workStreamFlowRuns.version, version),
        sql`not coalesce(${workStreamFlowRuns.state}->'settledDeliveries', '[]'::jsonb) @> ${JSON.stringify([{ key: entry.key }])}::jsonb`
      )
    )
}

/** The stream's branch head read in the squad runtime, or undefined when it cannot be read. */
export async function readStreamHead(id: string, stream: { metadata: unknown; squadId: string }) {
  try {
    const target = await readStreamGitTarget(id, stream.metadata)
    const { exec } = await squadRepositoryExec(stream.squadId)
    return await resolveReviewHead(exec, target)
  } catch {
    return undefined
  }
}
