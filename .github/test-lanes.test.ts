import { describe, expect, test } from 'bun:test'
import { coreTestPlan } from '../scripts/run-core-tests'
import {
  isTestFile,
  LANES_OUTSIDE_REQUIRED_CHECK,
  readCiWorkflow,
  repositoryTestFiles,
  requiredJobs,
  runFiles,
  testLanes,
  uncoveredTestFiles,
  type Step,
  type Workflow,
} from './test-lanes'

const workflow = readCiWorkflow()
const all = repositoryTestFiles()

/** The real workflow with one step changed. */
function withStep(job: string, name: string, change: (step: Step, steps: Step[]) => void): Workflow {
  const candidate = structuredClone(workflow)
  const steps = candidate.jobs[job]!.steps!
  const step = steps.find((entry) => entry.name === name)
  if (!step) throw new Error(`No step "${name}" in ${job}`)
  change(step, steps)
  return candidate
}

test('every test file in the repository runs in a CI lane', () => {
  // Guards the listing itself: an empty inventory would pass vacuously.
  expect(all.length).toBeGreaterThan(2000)
  const uncovered = uncoveredTestFiles(workflow, all)
  expect(
    uncovered,
    `No CI job runs these test files:\n${uncovered.map((file) => `  ${file}`).join('\n')}\n\n` +
      'Add each to a step in .github/workflows/ci.yml, in a job the required `test` check needs. ' +
      'Run `bun .github/test-lanes.ts` to see what each step covers.'
  ).toEqual([])
})

test('a new test file outside every lane is reported, whatever its kind', () => {
  const added = [
    '.github/new-gate.test.ts',
    'apps/web/new.test.tsx',
    'packages/new-package/src/thing.test.ts',
    'scripts/new.test.ts',
    'scripts/setup/new.test.sh',
    'scripts/setup/new.test.py',
  ]
  expect(added.every(isTestFile)).toBe(true)
  expect(uncoveredTestFiles(workflow, [...all, ...added])).toEqual(added)
})

test('recognizes the test file names Bun runs, and not lookalikes', () => {
  for (const name of ['a.test.ts', 'a.spec.tsx', 'a_test.mjs', 'a_spec.cts', 'a.test.sh', 'a.test.py'])
    expect(isTestFile(name)).toBe(true)
  for (const name of ['model-spec.ts', 'tsconfig.test.json', 'docker-compose.test.yml', 'smoke-test.md', 'test.ts'])
    expect(isTestFile(name)).toBe(false)
})

describe('a lane that stops blocking stops counting', () => {
  const shared = all.filter((file) => file.startsWith('packages/shared/'))
  const changes: Record<string, Workflow> = {
    'the step is removed': withStep('test-gates', 'Run shared package tests', (step, steps) => {
      steps.splice(steps.indexOf(step), 1)
    }),
    'the step is conditional': withStep('test-gates', 'Run shared package tests', (step) => {
      step.if = "github.event_name == 'push'"
    }),
    'the step is advisory': withStep('test-gates', 'Run shared package tests', (step) => {
      step['continue-on-error'] = true
    }),
    'the failure is swallowed': withStep('test-gates', 'Run shared package tests', (step) => {
      step.run += ' || true'
    }),
    'only some tests are selected': withStep('test-gates', 'Run shared package tests', (step) => {
      step.run = 'bun test -t schema'
    }),
    'the step moves to a job nothing waits for': withStep('test-gates', 'Run shared package tests', (step, steps) => {
      steps.splice(steps.indexOf(step), 1)
    }),
  }
  changes['the step moves to a job nothing waits for']!.jobs.extra = {
    steps: [{ name: 'Run shared package tests', run: 'bun run test', 'working-directory': 'packages/shared' }],
  }
  for (const [name, candidate] of Object.entries(changes))
    test(name, () => {
      expect(shared.length).toBeGreaterThan(100)
      expect(uncoveredTestFiles(candidate, all)).toEqual(shared)
    })

  test('the job leaves the required check, or becomes conditional', () => {
    const dropped = structuredClone(workflow)
    dropped.jobs.test!.needs = [dropped.jobs.test!.needs!].flat().filter((job) => job !== 'test-gates')
    expect(uncoveredTestFiles(dropped, all)).toEqual(expect.arrayContaining(shared))
    const conditional = structuredClone(workflow)
    conditional.jobs['test-gates']!.if = false
    expect(uncoveredTestFiles(conditional, all)).toEqual(expect.arrayContaining(shared))
  })

  test('the subprocess and local setup suites count only while `test` waits for them', () => {
    for (const [need, files] of [
      ['subprocess-tests', ['apps/core/src/worker.test.ts', 'apps/core/src/services/execution/pickup.test.ts']],
      ['local-setup', ['.github/local-setup-integration.test.ts', 'scripts/pm2-name.test.ts', 'scripts/setup.test.ts']],
    ] as const) {
      const dropped = structuredClone(workflow)
      dropped.jobs.test!.needs = [dropped.jobs.test!.needs!].flat().filter((job) => job !== need)
      expect(uncoveredTestFiles(dropped, all)).toEqual(expect.arrayContaining([...files]))
    }
  })
})

