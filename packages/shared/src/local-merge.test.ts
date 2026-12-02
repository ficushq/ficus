import { expect, test } from 'bun:test'
import {
  effectiveCompletion,
  effectiveCompletionMode,
  localMergeFallbackWarnings,
  readLocalMergeFallback,
  remoteIsClearlyNotGitHub,
  setupFoundNoCodeHostRemote,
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

test('a repository without a code-host remote returns to pull request delivery once a code host is bound', () => {
  const noRemote = {
    completion: { mode: 'local-merge', localMergeFallback: { ...fallback, reason: 'no-code-host-remote' } },
  }
  expect(effectiveCompletionMode('pr-merge', noRemote)).toBe('local-merge')
  expect(
    effectiveCompletionMode('pr-merge', { ...noRemote, codeHost: { integration: 'github', repository: 'o/r' } })
  ).toBe('pr-merge')
  // A squad without GitHub needs more than a codeHost: finish re-evaluates the account itself.
  expect(
    effectiveCompletionMode('pr-merge', { ...resolved, codeHost: { integration: 'github', repository: 'o/r' } })
  ).toBe('local-merge')
})

test('only remotes that are clearly not GitHub count as having no code-host remote', () => {
  for (const url of [
    '/srv/git/app.git',
    '../app',
    'file:///srv/app.git',
    'git@gitlab.com:o/r.git',
    'https://bitbucket.org/o/r',
  ])
    expect(remoteIsClearlyNotGitHub(url)).toBe(true)
  for (const url of [
    'git@github-work:o/r.git',
    'https://user@github.com/o/r.git',
    'ssh://git@ssh.github.com:443/o/r.git',
    'https://GitHub.com/o/r',
    'https://github.example-corp.com/o/r',
    'myalias:o/r.git',
    '',
  ])
    expect(remoteIsClearlyNotGitHub(url)).toBe(false)
})

test('only repository setup observations say a stream has no code-host remote', () => {
  expect(setupFoundNoCodeHostRemote({ git: { repository: '/w/repo' } })).toBe(true)
  expect(setupFoundNoCodeHostRemote({ git: { repository: '/w/repo', remote: 'origin', remoteCodeHost: 'none' } })).toBe(
    true
  )
  expect(setupFoundNoCodeHostRemote({ git: { repository: '/w/repo', remote: 'origin' } })).toBe(false)
  expect(setupFoundNoCodeHostRemote({})).toBe(false)
})
