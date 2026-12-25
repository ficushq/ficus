import { createHash } from 'node:crypto'

/**
 * What to tell the agent about the checks on one pull request commit, and when.
 *
 * GitHub never says "the last check is done": checks register one workflow at a time, reruns replace
 * them, and other apps add their own. So the result is computed from an observation of every check on
 * the head (`pr-checks.ts` reads it), and this module decides whether that observation is worth a
 * notice. Both functions are pure: the poller persists the returned state in its cursor, so webhooks,
 * polls and restarts all go through the same decision.
 *
 * At most two notices describe one round of checks on a commit:
 * - `failing`, as soon as one check has failed, whatever is still running;
 * - `finished`, once nothing is running and no further check is expected. It is left out when the
 *   `failing` notice already said that nothing else was running and nothing changed since.
 * A rerun starts another round, which is reported only when its result differs.
 */

/** GitHub registers check suites and Actions runs a little after a push, sometimes minutes later. */
export const CHECKS_REGISTER_MS = 5 * 60_000
/** Quiet time after the last check finished, for one that another check's completion starts. */
export const CHECKS_QUIET_MS = 60_000
/** How long a required check may be absent before the commit is reported without it. */
export const REQUIRED_CHECK_WAIT_MS = 15 * 60_000
/**
 * How long a check that may never end can stay unfinished once everything else is: another app's check
 * (a licence signature, a manual sign-off), or a GitHub Actions job waiting for a person to approve
 * its deployment. The commit is then reported with it named as unfinished. A GitHub Actions job that
 * is queued or running always ends, so it is always waited for.
 */
export const STALLED_CHECK_WAIT_MS = 30 * 60_000
/** A pull request first watched this long after its checks finished gets no notice about them. */
export const CHECKS_HISTORY_MS = 60 * 60_000
/** Failed or stopped checks listed with their links in one notice, and names in its other lists. */
const LISTED_CHECKS = 40
const LISTED_NAMES = 30
const ACTIONS_APP = 'github-actions'

export type CheckOutcome = 'running' | 'passed' | 'skipped' | 'failed' | 'stopped'
export interface HeadCheck {
  /** Changes when the check runs again, so a repeated failure is a new result. */
  id: string
  name: string
  workflow?: string
  outcome: CheckOutcome
  conclusion: string
  url?: string
  /** It can wait for a person or never be answered; see {@link STALLED_CHECK_WAIT_MS}. */
  mayStall?: true
}

export interface ChecksObservation {
  headSha: string
  checks: HeadCheck[]
  /** Every reported check name, including superseded and skipped ones, to match required checks. */
  names: string[]
  /** GitHub's time of the newest completion on the head; undefined when nothing completed. */
  lastActivityAt?: number
  /** When GitHub first created a check suite for the head, but no earlier than the pull request. */
  registeredAt?: number
}

export interface ListedCheck {
  name: string
  workflow?: string
  conclusion: string
  url?: string
  /** Named in this commit's earlier `failing` notice. */
  reported?: true
}

export type ChecksState = 'success' | 'failure' | 'cancelled' | 'skipped' | 'incomplete' | 'unknown'
export interface ChecksNotice {
  action: 'failing' | 'finished' | 'unreadable'
  state: ChecksState
  /** Identity of this result on this commit; the same result always has the same key. */
  key: string
  running: number
  passed: number
  skipped: number
  failed: number
  stopped: number
  listed: ListedCheck[]
  /** Required checks that never appeared. */
  missing: string[]
  /** Checks that are still unfinished in a `finished` notice, see {@link STALLED_CHECK_WAIT_MS}. */
  unfinished: string[]
  /** False when the base branch's required checks could not be read. */
  requiredKnown: boolean
}

/** Persisted in the polling cursor. */
export interface ChecksReportState {
  version: 1
  headSha: string
  firstSeenAt: number
  /** An earlier head of the pull request was watched, so `firstSeenAt` is when this one arrived. */
  sawPush: boolean
  /** Required check names of the base branch; null when unreadable. Absent until they were read. */
  required?: string[] | null
  reported?: {
    stage: 'failing' | 'finished' | 'unreadable'
    key: string
    result: string
    failures: string[]
    running: number
  }
}

/**
 * Provider text (a job, workflow or status name, which a pull request author can choose) on one
 * bounded line, so it can neither fake message structure nor carry an essay into an agent's inbox.
 */
export function safeCheckText(value: unknown, limit = 100): string {
  if (typeof value !== 'string') return ''
  const cleaned = [...value]
    .map((char) => (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(char) ? ' ' : char))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = [...cleaned]
  return chars.length > limit
    ? `${chars
        .slice(0, limit - 1)
        .join('')
        .trimEnd()}…`
    : cleaned
}

