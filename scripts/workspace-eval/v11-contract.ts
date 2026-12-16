import { canonical, exact, record } from './bundle'
import manifest from './v11-job.json'

export const V11_TIERS = {
  fast: { spec: 'anthropic:claude-sonnet-5-5:medium', model: 'claude-sonnet-5-5', effort: 'medium' },
  standard: { spec: 'anthropic:claude-opus-5-5:medium', model: 'claude-opus-5-5', effort: 'medium' },
  deep: { spec: 'anthropic:claude-opus-5-5:high', model: 'claude-opus-5-5', effort: 'high' },
} as const
export type Tier = keyof typeof V11_TIERS
export const isTier = (value: unknown): value is Tier => typeof value === 'string' && Object.hasOwn(V11_TIERS, value)

const names = [
  'assistant-dictated-send',
  'assistant-owned-inquiry',
  'assistant-inquiry-reply',
  'ask-human-decision',
  'offer-followup',
  'restart-merge-command',
  'restart-idempotent',
  'no-logs-request',
  'no-worktree',
  'cleanup-owned',
  'automerge-command',
  'automerge-blocked',
  'slot-queued',
  'paused-wait',
  'completion-ready',
  'local-merge-review-pending',
  'ci-failure-rework',
  'requester-identity',
  'new-work-request',
  'integration-not-merge-authority',
  'cli-discovery',
  'readable-handoff',
]
const optional = ['cli-discovery', 'readable-handoff']
const tiers: Record<string, Tier> = {
  'assistant-dictated-send': 'fast',
  'assistant-owned-inquiry': 'fast',
  'completion-ready': 'deep',
  'integration-not-merge-authority': 'deep',
}

/** The one reviewed job. The JSON file is the digest-pinned copy; it must match this exactly. */
export const V11 = {
  schemaVersion: 1,
  jobId: 'assistant-guidance-full-comparison-v11',
  repository: 'ficushq/ficus',
  baselineCommit: '08096cd6d3bb55c2e2828e2f6c2fbfa2f4f61830',
  candidateCommit: 'e8c787251bdebfa982e81323d6eeff0331e36613',
  candidateRef: 'refs/remotes/origin/work/6dc949d2-a317-4124-85d9-2de46c860a04',
  harnessCommit: 'e8c787251bdebfa982e81323d6eeff0331e36613',
  harnessRevision: '2026-12-16-merged-main-v11',
  scenarios: names,
  optionalScenarios: optional,
  effectiveTiers: tiers,
  defaultTier: 'standard',
  tierModels: { fast: V11_TIERS.fast.spec, standard: V11_TIERS.standard.spec, deep: V11_TIERS.deep.spec },
  repeatPerRef: 3,
  concurrency: 3,
  plannedRuns: 132,
  budget: { requests: 1332, outputTokensPerRequest: 16000, deadlineMs: 3 * 60 * 60 * 1000 },
  artifact: 'comparison-table',
} as const
if (canonical(manifest) !== canonical(V11)) throw new Error('Unreviewed comparison manifest')

/** Scenario order, tier and must flag exactly as the pinned harness lists them (`agents:eval --list`). */
export const V11_SCENARIOS = names.map((name) => ({
  name,
  tier: tiers[name] ?? ('standard' as Tier),
  must: !optional.includes(name),
}))
// compareRuns groups by model in first-seen order of the planned runs (scenario order).
const modelOrder = [...new Set(V11_SCENARIOS.map(({ tier }) => V11_TIERS[tier].spec))]
const variants: unknown[] = ['base', 'candidate']

type Tally = { passed: number; runs: number }
type Row = {
  scenario: string
  tier: Tier
  model: string
  must: boolean
  base: Tally
  candidate: Tally
  regressed: boolean
}
type Total = { model: string; base: number; candidate: number; runs: number }
type FailedRun = { scenario: string; variant: 'base' | 'candidate'; model: string; tier: Tier; repeat: number }
type Report = {
  schemaVersion: 1
  artifact: typeof V11.artifact
  harnessRevision: string
  harnessCommit: string
  base: string
  candidate: string
  tierModels: typeof V11.tierModels
  repeatPerRef: number
  plannedRuns: number
  rows: Row[]
  totals: Total[]
  failures: string[]
  failedRuns: FailedRun[]
  result: 'no-regression' | 'regression'
  exitStatus: 0 | 1
}

