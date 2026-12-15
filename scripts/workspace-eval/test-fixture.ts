import type { WireRequest } from './provider'
import { diagnosticReport, V10, V10_MODEL, V10_SCENARIOS } from './v10-contract'

export const owner = 'a'.repeat(43)
export const operator = 'b'.repeat(43)
export const fakeKey = 'sk-ant-fake-not-a-real-credential-1982'
export const origin = 'https://eval.example.test'

// Broker-only tests request a known number of turns. They have no scorer or alternate job format;
// v10.test.ts covers the actual worker, tool fixtures and enum grading.
export const syntheticSystem = 'Synthetic broker fixture'
export const testRun =
  (turns = 1) =>
  async (turn: WireRequest) => {
    for (let i = 0; i < turns; i++) await turn({ system: syntheticSystem, messages: [] })
    return diagnosticReport({
      schemaVersion: 1,
      harnessRevision: V10.harnessRevision,
      harnessCommit: V10.harnessCommit,
      base: V10.baselineCommit,
      candidate: V10.candidateCommit,
      status: 'complete',
      plannedRuns: V10.plannedRuns,
      failedRuns: 0,
      runs: V10_SCENARIOS.flatMap((scenario) =>
        ['base', 'candidate'].map((variant) => ({
          scenario,
          variant,
          model: V10_MODEL,
          tier: 'standard',
          repeat: 1,
          route: scenario === 'assistant-inquiry-reply' ? 'inbox-send' : 'head-pinned-helper',
          outcome: 'accepted',
          passed: true,
        }))
      ),
    })
  }
