import { describe, expect, test } from 'bun:test'
import { isOvertaken, type ObservedChange } from './overtaken'

const change = (output: string, action: string, at: number, extra: Partial<ObservedChange> = {}): ObservedChange => ({
  output,
  action,
  at,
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
const closed = (at: number) => change('pull_request.closed', 'closed', at)
const merged = (at: number) => change('pull_request.merged', 'closed', at)
const reopened = (at: number) => change('pull_request.updated', 'reopened', at)
const push = (at: number, headSha: string) => change('pull_request.updated', 'synchronize', at, { headSha })
const ci = (at: number, headSha: string) => change('pull_request.ci_completed', 'completed', at, { headSha })
const label = (at: number, action: string, name: string) => change('issue.updated', action, at, { label: name })
const request = (at: number, reviewer: string) =>
  change('pull_request.review_requested', 'review_requested', at, { reviewer })

describe('isOvertaken', () => {
  test.each([
    ['a close that was reopened', closed(1), [reopened(2)], true],
    ['a reopening that was closed again', reopened(1), [closed(2)], true],
    ['a close with only an earlier reopening', closed(3), [reopened(2)], false],
    ['a close that is still the latest', closed(1), [push(2, 'b')], false],
    ['a merge, whatever follows', merged(1), [closed(2), reopened(3)], false],
    ['a push before a newer one', push(1, 'a'), [push(2, 'b')], true],
    [
      'a push that is still the head',
      push(1, 'a'),
      [change('pull_request.updated', 'labeled', 2, { headSha: 'a' })],
      false,
    ],
    ['a push when only CI names another commit', push(1, 'b'), [ci(2, 'a')], false],
    ['CI of a commit that was replaced', ci(1, 'a'), [push(2, 'b')], true],
    ['CI that finished after the push that replaced its commit', ci(3, 'a'), [push(2, 'b')], false],
    ['a review request on a merged pull request', request(1, 'me'), [merged(2)], true],
    [
      'a review request already answered',
      request(1, 'me'),
      [change('pull_request.reviewed', 'submitted', 2, { actor: 'me' })],
      true,
    ],
    [
      'a review request answered by somebody else',
      request(1, 'me'),
      [change('pull_request.reviewed', 'submitted', 2, { actor: 'you' })],
      false,
    ],
    [
      'a withdrawn review request',
      request(1, 'me'),
      [change('pull_request.updated', 'review_request_removed', 2, { reviewer: 'me' })],
      true,
    ],
    ['a review request with nothing newer', request(2, 'me'), [push(1, 'a')], false],
    [
      'an assignment that was removed',
      change('issue.assigned', 'assigned', 1, { assignee: 'me' }),
      [change('issue.unassigned', 'unassigned', 2, { assignee: 'me' })],
      true,
    ],
    [
      'an assignment when another one was removed',
      change('issue.assigned', 'assigned', 1, { assignee: 'me' }),
      [change('issue.unassigned', 'unassigned', 2, { assignee: 'you' })],
      false,
    ],
    [
      'an assignment on a closed issue',
      change('issue.assigned', 'assigned', 1, { assignee: 'me' }),
      [change('issue.updated', 'closed', 2)],
      true,
    ],
    ['a label that was removed', label(1, 'labeled', 'bug'), [label(2, 'unlabeled', 'bug')], true],
    ['a removed label that was added again', label(1, 'unlabeled', 'bug'), [label(2, 'labeled', 'bug')], true],
    ['a label when another one was removed', label(1, 'labeled', 'bug'), [label(2, 'unlabeled', 'docs')], false],
    ['a label recorded without its name', label(1, 'labeled', ''), [label(2, 'unlabeled', '')], false],
  ] as Array<[string, ObservedChange, ObservedChange[], boolean]>)('%s', (_name, event, others, expected) => {
    expect(isOvertaken(event, others)).toBe(expected)
  })

  test('never silences what a person wrote', () => {
    const newer = [push(2, 'b'), merged(3), change('pull_request.reviewed', 'submitted', 4, { actor: 'ann' })]
    for (const written of [
      change('pull_request.reviewed', 'submitted', 1, { actor: 'ann', headSha: 'a' }),
      change('pull_request.reviewed', 'dismissed', 1, { actor: 'ann' }),
      change('pull_request.comment', 'created', 1),
      change('pull_request.review_comment', 'created', 1),
      change('issue.comment', 'edited', 1),
      change('pull_request.updated', 'opened', 1, { headSha: 'a' }),
      change('issue.updated', 'edited', 1),
    ])
      expect(isOvertaken(written, newer)).toBe(false)
  })
})
