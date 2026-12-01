import { expect, test } from 'bun:test'
import { DEFAULT_SUBPROCESS_FILE_SECONDS, SUBPROCESS_FILE_SECONDS } from '../scripts/subprocess-shard-seconds'
import {
  WEIGHT_DRIFT_MAX_SLOWER_SECONDS,
  WEIGHT_DRIFT_MIN_RATIO,
  WEIGHT_DRIFT_MIN_SECONDS,
  subprocessWeightDrift,
  weightDriftReport,
} from '../scripts/subprocess-weight-drift'

const weights = {
  './src/slow.test.ts': 100,
  './src/mid.test.ts': 50,
  './src/fast.test.ts': 10,
  './src/tiny.test.ts': 1,
}
const passed = (file: string, seconds: number) => ({ files: [file], status: 'PASSED', durationMs: seconds * 1000 })

test('the threshold is a large margin: both 15 seconds apart and a factor of 2', () => {
  expect(WEIGHT_DRIFT_MIN_SECONDS).toBe(15)
  expect(WEIGHT_DRIFT_MIN_RATIO).toBe(2)
  const drift = (file: string, seconds: number) => subprocessWeightDrift([passed(file, seconds)], weights, 10)
  // Ratio met but under 15 seconds apart: a 1s file taking 14s stays quiet.
  expect(drift('./src/tiny.test.ts', 14)).toEqual([])
  expect(drift('./src/tiny.test.ts', 16)).toHaveLength(1)
  // 15 seconds apart but under 2x: normal variance of a slow file stays quiet.
  expect(drift('./src/slow.test.ts', 129.9)).toEqual([])
  expect(drift('./src/slow.test.ts', 60)).toEqual([])
  expect(drift('./src/slow.test.ts', 200)).toHaveLength(1)
  // Both directions: an overweighted file distorts the balance too.
  expect(drift('./src/slow.test.ts', 50)).toEqual([
    { file: './src/slow.test.ts', weightSeconds: 100, measuredSeconds: 50, listed: true },
  ])
  expect(drift('./src/fast.test.ts', 24.9)).toEqual([])
  expect(drift('./src/fast.test.ts', 25)).toEqual([
    { file: './src/fast.test.ts', weightSeconds: 10, measuredSeconds: 25, listed: true },
  ])
})

test('a heavy file 30 seconds slower than its weight warns even under 2x', () => {
  expect(WEIGHT_DRIFT_MAX_SLOWER_SECONDS).toBe(30)
  const drift = (file: string, seconds: number) => subprocessWeightDrift([passed(file, seconds)], weights, 10)
  // feedback-routing-sized: weighted 100s, quiet up to 30s over, warns at 130s rather than 200s.
  expect(drift('./src/slow.test.ts', 129.9)).toEqual([])
  expect(drift('./src/slow.test.ts', 130)).toEqual([
    { file: './src/slow.test.ts', weightSeconds: 100, measuredSeconds: 130, listed: true },
  ])
  expect(drift('./src/mid.test.ts', 79.9)).toEqual([])
  expect(drift('./src/mid.test.ts', 80)).toHaveLength(1)
  // Only the slower direction: a heavy file 30+ seconds faster than its weight still needs 2x.
  expect(drift('./src/slow.test.ts', 51)).toEqual([])
  expect(drift('./src/slow.test.ts', 70)).toEqual([])
  expect(drift('./src/mid.test.ts', 25.1)).toEqual([])
  expect(drift('./src/mid.test.ts', 25)).toHaveLength(1)
  // Unlisted files are compared with the default weight by the same rule.
  expect(subprocessWeightDrift([passed('./src/new.test.ts', 129)], {}, 100)).toEqual([])
  expect(subprocessWeightDrift([passed('./src/new.test.ts', 130)], {}, 100)).toEqual([
    { file: './src/new.test.ts', weightSeconds: 100, measuredSeconds: 130, listed: false },
  ])
})

test('an unlisted file is compared with the default weight and marked as unlisted', () => {
  expect(subprocessWeightDrift([passed('./src/new.test.ts', 40)], weights, 10)).toEqual([
    { file: './src/new.test.ts', weightSeconds: 10, measuredSeconds: 40, listed: false },
  ])
  expect(subprocessWeightDrift([passed('./src/new.test.ts', 20)], weights, 10)).toEqual([])
  // Inherited object keys are not table entries.
  expect(subprocessWeightDrift([passed('toString', 40)], weights, 10)[0]!.listed).toBe(false)
})