/** A check's own link, when it is a plain https URL; other apps choose theirs freely. */
export function safeCheckUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 300 || !/^https:\/\/[!-~]+$/.test(value)) return undefined
  try {
    const url = new URL(value)
    return url.username || url.password ? undefined : value
  } catch {
    return undefined
  }
}

type Raw = Record<string, any>
const list = (value: unknown): Raw[] =>
  Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : []
const time = (value: unknown) => {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : undefined
}

function outcomeOf(conclusion: string): Exclude<CheckOutcome, 'running'> {
  if (conclusion === 'success') return 'passed'
  if (conclusion === 'neutral' || conclusion === 'skipped') return 'skipped'
  if (conclusion === 'cancelled' || conclusion === 'stale') return 'stopped'
  // failure, timed_out, action_required, startup_failure, error, and anything GitHub adds later.
  return 'failed'
}

/** Two workflow files can share a name, so a run replaces another only within the same workflow. */
const workflowIdentity = (workflow: Raw | null | undefined) => String(workflow?.databaseId ?? workflow?.name ?? '')

/**
 * The checks that count on a head, from its GraphQL rollup contexts and check suites.
 *
 * A newer run of the same workflow, event and job replaces an older one, as on the pull request page,
 * and a run that a newer run of its workflow replaced counts only through a job the newer run does not
 * have, never through its suite or a cancelled job. GitHub Actions
 * suites cover what has no check run of its own: a run whose later jobs do not exist yet is still
 * running, and one that never started (an invalid workflow file, an approval it waits for) failed.
 * Suites of other apps count only through their check runs, because GitHub opens an empty suite for
 * every installed app and leaves it queued for good.
 */
export function readHeadChecks(
  headSha: string,
  contexts: unknown,
  suites: unknown,
  pullRequestCreatedAt?: unknown
): ChecksObservation {
  const checkRuns = list(contexts)
    .filter((node) => node.__typename === 'CheckRun' && Number.isSafeInteger(node.databaseId))
    .map((node) => {
      const run = node.checkSuite?.workflowRun
      return {
        node,
        app: String(node.checkSuite?.app?.slug ?? ''),
        runId: Number.isSafeInteger(run?.databaseId) ? (run.databaseId as number) : 0,
        workflow: safeCheckText(run?.workflow?.name),
        workflowId: workflowIdentity(run?.workflow),
        event: String(run?.event ?? ''),
      }
    })
  const statuses = list(contexts).filter((node) => node.__typename === 'StatusContext')
  const workflowSuites = list(suites)
    .filter((suite) => suite.app?.slug === ACTIONS_APP && Number.isSafeInteger(suite.workflowRun?.databaseId))
    .map((suite) => ({
      suite,
      runId: suite.workflowRun.databaseId as number,
      workflow: safeCheckText(suite.workflowRun.workflow?.name),
      workflowId: workflowIdentity(suite.workflowRun.workflow),
      event: String(suite.workflowRun.event ?? ''),
    }))
  const replaced = (run: { runId: number; workflowId: string; event: string }) =>
    workflowSuites.some(
      (other) => other.runId > run.runId && other.workflowId === run.workflowId && other.event === run.event
    )

  const latest = new Map<string, (typeof checkRuns)[number]>()
  for (const run of checkRuns) {
    const key = JSON.stringify([run.app, run.workflowId, run.event, run.node.name])
    const current = latest.get(key)
    if (
      !current ||
      run.runId > current.runId ||
      (run.runId === current.runId && run.node.databaseId > current.node.databaseId)
    )
      latest.set(key, run)
  }

  const checks: HeadCheck[] = []
  const activity: number[] = []
  /** Outcomes already listed per workflow run, so its suite adds only what no job shows. */
  const shown = new Map<number, Set<CheckOutcome>>()
  for (const { node, app, runId, workflow, workflowId, event } of latest.values()) {
    const completed = node.status === 'COMPLETED'
    const conclusion = completed ? String(node.conclusion ?? 'unknown').toLowerCase() : ''
    const outcome = completed ? outcomeOf(conclusion) : 'running'
    if (runId && outcome === 'stopped' && replaced({ runId, workflowId, event })) continue
    const at = completed ? time(node.completedAt) : undefined
    if (at !== undefined) activity.push(at)
    if (runId) shown.set(runId, (shown.get(runId) ?? new Set()).add(outcome))
    const url = safeCheckUrl(node.detailsUrl)
    checks.push({
      id: `run:${node.databaseId}`,
      name: safeCheckText(node.name) || 'Unnamed check',
      ...(workflow ? { workflow } : {}),
      outcome,
      conclusion,
      ...(url ? { url } : {}),
      ...(app !== ACTIONS_APP || node.status === 'WAITING' ? { mayStall: true as const } : {}),
    })
  }
  for (const node of statuses) {
    const state = String(node.state ?? '').toLowerCase()
    const outcome = state === 'pending' || state === 'expected' ? 'running' : outcomeOf(state)
    const at = outcome === 'running' ? undefined : time(node.createdAt)
    if (at !== undefined) activity.push(at)
    const url = safeCheckUrl(node.targetUrl)
    checks.push({
      // A status has no run identity: an app that posts the same state again reports nothing new.
      id: `status:${createHash('sha256').update(String(node.context)).digest('hex').slice(0, 16)}:${state}`,
      name: safeCheckText(node.context) || 'Unnamed status',
      outcome,
      conclusion: outcome === 'running' ? '' : state,
      ...(url ? { url } : {}),
      mayStall: true,
    })
  }
  for (const { suite, runId, workflow, workflowId, event } of workflowSuites) {
    const completed = suite.status === 'COMPLETED'
    const conclusion = completed ? String(suite.conclusion ?? 'unknown').toLowerCase() : ''
    const outcome = completed ? outcomeOf(conclusion) : 'running'
    if (completed) {
      const at = time(suite.updatedAt)
      if (at !== undefined) activity.push(at)
    }
    if (outcome === 'passed' || outcome === 'skipped' || shown.get(runId)?.has(outcome)) continue
    // However a replaced run ended, the newer run is the workflow's result. A job that only the older
    // run had is still counted above, through its own check run.
    if (completed && replaced({ runId, workflowId, event })) continue
    // A cancelled run whose jobs show why (one failed, say) adds nothing either.
    if (outcome === 'stopped' && shown.get(runId)?.has('failed')) continue
    const url = safeCheckUrl(suite.workflowRun.url)
    checks.push({
      id: `suite:${runId}:${conclusion}`,
      name: workflow || 'Unnamed workflow',
      outcome,
      conclusion,
      ...(url ? { url } : {}),
    })
  }

  const created = list(suites).flatMap((suite) => time(suite.createdAt) ?? [])
  const opened = time(pullRequestCreatedAt)
  return {
    headSha,
    checks,
    names: [
      ...new Set([
        ...checkRuns.map((run) => String(run.node.name ?? '')),
        ...statuses.map((node) => String(node.context ?? '')),
      ]),
    ],
    ...(activity.length ? { lastActivityAt: Math.max(...activity) } : {}),
    ...(created.length ? { registeredAt: Math.max(Math.min(...created), opened ?? 0) } : {}),
  }
}

