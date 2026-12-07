import {
  activeWorkflowAttempts,
  effectiveWorkflowStep,
  resolveCodeHostReference,
  trackedResourceSchema,
  type CreateWorkStreamInput,
  type TrackedResource,
} from '@ficus/shared'
import type { DependabotBlockerReport, DependabotRepairResult } from '@ficus/shared/dependabot-repair'
import { and, eq, ne, sql } from 'drizzle-orm'
import {
  db,
  dependabotRepairs,
  integrationConnectionAssignments,
  integrationOutputEvents,
  squads,
  workflows,
  workStreamFlowRuns,
  workStreams,
  type DbTx,
} from '../../db'
import { InboxMessage } from '../../entities/InboxMessage'
import { WorkStream } from '../../entities/WorkStream'
import { githubApiGet } from '../github/api-client'
import { deliverInboxMessagesToAgent } from '../inbox/inboxDelivery'
import { resolveGitHubConnection } from '../integrations/github/resolve-connection'
import { verifyDependabotBlocker, type GitHubEvidenceReader } from '../integrations/github/dependabot-repair'
import {
  DEPENDABOT_BATCH_PRESET,
  DEPENDABOT_REPAIR_PRESET,
  dependabotRepairPolicies,
  type DependabotRepairPolicy,
} from '../integrations/github/dependabot-repair-policy'
import { lockGitHubOutputAuthority } from '../integrations/github/feedback-routing'
import { isGitHubEventUsableForSquad } from '../integrations/github/managed-content'
import { authorized } from '../integrations/outputs/authority'
import { eventTrackedResource } from '../integrations/outputs/tracked-match'
import { hasPermission, type Identity } from '../rbac'
import { hasAgentPermissionWithExecutor } from '../rbac/permissions'
import {
  WorkflowError,
  validateWorkflowParticipants,
  workflowFingerprint,
  workflowRevision,
} from '../workflows/catalog'
import { isAttemptAgent } from '../workflows/execution'
import { CreateInProgressError, WorkStreamCreateReplayError } from './create-idempotency'
import { RepositorySetupError } from './repository-setup'
import { resolveEventTrackedResource, TrackedResourceError } from './tracked-resources'
import { waitsForAttempt } from './wait-scope'
import { renderDependabotRepairEvidence } from './dependabot-repair-evidence'

type Store = typeof db | DbTx
type Stream = typeof workStreams.$inferSelect
type Reason = NonNullable<DependabotRepairResult['reason']>
const maxRefreshes = 2
const verificationBudgetMs = 55_000
const finalCheckLifetimeMs = 15_000
const output = 'pull_request.review_requested'
const prUrl = (policy: DependabotRepairPolicy, prNumber: number) =>
  `https://github.com/${policy.repository}/pull/${prNumber}`
const reference = (stream: Pick<Stream, 'id' | 'number'>) => ({ id: stream.id, number: stream.number })
const skip = (reason: Reason): DependabotRepairResult => ({ status: 'skipped', reason })
const terminal = (stream: Pick<Stream, 'status'>) => stream.status === 'done' || stream.status === 'canceled'

class RouteChanged extends Error {
  constructor(readonly reason: Reason | 'race') {
    super(reason)
  }
}

async function requireBatch(store: Store, batchId: string, identity: Identity, report: DependabotBlockerReport) {
  const [stream] = await store.select().from(workStreams).where(eq(workStreams.id, batchId))
  const [run] = await store.select().from(workStreamFlowRuns).where(eq(workStreamFlowRuns.workStreamId, batchId))
  const source = run?.source.source
  if (
    !stream ||
    !run?.activated ||
    source?.kind !== 'preset' ||
    source.id !== DEPENDABOT_BATCH_PRESET ||
    source.customizations.length !== 0 ||
    (run.state.revisions?.length ?? 0) !== 0
  )
    throw new WorkflowError('Only the unmodified Dependabot batch preset can report blockers', 403)
  const attempt = activeWorkflowAttempts(run.state).find((entry) => entry.id === report.attemptId)
  if (run.state.status !== 'running' || !attempt || !isAttemptAgent(run, report.attemptId, identity))
    throw new WorkflowError('Only the active batch reviewer can report a blocker', 403)
  const step = effectiveWorkflowStep(run.state, attempt)
  if (
    step.kind !== 'agent' ||
    step.id !== 'review' ||
    step.participant !== 'reviewer' ||
    run.participantSnapshots.reviewer?.id !== 'reviewer' ||
    run.state.definition.participants.reviewer?.agentTypeId !== 'reviewer' ||
    workflowFingerprint(run.state.definition) !== workflowFingerprint(run.source.definition)
  )
    throw new WorkflowError('Only the active batch reviewer can report a blocker', 403)
  if (stream.status !== 'active' || stream.pause || (await waitsForAttempt(store, stream.id, attempt.id)).length)
    throw new WorkflowError('Resume the active batch and resolve its waits before reporting', 409)
  if (run.version !== report.expectedVersion) throw new WorkflowError('Stale flow version', 409)
  return { stream, revision: source.revision }
}

