import { createHash } from 'node:crypto'
import type { DependabotBlockerReport, DependabotRepairResult } from '@ficus/shared/dependabot-repair'
import type { DependabotRepairPolicy } from './dependabot-repair-policy'
import { verifyFicusPinMismatch } from './dependabot-repair-pins'

export type GitHubEvidenceReader = <T>(path: string) => Promise<T | null>
type Repo = { id?: number; full_name?: string }
type Ref = { ref?: string; sha?: string; repo?: Repo }
type Pull = {
  number?: number
  state?: string
  merged?: boolean
  draft?: boolean
  merge_commit_sha?: string
  user?: { id?: number; login?: string; type?: string }
  base?: Ref
  head?: Ref
}
type PullAssociation = { number?: number; base?: Ref; head?: Ref }
type Run = {
  id?: number
  workflow_id?: number
  path?: string
  repository?: Repo
  head_repository?: Repo
  head_sha?: string
  pull_requests?: PullAssociation[]
  event?: string
  run_attempt?: number
  status?: string
  conclusion?: string
}
type Job = {
  id?: number
  run_id?: number
  run_attempt?: number
  head_sha?: string
  name?: string
  status?: string
  conclusion?: string
  steps?: { name?: string; number?: number; status?: string; conclusion?: string }[]
}
const dependabotId = 49699333

function matchesRepo(repo: Repo | null | undefined, policy: DependabotRepairPolicy) {
  return repo?.id === policy.repositoryId && repo.full_name?.toLowerCase() === policy.repository
}
function currentSource(pr: Pull | null, policy: DependabotRepairPolicy, report: DependabotBlockerReport) {
  return (
    pr?.number === report.prNumber &&
    pr.state === 'open' &&
    pr.merged === false &&
    pr.draft === false &&
    pr.user?.id === dependabotId &&
    pr.user.type === 'Bot' &&
    pr.user.login === 'dependabot[bot]' &&
    matchesRepo(pr.head?.repo, policy) &&
    matchesRepo(pr.base?.repo, policy) &&
    pr.base?.ref === policy.base &&
    pr.head?.sha === report.headSha &&
    pr.base.sha === report.baseSha
  )
}

/** Bounded immutable file reads. Verify the bytes as a Git blob, not just a claimed hash. */
export async function readRepairBlob(read: GitHubEvidenceReader, root: string, ref: string, path: string) {
  const blob = await read<{ type?: string; encoding?: string; size?: number; sha?: string; content?: string }>(
    `${root}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`
  )
  if (
    blob?.type !== 'file' ||
    blob.encoding !== 'base64' ||
    !Number.isSafeInteger(blob.size) ||
    blob.size! < 1 ||
    blob.size! > 900_000 ||
    typeof blob.content !== 'string' ||
    blob.content.length > 1_300_000
  )
    return null
  const bytes = Buffer.from(blob.content, 'base64')
  if (bytes.length !== blob.size) return null
  const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  return sha === blob.sha ? { sha, text: bytes.toString('utf8') } : null
}

