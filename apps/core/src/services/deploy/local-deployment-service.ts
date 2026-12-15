import { timingSafeEqual } from 'crypto'
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm'
import type {
  CreateLocalDeploymentInput,
  LocalDeployment,
  LocalDeploymentLastStop,
  LocalDeploymentMemoryGroup,
  LocalDeploymentStatus,
  LocalDeploymentStopReason,
} from '@ficus/shared'
import {
  lastStopColumns,
  memoryGroupColumns,
  requestedStop,
  cleanupUnverifiedStop,
  LocalDeploymentCleanupUnverifiedError,
  type SandboxStopRequest,
} from './local-deployment-stop-reason'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { db, localDeploymentAliasReleases, localDeployments } from '../../db'
import { getPostgresError } from '../../db/errors'
import { AmbiguousPrefixError, uuidPrefixCondition } from '../../db/prefix-match'
import { Squad } from '../../entities/Squad'
import { normalizeLocalDeploymentInput } from './local-deployment-validation'
import { resolveLocalDeploymentPort } from './local-deployment-ports'
import { resolveLocalDeploymentPortScope } from './local-deployment-port-scope'
import { createLogger } from '../../lib/infra/logger'
import {
  LOCAL_DEPLOYMENT_ALIAS_COOLDOWN_MS,
  LocalDeploymentAliasError,
  isWellFormedLocalDeploymentAlias,
  normalizeLocalDeploymentAlias,
} from './local-deployment-alias'
import { resolvePublicAppUrl } from '../../lib/public-app-url'

type LocalDeploymentRow = typeof localDeployments.$inferSelect
type DatabaseTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

const ALIAS_UNIQUE_INDEX = 'local_deployments_alias_uniq'

const ACTIVE_LOCAL_APP_STATUSES: LocalDeploymentRow['status'][] = ['starting', 'running', 'restarting']
const log = createLogger('local-deployment')
const warnedHostedConfigErrors = new Set<string>()

class HostedAppsConfigError extends Error {}

function generateLocalDeploymentBrowserToken(): string {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  return Buffer.from(bytes).toString('base64url')
}

function buildLocalDeploymentProxyPath(id: string): string {
  return `/api/app/${id}/`
}

const DNS_NAME_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const TENANT_LABEL_MIN_LENGTH = 3
const TENANT_APP_LABEL_MAX_LENGTH = 49

/** Returns the validated app-host apex, or null when hosted app URLs are disabled. */
export function getHostedAppsDomain(): string | null {
  const rawAppsDomain = process.env.FICUS_APPS_DOMAIN
  if (rawAppsDomain === undefined || rawAppsDomain === '') return null
  const appsDomain = rawAppsDomain.trim()
  if (!appsDomain || appsDomain !== rawAppsDomain || !DNS_NAME_PATTERN.test(appsDomain)) {
    throw new HostedAppsConfigError('FICUS_APPS_DOMAIN must be a lowercase DNS name without a scheme, port, or path')
  }
  return appsDomain
}

