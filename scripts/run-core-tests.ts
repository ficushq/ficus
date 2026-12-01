import { requireTestDbCapacity } from '../packages/shared/src/testDbCapacity'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { discoverTests, runTests } from './test-runner'
import { ownTestDb, sweepStaleTestDbs } from '../packages/shared/src/testDbLifecycle'
import { DEFAULT_SUBPROCESS_FILE_SECONDS, SUBPROCESS_FILE_SECONDS } from './subprocess-shard-seconds'
import { subprocessWeightDrift, weightDriftReport } from './subprocess-weight-drift'

/** CI's `subprocess-shards` matrix size; the workflow passes `--subprocess-shard <k>/3`. */
export const SUBPROCESS_SHARD_COUNT = 3

const repoRoot = resolve(import.meta.dir, '..')
const coreRoot = resolve(repoRoot, 'apps/core')

export const coreTestUsage = `Usage: bun run test [options] [file-or-directory...]

Runs Core tests with the database preload (FICUS_TEST_REQUIRE_DB=1), module-mock
and subprocess isolation, and completion checks.

With no paths, runs the full Core suite (the CI contract). With paths, runs only
the test files they name or contain; each keeps its normal lane (shared or isolated).
Paths are relative to apps/core (or the repository root) and must stay inside apps/core.

Options:
  -t, --test-name-pattern <regex>  Only run tests whose names match (passed to bun test;
                                   every isolated file must contain a match)
  --list                           Print the selected files per lane and exit without running
  --reverse                        Run files in reverse order
  --subprocess                     Run the full isolated lane only (CI subprocess job; any
                                   paths must be exactly the CI subprocess inventory)
  --subprocess-shard <k/3>         Run one of three disjoint, time-balanced file lists
                                   (k is 1, 2 or 3; requires --subprocess)
  -h, --help                       Show this help

Examples:
  bun run test src/services/maintenance/store.test.ts
  bun run test src/services/maintenance/store.test.ts -t "lease owner"
  bun run test --list src/services/machines`

