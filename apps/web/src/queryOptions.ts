import { getStreamRing } from './api/stream-ring'
import { getAgentPrivateStatus } from './api/agentPrivate'
import { productFeedbackQueryKeys, publicUrlQueryKeys, serverConnectionQueryKeys } from './queryKeys'
import { getRelayAvailability, getServerConnection } from './api/serverConnection'
import { getPublicAppUrl, getPublicAppUrlStatus, getPhoneReach } from './api/publicUrl'
import { getProductFeedbackStatus } from './api/productFeedback'
import { agentSlotWaitQueryKeys, agentSlotHoldQueryKeys } from './queryKeys'
import { desktopQueryKeys, messageSearchQueryKeys, workStreamActivityQueryKeys } from './queryKeys'
import { desktopBridge, type DesktopNotificationBatch } from './lib/desktop'
import { apiFetch, ApiError } from './api/client'
import { channelLinkQueryKeys } from './queryKeys'
import { getChannelLinks } from './api/channelLinks'
import { listIntegrationOutputs } from './api/integrations'
import { getSquadGitAuthorDefaults } from './api/integrations'
import { feedQueryKeys } from './queryKeys'
import { listDoneWorkStreams } from './api/squads'
import { searchEntities } from './api/search'
import { client } from './api/clientInstance'
import { assistantApi } from './api/assistant'
import { assistantQueryKeys } from './queryKeys'
import { getModelCatalog } from './api/modelCatalog'
import { modelCatalogQueryKeys, publicVoiceQueryKeys } from './queryKeys'
import {
  getPublicVoices,
  getSquadVoice,
  getPublicVoiceGitHubAccounts,
  getPublicVoiceInstanceDefault,
} from './api/publicVoices'
import { infiniteQueryOptions, keepPreviousData, queryOptions } from '@tanstack/react-query'
import { queryKeys, onboardingQueryKeys, integrationQueryKeys, themePresetQueryKeys } from './queryKeys'
import {
  getIdleConsultants,
  getStorageStatus,
  getStorage,
  getStoredFiles,
  getSystemPause,
  getSystemPauseDetails,
} from './api/system'
import {
  getGlobalActivityPresence,
  getSettledActivity,
  getSquadActivityPresence,
  getSquadPeople,
  listGlobalActivity,
} from './api/activity'

// API functions
import {
  listAgents,
  listAgentSummaries,
  getAgentSlotWaits,
  getAgentSlotHolds,
  getAgent,
  getMessage,
  getActiveExecution,
  getAgentContext,
  getAgentSandboxStatus,
  getAgentAwaitingCapacity,
  getAgentSandboxProcesses,
  listAgentScopes,
  getDeliverySuggestion,
} from './api/agents'
import { listAgentTypes } from './api/agentTypes'
import { getModelTiers, getSquadPresets } from './api/config'
import {
  modelTierQueryKeys,
  decisionQueryKeys,
  composerQueryKeys,
  screenshotQueryKeys,
  spendQueryKeys,
} from './queryKeys'
import { screenshotsApi } from './api/screenshots'
import { getDecisionSettings, getDecisionSpend, type DecisionSpendDays } from './api/decisions'
import {
  getSpendBreakdown,
  getSpendCatalogPrices,
  getSpendComparison,
  getSpendSummary,
  type SpendQuery,
} from './api/spend'
import { schedulesApi, type ListSchedulesParams } from './api/schedules'
import { monitorsApi, type ListMonitorsParams } from './api/monitors'
import { getRecommendation, listRecommendations, type ListRecommendationsParams } from './api/recommendations'

import { listPendingActions } from './api/actions'
import { forgetSettledAnswers } from './lib/answeredActions'
import { getArtifactContext, listArtifacts, type ListArtifactsParams } from './api/artifacts'
import {
  getWorkspaceTree,
  getWorkspaceFile,
  getWorkspaceSessions,
  getTerminalSessions,
  getSquadWorkspaceTree,
  getSquadWorkspaceFile,
  getSquadWorkspaceSessions,
  getSquadMemoryTree,
  getSquadMemoryFile,
  getSandboxStatus,
  getSandboxProcesses,
  listLocalDeployments,
} from './api/workspace'
import { listInboundGrants, listOutboundGrants } from './api/grants'
import { searchMemory, type SearchMemoryParams } from './api/memory'
import { getMyInboxUnreadCount, getSystemInboxUnreadCount } from './api/inbox'
import { listSecrets, getGitAuthorDefaults } from './api/secrets'
import { listSettings } from './api/settings'
import {
  getAuthSettings,
  getAuthStatus,
  getCurrentUser,
  getFeedVisit,
  getMyPermissions,
  listMyCredentials,
} from './api/auth'
import { getSeatPricing, getUser, getUserRoles, listUsers, listUserSessions } from './api/users'
import { getRole, listRoles } from './api/roles'
import { listSessions } from './api/sessions'
import { getUpdateSettings, getUpdateStatus } from './api/updates'
import { getVoiceStatus } from './api/voice'
import { inspectDeviceAuthorization, listDevices } from './api/devices'
import {
  getOAuthStatus,
  getOpenRouterRouting,
  listProviderAccounts,
  listProviderAuth,
  listOAuthProviders,
  getClaudeCodeStatus,
  listProviderCatalog,
} from './api/providerAuth'
import { listChannelInstances } from './api/channelInstances'
import { listMachines, getMachine } from './api/machines'
import { signImageUrls } from './api/images'
import {
  getAgentType,
  getAgentTypeTemplateDiff,
  getSquadPreset,
  getSquadPresetTemplateDiff,
  getChannelInstances,
  getChannelInstance,
  getChannelInstanceTemplateDiff,
  getNotificationConfig,
  getNotificationConfigTemplateDiff,
  getMyNotificationPrefs,
  getSkills,
  getSkill,
  getSkillTemplateDiff,
  getSharedPrompts,
  getSharedPrompt,
  getSharedPromptTemplateDiff,
} from './api/config'
import {
  listSquads,
  getSquad,
  getSquadWithRelationships,
  getSquadCreateOptions,
  listSquadAgents,
  listSquadAgentsWithRecent,
  listSquadActivity,
  listActiveWorkStreams,
  listAttentionWorkStreams,
  getWorkStream,
  getWorkStreamMetrics,
  getWorkStreamTracked,
  getWorkStreamSubscription,
  getSquadSubscription,
  getInboxMessages,
  getMemorySyncStatus,
  listSshKeys,
  getSquadStorage,
} from './api/squads'
import { getAgentQuestions, getSquadOpenAgentQuestionCounts } from './api/agentQuestions'
import { getSystemTokens } from './api/systemTokens'
import { getInstanceIdentity, listPeers, getAgentFederationStatus, listAgentAllowRules } from './api/amtp'
import { getOnboardingStatus } from './api/onboarding'
import { listSlotPools } from './api/slots'
import type {
  NormalizedSquadActivityFilters,
  SpendCompareScenario,
  SquadPeopleWindow,
  SquadStorageView,
  StorageSnapshot,
  ThemePresetScope,
} from '@ficus/shared'

/**
 * Centralized query option factories.
 *
 * Each factory pairs a query key with its fetch function, so components
 * only need `useQuery(queries.tasks.list())` instead of repeating both.
 *
 * For invalidation, use `queryKeys` directly — `queryKeys.tasks.all`
 * invalidates every query under that domain via prefix matching.
 */