function getHostedTenantLabel(): string {
  const appUrl = resolvePublicAppUrl()
  if (!appUrl) throw new HostedAppsConfigError('APP_URL is required when FICUS_APPS_DOMAIN is configured')

  let hostname: string
  try {
    const parsed = new URL(appUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol')
    hostname = parsed.hostname
  } catch {
    throw new HostedAppsConfigError('APP_URL must be a valid HTTP(S) URL when FICUS_APPS_DOMAIN is configured')
  }

  const labels = hostname.split('.')
  const tenantLabel = labels[0]
  if (labels.length < 2 || !tenantLabel || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(tenantLabel)) {
    throw new HostedAppsConfigError('APP_URL must contain a valid tenant label')
  }
  if (tenantLabel.length < TENANT_LABEL_MIN_LENGTH) {
    throw new HostedAppsConfigError(`APP_URL tenant label must be at least ${TENANT_LABEL_MIN_LENGTH} characters`)
  }
  if (tenantLabel.length > TENANT_APP_LABEL_MAX_LENGTH) {
    throw new HostedAppsConfigError(`APP_URL tenant label must be at most ${TENANT_APP_LABEL_MAX_LENGTH} characters`)
  }
  return tenantLabel
}

function validateHostedAppsConfig(): void {
  if (getHostedAppsDomain()) getHostedTenantLabel()
}

/**
 * The app's own public host on a hosted instance, `<tenant>--<first 12 hex of
 * the id>.<apps domain>` (lowercase, no port), or null when hosted app URLs are
 * off or misconfigured (the app is then reachable only on the path mount).
 */
export function getLocalDeploymentPublicHost(localDeploymentId: string): string | null {
  return hostedAppHost(localDeploymentId.replaceAll('-', '').slice(0, 12).toLowerCase())
}

/**
 * The app's alias host, `<tenant>--<alias>.<apps domain>`, or null when it has
 * no alias or hosted app URLs are off or misconfigured. The hosted Platform
 * bridge routes it to Core as `/api/app/~<alias>/` (docs/wiki/integration-contracts.md).
 */
export function getLocalDeploymentAliasHost(alias: string | null | undefined): string | null {
  if (!alias || !isWellFormedLocalDeploymentAlias(alias)) return null
  return hostedAppHost(alias)
}

/** The host the app is linked by: its alias host when it has one, else its id host. */
export function getLocalDeploymentPreferredHost(row: { id: string; alias?: string | null }): string | null {
  return getLocalDeploymentAliasHost(row.alias) ?? getLocalDeploymentPublicHost(row.id)
}

function hostedAppHost(appLabel: string): string | null {
  try {
    const appsDomain = getHostedAppsDomain()
    if (!appsDomain) return null
    return `${getHostedTenantLabel()}--${appLabel}.${appsDomain}`
  } catch (error) {
    if (!(error instanceof HostedAppsConfigError)) throw error
    if (!warnedHostedConfigErrors.has(error.message)) {
      warnedHostedConfigErrors.add(error.message)
      log.warn('Hosted app URL config is invalid; using path fallback for existing deployments', error.message)
    }
    return null
  }
}

function buildBrowserLocalDeploymentUrl(row: Pick<LocalDeploymentRow, 'id' | 'alias' | 'browserAccessToken'>): string {
  const publicHost = getLocalDeploymentPreferredHost(row)
  const base = publicHost ? `https://${publicHost}/` : buildLocalDeploymentProxyPath(row.id)
  if (!row.browserAccessToken) return base
  return `${base}?_ficus_token=${encodeURIComponent(row.browserAccessToken)}`
}

export function toLocalDeployment(row: LocalDeploymentRow): LocalDeployment {
  return {
    id: row.id,
    squadId: row.squadId,
    sandboxId: row.sandboxId,
    name: row.name,
    alias: row.alias ?? null,
    port: row.port,
    targetHost: row.targetHost,
    urlPathOrHost: buildBrowserLocalDeploymentUrl(row),
    visibility: row.visibility,
    mode: row.mode,
    status: row.status,
    keepSandboxAlive: row.keepSandboxAlive,
    command: row.command,
    cwd: row.cwd,
    logPath: row.logPath,
    envSecretRefs: row.envSecretRefs,
    processId: row.processId,
    managedRunId: row.managedRunId,
    managedRunRuntime: row.managedRunRuntime,
    restartPolicy: row.restartPolicy,
    restartCount: row.restartCount,
    lastStop: toLastStop(row),
    memoryGroup: toMemoryGroup(row),
    createdByAgentId: row.createdByAgentId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    archivedAt: row.archivedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
  }
}

const STOP_REASONS = new Set<string>([
  'oom_kernel',
  'oom_systemd',
  'exited',
  'signal',
  'manual_stop',
  'restart',
  'health_check_restart',
  'archived',
  'migration',
  'sandbox_stop',
  'sandbox_restart',
  'session_lost',
  'cleanup_unverified',
  'cleanup_released',
  'restart_deferred',
] satisfies LocalDeploymentStopReason[])

function toLastStop(row: LocalDeploymentRow): LocalDeploymentLastStop | null {
  if (!row.lastStopReason || !STOP_REASONS.has(row.lastStopReason) || !row.lastStoppedAt) return null
  return {
    reason: row.lastStopReason as LocalDeploymentStopReason,
    detail: row.lastStopDetail ?? '',
    exitCode: row.lastExitCode,
    at: row.lastStoppedAt.toISOString(),
  }
}

function toMemoryGroup(row: LocalDeploymentRow): LocalDeploymentMemoryGroup | null {
  const state = row.memoryGroup === 'isolated' ? 'isolated' : row.memoryGroup === 'unavailable' ? 'unavailable' : null
  return state ? { state, detail: row.memoryGroupDetail } : null
}

export async function createLocalDeployment(squad: Squad, input: CreateLocalDeploymentInput): Promise<LocalDeployment> {
  // Validate deployment-wide URL config before reserving a port or inserting a
  // live row. A bad operator value must not leave an unreachable orphan behind.
  validateHostedAppsConfig()
  const normalized = normalizeLocalDeploymentInput(input, { squadId: squad.id })
  // Before the port, like the config: a refused alias must leave nothing behind.
  const alias =
    input.alias === undefined || input.alias === null ? null : normalizeRequestedLocalDeploymentAlias(input.alias)
  // Absent port => Ficus assigns one (the default, and the only way to guarantee
  // it is free); explicit port => rejected if another live deployment in the
  // same network scope holds it.
  const sandboxId = Squad.getSandboxId(squad.id)
  const portScope = await resolveLocalDeploymentPortScope(sandboxId)
  const port = await resolveLocalDeploymentPort(portScope, normalized.port)
  const localDeploymentId = crypto.randomUUID()
  const browserAccessToken = generateLocalDeploymentBrowserToken()
  const row = await withAliasConflicts(() =>
    db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(localDeployments)
        .values({
          id: localDeploymentId,
          squadId: squad.id,
          sandboxId,
          portScope,
          name: normalized.name,
          alias,
          port,
          targetHost: '127.0.0.1',
          browserAccessToken,
          visibility: normalized.visibility,
          mode: normalized.mode,
          status: 'starting',
          managedRunId: normalized.mode === 'managed' ? 'idle' : null,
          keepSandboxAlive: true,
          command: normalized.command ?? null,
          cwd: normalized.cwd ?? null,
          logPath: normalized.logPath ?? null,
          envSecretRefs: normalized.envSecretRefs ?? null,
          restartPolicy: normalized.restartPolicy,
        })
        .returning()
      if (alias) await claimReleasedAlias(tx, alias, localDeploymentId)
      return inserted
    })
  )

  return toLocalDeployment(row)
}

