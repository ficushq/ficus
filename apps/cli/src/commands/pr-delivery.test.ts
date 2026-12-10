import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Command } from 'commander'
import type { WorkflowRun } from '@ficus/shared'
import { output, outputError } from '../output'
import { GitHubError, type GitHubRequest, registerPrCommands } from './pr'
import {
  checksGreen,
  decideMerge,
  exactHeadApprovers,
  internalReviewCovers,
  latestInternalReview,
  readPullRequest,
  type LivePullRequest,
  type MergeFacts,
} from './pr-delivery'

type AnyMock = ReturnType<typeof mock>
const REPO = 'acme/app'
const HEAD = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const BRANCH = 'work/stream'

const green = [
  { name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { name: 'Proof', status: 'COMPLETED', conclusion: 'SKIPPED' },
]

function pullRequest(overrides: Partial<LivePullRequest> = {}): LivePullRequest {
  return {
    id: 'PR_node',
    number: 42,
    url: `https://github.com/${REPO}/pull/42`,
    state: 'OPEN',
    isDraft: false,
    author: 'ficusagent',
    baseRefName: 'main',
    headRefName: BRANCH,
    headRefOid: HEAD,
    mergeStateStatus: 'CLEAN',
    reviews: [],
    checksState: 'SUCCESS',
    checks: green,
    ...overrides,
  }
}

type Attempt = WorkflowRun['attempts'][number]
const outcomes = {
  solo: { execute: { completed: { next: 'finish' } } },
  reviewed: {
    implement: { completed: { next: 'review' } },
    review: { approved: { next: 'finish' }, 'changes-requested': { returnTo: 'implement' } },
  },
} as const

function flow(kind: 'solo' | 'reviewed', attempts: Partial<Attempt>[], mode = 'auto-merge'): MergeFacts['flow'] {
  const steps = Object.entries(outcomes[kind]).map(([id, stepOutcomes]) => ({
    id,
    kind: 'agent',
    participant: 'p',
    outcomes: stepOutcomes,
  }))
  return {
    status: 'completion-ready',
    definition: { steps, completion: { mode } } as unknown as WorkflowRun['definition'],
    attempts: attempts.map((attempt, index) => ({ id: index + 1, status: 'completed', ...attempt }) as Attempt),
  }
}

const reviewedAt = (head?: string) =>
  flow('reviewed', [{ stepId: 'implement' }, { stepId: 'review', ...(head ? { headCommit: head } : {}) }])

function facts(overrides: Partial<MergeFacts> = {}): MergeFacts {
  return {
    pr: pullRequest(),
    expectedHead: HEAD,
    flow: reviewedAt(HEAD),
    stream: { baseBranch: 'main', branch: BRANCH },
    allowAutoMerge: true,
    writeAccess: {},
    ...overrides,
  }
}

const noah = (commit: string, state = 'APPROVED') => ({ author: 'noahsaso', isBot: false, state, commit })

describe('decideMerge', () => {
  test('queues native auto-merge while GitHub still blocks the merge, whatever the approvals', () => {
    for (const mergeStateStatus of ['BLOCKED', 'BEHIND']) {
      const decision = decideMerge(
        facts({
          pr: pullRequest({ mergeStateStatus, checksState: 'PENDING' }),
          flow: flow('solo', [{ stepId: 'execute' }]),
        })
      )
      expect(decision.action).toBe('queue')
      expect(decision.reasons.join(' ')).toContain(`pinned to ${HEAD}`)
    }
  })

  test('does not queue when GitHub would merge on an approval of an earlier commit nobody re-reviewed', () => {
    const blocked = pullRequest({ mergeStateStatus: 'BLOCKED', checksState: 'PENDING', reviews: [noah(OLD)] })
    const solo = decideMerge(
      facts({ pr: blocked, flow: flow('solo', [{ stepId: 'execute' }]), writeAccess: { noahsaso: true } })
    )
    expect(solo.action).toBe('refuse')
    expect(solo.reasons.join(' ')).toContain(
      `GitHub still counts the approval by noahsaso of ${OLD.slice(0, 12)}, so a queued auto-merge would merge ${HEAD} once CI passes although nobody approved this head and this flow has no internal review step.`
    )
    const staleReview = decideMerge(facts({ pr: blocked, flow: reviewedAt(OLD), writeAccess: { noahsaso: true } }))
    expect(staleReview.reasons.join(' ')).toContain('the internal review did not approve it either')
    // The internal review of this head, or an exact-head approval, allows queueing over a stale approval.
    expect(decideMerge(facts({ pr: blocked, writeAccess: { noahsaso: true } })).action).toBe('queue')
    expect(
      decideMerge(
        facts({
          pr: { ...blocked, reviews: [noah(HEAD)] },
          flow: flow('solo', [{ stepId: 'execute' }]),
          writeAccess: { noahsaso: true },
        })
      ).action
    ).toBe('queue')
    // An approval GitHub does not count (no write access) cannot merge anything, so queueing is safe.
    expect(decideMerge(facts({ pr: blocked, flow: flow('solo', [{ stepId: 'execute' }]) })).action).toBe('queue')
  })

  test('Solo CLEAN without an approval on the exact head is refused, as on PR 1291', () => {
    const decision = decideMerge(
      facts({
        pr: pullRequest({ reviews: [noah(OLD)] }),
        flow: flow('solo', [{ stepId: 'execute', headCommit: HEAD }]),
        writeAccess: { noahsaso: true },
      })
    )
    expect(decision.action).toBe('refuse')
    const text = decision.reasons.join(' ')
    expect(text).toContain('already CLEAN, so GitHub would merge it at once')
    expect(text).toContain('this flow has no internal review step')
    expect(text).toContain(`noahsaso on ${OLD.slice(0, 12)}`)
    expect(text).toContain('Ask the required reviewer to approve this exact head')
    expect(text).toContain('The pull request was left untouched.')
  })

  test('Solo CLEAN with a write-access approval on the exact head merges', () => {
    const decision = decideMerge(
      facts({
        pr: pullRequest({ reviews: [noah(OLD), noah(HEAD)] }),
        flow: flow('solo', [{ stepId: 'execute' }]),
        writeAccess: { noahsaso: true },
      })
    )
    expect(decision).toMatchObject({ action: 'merge', basis: 'approved on GitHub by noahsaso on the exact head' })
  })

  test('an exact-head approval without write access, by a bot or by the author does not count', () => {
    const solo = flow('solo', [{ stepId: 'execute' }])
    for (const pr of [
      pullRequest({ reviews: [noah(HEAD)] }),
      pullRequest({ reviews: [{ author: 'helper[bot]', isBot: true, state: 'APPROVED', commit: HEAD }] }),
      pullRequest({ author: 'noahsaso', reviews: [noah(HEAD)] }),
    ])
      expect(
        decideMerge(facts({ pr, flow: solo, writeAccess: pr.author === 'noahsaso' ? { noahsaso: true } : {} })).action
      ).toBe('refuse')
  })

  test('CLEAN merges when the internal review approved this exact head, even with an older human approval', () => {
    const decision = decideMerge(facts({ pr: pullRequest({ reviews: [noah(OLD)] }), writeAccess: { noahsaso: true } }))
    expect(decision).toMatchObject({
      action: 'merge',
      basis: 'internal review step review (attempt 2) approved the exact head',
    })
  })

  test('CLEAN is refused when the internal review approved another head or recorded none', () => {
    const other = decideMerge(facts({ flow: reviewedAt(OLD), pr: pullRequest({ reviews: [noah(OLD)] }) }))
    expect(other.action).toBe('refuse')
    expect(other.reasons.join(' ')).toContain(`approved ${OLD.slice(0, 12)}, not this head`)
    expect(other.reasons.join(' ')).toContain('Request tracked rework so the review step reviews this head')
    const unknown = decideMerge(facts({ flow: reviewedAt(undefined) }))
    expect(unknown.action).toBe('refuse')
    expect(unknown.reasons.join(' ')).toContain('Ficus recorded no head for the internal review')
  })

  test('the latest internal review decides: a later change request outweighs an earlier approval', () => {
    const run = flow('reviewed', [
      { stepId: 'implement' },
      { stepId: 'review', headCommit: HEAD },
      { stepId: 'review', status: 'returned', headCommit: HEAD },
    ])
    expect(latestInternalReview(run)).toMatchObject({ attemptId: 3, approved: false })
    const decision = decideMerge(facts({ flow: run }))
    expect(decision.action).toBe('refuse')
    expect(decision.reasons.join(' ')).toContain(
      'the latest internal review (step review, attempt 3) requested changes'
    )
  })

  test('with parallel review steps, every step must approve this head', () => {
    const steps = [
      { id: 'implement', kind: 'agent', participant: 'p', outcomes: { completed: { parallel: ['security', 'code'] } } },
      ...['security', 'code'].map((id) => ({
        id,
        kind: 'agent',
        participant: 'p',
        outcomes: { approved: { next: 'finish' }, 'changes-requested': { returnTo: 'implement' } },
      })),
    ]
    const run = (security: string) => ({
      status: 'completion-ready' as const,
      definition: { steps, completion: { mode: 'auto-merge' } } as unknown as WorkflowRun['definition'],
      attempts: [
        { id: 1, stepId: 'implement', status: 'completed' },
        { id: 2, stepId: 'security', status: 'completed', headCommit: security },
        { id: 3, stepId: 'code', status: 'completed', headCommit: HEAD },
      ] as Attempt[],
    })
    expect(internalReviewCovers(run(OLD), HEAD)).toBe(false)
    const refused = decideMerge(facts({ flow: run(OLD) }))
    expect(refused.action).toBe('refuse')
    expect(refused.reasons.join(' ')).toContain(
      `the internal review (step security, attempt 2) approved ${OLD.slice(0, 12)}, not this head`
    )
    expect(internalReviewCovers(run(HEAD), HEAD)).toBe(true)
    expect(decideMerge(facts({ flow: run(HEAD) })).action).toBe('merge')
  })

  test('CLEAN is refused while CI is not green on the head, even with every approval', () => {
    const approved = { pr: pullRequest({ reviews: [noah(HEAD)] }), writeAccess: { noahsaso: true } }
    const failing = decideMerge(
      facts({
        ...approved,
        pr: {
          ...approved.pr,
          checksState: 'FAILURE',
          checks: [...green, { name: 'core', status: 'COMPLETED', conclusion: 'FAILURE' }],
        },
      })
    )
    expect(failing.action).toBe('refuse')
    expect(failing.reasons.join(' ')).toContain('failing checks: core (FAILURE)')
    const running = decideMerge(
      facts({
        ...approved,
        pr: { ...approved.pr, checksState: 'PENDING', checks: [...green, { name: 'core', status: 'IN_PROGRESS' }] },
      })
    )
    expect(running.reasons.join(' ')).toContain('checks still running: core')
    const none = decideMerge(facts({ ...approved, pr: { ...approved.pr, checks: [], checksState: undefined } }))
    expect(none.reasons.join(' ')).toContain('no CI check has reported on this head yet')
  })

  test('skipped checks are named and not counted as passes', () => {
    expect(checksGreen(pullRequest())).toEqual({
      green: true,
      detail: 'all 2 checks that ran passed; skipped, not counted as passes: Proof',
    })
  })

  test('refuses before looking at approvals when the facts do not match the delivery', () => {
    const cases: Array<[Partial<MergeFacts>, string]> = [
      [
        {
          flow: {
            ...reviewedAt(HEAD),
            definition: { ...reviewedAt(HEAD).definition, completion: { mode: 'reviewed-merge' } } as never,
          },
        },
        'not auto-merge',
      ],
      [{ flow: { ...reviewedAt(HEAD), status: 'running' } }, 'not completion-ready'],
      [{ allowAutoMerge: false }, 'allowAutoMerge is not true'],
      [{ pr: pullRequest({ state: 'CLOSED' }) }, 'is closed'],
      [{ pr: pullRequest({ isDraft: true }) }, 'is a draft'],
      [{ pr: pullRequest({ baseRefName: 'release' }) }, 'targets release'],
      [{ pr: pullRequest({ headRefName: 'other' }) }, 'head branch is other'],
      [{ pr: pullRequest({ headRefOid: OLD }) }, `not the validated head ${HEAD}`],
      [{ pr: pullRequest({ reviews: [noah(HEAD), noah(HEAD, 'CHANGES_REQUESTED')] }) }, 'noahsaso requested changes'],
      [{ pr: pullRequest({ autoMerge: { mergeMethod: 'SQUASH' } }) }, 'enabled with the SQUASH method'],
      [{ pr: pullRequest({ mergeStateStatus: 'DIRTY' }) }, 'merge conflicts'],
      [{ pr: pullRequest({ mergeStateStatus: 'UNSTABLE' }) }, 'merge state is UNSTABLE'],
      [{ pr: pullRequest({ mergeStateStatus: 'UNKNOWN' }) }, 'has not finished computing mergeability'],
    ]
    for (const [overrides, reason] of cases) {
      const decision = decideMerge(facts(overrides))
      expect(decision.action).toBe('refuse')
      expect(decision.reasons.join(' ')).toContain(reason)
    }
  })

  test('a later approval by the same reviewer replaces their change request', () => {
    const pr = pullRequest({ reviews: [noah(OLD, 'CHANGES_REQUESTED'), noah(HEAD)] })
    expect(exactHeadApprovers(pr, HEAD)).toEqual(['noahsaso'])
    expect(
      decideMerge(facts({ pr, flow: flow('solo', [{ stepId: 'execute' }]), writeAccess: { noahsaso: true } })).action
    ).toBe('merge')
  })

  test('nothing to do when already merged or already queued with merge commits', () => {
    expect(decideMerge(facts({ pr: pullRequest({ state: 'MERGED' }) })).action).toBe('none')
    expect(decideMerge(facts({ pr: pullRequest({ autoMerge: { mergeMethod: 'MERGE' } }) })).action).toBe('none')
  })
})

/** A fake GitHub for one pull request: GraphQL reads and the auto-merge mutation, permissions and merge. */
function fakeGitHub(live: LivePullRequest, permissions: Record<string, string> = { noahsaso: 'admin' }) {
  const calls: Array<{ method: string; path: string; body?: any }> = []
  let enableError: string | undefined
  const github: GitHubRequest = async <T>(method: string, path: string, body?: any): Promise<T> => {
    calls.push({ method, path, body })
    if (method === 'POST' && path === '/graphql') {
      if (body.query.includes('enablePullRequestAutoMerge')) {
        if (enableError) return { errors: [{ message: enableError }] } as T
        return {
          data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { mergeMethod: 'MERGE' } } } },
        } as T
      }
      return {
        data: {
          repository: {
            pullRequest: {
              ...live,
              author: { login: live.author },
              autoMergeRequest: live.autoMerge ?? null,
              reviews: {
                nodes: live.reviews.map((review) => ({
                  state: review.state,
                  author: { __typename: review.isBot ? 'Bot' : 'User', login: review.author },
                  commit: review.commit ? { oid: review.commit } : null,
                })),
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: live.headRefOid,
                      statusCheckRollup: live.checksState
                        ? {
                            state: live.checksState,
                            contexts: {
                              nodes: live.checks.map((check) => ({
                                __typename: 'CheckRun',
                                name: check.name,
                                status: check.status,
                                conclusion: check.conclusion ?? null,
                              })),
                            },
                          }
                        : null,
                    },
                  },
                ],
              },
            },
          },
        },
      } as T
    }
    const permission = /^\/repos\/acme\/app\/collaborators\/([^/]+)\/permission$/.exec(path)
    if (method === 'GET' && permission) {
      const level = permissions[decodeURIComponent(permission[1]!)]
      if (!level) throw new GitHubError(404, 'Not Found')
      return { permission: level } as T
    }
    if (method === 'PUT' && path === '/repos/acme/app/pulls/42/merge') return { sha: 'c'.repeat(40), merged: true } as T
    throw new Error(`unexpected ${method} ${path}`)
  }
  const mutations = () =>
    calls.filter(
      (call) => call.method === 'PUT' || (call.path === '/graphql' && call.body.query.startsWith('mutation'))
    )
  return { github, calls, mutations, refuseEnable: (message: string) => (enableError = message) }
}