function storageRemovalPending(data: StorageSnapshot | undefined): boolean {
  return Boolean(
    data?.machines.some((machine) =>
      machine.squads.some((squad) => squad.folders.some((folder) => folder.agent?.removalPending))
    )
  )
}

function squadStorageRemovalPending(data: SquadStorageView | undefined): boolean {
  return Boolean(
    data?.machines.some((machine) => machine.storage.folders.some((folder) => folder.agent?.removalPending))
  )
}

/** Finished work the command center searches locally; older work comes from the server's search. */
export const RECENT_DONE_WORK_STREAMS_LIMIT = 100
/** One page of an agent's finished work in its Work streams panel. */
export const AGENT_DONE_WORK_STREAMS_PAGE = 25
/** The squad preview's completed work for its 7 or 30 day period: the server's largest page. */
export const COMPLETED_WORK_STREAMS_LIMIT = 200
/** Older work the command center adds to a search from the server. */
export const WORK_STREAM_SEARCH_LIMIT = 20

export const queries = {
  desktop: {
    enabled: () =>
      queryOptions({
        queryKey: desktopQueryKeys.enabled(),
        queryFn: () => desktopBridge()?.notificationsEnabled() ?? Promise.resolve(false),
      }),
    notifications: () =>
      queryOptions({
        queryKey: desktopQueryKeys.notifications(),
        queryFn: () => apiFetch<DesktopNotificationBatch>('/push/desktop'),
      }),
  },
  channelLinks: { list: () => queryOptions({ queryKey: channelLinkQueryKeys.all, queryFn: getChannelLinks }) },
  workflows: {
    reviewers: (squadId: string) =>
      queryOptions({
        queryKey: queryKeys.workflows.reviewers(squadId),
        queryFn: () => client.workflows.reviewers(squadId),
      }),
    list: () => queryOptions({ queryKey: queryKeys.workflows.list(), queryFn: client.workflows.list }),
    templateDiff: (id: string) =>
      queryOptions({
        queryKey: queryKeys.workflows.templateDiff(id),
        queryFn: () => client.workflows.templateDiff(id),
      }),
    run: (id: string) =>
      queryOptions({ queryKey: queryKeys.workflows.run(id), queryFn: () => client.workflows.run(id) }),
    /**
     * The Changes snapshot Core computed for a review wait. Polls every 3 seconds while it is being
     * computed and every 30 while an open review is on screen, so a moved head shows up; reading it
     * starts the server's own throttled head check.
     */
    reviewChanges: (workStreamId: string, waitId: string) =>
      queryOptions({
        queryKey: queryKeys.workflows.reviewChanges(workStreamId, waitId),
        queryFn: () => client.workStreams.reviewChanges(workStreamId, waitId),
        refetchInterval: (query) =>
          query.state.data?.status === 'pending' ? 3_000 : query.state.data?.open ? 30_000 : false,
      }),
    /** A handoff file's bytes; attachments never change, so one fetch serves every later view. */
    attachment: (workStreamId: string, attachmentId: string) =>
      queryOptions({
        queryKey: queryKeys.workflowAttachments.file(workStreamId, attachmentId),
        queryFn: ({ signal }) => client.workflows.downloadAttachment(workStreamId, attachmentId, signal),
        staleTime: Infinity,
      }),
    /**
     * A review document's bytes: a handoff file (immutable, fetched once) or a stored-asset reference,
     * which can be removed or revoked, so it is never kept once no view shows it.
     */
    document: (workStreamId: string, document: { id: string; stored: boolean }) =>
      queryOptions<Uint8Array, Error, Uint8Array, readonly string[]>(
        document.stored
          ? {
              queryKey: queryKeys.workStreamAssets.file(workStreamId, document.id),
              queryFn: ({ signal }) => client.workStreams.downloadAssetAttachment(workStreamId, document.id, signal),
              staleTime: 0,
              gcTime: 0,
              retry: false,
            }
          : {
              queryKey: queryKeys.workflowAttachments.file(workStreamId, document.id),
              queryFn: ({ signal }) => client.workflows.downloadAttachment(workStreamId, document.id, signal),
              staleTime: Infinity,
            }
      ),
  },
  themePresets: {
    list: (scope?: ThemePresetScope) =>
      queryOptions({ queryKey: themePresetQueryKeys.list(scope), queryFn: () => client.themePresets.list(scope) }),
  },
  agents: {
    /** Search one conversation's full history, newest first, a page at a time. */
    messageSearch: (agentId: string, query: string) =>
      infiniteQueryOptions({
        queryKey: messageSearchQueryKeys.results(agentId, query),
        enabled: query.length > 0,
        queryFn: ({ pageParam, signal }) =>
          client.agents.searchMessages(agentId, { q: query, limit: 20, cursor: pageParam ?? undefined }, signal),
        initialPageParam: null as string | null,
        getNextPageParam: (last) => last.nextCursor ?? undefined,
        placeholderData: keepPreviousData,
        staleTime: 30_000,
      }),
    slotHolds: (squadId: string, agentId: string) =>
      queryOptions({
        queryKey: agentSlotHoldQueryKeys.agent(squadId, agentId),
        queryFn: () => getAgentSlotHolds(agentId),
        // Optional on older servers. Failure hides only held context, not waits.
        retry: false,
      }),
    slotWaits: (squadId: string, agentId: string) =>
      queryOptions({
        queryKey: agentSlotWaitQueryKeys.agent(squadId, agentId),
        queryFn: () => getAgentSlotWaits(agentId),
        // Lifecycle frames and authenticated reconnects repair this projection.
        // Do not poll or retain the previous agent's data across navigation.
        retry: false,
      }),
    list: (filters?: { agentTypeId?: string; scopeType?: string; scopeId?: string }) =>
      queryOptions({
        queryKey: queryKeys.agents.list(filters),
        queryFn: () => listAgents(filters),
      }),
    /** Every agent as id, type, squad, parent and status: for lists that only place an agent. */
    summaries: (filters?: { live?: boolean }) =>
      queryOptions({
        queryKey: queryKeys.agents.summaries(filters),
        queryFn: () => listAgentSummaries(filters),
      }),
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.agents.detail(id),
        queryFn: () => getAgent(id),
      }),
    /** One chat message in full (an Activity row's "Show more"); messages do not change once written. */
    message: (agentId: string, messageId: string) =>
      queryOptions({
        queryKey: [...queryKeys.agents.all, 'message', agentId, messageId] as const,
        queryFn: () => getMessage(agentId, messageId),
        staleTime: Infinity,
      }),
    activeExecution: (agentId: string) =>
      queryOptions({
        queryKey: queryKeys.agents.activeExecution(agentId),
        queryFn: () => getActiveExecution(agentId),
      }),
    context: (agentId: string) =>
      queryOptions({
        queryKey: queryKeys.agents.context(agentId),
        queryFn: () => getAgentContext(agentId),
      }),
    scopes: (agentId: string) =>
      queryOptions({
        queryKey: queryKeys.agents.scopes(agentId),
        queryFn: () => listAgentScopes(agentId),
      }),
    sandboxProcesses: (agentId: string) =>
      queryOptions({
        queryKey: queryKeys.agents.sandboxProcesses(agentId),
        queryFn: () => getAgentSandboxProcesses(agentId),
      }),
    sandboxStatus: (agentId: string) =>
      queryOptions({
        queryKey: queryKeys.agents.sandboxStatus(agentId),
        queryFn: () => getAgentSandboxStatus(agentId),
      }),
    awaitingCapacity: (agentId: string) =>
      queryOptions({
        queryKey: queryKeys.agents.awaitingCapacity(agentId),
        queryFn: () => getAgentAwaitingCapacity(agentId),
      }),
    children: (parentId: string) =>
      queryOptions({
        queryKey: queryKeys.agents.children(parentId),
        queryFn: () => listAgents({ parentAgentId: parentId }),
      }),
  },

  skills: {
    list: () =>
      queryOptions({
        queryKey: queryKeys.skills.list(),
        queryFn: getSkills,
      }),
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.skills.detail(id),
        queryFn: () => getSkill(id),
      }),
    templateDiff: (id: string) =>
      queryOptions({
        queryKey: queryKeys.skills.templateDiff(id),
        queryFn: () => getSkillTemplateDiff(id),
      }),
  },

  sharedPrompts: {
    list: () =>
      queryOptions({
        queryKey: queryKeys.sharedPrompts.list(),
        queryFn: getSharedPrompts,
      }),
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.sharedPrompts.detail(id),
        queryFn: () => getSharedPrompt(id),
      }),
    templateDiff: (id: string) =>
      queryOptions({
        queryKey: queryKeys.sharedPrompts.templateDiff(id),
        queryFn: () => getSharedPromptTemplateDiff(id),
      }),
  },

  modelTiers: {
    list: () => queryOptions({ queryKey: modelTierQueryKeys.list(), queryFn: getModelTiers }),
  },

  publicVoices: {
    githubAccounts: () =>
      queryOptions({
        queryKey: publicVoiceQueryKeys.githubAccounts(),
        queryFn: getPublicVoiceGitHubAccounts,
        refetchInterval: 30_000,
      }),
    list: () => queryOptions({ queryKey: publicVoiceQueryKeys.list(), queryFn: getPublicVoices }),
    instanceDefault: () =>
      queryOptions({ queryKey: publicVoiceQueryKeys.instanceDefault(), queryFn: getPublicVoiceInstanceDefault }),
    squad: (squadId: string) =>
      queryOptions({ queryKey: publicVoiceQueryKeys.squad(squadId), queryFn: () => getSquadVoice(squadId) }),
  },

  decisions: {
    settings: () => queryOptions({ queryKey: decisionQueryKeys.settings(), queryFn: getDecisionSettings }),
    spend: (days: DecisionSpendDays) =>
      queryOptions({
        queryKey: decisionQueryKeys.spend(days),
        queryFn: () => getDecisionSpend(days),
        staleTime: 60_000,
      }),
  },

  spend: {
    summary: (query: SpendQuery) =>
      queryOptions({
        queryKey: spendQueryKeys.summary(query),
        queryFn: () => getSpendSummary(query),
        staleTime: 60_000,
      }),
    breakdown: (query: Parameters<typeof getSpendBreakdown>[0]) =>
      queryOptions({
        queryKey: spendQueryKeys.breakdown(query),
        queryFn: () => getSpendBreakdown(query),
        staleTime: 60_000,
      }),
    catalogPrices: () =>
      queryOptions({
        queryKey: spendQueryKeys.catalogPrices(),
        queryFn: getSpendCatalogPrices,
        staleTime: 60 * 60_000,
      }),
    comparison: (query: SpendQuery, scenarios: SpendCompareScenario[]) =>
      queryOptions({
        queryKey: spendQueryKeys.comparison(query, scenarios),
        queryFn: () => getSpendComparison(query, scenarios),
        staleTime: 60_000,
      }),
  },

  screenshots: {
    /**
     * A squad's open work streams for the screenshot review card's picker. The card is short-lived,
     * so each one reads them afresh instead of trusting a list from an earlier screenshot.
     */
    workStreams: (squadId: string) =>
      queryOptions({
        queryKey: screenshotQueryKeys.workStreams(squadId),
        queryFn: () => screenshotsApi.workStreams(squadId),
        gcTime: 0,
        retry: false,
      }),
  },

  composer: {
    /**
     * Interrupt or Follow up for a draft written while the agent works. One answer per draft: never
     * refetched on focus or reconnect, and an abandoned draft's request is cancelled.
     */
    deliverySuggestion: (agentId: string, draft: string) =>
      queryOptions({
        queryKey: composerQueryKeys.deliverySuggestion(agentId, draft),
        queryFn: ({ signal }) => getDeliverySuggestion(agentId, draft, signal),
        staleTime: Infinity,
        gcTime: 60_000,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      }),
  },

  agentTypes: {
    list: () =>
      queryOptions({
        queryKey: queryKeys.agentTypes.list(),
        queryFn: listAgentTypes,
      }),
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.agentTypes.detail(id),
        queryFn: () => getAgentType(id),
      }),
    templateDiff: (id: string) =>
      queryOptions({
        queryKey: queryKeys.agentTypes.templateDiff(id),
        queryFn: () => getAgentTypeTemplateDiff(id),
      }),
  },

  schedules: {
    list: (params?: ListSchedulesParams) =>
      queryOptions({
        queryKey: queryKeys.schedules.list(params),
        queryFn: () => schedulesApi.list(params),
        placeholderData: keepPreviousData,
      }),
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.schedules.detail(id),
        queryFn: () => schedulesApi.get(id),
      }),
  },

  monitors: {
    list: (params?: ListMonitorsParams) =>
      queryOptions({
        queryKey: queryKeys.monitors.list({
          agentId: params?.agentId,
          squadId: params?.squadId,
          status: params?.status?.join(','),
        }),
        queryFn: () => monitorsApi.list(params),
      }),
    listForAgent: (agentId: string, params?: Omit<ListMonitorsParams, 'agentId'>) =>
      queries.monitors.list({ ...params, agentId }),
    listForSquad: (squadId: string, params?: Omit<ListMonitorsParams, 'squadId'>) =>
      queries.monitors.list({ ...params, squadId }),
    detail: (id: string) =>
      queryOptions({ queryKey: queryKeys.monitors.detail(id), queryFn: () => monitorsApi.get(id) }),
    logs: (id: string, tail = 100) =>
      queryOptions({ queryKey: queryKeys.monitors.logs(id, tail), queryFn: () => monitorsApi.logs(id, tail) }),
  },

  recommendations: {
    detail: (id: string) =>
      queryOptions({ queryKey: queryKeys.recommendations.detail(id), queryFn: () => getRecommendation(id) }),
    infinite: (filters?: Omit<ListRecommendationsParams, 'cursor'>) =>
      infiniteQueryOptions({
        queryKey: queryKeys.recommendations.infinite(filters),
        queryFn: ({ pageParam }) => listRecommendations({ ...filters, cursor: pageParam ?? undefined }),
        initialPageParam: null as string | null,
        getNextPageParam: (last) => last.nextCursor ?? undefined,
        refetchInterval: 30_000,
        placeholderData: keepPreviousData,
      }),
  },

  actions: {
    pending: () =>
      queryOptions({
        queryKey: queryKeys.actions.pending(),
        // A card answered in this session stays quiet (no arrival highlight) until a fetch shows it gone.
        queryFn: forgetSettledAnswers(() => listPendingActions()),
      }),
  },

  artifacts: {
    list: (params?: ListArtifactsParams) =>
      queryOptions({
        queryKey: queryKeys.artifacts.list(params),
        queryFn: () => listArtifacts(params),
      }),
    context: (agentId: string, artifactId: string) =>
      queryOptions({
        queryKey: queryKeys.artifacts.context(agentId, artifactId),
        queryFn: () => getArtifactContext(agentId, artifactId),
      }),
  },

  workspace: {
    tree: (taskId: string, path: string, depth?: number) =>
      queryOptions({
        queryKey: queryKeys.workspace.tree(taskId, path, depth),
        queryFn: () => getWorkspaceTree(taskId, path, depth ?? 1),
      }),
    file: (taskId: string, filePath: string) =>
      queryOptions({
        queryKey: queryKeys.workspace.file(taskId, filePath),
        queryFn: () => getWorkspaceFile(taskId, filePath),
      }),
    sessions: (taskId: string) =>
      queryOptions({
        queryKey: queryKeys.workspace.sessions(taskId),
        queryFn: () => getWorkspaceSessions(taskId),
      }),
  },

  squadWorkspace: {
    tree: (squadId: string, path: string, depth?: number) =>
      queryOptions({
        queryKey: queryKeys.squads.workspaceTree(squadId, path, depth),
        queryFn: () => getSquadWorkspaceTree(squadId, path, depth ?? 1),
      }),
    file: (squadId: string, filePath: string) =>
      queryOptions({
        queryKey: queryKeys.squads.workspaceFile(squadId, filePath),
        queryFn: () => getSquadWorkspaceFile(squadId, filePath),
      }),
    sessions: (squadId: string) =>
      queryOptions({
        queryKey: queryKeys.squads.workspaceSessions(squadId),
        queryFn: () => getSquadWorkspaceSessions(squadId),
      }),
  },

  agentPrivate: {
    status: (agentId: string) =>
      queryOptions({
        queryKey: queryKeys.agentPrivate.status(agentId),
        queryFn: () => getAgentPrivateStatus(agentId),
      }),
  },

  squadMemory: {
    tree: (squadId: string, path = '/memory', depth?: number) =>
      queryOptions({
        queryKey: queryKeys.squads.memory.tree(squadId, path, depth),
        queryFn: () => getSquadMemoryTree(squadId, path, depth ?? 1),
      }),
    file: (squadId: string, filePath: string) =>
      queryOptions({
        queryKey: queryKeys.squads.memory.file(squadId, filePath),
        queryFn: () => getSquadMemoryFile(squadId, filePath),
      }),
    search: (squadId: string, params: SearchMemoryParams) =>
      queryOptions({
        queryKey: queryKeys.squads.memory.search(squadId, params),
        queryFn: () => searchMemory(squadId, params),
      }),
  },

  squadPresets: {
    list: () =>
      queryOptions({
        queryKey: queryKeys.squadPresets.list(),
        queryFn: getSquadPresets,
      }),
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.squadPresets.detail(id),
        queryFn: () => getSquadPreset(id),
      }),
    templateDiff: (id: string) =>
      queryOptions({
        queryKey: queryKeys.squadPresets.templateDiff(id),
        queryFn: () => getSquadPresetTemplateDiff(id),
      }),
  },

  squads: {
    createOptions: () =>
      queryOptions({
        queryKey: queryKeys.squads.createOptions(),
        queryFn: getSquadCreateOptions,
        staleTime: Infinity,
      }),
    list: (status?: string) =>
      queryOptions({
        queryKey: queryKeys.squads.list(status),
        queryFn: () => listSquads(status),
      }),
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.squads.detail(id),
        queryFn: () => getSquadWithRelationships(id),
      }),
    basic: (id: string) =>
      queryOptions({
        queryKey: queryKeys.squads.basic(id),
        queryFn: () => getSquad(id),
      }),
    storage: (squadId: string) =>
      queryOptions({
        queryKey: queryKeys.squads.storage(squadId),
        queryFn: () => getSquadStorage(squadId),
        // Homes update one at a time while a pass runs; every 10s while a background removal is pending.
        refetchInterval: (query) =>
          squadStorageRemovalPending(query.state.data) ? 10000 : query.state.data?.scanning ? 30000 : 300000,
      }),
    agents: (squadId: string) =>
      queryOptions({
        queryKey: queryKeys.squads.agents(squadId),
        queryFn: () => listSquadAgents(squadId),
      }),
    activity: (squadId: string, filters: NormalizedSquadActivityFilters, accessSignature = '', enabled = true) =>
      infiniteQueryOptions({
        queryKey: queryKeys.squads.activityInfinite(squadId, filters, accessSignature),
        enabled,
        queryFn: ({ pageParam, signal }) =>
          listSquadActivity(squadId, { ...filters, limit: 50, cursor: pageParam, signal }),
        initialPageParam: null as string | null,
        getNextPageParam: (last) => (last.hasMore ? (last.nextCursor ?? undefined) : undefined),
        placeholderData: keepPreviousData,
        staleTime: 5_000,
      }),
    agentsWithRecent: (squadId: string) =>
      queryOptions({
        queryKey: queryKeys.squads.agentsWithRecent(squadId),
        queryFn: () => listSquadAgentsWithRecent(squadId, { terminatedLimit: 20, terminatedOffset: 0 }),
      }),
    // There is deliberately no unfiltered list here: GET /workstreams without a status filter or
    // limit returns every stream a squad ever had (seconds and megabytes on a busy squad), and every
    // work stream event refetches whatever list is on screen. Read open work, or page finished work.
    /** The most recent finished work, one page and no descriptions: the command center's history. */
    recentDoneWorkStreams: (squadId?: string) =>
      queryOptions({
        queryKey: queryKeys.squads.recentDoneWorkStreams(squadId),
        queryFn: () => listDoneWorkStreams({ squadId, limit: RECENT_DONE_WORK_STREAMS_LIMIT, omitDescription: true }),
        staleTime: 30_000,
      }),
    /** A squad's work completed since `completedAfter` (an ISO time), newest first, up to one large page. */
    completedWorkStreamsSince: (squadId: string, completedAfter: string) =>
      queryOptions({
        queryKey: queryKeys.squads.completedWorkStreamsSince(squadId, completedAfter),
        queryFn: () =>
          listDoneWorkStreams({
            squadId,
            statuses: ['done'],
            completedAfter,
            limit: COMPLETED_WORK_STREAMS_LIMIT,
            omitDescription: true,
          }),
        staleTime: 30_000,
      }),
    /** Work streams matching `query` by the server's search, older ones included. */
    workStreamSearch: (query: string, squadId?: string) =>
      queryOptions({
        queryKey: queryKeys.squads.workStreamSearch(query, squadId),
        queryFn: () => searchEntities(query, WORK_STREAM_SEARCH_LIMIT, { kind: 'work_stream', squadId }),
        staleTime: 30_000,
      }),
    /** One agent's finished work, newest completion first, a page at a time. */
    agentDoneWorkStreams: (agentId: string, squadId: string) =>
      infiniteQueryOptions({
        queryKey: queryKeys.squads.agentDoneWorkStreamsInfinite(agentId),
        queryFn: ({ pageParam }) =>
          listDoneWorkStreams({ squadId, agentId, limit: AGENT_DONE_WORK_STREAMS_PAGE, cursor: pageParam }),
        initialPageParam: null as string | null,
        getNextPageParam: (last) => (last.hasMore ? (last.nextCursor ?? undefined) : undefined),
        staleTime: 30_000,
      }),
    activeWorkStreams: (squadId?: string) =>
      queryOptions({
        queryKey: queryKeys.squads.activeWorkStreams(squadId),
        queryFn: () => listActiveWorkStreams(squadId),
      }),
    attentionWorkStreams: () =>
      queryOptions({
        queryKey: queryKeys.squads.attentionWorkStreams(),
        queryFn: () => listAttentionWorkStreams(),
      }),
    workStreamDetail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.squads.workStreamDetail(id),
        queryFn: () => getWorkStream(id),
      }),
    workStreamTracked: (id: string) =>
      queryOptions({
        queryKey: queryKeys.squads.workStreamTracked(id),
        queryFn: () => getWorkStreamTracked(id),
      }),
    workStreamMetrics: (id: string) =>
      queryOptions({
        queryKey: queryKeys.squads.workStreamMetrics(id),
        queryFn: () => getWorkStreamMetrics(id),
        staleTime: 30_000, // Cache for 30 seconds
      }),
    sshKeys: (squadId: string) =>
      queryOptions({
        queryKey: queryKeys.squads.sshKeys(squadId),
        queryFn: () => listSshKeys(squadId),
      }),
    slotPools: (squadId: string) =>
      queryOptions({
        queryKey: queryKeys.squads.slotPools(squadId),
        queryFn: () => listSlotPools(squadId),
      }),
    localDeployments: (squadId: string) =>
      queryOptions({
        queryKey: queryKeys.squads.localDeployments(squadId),
        queryFn: () => listLocalDeployments(squadId),
      }),
    memory: {
      syncStatus: (squadId: string) =>
        queryOptions({
          queryKey: queryKeys.squads.memory.syncStatus(squadId),
          queryFn: () => getMemorySyncStatus(squadId),
          refetchInterval: 30000,
        }),
    },
    grants: {
      outbound: (squadId: string) =>
        queryOptions({
          queryKey: queryKeys.squads.grants.outbound(squadId),
          queryFn: () => listOutboundGrants(squadId),
        }),
      inbound: (squadId: string) =>
        queryOptions({
          queryKey: queryKeys.squads.grants.inbound(squadId),
          queryFn: () => listInboundGrants(squadId),
        }),
    },
  },

  /** Cross-squad activity feed — sibling of squads.activity, one squad at a time. */
  activity: {
    presence: () =>
      queryOptions({
        queryKey: queryKeys.activity.presence(),
        queryFn: () => getGlobalActivityPresence(),
        refetchInterval: 30_000,
      }),
    /** One squad's counts and Active work cards; refreshed by its squadActivity topic and this poll. */
    squadPresence: (squadId: string, enabled = true) =>
      queryOptions({
        queryKey: queryKeys.activity.squadPresence(squadId),
        queryFn: () => getSquadActivityPresence(squadId),
        enabled: enabled && !!squadId,
        refetchInterval: 30_000,
      }),
    /** One squad's People tab for a window; refreshed live by `squad.peopleUpdated` on the squad topic. */
    squadPeople: (squadId: string, window: SquadPeopleWindow) =>
      queryOptions({
        queryKey: queryKeys.squads.people(squadId, window),
        queryFn: () => getSquadPeople(squadId, window),
        enabled: !!squadId,
      }),
    global: (filters: NormalizedSquadActivityFilters, enabled = true) =>
      infiniteQueryOptions({
        queryKey: queryKeys.activity.globalInfinite(filters),
        enabled,
        queryFn: ({ pageParam, signal }) => listGlobalActivity({ ...filters, limit: 50, cursor: pageParam, signal }),
        initialPageParam: null as string | null,
        getNextPageParam: (last) => (last.hasMore ? (last.nextCursor ?? undefined) : undefined),
        placeholderData: keepPreviousData,
        // Live through each squad's squadActivity topic (useGlobalActivityLive);
        // this poll is the fallback for a missed event or a dropped socket.
        refetchInterval: 30_000,
      }),
    /**
     * One stream's newest rows for its detail modal: the global feed's own request with the same
     * default filters the Activity page uses for that stream, so the rows and wording match it.
     */
    workStreamRecent: (workStreamId: string) =>
      queryOptions({
        queryKey: workStreamActivityQueryKeys.recent(workStreamId),
        queryFn: ({ signal }) =>
          listGlobalActivity({ verbose: false, agentIds: [], kinds: [], workStreamId, limit: 12, signal }),
        // Live through the stream's squadActivity topic (useWorkStreamRecentActivity); this is the fallback.
        refetchInterval: 30_000,
      }),
  },

  channelInstances: {
    all: () =>
      queryOptions({
        queryKey: queryKeys.channelInstances.all,
        queryFn: listChannelInstances,
      }),
    list: () =>
      queryOptions({
        queryKey: queryKeys.channelInstances.list(),
        queryFn: getChannelInstances,
      }),
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.channelInstances.detail(id),
        queryFn: () => getChannelInstance(id),
      }),
    templateDiff: (id: string) =>
      queryOptions({
        queryKey: queryKeys.channelInstances.templateDiff(id),
        queryFn: () => getChannelInstanceTemplateDiff(id),
      }),
  },

  notificationConfig: {
    detail: () =>
      queryOptions({
        queryKey: queryKeys.notificationConfig.detail(),
        queryFn: getNotificationConfig,
      }),
    templateDiff: () =>
      queryOptions({
        queryKey: queryKeys.notificationConfig.templateDiff(),
        queryFn: getNotificationConfigTemplateDiff,
      }),
    mine: () =>
      queryOptions({
        queryKey: queryKeys.notificationConfig.mine(),
        queryFn: getMyNotificationPrefs,
      }),
  },

  workStreamSubscription: {
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.workStreamSubscription.detail(id),
        queryFn: () => getWorkStreamSubscription(id),
      }),
  },

  squadSubscription: {
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.squadSubscription.detail(id),
        queryFn: () => getSquadSubscription(id),
      }),
  },

  agentQuestions: {
    byAgent: (agentId: string, status?: 'open' | 'answered') =>
      queryOptions({
        queryKey: queryKeys.agentQuestions.byAgent(agentId, status),
        queryFn: () => getAgentQuestions(agentId, status),
      }),
    squadOpenCounts: (squadId: string) =>
      queryOptions({
        queryKey: queryKeys.agentQuestions.squadOpenCounts(squadId),
        queryFn: () => getSquadOpenAgentQuestionCounts(squadId),
      }),
  },

  systemTokens: {
    list: (includeWebhook: boolean) =>
      queryOptions({
        queryKey: queryKeys.systemTokens.list(includeWebhook),
        queryFn: () => getSystemTokens(includeWebhook),
      }),
  },

  inbox: {
    messages: (agentId: string, includeRead = false) =>
      queryOptions({
        queryKey: queryKeys.inbox.messages(agentId, includeRead),
        queryFn: () => getInboxMessages(agentId, includeRead),
      }),
    mineCount: () =>
      queryOptions({
        queryKey: queryKeys.inbox.mineCount(),
        queryFn: () => getMyInboxUnreadCount(),
      }),
    systemCount: () =>
      queryOptions({
        queryKey: queryKeys.inbox.systemCount(),
        queryFn: () => getSystemInboxUnreadCount(),
      }),
  },
  terminal: {
    sessions: (sandboxId: string) =>
      queryOptions({
        queryKey: queryKeys.terminal.sessions(sandboxId),
        queryFn: () => getTerminalSessions(sandboxId),
      }),
  },
  sandbox: {
    status: (squadId: string) =>
      queryOptions({
        queryKey: queryKeys.sandbox.status(squadId),
        queryFn: () => getSandboxStatus(squadId),
      }),
    processes: (squadId: string) =>
      queryOptions({
        queryKey: queryKeys.sandbox.processes(squadId),
        queryFn: () => getSandboxProcesses(squadId),
      }),
  },
  secrets: {
    gitAuthorDefaults: () =>
      queryOptions({ queryKey: integrationQueryKeys.gitAuthorDefaults(), queryFn: getGitAuthorDefaults }),
    list: () =>
      queryOptions({
        queryKey: queryKeys.secrets.list(),
        queryFn: () => listSecrets(),
      }),
  },

  auth: {
    status: () =>
      queryOptions({
        queryKey: queryKeys.auth.status(),
        queryFn: getAuthStatus,
      }),
    me: () =>
      queryOptions({
        queryKey: queryKeys.auth.me(),
        queryFn: getCurrentUser,
      }),
    myCredentials: () =>
      queryOptions({
        queryKey: queryKeys.auth.myCredentials(),
        queryFn: listMyCredentials,
      }),
    permissions: (squadId?: string) =>
      queryOptions({
        queryKey: queryKeys.auth.permissions(squadId),
        queryFn: () => getMyPermissions(squadId),
      }),
    /** Signup policy. Admin-only (settings:read) — only fetch it behind that gate. */
    settings: () =>
      queryOptions({
        queryKey: queryKeys.auth.settings(),
        queryFn: getAuthSettings,
      }),
  },
  users: {
    list: () =>
      queryOptions({
        queryKey: queryKeys.users.list(),
        queryFn: listUsers,
      }),
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.users.detail(id),
        queryFn: () => getUser(id),
      }),
    roles: (id: string) =>
      queryOptions({
        queryKey: queryKeys.users.roles(id),
        queryFn: () => getUserRoles(id),
      }),
    sessions: (id: string) =>
      queryOptions({
        queryKey: queryKeys.users.sessions(id),
        queryFn: () => listUserSessions(id),
      }),
    /**
     * Seat billing for the instance. Admin-only (users:read), same gate as the
     * list — only fetch it behind that gate.
     *
     * The key is declared here rather than in @ficus/client-core's queryKeys
     * because the admin Users page is its only consumer (same reasoning as
     * UserListEntry in api/users.ts). It sits UNDER `users.all` on purpose: the
     * invite/delete/disable mutations already invalidate that prefix, so the
     * billed-seat count refreshes with the list instead of going stale the
     * moment the admin changes the very thing it counts.
     */
    seatPricing: () =>
      queryOptions({
        queryKey: [...queryKeys.users.all, 'seats'] as const,
        queryFn: getSeatPricing,
      }),
  },
  roles: {
    list: () =>
      queryOptions({
        queryKey: queryKeys.roles.list(),
        queryFn: listRoles,
      }),
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.roles.detail(id),
        queryFn: () => getRole(id),
      }),
  },
  sessions: {
    list: () =>
      queryOptions({
        queryKey: queryKeys.sessions.list(),
        queryFn: listSessions,
      }),
  },
  settings: {
    list: () =>
      queryOptions({
        queryKey: queryKeys.settings.list(),
        queryFn: () => listSettings(),
      }),
  },
  system: {
    storageStatus: () =>
      queryOptions({
        queryKey: queryKeys.system.storageStatus(),
        queryFn: getStorageStatus,
        refetchInterval: 60_000,
        staleTime: 30_000,
      }),
    storage: () =>
      queryOptions({
        queryKey: queryKeys.system.storage(),
        queryFn: getStorage,
        // Fast while scanning; every 10s while a background removal is pending so it settles visibly.
        refetchInterval: (query) =>
          query.state.data?.scanning ? 2000 : storageRemovalPending(query.state.data) ? 10000 : 300000,
      }),
    storedFiles: () =>
      queryOptions({
        queryKey: queryKeys.system.storedFiles(),
        queryFn: getStoredFiles,
      }),
    idleConsultants: (squadId: string, days: number) =>
      queryOptions({
        queryKey: queryKeys.system.idleConsultants(squadId, days),
        queryFn: () => getIdleConsultants(squadId, days),
      }),
    pause: () =>
      queryOptions({
        queryKey: queryKeys.system.pause(),
        queryFn: getSystemPause,
      }),
    pauseDetails: () =>
      queryOptions({
        queryKey: queryKeys.system.pauseDetails(),
        queryFn: getSystemPauseDetails,
      }),
  },
  updates: {
    settings: () =>
      queryOptions({
        queryKey: queryKeys.updates.settings(),
        queryFn: () => getUpdateSettings(),
      }),
    status: () =>
      queryOptions({
        queryKey: queryKeys.updates.status(),
        queryFn: () => getUpdateStatus(),
      }),
  },
  voice: {
    /**
     * Server voice capability. Server config changes rarely, so cache it for the
     * session rather than refetching on every mount of every microphone.
     */
    status: () =>
      queryOptions({
        queryKey: queryKeys.voice.status(),
        queryFn: () => getVoiceStatus(),
        staleTime: 5 * 60 * 1000,
      }),
  },
  images: {
    signedUrls: (ids: string[]) =>
      queryOptions({
        queryKey: queryKeys.images.signedUrls(ids),
        queryFn: () => signImageUrls(ids),
        staleTime: 18 * 60 * 60 * 1000,
        gcTime: 24 * 60 * 60 * 1000,
        enabled: ids.length > 0,
      }),
  },
  providerAuth: {
    list: () =>
      queryOptions({
        queryKey: queryKeys.providerAuth.list(),
        queryFn: () => listProviderAuth(),
      }),
    openRouterRouting: () =>
      queryOptions({
        queryKey: queryKeys.providerAuth.openRouterRouting(),
        queryFn: () => getOpenRouterRouting(),
      }),
    catalog: () =>
      queryOptions({
        queryKey: queryKeys.providerAuth.catalog(),
        queryFn: () => listProviderCatalog(),
        staleTime: Infinity,
      }),
    claudeCode: () =>
      queryOptions({
        queryKey: queryKeys.providerAuth.claudeCode(),
        queryFn: () => getClaudeCodeStatus(),
      }),
    oauthProviders: () =>
      queryOptions({
        queryKey: queryKeys.providerAuth.oauthProviders(),
        queryFn: () => listOAuthProviders(),
        staleTime: Infinity,
      }),
    oauthStatus: (provider: string) =>
      queryOptions({
        queryKey: queryKeys.providerAuth.oauthStatus(provider),
        queryFn: () => getOAuthStatus(provider),
        refetchInterval: (query) => {
          const need = query.state.data?.need
          return need && need.kind !== 'done' && need.kind !== 'error' ? 1000 : false
        },
      }),
    accounts: (provider: string) =>
      queryOptions({
        queryKey: queryKeys.providerAuth.accounts(provider),
        queryFn: () => listProviderAccounts(provider),
      }),
  },
  devices: {
    streamRing: () =>
      queryOptions({
        queryKey: queryKeys.devices.streamRing(),
        queryFn: getStreamRing,
        retry: false,
        refetchInterval: (query) => (query.state.data?.signed ? 10000 : false),
      }),
    list: () =>
      queryOptions({
        queryKey: queryKeys.devices.list(),
        queryFn: listDevices,
      }),
    authorization: (code: string) =>
      queryOptions({
        queryKey: queryKeys.devices.authorization(code),
        queryFn: () => inspectDeviceAuthorization({ verificationCode: code }),
        enabled: code.length > 0,
        retry: false,
      }),
  },
  machines: {
    list: () =>
      queryOptions({
        queryKey: queryKeys.machines.list(),
        queryFn: () => listMachines(),
        // Poll while any machine is mid-bootstrap or unreachable so its status
        // badge settles even without a WS event; idle otherwise.
        refetchInterval: (query) =>
          query.state.data?.some((m) => m.status === 'bootstrapping' || m.status === 'unreachable') ? 5000 : false,
      }),
    detail: (id: string) =>
      queryOptions({
        queryKey: queryKeys.machines.detail(id),
        queryFn: () => getMachine(id),
        refetchInterval: (query) => {
          const status = query.state.data?.status
          return status === 'bootstrapping' || status === 'unreachable' ? 5000 : false
        },
      }),
  },
  amtp: {
    identity: () =>
      queryOptions({
        queryKey: queryKeys.amtp.identity(),
        queryFn: getInstanceIdentity,
      }),
    peers: () =>
      queryOptions({
        queryKey: queryKeys.amtp.peers(),
        queryFn: listPeers,
      }),
    agentStatus: (agentId: string) =>
      queryOptions({
        queryKey: queryKeys.amtp.agentStatus(agentId),
        queryFn: () => getAgentFederationStatus(agentId),
      }),
    allowRules: (agentId: string) =>
      queryOptions({
        queryKey: queryKeys.amtp.allowRules(agentId),
        queryFn: () => listAgentAllowRules(agentId),
      }),
  },
  onboarding: {
    status: () =>
      queryOptions({
        queryKey: onboardingQueryKeys.status(),
        queryFn: getOnboardingStatus,
      }),
  },
} as const

