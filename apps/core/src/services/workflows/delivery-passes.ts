import { and, eq, sql } from 'drizzle-orm'
import { primaryDeliveryPullRequest, readDeliveryState, trackedResourceKey, type WorkflowRun } from '@ficus/shared'
import { workStreamFlowRuns, type DbTx, type db } from '../../db'
import { readStreamGitTarget } from '../work-streams/review-changes-store'
import { readReviewHead, resolveReviewHead } from '../work-streams/review-changes'
import { squadRepositoryExec } from './local-merge'

/**
 * Which pass a delivery pull request delivered.
 *
 * A reopened stream keeps its binding, so the pull request that delivered an earlier pass stays
 * bound and merged. Only a delivery of the current pass may finish it. A pull request delivered an
 * earlier pass when the reopen recorded it as settled (`settledDeliveries`), or when the code host
 * says it merged or closed before the latest reopen (`reopenedAt`): a stream canceled with its pull
 * request open, merged anyway and then reopened has nothing settled at the reopen.
 *
 * A merged settlement is permanent. A closed one lasts only while the pull request stays closed:
 * reopened on the code host (and perhaps merged since), it is the current pass's again.
 */

type SettledDelivery = NonNullable<WorkflowRun['settledDeliveries']>[number]
type DeliveryEnd = 'open' | 'merged' | 'closed'

/** Whether a settlement still holds, given what is now known about its pull request. */
function stillSettled(entry: SettledDelivery, now: DeliveryEnd | undefined) {
  return entry.state === 'merged' || now === undefined || now === 'closed'
}

/**
 * The keys of the pull requests an earlier pass settled. With the stream metadata, a closed
 * settlement whose pull request has since been observed open or merged no longer counts.
 */
export function settledDeliveryKeys(state: Pick<WorkflowRun, 'settledDeliveries'>, metadata?: unknown) {
  const observed = metadata === undefined ? {} : readDeliveryState(metadata).pullRequests
  return new Set(
    (state.settledDeliveries ?? [])
      .filter((entry) => stillSettled(entry, observed[entry.key]?.state))
      .map((entry) => entry.key)
  )
}

/** Whether a pull request the code host lists now is one an earlier pass settled. */
export function settledCandidate(
  state: Pick<WorkflowRun, 'settledDeliveries'>,
  key: string,
  candidate: { merged: boolean; state: string }
) {
  const entry = state.settledDeliveries?.find((settled) => settled.key === key)
  return !!entry && stillSettled(entry, liveEnd(candidate))
}

function liveEnd(live: { merged: boolean; state?: string; closed?: boolean }): DeliveryEnd {
  if (live.merged) return 'merged'
  return live.state === 'open' || live.closed === false ? 'open' : 'closed'
}

/** The key of a pull request bound as `codeHost.changeRequest`, in the form delivery state uses. */
export function changeRequestKey(reference: { integration: string; repository: string }, number: number) {
  return trackedResourceKey({ ...reference, kind: 'pull_request', number })
}

/** The primary delivery pull request's key when an earlier pass settled it. */
export function settledPrimaryKey(state: Pick<WorkflowRun, 'settledDeliveries'>, metadata: unknown) {
  const primary = primaryDeliveryPullRequest(metadata)
  return primary && settledDeliveryKeys(state, metadata).has(primary.key) ? primary.key : undefined
}

/**
 * Whether a pull request from the stream's branch may replace the settled one it is bound to: one
 * that is open, or one that merged and is newer than the settled one. An older merged pull request
 * the stream never bound (a late review on it, say) is not this pass's delivery. A stream reopened
 * before Core recorded `reopenedAt` cannot date a merge against its reopen, so it takes only an
 * open one; a merged one stays for a person to bind.
 */
export function mayReplaceSettled(
  state: Pick<WorkflowRun, 'reopenedAt'>,
  replaced: number,
  candidate: { number: number; merged: boolean; state: string }
) {
  if (!candidate.merged) return candidate.state === 'open'
  return candidate.number > replaced && !!state.reopenedAt
}

