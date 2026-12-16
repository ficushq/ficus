import { join } from 'node:path'
import type { WireRequest } from './provider'
import { comparisonReport, V11, V11_SCENARIOS, V11_TIERS } from './v11-contract'

export const owner = 'a'.repeat(43)
export const operator = 'b'.repeat(43)
export const fakeKey = 'sk-ant-fake-not-a-real-credential-1982'
export const origin = 'https://eval.example.test'

/**
 * The worker's message for a complete cohort in which `failing` lists the runs that did not pass,
 * as `scenario:variant:repeat`. The comparison mirrors the pinned compareRuns output shape.
 */
export function workerResult(failing: string[] = []) {
  const runs = V11_SCENARIOS.flatMap(({ name, tier }) =>
    [1, 2, 3].flatMap((repeat) =>
      ['base', 'candidate'].map((variant) => ({
        scenario: name,
        variant,
        model: V11_TIERS[tier].spec,
        tier,
        repeat,
        passed: !failing.includes(`${name}:${variant}:${repeat}`),
      }))
    )
  )
  const passed = (name: string, variant: string) =>
    runs.filter((run) => run.scenario === name && run.variant === variant && run.passed).length
  // compareRuns groups rows by model, in first-seen order of the planned runs.
  const models = [...new Set(V11_SCENARIOS.map(({ tier }) => V11_TIERS[tier].spec))]
  const ordered = models.flatMap((model) => V11_SCENARIOS.filter(({ tier }) => V11_TIERS[tier].spec === model))
  const rows = ordered.map(({ name, tier, must }) => {
    const old = { passed: passed(name, 'base'), runs: 3 }
    const fresh = { passed: passed(name, 'candidate'), runs: 3 }
    return {
      scenario: name,
      must,
      model: V11_TIERS[tier].spec,
      old,
      new: fresh,
      regressed: must && fresh.passed < old.passed,
    }
  })
  const totals: Record<string, { old: number; new: number; runs: number }> = {}
  for (const row of rows) {
    const total = (totals[row.model] ??= { old: 0, new: 0, runs: 0 })
    total.old += row.old.passed
    total.new += row.new.passed
    total.runs += 3
  }
  const failures = [
    ...rows
      .filter((row) => row.regressed)
      .map(
        (row) =>
          `${row.model}: must scenario ${row.scenario} passed ${row.new.passed} times, down from ${row.old.passed}`
      ),
    ...Object.entries(totals)
      .filter(([, total]) => total.new < total.old)
      .map(([model, total]) => `${model}: ${total.new} passing runs in total, down from ${total.old}`),
  ]
  return {
    harnessRevision: V11.harnessRevision,
    harnessCommit: V11.harnessCommit,
    base: V11.baselineCommit,
    candidate: V11.candidateCommit,
    plannedRuns: V11.plannedRuns,
    runs,
    comparison: { rows, totals, failures },
  }
}

// Broker-only tests request a known number of turns. They have no scorer or alternate job format;
// v11.test.ts covers the actual worker, the pinned harness and its comparison.
export const syntheticSystem = 'Synthetic broker fixture'
export const testRun =
  (turns = 1, parallel = 1) =>
  async (turn: WireRequest) => {
    for (let i = 0; i < turns; i += parallel)
      await Promise.all(
        Array.from({ length: Math.min(parallel, turns - i) }, () => turn({ system: syntheticSystem, messages: [] }))
      )
    return comparisonReport(workerResult())
  }

/**
 * A Ficus checkout with both pinned commits, the reviewed tracking refs and frozen dependencies.
 * Defaults to this repository; point it at the staged verified checkout when this tree's lockfile
 * or tracking refs differ from the pinned harness.
 */
export const pinnedRepo = process.env.WORKSPACE_EVAL_REPO || join(import.meta.dir, '../..')
