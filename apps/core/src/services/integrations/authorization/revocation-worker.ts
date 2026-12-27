import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import {
  db,
  integrationAuthorizationFlowReceipts,
  integrationConnections,
  integrationCredentialCleanupJobs,
  integrationRevocationJobs,
  secrets,
} from '../../../db'
import { createPeriodicRunner, type PeriodicRunner } from '../../../lib/infra/PeriodicRunner'
import type { IntegrationAuditRecorder } from '../audit'
import {
  connectionAuthorizationLeaseKey,
  ConnectionLeaseUnavailableError,
  providerRevocationLeaseResource,
  revocationArtifactLeaseResource,
} from './connection-lease'
import { parseOAuthCredential, type OAuthCredentialBundleV1 } from './credential-bundle'
import {
  findTokenHolder,
  type CredentialHolder,
  type InstallationIds,
  type WaitingRevocationCode,
} from './credential-use'
import type { ProviderValidation } from '../types'
import { OAuthTransportError } from './transport'
import type { OAuthRevocationTransportResolver } from './revocation-transport'
import { PlatformRequestError } from '../../platform/instance-client'
import { BrokerUnconfiguredError } from './authority'

const LEASE_MS = 60_000
const MAX_BACKOFF_MS = 15 * 60_000
/** How often a grant that must wait for a live connection is looked at again. */
const IN_USE_RECHECK_MS = 24 * 60 * 60_000
/** An open authorization ends within minutes, so a grant that waits for one is looked at soon. */
const AUTHORIZATION_RECHECK_MS = 60_000
/** Answers to a token check that can be different on the next try. */
const TRANSIENT_VALIDATION_CODES = new Set([
  'provider_error',
  'provider_timeout',
  'provider_unavailable',
  'provider_unreachable',
  'rate_limited',
])
const TERMINAL_ALREADY_INVALID = new Set(['invalid_grant', 'invalid_auth', 'already_revoked'])
const RETRYABLE_BROKER_ACCESS_FAILURES = new Set(['broker_unauthorized', 'insufficient_scope'])

export interface RevocationJob {
  id: string
  providerKey: string
  adapterVersion: number
  clientAuthority: 'local' | 'platform_broker'
  credentialRef: string
  authorizationFlowId: string | null
  attempts: number
  lastErrorCode: string | null
  leaseToken: string
}

export interface IntegrationRevocationRepository {
  claim(now: Date, leaseExpiresAt: Date, leaseToken: string): Promise<RevocationJob | null>
  /** Restart the job's lease. False when it expired, so another worker may own the job. */
  renew(job: RevocationJob): Promise<boolean>
  complete(job: RevocationJob): Promise<void>
  fail(input: {
    id: string
    leaseToken: string
    attempts: number
    nextAttemptAt: Date
    backoffMs: number
    code: string
  }): Promise<void>
  failTerminal(input: { id: string; leaseToken: string; attempts: number; code: string; at: Date }): Promise<void>
}

