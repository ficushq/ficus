/**
 * Works out which CI job runs each test file, so a file that no job runs is a
 * failure instead of a silence. packages/shared, packages/client-core and
 * packages/client-react had 166 test files that no job ran, and one of them
 * had been failing on main for five weeks before anyone noticed.
 *
 * Nothing here is a hand-kept list of files: the commands are read from
 * ci.yml and resolved the way the runner would resolve them (package scripts,
 * working directories, `bun test` paths and filters, the completion-checked
 * runners). A command this does not understand covers nothing, so a new way
 * of running tests shows up as uncovered files, never as false coverage.
 *
 *   bun .github/test-lanes.ts   # print each lane's file count and any orphans
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import { coreTestPlan } from '../scripts/run-core-tests'
import { discoverTests } from '../scripts/test-runner'

export type Step = {
  name?: string
  run?: string
  if?: unknown
  env?: Record<string, string>
  'continue-on-error'?: unknown
  'working-directory'?: string
}
export type Workflow = {
  jobs: Record<string, { if?: unknown; needs?: string | string[]; 'continue-on-error'?: unknown; steps?: Step[] }>
}
export type Lane = { job: string; step: string; files: string[] }

export const REPO_ROOT = resolve(import.meta.dir, '..')

/**
 * Jobs that run tests but that the required `test` check does not wait for.
 * Every other job must be one `test` needs, or its files count as uncovered:
 * a suite in a job nobody waits for does not block a merge.
 */
export const LANES_OUTSIDE_REQUIRED_CHECK: Readonly<Record<string, string>> = {
  'subprocess-shards': 'real-subprocess Core tests, reported by its own `subprocess-tests` check',
  'local-setup': 'the local setup suites, run in the job that then exercises a real setup end to end',
  'macos-portability-suite': 'needs a Darwin host, and is reported by the `macOS portability` check',
}

const bunTestFile = /[._](?:test|spec)\.[cm]?[jt]sx?$/
const scriptTestFile = /\.test\.(?:sh|py)$/
export const isTestFile = (path: string) => bunTestFile.test(path) || scriptTestFile.test(path)

