import { describe, expect, test } from 'bun:test'
import { GitHubPrEventPoller } from './event-poller'
import { GitHubCatchUpPoller, type GitHubCatchUpConfig } from './catch-up-poller'
import { isNews } from './webhook-catch-up'
import type { ObservedChange } from './overtaken'

const since = '2026-12-25T01:00:00.000Z'
const before = '2026-12-25T00:30:00Z'
const after = '2026-12-25T01:30:00Z'
const user = { id: 2, login: 'ann', type: 'User' }
const me = { id: 3, login: 'me', type: 'User' }
const repository = { id: 10, full_name: 'acme/widgets' }

describe('GitHubCatchUpPoller', () => {
  const connection = {
    id: 'c',
    squadId: 's',
    providerKey: 'github',
    adapterVersion: 1,
    configuration: { kind: 'webhook-catch-up', owner: 'acme', repo: 'widgets', since } as GitHubCatchUpConfig,
  }
  const pull = (number: number, extra: object = {}) => ({
    id: number * 10,
    number,
    user,
    state: 'open',
    created_at: before,
    updated_at: after,
    requested_reviewers: [],
    requested_teams: [],
    ...extra,
  })

  test('finds opened pull requests, requests that still stand and issue comments since the gap began', async () => {
    const requests: string[] = []
    const bodies: Record<string, unknown> = {
      '/repos/acme/widgets': repository,
      '/repos/acme/widgets/pulls': [
        pull(1, { created_at: after }),
        pull(2, { requested_reviewers: [me] }),
        pull(3),
        pull(4, { created_at: after, updated_at: before }),
      ],
      '/repos/acme/widgets/issues/events': [
        {
          id: 93,
          event: 'review_requested',
          created_at: after,
          issue: { number: 3 },
          requested_reviewer: me,
          actor: user,
        },
        {
          id: 92,
          event: 'review_requested',
          created_at: after,
          issue: { number: 2 },
          requested_reviewer: me,
          actor: user,
        },
        { id: 91, event: 'review_requested', created_at: before, issue: { number: 2 }, requested_reviewer: me },
      ],
      '/repos/acme/widgets/issues/comments': [
        {
          id: 51,
          user,
          body: 'on an issue',
          created_at: after,
          updated_at: after,
          html_url: 'https://github.com/acme/widgets/issues/8#issuecomment-51',
        },
        {
          id: 52,
          user,
          body: 'on a pull request',
          created_at: after,
          updated_at: after,
          html_url: 'https://github.com/acme/widgets/pull/2#issuecomment-52',
        },
      ],
      '/repos/acme/widgets/issues/8': { id: 80, number: 8, title: 'Issue', user },
    }
    const poller = new GitHubCatchUpPoller(
      async () => 'token',
      async (input) => {
        const url = new URL(input)
        requests.push(url.pathname)
        return new Response(JSON.stringify(bodies[url.pathname]))
      }
    )
    const result = await poller.poll(connection, null)
    expect(result.events.map((event) => event.payload)).toMatchObject([
      { action: 'opened', number: 1, repository },
      {
        action: 'review_requested',
        number: 2,
        requested_reviewer: me,
        sender: user,
        pull_request: { updated_at: after },
      },
      { action: 'created', issue: { number: 8 }, comment: { id: 51 } },
    ])
    expect(result.events).toHaveLength(3)
    expect(requests).toHaveLength(5)
    expect(result.budgetUnitsConsumed).toBe(5)
  })

  test('pages are bounded', async () => {
    let requests = 0
    const poller = new GitHubCatchUpPoller(
      async () => 'token',
      async (input) => {
        requests++
        const { pathname } = new URL(input)
        if (pathname === '/repos/acme/widgets') return new Response(JSON.stringify(repository))
        const body = Array.from({ length: 100 }, (_, index) => ({ id: index, created_at: before, updated_at: after }))
        if (pathname.endsWith('/issues/events')) for (const item of body) item.created_at = after
        return new Response(JSON.stringify(body), { headers: { link: '<https://api.github.com/x>; rel="next"' } })
      }
    )
    await poller.poll(connection, null)
    expect(requests).toBe(10)
  })
})

