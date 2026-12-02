import { expect, test } from 'bun:test'
import {
  effectiveCompletion,
  effectiveCompletionMode,
  localMergeFallbackWarnings,
  readLocalMergeFallback,
} from './local-merge'
import { workflowCompletionSchema, type WorkflowCompletion } from './workflows'
import { WORK_STREAM_COMPLETION_MODES } from './types'

const fallback = { from: 'pr-merge', reason: 'no-github-connection', resolvedAt: '2026-12-02T00:00:00.000Z' }
const resolved = { completion: { mode: 'local-merge', localMergeFallback: fallback } }

test('local-merge is a completion mode everywhere modes are listed', () => {
  expect(workflowCompletionSchema.parse({ mode: 'local-merge' })).toEqual({ mode: 'local-merge' })
  expect(WORK_STREAM_COMPLETION_MODES).toContain('local-merge')
})

test('a recorded fallback makes a pull request flow deliver by local merge', () => {
  expect(effectiveCompletionMode('pr-merge', resolved)).toBe('local-merge')
  const completion: WorkflowCompletion = { mode: 'pr-merge', followChanges: true }
  expect(effectiveCompletion(completion, resolved)).toEqual({ mode: 'local-merge', followChanges: true })
  expect(localMergeFallbackWarnings(resolved)).toEqual([expect.stringContaining('no GitHub account connected')])
})

test('streams without a fallback, other modes and mismatched records are unchanged', () => {
  const pr: WorkflowCompletion = { mode: 'pr-merge' }
  // Identity, not just equality: GitHub-connected streams see the very same object.
  expect(effectiveCompletion(pr, { completion: { mode: 'pr-merge' } })).toBe(pr)
  expect(effectiveCompletionMode('pr-auto-merge', resolved)).toBe('pr-auto-merge')
  expect(effectiveCompletionMode('deliverable', resolved)).toBe('deliverable')
  expect(effectiveCompletionMode('pr-merge', { completion: { localMergeFallback: { from: 'pr-merge' } } })).toBe(
    'pr-merge'
  )
  expect(readLocalMergeFallback({ completion: { localMergeFallback: { ...fallback, reason: 'other' } } })).toBe(
    undefined
  )
  expect(localMergeFallbackWarnings({})).toEqual([])
})

test('a delivery pull request bound later wins over the fallback', () => {
  const bound = {
    ...resolved,
    codeHost: { integration: 'github', repository: 'o/r', changeRequest: { number: 7 } },
  }
  expect(effectiveCompletionMode('pr-merge', bound)).toBe('pr-merge')
  expect(localMergeFallbackWarnings(bound)).toEqual([])
  const tracked = {
    ...resolved,
    tracked: [{ integration: 'github', repository: 'o/r', kind: 'pull_request', number: 8, delivery: true }],
  }
  expect(effectiveCompletionMode('pr-merge', tracked)).toBe('pr-merge')
})