import {
  getBigbrainLocalBindings,
  getBigbrainLocalSetup,
  listManagedBigbrainVaults,
  getIntegrationOAuthApp,
  getGitHubWebhookSettings,
  getGitHubCommitSigning,
  getGitHubGhcrSettings,
  getGitHubRepositoryAccess,
  getLinearWebhookSettings,
  getChannelIntegrationSettings,
  getServiceIntegrationSettings,
  getSquadIntegrationSelection,
  getSquadLinearTeams,
  listIntegrationCatalog,
  listIntegrationPool,
  listManagedBigbrainMembers,
  listManagedBigbrainAttachableSquads,
} from './api/integrations'
export const integrationQueries = {
  /** Polls only while a vault is mid-transition; settled vaults do not refetch on a timer. */
  managedBigbrainVaults: () =>
    queryOptions({
      queryKey: integrationQueryKeys.managedBigbrainVaults(),
      queryFn: () => listManagedBigbrainVaults(),
      refetchInterval: (query) =>
        query.state.data?.some((vault) => ['requested', 'provisioning', 'deleting'].includes(vault.state))
          ? 5_000
          : false,
    }),
  /** Squads a BigBrain manager may attach vaults to (their own `integrations:write` squads). */
  managedBigbrainAttachableSquads: () =>
    queryOptions({
      queryKey: integrationQueryKeys.managedBigbrainAttachableSquads(),
      queryFn: () => listManagedBigbrainAttachableSquads(),
      staleTime: 60_000,
    }),
  /** Loaded only when a manager opens a vault's members; each load runs the server's helper. */
  managedBigbrainMembers: (vaultId: string) =>
    queryOptions({
      queryKey: integrationQueryKeys.managedBigbrainMembers(vaultId),
      queryFn: () => listManagedBigbrainMembers(vaultId),
      staleTime: 30_000,
    }),
  localBindings: () =>
    queryOptions({ queryKey: integrationQueryKeys.localBindings(), queryFn: () => getBigbrainLocalBindings() }),
  localSetup: () =>
    queryOptions({ queryKey: integrationQueryKeys.localSetup(), queryFn: () => getBigbrainLocalSetup() }),
  githubRepositoryAccess: (connectionId: string) =>
    queryOptions({
      queryKey: integrationQueryKeys.githubRepositoryAccess(connectionId),
      queryFn: () => getGitHubRepositoryAccess(connectionId),
      staleTime: 60_000,
      retry: false,
      refetchOnWindowFocus: 'always',
    }),
  githubCommitSigning: (connectionId: string) =>
    queryOptions({
      queryKey: integrationQueryKeys.githubCommitSigning(connectionId),
      queryFn: () => getGitHubCommitSigning(connectionId),
      staleTime: 60_000,
      retry: false,
    }),
  githubGhcr: (connectionId: string) =>
    queryOptions({
      queryKey: integrationQueryKeys.githubGhcr(connectionId),
      queryFn: () => getGitHubGhcrSettings(connectionId),
      retry: false,
    }),
  outputs: () => queryOptions({ queryKey: integrationQueryKeys.outputs(), queryFn: listIntegrationOutputs }),
  credentialSettings: (provider: string, kind: 'channel' | 'service') =>
    queryOptions({
      queryKey:
        kind === 'service'
          ? integrationQueryKeys.serviceSettings(provider)
          : integrationQueryKeys.channelSettings(provider),
      queryFn: () =>
        kind === 'service' ? getServiceIntegrationSettings(provider) : getChannelIntegrationSettings(provider),
    }),
  channelSettings: (provider: string) =>
    queryOptions({
      queryKey: integrationQueryKeys.channelSettings(provider),
      queryFn: () => getChannelIntegrationSettings(provider),
    }),
  linearWebhook: () =>
    queryOptions({ queryKey: integrationQueryKeys.linearWebhook(), queryFn: getLinearWebhookSettings }),
  githubWebhook: () =>
    queryOptions({ queryKey: integrationQueryKeys.githubWebhook(), queryFn: () => getGitHubWebhookSettings() }),
  catalog: () => queryOptions({ queryKey: integrationQueryKeys.catalog(), queryFn: () => listIntegrationCatalog() }),
  pool: (provider: string) =>
    queryOptions({
      queryKey: integrationQueryKeys.pool(provider),
      queryFn: () => listIntegrationPool(provider),
    }),
  oauthApp: (provider: string) =>
    queryOptions({
      queryKey: integrationQueryKeys.oauthApp(provider),
      queryFn: () => getIntegrationOAuthApp(provider),
    }),
  squadGitAuthorDefaults: (squadId: string) =>
    queryOptions({
      queryKey: integrationQueryKeys.squadGitAuthorDefaults(squadId),
      queryFn: () => getSquadGitAuthorDefaults(squadId),
    }),
  squad: (squadId: string, provider: string) =>
    queryOptions({
      queryKey: integrationQueryKeys.squad(squadId, provider),
      queryFn: () => getSquadIntegrationSelection(squadId, provider),
    }),
  /** Core caches each connection's listing for a minute; reuse it as long while routing is edited. */
  squadLinearTeams: (squadId: string) =>
    queryOptions({
      queryKey: integrationQueryKeys.squadLinearTeams(squadId),
      queryFn: () => getSquadLinearTeams(squadId),
      staleTime: 60_000,
      retry: false,
    }),
}

