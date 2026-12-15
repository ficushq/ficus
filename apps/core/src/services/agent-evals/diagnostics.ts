import type { BatchSnapshot } from './batch'
import { HARNESS_REVISION } from './define'
import type { RecordedRun } from './run'

/** An allowlisted artifact: never copy a trace, verdict reason, error, command or tool result. */
export function diagnosticSnapshot(
  batch: BatchSnapshot<RecordedRun>,
  refs: { base: string; candidate: string },
  harnessCommit: string
) {
  return {
    schemaVersion: 1,
    harnessRevision: HARNESS_REVISION,
    harnessCommit,
    base: refs.base,
    candidate: refs.candidate,
    status: batch.status,
    plannedRuns: batch.plannedRuns,
    failedRuns: batch.failedJobs.length,
    runs: batch.runs.map((run) => {
      const variant = run.commit === refs.base ? 'base' : run.commit === refs.candidate ? 'candidate' : null
      if (!variant || !run.diagnostic) throw new Error('Expected a pinned run with enum diagnostics')
      return {
        scenario: run.scenario,
        variant,
        model: run.model,
        tier: run.tier,
        repeat: run.repeat,
        route: run.diagnostic.route,
        outcome: run.diagnostic.outcome,
        passed: run.verdict.pass,
      }
    }),
  }
}