function trackedOrigin(stream: Stream, policy: DependabotRepairPolicy, prNumber: number) {
  const tracked = (stream.metadata as { tracked?: unknown } | null)?.tracked
  if (!Array.isArray(tracked)) return undefined
  let matched: TrackedResource['origin']
  for (const value of tracked) {
    const entry = trackedResourceSchema.safeParse(value)
    if (
      !entry.success ||
      entry.data.integration !== 'github' ||
      entry.data.kind !== 'pull_request' ||
      entry.data.origin?.output !== output
    )
      continue
    // A batch is per repository and per connection, never a cross-repository permission carrier.
    if (entry.data.repository.toLowerCase() !== policy.repository || entry.data.connectionId !== policy.connectionId)
      return undefined
    if (!entry.data.delivery && sourceMatches(entry.data, policy, prNumber)) {
      if (matched) return undefined
      matched = entry.data.origin
    }
  }
  return matched
}

function sourceMatches(resource: TrackedResource, policy: DependabotRepairPolicy, prNumber: number) {
  return (
    resource.integration === 'github' &&
    resource.kind === 'pull_request' &&
    resource.number === prNumber &&
    resource.repository.toLowerCase() === policy.repository
  )
}

async function admittedEvent(
  store: Store,
  eventId: string,
  squadId: string,
  policy: DependabotRepairPolicy,
  prNumber: number,
  connectionRevision?: string
) {
  const [event] = await store.select().from(integrationOutputEvents).where(eq(integrationOutputEvents.id, eventId))
  if (
    !event ||
    event.integration !== 'github' ||
    event.fact.output !== output ||
    event.authority.kind !== 'connection' ||
    event.authority.squadId !== squadId ||
    event.authority.connectionId !== policy.connectionId ||
    !event.authority.connectionRevision ||
    (connectionRevision && event.authority.connectionRevision !== connectionRevision) ||
    !(await authorized(store, 'github', event.authority, squadId)) ||
    !(await isGitHubEventUsableForSquad(event, squadId, store))
  )
    return undefined
  const tracked = eventTrackedResource(event)
  return tracked && sourceMatches(tracked, policy, prNumber) ? event : undefined
}

async function hasCurrentDefaultGitHubAssignment(store: Store, policy: DependabotRepairPolicy) {
  // Non-dry-run callers already fence the squad and exact connection before this read.
  const [row] = await store
    .select({ id: integrationConnectionAssignments.connectionId })
    .from(integrationConnectionAssignments)
    .where(
      and(
        eq(integrationConnectionAssignments.squadId, policy.squadId),
        eq(integrationConnectionAssignments.connectionId, policy.connectionId),
        eq(integrationConnectionAssignments.providerKey, 'github'),
        eq(integrationConnectionAssignments.isDefault, true)
      )
    )
  return !!row
}

async function pinnedPreset(store: Store, id: string, revision: string, fence = false) {
  const query = store.select().from(workflows).where(eq(workflows.id, id))
  const [entry] = await (fence ? query.for('share') : query)
  const template = entry?.yamlTemplate as { definition?: unknown } | null | undefined
  if (
    !entry ||
    entry.disabled ||
    entry.scope.kind !== 'instance' ||
    !template ||
    entry.yamlTemplateHold ||
    workflowRevision(entry) !== revision ||
    workflowFingerprint(template.definition) !== workflowFingerprint(entry.definition)
  )
    throw new WorkflowError(`The ${id} preset must be enabled, unmodified, and pinned to its current revision`, 409)
  return entry.definition
}

