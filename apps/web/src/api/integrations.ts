import type {
  IntegrationAuthorizationStart,
  IntegrationDeviceAuthorizationStatus,
  GitHubCommitSigningStatus,
  GitHubGhcrSettings,
  GitHubGhcrUpdate,
  GitHubSquadCommitSigning,
  GitHubRepositoryAccess,
  LinearTeamDirectory,
} from '@ficus/shared'
import { apiFetch } from './client'

type ApiFetcher = <T>(path: string, init?: RequestInit) => Promise<T>

export const getGitHubRepositoryAccess = (connectionId: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<GitHubRepositoryAccess>(`/integrations/connections/${connectionId}/github-repository-access`)

export const getGitHubCommitSigning = (connectionId: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<GitHubCommitSigningStatus>(`/integrations/connections/${connectionId}/github-commit-signing`)

/** Turn commit signing on (registers a key on the GitHub account) or off (removes it). */
export const setGitHubCommitSigning = (connectionId: string, enabled: boolean, fetcher: ApiFetcher = apiFetch) =>
  fetcher<GitHubCommitSigningStatus>(`/integrations/connections/${connectionId}/github-commit-signing`, {
    method: 'POST',
    body: JSON.stringify({ enabled }),
  })

const githubGhcrPath = (connectionId: string) => `/integrations/connections/${encodeURIComponent(connectionId)}/ghcr`

export const getGitHubGhcrSettings = (connectionId: string) =>
  apiFetch<GitHubGhcrSettings>(githubGhcrPath(connectionId))

export const updateGitHubGhcrSettings = (connectionId: string, update: GitHubGhcrUpdate) =>
  apiFetch<GitHubGhcrSettings>(githubGhcrPath(connectionId), { method: 'PATCH', body: JSON.stringify(update) })

export type IntegrationConnectionHealthState = 'unknown' | 'healthy' | 'degraded' | 'unreachable'

export interface IntegrationConnectionSummary {
  id: string
  providerKey: string
  displayName: string
  enabled: boolean
  healthState: IntegrationConnectionHealthState
}

export interface IntegrationConnection extends IntegrationConnectionSummary {
  isGlobalDefault?: boolean
  adapterVersion: number
  configuration: {
    version: 1 | 2
    accountId?: string
    bindingId?: string
    bindingFingerprint?: string
    vaultPath?: string
    executablePath?: string
    workspaceId?: string
    workspaceName?: string | null
    workspaceIcon?: string | null
    login?: string
    userId?: number
    botId?: string
    /** Linear agent app connections only. */
    mode?: 'app'
    organizationId?: string
    organizationName?: string
    organizationUrlKey?: string
    appUserId?: string
    appUserName?: string
    /** App scopes the connection lacks; non-empty means an admin must reconnect to grant them. */
    missingScopes?: string[]
  }
  credentialConfigured: boolean
  refreshAvailable?: boolean
  authState: 'pending' | 'authenticated' | 'invalid' | 'reauthorization_required'
  grantedScopes: string[]
  validatedAt: string | null
  validationExpiresAt: string | null
  lastErrorCode: string | null
  /** Set when the hosted event relay refused this connection revision for good. */
  relaySubscribeErrorCode?: string
  usage: {
    squadCount: number
    squads: { id: string; name: string }[]
  }
}

export interface IntegrationCatalogItem {
  availability?: { available: boolean; reason?: string }
  setup?: { state: 'configured' | 'needs_setup' | 'needs_attention'; issues: string[] }
  connectionMode?: 'local' | 'managed' | 'credential' | 'oauth2' | 'channel' | 'service'

  enabled?: boolean
  key: string
  label: string
  description: string
  capabilities: string[]
  assignable: boolean
  authorization: { kind: string }
}

export const listIntegrationCatalog = (fetcher: ApiFetcher = apiFetch) =>
  fetcher<{ integrations: IntegrationCatalogItem[] }>('/integrations/catalog')

export const setIntegrationEnabled = (provider: string, enabled: boolean, fetcher: ApiFetcher = apiFetch) =>
  fetcher<{ enabled: boolean }>(`/integrations/providers/${provider}/enabled`, {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  })

export interface OAuthAppSettings {
  authorizationMode?: 'browser' | 'device'
  authority: 'local' | 'platform_broker'
  configured: boolean
  clientId: string | null
  callbackUrl: string
  /** Linear on a self-hosted instance: the URL for the OAuth application's webhook. */
  webhookUrl?: string
  requiredCapabilities: string[]
}

export const getIntegrationOAuthApp = (provider: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<OAuthAppSettings>(`/integrations/providers/${provider}/oauth-app`)

export const configureIntegrationOAuthApp = (
  provider: string,
  input:
    | { clientId: string; clientSecret?: string; webhookSecret?: string; capabilitiesAcknowledged: true }
    | { useDefault: true },
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<OAuthAppSettings>(`/integrations/providers/${provider}/oauth-app`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })

export const startIntegrationAuthorization = (
  provider: string,
  body: { returnTo: string; connectionId?: string },
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<IntegrationAuthorizationStart>(`/integrations/providers/${provider}/authorization/start`, {
    method: 'POST',
    body: JSON.stringify(body),
  })

export const pollIntegrationDeviceAuthorization = (id: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<IntegrationDeviceAuthorizationStatus>(`/integrations/providers/github/authorization/device/${id}/poll`, {
    method: 'POST',
  })

export const cancelIntegrationDeviceAuthorization = (id: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<void>(`/integrations/providers/github/authorization/device/${id}/cancel`, { method: 'POST' })

export const callbackIntegrationAuthorization = (
  provider: string,
  body: { state: string; code?: string; denied?: true },
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<{ returnTo: string }>(`/integrations/providers/${provider}/authorization/callback`, {
    method: 'POST',
    body: JSON.stringify(body),
  })

/**
 * The provider that started this callback's flow, from Core's stored flow state. The shared
 * callback page cannot know it locally: a flow started in the Desktop app or another tab returns in
 * a tab that never saw the start.
 */
export const resolveIntegrationAuthorizationProvider = (
  body: { localFlowId: string } | { state: string },
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<{ provider: string }>('/integrations/authorization/provider', {
    method: 'POST',
    body: JSON.stringify(body),
  })

export const completeIntegrationAuthorization = (
  provider: string,
  body: { localFlowId: string; handle: string },
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<{ returnTo: string }>(`/integrations/providers/${provider}/authorization/complete`, {
    method: 'POST',
    body: JSON.stringify(body),
  })

export interface SquadIntegrationSelection {
  scope?: { enabled: boolean; inheritDefault: boolean; globalDefaultId: string | null }
  providerKey: string
  assignment: IntegrationConnectionSummary | null
  connections: IntegrationConnectionSummary[]
  attached?: (IntegrationConnectionSummary & { isDefault: boolean })[]
  /** GitHub only: which attached accounts sign this squad's commits. */
  commitSigning?: GitHubSquadCommitSigning
  /** Linear only: routed team IDs the assigned agent app cannot access. */
  inaccessibleTeamIds?: string[]
  projection?: {
    status: 'pending' | 'installing' | 'ready' | 'degraded' | 'reconnect_required'
    lastErrorCode: string | null
  } | null
}

export const listIntegrationPool = (provider: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<IntegrationConnection[]>(`/integrations/connections?provider=${provider}`)

export interface BigbrainLocalBindings {
  state: 'available' | 'setup_required' | 'unsupported_host' | 'invalid_configuration' | 'binding_unavailable'
  bindings: { id: string; label: string; vaultPath: string; executablePath: string }[]
}
export const getBigbrainLocalBindings = (fetcher: ApiFetcher = apiFetch) =>
  fetcher<BigbrainLocalBindings>('/integrations/providers/bigbrain/local-bindings')
/** Management view of one managed shared BigBrain vault (never credentials or host paths). */
export interface ManagedBigbrainVault {
  vaultId: string
  displayName: string
  /** The vault's owner identity inside BigBrain (`ficus`). Vaults belong to the instance, not a person. */
  ownerHandle: string
  /** Whether owner device links can be created for this vault at all. */
  ownerLinksAvailable: boolean
  state: 'requested' | 'provisioning' | 'ready' | 'degraded' | 'failed' | 'deleting' | 'deleted'
  readAccess: 'pending' | 'active' | 'revoked'
  desiredGeneration: number
  appliedGeneration: number
  upstreamVaultId: string | null
  origin: string | null
  connectionId: string | null
  lastErrorCode: string | null
  retryable: boolean
  /** The host operation still to run, if any (Core records it; the server applies it shortly). */
  pendingAction: 'create' | 'rename' | 'read-revoke' | 'read-reconnect' | 'delete' | null
  /** Whether the most recent server backup included this vault. */
  backup: 'unknown' | 'included' | 'excluded'
  /** Squads attached to this vault (they lose read access if it is deleted). */
  assignedSquads: { id: string; name: string }[]
  /** Ficus's own read connection (null until imported): whether Ficus reads with it right now. */
  readConnection: { enabled: boolean; lastErrorCode: string | null; disabledByPerson: boolean } | null
  /** Safe code of the last failed read-credential synchronization (Ficus retries on its own). */
  readSyncError: string | null
  updatedAt: string
}
/** SECRET: a single-use owner device link. Keep in component state only; never cache or log. */
export interface ManagedBigbrainOwnerInvite {
  inviteUrl: string
  expiresAt: string
}
const MANAGED_VAULTS = '/integrations/providers/bigbrain/shared-vaults'
const vaultPath = (vaultId: string) => `${MANAGED_VAULTS}/${encodeURIComponent(vaultId)}`
export const listManagedBigbrainVaults = (fetcher: ApiFetcher = apiFetch) =>
  fetcher<{ vaults: ManagedBigbrainVault[] }>(MANAGED_VAULTS).then((value) => value.vaults)
/** Squads the caller may attach vaults to (BigBrain manager with that squad's integrations:write). */
export const listManagedBigbrainAttachableSquads = (fetcher: ApiFetcher = apiFetch) =>
  fetcher<{ squads: { id: string; name: string }[] }>(`${MANAGED_VAULTS}/attachable-squads`).then(
    (value) => value.squads
  )
export const createManagedBigbrainVault = (
  input: { requestId: string; displayName: string },
  fetcher: ApiFetcher = apiFetch
) => fetcher<ManagedBigbrainVault>(MANAGED_VAULTS, { method: 'POST', body: JSON.stringify(input) })
export const renameManagedBigbrainVault = (
  vaultId: string,
  input: { requestId: string; expectedGeneration: number; displayName: string },
  fetcher: ApiFetcher = apiFetch
) => fetcher<ManagedBigbrainVault>(vaultPath(vaultId), { method: 'PATCH', body: JSON.stringify(input) })
export const retryManagedBigbrainVault = (
  vaultId: string,
  input: { requestId: string; expectedGeneration: number },
  fetcher: ApiFetcher = apiFetch
) => fetcher<ManagedBigbrainVault>(`${vaultPath(vaultId)}/retry`, { method: 'POST', body: JSON.stringify(input) })
export const setManagedBigbrainReadAccess = (
  vaultId: string,
  input: { requestId: string; expectedGeneration: number; action: 'revoke' | 'reconnect' },
  fetcher: ApiFetcher = apiFetch
) => fetcher<ManagedBigbrainVault>(`${vaultPath(vaultId)}/read-access`, { method: 'POST', body: JSON.stringify(input) })
export const deleteManagedBigbrainVault = (
  vaultId: string,
  input: { requestId: string; expectedGeneration: number; confirmedVaultId: string; confirmedName: string },
  fetcher: ApiFetcher = apiFetch
) => fetcher<ManagedBigbrainVault>(vaultPath(vaultId), { method: 'DELETE', body: JSON.stringify(input) })
/** One member of a managed vault (display fields only). `system` members are never editable. */
export interface ManagedBigbrainMember {
  handle: string
  displayName: string
  role: 'owner' | 'member'
  access: 'read' | 'write' | 'none'
  /** `pending`: added by email in the BigBrain app, not signed in yet. */
  status: 'active' | 'pending' | 'removed'
  createdAt: string | null
  system: 'owner' | 'reader' | null
  editable: boolean
}
export type ManagedBigbrainMemberAccess = 'read' | 'write'
/** A pending member invitation, without its link. */
export interface ManagedBigbrainPendingInvite {
  inviteId: string
  displayName: string
  access: ManagedBigbrainMemberAccess
  expiresAt: string
}
export interface ManagedBigbrainMembers {
  members: ManagedBigbrainMember[]
  invites: ManagedBigbrainPendingInvite[]
  membersTruncated: boolean
  invitesTruncated: boolean
}
/** SECRET: a single-use member invite link. Keep in component state only; never cache or log. */
export interface ManagedBigbrainMemberInvite extends ManagedBigbrainPendingInvite {
  inviteUrl: string
}
type MemberFence = { requestId: string; expectedGeneration: number }
export const listManagedBigbrainMembers = (vaultId: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<ManagedBigbrainMembers>(`${vaultPath(vaultId)}/members`)
export const createManagedBigbrainMemberInvite = (
  vaultId: string,
  input: MemberFence & { displayName: string; access: ManagedBigbrainMemberAccess },
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<ManagedBigbrainMemberInvite>(`${vaultPath(vaultId)}/invites`, { method: 'POST', body: JSON.stringify(input) })
export const cancelManagedBigbrainMemberInvite = (
  vaultId: string,
  inviteId: string,
  input: MemberFence,
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<{ inviteId: string; cancelled: true }>(
    `${vaultPath(vaultId)}/invites/${encodeURIComponent(inviteId)}/cancel`,
    { method: 'POST', body: JSON.stringify(input) }
  )
export const setManagedBigbrainMemberAccess = (
  vaultId: string,
  handle: string,
  input: MemberFence & { access: ManagedBigbrainMemberAccess },
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<ManagedBigbrainMember>(`${vaultPath(vaultId)}/members/${encodeURIComponent(handle)}/access`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
export const removeManagedBigbrainMember = (
  vaultId: string,
  handle: string,
  input: MemberFence,
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<ManagedBigbrainMember>(`${vaultPath(vaultId)}/members/${encodeURIComponent(handle)}/remove`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
export const createManagedBigbrainOwnerInvite = (
  vaultId: string,
  input: { requestId: string; expectedGeneration: number },
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<ManagedBigbrainOwnerInvite>(`${vaultPath(vaultId)}/owner-invite`, {
    method: 'POST',
    body: JSON.stringify(input),
  })

/** One-click local BigBrain setup: what Core detected on its own host (never client paths). */
export interface BigbrainSetupVault {
  id: string
  label: string
  vaultPath: string
  source: 'bigbrain_default' | 'bigbrain_fallback' | 'existing_binding' | 'chosen_folder'
}
export interface BigbrainLocalSetupState {
  state: 'ready' | 'unsupported_host' | 'executable_missing' | 'executable_untrusted'
  reason?: string
  hostPlatform: 'darwin' | 'linux' | 'other'
  executablePath?: string
  vaults: BigbrainSetupVault[]
  bindingsFile: 'none' | 'managed' | 'unmanaged' | 'invalid'
  connectionName: string
  access: readonly string[]
}
export interface BigbrainLocalSetupResult {
  connection: IntegrationConnection
  vault: BigbrainSetupVault
  bindingsFile: 'created' | 'updated' | 'unchanged'
  connectionOutcome: 'created' | 'updated' | 'reused'
  enabled: boolean
}
const LOCAL_SETUP = '/integrations/providers/bigbrain/local-setup'
export const getBigbrainLocalSetup = (fetcher: ApiFetcher = apiFetch) => fetcher<BigbrainLocalSetupState>(LOCAL_SETUP)
export const connectLocalBigbrain = (
  input: ({ vaultId: string } | { vaultPath: string }) & { replaceExisting?: boolean },
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<BigbrainLocalSetupResult>(LOCAL_SETUP, {
    method: 'POST',
    body: JSON.stringify({ ...input, confirmVaultAccess: true }),
  })

export const createLocalBigbrainIntegration = (
  input: { bindingId: string; displayName: string },
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<IntegrationConnection>('/integrations/providers/bigbrain/local-connections', {
    method: 'POST',
    body: JSON.stringify(input),
  })

export const integrationAction = (
  id: string,
  action: 'validate' | 'enable' | 'disable',
  confirmAssigned = false,
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<IntegrationConnection | { enabled: false }>(`/integrations/connections/${id}/${action}`, {
    method: 'POST',
    body: JSON.stringify(action === 'disable' && confirmAssigned ? { confirmAssigned: true } : {}),
  })

export const refreshIntegration = (id: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<{ status: 'refreshed' | 'unchanged' | 'reauthorization_required' | 'degraded' }>(
    `/integrations/connections/${id}/refresh`,
    { method: 'POST' }
  )

/** Core answers with a body only when there is something to say about the removal. */
export interface IntegrationRemoval {
  /** The account that still uses the same access at the provider, which is why it was not revoked there. */
  accessKeptFor?: string
}

export const removeIntegration = (id: string, confirmAssigned = false, fetcher: ApiFetcher = apiFetch) =>
  fetcher<IntegrationRemoval | undefined>(
    `/integrations/connections/${id}${confirmAssigned ? '?confirmAssigned=true' : ''}`,
    { method: 'DELETE' }
  )

export const replaceIntegrationCredential = (
  id: string,
  credential: string,
  confirmAssigned = false,
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<IntegrationConnection>(`/integrations/connections/${id}/credential`, {
    method: 'PUT',
    body: JSON.stringify({ credential, ...(confirmAssigned ? { confirmAssigned: true } : {}) }),
  })

export const getSquadIntegrationSelection = (squadId: string, provider: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<SquadIntegrationSelection>(`/squads/${squadId}/integrations/${provider}`)

/** The Linear teams the squad's attached connections can see; Core calls Linear, never the browser. */
export const getSquadLinearTeams = (squadId: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<LinearTeamDirectory>(`/squads/${squadId}/integrations/linear/teams`)

export const assignIntegration = (
  squadId: string,
  provider: string,
  connectionId: string,
  fetcher: ApiFetcher = apiFetch
) =>
  fetcher<IntegrationConnectionSummary>(`/squads/${squadId}/integrations/${provider}/assignment`, {
    method: 'PUT',
    body: JSON.stringify({ connectionId }),
  })

export const attachIntegration = (squadId: string, provider: string, connectionId: string, makeDefault = false) =>
  apiFetch<IntegrationConnectionSummary>(`/squads/${squadId}/integrations/${provider}/assignment`, {
    method: 'PUT',
    body: JSON.stringify({ connectionId, makeDefault }),
  })
export const detachIntegration = (squadId: string, provider: string, connectionId: string) =>
  apiFetch<void>(
    `/squads/${squadId}/integrations/${provider}/assignment?connectionId=${encodeURIComponent(connectionId)}`,
    { method: 'DELETE' }
  )

export const retryIntegrationProjection = (squadId: string, provider: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<{ projection: { status: 'pending'; lastErrorCode: null } }>(
    `/squads/${squadId}/integrations/${provider}/projection/retry`,
    { method: 'POST' }
  )

export const unassignIntegration = (squadId: string, provider: string, fetcher: ApiFetcher = apiFetch) =>
  fetcher<void>(`/squads/${squadId}/integrations/${provider}/assignment`, { method: 'DELETE' })

export interface GitHubWebhookSettings {
  configured: boolean
  webhookUrl: string
}

export const getGitHubWebhookSettings = (fetcher: ApiFetcher = apiFetch) =>
  fetcher<GitHubWebhookSettings>('/integrations/providers/github/webhook')

export const configureGitHubWebhook = (secret: string | null, fetcher: ApiFetcher = apiFetch) =>
  fetcher<GitHubWebhookSettings>('/integrations/providers/github/webhook', {
    method: 'PUT',
    body: JSON.stringify({ secret }),
  })

export const setIntegrationDefault = (provider: string, connectionId: string) =>
  apiFetch(`/integrations/providers/${provider}/default`, { method: 'PUT', body: JSON.stringify({ connectionId }) })
export const configureSquadIntegration = (
  squadId: string,
  provider: string,
  input: { enabled?: boolean; inheritDefault?: boolean }
) => apiFetch(`/squads/${squadId}/integrations/${provider}/scope`, { method: 'PUT', body: JSON.stringify(input) })

export const createLinearIntegration = (body: { displayName: string; credential: string }) =>
  apiFetch<IntegrationConnection>('/integrations/connections', {
    method: 'POST',
    body: JSON.stringify({ provider: 'linear', configuration: { version: 1 }, ...body }),
  })
export interface LinearWebhookSettings {
  configured: boolean
  webhookUrl: string
}
export const getLinearWebhookSettings = () => apiFetch<LinearWebhookSettings>('/integrations/providers/linear/webhook')
export const configureLinearWebhook = (secret: string | null) =>
  apiFetch<LinearWebhookSettings>('/integrations/providers/linear/webhook', {
    method: 'PUT',
    body: JSON.stringify({ secret }),
  })

export interface ChannelIntegrationSettings {
  fields: {
    key: string
    label: string
    secret: boolean
    multiline?: boolean
    placeholder: string
    configured: boolean
    required?: boolean
    managed?: boolean
    value?: string
  }[]
  /** Channel providers only: what the provider said the saved credential is. */
  identity?: Record<string, string> | null
  connection?: {
    id: string
    source: 'connection' | 'legacy'
    authState: string
    healthState: string
    lastErrorCode: string | null
  } | null
  enabled?: boolean
  setup?: { state: 'configured' | 'needs_setup' | 'needs_attention'; issues: string[] }
  webhook?: { url: string; secretConfigured: boolean; delivery?: 'direct' | 'relay' }
  routing?: { instanceId: string; defaultSquadId: string | null } | null
  routable?: boolean
  guilds?: { id: string; name: string }[]
  /** Slack only: the "Add to Slack" managed-app connection, offered alongside manual entry on hosted instances. */
  managedApp?: {
    available: boolean
    connection: {
      id: string
      authState: string
      healthState: string
      lastErrorCode: string | null
      teamId: string | null
      teamName: string | null
    } | null
    active: boolean
  }
}
export const slackAppManifestUrl = '/api/integrations/providers/slack/channel-settings/manifest'
export const getChannelIntegrationSettings = (provider: string) =>
  apiFetch<ChannelIntegrationSettings>(`/integrations/providers/${provider}/channel-settings`)
export const configureChannelIntegration = (provider: string, fields: Record<string, string | null>) =>
  apiFetch<ChannelIntegrationSettings>(`/integrations/providers/${provider}/channel-settings`, {
    method: 'PUT',
    body: JSON.stringify(fields),
  })

export const getServiceIntegrationSettings = (provider: string) =>
  apiFetch<ChannelIntegrationSettings>(`/integrations/providers/${provider}/service-settings`)
export const configureServiceIntegration = (provider: string, fields: Record<string, string | null>) =>
  apiFetch<ChannelIntegrationSettings>(`/integrations/providers/${provider}/service-settings`, {
    method: 'PUT',
    body: JSON.stringify(fields),
  })

export function getSquadGitAuthorDefaults(squadId: string): Promise<{
  github: { gitUserName: string; gitUserEmail: string; login: string } | null
  defaults: { gitUserName?: string; gitUserEmail?: string }
}> {
  return apiFetch(`/squads/${squadId}/integrations/github/author-defaults`)
}

export const listIntegrationOutputs = () =>
  apiFetch<import('@ficus/shared').IntegrationOutputDescriptor[]>('/integrations/outputs')

export const createDeploymentIntegration = (
  provider: string,
  body: { displayName: string; credential: string; configuration: { version: 1; accountId?: string } }
) =>
  apiFetch<IntegrationConnection>('/integrations/connections', {
    method: 'POST',
    body: JSON.stringify({ provider, ...body }),
  })