/** A requested alias in stored form, or the reason it cannot be used on this instance. */
export function normalizeRequestedLocalDeploymentAlias(raw: unknown): string {
  let tenantLabel: string | null = null
  try {
    if (getHostedAppsDomain()) tenantLabel = getHostedTenantLabel()
  } catch (error) {
    if (!(error instanceof HostedAppsConfigError)) throw error
  }
  if (!tenantLabel) {
    throw new LocalDeploymentAliasError(
      'App aliases need per-app hosts, which this instance does not have (FICUS_APPS_DOMAIN is not set, or it or APP_URL is invalid); the app is served at its /api/app/<id>/ path',
      'unavailable'
    )
  }
  return normalizeLocalDeploymentAlias(raw, tenantLabel)
}

/** Turn the alias unique index firing into the caller-facing conflict. */
async function withAliasConflicts<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const postgres = getPostgresError(error)
    if (postgres?.code === '23505' && postgres.constraint === ALIAS_UNIQUE_INDEX) {
      throw new LocalDeploymentAliasError('That alias is already used by another app', 'conflict')
    }
    throw error
  }
}

/**
 * Within the transaction that just wrote `alias` to this app: refuse it while
 * another app freed it less than the cooldown ago, else forget the release.
 *
 * Called AFTER the write, not before. A concurrent release of the same alias
 * holds its row's index entry until it commits, so the write waits for it;
 * this read then runs in a fresh READ COMMITTED snapshot and sees the release.
 * Read first, and a claim racing a release would miss it.
 */
async function claimReleasedAlias(tx: DatabaseTransaction, alias: string, localDeploymentId: string): Promise<void> {
  const cutoff = new Date(Date.now() - LOCAL_DEPLOYMENT_ALIAS_COOLDOWN_MS)
  const [release] = await tx
    .select()
    .from(localDeploymentAliasReleases)
    .where(and(eq(localDeploymentAliasReleases.alias, alias), gt(localDeploymentAliasReleases.releasedAt, cutoff)))
    .limit(1)
  if (release && release.localDeploymentId !== localDeploymentId) {
    const availableAt = new Date(release.releasedAt.getTime() + LOCAL_DEPLOYMENT_ALIAS_COOLDOWN_MS)
    throw new LocalDeploymentAliasError(
      `That alias was released by another app recently; it can be claimed after ${availableAt.toISOString()}`,
      'conflict'
    )
  }
  await tx.delete(localDeploymentAliasReleases).where(eq(localDeploymentAliasReleases.alias, alias))
}

