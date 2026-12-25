import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { db, type DbTx, integrationOutputEvents } from '../../../db'
import { eventEmitter } from '../../../lib/infra/event-emitter'
import { GITHUB_FRESHNESS_UNBOUND, hasGitHubFreshnessBinding } from './feedback-freshness-binding'
import { outputSnapshotMatches, readOutputEvent, readOutputCandidate, readFeedbackRevision } from './feedback-pass-read'
import { authorized } from '../outputs/authority'
import { withGitHubOutputPass, reserveGitHubEvent, githubOutputPass, inGitHubCandidate } from './feedback-pass'
import { isGitHubFeedbackAdmitted } from './feedback-admission'
import { isGitHubOutputAdmitted, prepareGitHubOutput } from './feedback-routing'

type Event = typeof integrationOutputEvents.$inferSelect

export const GITHUB_RENEWAL_READ_LIMIT = 25
export const GITHUB_RENEWAL_RESOURCE_LIMIT = 8
// verifyGitHubOutputResource has at most three fixed assigned endpoints per resource.
export const GITHUB_RENEWAL_PROVIDER_CALL_LIMIT = 24

/**
 * Renew only explicitly known records, never discover objects or scan retained history. Each
 * invocation reads at most 25 distinct events and verifies at most 8 resources (24 provider reads).
 * Dedupe BEFORE the read/budget. No transaction/queue/authority locks enclose provider work.
 * Material and content/trust checks precede I/O; preparation rechecks them before
 * committing the 60s witness. Failure/expiry is withheld, not an authorization fallback.
 */
export async function renewKnownGitHubOutputs(eventIds: string[]) {
  return withGitHubOutputPass(() => renewKnownInPass(eventIds))
}

/** Local-only (no provider I/O): the event lost its connection authority or, for feedback, its
 * content admission. Renewal withholds such events; stored-proof readers must hide them too,
 * since the filter-OFF admission path alone does not recheck feedback admission.
 */
export async function isGitHubOutputRevoked(store: typeof db | DbTx, event: Event) {
  return (
    !hasGitHubFreshnessBinding(event) ||
    event.authority.kind !== 'connection' ||
    !(await authorized(store, 'github', event.authority, event.authority.squadId)) ||
    (!!event.fact.github?.revisionId && !(await isGitHubFeedbackAdmitted(store, event)))
  )
}

async function renewKnownInPass(eventIds: string[]) {
  const ids = [...new Set(eventIds)]
  if (ids.length > GITHUB_RENEWAL_READ_LIMIT || ids.some((id) => !z.uuid().safeParse(id).success))
    throw new Error('invalid_github_renewal_batch')
  const result = { renewed: [] as string[], withheld: [] as string[], deferred: [] as string[] }
  const selected = ids.filter((id) => {
    if (reserveGitHubEvent(id)) return true
    result.deferred.push(id)
    return false
  })
  if (!selected.length) return result
  for (const id of selected) {
    const processed = await inGitHubCandidate(async () => {
      const event = await readOutputCandidate(db, id)
      if (!event || event.integration !== 'github') {
        result.deferred.push(id)
        return true
      }
      if (await isGitHubOutputRevoked(db, event)) {
        await withholdRevokedGitHubFeedback(event.id)
        result.withheld.push(event.id)
        return true
      }
      if (await isGitHubOutputAdmitted(db, event)) return true // fresh known proof costs no provider work
      if (githubOutputPass()!.resources >= GITHUB_RENEWAL_RESOURCE_LIMIT) {
        result.deferred.push(event.id)
        return true
      }
      try {
        if (await prepareGitHubOutput(event, { reverifyAdopted: false })) result.renewed.push(event.id)
        else result.withheld.push(event.id)
      } catch {
        result.withheld.push(event.id)
      }
      return true
    }, false)
    if (!processed) result.deferred.push(id)
  }

  return result
}

/** Hold stale quotations in every mode; automatic trust revocations never revive with later trust. */
export async function withholdRevokedGitHubFeedback(eventId: string) {
  if (!z.uuid().safeParse(eventId).success) return
  const { githubFeedbackRevisions } = await import('../../../db')
  const { gitHubAuthorityTransaction, lockGitHubTrustAuthority } = await import('./trust-authority-lock')
  const { isTrustedGitHubFeedbackContent } = await import('./feedback-trust')
  const { hasAcceptedGitHubFeedbackReceipts } = await import('./feedback-release')
  const { settleStaleGitHubParentText, supersedeGitHubParentText } = await import('./feedback-parent')
  let changedSquadId: string | null = null
  await gitHubAuthorityTransaction(async (tx) => {
    await lockGitHubTrustAuthority(tx)
    const event = await readOutputEvent(tx, eventId)
    if (event?.integration !== 'github' || event.authority.kind !== 'connection') return
    if (!hasGitHubFreshnessBinding(event)) {
      await tx
        .update(integrationOutputEvents)
        .set({ lastErrorCode: GITHUB_FRESHNESS_UNBOUND })
        .where(outputSnapshotMatches(event))
      return
    }
    if (!event.fact.github?.revisionId) return
    const revision = await readFeedbackRevision(tx, event.fact.github.revisionId, true)
    if (
      revision &&
      event.eventKey === revision.id &&
      event.sourceKey === `github-feedback:${revision.squadId}:${revision.id}` &&
      event.authority.squadId === revision.squadId &&
      !(await hasAcceptedGitHubFeedbackReceipts(event.id, tx)) &&
      (await settleStaleGitHubParentText(tx, revision))
    ) {
      changedSquadId = revision.squadId
      return
    }
    if (
      !revision ||
      revision.releaseState === 'obsolete' ||
      revision.decision !== 'automatic' ||
      event.eventKey !== revision.id ||
      event.sourceKey !== `github-feedback:${revision.squadId}:${revision.id}` ||
      event.authority.squadId !== revision.squadId ||
      (await isTrustedGitHubFeedbackContent(tx, revision.squadId, revision)) ||
      (await hasAcceptedGitHubFeedbackReceipts(event.id, tx))
    )
      return
    // Only the parent text's author lost trust: the factual message replaces it (see release).
    const superseded = !!(await supersedeGitHubParentText(tx, revision))
    await tx
      .update(githubFeedbackRevisions)
      .set({
        ...(superseded
          ? { releaseState: 'obsolete' as const, reason: 'parent_trust_revoked' }
          : {
              decision: 'pending' as const,
              decisionVersion: revision.decisionVersion + 1,
              releaseState: 'held' as const,
              reason: 'trust_revoked',
            }),
        nextAttemptAt: null,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(eq(githubFeedbackRevisions.id, revision.id))
    changedSquadId = revision.squadId
  })
  if (changedSquadId) eventEmitter.emit('githubFeedback.updated', { squadId: changedSquadId })
}