test('only passing single-file timings are compared, largest drift first', () => {
  const timings = [
    { files: ['./src/fast.test.ts'], status: 'FAILED', durationMs: 90_000 },
    { files: ['./src/fast.test.ts'], status: 'INCOMPLETE', durationMs: 90_000 },
    { files: ['./src/slow.test.ts'], status: 'UNSTARTED', durationMs: 0 },
    { files: ['./src/fast.test.ts', './src/tiny.test.ts'], status: 'PASSED', durationMs: 900_000 },
    passed('./src/b.test.ts', 40),
    passed('./src/a.test.ts', 40),
    passed('./src/slow.test.ts', 300),
  ]
  expect(subprocessWeightDrift(timings, weights, 10).map((drift) => drift.file)).toEqual([
    './src/slow.test.ts',
    './src/a.test.ts',
    './src/b.test.ts',
  ])
})

test('the summary names the file, its weight, its measured time and how to update the weight', () => {
  const { lines, annotations } = weightDriftReport([
    { file: './src/slow.test.ts', weightSeconds: 100, measuredSeconds: 212.345, listed: true },
    { file: './src/new.test.ts', weightSeconds: 10, measuredSeconds: 40, listed: false },
  ])
  expect(lines).toEqual([
    '',
    'WARNING: shard weight drift (warning only; flags passing files whose time and weight differ by 15s and 2x, or that run 30s over their weight)',
    'WARNING ./src/slow.test.ts took 212.3s but its shard weight is 100s. If this holds on main, update its entry in scripts/subprocess-shard-seconds.ts with its p90 seconds from recent passing subprocess-shards runs, rounded up (docs/wiki/ci-cd.md).',
    'WARNING ./src/new.test.ts took 40.0s but it has no shard weight (default 10s). If this holds on main, add it to scripts/subprocess-shard-seconds.ts with its p90 seconds from recent passing subprocess-shards runs, rounded up (docs/wiki/ci-cd.md).',
  ])
  expect(annotations).toEqual([
    `::warning title=Subprocess shard weight drift::${lines[2]!.slice('WARNING '.length)}`,
    `::warning title=Subprocess shard weight drift::${lines[3]!.slice('WARNING '.length)}`,
  ])
})

test('annotation messages escape workflow-command characters', () => {
  const { annotations } = weightDriftReport([
    { file: './src/100%\nodd.test.ts', weightSeconds: 10, measuredSeconds: 40, listed: false },
  ])
  expect(annotations[0]).toContain('./src/100%25%0Aodd.test.ts')
  expect(annotations[0]).not.toContain('\n')
})

test('no drift prints one quiet confirmation and no annotation', () => {
  expect(weightDriftReport([])).toEqual({
    lines: ['', 'Shard weights: no passing file differs from its weight by 15s and 2x or runs 30s over it.'],
    annotations: [],
  })
})

test('the defaults compare against the real weight table', () => {
  const [file, weight] = Object.entries(SUBPROCESS_FILE_SECONDS)[0]!
  expect(subprocessWeightDrift([passed(file, weight)])).toEqual([])
  expect(subprocessWeightDrift([passed(file, weight + 60)])).toEqual([
    { file, weightSeconds: weight, measuredSeconds: weight + 60, listed: true },
  ])
  // The heaviest real weight warns 30 seconds over it, well before twice it.
  const [heavy, heaviest] = Object.entries(SUBPROCESS_FILE_SECONDS).sort((a, b) => b[1] - a[1])[0]!
  expect(heaviest).toBeGreaterThan(2 * WEIGHT_DRIFT_MAX_SLOWER_SECONDS)
  expect(subprocessWeightDrift([passed(heavy, heaviest + WEIGHT_DRIFT_MAX_SLOWER_SECONDS - 1)])).toEqual([])
  expect(subprocessWeightDrift([passed(heavy, heaviest + WEIGHT_DRIFT_MAX_SLOWER_SECONDS)])).toEqual([
    {
      file: heavy,
      weightSeconds: heaviest,
      measuredSeconds: heaviest + WEIGHT_DRIFT_MAX_SLOWER_SECONDS,
      listed: true,
    },
  ])
  expect(
    subprocessWeightDrift([passed('./src/not-in-the-table.test.ts', DEFAULT_SUBPROCESS_FILE_SECONDS * 4)])
  ).toEqual([
    {
      file: './src/not-in-the-table.test.ts',
      weightSeconds: DEFAULT_SUBPROCESS_FILE_SECONDS,
      measuredSeconds: DEFAULT_SUBPROCESS_FILE_SECONDS * 4,
      listed: false,
    },
  ])
})
