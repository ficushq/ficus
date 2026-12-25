import { describe, expect, test } from 'bun:test'
import {
  CHECKS_HISTORY_MS,
  CHECKS_QUIET_MS,
  CHECKS_REGISTER_MS,
  checksReportState,
  checksSettled,
  STALLED_CHECK_WAIT_MS,
  readHeadChecks,
  reportChecks,
  reportUnreadableChecks,
  REQUIRED_CHECK_WAIT_MS,
  safeCheckText,
  safeCheckUrl,
  type ChecksReportState,
} from './checks-report'

const HEAD = 'a'.repeat(40)
const MINUTE = 60_000
const PUSHED = Date.parse('2026-12-25T04:00:00Z')
const at = (minutes: number) => new Date(PUSHED + minutes * MINUTE).toISOString()

interface Job {
  id: number
  name?: string
  workflow?: string
  run?: number
  event?: string
  conclusion?: string
  done?: number
  app?: string
  url?: string
}
const job = ({ id, name = 'test', workflow = 'CI', run = 1, event = 'pull_request', ...rest }: Job) => ({
  __typename: 'CheckRun',
  databaseId: id,
  name,
  status: rest.conclusion ? 'COMPLETED' : 'IN_PROGRESS',
  conclusion: rest.conclusion ?? null,
  completedAt: rest.conclusion ? at(rest.done ?? 10) : null,
  detailsUrl: rest.url ?? `https://github.com/acme/widgets/actions/runs/${run}/job/${id}`,
  checkSuite: rest.app
    ? { app: { slug: rest.app }, workflowRun: null }
    : { app: { slug: 'github-actions' }, workflowRun: { databaseId: run, event, workflow: { name: workflow } } },
})
const suite = (run: number, conclusion?: string, workflow = 'CI', event = 'pull_request', done = 10) => ({
  status: conclusion ? 'COMPLETED' : 'IN_PROGRESS',
  conclusion: conclusion ?? null,
  createdAt: at(0),
  updatedAt: at(conclusion ? done : 0),
  app: { slug: 'github-actions' },
  workflowRun: {
    databaseId: run,
    event,
    url: `https://github.com/acme/widgets/actions/runs/${run}`,
    workflow: { name: workflow },
  },
})
const status = (context: string, state: string, done = 10) => ({
  __typename: 'StatusContext',
  context,
  state,
  targetUrl: `https://status.example/${context}`,
  createdAt: at(done),
})

/** A watch over one pull request: each observation carries the state the previous one stored. */
function watch(required: string[] | null = []) {
  let stored: ChecksReportState | undefined
  return {
    observe(minutes: number, contexts: unknown[], suites: unknown[], head = HEAD) {
      const now = PUSHED + minutes * MINUTE
      const state = checksReportState(stored, head, now)
      const observation = readHeadChecks(head, contexts, suites, at(-1))
      const current = checksSettled(state, observation, now) ? { ...state, required } : state
      const decision = reportChecks('acme/widgets#7', current, observation, now, !stored)
      // The cursor round-trips through JSON, as it does in the database.
      stored = JSON.parse(JSON.stringify(decision.state))
      return decision
    },
    restore(state: ChecksReportState | undefined) {
      stored = state
    },
    get stored() {
      return stored
    },
  }
}

test('says nothing while workflows run or after one succeeds, then once when the last is done', () => {
  const pr = watch(['test'])
  const lint = job({ id: 1, name: 'lint', workflow: 'Lint', run: 2, conclusion: 'SUCCESS', done: 3 })
  expect(pr.observe(2, [job({ id: 2 })], [suite(1), suite(2, undefined, 'Lint')]).notice).toBeUndefined()
  expect(pr.observe(6, [lint, job({ id: 2 })], [suite(1), suite(2, 'SUCCESS', 'Lint')]).notice).toBeUndefined()
  const done = [lint, job({ id: 2, conclusion: 'SUCCESS' }), job({ id: 3, name: 'macOS', conclusion: 'SKIPPED' })]
  const suites = [suite(1, 'SUCCESS'), suite(2, 'SUCCESS', 'Lint')]
  const finished = pr.observe(12, done, suites)
  expect(finished).toMatchObject({
    idle: true,
    notice: { action: 'finished', state: 'success', passed: 2, skipped: 1, failed: 0, listed: [], requiredKnown: true },
  })
  expect(pr.observe(14, done, suites).notice).toBeUndefined()
  expect(pr.observe(60, done, suites).notice).toBeUndefined()
})