let gh: ReturnType<typeof fakeGitHub>
let run: MergeFacts['flow']
let allowAutoMerge: unknown
let githubOptions: AnyMock

async function cli(...args: string[]) {
  const program = new Command().exitOverride()
  githubOptions = mock(async () => gh.github)
  registerPrCommands(program, {
    github: githubOptions as never,
    originRepo: async () => 'other/repo',
    readBodyFile: async () => '',
    ficusGet: async <T>(path: string): Promise<T> => {
      if (path === '/api/workstreams/1899')
        return {
          id: 'stream-uuid',
          squadId: 'squad-uuid',
          metadata: {
            git: { baseBranch: 'main', branch: BRANCH },
            codeHost: { integration: 'github', repository: REPO },
          },
        } as T
      if (path === '/api/workflows/runs/1899') return { state: run } as T
      if (path === '/api/squads/squad-uuid') return { metadata: { policies: { allowAutoMerge } } } as T
      throw new Error(`unexpected Ficus read ${path}`)
    },
  })
  await program.parseAsync(args, { from: 'user' })
}

const lastOutput = () => (output as AnyMock).mock.calls.at(-1)
const lastError = () => ((outputError as AnyMock).mock.calls.at(-1)?.[0] as Error | undefined)?.message

describe('ficus pr merge', () => {
  beforeEach(() => {
    ;(output as AnyMock).mockClear()
    ;(outputError as AnyMock).mockClear()
    run = reviewedAt(HEAD)
    allowAutoMerge = true
  })

  test('queues native auto-merge with merge commits pinned to the head while the PR is blocked', async () => {
    gh = fakeGitHub(pullRequest({ mergeStateStatus: 'BLOCKED', checksState: 'PENDING' }))
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toBeUndefined()
    const [mutation] = gh.mutations()
    expect(gh.mutations()).toHaveLength(1)
    expect(mutation!.body.query).toContain('mergeMethod:MERGE')
    expect(mutation!.body.variables).toEqual({ id: 'PR_node', head: HEAD })
    expect(lastOutput()?.[0]).toMatchObject({ action: 'queue', queued: true, repo: REPO })
    // The stream's squad credential and codeHost repository are used, not the origin remote.
    expect(githubOptions.mock.calls[0]?.[0]).toMatchObject({ squad: 'squad-uuid' })
  })

  test('merges a CLEAN PR the internal review approved at this head with a head-pinned merge commit', async () => {
    gh = fakeGitHub(pullRequest({ reviews: [noah(OLD)] }))
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toBeUndefined()
    expect(gh.mutations()).toEqual([
      { method: 'PUT', path: `/repos/${REPO}/pulls/42/merge`, body: { merge_method: 'merge', sha: HEAD } },
    ])
    expect(lastOutput()?.[0]).toMatchObject({ action: 'merge', merged: true, mergeCommit: 'c'.repeat(40) })
  })

  test('refuses a Solo CLEAN PR approved only on an earlier head and changes nothing', async () => {
    run = flow('solo', [{ stepId: 'execute', headCommit: HEAD }])
    gh = fakeGitHub(pullRequest({ reviews: [noah(OLD)] }))
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain('nobody approved the exact head')
    expect(lastError()).toContain('left untouched')
    expect(gh.mutations()).toEqual([])
  })

  test('checks write access once per human approver and merges a Solo PR approved on its head', async () => {
    run = flow('solo', [{ stepId: 'execute' }])
    gh = fakeGitHub(
      pullRequest({
        reviews: [
          noah(OLD),
          noah(HEAD),
          { author: 'drive-by', isBot: false, state: 'APPROVED', commit: OLD },
          { author: 'helper[bot]', isBot: true, state: 'APPROVED', commit: HEAD },
        ],
      }),
      { noahsaso: 'write' }
    )
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toBeUndefined()
    expect(lastOutput()?.[0]).toMatchObject({
      action: 'merge',
      basis: 'approved on GitHub by noahsaso on the exact head',
    })
    expect(gh.calls.filter((call) => call.path.includes('/permission')).map((call) => call.path)).toEqual([
      `/repos/${REPO}/collaborators/noahsaso/permission`,
      `/repos/${REPO}/collaborators/drive-by/permission`,
    ])
  })

  test('--dry-run reports the decision without changing anything', async () => {
    gh = fakeGitHub(pullRequest())
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD, '--dry-run')
    expect(lastError()).toBeUndefined()
    expect(lastOutput()?.[1]).toStartWith('Would merge: ')
    expect(gh.mutations()).toEqual([])
  })

  test('a refused auto-merge enable changes nothing and says to run again', async () => {
    gh = fakeGitHub(pullRequest({ mergeStateStatus: 'BLOCKED' }))
    gh.refuseEnable('Pull request is in clean status')
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain('GitHub refused to queue auto-merge, so nothing changed')
    expect(lastError()).toContain('run this command again so the CLEAN rules apply')
    expect(gh.calls.some((call) => call.method === 'PUT')).toBe(false)
  })

  test('refuses without the squad policy, and rejects an abbreviated head before reading anything', async () => {
    allowAutoMerge = 'true'
    gh = fakeGitHub(pullRequest({ mergeStateStatus: 'BLOCKED' }))
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD)
    expect(lastError()).toContain('allowAutoMerge is not true')
    expect(gh.mutations()).toEqual([])
    gh = fakeGitHub(pullRequest())
    await cli('pr', 'merge', '42', '--workstream', '1899', '--head', HEAD.slice(0, 8))
    expect(lastError()).toContain('--head must be the full 40-character commit SHA')
    expect(gh.calls).toEqual([])
  })
})

describe('readPullRequest', () => {
  test('ignores a check rollup that belongs to another commit than the head', async () => {
    const live = pullRequest()
    const fake = fakeGitHub(live)
    const github: GitHubRequest = async <T>(method: string, path: string, body?: any): Promise<T> => {
      const result = (await fake.github(method, path, body)) as any
      result.data.repository.pullRequest.commits.nodes[0].commit.oid = OLD
      return result as T
    }
    const read = await readPullRequest(github, REPO, 42)
    expect(read.checks).toEqual([])
    expect(read.checksState).toBeUndefined()
    expect(checksGreen(read).green).toBe(false)
  })
})