export class DbIntegrationRevocationRepository implements IntegrationRevocationRepository {
  constructor(private readonly eligibleCredentialRefs?: readonly string[]) {}
  async claim(_now: Date, _leaseExpiresAt: Date, leaseToken: string): Promise<RevocationJob | null> {
    return db.transaction(async (tx) => {
      const eligibility = and(
        isNull(integrationRevocationJobs.terminalAt),
        lte(integrationRevocationJobs.nextAttemptAt, sql`clock_timestamp()`),
        or(
          isNull(integrationRevocationJobs.leaseToken),
          lte(integrationRevocationJobs.leaseExpiresAt, sql`clock_timestamp()`)
        ),
        this.eligibleCredentialRefs
          ? inArray(integrationRevocationJobs.credentialRef, [...this.eligibleCredentialRefs])
          : undefined
      )
      const candidates = await tx
        .select({ id: integrationRevocationJobs.id, credentialRef: integrationRevocationJobs.credentialRef })
        .from(integrationRevocationJobs)
        .where(eligibility)
        .orderBy(asc(integrationRevocationJobs.nextAttemptAt), asc(integrationRevocationJobs.id))
        .limit(20)
      let job: typeof integrationRevocationJobs.$inferSelect | undefined
      for (const candidate of candidates) {
        const leaseKey = connectionAuthorizationLeaseKey(revocationArtifactLeaseResource(candidate.credentialRef))
        const [advisory] = await tx
          .select({ acquired: sql<boolean>`pg_try_advisory_xact_lock(hashtextextended(${leaseKey}, 0))` })
          .from(integrationRevocationJobs)
          .where(eq(integrationRevocationJobs.id, candidate.id))
        if (!advisory?.acquired) continue
        const [claimed] = await tx
          .select()
          .from(integrationRevocationJobs)
          .where(and(eq(integrationRevocationJobs.id, candidate.id), eligibility))
          .for('update')
        if (claimed) {
          job = claimed
          break
        }
      }
      if (!job) return null
      await tx
        .update(integrationRevocationJobs)
        .set({
          leaseToken,
          leaseExpiresAt: sql`clock_timestamp() + interval '60 seconds'`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(integrationRevocationJobs.id, job.id))
      await tx
        .delete(integrationConnections)
        .where(
          and(
            eq(integrationConnections.credentialRef, job.credentialRef),
            eq(integrationConnections.providerKey, job.providerKey),
            eq(integrationConnections.adapterVersion, job.adapterVersion),
            eq(integrationConnections.clientAuthority, job.clientAuthority),
            eq(integrationConnections.enabled, false)
          )
        )
      return {
        id: job.id,
        providerKey: job.providerKey,
        adapterVersion: job.adapterVersion,
        clientAuthority: job.clientAuthority as RevocationJob['clientAuthority'],
        credentialRef: job.credentialRef,
        authorizationFlowId: job.authorizationFlowId,
        attempts: job.attempts,
        lastErrorCode: job.lastErrorCode,
        leaseToken,
      }
    })
  }

  async renew(job: RevocationJob): Promise<boolean> {
    const rows = await db
      .update(integrationRevocationJobs)
      .set({ leaseExpiresAt: sql`clock_timestamp() + interval '60 seconds'`, updatedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(integrationRevocationJobs.id, job.id),
          eq(integrationRevocationJobs.leaseToken, job.leaseToken),
          gt(integrationRevocationJobs.leaseExpiresAt, sql`clock_timestamp()`)
        )
      )
      .returning({ id: integrationRevocationJobs.id })
    return rows.length === 1
  }

  async complete(job: RevocationJob): Promise<void> {
    await db.transaction(async (tx) => {
      const [owned] = await tx
        .select()
        .from(integrationRevocationJobs)
        .where(
          and(
            eq(integrationRevocationJobs.id, job.id),
            eq(integrationRevocationJobs.leaseToken, job.leaseToken),
            gt(integrationRevocationJobs.leaseExpiresAt, sql`clock_timestamp()`)
          )
        )
        .for('update')
      if (
        !owned ||
        owned.providerKey !== job.providerKey ||
        owned.adapterVersion !== job.adapterVersion ||
        owned.clientAuthority !== job.clientAuthority ||
        owned.credentialRef !== job.credentialRef ||
        owned.authorizationFlowId !== job.authorizationFlowId ||
        owned.terminalAt
      ) {
        throw new Error('Revocation lease lost')
      }
      const [artifact] = await tx
        .select({ key: secrets.key })
        .from(secrets)
        .where(eq(secrets.key, job.credentialRef))
        .limit(1)
      if (job.authorizationFlowId) {
        await tx
          .update(integrationAuthorizationFlowReceipts)
          .set({
            revocationSettledAt: sql`coalesce(${integrationAuthorizationFlowReceipts.revocationSettledAt}, transaction_timestamp())`,
            cleanupRequiredAt: sql`coalesce(${integrationAuthorizationFlowReceipts.cleanupRequiredAt}, transaction_timestamp())`,
            ...(!artifact
              ? {
                  cleanupSettledAt: sql`coalesce(${integrationAuthorizationFlowReceipts.cleanupSettledAt}, transaction_timestamp())`,
                }
              : {}),
            updatedAt: sql`transaction_timestamp()`,
          })
          .where(
            and(
              eq(integrationAuthorizationFlowReceipts.localFlowId, job.authorizationFlowId),
              eq(integrationAuthorizationFlowReceipts.artifactCredentialRef, job.credentialRef)
            )
          )
      }
      if (artifact) {
        await tx
          .insert(integrationCredentialCleanupJobs)
          .values({ authorizationFlowId: job.authorizationFlowId, credentialRef: job.credentialRef })
          .onConflictDoNothing({ target: integrationCredentialCleanupJobs.credentialRef })
      }
      await tx
        .delete(integrationRevocationJobs)
        .where(and(eq(integrationRevocationJobs.id, job.id), eq(integrationRevocationJobs.leaseToken, job.leaseToken)))
    })
  }

  async fail(input: {
    id: string
    leaseToken: string
    attempts: number
    nextAttemptAt: Date
    backoffMs: number
    code: string
  }): Promise<void> {
    await db
      .update(integrationRevocationJobs)
      .set({
        attempts: input.attempts,
        nextAttemptAt: sql`clock_timestamp() + (${input.backoffMs} * interval '1 millisecond')`,
        leaseToken: null,
        leaseExpiresAt: null,
        lastErrorCode: input.code,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(integrationRevocationJobs.id, input.id),
          eq(integrationRevocationJobs.leaseToken, input.leaseToken),
          gt(integrationRevocationJobs.leaseExpiresAt, sql`clock_timestamp()`)
        )
      )
  }

  async failTerminal(input: {
    id: string
    leaseToken: string
    attempts: number
    code: string
    at: Date
  }): Promise<void> {
    await db
      .update(integrationRevocationJobs)
      .set({
        attempts: input.attempts,
        leaseToken: null,
        leaseExpiresAt: null,
        lastErrorCode: input.code,
        terminalAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(integrationRevocationJobs.id, input.id),
          eq(integrationRevocationJobs.leaseToken, input.leaseToken),
          gt(integrationRevocationJobs.leaseExpiresAt, sql`clock_timestamp()`)
        )
      )
  }
}

interface RevocationPlugin {
  authorization:
    | { kind: 'manual' }
    | {
        kind: 'oauth2'
        adapter: string
        installation?(configuration: unknown): InstallationIds | null
        validate?(input: { configuration: unknown; credential: OAuthCredentialBundleV1 }): Promise<ProviderValidation>
      }
  connection?: { parseConfiguration(value: unknown): unknown }
  classifyError(error: unknown): { code: string; retryable: boolean }
}

/** What stands between a retired grant and its remote revocation. */
type GrantUse =
  | { kind: 'unused' }
  | { kind: 'token'; connection: CredentialHolder }
  | { kind: 'waiting'; code: WaitingRevocationCode; connection: CredentialHolder }
  | { kind: 'being_authorized' }
  | { kind: 'already_invalid' }
  | { kind: 'unchecked'; code: string }
  | { kind: 'lease_lost' }

export interface IntegrationRevocationDependencies {
  repository: IntegrationRevocationRepository
  credentials: { get(key: string): string | undefined; refreshKey(key: string): Promise<void> }
  resolvePlugin(
    providerKey: string,
    adapterVersion: number,
    clientAuthority: RevocationJob['clientAuthority']
  ): RevocationPlugin | undefined
  revocationTransports: OAuthRevocationTransportResolver
  connections: { list(providerKey: string): Promise<readonly CredentialHolder[]> }
  /** Whether a hosted authorization of this provider may already have a token that Core has not seen. */
  hasOpenBrokerAuthorization(providerKey: string): Promise<boolean>
  lease: { runExclusive<T>(resource: string, operation: () => Promise<T>): Promise<T> }
  audit?: IntegrationAuditRecorder
  now?: () => Date
  uuid?: () => string
}

export class IntegrationRevocationWorker {
  readonly #dependencies: IntegrationRevocationDependencies
  readonly #now: () => Date
  readonly #uuid: () => string
  #runner: PeriodicRunner | null = null