/** Every test file in the checkout, including ones not committed yet. */
export function repositoryTestFiles(): string[] {
  const listed = Bun.spawnSync(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: REPO_ROOT,
  })
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr.toString()}`)
  const files = listed.stdout.toString().split('\0')
  return [...new Set(files)].filter((file) => isTestFile(file) && existsSync(join(REPO_ROOT, file))).sort()
}

export function readCiWorkflow(): Workflow {
  return Bun.YAML.parse(readFileSync(join(import.meta.dir, 'workflows/ci.yml'), 'utf8')) as Workflow
}

const fromRoot = (dir: string, path: string) => posix.normalize(posix.join(dir, path)).replace(/\/$/, '')

/** The files `bun test <args>` runs from `dir`: paths start with `.` or `/`, anything else is a substring filter. */
function bunTestFiles(args: string[], dir: string, all: string[]): string[] {
  // A name pattern or a shard runs only part of each file or of the list.
  if (args.some((arg) => /^(?:-t|--test-name-pattern|--shard)(?:=|$)/.test(arg))) return []
  const under = dir === '.' ? '' : `${dir}/`
  const candidates = all.filter((file) => bunTestFile.test(file))
  const local = candidates.filter((file) => file.startsWith(under))
  const targets = args.filter((arg) => !arg.startsWith('-'))
  if (targets.length === 0) return local
  return targets.flatMap((target) => {
    if (!/^\.{0,2}\//.test(target)) return local.filter((file) => file.slice(under.length).includes(target))
    const path = fromRoot(dir, target)
    return candidates.filter((file) => file === path || file.startsWith(`${path}/`))
  })
}

function commandFiles(tokens: string[], dir: string, env: Record<string, string>, all: string[]): string[] {
  const [command, ...rest] = tokens
  if (command === 'bash' || command === 'python3') {
    const script = fromRoot(dir, rest[0] ?? '')
    return all.filter((file) => file === script && scriptTestFile.test(file))
  }
  if (command !== 'bun') return []
  while (rest[0]?.startsWith('--config')) rest.shift()
  let entry = rest.shift() ?? ''
  if (entry === 'test') return bunTestFiles(rest, dir, all)
  if (entry === 'run') {
    if (rest[0] === '--cwd') {
      dir = fromRoot(dir, rest[1] ?? '')
      rest.splice(0, 2)
    }
    entry = rest.shift() ?? ''
    if (!entry.endsWith('.ts')) {
      const manifest = join(REPO_ROOT, dir, 'package.json')
      const script = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).scripts?.[entry] : undefined
      return script ? runFiles([script, ...rest].join(' '), dir, env, all) : []
    }
  }
  const args = rest.filter((arg) => !arg.startsWith('-'))
  switch (fromRoot(dir, entry)) {
    case 'scripts/test-runner.ts': {
      const cwd = join(REPO_ROOT, dir)
      return discoverTests(cwd, args.length ? args : ['src']).map((file) => relative(REPO_ROOT, resolve(cwd, file)))
    }
    case 'scripts/run-core-tests.ts': {
      const plan = coreTestPlan()
      // The shard matrix covers the whole isolated list (.github/subprocess-lane-gate.test.ts).
      const files = rest.includes('--subprocess')
        ? plan.isolated
        : args.length
          ? []
          : env.FICUS_TEST_SKIP_SUBPROCESS === '1'
            ? plan.shared
            : plan.files
      return files.map((file) => fromRoot('apps/core', file))
    }
    case 'apps/web/scripts/run-full-test-gate.ts':
      // Always `bun test ./src`, pinned by .github/ci-web-test-gate.test.ts.
      return bunTestFiles(['./src'], 'apps/web', all)
    default:
      return []
  }
}

/** The test files a step's shell script runs from `dir`. */
export function runFiles(run: string, dir: string, env: Record<string, string>, all: string[]): string[] {
  const found: string[] = []
  let cwd = dir
  for (const line of run
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((text) => text.trim())) {
    // A swallowed failure is not coverage.
    if (line.startsWith('#') || /\|\|\s*(?:true|:)(?=\s|\)|$)/.test(line)) continue
    let at = cwd
    for (const part of line.split(/&&|\|\||\$\(|[;|()]/)) {
      const tokens = part
        .replace(/\d*>&?\s*\S+/g, ' ')
        .trim()
        .split(/\s+/)
        .map((token) => token.replace(/^(['"])(.*)\1$/, '$2'))
      while (tokens.length && /^(?:sudo|env|!|if|\w+=.*)$/.test(tokens[0]!)) tokens.shift()
      if (tokens[0] === 'cd') at = fromRoot(at, tokens[1] ?? '')
      else found.push(...commandFiles(tokens, at, env, all))
    }
    // `cd` outlives its line except in a subshell.
    if (!line.startsWith('(')) cwd = at
  }
  return found
}

/** Every step that runs test files and fails its job when they fail. */
export function testLanes(workflow: Workflow, all: string[]): Lane[] {
  const lanes: Lane[] = []
  for (const [job, { steps = [], 'continue-on-error': advisory }] of Object.entries(workflow.jobs)) {
    if (advisory !== undefined) continue
    for (const step of steps) {
      if (!step.run || step.if !== undefined || step['continue-on-error'] !== undefined) continue
      const files = runFiles(step.run, step['working-directory'] ?? '.', step.env ?? {}, all)
      if (files.length) lanes.push({ job, step: step.name ?? step.run, files: [...new Set(files)].sort() })
    }
  }
  return lanes
}

/** Unconditional jobs the required `test` check waits for, directly or through another job. */
export function requiredJobs(workflow: Workflow): Set<string> {
  const required = new Set<string>()
  const visit = (name: string) => {
    for (const need of [workflow.jobs[name]?.needs ?? []].flat()) {
      if (required.has(need)) continue
      if (workflow.jobs[need]?.if === undefined) required.add(need)
      visit(need)
    }
  }
  visit('test')
  return required
}

/** Test files that no required job and no job listed above runs. */
export function uncoveredTestFiles(workflow: Workflow, all: string[]): string[] {
  const required = requiredJobs(workflow)
  const covered = new Set(
    testLanes(workflow, all)
      .filter(({ job }) => required.has(job) || job in LANES_OUTSIDE_REQUIRED_CHECK)
      .flatMap(({ files }) => files)
  )
  return all.filter((file) => !covered.has(file))
}

if (import.meta.main) {
  const workflow = readCiWorkflow()
  const all = repositoryTestFiles()
  for (const { job, step, files } of testLanes(workflow, all))
    console.log(`${String(files.length).padStart(5)}  ${job}: ${step}`)
  const uncovered = uncoveredTestFiles(workflow, all)
  console.log(`${all.length} test files, ${uncovered.length} that no CI job runs`)
  for (const file of uncovered) console.log(`  ${file}`)
  if (uncovered.length) process.exitCode = 1
}
