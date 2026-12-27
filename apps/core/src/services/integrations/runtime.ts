import { isDeploymentIntegrationKey } from '@ficus/shared'
import { IntegrationExecutionService, executionVariableNames } from './execution'
import { isManagedBigbrainProvider } from './bigbrain/managed/availability'
import { createManagedHostClient } from './bigbrain/managed/host-client'
import { createManagedVaultService } from './bigbrain/managed/service'
import { managedBigbrainSetupStatus } from './bigbrain/managed/setup-status'
import { managedVaultStore } from './bigbrain/managed/store'
import { connectionDisabledByPerson } from './bigbrain/managed/synchronizer'
import { BigbrainBindings } from './bigbrain/local-bindings'
import { BigbrainLocalConnections } from './bigbrain/local-connections'
import { BigbrainLocalSetup } from './bigbrain/local-setup'
import { GitHubIdentityAuthorization } from './github/identity-authorization'
import { GitHubPersonalOAuthFinalizer } from './github/personal-oauth-finalizer'
import {
  LinearIdentityAuthorization,
  resolveStoredLinearPurpose,
  type LinearIdentitySource,
} from './linear/identity-authorization'
import { notifyDeliverySnapshotChanged } from './github/delivery-presentation-store'
import { credentialSetupStatus, connectionSetupStatus, withRoutingIssues } from './setup-status'
import {
  pushIntegrationCatalog,
  isPushIntegration,
  getPushIntegrationSettings,
  configurePushIntegration,
  initializePushIntegrationStates,
  setPushIntegrationEnabled,
} from './push/settings'
import {
  openAIServicesIntegrationCatalog,
  initializeOpenAIServicesState,
  getOpenAIServicesSettings,
  configureOpenAIServices,
  setOpenAIServicesEnabled,
} from './openai-services/settings'
import {
  googleCloudIntegrationCatalog,
  initializeGoogleCloudIntegrationState,
  setGoogleCloudIntegrationEnabled,
  getGoogleCloudIntegrationSettings,
  configureGoogleCloudIntegration,
} from './google-cloud/settings'
import { importLegacyDeploymentCredentials } from './deployment/legacy-import'
import { importLegacyLinearCredential } from './linear/legacy-import'
import { createLinearTeamDirectory } from './linear/team-directory'
import { usableLinearConnection } from './linear/resolve-connection'
import {
  isChannelIntegration,
  getChannelIntegrationSettings,
  configureChannelIntegration,
  initializeChannelIntegrationStates,
  slackAppManifest,
} from './channels/settings'
import { getSettingsStore } from '../settings'
import { configureLinearWebhook, getLinearWebhookSettings } from './linear/webhook-settings'
import {
  globalIntegrationDefault,
  initializeGitHubDefault,
  reconcileIntegrationSquads,
  reconcileSquadIntegration,
  setGlobalIntegrationDefault,
} from './scope-settings'
import { isIntegrationEnabled, setIntegrationEnabled } from './provider-state'
import { configureGitHubWebhook, getGitHubWebhookSettings } from './github/webhook-settings'
import { publishIntegrationOutputs } from './outputs/runtime'
import { resolveGitHubConnection } from './github/resolve-connection'
import type { DeviceAuthorizationDependencies } from './authorization/device-service'
import {
  DbDeviceAuthorizationRepository,
  deleteExpiredDeviceAuthorizations,
} from './authorization/db-device-repository'
import { GitHubOAuthClient } from '@ficus/shared/oauth-providers/github/client'
import { resolveGitHubAppCredentials } from './authorization/github-app'
import { resolveAuthorizationFlowProvider } from './authorization/flow-provider'
import { resolveInstanceGitHubConnection } from './github/resolve-connection'
import { checkGitHubRepositoryAccess } from './github/repository-access'
import { parseGitHubConfiguration } from '@ficus/shared/oauth-providers/github/config'
import { integrationOutputRegistry } from './outputs/registry'
import { join } from 'path'
import { getHomeDir } from '../../lib/utils/home'
import { getSecretStore } from '../secrets'
import { IntegrationRegistry } from './registry'
import { resolveOAuthAuthority, requireBrokerConfig } from './authorization/authority'
import { firstPartyIntegrationPlugins } from './first-party-plugins'
import {
  connectionOAuthView,
  connectionRequiresRemoteRevocation,
  oauthFencingAuthority,
  oauthPluginView,
  pluginOffersOAuth,
  refreshableOAuthProviderKeys,
} from './oauth-plugin-view'
import { channelConnections } from './channels/connections'
import { OAuthConnectionAuthorizer } from './authorization/connection-authorizer'
import { DbIntegrationConnectionRepository } from './db-connection-repository'
import { IntegrationConnectionService } from './connection-service'
import { IntegrationRevalidationWorker } from './revalidation-worker'
import {
  DbIntegrationCredentialCleanupRepository,
  IntegrationCredentialCleanupWorker,
} from './credential-cleanup-worker'
import { DbIntegrationAuditRecorder } from './db-audit'
import { dispatchVerifiedWebhookEvent } from '../webhooks/dispatch'
import { getLastRealWebhookDeliveriesForRepos } from '../webhooks/store'
import { getLastGitHubRelayDeliveries } from './github/relay-deliveries'
import { EventPollingRunner } from './event-polling-runner'
import { DbEventPollingCursorStore } from './db-event-polling-cursor-store'
import { DbEventPollingDispatchStore } from './db-event-polling-dispatch-store'
import { GitHubPrWatchPolicy } from './github/watch-policy'
import { githubWebhookGap } from './github/webhook-gap'
import { publishPolledGitHubEvent } from './github/ingress'
import { discoverGitHubRelayInterests } from './relay/github-interests'
import { webhookDeliveryHealth, webhookDeliveryIssues } from '../webhooks/retry'
import { nudgeGitHubChecks } from './github/checks-nudge'
import { notifyPendingPrChecksChanged } from './github/pr-checks-store'
import { listGitHubPrWorkStreamCandidates, listGitHubTriggerSquads } from './github/database-watch-source'
import { expandGitHubRepositories } from './github/repository-enumeration-runtime'
import { extractGitHubDispatchFact, validateGitHubDispatchFact } from './github/dispatch-facts'
import { createLogger } from '../../lib/infra/logger'
import { materializeGitHubDispatch } from '../squad-activity/materialize'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { regenerateEnvFileForSquad } from '../squad/env'
import { GitHubCommitSigning, githubSigningKeysApi } from './github/commit-signing'
import {
  githubConnectionIdsForUser,
  githubSigningAccount,
  githubSigningAccountsForSquad,
} from './github/commit-signing-store'
import { gitHubAccountEmails } from './github/author-defaults'
import { DbOAuthStateRepository } from './authorization/db-state-repository'
import { DbAuthorizationFlowReceiptRepository } from './authorization/flow-repository'
import { AuthorizationFlowRecoveryWorker } from './authorization/flow-recovery-worker'
import { sendOAuthControlPlaneAlert } from './authorization/oauth-operational-alert'
import { AuthorizationFlowError, type AuthorizationServiceDependencies } from './authorization/service'
import {
  configureOAuthApp,
  getOAuthAppSettings,
  resolveHistoricalLocalOAuthClientCredentials,
  resolveOAuthClientCredentials,
} from './authorization/client-credentials'
import { resolveOAuthCallbackUrl, resolveIntegrationOAuthCallbackUrl } from './authorization/public-url'
import { ConnectionAuthorizationLease } from './authorization/connection-lease'
import { parseOAuthCredential } from './authorization/credential-bundle'
import { DbIntegrationProjectionStateRepository } from './projection/db-state-repository'
import { IntegrationProjectionReconciler, type IntegrationProjectionTarget } from './projection/reconciler'
import { IntegrationProjectionWorker } from './projection/worker'
import { discoverProjectionCredentialDrift } from './projection/credential-drift'
import { IntegrationRefreshService } from './authorization/refresh-service'
import { IntegrationRefreshWorker } from './authorization/refresh-worker'
import { DbIntegrationRevocationRepository, IntegrationRevocationWorker } from './authorization/revocation-worker'
import { createLocalTransport } from './authorization/transport'
import { createBrokerTransport } from './authorization/broker-transport'
import { createRuntimeOAuthTransport } from './authorization/runtime-transport'
import { findSharedAccess } from './authorization/credential-use'
import { RevocationArtifactStager } from './authorization/revocation-artifact-stager'
import {
  createBrokerRevocationTransport,
  createLocalRevocationTransport,
  createOAuthRevocationTransportResolver,
} from './authorization/revocation-transport'
import { getSandboxManager, isVmRuntime } from '../sandbox'
import { buildSquadK8sSandboxOptions, resolveLifecycleGenerationForSandbox } from '../sandbox/ensure'
import { Squad } from '../../entities/Squad'
import { ensureSquadWorkspace } from '../squad/workspace'
import { buildAgentProjectionTargets, withLazyProjectionManager } from './runtime-gate'
import { resolvePublicAppUrl } from '../../lib/public-app-url'