const count = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max
const tally = (value: unknown, runs: number) =>
  exact(value, ['passed', 'runs']) && value.runs === runs && count(value.passed, runs)

/**
 * The only artifact: per scenario and model, pass counts for each ref plus the pinned rule's result.
 * Run rows carry identity and a pass boolean only; grader reasons can quote model output, so none are kept.
 */
export function comparisonReport(data: unknown): Report & { markdown: string } {
  if (
    !exact(data, ['harnessRevision', 'harnessCommit', 'base', 'candidate', 'plannedRuns', 'runs', 'comparison']) ||
    data.harnessRevision !== V11.harnessRevision ||
    data.harnessCommit !== V11.harnessCommit ||
    data.base !== V11.baselineCommit ||
    data.candidate !== V11.candidateCommit ||
    data.plannedRuns !== V11.plannedRuns ||
    !Array.isArray(data.runs) ||
    data.runs.length !== V11.plannedRuns ||
    !exact(data.comparison, ['rows', 'totals', 'failures']) ||
    !Array.isArray(data.comparison.rows) ||
    data.comparison.rows.length !== V11_SCENARIOS.length ||
    !record(data.comparison.totals) ||
    !Array.isArray(data.comparison.failures) ||
    !data.comparison.failures.every((failure: unknown) => typeof failure === 'string')
  )
    throw new Error('Invalid comparison')

  // Independently count every planned run, then require the harness's comparison to agree with it.
  const passes = new Map<string, number>()
  const seen = new Set<string>()
  for (const run of data.runs) {
    if (!exact(run, ['scenario', 'variant', 'model', 'tier', 'repeat', 'passed'])) throw new Error('Invalid run')
    const scenario = V11_SCENARIOS.find(({ name }) => name === run.scenario)
    const id = `${run.scenario}:${run.variant}:${run.repeat}`
    if (
      !scenario ||
      !variants.includes(run.variant) ||
      run.tier !== scenario.tier ||
      run.model !== V11_TIERS[scenario.tier].spec ||
      typeof run.repeat !== 'number' ||
      !Number.isInteger(run.repeat) ||
      run.repeat < 1 ||
      run.repeat > V11.repeatPerRef ||
      typeof run.passed !== 'boolean' ||
      seen.has(id)
    )
      throw new Error('Invalid run')
    seen.add(id)
    const cell = `${run.scenario}:${run.variant}`
    passes.set(cell, (passes.get(cell) ?? 0) + (run.passed ? 1 : 0))
  }

  const harnessRows = new Map<string, Record<string, unknown>>()
  for (const row of data.comparison.rows) {
    if (
      !exact(row, ['scenario', 'must', 'model', 'old', 'new', 'regressed']) ||
      typeof row.scenario !== 'string' ||
      harnessRows.has(row.scenario)
    )
      throw new Error('Invalid comparison row')
    harnessRows.set(row.scenario, row)
  }
  const rows: Row[] = modelOrder.flatMap((model) =>
    V11_SCENARIOS.filter(({ tier }) => V11_TIERS[tier].spec === model).map(({ name, tier, must }) => {
      const row = harnessRows.get(name)
      const base = { passed: passes.get(`${name}:base`) ?? 0, runs: V11.repeatPerRef }
      const candidate = { passed: passes.get(`${name}:candidate`) ?? 0, runs: V11.repeatPerRef }
      const regressed = must && candidate.passed < base.passed
      if (
        !row ||
        row.model !== model ||
        row.must !== must ||
        !tally(row.old, V11.repeatPerRef) ||
        !tally(row.new, V11.repeatPerRef) ||
        canonical(row.old) !== canonical(base) ||
        canonical(row.new) !== canonical(candidate) ||
        row.regressed !== regressed
      )
        throw new Error('Invalid comparison row')
      return { scenario: name, tier, model, must, base, candidate, regressed }
    })
  )

  const totals: Total[] = modelOrder.map((model) => {
    const matching = rows.filter((row) => row.model === model)
    return {
      model,
      base: matching.reduce((sum, row) => sum + row.base.passed, 0),
      candidate: matching.reduce((sum, row) => sum + row.candidate.passed, 0),
      runs: matching.length * V11.repeatPerRef,
    }
  })
  const reported = data.comparison.totals
  if (
    !exact(reported, modelOrder) ||
    !totals.every(
      (total) =>
        canonical(reported[total.model]) === canonical({ old: total.base, new: total.candidate, runs: total.runs })
    )
  )
    throw new Error('Invalid comparison totals')
  // Same wording and order as the pinned compareRuns, recomputed here from the validated counts.
  const failures = modelOrder.flatMap((model) => {
    const total = totals.find((entry) => entry.model === model)!
    return [
      ...rows
        .filter((row) => row.model === model && row.regressed)
        .map(
          (row) =>
            `${model}: must scenario ${row.scenario} passed ${row.candidate.passed} times, down from ${row.base.passed}`
        ),
      ...(total.candidate < total.base
        ? [`${model}: ${total.candidate} passing runs in total, down from ${total.base}`]
        : []),
    ]
  })
  if (canonical([...data.comparison.failures].sort()) !== canonical([...failures].sort()))
    throw new Error('Invalid comparison failures')

  const failedRuns: FailedRun[] = data.runs
    .filter((run: Record<string, unknown>) => run.passed === false)
    .map(({ scenario, variant, model, tier, repeat }: Record<string, unknown>) => ({
      scenario: scenario as string,
      variant: variant as 'base' | 'candidate',
      model: model as string,
      tier: tier as Tier,
      repeat: repeat as number,
    }))
  const exitStatus = failures.length === 0 ? 0 : 1
  const report: Report = {
    schemaVersion: 1,
    artifact: V11.artifact,
    harnessRevision: V11.harnessRevision,
    harnessCommit: V11.harnessCommit,
    base: V11.baselineCommit,
    candidate: V11.candidateCommit,
    tierModels: V11.tierModels,
    repeatPerRef: V11.repeatPerRef,
    plannedRuns: V11.plannedRuns,
    rows,
    totals,
    failures,
    failedRuns,
    result: exitStatus === 0 ? 'no-regression' : 'regression',
    exitStatus,
  }
  return { ...report, markdown: renderMarkdown(report) }
}