  constructor(dependencies: IntegrationRevocationDependencies) {
    this.#dependencies = dependencies
    this.#now = dependencies.now ?? (() => new Date())
    this.#uuid = dependencies.uuid ?? (() => crypto.randomUUID())
  }

  async runOnce(): Promise<boolean> {
    const now = this.#now()
    const leaseToken = this.#uuid()
    const job = await this.#dependencies.repository.claim(now, new Date(now.getTime() + LEASE_MS), leaseToken)
    if (!job) return false
    if (job.providerKey === 'github' && job.authorizationFlowId) {
      try {
        const [receipt] = await db
          .select({ purpose: integrationAuthorizationFlowReceipts.purpose })
          .from(integrationAuthorizationFlowReceipts)
          .where(
            and(
              eq(integrationAuthorizationFlowReceipts.localFlowId, job.authorizationFlowId),
              eq(integrationAuthorizationFlowReceipts.artifactCredentialRef, job.credentialRef),
              eq(integrationAuthorizationFlowReceipts.authority, job.clientAuthority),
              eq(integrationAuthorizationFlowReceipts.providerKey, 'github')
            )
          )
        if (!receipt) return this.#retry(job, 'identity_flow_mismatch')
        // Local reference absence is not token-exclusivity proof for a shared OAuth client.
        if (receipt.purpose === 'github_identity') return this.#finish(job, 'identity_token_local_disposal')
      } catch {
        // Uncertain purpose/ownership must never authorize a remote revoke.
        return this.#retry(job, 'identity_disposition_check_failed')
      }
    }
    const plugin = this.#dependencies.resolvePlugin(job.providerKey, job.adapterVersion, job.clientAuthority)
    await this.#dependencies.credentials.refreshKey(job.credentialRef)
    const raw = this.#dependencies.credentials.get(job.credentialRef)
    if (!raw) return this.#finish(job, 'credential_already_removed')
    let credential: ReturnType<typeof parseOAuthCredential>
    try {
      credential = parseOAuthCredential(raw)
    } catch {
      return this.#finish(job, 'credential_invalid')
    }
    if (!plugin || plugin.authorization.kind !== 'oauth2') return this.#retry(job, 'provider_unavailable')
    const { adapter } = plugin.authorization

    try {
      // An install of this provider holds the same lease, so no connection can be stored between the
      // check and the call. A hosted token exists before its install; hasOpenBrokerAuthorization covers that.
      return await this.#dependencies.lease.runExclusive(providerRevocationLeaseResource(job.providerKey), async () => {
        if (!(await this.#dependencies.repository.renew(job))) return true
        const use = await this.#grantUse(job, credential, plugin)
        switch (use.kind) {
          case 'token':
            // The connection that holds the token now owns ending it.
            return this.#skip(job, 'token_in_use', use.connection.id)
          case 'waiting':
            return this.#wait(job, use.code, IN_USE_RECHECK_MS, use.connection.id)
          case 'being_authorized':
            return this.#wait(job, 'authorization_in_progress', AUTHORIZATION_RECHECK_MS)
          case 'already_invalid':
            return this.#finish(job, 'invalid_auth')
          case 'unchecked':
            return this.#retry(job, use.code)
          case 'lease_lost':
            return true
          case 'unused':
            return this.#revoke(job, credential, plugin, adapter)
        }
      })
    } catch (error) {
      if (error instanceof ConnectionLeaseUnavailableError) return this.#retry(job, 'revocation_lease_unavailable')
      throw error
    }
  }