async function verifyCI(
  read: GitHubEvidenceReader,
  policy: DependabotRepairPolicy,
  root: string,
  pr: Pull,
  report: DependabotBlockerReport
) {
  if (report.evidence.type !== 'ci' || !policy.ci.length) return false
  const { runId, jobId } = report.evidence
  const [run, job] = await Promise.all([
    read<Run>(`${root}/actions/runs/${runId}`),
    read<Job>(`${root}/actions/jobs/${jobId}`),
  ])
  if (
    !run ||
    !job ||
    run.id !== runId ||
    job.id !== jobId ||
    job.run_id !== runId ||
    !matchesRepo(run.repository, policy) ||
    !matchesRepo(run.head_repository, policy) ||
    run.event !== 'pull_request' ||
    run.head_sha !== report.headSha ||
    job.head_sha !== report.headSha ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt! < 1 ||
    job.run_attempt !== run.run_attempt ||
    run.status !== 'completed' ||
    job.status !== 'completed' ||
    run.conclusion !== 'failure' ||
    job.conclusion !== 'failure'
  )
    return false
  const repoId = (repo: Repo | undefined) => repo?.id === policy.repositoryId
  if (
    !run.pull_requests?.some(
      (p) =>
        p.number === report.prNumber &&
        p.base?.ref === policy.base &&
        p.base.sha === report.baseSha &&
        p.head?.sha === report.headSha &&
        repoId(p.base.repo) &&
        repoId(p.head.repo)
    )
  )
    return false
  const allowed = policy.ci.find((w) => w.id === run.workflow_id && w.path === run.path && w.job === job.name)
  if (!allowed || !Array.isArray(job.steps)) return false
  const failed = job.steps.filter((s) => s.conclusion === 'failure')
  if (
    failed.length !== 1 ||
    failed[0]!.name !== allowed.step ||
    failed[0]!.status !== 'completed' ||
    !Number.isSafeInteger(failed[0]!.number) ||
    job.steps.filter((s) => s.name === allowed.step).length !== 1 ||
    job.steps.some(
      (s) =>
        s.number! < failed[0]!.number! &&
        (s.status !== 'completed' || !['success', 'skipped'].includes(s.conclusion ?? ''))
    )
  )
    return false
  const [headWorkflow, baseWorkflow] = await Promise.all([
    readRepairBlob(read, root, report.headSha, allowed.path),
    readRepairBlob(read, root, report.baseSha, allowed.path),
  ])
  if (headWorkflow?.sha !== allowed.blobSha || baseWorkflow?.sha !== allowed.blobSha) return false
  if (allowed.checkout === 'merge') {
    const mergeSha = pr.merge_commit_sha
    if (!mergeSha || !/^[a-f0-9]{40}$/.test(mergeSha)) return false
    type Commit = { sha?: string; tree?: { sha?: string }; parents?: { sha?: string }[] }
    const [merge, head] = await Promise.all([
      read<Commit>(`${root}/git/commits/${mergeSha}`),
      read<Commit>(`${root}/git/commits/${report.headSha}`),
    ])
    if (
      merge?.sha !== mergeSha ||
      head?.sha !== report.headSha ||
      !head.tree?.sha ||
      head.tree.sha !== merge.tree?.sha ||
      merge.parents?.length !== 2 ||
      merge.parents[0]?.sha !== report.baseSha ||
      merge.parents[1]?.sha !== report.headSha
    )
      return false
  }
  // Query after inspecting the job so an already superseded run/attempt cannot authorize work.
  const latest = (
    await read<{ workflow_runs?: Run[] }>(
      `${root}/actions/workflows/${allowed.id}/runs?event=pull_request&head_sha=${report.headSha}&per_page=1`
    )
  )?.workflow_runs?.[0]
  return (
    latest?.id === runId &&
    latest.run_attempt === run.run_attempt &&
    latest.status === 'completed' &&
    latest.conclusion === 'failure'
  )
}

type Refusal = NonNullable<DependabotRepairResult['reason']>
export async function verifyDependabotBlocker(
  read: GitHubEvidenceReader,
  policy: DependabotRepairPolicy,
  reviewUserId: number,
  report: DependabotBlockerReport
): Promise<{ status: 'verified' } | { status: 'skipped'; reason: Refusal }> {
  const skip = (reason: Refusal) => ({ status: 'skipped' as const, reason })
  const root = `/repos/${policy.repository}`
  const pullPath = `${root}/pulls/${report.prNumber}`
  try {
    const [repo, pr] = await Promise.all([read<Repo>(root), read<Pull>(pullPath)])
    if (!matchesRepo(repo, policy) || !pr || !currentSource(pr, policy, report)) return skip('invalid-source')
    const review = await read<{
      id?: number
      commit_id?: string
      state?: string
      submitted_at?: string
      user?: { id?: number }
    }>(`${pullPath}/reviews/${report.reviewId}`)
    if (
      review?.id !== report.reviewId ||
      review.commit_id !== report.headSha ||
      review.user?.id !== reviewUserId ||
      !review.submitted_at ||
      !Number.isFinite(Date.parse(review.submitted_at)) ||
      !['COMMENTED', 'CHANGES_REQUESTED'].includes(review.state ?? '')
    )
      return skip('invalid-review')
    const corroborated =
      report.evidence.type === 'ci'
        ? await verifyCI(read, policy, root, pr, report)
        : policy.ficusPins &&
          (await verifyFicusPinMismatch((ref, path) => readRepairBlob(read, root, ref, path), report))
    if (!corroborated) return skip('uncorroborated')
    if (!currentSource(await read<Pull>(pullPath), policy, report)) return skip('source-changed')
    return { status: 'verified' }
  } catch {
    // Never propagate provider data, response bodies or credentials to a batch or its repair.
    return skip('provider-unavailable')
  }
}
