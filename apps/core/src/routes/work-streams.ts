import { bodyLimit } from 'hono/body-limit'
import { reportDependabotBlocker } from '../services/work-streams/dependabot-repair'
import { readDependabotRepairEvidence } from '../services/work-streams/dependabot-repair-evidence'
import { WorkflowError } from '../services/workflows/catalog'
import {
  ensureReviewChanges,
  ensureReviewChangesInBackground,
  readReviewChanges,
  reviewChangesCheckedAt,
  REVIEW_CHANGES_CHECK_INTERVAL_MS,
  REVIEW_CHANGES_REFRESH_INTERVAL_MS,
} from '../services/work-streams/review-changes-store'
import { loadWorkStreamStepPresentation } from '../services/stream-summaries/presentation'
import { bindLinearSessionForEvent } from '../services/integrations/linear/session-binding'
import { publicErrorMessage } from '../db/errors'
import {
  isObservingWorkStream,
  observeWorkStream,
  unobserveWorkStream,
  ObservationError,
} from '../services/work-streams/observers'
import { reconcileWorktreeCleanupOperation } from '../services/work-streams/worktree-cleanup-reconciler'
import { inspectWorktreeCleanup } from '../services/work-streams/worktree-cleanup-inspection'
import { WorktreeCleanupConflictError } from '../services/work-streams/worktree-cleanup-store'
import { HTTPException } from 'hono/http-exception'
import { AmbiguousPrefixError } from '../db/prefix-match'
import { RepositorySetupError } from '../services/work-streams/repository-setup'
import {
  createWorkStreamCreateTimer,
  logWorkStreamCreateTiming,
  type WorkStreamCreateTimer,
} from '../services/work-streams/create-timing'
import {
  CreateClaimLostError,
  CreateInProgressError,
  fingerprintCreateRequest,
  IDEMPOTENCY_KEY_HEADER,
  IdempotencyKeyConflictError,
  InvalidIdempotencyKeyError,
  parseIdempotencyKey,
  requesterKeyFor,
  WorkStreamCreateReplayError,
} from '../services/work-streams/create-idempotency'
import { extendIdleTimeout } from '../middleware/read-deadline'
import { resolveCreationWorkflow } from '../services/workflows/creation-source'
import { loadInactiveAssignedReviewers } from '../services/workflows/reviewers'
import {
  AssetAttachmentError,
  AssetUnavailableError,
  attachStreamAsset,
  insertCreationAssets,
  listStreamAssets,
  prepareCreationAssets,
  readStreamAsset,
  removeStreamAsset,
  updateStreamAssetLabel,
} from '../services/work-streams/asset-attachments'
import { downloadDisposition } from '../services/attachments/http'
import { z } from 'zod'
import { pauseWorkStream, resumeWorkStream } from '../services/work-streams/pause'
import { resolveActingUser } from '../services/rbac'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { WorkStreamStackedDeliveryHoldError } from '../services/work-streams/dependency-edges'
import { createMiddleware } from 'hono/factory'
import { zValidator } from '../lib/zod-validator'
import {
  approveWorkStreamSchema,
  InvalidDependencyConditionError,
  createWorkStreamSchema,
  updateWorkStreamSchema,
  resolveWorkStreamWaitSchema,
  requestReviewWorkStreamSchema,
  sendBackWorkStreamSchema,
  requestInputWorkStreamSchema,
  manualWaitDecisionSchema,
  setWorkStreamWaitActorSchema,
  unblockWorkStreamSchema,
  parkWorkStreamSchema,
  mapLegacyWorkStreamStatus,
  sortCanonicalWorkStreams,
  attentionSchema,
  workStreamAssetLabelSchema,
  workStreamAssetSourceSchema,
  DEFAULT_ATTENTION,
  type Attention,
} from '@ficus/shared'
import { dependabotBlockerRequestSchema } from '@ficus/shared/dependabot-repair'
import type { WorkStreamStatus, WorkStreamWaitCreatedBy, WorkStreamPriority } from '@ficus/shared'
import { localMergeWarnings } from '@ficus/shared'
import {
  WorkStream,
  SquadArchivedError,
  WorkStreamEventAlreadyHandledError,
  WorkStreamNotReopenableError,
  WorkStreamOpenWaitsError,
  WorkStreamTerminalTransitionError,
  WorkStreamWaitResolveError,
  type TerminalWorkStreamCursorKey,
} from '../entities/WorkStream'
import {
  TrackedResourceError,
  addTrackedResources,
  listTrackedResources,
  mergeTracked,
  removeTrackedResource,
  resolveEventTrackedResource,
  resolveTrackedResourceRequest,
  trackedResourceRequestIdentity,
  trackedResourceRequestSchema,
  trackedResourceAddRequestSchema,
  type TrackedResourceAddRequest,
} from '../services/work-streams/tracked-resources'
import { Squad } from '../entities/Squad'
import { Agent } from '../entities/Agent'
import { User } from '../entities/User'
import { resolveAgentChatSenderUserId } from '../services/inbox/agent-human-recipient'
import { requirePermission } from '../middleware'
import { requireEntityPermission } from '../middleware/require-entity-permission'
import { hasPermission, getAccessibleSquadIds } from '../services/rbac'
import { isValidMetadataPath } from '../services/work-streams/metadata-path'
import type { Identity } from '../services/rbac'
import {
  subscribeToWorkStream,
  unsubscribeFromWorkStream,
  getWorkStreamAttention,
  countWorkStreamSubscribers,
} from '../services/work-streams/subscriptions'
import { getSquadAttention } from '../services/squad/subscriptions'
import { loadUserAttention } from '../services/attention/resolver'
import { parseOptionalJsonObjectBody } from '../middleware/json-body-errors'
import { computePriorityAnnotations } from '../services/work-streams/priority-annotations'
import { computeAutomatedReviewGates } from '../services/work-streams/automated-review-gate'
import { WorkStreamBusyError, WorkStreamNotParkableError, parkWorkStream } from '../services/work-streams/admission'
import { computeDerivedStates } from '../services/work-streams/derived-state'
import { listWaitHistory, toWaitJson } from '../services/work-streams/waits'
import { db, workStreamFlowRuns } from '../db'
import { inArray, sql } from 'drizzle-orm'
import { userSessionRequired } from '../services/auth/user-session-required'
import { ciNotificationSchema, settleCiNotification } from '../services/work-streams/ci-notifications'
import {
  cleanupExpiredWorkStreamOrderSnapshots,
  createWorkStreamOrderSnapshot,
  getWorkStreamOrderSnapshotBoundary,
  loadWorkStreamOrderSnapshotPage,
} from '../services/work-streams/order-snapshots'

const resolvedRouteIds = new WeakMap<Context, Promise<string>>()
async function routeWorkStreamId(c: Context): Promise<string> {
  let resolved = resolvedRouteIds.get(c)
  if (!resolved) {
    const input = c.req.param('id') ?? ''
    resolved = WorkStream.find(input)
      .then((work) => {
        if (!work) throw new HTTPException(404, { res: c.json({ error: 'Work stream not found' }, 404) })
        return work.id
      })
      .catch((error) => {
        if (error instanceof AmbiguousPrefixError)
          throw new HTTPException(400, { res: c.json({ error: error.message }, 400) })
        throw error
      })
    resolvedRouteIds.set(c, resolved)
  }
  return resolved
}

// Preserve the existing system-scope authorization check for missing entities.
// Authorized handlers then report the cached resolution error as JSON.
async function routeWorkStreamSquadId(c: Context): Promise<string | null> {
  try {
    return await workStreamSquadId(await routeWorkStreamId(c))
  } catch (error) {
    if (error instanceof HTTPException && (error.status === 404 || error.status === 400)) return null
    throw error
  }
}

/**
 * The assigned reviewers who can no longer decide, for streams still open (a finished stream has
 * no gate left to decide). Sent as `inactiveAssignedReviewerIds` so every client applies the shared
 * gate fallback and warns the owner to reassign.
 */
function loadOpenStreamInactiveReviewers(streams: WorkStream[]) {
  return loadInactiveAssignedReviewers(
    streams.filter((stream) => stream.status !== 'done' && stream.status !== 'canceled')
  )
}

function inactiveReviewerField(inactive: Map<string, string[]>, streamId: string) {
  const ids = inactive.get(streamId)
  return ids ? { inactiveAssignedReviewerIds: ids } : {}
}

/** `identity` is the viewer: some annotations (the stream summary) depend on what it may read. */
async function annotateWorkStreams(streams: WorkStream[], identity: Identity | undefined) {
  const [runtimes, priorityAnnotations, derived, steps, inactiveReviewers] = await Promise.all([
    WorkStream.computeRuntimes(streams),
    computePriorityAnnotations(streams),
    computeDerivedStates(streams),
    loadWorkStreamStepPresentation(streams, identity),
    loadOpenStreamInactiveReviewers(streams),
  ])
  // Only the integrations a flow subscribes to, not the whole flow state: this runs for every
  // row of every list.
  const flowRows = streams.length
    ? await db
        .select({
          id: workStreamFlowRuns.workStreamId,
          integrations: sql<
            unknown[] | null
          >`jsonb_path_query_array(${workStreamFlowRuns.state}, '$.definition.subscriptions[*].source.integration')`,
        })
        .from(workStreamFlowRuns)
        .where(
          inArray(
            workStreamFlowRuns.workStreamId,
            streams.map((stream) => stream.id)
          )
        )
    : []
  const sources = new Map(
    flowRows.map((row) => [
      row.id,
      [...new Set((row.integrations ?? []).filter((value): value is string => typeof value === 'string'))],
    ])
  )
  const automatedReviewGates = await computeAutomatedReviewGates(streams, derived)
  return streams.map((stream) => ({
    ...stream.toJson(),
    integrationEventSources: sources.get(stream.id) ?? [],
    runtime: runtimes.get(stream.id),
    ...(priorityAnnotations.get(stream.id) ?? {}),
    ...(derived.get(stream.id) ?? {}),
    ...inactiveReviewerField(inactiveReviewers, stream.id),
    ...(automatedReviewGates.has(stream.id) ? { automatedReviewGate: true } : {}),
    ...(steps.get(stream.id) ?? {}),
  }))
}

async function serializeCanonicalWorkStreams(streams: WorkStream[], identity: Identity | undefined) {
  return sortCanonicalWorkStreams(await annotateWorkStreams(streams, identity))
}

const ALL_STATUSES: WorkStreamStatus[] = ['active', 'queued', 'done', 'canceled']

/**
 * How many done and canceled streams a list request without `limit` returns, newest
 * first. Open work is never capped; history beyond this is paged with `limit` and
 * `cursor` (the response's `Link` header names the next page). Uncapped, a long
 * history answered every such request with megabytes (988 streams, 7.7 MB, 2.4 s).
 */