/** Start the cooldown on an alias this app just gave up. */
async function recordAliasRelease(tx: DatabaseTransaction, alias: string, localDeploymentId: string): Promise<void> {
  const releasedAt = new Date()
  await tx
    .insert(localDeploymentAliasReleases)
    .values({ alias, localDeploymentId, releasedAt })
    .onConflictDoUpdate({ target: localDeploymentAliasReleases.alias, set: { localDeploymentId, releasedAt } })
}

/**
 * Set (a string) or clear (null) a live app's alias. Setting needs per-app
 * hosts (FICUS_APPS_DOMAIN); clearing always works. The old alias, if any,
 * enters the cooldown. Throws {@link LocalDeploymentAliasError} for a refused
 * alias, and `Sandbox localDeployment not found` for a missing or archived app.
 */
export async function setLocalDeploymentAlias(id: string, rawAlias: string | null): Promise<LocalDeployment> {
  const alias = rawAlias === null ? null : normalizeRequestedLocalDeploymentAlias(rawAlias)
  const result = await withAliasConflicts(() =>
    db.transaction(async (tx) => {
      // Lock the row: two concurrent changes to one app must not both read the
      // same old alias (one of them would then never record its release).
      const [current] = await tx
        .select()
        .from(localDeployments)
        .where(and(eq(localDeployments.id, id), isNull(localDeployments.archivedAt)))
        .for('update')
        .limit(1)
      if (!current) throw new Error('Sandbox localDeployment not found')
      if (current.alias === alias) return { row: current, changed: false }
      const [row] = await tx
        .update(localDeployments)
        .set({ alias, updatedAt: new Date() })
        .where(eq(localDeployments.id, id))
        .returning()
      if (alias) await claimReleasedAlias(tx, alias, id)
      if (current.alias) await recordAliasRelease(tx, current.alias, id)
      return { row: row!, changed: true }
    })
  )
  const localDeployment = toLocalDeployment(result.row)
  if (result.changed) emitLocalDeploymentUpdated(localDeployment)
  return localDeployment
}

/**
 * The live app holding `alias`, or null. Only for a request that arrived on
 * that alias's own host (local-deployment-auth.ts checks the host first).
 */
export async function getLocalDeploymentByAlias(alias: string): Promise<LocalDeployment | null> {
  if (!isWellFormedLocalDeploymentAlias(alias)) return null
  const [row] = await db
    .select()
    .from(localDeployments)
    .where(and(eq(localDeployments.alias, alias), isNull(localDeployments.archivedAt)))
    .limit(1)
  return row ? toLocalDeployment(row) : null
}

export async function listLocalDeployments(
  squadId: string,
  options: { includeArchived?: boolean } = {}
): Promise<LocalDeployment[]> {
  const conditions = [eq(localDeployments.squadId, squadId)]
  if (!options.includeArchived) conditions.push(isNull(localDeployments.archivedAt))

  const rows = await db
    .select()
    .from(localDeployments)
    .where(and(...conditions))
    .orderBy(desc(localDeployments.createdAt))
  return rows.map(toLocalDeployment)
}

export async function getLocalDeployment(id: string): Promise<LocalDeployment | null> {
  const rows = await db.select().from(localDeployments).where(uuidPrefixCondition(localDeployments.id, id)).limit(2)
  if (rows.length === 0) return null
  if (rows.length > 1) throw new AmbiguousPrefixError('local deployment', id)
  return toLocalDeployment(rows[0])
}

export async function isValidLocalDeploymentBrowserToken(
  id: string,
  token: string | null | undefined
): Promise<boolean> {
  if (!token) return false
  const [row] = await db
    .select({ browserAccessToken: localDeployments.browserAccessToken })
    .from(localDeployments)
    .where(eq(localDeployments.id, id))
    .limit(1)
  if (!row?.browserAccessToken) return false
  // Constant-time compare to avoid leaking the secret token byte-by-byte.
  const expected = Buffer.from(row.browserAccessToken)
  const received = Buffer.from(token)
  if (expected.length !== received.length) return false
  return timingSafeEqual(expected, received)
}

