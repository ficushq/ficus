import { describe, expect, test } from 'bun:test'
import { verifyDependabotBlocker } from './dependabot-repair'
import { dependabotRepairPolicies } from './dependabot-repair-policy'
import { blockerFixture, fixtureBlob, head, base, policy } from './fixtures/dependabot-repair'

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

test('the static ntn proof detects an exact shipped version and integrity mismatch regardless of updater presence', async () => {
  const f = blockerFixture()
  f.report.kind = 'pin-integrity'
  f.report.evidence = { type: 'ficus-ntn-pin' }
  const plugin = 'apps/core/src/services/integrations/notion/plugin.ts'
  f.report.location.path = plugin
  const before = '0.23.31'
  const after = '0.23.32'
  const digestA = 'A'.repeat(86) + '=='
  const digestB = 'B'.repeat(86) + '=='
  const pin = (v: string, digest: string) =>
    `export const NOTION_CLI_VERSION = '${v}'\nconst CLI_INTEGRITY = '${digest}'\nconst script = notionCliSetupScript(NOTION_CLI_VERSION, CLI_INTEGRITY)\n`
  const put = (ref: string, path: string, text: string) =>
    f.answers.set(`/repos/${policy.repository}/contents/${path}?ref=${ref}`, fixtureBlob(text))
  for (const [ref, v, digest] of [
    [base, before, digestA],
    [head, after, digestB],
  ] as const) {
    put(ref, 'bun.lock', JSON.stringify({ packages: { ntn: [`ntn@${v}`, '', {}, `sha512-${digest}`] } }))
    put(ref, 'apps/core/package.json', JSON.stringify({ dependencies: { ntn: v } }))
    put(ref, plugin, pin(before, digestA))
  }
  for (const [ntn, pi] of [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ]) {
    for (const [present, file] of [
      [ntn, 'scripts/update-ntn.ts'],
      [pi, 'scripts/update-pi.ts'],
    ] as const)
      if (present) put(base, file, 'updater fixture')
      else f.answers.delete(`/repos/${policy.repository}/contents/${file}?ref=${base}`)
    expect((await check(f)).status).toBe('verified')
  }
  put(head, plugin, pin(after, digestB))
  expect(await check(f)).toEqual({ status: 'skipped', reason: 'uncorroborated' })
  put(head, plugin, pin(before, digestA))
  expect(await verifyDependabotBlocker(f.read, { ...policy, ficusPins: false }, 38, f.report)).toEqual({
    status: 'skipped',
    reason: 'uncorroborated',
  })
})

test('the Pi proof requires an exact retained patch and does not route a coherent patch port', async () => {
  const f = blockerFixture()
  f.report.kind = 'patch-port'
  f.report.evidence = { type: 'ficus-pi-patch' }
  f.report.location.path = 'bun.lock'
  const family = ['pi-ai', 'pi-agent-core', 'pi-coding-agent', 'pi-tui'].map((name) => `@earendil-works/${name}`)
  const before = '1.7.0'
  const after = '1.8.0'
  const patch = (version: string) => `patches/@earendil-works%2Fpi-ai@${version}.patch`
  const binding = (v: string) => ({ [`${family[0]}@${v}`]: patch(v) })
  const put = (ref: string, path: string, text: string) =>
    f.answers.set(`/repos/${policy.repository}/contents/${path}?ref=${ref}`, fixtureBlob(text))
  const write = (ref: string, version: string, patchVersion: string) => {
    const dependencies = Object.fromEntries(family.map((name) => [name, version]))
    const packages = Object.fromEntries(
      family.map((name) => [name, [`${name}@${version}`, '', {}, 'sha512-' + 'A'.repeat(86) + '==']])
    )
    put(ref, 'apps/core/package.json', JSON.stringify({ dependencies }))
    put(ref, 'package.json', JSON.stringify({ patchedDependencies: binding(patchVersion) }))
    put(ref, 'bun.lock', JSON.stringify({ packages, patchedDependencies: binding(patchVersion) }))
    put(ref, patch(patchVersion).split('/').map(encodeURIComponent).join('/'), 'exact patch bytes')
  }
  write(base, before, before)
  write(head, after, before)
  expect((await check(f)).status).toBe('verified')
  put(head, patch(before).split('/').map(encodeURIComponent).join('/'), 'changed patch bytes')
  expect((await check(f)).status).toBe('skipped')
  write(head, after, after)
  expect((await check(f)).status).toBe('skipped')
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
