import { describe, expect, test } from 'bun:test'
import { verifyDependabotBlocker } from './dependabot-repair'
import { dependabotRepairPolicies } from './dependabot-repair-policy'
import { blockerFixture, head, base, policy, staticPinFixture, piPatchPath } from './fixtures/dependabot-repair'

const check = (fixture = blockerFixture()) => verifyDependabotBlocker(fixture.read, policy, 38, fixture.report)

describe('provider evidence for a Dependabot blocker', () => {
  test('accepts current exact-head repository validation but does not forward provider text', async () => {
    const result = await check()
    expect(result).toEqual({ status: 'verified' })
  })

  test('rejects a spoofed bot, a fork, merged work, and a stale base or head', async () => {
    for (const change of [
      { user: { id: 1, type: 'Bot', login: 'dependabot[bot]' } },
      { head: { sha: head, repo: { id: 42, full_name: policy.repository } } },
      { merged: true },
      { base: { ref: 'main', sha: head, repo: { id: policy.repositoryId, full_name: policy.repository } } },
      { head: { sha: base, repo: { id: policy.repositoryId, full_name: policy.repository } } },
    ]) {
      const f = blockerFixture()
      Object.assign(f.pr, change)
      expect((await check(f)).status).toBe('skipped')
    }
  })

  test('rejects a stale or dismissed review, wrong review account, and wrong CI attempt', async () => {
    for (const mutate of [
      (f: ReturnType<typeof blockerFixture>) => (f.review.commit_id = base),
      (f: ReturnType<typeof blockerFixture>) => (f.review.state = 'DISMISSED'),
      (f: ReturnType<typeof blockerFixture>) => (f.review.user.id = 999),
      (f: ReturnType<typeof blockerFixture>) => (f.job.run_attempt = 1),
      (f: ReturnType<typeof blockerFixture>) => (f.latest.workflow_runs[0]!.id = 1000),
      (f: ReturnType<typeof blockerFixture>) => (f.run.pull_requests[0]!.number = 1242),
    ]) {
      const f = blockerFixture()
      mutate(f)
      expect((await check(f)).status).toBe('skipped')
    }
  })

  test('rejects a failure before validation, a queued job and green CI', async () => {
    for (const mutate of [
      (f: ReturnType<typeof blockerFixture>) => {
        f.job.steps[0]!.conclusion = 'failure'
        f.job.steps[1]!.conclusion = 'skipped'
      },
      (f: ReturnType<typeof blockerFixture>) => (f.job.status = 'queued'),
      (f: ReturnType<typeof blockerFixture>) => (f.run.conclusion = 'success'),
    ]) {
      const f = blockerFixture()
      mutate(f)
      expect((await check(f)).status).toBe('skipped')
    }
  })

  test('rechecks the PR after collecting evidence, and defers provider outages', async () => {
    const f = blockerFixture()
    let seen = 0
    const moving: typeof f.read = async <T>(path: string) => {
      const data = await f.read<T>(path)
      if (path.endsWith('/pulls/1243') && ++seen === 2) return { ...f.pr, state: 'closed' } as T
      return data
    }
    expect(await verifyDependabotBlocker(moving, policy, 38, f.report)).toEqual({
      status: 'skipped',
      reason: 'source-changed',
    })
    expect(
      await verifyDependabotBlocker(
        async () => {
          throw new Error('private provider response')
        },
        policy,
        38,
        f.report
      )
    ).toEqual({ status: 'skipped', reason: 'provider-unavailable' })
  })
})

test('only a proven equivalent synthetic merge tree corroborates a merge-checkout job', async () => {
  const f = blockerFixture()
  const root = `/repos/${policy.repository}`
  const merge = 'c'.repeat(40)
  const tree = 'd'.repeat(40)
  const parents = [{ sha: base }, { sha: head }]
  Object.assign(f.pr, { merge_commit_sha: merge })
  f.answers.set(`${root}/git/commits/${head}`, { sha: head, tree: { sha: tree } })
  f.answers.set(`${root}/git/commits/${merge}`, { sha: merge, tree: { sha: tree }, parents })
  const withMerge = { ...policy, ci: [{ ...policy.ci[0]!, checkout: 'merge' as const }] }
  expect((await verifyDependabotBlocker(f.read, withMerge, 38, f.report)).status).toBe('verified')
  f.answers.set(`${root}/git/commits/${merge}`, { sha: merge, tree: { sha: 'e'.repeat(40) }, parents })
  expect(await verifyDependabotBlocker(f.read, withMerge, 38, f.report)).toEqual({
    status: 'skipped',
    reason: 'uncorroborated',
  })
})

test.each(['ficus-ntn-pin', 'ficus-pi-patch'] as const)(
  '%s corroborates the bumped blobs without requiring either updater',
  async (kind) => {
    for (const tools of [[], ['ntn'], ['pi'], ['ntn', 'pi']] as Array<Array<'ntn' | 'pi'>>) {
      const fixture = staticPinFixture(kind, 1243, head, base, { tools })
      expect(await verifyDependabotBlocker(fixture.read, { ...policy, ci: [] }, 38, fixture.report)).toEqual({
        status: 'verified',
      })
    }
    const coherent = staticPinFixture(kind, 1243, head, base, { ported: true })
    expect(await check(coherent)).toEqual({ status: 'skipped', reason: 'uncorroborated' })
  }
)

test('the Pi proof requires byte-identical shipped patches rather than just a stale manifest key', async () => {
  const f = staticPinFixture('ficus-pi-patch', 1243)
  for (const patch of [
    piPatchPath,
    piPatchPath.replace('pi-ai', 'pi-agent-core'),
    piPatchPath.replace('pi-ai', 'pi-coding-agent'),
  ])
    f.put(head, patch, 'edited patch bytes')
  expect(await check(f)).toEqual({ status: 'skipped', reason: 'uncorroborated' })
})

test('malformed, wildcard, or duplicate policies enable nothing', () => {
  expect(dependabotRepairPolicies(JSON.stringify([policy]))).toEqual([policy])
  expect(dependabotRepairPolicies(JSON.stringify([policy, { ...policy, connectionId: crypto.randomUUID() }]))).toEqual(
    []
  )
  expect(dependabotRepairPolicies(JSON.stringify([{ ...policy, repository: 'ficushq/*' }]))).toEqual([])
  expect(dependabotRepairPolicies(JSON.stringify([{ ...policy, checkout: '../checkout' }]))).toEqual([])
  expect(dependabotRepairPolicies('')).toEqual([])
})