export const modelCatalogQuery = (agentId?: string) =>
  queryOptions({
    queryKey: modelCatalogQueryKeys.list(agentId),
    queryFn: () => getModelCatalog(agentId),
    staleTime: 5 * 60_000,
    retry: false,
  })

export const assistantQueries = {
  updates: (ownerId: string, id: string, ids: string[]) =>
    queryOptions({
      queryKey: assistantQueryKeys.updates(ownerId, id, ids),
      queryFn: async () => {
        const updates = [] as Awaited<ReturnType<typeof assistantApi.readUpdates>>
        for (let offset = 0; offset < ids.length; offset += 50)
          updates.push(...(await assistantApi.readUpdates(id, ids.slice(offset, offset + 50))))
        return updates
      },
    }),
  editor: (id: string) =>
    queryOptions({ queryKey: assistantQueryKeys.editor(id), queryFn: () => assistantApi.editor(id) }),
  list: (q = '', offset = 0) =>
    queryOptions({ queryKey: assistantQueryKeys.list(q, offset), queryFn: () => assistantApi.list(q, offset) }),
  history: (id: string) =>
    queryOptions({ queryKey: assistantQueryKeys.history(id), queryFn: () => assistantApi.history(id) }),
  /**
   * Global activity discovery. WebSocket invalidation is the primary signal; the visible-page
   * interval is a fallback only, never a background poll. Errors keep the last good counts.
   */
  activity: (ownerId: string, offset = 0) =>
    queryOptions({
      queryKey: assistantQueryKeys.activity(ownerId, offset),
      queryFn: () => assistantApi.activity(30, offset),
      staleTime: 15_000,
      refetchInterval: 30_000,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
    }),
  conversationActivity: (ownerId: string, id: string) =>
    queryOptions({
      queryKey: assistantQueryKeys.conversationActivity(ownerId, id),
      queryFn: () => assistantApi.conversationActivity(id),
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
    }),
}

