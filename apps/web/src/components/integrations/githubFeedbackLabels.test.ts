import { expect, test } from 'bun:test'
import type { GitHubFeedbackScreening } from '@ficus/shared'
import { eventTitle, kindLabel, reasonLabel, screeningLabel } from './githubFeedbackLabels'

test('holds that are not about author trust never claim the author is untrusted', () => {
  for (const reason of [
    'unknown_editor',
    'ambiguous_observation',
    'stale_observation',
    'source_unverified',
    'parent_content_stale',
  ]) {
    const label = reasonLabel(reason)!
    expect(label).not.toBe(reason)
    expect(label).not.toMatch(/not trusted/i)
  }
  expect(reasonLabel('untrusted_author')).toMatch(/not trusted/)
  // A trusted author's content edited by someone untrusted names the editor, not the author.
  expect(reasonLabel('untrusted_editor')).toMatch(/^Edited by someone who is not trusted/)
  expect(kindLabel({ objectKind: 'action' })).toBe('Issue or pull request action')
})

test('a review dismissal is titled as a dismissal of whose review, by whom, never as a review', () => {
  const dismisser = { accountId: '33', login: 'outsider', accountType: 'User' as const }
  const dismissal = {
    reviewer: 'noahsaso',
    previousState: 'approved',
    commitId: 'c'.repeat(40),
    byPush: false,
    hasMessage: true,
    verified: true,
  }
  const row = { objectKind: 'review' as const, author: dismisser, dismissal }
  expect(eventTitle(row)).toBe('Approval by @noahsaso dismissed by @outsider')
  expect(kindLabel(row)).toBe('Review dismissal')
  expect(eventTitle({ ...row, dismissal: { ...dismissal, byPush: true, hasMessage: false } })).toBe(
    'Approval by @noahsaso dismissed by GitHub after a push'
  )
  expect(eventTitle({ ...row, author: null, dismissal: { ...dismissal, previousState: null, verified: false } })).toBe(
    'Review by @noahsaso dismissed by someone Ficus could not verify'
  )
  expect(eventTitle({ ...row, dismissal: { ...dismissal, previousState: 'changes_requested' } })).toBe(
    'Change request by @noahsaso dismissed by @outsider'
  )
  // Every other event keeps its kind-and-author title.
  expect(eventTitle({ objectKind: 'review', author: dismisser, dismissal: null })).toBe('Review by @outsider')
  for (const reason of ['dismissal_unverified', 'dismissed_by_push', 'legacy_dismissal'])
    expect(reasonLabel(reason)).toMatch(/dismiss/i)
})

test('decision model verdicts read as one line, leading with the strongest signal', () => {
  const base: GitHubFeedbackScreening = {
    state: 'held',
    outcome: 'unsafe',
    instructsAgent: null,
    intent: null,
    intentConfidence: null,
    providerId: 'p',
    model: 'm',
    screenedAt: null,
  }
  const label = (patch: Partial<GitHubFeedbackScreening>) => screeningLabel({ ...base, ...patch })
  expect(screeningLabel(null)).toBeNull()
  expect(label({ state: 'running', outcome: null })).toBe('Decision model: screening…')
  expect(label({ instructsAgent: 0.94, intent: 'malicious', intentConfidence: 0.8 })).toBe(
    'Decision model: likely prompt injection, 94%'
  )
  expect(label({ instructsAgent: 0.1, intent: 'malicious', intentConfidence: 0.88 })).toBe(
    'Decision model: likely malicious, 88%'
  )
  expect(label({ instructsAgent: 0.1, intent: 'suspicious', intentConfidence: 0.6 })).toBe(
    'Decision model: suspicious, 60%'
  )
  expect(label({ outcome: 'uncertain', instructsAgent: 0.1, intent: 'benign', intentConfidence: 0.55 })).toBe(
    'Decision model: not confident it’s safe (benign, 55%)'
  )
  expect(
    label({ state: 'passed', outcome: 'safe', instructsAgent: 0.01, intent: 'benign', intentConfidence: 0.97 })
  ).toBe('Decision model: likely safe, 97%')
  expect(label({ outcome: 'unavailable' })).toBe('Decision model: didn’t answer')
  expect(label({ state: 'queued', outcome: 'unavailable' })).toBe('Decision model: didn’t answer; trying again')
  expect(label({ outcome: 'unconfigured' })).toBe('Decision model: none set up')
  expect(label({ outcome: 'too_long' })).toBe('Decision model: too long to screen')
  expect(label({ outcome: 'skipped' })).toBe('Decision model: not screened')
  expect(label({ outcome: 'source_unavailable' })).toContain('can’t read this any more')
  expect(reasonLabel('decision_model_allowed')).toMatch(/decision model/i)
})
