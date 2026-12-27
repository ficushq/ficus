import type {
  Agent,
  AgentSummary,
  AgentType,
  ManualWaitDecision,
  AssistantRoutingSend,
  DeliveryMode,
  DeliverySuggestion,
  ExecutionStatus,
  Message,
  MessageEditRequest,
  MessageSearchResponse,
  MessageSearchScope,
} from '@ficus/shared'
import { isHttpResponseError } from '../errors'
import { parseSSEStream, type SSECallbacks } from '../sse'
import type { Transport } from '../transport'

export interface MessagesResponse {
  messages: Message[]
  pagination: {
    hasMore: boolean
    totalCount: number
    oldestId?: string
    newestId?: string
    nextCursor?: string
  }
}

export interface MessageEditResponse {
  /** The edited message, shown in place of the original. */
  message: Message
  executionId: string
  /** The original message and every reply row of its turn, now hidden from history. */
  replacedMessageIds: string[]
  /** Stream groups of the replaced reply; retire them so nothing of it stays on screen. */
  replacedStreamGroupIds: string[]
}

export type AgentStreamCallbacks = SSECallbacks & { onReconnect?: () => void; onDisconnect?: () => void }

export interface ActiveExecution {
  active: boolean
  executionId?: string
  agentId?: string
  status?: ExecutionStatus
  sandboxRecovery?: {
    reason: 'capacity' | 'unavailable'
    nextAttemptAt: string
    deadlineAt: string
    attemptCount: number
    maxAttempts: number
  }
}

export interface ListAgentsFilters {
  scopeType?: string
  scopeId?: string
  status?: string
  topLevelOnly?: boolean
  parentAgentId?: string
}

export interface AgentSendMessageResult {
  /** Whether this accepted send is queued for consumption in an existing execution. */
  queued?: boolean
  success: boolean
  status: ExecutionStatus
}

export interface ContinueHaltedActionsResult {
  resumed: number
  resumedActionIds: string[]
  staleActionIds: string[]
  /** Resumed agents whose work stream is parked: they continue when it is admitted. */
  heldActionIds?: string[]
}

/**
 * Sent with a chat message from the review screen of an open human approval gate to the agent that
 * produced the work under review. The server validates it and gives the agent review context.
 */
export interface ReviewConsultationSend {
  workStreamId: string
  gateAttemptId: number
}

export interface SendAgentMessageOptions {
  pagePath?: string
  imageIds?: string[]
  deliveryMode?: DeliveryMode
  clientId?: string
  /** Assistant conversations: the composer's routing preview or the user's pick. */
  assistantRouting?: AssistantRoutingSend
  /** Required to message a dormant agent: without it the server refuses with AGENT_DORMANT. */
  wake?: boolean
  reviewConsultation?: ReviewConsultationSend
}

function openReconnectableAgentStream(
  t: Transport,
  agentId: string,
  callbacks: AgentStreamCallbacks,
  executionId?: string
): () => void {
  const controller = new AbortController()
  const retryDelayMs = 2000
  const maxRetries = 15
  let reconnecting = false

  async function connect(retries: number): Promise<void> {
    if (controller.signal.aborted) return

    try {
      const path = executionId ? `/agents/${agentId}/executions/${executionId}/stream` : `/agents/${agentId}/stream`
      const reader = await t.openStream(path, { method: 'GET', signal: controller.signal })
      if (controller.signal.aborted) {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
        return
      }
      if (reconnecting) callbacks.onReconnect?.()

      let receivedDone = false
      let doneCallbackDelivered = false
      let terminalSnapshot = false
      await parseSSEStream(
        reader,
        {
          onEvent: (event) => {
            if (event.type === 'execution_snapshot' && ['completed', 'failed', 'stopped'].includes(event.status)) {
              receivedDone = true
              terminalSnapshot = true
            }
            callbacks.onEvent(event)
          },
          onCatchup: callbacks.onCatchup,
          onError: callbacks.onError,
          onDone: () => {
            receivedDone = true
            if (!doneCallbackDelivered) {
              doneCallbackDelivered = true
              callbacks.onDone?.()
            }
          },
        },
        controller.signal
      )

      if (terminalSnapshot && !controller.signal.aborted && !doneCallbackDelivered) {
        doneCallbackDelivered = true
        callbacks.onDone?.()
      }

      if (!receivedDone && !controller.signal.aborted) {
        if (retries < maxRetries) {
          reconnecting = true
          callbacks.onDisconnect?.()
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
          return connect(retries + 1)
        }
        callbacks.onDone?.()
      }
    } catch (err) {
      if (controller.signal.aborted) return
      // Signed out, or no longer allowed to read this agent: asking again cannot help.
      if (reconnecting && isHttpResponseError(err) && (err.status === 401 || err.status === 403)) {
        callbacks.onError?.(
          new Error(err.status === 401 ? 'You were signed out.' : 'You no longer have access to this conversation.')
        )
        callbacks.onDone?.()
        return
      }
      if (retries < maxRetries) {
        reconnecting = true
        callbacks.onDisconnect?.()
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
        return connect(retries + 1)
      }
      callbacks.onError?.(err instanceof Error ? err : new Error(String(err)))
      if (!controller.signal.aborted) callbacks.onDone?.()
    }
  }

  void connect(0)
  return () => controller.abort()
}

