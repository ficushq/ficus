import { githubPullRequestAuthorFields } from './pull-request-author'
import { z } from 'zod'
import type { IntegrationOutputFact } from '@ficus/shared'
import { DEPENDABOT_ACTIONS } from './dependabot-output'
import { safeCheckText, safeCheckUrl } from './checks-report'

/** One result for all checks on a pull request commit; `pull_request.ci_completed` is one workflow run. */
export const CHECKS_OUTPUT = 'pull_request.checks_reported'

const isSafeCheckText = (value: string) => safeCheckText(value) === value
const id = z
  .string()
  .regex(/^[1-9][0-9]*$/)
  .refine((value) => Number.isSafeInteger(Number(value)))
const nativeId = z.int().positive().safe()
const repository = z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/)
const sha = z.string().regex(/^[0-9a-f]{40,64}$/)
const pr = z.strictObject({ number: nativeId, headSha: sha.optional(), ...githubPullRequestAuthorFields })
const base = { repository, repositoryId: nativeId, projection: z.literal('status') }
const lifecycle = z.strictObject({
  ...base,
  action: z.enum(['closed', 'reopened', 'synchronize', 'ready_for_review', 'converted_to_draft']),
  state: z.enum(['open', 'closed', 'merged', 'unknown']),
  pullRequest: pr,
  pullRequestState: z.enum(['open', 'closed', 'merged', 'unknown']),
  draft: z.boolean().optional(),
  mergeConflict: z.literal(true).optional(),
})
const ci = z.strictObject({
  ...base,
  action: z.literal('completed'),
  state: z.enum([
    'success',
    'failure',
    'neutral',
    'cancelled',
    'skipped',
    'timed_out',
    'action_required',
    'stale',
    'startup_failure',
  ]),
  pullRequest: pr,
  /** The workflow's name. Absent only on facts stored before names were kept. */
  workflow: z.string().min(1).refine(isSafeCheckText).optional(),
  ci: z.strictObject({
    workflowId: id,
    runId: id,
    runNumber: z.union([id, z.literal('')]),
    runAttempt: z.union([id, z.literal('')]),
  }),
})
const count = z.int().nonnegative().safe()
const checkName = z.string().min(1).refine(isSafeCheckText)
const checks = z.strictObject({
  ...base,
  action: z.enum(['failing', 'finished', 'unreadable']),
  state: z.enum(['success', 'failure', 'cancelled', 'skipped', 'incomplete', 'unknown']),
  pullRequest: z.strictObject({ ...pr.shape, headSha: sha }),
  draft: z.boolean(),
  inMergeQueue: z.boolean(),
  checks: z.strictObject({
    running: count,
    passed: count,
    skipped: count,
    failed: count,
    stopped: count,
    listed: z
      .array(
        z.strictObject({
          name: checkName,
          workflow: checkName.optional(),
          conclusion: z.string().regex(/^[a-z_]{1,40}$/),
          url: z
            .string()
            .refine((value) => safeCheckUrl(value) === value)
            .optional(),
          reported: z.literal(true).optional(),
        })
      )
      .max(50),
    missing: z.array(checkName).max(50),
    unfinished: z.array(checkName).max(50),
    requiredKnown: z.boolean(),
  }),
})
type ChecksData = z.infer<typeof checks>

const CHECKS_SUBJECT: Record<ChecksData['state'], string> = {
  success: 'CI passed',
  failure: 'CI finished with failures',
  cancelled: 'CI finished with cancelled checks',
  skipped: 'CI finished, every check was skipped',
  incomplete: 'CI is not complete',
  unknown: 'CI result not confirmed',
}
const plural = (value: number, one: string, many = `${one}s`) => `${value} ${value === 1 ? one : many}`

const quoted = (names: string[]) => names.map((name) => `"${name}"`).join(', ')

