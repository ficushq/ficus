import type { StructuredManualWait } from './recovery-waits'
import type { WorkflowAttemptLimitPause } from './workflow-runtime'
import type { WorkflowGateApprover, WorkflowGateDecisionBasis } from './workflow-gate-deciders'
import type { AssistantRoutingCorrection, AssistantRoutingHint, AssistantRoutingTarget } from './assistant-routing'
import type { QuestionAnswerCardData } from './question-answers'
import type { WorkflowReviewConsultation } from './workflow-result-revisions'
import type { WorkStreamAssetAttachment } from './workstream-asset-attachments'
import type { LocalMergeResolution, WorkStreamMergeMethod } from './local-merge'
export * from './grants'
// Schema field definition for task type schemas
export interface SchemaFieldDef {
  type: 'string' | 'number' | 'boolean'
  required?: boolean
  description?: string
}

export type TaskTypeSchema = Record<string, SchemaFieldDef>

// Image content for chat messages (matches Pi SDK format)
export interface ImageContent {
  type: 'image'
  data: string // base64-encoded image data
  mimeType: string // image/png, image/jpeg, image/gif, image/webp
}

// Question types for ask_human tool
export type QuestionType = 'text' | 'select' | 'multi-select'

export interface QuestionOption {
  value: string
  label?: string
  /**
   * The asking agent's recommended choice, marked "Recommended" on the question card. Display
   * only: it is never preselected, and the person still chooses. Select and text questions
   * recommend at most one option; a multi-select question may recommend several.
   */
  recommended?: boolean
  /** One-line reason for the recommendation, shown with it. Only on a recommended option. */
  reason?: string
}

/** Longest one-line recommendation reason ask_human accepts. */
export const QUESTION_RECOMMENDATION_REASON_MAX_LENGTH = 200

/**
 * Every option a question recommends, in option order. ask_human accepts several only on a
 * multi-select question; select and text questions carry at most one.
 */
export function recommendedQuestionOptions(question: Pick<QuestionItem, 'options'>): QuestionOption[] {
  return question.options?.filter((option) => option.recommended === true) ?? []
}

/**
 * Joins labels into natural prose: "A", "A and B", "A, B and C". Used where recommendations are
 * read out or projected as text.
 */