async function repairWorkflow(store: Store, policy: DependabotRepairPolicy, fence = false) {
  const definition = await pinnedPreset(store, DEPENDABOT_REPAIR_PRESET, policy.repairRevision, fence)
  const [implement, review] = definition.steps
  if (
    definition.completion.mode !== 'reviewed-merge' ||
    definition.steps.length !== 2 ||
    definition.entry !== implement?.id ||
    implement?.kind !== 'agent' ||
    review?.kind !== 'agent' ||
    implement.participant === review.participant ||
    definition.participants[implement.participant!]?.agentTypeId !== 'engineer' ||
    definition.participants[review.participant!]?.agentTypeId !== 'reviewer' ||
    workflowFingerprint(implement.outcomes) !== workflowFingerprint({ completed: { next: review.id } }) ||
    workflowFingerprint(review.outcomes) !==
      workflowFingerprint({ approved: { next: 'finish' }, 'changes-requested': { returnTo: implement.id } })
  )
    throw new WorkflowError('The repair workflow must require independent review and reviewed merge', 409)
  await validateWorkflowParticipants(definition, store)
  return { kind: 'preset', id: DEPENDABOT_REPAIR_PRESET, revision: policy.repairRevision, customizations: [] } as const
}

function bindingKey(policy: DependabotRepairPolicy, prNumber: number) {
  return and(
    eq(dependabotRepairs.squadId, policy.squadId),
    eq(dependabotRepairs.repositoryId, policy.repositoryId),
    eq(dependabotRepairs.prNumber, prNumber)
  )
}
const gitOf = (stream: Pick<Stream, 'metadata'>) => (stream.metadata as { git?: Record<string, unknown> } | null)?.git

interface Candidate {
  stream: Stream
  unambiguous: boolean
}
/** Include terminal and legacy metadata, but do not infer an adoption from a title or narrative. */
async function manualAdoption(
  store: Store,
  batchId: string,
  policy: DependabotRepairPolicy,
  prNumber: number,
  exceptId?: string
) {
  const url = prUrl(policy, prNumber)
  const metadata = workStreams.metadata
  const candidates = await store
    .select()
    .from(workStreams)
    .where(
      and(
        eq(workStreams.squadId, policy.squadId),
        ne(workStreams.id, batchId),
        exceptId ? ne(workStreams.id, exceptId) : undefined,
        sql`COALESCE(${metadata}->'git'->>'worktree', '') <> '' AND COALESCE(${metadata}->'git'->>'branch', '') <> ''`,
        sql`(
      EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${metadata}->'tracked') = 'array' THEN ${metadata}->'tracked' ELSE '[]'::jsonb END) AS link
        WHERE link->>'integration' = 'github' AND lower(link->>'repository') = ${policy.repository}
          AND link->>'kind' = 'pull_request' AND link->>'number' = ${String(prNumber)})
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${metadata}->'sources') = 'array' THEN ${metadata}->'sources' ELSE '[]'::jsonb END) AS source
        WHERE lower(rtrim(source->>'url', '/')) = ${url})
      OR (lower(COALESCE(${metadata}->'codeHost'->>'repository', ${metadata}->'github'->>'repo')) = ${policy.repository}
          AND COALESCE(${metadata}->'codeHost'->'changeRequest'->>'number', ${metadata}->'github'->'pr'->>'number') = ${String(prNumber)})
    )`
      )
    )
    .orderBy(workStreams.number)
    .limit(2)
  const stream = candidates[0]
  if (!stream) return undefined
  const host = resolveCodeHostReference(stream.metadata)
  const checkout = gitOf(stream)?.repository
  const compatibleCheckout =
    typeof checkout === 'string' && (checkout === policy.checkout || checkout.endsWith(`/${policy.checkout}`))
  const unambiguous =
    candidates.length === 1 &&
    (host ? host.integration === 'github' && host.repository.toLowerCase() === policy.repository : compatibleCheckout)
  return { stream, unambiguous } satisfies Candidate
}