export const UNPAGED_HISTORY_LIMIT = 50
const TERMINAL_STATUSES = new Set<WorkStreamStatus>(['done', 'canceled'])
const PRIORITIES = new Set<WorkStreamPriority>(['critical', 'high', 'normal', 'low'])

type EncodedTerminalCursor = {
  v: 1
  completedAt: string | null
  priority: WorkStreamPriority
  createdAt: string
  id: string
}

function encodeTerminalCursor(stream: WorkStream): string {
  const completedAt = stream.completedAt
  const key: EncodedTerminalCursor = {
    v: 1,
    completedAt: completedAt && Number.isFinite(completedAt.getTime()) ? completedAt.toISOString() : null,
    priority: stream.priority,
    createdAt: stream.createdAt.toISOString(),
    id: stream.id,
  }
  return Buffer.from(JSON.stringify(key)).toString('base64url')
}

function decodeTerminalCursor(cursor?: string): TerminalWorkStreamCursorKey | undefined {
  if (!cursor) return undefined
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<EncodedTerminalCursor>
    const completedAt = value.completedAt === null ? null : new Date(value.completedAt ?? '')
    const createdAt = new Date(value.createdAt ?? '')
    if (
      value.v !== 1 ||
      typeof value.id !== 'string' ||
      !PRIORITIES.has(value.priority as WorkStreamPriority) ||
      !Number.isFinite(createdAt.getTime()) ||
      (completedAt !== null && !Number.isFinite(completedAt.getTime()))
    )
      return undefined
    return { completedAt, priority: value.priority as WorkStreamPriority, createdAt, id: value.id }
  } catch {
    return undefined
  }
}

type EncodedMixedCursor = {
  v: 4
  snapshotId: string
  nextOrdinal: number
  terminalCursor?: string
  signature: string
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function mixedCursorPayload(value: Omit<EncodedMixedCursor, 'signature'>): string {
  return JSON.stringify(value)
}

function encodeMixedCursor(value: Omit<EncodedMixedCursor, 'signature'>, secret: string): string {
  const signature = createHmac('sha256', secret).update(mixedCursorPayload(value)).digest('base64url')
  return Buffer.from(JSON.stringify({ ...value, signature })).toString('base64url')
}

function verifyMixedCursor(value: EncodedMixedCursor, secret: string): boolean {
  const { signature, ...unsigned } = value
  const expected = createHmac('sha256', secret).update(mixedCursorPayload(unsigned)).digest()
  let received: Buffer
  try {
    received = Buffer.from(signature, 'base64url')
  } catch {
    return false
  }
  return received.length === expected.length && timingSafeEqual(received, expected)
}

function decodeMixedCursor(cursor?: string): EncodedMixedCursor | undefined {
  if (!cursor) return undefined
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<EncodedMixedCursor>
    if (
      value.v !== 4 ||
      typeof value.snapshotId !== 'string' ||
      !UUID_PATTERN.test(value.snapshotId) ||
      !Number.isSafeInteger(value.nextOrdinal) ||
      (value.nextOrdinal ?? -1) < 0 ||
      (value.terminalCursor !== undefined && typeof value.terminalCursor !== 'string') ||
      typeof value.signature !== 'string'
    )
      return undefined
    return value as EncodedMixedCursor
  } catch {
    return undefined
  }
}

function workStreamOrderOwnerKey(identity: Identity): string {
  if (identity.type === 'user') return `user:${identity.userId}`
  if (identity.type === 'agent') return `agent:${identity.agentId}`
  if (identity.type === 'system') return `system:${identity.systemTokenId}`
  return 'legacy'
}

function workStreamOrderFingerprint(input: {
  statuses: WorkStreamStatus[]
  squadId?: string
  accessibleSquadIds?: string[]
}): string {
  const canonical = JSON.stringify({
    statuses: [...input.statuses].sort(),
    squadId: input.squadId ?? null,
    accessibleSquads: input.accessibleSquadIds ? [...input.accessibleSquadIds].sort() : 'all',
  })
  return createHash('sha256').update(canonical).digest('hex')
}

async function orderNonTerminalCandidates(
  streams: Awaited<ReturnType<typeof WorkStream.listNonTerminalOrderCandidates>>
) {
  const [priorityAnnotations, derived] = await Promise.all([
    computePriorityAnnotations(streams),
    computeDerivedStates(streams),
  ])
  const automatedReviewGates = await computeAutomatedReviewGates(streams, derived)
  return sortCanonicalWorkStreams(
    streams.map((stream) => ({
      ...stream,
      ...(priorityAnnotations.get(stream.id) ?? {}),
      ...(derived.get(stream.id) ?? {}),
      ...(automatedReviewGates.has(stream.id) ? { automatedReviewGate: true } : {}),
    }))
  )
}

async function serializeSnapshotPage(orderedIds: string[], identity: Identity | undefined) {
  const rows = await WorkStream.listSnapshotRowsByIds(orderedIds)
  const annotated = await annotateWorkStreams(rows, identity)
  const byId = new Map(annotated.map((row) => [row.id, row]))
  return orderedIds.flatMap((id) => {
    const row = byId.get(id)
    return row ? [row] : []
  })
}

async function serializeTerminalWorkStreams(streams: WorkStream[]) {
  const runtimes = await WorkStream.computeRuntimes(streams)
  return streams.map((stream) => ({ ...stream.toJson(), runtime: runtimes.get(stream.id) }))
}

function completeVolatilePage<T>(items: T[]) {
  return { items, hasMore: false, nextCursor: null, totalCount: items.length }
}

/**
 * The calling AGENT, when the caller is one. Passed into every lifecycle
 * mutation so its notifications can skip the caller: an agent that cancels,
 * approves, or completes a stream does not need a system message — often a
 * steer, which interrupts mid-turn — telling it what it just did. A user or
 * system caller yields null and everyone is notified, as before.
 */
function actorAgentIdFrom(identity: Identity | undefined): string | null {
  return identity?.type === 'agent' ? identity.agentId : null
}

/** Map who-is-calling onto the wait record's created_by vocabulary. */
async function waitAttribution(
  identity: Identity | undefined,
  squadId: string
): Promise<{
  createdBy: WorkStreamWaitCreatedBy
  createdByAgentId: string | null
  createdByUserId: string | null
}> {
  if (identity?.type === 'agent') {
    try {
      const squad = await Squad.find(squadId)
      const agent = await Agent.find(identity.agentId)
      const isManager = squad?.managerAgentId === identity.agentId || agent?.agentTypeId === 'system-manager'
      return {
        createdBy: isManager ? 'manager' : 'agent',
        createdByAgentId: identity.agentId,
        createdByUserId: null,
      }
    } catch {
      return { createdBy: 'agent', createdByAgentId: identity.agentId, createdByUserId: null }
    }
  }
  if (identity?.type === 'user') {
    return { createdBy: 'operator', createdByAgentId: null, createdByUserId: identity.userId }
  }
  return { createdBy: 'system', createdByAgentId: null, createdByUserId: null }
}

const AGENT_CANNOT_CREATE_WORK_STREAMS =
  'Forbidden: this agent cannot create work streams. Send the proposed title, description and repository settings to your manager (notify_contact or inbox).'
const USER_CANNOT_CREATE_WORK_STREAMS =
  'Forbidden: you do not have permission to create work streams in this squad. Ask an admin for access.'

/**
 * The 403 message for a refused `POST /api/workstreams`. It describes only the
 * caller's own permission, never the target squad. An agent that cannot create
 * work streams even in its own squad (a squad worker) is told to route the
 * request to its manager; an agent that can create in its own squad was refused
 * for another squad and keeps the generic message.
 */
async function workStreamCreateRefusal(identity: Identity): Promise<string> {
  if (identity.type === 'user') return USER_CANNOT_CREATE_WORK_STREAMS
  if (
    identity.type === 'agent' &&
    identity.squadId &&
    !(await hasPermission(identity, 'workstreams:create', identity.squadId))
  )
    return AGENT_CANNOT_CREATE_WORK_STREAMS
  return 'Forbidden'
}

/**
 * Load squadId from a workstream identified by route param `:id`.
 * Returns null when the workstream is not found or the id format is invalid —
 * requireEntityPermission will then do an unscoped check (admins pass through
 * to the handler's 404/400 response; unprivileged callers get 403).
 */
async function workStreamSquadId(id: string): Promise<string | null> {
  try {
    const ws = await WorkStream.find(id)
    if (!ws) return null
    return ws.squadId ?? null
  } catch {
    return null
  }
}

// Responding to a blocked/review work stream is allowed for holders of
// workstreams:respond (assigned workers) OR workstreams:update (managers; admins
// via '*'). requireEntityPermission is single-permission, so check both here.
const requireWorkStreamRespondPermission = createMiddleware(async (c, next) => {
  const identity = c.get('identity') as Identity | undefined
  if (!identity) return c.json({ error: 'Unauthorized' }, 401)
  c.set('authzChecked', true)
  const id = await routeWorkStreamId(c)
  if (!id) return c.json({ error: 'Work stream not found' }, 404)
  const squadId = await workStreamSquadId(id)
  const check = (perm: string) => (squadId ? hasPermission(identity, perm, squadId) : hasPermission(identity, perm))
  if ((await check('workstreams:respond')) || (await check('workstreams:update'))) return next()
  return c.json({ error: 'Forbidden' }, 403)
})

// State transitions (PATCH /:id: in_progress / handoff / review / done) are allowed for
// holders of workstreams:update on the squad (managers; admins via '*'), OR for an agent
// BOUND to this work stream that holds workstreams:respond on its squad (assigned workers).
// The scoped permission check enforces same-squad; binding enforces assignment. The worker
// path forbids canceling and re-scoping the bound-agent set — those stay manager-only.
const requireWorkStreamUpdatePermission = createMiddleware(async (c, next) => {
  const identity = c.get('identity') as Identity | undefined
  if (!identity) return c.json({ error: 'Unauthorized' }, 401)
  c.set('authzChecked', true)
  const id = await routeWorkStreamId(c)
  const ws = id ? await WorkStream.find(id) : null
  const squadId = ws?.squadId ?? null
  const check = (perm: string) => (squadId ? hasPermission(identity, perm, squadId) : hasPermission(identity, perm))

  if (await check('workstreams:update')) return next()

  if (ws && identity.type === 'agent' && (await check('workstreams:respond'))) {
    const bound =
      ws.assigneeAgentId === identity.agentId ||
      ws.ownerAgentId === identity.agentId ||
      (ws.agentIds ?? []).includes(identity.agentId)
    if (bound) {
      const body = (await c.req.json()) as { status?: string; agentIds?: unknown; assignedReviewerIds?: unknown }
      if (body.status === 'canceled') return c.json({ error: 'Workers cannot cancel work streams' }, 403)
      if (body.assignedReviewerIds !== undefined)
        return c.json({ error: 'Workers cannot change assigned reviewers' }, 403)
      if (body.agentIds !== undefined) return c.json({ error: 'Workers cannot change the agent list' }, 403)
      return next()
    }
  }

  return c.json({ error: 'Forbidden' }, 403)
})

