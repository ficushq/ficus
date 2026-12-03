import { eq } from 'drizzle-orm'
import { db, squads, workStreams, type DbTx } from '../../db'

/** Canonical shape, shared with query-only future-subscription planning. No metadata is persisted here. */
export function changeRequestBindingMetadata(
  metadata: unknown,
  reference: { integration: string; repository: string; connectionId?: string },
  chosen: { number: number; url?: string }
) {
  const record = (metadata as Record<string, unknown> | null) ?? {}
  const url =
    chosen.url ??
    (reference.integration === 'github'
      ? `https://github.com/${reference.repository}/pull/${chosen.number}`
      : undefined)
  return {
    ...record,
    codeHost: {
      integration: reference.integration,
      repository: reference.repository,
      ...(reference.connectionId ? { connectionId: reference.connectionId } : {}),
      changeRequest: { number: chosen.number, ...(url ? { url } : {}) },
    },
  }
}

/**
 * Persist a resolved delivery change request binding.
 *
 * Two callers resolve the delivery pull request from the stream's branch when
 * `codeHost.changeRequest` is missing: code-host events for a pull request opened from that
 * branch (as soon as it is observed), and `finishFlow` (the fallback). This records the outcome
 * so the binding survives (and every later read shows what was actually verified). The write is
 * canonical `codeHost` (which legitimately shadows a legacy `github` shape), row-locked in the
 * codebase's squad-before-stream order, and never overwrites an existing binding: a manual
 * binding written concurrently always wins over the resolution. `stillMatches` re-checks, under
 * the lock, that the stream metadata still identifies this pull request.
 */
export async function recordChangeRequestBinding(
  streamId: string,
  reference: { integration: string; repository: string; connectionId?: string },
  chosen: { number: number; url?: string },
  stillMatches?: (metadata: unknown) => boolean,
  admit?: (tx: DbTx) => Promise<boolean>
): Promise<boolean> {
  const changed = await db.transaction(async (tx) => {
    if (admit && !(await admit(tx))) return false
    // Global lock order: squad before work stream.
    const [owner] = await tx
      .select({ squadId: workStreams.squadId })
      .from(workStreams)
      .where(eq(workStreams.id, streamId))
    if (!owner) return false
    await tx.select({ id: squads.id }).from(squads).where(eq(squads.id, owner.squadId)).for('update')
    const [locked] = await tx.select().from(workStreams).where(eq(workStreams.id, streamId)).for('update')
    if (!locked || ['done', 'canceled'].includes(locked.status)) return false
    const record = (locked.metadata as Record<string, unknown> | null) ?? {}
    const codeHost = (record.codeHost ?? {}) as Record<string, unknown>
    const existing = codeHost.changeRequest as { number?: number } | undefined
    // Re-resolving what is already bound, or losing a race to a manual binding, changes nothing.
    if (existing?.number != null) return existing.number === chosen.number
    if (stillMatches && !stillMatches(locked.metadata)) return false
    await tx
      .update(workStreams)
      .set({
        metadata: changeRequestBindingMetadata(locked.metadata, reference, chosen),
        updatedAt: new Date(),
      })
      .where(eq(workStreams.id, streamId))
    return true
  })
  // A bound delivery pull request can make this stream `ready` for its dependents.
  if (changed) {
    try {
      const { admitDependentsOfReadyStream } = await import('./admission')
      await admitDependentsOfReadyStream(streamId)
    } catch {
      // The admission reconciler is the backstop.
    }
  }
  return changed
}

/**
 * A warning for a newly bound delivery change request whose head branch is not the stream's
 * branch. Finish then accepts it only when its head commit is provably the stream's work, so the
 * person binding it hears that now rather than at finish. Best effort: no binding change, no
 * branch to compare, or a failed lookup returns nothing.
 */
export async function changeRequestBranchWarning(
  before: unknown,
  after: unknown,
  squadId: string,
  registry?: import('../integrations/code-hosting/registry').CodeHostingRegistry
): Promise<string | undefined> {
  const { resolveCodeHostReference } = await import('@ficus/shared')
  const previous = resolveCodeHostReference(before)
  const current = resolveCodeHostReference(after)
  if (!current?.changeRequest) return undefined
  if (
    previous?.changeRequest?.number === current.changeRequest.number &&
    previous.repository.toLowerCase() === current.repository.toLowerCase()
  )
    return undefined
  const git = (after as { git?: { branch?: unknown } } | null)?.git
  const branch = typeof git?.branch === 'string' && git.branch ? git.branch : undefined
  if (!branch) return undefined
  try {
    const resolved = registry ?? (await import('../integrations/code-hosting')).codeHostingRegistry
    const adapter = resolved.adapterFor(current.integration)
    const change = await adapter?.changeRequest(current, squadId)
    if (!change || change.headBranch === branch) return undefined
    return `Pull request ${current.repository}#${current.changeRequest.number} comes from branch '${change.headBranch}', not this stream's branch '${branch}'. Finish accepts it only when its head commit is this stream's branch head (or one of its commits) in the stream's repository; prefer pushing the stream's branch under its own name, for example git push -u origin ${branch}.`
  } catch {
    return undefined
  }
}