/**
 * Whether `token` is any deployment's browser access token. The local-app proxy
 * asks so it never hands one app another app's credential.
 */
export async function isAnyLocalDeploymentBrowserToken(token: string): Promise<boolean> {
  if (!token) return false
  const [row] = await db
    .select({ id: localDeployments.id })
    .from(localDeployments)
    .where(eq(localDeployments.browserAccessToken, token))
    .limit(1)
  return !!row
}

function emitLocalDeploymentUpdated(localDeployment: LocalDeployment): void {
  eventEmitter.emit('sandboxLocalDeployment.updated', {
    localDeploymentId: localDeployment.id,
    squadId: localDeployment.squadId,
    status: localDeployment.status,
  })
}

export async function archiveLocalDeploymentRecord(
  id: string,
  lastStop: LocalDeploymentLastStop | null = null,
  requireVerifiedManagedStop = false
): Promise<LocalDeployment> {
  const now = new Date()
  // An archived app gives up its alias (into the cooldown), so its host stops
  // resolving and the name can later serve another app.
  const row = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(localDeployments).where(eq(localDeployments.id, id)).for('update').limit(1)
    // The advisory lock can be lost to a database disconnect while awaiting
    // the executor. Never archive a newly reserved generation even then.
    if (
      requireVerifiedManagedStop &&
      current &&
      (current.status !== 'stopped' ||
        current.managedRunId !== 'idle' ||
        current.lastStopReason === 'cleanup_unverified')
    )
      throw new LocalDeploymentCleanupUnverifiedError()
    const [archived] = await tx
      .update(localDeployments)
      .set({
        status: 'stopped',
        keepSandboxAlive: false,
        processId: null,
        alias: null,
        archivedAt: now,
        updatedAt: now,
        ...(lastStop ? lastStopColumns(lastStop) : {}),
      })
      .where(eq(localDeployments.id, id))
      .returning()
    if (current?.alias) await recordAliasRelease(tx, current.alias, id)
    return archived
  })

  if (!row) {
    throw new Error('Sandbox localDeployment not found')
  }

  const localDeployment = toLocalDeployment(row)
  emitLocalDeploymentUpdated(localDeployment)
  return localDeployment
}

export async function stopLocalDeploymentRecord(
  id: string,
  lastStop: LocalDeploymentLastStop | null = null
): Promise<LocalDeployment> {
  const [row] = await db
    .update(localDeployments)
    .set({
      status: 'stopped',
      keepSandboxAlive: false,
      updatedAt: new Date(),
      ...(lastStop ? lastStopColumns(lastStop) : {}),
    })
    .where(eq(localDeployments.id, id))
    .returning()

  if (!row) {
    throw new Error('Sandbox localDeployment not found')
  }

  const localDeployment = toLocalDeployment(row)
  emitLocalDeploymentUpdated(localDeployment)
  return localDeployment
}

export async function hasActiveLocalDeployments(sandboxId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: localDeployments.id })
    .from(localDeployments)
    .where(
      and(
        eq(localDeployments.sandboxId, sandboxId),
        isNull(localDeployments.archivedAt),
        eq(localDeployments.keepSandboxAlive, true),
        inArray(localDeployments.status, ACTIVE_LOCAL_APP_STATUSES)
      )
    )
    .limit(1)

  return Boolean(row)
}

export async function listLiveLocalDeploymentsForSandbox(sandboxId: string): Promise<LocalDeployment[]> {
  const rows = await db
    .select()
    .from(localDeployments)
    .where(
      and(
        eq(localDeployments.sandboxId, sandboxId),
        isNull(localDeployments.archivedAt),
        or(ne(localDeployments.status, 'stopped'), eq(localDeployments.lastStopReason, 'cleanup_unverified'))
      )
    )
  return rows.map(toLocalDeployment)
}

export interface SandboxAppStopEvidence {
  managedRunId: LocalDeployment['managedRunId']
  lastStop: LocalDeploymentLastStop | null
}