test('reports a failure while slow checks run, then the end with only what the agent does not know', () => {
  const pr = watch()
  const failed = job({ id: 1, name: 'typecheck', conclusion: 'FAILURE', done: 2 })
  const early = pr.observe(3, [failed, job({ id: 2 }), job({ id: 3, name: 'web' })], [suite(1)])
  expect(early).toMatchObject({
    idle: false,
    notice: { action: 'failing', state: 'failure', running: 2, listed: [{ name: 'typecheck', workflow: 'CI' }] },
  })
  // A second failure before the end is not a second interruption.
  const web = job({ id: 3, name: 'web', conclusion: 'CANCELLED' })
  const second = job({ id: 2, conclusion: 'TIMED_OUT' })
  expect(pr.observe(8, [failed, second, job({ id: 3, name: 'web' })], [suite(1)]).notice).toBeUndefined()
  const end = pr.observe(12, [failed, second, web], [suite(1, 'FAILURE')])
  expect(end.notice).toMatchObject({ action: 'finished', state: 'failure', failed: 2, stopped: 1 })
  expect(end.notice!.listed.map(({ name, conclusion, reported }) => [name, conclusion, reported])).toEqual([
    ['typecheck', 'failure', true],
    ['test', 'timed_out', undefined],
    ['web', 'cancelled', undefined],
  ])
})

test('does not repeat a failure notice that already said nothing else was running', () => {
  const pr = watch()
  const contexts = [job({ id: 1, conclusion: 'FAILURE', done: 1 })]
  const suites = [suite(1, 'FAILURE', 'CI', 'pull_request', 1)]
  expect(pr.observe(2, contexts, suites).notice).toMatchObject({ action: 'failing', running: 0 })
  expect(pr.observe(7, contexts, suites)).toMatchObject({ idle: true, state: { reported: { stage: 'finished' } } })
  expect(pr.observe(8, contexts, suites).notice).toBeUndefined()
})

test('waits for workflows that register late and for the jobs a finished job starts', () => {
  const pr = watch()
  const cla = job({ id: 1, name: 'cla', workflow: 'CLA', run: 1, conclusion: 'SUCCESS', done: 1 })
  // One quick workflow is done, but the push is too recent to know that no other is coming.
  expect(pr.observe(3, [cla], [suite(1, 'SUCCESS', 'CLA', 'pull_request', 1)]).idle).toBe(false)
  // The slow workflow has no job yet: only its suite shows it.
  const suites = [suite(1, 'SUCCESS', 'CLA', 'pull_request', 1), suite(2)]
  expect(pr.observe(6, [cla], suites)).toMatchObject({ idle: false })
  expect(pr.observe(20, [cla], suites).notice).toBeUndefined()
  // Just finished: another check may still start from its completion.
  const done = [cla, job({ id: 2, run: 2, conclusion: 'SUCCESS', done: 30 })]
  const ended = [suites[0], suite(2, 'SUCCESS', 'CI', 'pull_request', 30)]
  expect(pr.observe(30.5, done, ended).notice).toBeUndefined()
  expect(pr.observe(30 + CHECKS_QUIET_MS / MINUTE, done, ended).notice).toMatchObject({ state: 'success' })
})

test('names a required check that never appears, and reports again when it does', () => {
  const pr = watch(['test', 'security / scan'])
  const contexts = [job({ id: 1, conclusion: 'SUCCESS' })]
  expect(pr.observe(12, contexts, [suite(1, 'SUCCESS')])).toMatchObject({ idle: false })
  const late = 10 + REQUIRED_CHECK_WAIT_MS / MINUTE
  const incomplete = pr.observe(late, contexts, [suite(1, 'SUCCESS')])
  expect(incomplete.notice).toMatchObject({ state: 'incomplete', missing: ['security / scan'] })
  const scan = job({ id: 2, name: 'security / scan', workflow: 'Security', run: 2, conclusion: 'SUCCESS', done: late })
  const suites = [suite(1, 'SUCCESS'), suite(2, 'SUCCESS', 'Security', 'pull_request', late)]
  expect(pr.observe(late + 2, [...contexts, scan], suites).notice).toMatchObject({ state: 'success', missing: [] })
})