  async #grantUse(
    job: RevocationJob,
    credential: OAuthCredentialBundleV1,
    plugin: RevocationPlugin
  ): Promise<GrantUse> {
    try {
      const connections = await this.#dependencies.connections.list(job.providerKey)
      const own = connections.find((connection) => connection.credentialRef === job.credentialRef)
      if (own) return { kind: 'waiting', code: 'credential_in_use', connection: own }
      const holder = await findTokenHolder(credential, connections, this.#dependencies.credentials)
      if (holder) return { kind: 'token', connection: holder }
      if (plugin.authorization.kind !== 'oauth2' || !plugin.authorization.installation) return { kind: 'unused' }
      const { validate } = plugin.authorization
      for (const connection of connections) {
        if (connection.authorizationKind !== 'oauth2') continue
        const configuration = plugin.connection?.parseConfiguration(connection.configuration)
        if (!validate || !plugin.authorization.installation(configuration))
          return { kind: 'waiting', code: 'installation_unknown', connection }
        // Ask the provider whose token this is: a grant can be retired before Ficus learned that.
        const validation = await validate({ configuration, credential })
        // Each answer can take seconds. Keep the job, or leave it to the worker that owns it now.
        if (!(await this.#dependencies.repository.renew(job))) return { kind: 'lease_lost' }
        if (validation.ok) return { kind: 'waiting', code: 'installation_in_use', connection }
        if (validation.code === 'workspace_identity_mismatch') continue
        if (TRANSIENT_VALIDATION_CODES.has(validation.code)) return { kind: 'unchecked', code: validation.code }
        if (validation.code !== 'invalid_auth') return { kind: 'waiting', code: 'installation_unknown', connection }
        // Only the access token ran out. Its refresh token may still belong to this installation.
        if (
          credential.refreshToken !== null &&
          credential.expiresAt !== null &&
          isPast(credential.expiresAt, this.#now())
        )
          return { kind: 'waiting', code: 'installation_unknown', connection }
        return { kind: 'already_invalid' }
      }
      // Only grants of the hosted app can share a token with a hosted authorization. Asked last, so
      // that it is as close to the call as possible.
      if (
        job.clientAuthority === 'platform_broker' &&
        (await this.#dependencies.hasOpenBrokerAuthorization(job.providerKey))
      )
        return { kind: 'being_authorized' }
      return { kind: 'unused' }
    } catch {
      // Uncertain use must never authorize a remote revoke.
      return { kind: 'unchecked', code: 'usage_check_failed' }
    }
  }

  async #revoke(
    job: RevocationJob,
    credential: OAuthCredentialBundleV1,
    plugin: RevocationPlugin,
    adapter: string
  ): Promise<true> {
    try {
      await this.#dependencies.revocationTransports.resolve(job.clientAuthority).revoke({
        providerKey: adapter,
        credentialRef: job.credentialRef,
        token: credential.accessToken,
        ...(credential.clientBinding ? { clientBinding: credential.clientBinding } : {}),
      })
      return this.#finish(job)
    } catch (error) {
      const failure =
        error instanceof PlatformRequestError
          ? { code: error.code, retryable: error.retryable }
          : error instanceof BrokerUnconfiguredError
            ? { code: error.code, retryable: true }
            : error instanceof OAuthTransportError
              ? { code: error.code, retryable: error.code === 'oauth_app_unconfigured' }
              : plugin.classifyError(error)
      const code = safeCode(failure.code)
      const retryable = failure.retryable || RETRYABLE_BROKER_ACCESS_FAILURES.has(code)
      if (
        code === 'manual_revocation_required' &&
        job.clientAuthority === 'local' &&
        credential.clientBinding &&
        !credential.clientBinding.credentialRef
      ) {
        await this.#dependencies.repository.complete(job)
        await this.#audit('failed', code)
        return true
      }
      if (!retryable && TERMINAL_ALREADY_INVALID.has(code)) return this.#finish(job, code)
      if (!retryable) return this.#failTerminal(job, code)
      return this.#retry(job, code)
    }
  }

  start(): void {
    if (this.#runner) return
    this.#runner = createPeriodicRunner({
      name: 'integration-revocation',
      intervalMs: 30_000,
      runImmediately: true,
      task: async () => {
        for (let count = 0; count < 10 && (await this.runOnce()); count += 1) {
          // Drain a bounded batch.
        }
      },
    })
    this.#runner.start()
  }

  async stop(): Promise<void> {
    const runner = this.#runner
    this.#runner = null
    await runner?.stop()
  }

  async #finish(job: RevocationJob, code?: string): Promise<true> {
    await this.#dependencies.repository.complete(job)
    await this.#audit('succeeded', code)
    return true
  }