test('Core files are split between the core lane and the subprocess lane, with none counted twice or lost', () => {
  const isolated = coreTestPlan().isolated.map((file) => `apps/core/${file.slice(2)}`)
  const without = withStep('subprocess-shards', 'Run real-subprocess tests', (step, steps) => {
    steps.splice(steps.indexOf(step), 1)
  })
  // Some isolated files also run in the macOS suite, which is still there.
  const uncovered = uncoveredTestFiles(without, all)
  expect(uncovered.length).toBeGreaterThan(50)
  expect(uncovered.filter((file) => !isolated.includes(file))).toEqual([])
  const core = testLanes(workflow, all).find(({ job, step }) => job === 'test-core' && step === 'Run tests')!
  expect(core.files.filter((file) => isolated.includes(file))).toEqual([])
})

test('each job allowed outside the required check exists, runs tests, and is not required after all', () => {
  const required = requiredJobs(workflow)
  const jobs = new Set(testLanes(workflow, all).map(({ job }) => job))
  for (const job of Object.keys(LANES_OUTSIDE_REQUIRED_CHECK)) {
    expect(jobs.has(job)).toBe(true)
    expect(required.has(job)).toBe(false)
  }
})

describe('resolves commands the way the runner does', () => {
  const files = [
    'packages/a/src/one.test.ts',
    'packages/a/src/sub/two.test.tsx',
    'packages/b/src/one.test.ts',
    'scripts/three.test.sh',
  ]
  const cases: [string, string, string[]][] = [
    ['bun test', 'packages/a', [files[0]!, files[1]!]],
    ['bun test ./src/sub', 'packages/a', [files[1]!]],
    ['bun test sub', 'packages/a', [files[1]!]],
    ['bun test ../b/src/one.test.ts', 'packages/a', [files[2]!]],
    ['bun test ./src/on', 'packages/a', []],
    ['cd packages/a\nbun test ./src/one.test.ts', '.', [files[0]!]],
    ['(cd packages/a && bun test ./src/one.test.ts)\nbun test ./packages/b', '.', [files[0]!, files[2]!]],
    ['bun test \\\n  ./packages/b 2>&1 | tee /tmp/log', '.', [files[2]!]],
    ['out=$(sudo env "PATH=$PATH" bash scripts/three.test.sh 2>&1) || status=$?', '.', [files[3]!]],
    ['# bun test', 'packages/a', []],
    ['echo bun test', 'packages/a', []],
    ['node --test', 'packages/a', []],
    ['bun run no-such-script', '.', []],
  ]
  for (const [run, dir, expected] of cases)
    test(`${JSON.stringify(run)} in ${dir}`, () => expect(runFiles(run, dir, {}, files)).toEqual(expected))
})