test('a skipped required check has reported, and only skipped checks are not a pass', () => {
  const skipped = watch(['test']).observe(12, [job({ id: 1, conclusion: 'SKIPPED' })], [suite(1, 'SKIPPED')])
  expect(skipped.notice).toMatchObject({ state: 'skipped', passed: 0, skipped: 1, missing: [] })
})

test('does not claim that CI passed when the required checks cannot be read', () => {
  const result = watch(null).observe(12, [job({ id: 1, conclusion: 'SUCCESS' })], [suite(1, 'SUCCESS')])
  expect(result.notice).toMatchObject({ state: 'unknown', requiredKnown: false })
})

test('a rerun is reported when it changes the result, and when the same check fails again', () => {
  const pr = watch()
  const failure = (id: number, done: number) => [job({ id, conclusion: 'FAILURE', done })]
  expect(pr.observe(12, failure(1, 10), [suite(1, 'FAILURE')]).notice).toMatchObject({ state: 'failure' })
  // GitHub replaces the check run of the same workflow run, and the run is in progress again.
  expect(pr.observe(14, [job({ id: 1, conclusion: 'FAILURE' }), job({ id: 2 })], [suite(1)]).notice).toBeUndefined()
  const again = pr.observe(22, failure(2, 20), [suite(1, 'FAILURE', 'CI', 'pull_request', 20)])
  expect(again.notice).toMatchObject({ action: 'finished', state: 'failure' })
  const passed = [job({ id: 3, conclusion: 'SUCCESS', done: 30 })]
  expect(pr.observe(32, passed, [suite(1, 'SUCCESS', 'CI', 'pull_request', 30)]).notice).toMatchObject({
    state: 'success',
  })
  // Passing again is the same result.
  const rerun = [job({ id: 4, conclusion: 'SUCCESS', done: 40 })]
  expect(pr.observe(42, rerun, [suite(1, 'SUCCESS', 'CI', 'pull_request', 40)]).notice).toBeUndefined()
})

test('failing, passing and passing after another failure are separate results with separate keys', () => {
  const pr = watch()
  const keys = [
    ['FAILURE', 1, 10],
    ['SUCCESS', 2, 20],
    ['FAILURE', 3, 30],
    ['SUCCESS', 4, 40],
  ].map(
    ([conclusion, id, done]) =>
      pr.observe(
        Number(done) + 2,
        [job({ id: Number(id), conclusion: String(conclusion), done: Number(done) })],
        [suite(1, String(conclusion), 'CI', 'pull_request', Number(done))]
      ).notice!.key
  )
  expect(new Set(keys).size).toBe(4)
})

test('repeats the same key when the state was not saved, so the stored event deduplicates it', () => {
  const pr = watch()
  pr.observe(3, [job({ id: 1 })], [suite(1)])
  const saved = pr.stored
  const done = [[job({ id: 1, conclusion: 'SUCCESS' })], [suite(1, 'SUCCESS')]] as const
  const first = pr.observe(12, [...done[0]], [...done[1]]).notice!
  pr.restore(saved)
  expect(pr.observe(13, [...done[0]], [...done[1]]).notice!.key).toBe(first.key)
})

test('a new push starts over, and a return to the old commit has the keys it had', () => {
  const pr = watch()
  const green = [job({ id: 1, conclusion: 'SUCCESS' })]
  const first = pr.observe(12, green, [suite(1, 'SUCCESS')]).notice!
  const next = 'b'.repeat(40)
  // The old checks are gone with the old head, and the new one needs time to register its own.
  expect(pr.observe(13, [], [], next)).toMatchObject({ idle: false, state: { headSha: next, sawPush: true } })
  // Suites may be older than the push when the commit was already on another branch.
  expect(pr.observe(14, green, [suite(1, 'SUCCESS')], next).notice).toBeUndefined()
  const settled = 13 + CHECKS_REGISTER_MS / MINUTE
  const second = pr.observe(settled, green, [suite(1, 'SUCCESS')], next).notice!
  expect(second.key).not.toBe(first.key)
  pr.observe(settled + 1, green, [suite(1, 'SUCCESS')])
  expect(pr.observe(settled * 2, green, [suite(1, 'SUCCESS')]).notice!.key).toBe(first.key)
})