export async function markLocalDeploymentsStoppedForSandbox(
  sandboxId: string,
  request: SandboxStopRequest = 'sandbox-stop',
  stops?: ReadonlyMap<string, SandboxAppStopEvidence>,
  options: {
    /**
     * The caller removed the box (container, pod or VM box) after the stop
     * phase: its processes ended with it, so an unverified run is proven gone.
     */
    runtimeRemoved?: boolean
  } = {}
): Promise<void> {
  const fallback = requestedStop(request)
  for (const listed of await listLiveLocalDeploymentsForSandbox(sandboxId)) {
    // Guarded by the listed record, so a concurrent write (the health poller's)
    // is never overwritten blindly; on losing that race, retry once on a fresh read.
    let app: LocalDeployment | null = listed
    for (let attempt = 0; app && attempt < 2; attempt++) {
      if (app.archivedAt) break
      const evidence = stops?.get(app.id)
      if (app.mode === 'managed' && stops && (!evidence || evidence.managedRunId !== app.managedRunId)) {
        if (request === 'migration') throw new Error(`Managed app ${app.id} changed after migration cleanup`)
        break
      }
      const verifiedStop = evidence?.lastStop
      const cleanupUnverified =
        app.mode === 'managed' && app.managedRunId !== 'idle' && !verifiedStop && !options.runtimeRemoved
      // A managed-always app stays restartable. An unverified one keeps its
      // run, so its restart first retries that run's verified stop (which a
      // replaced runtime satisfies) before launching anything. A previously
      // requested stop still suppresses recovery.
      const status =
        app.status !== 'stopped' && app.mode === 'managed' && app.restartPolicy === 'always' ? 'crashed' : 'stopped'
      const lastStop = cleanupUnverified
        ? cleanupUnverifiedStop()
        : (verifiedStop ??
          // A crash keeps the stop it recorded, but never a superseded unverified-cleanup note.
          (app.status === 'crashed' && app.lastStop?.reason !== 'cleanup_unverified' ? app.lastStop : null) ??
          fallback)
      const updated = await updateLocalDeploymentRecord(
        app.id,
        {
          status,
          keepSandboxAlive: false,
          lastStop,
          ...(cleanupUnverified
            ? {}
            : {
                processId: null,
                ...(app.mode === 'managed'
                  ? { managedRunId: 'idle', managedRunRuntime: null, managedRestartPending: false }
                  : {}),
              }),
        },
        { expectedRecord: app }
      )
      if (
        updated.status === status &&
        updated.managedRunId === (app.mode === 'managed' && !cleanupUnverified ? 'idle' : app.managedRunId) &&
        updated.lastStop?.reason === lastStop.reason &&
        updated.lastStop.at === new Date(lastStop.at).toISOString()
      )
        break
      // Never apply an old stop receipt to a different launch generation.
      if (updated.managedRunId !== app.managedRunId) {
        if (request === 'migration') throw new Error(`Managed app ${app.id} changed during migration cleanup`)
        break
      }
      app = await getLocalDeployment(app.id)
    }
  }
}

export interface UpdateLocalDeploymentRecordInput {
  status?: LocalDeploymentStatus
  keepSandboxAlive?: boolean
  processId?: string | null
  managedRunId?: string | null
  managedRunRuntime?: string | null
  managedRestartPending?: boolean
  /** Count a successful owned restart, atomically consuming its pending flag. */
  confirmManagedRestart?: boolean
  restartCount?: number
  /** null clears it (a launch removing a restart deferral note that stood alone). */
  lastStop?: LocalDeploymentLastStop | null
  /** null clears it (a launch that did not report its memory group in time). */
  memoryGroup?: LocalDeploymentMemoryGroup | null
}

/**
 * Record how the app last stopped (and its memory group) without touching its
 * lifecycle: the launcher's own record of a stop Ficus already wrote down, read
 * back once the stop completed. Never fails the caller's stop.
 */
export async function recordLocalDeploymentStop(
  id: string,
  input: { lastStop?: LocalDeploymentLastStop | null; memoryGroup?: LocalDeploymentMemoryGroup | null }
): Promise<void> {
  const set = {
    ...(input.lastStop ? lastStopColumns(input.lastStop) : {}),
    ...(input.memoryGroup ? memoryGroupColumns(input.memoryGroup) : {}),
  }
  if (Object.keys(set).length === 0) return
  try {
    const [row] = await db
      .update(localDeployments)
      .set({ ...set, updatedAt: new Date() })
      .where(eq(localDeployments.id, id))
      .returning()
    if (row) emitLocalDeploymentUpdated(toLocalDeployment(row))
  } catch (error) {
    log.warn(`Could not record how localDeployment ${id} stopped:`, error)
  }
}

