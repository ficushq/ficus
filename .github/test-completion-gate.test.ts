import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')
type Workflow = {
  jobs: Record<
    string,
    {
      steps: {
        name?: string
        run?: string
        'working-directory'?: string
        if?: unknown
        'continue-on-error'?: unknown
      }[]
    }
  >
}
const workflow = Bun.YAML.parse(read('.github/workflows/ci.yml')) as Workflow

function validate(candidate: Workflow): string[] {
  const errors: string[] = []
  for (const [job, name, command, directory] of [
    ['test-core', 'Run tests', 'bun run test'],
    ['test-gates', 'Run sandbox executor tests', 'bun run test'],
    ['test-gates', 'Run CLI tests', 'bun run test', 'apps/cli'],
    ['test-gates', 'Run shared package tests', 'bun run test', 'packages/shared'],
    ['test-gates', 'Run client-core package tests', 'bun run test', 'packages/client-core'],
    ['test-gates', 'Run client-react package tests', 'bun run test', 'packages/client-react'],
    ['test-gates', 'Validate that every test file has a lane', 'bun test ./test-lanes.test.ts', '.github'],
    ['subprocess-shards', 'Run real-subprocess tests', 'bun ../../scripts/run-core-tests.ts --subprocess'],
  ]) {
    const steps = candidate.jobs[job!]!.steps.filter((step) => step.name === name)
    if (
      steps.length !== 1 ||
      !steps[0]!.run?.includes(command!) ||
      (directory !== undefined && steps[0]!['working-directory'] !== directory) ||
      steps[0]!.if !== undefined ||
      steps[0]!['continue-on-error'] !== undefined
    )
      errors.push(job!)
  }
  return errors
}

test('every split suite uses completion-checked execution', () => {
  // Each suite owns its test resources. A foreground manual DB session must
  // never block the root command before package assertions can run.
  expect(JSON.parse(read('package.json')).scripts.test).toBe("bun run --filter '*' test")
  expect(validate(workflow)).toEqual([])
  // CI's CLI lane runs this script. One process per file: the files share module mocks, and a
  // single shared run fails on cross-file pollution.
  expect(JSON.parse(read('apps/cli/package.json')).scripts.test).toBe('bun ../../scripts/test-runner.ts --isolated src')
  for (const name of ['shared', 'client-core', 'client-react'])
    expect(JSON.parse(read(`packages/${name}/package.json`)).scripts.test).toBe('bun ../../scripts/test-runner.ts src')
  expect(JSON.parse(read('apps/core/package.json')).scripts.test).toBe('bun ../../scripts/run-core-tests.ts')
  expect(read('scripts/run-core-tests.ts')).toContain("import { discoverTests, runTests } from './test-runner'")
  // The preload's local no-database fallback is for focused `bun test` only.
  expect(read('scripts/run-core-tests.ts')).toContain("process.env.FICUS_TEST_REQUIRE_DB = '1'")
})

test('replacing any guarded lane with bare bun test is red', () => {
  for (const job of ['test-core', 'test-gates', 'subprocess-shards']) {
    const candidate = structuredClone(workflow)
    for (const step of candidate.jobs[job]!.steps) if (step.name?.startsWith('Run ')) step.run = 'bun test'
    expect(validate(candidate)).toContain(job)
  }
})