const requireWorkStreamListPermission = createMiddleware(async (c, next) => {
  const identity = c.get('identity') as Identity | undefined
  if (!identity) return c.json({ error: 'Unauthorized' }, 401)
  c.set('authzChecked', true)
  const squadId = c.req.query('squadId')
  if (squadId) {
    if (!(await hasPermission(identity, 'workstreams:read', squadId))) return c.json({ error: 'Forbidden' }, 403)
    return next()
  }
  const accessible = await getAccessibleSquadIds(identity)
  if (accessible !== 'all' && accessible.length === 0) return c.json({ error: 'Forbidden' }, 403)
  return next()
})

/** A refused stored-asset operation (or a flow refusal from the attempt checks) as its HTTP answer. */
async function assetFailure(c: Context, error: unknown) {
  if (error instanceof AssetAttachmentError) return c.json({ error: error.message }, error.status)
  const { WorkflowError } = await import('../services/workflows/catalog')
  if (error instanceof WorkflowError) return c.json({ error: error.message }, error.status)
  throw error
}

/** A flow's refusal of a pre-flow verb, with its status and the replacement command it names. */
async function flowRefusal(c: Context, error: unknown) {
  const { WorkflowError } = await import('../services/workflows/catalog')
  return error instanceof WorkflowError ? c.json({ error: error.message }, error.status) : undefined
}

/** Tracked-link failures carry their own status; the delivery conflict is code-tagged for clients. */
function trackedResourceFailure(c: Context, error: unknown) {
  if (!(error instanceof TrackedResourceError)) throw error
  return c.json(
    error.status === 409 ? { error: error.message, code: 'delivery_change_request' } : { error: error.message },
    error.status
  )
}

/** The caller's effective levels for one stream: its row, else the squad's row, else the default. */
async function resolveStreamSubscription(
  workStreamId: string,
  squadId: string,
  identity: Awaited<ReturnType<typeof resolveActingUser>>
): Promise<{ subscribed: boolean; attention: Attention; inherited: boolean }> {
  if (identity?.type !== 'user') return { subscribed: false, attention: DEFAULT_ATTENTION, inherited: true }
  const streamRow = await getWorkStreamAttention(workStreamId, identity.userId)
  if (streamRow) return { subscribed: true, attention: streamRow, inherited: false }
  const squadRow = await getSquadAttention(squadId, identity.userId)
  return { subscribed: false, attention: squadRow ?? DEFAULT_ATTENTION, inherited: true }
}

/** Drop streams the caller has muted for `progress`. Non-user identities carry no attention rows. */
async function filterToAttendedStreams<T extends { id: string; squadId: string }>(
  identity: Identity,
  streams: T[]
): Promise<T[]> {
  if (identity.type !== 'user' || streams.length === 0) return streams
  const attention = await loadUserAttention(identity.userId)
  return streams.filter((stream) => attention.forWorkStream(stream.id, stream.squadId).progress !== 'mute')
}

/** Per-request create timing, shared between {@link logCreateTiming} and the create handler. */
type CreateTiming = { timer: WorkStreamCreateTimer; squadId?: string; workStreamId?: string }
const createTimings = new WeakMap<Request, CreateTiming>()

/** Logs one timing line per create request, whatever the handler answered (services/work-streams/create-timing.ts). */
const logCreateTiming = createMiddleware(async (c, next) => {
  const timed: CreateTiming = { timer: createWorkStreamCreateTimer() }
  createTimings.set(c.req.raw, timed)
  let failed = true
  try {
    await next()
    failed = false
  } finally {
    const status = failed ? 500 : c.res.status
    logWorkStreamCreateTiming(timed.timer, {
      outcome: status === 201 ? 'created' : status === 200 ? 'reused' : status < 500 ? 'rejected' : 'failed',
      squadId: timed.squadId,
      workStreamId: timed.workStreamId,
    })
  }
})

