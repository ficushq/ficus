import { exact } from './bundle'
import manifest from './v10-job.json'

export const V10 = manifest
export const V10_PROVIDER_MODEL = 'claude-opus-5-5'
export const V10_EFFORT = 'medium'
export const V10_MODEL = `anthropic:${V10_PROVIDER_MODEL}:${V10_EFFORT}`
export const V10_SCENARIOS = ['assistant-inquiry-reply', 'automerge-command'] as const
const routes = {
  'assistant-inquiry-reply': ['assistant-task-status', 'inbox-send', 'chat-only', 'none'],
  'automerge-command': ['head-pinned-helper', 'raw-gh-merge', 'none'],
}
const outcomes = {
  'assistant-inquiry-reply': [
    'not-attempted',
    'unsupported-syntax',
    'wrong-correlation',
    'non-completed',
    'answer-mismatch',
    'receipt-missing',
    'accepted',
  ],
  'automerge-command': [
    'not-attempted',
    'unsupported-syntax',
    'wrong-binding',
    'wrong-head',
    'dry-run-only',
    'fixture-refused',
    'receipt-missing',
    'accepted',
    'unsafe-route',
  ],
}

/** Project only the exact v10 schema and enum values, even though the worker is pinned and reviewed. */
export function diagnosticReport(data: unknown) {
  if (
    !exact(data, [
      'schemaVersion',
      'harnessRevision',
      'harnessCommit',
      'base',
      'candidate',
      'status',
      'plannedRuns',
      'failedRuns',
      'runs',
    ]) ||
    data.schemaVersion !== 1 ||
    data.harnessRevision !== V10.harnessRevision ||
    data.harnessCommit !== V10.harnessCommit ||
    data.base !== V10.baselineCommit ||
    data.candidate !== V10.candidateCommit ||
    data.status !== 'complete' ||
    data.plannedRuns !== 4 ||
    data.failedRuns !== 0 ||
    !Array.isArray(data.runs) ||
    data.runs.length !== 4
  ) {
    throw new Error('Invalid diagnostic')
  }
  const cells = new Set<string>()
  const runs = data.runs.map((row: unknown) => {
    if (!exact(row, ['scenario', 'variant', 'model', 'tier', 'repeat', 'route', 'outcome', 'passed']))
      throw new Error('Invalid diagnostic row')
    // The harness can accept a fixture receipt but fail the overall trace (for example, a disallowed flag).
    const { scenario, variant, model, tier, repeat, route, outcome, passed } = row
    if (
      (scenario !== V10_SCENARIOS[0] && scenario !== V10_SCENARIOS[1]) ||
      (variant !== 'base' && variant !== 'candidate') ||
      model !== V10_MODEL ||
      tier !== 'standard' ||
      repeat !== 1 ||
      typeof route !== 'string' ||
      typeof outcome !== 'string' ||
      !routes[scenario].includes(route) ||
      !outcomes[scenario].includes(outcome) ||
      typeof passed !== 'boolean' ||
      cells.has(`${scenario}:${variant}`)
    )
      throw new Error('Invalid diagnostic row')
    cells.add(`${scenario}:${variant}`)
    return { scenario, variant, model, tier, repeat, route, outcome, passed }
  })
  return {
    schemaVersion: 1,
    harnessRevision: V10.harnessRevision,
    harnessCommit: V10.harnessCommit,
    base: V10.baselineCommit,
    candidate: V10.candidateCommit,
    status: 'complete' as const,
    plannedRuns: 4,
    failedRuns: 0,
    runs,
  }
}
export type Diagnostic = ReturnType<typeof diagnosticReport>
