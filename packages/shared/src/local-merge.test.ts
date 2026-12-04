import { expect, test } from 'bun:test'
import {
  effectiveCompletion,
  effectiveCompletionMode,
  localMergeNeedsReview,
  localMergeWarnings,
  mergeMethod,
  mergeRequiresPerson,
  preRenameLocalMergeMode,
  readLocalMergeResolution,
  remoteIsClearlyNotGitHub,
  setupFoundNoCodeHostRemote,
} from './local-merge'
import { workflowCompletionSchema, type WorkflowCompletion } from './workflows'
import { WORK_STREAM_COMPLETION_MODES } from './types'

const merge = { method: 'local', reason: 'no-github-connection', resolvedAt: '2026-12-02T00:00:00.000Z' }
const resolved = { completion: { mode: 'reviewed-merge', merge } }
const autoResolved = { completion: { mode: 'auto-merge', merge } }
// The shape an older Core wrote before the delivery modes were renamed.
const preRename = (from: string, reason = 'no-github-connection') => ({
  completion: {
    mode: 'local-merge',
    localMergeFallback: { from, reason, resolvedAt: '2026-12-02T00:00:00.000Z' },
  },
})

test('local-merge is read as auto-merge and is no longer a mode a stream reports', () => {
  expect(workflowCompletionSchema.parse({ mode: 'local-merge' })).toEqual({ mode: 'auto-merge' })
  expect(WORK_STREAM_COMPLETION_MODES).not.toContain('local-merge')
  // Parsing never produces it, so the mode enum lists only current names.
  expect(workflowCompletionSchema.shape.mode.out.options).not.toContain('local-merge' as never)
})

test('a recorded local merge makes a merge-mode stream follow the local merge procedure', () => {
  expect(effectiveCompletionMode('reviewed-merge', resolved)).toBe('local-merge')
  const completion: WorkflowCompletion = { mode: 'reviewed-merge', followChanges: true }
  expect(effectiveCompletion(completion, resolved)).toEqual({ mode: 'local-merge', followChanges: true })
  expect(localMergeWarnings('reviewed-merge', resolved)).toEqual([
    expect.stringContaining('no GitHub account connected'),
  ])
  expect(mergeMethod('reviewed-merge', resolved)).toBe('local')
  expect(mergeMethod('auto-merge', autoResolved)).toBe('local')
})

test('streams without a record, other modes and malformed records are unchanged', () => {
  const pr: WorkflowCompletion = { mode: 'reviewed-merge' }
  // Identity, not just equality: GitHub-connected streams see the very same object.
  expect(effectiveCompletion(pr, { completion: { mode: 'reviewed-merge' } })).toBe(pr)
  expect(mergeMethod('reviewed-merge', { completion: { mode: 'reviewed-merge' } })).toBe('pull-request')
  expect(effectiveCompletionMode('deliverable', resolved)).toBe('deliverable')
  expect(mergeMethod('deliverable', resolved)).toBe(undefined)
  expect(mergeMethod('direct-merge', resolved)).toBe(undefined)
  expect(effectiveCompletionMode('reviewed-merge', { completion: { merge: { method: 'local' } } })).toBe(
    'reviewed-merge'
  )
  expect(readLocalMergeResolution({ completion: { merge: { ...merge, reason: 'other' } } })).toBe(undefined)
  expect(readLocalMergeResolution({ completion: { merge: { ...merge, method: 'pull-request' } } })).toBe(undefined)
  expect(localMergeWarnings('reviewed-merge', {})).toEqual([])
  expect(localMergeWarnings('deliverable', resolved)).toEqual([])
})

test('the shape written before the rename reads the same as the current one', () => {
  expect(readLocalMergeResolution(preRename('pr-merge'))).toEqual(readLocalMergeResolution(resolved))
  expect(preRenameLocalMergeMode(preRename('pr-merge'))).toBe('reviewed-merge')
  expect(preRenameLocalMergeMode(preRename('pr-auto-merge'))).toBe('auto-merge')
  expect(preRenameLocalMergeMode(resolved)).toBe(undefined)
  // A stream whose flow selected local-merge itself is an auto-merge stream that merges locally.
  expect(readLocalMergeResolution({ completion: { mode: 'local-merge' } })).toEqual({
    method: 'local',
    reason: 'flow-selected-local-merge',
    resolvedAt: '',
  })
  expect(preRenameLocalMergeMode({ completion: { mode: 'local-merge' } })).toBe('auto-merge')
  expect(readLocalMergeResolution(preRename('direct-merge'))).toBe(undefined)
  expect(readLocalMergeResolution(preRename('pr-merge', 'other'))).toBe(undefined)
})