const log = createLogger('integration-event-polling')
const oauthLog = createLogger('integration-oauth')

export const integrationConnectionRepository = new DbIntegrationConnectionRepository()

async function reprojectConnection(connectionId: string, providerKey: string) {
  const usage = await integrationConnectionRepository.usage(connectionId)
  for (const squad of usage.squads) {
    await regenerateEnvFileForSquad(squad.id)
    eventEmitter.emit('integration.projection-invalidated', { squadId: squad.id, providerKey })
  }
}

export const githubCommitSigning = new GitHubCommitSigning({
  secrets: {
    get: (key) => getSecretStore().get(key),
    refreshKey: (key) => getSecretStore().refreshKey(key),
    set: (key, value, actor) => getSecretStore().set(key, value, actor),
    delete: (key) => getSecretStore().delete(key),
  },
  keys: githubSigningKeysApi(),
  async account(connectionId) {
    const resolved = await resolveInstanceGitHubConnection(connectionId)
    if (!resolved) return undefined
    const { login, userId } = parseGitHubConfiguration(resolved.connection.configuration)
    return { accessToken: resolved.credential.accessToken, login, userId }
  },
  connectionIdsFor: githubConnectionIdsForUser,
  squadAccounts: githubSigningAccountsForSquad,
  connectionAccount: githubSigningAccount,
  accountEmails(account, squadId) {
    // The token is read only to load the account's public profile, through the
    // same strict resolvers token use goes through, pinned to this connection.
    return gitHubAccountEmails(
      { id: account.connectionId, configuration: { version: 1, userId: account.userId, login: account.login } },
      async () =>
        (squadId
          ? await resolveGitHubConnection(squadId, account.connectionId)
          : await resolveInstanceGitHubConnection(account.connectionId)
        )?.credential.accessToken
    )
  },
  reproject: (connectionId) => reprojectConnection(connectionId, 'github'),
  keyTitle() {
    let host: string | undefined
    try {
      const appUrl = resolvePublicAppUrl()
      host = appUrl ? new URL(appUrl).host : undefined
    } catch {
      host = undefined
    }
    return `Ficus commit signing${host ? ` (${host})` : ''}`
  },
  now: () => new Date(),
})

/** Commit-signing state shown with a GitHub connection in `ficus integration list/get`; nothing for other providers. */
async function githubCommitSigningView(connection: { id: string; providerKey: string }, checkGitHub = false) {
  if (connection.providerKey !== 'github') return {}
  const commitSigning = await githubCommitSigning.summary(connection.id, { checkGitHub })
  return commitSigning ? { commitSigning } : {}
}
export const integrationCredentialCleanupWorker = new IntegrationCredentialCleanupWorker(
  new DbIntegrationCredentialCleanupRepository(),
  getSecretStore()
)
export const integrationAuditRecorder = new DbIntegrationAuditRecorder()
export const integrationRegistry = new IntegrationRegistry({
  plugins: firstPartyIntegrationPlugins,
  compatibilityProviders: [],
})
for (const provider of integrationRegistry.providers)
  if (provider.outputs) integrationOutputRegistry.register(provider.outputs)