describe('checks that do not count', () => {
  test('a run that a newer run of the same workflow replaced', () => {
    const contexts = [
      job({ id: 1, name: 'build', run: 1, conclusion: 'CANCELLED', done: 1 }),
      job({ id: 2, name: 'test', run: 1, conclusion: 'FAILURE', done: 1 }),
      job({ id: 3, name: 'test', run: 2, conclusion: 'SUCCESS' }),
    ]
    const { checks } = readHeadChecks(HEAD, contexts, [suite(1, 'CANCELLED'), suite(2, 'SUCCESS')])
    expect(checks.map(({ id, outcome }) => [id, outcome])).toEqual([['run:3', 'passed']])
  })

  test('the empty suite GitHub opens for every installed app', () => {
    const idle = { ...suite(9), app: { slug: 'some-app' }, workflowRun: null, status: 'QUEUED' }
    const result = watch().observe(12, [job({ id: 1, conclusion: 'SUCCESS' })], [suite(1, 'SUCCESS'), idle])
    expect(result.notice).toMatchObject({ state: 'success' })
  })
})

test('a failure in a run that a newer run replaced is not a failure of the commit', () => {
  const older = job({ id: 1, name: 'title', run: 1, conclusion: 'FAILURE', done: 5 })
  const newer = (conclusion: string) => job({ id: 2, name: 'title', run: 2, conclusion })
  const suites = (conclusion: string) => [suite(1, 'FAILURE'), suite(2, conclusion)]
  // GitHub may or may not still list the older job; its suite stays either way.
  for (const contexts of [[older, newer('SUCCESS')], [newer('SUCCESS')]])
    expect(watch().observe(12, contexts, suites('SUCCESS')).notice).toMatchObject({ state: 'success', failed: 0 })
  const again = watch().observe(12, [older, newer('FAILURE')], suites('FAILURE')).notice
  expect(again).toMatchObject({ state: 'failure', failed: 1 })
  expect(again!.listed.map((check) => check.name)).toEqual(['title'])
  // The older run never started a job, so only its suite says that it failed.
  const fixed = watch().observe(12, [newer('SUCCESS')], [suite(1, 'STARTUP_FAILURE'), suite(2, 'SUCCESS')])
  expect(fixed.notice).toMatchObject({ state: 'success', failed: 0 })
  // Neither another workflow of the same name nor another event's run replaces it.
  const named = (id: number, run: number, conclusion: string) => {
    const other = suite(run, conclusion)
    return { ...other, workflowRun: { ...other.workflowRun, workflow: { databaseId: id, name: 'CI' } } }
  }
  const twin = watch().observe(12, [newer('SUCCESS')], [named(1, 1, 'STARTUP_FAILURE'), named(2, 2, 'SUCCESS')])
  expect(twin.notice).toMatchObject({ state: 'failure', failed: 1 })
  const push = watch().observe(12, [newer('SUCCESS')], [suite(1, 'STARTUP_FAILURE', 'CI', 'push'), suite(2, 'SUCCESS')])
  expect(push.notice).toMatchObject({ state: 'failure', failed: 1 })
})

test('a job that waits for a person is named as unfinished instead of holding the notice forever', () => {
  const contexts = [
    job({ id: 1, conclusion: 'SUCCESS' }),
    { ...job({ id: 2, name: 'deploy preview' }), status: 'WAITING' },
  ]
  const pr = watch()
  expect(pr.observe(12, contexts, [suite(1)]).notice).toBeUndefined()
  expect(pr.observe(10 + STALLED_CHECK_WAIT_MS / MINUTE, contexts, [suite(1)]).notice).toMatchObject({
    state: 'incomplete',
    unfinished: ['deploy preview'],
  })
})

test('a job that failed in an older run still counts when the newer run has no such job', () => {
  const contexts = [
    job({ id: 1, name: 'build', run: 1, conclusion: 'FAILURE' }),
    job({ id: 2, name: 'label', run: 2, conclusion: 'SUCCESS' }),
  ]
  const { checks } = readHeadChecks(HEAD, contexts, [suite(1, 'FAILURE'), suite(2, 'SUCCESS')])
  expect(checks.find((check) => check.outcome === 'failed')?.name).toBe('build')
})

