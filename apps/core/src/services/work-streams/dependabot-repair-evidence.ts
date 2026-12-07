import type { DependabotBlockerReport } from '@ficus/shared/dependabot-repair'
import { eq } from 'drizzle-orm'
import { db, dependabotRepairs } from '../../db'

/** The receipt is authoritative; editable metadata and earlier handoff prose are not. */
export async function readDependabotRepairEvidence(store: Pick<typeof db, 'select'>, streamId: string) {
  const [row] = await store
    .select({
      repository: dependabotRepairs.repository,
      batchStreamId: dependabotRepairs.batchStreamId,
      evidence: dependabotRepairs.evidence,
    })
    .from(dependabotRepairs)
    .where(eq(dependabotRepairs.repairStreamId, streamId))
  return row ? { ...row.evidence, repository: row.repository, batchStreamId: row.batchStreamId } : undefined
}

export function renderDependabotRepairEvidence(repository: string, report: DependabotBlockerReport) {
  const url = `https://github.com/${repository}/pull/${report.prNumber}`
  const { location, evidence } = report
  const corroboration =
    evidence.type === 'ci' ? `GitHub workflow run ${evidence.runId}, job ${evidence.jobId}` : evidence.type
  return [
    `Original pull request: ${url}`,
    `Exact-head review: ${url}#pullrequestreview-${report.reviewId}`,
    `Reviewed source head: ${report.headSha}. Reviewed source base: ${report.baseSha}.`,
    `Blocker: ${report.kind}. Intended scope: ${report.scope}. Evidence location: ${location.path}:${location.line}.`,
    `Corroboration: ${corroboration}.`,
  ].join('\n')
}