test('a former mode name and its current name get identical answers', () => {
  const policies = [{}, { allowAutoMerge: true }, { allowAutoMerge: false }, null]
  for (const metadata of [resolved, autoResolved, preRename('pr-merge'), preRename('pr-auto-merge'), {}]) {
    for (const [former, current] of [
      ['pr-merge', 'reviewed-merge'],
      ['pr-auto-merge', 'auto-merge'],
    ] as const) {
      const asFormer = former as unknown as WorkflowCompletion['mode']
      expect(effectiveCompletionMode(asFormer, metadata)).toBe(effectiveCompletionMode(current, metadata))
      expect(mergeMethod(asFormer, metadata)).toBe(mergeMethod(current, metadata))
      for (const policy of policies) {
        expect(localMergeNeedsReview(asFormer, metadata, policy)).toBe(localMergeNeedsReview(current, metadata, policy))
        expect(mergeRequiresPerson(asFormer, policy)).toBe(mergeRequiresPerson(current, policy))
      }
    }
  }
  // A pull request stream keeps its own mode, in its current spelling.
  expect(effectiveCompletionMode('pr-merge' as unknown as WorkflowCompletion['mode'], {})).toBe('reviewed-merge')
})

test('a delivery pull request bound later wins over the local merge', () => {
  const bound = {
    ...resolved,
    codeHost: { integration: 'github', repository: 'o/r', changeRequest: { number: 7 } },
  }
  expect(effectiveCompletionMode('reviewed-merge', bound)).toBe('reviewed-merge')
  expect(mergeMethod('reviewed-merge', bound)).toBe('pull-request')
  expect(localMergeWarnings('reviewed-merge', bound)).toEqual([])
  const tracked = {
    ...resolved,
    tracked: [{ integration: 'github', repository: 'o/r', kind: 'pull_request', number: 8, delivery: true }],
  }
  expect(effectiveCompletionMode('reviewed-merge', tracked)).toBe('reviewed-merge')
})