export const feedQueries = {
  updates: (userId: string, visitId: string, squadIds: readonly string[]) =>
    infiniteQueryOptions({
      queryKey: feedQueryKeys.updates(userId, visitId, squadIds),
      queryFn: ({ pageParam }) =>
        listDoneWorkStreams({
          feedUpdates: true,
          squadIds,
          statuses: ['done'],
          limit: 20,
          cursor: pageParam,
          omitDescription: true,
        }),
      initialPageParam: undefined as string | null | undefined,
      getNextPageParam: (page) => (page.hasMore ? page.nextCursor : undefined),
      staleTime: 0,
      gcTime: 0,
      refetchOnMount: 'always',
      refetchOnWindowFocus: 'always',
      refetchOnReconnect: 'always',
    }),
  /** Taken once per Feed mount, so recording this visit never moves the period this mount shows. */
  visit: (userId: string, visitId: string) =>
    queryOptions({
      queryKey: feedQueryKeys.visit(userId, visitId),
      queryFn: () => getFeedVisit(),
      staleTime: Infinity,
      gcTime: 0,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: 1,
    }),
  settled: (userId: string, since: string, squadIds: readonly string[]) =>
    queryOptions({
      queryKey: feedQueryKeys.settled(userId, since, squadIds),
      queryFn: () => getSettledActivity(since, squadIds),
      staleTime: 60_000,
    }),
}

