import type { integrationOutputEvents, githubFeedbackRevisions, inbox } from '../../../db'
import { AsyncLocalStorage } from 'node:async_hooks'
import { githubContentHash } from './feedback-envelope'
import { readCurrentGitHubFeedback } from './feedback-provider'
import type { GitHubEditorVerification, GitHubFeedbackContent, GitHubReviewDismissal } from '@ficus/shared'
import { verifyGitHubOutputResource } from './feedback-resource'
import { readGitHubEditorVerification, type GitHubEditHistoryTarget } from './feedback-edit-history'
import { readGitHubReviewDismissal, type GitHubDismissalTarget } from './feedback-dismissal'
import { GitHubApiUnavailableError } from '../../github/api-client'

/** One budget is inherited by every await/queue/release nested in a root reconcile pass. */
export interface GitHubOutputPass {
  /** Candidate attempts, including repeats/cache hits, independently of preparation dedupe. */
  work: number
  lookaheadRows: number
  lookaheadQueries: number
  events: Set<string>
  bodyRows: number
  bodies: Map<string, typeof integrationOutputEvents.$inferSelect>
  inboxBodies: Map<string, typeof inbox.$inferSelect>
  ordinary?: Map<string, string[]>
  revisions: Map<string, typeof githubFeedbackRevisions.$inferSelect>
  current: Map<string, Promise<{ contentHash: string } | null>>
  editHistory?: Map<string, Promise<GitHubEditorVerification | null>>
  dismissals?: Map<string, Promise<GitHubReviewDismissal | null>>
  resources: number
  deliveries?: Map<string, Array<{ eventId: string; deliveryId: string; together: boolean }>>
  native: Map<
    string,
    Promise<{ repositoryAuthorized: boolean; nativeAuthorized: boolean; unavailable?: true; checkedAt: Date }>
  >
}
const passes = new AsyncLocalStorage<GitHubOutputPass>()
export const githubOutputPass = () => passes.getStore()
export async function withGitHubOutputPass<T>(work: () => Promise<T>): Promise<T> {
  return passes.getStore()
    ? work()
    : passes.run(
        {
          work: 0,
          lookaheadRows: 0,
          lookaheadQueries: 0,
          events: new Set(),
          bodyRows: 0,
          bodies: new Map(),
          revisions: new Map(),
          inboxBodies: new Map(),
          resources: 0,
          native: new Map(),
          current: new Map(),
        },
        work
      )
}

export const GITHUB_PASS_READ_LIMIT = 25
export const GITHUB_PASS_RESOURCE_LIMIT = 8
export const GITHUB_PASS_PROVIDER_CALL_LIMIT = 24

/** Full images this pass may still read. Unlimited outside a pass. */
export function githubBodiesLeft(): number {
  const pass = githubOutputPass()
  return pass ? GITHUB_PASS_READ_LIMIT - pass.bodyRows : Number.POSITIVE_INFINITY
}

/**
 * Whether the pass may have refused a candidate for lack of room rather than because of the candidate.
 * One candidate reads up to three images (itself, its source and its revision).
 */
export function githubPassUsedUp(): boolean {
  const pass = githubOutputPass()
  return (
    !!pass &&
    (githubBodiesLeft() < 3 ||
      pass.resources >= GITHUB_PASS_RESOURCE_LIMIT ||
      pass.events.size >= GITHUB_PASS_READ_LIMIT)
  )
}

/** Reserve before reading/preparing; exhausted work waits for the next pass, never stale proof. */
export function reserveGitHubEvent(id: string): boolean {
  const pass = githubOutputPass()
  if (!pass) throw new Error('github_pass_required')
  if (pass.events.has(id)) return true
  if (pass.events.size >= GITHUB_PASS_READ_LIMIT) return false
  pass.events.add(id)
  return true
}

/** Dedupe exact source/material snapshots (including negative results). Three fixed endpoints max. */
export async function readGitHubResource(source: Parameters<typeof verifyGitHubOutputResource>[0]) {
  const pass = githubOutputPass()
  if (!pass) throw new Error('github_pass_required')
  const key = githubContentHash([source.authority, source.fact])
  const existing = pass.native.get(key)
  if (existing) return existing
  if (pass.resources >= GITHUB_PASS_RESOURCE_LIMIT) return null
  pass.resources++
  const read = verifyGitHubOutputResource(source).then((result) => ({ ...result, checkedAt: new Date() }))
  pass.native.set(key, read)
  return read
}