test('a watched pull request without a cursor reports only what happened since the gap began', async () => {
  const comment = (id: number, created: string) => ({
    id,
    user,
    body: `${id}`,
    created_at: created,
    updated_at: created,
  })
  const pullRequest = {
    id: 70,
    number: 7,
    state: 'open',
    merged: false,
    user,
    head: { sha: 'b'.repeat(40) },
    base: { repo: repository },
    updated_at: after,
  }
  const poller = (pull: object) =>
    new GitHubPrEventPoller({
      resolveCredential: async () => 'token',
      fetch: async (input) => {
        const { pathname } = new URL(input)
        const body = pathname.endsWith('/pulls/7')
          ? pull
          : pathname.endsWith('/issues/7')
            ? { id: 71, number: 7 }
            : pathname.endsWith('/issues/7/comments')
              ? [comment(1, before), comment(2, after)]
              : pathname.endsWith('/pulls/7/reviews')
                ? [
                    { id: 3, user, state: 'APPROVED', body: '', submitted_at: before },
                    { id: 4, user, state: 'CHANGES_REQUESTED', body: 'no', submitted_at: after },
                    { id: 5, user, state: 'DISMISSED', body: '', submitted_at: before },
                  ]
                : []
        return new Response(JSON.stringify(body), { headers: { date: 'Fri, 25 Dec 2026 02:00:00 GMT' } })
      },
    })
  const connection = {
    id: 'c',
    squadId: 's',
    providerKey: 'github',
    adapterVersion: 1,
    configuration: { owner: 'acme', repo: 'widgets', number: 7, catchUpSince: since },
  }
  const summary = async (pull: object) =>
    (await poller(pull).poll(connection, null)).events.map((event) => {
      const payload = event.payload as Record<string, any>
      return [event.type, payload.action, (payload.review ?? payload.comment)?.id]
    })
  const feedback = [
    ['issue_comment', 'created', 2],
    ['pull_request_review', 'submitted', 4],
    ['pull_request_review', 'dismissed', 5],
  ]
  expect(await summary(pullRequest)).toEqual([['pull_request', 'synchronize', undefined], ...feedback])
  expect(await summary({ ...pullRequest, state: 'closed', closed_at: after })).toEqual([
    ['pull_request', 'closed', undefined],
    ...feedback,
  ])
  expect(await summary({ ...pullRequest, state: 'closed', closed_at: before })).toEqual(feedback)
})

test('isNews drops what was already recorded', () => {
  const change = (action: string, extra: Partial<ObservedChange> = {}): ObservedChange => ({
    output: 'pull_request.updated',
    action,
    at: 1_000_000,
    actor: '',
    assignee: '',
    reviewer: '',
    team: '',
    label: '',
    eventKey: '',
    readBack: false,
    headSha: '',
    nativeId: '',
    ...extra,
  })
  expect(isNews(change('opened'), [])).toBe(true)
  expect(isNews(change('opened'), [change('opened', { at: 5 })])).toBe(false)
  // A head seen with any event is not a missed push, and no record at all proves nothing.
  expect(isNews(change('synchronize', { headSha: 'b' }), [change('opened', { headSha: 'a' })])).toBe(true)
  expect(isNews(change('synchronize', { headSha: 'a' }), [change('labeled', { headSha: 'a' })])).toBe(false)
  expect(isNews(change('synchronize', { headSha: 'a' }), [])).toBe(false)
  // A CI notice names the commit although its push was never received.
  const notice = change('finished', { output: 'pull_request.checks_reported', headSha: 'b' })
  expect(isNews(change('synchronize', { headSha: 'b' }), [notice, change('opened', { headSha: 'a' })])).toBe(true)
  const request = (at: number, reviewer = 'me') => change('review_requested', { at, reviewer })
  expect(isNews(request(1_000_000), [request(1_002_000)])).toBe(false)
  expect(isNews(request(1_000_000), [request(100), request(1_000_000, 'you')])).toBe(true)
  expect(isNews(change('closed'), [change('closed')])).toBe(false)
  expect(isNews(change('closed'), [change('closed', { at: 5 })])).toBe(true)
})