import { githubFeedbackQueryKeys, githubIdentityQueryKeys, linearIdentityQueryKeys } from './queryKeys'
import {
  getGitHubFeedbackDetail,
  getGitHubFeedbackSummary,
  listGitHubFeedback,
  listGitHubTrustedAuthors,
} from './api/githubFeedback'
import { getGitHubIdentity } from './api/githubIdentity'
import { getLinearIdentity } from './api/linearIdentity'

/**
 * Moderation queries never retry 4xx (403 for agents/out-of-squad users must render as "no access",
 * not spin) and always refetch on focus, because dynamic trust changes from role edits emit no event.
 */
const noRetryOnClientError = (count: number, error: unknown) =>
  !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2

export const githubFeedbackQueries = {
  summary: (squadId: string) =>
    queryOptions({
      queryKey: githubFeedbackQueryKeys.summary(squadId),
      queryFn: () => getGitHubFeedbackSummary(squadId),
      staleTime: 15_000,
      retry: noRetryOnClientError,
      refetchOnWindowFocus: 'always',
    }),
  list: (squadId: string, queue: 'pending' | 'releasing') =>
    infiniteQueryOptions({
      queryKey: githubFeedbackQueryKeys.list(squadId, queue),
      queryFn: ({ pageParam }) => listGitHubFeedback(squadId, { queue, cursor: pageParam }),
      initialPageParam: null as string | null,
      getNextPageParam: (page) => page.nextCursor,
      retry: noRetryOnClientError,
    }),
  detail: (squadId: string, revisionId: string) =>
    queryOptions({
      queryKey: githubFeedbackQueryKeys.detail(squadId, revisionId),
      queryFn: () => getGitHubFeedbackDetail(squadId, revisionId),
      retry: noRetryOnClientError,
    }),
  trustedAuthors: (squadId: string) =>
    queryOptions({
      queryKey: githubFeedbackQueryKeys.trustedAuthors(squadId),
      queryFn: () => listGitHubTrustedAuthors(squadId),
      retry: noRetryOnClientError,
      refetchOnWindowFocus: 'always',
    }),
}