const oauthTransport = createRuntimeOAuthTransport({
  local: () =>
    createLocalTransport({
      resolveClientCredentials: (providerKey, binding) =>
        resolveOAuthClientCredentials(providerKey, getSecretStore(), binding),
      callbackUrl: resolveOAuthCallbackUrl,
    }),
  broker: () => createBrokerTransport(),
})
const oauthRevocationTransports = createOAuthRevocationTransportResolver({
  local: () =>
    createLocalRevocationTransport({
      resolveClientCredentials: (providerKey, binding) =>
        resolveHistoricalLocalOAuthClientCredentials(providerKey, getSecretStore(), binding),
    }),
  broker: () => createBrokerRevocationTransport(),
})
export const integrationProjectionStateRepository = new DbIntegrationProjectionStateRepository()
export const integrationProjectionReconciler = new IntegrationProjectionReconciler(
  withLazyProjectionManager(
    {
      connections: integrationConnectionRepository,
      // Keep sandbox runtime resolution lazy: this module is imported before the
      // canonical boot guard can report a missing runtime configuration.
      refreshAttached: async (manager, sandboxId, options) => {
        if (isVmRuntime()) await manager.ensureSandbox(sandboxId, options)
      },
      targets: async (squadId) => {
        const squad = await Squad.find(squadId)
        if (!squad) throw new Error('projection_squad_not_found')
        const workspacePath = ensureSquadWorkspace(squadId)
        const targets: IntegrationProjectionTarget[] = [
          { sandboxId: `squad_${squadId}`, options: buildSquadK8sSandboxOptions(squad) },
        ]
        targets.push(
          ...(await buildAgentProjectionTargets({
            agents: await squad.getActiveAgents(),
            resolveLifecycleGeneration: resolveLifecycleGenerationForSandbox,
            optionsForAgent: (agent, sandboxId) => ({
              workspacePath,
              squadId,
              privateVolumePath: join(getHomeDir(), 'private', sandboxId),
              machineId: agent.machineId ?? undefined,
              k8s: { sandboxType: 'agent', alwaysOn: false, privateStorageKey: sandboxId },
            }),
          }))
        )
        return targets
      },
    },
    getSandboxManager
  )
)
let projectionDriftCursor: { squadId: string; providerKey: string } | null = null

export const integrationProjectionWorker = new IntegrationProjectionWorker({
  repository: integrationProjectionStateRepository,
  reconcile: (claim) => integrationProjectionReconciler.reconcile(claim),
  discoverDrift: async (now) => {
    projectionDriftCursor = await discoverProjectionCredentialDrift({
      states: integrationProjectionStateRepository,
      connections: integrationConnectionRepository,
      credential: (reference) => getSecretStore().get(reference),
      now,
      after: projectionDriftCursor,
    })
  },
})
const connectionAuthorizationLease = new ConnectionAuthorizationLease()