/** Conflict/current-version witnesses are provider work too, never a hidden extra read budget. */
export async function readGitHubCurrent(
  source: Parameters<typeof readCurrentGitHubFeedback>[0],
  content: GitHubFeedbackContent
) {
  const pass = githubOutputPass()
  if (!pass) throw new Error('github_pass_required')
  const key = githubContentHash([source.authority, content])
  const known = pass.current.get(key)
  if (known) return known
  if (pass.resources >= GITHUB_PASS_RESOURCE_LIMIT) return null
  pass.resources++ // two fixed assigned endpoints, conservatively reserve the three-call unit
  const read = readCurrentGitHubFeedback(source, content)
  pass.current.set(key, read)
  return read
}

/**
 * Edit-history reads share the same per-pass provider budget (one GraphQL query each). An exhausted
 * budget defers the capture to a later pass; it never decides the content without its history.
 */
export async function readGitHubEditHistory(
  source: { authority: Parameters<typeof readGitHubEditorVerification>[0] },
  target: GitHubEditHistoryTarget
): Promise<GitHubEditorVerification | null> {
  const pass = githubOutputPass()
  if (!pass) throw new Error('github_pass_required')
  const cache = (pass.editHistory ??= new Map())
  const key = githubContentHash([source.authority, target])
  const known = cache.get(key)
  if (known) return known
  if (pass.resources >= GITHUB_PASS_RESOURCE_LIMIT) throw new GitHubApiUnavailableError('pass_budget')
  pass.resources++
  const read = readGitHubEditorVerification(source.authority, target)
  cache.set(key, read)
  return read
}

/**
 * Review-dismissal reads share the same per-pass provider budget (one GraphQL query each). An
 * exhausted budget defers the capture to a later pass; it never decides a dismissal unread.
 */
export async function readGitHubDismissal(
  source: { authority: Parameters<typeof readGitHubReviewDismissal>[0] },
  target: GitHubDismissalTarget
): Promise<GitHubReviewDismissal | null> {
  const pass = githubOutputPass()
  if (!pass) throw new Error('github_pass_required')
  const cache = (pass.dismissals ??= new Map())
  const key = githubContentHash([source.authority, target])
  const known = cache.get(key)
  if (known) return known
  if (pass.resources >= GITHUB_PASS_RESOURCE_LIMIT) throw new GitHubApiUnavailableError('pass_budget')
  pass.resources++
  const read = readGitHubReviewDismissal(source.authority, target)
  cache.set(key, read)
  return read
}

/** Scope only payload/predicate/preparation work for ONE candidate. A separate effect attempt
 * (even nested, even the same cached event) must use withGitHubCandidate again. Never cache access.
 */
const candidateScopes = new AsyncLocalStorage<GitHubOutputPass>()
export async function withGitHubCandidate<T>(work: () => Promise<T>, withheld: T): Promise<T> {
  const pass = githubOutputPass()
  if (!pass) throw new Error('github_pass_required')
  if (pass.work >= GITHUB_PASS_READ_LIMIT) return withheld
  pass.work++ // BEFORE predicates, cache lookups, source reads, or effects
  return candidateScopes.run(pass, work)
}

/** Nested source/payload/authority checks are part of the already charged candidate, not new
 * candidates. Standalone entry points still charge every call; distinct-ID sets are not WORK.
 */
export async function inGitHubCandidate<T>(work: () => Promise<T>, withheld: T): Promise<T> {
  return candidateScopes.getStore() === githubOutputPass() && githubOutputPass()
    ? work()
    : withGitHubCandidate(work, withheld)
}

/** Bounded ID-only lookahead: <=100 requested rows, <=12 selection queries per pass. Charging
 * requested LIMIT (not merely returned rows) also bounds empty/blocked per-stream probes. No
 * selection runs after work exhaustion. Point equality/authority reads are not lookahead.
 */
export function reserveGitHubLookahead(maximum: number): number {
  const pass = githubOutputPass()
  if (!pass) throw new Error('github_pass_required')
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > 100) throw new Error('invalid_github_lookahead')
  if (pass.work >= GITHUB_PASS_READ_LIMIT || pass.lookaheadQueries >= 12) return 0
  const limit = Math.min(maximum, 100 - pass.lookaheadRows, GITHUB_PASS_READ_LIMIT - pass.work)
  if (!limit) return 0
  pass.lookaheadQueries++
  pass.lookaheadRows += limit
  return limit
}