export const githubIdentityQueries = {
  status: () =>
    queryOptions({
      queryKey: githubIdentityQueryKeys.all,
      queryFn: () => getGitHubIdentity(),
      retry: noRetryOnClientError,
    }),
}

export const linearIdentityQueries = {
  status: () =>
    queryOptions({
      queryKey: linearIdentityQueryKeys.all,
      queryFn: () => getLinearIdentity(),
      retry: noRetryOnClientError,
    }),
}

export const publicUrlQueries = {
  runtime: () => queryOptions({ queryKey: publicUrlQueryKeys.runtime(), queryFn: getPublicAppUrl, staleTime: 60_000 }),
  status: () =>
    queryOptions({ queryKey: publicUrlQueryKeys.status(), queryFn: getPublicAppUrlStatus, staleTime: 15_000 }),
  reach: () =>
    queryOptions({ queryKey: publicUrlQueryKeys.reach(), queryFn: getPhoneReach, staleTime: 15_000, retry: false }),
}

export const serverConnectionQueries = {
  status: () =>
    queryOptions({ queryKey: serverConnectionQueryKeys.status(), queryFn: getServerConnection, staleTime: 15_000 }),
  availability: () =>
    queryOptions({
      queryKey: serverConnectionQueryKeys.availability(),
      queryFn: getRelayAvailability,
      staleTime: 60_000,
      retry: false,
    }),
}

export const productFeedbackQueries = {
  status: () =>
    queryOptions({ queryKey: productFeedbackQueryKeys.status(), queryFn: getProductFeedbackStatus, staleTime: 15_000 }),
}