export const integrationRefreshService = new IntegrationRefreshService({
  connections: integrationConnectionRepository,
  credentials: {
    get: (key) => getSecretStore().get(key),
    refreshKey: (key) => getSecretStore().refreshKey(key),
    mutateSecret: (key, mutate, actor) => getSecretStore().mutateSecret(key, mutate, actor),
  },
  resolvePlugin: (providerKey, connection) => {
    const plugin = integrationRegistry.plugin(providerKey)
    return plugin && connectionOAuthView(plugin, connection)
  },
  transport: oauthTransport,
  lease: connectionAuthorizationLease,
  invalidateAssignments: async (connectionId) => {
    const [connection, usage] = await Promise.all([
      integrationConnectionRepository.get(connectionId),
      integrationConnectionRepository.usage(connectionId),
    ])
    let credentialRevision: bigint | null = null
    if (connection) {
      const raw = getSecretStore().get(connection.credentialRef)
      if (raw) {
        try {
          credentialRevision = BigInt(parseOAuthCredential(raw).tokenRevision)
        } catch {
          // A malformed credential still invalidates and deprojects assignments.
        }
      }
    }
    for (const squad of usage.squads) {
      await integrationProjectionStateRepository.invalidate({
        squadId: squad.id,
        providerKey: connection?.providerKey ?? 'notion',
        credentialRevision,
        now: new Date(),
      })
      await regenerateEnvFileForSquad(squad.id)
      eventEmitter.emit('integration.projection-invalidated', {
        squadId: squad.id,
        providerKey: connection?.providerKey ?? 'notion',
      })
    }
  },
  audit: integrationAuditRecorder,
  operatorAlert: sendOAuthControlPlaneAlert,
  reportOperationalIssue: ({ severity, connectionId, code }) => {
    oauthLog.error('OAuth refresh operational issue', { severity, connectionId, code })
  },
})
export const integrationRefreshWorker = new IntegrationRefreshWorker({
  oauthProviderKeys: () => refreshableOAuthProviderKeys(integrationRegistry.plugins()),
  listConnections: (providerKey, currentAuthority, afterId, limit, authorityFilter) =>
    integrationConnectionRepository.listRefreshCandidates(
      providerKey,
      currentAuthority,
      afterId,
      limit,
      authorityFilter
    ),
  credentials: { get: (key) => getSecretStore().get(key) },
  currentAuthority: () => resolveOAuthAuthority(),
  refresh: (connectionId, reason) => integrationRefreshService.refresh(connectionId, reason),
})
export const integrationRevocationWorker = new IntegrationRevocationWorker({
  repository: new DbIntegrationRevocationRepository(),
  credentials: {
    get: (key) => getSecretStore().get(key),
    refreshKey: (key) => getSecretStore().refreshKey(key),
  },
  resolvePlugin: (providerKey, adapterVersion, clientAuthority) => {
    const plugin = integrationRegistry.plugin(providerKey)
    if (!plugin || plugin.adapterVersion !== adapterVersion) return undefined
    return oauthPluginView(plugin, clientAuthority)
  },
  revocationTransports: oauthRevocationTransports,
  connections: { list: (providerKey) => integrationConnectionRepository.list(providerKey) },
  hasOpenBrokerAuthorization: (providerKey) => oauthStates.hasOpenBrokerAuthorization(providerKey),
  // Shorter than an install waits, so that the worker is the one that yields.
  lease: new ConnectionAuthorizationLease({ acquireTimeoutMs: 5_000 }),
  audit: integrationAuditRecorder,
})
const authorizationFlowReceipts = new DbAuthorizationFlowReceiptRepository()
const oauthStates = new DbOAuthStateRepository()
export const integrationAuthorizationFlowRecoveryWorker = new AuthorizationFlowRecoveryWorker({
  deleteExpired: async () => {
    const count = await oauthStates.deleteExpired()
    await deleteExpiredDeviceAuthorizations()
    return count
  },
})
const installOAuthGrant: AuthorizationServiceDependencies['installGrant'] = async ({
  plugin,
  state,
  exchange,
  userId,
}) => {
  if (plugin.authorization.kind !== 'oauth2' || !plugin.authorization.identity)
    throw new AuthorizationFlowError('grant_installer_unavailable')
  const authorizer = new OAuthConnectionAuthorizer({
    identity: plugin.authorization.identity,
    repository: {
      get: (id) => integrationConnectionRepository.get(id),
      getByAuthorizationFlow: (localFlowId) => integrationConnectionRepository.getByAuthorizationFlow(localFlowId),
      list: (providerKey) => integrationConnectionRepository.list(providerKey),
      installAuthorizedMaterial: (input) => integrationConnectionRepository.installAuthorizedMaterial!(input),
      enqueueRevocation: (input) => integrationConnectionRepository.scheduleRevocation(input),
      ownsRevocation: (input) => integrationConnectionRepository.ownsRevocation(input),
      abandonPendingAuthorization: (input) => integrationConnectionRepository.abandonPendingAuthorization(input),
    },
    flowReceipts: authorizationFlowReceipts,
    stageRevocationArtifact: (input) => new RevocationArtifactStager(getSecretStore()).stage(input),
    connectionService: integrationConnectionService,
    credentials: {
      set: (key, value, actor) => getSecretStore().set(key, value, actor),
      delete: (key) => getSecretStore().delete(key),
    },
    plugin,
    transport: oauthTransport,
    lease: connectionAuthorizationLease,
    reproject: async (connectionId) => {
      const usage = await integrationConnectionRepository.usage(connectionId)
      for (const squad of usage.squads) {
        await regenerateEnvFileForSquad(squad.id)
        eventEmitter.emit('integration.projection-invalidated', {
          squadId: squad.id,
          providerKey: plugin.key,
        })
      }
    },
  })
  await authorizer.install({ intent: state, exchange, userId })
  // Turn commit signing on for the account just connected. Best-effort: the
  // install already committed, and the card offers "Turn on" if this fails.
  if (plugin.key === 'github')
    await githubCommitSigning.enableUndecided(userId).catch((error: Error) => {
      log.warn(`GitHub commit signing setup failed: ${error.message}`)
    })
  // Channel transports read a synchronous snapshot (30s timer refresh otherwise);
  // a managed Slack install should take effect as soon as it lands.
  if (plugin.key === 'slack') await channelConnections.refresh()
}
const browserAuthorizationDependencies: AuthorizationServiceDependencies = {
  states: oauthStates,
  flowReceipts: authorizationFlowReceipts,
  resolvePlugin: (providerKey) => integrationRegistry.plugin(providerKey),
  transport: oauthTransport,
  callbackUrl: resolveIntegrationOAuthCallbackUrl,
  installGrant: installOAuthGrant,
  audit: integrationAuditRecorder,
}
const deviceAuthorizationDependencies: DeviceAuthorizationDependencies = {
  repository: new DbDeviceAuthorizationRepository(),
  receipts: authorizationFlowReceipts,
  client: new GitHubOAuthClient(),
  lease: connectionAuthorizationLease,
  requireLocal() {
    if (resolveOAuthAuthority() !== 'local') throw new AuthorizationFlowError('client_authority_mismatch')
  },
  resolveClient: () => resolveGitHubAppCredentials(getSecretStore())?.clientBinding,
  install: ({ state, userId, grant }) =>
    installOAuthGrant({
      plugin: integrationRegistry.plugin('github')!,
      state,
      userId,
      exchange: async () => grant,
    }),
}
const githubIdentityAuthorization = new GitHubIdentityAuthorization({
  authorization: browserAuthorizationDependencies,
  device: deviceAuthorizationDependencies,
  finalizer: new GitHubPersonalOAuthFinalizer({
    secrets: getSecretStore(),
    receipts: authorizationFlowReceipts,
    client: new GitHubOAuthClient(),
    lease: connectionAuthorizationLease,
  }),
  configuration: () => {
    const authority = resolveOAuthAuthority()
    if (authority === 'platform_broker') {
      let configured = false
      try {
        requireBrokerConfig()
        configured = true
      } catch {
        /* No local fallback. */
      }
      return { authority, configured, mode: 'browser' }
    }
    const app = resolveGitHubAppCredentials(getSecretStore())
    return { authority, configured: Boolean(app), mode: app?.clientSecret ? 'browser' : 'device' }
  },
  initializeIntegrationDefaults,
})
const linearIdentityAuthorization = new LinearIdentityAuthorization({
  authorization: browserAuthorizationDependencies,
  transport: oauthTransport,
})
/** Linking a person's Linear account; the routes call it for signed-in users only. */
export const linearIdentityRoutesService = {
  get: (userId: string) => linearIdentityAuthorization.get(userId),
  start: (userId: string, returnTo: string) => linearIdentityAuthorization.start({ userId, returnTo }),
  unlink: (userId: string, organizationId?: string) => linearIdentityAuthorization.unlink(userId, organizationId),
}
const isLinearIdentityFlow = async (userId: string, source: LinearIdentitySource) =>
  (await resolveStoredLinearPurpose({ userId, source })) === 'linear_identity'