/** Counts, then every failed or cancelled check by name with its link, then what is not known. */
function checksBody(data: ChecksData, url: string): string {
  const { running, passed, skipped, failed, stopped, listed, missing, unfinished, requiredKnown } = data.checks
  const target = `pull request ${data.pullRequest.number} in ${data.repository}`
  const commit = `Commit: ${data.pullRequest.headSha}`
  if (data.action === 'unreadable')
    return [
      `Ficus cannot read the checks on ${target}, so it cannot tell when they finish or whether they passed.`,
      commit,
      `Look at them directly: ${url}/checks`,
    ].join('\n')
  const counts = [
    failed ? `${failed} failed` : '',
    stopped ? `${stopped} cancelled` : '',
    `${passed} passed`,
    skipped ? `${skipped} skipped` : '',
    running ? `${running} not finished` : '',
  ]
    .filter(Boolean)
    .join(', ')
  const omitted = failed + stopped - listed.length
  const lines = listed.map(
    (check) =>
      `- "${check.name}"${check.workflow ? ` in "${check.workflow}"` : ''}: ${check.conclusion.replaceAll('_', ' ')}${check.reported ? ', reported earlier' : ''}${check.url ? ` ${check.url}` : ''}`
  )
  if (omitted > 0 && data.action === 'finished') lines.push(`- and ${omitted} more: ${url}/checks`)
  if (data.action === 'failing')
    return [
      `${plural(failed, 'check')} failed on ${target}: ${counts}.`,
      commit,
      ...lines,
      ...(failed > listed.length ? [`- and ${failed - listed.length} more: ${url}/checks`] : []),
      running
        ? 'Other checks are still running. One more notice follows for this commit when they have finished, unless a newer commit replaces it.'
        : 'Nothing else is running. Another notice follows for this commit only if the result changes.',
    ].join('\n')
  const lead = {
    success: `All checks finished on ${target}, and none failed: ${counts}.`,
    failure: `All checks finished on ${target}: ${counts}.`,
    cancelled: `All checks finished on ${target}: ${counts}.`,
    skipped: `All checks finished on ${target}, but none passed because none ran: ${counts}.`,
    incomplete: `The checks on ${target} are not complete: ${counts}.`,
    unknown: `Every check that reported on ${target} has finished: ${counts}.`,
  }[running || missing.length ? 'incomplete' : data.state]
  return [
    lead,
    commit,
    ...lines,
    missing.length ? `Required by the base branch, but never reported: ${quoted(missing)}.` : '',
    unfinished.length ? `Still not finished, long after the rest: ${quoted(unfinished)}.` : '',
    requiredKnown
      ? ''
      : 'Ficus could not read which checks the base branch requires, so it cannot confirm that none is missing.',
    data.inMergeQueue
      ? 'The pull request is in a merge queue, which runs its own checks on a separate commit. They are not included here.'
      : '',
    url,
  ]
    .filter(Boolean)
    .join('\n')
}

const security = z.strictObject({
  ...base,
  action: z.string().refine((value) => DEPENDABOT_ACTIONS.includes(value)),
  state: z.enum(['open', 'fixed', 'dismissed', 'auto_dismissed']),
  severity: z.enum(['low', 'medium', 'high', 'critical']),
  alert: z.strictObject({
    number: nativeId,
    externalId: z.string(),
    advisoryId: z
      .string()
      .regex(/^GHSA-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}$/i)
      .optional(),
  }),
})

