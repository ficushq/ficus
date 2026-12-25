import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { validateLaneResults } from './lane-gate'

const LANES = 'test-gates,test-typecheck,test-core,test-web,rendered-checks,subprocess-tests,local-setup'
const LANE_COUNT = LANES.split(',').length
const all = (result: string) => new Array(LANE_COUNT).fill(result).join(',')
/** Every lane succeeded except the one named. */
const except = (lane: string, result: string) =>
  LANES.split(',')
    .map((name) => (name === lane ? result : 'success'))
    .join(',')

type Job = {
  if?: string
  needs?: string | string[]
  'continue-on-error'?: unknown
  steps: { name?: string; run?: string; env?: Record<string, string> }[]
}
const workflowText = readFileSync(new URL('./workflows/ci.yml', import.meta.url), 'utf8')
const jobs = (Bun.YAML.parse(workflowText) as { jobs: Record<string, Job> }).jobs

/** Runs a job's own verdict step with these inputs, and reports the job result GitHub would. */
function verdict(job: string, env: Record<string, string>): { result: 'success' | 'failure'; output: string } {
  const step = jobs[job]!.steps.find(({ run, env }) => run && env)!
  const child = Bun.spawnSync(['bash', '-e', '-c', step.run!], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { PATH: process.env.PATH, ...step.env, ...env },
  })
  return { result: child.exitCode === 0 ? 'success' : 'failure', output: child.stderr.toString() }
}

test('passes only when every lane succeeded', () => {
  expect(validateLaneResults(LANES, all('success'))).toEqual({ ok: true })
})

test('a failed lane blocks and is named', () => {
  const outcome = validateLaneResults(LANES, except('test-core', 'failure'))
  expect(outcome.ok).toBe(false)
  expect(outcome.ok === false && outcome.reason).toBe('test-core=failure')
})

test('a lane that never ran blocks too', () => {
  // The reason the aggregator exists: absence of evidence must not read as a
  // pass. `skipped` and `cancelled` are exactly how a lane disappears when an
  // earlier job fails or a run is superseded.
  for (const result of ['skipped', 'cancelled', '']) {
    const outcome = validateLaneResults(LANES, except('test-core', result || 'x'))
    expect(outcome.ok, `result=${result}`).toBe(false)
  }
})

test('a drifted needs list fails rather than misattributing results', () => {
  const outcome = validateLaneResults(LANES, 'success,success,success,success')
  expect(outcome.ok).toBe(false)
  expect(outcome.ok === false && outcome.reason).toContain(`expected ${LANE_COUNT} lane results`)
})

test('the workflow keeps `test` as an aggregator over exactly these lanes', () => {
  // Pinned so a lane added later cannot silently escape the required check.
  expect(workflowText.includes(`LANE_NAMES: ${LANES}`), 'LANE_NAMES must list every lane').toBe(true)
  expect(jobs.test!.needs, 'the aggregator must depend on every lane').toEqual(LANES.split(','))
  expect(jobs.test!.if).toBe('${{ always() }}')
  expect(workflowText.includes('bun .github/lane-gate.ts verify-result'), 'the aggregator must run this gate').toBe(
    true
  )
})

test('the `test` job passes when every lane succeeded', () => {
  expect(verdict('test', { LANE_RESULTS: all('success') }).result).toBe('success')
})

for (const lane of ['subprocess-tests', 'local-setup'])
  for (const result of ['failure', 'cancelled', 'skipped'])
    test(`the \`test\` job fails and names ${lane} when it is ${result}`, () => {
      const outcome = verdict('test', { LANE_RESULTS: except(lane, result) })
      expect(outcome.result).toBe('failure')
      expect(outcome.output).toContain(`${lane}=${result}`)
    })

test('a subprocess shard that fails, is cancelled or never ran fails the `test` job', () => {
  for (const [shards, expected] of [
    ['success', 'success'],
    ['failure', 'failure'],
    ['cancelled', 'failure'],
    ['skipped', 'failure'],
  ] as const) {
    const { result } = verdict('subprocess-tests', { RESULT: shards })
    expect(verdict('test', { LANE_RESULTS: except('subprocess-tests', result) }).result, shards).toBe(expected)
  }
})

test('work skipped by design passes through its verdict job, and only when it was meant to be skipped', () => {
  for (const [run, expected] of [
    ['false', 'success'],
    ['true', 'failure'],
  ] as const) {
    const { result } = verdict('rendered-checks', { PLAN_RESULT: 'success', RUN_CHECKS: run, CHECKS_RESULT: 'skipped' })
    expect(verdict('test', { LANE_RESULTS: except('rendered-checks', result) }).result, `run=${run}`).toBe(expected)
  }
})

test('no lane can be skipped by design itself, so a skipped lane is always a failure', () => {
  // A condition here would turn every skipped run into a blocked merge. Put it
  // on a job behind a verdict job that always reports, like `rendered-checks`.
  for (const lane of LANES.split(',')) {
    const { if: condition, needs } = jobs[lane]!
    if (needs === undefined) expect(condition, lane).toBeUndefined()
    else expect(condition, lane).toMatch(/^(?:\$\{\{ )?always\(\)(?: \}\})?$/)
  }
  expect(jobs['subprocess-shards']!.if).toBeUndefined()
  expect(jobs['subprocess-shards']!.needs).toBeUndefined()
  for (const job of ['subprocess-shards', 'local-setup']) expect(jobs[job]!['continue-on-error']).toBeUndefined()
})