export function joinLabelsInProse(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? ''
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`
}

/**
 * Whether text already ends a sentence (. ? ! … and their full-width forms, also before a closing
 * quote or bracket), so a formatter that adds a full stop after an option label can skip it
 * instead of printing "Ship it now?.".
 */
export function endsWithSentencePunctuation(text: string): boolean {
  return /[.?!…‽。？！]["'”’)\]]*$/.test(text.trimEnd())
}

export interface QuestionItem {
  id: string
  type: QuestionType
  question: string
  /**
   * Background the human needs to answer without the agent's conversation: what the agent is
   * working on, what it found, and what each answer would lead to. Questions are usually answered
   * out of band (Feed, notifications, phone).
   */
  context?: string
  /** Choices for select/multi-select; suggestions the human can pick and edit for text. */
  options?: QuestionOption[]
  default?: string | string[]
  optional?: boolean
}

export interface QuestionData {
  questions: QuestionItem[]
}

// Task statuses
export type TaskStatus = 'pending' | 'in-progress' | 'blocked' | 'review' | 'completed' | 'failed'

// Chat scope types
export type ChatScopeType =
  'system-manager' | 'task' | 'squad-manager' | 'squad-worker' | 'consultant' | 'artifact-builder'

// Message roles
export type MessageRole = 'human' | 'assistant'

// Agent instance statuses (unified). This tuple is the one canonical inventory.
export const AGENT_STATUSES = [
  'idle',
  'active',
  'waiting-input',
  'compacting',
  'resetting',
  'dormant',
  'terminated',
] as const

export type AgentStatus = (typeof AGENT_STATUSES)[number]

type AgentLifecycleClassification = { live: boolean; addressable: boolean }

const AGENT_LIFECYCLE_CLASSIFICATION = {
  idle: { live: true, addressable: true },
  active: { live: true, addressable: true },
  'waiting-input': { live: true, addressable: true },
  compacting: { live: true, addressable: true },
  resetting: { live: true, addressable: true },
  dormant: { live: false, addressable: true },
  terminated: { live: false, addressable: false },
} as const satisfies Record<AgentStatus, AgentLifecycleClassification>

export const LIVE_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set(
  AGENT_STATUSES.filter((status) => AGENT_LIFECYCLE_CLASSIFICATION[status].live)
)

/** Status is the sole source of truth for whether an agent may execute work. */
export function isLiveAgentStatus(status: AgentStatus): boolean {
  return AGENT_LIFECYCLE_CLASSIFICATION[status].live
}

export const ADDRESSABLE_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set(
  AGENT_STATUSES.filter((status) => AGENT_LIFECYCLE_CLASSIFICATION[status].addressable)
)

/** Dormant agents remain addressable so eligible correspondence can wake them. */
export function isAddressableAgentStatus(status: AgentStatus): boolean {
  return AGENT_LIFECYCLE_CLASSIFICATION[status].addressable
}

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

// Execution statuses (unified)
export type ExecutionStatus =
  | 'queued'
  | 'waiting-maintenance'
  | 'waiting-sandbox'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed'
  /** Held for a parked work stream while a person's chat runs its own turn; queued again after it. */
  | 'set-aside'

// Message metadata (tool calls captured from Pi SDK)
export interface MessageToolCall {
  toolCallId: string
  toolName: string
  args: string
  result: string
  isError: boolean
}

// Ordered content block types for interleaved thinking/tool calls/text
export type ContentBlock =
  | { type: 'thinking'; id: string; content: string; durationMs?: number }
  | { type: 'text'; id: string; content: string }
  | { type: 'tool_use'; id: string; toolCall: MessageToolCall }

export type DeliveryMode = 'steer' | 'follow-up'

/** The longest draft `POST /api/agents/:id/delivery-suggestion` accepts. */
export const DELIVERY_SUGGESTION_MAX_DRAFT_LENGTH = 4000

/**
 * The composer's suggested delivery for a draft written while an agent works: `steer` when the
 * draft is about its current work, `follow-up` when it is not. `probability` is how likely the
 * draft is related. Null when there is nothing to suggest (idle agent, feature off, short draft,
 * or no decision model answered).
 */
/**
 * The composer's Interrupt / Follow up suggestion. `suggestion` is set only when the decision model is
 * sure enough either way; `related` (about the agent's current work) and `now` (should reach the agent
 * now rather than wait) are its answers, 0 to 1, when it answered.
 */
export type DeliverySuggestion =
  { suggestion: null; related?: number; now?: number } | { suggestion: DeliveryMode; related?: number; now?: number }

/**
 * `restarted` is a lifecycle notice (the command was relaunched after a loss),
 * not a terminal state. Clients must render unknown kinds as a neutral notice.
 */
export type MonitorMessageKind = 'lines' | 'exited' | 'canceled' | 'timed-out' | 'overload' | 'failed' | 'restarted'

export interface MessageMetadata {
  /** Server-owned SDK claim fence. Never accepted from chat clients. */
  sessionDelivery?: { id: string; generation: string; executionId: string }
  /** Session entry proving append (not exactly-once model execution). */
  sessionEntryId?: string
  /** Original task updates consumed in this exact response group. */
  assistantUpdateIds?: string[]
  assistantTaskIds?: string[]
  /**
   * Tasks this response's turn acted on: started (delegate_task), continued, retried or cancelled.
   * "I have asked a worker" names its task. Replies stamped before the rename carry
   * `assistantStartedTaskIds` instead; readers accept both.
   */
  assistantActedTaskIds?: string[]
  /** @deprecated The earlier name of `assistantActedTaskIds`, still on older rows. */
  assistantStartedTaskIds?: string[]
  /** Append-only delegated conversation context; never direct human authorization. */
  assistantContext?: string
  /** Client-provided navigation context, separate from visible message content. */
  pagePath?: string
  /** Server-owned: the Assistant's routing hint for this user message (and the user's correction). */
  assistantRouting?: AssistantRoutingHint
  /**
   * Server-owned, never saved: a follow-up's routing, inherited from the conversation's latest
   * routed message (hint or correction) for the model only. It has no chip.
   */
  assistantRoutingInherited?: AssistantRoutingTarget & { fromMessageId: string }
  /** Server-owned: the user's routing correction this message carries to the Assistant. */
  assistantRoutingCorrection?: AssistantRoutingCorrection
  /**
   * Server-owned; request bodies must not set it. Stamped by the agent message route only when a
   * person who may decide an open human approval gate messages the agent that produced the work
   * under review, from the review screen. The model copy of the message carries it as context.
   */
  reviewConsultation?: WorkflowReviewConsultation
  /**
   * Server-owned; request bodies must not set it. Stamped by the agent message routes when a person
   * chats with an agent whose work stream is parked: the turn runs outside the squad's capacity, so
   * the model copy of the message says where the stream stands and what the turn is for.
   */
  parkedWorkStream?: ParkedWorkStreamChat
  /**
   * Server-owned, on an agent message that ends with a plain-text question: short one-tap replies
   * (model-written, untrusted plain text) the chat offers above the composer. Suggestions only.
   */
  replySuggestions?: string[]
  /** Server-owned direct-chat provenance; request bodies must not set these fields. */
  executionId?: string
  content?: ContentBlock[]
  imageIds?: string[] // Array of image UUIDs attached to the message
  deliveryMode?: DeliveryMode // How the message was delivered (steer or follow-up)
  /** Explicitly permits this delivery to wake a dormant agent. */
  wakeEligible?: boolean
  // The human user who sent this message (web chat / CLI). Surfaced to the agent so it knows who it's
  // talking to in a shared multi-user setting.
  sender?: { userId: string; name: string }
  source?: 'inbox' | 'monitor' | string
  sandboxId?: string
  recoveryEpisodeId?: string
  recoveryNotificationKind?: 'recovered' | 'still_unavailable'
  monitor?: {
    id: string
    label: string
    kind: MonitorMessageKind
    lineCount?: number
    exitCode?: number | null
    failureKind?: string | null
    /** `restarted` only: lifetime relaunch count and the consecutive rapid-restart count. */
    restartCount?: number
    rapidRestartCount?: number
  }
  /** Stable key used to deduplicate a persisted system row against its live system_message event. */
  systemMessageKey?: string
  /** Inbox delivery intent shown in history: starts with the batch's requested mode and follows
   * explicit queue edits. Unlike deliveryMode, automatic runtime steering does not change it.
   * The already-delivered inbox source rows retain their original sender-requested modes. */
  inboxDeliveryMode?: DeliveryMode
  inboxMessageIds?: string[]
  inboxMessageSummaries?: Array<{
    id: string
    senderType: InboxMessageSenderType
    senderId: string | null
    subject: string | null
    preview: string
    senderDisplay?: string
    deferredUntil?: 'next-turn'
    workStreamId?: string
    squadId?: string
    /** Present on an ask_human answer delivered back to the asking agent (rendered as an answer card). */
    questionAnswer?: QuestionAnswerCardData
  }>
  strandedPendingRetryCount?: number
  isSystem?: boolean // True for system messages (e.g., compaction status)
  streamGroupId?: string // Groups persisted message fragments for one live execution/turn in the UI
  /** Optimistic-send idempotency key echoed back on the persisted human row. */
  clientId?: string
  /** ISO timestamp of when the agent run consumed this human message (stopped being pending). */
  consumedAt?: string
  /**
   * Server-owned. Set when an edit of the latest message replaced this row: the original message and
   * every reply row of its turn. Replaced rows stay stored but are hidden from chat history.
   */
  replacedAt?: string
  /** Server-owned: the edited message that replaced this row. */
  replacedByMessageId?: string
  /**
   * Server-owned, on an edited message: the message it replaces and where that message entered the
   * agent's session. The runner rewinds the session to just before that entry before delivering it.
   * No `sessionEntryId` means the original was stopped before it reached the session: nothing to rewind.
   */
  editOf?: { messageId: string; sessionEntryId?: string; executionId: string }
  /** Server-owned claim while an edit of this message is being applied; a second edit is refused. */
  editInProgress?: { token: string; startedAt: string }
}

export type StreamEvent =
  | {
      type: 'execution_snapshot'
      executionId: string
      status: ExecutionStatus
      executionVersion: number
    }
  | {
      type: 'agent'
      agentId: string
      scope?: ChatScope
      executionId?: string
      executionStatus?: ExecutionStatus
    }
  | { type: 'thinking'; text: string; streamGroupId?: string }
  | { type: 'thinking_end'; durationMs: number; streamGroupId?: string }
  | { type: 'text'; text: string; streamGroupId?: string }
  | { type: 'tool_start'; toolCallId: string; toolName: string; args: string; streamGroupId?: string }
  | { type: 'tool_args_delta'; toolCallId: string; delta: string; streamGroupId?: string }
  | { type: 'tool_update'; toolCallId: string; result: string; streamGroupId?: string }
  | { type: 'tool_end'; toolCallId: string; result: string; isError: boolean; streamGroupId?: string }
  // System messages shown separately from assistant responses. transientId marks client-only notices
  // that can be removed later by a matching system_message_clear event or replaced by a matching
  // persisted system row.
  | { type: 'system_message'; text: string; transientId?: string }
  | { type: 'system_message_clear'; transientId: string }
  // Transient turn-phase marker on the same stream: 'waiting_sandbox' fires only while backend-
  // reported blocking sandbox setup/reconciliation outlasts a short debounce; 'sandbox_ready'
  // follows successful completion of that contiguous setup batch. Lets the UI show a distinct "waiting for the sandbox" state
  // instead of the generic thinking indicator. Older clients ignore the type; newer clients ignore
  // unknown phase values.
  | {
      type: 'execution_phase'
      phase: 'waiting_sandbox' | 'sandbox_ready' | 'sandbox_recovery_wait' | 'maintenance_queue'
    }
  // Compaction events (for programmatic use; text shown via system_message)
  | { type: 'compaction_start'; reason: 'auto' | 'manual' }
  | { type: 'compaction_end'; success: boolean; aborted: boolean; error?: string }
  // Flush the agent response and reset the collector -- when interrupted
  | { type: 'flush_agent' }
  | {
      type: 'done'
      response: string
      usage?: SessionUsage
      metadata?: MessageMetadata
      messageId?: string
      /** Stream group this terminal event finalizes (the runner's currentStreamGroupId). */
      streamGroupId?: string
      /** All persisted row ids for this turn (M1 + M2 for tool turns). Enables race-free swap. */
      messageIds?: string[]
    }
  | { type: 'error'; message: string }

// Core interfaces
export interface Task {
  id: string
  typeId: string
  status: TaskStatus
  currentStepIndex: number
  title: string
  description: string
  metadata: Record<string, unknown>
  parentTaskId: string | null
  squadId: string | null
  rewindCount: number
  createdAt: Date
  updatedAt: Date
}

export interface UsageTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
}

/**
 * A snapshot of an agent session's usage.
 *
 * `stats` is CUMULATIVE for the whole session, not for one execution: pi's
 * session stats are reloaded from the persisted session file, so each capture
 * reports the running total since the session began. Storing it on an
 * execution row is therefore a snapshot at that execution's end, and summing
 * `stats` across executions overcounts enormously (observed live: a stream
 * reporting 185.3B tokens whose true usage was ~1.6B).
 *
 * `delta` is what THIS execution alone consumed, measured against a baseline
 * captured after the session was opened for it. Sum `delta` across executions;
 * take the last `stats` for an agent total.
 */
export interface SessionUsage {
  stats: {
    userMessages: number
    assistantMessages: number
    totalMessages: number
    tokens: UsageTokens
    cost: number
  }
  context: {
    tokens: number
    contextWindow: number
    percent: number
  } | null
  /** This execution's own consumption. Absent on rows written before deltas existed. */
  delta?: {
    tokens: UsageTokens
    cost: number
  }
}

/** See {@link MessageMetadata.parkedWorkStream}. */
export interface ParkedWorkStreamChat {
  workStreamRef: string
  /** Waiting for capacity (it has work and the squad is full) or waiting on someone (nothing to do yet). */
  waitingFor: 'capacity' | 'someone'
}

export interface Message {
  /** Chat presentation: an intervention waiting for consumption; derived on API reads. */
  queued?: boolean
  /**
   * Derived on API reads: this pending row is the opening message of a turn that ended before the
   * message reached the agent (Stop held it back). It is still the latest message, and can be edited
   * unless other queued input is ahead of it (`queuedBefore`), which would reach the agent first.
   */
  heldBack?: { queuedBefore: boolean }
  id: string
  agentId: string
  role: MessageRole
  content: string
  metadata: MessageMetadata | null
  pending: boolean
  injectedAt?: Date | null
  createdAt: Date
}

export interface Artifact {
  id: string
  agentId: string
  taskId: string
  stepIndex: number
  name: string
  contentType: string
  content: string
  createdAt: Date
}

// Agent context types
export interface WorkflowAgentContext {
  taskId: string
  stepIndex: number
}

export interface ManagerAgentContext {
  scope: { type: string; id?: string }
}

export type AgentContext = WorkflowAgentContext | ManagerAgentContext | Record<string, unknown>

// Unified agent instance
export interface AgentMetadata {
  name?: string
  description?: string
  /** Short dynamic display summary set by the agent, 3-6 words preferred. */
  purpose?: string
  [key: string]: unknown
}

/** `GET /api/agents?view=summary`: enough to place an agent in a list, and nothing heavy. */
export type AgentSummary = Pick<Agent, 'id' | 'agentTypeId' | 'squadId' | 'parentAgentId' | 'status'>

/**
 * Where an agent's model chain comes from, in resolution order: an agent model override, an agent
 * tier override, a workflow participant's tier or model, the agent type's model, the agent type's
 * tier, then the instance default. A subagent that inherited its parent's chain reports
 * `inherited-parent-chain` instead of `agent-model-override`.
 */
export type AgentModelSourceKind =
  | 'agent-model-override'
  | 'inherited-parent-chain'
  | 'agent-tier-override'
  | 'workflow-tier'
  | 'workflow-model'
  | 'agent-type-model'
  | 'agent-type-tier'
  | 'instance-default'

export interface AgentModelSource {
  kind: AgentModelSourceKind
  /** Tier slug, for the tier kinds. */
  tier?: string
  /** Tier display label, when the tier exists. */
  tierLabel?: string
}

/** An agent's resolved model chain and its source, as its next turn would use it. */
export interface AgentModelResolution {
  /** Comma-separated priority list. Empty when the source cannot resolve (see `error`). */
  chain: string
  source: AgentModelSource
  /** Why the chain cannot resolve, for example a disabled tier. The agent's next turn fails with it. */
  error?: string
  /**
   * The candidate the agent's next turn would select, given the one it uses now. Absent when nothing
   * is usable or the chain cannot resolve.
   */
  nextSelectedModel?: string
}

/** Response of `POST /api/agents/:id/model/apply`. */
export interface AgentModelApplyResult {
  /**
   * `switched`: the model changed now (a running turn uses it from its next model call).
   * `unchanged`: the agent already uses the model its configuration selects.
   * `pending`: the running turn did not confirm in time; the new model applies from the next turn.
   */
  code: 'switched' | 'unchanged' | 'pending'
  selectedModel?: string
  previousModel?: string
  message: string
}

export interface Agent {
  id: string
  agentTypeId: string
  squadId: string | null
  parentAgentId: string | null
  status: AgentStatus
  persist: boolean
  /** Explicit per-agent model spec or comma-separated priority list. Mutually exclusive with `tierOverride`. */
  modelOverride: string | null
  /** Per-agent model tier slug; the agent follows that tier's current chain. Mutually exclusive with `modelOverride`. */
  tierOverride?: string | null
  /** The configured model priority list (the resolved chain when `modelResolution` is present). */
  configuredModel?: string
  /** The resolved chain and its source. Present on single-agent responses (`GET /api/agents/:id`, `PATCH`). */
  modelResolution?: AgentModelResolution
  /**
   * Whether the caller may change this agent (`agents:update`, or owning a private agent). Present only on
   * `GET /api/agents/:id`.
   */
  canUpdate?: boolean
  /** The actually-selected single model spec in use (after fallback). May differ from configuredModel when a priority list is configured. */
  selectedModel?: string
  /** Whether the selected/effective model accepts image input according to the Pi registry. */
  selectedModelSupportsImages?: boolean
  /**
   * Set when the selected or configured model spec is not in the current model catalog (for example
   * a stored spec a catalog update removed). Image support is then unknown and left unset.
   */
  modelSpecWarning?: string
  metadata: AgentMetadata | null
  context: AgentContext
  questionData: QuestionData | null
  sessionUsage: SessionUsage | null
  dormantAt: Date | null
  terminatedAt: Date | null
  lastMessageAt: Date | null
  lastHumanMessageAt: Date | null
  /** First ~280 chars of the most recent message, for a conversation preview. */
  lastMessagePreview: string | null
  createdAt: Date
  updatedAt: Date
  /** Federation handle published to peers (the `<handle>` in amtp://<instanceId>/<handle>), or null. */
  amtpHandle: string | null
  /** SPKI public PEM of the agent's constant identity key, or null while key-pending. */
  identityPublicKey: string | null
  /** Whether the agent's federation mailbox is open to inbound remote mail. */
  inboundOpen: boolean
}

// Unified execution (single wake-up cycle)
export interface Execution {
  id: string
  agentId: string
  status: ExecutionStatus
  message: string | null
  imageIds: string[] | null
  wakeEligible: boolean
  usage: SessionUsage | null
  error: string | null
  /** Structural failure class; only set on terminal `failed` rows. Nullable for older rows. */
  failureClass: ExecutionFailureClass | null
  /** Bounded machine-readable reason code for `failureClass`. Nullable for older rows. */
  failureReason: string | null
  startedAt: Date
  runStartedAt: Date | null
  endedAt: Date | null
}

/** Stored failure-class values (schema enum `execution_failure_class`). */
export const EXECUTION_FAILURE_CLASSES = [
  'provider_transport',
  'provider_model',
  'platform_pre_tool_refusal',
  'execution_failure',
] as const
export type ExecutionFailureClass = (typeof EXECUTION_FAILURE_CLASSES)[number]

// API types
export type OperationsRecommendationStatus = 'open' | 'acknowledged' | 'dismissed' | 'resolved'
export const OPERATIONS_RECOMMENDATION_TRANSITIONS: Readonly<
  Record<OperationsRecommendationStatus, readonly OperationsRecommendationStatus[]>
> = {
  open: ['acknowledged', 'dismissed', 'resolved'],
  acknowledged: ['open', 'dismissed', 'resolved'],
  dismissed: ['open'],
  resolved: ['open'],
}
export type OperationsRecommendationConfidence = 'low' | 'medium' | 'high'
export type OperationsSignalType =
  | 'missing_command'
  | 'ad_hoc_install'
  | 'permission_failure'
  | 'runtime_unavailable'
  | 'repeated_tool_failure'
  | 'workaround_discussion'

export type OperationsRemediation =
  | { type: 'add_sandbox_package'; package: string }
  | { type: 'update_sandbox_runtime'; runtime: string }
  | { type: 'review_sandbox_permission'; tool: string }
  | { type: 'improve_agent_tooling'; tool: string }
  | { type: 'update_agent_guidance'; topic: string }

export interface OperationsBaseline {
  sampleSize: number
  avgDurationMs: number
  avgTokens: number
  failedToolCalls: number
  estimatedAvoidableRetries: number
}

export interface OperationsRecommendationSummary {
  id: string
  squadId: string
  policy: 'recommendation-only'
  status: OperationsRecommendationStatus
  confidence: OperationsRecommendationConfidence
  title: string
  summary: string
  proposedRemediation: OperationsRemediation
  recurrence: { occurrences: number; executions: number; agents: number }
  baseline: OperationsBaseline
  comparison: null
  firstSeenAt: Date
  lastSeenAt: Date
  resolvedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface OperationsRecommendationEvidence {
  id: string
  executionId: string | null
  messageId: string | null
  signalTypes: OperationsSignalType[]
  occurrenceCount: number
  summary: string
  failedToolCalls: number
  estimatedAvoidableRetries: number
  observedAt: Date
}

export interface OperationsRecommendationEvent {
  id: string
  action: 'created' | 'evidence_added' | 'status_changed'
  actor: string
  fromStatus: OperationsRecommendationStatus | null
  toStatus: OperationsRecommendationStatus | null
  createdAt: Date
}

export interface OperationsRecommendationDetail extends OperationsRecommendationSummary {
  evidence: OperationsRecommendationEvidence[]
  events: OperationsRecommendationEvent[]
}

export interface CreateTaskInput {
  typeId: string
  title: string
  description: string
  metadata?: Record<string, unknown>
  parentTaskId?: string
  squadId?: string
  autoStart?: boolean
}

export interface UpdateTaskInput {
  title?: string
  description?: string
  metadata?: Record<string, unknown>
}

export interface CreateMessageInput {
  role: MessageRole
  content: string
  metadata?: MessageMetadata
  pending?: boolean
}

// Checkpoint type for workflow steps (true = pause for review after step completes)
export type Checkpoint = boolean

// Task type definition
export interface TaskType {
  id: string
  name: string
  description: string | null
  systemPrompt: string
  schema: Record<string, unknown>
  createdAt: Date
  updatedAt: Date
}

// Workflow step definition
export interface TaskTypeStep {
  id: string
  taskTypeId: string
  stepIndex: number
  agentTypeId: string
  checkpoint: Checkpoint
}

// Task type with steps (for API responses)
export interface TaskTypeWithSteps extends TaskType {
  steps: TaskTypeStep[]
}

export const INTEGRATION_CAPABILITIES = [
  'agent_tools',
  'webhook_ingress',
  'messaging',
  'memory_source',
  'notification_sink',
] as const

export type IntegrationCapability = (typeof INTEGRATION_CAPABILITIES)[number]

export interface AgentTypeIntegrationPolicyV1 {
  version: 1
  allow: Record<string, IntegrationCapability[]>
}

/**
 * An agent type's override of the tool-search labels (YAML `tools.search`, `tools.direct`,
 * `tools.deferred`): `auto` decides per session, `on` skips the size check, `off` declares every tool.
 */
export interface AgentTypeToolSearchPolicy {
  search?: 'auto' | 'on' | 'off'
  /** Name patterns (`*` wildcard) always declared up front. Wins over `deferred`. */
  direct?: string[]
  /** Name patterns that may be loaded on demand. */
  deferred?: string[]
}

// Agent type definition
export interface AgentType {
  /** Reserved for a Ficus-managed role, not a work-flow participant. */
  systemOnly?: boolean
  id: string
  model: string
  tier?: string | null
  name: string
  description: string | null
  systemPrompt: string
  /** Ordered ids of shared prompts composed after systemPrompt at runtime. */
  includes: string[]
  /** systemPrompt + enabled includes, exactly as agents receive it (read-only, API detail only). */
  resolvedSystemPrompt?: string
  skills: string[] | null
  extensions: string[] | null
  toolsAllow: string[] | null
  toolsDeny: string[] | null
  toolSearch?: AgentTypeToolSearchPolicy | null
  integrationCapabilities?: AgentTypeIntegrationPolicyV1 | null
  earlyMarginTokens: number | null
  inFlightMarginTokens: number | null
  yamlFieldOverrides: string[]
  hasTemplate?: boolean
  disabled: boolean
  createdAt: Date
  updatedAt: Date
}

export interface SharedPrompt {
  id: string
  name: string
  description: string | null
  content: string
  yamlFieldOverrides: string[]
  hasTemplate?: boolean
  disabled: boolean
  createdAt: Date
  updatedAt: Date
}

// Checkpoint info for UI display
export interface CheckpointInfo {
  taskId: string
  stepIndex: number
  totalSteps: number
  checkpoint: Checkpoint
  agentTypeId: string
  agentTypeName?: string
}

// Input types for checkpoint actions
export interface ApproveCheckpointInput {
  comment?: string
}

export interface RejectCheckpointInput {
  reason: string
}

// Frequency for scheduled tasks
export type Frequency = 'once' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom'

// Overlap policy for scheduled tasks
export type OverlapPolicy = 'skip' | 'queue' | 'cancel'

// Task template for creating tasks from schedules
export interface TaskTemplate {
  typeId: string
  title: string
  description?: string
  metadata?: Record<string, unknown>
}

// Scheduled task
export interface ScheduledTask {
  id: string
  name: string
  enabled: boolean
  frequency: Frequency
  cronExpression: string | null
  time: string | null // HH:MM format
  dayOfWeek: number | null // 0-6
  dayOfMonth: number | null // 1-31
  timezone: string
  overlapPolicy: OverlapPolicy
  taskTemplate: TaskTemplate
  lastTriggeredAt: Date | null
  nextTriggerAt: Date | null
  createdAt: Date
  updatedAt: Date
}

// Input types
export interface CreateScheduledTaskInput {
  name: string
  enabled?: boolean
  frequency: Frequency
  cronExpression?: string
  time?: string
  dayOfWeek?: number
  dayOfMonth?: number
  timezone?: string
  overlapPolicy?: OverlapPolicy
  taskTemplate: TaskTemplate
}

export interface UpdateScheduledTaskInput {
  name?: string
  enabled?: boolean
  frequency?: Frequency
  cronExpression?: string
  time?: string
  dayOfWeek?: number
  dayOfMonth?: number
  timezone?: string
  overlapPolicy?: OverlapPolicy
  taskTemplate?: TaskTemplate
}

// Chat types
export interface ChatScope {
  type: ChatScopeType
  id?: string
}

export interface ChatRequest {
  message: string
  agentId?: string
  scope?: ChatScope
  imageIds?: string[] // Optional pre-uploaded image IDs
}

export interface PushSubscription {
  id: string
  endpoint: string
  userAgent: string | null
  createdAt: Date
}

// Pending Action types for Action Center
export type PendingActionType =
  | 'squad-question'
  | 'agent-question'
  | 'agent-error'
  | 'workstream-review'
  | 'workstream-blocked'
  | 'assistant-needs-input'
  | 'workstream-delivery'

// An async agent question (status stays open; the agent keeps working). Visible in the conversation
// view (pending, near the input) and the context tab (answered history) to anyone with canonical
// agents:read on the agent; routed to the Action Center/push only as an attention item for direct
// recipients and authorized watchers. `audienceResolution` keeps its physical name for wire
// compatibility and records legacy-compatible attention-routing resolution state.
export type AgentQuestionStatus = 'open' | 'answered' | 'dismissed'

export type AgentQuestionAnswerDeliveryStatus = 'pending' | 'delivering' | 'delivered' | 'failed'

/**
 * Why a failed answer was refused rather than lost in transit: the workflow attempt it was asked
 * from was replaced, or its work stream had already finished or been canceled. The agent certainly
 * did not receive it, and a retry cannot deliver it. Current servers pass an answer to a replaced or
 * finished attempt on instead (AgentQuestionAnswerForward); `attempt-replaced` remains for answers
 * refused before that. `no-recipient`: the attempt was no longer running and nobody was left to take
 * the answer on (the asker had stopped, no live agent held the work, and the squad had no live
 * manager).
 */
export type AgentQuestionAnswerRefusal = 'attempt-replaced' | 'no-recipient' | 'stream-done' | 'stream-canceled'

/** Who received an answer that was passed on instead of going to the asking agent's own attempt. */
export interface AgentQuestionAnswerForwardRecipient {
  /**
   * `current-work`: an agent running the stream's active work. `delivery`: the stream's delivery
   * participant at completion-ready. `owner`: the stream's owner agent, when nothing was running.
   * `asker`: the asking agent itself, as a plain message, when nobody else could take it on (for a
   * replaced attempt: no running attempt of the same step or agent). `manager`: the squad's manager,
   * when the asker had stopped too.
   */
  role: 'current-work' | 'delivery' | 'owner' | 'asker' | 'manager'
  agentId: string
  /** The agent's display label when the answer was passed on. */
  label: string
  /** The attempt the recipient was running, for `current-work`. */
  attemptId?: number
  stepId?: string
}

/**
 * An answer passed on because the attempt it was asked from was no longer running: it had finished
 * normally (`attempt-finished`) or been replaced (`attempt-replaced`). The answer was delivered to
 * the recipients, not dropped.
 */
export interface AgentQuestionAnswerForward {
  reason: 'attempt-finished' | 'attempt-replaced'
  workStreamId: string
  /** The attempt the question was asked from. */
  originAttemptId: number
  originStepId?: string
  recipients: AgentQuestionAnswerForwardRecipient[]
  forwardedAt: string
  /** Set once the asking agent was shown the answer in a later assignment in the same stream. */
  askerShownInAttemptId?: number
}

export interface AgentQuestionAnswerDelivery {
  status: AgentQuestionAnswerDeliveryStatus
  generation: number
  attemptCount: number
  nextAttemptAt: string | null
  lastError: string | null
  deliveredAt: string | null
  canRetry: boolean
  /** Set only on a failed delivery that was refused; absent from older servers. */
  refusal?: AgentQuestionAnswerRefusal | null
  /** Set on a delivered answer that was passed on to someone other than the asking attempt. */
  forwarded?: AgentQuestionAnswerForward | null
}

export interface AgentQuestion {
  id: string
  agentId: string
  squadId: string | null
  ownerUserId: string | null
  executionId?: string | null
  audienceResolution?: 'pending' | 'resolved' | 'unroutable' | 'legacy-unresolved' | null
  questionData: QuestionData
  status: AgentQuestionStatus
  answer: string | null
  answeredByUserId: string | null
  /**
   * Set when the asking agent closed its own question by relaying a human's answer given in another
   * channel (no human answered in Ficus; `answeredByUserId` is null). `answerSource` says where.
   */
  answerRelayedByAgentId?: string | null
  answerSource?: string | null
  createdAt: string
  answeredAt: string | null
  dismissedAt?: string | null
  dismissalReason?: string | null
  dismissedByUserId?: string | null
  dismissedByAgentId?: string | null
  answerDelivery?: AgentQuestionAnswerDelivery
  /** The workflow attempt the question was asked from; null outside a flow and on older rows. */
  flowAttempt?: { workStreamId: string; attemptId: number } | null
}

export interface QuestionActionData {
  agentId: string
  agentTypeId: string
  questionData: QuestionData
}

export interface CheckpointActionData {
  stepIndex: number
  totalSteps: number
  agentTypeId: string
}

export interface BlockedActionData {
  stepIndex: number
  agentTypeId: string
}

export interface FailedActionData {
  stepIndex: number
  reason?: string
}

export interface SquadQuestionActionData {
  agentId: string
  agentName: string | null
  agentTypeId: string
  squadId: string
  squadName: string
  questionData: QuestionData
}

export interface WorkStreamActionData {
  workStreamNumber?: number
  workStreamId: string
  workStreamTitle: string
  squadId: string
  squadName: string
  /** The open review/manual wait this action resolves (POST /workstreams/:id/waits/:waitId/resolve). */
  waitId: string
  wait: WorkStreamWait
  /** True when an assigned-reviewer gate names reviewers but none is active. Presentation only. */
  noActiveAssignedReviewer?: true
  /**
   * Server-classified: this wait is the stream's final delivery approval (a
   * workflow `review-approval` completion gate). Clients present it as a review,
   * not a blocker. Omitted when false and by older servers.
   */
  deliveryApproval?: true
  /**
   * Server-classified: this delivery approval is a merge review, the review a person gives before a
   * stream that asked for a human-merged delivery is merged locally. Clients open the review screen
   * (with its Changes tab) rather than approving in place. Omitted otherwise and by older servers.
   */
  mergeReview?: true
  /**
   * Server-classified: this wait is a workflow paused at its attempt limit. Raise limit (the
   * `raise-limit` flow command at `flowVersion`) unblocks it. Omitted otherwise and by older servers.
   */
  attemptLimit?: WorkflowAttemptLimitPause & { flowVersion: number }
  focus: {
    kind: 'workstream-wait'
    workStreamId: string
    waitId: string
  }
  assigneeAgentId: string | null
  assigneeName: string | null
  /** The assignee's type, so clients lead with it ("Engineer") instead of its name. Omitted by older servers. */
  assigneeAgentTypeId?: string
  completionMode: WorkStreamCompletionMode
  /** How a reviewed-merge or auto-merge stream merges; omitted for other modes and by older servers. */
  mergeMethod?: WorkStreamMergeMethod
  prompt: WorkStreamPrompt
}

export interface AgentQuestionActionData {
  questionId: string
  agentId: string
  agentName: string | null
  agentTypeId: string
  squadId: string | null
  squadName: string | null
  ownerUserId: string | null
  questionData: QuestionData
  answerDelivery?: AgentQuestionAnswerDelivery
  /**
   * The work stream the question was asked from, when it has exactly one origin (the same rule its
   * push notification uses). Omitted for questions outside a work stream and by older servers.
   */
  workStream?: { id: string; number: number; title: string }
}

// An agent halted by a provider/rate-limit error (status waiting-input with an exhaustion question).
// These can be resumed individually or in bulk ("Continue all") once the provider recovers.
export interface AgentErrorActionData {
  /** Runtime-owned recovery; never handled by generic provider Continue/all. */
  recovery?: { id: string; structured: StructuredManualWait }
  agentId: string
  agentName: string | null
  agentTypeId: string
  squadId: string | null
  squadName: string | null
  ownerUserId: string | null
  reason: string
}

// A task delegated from a saved Assistant conversation whose delegate reported `needs-input`:
// work is blocked on the owner's answer, which is given inside that conversation.
export interface AssistantTaskActionData {
  conversationId: string
  conversationTitle: string
  taskId: string
  taskLabel: string
  ownerUserId: string
  agentId: string | null
  squadId: string | null
  squadName: string | null
  /** The latest update on the task, usually the question itself. */
  question: string
  updateMessageId: string | null
  updateCreatedAt: string | null
}

/**
 * A code-host delivery gate a person must act on outside Ficus: the pull request
 * needs a human review or merge. It has no wait; the provider settles it, so the
 * action carries no response controls. Clients that do not recognize the type ignore it.
 */
export interface WorkStreamDeliveryActionData {
  workStreamId: string
  workStreamNumber?: number
  workStreamTitle: string
  squadId: string
  squadName: string
  /** The server-classified human delivery gate (`WorkStream.delivery.kind`). */
  deliveryKind: 'review' | 'merge'
  /** Designated delivery pull requests, primary first. */
  pullRequests: Array<{ repository: string; number: number; url?: string }>
  focus: { kind: 'workstream'; workStreamId: string }
}

export type PendingActionData =
  | SquadQuestionActionData
  | AgentQuestionActionData
  | AgentErrorActionData
  | WorkStreamActionData
  | AssistantTaskActionData
  | WorkStreamDeliveryActionData

export interface PendingAction {
  id: string
  type: PendingActionType
  priority: number
  createdAt: string
  canRespond: boolean
  /** The viewer can decide this gate only because no assigned reviewer is active. Presentation only. */
  workflowGateFallbackBasis?: Extract<WorkflowGateDecisionBasis, 'owner' | 'admin'>
  /**
   * True when this item alerts the viewer (inbox message and push) rather than only being listed:
   * its push audience, before personal push preferences. Set for questions and human gates only;
   * omitted otherwise and by older servers.
   */
  alerts?: boolean
  // Squad actions
  squadId?: string
  squadName?: string
  data: PendingActionData
}

// Squad Preset definitions
export interface SquadPreset {
  workflows?: import('./schemas').SquadPresetWorkflows | null
  id: string
  name: string
  description: string | null
  purpose: string | null
  defaultAgents: string[]
  managerInstructions: string | null
  yamlFieldOverrides: string[]
  hasTemplate?: boolean
  disabled: boolean
  createdAt: Date
  updatedAt: Date
}

// Squad presets
export type SquadStatus = 'active' | 'paused' | 'archived'

export type SandboxStatus = 'none' | 'initializing' | 'ready' | 'failed'

/** Physical runtime states returned by managed sandbox status endpoints. */
export type SandboxRuntimeState =
  'not_found' | 'pending' | 'starting' | 'running' | 'succeeded' | 'failed' | 'terminating' | 'unknown'

export type LocalDeploymentVisibility = 'private' | 'public'
export type LocalDeploymentMode = 'managed' | 'attached'
export type LocalDeploymentStatus = 'starting' | 'running' | 'restarting' | 'unhealthy' | 'crashed' | 'stopped'
export type LocalDeploymentRestartPolicy = 'always' | 'never'

/**
 * Why a managed local app last stopped:
 * - `oom_kernel` / `oom_systemd`: killed for memory (the kernel OOM killer, or
 *   systemd-oomd under sustained memory pressure);
 * - `exited`: the app's command exited on its own;
 * - `signal`: ended by a signal from outside Ficus, with no memory kill recorded;
 * - `manual_stop`, `restart`, `health_check_restart`, `archived`, `migration`:
 *   Ficus stopped it (SIGTERM, then SIGKILL after a grace period);
 * - `cleanup_unverified`: stop intent was saved, but the executor did not prove cleanup.
 * - `cleanup_released`: an operator released the app without proof its process exited.
 * - `session_lost`: the app and its launcher ended together, so nothing was recorded;
 * - `restart_deferred`: not a stop. Its automatic restart is being held off
 *   because its box is overloaded, and no earlier stop was recorded to carry
 *   that note. Removed when the overload episode ends.
 */
export type LocalDeploymentStopReason =
  | 'oom_kernel'
  | 'oom_systemd'
  | 'exited'
  | 'signal'
  | 'manual_stop'
  | 'restart'
  | 'health_check_restart'
  | 'archived'
  | 'migration'
  | 'sandbox_stop'
  | 'sandbox_restart'
  | 'session_lost'
  | 'cleanup_unverified'
  | 'cleanup_released'
  | 'restart_deferred'

export interface LocalDeploymentLastStop {
  reason: LocalDeploymentStopReason
  /** One sentence for people: what stopped the app and how it ended. */
  detail: string
  /** The app command's exit status, when its launcher recorded one. */
  exitCode: number | null
  at: string
}

/**
 * Whether the app's last launch ran in its own memory group (a workload cgroup
 * leaf), so a memory kill stops only this app and its reason is recorded.
 * `unavailable` carries the reason it could not be set up in `detail`.
 */
export interface LocalDeploymentMemoryGroup {
  state: 'isolated' | 'unavailable'
  detail: string | null
}

export interface LocalDeployment {
  id: string
  squadId: string
  sandboxId: string
  name: string
  /**
   * Optional hostname alias: on a hosted instance (per-app hosts) the app is
   * served at `<tenant>--<alias>.<apps domain>` and `urlPathOrHost` uses that
   * host; its id host redirects there. Null (or absent from older servers) when
   * the app has none.
   */
  alias?: string | null
  port: number
  targetHost: string
  /** The link to open, copy or share: the alias host when the app has an alias, else the id host or path. */
  urlPathOrHost: string
  visibility: LocalDeploymentVisibility
  mode: LocalDeploymentMode
  status: LocalDeploymentStatus
  keepSandboxAlive: boolean
  command?: string | null
  cwd?: string | null
  /** Absolute sandbox-side path of the log file Ficus tails for attached deployments. Null for managed (launcher owns logging) and for attached deployments registered without one. */
  logPath?: string | null
  envSecretRefs?: string[] | null
  processId?: string | null
  /** Durable managed launch identity; `idle` when no run is outstanding, null for legacy records. */
  managedRunId?: string | null
  /** Hash of the runtime incarnation the current run was dispatched into; null when unknown. */
  managedRunRuntime?: string | null
  restartPolicy: LocalDeploymentRestartPolicy
  restartCount: number
  /** How the app last stopped; null when it has not stopped yet (or older servers). */
  lastStop?: LocalDeploymentLastStop | null
  /** Managed apps: the memory group of the last launch; null before the launcher reported it. */
  memoryGroup?: LocalDeploymentMemoryGroup | null
  createdByAgentId?: string | null
  createdAt: string
  updatedAt: string
  archivedAt?: string | null
  expiresAt?: string | null
}

export interface CreateLocalDeploymentInput {
  name: string
  /**
   * Optional hostname alias (lowercase letters, digits, single hyphens). Needs
   * per-app hosts (FICUS_APPS_DOMAIN); refused when it is taken, reserved,
   * invalid, or freed by another app within the last 24 hours.
   */
  alias?: string | null
  /**
   * OMIT THIS. Ficus assigns a free port and passes it to the app as `$PORT`,
   * which is the only way it can guarantee the port is actually free.
   *
   * A VM machine runs every squad's box as a user on ONE host, sharing one
   * loopback — unlike docker/k8s, where each sandbox has its own network
   * namespace and two squads may both use 3000 harmlessly. Supplying a port
   * there is a claim on a machine-wide resource, so an explicit port is
   * rejected when another live deployment already holds it.
   */
  port?: number
  visibility?: LocalDeploymentVisibility
  mode?: LocalDeploymentMode
  command?: string
  cwd?: string
  /**
   * ATTACHED ONLY. Path of a log file the app already writes, so the panel can
   * stream it. May be relative to the squad workspace; must resolve inside it
   * (`..` escapes and absolute paths outside are rejected). Rejected for
   * managed deployments.
   */
  logPath?: string | null
  envSecretRefs?: string[]
  restartPolicy?: LocalDeploymentRestartPolicy
}

export interface LocalDeploymentLogs {
  localDeploymentId: string
  lines: string[]
}

export type DeploymentAppType = 'static' | 'spa' | 'next' | 'api' | 'container' | 'db' | 'worker' | 'unknown'
export type DeploymentProviderId =
  'vercel' | 'github-pages' | 'railway' | 'supabase' | 'digitalocean' | 'cloudflare' | 'netlify'
export type DeploymentProviderAuth = 'api_token' | 'oauth_device' | 'browser_login'
export type DeploymentProviderBillingRisk = 'project_create' | 'always_on' | 'managed_db' | 'public_egress'

/** A squad-owned declarative toolchain realized in its managed sandboxes. */
export interface SandboxToolchainConfig {
  packages: string[]
  setupScript?: string
}

export type SandboxToolchainStatus = 'pending' | 'installing' | 'running_setup' | 'ready' | 'failed'

export interface Squad {
  /** Effective workflow after squad and preset defaults are resolved. */
  defaultWorkflow?: import('./workflows').WorkflowSource
  id: string
  name: string
  purpose: string
  status: SquadStatus
  squadPresetId: string | null
  defaultAgents: string[]
  managerAgentId: string | null
  context: string | null
  typeContext: Record<string, string> | null
  /** Assigned voice profile id; null = the instance default (see docs/wiki/public-voice.md). */
  publicVoiceId?: string | null
  /** The squad's own voice layer. */
  publicVoice?: import('./public-voice').SquadPublicVoice | null
  isAnonymous: boolean
  globalCollaborationEnabled: boolean
  order: number
  metadata: Record<string, unknown>
  sandboxStatus: SandboxStatus
  /**
   * Max simultaneously-admitted work streams (status `active`).
   * null = unlimited (today's behavior). Queued streams wait for a slot.
   */
  maxConcurrentWorkStreams: number | null
  /**
   * Auto-park grace: an `active` stream with an open wait older than this
   * many minutes is parked (→ `queued`) by the admission maintenance pass.
   * null → default 30; 0 = park immediately. Negative values are rejected.
   */
  blockedGraceMinutes: number | null
  /**
   * Consultants idle at least this many days (no message since, or never messaged and
   * created that long ago) are made dormant automatically. null = off.
   */
  consultantIdleDormancyDays: number | null
  /** host runtime: absolute directory this squad works in; null = default. Ignored by other runtimes. */
  hostWorkspacePath: string | null
  /** Avatar image id (in the images table) + a freshly-signed URL to display it (null if none). */
  avatarImageId: string | null
  avatarUrl: string | null
  createdAt: Date
  updatedAt: Date
  archivedAt: Date | null
}

export interface CreateSquadInput {
  name: string
  purpose: string
  squadPresetId?: string
  defaultAgents?: string[]
  context?: string
  typeContext?: Record<string, string>
  metadata?: Record<string, unknown>
  globalCollaborationEnabled?: boolean
  /** host runtime: absolute directory this squad works in. */
  hostWorkspacePath?: string
}

export interface UpdateSquadInput {
  name?: string
  purpose?: string
  status?: SquadStatus
  defaultAgents?: string[]
  context?: string | null
  typeContext?: Record<string, string | null> | null
  metadata?: Record<string, unknown>
  globalCollaborationEnabled?: boolean
  /** Max simultaneously-admitted work streams; null = unlimited. Lowering never evicts admitted streams. */
  maxConcurrentWorkStreams?: number | null
  /** Auto-park grace minutes for active streams with open waits; null → default 30; 0 = immediate. */
  blockedGraceMinutes?: number | null
  /** Make consultants dormant after this many idle days (1–3650); null = off. */
  consultantIdleDormancyDays?: number | null
  /**
   * vm runtime: pin the squad's box to a specific machine (`null` unpins →
   * placement default). Ignored by k8s/docker runtimes.
   */
  machineId?: string | null
  /** host runtime: absolute directory this squad works in; null = default. Ignored by other runtimes. */
  hostWorkspacePath?: string | null
}

// Squad Relationship types
export type SquadRelationshipType = 'reports_to' | 'collaborates' | 'depends_on'

export interface SquadRelationship {
  id: string
  sourceSquadId: string
  targetSquadId: string
  relationshipType: SquadRelationshipType
  metadata: Record<string, unknown>
  createdAt: Date
}

export interface CreateSquadRelationshipInput {
  sourceSquadId: string
  targetSquadId: string
  relationshipType: SquadRelationshipType
  metadata?: Record<string, unknown>
}

// Communication-safe identity for a related squad. Relationship visibility must
// not expose the foreign squad's context, metadata, configuration, or runtime state.
export interface SquadRelationshipSummary {
  id: string
  name: string
  purpose: string
  managerAgentId: string | null
}

// Squad with all relationship directions resolved
export interface SquadRelationships {
  reportsTo: SquadRelationshipSummary[] // Squads this squad reports to
  collaborates: SquadRelationshipSummary[] // Peer squads (bidirectional)
  dependsOn: SquadRelationshipSummary[] // Squads this squad depends on
  reportedBy: SquadRelationshipSummary[] // Squads that report to this one (inverse of reportsTo)
  dependedOnBy: SquadRelationshipSummary[] // Squads that depend on this one (inverse of dependsOn)
}

export interface SquadWithRelationships extends Squad {
  relationships: SquadRelationships
}

// Work Stream types
//
// Stored status is deliberately small: `queued` (not admitted, holds no slot,
// sandboxes stopped), `active` (admitted, holds a slot), and the two terminal
// states. Everything richer — blocked / in review / waiting on a question —
// is a typed OPEN WAIT record (`WorkStreamWait`) plus a display state DERIVED
// in serializers (`WorkStreamDerivedState`), never stored.
export type WorkStreamStatus = 'queued' | 'active' | 'done' | 'canceled'

export const WORK_STREAM_STATUSES = ['queued', 'active', 'done', 'canceled'] as const

/**
 * Legacy (pre-consolidation) status vocabulary, accepted in FILTERS and
 * status writes for one release with a deprecation note:
 * `pending` → `queued`, `in_progress`/`blocked`/`review` → `active`.
 */
export const LEGACY_WORK_STREAM_STATUS_MAP: Record<string, WorkStreamStatus> = {
  pending: 'queued',
  in_progress: 'active',
  blocked: 'active',
  review: 'active',
}

/** Map one status value from the legacy vocabulary (pass-through for current values). */
export function mapLegacyWorkStreamStatus(status: string): WorkStreamStatus | undefined {
  if ((WORK_STREAM_STATUSES as readonly string[]).includes(status)) return status as WorkStreamStatus
  return LEGACY_WORK_STREAM_STATUS_MAP[status]
}

/**
 * Statuses that hold a concurrency slot under a squad's
 * maxConcurrentWorkStreams cap: exactly `active`. `queued` (the parked/
 * waiting state) and the terminal statuses hold nothing. This is also exactly
 * the set the sandbox keepalive/warmup layer treats as "live" — queued
 * streams' agents get no running sandboxes.
 */
export const WORK_STREAM_ADMITTED_STATUSES: WorkStreamStatus[] = ['active']

// --- Typed waits ---

export type WorkStreamWaitType = 'dependency' | 'question' | 'review' | 'manual'

/**
 * Typed resolution recorded when a wait closes:
 * `satisfied` (dependency done), `answered` (question), `approved` /
 * `sent_back` (review verdicts), `cleared` (manual clear / edge removed /
 * stream reached a terminal status with the wait still open).
 */
export type WorkStreamWaitResolution = 'satisfied' | 'answered' | 'approved' | 'sent_back' | 'cleared'

export type WorkStreamWaitCreatedBy = 'system' | 'agent' | 'manager' | 'operator'

/**
 * Who must act to clear a manual wait: `human` (the user/operator) or `owner`
 * (the stream's owning agent; the squad manager when it has none). Only `human`
 * manual waits ask for human attention; every actor blocks scheduling and flow
 * progress identically.
 */
export const WORK_STREAM_WAIT_ACTORS = ['human', 'owner', 'manager'] as const
export type WorkStreamWaitActor = (typeof WORK_STREAM_WAIT_ACTORS)[number]

/** One audited correction of a manual wait's actor (append-only, oldest first). */
export interface WorkStreamWaitActorChange {
  from: WorkStreamWaitActor
  to: WorkStreamWaitActor
  changedAt: string
  changedByAgentId: string | null
  changedByUserId: string | null
  note: string | null
}

/** Normalize a possibly missing or unknown actor: anything unrecognized is human (older payloads). */
export function workStreamWaitActor(wait: { actor?: string | null }): WorkStreamWaitActor {
  return wait.actor === 'owner' || wait.actor === 'manager' ? wait.actor : 'human'
}

export interface WorkStreamWait {
  /** Read-only exact-reference annotation; never writable by clients. */
  workflowHumanGate?: boolean
  /**
   * Read-only, on a workflow gate's wait: who decides the gate (its step's approver; `reviewers`
   * for a decision step). Clients pass it to `mayDecideWorkflowGate`. Omitted on other waits and by
   * older servers.
   */
  workflowGateApprover?: WorkflowGateApprover
  /**
   * Read-only: the flow paused at its attempt limit. The stream presents as blocked on a person;
   * Raise limit (the `raise-limit` flow command) clears it. Omitted otherwise and by older servers.
   */
  workflowAttemptLimit?: true
  /** Present only for new structured manual input requests. */
  structured?: StructuredManualWait | null
  /** Missing/null means whole-stream; an ID pins the wait to one flow attempt. */
  flowAttemptId?: number | null
  /** A specialized decision UI owns resolution instead of generic unblock. */
  resolutionHandler?: 'workflow'
  id: string
  workStreamId: string
  type: WorkStreamWaitType
  /**
   * Manual waits only: who must act. Omitted on other wait types and by older
   * servers; consumers treat a missing or unknown actor as `human`.
   */
  actor?: WorkStreamWaitActor
  /** Manual waits only, when the actor was corrected after opening: the audit trail. */
  actorChanges?: WorkStreamWaitActorChange[]
  /** The dependency stream id or agent-question id; null for manual waits. */
  referenceId: string | null
  message: string | null
  createdBy: WorkStreamWaitCreatedBy
  createdByAgentId: string | null
  createdByUserId: string | null
  /**
   * Review waits only (default true): approving this wait completes the
   * stream in the same transaction. False = mid-work checkpoint review —
   * approval resolves the wait and the stream continues.
   */
  completesOnApproval: boolean
  openedAt: string
  closedAt: string | null
  resolution: WorkStreamWaitResolution | null
  resolutionNote: string | null
}

/**
 * Display state derived from executions + open waits (computed in
 * serializers, never stored). Open waits win over a running execution, by
 * type precedence review > question > dependency > manual; `in_progress`
 * requires a RUNNING execution for one of the stream's agents; `idle` is
 * active with no execution and no wait. Resource-wait context is a separate
 * presentation fact; ordinary idle is neutral.
 */
/** Why an otherwise idle stream is waiting: its participant is queued for capacity in a slot pool. */
export interface WorkStreamSlotWait {
  /** The squad's pool key, such as `heavy-work`. */
  poolKey: string
  /** The flow attempt whose participant queued. */
  attemptId: number
  /** One-based place in the pool's grant order. */
  position: number
  /** Waiters queued in the pool, this one included. */
  queuedCount: number
  /** ISO time the participant queued. */
  queuedAt: string
  /**
   * Host-shared pools only: every unit of the machine host's budget is in use, so the queue moves
   * only when a holder (possibly in another squad) releases or its claim expires.
   */
  hostBusy?: boolean
}

export type WorkStreamDerivedState =
  | 'paused'
  | 'in_progress'
  | 'in_review'
  | 'waiting_on_answer'
  | 'waiting_on_dependency'
  /**
   * A completion-ready flow waiting on its own delivery pull request at the
   * code host (CI, merge readiness, automatic merge, or the merge Ficus has not
   * observed yet). Nothing here is a dependency on another stream. Always
   * served with the typed `delivery` fact (kind `external`); presentation
   * selects `delivery_external`, so older clients keep their delivery label.
   */
  | 'awaiting_delivery'
  | 'blocked'
  | 'idle'
  /**
   * The newest terminal execution of an assigned agent FAILED for a reason
   * that needs operator attention (platform admission refusal, or an
   * unclassified/provider failure) — the stream is NOT ordinary `idle`.
   * Cleared deterministically by any newer terminal outcome.
   */
  | 'execution_failed'
  | 'queued'
  | 'done'
  | 'canceled'

/**
 * Detail carried next to derivedState 'execution_failed': the execution the
 * display state was derived from, with its stored structural classification
 * (nullable for legacy rows written before classification existed).
 */
export interface WorkStreamTerminalFailure {
  executionId: string
  failureClass: ExecutionFailureClass | null
  failureReason: string | null
  endedAt: Date
}

export const WORK_STREAM_PRIORITIES = ['critical', 'high', 'normal', 'low'] as const
export type WorkStreamPriority = (typeof WORK_STREAM_PRIORITIES)[number]
export type WorkStreamPromptType = 'text' | 'select' | 'multi_select'
/** Current names only; former names are accepted on input by workStreamCompletionModeSchema. */
export const WORK_STREAM_COMPLETION_MODES = [
  'pr-review',
  'reviewed-merge',
  'auto-merge',
  'review-approval',
  'direct-merge',
  'deliverable',
] as const
export type WorkStreamCompletionMode = (typeof WORK_STREAM_COMPLETION_MODES)[number]

export type WorkStreamSourceLinkKind =
  'memory_document' | 'agent_thread' | 'slack_thread' | 'github_issue' | 'linear_issue' | 'channel_message' | 'url'

export interface WorkStreamSourceLink {
  kind: WorkStreamSourceLinkKind
  /** Memory source squad — required for indexed-memory kinds. */
  sourceSquadId?: string
  /** Adapter-defined source identifier (e.g. 'C0123:1715800000.123' for slack_thread). */
  sourceId?: string
  /** Memory path for memory_document kind. */
  path?: string
  /** Free-text title shown in UI/handoff. */
  title?: string
  /** External URL (Slack permalink, GitHub URL, Linear URL, arbitrary). */
  url?: string
  /** Short context snippet to render alongside the link. */
  snippet?: string
  /** When the link was attached. ISO8601. */
  addedAt: string
}

/** Reserved metadata key. */
export interface WorkStreamMetadataReserved {
  sources?: WorkStreamSourceLink[]
  /** Follow-up work or improvements discovered while completing the stream. */
  nextSteps?: string
  completion?: {
    /** Always the flow's own delivery mode; never rewritten by how the stream merges. */
    mode?: WorkStreamCompletionMode
    completedAt?: string
    /** Present while a reviewed-merge or auto-merge stream merges locally because no code host is usable. */
    merge?: LocalMergeResolution
  }
}

export interface WorkStreamPrompt {
  type: WorkStreamPromptType
  message: string
  options?: string[]
  files?: string[]
}

/** Summary of an agent spawned during work stream creation. */
export interface WorkStreamAgentSummary {
  id: string
  agentTypeId: string
  name?: string | null
  status?: string
}

export interface WorkStreamPause {
  id: string
  pausedAt: string
  reason: string | null
  parkAt: string | null
  agentIds: string[]
}

/** Immutable, server-observed receipt for a platform-created linked worktree. */
export interface WorktreeOwnership {
  workspace: string
  repository: string
  commonDirectory: string
  gitDirectory: string
  worktree: string
  directoryIdentity: string
  branch: string
  /** The base branch chosen at setup; local merge finish and cleanup verify against it. Absent on older receipts. */
  baseBranch?: string
  /** Exact starting OID and source, when provisioning created a new branch. */
  baseCommit?: string
  baseSource?: 'remote' | 'local'
}

export interface WorktreeCleanupInspection {
  workStreamId: string
  autoCleanupWorktree: boolean
  owned: WorktreeOwnership | null
  current: Partial<Record<'repository' | 'worktree' | 'branch', string>>
  bindingsMatch: boolean | null
  cleanup: WorktreeCleanupSummary | null
  /** Snapshot only; retain rechecks under lifecycle locks. */
  recovery: 'retain' | 'retained' | 'in-flight' | 'reclaimed'
}

export interface WorktreeCleanupSummary {
  status: 'pending' | 'deferred' | 'skipped' | 'removing' | 'succeeded' | 'error' | 'retained'
  reason: string | null
  attempts: number
  nextAttemptAt: string
  updatedAt: string
  operationId: string | null
}

/** Current workflow facts, not historical crew membership or permission to act. */
export interface WorkStreamRouting {
  version: number
  /** Open whole-stream holds. Scoped holds appear on the corresponding attempt. */
  waitIds: string[]
  attempts: WorkStreamAttemptRouting[]
  delivery: WorkStreamDeliveryRouting | null
}

export type WorkStreamRoutingState = 'actionable' | 'waiting' | 'queued' | 'paused' | 'unbound'

export interface WorkStreamAttemptRouting {
  attemptId: number
  stepId: string
  actor: 'agent' | 'human' | 'system'
  agentId: string | null
  state: WorkStreamRoutingState
  waitIds: string[]
}

export interface WorkStreamDeliveryRouting {
  attemptId: number
  stepId: string
  agentId: string
  version: number
  state: Exclude<WorkStreamRoutingState, 'unbound'> | 'external'
  waitIds: string[]
}

export interface WorkStream {
  /** Absent on older servers. Null means there is no activated workflow. */
  routing?: WorkStreamRouting | null
  delivery?: import('./status-presentation').WorkStreamDeliveryPresentation
  /**
   * Server-owned: this completion-ready stream builds on these unmerged dependencies, so its delivery
   * waits for them (`selectWorkStreamPresentationState` reads `waiting_on_dependency`). `delivery` is
   * then omitted unless it is a delivery approval. Absent when nothing holds delivery and from older servers.
   */
  deliveryHeldBy?: import('./status-presentation').WorkStreamDeliveryHold[]
  /** Fresh, display-only CI context on the stream's bound PR. Not a wait or delivery fact. */
  pendingCi?: { pullRequestKey: string; expiresAt: string }
  /** Durable platform cleanup state, when an intent exists. */
  worktreeCleanup?: WorktreeCleanupSummary | null
  /** Effective retention setting. Older servers omit this field (retain). */
  autoCleanupWorktree?: boolean
  /** Immutable instance-wide reference. Optional only for older server compatibility. */
  number?: number
  pause?: WorkStreamPause | null
  id: string
  squadId: string
  title: string
  description: string
  status: WorkStreamStatus
  /** Stored (advisory) priority. Effective priority is always computed — see effectivePriority. */
  priority: WorkStreamPriority
  /**
   * Computed priority after blocker boosting (max of stored priority and every
   * open dependent's effective priority). Populated by list/detail endpoints.
   */
  effectivePriority?: WorkStreamPriority
  /** Title of the dependent stream that produced the boost, when effectivePriority differs from priority. */
  effectivePriorityVia?: string
  /**
   * 1-based position among the squad's ELIGIBLE queued streams (all deps done),
   * in admission order. Populated for eligible `queued` streams by list/detail
   * endpoints; dep-blocked queued streams get `waitingOnDependencies` instead.
   */
  queuePosition?: number
  /** Queued but ineligible: at least one dependsOn entry is not done. Never auto-admitted in this state. */
  waitingOnDependencies?: boolean
  /**
   * Server-derived: which kind of waiting the stream is in and how many updates wait for its agents.
   * Present on unfinished, unpaused streams; older servers omit it.
   */
  capacity?: import('./work-stream-capacity').WorkStreamCapacity
  assigneeAgentId: string | null
  ownerAgentId: string | null
  /** The agent that created this work stream (provenance). Null for user-created streams. */
  creatorAgentId: string | null
  /** The human user who requested this work stream (provenance). Null for agent-created streams. */
  requestingUserId: string | null
  assignedReviewerIds?: string[]
  /**
   * Read-only, computed by list and detail endpoints: the assigned reviewers who can no longer
   * decide (disabled or deleted account, or no review permission in the squad any more). When it
   * holds every assigned reviewer, the stream's owner and admins decide its assigned-reviewers gates
   * (`workflowGateHasNoActiveAssignedReviewer`). Omitted when every assigned reviewer is active, and
   * by older servers.
   */
  inactiveAssignedReviewerIds?: string[]
  /** Resolved display name of the requesting user; populated by the detail endpoint, not stored. */
  requestingUserName?: string | null
  agentIds: string[] | null
  dependsOn: string[]
  /**
   * One entry per `dependsOn` ID with its unlock condition and whether it is satisfied.
   * Additive: `dependsOn` stays the authoritative ID list.
   */
  dependencies?: import('./work-stream-dependencies').WorkStreamDependencyEdge[]
  /** Work streams in this squad that depend on this stream. Computed server-side; never stored. */
  dependedOnBy: string[]
  /** Display state derived from executions + open waits. Populated by list/detail endpoints. */
  /** Server-owned, current-flow resource wait context; true exactly when `slotWait` is present. */
  hasActiveSlotWait?: boolean
  /**
   * Server-owned: the current flow attempt's participant is queued for a slot in its squad's pool.
   * Counts and the squad's own pool key only, never agent identities or other squads' details.
   * Absent when no attributable wait is open; it clears when the slot is granted.
   */
  slotWait?: WorkStreamSlotWait
  /**
   * Server-owned: an agent bound to this active stream (or its subagent) has a
   * live background monitor. Presentation-only; no monitor details.
   */
  hasActiveMonitor?: boolean
  derivedState?: WorkStreamDerivedState
  /**
   * The current workflow step as a person reads it ("Implement", "Code review + Security review",
   * "Completion-ready", "Paused"), null when no flow step runs. Populated by list/detail endpoints for
   * queued and active streams; absent from older servers and for finished streams.
   */
  step?: string | null
  /**
   * One-line summary of what is happening now (docs/wiki/work-stream-summaries.md). Present only for
   * active streams, while the instance switch is on and the summary was generated for `step`. Absent
   * means "nothing to show".
   */
  summary?: import('./work-stream-summary').WorkStreamSummary
  /** Open (unresolved) wait records, newest first. Populated by list/detail endpoints. */
  openWaits?: WorkStreamWait[]
  /** Count of CLOSED review waits (= completed review rounds). Populated by the detail endpoint. */
  reviewRounds?: number
  /** Full review-wait history (open + closed), newest first. Populated by the detail endpoint. */
  reviewHistory?: WorkStreamWait[]
  /** Full wait audit trail — EVERY wait of every type (open + closed), newest first. Populated by the detail endpoint. */
  waitHistory?: WorkStreamWait[]
  handoffMessage: string | null
  files: string[]
  /** Stored chat images and files shared as inputs by ID. Populated by the detail endpoint; absent from older servers. */
  assetAttachments?: WorkStreamAssetAttachment[]
  metadata: Record<string, unknown>
  createdAt: Date
  updatedAt: Date
  /** Immutable terminal transition instant; updatedAt fallback for legacy terminal rows. */
  completedAt?: Date
  /** Aggregated agent execution runtime. Populated by list/detail endpoints. */
  runtime?: WorkStreamRuntime
  /** @deprecated Historical creation response. New streams start participants lazily through flows. */
  spawnedAgents?: WorkStreamAgentSummary[]
  // Derived fields (resolved from metadata)
  completionMode: WorkStreamCompletionMode // always resolved — defaults to 'reviewed-merge'
  /** How a reviewed-merge or auto-merge stream merges, through a pull request or locally; absent for other modes. */
  mergeMethod?: WorkStreamMergeMethod
  branch?: string
  worktree?: string
  baseBranch?: string
}

/**
 * Time worked on a work stream: the summed duration of the executions that did
 * its work (its flow's bound agents; for a stream from before flows, its listed
 * agents), with an execution silent for longer than Core's stale bound counted
 * only up to its last assistant message.
 */
export interface WorkStreamRuntime {
  totalMs: number
  /** Executions waiting for a sandbox, running or stopping. */
  activeCount: number
  /**
   * Running executions still accruing time as of `computedAt`, which clients
   * extrapolate from. Omitted by older servers; fall back to `activeCount`.
   */
  workingCount?: number
  /**
   * ISO time of the newest work by a counted execution (`computedAt` while one is
   * working), or null when none has run. An execution still queued or waiting for a
   * sandbox has not run, so it does not move this. Unlike `updatedAt`, edits to the
   * stream's own fields never move it. Omitted by older servers.
   */
  lastWorkedAt?: string | null
  computedAt: string // ISO timestamp
}

export interface CreateWorkStreamInput {
  /** One-shot terminal observation for the server-authenticated creating agent. */
  observe?: 'terminal'
  /** Automatically reclaim an owned worktree after delivery and associated execution settlement. Defaults true for new streams. */
  autoCleanupWorktree?: boolean
  assignedReviewerIds?: string[]
  /** Omission inherits the effective squad default. Every new stream has a flow. */
  workflow?: import('./workflows').WorkflowSource
  squadId: string
  title: string
  description?: string
  /** @deprecated Rejected at creation. Define participants in workflow instead. */
  assigneeAgentId?: string
  /** @deprecated Rejected at creation. Define steps in workflow instead. */
  assigneeAgentIndex?: number
  ownerAgentId?: string | null
  /** The agent creating this stream. Set server-side from the caller's identity; not client-supplied. */
  creatorAgentId?: string | null
  /** The human user who requested this work stream. Set server-side from the caller's identity. */
  requestingUserId?: string | null
  /** @deprecated Rejected at creation. Retained only to diagnose old clients. */
  agentIds?: string[]
  /** @deprecated Rejected at creation. Define participants in workflow instead. */
  agents?: string[]
  /** @deprecated Rejected at creation. Set participant model overrides in workflow. */
  agentModelOverrides?: Record<string, string>
  handoffMessage?: string | null
  /** A bare ID waits for `done`; `{ id, condition: 'ready' }` unlocks when the dependency's pull request is ready. */
  dependsOn?: import('./work-stream-dependencies').WorkStreamDependencyInput[]
  /** Advisory scheduling priority. Defaults to 'normal'. */
  priority?: WorkStreamPriority
  metadata?: Record<string, unknown>
  /** Create from an observed integration event: tracks its resource and reuses the stream already handling it. */
  integrationEventId?: string
  // Typed fields — translated to metadata at the entity boundary
  /** @deprecated Rejected at creation. Configure workflow completion instead. */
  completionMode?: WorkStreamCompletionMode
  /** Repository path in the squad workspace. Provision a worktree before dispatch. */
  repository?: string
  /** Remote to detect code-host identity/base from; defaults to origin. */
  gitRemote?: string
  /** New branches fetch the remote base by default; local requires an explicit baseBranch. */
  baseSource?: 'remote' | 'local'
  branch?: string
  worktree?: string
  baseBranch?: string
}

export interface UpdateWorkStreamInput {
  /** Disable before finish to retain the worktree. Does not cancel an already dispatched removal. */
  autoCleanupWorktree?: boolean
  assignedReviewerIds?: string[]
  title?: string
  description?: string
  status?: WorkStreamStatus
  /** Advisory scheduling priority. Priority edits alone never transition a stream. */
  priority?: WorkStreamPriority
  assigneeAgentId?: string | null
  ownerAgentId?: string | null
  agentIds?: string[] | null
  /** A bare ID waits for `done`; `{ id, condition: 'ready' }` unlocks when the dependency's pull request is ready. */
  dependsOn?: import('./work-stream-dependencies').WorkStreamDependencyInput[]
  handoffMessage?: string | null
  files?: string[]
  metadata?: Record<string, unknown>
  /** Follow-up notes translated to metadata.nextSteps at the entity boundary. */
  nextSteps?: string
  // Typed fields — translated to metadata at the entity boundary
  completionMode?: WorkStreamCompletionMode
  /** Repository path in the squad workspace. Provision a worktree before dispatch. */
  repository?: string
  /** Remote to detect code-host identity/base from; defaults to origin. */
  gitRemote?: string
  /** New branches fetch the remote base by default; local requires an explicit baseBranch. */
  baseSource?: 'remote' | 'local'
  branch?: string
  worktree?: string
  baseBranch?: string
}

/** Resolutions a caller may apply to an open wait (system resolutions like `satisfied`/`answered` excluded). */
export type WorkStreamWaitCallerResolution = 'approved' | 'sent_back' | 'cleared'

/** Body of POST /api/workstreams/:id/waits/:waitId/resolve. */
export interface ResolveWorkStreamWaitInput {
  resolution: WorkStreamWaitCallerResolution
  note?: string
}

// Work stream metrics, aggregated from the executions that did this stream's work:
// the same executions its time worked counts (the flow's bound agents, or the
// listed agents of a stream from before flows), never a persistent agent's work
// on other streams.
export interface WorkStreamMetrics {
  // Token counts across those executions
  tokens: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    total: number
  }
  // Cost in USD (from Pi SDK's built-in pricing)
  cost: number
  // Execution counts
  executions: {
    total: number
    completed: number
    failed: number
  }
  // Time metrics
  duration: {
    totalMs: number // Time worked: equals the stream's runtime totalMs
    firstStartedAt: string | null
    lastEndedAt: string | null
  }
  // Breakdown by agent (for UI drill-down)
  byAgent: Record<
    string,
    {
      tokens: number
      cost: number
      executions: number
    }
  >
}

// Schedule types (unified)
export type ScheduleScopeType = 'squad' | 'agent'
export type ScheduleHealthStatus = 'never_run' | 'healthy' | 'failing' | 'automatically_disabled'
export type ScheduleFailureClass = 'permanent' | 'transient'
export type ScheduleHealthEventKind = 'failed' | 'recovered' | 'automatically_disabled'

export interface ScheduleScope {
  type: ScheduleScopeType
  id: string
}

export interface ScheduleConfig {
  interval?: string // "15m", "2h", etc.
  cron?: string // Cron expression
  runAt?: string // ISO date string for one-shot
  skipIfUnresolved?: boolean
  expiresAt?: string // ISO-8601 datetime with timezone
}

// Action target for inbox_message
export type ScheduleActionTarget = { type: 'agent'; agentId: string } | { type: 'squad_manager' }

// Schedule actions
export interface ScheduleInboxMessageAction {
  type: 'inbox_message'
  target: ScheduleActionTarget
  subject?: string
  content: string
}

export interface ScheduleSpawnAgentAction {
  type: 'spawn_agent'
  agentTypeId: string
  prompt: string
  workStream?: {
    title: string
    description?: string
    completionMode?: WorkStreamCompletionMode
  }
}

export interface ScheduleCreateWorkStreamAction {
  type: 'create_work_stream'
  workflow?: import('./workflows').WorkflowSource
  title: string
  description?: string
  // Auto-spawn flow
  agentTypes?: string[]
  assigneeAgentIndex?: number // 0-indexed
  // Existing agents flow
  agentIds?: string[]
  assigneeAgentId?: string
  handoffMessage?: string
  completionMode?: WorkStreamCompletionMode
}

export type ScheduleAction = ScheduleInboxMessageAction | ScheduleSpawnAgentAction | ScheduleCreateWorkStreamAction

// Schedule entity
export interface Schedule {
  id: string
  scopeType: ScheduleScopeType
  scopeId: string
  name: string
  enabled: boolean
  schedule: ScheduleConfig
  action: ScheduleAction
  metadata: Record<string, unknown>
  triggerCount: number
  lastTriggeredAt: Date | null
  lastSkippedAt: Date | null
  skipCount: number
  lastWebhookTriggerAt: Date | null
  nextTriggerAt: Date | null
  webhookEnabled: boolean
  healthStatus: ScheduleHealthStatus
  lastSuccessAt: Date | null
  lastFailureAt: Date | null
  lastRecoveredAt: Date | null
  failureCount: number
  consecutiveFailureCount: number
  lastErrorCode: string | null
  lastErrorSummary: string | null
  automaticallyDisabledAt: Date | null
  automaticDisableReason: string | null
  createdAt: Date
  updatedAt: Date
}

export interface CreateScheduleInput {
  scopeType: ScheduleScopeType
  scopeId: string
  name: string
  enabled?: boolean
  schedule: ScheduleConfig
  action: ScheduleAction
  metadata?: Record<string, unknown>
  /** If true, creates a webhook-only schedule (no time-based trigger) */
  webhookOnly?: boolean
}

export interface UpdateScheduleInput {
  name?: string
  enabled?: boolean
  schedule?: ScheduleConfig
  action?: ScheduleAction
  metadata?: Record<string, unknown>
}

// Webhook-related types
export interface WebhookEnableResult {
  webhookEnabled: boolean
  token: string // Plain token, only returned once
  webhookUrl: string
}

export interface WebhookTriggerResult {
  triggered: boolean
  scheduleId: string
  scheduleName: string
  agentId?: string // For spawn_agent actions
  workStreamId?: string // For create_work_stream or spawn_agent with work stream
}

export interface WebhookTriggerRequest {
  context?: Record<string, unknown>
}

// Inbox Message types
export type InboxMessageSenderType = 'system' | 'agent' | 'user' | 'voice_assistant' | 'remote'
export type InboxRecipientType = 'agent' | 'user' | 'voice_assistant' | 'system'

/** Reserved recipientId for the shared, permissioned system/announcements inbox. */
export const SYSTEM_RECIPIENT_ID = 'system'

/** Longest inbox search term (after trimming) the paged inbox API accepts. */
export const INBOX_SEARCH_MAX_LENGTH = 200

/**
 * URL/CLI shorthands that resolve, server-side, to the authenticated user's own id.
 * 'user' is kept for backward compatibility with the previous singleton human inbox.
 */
export const SELF_RECIPIENT_SHORTHANDS = ['me', 'user'] as const
export function isSelfRecipientShorthand(id: string): boolean {
  return (SELF_RECIPIENT_SHORTHANDS as readonly string[]).includes(id)
}

/**
 * The voice "workspace" assistant is a per-user identity (both sender and receiver):
 * `workspace:<userId>`. There is no bare legacy 'workspace' identity — the prefix is
 * internal and only used to build/parse the per-user id.
 */
const WORKSPACE_VOICE_PREFIX = 'workspace'
/** Per-user voice workspace recipient id, e.g. `workspace:<userId>`. */
export function workspaceVoiceRecipientId(userId: string): string {
  return `${WORKSPACE_VOICE_PREFIX}:${userId}`
}
/** True for any per-user `workspace:<userId>` voice recipient/sender id. */
export function isWorkspaceVoiceRecipient(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(`${WORKSPACE_VOICE_PREFIX}:`)
}
/** Extract `<userId>` from `workspace:<userId>`, or null for a non-match. */
export function parseWorkspaceVoiceUserId(id: string | null | undefined): string | null {
  if (typeof id !== 'string') return null
  const prefix = `${WORKSPACE_VOICE_PREFIX}:`
  return id.startsWith(prefix) ? id.slice(prefix.length) : null
}

export interface InboxAttachment {
  id: string
  messageId: string
  filename: string
  contentType: string
  byteSize: number
  sha256: string
  createdAt: Date
}

/** Inbox identity only; detailed agent reads require their own authorization. */
export interface InboxParticipantSummary {
  id: string
  /** Agent.metadata.name when it is a string; otherwise null. */
  name: string | null
  agentTypeId: string
  squadId: string | null
  /** Stable owner identifier, not an expanded user or inferred caller. */
  ownerUserId: string | null
}

export interface InboxMessage {
  id: string
  recipientType: InboxRecipientType
  recipientId: string
  senderType: InboxMessageSenderType
  senderId: string | null
  subject: string | null
  content: string
  metadata: Record<string, unknown>
  readAt: Date | null
  deliveredAt: Date | null
  deliveryMode: DeliveryMode
  createdAt: Date
  /** Loaded if the sender is an agent */
  senderAgent?: InboxParticipantSummary | null
  /** Loaded if the recipient is an agent */
  recipientAgent?: InboxParticipantSummary | null
  /** Attachments linked to this message (empty when none). */
  attachments?: InboxAttachment[]
}

// ── RBAC Types ───────────────────────────────────────────────────────────────

export interface UserProfile {
  id: string
  email: string
  displayName: string | null
  createdAt: string
  updatedAt: string
}

export interface UserInfo {
  id: string
  email: string
  displayName: string | null
  disabledAt: string | null
  createdAt: string
  updatedAt: string
}

export interface RoleInfo {
  id: string
  name: string
  slug: string
  permissions: string[]
  isSystem: boolean
  readOnly: boolean
  updatedBy: string
  createdAt: string
  updatedAt: string
}

export interface CredentialInfo {
  id: string
  credentialId: string
  displayName: string | null
  createdAt: string
}

export interface RoleAssignment {
  id: string
  roleId: string
  roleName: string
  roleSlug: string
  scope: 'system' | 'squad_default' | 'squad'
  squadId: string | null
  createdAt: string
}

export interface SessionInfo {
  id: string
  userAgent: string | null
  ipAddress: string | null
  createdAt: string
  expiresAt: string
}

export interface AuthStatus {
  authEnabled: boolean
  mode: 'password' | 'passkey'
  hasUsers: boolean
  hasAdminUser: boolean
  /** The /demo reviewer access page is served on this instance (FICUS_DEMO_REVIEWER_ACCESS). */
  demoReviewerAccess?: boolean
}

export interface AuthSettings {
  allowedDomains: string[]
  requireInvite: boolean
}

// ── Federation Types ──────────────────────────────────────────────────────────

export interface InstanceIdentityResponse {
  instanceId: string
  publicKeyPem: string
}

export interface PeerResponse {
  id: string
  localAlias: string
  instanceId: string
  baseUrl: string
  publicKeyPem: string
  status: string
  createdAt: Date
}

// AmtpEnvelope + AmtpAttachmentRef (the envelope's attachment reference) live in
// amtp-protocol; re-exported here so existing `@ficus/shared` importers keep working.
export type { AmtpEnvelope, AmtpAttachmentRef } from 'amtp-protocol/envelope'

// AmtpAgentCard + AmtpSignedAgentCard(SansSig) live in amtp-protocol (browser-safe: zod + ./jcs
// only); re-exported here so existing `@ficus/shared` importers keep working. Import from the
// `/card` submodule, NOT the barrel `amtp-protocol`, so the browser bundle never pulls in
// ./crypto (node:crypto).
export type { AmtpAgentCard, AmtpSignedAgentCard, AmtpSignedAgentCardSansSig } from 'amtp-protocol/card'

export interface OperationsRecommendationPage {
  items: OperationsRecommendationSummary[]
  nextCursor: string | null
}

/** Worker choice policy shared by UI pickers and flow validation. */
export function isWorkerAgentType(type: { systemOnly?: boolean; disabled?: boolean }): boolean {
  return !type.systemOnly && !type.disabled
}