export const integrationAuthorizationService = githubIdentityAuthorization.integrationAuthorization
export const integrationDeviceAuthorizationService = githubIdentityAuthorization.integrationDevice
export const githubIdentityRoutesService = githubIdentityAuthorization.personal
const githubPrWatchPolicy = new GitHubPrWatchPolicy({
  resolveConnection: async (squadId, connectionId) =>
    (await resolveGitHubConnection(squadId, connectionId))?.connection,
  listWorkStreams: listGitHubPrWorkStreamCandidates,
  listSquads: listGitHubTriggerSquads,
  lastRealDeliveries: getLastRealWebhookDeliveriesForRepos,
  lastRelayDeliveries: getLastGitHubRelayDeliveries,
  expandRepositories: expandGitHubRepositories,
  gap: githubWebhookGap,
  listRepositoryInterests: () =>
    discoverGitHubRelayInterests({
      listWorkStreams: listGitHubPrWorkStreamCandidates,
      listSquads: listGitHubTriggerSquads,
      resolveConnection: async (squadId, connectionId) =>
        (await resolveGitHubConnection(squadId, connectionId))?.connection,
      expandRepositories: expandGitHubRepositories,
    }),
})
const observedPollingSquads = new WeakMap<object, string[]>()
export const integrationEventPollingRuntime = new EventPollingRunner({
  listWatches: () => githubPrWatchPolicy.listWatches(),
  cursorStore: new DbEventPollingCursorStore(),
  onCursorSaved: async (watch, previous, next) => {
    notifyPendingPrChecksChanged(watch, previous, next)
    await notifyDeliverySnapshotChanged(watch, previous, next)
    // A scan that ran out of budget continues in the next tick.
    if (watch.catchUpRound !== undefined && !next.pendingScan)
      githubWebhookGap.markDone(watch.resourceKey, watch.catchUpRound)
  },
  dispatchStore: new DbEventPollingDispatchStore(),
  resolveCapability: (watch) =>
    integrationRegistry.capability(watch.providerKey, watch.connection.adapterVersion, 'event_polling'),
  observe: async (event, watch) => {
    const assignment = { connectionId: watch.connection.id, squadId: watch.connection.squadId }
    const handled =
      watch.providerKey === 'github'
        ? await publishPolledGitHubEvent(event, assignment, watch.catchUpRound !== undefined)
        : await publishIntegrationOutputs(watch.providerKey, event, { kind: 'connection', ...assignment })
    observedPollingSquads.set(event, handled)
    // Without webhooks, a polled push is what says that the commit's checks start over.
    if (watch.providerKey === 'github') await nudgeGitHubChecks(event)
  },
  dispatch: (event, watch) =>
    dispatchVerifiedWebhookEvent(watch.providerKey, event, {
      skipOutputs: true,
      handledSquadIds: observedPollingSquads.get(event),
    }),
  extractDispatchFact: extractGitHubDispatchFact,
  validateCompletedDispatch: validateGitHubDispatchFact,
  onCompletedDispatch: async (dispatch, watch) => {
    await materializeGitHubDispatch(dispatch.activityId, watch.connection.squadId)
  },
  onError: (error, watch) => {
    log.error(`Polling failed for ${watch.providerKey}:${watch.resourceKey}`, error)
  },
  // Forty requests per 30-second scan stay below 5,000/hour. Every REST page
  // and optional delivery aggregate request consumes the same bounded budget.
  maxResourcesPerTick: 8,
  maxBudgetUnitsPerTick: 40,
})
export const integrationConnectionService = new IntegrationConnectionService({
  prepareRemoval: async (connection, credential) => {
    if (connection.providerKey !== 'github') return undefined
    // Refresh rotates (and invalidates) the token, possibly in another process: read the latest.
    await getSecretStore()
      .refreshKey(connection.credentialRef)
      .catch(() => {})
    const latest = getSecretStore().get(connection.credentialRef) ?? credential
    let accessToken: string | undefined
    try {
      accessToken = latest ? parseOAuthCredential(latest).accessToken : undefined
    } catch {
      accessToken = undefined
    }
    return githubCommitSigning.prepareRemoval(connection.id, accessToken)
  },
  repository: integrationConnectionRepository,
  assignments: integrationConnectionRepository,
  credentials: {
    get: (key) => getSecretStore().get(key),
    set: (key, value, actor) => getSecretStore().set(key, value, actor),
    delete: (key) => getSecretStore().delete(key),
  },
  resolveProvider: (key, version) => integrationRegistry.require(key, version),
  allowsManualCredential: (key) =>
    key !== 'bigbrain' && integrationRegistry.plugin(key)?.authorization.kind !== 'oauth2',
  offersOAuth: (key) => {
    const plugin = integrationRegistry.plugin(key)
    return plugin !== undefined && pluginOffersOAuth(plugin)
  },
  currentOAuthAuthority: (connection) => oauthFencingAuthority(connection, resolveOAuthAuthority()),
  operatorAlert: sendOAuthControlPlaneAlert,
  authorizationLease: connectionAuthorizationLease,
  refreshAvailable: (connection, raw) => {
    const source = integrationRegistry.plugin(connection.providerKey)
    const plugin = source && connectionOAuthView(source, connection)
    if (!plugin) return undefined
    if (!raw || !plugin.lifecycle.refresh) return false
    try {
      return parseOAuthCredential(raw).refreshToken !== null
    } catch {
      return false
    }
  },
  refreshAuthenticationFailure: (connectionId) =>
    integrationRefreshService.refresh(connectionId, 'authentication_failure'),
  safeConfiguration: (key, configuration) => {
    const plugin = integrationRegistry.plugin(key)
    return plugin
      ? plugin.connection.safeConfiguration(plugin.connection.parseConfiguration(configuration))
      : configuration
  },
  requiresRemoteRevocation: (connection) =>
    connectionRequiresRemoteRevocation(integrationRegistry.plugin(connection.providerKey), connection),
  sharedAccess: async (connection, credential) => {
    const source = integrationRegistry.plugin(connection.providerKey)
    const plugin = source && connectionOAuthView(source, connection)
    if (!plugin) return undefined
    return findSharedAccess({
      connection,
      credential,
      connections: await integrationConnectionRepository.list(connection.providerKey),
      credentials: getSecretStore(),
      installation: (configuration) =>
        plugin.authorization.installation?.(plugin.connection.parseConfiguration(configuration)) ?? null,
    })
  },
  deproject: async ({ squadIds, providerKey }) => {
    for (const squadId of squadIds) {
      await regenerateEnvFileForSquad(squadId)
      eventEmitter.emit('integration.projection-invalidated', { squadId, providerKey })
    }
  },
  audit: integrationAuditRecorder,
})

async function initializeProviderDefaults() {
  await importLegacyLinearCredential(getSecretStore())
  await initializeChannelIntegrationStates()
  await importLegacyDeploymentCredentials(getSecretStore())
  await initializeGoogleCloudIntegrationState()
  await initializeOpenAIServicesState()
  await initializePushIntegrationStates()
  await initializeGitHubDefault()
}