const CLEARED_LAST_STOP = { lastStopReason: null, lastStopDetail: null, lastExitCode: null, lastStoppedAt: null }

/**
 * Rewrite the app's last stop from its current value (the health poller's
 * restart deferral note), without touching its lifecycle. The write only lands
 * if the stop is still the one read, so a stop recorded meanwhile is never
 * overwritten: the transform is reapplied to it, up to three times. A note is
 * only added to a live app; null clears the stop. Never fails the caller.
 */
export async function rewriteLocalDeploymentLastStop(
  id: string,
  transform: (current: LocalDeploymentLastStop | null) => LocalDeploymentLastStop | null,
  options: { onlyLive?: boolean } = {}
): Promise<void> {
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const [current] = await db.select().from(localDeployments).where(eq(localDeployments.id, id)).limit(1)
      if (!current) return
      if (options.onlyLive && (current.status === 'stopped' || current.archivedAt)) return
      const before = toLastStop(current)
      const next = transform(before)
      if (JSON.stringify(next) === JSON.stringify(before)) return
      const [row] = await db
        .update(localDeployments)
        .set({
          ...(next ? lastStopColumns(next) : CLEARED_LAST_STOP),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(localDeployments.id, id),
            current.lastStopReason === null
              ? isNull(localDeployments.lastStopReason)
              : eq(localDeployments.lastStopReason, current.lastStopReason),
            current.lastStopDetail === null
              ? isNull(localDeployments.lastStopDetail)
              : eq(localDeployments.lastStopDetail, current.lastStopDetail),
            // The time too: a newer stop can repeat the reason and sentence of the one read.
            current.lastStoppedAt === null
              ? isNull(localDeployments.lastStoppedAt)
              : and(
                  gte(localDeployments.lastStoppedAt, current.lastStoppedAt),
                  lt(localDeployments.lastStoppedAt, new Date(current.lastStoppedAt.getTime() + 1))
                ),
            ...(options.onlyLive ? [ne(localDeployments.status, 'stopped'), isNull(localDeployments.archivedAt)] : [])
          )
        )
        .returning()
      if (row) {
        emitLocalDeploymentUpdated(toLocalDeployment(row))
        return
      }
    }
    log.warn(`Gave up rewriting the last stop of localDeployment ${id}: it kept changing`)
  } catch (error) {
    log.warn(`Could not rewrite the last stop of localDeployment ${id}:`, error)
  }
}