/**
 * Whether the pull request under `key` delivered an earlier pass: settled at a reopen, or merged
 * (closed, when it did not merge) before the latest reopen according to the code host's live answer.
 * The code host reports whole seconds, so the reopen is compared at that resolution too: a merge in
 * the same second as the reopen counts as this pass's.
 */
export function deliveredEarlierPass(
  state: Pick<WorkflowRun, 'settledDeliveries' | 'reopenedAt'>,
  key: string,
  live?: { merged: boolean; closed?: boolean; mergedAt?: string; closedAt?: string }
) {
  const entry = state.settledDeliveries?.find((settled) => settled.key === key)
  if (entry && stillSettled(entry, live ? liveEnd(live) : undefined)) return true
  const reopenedAt = state.reopenedAt ? Math.floor(Date.parse(state.reopenedAt) / 1000) * 1000 : NaN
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

/** How long a submitted result waits for its branch head before it is recorded without one. */
export const SUBMITTED_HEAD_TIMEOUT_MS = 5_000

/**
 * The head a result was submitted at, or why none was read (logged by the caller). `expected` marks
 * a skip that is normal operation, such as a stream with no repository, logged at debug; anything
 * else (a runtime that did not answer, git printing no commit) is worth a warning.
 */
export type SubmittedHead = { head: string } | { skipped: string; expected?: true }

/**
 * `git rev-parse --verify --quiet` exits 1 and prints nothing for a ref that does not exist; every
 * runtime reports that as this message, with nothing after it.
 */
const MISSING_REF = /^Command failed with exit code 1:?$/

/**
 * An exec failure as one short line for a log: credentials in URLs and token-shaped strings are
 * redacted. The runtimes put only the exit code and the command's output in the message.
 */
export function execErrorText(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1<redacted>@')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '<redacted>')
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <redacted>')
  return (text.length > 300 ? `${text.slice(0, 300)}…` : text) || 'no error message'
}

/**
 * The branch head an agent submits its result at, recorded on the attempt so a review's approval
 * names the exact commit it covers (`ficus pr merge` checks it). Best effort and bounded: a stream
 * with no git target reads nothing, and a slow or unavailable runtime records no head rather than
 * delaying the result; a missing head never approves anything. When no head is read, `skipped`
 * says why.
 */
export async function readSubmittedHead(
  id: string,
  stream: { metadata: unknown; squadId: string },
  timeoutMs = SUBMITTED_HEAD_TIMEOUT_MS
): Promise<SubmittedHead> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<SubmittedHead>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve({ skipped: `the squad runtime did not answer within ${timeoutMs} ms` })
    }, timeoutMs)
  })
  const read = (async (): Promise<SubmittedHead> => {
    const target = await readStreamGitTarget(id, stream.metadata)
    if (!(target.repository && target.branch) && !target.worktree)
      return { skipped: 'the stream has no git target (no repository and branch, and no worktree)', expected: true }
    const { exec } = await squadRepositoryExec(stream.squadId)
    if (controller.signal.aborted) return { skipped: 'the squad runtime did not answer in time' }
    const read = await readReviewHead(exec, target, controller.signal)
    if (read.head) return { head: read.head }
    // A missing ref and a runtime that dropped the command both fail the read: the error says which.
    const where = read.misses.map(({ place, error }) => {
      const label =
        place === 'branch' ? `branch ${target.branch} in ${target.repository}` : `HEAD of worktree ${target.worktree}`
      if (error === undefined) return label
      const text = execErrorText(error)
      return MISSING_REF.test(text) ? `${label} (the ref does not exist)` : `${label} (the read failed: ${text})`
    })
    return { skipped: `git printed no commit for ${where.join(' or ')}` }
  })().catch((error: unknown): SubmittedHead => ({
    skipped: `the head could not be read: ${execErrorText(error)}`,
  }))
  try {
    return await Promise.race([read, timeout])
  } finally {
    clearTimeout(timer)
  }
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