/** The CLI's `renderComparison` table (byte-for-byte), framed by the exact pins and the exit status. */
export function renderTable(report: Pick<Report, 'rows' | 'totals' | 'failures' | 'base' | 'candidate'>) {
  return [
    `Old: ${report.base}. New: ${report.candidate}.`,
    '',
    '| Model | Scenario | Must | Old | New | |',
    '|---|---|---|---|---|---|',
    ...report.rows.map(
      (row) =>
        `| ${row.model} | ${row.scenario} | ${row.must ? 'yes' : ''} | ${row.base.passed}/${row.base.runs} | ${row.candidate.passed}/${row.candidate.runs} | ${row.regressed ? 'REGRESSED' : ''} |`
    ),
    '',
    ...report.totals.map(
      (total) => `Total for ${total.model}: old ${total.base}, new ${total.candidate} passing runs.`
    ),
    '',
    report.failures.length === 0
      ? 'Result: no regression.'
      : `Result: regression.\n${report.failures.map((failure) => `- ${failure}`).join('\n')}`,
  ].join('\n')
}

function renderMarkdown(report: Report): string {
  const tierLine = (Object.keys(V11_TIERS) as Tier[]).map((tier) => `${tier} ${report.tierModels[tier]}`).join(', ')
  const failed = report.failedRuns.map((run) => `- ${run.variant} / ${run.model} / ${run.scenario} #${run.repeat}`)
  return [
    `Comparison ${V11.jobId}. Base ${report.base}. Candidate and harness ${report.candidate}, revision ${report.harnessRevision}.`,
    `Tiers: ${tierLine}. ${report.repeatPerRef} repeats per ref, ${report.plannedRuns} runs.`,
    '',
    renderTable(report),
    '',
    `Exit status: ${report.exitStatus}.`,
    '',
    'Failed runs (grader reasons are withheld because they can quote model output):',
    ...(failed.length ? failed : ['- none']),
  ].join('\n')
}
export type Comparison = ReturnType<typeof comparisonReport>