export const workStreamsRouter = new Hono()
  .post(
    '/:id/ci-notification',
    requireEntityPermission('workstreams:update', async (c) => routeWorkStreamSquadId(c)),
    requirePermission('inbox:system'),
    zValidator('json', ciNotificationSchema),
    async (c) => {
      const stream = await WorkStream.find(await routeWorkStreamId(c))
      if (!stream) return c.json({ error: 'Work stream not found' }, 404)
      return c.json(await settleCiNotification(stream.id, c.req.valid('json')))
    }
  )
  .get('/by-metadata', requirePermission('workstreams:read'), async (c) => {
    const matchParams = c.req.queries('match') ?? []
    const rawStatus = c.req.query('status')
    const status = rawStatus ? mapLegacyWorkStreamStatus(rawStatus) : undefined

    if (matchParams.length === 0) {
      return c.json({ error: 'At least one match parameter required (format: path:value)' }, 400)
    }

    // JSON keys such as __proto__ must be retained as ordinary match criteria.
    const matches: Record<string, string> = Object.create(null)
    for (const m of matchParams) {
      const colonIdx = m.indexOf(':')
      if (colonIdx === -1) {
        return c.json({ error: `Invalid match format: "${m}". Expected "path:value"` }, 400)
      }
      const path = m.slice(0, colonIdx)
      const value = m.slice(colonIdx + 1)
      if (!isValidMetadataPath(path)) {
        return c.json({ error: 'Invalid metadata path: expected non-empty dot-separated keys without NUL' }, 400)
      }
      if (value.includes('\0')) return c.json({ error: 'Invalid metadata value: NUL is not supported' }, 400)
      matches[path] = value
    }

    const identity: Identity = c.get('identity')
    const accessible = await getAccessibleSquadIds(identity)
    const streams = await WorkStream.findByMetadata(matches, {
      status,
      squadIds: accessible === 'all' ? undefined : accessible,
    })
    return c.json(await serializeCanonicalWorkStreams(streams, identity))
  })
  .get('/', requireWorkStreamListPermission, async (c) => {
    const squadId = c.req.query('squadId')
    const squadIdsParam = c.req.query('squadIds')
    const requestedSquadIds = squadId
      ? undefined
      : [
          ...new Set(
            (squadIdsParam ?? '')
              .split(',')
              .map((value) => value.trim())
              .filter(Boolean)
          ),
        ]
    const rawStatus = c.req.query('status')
    const status = rawStatus ? mapLegacyWorkStreamStatus(rawStatus) : undefined
    const statusesParam = c.req.query('statuses')
    const limitParam = c.req.query('limit')
    const countOnly = c.req.query('countOnly') === 'true'
    const feedUpdates = c.req.query('feedUpdates') === 'true'
    const respectAttention = c.req.query('respectAttention') === 'true'
    // Rows of a list that never shows descriptions: on a busy instance they were 86% of the
    // active list's bytes, refetched on every invalidation. The detail endpoint still has them.
    const omitDescription = c.req.query('omitDescription') === 'true'
    // A terminal page normally carries only runtime; `annotations=full` gives its rows the same
    // annotations (derived state, priority, step) as the unpaged list, so a list that continues
    // from that list's `Link` header has one row shape throughout.
    const fullAnnotations = c.req.query('annotations') === 'full'
    const rows = <T extends { description: string | null }>(items: T[]): T[] =>
      omitDescription ? items.map((item) => ({ ...item, description: null })) : items
    const cursor = c.req.query('cursor')
    // One agent's finished history (the agent panel pages it): assignee, owner, creator or attached.
    const agentIdParam = c.req.query('agentId')
    const agentFilter = z
      .uuid()
      .optional()
      .safeParse(agentIdParam || undefined)
    if (!agentFilter.success) return c.json({ error: 'Invalid agentId' }, 400)
    const agentId = agentFilter.data
    if (agentId && (limitParam === undefined || countOnly))
      return c.json({ error: 'agentId requires a paginated terminal-status query' }, 400)
    // The agent predicate (assignee, owner, creator or any attached agent) has no index: serving it
    // would take three btree indexes and a GIN on agent_ids, each a write cost on a hot table, and
    // the page still sorts by completion time. An agent belongs to one squad, so the page is scoped
    // to that squad's history (idx_work_streams_squad_created_at) instead of every finished stream
    // the caller can read. A full ID: a prefix compares as text and uses no index.
    if (agentId && !z.uuid().safeParse(squadId).success)
      return c.json({ error: 'agentId requires a full squadId' }, 400)
    const completionRange = z
      .object({
        completedAfter: z.iso.datetime().optional(),
        completedBefore: z.iso.datetime().optional(),
      })
      .safeParse({ completedAfter: c.req.query('completedAfter'), completedBefore: c.req.query('completedBefore') })
    if (!completionRange.success) return c.json({ error: 'Invalid completion date range' }, 400)
    const completedAfter = completionRange.data.completedAfter
      ? new Date(completionRange.data.completedAfter)
      : undefined
    const completedBefore = completionRange.data.completedBefore
      ? new Date(completionRange.data.completedBefore)
      : undefined
    if ((completedAfter || completedBefore) && limitParam === undefined)
      return c.json({ error: 'Completion dates require a paginated terminal-status query' }, 400)
    if (completedAfter && completedBefore && completedAfter > completedBefore)
      return c.json({ error: 'Invalid completion date range' }, 400)

    // Filters accept BOTH the current vocabulary and the legacy one
    // (pending→queued, in_progress/blocked/review→active) for one release.
    const mappedStatuses = statusesParam?.split(',').map((s) => mapLegacyWorkStreamStatus(s.trim()))
    if (limitParam !== undefined && mappedStatuses?.some((s) => !s || !ALL_STATUSES.includes(s)))
      return c.json({ error: 'Invalid statuses' }, 400)
    const statuses = statusesParam
      ? [...new Set(mappedStatuses!.filter((s): s is WorkStreamStatus => s !== undefined))]
      : undefined

    if (statusesParam !== undefined && statuses?.length === 0) {
      return c.json({ error: 'statuses must contain at least one valid status' }, 400)
    }

    const identity: Identity = c.get('identity')

    if (
      feedUpdates &&
      (identity.type !== 'user' || limitParam === undefined || countOnly || statuses?.join(',') !== 'done')
    )
      return c.json({ error: 'Feed updates require a user and a paginated done query' }, 400)

    // The feed's cross-squad query is the only caller. Paginated responses are cursor-snapshotted
    // server-side, so a per-viewer filter would silently shorten pages and break `totalCount`;
    // refuse the combination instead of returning a quietly wrong page.
    if (respectAttention && limitParam !== undefined)
      return c.json({ error: 'respectAttention is not supported with pagination' }, 400)

    // When a specific squadId is requested, verify the identity can access it.
    // When no squadId is given, filter results to accessible squads (filtered-list).
    if (squadId) {
      const allowed = await hasPermission(identity, 'workstreams:read', squadId)
      if (!allowed) return c.json({ error: 'Forbidden' }, 403)
    }

    if (cursor !== undefined && limitParam === undefined) return c.json({ error: 'cursor requires limit' }, 400)
    if (limitParam !== undefined) {
      if (c.req.query('taskId') !== undefined) return c.json({ error: 'taskId is not supported with pagination' }, 400)
      if (cursor !== undefined && !cursor.trim()) return c.json({ error: 'Invalid work-stream cursor' }, 400)
      if (rawStatus !== undefined && (!status || !ALL_STATUSES.includes(status)))
        return c.json({ error: 'Invalid status' }, 400)
      const limit = Math.min(Math.max(parseInt(limitParam, 10) || 50, 1), 200)
      const requestedStatuses = statuses ?? (status ? [status] : ALL_STATUSES)
      const terminalStatuses = requestedStatuses.filter((value) => TERMINAL_STATUSES.has(value))
      const nonTerminalStatuses = requestedStatuses.filter((value) => !TERMINAL_STATUSES.has(value))
      const terminalOnly = terminalStatuses.length > 0 && nonTerminalStatuses.length === 0
      if ((completedAfter || completedBefore) && !terminalOnly)
        return c.json({ error: 'Completion dates require terminal statuses' }, 400)
      if (agentId && !terminalOnly) return c.json({ error: 'agentId requires terminal statuses' }, 400)
      let accessibleSquadIds: string[] | undefined
      const accessible = await getAccessibleSquadIds(identity)
      if (accessible === 'all') {
        if (requestedSquadIds?.length) accessibleSquadIds = requestedSquadIds
      } else {
        if (accessible.length === 0) return c.json({ error: 'Forbidden' }, 403)
        accessibleSquadIds = requestedSquadIds?.length
          ? accessible.filter((id) => requestedSquadIds.includes(id))
          : accessible
      }

      if (accessibleSquadIds?.length === 0) return c.json(completeVolatilePage([]))

      if (countOnly) {
        const totalCount = await WorkStream.countList({
          squadId,
          squadIds: accessibleSquadIds,
          completedAfter,
          completedBefore,
          statuses: statuses ? requestedStatuses : undefined,
          status: statuses ? undefined : status,
        })
        return c.json({ totalCount })
      }

      if (terminalOnly) {
        const decodedCursor = decodeTerminalCursor(cursor)
        if (cursor && !decodedCursor) return c.json({ error: 'Invalid work-stream cursor' }, 400)
        const page = await WorkStream.listTerminalPage({
          squadId,
          squadIds: accessibleSquadIds,
          statuses: terminalStatuses,
          limit,
          cursor: decodedCursor,
          feedUserId: feedUpdates && identity.type === 'user' ? identity.userId : undefined,
          completedAfter,
          completedBefore,
          agentId,
        })
        const items = rows(
          fullAnnotations
            ? await annotateWorkStreams(page.items, identity)
            : await serializeTerminalWorkStreams(page.items)
        )
        return c.json({
          items,
          hasMore: page.hasMore,
          nextCursor:
            page.hasMore && page.items.length > 0 ? encodeTerminalCursor(page.items[page.items.length - 1]!) : null,
          totalCount: page.totalCount,
        })
      }

      if (nonTerminalStatuses.length > 0) {
        const ownerKey = workStreamOrderOwnerKey(identity)
        const requestFingerprint = workStreamOrderFingerprint({
          statuses: requestedStatuses,
          squadId,
          accessibleSquadIds,
        })
        const decodedCursor = decodeMixedCursor(cursor)
        if (cursor && !decodedCursor) return c.json({ error: 'Invalid work-stream cursor' }, 400)

        let loadedSnapshotPage: Awaited<ReturnType<typeof loadWorkStreamOrderSnapshotPage>>
        if (decodedCursor) {
          loadedSnapshotPage = await loadWorkStreamOrderSnapshotPage(
            decodedCursor.snapshotId,
            decodedCursor.nextOrdinal,
            limit + 1
          )
          if (!loadedSnapshotPage || loadedSnapshotPage.snapshot.expiresAt.getTime() <= Date.now()) {
            return c.json({ error: 'Work-stream cursor expired' }, 410)
          }
          const candidateSnapshot = loadedSnapshotPage.snapshot
          const nestedTerminalCursor = decodedCursor.terminalCursor
            ? decodeTerminalCursor(decodedCursor.terminalCursor)
            : undefined
          if (
            !verifyMixedCursor(decodedCursor, candidateSnapshot.cursorSecret) ||
            decodedCursor.nextOrdinal > candidateSnapshot.nonTerminalCount ||
            (decodedCursor.terminalCursor !== undefined && !nestedTerminalCursor) ||
            (decodedCursor.terminalCursor !== undefined &&
              decodedCursor.nextOrdinal < candidateSnapshot.nonTerminalCount)
          ) {
            return c.json({ error: 'Invalid work-stream cursor' }, 400)
          }
          if (candidateSnapshot.ownerKey !== ownerKey || candidateSnapshot.requestFingerprint !== requestFingerprint) {
            return c.json({ error: 'Work-stream cursor does not match this request' }, 400)
          }
        } else {
          const snapshotAt = await getWorkStreamOrderSnapshotBoundary()
          const candidates = await WorkStream.listNonTerminalOrderCandidates({
            squadId,
            squadIds: accessibleSquadIds,
            statuses: nonTerminalStatuses,
            createdBefore: snapshotAt,
          })
          const orderedCandidates = await orderNonTerminalCandidates(candidates)
          const terminalCountPage =
            terminalStatuses.length > 0
              ? await WorkStream.listTerminalPage({
                  squadId,
                  squadIds: accessibleSquadIds,
                  statuses: terminalStatuses,
                  limit: 1,
                  completedBefore: snapshotAt,
                })
              : { totalCount: 0 }
          await cleanupExpiredWorkStreamOrderSnapshots(snapshotAt)
          const created = await createWorkStreamOrderSnapshot({
            ownerKey,
            requestFingerprint,
            snapshotAt,
            terminalTotalCount: terminalCountPage.totalCount,
            orderedWorkStreamIds: orderedCandidates.map((candidate) => candidate.id),
          })
          loadedSnapshotPage = await loadWorkStreamOrderSnapshotPage(created.id, 0, limit + 1)
          if (!loadedSnapshotPage) throw new Error('Created work-stream snapshot disappeared')
        }

        const snapshot = loadedSnapshotPage.snapshot
        const nextOrdinal = decodedCursor?.nextOrdinal ?? 0
        let advancedOrdinal = nextOrdinal
        let ordinalRows = loadedSnapshotPage.items
        let nonTerminalItems: Awaited<ReturnType<typeof serializeSnapshotPage>> = []
        const MAX_SNAPSHOT_FILL_CHUNKS = 8
        for (
          let chunk = 0;
          chunk < MAX_SNAPSHOT_FILL_CHUNKS &&
          nonTerminalItems.length < limit &&
          advancedOrdinal < snapshot.nonTerminalCount;
          chunk += 1
        ) {
          if (chunk > 0) {
            const continuation = await loadWorkStreamOrderSnapshotPage(
              snapshot.id,
              advancedOrdinal,
              limit - nonTerminalItems.length + 1
            )
            if (!continuation || continuation.snapshot.expiresAt.getTime() <= Date.now()) {
              return c.json({ error: 'Work-stream cursor expired' }, 410)
            }
            ordinalRows = continuation.items
          }
          const consumedOrdinalRows = ordinalRows.slice(0, limit - nonTerminalItems.length)
          if (consumedOrdinalRows.length === 0) {
            advancedOrdinal = snapshot.nonTerminalCount
            break
          }
          advancedOrdinal = consumedOrdinalRows[consumedOrdinalRows.length - 1]!.ordinal + 1
          nonTerminalItems = [
            ...nonTerminalItems,
            ...(await serializeSnapshotPage(
              consumedOrdinalRows.map((row) => row.workStreamId),
              identity
            )),
          ]
        }
        const nonTerminalPending = advancedOrdinal < snapshot.nonTerminalCount
        if (nonTerminalItems.length === 0 && nonTerminalPending) {
          return c.json({ error: 'Work-stream cursor requires restart' }, 410)
        }
        const capacity = limit - nonTerminalItems.length
        const priorTerminalCursor = decodedCursor?.terminalCursor
        const mayEnterTerminal = !nonTerminalPending && terminalStatuses.length > 0
        const terminalPage = mayEnterTerminal
          ? await WorkStream.listTerminalPage({
              squadId,
              squadIds: accessibleSquadIds,
              statuses: terminalStatuses,
              limit: Math.max(capacity, 1),
              cursor: decodeTerminalCursor(priorTerminalCursor),
              completedBefore: snapshot.snapshotAt,
            })
          : { items: [], totalCount: snapshot.terminalTotalCount, hasMore: false }
        const consumedTerminalRows = mayEnterTerminal && capacity > 0 ? terminalPage.items.slice(0, capacity) : []
        const terminalItems =
          consumedTerminalRows.length === 0
            ? []
            : fullAnnotations
              ? await annotateWorkStreams(consumedTerminalRows, identity)
              : await serializeTerminalWorkStreams(consumedTerminalRows)
        const terminalPending = mayEnterTerminal
          ? capacity === 0
            ? snapshot.terminalTotalCount > 0
            : terminalPage.hasMore
          : snapshot.terminalTotalCount > 0
        const nextTerminalCursor =
          consumedTerminalRows.length > 0
            ? terminalPending
              ? encodeTerminalCursor(consumedTerminalRows[consumedTerminalRows.length - 1]!)
              : undefined
            : priorTerminalCursor
        const hasMore = nonTerminalPending || terminalPending
        return c.json({
          items: rows([...nonTerminalItems, ...terminalItems]),
          hasMore,
          nextCursor: hasMore
            ? encodeMixedCursor(
                {
                  v: 4,
                  snapshotId: snapshot.id,
                  nextOrdinal: advancedOrdinal,
                  terminalCursor: nextTerminalCursor,
                },
                snapshot.cursorSecret
              )
            : null,
          totalCount: snapshot.nonTerminalCount + snapshot.terminalTotalCount,
        })
      }

      return c.json({ error: 'No pageable statuses requested' }, 400)
    }

    // No `limit`: the plain array. Open work (queued and active) comes whole; terminal history,
    // which only grows, is capped at its newest UNPAGED_HISTORY_LIMIT rows. When more exists, a
    // `Link: <...>; rel="next"` header names the paginated request that continues it.
    const requestedStatuses = statuses ?? (status ? [status] : ALL_STATUSES)
    const openStatuses = requestedStatuses.filter((value) => !TERMINAL_STATUSES.has(value))
    const terminalStatuses = requestedStatuses.filter((value) => TERMINAL_STATUSES.has(value))

    let open = openStatuses.length > 0 ? await WorkStream.list({ squadId, statuses: openStatuses }) : []
    let historySquadIds: string[] | undefined
    if (!squadId) {
      // Filtered-list: only the requested squads the caller may read. History is filtered in
      // the query, before its cap, so a page is never shortened by squads the caller cannot see.
      const requestedSet = requestedSquadIds?.length ? new Set(requestedSquadIds) : null
      const accessible = await getAccessibleSquadIds(identity)
      if (accessible === 'all') historySquadIds = requestedSquadIds?.length ? requestedSquadIds : undefined
      else historySquadIds = requestedSet ? accessible.filter((id) => requestedSet.has(id)) : accessible
      if (historySquadIds) {
        const visible = new Set(historySquadIds)
        open = open.filter((stream) => visible.has(stream.squadId))
      }
    }
    const history =
      terminalStatuses.length > 0 && historySquadIds?.length !== 0
        ? await WorkStream.listTerminalPage({
            squadId,
            squadIds: historySquadIds,
            statuses: terminalStatuses,
            limit: UNPAGED_HISTORY_LIMIT,
            // This answer is a plain array with no total, so skip the count over all history.
            countTotal: false,
          })
        : { items: [], hasMore: false }
    const listed = [...open, ...history.items]
    const attended = respectAttention ? await filterToAttendedStreams(identity, listed) : listed
    const last = history.items[history.items.length - 1]
    // Paginated requests refuse respectAttention, so there is no continuation to offer for it.
    if (history.hasMore && last && !respectAttention) {
      const next = new URLSearchParams()
      if (squadId) next.set('squadId', squadId)
      else if (requestedSquadIds?.length) next.set('squadIds', requestedSquadIds.join(','))
      next.set('statuses', terminalStatuses.join(','))
      next.set('limit', String(UNPAGED_HISTORY_LIMIT))
      next.set('cursor', encodeTerminalCursor(last))
      if (omitDescription) next.set('omitDescription', 'true')
      next.set('annotations', 'full')
      c.header('Link', `<${new URL(c.req.url).pathname}?${next.toString()}>; rel="next"`)
    }
    return c.json(rows(await serializeCanonicalWorkStreams(attended, identity)))
  })
  .post('/:id/feed-seen', zValidator('json', z.object({ completedAt: z.iso.datetime() })), async (c) => {
    const identity: Identity = c.get('identity')
    if (identity.type !== 'user') return c.json({ error: 'Not a user' }, 400)
    const stream = await WorkStream.find(c.req.param('id'))
    if (!stream) return c.json({ error: 'Work stream not found' }, 404)
    c.set('authzChecked', true)
    if (!(await hasPermission(identity, 'workstreams:read', stream.squadId))) return c.json({ error: 'Forbidden' }, 403)
    const saved = await WorkStream.acknowledgeFeedCompletion(
      identity.userId,
      stream.id,
      new Date(c.req.valid('json').completedAt)
    )
    if (!saved) return c.json({ error: 'Completion changed; refresh the Feed' }, 409)
    return c.json({ seen: true })
  })
  .post('/', zValidator('json', createWorkStreamSchema), logCreateTiming, async (c) => {
    const input = c.req.valid('json')
    const timed = createTimings.get(c.req.raw)!
    const timing = timed.timer
    timed.squadId = input.squadId
    const authorizeStarted = timing.now()
    // The fingerprint covers the body exactly as the client sent it, before any resolution below.
    const fingerprint = fingerprintCreateRequest(input)

    // Handler-scope check: verify identity has workstreams:create on the target squad
    const identity: Identity | undefined = c.get('identity')
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)

    const allowed = await hasPermission(identity, 'workstreams:create', input.squadId)
    c.set('authzChecked', true)
    if (!allowed) return c.json({ error: await workStreamCreateRefusal(identity) }, 403)
    // Repository setup can outlast Bun's 30-second idle timer, which would close the
    // connection while the create still finishes. Answer with the real result instead.
    extendIdleTimeout(c, 0)
    let idempotencyKey: string | undefined
    try {
      idempotencyKey = parseIdempotencyKey(c.req.header(IDEMPOTENCY_KEY_HEADER))
    } catch (error) {
      if (error instanceof InvalidIdempotencyKeyError)
        return c.json({ error: error.message, code: error.code }, error.status)
      throw error
    }
    if (
      input.observe &&
      (identity.type !== 'agent' || !(await hasPermission(identity, 'workstreams:read', input.squadId)))
    )
      return c.json({ error: 'Observation requires an authenticated agent with stream read access' }, 403)

    // Verify squad exists
    const squad = await Squad.find(input.squadId)
    if (!squad) {
      return c.json({ error: 'Squad not found' }, 404)
    }
    if (squad.isArchived) return c.json({ error: 'Squad is archived' }, 410)

    if (input.workflow) {
      const { authorizeWorkflowSource } = await import('../services/workflows/access')
      try {
        await authorizeWorkflowSource(identity, input.workflow, input.squadId)
      } catch {
        return c.json({ error: 'Workflow is not accessible' }, 403)
      }
    }
    input.workflow = await resolveCreationWorkflow(input.workflow, squad)
    timing.add('authorize', timing.now() - authorizeStarted)
    const validateStarted = timing.now()
    if (
      input.agents !== undefined ||
      input.agentIds !== undefined ||
      input.assigneeAgentId !== undefined ||
      input.assigneeAgentIndex !== undefined ||
      input.agentModelOverrides !== undefined ||
      input.completionMode !== undefined
    )
      return c.json(
        {
          error:
            'Legacy creation flags are no longer supported. Use --workflow or --flow to define participants, models, and delivery policy.',
        },
        400
      )

    try {
      if (input.ownerAgentId) {
        const owner = await Agent.find(input.ownerAgentId)
        if (!owner) {
          return c.json({ error: `Owner agent not found: ${input.ownerAgentId}` }, 404)
        }
        input.ownerAgentId = owner.id
      }

      // Record the requesting human (provenance) so agents can address them later.
      // - A user creating directly is always the requester (self-attribution; no spoofing).
      // - An agent creating on a user's behalf attributes via explicit requestingUserId, else
      //   auto-defaults to whoever it's currently chatting with (most recent attributed message).
      let requestingUserId: string | null
      if (identity.type === 'user') {
        requestingUserId = identity.userId
      } else {
        const candidate =
          identity.type === 'agent'
            ? (input.requestingUserId ?? (await resolveAgentChatSenderUserId(identity.agentId)))
            : (input.requestingUserId ?? null)
        // Only attribute/auto-subscribe a user who can actually read this squad's work streams.
        // Otherwise an agent could inject this stream's notifications into an arbitrary user's inbox.
        requestingUserId =
          candidate && (await hasPermission({ type: 'user', userId: candidate }, 'workstreams:read', input.squadId))
            ? candidate
            : null
      }
      const creatorAgentId = identity.type === 'agent' ? identity.agentId : null
      // Identity comes from the event; access still comes from the squad's own connection.
      if (input.integrationEventId) {
        const tracked = await resolveEventTrackedResource(input.integrationEventId, input.squadId)
        // The server-resolved entry goes FIRST: a client echoing the same identity without the
        // origin must not shadow it, or a replay of this event would create a second stream.
        input.metadata = {
          ...input.metadata,
          tracked: mergeTracked([tracked], input.metadata?.tracked),
        }
      }
      const prepared = input.assetReferences?.length
        ? await prepareCreationAssets(identity, input.assetReferences, input.squadId)
        : null
      timing.add('validate', timing.now() - validateStarted)
      const stream = await WorkStream.create(
        { ...input, requestingUserId, creatorAgentId },
        {
          ...(prepared
            ? { inTransaction: (tx, created) => insertCreationAssets(tx, identity, created, prepared) }
            : {}),
          timing,
          signal: c.req.raw.signal,
          ...(idempotencyKey
            ? {
                idempotency: {
                  squadId: input.squadId,
                  requesterKey: requesterKeyFor(identity),
                  key: idempotencyKey,
                  fingerprint,
                },
              }
            : {}),
        }
      )
      timed.workStreamId = stream.id
      const respondStarted = timing.now()
      // A stream started from a Linear agent session's event takes over that session, if it is still free.
      if (input.integrationEventId) await bindLinearSessionForEvent(input.integrationEventId, stream.id)
      // Auto-subscribe the requester to the stream's lifecycle updates (like watching a GitHub PR).
      if (requestingUserId) await subscribeToWorkStream(stream.id, requestingUserId)
      const { workflowSourceWarnings, withWarnings } = await import('../services/workflows/decision-step-warnings')
      const body = {
        ...stream.toJson(),
        ...withWarnings([
          ...(input.workflow ? await workflowSourceWarnings(input.workflow) : []),
          ...localMergeWarnings(stream.completionMode, stream.metadata),
        ]),
        ...(identity.type === 'agent' ? { observing: await isObservingWorkStream(stream.id, identity.agentId) } : {}),
      }
      timing.add('respond', timing.now() - respondStarted)
      return c.json(body, 201)
    } catch (error) {
      if (error instanceof WorkStreamEventAlreadyHandledError || error instanceof WorkStreamCreateReplayError) {
        // A replayed event or idempotency key returns the stream it already created.
        const replayedKey = error instanceof WorkStreamCreateReplayError
        const existing = await WorkStream.mustFind(error.workStreamId)
        timed.workStreamId = existing.id
        if (input.observe && identity.type === 'agent') {
          try {
            await observeWorkStream(existing.id, identity.agentId)
          } catch (error) {
            if (error instanceof ObservationError) return c.json({ error: error.message }, error.status)
            throw error
          }
        }
        // A key replay answers like the original 201 did, including the workflow's warnings.
        const { workflowSourceWarnings, withWarnings } = await import('../services/workflows/decision-step-warnings')
        return c.json(
          {
            ...existing.toJson(),
            ...(replayedKey
              ? withWarnings([
                  ...(input.workflow ? await workflowSourceWarnings(input.workflow) : []),
                  ...localMergeWarnings(existing.completionMode, existing.metadata),
                ])
              : {}),
            ...(replayedKey ? { reusedFromIdempotencyKey: true } : { reusedFromEvent: true }),
            ...(identity.type === 'agent'
              ? { observing: await isObservingWorkStream(existing.id, identity.agentId) }
              : {}),
          },
          200
        )
      }
      if (error instanceof ObservationError) return c.json({ error: error.message }, error.status)
      if (
        error instanceof IdempotencyKeyConflictError ||
        error instanceof CreateInProgressError ||
        error instanceof CreateClaimLostError
      )
        return c.json({ error: error.message, code: error.code }, error.status)
      if (error instanceof AssetAttachmentError) return c.json({ error: error.message }, error.status)
      if (error instanceof SquadArchivedError) return c.json({ error: error.message }, 410)
      if (error instanceof TrackedResourceError) return c.json({ error: error.message }, error.status)
      if (error instanceof WorktreeCleanupConflictError)
        return c.json({ error: error.message, code: 'worktree_cleanup_conflict' }, 409)
      const message = publicErrorMessage(error)
      const { WorkflowError } = await import('../services/workflows/catalog')
      if (error instanceof WorkflowError) return c.json({ error: message }, error.status)
      if (error instanceof RepositorySetupError || message.includes('metadata.sources')) {
        return c.json({ error: message }, 400)
      }
      throw error
    }
  })
  .post(
    '/:id/worktree-cleanup/reconcile',
    requireEntityPermission('workstreams:update', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const id = await routeWorkStreamId(c)
      await reconcileWorktreeCleanupOperation(id)
      const inspection = await inspectWorktreeCleanup(id)
      return inspection ? c.json(inspection) : c.json({ error: 'Work stream not found' }, 404)
    }
  )
  .get(
    '/:id/worktree-cleanup',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const inspection = await inspectWorktreeCleanup(await routeWorkStreamId(c))
      return inspection ? c.json(inspection) : c.json({ error: 'Work stream not found' }, 404)
    }
  )
  .get(
    '/:id',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const id = await routeWorkStreamId(c)
      const includeMetrics = c.req.query('metrics') === 'true'

      const stream = await WorkStream.find(id)
      if (!stream) {
        return c.json({ error: 'Work stream not found' }, 404)
      }

      const runtime = (await WorkStream.computeRuntimes([stream])).get(stream.id)
      const priorityAnnotations = (await computePriorityAnnotations([stream])).get(stream.id) ?? {}
      const derived = (await computeDerivedStates([stream])).get(stream.id) ?? {}
      const inactiveReviewers = await loadOpenStreamInactiveReviewers([stream])
      const stepPresentation =
        (await loadWorkStreamStepPresentation([stream], c.get('identity') as Identity | undefined)).get(stream.id) ?? {}
      // Full audit trail (every wait, open + closed, newest first); reviewHistory
      // is the review-typed subset, so one query feeds both.
      const waitHistory = (await listWaitHistory(db, stream.id)).map((row) => toWaitJson(row))
      const reviewHistory = waitHistory.filter((w) => w.type === 'review')
      const reviewRounds = reviewHistory.filter((w) => w.closedAt !== null).length
      const requestingUserName = stream.requestingUserId
        ? await User.findById(stream.requestingUserId)
            .then((u) => u?.displayName || u?.email || null)
            .catch(() => null)
        : null
      const identity = c.get('identity') as Identity | undefined
      const dependabotRepair = await readDependabotRepairEvidence(db, stream.id)
      const json = {
        ...stream.toJson(),
        ...(dependabotRepair ? { dependabotRepair } : {}),
        ...(identity?.type === 'agent' ? { observing: await isObservingWorkStream(stream.id, identity.agentId) } : {}),
        runtime,
        requestingUserName,
        ...inactiveReviewerField(inactiveReviewers, stream.id),
        ...priorityAnnotations,
        ...derived,
        ...stepPresentation,
        reviewHistory,
        reviewRounds,
        waitHistory,
        assetAttachments: (await listStreamAssets(stream.id)).inputs,
      }

      if (includeMetrics) {
        const metrics = await stream.getMetrics({ runtime })
        return c.json({ ...json, metrics })
      }

      return c.json(json)
    }
  )
  // Stored chat images and files shared with the stream by ID (inputs and attempt results).
  .get(
    '/:id/asset-attachments',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => c.json(await listStreamAssets(await routeWorkStreamId(c)))
  )
  .post(
    '/:id/asset-attachments',
    zValidator(
      'json',
      z
        .object({ source: workStreamAssetSourceSchema, label: workStreamAssetLabelSchema.nullable().optional() })
        .strict()
    ),
    async (c) => {
      const identity = c.get('identity') as Identity | undefined
      if (!identity) return c.json({ error: 'Unauthorized' }, 401)
      c.set('authzChecked', true)
      const body = c.req.valid('json')
      try {
        const { attachment, created } = await attachStreamAsset({
          identity,
          streamId: await routeWorkStreamId(c),
          source: body.source,
          ...(body.label !== undefined ? { label: body.label } : {}),
        })
        return c.json(attachment, created ? 201 : 200)
      } catch (error) {
        return assetFailure(c, error)
      }
    }
  )
  .get(
    '/:id/asset-attachments/:attachmentId',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const attachmentId = c.req.param('attachmentId')
      if (!z.uuid().safeParse(attachmentId).success) return c.json({ error: 'Attachment not found' }, 404)
      let found: Awaited<ReturnType<typeof readStreamAsset>>
      try {
        found = await readStreamAsset(await routeWorkStreamId(c), attachmentId.toLowerCase())
      } catch (error) {
        if (error instanceof AssetUnavailableError) return c.json({ error: error.message }, 409)
        throw error
      }
      if (!found) return c.json({ error: 'Attachment not found' }, 404)
      return new Response(new Uint8Array(found.bytes), {
        headers: {
          'Content-Type': found.attachment.contentType,
          'Content-Disposition': downloadDisposition(found.attachment.filename),
          'X-Content-Type-Options': 'nosniff',
          // A share can be removed or access revoked: never serve it from a cache.
          'Cache-Control': 'private, no-store',
        },
      })
    }
  )
  // Set (a short label) or clear (null) a share's label; the filename is never changed.
  .patch(
    '/:id/asset-attachments/:attachmentId',
    zValidator('json', z.object({ label: workStreamAssetLabelSchema.nullable() }).strict()),
    async (c) => {
      const identity = c.get('identity') as Identity | undefined
      if (!identity) return c.json({ error: 'Unauthorized' }, 401)
      c.set('authzChecked', true)
      const attachmentId = c.req.param('attachmentId')
      if (!z.uuid().safeParse(attachmentId).success) return c.json({ error: 'Attachment not found' }, 404)
      try {
        return c.json(
          await updateStreamAssetLabel({
            identity,
            streamId: await routeWorkStreamId(c),
            shareId: attachmentId.toLowerCase(),
            label: c.req.valid('json').label,
          })
        )
      } catch (error) {
        return assetFailure(c, error)
      }
    }
  )
  .delete('/:id/asset-attachments/:attachmentId', async (c) => {
    const identity = c.get('identity') as Identity | undefined
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    c.set('authzChecked', true)
    const attachmentId = c.req.param('attachmentId')
    if (!z.uuid().safeParse(attachmentId).success) return c.json({ error: 'Attachment not found' }, 404)
    try {
      await removeStreamAsset({ identity, streamId: await routeWorkStreamId(c), shareId: attachmentId.toLowerCase() })
      return c.json({ success: true })
    } catch (error) {
      return assetFailure(c, error)
    }
  })
  // Agent-only, self-service observations. User subscriptions below remain unchanged.
  .get(
    '/:id/observation',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const identity = c.get('identity') as Identity | undefined
      if (identity?.type !== 'agent') return c.json({ error: 'Agent identity required' }, 403)
      const id = await routeWorkStreamId(c)
      return c.json({ observing: await isObservingWorkStream(id, identity.agentId), events: 'terminal' })
    }
  )
  .post(
    '/:id/observe',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const identity = c.get('identity') as Identity | undefined
      if (identity?.type !== 'agent') return c.json({ error: 'Agent identity required' }, 403)
      const body = await parseOptionalJsonObjectBody(c, {} as Record<string, unknown>)
      const parsed = z.strictObject({ events: z.literal('terminal').optional() }).safeParse(body)
      if (!parsed.success)
        return c.json({ error: 'Only terminal events are supported; recipient is the calling agent' }, 400)
      try {
        await observeWorkStream(await routeWorkStreamId(c), identity.agentId)
        return c.json({ observing: true, events: 'terminal' })
      } catch (error) {
        if (error instanceof ObservationError) return c.json({ error: error.message }, error.status)
        throw error
      }
    }
  )
  .delete(
    '/:id/observe',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const identity = c.get('identity') as Identity | undefined
      if (identity?.type !== 'agent') return c.json({ error: 'Agent identity required' }, 403)
      await unobserveWorkStream(await routeWorkStreamId(c), identity.agentId)
      return c.json({ observing: false, events: 'terminal' })
    }
  )
  // --- Work-stream attention (levels for this stream; a row here overrides the squad's) ---
  .get(
    '/:id/subscription',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const id = await routeWorkStreamId(c)
      const stream = await WorkStream.find(id)
      if (!stream) return c.json({ error: 'Work stream not found' }, 404)
      const identity = await resolveActingUser(c.get('identity'))
      const resolved = await resolveStreamSubscription(id, stream.squadId, identity)
      return c.json({ ...resolved, count: await countWorkStreamSubscribers(id) })
    }
  )
  .post(
    '/:id/subscribe',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const id = await routeWorkStreamId(c)
      const identity = await resolveActingUser(c.get('identity'))
      if (identity?.type !== 'user') return userSessionRequired(c, c.get('identity'), 'follow work streams')
      const stream = await WorkStream.find(id)
      if (!stream) return c.json({ error: 'Work stream not found' }, 404)
      const body = await parseOptionalJsonObjectBody(c, {} as Record<string, unknown>)
      const requested = body.attention === undefined ? undefined : attentionSchema.safeParse(body.attention)
      if (requested && !requested.success) return c.json({ error: 'Invalid attention levels' }, 400)
      await subscribeToWorkStream(id, identity.userId, requested?.data)
      const resolved = await resolveStreamSubscription(id, stream.squadId, identity)
      return c.json({ ...resolved, count: await countWorkStreamSubscribers(id) })
    }
  )
  .delete(
    '/:id/subscribe',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const id = await routeWorkStreamId(c)
      const identity = await resolveActingUser(c.get('identity'))
      if (identity?.type !== 'user') return userSessionRequired(c, c.get('identity'), 'follow work streams')
      const stream = await WorkStream.find(id)
      if (!stream) return c.json({ error: 'Work stream not found' }, 404)
      await unsubscribeFromWorkStream(id, identity.userId)
      const resolved = await resolveStreamSubscription(id, stream.squadId, identity)
      return c.json({ ...resolved, count: await countWorkStreamSubscribers(id) })
    }
  )
  .post(
    '/:id/dependabot-blockers',
    requireEntityPermission('workstreams:respond', async (c) => routeWorkStreamSquadId(c)),
    bodyLimit({ maxSize: 4096 }),
    zValidator('json', dependabotBlockerRequestSchema),
    async (c) => {
      extendIdleTimeout(c, 0)
      const { report, dryRun } = c.req.valid('json')
      try {
        return c.json(
          await reportDependabotBlocker(await routeWorkStreamId(c), c.get('identity')!, report, {
            dryRun,
            signal: c.req.raw.signal,
          })
        )
      } catch (error) {
        if (error instanceof WorkflowError) return c.json({ error: error.message }, error.status)
        throw error
      }
    }
  )
  // --- Tracked links (issues and pull requests this stream follows alongside its delivery) ---
  .get(
    '/:id/tracked',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      try {
        return c.json(await listTrackedResources(await routeWorkStreamId(c)))
      } catch (error) {
        return trackedResourceFailure(c, error)
      }
    }
  )
  .post(
    '/:id/tracked',
    requireWorkStreamUpdatePermission,
    zValidator('json', trackedResourceAddRequestSchema),
    async (c) => {
      const stream = await WorkStream.find(await routeWorkStreamId(c))
      if (!stream) return c.json({ error: 'Work stream not found' }, 404)
      try {
        const { linearSession, ...request } = c.req.valid('json') as TrackedResourceAddRequest
        const resource = await resolveTrackedResourceRequest(stream.squadId, request)
        if (linearSession && (resource.integration !== 'linear' || resource.kind !== 'issue'))
          return c.json({ error: '--linear-session needs a Linear issue' }, 400)
        const { added, changed, view } = await addTrackedResources(stream.id, [resource])
        // Tracking a Linear agent session's event binds that session to this stream, if it is still free.
        if ('event' in request) await bindLinearSessionForEvent(request.event, stream.id)
        if (linearSession) {
          const { openLinearSessionForStream } = await import('../services/integrations/linear/proactive-session')
          const session = await openLinearSessionForStream(stream.id, resource)
          return c.json({ added, changed, ...view, linearSession: { id: session.sessionId, url: session.url ?? null } })
        }
        return c.json({ added, changed, ...view })
      } catch (error) {
        return trackedResourceFailure(c, error)
      }
    }
  )
  .delete(
    '/:id/tracked',
    requireWorkStreamUpdatePermission,
    zValidator('json', trackedResourceRequestSchema),
    async (c) => {
      const stream = await WorkStream.find(await routeWorkStreamId(c))
      if (!stream) return c.json({ error: 'Work stream not found' }, 404)
      const request = c.req.valid('json')
      // Untracking is identity-only: a squad can always unlink, even after losing the connection.
      if ('event' in request) return c.json({ error: 'Untrack a link by url, reference or resource' }, 400)
      const target = trackedResourceRequestIdentity(request)
      if (!target) return c.json({ error: 'Link is not a supported issue or pull request URL or reference' }, 400)
      try {
        const { removed, view } = await removeTrackedResource(stream.id, target)
        return c.json({ removed, ...view })
      } catch (error) {
        return trackedResourceFailure(c, error)
      }
    }
  )
  .patch('/:id', requireWorkStreamUpdatePermission, zValidator('json', updateWorkStreamSchema), async (c) => {
    const id = await routeWorkStreamId(c)
    const input = c.req.valid('json')

    const existing = await WorkStream.find(id)
    if (!existing) {
      return c.json({ error: 'Work stream not found' }, 404)
    }

    // Resolve agent ID prefix for assignee
    if (input.assigneeAgentId) {
      const agent = await Agent.find(input.assigneeAgentId)
      if (!agent) {
        return c.json({ error: `Agent not found: ${input.assigneeAgentId}` }, 404)
      }
      input.assigneeAgentId = agent.id

      // Validate assignee is in agent list (if set)
      // Use input.agentIds if provided, otherwise fall back to existing
      // Supports both full UUIDs and UUID prefixes in the agent list
      const agentIdsList = input.agentIds !== undefined ? input.agentIds : existing.agentIds
      if (agentIdsList && agentIdsList.length > 0) {
        const isAllowed = agentIdsList.some((allowedId) => agent.id === allowedId || agent.id.startsWith(allowedId))
        if (!isAllowed) {
          return c.json(
            {
              error: `Agent ${agent.id} is not in the agents list for this work stream. Agents: ${agentIdsList.join(', ')}`,
            },
            400
          )
        }
      }
    }

    if (input.ownerAgentId) {
      const owner = await Agent.find(input.ownerAgentId)
      if (!owner) {
        return c.json({ error: `Owner agent not found: ${input.ownerAgentId}` }, 404)
      }
      input.ownerAgentId = owner.id
    }

    try {
      const localMergeBefore = localMergeWarnings(existing.completionMode, existing.metadata)
      const metadataBefore = existing.metadata
      await existing.update(input, { actorAgentId: actorAgentIdFrom(c.get('identity') as Identity | undefined) })
      // Repository setup can switch a merge-mode stream to a local merge; say so, as create does.
      const localMergeAfter = input.repository ? localMergeWarnings(existing.completionMode, existing.metadata) : []
      const warnings =
        localMergeAfter.length && localMergeAfter.join() !== localMergeBefore.join() ? localMergeAfter : []
      // Binding a delivery pull request from another branch is allowed, but finish then has to prove it by commit.
      if (input.metadata !== undefined) {
        const { changeRequestBranchWarning } = await import('../services/work-streams/change-request-binding')
        const branchWarning = await changeRequestBranchWarning(metadataBefore, existing.metadata, existing.squadId)
        if (branchWarning) warnings.push(branchWarning)
      }
      return c.json({
        ...existing.toJson(),
        ...(warnings.length ? { warnings } : {}),
      })
    } catch (error) {
      if (error instanceof WorktreeCleanupConflictError)
        return c.json({ error: error.message, code: 'worktree_cleanup_conflict' }, 409)
      // done with open waits (spec §5) and terminal-status backdoor writes
      // (spec §6) are state conflicts, not bad requests.
      if (error instanceof WorkStreamOpenWaitsError) {
        return c.json({ error: error.message, code: 'open_waits', openWaits: error.openWaits }, 409)
      }
      if (error instanceof WorkStreamTerminalTransitionError) {
        return c.json({ error: error.message, code: 'terminal_status' }, 409)
      }
      if (error instanceof WorkStreamStackedDeliveryHoldError)
        return c.json({ error: error.message, code: 'stacked_delivery_hold' }, 409)
      if (error instanceof InvalidDependencyConditionError) return c.json({ error: error.message }, 400)
      if (error instanceof TrackedResourceError) return c.json({ error: error.message }, error.status)
      return c.json({ error: publicErrorMessage(error) }, 400)
    }
  })
  // --- Wait verbs ---
  // Typed wait resolution (replaces the legacy free-text POST /:id/respond).
  .post(
    '/:id/waits/:waitId/resolve',
    requireWorkStreamRespondPermission,
    zValidator('json', resolveWorkStreamWaitSchema),
    async (c) => {
      const existing = await WorkStream.find(await routeWorkStreamId(c))
      if (!existing) return c.json({ error: 'Work stream not found' }, 404)
      const input = c.req.valid('json')
      try {
        const wait = await existing.resolveWait(c.req.param('waitId'), {
          ...input,
          actorAgentId: actorAgentIdFrom(c.get('identity') as Identity | undefined),
        })
        return c.json({ ...existing.toJson(), wait: toWaitJson(wait) })
      } catch (error) {
        if (error instanceof WorkStreamWaitResolveError) {
          const status =
            error.code === 'wait_not_found'
              ? 404
              : error.code === 'wait_already_closed' || error.code === 'work_stream_terminal'
                ? 409
                : 400
          return c.json({ error: error.message, code: error.code }, status)
        }
        return (await flowRefusal(c, error)) ?? c.json({ error: publicErrorMessage(error) }, 400)
      }
    }
  )
  .post(
    '/:id/waits/:waitId/input',
    requireWorkStreamRespondPermission,
    zValidator('json', manualWaitDecisionSchema),
    async (c) => {
      const existing = await WorkStream.find(await routeWorkStreamId(c))
      if (!existing) return c.json({ error: 'Work stream not found' }, 404)
      const identity = c.get('identity') as Identity | undefined
      try {
        const { resolveStructuredInput } = await import('../services/recovery/structured-input')
        const wait = await resolveStructuredInput(existing.id, c.req.param('waitId'), c.req.valid('json'), {
          agentId: actorAgentIdFrom(identity),
          userId: identity?.type === 'user' ? identity.userId : null,
        })
        await existing.reload()
        return c.json({ ...existing.toJson(), wait: toWaitJson(wait) })
      } catch (error) {
        return c.json({ error: publicErrorMessage(error) }, 400)
      }
    }
  )
  // Opens the (unique) review wait; idempotent while one is open.
  .post(
    '/:id/request-review',
    requireWorkStreamUpdatePermission,
    zValidator('json', requestReviewWorkStreamSchema),
    async (c) => {
      const existing = await WorkStream.find(await routeWorkStreamId(c))
      if (!existing) return c.json({ error: 'Work stream not found' }, 404)
      const input = c.req.valid('json')
      try {
        const attribution = await waitAttribution(c.get('identity') as Identity | undefined, existing.squadId)
        const { wait, alreadyOpen } = await existing.handoffForReview({
          message: input.message,
          ...(input.completesOnApproval !== undefined ? { completesOnApproval: input.completesOnApproval } : {}),
          ...attribution,
        })
        // The review's Changes snapshot is computed by Core, in the background.
        ensureReviewChangesInBackground(existing.id)
        return c.json({ ...existing.toJson(), wait: toWaitJson(wait), alreadyOpen })
      } catch (error) {
        return (await flowRefusal(c, error)) ?? c.json({ error: publicErrorMessage(error) }, 400)
      }
    }
  )
  // The Changes snapshot of a review, computed by Core; there is no way to supply one. Reading it needs
  // the same permission as reading the review. Never waits for the squad runtime: an open review's
  // head is checked in the background, at most once per interval.
  .get('/:id/reviews/:waitId/changes', async (c) => {
    const identity: Identity = c.get('identity')
    const stream = await WorkStream.find(await routeWorkStreamId(c))
    if (!stream) return c.json({ error: 'Work stream not found' }, 404)
    c.set('authzChecked', true)
    if (!(await hasPermission(identity, 'workstreams:read', stream.squadId))) return c.json({ error: 'Forbidden' }, 403)
    const changes = await readReviewChanges(stream.id, c.req.param('waitId'))
    if (changes?.open)
      ensureReviewChangesInBackground(stream.id, {
        waitId: changes.waitId,
        minCheckIntervalMs: REVIEW_CHANGES_CHECK_INTERVAL_MS,
      })
    return c.json(changes)
  })
  // "Try again": recompute an open review's changes now, at most once per interval per review.
  .post('/:id/reviews/:waitId/changes/refresh', async (c) => {
    const identity: Identity = c.get('identity')
    const stream = await WorkStream.find(await routeWorkStreamId(c))
    if (!stream) return c.json({ error: 'Work stream not found' }, 404)
    c.set('authzChecked', true)
    if (!(await hasPermission(identity, 'workstreams:read', stream.squadId))) return c.json({ error: 'Forbidden' }, 403)
    const before = await readReviewChanges(stream.id, c.req.param('waitId'))
    if (!before) return c.json(null)
    if (before.open) {
      const checked = await reviewChangesCheckedAt(before.waitId)
      if (!checked || Date.now() - checked.getTime() >= REVIEW_CHANGES_REFRESH_INTERVAL_MS)
        await ensureReviewChanges(stream.id, { waitId: before.waitId, force: true })
    }
    return c.json(await readReviewChanges(stream.id, before.waitId))
  })
  .post('/:id/approve', requireWorkStreamRespondPermission, async (c) => {
    const existing = await WorkStream.find(await routeWorkStreamId(c))
    if (!existing) return c.json({ error: 'Work stream not found' }, 404)
    // Tolerant body parse (like park): an empty body stays valid for existing
    // callers; a note, when present, is validated and passed through (§4b).
    let body: unknown
    try {
      const text = await c.req.text()
      body = text ? JSON.parse(text) : {}
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }
    const parsed = approveWorkStreamSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400)
    }
    try {
      await existing.approveReview({
        ...(parsed.data.note ? { note: parsed.data.note } : {}),
        actorAgentId: actorAgentIdFrom(c.get('identity') as Identity | undefined),
      })
      return c.json(existing.toJson())
    } catch (error) {
      const refused = await flowRefusal(c, error)
      if (refused) return refused
      const message = publicErrorMessage(error)
      return c.json({ error: message }, message.includes('no open review wait') ? 409 : 400)
    }
  })
  .post(
    '/:id/send-back',
    requireWorkStreamRespondPermission,
    zValidator('json', sendBackWorkStreamSchema),
    async (c) => {
      const existing = await WorkStream.find(await routeWorkStreamId(c))
      if (!existing) return c.json({ error: 'Work stream not found' }, 404)
      const input = c.req.valid('json')
      try {
        await existing.sendBackReview(input.note, {
          actorAgentId: actorAgentIdFrom(c.get('identity') as Identity | undefined),
        })
        return c.json(existing.toJson())
      } catch (error) {
        const refused = await flowRefusal(c, error)
        if (refused) return refused
        const message = publicErrorMessage(error)
        return c.json({ error: message }, message.includes('no open review wait') ? 409 : 400)
      }
    }
  )
  // Correct who must act on one open manual wait. Restricted to holders of
  // workstreams:update on the squad; an agent must also be the stream's owner
  // or the squad manager (a worker cannot relabel its own blocker).
  .post(
    '/:id/waits/:waitId/actor',
    requireEntityPermission('workstreams:update', async (c) => routeWorkStreamSquadId(c)),
    zValidator('json', setWorkStreamWaitActorSchema),
    async (c) => {
      const existing = await WorkStream.find(await routeWorkStreamId(c))
      if (!existing) return c.json({ error: 'Work stream not found' }, 404)
      const identity = c.get('identity') as Identity | undefined
      if (identity?.type === 'agent' && existing.ownerAgentId !== identity.agentId) {
        const squad = await Squad.find(existing.squadId)
        if (squad?.managerAgentId !== identity.agentId) {
          return c.json({ error: "Only the work stream's owner or the squad manager can change a wait's actor" }, 403)
        }
      }
      const input = c.req.valid('json')
      try {
        const { wait, changed } = await existing.setWaitActor(c.req.param('waitId'), {
          actor: input.actor,
          note: input.note,
          changedByAgentId: identity?.type === 'agent' ? identity.agentId : null,
          changedByUserId: identity?.type === 'user' ? identity.userId : null,
        })
        return c.json({ ...existing.toJson(), wait: toWaitJson(wait), changed })
      } catch (error) {
        if (error instanceof WorkStreamWaitResolveError) {
          const status =
            error.code === 'wait_not_found'
              ? 404
              : error.code === 'wait_already_closed' || error.code === 'work_stream_terminal'
                ? 409
                : 400
          return c.json({ error: error.message, code: error.code }, status)
        }
        return c.json({ error: publicErrorMessage(error) }, 400)
      }
    }
  )
  // Opens a manual wait: the stream cannot proceed until `actor` acts
  // (human by default; owner when the stream's owning agent clears it).
  .post(
    '/:id/request-input',
    requireWorkStreamUpdatePermission,
    zValidator('json', requestInputWorkStreamSchema),
    async (c) => {
      const existing = await WorkStream.find(await routeWorkStreamId(c))
      if (!existing) return c.json({ error: 'Work stream not found' }, 404)
      const input = c.req.valid('json')
      try {
        const attribution = await waitAttribution(c.get('identity') as Identity | undefined, existing.squadId)
        const { requestStructuredInput } = await import('../services/recovery/structured-input')
        const wait =
          'kind' in input
            ? await requestStructuredInput(existing.id, input, attribution)
            : await existing.block({ ...input, ...attribution })
        await existing.reload()
        return c.json({ ...existing.toJson(), wait: toWaitJson(wait) })
      } catch (error) {
        return c.json({ error: publicErrorMessage(error) }, 400)
      }
    }
  )
  .post('/:id/unblock', requireWorkStreamUpdatePermission, zValidator('json', unblockWorkStreamSchema), async (c) => {
    const existing = await WorkStream.find(await routeWorkStreamId(c))
    if (!existing) return c.json({ error: 'Work stream not found' }, 404)
    const input = c.req.valid('json')
    try {
      const closed = await existing.unblock({
        note: input.note,
        actorAgentId: actorAgentIdFrom(c.get('identity') as Identity | undefined),
      })
      if (closed.length === 0) {
        return c.json({ error: 'Work stream has no open manual wait to clear' }, 409)
      }
      return c.json({ ...existing.toJson(), closedWaits: closed.map((row) => toWaitJson(row)) })
    } catch (error) {
      return c.json({ error: publicErrorMessage(error) }, 400)
    }
  })
  .post(
    '/:id/pause',
    requireEntityPermission('workstreams:update', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      try {
        const text = await c.req.text()
        const stream = await pauseWorkStream(await routeWorkStreamId(c), text ? JSON.parse(text) : {})
        return c.json(stream.toJson())
      } catch (error) {
        return c.json({ error: publicErrorMessage(error) }, 400)
      }
    }
  )
  .post(
    '/:id/resume',
    requireEntityPermission('workstreams:update', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      try {
        return c.json((await resumeWorkStream(await routeWorkStreamId(c))).toJson())
      } catch (error) {
        return c.json({ error: publicErrorMessage(error) }, 400)
      }
    }
  )
  .post(
    '/:id/park',
    requireEntityPermission('workstreams:update', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const existing = await WorkStream.find(await routeWorkStreamId(c))
      if (!existing) {
        return c.json({ error: 'Work stream not found' }, 404)
      }
      let body: unknown
      try {
        const text = await c.req.text()
        body = text ? JSON.parse(text) : {}
      } catch {
        return c.json({ error: 'Invalid JSON body' }, 400)
      }
      const parsed = parkWorkStreamSchema.safeParse(body)
      if (!parsed.success) {
        return c.json({ error: parsed.error.message }, 400)
      }
      try {
        const { stream, reAdmitted } = await parkWorkStream(existing.id, parsed.data)
        const annotations = (await computePriorityAnnotations([stream])).get(stream.id) ?? {}
        return c.json({ ...stream.toJson(), ...annotations, reAdmitted })
      } catch (error) {
        if (error instanceof WorkStreamBusyError) {
          return c.json(
            {
              code: 'WORK_STREAM_BUSY',
              error: error.message,
              workStreamId: error.workStreamId,
              agentId: error.agentId,
              executionId: error.executionId,
              executionStatus: error.executionStatus,
            },
            409
          )
        }
        const status = error instanceof WorkStreamNotParkableError ? 409 : 400
        return c.json({ error: publicErrorMessage(error) }, status)
      }
    }
  )
  // Reopen a terminal stream back into admission (spec §6). Same permission
  // class as cancel/park: workstreams:update on the squad.
  .post(
    '/:id/reopen',
    requireEntityPermission('workstreams:update', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const existing = await WorkStream.find(await routeWorkStreamId(c))
      if (!existing) {
        return c.json({ error: 'Work stream not found' }, 404)
      }
      try {
        await existing.reopen({ actorAgentId: actorAgentIdFrom(c.get('identity') as Identity | undefined) })
        return c.json(existing.toJson())
      } catch (error) {
        if (error instanceof WorktreeCleanupConflictError)
          return c.json({ error: error.message, code: 'worktree_cleanup_conflict' }, 409)
        if (error instanceof WorkStreamNotReopenableError) {
          return c.json({ error: error.message, code: 'not_reopenable' }, 409)
        }
        return c.json({ error: publicErrorMessage(error) }, 400)
      }
    }
  )
  .post(
    '/:id/cancel',
    requireEntityPermission('workstreams:update', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const existing = await WorkStream.find(await routeWorkStreamId(c))
      if (!existing) {
        return c.json({ error: 'Work stream not found' }, 404)
      }

      try {
        const { stopResults } = await existing.cancelWithSideEffects({
          actorAgentId: actorAgentIdFrom(c.get('identity') as Identity | undefined),
        })
        return c.json({ ...existing.toJson(), cancellation: { stopResults } })
      } catch (error) {
        return c.json({ error: publicErrorMessage(error) }, 400)
      }
    }
  )
  .delete(
    '/:id',
    requireEntityPermission('workstreams:delete', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const id = await routeWorkStreamId(c)

      const existing = await WorkStream.find(id)
      if (!existing) {
        return c.json({ error: 'Work stream not found' }, 404)
      }

      try {
        await existing.delete()
        return c.body(null, 204)
      } catch (error) {
        if (error instanceof WorktreeCleanupConflictError)
          return c.json({ error: error.message, code: 'worktree_cleanup_conflict' }, 409)
        throw error
      }
    }
  )
  .get(
    '/:id/ready',
    requireEntityPermission('workstreams:read', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const id = await routeWorkStreamId(c)

      const existing = await WorkStream.find(id)
      if (!existing) {
        return c.json({ error: 'Work stream not found' }, 404)
      }

      const ready = await existing.areDependenciesMet()
      return c.json({ ready })
    }
  )
  .post(
    '/:id/agents/:agentId',
    requireEntityPermission('workstreams:manage-agents', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const ws = await WorkStream.mustFind(await routeWorkStreamId(c))
      const agentId = c.req.param('agentId')

      if (ws.status === 'canceled') {
        return c.json({ error: 'Work stream has been canceled' }, 400)
      }

      try {
        await ws.addAgent(agentId)
        return c.json(ws.toJson())
      } catch (error) {
        return (await flowRefusal(c, error)) ?? c.json({ error: 'Failed to add agent' }, 400)
      }
    }
  )
  .delete(
    '/:id/agents/:agentId',
    requireEntityPermission('workstreams:manage-agents', async (c) => routeWorkStreamSquadId(c)),
    async (c) => {
      const ws = await WorkStream.mustFind(await routeWorkStreamId(c))
      const agentId = c.req.param('agentId')

      try {
        await ws.removeAgent(agentId)
        return c.json(ws.toJson())
      } catch (error) {
        return (await flowRefusal(c, error)) ?? c.json({ error: 'Failed to remove agent' }, 400)
      }
    }
  )
