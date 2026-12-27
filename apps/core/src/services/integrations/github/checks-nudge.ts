import { and, eq, gt, inArray, or, sql } from 'drizzle-orm'
import { db, integrationEventPollingCursors } from '../../../db'
import { createLogger } from '../../../lib/infra/logger'
import type { VerifiedIngressEvent } from '../types'

const log = createLogger('github-checks')
const record = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {}

/** Pull request actions that bring a new head, or that make workflows run again on the same one. */
const PULL_REQUEST_ACTIONS = ['opened', 'reopened', 'synchronize', 'ready_for_review', 'edited']

/** The pull requests and head commit whose checks an event says may have changed. Pure. */
export function checksChangedBy(
  event: Pick<VerifiedIngressEvent, 'type' | 'payload'>
): { repository: string; numbers: number[]; headSha?: string } | null {
  const payload = record(event.payload)
  const repository = record(payload.repository).full_name
  if (typeof repository !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repository)) return null
  let numbers: unknown[] = []
  let headSha: unknown
  if (event.type === 'pull_request') {
    if (!PULL_REQUEST_ACTIONS.includes(payload.action)) return null
    numbers = [record(payload.pull_request).number]
  } else if (event.type === 'status') headSha = payload.sha
  else if (['workflow_run', 'check_suite', 'check_run'].includes(event.type)) {
    if (payload.action !== 'completed') return null
    const item = record(payload[event.type])
    // One finished job says little unless it failed; the end of its workflow run is its own event.
    if (event.type === 'check_run' && ['success', 'neutral', 'skipped'].includes(item.conclusion)) return null
    headSha = item.head_sha ?? record(item.check_suite).head_sha
    numbers = Array.isArray(item.pull_requests) ? item.pull_requests.map((pr: unknown) => record(pr).number) : []
  } else return null
  return {
    repository: repository.toLowerCase(),
    numbers: numbers.filter((number): number is number => Number.isSafeInteger(number) && Number(number) > 0),
    ...(typeof headSha === 'string' && /^[0-9a-f]{40}$/.test(headSha) ? { headSha } : {}),
  }
}

/** Bring forward the next observation of one watch, by its resource key. Best effort, like the nudge below. */
export async function nudgeChecksWatch(watchKey: string): Promise<void> {
  const { providerKey, resourceKey, nextPollAt } = integrationEventPollingCursors
  try {
    await db
      .update(integrationEventPollingCursors)
      .set({ nextPollAt: sql`clock_timestamp()` })
      .where(and(eq(providerKey, 'github'), eq(resourceKey, watchKey), gt(nextPollAt, sql`clock_timestamp()`)))
  } catch (error) {
    log.warn('Could not bring a checks observation forward:', error)
  }
}

/**
 * Bring forward the next observation of the checks an event concerns. A webhook only makes the poll
 * run sooner: the poll reads every check on the commit and is the one place that decides on a notice,
 * so a missed, repeated or reordered webhook can delay a notice but never lose or duplicate one. No
 * provider request, and best effort: the watch is polled on its own cadence anyway.
 */
export async function nudgeGitHubChecks(event: Pick<VerifiedIngressEvent, 'type' | 'payload'>): Promise<void> {
  const changed = checksChangedBy(event)
  if (!changed || (!changed.numbers.length && !changed.headSha)) return
  const { resourceKey, cursor, nextPollAt } = integrationEventPollingCursors
  // `<squad>:<connection>:<owner>/<repo>#<number>:pr-checks`, see prChecksResourceKey.
  const pullRequest = sql<string>`split_part(${resourceKey}, ':', 3)`
  try {
    await db
      .update(integrationEventPollingCursors)
      .set({ nextPollAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(integrationEventPollingCursors.providerKey, 'github'),
          gt(nextPollAt, sql`clock_timestamp()`),
          sql`split_part(${resourceKey}, ':', 4) = 'pr-checks'`,
          or(
            changed.numbers.length
              ? inArray(
                  pullRequest,
                  changed.numbers.map((number) => `${changed.repository}#${number}`)
                )
              : undefined,
            changed.headSha
              ? and(
                  sql`split_part(${pullRequest}, '#', 1) = ${changed.repository}`,
                  sql`${cursor}->'checks'->>'headSha' = ${changed.headSha}`
                )
              : undefined
          )
        )
      )
  } catch (error) {
    log.warn('Could not bring a checks observation forward:', error)
  }
}