/** The report state for the observed head; a new push starts over. Tolerates any stored cursor. */
export function checksReportState(stored: unknown, headSha: string, now: number): ChecksReportState {
  const state = stored as ChecksReportState | null | undefined
  const valid = state?.version === 1 && typeof state.headSha === 'string' && Number.isFinite(state.firstSeenAt)
  if (valid && state.headSha === headSha) return state
  return { version: 1, headSha, firstSeenAt: now, sawPush: valid }
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
/** Chained to the previous report, so failed, passed, failed again are three results, each sent once. */
const reportKey = (resource: string, state: ChecksReportState, stage: string, result: string) =>
  digest(['checks:v1', resource, state.headSha, state.reported?.key ?? null, stage, result])

/** When the head arrived on the pull request, as far as GitHub's times and the watch itself show. */
function arrivedAt(state: ChecksReportState, observation: ChecksObservation) {
  return state.sawPush ? state.firstSeenAt : (observation.registeredAt ?? state.firstSeenAt)
}

/** Since when nothing has finished on the head, or since it arrived. */
const quietSince = (state: ChecksReportState, observation: ChecksObservation) =>
  Math.max(arrivedAt(state, observation), observation.lastActivityAt ?? 0)

/**
 * Nothing is running that is still worth waiting for, and any check that this push or another check
 * starts has had time to appear.
 */
export function checksSettled(state: ChecksReportState, observation: ChecksObservation, now: number): boolean {
  const running = observation.checks.filter((check) => check.outcome === 'running')
  const quiet = now - quietSince(state, observation)
  return (
    running.every((check) => check.mayStall && quiet >= STALLED_CHECK_WAIT_MS) &&
    now - arrivedAt(state, observation) >= CHECKS_REGISTER_MS &&
    quiet >= CHECKS_QUIET_MS
  )
}

/**
 * Decide on one observation. `state.required` must be filled in once {@link checksSettled} holds.
 * `idle` says that nothing is left to wait for, so the head can be observed less often.
 */
export function reportChecks(
  resource: string,
  state: ChecksReportState,
  observation: ChecksObservation,
  now: number,
  firstObservation: boolean
): { state: ChecksReportState; notice?: ChecksNotice; idle: boolean } {
  const of = (outcome: CheckOutcome) => observation.checks.filter((check) => check.outcome === outcome)
  const running = of('running').length
  const failed = of('failed')
  const stopped = of('stopped')
  const failures = failed.map((check) => check.id).sort()
  const before = state.reported
  const notice = (
    action: ChecksNotice['action'],
    result: string,
    rest: Pick<ChecksNotice, 'state' | 'missing' | 'unfinished' | 'requiredKnown'> & { listed: HeadCheck[] }
  ): ChecksNotice => ({
    action,
    state: rest.state,
    key: reportKey(resource, state, action, result),
    running,
    passed: of('passed').length,
    skipped: of('skipped').length,
    failed: failed.length,
    stopped: stopped.length,
    listed: rest.listed.slice(0, LISTED_CHECKS).map(({ name, workflow, conclusion, url, id }) => ({
      name,
      ...(workflow ? { workflow } : {}),
      conclusion,
      ...(url ? { url } : {}),
      ...(before?.stage === 'failing' && before.failures.includes(id) ? { reported: true as const } : {}),
    })),
    missing: rest.missing,
    unfinished: rest.unfinished,
    requiredKnown: rest.requiredKnown,
  })

  if (!checksSettled(state, observation, now)) {
    const fresh = failures.some((id) => !before?.failures.includes(id))
    // One early notice per round: whatever else fails before the end is in the finished notice.
    if (!fresh || before?.stage === 'failing') return { state, idle: false }
    const result = digest(failures)
    const early = notice('failing', result, {
      state: 'failure',
      missing: [],
      unfinished: [],
      requiredKnown: true,
      listed: failed,
    })
    return {
      state: { ...state, reported: { stage: 'failing', key: early.key, result, failures, running } },
      notice: early,
      idle: false,
    }
  }

  const required = state.required
  const missing = (required ?? []).filter((name) => !observation.names.includes(name))
  const quiet = now - quietSince(state, observation)
  if (missing.length && quiet < REQUIRED_CHECK_WAIT_MS) return { state, idle: false }
  // No check and none required: the repository runs no CI here, so there is no result to report.
  if (!observation.checks.length && !missing.length) return { state, idle: true }

  const requiredKnown = Array.isArray(required)
  const outcome: ChecksState = failed.length
    ? 'failure'
    : stopped.length
      ? 'cancelled'
      : missing.length || running
        ? 'incomplete'
        : !requiredKnown
          ? 'unknown'
          : of('passed').length
            ? 'success'
            : 'skipped'
  const unfinished = of('running').map((check) => check.name)
  const result = digest([outcome, failures, stopped.map((check) => check.id).sort(), [...missing].sort(), unfinished])
  if (before?.stage === 'finished' && before.result === result) return { state, idle: true }
  const finished = notice('finished', result, {
    state: outcome,
    missing: missing.map((name) => safeCheckText(name)).slice(0, LISTED_NAMES),
    unfinished: unfinished.slice(0, LISTED_NAMES),
    requiredKnown,
    listed: [...failed, ...stopped],
  })
  const next: ChecksReportState = {
    ...state,
    reported: { stage: 'finished', key: finished.key, result, failures, running },
  }
  const repeats =
    before?.stage === 'failing' &&
    before.running === 0 &&
    !stopped.length &&
    !missing.length &&
    before.result === digest(failures)
  const history = firstObservation && quiet > CHECKS_HISTORY_MS
  return { state: next, idle: true, ...(repeats || history ? {} : { notice: finished }) }
}

/** Once per commit: GitHub refuses to show its checks, so nobody would otherwise learn that CI ended. */
export function reportUnreadableChecks(
  resource: string,
  state: ChecksReportState,
  now: number
): { state: ChecksReportState; notice?: ChecksNotice; idle: boolean } {
  if (state.reported?.stage === 'unreadable') return { state, idle: true }
  if (now - state.firstSeenAt < CHECKS_REGISTER_MS) return { state, idle: false }
  const key = reportKey(resource, state, 'unreadable', '')
  return {
    state: { ...state, reported: { stage: 'unreadable', key, result: '', failures: [], running: 0 } },
    notice: {
      action: 'unreadable',
      state: 'unknown',
      key,
      running: 0,
      passed: 0,
      skipped: 0,
      failed: 0,
      stopped: 0,
      listed: [],
      missing: [],
      unfinished: [],
      requiredKnown: false,
    },
    idle: true,
  }
}