export function coreTestPlan() {
  const workflow = Bun.YAML.parse(readFileSync(resolve(repoRoot, '.github/workflows/ci.yml'), 'utf8')) as {
    jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>
  }
  const step = workflow.jobs['subprocess-shards']!.steps.find((entry) => entry.name === 'Run real-subprocess tests')
  const subprocess = [...(step?.run ?? '').matchAll(/\bsrc\/[\w./-]+\.test\.ts\b/g)].map((match) => `./${match[0]}`)
  if (subprocess.length === 0 || new Set(subprocess).size !== subprocess.length)
    throw new Error('Subprocess lane inventory is empty or duplicated')
  const files = discoverTests(coreRoot, ['src'])
  for (const file of subprocess) if (!files.includes(file)) throw new Error(`Subprocess lane file is missing: ${file}`)
  // Bun's module replacements persist for the life of a process. Detect these
  // tests automatically so a new SDK mock cannot silently poison other files.
  const moduleMocks = files.filter((file) =>
    /\bmock\s*\.\s*module\s*\(/.test(readFileSync(resolve(coreRoot, file), 'utf8'))
  )
  const isolated = new Set([...subprocess, ...moduleMocks])
  return { shared: files.filter((file) => !isolated.has(file)), isolated: [...isolated].sort(), files, subprocess }
}

export type CoreTestOptions =
  | { help: true }
  | {
      help: false
      paths: string[]
      list: boolean
      reverse: boolean
      subprocessOnly: boolean
      testNamePattern?: string
      subprocessShard?: number
    }

/** Parses runner arguments; throws on anything it cannot honor instead of falling back to the full suite. */
export function parseCoreTestArgs(args: string[]): CoreTestOptions {
  const paths: string[] = []
  let list = false
  let reverse = false
  let subprocessOnly = false
  let testNamePattern: string | undefined
  let subprocessShard: number | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '-h' || arg === '--help') return { help: true }
    else if (arg === '--list') list = true
    else if (arg === '--reverse') reverse = true
    else if (arg === '--subprocess') subprocessOnly = true
    else if (arg === '--subprocess-shard') {
      const match = args[++index]?.match(/^([1-9]\d*)\/([1-9]\d*)$/)
      const shard = Number(match?.[1])
      if (
        subprocessShard !== undefined ||
        !match ||
        Number(match[2]) !== SUBPROCESS_SHARD_COUNT ||
        shard > SUBPROCESS_SHARD_COUNT
      )
        throw new Error(
          `--subprocess-shard must be k/${SUBPROCESS_SHARD_COUNT} with k from 1 to ${SUBPROCESS_SHARD_COUNT}, given once`
        )
      subprocessShard = shard
    } else if (arg === '-t' || arg === '--test-name-pattern' || arg.startsWith('--test-name-pattern=')) {
      if (testNamePattern !== undefined) throw new Error('Test name pattern given more than once')
      testNamePattern = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++index]
      if (!testNamePattern) throw new Error(`${arg.split('=')[0]} requires a non-empty pattern`)
    } else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`)
    else paths.push(arg)
  }
  if (subprocessShard !== undefined && !subprocessOnly) throw new Error('--subprocess-shard requires --subprocess')
  if (subprocessOnly && testNamePattern !== undefined)
    throw new Error('--subprocess runs the full isolated lane and cannot be combined with a test name pattern')
  if (testNamePattern !== undefined && paths.length === 0)
    throw new Error('A test name pattern requires at least one path; it would otherwise run the full suite')
  return {
    help: false,
    paths,
    list,
    reverse,
    subprocessOnly,
    testNamePattern,
    ...(subprocessShard === undefined ? {} : { subprocessShard }),
  }
}

/**
 * `--subprocess` always runs the full isolated lane. CI passes the lane's file
 * inventory after it (coreTestPlan reads that list from ci.yml), so accept
 * paths only when they are exactly that inventory; anything else would be
 * silently ignored, so it fails instead.
 */
export function selectSubprocessLane(
  plan: ReturnType<typeof coreTestPlan>,
  paths: string[],
  cwd = process.cwd()
): { shared: string[]; isolated: string[] } {
  if (paths.length > 0) {
    const given = new Set(paths.map((path) => `./${relative(coreRoot, resolve(cwd, path))}`))
    const inventory = new Set(plan.subprocess)
    if (given.size !== inventory.size || [...given].some((file) => !inventory.has(file)))
      throw new Error(
        '--subprocess runs the full isolated lane; its paths must be exactly the CI subprocess inventory. Omit --subprocess to run specific files.'
      )
  }
  return { shared: [], isolated: plan.isolated }
}

/**
 * Partitions the FULL isolated inventory (including auto-detected module mocks)
 * into `count` disjoint lists with near-equal measured time: files go, slowest
 * first, to the list with the least time so far (ties: lower path, lower list).
 * The result depends only on the file list and the weight table, so every
 * shard job computes the same split. Timing data never filters membership: a
 * file without a measurement still runs, weighted DEFAULT_SUBPROCESS_FILE_SECONDS.
 */
export function subprocessShards(
  files: string[],
  count = SUBPROCESS_SHARD_COUNT,
  seconds: Readonly<Record<string, number>> = SUBPROCESS_FILE_SECONDS
): string[][] {
  const weight = (file: string) => seconds[file] ?? DEFAULT_SUBPROCESS_FILE_SECONDS
  const totals = Array.from({ length: count }, () => 0)
  const assigned = new Map<string, number>()
  const ordered = [...new Set(files)].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0))
  for (const file of ordered) {
    const target = totals.indexOf(Math.min(...totals))
    assigned.set(file, target)
    totals[target]! += weight(file)
  }
  return totals.map((_, index) => files.filter((file) => assigned.get(file) === index))
}

/** One shard's files, in inventory order. `shard` is 1-based. */
export function subprocessShardFiles(files: string[], shard: number, count = SUBPROCESS_SHARD_COUNT): string[] {
  if (!Number.isInteger(shard) || shard < 1 || shard > count) throw new Error(`No subprocess shard ${shard}/${count}`)
  return subprocessShards(files, count)[shard - 1]!
}

/** Resolves path arguments to discovered Core test files, keeping each file's normal lane. */
export function selectCoreTests(
  plan: ReturnType<typeof coreTestPlan>,
  paths: string[],
  cwd = process.cwd()
): { shared: string[]; isolated: string[] } {
  if (paths.length === 0) return { shared: plan.shared, isolated: plan.isolated }
  const selected = new Set<string>()
  for (const path of paths) {
    const candidates = isAbsolute(path) ? [path] : [resolve(cwd, path), resolve(repoRoot, path)]
    const absolute = candidates.find((candidate) => existsSync(candidate))
    if (!absolute) throw new Error(`No such file or directory: ${path}`)
    const fromCore = relative(coreRoot, absolute)
    if (fromCore.startsWith('..') || isAbsolute(fromCore)) throw new Error(`Path is outside apps/core: ${path}`)
    let files: string[]
    try {
      files = discoverTests(coreRoot, [fromCore || '.'])
    } catch {
      throw new Error(`No Core test files match: ${path}`)
    }
    const known = files.filter((file) => plan.files.includes(file))
    if (known.length === 0) throw new Error(`No Core test files match: ${path}`)
    for (const file of known) selected.add(file)
  }
  return {
    shared: plan.shared.filter((file) => selected.has(file)),
    isolated: plan.isolated.filter((file) => selected.has(file)),
  }
}

if (import.meta.main) {
  let options: CoreTestOptions
  try {
    options = parseCoreTestArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${coreTestUsage}`)
    process.exit(2)
  }
  if (options.help) {
    console.log(coreTestUsage)
    process.exit(0)
  }
  // The package contract needs the database: keep the preload's fail-fast exit
  // instead of its local no-database fallback (apps/core test-db-fallback.ts).
  process.env.FICUS_TEST_REQUIRE_DB = '1'
  const plan = coreTestPlan()
  let selection: { shared: string[]; isolated: string[] }
  try {
    selection = options.subprocessOnly
      ? selectSubprocessLane(plan, options.paths)
      : selectCoreTests(plan, options.paths)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  }
  if (options.subprocessShard) selection.isolated = subprocessShardFiles(selection.isolated, options.subprocessShard)
  const { reverse, subprocessOnly } = options
  // CI's core job skips the isolated lane, which runs in its own job. Focused
  // runs always execute what was asked for.
  const coreOnly = !subprocessOnly && options.paths.length === 0 && process.env.FICUS_TEST_SKIP_SUBPROCESS === '1'
  const runShared = !subprocessOnly && selection.shared.length > 0
  const runIsolated = !coreOnly && selection.isolated.length > 0
  if (options.list) {
    for (const file of runShared ? selection.shared : []) console.log(`shared   ${file}`)
    for (const file of runIsolated ? selection.isolated : []) console.log(`isolated ${file}`)
    process.exit(0)
  }
  // One lifetime across the sequential lanes; preloads borrow the token and
  // keep schema reuse, but no container remains after the owning runner exits.
  // runTests handles child cancellation before this session's final teardown.
  const interrupted = (signal: NodeJS.Signals) => {
    process.exitCode = signal === 'SIGINT' ? 130 : 143
  }
  const onInt = () => interrupted('SIGINT')
  const onTerm = () => interrupted('SIGTERM')
  process.once('SIGINT', onInt)
  process.once('SIGTERM', onTerm)
  const deadline =
    process.env.FICUS_TEST_DEADLINE_MS === undefined ? undefined : Number(process.env.FICUS_TEST_DEADLINE_MS)
  let session: ReturnType<typeof ownTestDb> | undefined
  try {
    // Full-suite/mutation work still requires capacity up front and shares a
    // lifetime across lanes. Focused runs let each DB-using child acquire its
    // lifetime lazily; a pure focused selection must not even probe Docker.
    const ownsSuite =
      (options.paths.length === 0 || options.subprocessOnly) && (deadline === undefined || deadline > Date.now())
    if (ownsSuite) requireTestDbCapacity()
    if (ownsSuite && !process.env.DATABASE_URL) {
      sweepStaleTestDbs(repoRoot)
      session = ownTestDb(repoRoot, { handleSignals: false })
    }
    if (process.exitCode) throw new Error('Test run interrupted before startup')
    const args = options.testNamePattern === undefined ? [] : [`--test-name-pattern=${options.testNamePattern}`]
    if (runShared) await runTests({ cwd: coreRoot, roots: selection.shared, reverse, args })
    if (runIsolated)
      await runTests({
        cwd: coreRoot,
        roots: selection.isolated,
        isolated: true,
        reverse,
        cacheSchema: true,
        args,
        deadline,
        // The weights are CI lane measurements, so only the CI lane compares
        // against them. Advisory: drift warns in the summary, never fails.
        ...(subprocessOnly ? { timingNotes: (timings) => weightDriftReport(subprocessWeightDrift(timings)) } : {}),
      })
  } finally {
    session?.release()
    process.removeListener('SIGINT', onInt)
    process.removeListener('SIGTERM', onTerm)
  }
}