test('a repository without a code-host remote returns to pull request delivery once a code host is bound', () => {
  const noRemote = { completion: { mode: 'reviewed-merge', merge: { ...merge, reason: 'no-code-host-remote' } } }
  expect(effectiveCompletionMode('reviewed-merge', noRemote)).toBe('local-merge')
  expect(
    effectiveCompletionMode('reviewed-merge', { ...noRemote, codeHost: { integration: 'github', repository: 'o/r' } })
  ).toBe('reviewed-merge')
  // A squad without GitHub needs more than a codeHost: finish re-evaluates the account itself.
  expect(
    effectiveCompletionMode('reviewed-merge', { ...resolved, codeHost: { integration: 'github', repository: 'o/r' } })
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

test('a reviewed-merge stream that merges locally always needs a review before the merge', () => {
  expect(localMergeNeedsReview('reviewed-merge', resolved, {})).toBe(true)
  expect(localMergeNeedsReview('reviewed-merge', resolved, { allowAutoMerge: true })).toBe(true)
})

test('an auto-merge stream that merges locally needs a review unless allowAutoMerge is explicitly true', () => {
  expect(localMergeNeedsReview('auto-merge', autoResolved, { allowAutoMerge: true })).toBe(false)
  expect(localMergeNeedsReview('auto-merge', autoResolved, {})).toBe(true)
  expect(localMergeNeedsReview('auto-merge', autoResolved, { allowAutoMerge: false })).toBe(true)
  expect(localMergeNeedsReview('auto-merge', autoResolved, { allowAutoMerge: 'true' })).toBe(true)
  expect(localMergeNeedsReview('auto-merge', autoResolved, null)).toBe(true)
})

test('only reviewed-merge, and auto-merge without the policy, require a person to merge', () => {
  expect(mergeRequiresPerson('reviewed-merge', { allowAutoMerge: true })).toBe(true)
  expect(mergeRequiresPerson('auto-merge', {})).toBe(true)
  expect(mergeRequiresPerson('auto-merge', { allowAutoMerge: true })).toBe(false)
  for (const mode of ['direct-merge', 'review-approval', 'deliverable', 'pr-review'] as const)
    expect(mergeRequiresPerson(mode, {})).toBe(false)
})

test('no review is added to pull request delivery or any other mode', () => {
  expect(localMergeNeedsReview('reviewed-merge', {}, {})).toBe(false)
  const bound = { ...resolved, codeHost: { integration: 'github', repository: 'o/r', changeRequest: { number: 1 } } }
  expect(localMergeNeedsReview('reviewed-merge', bound, {})).toBe(false)
  for (const mode of ['direct-merge', 'review-approval', 'deliverable', 'pr-review'] as const)
    expect(localMergeNeedsReview(mode, resolved, {})).toBe(false)
})

test('a flow that selected local-merge itself behaves as auto-merge merging locally', () => {
  const explicit = { completion: { mode: 'local-merge' } }
  // As stored before the rename; parsing never produces it, so it is not in the mode type.
  const former = 'local-merge' as unknown as WorkflowCompletion['mode']
  expect(mergeMethod(former, explicit)).toBe('local')
  expect(effectiveCompletionMode(former, explicit)).toBe('local-merge')
  // Streams already running on such a flow keep its former behaviour until they finish: no review.
  expect(localMergeNeedsReview(former, explicit, {})).toBe(false)
  expect(localMergeNeedsReview('auto-merge', explicit, { allowAutoMerge: false })).toBe(false)
  expect(localMergeWarnings('auto-merge', explicit)[0]).toContain('no review is needed')
  // A code host that repository setup recorded (any GitHub remote) does not end the local merge, in
  // either stored shape; only a bound delivery pull request does.
  const codeHost = { integration: 'github', repository: 'o/r' }
  const migrated = {
    completion: { mode: 'auto-merge', merge: { method: 'local', reason: 'flow-selected-local-merge', resolvedAt: '' } },
  }
  for (const metadata of [explicit, migrated]) {
    expect(mergeMethod('auto-merge', { ...metadata, codeHost })).toBe('local')
    expect(effectiveCompletionMode('auto-merge', { ...metadata, codeHost })).toBe('local-merge')
    expect(mergeMethod('auto-merge', { ...metadata, codeHost: { ...codeHost, changeRequest: { number: 3 } } })).toBe(
      'pull-request'
    )
  }
})

test('a finished stream whose local merge finish verified shows a local merge', () => {
  const codeHost = { integration: 'github', repository: 'o/r' }
  const localMerge = { repository: '/repo', baseBranch: 'main', commit: 'a'.repeat(40), baseHead: 'b'.repeat(40) }
  // A no-code-host-remote stream whose repository later got a code host, and a merge record that
  // migration 0280 left malformed: the effective mode says pull request, but the merge was local.
  const laterCodeHost = {
    completion: { mode: 'reviewed-merge', merge: { ...merge, reason: 'no-code-host-remote' } },
    codeHost,
  }
  const malformed = {
    completion: { mode: 'local-merge', localMergeFallback: { from: 'pr-merge', reason: 'other' } },
    codeHost,
  }
  for (const metadata of [laterCodeHost, malformed, { completion: { mode: 'auto-merge' }, codeHost }]) {
    expect(mergeMethod('reviewed-merge', metadata)).toBe('pull-request')
    expect(mergeMethod('reviewed-merge', { ...metadata, delivery: { localMerge } })).toBe('local')
  }
  // A bound delivery pull request still wins, and a malformed record is not a merge.
  const bound = { ...laterCodeHost, codeHost: { ...codeHost, changeRequest: { number: 3 } }, delivery: { localMerge } }
  expect(mergeMethod('reviewed-merge', bound)).toBe('pull-request')
  expect(mergeMethod('reviewed-merge', { ...laterCodeHost, delivery: { localMerge: 'yes' } })).toBe('pull-request')
  // Modes that do not merge, or name their own method, are unaffected.
  expect(mergeMethod('direct-merge', { delivery: { localMerge } })).toBe(undefined)
  expect(mergeMethod('deliverable', { delivery: { localMerge } })).toBe(undefined)
})

test('the local merge notice names the flow mode and says a person approves the changes before the merge', () => {
  const [notice] = localMergeWarnings('reviewed-merge', resolved)
  expect(notice).toContain('This flow delivers with reviewed-merge.')
  expect(notice).toContain('merges locally instead of through a pull request')
  expect(notice).toContain('A person reviews the changes')
  expect(localMergeWarnings('auto-merge', autoResolved)[0]).toContain(
    "Unless the squad's policies.allowAutoMerge is true"
  )
})