/** Initialization seams isolate provider bootstrap from per-squad filesystem reconciliation. */
export async function initializeIntegrationDefaults(
  dependencies: {
    initializeProviders?: () => Promise<void>
    reconcileSquads?: () => Promise<string[]>
  } = {}
) {
  await (dependencies.initializeProviders ?? initializeProviderDefaults)()
  for (const squadId of await (dependencies.reconcileSquads ?? (() => reconcileIntegrationSquads('github')))()) {
    await regenerateEnvFileForSquad(squadId)
    eventEmitter.emit('integration.projection-invalidated', { squadId, providerKey: 'github' })
  }
}

/** Human lifecycle for managed shared vaults; its access fence disables (never deletes) the
 * vault's read connection even while squads still have it assigned. */
export const managedVaultService = createManagedVaultService({
  // Only constructed into a process; it spawns the root helper only on a managed deployment.
  hostClient: createManagedHostClient(),
  disableConnection: (id, actor) => integrationConnectionService.disable(id, actor, true),
  usage: (id) => integrationConnectionRepository.usage(id),
  readConnection: async (id) => {
    const connection = await integrationConnectionRepository.get(id)
    if (!connection) return null
    return {
      enabled: connection.enabled,
      lastErrorCode: connection.enabled ? null : connection.lastErrorCode,
      disabledByPerson: !connection.enabled && (await connectionDisabledByPerson(id)),
    }
  },
})

/** Managed shared vaults: setup derives from the vaults, not from the generic connection pool. */
async function managedBigbrainCatalogSetup() {
  const vaults = await managedVaultStore.list()
  return managedBigbrainSetupStatus(
    await Promise.all(
      vaults.map(async (vault) => ({
        state: vault.state,
        readAccess: vault.readAccess,
        connectionEnabled: vault.connectionId
          ? ((await integrationConnectionRepository.get(vault.connectionId))?.enabled ?? null)
          : null,
        squadCount: vault.connectionId
          ? (await integrationConnectionRepository.usage(vault.connectionId)).squadCount
          : 0,
        syncFailed: vault.readSyncErrorCode !== null,
      }))
    )
  )
}