export async function updateLocalDeploymentRecord(
  id: string,
  input: UpdateLocalDeploymentRecordInput,
  guard: {
    expectedRecord?: Pick<
      LocalDeployment,
      'updatedAt' | 'status' | 'processId' | 'restartCount' | 'managedRunId' | 'archivedAt'
    >
    onlyLive?: boolean
    expectedRunId?: string
    /** Launch reservation fences lifecycle, not timestamp, readiness or count. */
    reserveFrom?: Pick<LocalDeployment, 'managedRunId' | 'sandboxId' | 'status' | 'lastStop'>
  } = {}
): Promise<LocalDeployment> {
  const conditions = [eq(localDeployments.id, id)]
  if (guard.expectedRecord) {
    const expected = guard.expectedRecord
    // Null or omitted identity means no session, never a wildcard. Normalize
    // before building SQL so an optional processId cannot reach eq as undefined.
    const expectedProcessId = expected.processId ?? null
    const timestamp = new Date(expected.updatedAt)
    // PostgreSQL defaults retain microseconds, while the API Date retains only
    // milliseconds. Match that millisecond plus lifecycle fields, rather than
    // an exact timestamp that can never match a newly inserted row.
    conditions.push(
      gte(localDeployments.updatedAt, timestamp),
      lt(localDeployments.updatedAt, new Date(timestamp.getTime() + 1)),
      eq(localDeployments.status, expected.status),
      expectedProcessId === null
        ? isNull(localDeployments.processId)
        : eq(localDeployments.processId, expectedProcessId),
      eq(localDeployments.restartCount, expected.restartCount),
      expected.archivedAt == null ? isNull(localDeployments.archivedAt) : isNotNull(localDeployments.archivedAt),
      expected.managedRunId == null
        ? isNull(localDeployments.managedRunId)
        : eq(localDeployments.managedRunId, expected.managedRunId)
    )
  }
  if (guard.reserveFrom) {
    const previous = guard.reserveFrom
    conditions.push(
      previous.managedRunId == null
        ? isNull(localDeployments.managedRunId)
        : eq(localDeployments.managedRunId, previous.managedRunId),
      eq(localDeployments.sandboxId, previous.sandboxId),
      isNull(localDeployments.archivedAt),
      // A stop request made during the reservation wins; one already recorded
      // when the restart began is the unverified cleanup it has just retried.
      previous.lastStop?.reason === 'cleanup_unverified'
        ? or(
            sql`${localDeployments.lastStopReason} is distinct from 'cleanup_unverified'`,
            and(
              gte(localDeployments.lastStoppedAt, new Date(previous.lastStop.at)),
              lt(localDeployments.lastStoppedAt, new Date(new Date(previous.lastStop.at).getTime() + 1))
            )
          )!
        : sql`${localDeployments.lastStopReason} is distinct from 'cleanup_unverified'`,
      previous.status === 'stopped' ? eq(localDeployments.status, 'stopped') : ne(localDeployments.status, 'stopped')
    )
  }
  if (guard.expectedRunId !== undefined) conditions.push(eq(localDeployments.managedRunId, guard.expectedRunId))
  if (guard.onlyLive) conditions.push(ne(localDeployments.status, 'stopped'), isNull(localDeployments.archivedAt))
  const { lastStop, memoryGroup, confirmManagedRestart, ...lifecycle } = input
  const [row] = await db
    .update(localDeployments)
    .set({
      ...lifecycle,
      ...(confirmManagedRestart
        ? {
            restartCount: sql`${localDeployments.restartCount} + case when ${localDeployments.managedRestartPending} then 1 else 0 end`,
            managedRestartPending: false,
          }
        : {}),
      ...(lastStop ? lastStopColumns(lastStop) : {}),
      ...(lastStop === null ? CLEARED_LAST_STOP : {}),
      ...(memoryGroup ? memoryGroupColumns(memoryGroup) : {}),
      ...(memoryGroup === null ? { memoryGroup: null, memoryGroupDetail: null } : {}),
      updatedAt: new Date(),
    })
    .where(and(...conditions))
    .returning()

  if (!row) {
    const current = await getLocalDeployment(id)
    if (current) return current // A newer write won; do not emit a stale event.
    throw new Error('Sandbox localDeployment not found')
  }

  const localDeployment = toLocalDeployment(row)
  emitLocalDeploymentUpdated(localDeployment)
  return localDeployment
}

export async function listLiveLocalDeployments(): Promise<LocalDeployment[]> {
  const rows = await db
    .select()
    .from(localDeployments)
    .where(and(ne(localDeployments.status, 'stopped'), isNull(localDeployments.archivedAt)))
    .orderBy(desc(localDeployments.updatedAt))
  return rows.map(toLocalDeployment)
}

export async function listSandboxIdsWithLiveManagedLocalDeployments(): Promise<string[]> {
  const rows = await db
    .select({ sandboxId: localDeployments.sandboxId })
    .from(localDeployments)
    .where(
      and(
        eq(localDeployments.mode, 'managed'),
        eq(localDeployments.restartPolicy, 'always'),
        ne(localDeployments.status, 'stopped'),
        isNull(localDeployments.archivedAt)
      )
    )
  return [...new Set(rows.map((row) => row.sandboxId))]
}

export async function listRestartableManagedLocalDeploymentsForSandbox(sandboxId: string): Promise<LocalDeployment[]> {
  const rows = await db
    .select()
    .from(localDeployments)
    .where(
      and(
        eq(localDeployments.sandboxId, sandboxId),
        eq(localDeployments.mode, 'managed'),
        eq(localDeployments.restartPolicy, 'always'),
        ne(localDeployments.status, 'stopped'),
        isNull(localDeployments.archivedAt)
      )
    )
  return rows.map(toLocalDeployment)
}
