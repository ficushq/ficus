import { afterAll, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db, integrationEventPollingCursors } from '../../../db'
import { checksChangedBy, nudgeGitHubChecks } from './checks-nudge'
import { prChecksResourceKey } from './pr-checks'
import { githubOutputAdapter } from '../outputs/github'
import { publishGitHubWebhookOutputs } from './ingress'

const head = 'c'.repeat(40)
const event = (type: string, payload: Record<string, unknown>, repository = 'Acme/Widgets') => ({
  type,
  payload: { repository: { full_name: repository }, ...payload },
})

test('only events that can change the checks on a commit bring an observation forward', () => {
  const run = { head_sha: head, pull_requests: [{ number: 7 }] }
  expect(checksChangedBy(event('workflow_run', { action: 'completed', workflow_run: run }))).toEqual({
    repository: 'acme/widgets',
    numbers: [7],
    headSha: head,
  })
  expect(checksChangedBy(event('workflow_run', { action: 'requested', workflow_run: run }))).toBeNull()
  const check = (conclusion: string) => ({ action: 'completed', check_run: { ...run, conclusion } })
  expect(checksChangedBy(event('check_run', check('success')))).toBeNull()
  expect(checksChangedBy(event('check_run', check('failure')))?.numbers).toEqual([7])
  expect(checksChangedBy(event('status', { sha: head }))).toEqual({
    repository: 'acme/widgets',
    numbers: [],
    headSha: head,
  })
  const pull = (action: string) => event('pull_request', { action, pull_request: { number: 7 } })
  expect(checksChangedBy(pull('synchronize'))?.numbers).toEqual([7])
  expect(checksChangedBy(pull('labeled'))).toBeNull()
  expect(checksChangedBy(event('issue_comment', { action: 'created' }))).toBeNull()
  expect(checksChangedBy({ type: 'workflow_run', payload: null })).toBeNull()
})

const keys: string[] = []
async function cursor(repository: string, number: number, headSha?: string) {
  const resourceKey = prChecksResourceKey(crypto.randomUUID(), crypto.randomUUID(), repository, number)
  keys.push(resourceKey)
  const later = new Date(Date.now() + 600_000)
  await db
    .insert(integrationEventPollingCursors)
    .values({ providerKey: 'github', resourceKey, nextPollAt: later, cursor: { checks: { headSha } } })
  return async () => {
    const [row] = await db
      .select()
      .from(integrationEventPollingCursors)
      .where(eq(integrationEventPollingCursors.resourceKey, resourceKey))
    return row!.nextPollAt.getTime() < later.getTime()
  }
}
afterAll(async () => {
  for (const key of keys)
    await db.delete(integrationEventPollingCursors).where(eq(integrationEventPollingCursors.resourceKey, key))
})

test('nudges the watches of that pull request or commit in every squad, and no other', async () => {
  const repository = `acme/nudge-${crypto.randomUUID()}`
  const [mine, otherSquad, sameHead, otherPull, otherRepository] = await Promise.all([
    cursor(repository, 7),
    cursor(repository, 7),
    // A fork's workflow run names no pull request; the commit identifies the watch.
    cursor(repository, 8, head),
    cursor(repository, 9, 'd'.repeat(40)),
    cursor(`${repository}-x`, 7, head),
  ])
  const run = { head_sha: head, pull_requests: [{ number: 7 }] }
  await nudgeGitHubChecks(event('workflow_run', { action: 'completed', workflow_run: run }, repository))
  expect(await Promise.all([mine!(), otherSquad!(), sameHead!(), otherPull!(), otherRepository!()])).toEqual([
    true,
    true,
    true,
    false,
    false,
  ])
})

test('a workflow run that names no pull request publishes nothing and still brings the poll forward', async () => {
  const repository = `acme/nudge-${crypto.randomUUID()}`
  const moved = await cursor(repository, 8, head)
  const run = event(
    'workflow_run',
    { action: 'completed', workflow_run: { head_sha: head, pull_requests: [] } },
    repository
  )
  expect(githubOutputAdapter.normalize(run)).toEqual([])
  await publishGitHubWebhookOutputs(run)
  expect(await moved()).toBe(true)
})