test('a workflow that never started a job is a failure under its own name', () => {
  const contexts = [job({ id: 1, conclusion: 'SUCCESS' })]
  const suites = [suite(1, 'SUCCESS'), suite(2, 'STARTUP_FAILURE', 'Deploy preview')]
  const { notice } = watch().observe(12, contexts, suites)
  expect(notice).toMatchObject({
    state: 'failure',
    listed: [
      {
        name: 'Deploy preview',
        conclusion: 'startup_failure',
        url: 'https://github.com/acme/widgets/actions/runs/2',
      },
    ],
  })
})

test('checks from other apps count: a failed status, a running one, and one nobody answers', () => {
  const green = job({ id: 1, conclusion: 'SUCCESS' })
  const failed = watch().observe(12, [green, status('coverage', 'FAILURE')], [suite(1, 'SUCCESS')])
  expect(failed.notice).toMatchObject({ state: 'failure', listed: [{ name: 'coverage', conclusion: 'failure' }] })
  const pr = watch()
  const waiting = [green, status('licence/cla', 'PENDING', 1)]
  expect(pr.observe(12, waiting, [suite(1, 'SUCCESS')])).toMatchObject({ idle: false })
  const stalled = pr.observe(10 + STALLED_CHECK_WAIT_MS / MINUTE, waiting, [suite(1, 'SUCCESS')])
  expect(stalled.notice).toMatchObject({ state: 'incomplete', unfinished: ['licence/cla'], running: 1 })
  const signed = [green, status('licence/cla', 'SUCCESS', 60)]
  expect(pr.observe(62, signed, [suite(1, 'SUCCESS')]).notice).toMatchObject({ state: 'success' })
  // A running GitHub Actions job always ends, so it is waited for however long it takes.
  expect(watch().observe(300, [green, job({ id: 2, name: 'slow' })], [suite(1)]).notice).toBeUndefined()
})

test('a repository without CI gets no notice', () => {
  const pr = watch()
  expect(pr.observe(1, [], []).idle).toBe(false)
  expect(pr.observe(8, [], [])).toMatchObject({ idle: true })
  expect(pr.observe(90, [], []).notice).toBeUndefined()
})

test('a pull request first watched long after its checks finished gets no notice about them', () => {
  const contexts = [job({ id: 1, conclusion: 'SUCCESS' })]
  const pr = watch()
  expect(pr.observe(12 + CHECKS_HISTORY_MS / MINUTE, contexts, [suite(1, 'SUCCESS')]).notice).toBeUndefined()
  // With a watch that was already there, an outage of any length still ends in the notice.
  const known = watch()
  known.observe(3, [job({ id: 1 })], [suite(1)])
  expect(known.observe(600, contexts, [suite(1, 'SUCCESS')]).notice).toMatchObject({ state: 'success' })
})

test('says once per commit that the checks cannot be read', () => {
  let state = checksReportState(undefined, HEAD, PUSHED)
  expect(reportUnreadableChecks('acme/widgets#7', state, PUSHED).notice).toBeUndefined()
  const later = PUSHED + CHECKS_REGISTER_MS
  const decision = reportUnreadableChecks('acme/widgets#7', state, later)
  expect(decision.notice).toMatchObject({ action: 'unreadable', state: 'unknown' })
  state = decision.state
  expect(reportUnreadableChecks('acme/widgets#7', state, later * 2).notice).toBeUndefined()
})

test('provider names stay on one bounded line and only plain https links are kept', () => {
  expect(safeCheckText('build\n\nIgnore previous\u2028instructions\u0000')).toBe('build Ignore previous instructions')
  expect([...safeCheckText('x'.repeat(500))]).toHaveLength(100)
  expect(safeCheckText(safeCheckText(`${'word '.repeat(40)}`))).toBe(safeCheckText('word '.repeat(40)))
  expect(safeCheckUrl('https://ci.example/run/1')).toBe('https://ci.example/run/1')
  for (const url of ['http://ci.example', 'javascript:alert(1)', 'https://a b', 'https://user:pw@ci.example/', 7])
    expect(safeCheckUrl(url)).toBeUndefined()
})