export const integrationRoutesService = Object.assign(integrationConnectionService, {
  localBigbrain: new BigbrainLocalConnections(new BigbrainBindings(), integrationConnectionService),
  localBigbrainSetup: new BigbrainLocalSetup(
    new BigbrainBindings(),
    integrationConnectionService,
    integrationConnectionRepository
  ),
  catalog: () =>
    Promise.all(
      [
        ...integrationRegistry.catalog(),
        googleCloudIntegrationCatalog,
        ...pushIntegrationCatalog,
        openAIServicesIntegrationCatalog,
      ].map(async (entry) => ({
        ...entry,
        enabled: await isIntegrationEnabled(entry.key),
        setup: isChannelIntegration(entry.key)
          ? (await getChannelIntegrationSettings(entry.key)).setup
          : isPushIntegration(entry.key)
            ? credentialSetupStatus(getPushIntegrationSettings(entry.key).fields)
            : isManagedBigbrainProvider(entry.key)
              ? await managedBigbrainCatalogSetup()
              : entry.key === 'google-cloud'
                ? credentialSetupStatus(getGoogleCloudIntegrationSettings().fields)
                : entry.key === 'openai-services'
                  ? credentialSetupStatus(getOpenAIServicesSettings().fields)
                  : withRoutingIssues(
                      connectionSetupStatus(
                        (await integrationConnectionRepository.list(entry.key)).map((connection) => ({
                          ...connection,
                          credentialConfigured: !!getSecretStore().get(connection.credentialRef)?.trim(),
                        }))
                      ),
                      entry.key === 'linear'
                        ? await (await import('./linear/team-access')).linearTeamAccessSetupIssues()
                        : entry.key === 'github'
                          ? webhookDeliveryIssues(await webhookDeliveryHealth('github'))
                          : []
                    ),
      }))
    ),
  async setEnabled(providerKey: string, enabled: boolean, actor: string) {
    if (isPushIntegration(providerKey)) return setPushIntegrationEnabled(providerKey, enabled, actor)
    if (providerKey === 'openai-services') return setOpenAIServicesEnabled(enabled, actor)
    if (providerKey === 'google-cloud') return setGoogleCloudIntegrationEnabled(enabled, actor)
    if (isChannelIntegration(providerKey)) {
      await getSettingsStore().set(`__integration-enabled:${providerKey}`, String(enabled), actor)
      return { enabled }
    }
    if (!integrationRegistry.plugin(providerKey)) throw new Error('Unknown integration')
    const squadIds = await setIntegrationEnabled(providerKey, enabled, actor)
    for (const squadId of squadIds) {
      eventEmitter.emit('integration.projection-invalidated', { squadId, providerKey })
      await regenerateEnvFileForSquad(squadId)
    }
    return { enabled }
  },
  refresh: (connectionId: string) => integrationRefreshService.refresh(connectionId, 'explicit'),
  async setDefault(providerKey: string, connectionId: string) {
    await setGlobalIntegrationDefault(providerKey, connectionId)
    for (const squadId of await reconcileIntegrationSquads(providerKey)) {
      await regenerateEnvFileForSquad(squadId)
      eventEmitter.emit('integration.projection-invalidated', { squadId, providerKey })
    }
  },
  async list(providerKey: string) {
    const defaultId = await globalIntegrationDefault(providerKey)
    return Promise.all(
      (await integrationConnectionRepository.list(providerKey)).map(async (row) => ({
        ...(await integrationConnectionService.safeView(row)),
        isGlobalDefault: row.id === defaultId,
        ...(await githubCommitSigningView(row)),
      }))
    )
  },
  async get(id: string) {
    const row = await integrationConnectionRepository.get(id)
    return row
      ? { ...(await integrationConnectionService.safeView(row)), ...(await githubCommitSigningView(row, true)) }
      : null
  },
  providerFor: (id: string) => integrationConnectionRepository.providerFor(id),
  githubCommitSigning: (id: string) => githubCommitSigning.status(id),
  setGitHubCommitSigning: (id: string, enabled: boolean, actor: string) =>
    enabled ? githubCommitSigning.enable(id, actor) : githubCommitSigning.disable(id, actor),
  async githubRepositoryAccess(id: string) {
    const resolved = await resolveInstanceGitHubConnection(id)
    if (!resolved) return null
    const configuration = parseGitHubConfiguration(resolved.connection.configuration)
    return checkGitHubRepositoryAccess(resolved.credential.accessToken, configuration.login)
  },
  serviceSettings: {
    get: (provider: string) =>
      isPushIntegration(provider)
        ? getPushIntegrationSettings(provider)
        : provider === 'openai-services'
          ? getOpenAIServicesSettings()
          : getGoogleCloudIntegrationSettings(),
    configure: (provider: string, input: unknown, actor: string) =>
      isPushIntegration(provider)
        ? configurePushIntegration(provider, input, actor)
        : provider === 'openai-services'
          ? configureOpenAIServices(input, actor)
          : configureGoogleCloudIntegration(input, actor),
  },
  channelSettings: {
    get: getChannelIntegrationSettings,
    configure: configureChannelIntegration,
    manifest: () => slackAppManifest(),
    initializeChannelIntegrationStates,
  },
  linearWebhook: {
    get: () => getLinearWebhookSettings(getSecretStore()),
    configure: (input: unknown, actor: string) => configureLinearWebhook(input, getSecretStore(), actor),
  },
  githubWebhook: {
    get: () => getGitHubWebhookSettings(getSecretStore()),
    configure: (input: unknown, actor: string) => configureGitHubWebhook(input, getSecretStore(), actor),
  },
  oauthApp: {
    get: (providerKey: string) =>
      getOAuthAppSettings(providerKey, getSecretStore(), resolveIntegrationOAuthCallbackUrl(providerKey)),
    configure: (providerKey: string, input: unknown, actor: string) =>
      configureOAuthApp(providerKey, input, getSecretStore(), actor, resolveIntegrationOAuthCallbackUrl(providerKey)),
  },
  authorization: {
    async start(input: { providerKey: string; userId: string; returnTo: string; connectionId?: string }) {
      const connection = input.connectionId ? await integrationConnectionRepository.get(input.connectionId) : null
      if (input.connectionId && (!connection || connection.providerKey !== input.providerKey)) {
        throw new AuthorizationFlowError('invalid_reconnect_target')
      }
      if (
        input.providerKey === 'github' &&
        resolveOAuthAuthority() === 'local' &&
        !resolveGitHubAppCredentials(getSecretStore())?.clientSecret
      ) {
        return integrationDeviceAuthorizationService.start({
          userId: input.userId,
          returnTo: input.returnTo,
          ...(connection ? { connectionId: connection.id, expectedMaterialRevision: connection.materialRevision } : {}),
        })
      }
      return integrationAuthorizationService.start({
        providerKey: input.providerKey,
        userId: input.userId,
        returnTo: input.returnTo,
        intent: connection
          ? {
              kind: 'reconnect',
              connectionId: connection.id,
              expectedMaterialRevision: connection.materialRevision,
            }
          : { kind: 'connect' },
      })
    },
    ...githubIdentityAuthorization.common,
    resolveProvider: resolveAuthorizationFlowProvider,
    // A Linear account-linking flow finishes through its own finalizer and never installs a connection.
    async resolvePurpose(input: Parameters<NonNullable<typeof githubIdentityAuthorization.common.resolvePurpose>>[0]) {
      if (input.providerKey === 'linear') return resolveStoredLinearPurpose(input)
      return githubIdentityAuthorization.common.resolvePurpose!(input)
    },
    async callback(input: Parameters<typeof githubIdentityAuthorization.common.callback>[0]) {
      if (
        input.providerKey === 'linear' &&
        (await isLinearIdentityFlow(input.userId, { kind: 'callback', state: input.state }))
      )
        return linearIdentityAuthorization.callback(input)
      return githubIdentityAuthorization.common.callback(input)
    },
    async complete(input: Parameters<typeof githubIdentityAuthorization.common.complete>[0]) {
      if (
        input.providerKey === 'linear' &&
        (await isLinearIdentityFlow(input.userId, { kind: 'complete', localFlowId: input.localFlowId }))
      )
        return linearIdentityAuthorization.complete(input)
      return githubIdentityAuthorization.common.complete(input)
    },
  },
})

function hasSandboxProjection(providerKey: string): boolean {
  const plugin = integrationRegistry.plugin(providerKey)
  if (!plugin) return false
  const projection = plugin.sandbox
  return [
    projection.packages,
    projection.setupSteps,
    projection.initHooks,
    projection.readiness,
    projection.skills,
    projection.extensions,
    projection.protectedBindings,
  ].some((entries) => entries.length > 0)
}

const linearTeamDirectory = createLinearTeamDirectory({
  listAttached: (squadId) => integrationConnectionRepository.listAssigned(squadId, 'linear'),
  authorize: (connection) => usableLinearConnection(connection, new Date()),
})

const listLinearTeams = (squadId: string) => linearTeamDirectory.list(squadId)

/** A squad metadata write's `linear` routes with every team key or ID resolved to the team ID. */
export async function resolveSquadLinearRoutes(squadId: string, routes: unknown): Promise<unknown> {
  const { resolveSquadLinearTeamRoutes } = await import('./linear/team-route-store')
  return resolveSquadLinearTeamRoutes(squadId, routes, listLinearTeams)
}

/** A squad metadata write's Linear event rules with every team filter key or ID resolved to the team ID. */
export async function resolveSquadLinearEventRules(squadId: string, rules: unknown): Promise<unknown> {
  const { resolveSquadLinearEventRuleTeams } = await import('./linear/team-route-store')
  return resolveSquadLinearEventRuleTeams(squadId, rules, listLinearTeams)
}

/**
 * Rewrites Linear team keys still stored in squad routes and event-rule team filters to team IDs.
 * Run once per api start, after the integration runtime is ready; failures are logged per squad.
 */
export async function reconcileStoredLinearTeamKeys(): Promise<number> {
  const { reconcileStoredLinearTeamKeys: reconcile } = await import('./linear/team-route-store')
  return reconcile(listLinearTeams, (squadId, error) =>
    log.warn(`Could not resolve stored Linear team keys for squad ${squadId}:`, error)
  )
}