function repairInput(
  policy: DependabotRepairPolicy,
  report: DependabotBlockerReport,
  batch: Stream,
  ownerAgentId: string,
  workflow: Awaited<ReturnType<typeof repairWorkflow>>
): CreateWorkStreamInput {
  const url = prUrl(policy, report.prNumber)
  return {
    squadId: policy.squadId,
    ownerAgentId,
    requestingUserId: batch.requestingUserId ?? undefined,
    title: `Repair the Dependabot adoption blocker for ${policy.repository} PR ${report.prNumber}`,
    description:
      `Source batch: work stream ${batch.number}. Original pull request: ${url}.\n\n` +
      'Read the latest verified source facts in your assignment or in dependabotRepair from ficus --json workstream get for this repair. The reviewed source base can change; it does not replace the managed Git base.\n\n' +
      'Recheck that the original PR is open, its verified head and base still match, and the blocker has not been superseded or adopted. Check on start, before editing, and again before delivery. Stop and tell the owner if any check fails. A changed head is not new authority unless the batch verifies it and issues an update; never switch this branch or base automatically.\n\n' +
      'Inspect trusted base repository documentation and tooling. Prefer the deterministic updater if present and applicable; verify its output. Otherwise make a focused compatibility or pin repair without weakening checks. For Pi verify all four pins, overlays, patch bindings and guards together; for ntn verify version, integrity and lifecycle behavior together.\n\n' +
      'Use a separate draft delivery PR from this managed branch. Keep it draft until fresh, full applicable checks pass on its exact head, including all three Core subprocess shards when applicable. Follow independent review, CLA and normal GitHub protections. Leave the original bot PR open, linked as evidence only: no bot-branch push, original PR approval, merge, rerun, close or deployment. Report whether this is only a prerequisite or prove equivalent adoption of all targeted versions and guards; the owner reconciles the original.',
    workflow: { ...workflow, customizations: [] },
    repository: policy.checkout,
    baseBranch: policy.base,
    baseSource: 'remote',
    priority: 'normal',
    metadata: {
      codeHost: { integration: 'github', repository: policy.repository, connectionId: policy.connectionId },
      tracked: [
        {
          integration: 'github',
          repository: policy.repository,
          kind: 'pull_request',
          number: report.prNumber,
          url,
          connectionId: policy.connectionId,
          followChanges: false,
        },
      ],
      sources: [{ kind: 'url', url }],
    },
  }
}

