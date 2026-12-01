import { DEFAULT_SUBPROCESS_FILE_SECONDS, SUBPROCESS_FILE_SECONDS } from './subprocess-shard-seconds'
import type { FileTiming } from './test-runner'

/**
 * A passing file's measured time and its shard weight differ by a large margin
 * when they are at least this many seconds apart AND one is at least
 * WEIGHT_DRIFT_MIN_RATIO times the other. Both must hold: the seconds floor
 * keeps sub-second files (weight 1, measured 0.3s) quiet, and the ratio keeps
 * normal variance of the slow files quiet (feedback-routing ranges from 64s to
 * 106s against a weight of 103). Replaying 1,617 passing per-file samples from
 * 25 main runs (2026-12-01), this flags none; a ratio of 1.5 would already flag
 * routine runs. A new file left at the 10s default warns once it takes 25s.
 */
export const WEIGHT_DRIFT_MIN_SECONDS = 15
export const WEIGHT_DRIFT_MIN_RATIO = 2

/**
 * A passing file is also flagged, whatever the ratio, when it runs at least this
 * many seconds OVER its weight. The ratio alone lets a heavy file get far slower
 * before warning (feedback-routing, weighted 103s, would need 206s: nearly all
 * of the 110s headroom the 320s shard gate keeps). Weights are p90s, so in
 * 5,408 passing per-file samples from 80 main runs (2026-11-27 to 2026-12-01)
 * the largest excess was 10s (feedback-routing at 113s); 30s leaves three times
 * that margin and still warns while about 80s of the headroom remains. Only the
 * slower direction: an overweighted file wastes headroom but cannot hit the
 * deadline.
 */
export const WEIGHT_DRIFT_MAX_SLOWER_SECONDS = 30

const WEIGHT_TABLE = 'scripts/subprocess-shard-seconds.ts'

export type WeightDrift = {
  file: string
  weightSeconds: number
  measuredSeconds: number
  /** False when the file has no table entry and was balanced with the default weight. */
  listed: boolean
}

/**
 * Compares every PASSED single-file timing with its shard weight. Failed,
 * interrupted and unstarted files are skipped: their durations are cut short
 * and say nothing about how long the file takes.
 */
export function subprocessWeightDrift(
  timings: readonly FileTiming[],
  seconds: Readonly<Record<string, number>> = SUBPROCESS_FILE_SECONDS,
  defaultSeconds = DEFAULT_SUBPROCESS_FILE_SECONDS
): WeightDrift[] {
  const drifts: WeightDrift[] = []
  for (const timing of timings) {
    if (timing.status !== 'PASSED' || timing.files.length !== 1) continue
    const file = timing.files[0]!
    const listed = Object.hasOwn(seconds, file)
    const weightSeconds = listed ? seconds[file]! : defaultSeconds
    const measuredSeconds = timing.durationMs / 1000
    const larger = Math.max(weightSeconds, measuredSeconds)
    const smaller = Math.min(weightSeconds, measuredSeconds)
    const farApart = larger - smaller >= WEIGHT_DRIFT_MIN_SECONDS && larger >= smaller * WEIGHT_DRIFT_MIN_RATIO
    const muchSlower = measuredSeconds - weightSeconds >= WEIGHT_DRIFT_MAX_SLOWER_SECONDS
    if (farApart || muchSlower) drifts.push({ file, weightSeconds, measuredSeconds, listed })
  }
  return drifts.sort(
    (a, b) =>
      Math.abs(b.measuredSeconds - b.weightSeconds) - Math.abs(a.measuredSeconds - a.weightSeconds) ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  )
}

function describe({ file, weightSeconds, measuredSeconds, listed }: WeightDrift): string {
  const weight = listed ? `its shard weight is ${weightSeconds}s` : `it has no shard weight (default ${weightSeconds}s)`
  const fix = listed ? `update its entry in ${WEIGHT_TABLE}` : `add it to ${WEIGHT_TABLE}`
  return (
    `${file} took ${measuredSeconds.toFixed(1)}s but ${weight}. If this holds on main, ${fix} ` +
    `with its p90 seconds from recent passing subprocess-shards runs, rounded up (docs/wiki/ci-cd.md).`
  )
}

/**
 * Report lines for the runner's timing summary, plus one GitHub warning
 * annotation per drifting file. This never fails the lane: the weights only
 * balance the shards, and a stale weight is fixed by updating the table.
 */
export function weightDriftReport(drifts: readonly WeightDrift[]): { lines: string[]; annotations: string[] } {
  const ratioRule = `${WEIGHT_DRIFT_MIN_SECONDS}s and ${WEIGHT_DRIFT_MIN_RATIO}x`
  const slowerRule = `${WEIGHT_DRIFT_MAX_SLOWER_SECONDS}s`
  if (drifts.length === 0)
    return {
      lines: [
        '',
        `Shard weights: no passing file differs from its weight by ${ratioRule} or runs ${slowerRule} over it.`,
      ],
      annotations: [],
    }
  return {
    lines: [
      '',
      `WARNING: shard weight drift (warning only; flags passing files whose time and weight differ by ${ratioRule}, ` +
        `or that run ${slowerRule} over their weight)`,
      ...drifts.map((drift) => `WARNING ${describe(drift)}`),
    ],
    annotations: drifts.map(
      (drift) => `::warning title=Subprocess shard weight drift::${escapeCommand(describe(drift))}`
    ),
  }
}

/** GitHub workflow-command message escaping. */
function escapeCommand(message: string): string {
  return message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}