/** Lean agents surface used by mobile (conversation history + agent lookup). */
export function agentsResource(t: Transport) {
  return {
    resolveRecovery(agentId: string, recoveryId: string, decision: ManualWaitDecision): Promise<unknown> {
      return t.request(`/agents/${agentId}/recoveries/${recoveryId}/input`, { method: 'POST', body: decision })
    },

    /** GET /agent-types: every agent type, for naming agents by their type's configured name. */
    listAgentTypes: (): Promise<AgentType[]> => t.request('/agent-types'),
    listAgents: (filters?: ListAgentsFilters): Promise<Agent[]> => {
      const p = new URLSearchParams()
      if (filters?.scopeType) p.set('scopeType', filters.scopeType)
      if (filters?.scopeId) p.set('scopeId', filters.scopeId)
      if (filters?.status) p.set('status', filters.status)
      if (filters?.topLevelOnly) p.set('topLevelOnly', 'true')
      if (filters?.parentAgentId) p.set('parentAgentId', filters.parentAgentId)
      const q = p.toString()
      return t.request(`/agents${q ? `?${q}` : ''}`)
    },
    /** Every visible top-level agent as a summary row; `live` drops dormant and terminated ones. */
    listAgentSummaries: (filters?: { live?: boolean }): Promise<AgentSummary[]> =>
      t.request(`/agents?view=summary${filters?.live ? '&live=true' : ''}`),
    getAgent: (id: string): Promise<Agent> => t.request(`/agents/${id}`),
    getActiveExecution: (agentId: string): Promise<ActiveExecution> => t.request(`/agents/${agentId}/active`),
    getExecution: (agentId: string, executionId: string, signal?: AbortSignal) =>
      t.request<{
        executionId: string
        agentId: string
        status: import('@ficus/shared').ExecutionStatus
        executionVersion: number
        active: boolean
      }>(`/agents/${agentId}/executions/${executionId}`, signal ? { signal } : undefined),
    subscribeToAgentStream: (agentId: string, callbacks: AgentStreamCallbacks, executionId?: string): (() => void) =>
      openReconnectableAgentStream(t, agentId, callbacks, executionId),
    getMessage: (agentId: string, messageId: string): Promise<Message> =>
      t.request(`/agents/${agentId}/messages/${messageId}`),
    /** Search one conversation's full message history (newest first). */
    searchMessages: (
      agentId: string,
      options: {
        q: string
        limit?: number
        cursor?: string
        /** Where to look; the server default is the visible message text. */
        in?: MessageSearchScope
        role?: 'human' | 'assistant'
      },
      signal?: AbortSignal
    ): Promise<MessageSearchResponse> => {
      const p = new URLSearchParams({ q: options.q })
      if (options.limit) p.set('limit', String(options.limit))
      if (options.cursor) p.set('cursor', options.cursor)
      if (options.in) p.set('in', options.in)
      if (options.role) p.set('role', options.role)
      return t.request(`/agents/${agentId}/messages/search?${p}`, signal ? { signal } : undefined)
    },
    getMessages: (
      agentId: string,
      options?: { cursor?: string; beforeId?: string; limit?: number }
    ): Promise<MessagesResponse> => {
      const p = new URLSearchParams()
      if (options?.cursor) p.set('cursor', options.cursor)
      else if (options?.beforeId) p.set('beforeId', options.beforeId)
      if (options?.limit) p.set('limit', String(options.limit))
      const q = p.toString()
      return t.request(`/agents/${agentId}/messages${q ? `?${q}` : ''}`)
    },
    // Unified state-aware send path. deliveryMode is an intent used only when a turn is running.
    sendMessage: (
      agentId: string,
      content: string,
      options?: SendAgentMessageOptions
    ): Promise<AgentSendMessageResult> =>
      t.request(`/agents/${agentId}/message`, {
        method: 'POST',
        body: {
          content,
          pagePath: options?.pagePath,
          imageIds: options?.imageIds,
          deliveryMode: options?.deliveryMode,
          clientId: options?.clientId,
          ...(options?.assistantRouting ? { assistantRouting: options.assistantRouting } : {}),
          ...(options?.wake ? { wake: true } : {}),
          ...(options?.reviewConsultation ? { reviewConsultation: options.reviewConsultation } : {}),
        },
      }),
    /**
     * Whether a draft written while the agent works should interrupt it or follow up: the composer's
     * Interrupt / Follow up suggestion. `{ suggestion: null }` when there is nothing to suggest.
     */
    deliverySuggestion: (
      agentId: string,
      draft: string,
      options?: { signal?: AbortSignal }
    ): Promise<DeliverySuggestion> =>
      t.request(`/agents/${agentId}/delivery-suggestion`, {
        method: 'POST',
        body: { draft },
        signal: options?.signal,
      }),
    /**
     * The user sent a draft in the other mode than the composer suggested. Kept as a candidate
     * decision eval case only where saving corrections is turned on; a no-op otherwise.
     */
    deliveryCorrection: (agentId: string, draft: string, chosen: DeliveryMode): Promise<void> =>
      t.request(`/agents/${agentId}/delivery-suggestion/correction`, { method: 'POST', body: { draft, chosen } }),
    /** @deprecated Use sendMessage(agentId, message, { deliveryMode: 'steer' }) instead. */
    steer: (agentId: string, message: string, imageIds?: string[]): Promise<{ success: boolean }> =>
      t.request(`/agents/${agentId}/steer`, { method: 'POST', body: { message, imageIds } }),
    /** @deprecated Use sendMessage(agentId, message, { deliveryMode: 'follow-up' }) instead. */
    followUp: (agentId: string, message: string, imageIds?: string[]): Promise<{ success: boolean }> =>
      t.request(`/agents/${agentId}/follow-up`, { method: 'POST', body: { message, imageIds } }),
    stream: async (agentId: string, callbacks: AgentStreamCallbacks): Promise<void> => {
      openReconnectableAgentStream(t, agentId, callbacks)
    },
    updatePendingMessage: (
      agentId: string,
      messageId: string,
      operation: 'cancel' | DeliveryMode
    ): Promise<{ success: boolean }> =>
      t.request(`/agents/${agentId}/messages/${messageId}/queue`, { method: 'POST', body: { operation } }),
    /**
     * Edit the caller's latest message: stops its reply if it is still running, hides the original
     * and its reply, and answers the edited text in a new turn. Queued messages are untouched.
     * `imageIds` is the edited message's full image set (kept originals plus new uploads).
     * Refusals throw with the API's `code`: `not_editable`, `not_sender`, `agent_dormant` (a new
     * message wakes the agent; an edit does not), `edit_in_progress`, `stop_timeout` or `agent_busy`.
     */
    editMessage: (agentId: string, messageId: string, edit: MessageEditRequest): Promise<MessageEditResponse> =>
      t.request(`/agents/${agentId}/messages/${messageId}/edit`, { method: 'POST', body: edit }),
    // Stop the running turn and deliver every queued interrupt in a new one.
    sendQueuedNow: (agentId: string): Promise<{ success: boolean; code: 'started' | 'already_starting' }> =>
      t.request(`/agents/${agentId}/send-now`, { method: 'POST' }),
    // Clear all queued (pending) steer/follow-up messages.
    clearQueue: (agentId: string): Promise<{ success: boolean }> =>
      t.request(`/agents/${agentId}/clear-queue`, { method: 'POST' }),
    continueAgent: (agentId: string): Promise<{ resumed: boolean; heldUntilAdmission?: boolean; message?: string }> =>
      t.request(`/agents/${agentId}/continue`, { method: 'POST' }),
    continueHaltedActions: (actionIds: string[]): Promise<ContinueHaltedActionsResult> =>
      t.request('/agents/continue-halted', { method: 'POST', body: { actionIds } }),
    // Stop the active execution (graceful).
    stopAgent: (agentId: string): Promise<{ success: boolean }> =>
      t.request(`/agents/${agentId}/stop`, { method: 'POST' }),
    // Abort the running tool calls (leaves the turn going). `success` is false when none was running or the
    // worker did not confirm; `message` says which and what helps.
    abortTool: (agentId: string): Promise<{ success: boolean; message?: string }> =>
      t.request(`/agents/${agentId}/abort-tool`, { method: 'POST' }),
  }
}