/** One allowlisted factual renderer shared by normalization and stored-proof validation. */
export function buildGitHubStatus(
  input: Pick<IntegrationOutputFact, 'output' | 'version' | 'eventKey' | 'occurredAt' | 'data' | 'ordering' | 'late'>
): IntegrationOutputFact | null {
  if (input.version !== 1 || !Number.isFinite(Date.parse(input.occurredAt))) return null
  const identity = {
    output: input.output,
    version: input.version,
    eventKey: input.eventKey,
    occurredAt: input.occurredAt,
    ...(input.late ? { late: true as const } : {}),
  }
  if (input.output === 'dependabot_alert.updated') {
    const parsed = security.safeParse(input.data)
    if (!parsed.success) return null
    const data = parsed.data,
      alert = data.alert
    if (alert.externalId !== `${data.repositoryId}:${alert.number}`) return null
    const url = `https://github.com/${data.repository}/security/dependabot/${alert.number}`
    return {
      ...identity,
      resourceKey: `dependabot:${alert.externalId}`,
      data,
      subject: `Dependabot ${data.severity}: ${data.repository} alert ${alert.number}`,
      body: [
        `Dependabot alert ${alert.number}: ${data.severity} (${data.state}; ${data.action}).`,
        alert.advisoryId ? `Advisory: ${alert.advisoryId}.` : '',
        url,
        'Provider state is not remediation acceptance or work completion.',
      ]
        .filter(Boolean)
        .join('\n'),
      url,
      ...(input.ordering ? { ordering: { key: alert.externalId, position: [Date.parse(input.occurredAt)] } } : {}),
    }
  }
  if (input.output === CHECKS_OUTPUT) {
    const parsed = checks.safeParse(input.data)
    if (!parsed.success) return null
    const data = parsed.data
    // One series per pull request: a newer observation replaces an undelivered older one.
    if (input.ordering && (input.ordering.key !== 'checks' || input.ordering.position.length !== 1)) return null
    const url = `https://github.com/${data.repository}/pull/${data.pullRequest.number}`
    const title = data.action === 'failing' ? 'CI failed' : CHECKS_SUBJECT[data.state]
    return {
      ...identity,
      resourceKey: `${data.repository}#${data.pullRequest.number}`,
      data,
      subject: `${title}: ${data.repository} PR ${data.pullRequest.number} at ${data.pullRequest.headSha.slice(0, 9)}`,
      body: checksBody(data, url),
      url,
      ...(input.ordering ? { ordering: input.ordering } : {}),
    }
  }
  const isCI = input.output === 'pull_request.ci_completed'
  if (!isCI && !['pull_request.updated', 'pull_request.closed', 'pull_request.merged'].includes(input.output))
    return null
  const parsed = isCI ? ci.safeParse(input.data) : lifecycle.safeParse(input.data)
  if (!parsed.success) return null
  const data = parsed.data
  if (
    'pullRequestState' in data &&
    (data.pullRequestState !== data.state ||
      (input.output === 'pull_request.merged' && data.state !== 'merged') ||
      (input.output === 'pull_request.closed' && data.state !== 'closed'))
  )
    return null
  const workflow = 'ci' in data ? data.ci : null
  const workflowName = 'ci' in data ? data.workflow : undefined
  const resourceUrl = `https://github.com/${data.repository}/pull/${data.pullRequest.number}`
  const url = workflow ? `https://github.com/${data.repository}/actions/runs/${workflow.runId}` : resourceUrl
  const headSha = data.pullRequest.headSha
  if (
    input.ordering &&
    (!workflow ||
      input.ordering.position.length !== 2 ||
      input.ordering.position.some((value) => !Number.isSafeInteger(value) || value < 0))
  )
    return null
  return {
    ...identity,
    resourceKey: `${data.repository}#${data.pullRequest.number}`,
    data,
    subject: workflow
      ? workflowName
        ? `CI ${data.state}: ${data.repository} PR ${data.pullRequest.number} · ${workflowName}`
        : `CI ${data.state}: ${data.repository} · Workflow ${workflow.workflowId}`
      : `Pull request ${data.state}: ${data.repository} ${data.pullRequest.number}`,
    body: [
      workflow
        ? workflowName
          ? `"${workflowName}" (workflow ${workflow.workflowId}): ${data.state}.`
          : `Workflow ${workflow.workflowId}: ${data.state}.`
        : `Pull request ${data.pullRequest.number}: ${data.state} (${data.action}).`,
      headSha ? `Head: ${headSha}` : '',
      url,
    ]
      .filter(Boolean)
      .join('\n'),
    url,
    ...(workflow && input.ordering
      ? { ordering: { key: workflow.workflowId, position: input.ordering.position } }
      : {}),
  }
}