  /** The grant's token stays valid because a live connection holds it; only this copy is deleted. */
  async #skip(job: RevocationJob, code: string, connectionId: string): Promise<true> {
    await this.#dependencies.repository.complete(job)
    await this.#auditSkip(code, connectionId)
    return true
  }

  /** Keep the grant, and look again later: it is revoked once nothing can depend on it. */
  async #wait(
    job: RevocationJob,
    code: WaitingRevocationCode | 'authorization_in_progress',
    recheckMs: number,
    connectionId?: string
  ): Promise<true> {
    await this.#dependencies.repository.fail({
      id: job.id,
      leaseToken: job.leaseToken,
      attempts: job.attempts,
      nextAttemptAt: new Date(this.#now().getTime() + recheckMs),
      backoffMs: recheckMs,
      code,
    })
    if (job.lastErrorCode !== code) await this.#auditSkip(code, connectionId)
    return true
  }

  async #auditSkip(code: string, connectionId?: string): Promise<void> {
    await this.#dependencies.audit?.record({
      ...(connectionId ? { connectionId } : {}),
      action: 'oauth_revoke_skipped',
      outcome: 'succeeded',
      code,
      at: this.#now(),
    })
  }

  async #failTerminal(job: RevocationJob, code: string): Promise<true> {
    await this.#dependencies.repository.failTerminal({
      id: job.id,
      leaseToken: job.leaseToken,
      attempts: job.attempts + 1,
      code,
      at: this.#now(),
    })
    await this.#audit('failed', code)
    return true
  }

  async #retry(job: RevocationJob, code: string): Promise<true> {
    const attempts = job.attempts + 1
    const backoffMs = Math.min(1_000 * 2 ** Math.min(attempts - 1, 20), MAX_BACKOFF_MS)
    await this.#dependencies.repository.fail({
      id: job.id,
      leaseToken: job.leaseToken,
      attempts,
      nextAttemptAt: new Date(this.#now().getTime() + backoffMs),
      backoffMs,
      code,
    })
    await this.#audit('failed', code)
    return true
  }

  async #audit(outcome: 'succeeded' | 'failed', code?: string): Promise<void> {
    await this.#dependencies.audit?.record({
      action: 'oauth_revoke',
      outcome,
      ...(code ? { code } : {}),
      at: this.#now(),
    })
  }
}

function isPast(instant: string, now: Date): boolean {
  return Date.parse(instant) <= now.getTime()
}

function safeCode(code: string): string {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(code) ? code : 'provider_error'
}