/** After a Linear connection is attached, team keys the squad stored without one can be resolved. */
async function reconcileLinearTeamKeysAfterAttach(squadId: string): Promise<void> {
  const { reconcileSquadLinearTeamRoutes } = await import('./linear/team-route-store')
  // The attachment already succeeded; a Linear failure leaves the keys for setup status to name.
  await reconcileSquadLinearTeamRoutes(squadId, listLinearTeams).catch((error) =>
    log.warn(`Could not resolve stored Linear team keys for squad ${squadId}:`, error)
  )
}

export const squadIntegrationRoutesService = {
  linearTeams: listLinearTeams,
  signGitObject: (squadId: string, agentId: string, payload: Buffer) =>
    githubCommitSigning.sign({ squadId, agentId, payload }),
  async configureScope(squadId: string, providerKey: string, input: { enabled?: boolean; inheritDefault?: boolean }) {
    const scope = await reconcileSquadIntegration(squadId, providerKey, input)
    await regenerateEnvFileForSquad(squadId)
    eventEmitter.emit('integration.projection-invalidated', { squadId, providerKey })
    return scope
  },
  executionVariableNames: () => executionVariableNames(integrationRegistry.plugins()),
  async executionEnvironment(
    squadId: string,
    providerKey: string,
    connectionId?: string
  ): Promise<Record<string, string> | null> {
    return new IntegrationExecutionService({
      plugins: integrationRegistry.plugins(),
      assignments: integrationConnectionRepository,
      readCredential: async (reference) => {
        const store = getSecretStore()
        await store.refreshKey(reference)
        return store.get(reference)
      },
      authority: resolveOAuthAuthority,
    }).environment(squadId, providerKey, connectionId)
  },
  /** `audience: 'assigned'` (managed shared vaults, ordinary squad readers): only this squad's
   * attached connections, never the global pool's names or state. Managed shared vaults list only
   * connections of live vaults: a deleted vault's attachment is kept (a restore brings it back)
   * but hidden, since no agent can read through it. */
  async selection(squadId: string, providerKey: string, options: { audience?: 'manager' | 'assigned' } = {}) {
    const scope = await reconcileSquadIntegration(squadId, providerKey)
    const assignedOnly = options.audience === 'assigned'
    const [assignedDefault, pool, projection, assigned, live] = await Promise.all([
      integrationConnectionRepository.getAssigned(squadId, providerKey),
      assignedOnly ? Promise.resolve(null) : integrationConnectionRepository.listPoolSummaries(providerKey),
      integrationProjectionStateRepository.get(squadId, providerKey),
      integrationConnectionRepository.listAssigned(squadId, providerKey),
      isManagedBigbrainProvider(providerKey) ? managedVaultStore.liveConnectionIds() : Promise.resolve(null),
    ])
    const isShown = (row: { id: string }) => !live || live.has(row.id)
    const shown = <T extends { id: string }>(rows: readonly T[]): T[] => rows.filter(isShown)
    const assignment = assignedDefault && isShown(assignedDefault) ? assignedDefault : null
    const attached = shown(assigned)
    const connections =
      (pool && shown(pool)) ??
      attached.map((row) => ({
        id: row.id,
        providerKey: row.providerKey,
        displayName: row.displayName,
        enabled: row.enabled,
        healthState: row.healthState,
      }))
    return {
      providerKey,
      scope,
      assignment,
      attached,
      connections,
      ...(providerKey === 'github' ? { commitSigning: await githubCommitSigning.squadSummary(squadId) } : {}),
      ...(hasSandboxProjection(providerKey)
        ? {
            projection:
              assignment?.authState === 'reauthorization_required'
                ? { status: 'reconnect_required' as const, lastErrorCode: assignment.lastErrorCode }
                : assignment?.authState === 'invalid'
                  ? { status: 'degraded' as const, lastErrorCode: assignment.lastErrorCode }
                  : projection
                    ? { status: projection.status, lastErrorCode: projection.lastErrorCode }
                    : null,
          }
        : {}),
    }
  },
  async assign(
    squadId: string,
    providerKey: string,
    connectionId: string,
    actor?: import('./connection-repository').IntegrationAssignmentActor,
    makeDefault = true
  ) {
    // Managed shared vaults: several per squad, each selected explicitly; never a squad default.
    const shared = isManagedBigbrainProvider(providerKey)
    // Only a live vault's connection: a deleted vault's (kept for a restore) is never attachable.
    if (shared && !(await managedVaultStore.liveConnectionIds()).has(connectionId))
      throw new Error('Assignment requires a live shared vault')
    const assignment = await integrationConnectionRepository.assign(squadId, providerKey, connectionId, actor, {
      retainPrevious: providerKey === 'github' || isDeploymentIntegrationKey(providerKey) || shared,
      makeDefault: shared
        ? false
        : providerKey === 'github' || isDeploymentIntegrationKey(providerKey)
          ? makeDefault
          : true,
    })
    await regenerateEnvFileForSquad(squadId)
    eventEmitter.emit('integration.projection-invalidated', { squadId, providerKey })
    if (providerKey === 'linear') await reconcileLinearTeamKeysAfterAttach(squadId)
    return assignment
  },
  async retryProjection(squadId: string, providerKey: string) {
    const assignment = await integrationConnectionRepository.getAssigned(squadId, providerKey)
    if (!assignment || !hasSandboxProjection(providerKey)) throw new Error('Integration projection unavailable')
    await integrationProjectionStateRepository.invalidate({ squadId, providerKey, now: new Date() })
    eventEmitter.emit('integration.projection-invalidated', { squadId, providerKey })
    return { status: 'pending' as const, lastErrorCode: null }
  },
  async unassign(
    squadId: string,
    providerKey: string,
    actor?: import('./connection-repository').IntegrationAssignmentActor,
    connectionId?: string
  ) {
    const removed = await integrationConnectionRepository.unassign(squadId, providerKey, actor, connectionId)
    if (removed) {
      await regenerateEnvFileForSquad(squadId)
      eventEmitter.emit('integration.projection-invalidated', { squadId, providerKey })
    }
    return removed
  },
}

export const integrationRevalidationWorker = new IntegrationRevalidationWorker(
  integrationConnectionRepository,
  integrationConnectionService
)