export async function reportDependabotBlocker(
  batchId: string,
  identity: Identity,
  report: DependabotBlockerReport,
  { dryRun, signal }: { dryRun: boolean; signal?: AbortSignal }
): Promise<DependabotRepairResult> {
  const batch = await WorkStream.mustFind(batchId)
  if (
    identity.type !== 'agent' ||
    identity.squadId !== batch.squadId ||
    !(await hasPermission(identity, 'workstreams:read', batch.squadId)) ||
    !(await hasPermission(identity, 'workstreams:respond', batch.squadId))
  )
    throw new WorkflowError('Only the active batch reviewer can report a blocker', 403)
  const initial = await requireBatch(db, batchId, identity, report)
  if (report.headSha === report.baseSha) return skip('invalid-source')
  const policies = dependabotRepairPolicies().filter(
    (p) => p.squadId === batch.squadId && p.batchRevision === initial.revision
  )
  if (!policies.length) return skip('disabled')
  const targets = policies.flatMap((p) => {
    const origin = trackedOrigin(initial.stream, p, report.prNumber)
    return origin ? [{ policy: p, origin }] : []
  })
  if (targets.length !== 1) return skip('untracked')
  const { policy, origin } = targets[0]!
  await pinnedPreset(db, DEPENDABOT_BATCH_PRESET, policy.batchRevision)
  const workflow = await repairWorkflow(db, policy)
  try {
    const tracked = await resolveEventTrackedResource(origin.eventId, batch.squadId)
    if (
      !sourceMatches(tracked, policy, report.prNumber) ||
      tracked.connectionId !== policy.connectionId ||
      tracked.origin?.output !== output ||
      tracked.origin.resourceKey !== origin.resourceKey
    )
      return skip('untracked')
  } catch (error) {
    if (error instanceof TrackedResourceError) return skip('untracked')
    throw error
  }
  const event = await admittedEvent(db, origin.eventId, batch.squadId, policy, report.prNumber)
  if (!event || event.fact.resourceKey !== origin.resourceKey) return skip('untracked')
  // Code-host tools can use the default assignment; do not provision work if it points elsewhere.
  const connection = await resolveGitHubConnection(batch.squadId, undefined, { reconcile: false })
  if (
    connection?.connection.id !== policy.connectionId ||
    event.authority.kind !== 'connection' ||
    connection.connection.materialRevision !== event.authority.connectionRevision
  )
    return skip('connection-unavailable')
  const read: GitHubEvidenceReader = (path) =>
    githubApiGet(path, batch.squadId, policy.connectionId, {
      distinguishUnavailable: true,
      signal: deadlineSignal,
      reconcileConnection: false,
    })
  const key = bindingKey(policy, report.prNumber)
  const observed = async (store: Store) => (await store.select().from(dependabotRepairs).where(key))[0]
  const safe = { headSha: report.headSha }
  let deadlineSignal: AbortSignal | undefined
  let finalCheck = 0
  async function verify() {
    const result = await verifyDependabotBlocker(read, policy, connection!.configuration.userId, report)
    const now = performance.now()
    if (deadlineSignal?.aborted) return skip('provider-unavailable')
    if (result.status === 'skipped') return result
    finalCheck = now
  }
  async function guard(tx: DbTx) {
    if (signal?.aborted || performance.now() - finalCheck > finalCheckLifetimeMs)
      throw new RouteChanged('source-changed')
    if (!dependabotRepairPolicies().some((p) => workflowFingerprint(p) === workflowFingerprint(policy)))
      throw new RouteChanged('disabled')
    if (
      identity.type !== 'agent' ||
      !(await hasAgentPermissionWithExecutor(tx, identity, 'workstreams:read', batch.squadId)) ||
      !(await hasAgentPermissionWithExecutor(tx, identity, 'workstreams:respond', batch.squadId))
    )
      throw new WorkflowError('Only the active batch reviewer can report a blocker', 403)
    const current = await requireBatch(tx, batchId, identity, report)
    const currentOrigin = trackedOrigin(current.stream, policy, report.prNumber)
    if (
      current.revision !== policy.batchRevision ||
      currentOrigin?.eventId !== origin.eventId ||
      currentOrigin.resourceKey !== origin.resourceKey ||
      !(await admittedEvent(
        tx,
        origin.eventId,
        batch.squadId,
        policy,
        report.prNumber,
        connection!.connection.materialRevision
      ))
    )
      throw new RouteChanged('untracked')
    if (!(await hasCurrentDefaultGitHubAssignment(tx, policy))) throw new RouteChanged('connection-unavailable')
    await pinnedPreset(tx, DEPENDABOT_BATCH_PRESET, policy.batchRevision, !dryRun)
    await repairWorkflow(tx, policy, !dryRun)
    const [squad] = await tx.select().from(squads).where(eq(squads.id, batch.squadId))
    if (!squad?.managerAgentId || squad.archivedAt) throw new RouteChanged('needs-owner')
    return squad.managerAgentId
  }
  const lockAuthority = (tx: DbTx) => lockGitHubOutputAuthority(tx, event)
  const receipt = {
    connectionId: policy.connectionId,
    batchStreamId: batchId,
    evidence: report,
    evidenceFingerprint: workflowFingerprint(report),
  }

  for (let pass = 0; pass < 2; pass++) {
    const seen = await observed(db)
    const timeout = AbortSignal.timeout(verificationBudgetMs)
    deadlineSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const refused = await verify()
    if (refused) return refused
    const afterCommit: Array<() => void> = []
    const recipients = new Set<string>()
    try {
      const decision = await db.transaction(
        async (tx): Promise<{ result: DependabotRepairResult } | { owner: string }> => {
          if (!dryRun) {
            await lockAuthority(tx)
            await tx.select({ id: squads.id }).from(squads).where(eq(squads.id, batch.squadId)).for('update')
          }
          const owner = await guard(tx)
          const binding = await observed(tx)
          if (binding) {
            // Dispatch also locks the repair row. Its assignment either reads the new receipt or
            // commits first, making the active assignee visible to the refresh notification.
            const query = tx.select().from(workStreams).where(eq(workStreams.id, binding.repairStreamId))
            const [stream] = await (dryRun ? query : query.for('update'))
            if (signal?.aborted || performance.now() - finalCheck > finalCheckLifetimeMs)
              throw new RouteChanged('source-changed')
            if (!stream || terminal(stream))
              return { result: { ...skip('terminal'), ...safe, ...(stream ? { repair: reference(stream) } : {}) } }
            const repair = reference(stream)
            if (binding.evidence.headSha === report.headSha && binding.evidence.baseSha === report.baseSha)
              return { result: { status: 'existing', ...safe, repair } }
            if (
              binding.evidence.headSha === report.headSha ||
              binding.priorHeads.includes(report.headSha) ||
              binding.priorHeads.length >= maxRefreshes ||
              stream.pause
            )
              return { result: { ...skip('needs-owner'), ...safe, repair } }
            if (seen?.evidenceFingerprint !== binding.evidenceFingerprint) throw new RouteChanged('race')
            const competing = await manualAdoption(tx, batchId, policy, report.prNumber, stream.id)
            if (competing)
              return { result: { ...skip('ambiguous-adoption'), ...safe, repair: reference(competing.stream) } }
            if (dryRun) return { result: { status: 'would-refresh', ...safe, repair } }
            await tx
              .update(dependabotRepairs)
              .set({ ...receipt, priorHeads: [...binding.priorHeads, binding.evidence.headSha], updatedAt: new Date() })
              .where(key)
            recipients.add(owner)
            // Tell only the active worker; do not wake a parked/queued repair or reopen any gate.
            if (stream.status === 'active' && stream.assigneeAgentId) recipients.add(stream.assigneeAgentId)
            for (const recipientId of recipients) {
              await InboxMessage.persistSystemAgentOnceInTransaction(
                tx,
                {
                  recipientId,
                  subject: 'Dependabot blocker reverified on a new head',
                  wakeEligible: false,
                  recordOnly: true,
                  content: `Repair work stream ${stream.number}: a fresh batch review verified the following facts. This does not reset any attempt or change the managed base. Stop if the new source no longer matches or the existing repair is no longer appropriate.\n\n${renderDependabotRepairEvidence(policy.repository, report)}`,
                  metadata: { workStreamId: stream.id, workStreamNumber: stream.number, squadId: batch.squadId },
                },
                `dependabot-repair:${stream.id}:${report.headSha}:${recipientId}`,
                afterCommit
              )
            }
            return { result: { status: 'refreshed', ...safe, repair } }
          }
          const manual = await manualAdoption(tx, batchId, policy, report.prNumber)
          if (manual)
            return {
              result: {
                ...(manual.unambiguous
                  ? terminal(manual.stream)
                    ? skip('terminal')
                    : { status: 'existing' as const }
                  : skip('ambiguous-adoption')),
                ...safe,
                repair: reference(manual.stream),
              },
            }
          return dryRun ? { result: { status: 'would-create', ...safe } } : { owner }
        },
        dryRun ? { accessMode: 'read only', isolationLevel: 'repeatable read' } : undefined
      )
      for (const notify of afterCommit) notify()
      await Promise.all([...recipients].map((id) => deliverInboxMessagesToAgent(id).catch(() => {})))
      if ('result' in decision) return decision.result

      const created = await WorkStream.create(repairInput(policy, report, initial.stream, decision.owner, workflow), {
        signal,
        idempotency: {
          squadId: batch.squadId,
          requesterKey: 'dependabot-repair',
          key: `${policy.repositoryId}:${report.prNumber}`,
          fingerprint: workflowFingerprint([policy.repositoryId, report.prNumber]),
        },
        verifiedSource: {
          gitHubBase: { repository: policy.repository, connectionId: policy.connectionId, baseSha: report.baseSha },
          beforeSquadLock: lockAuthority,
          async recheckBeforeCommit() {
            if (!(await hasPermission(identity, 'workstreams:respond', batch.squadId)))
              throw new WorkflowError('Forbidden', 403)
            const timeout = AbortSignal.timeout(verificationBudgetMs)
            deadlineSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
            const refusal = await verify()
            if (refusal) {
              const reason = refusal.reason ?? 'provider-unavailable'
              throw new RouteChanged(reason === 'invalid-source' ? 'source-changed' : reason)
            }
          },
        },
        async inTransaction(tx, row) {
          const owner = await guard(tx)
          if (
            row.ownerAgentId !== owner ||
            gitOf(row)?.baseCommit !== report.baseSha ||
            gitOf(row)?.baseSource !== 'remote' ||
            typeof gitOf(row)?.worktree !== 'string' ||
            resolveCodeHostReference(row.metadata)?.connectionId !== policy.connectionId
          )
            throw new RouteChanged('needs-owner')
          if ((await observed(tx)) || (await manualAdoption(tx, batchId, policy, report.prNumber, row.id)))
            throw new RouteChanged('race')
          await tx.insert(dependabotRepairs).values({
            squadId: batch.squadId,
            repositoryId: policy.repositoryId,
            repository: policy.repository,
            prNumber: report.prNumber,
            repairStreamId: row.id,
            ...receipt,
          })
        },
      })
      return { status: 'created', ...safe, repair: reference(created) }
    } catch (error) {
      if (error instanceof WorkStreamCreateReplayError || (error instanceof RouteChanged && error.reason === 'race'))
        continue
      if (error instanceof RouteChanged) return skip(error.reason === 'race' ? 'needs-owner' : error.reason)
      if (error instanceof CreateInProgressError)
        throw new WorkflowError('A repair request is still being committed; retry the report later', 409)
      if (error instanceof RepositorySetupError) return skip('needs-owner')
      throw error
    }
  }
  return skip('needs-owner')
}
