import type { AgentQuestionAnswerForward, StructuredManualWait } from '@ficus/shared'
import type { RecoveryState } from '../services/recovery/policy'
import { sql } from 'drizzle-orm'
import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  integer,
  jsonb,
  pgEnum,
  unique,
  uniqueIndex,
  boolean,
  vector,
  index,
  primaryKey,
  foreignKey,
  check,
  bigint,
  pgSequence,
  date,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'
import type {
  ThemePreference,
  CustomThemeDocument,
  FarmSettings,
  FarmChatRoomKind,
  AmtpEnvelope,
  AmtpSignedAgentCard,
  Attention,
  ProviderHealthKind,
  SquadActivityKind,
  SquadActivityRef,
  WorkflowDefinition,
  ResolvedWorkflow,
  WorkflowRun,
  WorkflowCommand,
  IntegrationOutputFact,
  IntegrationSubscription,
  WorkStreamWaitActor,
  WorkStreamWaitActorChange,
  NixStoreStatus,
} from '@ficus/shared'
import type { GitHubIssueDispatchFact } from '../services/squad-activity/github-issue-fact'
import type { GitHubPrDispatchFact } from '../services/squad-activity/github-pr-fact'
import type { SandboxProvisionErrorCode } from '../services/sandbox/k8s/provision-errors'
import type { ProvisionFailureCode } from '../services/sandbox/k8s/provision-failure'

// Enums
export const messageEnqueueOrderSequence = pgSequence('message_enqueue_order_seq', {
  startWith: 1,
  minValue: 1,
})

export const messageRoleEnum = pgEnum('message_role', ['human', 'assistant'])

export const slotWaiterEnqueueSequence = pgSequence('slot_waiter_enqueue_seq', {
  startWith: 1,
  minValue: 1,
})
export const slotClaimStatusEnum = pgEnum('slot_claim_status', ['active', 'released', 'expired'])
export const slotWaiterStatusEnum = pgEnum('slot_waiter_status', ['queued', 'granted', 'canceled'])
export const slotNotificationKindEnum = pgEnum('slot_notification_kind', [
  'granted',
  'expired',
  'pool_disabled',
  'expiring',
])
export const slotNotificationStatusEnum = pgEnum('slot_notification_status', ['pending', 'delivering', 'delivered'])

export const imageStatusEnum = pgEnum('image_status', [
  'pending', // Uploaded, waiting to be used
  'used', // Successfully sent to Pi SDK
  'failed', // Failed to process
])

export const agentFileAttachmentStatusEnum = pgEnum('agent_file_attachment_status', ['uploading', 'pending', 'used'])

export const agentStatusEnum = pgEnum('agent_status', [
  'idle',
  'active',
  'waiting-input',
  'compacting',
  'resetting',
  'dormant',
  'terminated',
])

export const chatSendReceiptStateEnum = pgEnum('chat_send_receipt_state', ['pending', 'accepted'])

export const executionStatusEnum = pgEnum('execution_status', [
  'queued',
  'waiting-maintenance',
  'waiting-sandbox',
  'running',
  'stopping',
  'stopped',
  'completed',
  'failed',
  // Neither active nor ended: a turn held for a parked work stream while a person's chat runs its own
  // turn. It goes back to 'queued' when that chat turn ends (services/work-streams/parked-crew.ts).
  'set-aside',
])

/**
 * Structural classification of a terminal execution failure, written by the
 * fenced terminal transaction (`Execution.transitionTo`) at the failure site
 * and read by derived state / continuation / notifications. Never parsed back
 * out of the free-form `error` prose.
 */
export const executionFailureClassEnum = pgEnum('execution_failure_class', [
  // Retryable transport sentinel at the model-call boundary.
  'provider_transport',
  // Other model-call failure.
  'provider_model',
  // Admission/sandbox/session infrastructure refused before any agent output.
  'platform_pre_tool_refusal',
  // Post-tool, setup-unclassified, or legacy (pre-classification) failure.
  'execution_failure',
])

export const squadStatusEnum = pgEnum('squad_status', ['active', 'paused', 'archived'])

export const sandboxStatusEnum = pgEnum('sandbox_status', ['none', 'initializing', 'ready', 'failed'])

export const localDeploymentVisibilityEnum = pgEnum('local_deployment_visibility', ['private', 'public'])
export const localDeploymentModeEnum = pgEnum('local_deployment_mode', ['managed', 'attached'])
export const localDeploymentStatusEnum = pgEnum('local_deployment_status', [
  'starting',
  'running',
  'restarting',
  'unhealthy',
  'crashed',
  'stopped',
])
export const localDeploymentRestartPolicyEnum = pgEnum('local_deployment_restart_policy', ['always', 'never'])

export const appDeploymentEnvironmentEnum = pgEnum('app_deployment_environment', ['preview', 'staging', 'production'])
export const appDeploymentStatusEnum = pgEnum('app_deployment_status', [
  'planned',
  'deploying',
  'ready',
  'failed',
  'rolled_back',
  'destroyed',
])
export const appDeploymentCostRiskEnum = pgEnum('app_deployment_cost_risk', ['none', 'low', 'metered', 'paid_required'])

export const squadRelationshipTypeEnum = pgEnum('squad_relationship_type', ['reports_to', 'collaborates', 'depends_on'])

export const workStreamStatusEnum = pgEnum('work_stream_status', [
  // Waiting for an admission slot under the squad's maxConcurrentWorkStreams
  // cap (also the "parked" state). Holds no slot; its agents' sandboxes are
  // gated off. Non-terminal: admission promotes it to 'active'.
  'queued',
  // Admitted; holds a slot. Everything richer (blocked / in review / waiting
  // on an answer) is a typed OPEN WAIT record in work_stream_waits plus a
  // display state derived in serializers — never stored here.
  'active',
  'done',
  'canceled',
])

export const workStreamWaitTypeEnum = pgEnum('work_stream_wait_type', ['dependency', 'question', 'review', 'manual'])

export const workStreamWaitCreatedByEnum = pgEnum('work_stream_wait_created_by', [
  'system',
  'agent',
  'manager',
  'operator',
])

// Advisory scheduling priority; admission order uses the COMPUTED effective
// priority (blocker boosting), stored priority is the base.
export const workStreamPriorityEnum = pgEnum('work_stream_priority', ['critical', 'high', 'normal', 'low'])

export const inboxMessageSenderTypeEnum = pgEnum('inbox_message_sender_type', [
  'system',
  'agent',
  'user',
  'voice_assistant',
  'remote',
])

export const inboxRecipientTypeEnum = pgEnum('inbox_recipient_type', ['agent', 'user', 'voice_assistant', 'system'])

export const deliveryModeEnum = pgEnum('delivery_mode', ['steer', 'follow-up'])

export const scheduleScopeTypeEnum = pgEnum('schedule_scope_type', ['squad', 'agent'])
export const scheduleFailureClassEnum = pgEnum('schedule_failure_class', ['permanent', 'transient'])
export const scheduleHealthEventKindEnum = pgEnum('schedule_health_event_kind', [
  'failed',
  'recovered',
  'automatically_disabled',
])
export const scheduleAttemptSourceEnum = pgEnum('schedule_attempt_source', ['scheduled', 'manual', 'webhook'])
export const scheduleHealthNotificationKindEnum = pgEnum('schedule_health_notification_kind', [
  'failure',
  'permanent_failure',
  'disabled',
  'recovery',
])
export const scheduleHealthNotificationStatusEnum = pgEnum('schedule_health_notification_status', [
  'pending',
  'delivering',
  'delivered',
])

export const monitorStatusEnum = pgEnum('monitor_status', [
  'starting',
  'running',
  'canceling',
  'exited',
  'canceled',
  'timed-out',
  'failed',
  'overload',
])

export const squadActivityAccessScopeEnum = pgEnum('squad_activity_access_scope', [
  'agents',
  'workstreams',
  'inbox',
  'workstreams_inbox',
])

export const operationsRecommendationStatusEnum = pgEnum('operations_recommendation_status', [
  'open',
  'acknowledged',
  'dismissed',
  'resolved',
])

export const integrationAuthStateEnum = pgEnum('integration_auth_state', [
  'pending',
  'authenticated',
  'invalid',
  'reauthorization_required',
])
export const integrationProjectionStatusEnum = pgEnum('integration_projection_status', [
  'pending',
  'installing',
  'ready',
  'degraded',
])
export const integrationHealthStateEnum = pgEnum('integration_health_state', [
  'unknown',
  'healthy',
  'degraded',
  'unreachable',
])
// Tables
export const skills = pgTable('skills', {
  id: varchar('id', { length: 100 }).primaryKey(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  content: text('content').notNull(),
  supportFiles: jsonb('support_files').notNull().default({}),
  yamlTemplate: jsonb('yaml_template'),
  yamlFieldOverrides: jsonb('yaml_field_overrides').notNull().default([]),
  disabled: boolean('disabled').notNull().default(false),
  requiredPermission: text('required_permission'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

/**
 * Shared prompt blocks appended to agent type prompts at runtime. Synced from
 * config/agent-types/shared/*.md with the same template/override model as
 * skills, so admins can edit a block once for every type that includes it.
 */
export const sharedPrompts = pgTable('shared_prompts', {
  id: varchar('id', { length: 100 }).primaryKey(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  content: text('content').notNull(),
  yamlTemplate: jsonb('yaml_template'),
  yamlFieldOverrides: jsonb('yaml_field_overrides').notNull().default([]),
  disabled: boolean('disabled').notNull().default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

export const modelTiers = pgTable('model_tiers', {
  slug: varchar('slug', { length: 100 }).primaryKey(),
  label: varchar('label', { length: 200 }).notNull(),
  description: text('description'),
  chain: text('chain').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  yamlTemplate: jsonb('yaml_template'),
  yamlFieldOverrides: jsonb('yaml_field_overrides').notNull().default([]),
  disabled: boolean('disabled').notNull().default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// Public voice profiles: named, instance-level voices squads are assigned to.
// Synced from config/public-voices/*.yaml (PublicVoiceSync); profile 'default'
// is the instance default. See docs/wiki/public-voice.md.
export const publicVoices = pgTable('public_voices', {
  id: varchar('id', { length: 100 }).primaryKey(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  /** The voice applied to every surface. */
  base: text('base').notNull(),
  surfaces: jsonb('surfaces').$type<import('@ficus/shared').PublicVoiceSurfaces>().notNull().default({}),
  yamlTemplate: jsonb('yaml_template'),
  yamlFieldOverrides: jsonb('yaml_field_overrides').notNull().default([]),
  disabled: boolean('disabled').notNull().default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

export const agentTypes = pgTable('agent_types', {
  systemOnly: boolean('system_only').notNull().default(false),
  id: varchar('id', { length: 100 }).primaryKey(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  model: varchar('model', { length: 500 }).notNull(),
  tier: varchar('tier', { length: 100 }),
  systemPrompt: text('system_prompt').notNull(),
  /** Ordered shared_prompts ids composed after systemPrompt at runtime. */
  includes: text('includes').array().notNull().default([]),
  skills: text('skills').array(),
  extensions: text('extensions').array(),
  toolsAllow: text('tools_allow').array(),
  toolsDeny: text('tools_deny').array(),
  /** Tool-search override (`tools.search`, `tools.direct`, `tools.deferred`); see services/agent/tool-search. */
  toolSearch: jsonb('tool_search').$type<import('@ficus/shared').AgentTypeToolSearchPolicy>(),
  extraScopes: text('extra_scopes').array(),
  integrationCapabilities: jsonb('integration_capabilities'),
  earlyMarginTokens: integer('early_margin_tokens'),
  inFlightMarginTokens: integer('in_flight_margin_tokens'),
  yamlTemplate: jsonb('yaml_template'),
  yamlFieldOverrides: jsonb('yaml_field_overrides').notNull().default([]),
  disabled: boolean('disabled').notNull().default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

export const agents = pgTable(
  'agents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentTypeId: varchar('agent_type_id', { length: 100 }).notNull(),
    squadId: uuid('squad_id').references((): AnyPgColumn => squads.id, { onDelete: 'set null' }),
    // Owning user for private agents (system-managers). NULL for shared squad agents.
    // Cascade-delete: a user's private system-managers are removed with the user.
    ownerUserId: uuid('owner_user_id').references((): AnyPgColumn => users.id, { onDelete: 'cascade' }),
    parentAgentId: uuid('parent_agent_id').references((): AnyPgColumn => agents.id, { onDelete: 'cascade' }),
    status: agentStatusEnum('status').notNull().default('idle'),
    persist: boolean('persist').notNull().default(false),
    modelOverride: varchar('model_override', { length: 500 }),
    /**
     * A model tier slug the agent runs instead of its workflow or agent-type model. Mutually
     * exclusive with `modelOverride`. Stores the slug, not a copy of the chain, so tier edits
     * apply from the agent's next turn. No foreign key: a deleted or disabled tier must fail
     * the agent's next turn clearly rather than silently fall back.
     */
    tierOverride: varchar('tier_override', { length: 100 }),
    /**
     * The actually-selected single model spec (after priority-list fallback).
     * Set at session creation and updated on runtime failover. `null` = not
     * yet selected. Distinct from `modelOverride` (the user/manager-set input)
     * and the agent type's default model.
     */
    selectedModel: varchar('selected_model', { length: 500 }),
    metadata: jsonb('metadata'),
    context: jsonb('context').notNull().default({}),
    questionData: jsonb('question_data'),
    sessionUsage: jsonb('session_usage'),
    dormantAt: timestamp('dormant_at'),
    terminatedAt: timestamp('terminated_at'),
    // Set when a terminate is requested while the agent is mid-execution; the
    // execution-completion listener performs the actual terminate once it goes idle.
    pendingDormancyAt: timestamp('pending_dormancy_at'),
    // Federation: the globally-addressable handle this agent publishes to peers
    // (the `<handle>` in amtp://<instanceId>/<handle>). Nullable + unique. The
    // per-agent public key is threaded for Slice 5 agentSig verification and is
    // opaque/unverified in Slice 3.
    amtpHandle: varchar('amtp_handle', { length: 200 }).unique(),
    // SPKI public PEM of the agent's constant Ed25519 identity (private key on disk
    // at /private/.ficus/identity.pem). Renamed from federation_public_key in Slice 5.
    identityPublicKey: text('identity_public_key'),
    // Receive gate (D3): registering a handle is addressable; inbound also requires
    // the agent be open (self) or an operator allow-rule. Default-CLOSED.
    inboundOpen: boolean('inbound_open').notNull().default(false),
    // The agent's published signed AMTP card (spec §4.6), stored verbatim as
    // authored+signed in-sandbox. Cleared on unregister and on identity re-key
    // (the signature no longer verifies). NULL = no card published.
    cardJson: jsonb('card_json').$type<AmtpSignedAgentCard>(),
    // VM sandbox runtime (machines): the machine this agent's box is pinned to,
    // when explicitly placed. NULL = unpinned (placement picks the shared
    // machine at ensure time). Set-null on machine removal so a de-registered
    // machine never dangles a reference; the box row itself cascades separately.
    machineId: uuid('machine_id').references((): AnyPgColumn => machines.id, { onDelete: 'set null' }),
    // Denormalized conversation summary, maintained by refreshAgentActivity()
    // (services/agents/activity-summary.ts) on every write that can change it.
    //
    // These were three CORRELATED SUBQUERIES over `messages` in
    // agentSelectColumns, evaluated once per agent row on every agent select.
    // Measured on a live tenant: 5.5 BILLION tuples read from a 2,474-row
    // agents table, ~163ms per call at 96 rows, and roughly 18.6 hours of
    // cumulative database time — while the box itself sat 85% idle.
    //
    // They cannot be indexed away: the sort expression casts
    // metadata->>'consumedAt' to timestamptz and date_truncs a timestamptz,
    // both STABLE, so Postgres rejects an index on it ("functions in index
    // expression must be marked IMMUTABLE" — verified, not assumed). Reads
    // outnumber writes here by orders of magnitude, so the work moves to the
    // write side.
    lastMessageAt: timestamp('last_message_at'),
    lastHumanMessageAt: timestamp('last_human_message_at'),
    lastMessagePreview: text('last_message_preview'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    index('idx_agents_parent_agent_id').on(table.parentAgentId),
    index('idx_agents_squad_id').on(table.squadId),
    index('idx_agents_top_level_squad_status_created')
      .on(table.squadId, table.status, table.createdAt, table.id)
      .where(sql`${table.parentAgentId} IS NULL`)
      .concurrently(),
  ]
)

export interface WorkStreamExecutionContext {
  workStreamId: string
  attemptId: number
  stepId: string
  /** Delivery is a separate versioned obligation, never a running attempt. */
  deliveryVersion?: number
  /** Captured from an exact system wake receipt, never from ordinary chat or integration mail. */
  scopedAutomaticWake?: true
  /** A current wait resolution can deliver information while another wait is open. */
  scopedControlWake?: true
  /** Accepted bounded recovery receipts, rechecked at pickup even on the same attempt. */
  recoveryWakeInboxIds?: string[]
  /** Independently accepted pre-contract interventions, not authority for the scoped opening. */
  legacyIndependentInterventionIds?: string[]
  /** The recipient is loaned to one exact assignment, not owned by this workflow. */
  borrowedLegacyAssignment?: true
}

export const executions = pgTable(
  'executions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    status: executionStatusEnum('status').notNull().default('queued'),
    maintenanceGeneration: integer('maintenance_generation'),
    maintenanceQueuedAt: timestamp('maintenance_queued_at', { withTimezone: true }),
    runnerClaimToken: uuid('runner_claim_token'),
    runnerClaimGeneration: integer('runner_claim_generation'),
    executionVersion: integer('execution_version').notNull().default(0),
    startupRetryCount: integer('startup_retry_count').notNull().default(0),
    startupRetryAt: timestamp('startup_retry_at', { withTimezone: true }),
    /** First host-capacity wait; survives polling/restarts without spending failure retries. */
    startupCapacityWaitAt: timestamp('startup_capacity_wait_at', { withTimezone: true }),
    message: text('message'),
    imageIds: uuid('image_ids').array(),
    wakeEligible: boolean('wake_eligible').notNull().default(true),
    /**
     * Set only by the chat routes for a request authenticated as a person, and by inbox delivery for
     * mail that person's Assistant sent the agent for them: the one kind of turn that may start for an
     * agent of a parked work stream (docs/wiki/workflows.md, "Pause, park, and resume").
     */
    startedByPersonChat: boolean('started_by_person_chat').notNull().default(false),
    usage: jsonb('usage'),
    flowContext: jsonb('flow_context').$type<WorkStreamExecutionContext>(),
    error: text('error'),
    /** Structural failure classification; only ever written together with status='failed'. */
    failureClass: executionFailureClassEnum('failure_class'),
    /** Bounded machine-readable reason code (<=64 chars) for the failure class. */
    failureReason: varchar('failure_reason', { length: 64 }),
    startedAt: timestamp('started_at').notNull().defaultNow(),
    runStartedAt: timestamp('run_started_at', { withTimezone: true }),
    endedAt: timestamp('ended_at'),
    /**
     * Display only: the run's newest assistant text, committed when a text
     * block finishes streaming (before the step's message row exists), so the
     * squad activity row can show it mid-step. Nothing in recovery or
     * completion inference reads it; the step's persisted message supersedes it.
     */
    latestText: text('latest_text'),
    latestTextAt: timestamp('latest_text_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_executions_status_started_at').on(table.status, table.startedAt),
    index('idx_executions_flow_stream')
      .on(sql`(${table.flowContext}->>'workStreamId')`)
      .where(sql`${table.flowContext} IS NOT NULL`)
      .concurrently(),
    // Covers runtime totals without fetching execution history from the heap. Time worked
    // measures from the run start, so it carries run_started_at too.
    index('idx_executions_agent_run_runtime')
      .on(table.agentId, table.status, table.startedAt, table.endedAt, table.runStartedAt)
      .concurrently(),
    index('idx_executions_waiting_maintenance_fifo')
      .on(table.startedAt, table.id)
      .where(sql`${table.status} = 'waiting-maintenance'`)
      .concurrently(),
  ]
)

/**
 * Append-only ledger of stored-secret detections at tool boundaries.
 *
 * One row per (tool call, secret key): the pre-call wrapper writes `denied`
 * before `tool.execute` ever runs, and the inbound output wrapper writes
 * `already_executed` when a stored value appears in content the original tool
 * already returned. Deliberately content-free: only identity columns, the
 * Secret Store key name, and the outcome. Never a value, substring, hash,
 * equality probe, payload, or tool-call id.
 *
 * Deliberately no foreign keys: cascade would erase retained audit history on
 * entity deletion, set-null would violate required identity, and restrict
 * would let retention block deletion.
 */
export const storedSecretToolAudits = pgTable(
  'stored_secret_tool_audits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id').notNull(),
    executionId: uuid('execution_id').notNull(),
    secretKey: text('secret_key').notNull(),
    outcome: varchar('outcome', { length: 24 }).notNull().$type<'denied' | 'already_executed'>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_stored_secret_tool_audits_execution_created').on(table.executionId, table.createdAt),
    check('stored_secret_tool_audits_outcome_valid', sql`${table.outcome} IN ('denied', 'already_executed')`),
  ]
)

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    role: messageRoleEnum('role').notNull(),
    content: text('content').notNull(),
    metadata: jsonb('metadata'),
    // Stored by Postgres so repair indexes can return IDs without reading message JSON.
    activityExecutionId: text('activity_execution_id').generatedAlwaysAs(sql`metadata->>'executionId'`),
    pending: boolean('pending').notNull().default(false),
    /**
     * Server-owned: a person sent this in a direct chat (the chat routes, for a request authenticated as
     * a person), or their Assistant sent it for them as inbox mail to an agent of a parked work stream.
     * A turn that opens with it may start while the agent's work stream is parked.
     */
    fromPersonChat: boolean('from_person_chat').notNull().default(false),
    injectedAt: timestamp('injected_at'),
    // Nullable only while startup performs the bounded legacy backfill.
    enqueueOrder: bigint('enqueue_order', { mode: 'bigint' }).default(
      sql`nextval('message_enqueue_order_seq'::regclass)`
    ),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_messages_enqueue_order_unique').on(table.enqueueOrder).concurrently(),
    index('idx_messages_agent_id_created_at').on(table.agentId, table.createdAt),
    // History reads and their first-page count skip rows an edit replaced (notReplacedMessageSql), so
    // the count stays an index-only scan instead of reading every row's metadata.
    index('idx_messages_agent_visible')
      .on(table.agentId, table.createdAt)
      .concurrently()
      .where(sql`(${table.metadata}->>'replacedAt') IS NULL`),
    index('idx_messages_agent_id_role_created_at').on(table.agentId, table.role, table.createdAt),
    index('idx_messages_pending_uninjected')
      .on(table.agentId, table.createdAt)
      .where(sql`${table.pending} = true AND ${table.injectedAt} IS NULL`),
    index('idx_messages_pending_uninjected_fifo')
      .on(table.agentId, table.createdAt, table.enqueueOrder)
      .concurrently()
      .where(sql`${table.pending} = true AND ${table.injectedAt} IS NULL`),
    // "Most recent attributed chat message for an agent" (work-stream auto-attribution). Partial so it
    // holds only real user chat messages — excludes assistant turns and unattributed human rows like
    // inbox deliveries (no metadata.sender) — so the lookup is one index hit even on long-running agents.
    uniqueIndex('idx_messages_agent_client_id_unique')
      .on(table.agentId, sql`(${table.metadata}->>'clientId')`)
      .where(sql`${table.role} = 'human' AND (${table.metadata}->>'clientId') IS NOT NULL`)
      .concurrently(),
    index('idx_messages_agent_chat_sender')
      .on(table.agentId, table.createdAt)
      .where(sql`${table.role} = 'human' AND (${table.metadata}->'sender'->>'userId') IS NOT NULL`),
    // A sparse execution must not scan the agent's entire assistant transcript to satisfy LIMIT 20.
    index('idx_messages_agent_execution')
      .on(table.agentId, sql`(${table.metadata}->>'executionId')`, table.createdAt, table.id)
      .concurrently()
      .where(sql`${table.role} = 'assistant' AND (${table.metadata}->>'executionId') IS NOT NULL`),
    index('idx_messages_chat_source_page')
      .on(table.activityExecutionId, table.createdAt)
      .where(sql`${table.role} = 'assistant' AND ${table.metadata} ? 'executionId'`)
      .concurrently(),
    index('idx_messages_agent_stream_group')
      .on(table.agentId, sql`(${table.metadata}->>'streamGroupId')`)
      .where(sql`${table.role} = 'assistant' AND (${table.metadata}->>'streamGroupId') IS NOT NULL`),
    index('idx_messages_agent_stream_group_pattern')
      .using('btree', table.agentId, sql`(${table.metadata}->>'streamGroupId') text_pattern_ops`)
      .concurrently()
      .where(sql`${table.role} = 'assistant' AND (${table.metadata}->>'streamGroupId') IS NOT NULL`),
    index('idx_messages_agent_inbox_consumed')
      .on(table.agentId, sql`(${table.metadata}->>'consumedAt')`)
      .where(sql`${table.metadata}->>'source' = 'inbox' AND (${table.metadata}->>'consumedAt') IS NOT NULL`),
    uniqueIndex('idx_messages_agent_sandbox_recovery_unique')
      .on(
        table.agentId,
        sql`(${table.metadata}->>'sandboxId')`,
        sql`(${table.metadata}->>'recoveryEpisodeId')`,
        sql`(${table.metadata}->>'recoveryNotificationKind')`
      )
      .concurrently()
      .where(sql`${table.role} = 'human' AND ${table.metadata}->>'source' = 'sandbox-recovery'`),
  ]
)

export const sandboxRecoveryEpisodes = pgTable(
  'sandbox_recovery_episodes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sandboxId: varchar('sandbox_id', { length: 255 }).notNull(),
    generation: integer('generation').notNull(),
    reason: text('reason'),
    startedAt: timestamp('started_at').notNull().defaultNow(),
    endedAt: timestamp('ended_at'),
    outcome: varchar('outcome', { length: 16 }).$type<'recovered' | 'gave_up'>(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_sandbox_recovery_episode_generation_unique').on(table.sandboxId, table.generation),
    uniqueIndex('idx_sandbox_recovery_episode_open_unique')
      .on(table.sandboxId)
      .where(sql`${table.endedAt} IS NULL`),
  ]
)

export const sandboxRecoverySubscriptions = pgTable(
  'sandbox_recovery_subscriptions',
  {
    episodeId: uuid('episode_id')
      .notNull()
      .references(() => sandboxRecoveryEpisodes.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    status: varchar('status', { length: 16 })
      .$type<'watching' | 'pending' | 'delivering' | 'delivered' | 'dropped'>()
      .notNull()
      .default('watching'),
    notificationKind: varchar('notification_kind', { length: 32 }).$type<'recovered' | 'still_unavailable'>(),
    content: text('content'),
    recordOnly: boolean('record_only').notNull().default(false),
    crashCharged: boolean('crash_charged').notNull().default(false),
    claimToken: uuid('claim_token'),
    claimedAt: timestamp('claimed_at'),
    notificationClientId: varchar('notification_client_id', { length: 128 }),
    deliveryMessageId: uuid('delivery_message_id').references(() => messages.id, { onDelete: 'set null' }),
    deliveryExecutionId: uuid('delivery_execution_id').references(() => executions.id, { onDelete: 'set null' }),
    attempts: integer('attempts').notNull().default(0),
    deliveredAt: timestamp('delivered_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.episodeId, table.agentId] }),
    index('idx_sandbox_recovery_subscriptions_agent_state').on(table.agentId, table.status),
    index('idx_sandbox_recovery_subscriptions_due').on(table.status, table.claimedAt),
    uniqueIndex('idx_sandbox_recovery_subscriptions_notification_unique')
      .on(table.agentId, table.episodeId, table.notificationKind)
      .where(sql`${table.notificationKind} IS NOT NULL`),
  ]
)

export const chatSendReceipts = pgTable(
  'chat_send_receipts',
  {
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    clientId: varchar('client_id', { length: 128 }).notNull(),
    requestHash: varchar('request_hash', { length: 64 }).notNull(),
    state: chatSendReceiptStateEnum('state').notNull().default('pending'),
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'restrict' }),
    executionId: uuid('execution_id').references(() => executions.id, { onDelete: 'restrict' }),
    disposition: varchar('disposition', { length: 24 }).$type<'turn' | 'intervention'>(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.agentId, table.clientId] })]
)

export const desktopNotifications = pgTable(
  'desktop_notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: 'cascade' }),
    eventKey: text('event_key').notNull(),
    eventType: text('event_type').notNull(),
    category: text('category').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    url: text('url').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_desktop_notifications_event').on(table.userId, table.eventKey),
    index('idx_desktop_notifications_recent').on(table.userId, table.createdAt),
  ]
)

export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    userId: uuid('user_id')
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [uniqueIndex('idx_push_subscriptions_endpoint_unique').on(table.endpoint)]
)

// Durable, provider-neutral cursors for integration event polling.
export const integrationEventPollingCursors = pgTable(
  'integration_event_polling_cursors',
  {
    providerKey: varchar('provider_key', { length: 100 }).notNull(),
    resourceKey: text('resource_key').notNull(),
    cursor: jsonb('cursor').$type<Record<string, unknown>>(),
    nextPollAt: timestamp('next_poll_at', { withTimezone: true }).notNull().defaultNow(),
    leaseToken: uuid('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.providerKey, table.resourceKey] }),
    index('idx_integration_event_polling_due').on(table.nextPollAt, table.leaseUntil),
  ]
)

// Durable, provider-neutral once-per-logical-event claims for synthetic polling dispatch.
export const integrationEventPollingDispatches = pgTable(
  'integration_event_polling_dispatches',
  {
    providerKey: varchar('provider_key', { length: 100 }).notNull(),
    eventKey: text('event_key').notNull(),
    activityId: uuid('activity_id'),
    // Squads whose polling watch observed this shared provider event. This durable
    // routing provenance prevents repair from attributing by repo/PR coordinates alone.
    activitySquadIds: uuid('activity_squad_ids')
      .array()
      .notNull()
      .default(sql`ARRAY[]::uuid[]`),
    eventFact: jsonb('event_fact').$type<GitHubPrDispatchFact | GitHubIssueDispatchFact>(),
    eventOccurredAt: timestamp('event_occurred_at', { withTimezone: true }),
    leaseToken: uuid('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.providerKey, table.eventKey] }),
    index('idx_integration_event_polling_dispatch_lease').on(table.completedAt, table.leaseUntil),
    uniqueIndex('idx_integration_dispatch_activity_id')
      .on(table.activityId)
      .where(sql`${table.activityId} IS NOT NULL`)
      .concurrently(),
    index('idx_integration_dispatch_activity_scan')
      .on(table.providerKey, table.eventOccurredAt, table.activityId)
      .where(
        sql`${table.completedAt} IS NOT NULL AND ${table.eventFact} IS NOT NULL AND ${table.activityId} IS NOT NULL`
      )
      .concurrently(),
  ]
)

export const squadActivity = pgTable(
  'squad_activity',
  {
    squadId: uuid('squad_id').notNull(),
    lane: integer('lane').notNull(),
    rowId: uuid('row_id').notNull(),
    sourceFamily: varchar('source_family', { length: 32 }).notNull(),
    sourceGroupId: text('source_group_id').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull(),
    agentId: uuid('agent_id'),
    workStreamId: uuid('work_stream_id'),
    agentTypeId: varchar('agent_type_id', { length: 100 }),
    agentTypeRequiresAgentsRead: boolean('agent_type_requires_agents_read').notNull().default(false),
    kind: varchar('kind', { length: 32 }).$type<SquadActivityKind>().notNull(),
    summary: varchar('summary', { length: 512 }).notNull(),
    preview: jsonb('preview').$type<import('@ficus/shared').ActivityPreviewSpan[]>().notNull().default([]),
    ref: jsonb('ref').$type<SquadActivityRef>().notNull(),
    quietEligible: boolean('quiet_eligible').notNull(),
    accessScope: squadActivityAccessScopeEnum('access_scope').notNull(),
    inboxRecipientId: uuid('inbox_recipient_id'),
    payloadHash: varchar('payload_hash', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.squadId, table.lane, table.rowId] }),
    check('squad_activity_lane_check', sql`${table.lane} IN (10,20,21,22,30,31,32,40,41,50,60,61,70,71)`),
    check(
      'squad_activity_lane_kind_check',
      sql`(${table.lane}=10 AND ${table.kind}='message') OR (${table.lane}=20 AND ${table.kind}='message') OR (${table.lane}=21 AND ${table.kind}='message') OR (${table.lane}=22 AND ${table.kind}='subagent') OR (${table.lane}=30 AND ${table.kind}='workstream') OR (${table.lane}=31 AND ${table.kind}='workstream') OR (${table.lane}=32 AND ${table.kind}='workstream') OR (${table.lane}=40 AND ${table.kind}='wait') OR (${table.lane}=41 AND ${table.kind}='wait') OR (${table.lane}=50 AND ${table.kind}='handoff') OR (${table.lane}=60 AND ${table.kind}='execution') OR (${table.lane}=61 AND ${table.kind}='execution') OR (${table.lane}=70 AND ${table.kind}='pr') OR (${table.lane}=71 AND ${table.kind}='issue')`
    ),
    check(
      'squad_activity_lane_scope_check',
      sql`(${table.lane}=10 AND ${table.accessScope}='agents') OR (${table.lane}=20 AND ${table.accessScope}='inbox') OR (${table.lane}=21 AND ${table.accessScope}='inbox') OR (${table.lane}=22 AND ${table.accessScope}='inbox') OR (${table.lane}=30 AND ${table.accessScope}='workstreams') OR (${table.lane}=31 AND ${table.accessScope}='workstreams_inbox') OR (${table.lane}=32 AND ${table.accessScope}='workstreams') OR (${table.lane}=40 AND ${table.accessScope}='workstreams') OR (${table.lane}=41 AND ${table.accessScope}='workstreams') OR (${table.lane}=50 AND ${table.accessScope}='workstreams_inbox') OR (${table.lane}=60 AND ${table.accessScope}='agents') OR (${table.lane}=61 AND ${table.accessScope}='agents') OR (${table.lane}=70 AND ${table.accessScope}='workstreams') OR (${table.lane}=71 AND ${table.accessScope}='workstreams')`
    ),
    check(
      'squad_activity_recipient_check',
      sql`(${table.inboxRecipientId} IS NOT NULL) = (${table.accessScope} IN ('inbox','workstreams_inbox'))`
    ),

    index('idx_squad_activity_source_group').on(table.sourceFamily, table.sourceGroupId),
    index('idx_squad_activity_source_window').on(table.sourceFamily, table.at, table.sourceGroupId),
    index('idx_squad_activity_work_stream').on(table.workStreamId),
    index('idx_squad_activity_feed').on(table.squadId, table.at.desc(), table.lane.desc(), table.rowId.desc()),
    index('idx_squad_activity_kind').on(
      table.squadId,
      table.kind,
      table.at.desc(),
      table.lane.desc(),
      table.rowId.desc()
    ),
    // Active work's last-event probe (workStreamLastEventsSql) needs this exact ordering; the cost
    // test in services/squad-activity/query-scan-cost.test.ts builds its fixture index from this
    // index's generated migration DDL, so regenerate the migration with any change here.
    index('idx_squad_activity_agent')
      .on(table.squadId, table.agentId, table.at.desc(), table.lane.desc(), table.rowId.desc())
      .where(sql`${table.agentId} IS NOT NULL`),
    index('idx_squad_activity_inbox')
      .on(table.squadId, table.inboxRecipientId, table.at.desc(), table.lane.desc(), table.rowId.desc())
      .where(sql`${table.inboxRecipientId} IS NOT NULL`),
    index('idx_squad_activity_prune').on(table.at, table.squadId, table.lane, table.rowId),
  ]
)

export const squadActivityMaintenanceLeases = pgTable('squad_activity_maintenance_leases', {
  task: varchar('task', { length: 64 }).primaryKey(),
  leaseToken: uuid('lease_token').notNull(),
  leaseUntil: timestamp('lease_until', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  /**
   * Convergence-sweep watermarks (task='repair'). The row outlives any single
   * lease — release deletes it, so the watermark write re-inserts it as an
   * already-expired lease — and both columns stay null until a sweep with zero
   * errors advances them.
   */
  lastIncrementalScanTo: timestamp('last_incremental_scan_to', { withTimezone: true }),
  lastFullScanTo: timestamp('last_full_scan_to', { withTimezone: true }),
})

// Webhook events for audit/debugging
export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: varchar('provider', { length: 50 }).notNull(),
    eventType: varchar('event_type', { length: 100 }).notNull(),
    payload: jsonb('payload').notNull(),
    headers: jsonb('headers').notNull(),
    signature: text('signature'),
    verified: boolean('verified').notNull().default(false),
    activitySquadIds: uuid('activity_squad_ids')
      .array()
      .notNull()
      .default(sql`ARRAY[]::uuid[]`),
    processedAt: timestamp('processed_at'),
    error: text('error'),
    // Provider delivery ID for providers that deduplicate verified deliveries (Linear app: `Linear-Delivery`).
    deliveryId: varchar('delivery_id', { length: 200 }),
    // Retried deliveries only (GitHub, see services/webhooks/retry.ts). `attempts` is also the fence:
    // an attempt settles the row only while it is still the latest one.
    attempts: integer('attempts').notNull().default(0),
    // When the delivery is processed again: the running attempt's lease, or the backoff after a failure.
    // Null: finished, given up, never retried, or stored before retries existed.
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_webhook_events_provider_delivery')
      .on(table.provider, table.deliveryId)
      .where(sql`${table.deliveryId} IS NOT NULL`)
      .concurrently(),
    index('idx_webhook_events_verified_repo_delivery')
      .on(table.provider, sql`lower(${table.payload}->'repository'->>'full_name')`, table.createdAt.desc())
      .where(sql`${table.verified} = true AND (${table.payload}->'repository'->>'full_name') IS NOT NULL`)
      .concurrently(),
    // Linear polling's per-workspace "did an app webhook arrive recently" check, once per connection per scan.
    index('idx_webhook_events_verified_organization_created')
      .on(table.provider, sql`(${table.payload}->>'organizationId')`, table.createdAt.desc())
      .where(sql`${table.verified} = true AND (${table.payload}->>'organizationId') IS NOT NULL`)
      .concurrently(),
    index('idx_webhook_events_verified_created_id')
      .on(table.provider, table.createdAt, table.id)
      .where(sql`${table.verified} = true`)
      .concurrently(),
    // The retry pass runs twice a minute; only unfinished deliveries are in this index.
    index('idx_webhook_events_next_attempt')
      .on(table.nextAttemptAt)
      .where(sql`${table.nextAttemptAt} IS NOT NULL`)
      .concurrently(),
  ]
)

// Images table for chat attachments and squad avatars
export const images = pgTable('images', {
  id: uuid('id').primaryKey().defaultRandom(),

  // File info
  filename: varchar('filename', { length: 255 }).notNull(), // UUID.ext on disk
  mimeType: varchar('mime_type', { length: 100 }).notNull(),
  size: integer('size').notNull(), // bytes

  // Origin tracking (nullable - set based on context: an agent conversation, or a squad
  // avatar, etc.). Non-agent images (e.g. squad avatars) carry a squadId instead so they're
  // still scoped + cleaned up with their squad.
  agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
  squadId: uuid('squad_id').references((): AnyPgColumn => squads.id, { onDelete: 'cascade' }),
  uploadedByUserId: uuid('uploaded_by_user_id').references((): AnyPgColumn => users.id, {
    onDelete: 'set null',
  }),
  // A copy the Assistant forwarded to another agent: the image it was copied from. The copy has its
  // own blob and is bound to the recipient, so it outlives the original.
  forwardedFromImageId: uuid('forwarded_from_image_id').references((): AnyPgColumn => images.id, {
    onDelete: 'set null',
  }),

  // Status tracking
  status: imageStatusEnum('status').notNull().default('pending'),
  usedAt: timestamp('used_at'),

  createdAt: timestamp('created_at').notNull().defaultNow(),
})

export const agentFileAttachments = pgTable(
  'agent_file_attachments',
  {
    id: uuid('id').primaryKey(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    sandboxId: text('sandbox_id').notNull(),
    uploadedByType: varchar('uploaded_by_type', { length: 32 }).notNull(),
    uploadedById: varchar('uploaded_by_id', { length: 200 }).notNull(),
    originalName: varchar('original_name', { length: 500 }).notNull(),
    storedName: varchar('stored_name', { length: 255 }).notNull(),
    privatePath: text('private_path').notNull(),
    contentType: varchar('content_type', { length: 255 }).notNull(),
    byteSize: integer('byte_size').notNull(),
    sha256: varchar('sha256', { length: 64 }).notNull(),
    status: agentFileAttachmentStatusEnum('status').notNull().default('pending'),
    uploadAttemptId: uuid('upload_attempt_id'),
    usedAt: timestamp('used_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [index('idx_agent_file_attachments_agent').on(table.agentId)]
)

export const messageAgentFileAttachments = pgTable(
  'message_agent_file_attachments',
  {
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    attachmentId: uuid('attachment_id')
      .notNull()
      .references(() => agentFileAttachments.id),
  },
  (table) => [primaryKey({ columns: [table.messageId, table.attachmentId] })]
)

// Squad Presets table
export const squadPresets = pgTable('squad_presets', {
  workflows: jsonb('workflows').$type<import('@ficus/shared').SquadPresetWorkflows>(),
  id: varchar('id', { length: 100 }).primaryKey(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  purpose: text('purpose'),
  defaultAgents: text('default_agents').array().notNull().default([]),
  managerInstructions: text('manager_instructions'),
  scheduleTemplates: jsonb('schedule_templates').notNull().default([]),
  yamlTemplate: jsonb('yaml_template'),
  yamlFieldOverrides: jsonb('yaml_field_overrides').notNull().default([]),
  disabled: boolean('disabled').notNull().default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// Workflow catalog. Inline stream definitions do not create catalog entries.
export const workflows = pgTable('workflows', {
  scope: jsonb('scope').$type<import('@ficus/shared').WorkflowScope>().notNull().default({ kind: 'instance' }),
  id: varchar('id', { length: 100 }).primaryKey(),
  description: text('description'),
  definition: jsonb('definition').$type<WorkflowDefinition>().notNull(),
  yamlTemplate: jsonb('yaml_template'),
  yamlFieldOverrides: jsonb('yaml_field_overrides').$type<string[]>().notNull().default([]),
  // Set while a code update to the definition is held back (it would break a squad or is not a
  // valid workflow): the merge base the next sync retries the update from. Null otherwise.
  yamlTemplateHold: jsonb('yaml_template_hold').$type<{
    base: { description?: unknown; definition?: unknown }
    heldAt: string
  }>(),
  disabled: boolean('disabled').notNull().default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// Squads table
export const squads = pgTable('squads', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 200 }).notNull(),
  purpose: text('purpose').notNull(),
  status: squadStatusEnum('status').notNull().default('active'),
  // Creation provenance only: deleting a preset must not erase this ID or affect the squad.
  squadPresetId: varchar('squad_preset_id', { length: 100 }),
  defaultAgents: text('default_agents').array().notNull().default([]),
  managerAgentId: uuid('manager_agent_id').references(() => agents.id, { onDelete: 'set null' }),
  context: text('context'),
  typeContext: jsonb('type_context').$type<Record<string, string>>(),
  // Public voice: the assigned profile (NULL = the instance default profile) and
  // the squad's own layer (custom base and per-surface entries). Written only
  // through the squad voice routes, never generic squad updates.
  publicVoiceId: varchar('public_voice_id', { length: 100 }).references((): AnyPgColumn => publicVoices.id, {
    onDelete: 'set null',
  }),
  publicVoice: jsonb('public_voice').$type<import('@ficus/shared').SquadPublicVoice>(),
  isAnonymous: boolean('is_anonymous').notNull().default(false),
  globalCollaborationEnabled: boolean('global_collaboration_enabled').notNull().default(false),
  order: integer('order').notNull().default(0),
  metadata: jsonb('metadata').notNull().default({}),
  // Feature-owned one-time legacy env snapshot marker, never generic writable metadata.
  envDetectionBootstrapped: boolean('env_detection_bootstrapped').notNull().default(false),
  // GitHub author filter: ON holds comments/reviews from untrusted authors for human review.
  // OFF routes GitHub events exactly as before the filter existed. New squads default ON;
  // squads that existed at rollout were migrated OFF. Human-only; never part of generic updates.
  githubAuthorFilter: boolean('github_author_filter').notNull().default(true),
  // With the filter ON, what happens to feedback from untrusted authors: 'hold' it for a person
  // (default, for new and existing squads) or 'screen' it with a decision model first, holding
  // anything not confidently safe. Human-only, like the filter; never part of generic updates.
  githubUntrustedHandling: text('github_untrusted_handling')
    .$type<import('@ficus/shared').GitHubUntrustedHandling>()
    .notNull()
    .default('hold'),
  // Max simultaneously-admitted work streams (status 'active').
  // NULL = unlimited (legacy behavior); excess creations land in 'queued'.
  maxConcurrentWorkStreams: integer('max_concurrent_work_streams'),
  // Auto-park grace: an active stream with an open wait older than this many
  // minutes is parked (-> queued) by the admission maintenance pass.
  // NULL -> default 30; 0 = park immediately. Negative rejected at the API.
  blockedGraceMinutes: integer('blocked_grace_minutes'),
  // Idle consultants (no message for this many days, or never messaged and
  // created that long ago) are made dormant by the lifecycle sweep. On by default
  // (DEFAULT_CONSULTANT_IDLE_DORMANCY_DAYS in @ficus/shared; keep in sync).
  // NULL = explicitly turned off in squad settings.
  consultantIdleDormancyDays: integer('consultant_idle_dormancy_days').default(30),
  sandboxStatus: sandboxStatusEnum('sandbox_status').notNull().default('none'),
  avatarImageId: uuid('avatar_image_id').references((): AnyPgColumn => images.id, { onDelete: 'set null' }),
  // VM sandbox runtime (machines): the machine this squad's box is pinned to,
  // when explicitly placed. NULL = unpinned (placement picks the shared machine
  // at ensure time). Set-null on machine removal so a de-registered machine
  // never dangles a reference; the box row itself cascades separately.
  machineId: uuid('machine_id').references((): AnyPgColumn => machines.id, { onDelete: 'set null' }),
  // Host sandbox runtime only: absolute directory on the core's machine this
  // squad's workspace lives in (NULL = <HOME_DIR>/workspaces/squads/<id>).
  // Stored on any runtime, honoured only by FICUS_SANDBOX_RUNTIME=host. Ficus never
  // deletes this directory.
  hostWorkspacePath: text('host_workspace_path'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
  archivedAt: timestamp('archived_at'),
})

/** Encrypted retired connection bundles, inaccessible through the ordinary Secret Store APIs. */
export const integrationCredentialRetirements = pgTable(
  'integration_credential_retirements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    credentialKey: text('credential_key').notNull(),
    encryptedValue: text('encrypted_value').notNull(),
    iv: text('iv').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
  },
  (table) => [index('integration_credential_retirements_expiry_idx').on(table.expiresAt)]
)

/** API-authoritative env-only detection state. Never stores integration credentials. */
export const squadEnvDetections = pgTable('squad_env_detections', {
  squadId: uuid('squad_id')
    .primaryKey()
    .references(() => squads.id, { onDelete: 'cascade' }),
  contentHash: varchar('content_hash', { length: 64 }),
  entries: jsonb('entries').$type<Array<{ key: string; value: string }>>().notNull().default([]),
  reason: text('reason').$type<'oversized' | 'unreadable' | null>(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

export const sandboxToolchainProvisions = pgTable(
  'sandbox_toolchain_provisions',
  {
    sandboxId: varchar('sandbox_id', { length: 255 }).primaryKey(),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    desiredFingerprint: varchar('desired_fingerprint', { length: 64 }).notNull(),
    appliedFingerprint: varchar('applied_fingerprint', { length: 64 }),
    status: varchar('status', { length: 32 })
      .$type<'pending' | 'installing' | 'running_setup' | 'ready' | 'failed'>()
      .notNull(),
    errorCode: varchar('error_code', { length: 64 }),
    exitCode: integer('exit_code'),
    /** Overload backoff deferrals that preceded a recorded failure; null when there were none. */
    overloadDeferrals: integer('overload_deferrals'),
    startedAt: timestamp('started_at'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    completedAt: timestamp('completed_at'),
  },
  (table) => ({
    squadIdx: index('sandbox_toolchain_provisions_squad_idx').on(table.squadId),
    terminalCleanupIdx: index('sandbox_toolchain_provisions_terminal_cleanup_idx')
      .on(table.completedAt, table.sandboxId)
      .where(sql`${table.status} in ('ready', 'failed')`),
    orphanCleanupIdx: index('sandbox_toolchain_provisions_orphan_cleanup_idx').on(table.updatedAt, table.sandboxId),
  })
)

export const sandboxToolchainActivations = pgTable(
  'sandbox_toolchain_activations',
  {
    sandboxId: varchar('sandbox_id', { length: 255 }).primaryKey(),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    appliedFingerprint: varchar('applied_fingerprint', { length: 64 }),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    squadIdx: index('sandbox_toolchain_activations_squad_idx').on(table.squadId),
    updatedIdx: index('sandbox_toolchain_activations_updated_idx').on(table.updatedAt, table.sandboxId),
  })
)

/** Durable rollout acknowledgements; deliberately independent of owner-row deletion. */
export const sandboxExposureCleanup = pgTable(
  'sandbox_exposure_cleanup',
  {
    targetId: text('target_id').primaryKey(),
    kind: text('kind').$type<'squad' | 'private' | 'archive' | 'vm'>().notNull(),
    sourceId: text('source_id').notNull(),
    squadId: uuid('squad_id'),
    status: text('status').$type<'pending' | 'done' | 'failed'>().notNull().default('pending'),
    reason: text('reason'),
    nextAttemptAt: timestamp('next_attempt_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [index('sandbox_exposure_cleanup_retry_idx').on(t.status, t.nextAttemptAt)]
)

export const localDeployments = pgTable(
  'local_deployments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    sandboxId: varchar('sandbox_id', { length: 255 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    /**
     * Optional hostname alias: on a hosted instance the app is then served at
     * `<tenant>--<alias>.<apps domain>` (local-deployment-alias.ts). Unique per
     * instance, and the tenant label is unique across Ficus Cloud, so the host
     * is globally unique. Cleared on archive; a freed alias is held in
     * local_deployment_alias_releases for a cooldown before anyone else claims it.
     */
    alias: varchar('alias', { length: 63 }),
    port: integer('port').notNull(),
    /**
     * The scope within which this deployment's port must be unique:
     * `machine:<machineId>` on the VM runtime (all boxes share one loopback),
     * `sandbox:<sandboxId>` on docker/k8s (each sandbox has its own namespace).
     * Backfilled to the sandbox form for pre-existing rows, which preserves the
     * legality of every deployment that exists today.
     */
    portScope: text('port_scope').notNull().default(''),
    targetHost: varchar('target_host', { length: 255 }).notNull(),
    browserAccessToken: varchar('browser_access_token', { length: 255 }),
    visibility: localDeploymentVisibilityEnum('visibility').notNull().default('private'),
    mode: localDeploymentModeEnum('mode').notNull().default('managed'),
    status: localDeploymentStatusEnum('status').notNull().default('starting'),
    keepSandboxAlive: boolean('keep_sandbox_alive').notNull().default(true),
    command: text('command'),
    cwd: text('cwd'),
    /** Attached deployments only: absolute sandbox-side log file Ficus tails. */
    logPath: text('log_path'),
    envSecretRefs: text('env_secret_refs').array(),
    processId: varchar('process_id', { length: 255 }),
    /** Null = legacy ownership unknown; 'idle' = no outstanding generation; otherwise a launch UUID. */
    managedRunId: text('managed_run_id'),
    /** Hash of the runtime incarnation the current run was dispatched into; null when unknown. */
    managedRunRuntime: text('managed_run_runtime'),
    /** Consumed exactly once when a reserved restart is acknowledged or reconciled as ready. */
    managedRestartPending: boolean('managed_restart_pending').notNull().default(false),
    restartPolicy: localDeploymentRestartPolicyEnum('restart_policy').notNull().default('always'),
    restartCount: integer('restart_count').notNull().default(0),
    /**
     * How the app last stopped (LocalDeploymentStopReason, a sentence, the
     * command's exit status and when), from its launcher's record on the box
     * or from the stop Ficus requested (local-deployment-stop-reason.ts).
     */
    lastStopReason: varchar('last_stop_reason', { length: 32 }),
    lastStopDetail: text('last_stop_detail'),
    lastExitCode: integer('last_exit_code'),
    lastStoppedAt: timestamp('last_stopped_at'),
    /** Managed apps: `isolated` or `unavailable` (with the reason) for the last launch's memory group. */
    memoryGroup: varchar('memory_group', { length: 16 }),
    memoryGroupDetail: text('memory_group_detail'),
    createdByAgentId: uuid('created_by_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    archivedAt: timestamp('archived_at'),
    expiresAt: timestamp('expires_at'),
  },
  (table) => [
    index('local_deployments_squad_idx').on(table.squadId),
    index('local_deployments_status_idx').on(table.status),
    // A port is unique within its NETWORK SCOPE, not globally. Docker and k8s
    // give each sandbox its own namespace, so two squads both using 3000 is
    // legitimate and works today — a global rule would break every existing
    // instance. A VM machine runs every box as a user on ONE host sharing one
    // loopback, so there the scope is the machine: two live deployments on one
    // port collide, and a tokenized URL could reach the wrong squad's app.
    //
    // `portScope` carries that scope (`machine:<id>` or `sandbox:<id>`), so the
    // invariant is expressed once, in the runtime's own terms. The service
    // checks before inserting; this index is what makes two CONCURRENT creates
    // race to one answer instead of both succeeding. Archived rows are excluded:
    // they hold nothing and their ports are reusable.
    uniqueIndex('local_deployments_live_port_scope_uniq')
      .on(table.portScope, table.port)
      .where(sql`archived_at is null`),
    // One app per alias per instance: the host-to-app mapping must be unambiguous.
    uniqueIndex('local_deployments_alias_uniq').on(table.alias),
  ]
)

/**
 * When an alias was last freed (renamed, cleared or archived) and by which app.
 * Another app may claim it only after the cooldown
 * (LOCAL_DEPLOYMENT_ALIAS_COOLDOWN_MS): the browser may still hold cookies the
 * old app set on that host, which must not reach a different app. No foreign
 * key, so the record outlives the app that freed the alias.
 */
export const localDeploymentAliasReleases = pgTable('local_deployment_alias_releases', {
  alias: varchar('alias', { length: 63 }).primaryKey(),
  localDeploymentId: uuid('local_deployment_id').notNull(),
  releasedAt: timestamp('released_at').notNull().defaultNow(),
})

export const appDeployments = pgTable(
  'app_deployments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 100 }).notNull().default('deployment'),
    provider: varchar('provider', { length: 100 }).notNull(),
    externalProjectId: text('external_project_id'),
    url: text('url'),
    providerProjectUrl: text('provider_project_url'),
    environment: appDeploymentEnvironmentEnum('environment').notNull().default('preview'),
    status: appDeploymentStatusEnum('status').notNull().default('planned'),
    costRisk: appDeploymentCostRiskEnum('cost_risk').notNull().default('none'),
    logsCommand: text('logs_command'),
    rollbackCommand: text('rollback_command'),
    metadata: jsonb('metadata').notNull().default({}),
    createdByAgentId: uuid('created_by_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    archivedAt: timestamp('archived_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    index('app_deployments_squad_idx').on(table.squadId),
    index('app_deployments_provider_idx').on(table.provider),
  ]
)

// Squad relationships table
export const squadRelationships = pgTable(
  'squad_relationships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceSquadId: uuid('source_squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    targetSquadId: uuid('target_squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    relationshipType: squadRelationshipTypeEnum('relationship_type').notNull(),
    metadata: jsonb('metadata').notNull().default({}),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    // Only one relationship of each type between the same pair of squads
    unique().on(table.sourceSquadId, table.targetSquadId, table.relationshipType),
  ]
)

export const squadMemoryGrants = pgTable(
  'squad_memory_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceSquadId: uuid('source_squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    granteeSquadId: uuid('grantee_squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    policy: jsonb('policy').notNull().default({}),
    expiresAt: timestamp('expires_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    index('idx_squad_memory_grants_grantee').on(table.granteeSquadId),
    index('idx_squad_memory_grants_source').on(table.sourceSquadId),
  ]
)

export const memoryAccessAudit = pgTable(
  'memory_access_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    callerSquadId: uuid('caller_squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    sourceSquadId: uuid('source_squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    callerAgentId: uuid('caller_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    resourcePath: text('resource_path'),
    resultCount: integer('result_count'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    index('idx_memory_access_audit_caller').on(table.callerSquadId, table.createdAt),
    index('idx_memory_access_audit_source').on(table.sourceSquadId, table.createdAt),
  ]
)

export const workStreamNumberSequence = pgSequence('work_stream_number_seq', { maxValue: 2147483647 })

export const workStreamColumns = () => ({
  id: uuid('id').primaryKey().defaultRandom(),
  number: integer('number')
    .notNull()
    .default(sql`nextval('work_stream_number_seq')`)
    .unique(),
  squadId: uuid('squad_id')
    .notNull()
    .references(() => squads.id, { onDelete: 'cascade' }),
  title: varchar('title', { length: 500 }).notNull(),
  description: text('description').notNull().default(''),
  status: workStreamStatusEnum('status').notNull().default('active'),
  // Existing rows retain their worktree. New creation opts in explicitly.
  autoCleanupWorktree: boolean('auto_cleanup_worktree').notNull().default(false),
  pause: jsonb('pause').$type<import('@ficus/shared').WorkStreamPause>(),
  // When admission last moved the stream from queued to admitted. Idle parking measures its grace
  // from here too, so a stream admitted past an old wait is not parked again mid-turn.
  lastAdmittedAt: timestamp('last_admitted_at', { withTimezone: true }),
  priority: workStreamPriorityEnum('priority').notNull().default('normal'),
  ownerAgentId: uuid('owner_agent_id').references(() => agents.id, { onDelete: 'set null' }),
  // The agent that created this work stream (provenance). Null for user-created streams.
  creatorAgentId: uuid('creator_agent_id').references(() => agents.id, { onDelete: 'set null' }),
  // The human user who requested this work stream (provenance). Immutable; not reassigned on
  // agent hand-off. Lets agents address the requester's personal inbox.
  requestingUserId: uuid('requesting_user_id').references(() => users.id, { onDelete: 'set null' }),
  agentIds: uuid('agent_ids').array(),
  assignedReviewerIds: uuid('assigned_reviewer_ids').array().notNull().default([]),
  dependsOn: uuid('depends_on').array().notNull().default([]),
  // Server-owned state of `ready` edges, keyed by dependency ID. `dependsOn`
  // stays the authoritative ID list; an ID without an entry waits for `done`.
  dependencyEdges: jsonb('dependency_edges')
    .$type<Record<string, import('@ficus/shared').WorkStreamDependencyEdgeState>>()
    .notNull()
    .default({}),
  handoffMessage: text('handoff_message'),
  files: jsonb('files').notNull().default([]),
  metadata: jsonb('metadata').notNull().default({}),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// Work Streams table
export const workStreams = pgTable('work_streams', workStreamColumns(), (table) => [
  index('idx_work_streams_squad_created_at').on(table.squadId, table.createdAt),
  index('idx_work_streams_status_updated_at').on(table.status, table.updatedAt),
])

/** Server-owned creation provenance. Never derived from editable work-stream metadata. */
export const workStreamWorktrees = pgTable(
  'work_stream_worktrees',
  {
    workStreamId: uuid('work_stream_id')
      .primaryKey()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    ownership: jsonb('ownership')
      .$type<import('../services/work-streams/repository-setup').WorktreeOwnership>()
      .notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [uniqueIndex('idx_owned_worktree_path').on(table.squadId, sql`(${table.ownership}->>'worktree')`)]
)

/**
 * Idempotency claims for `POST /api/workstreams` (see
 * services/work-streams/create-idempotency.ts). A claim is pending while
 * `workStreamId` is null: its owner renews `leaseExpiresAt` and binds the
 * created stream in the creation transaction, or deletes the claim on failure.
 */
export const workStreamCreateRequests = pgTable(
  'work_stream_create_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    /** `user:<id>`, `agent:<id>`, `system:<tokenId>` or `legacy`. */
    requesterKey: varchar('requester_key', { length: 100 }).notNull(),
    idempotencyKey: varchar('idempotency_key', { length: 200 }).notNull(),
    /** SHA-256 of the canonical request body; a different body under the same key is refused. */
    requestFingerprint: varchar('request_fingerprint', { length: 64 }).notNull(),
    claimToken: uuid('claim_token').notNull(),
    leaseExpiresAt: timestamp('lease_expires_at').notNull(),
    workStreamId: uuid('work_stream_id').references(() => workStreams.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_work_stream_create_requests_key').on(table.squadId, table.requesterKey, table.idempotencyKey),
    index('idx_work_stream_create_requests_created_at').on(table.createdAt),
    // Deleting a stream cascades here; without this every delete would scan the table.
    index('idx_work_stream_create_requests_work_stream').on(table.workStreamId),
  ]
)

/** Durable done-transition outbox; a removing operation is never released merely by lease expiry. */
export const worktreeCleanupJobs = pgTable(
  'worktree_cleanup_jobs',
  {
    workStreamId: uuid('work_stream_id')
      .primaryKey()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    status: text('status')
      .$type<'pending' | 'deferred' | 'skipped' | 'removing' | 'succeeded' | 'error' | 'retained'>()
      .notNull()
      .default('pending'),
    // Invalidates snapshots from an earlier delivery or retention decision.
    generation: uuid('generation').notNull().defaultRandom(),
    reason: text('reason'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at').notNull().defaultNow(),
    // When the current holds began; only the owner notice reads it (nextCleanupHoldClocks).
    holdClocks:
      jsonb('hold_clocks').$type<import('../services/work-streams/worktree-cleanup-notice').CleanupHoldClocks>(),
    deliveredHead: text('delivered_head'),
    deliveryMetadata: jsonb('delivery_metadata').$type<Record<string, unknown>>(),
    operationId: uuid('operation_id'),
    removalInput:
      jsonb('removal_input').$type<import('../services/work-streams/worktree-cleanup-runtime').WorktreeRemovalInput>(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [index('idx_worktree_cleanup_due').on(table.status, table.nextAttemptAt)]
)

// Prepared flows are not dispatched until execution integration activates them.
export const workStreamFlowRuns = pgTable('work_stream_flow_runs', {
  activated: boolean('activated').notNull().default(false),
  participantSnapshots: jsonb('participant_snapshots')
    .$type<Record<string, typeof agentTypes.$inferSelect>>()
    .notNull()
    .default({}),
  attemptAgents: jsonb('attempt_agents').$type<Record<string, string>>().notNull().default({}),
  workStreamId: uuid('work_stream_id')
    .primaryKey()
    .references(() => workStreams.id, { onDelete: 'cascade' }),
  createRequestId: uuid('create_request_id').notNull(),
  createRequestHash: varchar('create_request_hash', { length: 64 }).notNull(),
  source: jsonb('source').$type<ResolvedWorkflow>().notNull(),
  state: jsonb('state').$type<WorkflowRun>().notNull(),
  version: integer('version').notNull().default(0),
  // Immutable provenance only; this text confers no execution authority.
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

/** Read-only wire attribution after a live primary can no longer be derived. Never a routing source. */
export const workStreamCompatibilityAttributions = pgTable(
  'work_stream_compatibility_attributions',
  {
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    phase: text('phase').$type<'completion-ready' | 'done' | 'canceled'>().notNull(),
    passKey: text('pass_key').notNull(),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workStreamId, table.phase, table.passKey] })]
)

export const workflowBindings = pgTable(
  'workflow_bindings',
  {
    agentId: uuid('agent_id')
      .primaryKey()
      .references(() => agents.id, { onDelete: 'cascade' }),
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    participantId: text('participant_id').notNull(),
    bindingKey: text('binding_key').notNull(),
    agentSnapshot: jsonb('agent_snapshot').$type<typeof agentTypes.$inferSelect>().notNull(),
  },
  (table) => [uniqueIndex('idx_workflow_binding_key').on(table.workStreamId, table.bindingKey)]
)

export const integrationOutputEvents = pgTable(
  'integration_output_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integration: text('integration').notNull(),
    sourceKey: text('source_key').notNull(),
    eventKey: text('event_key').notNull(),
    authority: jsonb('authority')
      .$type<import('../services/integrations/outputs/types').IntegrationOutputAuthority>()
      .notNull(),
    fact: jsonb('fact').$type<IntegrationOutputFact>().notNull(),
    triggerSquadIds: jsonb('trigger_squad_ids').$type<string[]>().notNull().default([]),
    lastErrorCode: text('last_error_code'),
    matchedAt: timestamp('matched_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('integration_output_event_identity').on(table.integration, table.sourceKey, table.eventKey),
    // The unmatched-output sweep (reconcileUnmatchedOutputs) runs several times a minute and
    // asks only for events with no match yet. Without this it read the whole table, facts
    // included, on every pass.
    index('idx_integration_output_events_unmatched')
      .on(table.integration, table.id)
      .where(sql`${table.matchedAt} IS NULL`),
    // The Linear app's undelegation cross-check (webhook versus polled notification) reads one issue's events.
    index('idx_integration_output_events_resource')
      .on(table.integration, sql`(${table.fact}->>'resourceKey')`)
      .concurrently(),
  ]
)

/** Ownership proof only: no integration credentials or derived squad grants. */
export const githubPersonalIdentities = pgTable(
  'github_personal_identities',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    host: text('host').notNull().default('github.com'),
    // An unlinked generation tombstone can exist before the first OAuth proof.
    accountId: text('account_id'),
    login: varchar('login', { length: 100 }),
    generation: integer('generation').notNull().default(0),
    linkedAt: timestamp('linked_at', { withTimezone: true }).defaultNow(),
    unlinkedAt: timestamp('unlinked_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('github_personal_identity_active_account')
      .on(table.host, table.accountId)
      .where(sql`${table.unlinkedAt} is null`),
    check('github_personal_identity_host', sql`${table.host} = 'github.com'`),
    check(
      'github_personal_identity_account_id',
      sql`${table.accountId} ~ '^[1-9][0-9]{0,15}$' AND ${table.accountId}::numeric <= 9007199254740991`
    ),
    check('github_personal_identity_generation', sql`${table.generation} >= 0`),
    check(
      'github_personal_identity_link_tuple',
      sql`(${table.accountId} IS NULL AND ${table.login} IS NULL AND ${table.unlinkedAt} IS NOT NULL) OR (${table.accountId} IS NOT NULL AND ${table.login} IS NOT NULL AND ${table.linkedAt} IS NOT NULL)`
    ),
  ]
)

/** Server-verified, short-lived ownership confirmation. No access/refresh tokens. */
export const githubIdentityProofs = pgTable(
  'github_identity_proofs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    flowKey: varchar('flow_key', { length: 64 }).notNull().unique(),
    generation: integer('generation').notNull(),
    accountId: text('account_id').notNull(),
    login: varchar('login', { length: 100 }).notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
  },
  (table) => [
    index('github_identity_proof_user').on(table.userId, table.expiresAt),
    check('github_identity_proof_generation', sql`${table.generation} >= 0`),
    check('github_identity_proof_flow_hash', sql`${table.flowKey} ~ '^[0-9a-f]{64}$'`),
    check(
      'github_identity_proof_account_id',
      sql`${table.accountId} ~ '^[1-9][0-9]{0,15}$' AND ${table.accountId}::numeric <= 9007199254740991`
    ),
    check('github_identity_proof_lifetime', sql`${table.expiresAt} > ${table.verifiedAt}`),
  ]
)

export const githubTrustedAuthors = pgTable(
  'github_trusted_authors',
  {
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    host: text('host').notNull().default('github.com'),
    accountId: text('account_id').notNull(),
    login: varchar('login', { length: 100 }).notNull(),
    accountType: text('account_type').$type<'User' | 'Bot'>().notNull(),
    // Scalar audit identity deliberately survives removal of the managing human.
    addedByUserId: uuid('added_by_user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.squadId, table.host, table.accountId] }),
    check('github_trusted_author_host', sql`${table.host} = 'github.com'`),
    check(
      'github_trusted_author_account_id',
      sql`${table.accountId} ~ '^[1-9][0-9]{0,15}$' AND ${table.accountId}::numeric <= 9007199254740991`
    ),
    check('github_trusted_author_type', sql`${table.accountType} in ('User', 'Bot')`),
  ]
)

/** Serialize object revisions across connection, webhook, and poll observations. */
export const githubFeedbackObjects = pgTable(
  'github_feedback_objects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    repositoryId: text('repository_id').notNull(),
    objectKind: text('object_kind').notNull(),
    nativeId: text('native_id').notNull(),
    sequence: integer('sequence').notNull().default(0),
    currentRevisionId: uuid('current_revision_id').references((): AnyPgColumn => githubFeedbackRevisions.id, {
      onDelete: 'set null',
    }),
    providerVersion: text('provider_version'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('github_feedback_object_identity').on(table.squadId, table.repositoryId, table.objectKind, table.nativeId),
    check('github_feedback_object_sequence', sql`${table.sequence} >= 0`),
  ]
)

/** Server-owned, short-lived exact-resource witness. Never accepted from a fact or API DTO. */
export const githubOutputProofs = pgTable(
  'github_output_proofs',
  {
    eventId: uuid('event_id')
      .primaryKey()
      .references(() => integrationOutputEvents.id, { onDelete: 'cascade' }),
    sourceEventId: uuid('source_event_id')
      .notNull()
      .references(() => integrationOutputEvents.id, { onDelete: 'cascade' }),
    sourceHash: varchar('source_hash', { length: 64 }).notNull(),
    effectHash: varchar('effect_hash', { length: 64 }).notNull(),
    authorityHash: varchar('authority_hash', { length: 64 }).notNull(),
    checkedAt: timestamp('checked_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  // Projection lookups (admission, the unmatched scan, FK cascades) lead on the source event.
  (table) => [index('github_output_proof_source').on(table.sourceEventId)]
)

/** The envelope is immutable through services; a decision never re-fetches provider content. */
export const githubFeedbackRevisions = pgTable(
  'github_feedback_revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    objectId: uuid('object_id')
      .notNull()
      .references((): AnyPgColumn => githubFeedbackObjects.id, { onDelete: 'cascade' }),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    contentHash: varchar('content_hash', { length: 64 }).notNull(),
    normalizationVersion: integer('normalization_version').notNull().default(1),
    // Null only after settled content retention, or when the full content exceeds the size cap.
    envelope: jsonb('envelope').$type<IntegrationOutputFact>(),
    byteCount: integer('byte_count').notNull(),
    author: jsonb('author').$type<import('@ficus/shared').GitHubAccountIdentity>(),
    editor: jsonb('editor').$type<import('@ficus/shared').GitHubAccountIdentity>(),
    attribution: text('attribution').$type<'creation' | 'verified_edit' | 'unknown'>().notNull(),
    providerVersion: text('provider_version'),
    routingProvenance: jsonb('routing_provenance')
      .$type<Array<import('@ficus/shared').GitHubFeedbackRoute>>()
      .notNull()
      .default([]),
    decision: text('decision').$type<import('@ficus/shared').GitHubFeedbackDecision>().notNull().default('pending'),
    decisionVersion: integer('decision_version').notNull().default(0),
    decidedByUserId: uuid('decided_by_user_id'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    releaseState: text('release_state')
      .$type<import('@ficus/shared').GitHubFeedbackReleaseState>()
      .notNull()
      .default('held'),
    reason: varchar('reason', { length: 64 }),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    firstObservedAt: timestamp('first_observed_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('github_feedback_revision_sequence').on(table.objectId, table.sequence),
    index('github_feedback_revision_pending').on(table.squadId, table.decision, table.firstObservedAt, table.id),
    index('github_feedback_revision_release').on(table.releaseState, table.nextAttemptAt, table.id),
    check('github_feedback_revision_hash', sql`${table.contentHash} ~ '^[0-9a-f]{64}$'`),
    check(
      'github_feedback_revision_sequence_positive',
      sql`${table.sequence} > 0 AND ${table.normalizationVersion} > 0`
    ),
    check(
      'github_feedback_revision_counters',
      sql`${table.decisionVersion} >= 0 AND ${table.byteCount} >= 0 AND ${table.attempts} >= 0`
    ),
    check(
      'github_feedback_revision_attribution',
      sql`${table.attribution} in ('creation', 'verified_edit', 'unknown')`
    ),
    check(
      'github_feedback_revision_decision',
      sql`${table.decision} in ('pending', 'allow_once', 'allow_trust', 'deny', 'automatic', 'historical', 'screened')`
    ),
    check(
      'github_feedback_revision_release_state',
      sql`${table.releaseState} in ('held', 'ready', 'retry', 'retained', 'delivered', 'obsolete')`
    ),
    check(
      'github_feedback_revision_human_decision',
      sql`(${table.decision} in ('allow_once', 'allow_trust', 'deny') AND ${table.decidedByUserId} is not null AND ${table.decidedAt} is not null) OR (${table.decision} in ('pending', 'automatic', 'historical', 'screened') AND ${table.decidedByUserId} is null AND ${table.decidedAt} is null)`
    ),
    check(
      'github_feedback_revision_lease_pair',
      sql`(${table.leaseToken} is null) = (${table.leaseExpiresAt} is null)`
    ),
  ]
)

/** Source authorities remain distinct; moderation cannot confer repository access. */
export const githubFeedbackSources = pgTable(
  'github_feedback_sources',
  {
    revisionId: uuid('revision_id')
      .notNull()
      .references(() => githubFeedbackRevisions.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => integrationOutputEvents.id, { onDelete: 'cascade' }),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    authority: jsonb('authority')
      .$type<import('../services/integrations/outputs/types').IntegrationOutputAuthority>()
      .notNull(),
    // Server-owned freshness-only raw observation; never author trust or canonical approval.
    unfiltered: boolean('unfiltered').notNull().default(false),
    transportKey: text('transport_key'),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.revisionId, table.eventId] }),
    index('github_feedback_source_event').on(table.squadId, table.eventId),
    // Per-event lookups (admission, the unmatched scan, FK cascades) lead on the event alone.
    index('github_feedback_source_by_event').on(table.eventId),
  ]
)

/**
 * Decision-model screening of one held revision, in squads that screen untrusted feedback. One row
 * per revision (idempotent enqueue). The lease lets a crashed screen be retried a bounded number of
 * times; the revision stays held throughout, so a person can decide at any point. The verdict holds
 * the model's answers only, never the screened text.
 */
export const githubFeedbackScreenings = pgTable(
  'github_feedback_screenings',
  {
    revisionId: uuid('revision_id')
      .primaryKey()
      .references(() => githubFeedbackRevisions.id, { onDelete: 'cascade' }),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    // The snapshot that was queued; a release requires the revision to still match both.
    contentHash: varchar('content_hash', { length: 64 }).notNull(),
    decisionVersion: integer('decision_version').notNull(),
    state: text('state').$type<import('@ficus/shared').GitHubFeedbackScreening['state']>().notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    // A queued screen whose model did not answer waits here before it is asked again.
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    outcome: varchar('outcome', { length: 32 }).$type<import('@ficus/shared').GitHubFeedbackScreenOutcome>(),
    verdict: jsonb('verdict').$type<import('../services/integrations/github/feedback-screen-policy').ScreenVerdict>(),
    screenedAt: timestamp('screened_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('github_feedback_screening_due').on(table.state, table.nextAttemptAt, table.leaseExpiresAt),
    index('github_feedback_screening_squad').on(table.squadId),
    check('github_feedback_screening_state', sql`${table.state} in ('queued', 'running', 'passed', 'held')`),
    check(
      'github_feedback_screening_lease_pair',
      sql`(${table.leaseToken} is null) = (${table.leaseExpiresAt} is null)`
    ),
    check('github_feedback_screening_counters', sql`${table.attempts} >= 0 AND ${table.decisionVersion} >= 0`),
  ]
)

/** Append-only, content-free idempotency/audit tombstones; intentionally no cascading FKs. */
export const githubFeedbackDecisions = pgTable(
  'github_feedback_decisions',
  {
    requestId: uuid('request_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    squadId: uuid('squad_id').notNull(),
    requestHash: varchar('request_hash', { length: 64 }).notNull(),
    contentHash: varchar('content_hash', { length: 64 }).notNull(),
    decisionVersion: integer('decision_version').notNull(),
    action: text('action').$type<import('@ficus/shared').ModerateGitHubFeedback['action']>().notNull(),
    userId: uuid('user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.requestId, table.revisionId] }),
    index('github_feedback_decision_squad_created').on(table.squadId, table.createdAt),
    check(
      'github_feedback_decision_hashes',
      sql`${table.contentHash} ~ '^[0-9a-f]{64}$' AND ${table.requestHash} ~ '^[0-9a-f]{64}$'`
    ),
    check('github_feedback_decision_action', sql`${table.action} in ('allow_once', 'deny', 'allow_trust')`),
    check('github_feedback_decision_version', sql`${table.decisionVersion} > 0`),
  ]
)

export const integrationOutputDeliveries = pgTable(
  'integration_output_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => integrationOutputEvents.id, { onDelete: 'cascade' }),
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreamFlowRuns.workStreamId, { onDelete: 'cascade' }),
    subscriptionId: text('subscription_id').notNull(),
    subscription: jsonb('subscription').$type<IntegrationSubscription>().notNull(),
    status: text('status').$type<'pending' | 'queued' | 'delivered' | 'superseded'>().notNull().default('pending'),
    targets: jsonb('targets')
      .$type<Array<{ agentId: string; attemptId?: number; version?: number; inboxId: string }>>()
      .notNull()
      .default([]),
    reason: text('reason'),
    /** Caught up after the stream was bound to the pull request: handed over together with the others. */
    backlog: boolean('backlog').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('integration_output_subscription_delivery').on(table.eventId, table.workStreamId, table.subscriptionId),
    index('integration_output_delivery_stream').on(table.workStreamId, table.status),
  ]
)

/**
 * Events recorded before their pull request was bound to a stream, which still have to be routed to it.
 * Written in the binding's transaction and removed one by one (services/integrations/outputs/earlier-events.ts).
 */
export const integrationOutputEarlierEvents = pgTable(
  'integration_output_earlier_events',
  {
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreamFlowRuns.workStreamId, { onDelete: 'cascade' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => integrationOutputEvents.id, { onDelete: 'cascade' }),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.workStreamId, table.eventId] }),
    index('integration_output_earlier_event').on(table.eventId),
  ]
)

export const integrationOutputTriggerRuns = pgTable(
  'integration_output_trigger_runs',
  {
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    triggerId: text('trigger_id').notNull(),
    sourceKey: text('source_key').notNull(),
    resourceKey: text('resource_key').notNull(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => integrationOutputEvents.id, { onDelete: 'cascade' }),
    workStreamId: uuid('work_stream_id').references(() => workStreams.id, { onDelete: 'set null' }),
    // Why the receipt differs from a plain creation, e.g. `session_already_bound` when another stream
    // already owns the Linear agent session this event came from.
    outcomeCode: varchar('outcome_code', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.squadId, table.triggerId, table.sourceKey, table.resourceKey] })]
)

export const workStreamFlowTransitions = pgTable(
  'work_stream_flow_transitions',
  {
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreamFlowRuns.workStreamId, { onDelete: 'cascade' }),
    requestId: uuid('request_id').notNull(),
    requestHash: varchar('request_hash', { length: 64 }).notNull(),
    command: jsonb('command').$type<WorkflowCommand>().notNull(),
    version: integer('version').notNull(),
    stateStatus: text('state_status').$type<WorkflowRun['status']>().notNull(),
    activeAttemptId: integer('active_attempt_id'),
    actorKey: text('actor_key').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workStreamId, table.requestId] }),
    uniqueIndex('idx_work_stream_flow_transition_version').on(table.workStreamId, table.version),
    // Activity's repair sweep pages recorded verdicts (lane 32) by time window.
    index('idx_work_stream_flow_transitions_created').on(table.createdAt),
  ]
)

/**
 * The server's merge-finish backoff (services/workflows/merge-finish.ts): one row per stream whose
 * finish on a verified merge was deferred, so the schedule and the count that escalates to the owner
 * survive a worker restart. Scoped to the flow version it counted; cleared when the stream finishes,
 * leaves candidacy or is no longer observed merged, and deleted with the stream.
 */
export const mergeFinishRetries = pgTable('merge_finish_retries', {
  workStreamId: uuid('work_stream_id')
    .primaryKey()
    .references(() => workStreams.id, { onDelete: 'cascade' }),
  flowVersion: integer('flow_version').notNull(),
  failures: integer('failures').notNull(),
  nextAt: timestamp('next_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * The arrivals ledger: one row for every answer, decision, message and code-host event accepted for a
 * live work stream, written in the transaction that accepts it, whatever the stream's state. Content
 * is never copied: a row points at the inbox row, the integration delivery or the flow transition
 * that holds it. See services/work-streams/arrivals.ts and docs/wiki/workflows.md.
 */
export const workStreamArrivals = pgTable(
  'work_stream_arrivals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Deliberately no foreign key: checking one would take FOR KEY SHARE on the stream row from inside
    // inbox sends that already hold the recipient's queue lock, inverting the stream-before-agent lock
    // order (pause, CI notices, inbox acceptance) and risking a deadlock. Reads join live streams, and
    // the admission reconciler deletes rows whose stream is gone.
    workStreamId: uuid('work_stream_id').notNull(),
    kind: varchar('kind', { length: 40 }).$type<import('@ficus/shared').WorkStreamArrivalKind>().notNull(),
    origin: varchar('origin', { length: 20 }).$type<import('@ficus/shared').WorkStreamArrivalOrigin>().notNull(),
    inboxMessageId: uuid('inbox_message_id').references(() => inbox.id, { onDelete: 'cascade' }),
    integrationDeliveryId: uuid('integration_delivery_id').references(() => integrationOutputDeliveries.id, {
      onDelete: 'cascade',
    }),
    flowRequestId: uuid('flow_request_id'),
    questionId: uuid('question_id'),
    recipientAgentId: uuid('recipient_agent_id'),
    attemptId: integer('attempt_id'),
    wantsCapacity: boolean('wants_capacity').notNull(),
    state: varchar('state', { length: 20 })
      .$type<import('@ficus/shared').WorkStreamArrivalState>()
      .notNull()
      .default('pending'),
    reason: text('reason'),
    arrivedAt: timestamp('arrived_at', { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp('settled_at', { withTimezone: true }),
  },
  (table) => [
    // One arrival per referent: the conflict targets that make every recording path idempotent.
    unique('uq_work_stream_arrivals_inbox').on(table.inboxMessageId),
    unique('uq_work_stream_arrivals_delivery').on(table.integrationDeliveryId),
    unique('uq_work_stream_arrivals_flow_request').on(table.workStreamId, table.flowRequestId),
    index('idx_work_stream_arrivals_pending')
      .on(table.workStreamId, table.arrivedAt)
      .where(sql`${table.state} = 'pending'`),
    index('idx_work_stream_arrivals_recipient_pending')
      .on(table.recipientAgentId, table.arrivedAt)
      .where(sql`${table.state} = 'pending'`),
  ]
)

/**
 * Files an agent handed off with a flow attempt (a design doc, a report, a screenshot), snapshotted at
 * handoff so a reviewer can read them after the workspace moves on. Attempt ids live in the run JSONB.
 */
export const workflowAttemptAttachments = pgTable(
  'workflow_attempt_attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    attemptId: integer('attempt_id').notNull(),
    filename: varchar('filename', { length: 255 }).notNull(),
    /** The workspace path as the agent gave it; display only. */
    path: text('path').notNull(),
    contentType: varchar('content_type', { length: 255 }).notNull(),
    byteSize: integer('byte_size').notNull(),
    sha256: varchar('sha256', { length: 64 }).notNull(),
    storagePath: text('storage_path').notNull(),
    /** Provenance only: the bound agent may later be deleted. */
    uploadedByAgentId: uuid('uploaded_by_agent_id').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    /** The attempt's result revision the file was uploaded for: 1 for the original completion, then one per amend. */
    revision: integer('revision').notNull().default(1),
  },
  // One file per path per attempt revision: a retried upload finds it, a changed one replaces it, and
  // an amend never overwrites an earlier revision's file. Its (work stream, attempt) prefix also
  // serves per-stream and per-attempt lookups.
  (table) => [
    uniqueIndex('idx_workflow_attempt_attachments_path').on(
      table.workStreamId,
      table.attemptId,
      table.revision,
      table.path
    ),
  ]
)

/**
 * A stored chat image, chat file or inbox attachment that one or more work streams reference. It names bytes that
 * already exist (the source's own blob) and keeps them alive after the source row is deleted; it
 * never holds a copy. One row per source. Deleted once no active share uses it: if the source row is
 * gone by then, its bytes go too (`deleteRequestedAt` marks a deletion the cleanup sweep retries).
 */
export const retainedAssets = pgTable(
  'retained_assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceKind: varchar('source_kind', { length: 32 }).notNull().$type<'image' | 'agent-file' | 'inbox-attachment'>(),
    sourceId: uuid('source_id').notNull(),
    /**
     * Server-derived storage locator: the image's stored filename, the chat file's owning agent id, or
     * the inbox attachment's message id.
     */
    blobOwner: varchar('blob_owner', { length: 255 }).notNull(),
    filename: varchar('filename', { length: 255 }).notNull(),
    contentType: varchar('content_type', { length: 255 }).notNull(),
    byteSize: integer('byte_size').notNull(),
    sha256: varchar('sha256', { length: 64 }).notNull(),
    /** The squad whose work stream first retained it, for storage attribution. */
    squadId: uuid('squad_id'),
    deleteRequestedAt: timestamp('delete_requested_at'),
    /** Failed attempts to remove the bytes; each one backs the next retry off. */
    cleanupAttempts: integer('cleanup_attempts').notNull().default(0),
    /** The cleanup sweep skips this record until then. */
    cleanupRetryAt: timestamp('cleanup_retry_at'),
    /** Set when the bounded retries ran out: the sweep stops, and the record shows the last error. */
    cleanupFailedAt: timestamp('cleanup_failed_at'),
    cleanupError: varchar('cleanup_error', { length: 200 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [uniqueIndex('idx_retained_assets_source').on(table.sourceKind, table.sourceId)]
)

/**
 * A work stream's share of a retained asset: a stream input (`attemptId` null) or a result attached
 * to one flow attempt. Removal keeps the row (and its copied source identity) for the record.
 */
export const workStreamAssetAttachments = pgTable(
  'work_stream_asset_attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    attemptId: integer('attempt_id'),
    retainedAssetId: uuid('retained_asset_id').references(() => retainedAssets.id, { onDelete: 'set null' }),
    sourceKind: varchar('source_kind', { length: 32 }).notNull().$type<'image' | 'agent-file' | 'inbox-attachment'>(),
    sourceId: uuid('source_id').notNull(),
    filename: varchar('filename', { length: 255 }).notNull(),
    contentType: varchar('content_type', { length: 255 }).notNull(),
    byteSize: integer('byte_size').notNull(),
    /** An optional short label shown instead of the filename; null when there is none. */
    label: varchar('label', { length: 120 }),
    /** Provenance only: `agent` or `user` and its id. */
    createdByType: varchar('created_by_type', { length: 32 }).notNull(),
    createdById: varchar('created_by_id', { length: 200 }).notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    removedAt: timestamp('removed_at'),
  },
  (table) => [
    index('idx_work_stream_asset_attachments_stream').on(table.workStreamId),
    index('idx_work_stream_asset_attachments_asset').on(table.retainedAssetId),
  ]
)

export const workStreamOrderSnapshots = pgTable(
  'work_stream_order_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerKey: text('owner_key').notNull(),
    requestFingerprint: varchar('request_fingerprint', { length: 64 }).notNull(),
    cursorSecret: varchar('cursor_secret', { length: 64 }).notNull(),
    snapshotAt: timestamp('snapshot_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    nonTerminalCount: integer('non_terminal_count').notNull(),
    terminalTotalCount: integer('terminal_total_count').notNull().default(0),
  },
  (table) => [index('idx_ws_order_snapshots_expires').on(table.expiresAt)]
)

export const workStreamOrderSnapshotItems = pgTable(
  'work_stream_order_snapshot_items',
  {
    snapshotId: uuid('snapshot_id')
      .notNull()
      .references(() => workStreamOrderSnapshots.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    workStreamId: uuid('work_stream_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.snapshotId, table.ordinal] }),
    uniqueIndex('idx_ws_order_snapshot_items_stream').on(table.snapshotId, table.workStreamId),
  ]
)

// Typed, timestamped, open/closed facts about why a work stream cannot
// proceed. `dependsOn` REMAINS the authoritative dependency edge list (graph
// UI, cycle checks); dependency waits are its open/closed projection.
export const workStreamWaits = pgTable(
  'work_stream_waits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    type: workStreamWaitTypeEnum('type').notNull(),
    // The dependency stream id or agent_question id; NULL for manual waits.
    // No FK: a dependency may be deleted and question rows live elsewhere.
    referenceId: uuid('reference_id'),
    // Flow-owned decisions must use versioned flow transitions, not generic unblock.
    resolutionHandler: text('resolution_handler').$type<'workflow'>(),
    // Null blocks the stream; otherwise blocks only this durable flow attempt.
    flowAttemptId: integer('flow_attempt_id'),
    message: text('message'),
    structured: jsonb('structured').$type<StructuredManualWait>(),
    // Manual waits: who must act — 'human' | 'owner'. Text (not
    // an enum) so a future actor needs no enum migration; serializers treat an
    // unknown value as 'human'. Existing and unspecified waits are human.
    actor: text('actor').$type<WorkStreamWaitActor>().notNull().default('human'),
    // Append-only audit of actor corrections on an open manual wait (who, when, from/to, note).
    actorChanges: jsonb('actor_changes').$type<WorkStreamWaitActorChange[]>(),
    createdBy: workStreamWaitCreatedByEnum('created_by').notNull().default('system'),
    createdByAgentId: uuid('created_by_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    // Review waits only: approving a flagged wait completes the stream in the
    // same transaction (the ONE bridge between waits and status). Unflagged
    // review waits are mid-work checkpoints — approval resolves the wait and
    // the stream continues.
    completesOnApproval: boolean('completes_on_approval').notNull().default(true),
    // timestamptz on purpose (unlike the codebase's naive-timestamp default):
    // the auto-park grace comparison runs in SQL against clock_timestamp()
    // (frozen-clock rule: never trust now() after a lock wait).
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    // 'satisfied' | 'answered' | 'approved' | 'sent_back' | 'cleared'
    resolution: text('resolution'),
    resolutionNote: text('resolution_note'),
    // Who answered a typed task input (`request-input`): the owner agent or the person, recorded by the
    // input decision from migration 0265 on. Null means not recorded: every other close path (flow
    // supersession, terminal streams, generic unblock) and older rows, never "nobody".
    resolvedByAgentId: uuid('resolved_by_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    resolvedByUserId: uuid('resolved_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  },
  (table) => [
    // At most ONE open review wait per stream; other types may have several.
    uniqueIndex('idx_work_stream_waits_one_open_review')
      .on(table.workStreamId)
      .where(sql`${table.type} = 'review' AND ${table.closedAt} IS NULL`),
    // Admissibility reads: open waits by stream.
    index('idx_work_stream_waits_open')
      .on(table.workStreamId)
      .where(sql`${table.closedAt} IS NULL`),
    // Wait closes by reference (dependency completion, question answered).
    index('idx_work_stream_waits_reference').on(table.referenceId),
    // Squad People: waits a person resolved, by close time (few rows carry a user).
    index('idx_work_stream_waits_resolved_by_user')
      .on(table.closedAt)
      .where(sql`${table.resolvedByUserId} IS NOT NULL`),
    // Demand snapshot: the last closed wait of a stream, every minute for each active one.
    index('idx_work_stream_waits_stream_closed')
      .on(table.workStreamId, table.closedAt)
      .where(sql`${table.closedAt} IS NOT NULL`)
      .concurrently(),
  ]
)

/**
 * The Changes snapshot of one human review wait: the diff Core computed in the squad runtime between
 * the stream's recorded base and its head. Written only by Core (`review-changes-store.ts`); there is
 * no path for an agent to supply it. Rewritten while the review is open and the head or base moves,
 * frozen once the review closes. A merge review (local merge of a human-merged flow) also stores the
 * person's approval of an exact head commit here; finish compares the stream's head with it.
 */
export const workStreamReviewChanges = pgTable(
  'work_stream_review_changes',
  {
    waitId: uuid('wait_id')
      .primaryKey()
      .references(() => workStreamWaits.id, { onDelete: 'cascade' }),
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    // 'pending' | 'ready' | 'unavailable'
    status: text('status').$type<'pending' | 'ready' | 'unavailable'>().notNull().default('pending'),
    // A ReviewChangesUnavailableReason code when unavailable.
    reason: text('reason'),
    // 'receipt' | 'metadata': where the repository and branch came from.
    targetSource: text('target_source'),
    baseBranch: text('base_branch'),
    branch: text('branch'),
    baseCommit: varchar('base_commit', { length: 40 }),
    headCommit: varchar('head_commit', { length: 40 }),
    previousHeadCommit: varchar('previous_head_commit', { length: 40 }),
    // 'setup' | 'merge-base': which rule chose the base commit.
    baseSource: text('base_source'),
    // Totals, flags and the file list without patch text.
    summary: jsonb('summary').$type<Record<string, unknown>>(),
    // File index to patch text, bounded by REVIEW_CHANGES_LIMITS.
    patches: jsonb('patches').$type<Record<string, string>>(),
    revision: integer('revision').notNull().default(0),
    computedAt: timestamp('computed_at', { withTimezone: true }),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    approvedHeadCommit: varchar('approved_head_commit', { length: 40 }),
    approvedByUserId: uuid('approved_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvalSupersededAt: timestamp('approval_superseded_at', { withTimezone: true }),
    approvalSupersededReason: text('approval_superseded_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_work_stream_review_changes_stream').on(table.workStreamId),
    // Squad People: reviews a person approved, by approval time.
    index('idx_work_stream_review_changes_approved_by_user')
      .on(table.approvedAt)
      .where(sql`${table.approvedByUserId} IS NOT NULL`),
  ]
)

/** Runtime-owned recovery accounting; never accepts attempt counts from an agent request. */
export const recoveryEpisodes = pgTable(
  'recovery_episodes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    // Delivery failures may precede any execution; never invent an execution identity.
    executionId: uuid('execution_id'),
    workStreamId: uuid('work_stream_id').references(() => workStreams.id, { onDelete: 'cascade' }),
    flowAttemptId: integer('flow_attempt_id'),
    operationKey: varchar('operation_key', { length: 128 }).notNull(),
    state: jsonb('state').$type<RecoveryState>().notNull(),
    version: integer('version').notNull().default(0),
    waitId: uuid('wait_id').references(() => workStreamWaits.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_recovery_active_operation')
      .on(table.agentId, table.operationKey)
      .where(sql`${table.state}->>'state' <> 'resolved'`),
    index('idx_recovery_stream').on(table.workStreamId),
    check('recovery_version_nonnegative', sql`${table.version} >= 0`),
    check(
      'recovery_budget_valid',
      sql`(${table.state}->>'managerCycles')::integer BETWEEN 0 AND 1 AND (${table.state}->>'cycleFailures')::integer BETWEEN 0 AND 3`
    ),
  ]
)

export const recoveryAttempts = pgTable(
  'recovery_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    recoveryId: uuid('recovery_id')
      .notNull()
      .references(() => recoveryEpisodes.id, { onDelete: 'cascade' }),
    // Delivery failures may precede any execution; never invent an execution identity.
    executionId: uuid('execution_id'),
    invocationId: varchar('invocation_id', { length: 256 }).notNull(),
    outcome: text('outcome').notNull().$type<'unknown' | 'restart' | 'success' | 'explained'>(),
    error: text('error'),
    restartId: varchar('restart_id', { length: 128 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique('recovery_attempt_once').on(table.recoveryId, table.invocationId)]
)

export const recoveryDecisions = pgTable(
  'recovery_decisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    recoveryId: uuid('recovery_id')
      .notNull()
      .references(() => recoveryEpisodes.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    action: text('action').notNull(),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** Why Ficus itself decided (`system-clear`), or why a Stop cleared the hold; null otherwise. */
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('recovery_decision_once').on(table.recoveryId, table.version),
    // Squad People: recovery decisions a person made, by time.
    index('idx_recovery_decisions_user_created')
      .on(table.createdAt)
      .where(sql`${table.userId} IS NOT NULL`),
  ]
)

/**
 * Squad People summaries (services/squad-people): one short model-written paragraph per (squad,
 * person, window) about the features and ideas the person is focused on in that squad. Written only
 * by Core's Lite-tier refresh; `through` is the newest action it covered.
 */
export const squadPersonSummaries = pgTable(
  'squad_person_summaries',
  {
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    window: varchar('window', { length: 8 }).$type<import('@ficus/shared').SquadPeopleWindow>().notNull(),
    text: text('text').notNull(),
    generatedAt: timestamp('generated_at', { withTimezone: true }).notNull(),
    through: timestamp('through', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.squadId, table.userId, table.window] }),
    check('squad_person_summaries_window', sql`${table.window} IN ('24h', '7d', '30d')`),
  ]
)

export type WorkStreamContinuationStatus = 'idle' | 'pending' | 'delivered' | 'exhausted'

// Both ledgers preserve the same receipt, retry budgets and progress high-water mark.
export const continuationLedgerColumns = () => ({
  generation: integer('generation').notNull().default(1),
  cycleStartedAt: timestamp('cycle_started_at').notNull().defaultNow(),
  // Exclusive progress watermark paired with cycleStartedAt. Intentionally
  // not a foreign key: deleting old executions must not reopen consumed work.
  progressExecutionId: uuid('progress_execution_id'),
  status: varchar('status', { length: 20 }).$type<WorkStreamContinuationStatus>().notNull().default('idle'),
  triggerExecutionId: uuid('trigger_execution_id').references(() => executions.id, { onDelete: 'set null' }),
  normalAttemptCount: integer('normal_attempt_count').notNull().default(0),
  transportAttemptCount: integer('attempt_count').notNull().default(0),
  deliveryAttemptCount: integer('delivery_attempt_count').notNull().default(0),
  clientId: text('client_id'),
  nextAttemptAt: timestamp('next_attempt_at'),
  claimedAt: timestamp('claimed_at'),
  claimToken: uuid('claim_token'),
  deliveryPrompt: text('delivery_prompt'),
  deliveryMessageId: uuid('delivery_message_id').references(() => messages.id, { onDelete: 'set null' }),
  deliveryExecutionId: uuid('delivery_execution_id').references(() => executions.id, { onDelete: 'set null' }),
  lastDeliveredAt: timestamp('last_delivered_at'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

/** One durable cycle per workflow attempt or versioned delivery obligation, never per primary agent. */
export const workflowContinuations = pgTable(
  'workflow_continuations',
  {
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    targetKey: text('target_key').notNull(),
    ...continuationLedgerColumns(),
  },
  (table) => [
    primaryKey({ columns: [table.workStreamId, table.targetKey] }),
    index('idx_workflow_continuations_due').on(table.status, table.nextAttemptAt),
    check(
      'workflow_continuation_target_key',
      sql`${table.targetKey} ~ '^(attempt:[1-9][0-9]*|delivery:[1-9][0-9]*:(0|[1-9][0-9]*))$'`
    ),
  ]
)

/** Immutable legacy evidence kept out of the per-target dispatcher. A null scope cannot be disambiguated. */
export const workflowContinuationImportHolds = pgTable('workflow_continuation_import_holds', {
  workStreamId: uuid('work_stream_id')
    .primaryKey()
    .references(() => workStreams.id, { onDelete: 'cascade' }),
  reason: text('reason').$type<'missing-execution' | 'unbound-execution' | 'mixed-executions'>().notNull(),
  blockedTargetKeys: text('blocked_target_keys').array(),
  snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

// Unified Schedules table - supports squad-scoped and agent-scoped schedules
export const schedules = pgTable(
  'schedules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scopeType: scheduleScopeTypeEnum('scope_type').notNull(),
    scopeId: uuid('scope_id').notNull(),
    name: varchar('name', { length: 200 }).notNull(),
    enabled: boolean('enabled').notNull().default(true),
    schedule: jsonb('schedule').notNull(),
    action: jsonb('action').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    triggerCount: integer('trigger_count').notNull().default(0),
    lastTriggeredAt: timestamp('last_triggered_at'),
    lastSkippedAt: timestamp('last_skipped_at'),
    skipCount: integer('skip_count').notNull().default(0),
    lastWebhookTriggerAt: timestamp('last_webhook_trigger_at'),
    nextTriggerAt: timestamp('next_trigger_at'),
    webhookEnabled: boolean('webhook_enabled').notNull().default(false),
    webhookTokenHash: varchar('webhook_token_hash', { length: 64 }), // SHA-256 hash
    lastSuccessAt: timestamp('last_success_at'),
    lastFailureAt: timestamp('last_failure_at'),
    lastRecoveredAt: timestamp('last_recovered_at'),
    failureCount: integer('failure_count').notNull().default(0),
    consecutiveFailureCount: integer('consecutive_failure_count').notNull().default(0),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    lastErrorSummary: varchar('last_error_summary', { length: 500 }),
    automaticallyDisabledAt: timestamp('automatically_disabled_at'),
    automaticDisableReason: varchar('automatic_disable_reason', { length: 500 }),
    openFailureIncidentId: uuid('open_failure_incident_id'),
    activeAttemptId: uuid('active_attempt_id'),
    activeAttemptSource: scheduleAttemptSourceEnum('active_attempt_source'),
    activeAttemptStartedAt: timestamp('active_attempt_started_at'),
    activeAttemptLeaseUntil: timestamp('active_attempt_lease_until'),
    systemKey: varchar('system_key', { length: 200 }).unique(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    // `Schedule.listDue()` runs every 30s and is a two-arm OR; Postgres can only
    // reach it with a BitmapOr, and a BitmapOr needs BOTH arms indexable, so
    // these two indexes are a pair — drop either and the whole query falls back
    // to a sequential scan of `schedules`.
    index('idx_schedules_next_trigger_due')
      .on(table.nextTriggerAt)
      .where(sql`${table.enabled} = true AND ${table.nextTriggerAt} IS NOT NULL`),
    // Deliberately NOT partial and deliberately not on the timestamptz value.
    // `(text)::timestamptz` is STABLE, not IMMUTABLE (it reads TimeZone), so
    // Postgres refuses it in both an index expression and an index predicate —
    // the exact `listDue` predicate is unindexable. Indexing the raw jsonb text
    // is immutable and still turns the expiry arm into a bitmap scan over just
    // the schedules that carry an `expiresAt`, with the timestamptz comparison
    // rechecked on the heap. Keeping it non-partial matters: a partial index's
    // expression statistics are collected over the indexed subset only, so
    // `IS NOT NULL` there estimates ~100% of the table and the planner picks the
    // seq scan anyway (measured on a 50k-row table: 418 buffers vs 6).
    index('idx_schedules_schedule_expires_at').on(sql`(${table.schedule}->>'expiresAt')`),
  ]
)

export const monitors = pgTable(
  'monitors',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    sandboxId: varchar('sandbox_id', { length: 200 }).notNull(),
    label: varchar('label', { length: 200 }).notNull(),
    description: text('description'),
    command: text('command').notNull(),
    cwd: varchar('cwd', { length: 500 }),
    status: monitorStatusEnum('status').notNull().default('starting'),
    processId: varchar('process_id', { length: 200 }).notNull(),
    timeoutMs: integer('timeout_ms').notNull(),
    maxBatchLines: integer('max_batch_lines').notNull(),
    maxBatchBytes: integer('max_batch_bytes').notNull(),
    batchDebounceMs: integer('batch_debounce_ms').notNull(),
    exitCode: integer('exit_code'),
    lastBatchAt: timestamp('last_batch_at'),
    // Successful process probes, independent of event-only stdout.
    lastConfirmedAliveAt: timestamp('last_confirmed_alive_at'),
    linesEmitted: integer('lines_emitted').notNull().default(0),
    bytesEmitted: integer('bytes_emitted').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    startedAt: timestamp('started_at'),
    endedAt: timestamp('ended_at'),
    failureReason: text('failure_reason'),
    failureKind: varchar('failure_kind', { length: 50 }),
    // Restart supervision (see services/monitors/monitor-supervisor.ts). Persisted so a
    // Core restart resumes the same policy, rapid-restart budget and deadline.
    restartPolicy: varchar('restart_policy', { length: 20 }).$type<'never' | 'on-loss'>().notNull().default('never'),
    restartLimit: integer('restart_limit').notNull().default(5),
    /** Relaunches after a loss, over the monitor's whole life. */
    restartCount: integer('restart_count').notNull().default(0),
    /** Consecutive losses within the stability window of a launch (resets once stable). */
    rapidRestartCount: integer('rapid_restart_count').notNull().default(0),
    /** Most recent (re)launch of the command; reattaching does not move it. */
    launchedAt: timestamp('launched_at'),
    /** Absolute timeout deadline, preserved across relaunches and Core restarts. */
    deadlineAt: timestamp('deadline_at'),
    /** Set while a relaunch is pending (restart backoff). */
    nextRestartAt: timestamp('next_restart_at'),
    lastRestartAt: timestamp('last_restart_at'),
    lastRestartReason: text('last_restart_reason'),
    /** Bytes of logs/current.log already delivered; null for rows that predate tracking. */
    logOffset: bigint('log_offset', { mode: 'number' }),
  },
  (table) => [index('idx_monitors_agent_status').on(table.agentId, table.status)]
)

// Unified Inbox table - supports both agent and human recipients
export const inbox = pgTable(
  'inbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    recipientType: inboxRecipientTypeEnum('recipient_type').notNull(),
    recipientId: varchar('recipient_id', { length: 200 }).notNull(),
    senderType: inboxMessageSenderTypeEnum('sender_type').notNull(),
    senderId: varchar('sender_id', { length: 200 }),
    subject: varchar('subject', { length: 500 }),
    content: text('content').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    readAt: timestamp('read_at'),
    deliveredAt: timestamp('delivered_at'),
    deliveryMode: deliveryModeEnum('delivery_mode').notNull().default('steer'),
    idempotencyKey: varchar('idempotency_key', { length: 200 }).unique(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    index('idx_inbox_work_stream_id')
      .on(sql`(${table.metadata}->>'workStreamId')`, table.id)
      .where(sql`(${table.metadata}->>'workStreamId') IS NOT NULL`)
      .concurrently(),
    // Demand snapshot: agent mail still to be delivered, without passing over every delivered row.
    index('idx_inbox_agent_undelivered')
      .on(table.recipientId)
      .where(sql`${table.recipientType} = 'agent' AND ${table.readAt} IS NULL AND ${table.deliveredAt} IS NULL`)
      .concurrently(),
    index('idx_inbox_delivery_pending').on(table.recipientType, table.recipientId, table.readAt, table.deliveredAt),
    index('idx_inbox_recipient_pagination').on(table.recipientType, table.recipientId, table.createdAt, table.id),
    index('idx_inbox_system_pagination').on(table.recipientType, table.createdAt, table.id),
  ]
)

export const scheduleHealthEvents = pgTable(
  'schedule_health_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scheduleId: uuid('schedule_id')
      .notNull()
      .references(() => schedules.id, { onDelete: 'cascade' }),
    attemptId: uuid('attempt_id'),
    incidentId: uuid('incident_id').notNull(),
    kind: scheduleHealthEventKindEnum('kind').notNull(),
    occurredAt: timestamp('occurred_at').notNull(),
    failureClass: scheduleFailureClassEnum('failure_class'),
    errorCode: varchar('error_code', { length: 64 }),
    errorSummary: varchar('error_summary', { length: 500 }),
    consecutiveFailureCount: integer('consecutive_failure_count'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    index('idx_schedule_health_events_schedule_occurred').on(table.scheduleId, table.occurredAt),
    index('idx_schedule_health_events_schedule_attempt').on(table.scheduleId, table.attemptId),
  ]
)

export const scheduleHealthNotifications = pgTable(
  'schedule_health_notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scheduleId: uuid('schedule_id')
      .notNull()
      .references(() => schedules.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => scheduleHealthEvents.id, { onDelete: 'cascade' }),
    incidentId: uuid('incident_id').notNull(),
    kind: scheduleHealthNotificationKindEnum('kind').notNull(),
    squadId: uuid('squad_id').references(() => squads.id, { onDelete: 'set null' }),
    idempotencyKey: varchar('idempotency_key', { length: 200 }).notNull(),
    status: scheduleHealthNotificationStatusEnum('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at').notNull().defaultNow(),
    claimToken: uuid('claim_token'),
    claimedAt: timestamp('claimed_at'),
    inboxMessageId: uuid('inbox_message_id').references(() => inbox.id, { onDelete: 'set null' }),
    deliveredAt: timestamp('delivered_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    unique().on(table.incidentId, table.kind),
    unique().on(table.idempotencyKey),
    index('idx_schedule_health_notifications_due').on(table.status, table.nextAttemptAt),
  ]
)

export type FleetIncidentKind =
  | 'provider_unhealthy'
  | 'squad_dead_fleet'
  | 'sandbox_degraded'
  | 'sandbox_overloaded'
  /** A slot pool's line is not moving, or passes one waiter over (one episode per pool). */
  | 'slot_capacity_wait'

export const fleetIncidents = pgTable(
  'fleet_incidents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: varchar('kind', { length: 40 }).$type<FleetIncidentKind>().notNull(),
    scopeKey: varchar('scope_key', { length: 255 }).notNull(),
    squadId: uuid('squad_id').references(() => squads.id, { onDelete: 'cascade' }),
    provider: varchar('provider', { length: 100 }),
    accountId: varchar('account_id', { length: 100 }),
    healthKind: varchar('health_kind', { length: 40 }).$type<ProviderHealthKind>(),
    providerRetryAt: timestamp('provider_retry_at', { withTimezone: true }),
    providerLastSuccessAt: timestamp('provider_last_success_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    alertAfter: timestamp('alert_after', { withTimezone: true }).notNull(),
    lastObservedAt: timestamp('last_observed_at', { withTimezone: true }).notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    causeCode: varchar('cause_code', { length: 80 }).notNull(),
    causeSummary: text('cause_summary').notNull(),
    remediation: text('remediation'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_fleet_incidents_one_open_scope')
      .on(table.kind, table.scopeKey)
      .where(sql`${table.resolvedAt} IS NULL`),
    index('idx_fleet_incidents_alert_due').on(table.resolvedAt, table.alertAfter),
  ]
)

export const fleetIncidentNotifications = pgTable(
  'fleet_incident_notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => fleetIncidents.id, { onDelete: 'cascade' }),
    kind: varchar('kind', { length: 20 }).$type<'alert' | 'recovery'>().notNull(),
    audience: varchar('audience', { length: 20 }).$type<'manager' | 'human'>().notNull().default('human'),
    status: varchar('status', { length: 20 })
      .$type<'pending' | 'delivering' | 'delivered' | 'canceled' | 'skipped' | 'undeliverable'>()
      .notNull()
      .default('pending'),
    recipientId: varchar('recipient_id', { length: 200 }).default('system'),
    idempotencyKey: text('idempotency_key'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    claimToken: uuid('claim_token'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    inboxMessageId: uuid('inbox_message_id').references(() => inbox.id, { onDelete: 'set null' }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique().on(table.incidentId, table.kind, table.audience),
    unique().on(table.idempotencyKey),
    index('idx_fleet_incident_notifications_due').on(table.status, table.nextAttemptAt, table.claimedAt),
  ]
)

export const inboxAttachments = pgTable(
  'inbox_attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => inbox.id, { onDelete: 'cascade' }),
    filename: varchar('filename', { length: 500 }).notNull(),
    contentType: varchar('content_type', { length: 255 }).notNull(),
    byteSize: integer('byte_size').notNull(),
    sha256: varchar('sha256', { length: 64 }).notNull(),
    storagePath: text('storage_path').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [index('idx_inbox_attachments_message').on(table.messageId)]
)

// Per-reader read state for the shared system inbox. A single shared system message
// (recipientType='system', recipientId='system') has many readers, so its inbox.readAt is
// unused; each reader's read state lives here.
export const systemInboxReads = pgTable(
  'system_inbox_reads',
  {
    messageId: uuid('message_id')
      .notNull()
      .references(() => inbox.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    readAt: timestamp('read_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.userId] }),
    index('idx_system_inbox_reads_user_message').on(table.userId, table.messageId),
  ]
)

/** Account choice; absent row means this user has not synced a theme. */
export const userPreferences = pgTable('user_preferences', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  theme: jsonb('theme').$type<ThemePreference>().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// The farm UI's durable per-account state: one validated settings document
// (@ficus/shared farm-preferences.ts), so a new setting needs no migration.
// Kept apart from user_preferences so the web theme's row and migrations stay its own.
export const farmPreferences = pgTable('farm_preferences', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  settings: jsonb('settings').$type<FarmSettings>().notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// The farm's chat (packages/shared farm-chat.ts): one general room, public rooms
// managed with farm:manage-rooms, and DMs between two people (dm_user_a is the
// lower user id). Messages are pruned after 30 days (services/farm-chat/retention.ts).
export const farmChatRooms = pgTable(
  'farm_chat_rooms',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').$type<FarmChatRoomKind>().notNull(),
    /** Empty for a DM, which is named for the other person. */
    name: text('name').notNull().default(''),
    description: text('description'),
    dmUserA: uuid('dm_user_a').references(() => users.id, { onDelete: 'cascade' }),
    dmUserB: uuid('dm_user_b').references(() => users.id, { onDelete: 'cascade' }),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('farm_chat_rooms_kind_valid', sql`${table.kind} IN ('general', 'room', 'dm')`),
    check(
      'farm_chat_rooms_dm_shape',
      sql`(${table.kind} = 'dm') = (${table.dmUserA} IS NOT NULL AND ${table.dmUserB} IS NOT NULL AND ${table.dmUserA} < ${table.dmUserB})`
    ),
    uniqueIndex('farm_chat_rooms_one_general')
      .on(table.kind)
      .where(sql`${table.kind} = 'general'`),
    uniqueIndex('farm_chat_rooms_dm_pair')
      .on(table.dmUserA, table.dmUserB)
      .where(sql`${table.kind} = 'dm'`),
    uniqueIndex('farm_chat_rooms_room_name')
      .on(sql`lower(${table.name})`)
      .where(sql`${table.kind} = 'room'`),
  ]
)

export const farmChatMessages = pgTable(
  'farm_chat_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    roomId: uuid('room_id')
      .notNull()
      .references(() => farmChatRooms.id, { onDelete: 'cascade' }),
    senderUserId: uuid('sender_user_id').references(() => users.id, { onDelete: 'set null' }),
    body: text('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** When the sender last edited it. */
    editedAt: timestamp('edited_at', { withTimezone: true }),
  },
  (table) => [
    index('farm_chat_messages_room_created').on(table.roomId, table.createdAt),
    index('farm_chat_messages_created').on(table.createdAt),
  ]
)

/** One person's emoji reaction to a message (each person reacts with each emoji at most once). */
export const farmChatReactions = pgTable(
  'farm_chat_reactions',
  {
    messageId: uuid('message_id')
      .notNull()
      .references(() => farmChatMessages.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    emoji: text('emoji').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.messageId, table.userId, table.emoji] })]
)

/** How far each person has read each room, for unread counts. */
export const farmChatReads = pgTable(
  'farm_chat_reads',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roomId: uuid('room_id')
      .notNull()
      .references(() => farmChatRooms.id, { onDelete: 'cascade' }),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.roomId] })]
)

// Phase 1: every user's private library of saved theme presets (a v2 light/dark
// document each). 'instance' visibility is reserved for Phase 2 sharing; Phase 1
// never writes it and every route here is owner-only. `revision` is an
// optimistic-concurrency counter bumped on every update (see services/theme-presets.ts).
export const themePresetVisibilityEnum = pgEnum('theme_preset_visibility', ['private', 'instance'])
export const themePresets = pgTable(
  'theme_presets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    document: jsonb('document').$type<CustomThemeDocument>().notNull(),
    visibility: themePresetVisibilityEnum('visibility').notNull().default('private'),
    revision: integer('revision').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_theme_presets_owner').on(table.ownerUserId)]
)

// Per-user notification preferences. Notification delivery (push) is per-user; this lets each user
// control their own push without affecting the shared/system notification rules.
export const userNotificationPreferences = pgTable('user_notification_preferences', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  pushEnabled: boolean('push_enabled').notNull().default(true),
  showPreviews: boolean('show_previews').notNull().default(true),
  // Event types the user has muted (no push), e.g. ['inbox.messageReceived'].
  mutedEvents: jsonb('muted_events').notNull().default([]),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// Work-stream subscriptions ("watchers"). A row records a user's ATTENTION for one stream:
// `decisions` (questions, review and manual waits) and `progress` (feed presence, completion)
// each at mute/show/notify. A stream row overrides the squad row; with no row at either level the
// user gets DEFAULT_ATTENTION (show/show) — visible, never interrupting. The requesting user is
// auto-subscribed on creation at WATCH_ATTENTION.
export const workStreamSubscriptions = pgTable(
  'work_stream_subscriptions',
  {
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Literal, not the imported WATCH_ATTENTION constant: drizzle-kit reads this file to emit SQL,
    // so the default must be inspectable here. It is WATCH_ATTENTION by definition.
    attention: jsonb('attention').$type<Attention>().notNull().default({ decisions: 'notify', progress: 'notify' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workStreamId, table.userId] })]
)

// One-shot agent observation is independent of human attention and workflow membership.
export const workStreamObservers = pgTable(
  'work_stream_observers',
  {
    id: uuid('id').notNull().defaultRandom(),
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workStreamId, table.agentId] })]
)

// Async agent questions. Managers/consultants/system-managers ask structured questions without
// halting (status stays open; the agent keeps working). Chat/history visibility follows canonical
// agents:read on the agent; Action Center/push attention routes to durable direct recipients plus
// compatible owners and authorized watchers. Answering delivers the answer to the agent as an inbox
// message (which wakes it). squadId/ownerUserId are denormalized per-user scoping snapshots, not
// read ACLs. The audience_* columns keep their physical names for compatibility; they record
// legacy-compatible attention-routing resolution state. audience_alerted_at recorded the (removed)
// unroutable-audience system-inbox notice stamp; it is retained physically to avoid migration churn
// but is no longer written or read.
export const agentQuestions = pgTable(
  'agent_questions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    squadId: uuid('squad_id').references(() => squads.id, { onDelete: 'cascade' }),
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    executionId: uuid('execution_id').references(() => executions.id, { onDelete: 'set null' }),
    // The workflow attempt the question was asked from, recorded at creation. The asking execution's
    // flow context can later be rebound to another attempt, so an answer's target is read from here.
    // Both are null for questions asked outside a flow and for rows created before this was recorded.
    flowWorkStreamId: uuid('flow_work_stream_id').references(() => workStreams.id, { onDelete: 'set null' }),
    flowAttemptId: integer('flow_attempt_id'),
    questionData: jsonb('question_data').notNull(),
    status: varchar('status', { length: 20 }).notNull().default('open'),
    answer: text('answer'),
    answeredByUserId: uuid('answered_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    // Set only when the asking agent closed its own question by relaying a human's answer given in
    // another channel (PR comment, chat, inbox). answer_source records where that answer lives.
    // A relayed answer has no answered_by_user_id and is never delivered back to the agent.
    answerRelayedByAgentId: uuid('answer_relayed_by_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    answerSource: text('answer_source'),
    // Where a direct answer came from when it was not given in Ficus, e.g. a Linear elicitation reply:
    // `{ integration: 'linear', connectionId, linearUserId, sessionId, activityId }`. The answer is still
    // recorded as `answered_by_user_id`'s, the linked Ficus user who passed the same answer check.
    answerProvenance: jsonb('answer_provenance').$type<Record<string, string>>(),
    audienceResolution: varchar('audience_resolution', { length: 32 }).$type<
      'pending' | 'resolved' | 'unroutable' | 'legacy-unresolved'
    >(),
    audienceResolvedAt: timestamp('audience_resolved_at', { withTimezone: true }),
    audienceAlertedAt: timestamp('audience_alerted_at', { withTimezone: true }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    answeredAt: timestamp('answered_at'),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    dismissalReason: varchar('dismissal_reason', { length: 256 }),
    dismissedByUserId: uuid('dismissed_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    dismissedByAgentId: uuid('dismissed_by_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    answerDeliveryStatus: varchar('answer_delivery_status', { length: 16 }).$type<
      'pending' | 'delivering' | 'delivered' | 'failed'
    >(),
    answerDeliveryGeneration: integer('answer_delivery_generation').notNull().default(1),
    answerDeliveryAttemptCount: integer('answer_delivery_attempt_count').notNull().default(0),
    answerDeliveryNextAttemptAt: timestamp('answer_delivery_next_attempt_at', { withTimezone: true }),
    answerDeliveryClaimToken: uuid('answer_delivery_claim_token'),
    answerDeliveryClaimedAt: timestamp('answer_delivery_claimed_at', { withTimezone: true }),
    answerDeliveryLastError: text('answer_delivery_last_error'),
    answerDeliveryInboxMessageId: uuid('answer_delivery_inbox_message_id').references(() => inbox.id, {
      onDelete: 'set null',
    }),
    answerDeliveryMessageId: uuid('answer_delivery_message_id').references(() => messages.id, {
      onDelete: 'set null',
    }),
    answerDeliveryExecutionId: uuid('answer_delivery_execution_id').references(() => executions.id, {
      onDelete: 'set null',
    }),
    answerDeliveredAt: timestamp('answer_delivered_at', { withTimezone: true }),
    // Set when the answer was passed on because the asking attempt had already finished or been
    // replaced: who received it and why (AgentQuestionAnswerForward).
    answerDeliveryForward: jsonb('answer_delivery_forward').$type<AgentQuestionAnswerForward>(),
    // The ask_human tool call that created the question (a digest of agent, execution and tool call
    // ID). The same call executed again finds this row instead of asking twice. Null for questions
    // created outside a tool call and for rows created before this was recorded.
    idempotencyKey: varchar('idempotency_key', { length: 200 }),
    // Set when the question is created and cleared once `agent-question.created` has been emitted for
    // it. A question still carrying it after its asking call stopped (a crash between finalizing the
    // audience and announcing) is announced by the question attention maintenance sweep. Null for
    // questions created outside `createAgentQuestion` and for rows created before this was recorded.
    announcePendingSince: timestamp('announce_pending_since', { withTimezone: true }),
  },
  (table) => [
    index('idx_agent_questions_agent_status').on(table.agentId, table.status),
    index('idx_agent_questions_announce_pending')
      .on(table.announcePendingSince)
      .where(sql`${table.announcePendingSince} IS NOT NULL AND ${table.status} = 'open'`)
      .concurrently(),
    uniqueIndex('uq_agent_questions_idempotency_key').on(table.idempotencyKey).concurrently(),
    index('idx_agent_questions_answer_delivery_due')
      .on(table.answerDeliveryNextAttemptAt)
      .where(sql`${table.answerDeliveryStatus} IN ('pending', 'delivering')`),
    // Squad People (services/squad-people/actions.ts): a person's answered or dismissed questions in
    // one squad and window. answered_at is naive UTC and dismissed_at is timestamptz, so the key is
    // their UTC wall time; the query repeats this expression exactly.
    index('idx_agent_questions_squad_decided')
      .on(table.squadId, sql`COALESCE(${table.answeredAt}, ${table.dismissedAt} AT TIME ZONE 'UTC')`)
      .where(sql`${table.answeredByUserId} IS NOT NULL OR ${table.dismissedByUserId} IS NOT NULL`)
      .concurrently(),
  ]
)

export const agentQuestionRecipients = pgTable(
  'agent_question_recipients',
  {
    questionId: uuid('question_id')
      .notNull()
      .references(() => agentQuestions.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    reason: varchar('reason', { length: 32 })
      .$type<'execution-participant' | 'workstream-requester' | 'legacy-repair'>()
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.questionId, table.userId] }),
    index('idx_agent_question_recipients_user_question').on(table.userId, table.questionId),
  ]
)

// Acknowledges one failed delivery generation for one user; does not modify the answer or waits.
export const agentQuestionDeliveryAcknowledgements = pgTable(
  'agent_question_delivery_acknowledgements',
  {
    questionId: uuid('question_id')
      .notNull()
      .references(() => agentQuestions.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    generation: integer('generation').notNull(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.questionId, table.userId] })]
)

export const agentQuestionWorkStreamOrigins = pgTable(
  'agent_question_work_stream_origins',
  {
    questionId: uuid('question_id')
      .notNull()
      .references(() => agentQuestions.id, { onDelete: 'cascade' }),
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.questionId, table.workStreamId] }),
    index('idx_agent_question_origins_stream_question').on(table.workStreamId, table.questionId),
  ]
)

// Squad-level subscriptions ("watch the whole squad"). A row records a user's ATTENTION for every
// stream in the squad (current and future) and for the squad's own items (manager questions,
// halted agents): `decisions` and `progress`, each at mute/show/notify. A per-stream row overrides
// this one; with no row anywhere the user gets DEFAULT_ATTENTION (show/show). `actions:read` and
// `workstreams:read` still gate everything — attention only narrows what permission already allows.
export const squadSubscriptions = pgTable(
  'squad_subscriptions',
  {
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Literal, not the imported WATCH_ATTENTION constant: drizzle-kit reads this file to emit SQL,
    // so the default must be inspectable here. It is WATCH_ATTENTION by definition.
    attention: jsonb('attention').$type<Attention>().notNull().default({ decisions: 'notify', progress: 'notify' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.squadId, table.userId] })]
)

// Memory System Tables
// --------------------
// Squad-shared, Obsidian-compatible memory system for retrieval and indexing

// Squad Source Configs - per-squad ingestion policies for memory source adapters
export const squadSourceConfigs = pgTable(
  'squad_source_configs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    sourceType: text('source_type').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    policy: jsonb('policy').notNull().default({}),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [unique().on(table.squadId, table.sourceType)]
)

// Memory Documents - logical documents from memory files or agent threads
export const memoryDocuments = pgTable(
  'memory_documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    sourceType: text('source_type').notNull(), // 'memory_file' | 'agent_thread'
    sourceId: text('source_id').notNull(), // file path OR thread id
    title: text('title'),
    path: text('path'),
    frontmatter: jsonb('frontmatter').notNull().default({}),
    sensitivity: text('sensitivity').notNull().default('internal'),
    contentHash: text('content_hash').notNull(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    unique().on(table.squadId, table.sourceType, table.sourceId),
    // Index for source_type filtering (squad-scoped)
    index('idx_memory_documents_source_type').on(table.squadId, table.sourceType),
    // Index for path filtering with LIKE prefix queries
    index('idx_memory_documents_path').on(table.squadId, table.path),
    index('idx_memory_documents_sensitivity').on(table.squadId, table.sensitivity),
  ]
)

// Memory Chunks - chunked searchable content with embeddings
export const memoryChunks = pgTable(
  'memory_chunks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    documentId: uuid('document_id')
      .notNull()
      .references(() => memoryDocuments.id, { onDelete: 'cascade' }),
    chunkIndex: integer('chunk_index').notNull(),
    startLine: integer('start_line'),
    endLine: integer('end_line'),
    content: text('content').notNull(),
    contentHash: text('content_hash').notNull(),
    embedding: vector('embedding', { dimensions: 1536 }),
    metadata: jsonb('metadata').notNull().default({}),
    sensitivity: text('sensitivity').notNull().default('internal'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    unique().on(table.documentId, table.chunkIndex),
    // IVFFlat index for vector similarity search
    index('idx_memory_chunks_embedding').using('ivfflat', table.embedding.op('vector_cosine_ops')),
    index('idx_memory_chunks_sensitivity').on(table.squadId, table.sensitivity),
    // Full-text keyword search. Must stay identical to chunkSearchVector() in
    // services/memory/fts.ts, or the planner will not use it.
    index('idx_memory_chunks_fts').using(
      'gin',
      sql`(setweight(to_tsvector('english'::regconfig, coalesce(${table.metadata} ->> 'heading', '')), 'A') || setweight(to_tsvector('english'::regconfig, ${table.content}), 'C'))`
    ),
  ]
)

// Memory Links - backlink graph from wikilinks
export const memoryLinks = pgTable('memory_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  squadId: uuid('squad_id')
    .notNull()
    .references(() => squads.id, { onDelete: 'cascade' }),
  sourceDocumentId: uuid('source_document_id')
    .notNull()
    .references(() => memoryDocuments.id, { onDelete: 'cascade' }),
  targetRaw: text('target_raw').notNull(), // raw wikilink text e.g. "[[Page#Heading]]"
  targetDocumentId: uuid('target_document_id').references(() => memoryDocuments.id, { onDelete: 'set null' }),
  targetHeading: text('target_heading'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

export const secrets = pgTable('secrets', {
  id: uuid('id').primaryKey().defaultRandom(),
  key: varchar('key', { length: 255 }).notNull().unique(),
  encryptedValue: text('encrypted_value').notNull(),
  iv: text('iv').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  updatedBy: varchar('updated_by', { length: 100 }),
})

// Instance Identity - singleton row holding this instance's Ed25519 keypair
export const instanceIdentity = pgTable('instance_identity', {
  id: varchar('id', { length: 20 }).primaryKey(), // always 'singleton'
  instanceId: varchar('instance_id', { length: 64 }).notNull().unique(),
  publicKeyPem: text('public_key_pem').notNull(),
  privateKeyPem: text('private_key_pem').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

// Federation Peers - known remote Ficus instances this instance can route to
export const peers = pgTable('peers', {
  id: uuid('id').primaryKey().defaultRandom(),
  localAlias: varchar('local_alias', { length: 200 }).notNull().unique(),
  instanceId: varchar('instance_id', { length: 64 }).notNull().unique(),
  baseUrl: text('base_url').notNull(),
  publicKeyPem: text('public_key_pem').notNull(),
  status: varchar('status', { length: 20 }).notNull().default('active'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

// Federation Outbox - outbound message queue drained by the delivery worker
export const amtpOutboxStatusEnum = pgEnum('amtp_outbox_status', ['pending', 'delivering', 'delivered', 'failed'])

export const outbox = pgTable(
  'outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    peerInstanceId: varchar('peer_instance_id', { length: 64 }).notNull(),
    toAddress: text('to_address').notNull(),
    envelopeJson: jsonb('envelope_json').$type<AmtpEnvelope>().notNull(),
    idempotencyKey: varchar('idempotency_key', { length: 200 }).notNull().unique(),
    status: amtpOutboxStatusEnum('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at').notNull().defaultNow(),
    lastError: text('last_error'),
    claimToken: varchar('claim_token', { length: 64 }),
    claimedAt: timestamp('claimed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [index('outbox_status_next_attempt_idx').on(table.status, table.nextAttemptAt)]
)

// Federation Received - replay/dedup ledger for inbound federation envelopes, keyed per sending peer
export const amtpReceived = pgTable(
  'amtp_received',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    peerInstanceId: varchar('peer_instance_id', { length: 64 }).notNull(),
    envelopeId: varchar('envelope_id', { length: 200 }).notNull(),
    receivedAt: timestamp('received_at').notNull().defaultNow(),
  },
  (table) => [unique().on(table.peerInstanceId, table.envelopeId)]
)

// Federation allow-rules - the ONLY policy gate for remote (cross-instance) senders.
// Default-deny: a remote message is accepted only if a matching rule exists.
export const amtpAllowRules = pgTable(
  'amtp_allow_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    targetAgentId: uuid('target_agent_id')
      .notNull()
      .references((): AnyPgColumn => agents.id, { onDelete: 'cascade' }),
    peerInstanceId: varchar('peer_instance_id', { length: 64 }).notNull(),
    // Slice 3: 'any' | 'handle'  ('squad' | 'agentKey' deferred)
    principalKind: varchar('principal_kind', { length: 20 }).notNull(),
    principalValue: varchar('principal_value', { length: 200 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [index('idx_amtp_allow_rules_target_peer').on(table.targetAgentId, table.peerInstanceId)]
)

// Federation Known Keys - TOFU pin of each remote agent's published identity key.
// First contact with handle@peer pins the fetched public key; later mail must match.
export const amtpKnownKeys = pgTable(
  'amtp_known_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    peerInstanceId: varchar('peer_instance_id', { length: 64 }).notNull(),
    handle: varchar('handle', { length: 200 }).notNull(),
    publicKey: text('public_key').notNull(),
    firstSeenAt: timestamp('first_seen_at').notNull().defaultNow(),
  },
  (table) => [unique().on(table.peerInstanceId, table.handle)]
)

// Settings - non-secret application settings (plain key-value, no encryption)
export const settings = pgTable('settings', {
  key: varchar('key', { length: 255 }).primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
  updatedBy: varchar('updated_by', { length: 100 }),
})

// Audit trail for settings written through SettingsStore.writeManaged (e.g. PUBLIC_APP_URL).
export const settingAuditLog = pgTable(
  'setting_audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    key: varchar('key', { length: 255 }).notNull(),
    previousValue: text('previous_value'),
    newValue: text('new_value'),
    actor: varchar('actor', { length: 100 }).notNull(),
    source: varchar('source', { length: 32 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_setting_audit_log_key_created').on(t.key, t.createdAt)]
)

// Durable cross-process Kubernetes provisioning circuit and fenced operation leases.
export const k8sProvisionControls = pgTable('k8s_provision_controls', {
  scope: varchar('scope', { length: 64 }).primaryKey(),
  state: varchar('state', { length: 16 }).notNull().default('closed'),
  failures: jsonb('failures').notNull().default([]),
  reasonCode: varchar('reason_code', { length: 64 }),
  retryAt: timestamp('retry_at', { withTimezone: true }),
  probeAttemptId: uuid('probe_attempt_id'),
  version: integer('version').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const k8sProvisionAttempts = pgTable(
  'k8s_provision_attempts',
  {
    scope: varchar('scope', { length: 64 }).notNull(),
    sandboxKey: varchar('sandbox_key', { length: 255 }).notNull(),
    operationKind: varchar('operation_kind', { length: 16 }).notNull(),
    desiredSpecHash: varchar('desired_spec_hash', { length: 64 }).notNull(),
    attemptId: uuid('attempt_id').notNull(),
    ownerId: varchar('owner_id', { length: 255 }).notNull(),
    status: varchar('status', { length: 16 }).notNull(),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }).notNull(),
    podName: varchar('pod_name', { length: 253 }),
    resultSpecHash: varchar('result_spec_hash', { length: 64 }),
    failureCode: varchar('failure_code', { length: 64 }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.sandboxKey] }),
    index('idx_k8s_provision_attempts_live').on(table.scope, table.status, table.leaseExpiresAt),
  ]
)

export const sandboxProvisionRecoveries = pgTable(
  'sandbox_provision_recoveries',
  {
    executionId: uuid('execution_id')
      .primaryKey()
      .references(() => executions.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    workStreamId: uuid('work_stream_id').references(() => workStreams.id, { onDelete: 'set null' }),
    scope: varchar('scope', { length: 64 }).notNull(),
    sandboxKey: varchar('sandbox_key', { length: 200 }).notNull(),
    circuitVersion: integer('circuit_version'),
    refusalId: uuid('refusal_id').notNull(),
    generation: integer('generation').notNull().default(1),
    status: varchar('status', { length: 20 })
      .$type<'waiting' | 'leased' | 'resumed' | 'cancelled' | 'exhausted'>()
      .notNull()
      .default('waiting'),
    errorCode: varchar('error_code', { length: 64 }).$type<SandboxProvisionErrorCode>().notNull(),
    reasonCode: varchar('reason_code', { length: 64 }).$type<ProvisionFailureCode>(),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    deadlineAt: timestamp('deadline_at', { withTimezone: true }).notNull(),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    leaseOwner: varchar('lease_owner', { length: 200 }),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    claimKind: varchar('claim_kind', { length: 20 }).$type<'ordinary' | 'half_open_probe'>(),
    lastErrorCode: varchar('last_error_code', { length: 80 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_sandbox_provision_recoveries_due').on(table.status, table.nextAttemptAt),
    index('idx_sandbox_provision_recoveries_scope_due').on(table.scope, table.status, table.nextAttemptAt),
  ]
)

// Channel Instances - external platform connections (Discord, Slack, Telegram, etc.)
// Each external conversation is handled by a consultant in its routed squad.
export const channelInstances = pgTable('channel_instances', {
  id: varchar('id', { length: 100 }).primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  provider: varchar('provider', { length: 50 }).notNull(), // 'discord' | 'slack' | 'telegram'

  // Provider-specific configuration (guildId for Discord, teamId for Slack, botId for Telegram, etc.)
  providerConfig: jsonb('provider_config').notNull().default({}),

  // Only these exact provider channel IDs bypass linked-user authorization.
  trustedChannelIds: jsonb('trusted_channel_ids').$type<string[]>().notNull().default([]),
  allowedChannelIds: jsonb('allowed_channel_ids').$type<string[]>().notNull().default([]),
  deniedChannelIds: jsonb('denied_channel_ids').$type<string[]>().notNull().default([]),
  allowPrivateChats: boolean('allow_private_chats').notNull().default(true),

  // Multi-squad config
  channelSquadMap: jsonb('channel_squad_map').default({}), // channel_id → squad_id
  defaultSquadId: uuid('default_squad_id').references(() => squads.id, { onDelete: 'set null' }),

  yamlTemplate: jsonb('yaml_template'),
  yamlFieldOverrides: jsonb('yaml_field_overrides').notNull().default([]),
  disabled: boolean('disabled').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
})

export const notificationConfig = pgTable('notification_config', {
  id: varchar('id', { length: 50 }).primaryKey(),
  rules: jsonb('rules').notNull().default([]),
  channels: jsonb('channels').notNull().default({}),
  yamlTemplate: jsonb('yaml_template'),
  yamlFieldOverrides: jsonb('yaml_field_overrides').notNull().default([]),
  disabled: boolean('disabled').notNull().default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// ── RBAC Tables ──────────────────────────────────────────────────────────────

export const subjectTypeEnum = pgEnum('subject_type', ['user', 'channel'])
export const roleAssignmentScopeEnum = pgEnum('role_assignment_scope', ['system', 'squad_default', 'squad'])

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  displayName: text('display_name'),
  lastFeedVisitAt: timestamp('last_feed_visit_at', { withTimezone: true }),
  // Frozen migration boundary only. New Feed exposure never advances this value.
  feedUpdatesAfter: timestamp('feed_updates_after', { withTimezone: true }),
  disabledAt: timestamp('disabled_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// Feed exposure is independent of visit timestamps and domain-specific unread state.
export const feedCompletionViews = pgTable(
  'feed_completion_views',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workStreamId: uuid('work_stream_id')
      .notNull()
      .references(() => workStreams.id, { onDelete: 'cascade' }),
    completedAt: timestamp('completed_at', { withTimezone: true }).notNull(),
    seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.workStreamId, table.completedAt] })]
)

// An external sender is linked within a configured provider instance, never by display name.
export const channelIdentityLinks = pgTable(
  'channel_identity_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    instanceId: varchar('instance_id', { length: 100 })
      .notNull()
      .references(() => channelInstances.id, { onDelete: 'cascade' }),
    identityScope: text('identity_scope').notNull(),
    externalUserId: text('external_user_id').notNull(),
    externalUserName: text('external_user_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('channel_identity_sender_unique').on(table.instanceId, table.externalUserId)]
)

// Private bot chats retain independent consultant histories for each linked user and squad.
export const channelDirectChats = pgTable(
  'channel_direct_chats',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    linkId: uuid('link_id')
      .notNull()
      .references(() => channelIdentityLinks.id, { onDelete: 'cascade' }),
    channelId: text('channel_id').notNull(),
    threadId: text('thread_id').notNull().default(''),
    squadId: uuid('squad_id').references(() => squads.id, { onDelete: 'set null' }),
  },
  (table) => [unique('channel_direct_chat_identity_unique').on(table.linkId, table.channelId, table.threadId)]
)

export const channelDirectAgents = pgTable(
  'channel_direct_agents',
  {
    chatId: uuid('chat_id')
      .notNull()
      .references(() => channelDirectChats.id, { onDelete: 'cascade' }),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
  },
  (table) => [unique('channel_direct_agent_scope_unique').on(table.chatId, table.squadId)]
)

// The user starts in Ficus, proves control in the provider, then confirms the sender in Ficus.
export const channelLinkChallenges = pgTable('channel_link_challenges', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  instanceId: varchar('instance_id', { length: 100 }).references(() => channelInstances.id, { onDelete: 'cascade' }),
  identityScope: text('identity_scope'),
  externalUserId: text('external_user_id'),
  externalUserName: text('external_user_name'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const userCredentials = pgTable('user_credentials', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  credentialId: text('credential_id').notNull().unique(),
  publicKey: text('public_key').notNull(),
  counter: integer('counter').notNull().default(0),
  transports: jsonb('transports'),
  displayName: text('display_name'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  userAgent: text('user_agent'),
  ipAddress: text('ip_address'),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  // A browser session a paired device handed to its embedded web view (see
  // web_handoffs): it lives only while that device stays paired.
  deviceTokenId: uuid('device_token_id').references(() => deviceTokens.id, { onDelete: 'cascade' }),
  // The allowlisted origin the session was minted at (rpOriginForRequest at the time),
  // so a step-up passkey assertion can still be verified from that tab after an
  // administrator moves the public address and the origin leaves the allowlist. Null
  // for sessions minted before the column existed or without a browser origin.
  signInOrigin: text('sign_in_origin'),
})

/**
 * Which kind of subject a role may be granted to. Roles carry no subject marker
 * otherwise — `role_assignments.subject_type` is always 'user' in practice, and
 * agents never get assignments at all (their permissions are derived from their
 * agent type in services/rbac/permissions.ts). Without this every human role
 * picker offers `default-worker` / `default-manager` / `default-manager`,
 * which are meaningless on a person.
 *
 * Deliberately a plain text column, not a pg enum: enums are painful to extend
 * on a live database and this is presentation/validation metadata, not a
 * referential constraint.
 */
export type RoleAppliesTo = 'user' | 'agent' | 'both'

export const roles = pgTable('roles', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  slug: text('slug').notNull().unique(),
  permissions: jsonb('permissions').notNull().$type<string[]>(),
  // Custom (API-created) roles default to 'user': every assignment path in core
  // writes subject_type 'user', so a hand-made role is only ever reachable by a
  // person. Agent roles are declared in config/roles/defaults.yaml, never at runtime.
  appliesTo: text('applies_to').notNull().default('user').$type<RoleAppliesTo>(),
  isSystem: boolean('is_system').notNull().default(false),
  readOnly: boolean('read_only').notNull().default(false),
  updatedBy: text('updated_by').notNull().default('yaml'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

export const roleAssignments = pgTable(
  'role_assignments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    subjectType: subjectTypeEnum('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    scope: roleAssignmentScopeEnum('scope').notNull(),
    squadId: uuid('squad_id').references(() => squads.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_role_assignment_no_squad')
      .on(table.subjectType, table.subjectId, table.roleId, table.scope)
      .where(sql`${table.squadId} IS NULL`),
    uniqueIndex('uq_role_assignment_with_squad')
      .on(table.subjectType, table.subjectId, table.roleId, table.scope, table.squadId)
      .where(sql`${table.squadId} IS NOT NULL`),
    index('idx_role_assignments_subject').on(table.subjectType, table.subjectId),
  ]
)

export const agentTokens = pgTable('agent_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  agentId: uuid('agent_id')
    .notNull()
    .references(() => agents.id, { onDelete: 'cascade' }),
  // Nullable: squad-less agents (system-managers) get a token scoped via userId, not a squad.
  squadId: uuid('squad_id').references(() => squads.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  revokedAt: timestamp('revoked_at'),
  /** The token stops authenticating at this time. Null: no expiry (ordinary agent tokens). */
  expiresAt: timestamp('expires_at'),
  /**
   * Set for a token minted for one background monitor's command: it is read-only
   * (see services/auth/monitor-tokens.ts), expires with the monitor and is
   * revoked when the monitor ends.
   */
  monitorId: uuid('monitor_id').references(() => monitors.id, { onDelete: 'cascade' }),
})

export const agentExtraScopes = pgTable(
  'agent_extra_scopes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    permission: text('permission').notNull(),
    grantedBy: uuid('granted_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_agent_scope').on(table.agentId, table.permission),
    index('idx_agent_scopes_agent').on(table.agentId),
  ]
)

// System API tokens: user-less bearer tokens with explicit permission scopes, for automation
// (e.g. webhook scripts). Long-lived + revocable. `kind` distinguishes auto-provisioned webhook
// tokens (hidden from the management UI by default) from manually-created ones.
export const systemTokens = pgTable('system_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 200 }).notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  scopes: jsonb('scopes').notNull().$type<string[]>().default([]),
  kind: varchar('kind', { length: 20 }).notNull().default('manual'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at'),
  revokedAt: timestamp('revoked_at'),
})

// Long-lived per-device bearer tokens for paired clients (resolve to the owning user's identity).
export const deviceTokens = pgTable('device_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  name: varchar('name', { length: 200 }).notNull(), // e.g. "iPhone 15"
  platform: varchar('platform', { length: 20 }).notNull(), // 'ios' | 'android' | 'cli' | 'desktop' | 'paper' | 'pi-roam'
  createdAt: timestamp('created_at').notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at'),
  revokedAt: timestamp('revoked_at'),
})

// Short-lived browser-approved grants used to bootstrap an unauthenticated CLI or Ficus Desktop instance.
export const deviceAuthorizations = pgTable(
  'device_authorizations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deviceCodeHash: text('device_code_hash').notNull().unique(),
    verificationCodeHash: text('verification_code_hash').notNull().unique(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 200 }).notNull(),
    platform: varchar('platform', { length: 20 }).notNull().default('cli'),
    expiresAt: timestamp('expires_at').notNull(),
    approvedAt: timestamp('approved_at'),
    consumedAt: timestamp('consumed_at'),
    lastPolledAt: timestamp('last_polled_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [index('idx_device_authorizations_expires').on(table.expiresAt)]
)

// Short-lived, single-use QR pairing codes minted by an authenticated web session.
export const pairingCodes = pgTable('pairing_codes', {
  id: uuid('id').primaryKey().defaultRandom(),
  codeHash: text('code_hash').notNull().unique(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at').notNull(),
  claimedAt: timestamp('claimed_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

// APNs/FCM device registrations linked to a paired device token (for direct push delivery).
export const apnsDevices = pgTable('apns_devices', {
  id: uuid('id').primaryKey().defaultRandom(),
  // Optional link to the paired device (cascades on row deletion, not soft revoke); fan-out is by userId.
  deviceTokenId: uuid('device_token_id').references(() => deviceTokens.id, { onDelete: 'cascade' }),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  apnsToken: text('apns_token').notNull().unique(),
  // Subscriber-approved destination capability for the optional cloud relay.
  relayBindingToken: text('relay_binding_token'),
  platform: varchar('platform', { length: 20 }).notNull(), // 'ios' | 'android'
  environment: varchar('environment', { length: 20 }).notNull().default('production'), // 'production' | 'sandbox'
  createdAt: timestamp('created_at').notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at'),
})

/**
 * APNs tokens for Live Activities — deliberately separate from `apns_devices`.
 *
 * A Live Activity's token is NOT the device token: iOS mints a distinct token per activity
 * (`kind='update'`, carrying `activityId`), plus an optional per-app push-to-start token
 * (`kind='start'`, no activityId). They also require a different APNs topic
 * (`<bundleId>.push-type.liveactivity`) and push type, so mixing them into apns_devices would
 * make every fan-out query have to re-separate them.
 *
 * Update tokens are short-lived by design — iOS ends an activity after ~8h (or on dismissal or
 * reboot) and the token dies with it — so rows here are expected to churn and APNs 410 responses
 * are routine cleanup, not an error condition.
 */
export const liveActivityTokens = pgTable('live_activity_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  apnsToken: text('apns_token').notNull().unique(),
  // 'start' = push-to-start token (one per app install); 'update' = one activity's token.
  kind: varchar('kind', { length: 20 }).notNull(),
  // Null for 'start' tokens, which are not bound to a specific activity.
  activityId: text('activity_id'),
  environment: varchar('environment', { length: 20 }).notNull().default('production'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at'),
})

/** Durable relay capabilities and outbox, encrypted together; never raw APNs tokens. */
export const liveActivityRelayInstallations = pgTable(
  'live_activity_relay_installations',
  {
    activationId: uuid('activation_id').primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    generation: integer('generation').notNull(),
    stateEnc: text('state_enc').notNull(),
    leaseId: uuid('lease_id'),
    leaseUntil: timestamp('lease_until'),
    nextAttemptAt: timestamp('next_attempt_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [index('live_activity_relay_due_idx').on(t.nextAttemptAt)]
)

export const webauthnChallenges = pgTable('webauthn_challenges', {
  id: uuid('id').primaryKey().defaultRandom(),
  challengeKey: text('challenge_key').notNull().unique(),
  challenge: text('challenge').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

/**
 * What an issued email challenge is FOR. 'register' rows are redeemable by the
 * 6-digit code through the normal registration form; 'recovery' rows are
 * token-only (see services/auth/email.ts `verifyEmailCode`) so a recovery code
 * can never be walked through the plain registration path, which would add a
 * passkey without revoking the lost one.
 */
export type EmailVerificationPurpose = 'register' | 'recovery'

export const emailVerifications = pgTable('email_verifications', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull(),
  code: text('code').notNull(),
  // sha256 of the deep-link token, when one was issued alongside the code. The
  // token and the code are two presentations of the SAME row, so the existing
  // atomic `used_at` consume makes both single-use with no new race surface.
  tokenHash: text('token_hash').unique(),
  purpose: text('purpose').notNull().default('register').$type<EmailVerificationPurpose>(),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
  attempts: integer('attempts').notNull().default(0),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

export const authSettings = pgTable('auth_settings', {
  id: varchar('id', { length: 50 }).primaryKey().default('default'),
  allowedDomains: jsonb('allowed_domains').notNull().$type<string[]>().default([]),
  requireInvite: boolean('require_invite').notNull().default(true),
  defaultSignupRoleId: uuid('default_signup_role_id').references(() => roles.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// Single-use, short-lived tickets minted from a user session so the long-lived
// session bearer never travels in a WebSocket URL query string.
// Single-use, short-lived codes a paired device (Ficus Mobile) trades for a
// browser session in its embedded farm web view, so the device token itself
// never leaves the app (services/auth/web-handoff.ts).
export const webHandoffs = pgTable('web_handoffs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tokenHash: text('token_hash').notNull().unique(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  deviceTokenId: uuid('device_token_id')
    .notNull()
    .references(() => deviceTokens.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

// Single-use, 15-minute codes a signed-in person mints (after a fresh passkey
// assertion) to register an ADDITIONAL passkey at another allowed address of this
// server — the non-destructive counterpart of passkey recovery
// (services/auth/passkey-enrollment.ts). The row doubles as the audit record.
export const passkeyEnrollmentCodes = pgTable(
  'passkey_enrollment_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull().unique(),
    // Origin the step-up assertion verified against when the code was issued (audit only).
    issuedOrigin: text('issued_origin'),
    expiresAt: timestamp('expires_at').notNull(),
    usedAt: timestamp('used_at'),
    // Set when a newer code for the same user is issued: only the newest is live.
    revokedAt: timestamp('revoked_at'),
    redeemedOrigin: text('redeemed_origin'),
    // user_credentials.credential_id of the passkey it registered (not an FK: the audit outlives the credential).
    redeemedCredentialId: text('redeemed_credential_id'),
    // Failed registration ceremonies against this code (audit only).
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [index('idx_passkey_enrollment_codes_user').on(t.userId)]
)

export const wsTickets = pgTable('ws_tickets', {
  id: uuid('id').primaryKey().defaultRandom(),
  tokenHash: text('token_hash').notNull().unique(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  deviceTokenId: uuid('device_token_id').references(() => deviceTokens.id, { onDelete: 'cascade' }),
  // The browser session that asked for the ticket: signing out also ends its unused tickets.
  sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

// Machines: provider VMs / BYO SSH boxes that host VM-based sandboxes. Each
// machine is reached over SSH; the concrete boxes (per-sandbox unix users) live
// in `machine_boxes`.
export interface MachineCapabilities {
  /** Safe Bun upgrade deferral keeps the machine usable, but not converged. */
  bunConvergence?: 'current' | 'deferred'
  /** Verified by the successful release bootstrap, never inferred from box health. */
  bunVersion?: string
  /** Scripts applied even when only the Bun replacement was safely deferred. */
  appliedBootstrapVersion?: string
  arch?: string
  cpus?: number
  memMb?: number
  diskGb?: number
  docker?: 'rootless' | 'rootful' | 'none'
  kernel?: string
  // Whether the host's sshd permits TCP forwarding (probed at bootstrap via a
  // decision ladder: `sshd -T`, then an empirical loopback forward self-test,
  // then the config files + OpenSSH's compiled-in default of yes). A machine
  // with `no` cannot host tunnel-reached boxes and must fail loudly at ensure.
  // `unknown` is a genuinely rare last-ditch value: every ladder step was
  // indeterminate AND the sshd config exists but is unreadable even via sudo.
  forwarding?: 'yes' | 'no' | 'unknown'
  // Whether the shared per-machine browser is usable (browser-tools-in-sandbox
  // spec §4.1): `available` once verify_browser confirms Chromium's sandbox is ON
  // and the ficus-browser service is live; `unavailable` when the sandbox cannot be
  // enabled on this host. An unavailable browser NEVER fails bootstrap — the
  // machine still comes up, only browsing is off (the sandbox is never downgraded
  // to --no-sandbox). Surfaced to the control plane / machines UI so a
  // misconfigured host is visible. Absent on a machine bootstrapped before this
  // field existed.
  browser?: 'available' | 'unavailable'
  // A fixed reason token when `browser === 'unavailable'`. Install/setup:
  // playwright_install_failed / chromium_download_failed / user_setup_failed /
  // setup_failed / install_failed. Runtime: apparmor_parser_missing /
  // apparmor_load_failed / sandbox_check_failed / service_start_failed /
  // service_inactive. Absent when the browser is available. (A browser failure —
  // install, setup, verify, or service — NEVER fails machine bootstrap; it only
  // sets browser=unavailable with one of these tokens.)
  browserReason?: string
  // Whether the kernel reserves Ficus's loopback ports (callback 50080 + box
  // range, services/machines/box-ports.ts) from its ephemeral range. `unreserved`
  // means an outgoing connection could still take a box port and stop that box's
  // socket from binding. box-provision.sh re-checks and fixes it on every
  // provision. Absent on a machine bootstrapped before this field existed.
  boxPorts?: 'reserved' | 'unreserved'
  // Whether systemd enforces the box port guard (SocketBindDeny= in each box's
  // slice). `unsupported` when systemd is built without BPF_FRAMEWORK, as stock
  // Ubuntu 24.04 is: box users can then still bind ports in the box range.
  socketBind?: 'enforced' | 'unsupported'
}

export const machines = pgTable('machines', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  provider: text('provider').notNull(), // 'ssh' | 'exe' (text, validated in code)
  providerRef: text('provider_ref'),
  sshHost: text('ssh_host').notNull(),
  sshPort: integer('ssh_port').notNull().default(22),
  sshUser: text('ssh_user').notNull(),
  sshKeyId: text('ssh_key_id').notNull(), // secret-store key
  sshPublicKey: text('ssh_public_key').notNull(),
  status: text('status').notNull().default('registered'),
  // 'registered' | 'bootstrapping' | 'ready' | 'unreachable' | 'parked' | 'reaping' | 'terminated'
  // 'reaping' is the empty-machine reaper's claim marker: flipped from 'ready'
  // under the machines-row lock (with an in-transaction zero-box re-check)
  // immediately before provider.terminate, so no bind can land on a machine
  // whose VM is being destroyed (bindMachineBox rejects any non-'ready' status).
  // Restored to 'ready' on a failed terminate; the row is deleted on success.
  capabilities: jsonb('capabilities').$type<MachineCapabilities>().notNull().default({}),
  scope: text('scope').notNull().default('shared'), // 'shared' | 'dedicated'
  // Placement role of the machine (slice-5 placement policy + B2 packer).
  // Distinct from `scope` (eligibility): `purpose` records WHY a machine exists so
  // placement can reuse it deterministically.
  //  - 'shared'   : a multi-box host in the packed pool (the default): BYO machines
  //                 and every packer-provisioned exe VM.
  //  - 'dedicated': an exe VM provisioned for a single box (`dedicated` request).
  //  - 'squad'    : LEGACY (pre-packer squad-per-VM); invisible to the packer,
  //                 drains once its boxes stop. `squadId` set.
  //  - 'commons'  : LEGACY (pre-packer tenant commons VM); same drain path.
  purpose: text('purpose').notNull().default('shared'),
  // True ONLY for VMs Ficus created on its own (placement's defaultProvisionMachine
  // — the packer + dedicated auto-provision paths). What Ficus provisioned
  // unattended it may also reclaim unattended: the empty-machine reaper
  // terminates ONLY auto-provisioned machines. User-registered machines — BYO
  // SSH *and* operator-provisioned exe VMs via POST /api/machines, which are
  // otherwise row-identical to packer VMs (provider='exe', shared account key,
  // empty public key) — keep the false default and are never auto-terminated.
  // Legacy pre-packer squad/commons VMs are backfilled true by migration (they
  // were auto-provisioned by the old placement) so they too are reaped once
  // their boxes' owners terminate and the rows drain.
  autoProvisioned: boolean('auto_provisioned').notNull().default(false),
  // When the machine lost its LAST box: stamped by deleteMachineBox in the same
  // transaction that deleted the final machine_boxes row, cleared (null) by
  // bindMachineBox whenever a box binds. Null while the machine hosts ≥1 box —
  // and on a machine that has NEVER lost a box, so a freshly provisioned VM is
  // exempt from reaping until it has hosted and drained. The empty-machine
  // reaper terminates a ready, auto-provisioned, non-dedicated machine once
  // now - empty_since exceeds FICUS_MACHINE_IDLE_GRACE_MS (re-verifying zero
  // boxes at terminate time).
  emptySince: timestamp('empty_since', { withTimezone: true }),
  // The squad a legacy 'squad'-purpose machine belongs to; null for every other
  // purpose (the packer never sets it). Not an FK: a machine can outlive/pre-date
  // a squad row and placement only ever equality-matched it.
  squadId: text('squad_id'),
  // Opt-in machine-level nftables egress lockdown (bootstrap.sh --egress-lockdown).
  // When true, bootstrapMachine hardens the whole VM's egress to the deny-list in
  // k8s/network-policy.yaml (allow DNS + public internet + the core CIDRs; drop
  // RFC1918 / link-local / cloud-metadata, v4 and v6). Default off preserves the
  // slice-1/2 behavior for existing machines.
  egressPolicy: boolean('egress_policy').notNull().default(false),
  bootstrapVersion: text('bootstrap_version'),
  // The last bootstrap failure's stderr tail (the same message bootstrapMachine
  // logs and throws), stamped alongside status='unreachable' so operators and
  // platform provisioning — which only ever polled the row — can see WHY a
  // bootstrap failed, not just that it did. Cleared (null) on the next
  // SUCCESSFUL bootstrap so a recovered machine doesn't keep showing a stale
  // error. Null on a machine that has never failed a bootstrap.
  lastError: text('last_error'),
  // Per-artifact content-hash versions last pushed to this machine, keyed by
  // MachineArtifact name (e.g. 'server', 'cli'). Written ONLY via
  // stampArtifactVersion's in-DB jsonb merge so concurrent/sequential stamps of
  // different artifacts never clobber each other (an in-memory spread would).
  artifactVersions: jsonb('artifact_versions').$type<Record<string, string>>().notNull().default({}),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/** Immutable per-generation physical ensure outcomes; never stores env, tokens,
 * stderr, or process-local tunnel endpoints. Retained beyond the lease wait
 * budget so a delayed API/worker waiter can consume its exact generation. */
export const vmBoxProvisionAttempts = pgTable(
  'vm_box_provision_attempts',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    sandboxId: text('sandbox_id').notNull(),
    status: text('status').notNull().default('running'),
    failureClass: text('failure_class'), // provision | abandoned | placement[:startup code] | retry:<startup code> | setup:<startup code>
    /** Allowlisted host identity/reason only; never remote output or configuration. */
    capacityFailure: jsonb('capacity_failure').$type<{
      machineId?: string
      reason?: 'busy' | 'unknown' | 'quota' | 'starting'
    }>(),
    failureCount: integer('failure_count').notNull().default(0),
    retryAt: timestamp('retry_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    index('vm_box_provision_attempts_sandbox_idx').on(table.sandboxId, table.id),
    index('vm_box_provision_attempts_completed_idx').on(table.completedAt),
  ]
)

/** Durable host quota reservations. Lifetimes follow their owning stream,
 * execution or coalesced provision generation, never a timeout that can expire
 * while physical work still runs. Shared sandbox keys are charged only once. */
export const machineCapacityClaims = pgTable(
  'machine_capacity_claims',
  {
    ownerKey: text('owner_key').notNull(),
    kind: text('kind').$type<'stream' | 'execution' | 'provision'>().notNull(),
    machineId: uuid('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    sandboxId: text('sandbox_id').notNull(),
    streamId: uuid('stream_id').references(() => workStreams.id, { onDelete: 'cascade' }),
    // Association only: deleting a stream must not release a still-running execution.
    workStreamId: uuid('work_stream_id').references(() => workStreams.id, { onDelete: 'set null' }),
    executionId: uuid('execution_id').references(() => executions.id, { onDelete: 'cascade' }),
    provisionAttemptId: bigint('provision_attempt_id', { mode: 'number' }).references(() => vmBoxProvisionAttempts.id, {
      onDelete: 'cascade',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerKey, table.machineId, table.sandboxId] }),
    index('machine_capacity_claims_machine_idx').on(table.machineId),
    check(
      'machine_capacity_claims_owner_check',
      sql`
      (${table.kind} = 'stream' AND ${table.streamId} IS NOT NULL AND ${table.executionId} IS NULL AND ${table.provisionAttemptId} IS NULL)
      OR (${table.kind} = 'execution' AND ${table.streamId} IS NULL AND ${table.executionId} IS NOT NULL AND ${table.provisionAttemptId} IS NULL)
      OR (${table.kind} = 'provision' AND ${table.streamId} IS NULL AND ${table.provisionAttemptId} IS NOT NULL AND ${table.executionId} IS NULL)
    `
    ),
  ]
)

export const machineBoxes = pgTable(
  'machine_boxes',
  {
    sandboxId: text('sandbox_id').primaryKey(),
    machineId: uuid('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    unixUser: text('unix_user').notNull(),
    port: integer('port').notNull(),
    status: text('status').notNull().default('ensuring'), // 'ensuring' | 'ready' | 'stopped' | 'stop_unverified' | 'orphaned' | 'removing'
    // Per-box executor auth token (EXECUTOR_AUTH_TOKEN). Generated once at the
    // box's first (re-)provision and pushed into its 0600 server.env; the
    // server 401s requests without it, closing cross-box takeover between
    // co-located unix users on a shared machine. Stored here so BOTH core
    // processes (api + worker) can present it (SandboxClient bearer header) —
    // it gates only box-local access on the machine, and is never exposed over
    // the API (routes strip it). Null for rows predating the column: such
    // legacy boxes skip the healthy fast-path once and re-provision, which
    // mints + delivers their token.
    authToken: text('auth_token'),
    // vm-manager's PROVISIONING marker (vm/manager.ts's
    // `computeProvisioningMarker(computeSpecHash(opts), env)`) for what was
    // ACTUALLY provisioned onto this box's machine the last time a full
    // provision (box-provision.sh + server.env push) succeeded. Despite the
    // field name this is NOT the bare reconcilable spec hash (role +
    // bundle/provision-script version + squad membership —
    // `computeSpecHash`, used for recreateSandbox's drift detection and
    // baked into FICUS_BOX_SPEC_HASH): it additionally folds in a HASH of the
    // caller env (never the raw secret values), because the resume fast
    // path this drives skips the server.env push a full provision does — a
    // rotated GITHUB_TOKEN/callback secret/API URL must also bust the fast
    // path, or a resumed box would run on stale credentials. Stamped
    // alongside the 'ready' upsert at the end of a full (re)provision; never
    // touched by the healthy fast-path (an already-'ready' box's on-machine
    // provisioning is unconditionally trusted, same as before this column
    // existed). The resume fast-path (a PARKED box) compares this against
    // the caller's freshly computed marker: a match means box-provision.sh
    // need not re-run (only a restart + tunnel + health check is needed); a
    // mismatch (or null — a legacy row, or a box whose prior provision never
    // completed) forces the full path, so a spec OR env change (e.g.
    // recreateSandbox's stop-then-reensure after drift detection, or a
    // secret rotation) is never silently skipped. Null for rows predating
    // this column.
    provisionedSpecHash: text('provisioned_spec_hash'),
    // Bare reconcilable sandbox spec mirrored from FICUS_BOX_SPEC_HASH. Unlike
    // provisionedSpecHash this excludes environment/secret hashes, so drift
    // checks can compare it directly after a Core restart.
    reconcilableSpecHash: text('reconcilable_spec_hash'),
    // A typed adoption readback mismatch is terminal for this exact desired
    // generation/spec, not a reason to restart the same executor every tick.
    // Ordinary status changes retain it; successful physical repair clears it.
    bunRuntimeFailureSpecHash: text('bun_runtime_failure_spec_hash'),
    // Distinguish an interrupted Bun claim from ordinary retryable provision.
    // Keep its stronger remote-work proof without blocking all ensuring rows.
    bunRuntimeAdoptingSpecHash: text('bun_runtime_adopting_spec_hash'),
    // Coarse cross-process activity heartbeat (throttled write on exec/shell
    // touch; seeded when a box goes ready). The idle reaper runs in the WORKER
    // but activity can happen in the API process (e.g. a live terminal), so the
    // reaper reads max(process-local activity, this row): without it a worker
    // reap parks a box mid-terminal, and a box only ever used from the api is
    // never reaped. Null for rows predating the column.
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }),
    // Liveness watermark: the last time the lifecycle tick's per-machine
    // `ss -ltnH` sweep saw this box's port LISTENING. Under socket activation
    // (spec D2) a box's `.socket` unit holds its port whether or not a server
    // process exists, so this is the only evidence of a box being reachable
    // that does not require an HTTP probe — and a probe WAKES an idle server.
    // The tick stamps it (worker-side, once per pass); the status path (which
    // the UI polls every few seconds from the API process) reads it and skips
    // its probe entirely while the stamp is fresh. Null for rows predating the
    // column, and for any box the tick has not yet swept — both fall through to
    // the pre-socket probing behavior.
    lastListeningAt: timestamp('last_listening_at', { withTimezone: true }),
    // Whether the box has its own /tmp, as its last provision reported it:
    // 'private', 'waiting' (still on the machine's shared /tmp; the next
    // provision tries again), 'failed' (this machine refused the settings, so it
    // stays shared) or 'private_until_restart' (its running user manager still
    // has them, but would start without them). A reboot can change what the box uses; the row
    // says so after its next provision. Null until a provision reports it.
    tmpIsolation: text('tmp_isolation'),
    // Migration fence: true while a manual rebalance is moving this box to
    // another machine. Set via fenceBoxForMigration's set-then-recheck (under
    // the box row's FOR UPDATE lock, backing off if a turn is already active)
    // and cleared by clearBoxMigrating when the move finishes or fails. The
    // execution pickup path refuses to start a turn on a fenced box, so no
    // agent turn can begin once migration is underway.
    migrating: boolean('migrating').notNull().default(false),
    migrationOwner: text('migration_owner'),
    // Per-asset content-hash stamps for the per-sandbox files file-sync pushes
    // into this box (skills / squad-env / identity / memory / squad-ssh), keyed
    // by asset name → sha256. syncBoxFiles skips re-pushing an asset whose hash
    // already matches, mirroring machines.artifact_versions. Written ONLY via
    // stampBoxSyncedHash's in-DB jsonb merge (an in-memory spread would clobber
    // a sibling asset's just-written stamp) and reset to '{}' by
    // clearBoxSyncedHashes whenever a box is (re)provisioned, so a rebuilt box is
    // never skip-starved of its assets.
    syncedHashes: jsonb('synced_hashes').$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // A port is bound to at most one box per machine. Backstop for the serialized
  // MAX(port)+1 allocation in bindMachineBox — concurrent binds cannot double-bind.
  (table) => [unique().on(table.machineId, table.port)]
)

export const vmBoxSetupStates = pgTable(
  'vm_box_setup_states',
  {
    sandboxId: text('sandbox_id')
      .primaryKey()
      .references(() => machineBoxes.sandboxId, { onDelete: 'cascade' }),
    desiredFingerprint: varchar('desired_fingerprint', { length: 64 }).notNull(),
    readiness: varchar('readiness', { length: 24 }).notNull(),
    reasons: jsonb('reasons').$type<string[]>().notNull().default([]),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    pendingInvocationId: text('pending_invocation_id'),
    pendingInvocationKind: varchar('pending_invocation_kind', { length: 40 }),
    lastFailureClass: varchar('last_failure_class', { length: 64 }),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_vm_box_setup_states_due').on(table.readiness, table.nextAttemptAt)]
)

export const boxCondemnationEvidence = pgTable(
  'box_condemnation_evidence',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sandboxId: text('sandbox_id').notNull(),
    generation: integer('generation').notNull(),
    machineId: uuid('machine_id').notNull(),
    classification: text('classification').notNull(),
    probes: jsonb('probes').notNull(),
    machineSnapshot: jsonb('machine_snapshot').notNull(),
    activeExecution: boolean('active_execution'),
    graceBudgetMs: integer('grace_budget_ms').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_box_condemnation_evidence_generation_unique').on(table.sandboxId, table.generation),
    index('idx_box_condemnation_evidence_recorded').on(table.sandboxId, table.recordedAt),
  ]
)

// Remote hosts: team-owned SSH targets (staging servers, build machines, a
// Mac with Xcode, ...) that squads reach out to. Unlike `machines`, Ficus never
// bootstraps a remote host, never creates users on it, and never installs
// anything on it — agents adapt to whatever the host runs. Each host gets a
// Ficus-minted ed25519 keypair (same mechanism as BYO machines): the private
// key lives in the secret store, the public key is shown to a human who
// installs it in the target's authorized_keys.
export const remoteHosts = pgTable('remote_hosts', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(), // ssh alias; ^[a-z0-9][a-z0-9-]{0,62}$
  description: text('description'),
  sshHost: text('ssh_host').notNull(),
  sshPort: integer('ssh_port').notNull().default(22),
  sshUser: text('ssh_user').notNull(),
  sshKeyId: text('ssh_key_id').notNull(), // secret handle `remote-host-ssh:<id>`
  sshPublicKey: text('ssh_public_key').notNull(),
  // True for hosts registered before host keys were pinned (the migration sets
  // it on every existing row): their keys are adopted from existing trust
  // (remote-hosts/host-key-adoption.ts) instead of a human confirming a scan.
  hostKeyAdoptionPending: boolean('host_key_adoption_pending').notNull().default(false),
  // Last ssh-keyscan of this host and its failure, if any (remote-hosts/host-keys.ts).
  hostKeyCheckedAt: timestamp('host_key_checked_at'),
  hostKeyCheckError: text('host_key_check_error'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// SSH host keys seen for a remote host, and the human decision on each. Only
// `trusted` keys are pinned (written to known_hosts under the host's
// HostKeyAlias); `pending` keys wait for a person to trust or reject them.
// `decided_by_user_id` is null only for keys adopted from existing trust at
// rollout (`origin = 'adopted'`, see `decision_note`).
export const remoteHostKeys = pgTable(
  'remote_host_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    hostId: uuid('host_id')
      .notNull()
      .references(() => remoteHosts.id, { onDelete: 'cascade' }),
    keyType: text('key_type').notNull(), // ssh-ed25519, ecdsa-sha2-nistp256, ssh-rsa, ...
    publicKey: text('public_key').notNull(), // base64 key blob
    fingerprint: text('fingerprint').notNull(), // SHA256:<base64>
    status: text('status').notNull(), // 'pending' | 'trusted' | 'rejected' | 'replaced'
    origin: text('origin').notNull(), // 'scan' | 'adopted' | 'adoption-conflict'
    decisionNote: text('decision_note'),
    decidedByUserId: text('decided_by_user_id'),
    decidedAt: timestamp('decided_at'),
    firstSeenAt: timestamp('first_seen_at').notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at').notNull().defaultNow(),
  },
  (t) => [unique().on(t.hostId, t.keyType, t.publicKey), index('remote_host_keys_host_idx').on(t.hostId)]
)

// SSH endpoints Core itself connects to outside remote hosts, each with its own
// pinned host keys (services/ssh-trust): a BYO machine (`machine:<id>`), the
// exe.dev VM proxy every exe machine is reached through
// (`machine-provider:exe`), the exe.dev API endpoint (`exe-api`), and a squad's
// memory git remote (`memory-git:<squadId>:<host>`). `adoption_pending` is set
// by the migration on endpoints that existed while ssh used `accept-new`: their
// already-trusted keys are adopted without a prompt.
export const sshTrustTargets = pgTable(
  'ssh_trust_targets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scope: text('scope').notNull().unique(),
    kind: text('kind').notNull(), // 'machine' | 'machine-provider' | 'exe-api' | 'memory-git'
    squadId: text('squad_id'), // set for memory-git targets
    label: text('label').notNull(),
    sshHost: text('ssh_host').notNull(), // the host scanned for keys
    sshPort: integer('ssh_port').notNull().default(22),
    adoptionPending: boolean('adoption_pending').notNull().default(false),
    checkedAt: timestamp('checked_at'),
    checkError: text('check_error'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [index('ssh_trust_targets_squad_idx').on(t.squadId)]
)

// Host keys seen for an ssh_trust_targets endpoint and the person's decision on
// each; same lifecycle as remote_host_keys (only `trusted` keys are pinned).
export const sshTrustKeys = pgTable(
  'ssh_trust_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    targetId: uuid('target_id')
      .notNull()
      .references(() => sshTrustTargets.id, { onDelete: 'cascade' }),
    keyType: text('key_type').notNull(),
    publicKey: text('public_key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    status: text('status').notNull(), // 'pending' | 'trusted' | 'rejected' | 'replaced'
    origin: text('origin').notNull(), // 'scan' | 'adopted' | 'adoption-conflict' | 'provider-key' | 'platform'
    decisionNote: text('decision_note'),
    decidedByUserId: text('decided_by_user_id'),
    decidedAt: timestamp('decided_at'),
    firstSeenAt: timestamp('first_seen_at').notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at').notNull().defaultNow(),
  },
  (t) => [unique().on(t.targetId, t.keyType, t.publicKey), index('ssh_trust_keys_target_idx').on(t.targetId)]
)

// A box's own known_hosts pins a different key than a Core-managed entry for
// the same host and key type, so the managed entry was left out of the box
// (packages/shared/src/known-hosts.ts). One row per box and exact key pair.
// `open` rows are cleared when the conflict is no longer seen; `kept-box` rows
// are a person's decision to keep the box key, which silences that exact pair;
// `resolved-core` rows record a person replacing the box key with Core's.
export const knownHostsConflicts = pgTable(
  'known_hosts_conflicts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    squadId: text('squad_id').notNull(),
    sandboxId: text('sandbox_id').notNull(),
    host: text('host').notNull(), // known_hosts name: host or [host]:port
    keyType: text('key_type').notNull(),
    boxKey: text('box_key').notNull(),
    boxFingerprint: text('box_fingerprint').notNull(),
    coreKey: text('core_key').notNull(),
    coreFingerprint: text('core_fingerprint').notNull(),
    boxLine: integer('box_line').notNull(),
    wildcard: boolean('wildcard').notNull().default(false),
    status: text('status').notNull().default('open'), // 'open' | 'kept-box' | 'resolved-core'
    detectedAt: timestamp('detected_at').notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at').notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at'),
    resolvedByUserId: text('resolved_by_user_id'),
  },
  (t) => [
    // Fingerprints, not the keys: a hybrid public key is about 1.8 KB, and an
    // index row over two of them is past Postgres's btree limit (2704 bytes).
    unique('known_hosts_conflicts_pair_unique').on(t.sandboxId, t.host, t.keyType, t.boxFingerprint, t.coreFingerprint),
    index('known_hosts_conflicts_squad_idx').on(t.squadId),
  ]
)

// Grants a whole squad SSH access to a remote host. A grant gives every agent
// in that squad access; per-agent grants are out of scope (see design doc).
export const remoteHostGrants = pgTable(
  'remote_host_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    hostId: uuid('host_id')
      .notNull()
      .references(() => remoteHosts.id, { onDelete: 'cascade' }),
    squadId: text('squad_id').notNull(), // plain text, matching machines.squadId idiom
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [unique().on(t.hostId, t.squadId)]
)

// Singleton source of truth and serialization lock for whole-instance maintenance.
export const instanceMaintenanceState = pgTable(
  'instance_maintenance_state',
  {
    id: varchar('id', { length: 20 }).primaryKey(),
    adminHold: boolean('admin_hold').notNull().default(false),
    adminReason: text('admin_reason'),
    adminHeldAt: timestamp('admin_held_at', { withTimezone: true }),
    adminHeldBy: text('admin_held_by'),
    platformLeaseId: uuid('platform_lease_id'),
    platformLeaseOwnerTokenId: uuid('platform_lease_owner_token_id'),
    platformLeaseHolder: varchar('platform_lease_holder', { length: 200 }),
    platformLeaseAcquiredAt: timestamp('platform_lease_acquired_at', { withTimezone: true }),
    platformLeaseExpiresAt: timestamp('platform_lease_expires_at', { withTimezone: true }),
    generation: integer('generation').notNull().default(0),
    holderRevision: bigint('holder_revision', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    quiescedGeneration: integer('quiesced_generation').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('instance_maintenance_singleton', sql`${t.id} = 'global'`),
    check('instance_maintenance_generation_order', sql`${t.quiescedGeneration} <= ${t.generation}`),
    check(
      'instance_maintenance_lease_coherent',
      sql`(${t.platformLeaseId} IS NULL AND ${t.platformLeaseOwnerTokenId} IS NULL AND ${t.platformLeaseHolder} IS NULL AND ${t.platformLeaseAcquiredAt} IS NULL AND ${t.platformLeaseExpiresAt} IS NULL) OR (${t.platformLeaseId} IS NOT NULL AND ${t.platformLeaseOwnerTokenId} IS NOT NULL AND ${t.platformLeaseHolder} IS NOT NULL AND ${t.platformLeaseAcquiredAt} IS NOT NULL AND ${t.platformLeaseExpiresAt} IS NOT NULL)`
    ),
  ]
)

export const executionAdmissionReservations = pgTable(
  'execution_admission_reservations',
  {
    executionId: uuid('execution_id')
      .primaryKey()
      .references(() => executions.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'cascade' }),
    maintenanceStateId: varchar('maintenance_state_id', { length: 32 }).notNull().default('global'),
    token: uuid('token').unique(),
    claimEpoch: bigint('claim_epoch', { mode: 'bigint' }),
    ownerId: varchar('owner_id', { length: 200 }),
    ownerIncarnation: uuid('owner_incarnation'),
    admittedGeneration: integer('admitted_generation'),
    admittedHolderRevision: bigint('admitted_holder_revision', { mode: 'bigint' }),
    state: varchar('state', { length: 32 }).notNull(),
    phase: varchar('phase', { length: 48 }).notNull().default('none'),
    phaseSequence: integer('phase_sequence').notNull().default(0),
    operationId: varchar('operation_id', { length: 255 }),
    resourceKey: varchar('resource_key', { length: 255 }),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    revokeGeneration: integer('revoke_generation'),
    revokeHolderRevision: bigint('revoke_holder_revision', { mode: 'bigint' }),
    revokeAdminHold: boolean('revoke_admin_hold'),
    revokeLeaseId: uuid('revoke_lease_id'),
    revokeLeaseOwnerTokenId: uuid('revoke_lease_owner_token_id'),
    revokeRequestedAt: timestamp('revoke_requested_at', { withTimezone: true }),
    recoveryOwnerId: varchar('recovery_owner_id', { length: 200 }),
    recoveryOwnerIncarnation: uuid('recovery_owner_incarnation'),
    lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_execution_admission_reservations_state_expiry').on(table.state, table.leaseExpiresAt),
    index('idx_execution_admission_reservations_owner').on(table.ownerId, table.ownerIncarnation, table.state),
    uniqueIndex('idx_execution_admission_reservations_agent_current')
      .on(table.agentId)
      .where(sql`${table.agentId} IS NOT NULL AND ${table.state} NOT IN ('released', 'revoked')`),
    check(
      'execution_admission_reservation_epoch_positive',
      sql`${table.claimEpoch} IS NULL OR ${table.claimEpoch} > 0`
    ),
    check(
      'execution_admission_reservation_queue_owner_coherent',
      sql`((${table.token} IS NULL AND ${table.claimEpoch} IS NULL AND ${table.ownerId} IS NULL AND ${table.ownerIncarnation} IS NULL AND ${table.admittedGeneration} IS NULL AND ${table.admittedHolderRevision} IS NULL AND ${table.leaseExpiresAt} IS NULL AND ${table.lastHeartbeatAt} IS NULL) OR (${table.token} IS NOT NULL AND ${table.claimEpoch} IS NOT NULL AND ${table.ownerId} IS NOT NULL AND ${table.ownerIncarnation} IS NOT NULL AND ${table.admittedGeneration} IS NOT NULL AND ${table.admittedHolderRevision} IS NOT NULL AND ${table.leaseExpiresAt} IS NOT NULL AND ${table.lastHeartbeatAt} IS NOT NULL)) AND (${table.state} NOT IN ('queued', 'waiting-maintenance') OR ${table.token} IS NULL)`
    ),
    check(
      'execution_admission_reservation_nonqueue_owner_required',
      sql`${table.state} IN ('queued', 'waiting-maintenance', 'released', 'revoked') OR ${table.ownerId} IS NOT NULL`
    ),
  ]
)

export const instanceMaintenanceAudit = pgTable(
  'instance_maintenance_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    generation: integer('generation').notNull(),
    action: text('action').notNull(),
    actor: text('actor').notNull(),
    reason: text('reason'),
    leaseId: uuid('lease_id'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    adminHold: boolean('admin_hold').notNull(),
    effective: boolean('effective').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_instance_maintenance_audit_created_at').on(t.createdAt)]
)

// Cache of a generated `devbox.lock` per comfort-set content hash (see
// devbox-seed.ts's computeDevboxSeedHash). `devbox install` resolves every
// `@latest` package against Jetify's Nixhub API over the network UNLESS a
// devbox.lock entry already resolves it — seeding a cached lock into a new
// box's devbox dir before install skips that resolve entirely. Keyed by the
// hash of the PRISTINE role devbox.json (never a user-customized one) so a
// changed comfort set naturally misses the cache; first successful writer
// wins (see DevboxLockCache.storeIfAbsent).
export const devboxLockCache = pgTable('devbox_lock_cache', {
  seedHash: text('seed_hash').primaryKey(),
  lockContent: text('lock_content').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

// The `devbox.lock` the first successful install of a squad's managed toolchain
// produced, keyed by squad and toolchain fingerprint. Later boxes install from
// it instead of resolving against the moving nixpkgs-unstable tip (and
// downloading that source tree). Never shared across squads; a changed
// configuration has a new fingerprint and resolves afresh. See
// services/sandbox/toolchain/lock-pin.ts.
export const managedToolchainLockPins = pgTable(
  'managed_toolchain_lock_pins',
  {
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    lockContent: text('lock_content').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.squadId, t.fingerprint] })]
)

export const operationsExecutionAnalyses = pgTable('operations_execution_analyses', {
  executionId: uuid('execution_id')
    .primaryKey()
    .references(() => executions.id, { onDelete: 'cascade' }),
  squadId: uuid('squad_id').references(() => squads.id, { onDelete: 'set null' }),
  algorithmVersion: varchar('algorithm_version', { length: 64 }).notNull(),
  redactionVersion: varchar('redaction_version', { length: 64 }).notNull(),
  result: varchar('result', { length: 16 }).notNull().$type<'analyzed' | 'skipped'>(),
  skipReason: varchar('skip_reason', { length: 80 }),
  signalCount: integer('signal_count').notNull().default(0),
  toolCallCount: integer('tool_call_count').notNull().default(0),
  failedToolCallCount: integer('failed_tool_call_count').notNull().default(0),
  estimatedAvoidableRetries: integer('estimated_avoidable_retries').notNull().default(0),
  durationMs: integer('duration_ms').notNull().default(0),
  tokenCount: integer('token_count').notNull().default(0),
  analyzedAt: timestamp('analyzed_at').notNull().defaultNow(),
})

export const operationsRecommendations = pgTable(
  'operations_recommendations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    fingerprint: varchar('fingerprint', { length: 64 }).notNull(),
    policy: varchar('policy', { length: 32 }).notNull().default('recommendation-only'),
    remediationType: varchar('remediation_type', { length: 64 }).notNull(),
    target: varchar('target', { length: 255 }).notNull(),
    proposedRemediation: jsonb('proposed_remediation').notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull(),
    status: operationsRecommendationStatusEnum('status').notNull().default('open'),
    confidence: varchar('confidence', { length: 16 }).notNull().default('low'),
    recurrenceCount: integer('recurrence_count').notNull().default(0),
    executionCount: integer('execution_count').notNull().default(0),
    affectedAgentCount: integer('affected_agent_count').notNull().default(0),
    firstSeenAt: timestamp('first_seen_at').notNull(),
    lastSeenAt: timestamp('last_seen_at').notNull(),
    resolvedAt: timestamp('resolved_at'),
    baseline: jsonb('baseline').notNull(),
    algorithmVersion: varchar('algorithm_version', { length: 64 }).notNull(),
    redactionVersion: varchar('redaction_version', { length: 64 }).notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('operations_recommendations_squad_fingerprint_unique').on(t.squadId, t.fingerprint),
    index('idx_operations_recommendations_squad_status_last_seen').on(t.squadId, t.status, t.lastSeenAt),
  ]
)

export const operationsRecommendationEvidence = pgTable(
  'operations_recommendation_evidence',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    recommendationId: uuid('recommendation_id')
      .notNull()
      .references(() => operationsRecommendations.id, { onDelete: 'cascade' }),
    executionId: uuid('execution_id').references(() => executions.id, { onDelete: 'set null' }),
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'set null' }),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    signalTypes: jsonb('signal_types').notNull(),
    occurrenceCount: integer('occurrence_count').notNull(),
    summary: text('summary').notNull(),
    failedToolCallCount: integer('failed_tool_call_count').notNull().default(0),
    estimatedAvoidableRetries: integer('estimated_avoidable_retries').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    tokenCount: integer('token_count').notNull().default(0),
    observedAt: timestamp('observed_at').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('operations_recommendation_evidence_recommendation_execution_unique').on(t.recommendationId, t.executionId),
    index('idx_operations_recommendation_evidence_observed').on(t.recommendationId, t.observedAt),
  ]
)

export const operationsRecommendationEvents = pgTable(
  'operations_recommendation_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    recommendationId: uuid('recommendation_id')
      .notNull()
      .references(() => operationsRecommendations.id, { onDelete: 'cascade' }),
    action: varchar('action', { length: 32 }).notNull().$type<'created' | 'evidence_added' | 'status_changed'>(),
    actor: varchar('actor', { length: 255 }).notNull(),
    fromStatus: operationsRecommendationStatusEnum('from_status'),
    toStatus: operationsRecommendationStatusEnum('to_status'),
    metadata: jsonb('metadata').notNull().default({}),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [index('idx_operations_recommendation_events_recommendation_created').on(t.recommendationId, t.createdAt)]
)

/** Durable roster and proof for a whole-machine evacuation. */
export const machineEvacuations = pgTable(
  'machine_evacuations',
  {
    id: uuid('id').primaryKey(),
    // Historical receipt identity must survive source/target machine deletion.
    sourceMachineId: uuid('source_machine_id').notNull(),
    targetMachineId: uuid('target_machine_id').notNull(),
    sourceGeneration: integer('source_generation'),
    targetGeneration: integer('target_generation'),
    rosterDigest: varchar('roster_digest', { length: 64 }).notNull(),
    manifestDigest: varchar('manifest_digest', { length: 64 }),
    state: varchar('state', { length: 32 }).notNull().default('inventoried'),
    fencingToken: uuid('fencing_token').notNull(),
    files: integer('files').notNull().default(0),
    bytes: text('bytes').notNull().default('0'),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_machine_evacuations_source_state').on(table.sourceMachineId, table.state)]
)

export const machineEvacuationBoxes = pgTable(
  'machine_evacuation_boxes',
  {
    evacuationId: uuid('evacuation_id')
      .notNull()
      .references(() => machineEvacuations.id, { onDelete: 'cascade' }),
    sandboxId: text('sandbox_id').notNull(),
    unixUser: text('unix_user').notNull(),
    manifestDigest: varchar('manifest_digest', { length: 64 }),
    files: integer('files').notNull().default(0),
    bytes: text('bytes').notNull().default('0'),
    verified: boolean('verified').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.evacuationId, table.sandboxId] }),
    index('idx_machine_evacuation_boxes_evacuation').on(table.evacuationId),
  ]
)

/** Durable, content-free audit record for an explicitly forced squad-box migration. */
export const forcedBoxMigrationAudits = pgTable(
  'forced_box_migration_audits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestId: uuid('request_id').notNull(),
    actorType: varchar('actor_type', { length: 16 }).notNull(),
    actorId: varchar('actor_id', { length: 255 }).notNull(),
    reason: varchar('reason', { length: 500 }).notNull(),
    sandboxId: varchar('sandbox_id', { length: 255 }).notNull(),
    squadId: uuid('squad_id').notNull(),
    sourceMachineId: uuid('source_machine_id').notNull(),
    targetMachineId: uuid('target_machine_id').notNull(),
    activeExecutionCount: integer('active_execution_count').notNull(),
    outcome: varchar('outcome', { length: 16 }).notNull(),
    result: jsonb('result'),
    failureCode: varchar('failure_code', { length: 64 }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('forced_box_migration_audits_request_unique').on(table.requestId),
    index('idx_forced_box_migration_audits_sandbox_started').on(table.sandboxId, table.startedAt),
  ]
)

export const integrationConnections = pgTable(
  'integration_connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Legacy import provenance only. New connections are global and leave this null.
    squadId: uuid('squad_id').references(() => squads.id, { onDelete: 'set null' }),
    providerKey: varchar('provider_key', { length: 64 }).notNull(),
    adapterVersion: integer('adapter_version').notNull(),
    clientAuthority: varchar('client_authority', { length: 32 }).notNull().default('local'),
    // How this connection's material was obtained: `oauth2` rows get refresh, revocation, execution
    // expiry and authority fencing even when their plugin is manual with a managed OAuth driver.
    authorizationKind: varchar('authorization_kind', { length: 16 }).notNull().default('manual'),
    authorizationFlowId: uuid('authorization_flow_id'),
    displayName: varchar('display_name', { length: 200 }).notNull(),
    configuration: jsonb('configuration').notNull(),
    credentialRef: varchar('credential_ref', { length: 255 }).notNull(),
    enabled: boolean('enabled').notNull().default(false),
    authState: integrationAuthStateEnum('auth_state').notNull().default('pending'),
    healthState: integrationHealthStateEnum('health_state').notNull().default('unknown'),
    grantedScopes: text('granted_scopes')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    materialRevision: uuid('material_revision').notNull().defaultRandom(),
    validatedRevision: uuid('validated_revision'),
    validatedAt: timestamp('validated_at', { withTimezone: true }),
    validationExpiresAt: timestamp('validation_expires_at', { withTimezone: true }),
    healthCheckedAt: timestamp('health_checked_at', { withTimezone: true }),
    lastHealthyAt: timestamp('last_healthy_at', { withTimezone: true }),
    lastFailureAt: timestamp('last_failure_at', { withTimezone: true }),
    nextValidationAt: timestamp('next_validation_at', { withTimezone: true }),
    validationFailureCount: integer('validation_failure_count').notNull().default(0),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    // A hosted event relay subscribe answer that retrying cannot change (for example
    // `linear_organization_claimed`), for the material revision it was given for. A new
    // revision (reconnect) makes it stale; credential lifecycle updates never touch it.
    relaySubscribeErrorCode: varchar('relay_subscribe_error_code', { length: 64 }),
    relaySubscribeErrorRevision: uuid('relay_subscribe_error_revision'),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    updatedByUserId: uuid('updated_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('uq_integration_connections_id_provider').on(table.id, table.providerKey),
    uniqueIndex('uq_integration_connections_authorization_flow')
      .on(table.authorizationFlowId)
      .where(sql`${table.authorizationFlowId} is not null`),
    uniqueIndex('uq_integration_connections_provider_display_name').on(table.providerKey, table.displayName),
    index('idx_integration_connections_revalidation')
      .on(table.nextValidationAt)
      .where(sql`${table.enabled} = true`),
    check(
      'integration_connections_client_authority_check',
      sql`${table.clientAuthority} in ('local', 'platform_broker')`
    ),
    check('integration_connections_authorization_kind_check', sql`${table.authorizationKind} in ('manual', 'oauth2')`),
  ]
)

// Separate from GitHub App credentials and never projected to a sandbox or generic secrets.
export const githubGhcrCapabilities = pgTable(
  'github_ghcr_capabilities',
  {
    connectionId: uuid('connection_id')
      .primaryKey()
      .references(() => integrationConnections.id, { onDelete: 'cascade' }),
    revision: uuid('revision').notNull().defaultRandom(),
    enabled: boolean('enabled').notNull().default(false),
    username: varchar('username', { length: 39 }),
    images: text('images')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    patCiphertext: text('pat_ciphertext'),
    patIv: text('pat_iv'),
    patExpiresAt: timestamp('pat_expires_at', { withTimezone: true }),
  },
  (table) => [
    // A stored token may have no expiry. An empty image list allows every image the token can read.
    check(
      'github_ghcr_credential_complete',
      sql`(${table.patCiphertext} is null) = (${table.patIv} is null) AND
          (${table.patExpiresAt} is null or ${table.patCiphertext} is not null)`
    ),
    check(
      'github_ghcr_enabled_configured',
      sql`not ${table.enabled} or (${table.username} is not null and ${table.patCiphertext} is not null)`
    ),
  ]
)

/**
 * One row per Linear agent session opened for the Ficus app (the Linear session ID is the key). Written
 * by the acknowledger before any rule runs, so every session is acknowledged exactly once, and bound to
 * at most one work stream: the first committed binding wins.
 */
export const linearAgentSessions = pgTable(
  'linear_agent_sessions',
  {
    id: varchar('id', { length: 200 }).primaryKey(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => integrationConnections.id, { onDelete: 'cascade' }),
    organizationId: varchar('organization_id', { length: 200 }).notNull(),
    issueId: varchar('issue_id', { length: 200 }),
    issueIdentifier: varchar('issue_identifier', { length: 100 }),
    teamId: varchar('team_id', { length: 200 }),
    url: varchar('url', { length: 2000 }),
    rootCommentId: varchar('root_comment_id', { length: 200 }),
    creatorLinearUserId: varchar('creator_linear_user_id', { length: 200 }),
    trigger: varchar('trigger', { length: 16 }).notNull(),
    ackState: varchar('ack_state', { length: 16 }).notNull().default('pending'),
    disposition: varchar('disposition', { length: 16 }).notNull().default('pending'),
    // Whether the disposition activity reached Linear (`pending`, `sent`, `failed`).
    dispositionState: varchar('disposition_state', { length: 16 }).notNull().default('pending'),
    workStreamId: uuid('work_stream_id').references(() => workStreams.id, { onDelete: 'set null' }),
    primary: boolean('primary').notNull().default(false),
    lastFlowVersion: integer('last_flow_version'),
    lastProjectedAt: timestamp('last_projected_at', { withTimezone: true }),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }),
    // Projector baseline: flow attempts below this ID ran before the session was bound and are not shown.
    projectionAttemptFloor: integer('projection_attempt_floor'),
    // An unlinked Linear user replied to an elicitation: the next one carries Linear's `auth` signal.
    authLinkRequested: boolean('auth_link_requested').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_linear_agent_sessions_work_stream')
      .on(table.workStreamId)
      .where(sql`${table.workStreamId} IS NOT NULL`),
    index('idx_linear_agent_sessions_connection_issue').on(table.connectionId, table.issueId),
    index('idx_linear_agent_sessions_organization_created').on(table.organizationId, table.createdAt),
    check('linear_agent_sessions_trigger_check', sql`${table.trigger} in ('delegation', 'mention', 'proactive')`),
    check('linear_agent_sessions_ack_state_check', sql`${table.ackState} in ('pending', 'sent', 'failed')`),
    check(
      'linear_agent_sessions_disposition_check',
      sql`${table.disposition} in ('pending', 'bound', 'notified', 'ignored', 'unrouted', 'inaccessible', 'closed')`
    ),
    check(
      'linear_agent_sessions_disposition_state_check',
      sql`${table.dispositionState} in ('pending', 'sent', 'failed')`
    ),
  ]
)

/**
 * Linear write-back outbox: every activity, session update and pull request attachment Ficus sends to
 * Linear, keyed by a stable projection key so re-running the projector never sends anything twice.
 * `scope_key` is the session ID for session writes and `issue:<issueId>` for attachments, which also
 * apply to streams without a session and to API-key connections. Payloads hold no secrets.
 */
export const linearActivityOutbox = pgTable(
  'linear_activity_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => integrationConnections.id, { onDelete: 'cascade' }),
    scopeKey: varchar('scope_key', { length: 220 }).notNull(),
    sessionId: varchar('session_id', { length: 200 }).references(() => linearAgentSessions.id, {
      onDelete: 'cascade',
    }),
    workStreamId: uuid('work_stream_id').references(() => workStreams.id, { onDelete: 'set null' }),
    projectionKey: varchar('projection_key', { length: 400 }).notNull(),
    activityId: uuid('activity_id').notNull(),
    kind: varchar('kind', { length: 16 }).notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    // Ephemeral and progress items may collapse to the newest one when a rate bucket is empty.
    collapsible: boolean('collapsible').notNull().default(false),
    status: varchar('status', { length: 16 }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    claimToken: uuid('claim_token'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_linear_activity_outbox_projection').on(table.connectionId, table.scopeKey, table.projectionKey),
    index('idx_linear_activity_outbox_due')
      .on(table.nextAttemptAt)
      .where(sql`${table.status} IN ('pending', 'sending')`),
    index('idx_linear_activity_outbox_sent').on(table.connectionId, table.sentAt),
    index('idx_linear_activity_outbox_session').on(table.sessionId, table.status),
    index('idx_linear_activity_outbox_work_stream').on(table.workStreamId),
    index('idx_linear_activity_outbox_retention').on(table.status, table.updatedAt),
    check('linear_activity_outbox_kind_check', sql`${table.kind} in ('activity', 'session_update', 'attachment')`),
    check(
      'linear_activity_outbox_status_check',
      sql`${table.status} in ('pending', 'sending', 'sent', 'failed', 'skipped')`
    ),
  ]
)

/** A Ficus question mirrored into a Linear agent session as an elicitation. */
export const linearQuestionMirrors = pgTable(
  'linear_question_mirrors',
  {
    questionId: uuid('question_id')
      .primaryKey()
      .references(() => agentQuestions.id, { onDelete: 'cascade' }),
    sessionId: varchar('session_id', { length: 200 })
      .notNull()
      .references(() => linearAgentSessions.id, { onDelete: 'cascade' }),
    activityId: uuid('activity_id').notNull(),
    options: jsonb('options').$type<Array<{ value: string; label: string }>>().notNull().default([]),
    state: varchar('state', { length: 24 }).notNull().default('open'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_linear_question_mirrors_session').on(table.sessionId, table.state),
    check(
      'linear_question_mirrors_state_check',
      sql`${table.state} in ('open', 'answered_in_linear', 'answered_in_ficus', 'dismissed')`
    ),
  ]
)

/**
 * A Ficus user's linked Linear account in one workspace, from a user-actor `read` authorization.
 * Ficus keeps no token: the row only lets a Linear reply count as that Ficus user's answer.
 */
export const userLinearIdentities = pgTable(
  'user_linear_identities',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    organizationId: varchar('organization_id', { length: 200 }).notNull(),
    linearUserId: varchar('linear_user_id', { length: 200 }).notNull(),
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.organizationId] }),
    uniqueIndex('uq_user_linear_identities_linear_user').on(table.organizationId, table.linearUserId),
  ]
)

/**
 * The Linear teams an app connection can access, from `PermissionChange` webhooks and connection
 * validation. A fast pre-filter only: the live issue probe stays authoritative.
 */
export const linearTeamAccess = pgTable(
  'linear_team_access',
  {
    connectionId: uuid('connection_id')
      .primaryKey()
      .references(() => integrationConnections.id, { onDelete: 'cascade' }),
    canAccessAllPublicTeams: boolean('can_access_all_public_teams').notNull().default(false),
    teamIds: text('team_ids')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull().defaultNow(),
    source: varchar('source', { length: 16 }).notNull(),
  },
  (table) => [check('linear_team_access_source_check', sql`${table.source} in ('webhook', 'probe')`)]
)

/**
 * Managed shared BigBrain vaults hosted on this tenant's own Core server (one row per vault). Core
 * is the vault authority: this row is the desired state (name, owner, desired generation and
 * pending action) and the last applied host receipt. The root host keeps the applied state and
 * private material. Rows are tombstoned (`state = 'deleted'`), never removed with an integration
 * connection. No owner/member/read credentials live here.
 */
export const managedBigbrainVaults = pgTable(
  'managed_bigbrain_vaults',
  {
    id: uuid('id').primaryKey(),
    /** Opaque owner anchor the host recorded at create and matches on owner-invite. Not a person
     * and never a permission: shared vaults belong to the instance (`MANAGED_BIGBRAIN_FICUS_OWNER`).
     * Vaults created before that rule hold their creator's ID here; no foreign key, so deleting
     * that user changes nothing. Null only on rows whose creator was deleted while it was a
     * foreign key: those can no longer mint owner device links. */
    hostOwnerUserId: uuid('owner_user_id'),
    /** The upstream owner identity as sent at create (`ficus` for new vaults); immutable. */
    ownerHandle: varchar('owner_handle', { length: 64 }).notNull(),
    ownerDisplay: varchar('owner_display', { length: 120 }).notNull(),
    /** Core's name (authoritative). `hostDisplayName` is the host's recorded name. */
    displayName: varchar('display_name', { length: 120 }).notNull(),
    hostDisplayName: varchar('host_display_name', { length: 120 }),
    connectionId: uuid('connection_id').references(() => integrationConnections.id, { onDelete: 'set null' }),
    upstreamVaultId: uuid('upstream_vault_id'),
    state: varchar('state', { length: 16 }).notNull().default('requested'),
    readAccess: varchar('read_access', { length: 16 }).notNull().default('pending'),
    desiredGeneration: integer('desired_generation').notNull().default(1),
    appliedGeneration: integer('applied_generation').notNull().default(0),
    /** Pending host operation (null when the host has applied the desired generation). */
    desiredAction: varchar('desired_action', { length: 16 }),
    operationRequestId: uuid('operation_request_id'),
    operationHash: varchar('operation_hash', { length: 64 }),
    /** Idempotent create: the same request ID replays this row; a different body conflicts. */
    createRequestId: uuid('create_request_id').notNull(),
    createRequestHash: varchar('create_request_hash', { length: 64 }).notNull(),
    /** Snapshot sent with the host create (origin, limits, upstream pin, artifact digest). */
    createRecipe: jsonb('create_recipe').notNull(),
    artifactDigest: varchar('artifact_digest', { length: 71 }),
    hostReceiptId: uuid('host_receipt_id'),
    /** Whether the latest host backup staging included this vault. */
    backup: varchar('backup', { length: 16 }).notNull().default('unknown'),
    attempts: integer('attempts').notNull().default(0),
    /** When the reconciler may next try the pending operation; null = paused until a retry. */
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    retryable: boolean('retryable').notNull().default(false),
    /** Public vault origin (routing Host only), chosen once at create from the installed zone and
     * tenant label (never a client value) and never re-derived. */
    origin: varchar('origin', { length: 253 }).notNull(),
    /** Imported host read handoff WITHOUT its token (the token lives only in the credential
     * store under the connection's credentialRef). Null until imported or after revocation. */
    readMaterial: jsonb('read_material'),
    /** Safe code of the last failed read-credential synchronization (null once it succeeds), so
     * a vault that Ficus cannot read says why instead of failing silently. */
    readSyncErrorCode: varchar('read_sync_error_code', { length: 64 }),
    /** Consecutive failed synchronizations; drives `readSyncNextAt` backoff. */
    readSyncAttempts: integer('read_sync_attempts').notNull().default(0),
    readSyncNextAt: timestamp('read_sync_next_at', { withTimezone: true }),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_managed_bigbrain_vaults_create_request').on(table.createRequestId),
    uniqueIndex('uq_managed_bigbrain_vaults_connection')
      .on(table.connectionId)
      .where(sql`${table.connectionId} is not null`),
    uniqueIndex('uq_managed_bigbrain_vaults_live_display_name')
      .on(table.displayName)
      .where(sql`${table.state} <> 'deleted'`),
    index('idx_managed_bigbrain_vaults_due').on(table.nextAttemptAt),
    check(
      'managed_bigbrain_vaults_state_check',
      sql`${table.state} in ('requested', 'provisioning', 'ready', 'degraded', 'failed', 'deleting', 'deleted')`
    ),
    check('managed_bigbrain_vaults_read_access_check', sql`${table.readAccess} in ('pending', 'active', 'revoked')`),
    check(
      'managed_bigbrain_vaults_action_check',
      sql`${table.desiredAction} is null or ${table.desiredAction} in ('create', 'rename', 'read-revoke', 'read-reconnect', 'delete')`
    ),
    check('managed_bigbrain_vaults_backup_check', sql`${table.backup} in ('unknown', 'included', 'excluded')`),
    check(
      'managed_bigbrain_vaults_generation_check',
      sql`${table.desiredGeneration} >= 1 and ${table.appliedGeneration} >= 0 and ${table.appliedGeneration} <= ${table.desiredGeneration}`
    ),
  ]
)

/**
 * Secret-free replay ledger for human vault operations: one row per request ID with the hash of
 * what was asked, so a replay is idempotent and a different body under the same ID conflicts.
 * `issuedAt`/`expiresAt` are the immutable owner-link window for owner-invite requests.
 */
export const managedBigbrainOperations = pgTable(
  'managed_bigbrain_operations',
  {
    requestId: uuid('request_id').primaryKey(),
    vaultId: uuid('vault_id')
      .notNull()
      .references(() => managedBigbrainVaults.id, { onDelete: 'cascade' }),
    action: varchar('action', { length: 16 }).notNull(),
    inputHash: varchar('input_hash', { length: 64 }).notNull(),
    expectedGeneration: integer('expected_generation').notNull(),
    generation: integer('generation').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    status: varchar('status', { length: 16 }).notNull().default('accepted'),
    code: varchar('code', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_managed_bigbrain_operations_vault').on(table.vaultId),
    check(
      'managed_bigbrain_operations_action_check',
      sql`${table.action} in ('create', 'rename', 'retry', 'owner-invite', 'read-revoke', 'read-reconnect', 'delete')`
    ),
    check('managed_bigbrain_operations_status_check', sql`${table.status} in ('accepted', 'applied', 'failed')`),
  ]
)

/**
 * The latest delivery the hosted integration relay accepted for a connection and repository, after
 * its revision and authorization checks: live webhook evidence for poll suppression and the poll
 * replay baseline, exactly like a verified direct `webhook_events` row (see GitHubPrWatchPolicy).
 */
export const githubRelayDeliveries = pgTable(
  'github_relay_deliveries',
  {
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => integrationConnections.id, { onDelete: 'cascade' }),
    /** Lowercase `owner/name`. */
    repository: varchar('repository', { length: 200 }).notNull(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.connectionId, table.repository] })]
)

export const integrationOauthStates = pgTable(
  'integration_oauth_states',
  {
    stateHash: varchar('state_hash', { length: 64 }).primaryKey(),
    purpose: text('purpose').notNull().default('integration'),
    linkGeneration: integer('link_generation'),
    localFlowId: uuid('local_flow_id'),
    authority: varchar('authority', { length: 32 }).notNull().default('local'),
    completionHandleHash: varchar('completion_handle_hash', { length: 64 }),
    recoveryExpiresAt: timestamp('recovery_expires_at', { withTimezone: true }),
    providerKey: varchar('provider_key', { length: 64 }).notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    intent: varchar('intent', { length: 16 }).notNull(),
    connectionId: uuid('connection_id').references(() => integrationConnections.id, { onDelete: 'cascade' }),
    expectedMaterialRevision: uuid('expected_material_revision'),
    redirectUri: varchar('redirect_uri', { length: 2048 }).notNull(),
    returnTo: varchar('return_to', { length: 1024 }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_integration_oauth_states_expiry').on(table.expiresAt),
    uniqueIndex('uq_integration_oauth_states_local_flow')
      .on(table.localFlowId)
      .where(sql`${table.localFlowId} is not null`),
    check(
      'integration_oauth_states_purpose_context',
      sql`(${table.purpose} = 'integration' AND ${table.linkGeneration} IS NULL) OR (${table.purpose} = 'github_identity' AND ${table.providerKey} = 'github' AND ${table.intent} = 'connect' AND ${table.linkGeneration} IS NOT NULL AND ${table.linkGeneration} >= 0) OR (${table.purpose} = 'linear_identity' AND ${table.providerKey} = 'linear' AND ${table.intent} = 'connect' AND ${table.linkGeneration} IS NULL)`
    ),
    check('integration_oauth_states_hash_format', sql`${table.stateHash} ~ '^[0-9a-f]{64}$'`),
    check('integration_oauth_states_authority_check', sql`${table.authority} in ('local', 'platform_broker')`),
    check(
      'integration_oauth_states_completion_claim_pair',
      sql`(${table.completionHandleHash} IS NULL) = (${table.recoveryExpiresAt} IS NULL)`
    ),
    check(
      'integration_oauth_states_completion_hash_format',
      sql`${table.completionHandleHash} IS NULL OR ${table.completionHandleHash} ~ '^[0-9a-f]{64}$'`
    ),
    check(
      'integration_oauth_states_authority_flow_check',
      sql`(${table.authority} = 'local' AND ((${table.purpose} IN ('integration', 'linear_identity') AND ${table.localFlowId} IS NULL) OR (${table.purpose} = 'github_identity' AND ${table.localFlowId} IS NOT NULL))) OR (${table.authority} = 'platform_broker' AND ${table.localFlowId} IS NOT NULL)`
    ),
    check(
      'integration_oauth_states_intent_context',
      sql`(${table.intent} = 'connect' AND ${table.connectionId} IS NULL AND ${table.expectedMaterialRevision} IS NULL) OR (${table.intent} = 'reconnect' AND ${table.connectionId} IS NOT NULL AND ${table.expectedMaterialRevision} IS NOT NULL)`
    ),
  ]
)

export const integrationAuthorizationFlowReceipts = pgTable(
  'integration_authorization_flow_receipts',
  {
    localFlowId: uuid('local_flow_id').primaryKey(),
    purpose: text('purpose').notNull().default('integration'),
    linkGeneration: integer('link_generation'),
    providerKey: varchar('provider_key', { length: 64 }).notNull(),
    authority: varchar('authority', { length: 32 }).notNull(),
    intent: varchar('intent', { length: 16 }).notNull(),
    initiatingUserId: uuid('initiating_user_id').notNull(),
    returnTo: varchar('return_to', { length: 1024 }).notNull(),
    completionHandleHash: varchar('completion_handle_hash', { length: 64 }).notNull(),
    adapterVersion: integer('adapter_version'),
    sourceConnectionId: uuid('source_connection_id'),
    sourceMaterialRevision: uuid('source_material_revision'),
    artifactCredentialRef: varchar('artifact_credential_ref', { length: 255 }).notNull().unique(),
    stagingStartedAt: timestamp('staging_started_at', { withTimezone: true }),
    installKind: varchar('install_kind', { length: 32 }),
    installedConnectionId: uuid('installed_connection_id'),
    installedMaterialRevision: uuid('installed_material_revision'),
    installedAt: timestamp('installed_at', { withTimezone: true }),
    identityProofId: uuid('identity_proof_id'),
    identityVerifiedAt: timestamp('identity_verified_at', { withTimezone: true }),
    terminalCode: varchar('terminal_code', { length: 64 }),
    terminalAt: timestamp('terminal_at', { withTimezone: true }),
    revocationRequiredAt: timestamp('revocation_required_at', { withTimezone: true }),
    revocationSettledAt: timestamp('revocation_settled_at', { withTimezone: true }),
    cleanupRequiredAt: timestamp('cleanup_required_at', { withTimezone: true }),
    cleanupSettledAt: timestamp('cleanup_settled_at', { withTimezone: true }),
    recoveryExpiresAt: timestamp('recovery_expires_at', { withTimezone: true }).notNull(),
    retainUntil: timestamp('retain_until', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_integration_auth_receipts_recovery')
      .on(table.recoveryExpiresAt, table.localFlowId)
      .where(sql`${table.installedAt} IS NULL AND ${table.terminalAt} IS NULL`),
    index('idx_integration_auth_receipts_revocation')
      .on(table.revocationRequiredAt, table.localFlowId)
      .where(sql`${table.revocationRequiredAt} IS NOT NULL AND ${table.revocationSettledAt} IS NULL`),
    index('idx_integration_auth_receipts_cleanup')
      .on(table.cleanupRequiredAt, table.localFlowId)
      .where(sql`${table.cleanupRequiredAt} IS NOT NULL AND ${table.cleanupSettledAt} IS NULL`),
    index('idx_integration_auth_receipts_retention').on(table.retainUntil, table.localFlowId),
    check(
      'integration_auth_receipts_purpose_context',
      sql`(${table.purpose} = 'integration' AND ${table.linkGeneration} IS NULL) OR (${table.purpose} = 'github_identity' AND ${table.providerKey} = 'github' AND ${table.intent} = 'connect' AND ${table.linkGeneration} IS NOT NULL AND ${table.linkGeneration} >= 0) OR (${table.purpose} = 'linear_identity' AND ${table.providerKey} = 'linear' AND ${table.intent} = 'connect' AND ${table.linkGeneration} IS NULL)`
    ),
    check(
      'integration_auth_receipts_connection_purpose',
      sql`${table.purpose} = 'integration' OR (${table.installKind} IS NULL AND ${table.installedConnectionId} IS NULL AND ${table.installedMaterialRevision} IS NULL)`
    ),
    check('integration_auth_receipts_authority_check', sql`${table.authority} in ('local', 'platform_broker')`),
    check(
      'integration_auth_receipts_artifact_ref_binding',
      sql`${table.artifactCredentialRef} = '__integration-credential:authorization-flow:' || ${table.localFlowId}::text || ':bearer'`
    ),
    check('integration_auth_receipts_intent_check', sql`${table.intent} in ('connect', 'reconnect')`),
    check('integration_auth_receipts_handle_hash_format', sql`${table.completionHandleHash} ~ '^[0-9a-f]{64}$'`),
    check(
      'integration_auth_receipts_adapter_version_positive',
      sql`${table.adapterVersion} IS NULL OR ${table.adapterVersion} > 0`
    ),
    check(
      'integration_auth_receipts_intent_context',
      sql`(${table.intent} = 'connect' AND ${table.sourceConnectionId} IS NULL AND ${table.sourceMaterialRevision} IS NULL) OR (${table.intent} = 'reconnect' AND ${table.sourceConnectionId} IS NOT NULL AND ${table.sourceMaterialRevision} IS NOT NULL)`
    ),
    check(
      'integration_auth_receipts_terminal_pair',
      sql`(${table.terminalCode} IS NULL) = (${table.terminalAt} IS NULL)`
    ),
    check(
      'integration_auth_receipts_terminal_code_format',
      sql`${table.terminalCode} IS NULL OR ${table.terminalCode} ~ '^[a-z0-9][a-z0-9_-]{0,63}$'`
    ),
    check(
      'integration_auth_receipts_install_kind_check',
      sql`${table.installKind} IS NULL OR ${table.installKind} in ('connect', 'reconnect_same', 'reconnect_distinct')`
    ),
    check(
      'integration_auth_receipts_staging_tuple',
      sql`(${table.stagingStartedAt} IS NULL) = (${table.adapterVersion} IS NULL)`
    ),
    check(
      'integration_auth_receipts_install_tuple',
      sql`(${table.installKind} IS NULL AND ${table.installedConnectionId} IS NULL AND ${table.installedMaterialRevision} IS NULL AND ${table.installedAt} IS NULL) OR (${table.installKind} IS NOT NULL AND ${table.installedConnectionId} IS NOT NULL AND ${table.installedMaterialRevision} IS NOT NULL AND ${table.installedAt} IS NOT NULL AND ${table.stagingStartedAt} IS NOT NULL AND ${table.adapterVersion} IS NOT NULL)`
    ),
    check(
      'integration_auth_receipts_install_intent',
      sql`${table.installKind} IS NULL OR (${table.intent} = 'connect' AND ${table.installKind} = 'connect') OR (${table.intent} = 'reconnect' AND ${table.installKind} in ('reconnect_same', 'reconnect_distinct'))`
    ),
    check(
      'integration_auth_receipts_install_terminal_exclusive',
      sql`${table.terminalAt} IS NULL OR (${table.installedAt} IS NULL AND ${table.identityVerifiedAt} IS NULL)`
    ),
    check(
      'integration_auth_receipts_identity_result',
      sql`(${table.identityProofId} IS NULL AND ${table.identityVerifiedAt} IS NULL) OR (${table.purpose} = 'github_identity' AND ${table.identityProofId} IS NOT NULL AND ${table.identityVerifiedAt} IS NOT NULL AND ${table.stagingStartedAt} IS NOT NULL AND ${table.adapterVersion} IS NOT NULL)`
    ),
    check(
      'integration_auth_receipts_revocation_settlement',
      sql`${table.revocationSettledAt} IS NULL OR (${table.revocationRequiredAt} IS NOT NULL AND ${table.revocationSettledAt} >= ${table.revocationRequiredAt})`
    ),
    check(
      'integration_auth_receipts_cleanup_settlement',
      sql`${table.cleanupSettledAt} IS NULL OR (${table.cleanupRequiredAt} IS NOT NULL AND ${table.cleanupSettledAt} >= ${table.cleanupRequiredAt})`
    ),
    check(
      'integration_auth_receipts_obligation_disposition',
      sql`(${table.revocationRequiredAt} IS NULL AND ${table.cleanupRequiredAt} IS NULL) OR ${table.terminalAt} IS NOT NULL OR ${table.installedAt} IS NOT NULL OR ${table.identityVerifiedAt} IS NOT NULL`
    ),
    check('integration_auth_receipts_retention_window', sql`${table.retainUntil} >= ${table.recoveryExpiresAt}`),
  ]
)

export const integrationDeviceAuthorizations = pgTable(
  'integration_device_authorizations',
  {
    id: uuid('id')
      .primaryKey()
      .references(() => integrationAuthorizationFlowReceipts.localFlowId, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    clientBinding: jsonb('client_binding').notNull(),
    userCode: varchar('user_code', { length: 64 }).notNull(),
    verificationUri: varchar('verification_uri', { length: 2048 }).notNull(),
    encryptedDeviceCode: text('encrypted_device_code'),
    deviceCodeIv: text('device_code_iv'),
    status: varchar('status', { length: 16 }).notNull().default('pending'),
    intervalSeconds: integer('interval_seconds').notNull(),
    nextPollAt: timestamp('next_poll_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    index('idx_integration_device_authorizations_expiry').on(table.expiresAt),
    index('idx_integration_device_authorizations_user').on(table.userId),
    check('integration_device_authorizations_status', sql`${table.status} in ('pending', 'authorized')`),
    check('integration_device_authorizations_interval', sql`${table.intervalSeconds} between 1 and 3600`),
    check(
      'integration_device_authorizations_secret',
      sql`(${table.status} = 'pending' AND ${table.encryptedDeviceCode} IS NOT NULL AND ${table.deviceCodeIv} IS NOT NULL) OR (${table.status} = 'authorized' AND ${table.encryptedDeviceCode} IS NULL AND ${table.deviceCodeIv} IS NULL)`
    ),
  ]
)

export const integrationConnectionAssignments = pgTable(
  'integration_connection_assignments',
  {
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    providerKey: varchar('provider_key', { length: 64 }).notNull(),
    connectionId: uuid('connection_id').notNull(),
    isDefault: boolean('is_default').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.squadId, table.providerKey, table.connectionId] }),
    uniqueIndex('uq_integration_assignments_default')
      .on(table.squadId, table.providerKey)
      .where(sql`${table.isDefault} = true`),
    foreignKey({
      columns: [table.connectionId, table.providerKey],
      foreignColumns: [integrationConnections.id, integrationConnections.providerKey],
      name: 'integration_connection_assignments_connection_provider_fk',
    }).onDelete('cascade'),
    index('idx_integration_connection_assignments_connection').on(table.connectionId, table.squadId),
  ]
)

export const integrationProjectionStates = pgTable(
  'integration_projection_states',
  {
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    providerKey: varchar('provider_key', { length: 64 }).notNull(),
    generation: bigint('generation', { mode: 'bigint' })
      .notNull()
      .default(sql`1`),
    status: integrationProjectionStatusEnum('status').notNull().default('pending'),
    desiredFingerprint: varchar('desired_fingerprint', { length: 64 }),
    appliedFingerprint: varchar('applied_fingerprint', { length: 64 }),
    desiredCredentialRevision: bigint('desired_credential_revision', { mode: 'bigint' }),
    appliedCredentialRevision: bigint('applied_credential_revision', { mode: 'bigint' }),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.squadId, table.providerKey] }),
    index('idx_integration_projection_states_due').on(table.nextAttemptAt, table.leaseExpiresAt),
    check('integration_projection_states_generation_positive', sql`${table.generation} > 0`),
    check(
      'integration_projection_states_lease_pair',
      sql`(${table.leaseToken} IS NULL) = (${table.leaseExpiresAt} IS NULL)`
    ),
  ]
)

export const integrationCredentialCleanupJobs = pgTable(
  'integration_credential_cleanup_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    credentialRef: varchar('credential_ref', { length: 255 })
      .notNull()
      .unique()
      .references(() => secrets.key, { onDelete: 'restrict' }),
    authorizationFlowId: uuid('authorization_flow_id').references(
      () => integrationAuthorizationFlowReceipts.localFlowId,
      { onDelete: 'restrict' }
    ),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_integration_credential_cleanup_due').on(table.nextAttemptAt, table.leaseExpiresAt),
    index('idx_integration_credential_cleanup_flow').on(table.authorizationFlowId),
    check(
      'integration_credential_cleanup_lease_pair',
      sql`(${table.leaseToken} IS NULL) = (${table.leaseExpiresAt} IS NULL)`
    ),
  ]
)

export const integrationRevocationJobs = pgTable(
  'integration_revocation_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    providerKey: varchar('provider_key', { length: 64 }).notNull(),
    adapterVersion: integer('adapter_version').notNull(),
    clientAuthority: varchar('client_authority', { length: 32 }).notNull().default('local'),
    authorizationFlowId: uuid('authorization_flow_id').references(
      () => integrationAuthorizationFlowReceipts.localFlowId,
      { onDelete: 'restrict' }
    ),
    credentialRef: varchar('credential_ref', { length: 255 })
      .notNull()
      .unique('integration_revocation_jobs_credential_ref_unique')
      .references(() => secrets.key, { onDelete: 'restrict' }),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    terminalAt: timestamp('terminal_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_integration_revocation_jobs_due')
      .on(table.nextAttemptAt, table.leaseExpiresAt)
      .where(sql`${table.terminalAt} IS NULL`),
    index('idx_integration_revocation_jobs_flow').on(table.authorizationFlowId),
    check(
      'integration_revocation_jobs_lease_pair',
      sql`(${table.leaseToken} IS NULL) = (${table.leaseExpiresAt} IS NULL)`
    ),
    check(
      'integration_revocation_jobs_client_authority_check',
      sql`${table.clientAuthority} in ('local', 'platform_broker')`
    ),
  ]
)

export const slotPools = pgTable(
  'slot_pools',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    squadId: uuid('squad_id')
      .notNull()
      .references(() => squads.id, { onDelete: 'cascade' }),
    key: varchar('key', { length: 64 }).notNull(),
    capacity: integer('capacity').notNull().default(1),
    claimTimeoutMs: integer('claim_timeout_ms').notNull().default(3_600_000),
    // Optional "how to use" guidance published to every agent prompt in the
    // squad's generated Slot Pools section.
    usage: text('usage'),
    createdBy: varchar('created_by', { length: 255 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    // Disabled pools keep their configuration and history but are not
    // enforced: no admission, no waiters, omitted from agent prompts.
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    // Host-shared pools also draw on their machine host's slot budget, which
    // every host-shared pool of every squad on that machine shares
    // (services/slots/host-budget.ts). Inert where the squad has no machine.
    // New pools are registered host-shared (registerPool); the column default
    // is false so pools that predate the column keep their behavior.
    hostShared: boolean('host_shared').notNull().default(false),
    // A host-shared pool with no cap of its own: its capacity is its machine
    // host's slot budget, read on every claim, so it follows a resized host or
    // a changed budget setting. `capacity` is then only the fallback used where
    // no budget applies (no machine, budgets off, unknown machine size).
    capacityFollowsHost: boolean('capacity_follows_host').notNull().default(false),
    unregisteredAt: timestamp('unregistered_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('idx_slot_pools_active_key_unique')
      .on(table.squadId, table.key)
      .where(sql`${table.unregisteredAt} IS NULL`),
    check('slot_pools_key_format', sql`${table.key} ~ '^[a-z][a-z0-9._-]{0,63}$'`),
    check('slot_pools_capacity_positive', sql`${table.capacity} >= 1`),
    check(
      'slot_pools_claim_timeout_bounds',
      sql`${table.claimTimeoutMs} >= 60000 AND ${table.claimTimeoutMs} <= 86400000`
    ),
    check('slot_pools_usage_length', sql`char_length(${table.usage}) <= 1000`),
  ]
)

export const slotClaims = pgTable(
  'slot_claims',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    poolId: uuid('pool_id')
      .notNull()
      .references(() => slotPools.id, { onDelete: 'restrict' }),
    ownerAgentId: uuid('owner_agent_id').notNull(),
    status: slotClaimStatusEnum('status').notNull().default('active'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    // How often the holder extended it; shown when the pool's line is not moving.
    renewalCount: integer('renewal_count').notNull().default(0),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    terminalReason: varchar('terminal_reason', { length: 64 }),
  },
  (table) => [
    uniqueIndex('idx_slot_claims_active_owner_unique')
      .on(table.poolId, table.ownerAgentId)
      .where(sql`${table.status} = 'active'`),
    index('idx_slot_claims_due').on(table.poolId, table.status, table.expiresAt),
  ]
)

export const slotWaiters = pgTable(
  'slot_waiters',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    poolId: uuid('pool_id')
      .notNull()
      .references(() => slotPools.id, { onDelete: 'restrict' }),
    ownerAgentId: uuid('owner_agent_id').notNull(),
    enqueueSequence: bigint('enqueue_sequence', { mode: 'bigint' })
      .notNull()
      .default(sql`nextval('slot_waiter_enqueue_seq'::regclass)`),
    status: slotWaiterStatusEnum('status').notNull().default('queued'),
    resultingClaimId: uuid('resulting_claim_id').references(() => slotClaims.id, { onDelete: 'restrict' }),
    queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    terminalReason: varchar('terminal_reason', { length: 64 }),
  },
  (table) => [
    uniqueIndex('idx_slot_waiters_queued_owner_unique')
      .on(table.poolId, table.ownerAgentId)
      .where(sql`${table.status} = 'queued'`),
    index('idx_slot_waiters_fifo').on(table.poolId, table.enqueueSequence, table.id),
    // Demand snapshot: an agent's open or last ended subscription. Ended ones are never deleted.
    index('idx_slot_waiters_owner_status_ended').on(table.ownerAgentId, table.status, table.endedAt).concurrently(),
  ]
)

export const slotNotifications = pgTable(
  'slot_notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    poolId: uuid('pool_id')
      .notNull()
      .references(() => slotPools.id, { onDelete: 'restrict' }),
    // granted, expired and expiring notices concern a claim; pool_disabled
    // notices concern the queued waiter that disabling the pool canceled.
    claimId: uuid('claim_id').references(() => slotClaims.id, { onDelete: 'restrict' }),
    waiterId: uuid('waiter_id').references(() => slotWaiters.id, { onDelete: 'restrict' }),
    recipientAgentId: uuid('recipient_agent_id').notNull(),
    kind: slotNotificationKindEnum('kind').notNull(),
    // expiring notices only: the claim expiry this warning concerns. A renewal
    // moves the claim's expiry past it, so delivery drops the stale warning and
    // the renewed window earns its own (see queueSlotExpiryWarnings).
    claimExpiresAt: timestamp('claim_expires_at', { withTimezone: true }),
    idempotencyKey: varchar('idempotency_key', { length: 200 }).notNull().unique(),
    status: slotNotificationStatusEnum('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    claimToken: uuid('claim_token'),
    inboxId: uuid('inbox_id').references(() => inbox.id, { onDelete: 'set null' }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_slot_notifications_due').on(table.status, table.nextAttemptAt, table.claimedAt),
    check('slot_notifications_delivery_claim_pair', sql`(${table.claimedAt} IS NULL) = (${table.claimToken} IS NULL)`),
    // Compared as text so the constraint never depends on the new enum value
    // being committed in the migration that adds it.
    check(
      'slot_notifications_subject',
      sql`(${table.kind}::text = 'pool_disabled' AND ${table.waiterId} IS NOT NULL AND ${table.claimId} IS NULL) OR (${table.kind}::text <> 'pool_disabled' AND ${table.claimId} IS NOT NULL AND ${table.waiterId} IS NULL)`
    ),
  ]
)

export const integrationAuditEvents = pgTable(
  'integration_audit_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    connectionId: uuid('connection_id').references(() => integrationConnections.id, { onDelete: 'set null' }),
    squadId: uuid('squad_id').references(() => squads.id, { onDelete: 'set null' }),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    capability: varchar('capability', { length: 64 }),
    // Literal authenticated principal and content-free target for security-sensitive mutations.
    actorKey: text('actor_key'),
    targetKind: varchar('target_kind', { length: 64 }),
    targetId: text('target_id'),
    action: varchar('action', { length: 64 }).notNull(),
    outcome: varchar('outcome', { length: 32 }).notNull(),
    requestId: uuid('request_id'),
    idempotencyKey: uuid('idempotency_key'),
    recordCount: integer('record_count'),
    byteCount: integer('byte_count'),
    code: varchar('code', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_integration_audit_events_squad_created').on(table.squadId, table.createdAt)]
)

/** Saved Assistant history is independent of a live Realtime connection or delegated agent. */
export const assistantConversations = pgTable(
  'assistant_conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Which assistant this is: the app-wide Assistant, or a page editor bound to one draft. */
    kind: varchar('kind', { length: 20 })
      .$type<import('@ficus/shared').AssistantConversationKind>()
      .notNull()
      .default('assistant'),
    title: text('title').notNull().default('New conversation'),
    // NULL preserves legacy titles without guessing how they were chosen.
    titleSource: text('title_source').$type<'untitled' | 'first-message' | 'assistant' | 'user'>(),
    editor: jsonb('editor').$type<import('@ficus/shared').AssistantEditorState>(),
    /**
     * The review this conversation is about: a flow's human approval wait and its work stream. Both
     * set or both NULL. One conversation per owner and wait; it outlives the wait closing. No FK on
     * the wait: a closed wait may be pruned while the conversation is kept.
     */
    reviewWorkStreamId: uuid('review_work_stream_id').references(() => workStreams.id, { onDelete: 'cascade' }),
    reviewWaitId: uuid('review_wait_id'),
    /** When the owner last read a review conversation's thread; what came after is unread. */
    reviewSeenAt: timestamp('review_seen_at', { withTimezone: true }),
    /** Durable conversation agent. NULL until the owner first opens the agent-backed conversation. */
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    inboxConsumerId: uuid('inbox_consumer_id'),
    inboxConsumerExpiresAt: timestamp('inbox_consumer_expires_at', { withTimezone: true }),
    /** Last allocated assistant_updates.sequence; incremented under the conversation row lock. */
    nextUpdateSequence: integer('next_update_sequence').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_assistant_conversations_owner_updated').on(table.ownerUserId, table.updatedAt),
    uniqueIndex('uq_assistant_conversations_agent').on(table.agentId),
    uniqueIndex('uq_assistant_conversations_owner_review')
      .on(table.ownerUserId, table.reviewWaitId)
      .where(sql`${table.reviewWaitId} IS NOT NULL`),
  ]
)

export const assistantConversationAgents = pgTable(
  'assistant_conversation_agents',
  {
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => assistantConversations.id, { onDelete: 'cascade' }),
    // NULL = the conversation's general helper (system-manager); otherwise the owned consultant for that squad.
    squadId: uuid('squad_id').references(() => squads.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.agentId] }),
    uniqueIndex('uq_assistant_conversation_agents_general')
      .on(table.conversationId)
      .where(sql`${table.squadId} IS NULL`),
    uniqueIndex('uq_assistant_conversation_agents_squad')
      .on(table.conversationId, table.squadId)
      .where(sql`${table.squadId} IS NOT NULL`),
    index('idx_assistant_conversation_agents_agent').on(table.agentId),
  ]
)

export const assistantEntries = pgTable(
  'assistant_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => assistantConversations.id, { onDelete: 'cascade' }),
    clientId: varchar('client_id', { length: 160 }).notNull(),
    position: integer('position').notNull(),
    entry: jsonb('entry').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('assistant_entries_client_key').on(table.conversationId, table.clientId),
    unique('assistant_entries_position').on(table.conversationId, table.position),
  ]
)

/**
 * One delegated Assistant request chain. The ID is the first outgoing inbox request; the current
 * request advances when the user answers. Conversation deletion owns this lifecycle; agents and
 * individual inbox rows never cascade into it.
 */
export const assistantTasks = pgTable(
  'assistant_tasks',
  {
    id: uuid('id').primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => assistantConversations.id, { onDelete: 'cascade' }),
    currentRequestId: uuid('current_request_id').notNull(),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    kind: varchar('kind', { length: 20 }).$type<import('@ficus/shared').AssistantMessageTargetKind>().notNull(),
    squadId: uuid('squad_id').references(() => squads.id, { onDelete: 'set null' }),
    label: text('label').notNull(),
    status: varchar('status', { length: 20 }).$type<import('@ficus/shared').AssistantTaskStatus>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_assistant_tasks_conversation_updated').on(table.conversationId, table.updatedAt, table.id)]
)

/** Durable tracking state for one inbox update delivered to a saved Assistant mailbox. The inbox row owns the body. */
export const assistantUpdates = pgTable(
  'assistant_updates',
  {
    messageId: uuid('message_id')
      .primaryKey()
      .references(() => inbox.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => assistantConversations.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').references(() => assistantTasks.id, { onDelete: 'set null' }),
    requestId: uuid('request_id'),
    sequence: integer('sequence').notNull(),
    reportedStatus: varchar('reported_status', { length: 20 }).$type<import('@ficus/shared').AssistantTaskStatus>(),
    /** Durable inbox delivery to the conversational agent; separate from confirmed consumption. */
    forwardedMessageId: uuid('forwarded_message_id'),
    /** Assistant response that summarized the confirmed update. */
    summarizedMessageId: uuid('summarized_message_id'),
    /** Realtime presented or deliberately interrupted this update. Never implies the human saw it. */
    processedAt: timestamp('processed_at', { withTimezone: true }),
    /** The human acknowledged this update (visible render or explicit mark-read). */
    seenAt: timestamp('seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('assistant_updates_sequence').on(table.conversationId, table.sequence),
    index('idx_assistant_updates_unseen')
      .on(table.conversationId, table.sequence)
      .where(sql`${table.seenAt} IS NULL`),
    index('idx_assistant_updates_unprocessed')
      .on(table.conversationId, table.sequence)
      .where(sql`${table.processedAt} IS NULL`),
  ]
)

// Latest scan, cross-process lease, and durable capacity-alert outbox.
export const storageMonitor = pgTable('storage_monitor', {
  id: text('id').primaryKey(),
  snapshot: jsonb('snapshot').$type<import('@ficus/shared').StorageSnapshot>(),
  requestedAt: timestamp('requested_at', { withTimezone: true }),
  startedAt: timestamp('started_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  leaseId: uuid('lease_id'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  error: text('error'),
  levels: jsonb('levels').$type<Record<string, import('@ficus/shared').StorageWarning>>().notNull().default({}),
  pendingAlerts: jsonb('pending_alerts')
    .$type<Array<{ id: string; warning: import('@ficus/shared').StorageWarning }>>()
    .notNull()
    .default([]),
})

/**
 * Incremental storage scanning (services/storage/scanner.ts). One pass per machine
 * measures every box home in short chunks; its queue lives in storage_scan_items and
 * is deleted when the pass completes. Older passes are pruned to a fixed count.
 */
export const storageScanPasses = pgTable(
  'storage_scan_passes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    machineId: uuid('machine_id').notNull(),
    generation: integer('generation').notNull(),
    status: varchar('status', { length: 16 }).$type<'running' | 'completed'>().notNull().default('running'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    /** Box homes queued when the pass started. */
    homes: integer('homes').notNull().default(0),
    /** Latest host df reading taken during this pass. */
    usedBytes: bigint('used_bytes', { mode: 'number' }),
    totalBytes: bigint('total_bytes', { mode: 'number' }),
    diskMeasuredAt: timestamp('disk_measured_at', { withTimezone: true }),
    /** What the machine's Nix store cleanup last reported, as read during this pass. */
    nixStore: jsonb('nix_store').$type<NixStoreStatus>(),
    /** Fixed classification of the last failed chunk; cleared by the next successful one. */
    lastError: varchar('last_error', { length: 32 }).$type<'ssh_failed' | 'ssh_timeout' | 'scan_failed'>(),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
    /**
     * The machine rests until this time: after each chunk the scanner stays idle at least as long as
     * the chunk ran, across ticks, workers and restarts.
     */
    resumeAt: timestamp('resume_at', { withTimezone: true }),
  },
  (table) => [
    unique('storage_scan_passes_generation').on(table.machineId, table.generation),
    uniqueIndex('idx_storage_scan_passes_running')
      .on(table.machineId)
      .where(sql`${table.status} = 'running'`),
  ]
)

/** The resumable queue of directories for a running pass, with their measurements. */
export const storageScanItems = pgTable(
  'storage_scan_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    passId: uuid('pass_id')
      .notNull()
      .references(() => storageScanPasses.id, { onDelete: 'cascade' }),
    home: text('home').notNull(),
    path: text('path').notNull(),
    /** tree: a directory of the breakdown; total: a split home's total-only measurement (pending, done or failed). */
    kind: varchar('kind', { length: 8 }).$type<'tree' | 'total'>().notNull().default('tree'),
    state: varchar('state', { length: 16 })
      .$type<'pending' | 'solo' | 'split_pending' | 'done' | 'split' | 'failed'>()
      .notNull()
      .default('pending'),
    /** done: inclusive total; split: the directory itself plus its non-directory entries. */
    bytes: bigint('bytes', { mode: 'number' }),
    /** Descendant totals (path -> bytes) within the displayed depth. */
    details: jsonb('details').$type<Record<string, number>>(),
    error: varchar('error', { length: 32 }).$type<'scan_timeout' | 'permission_denied' | 'missing'>(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('storage_scan_items_path').on(table.passId, table.kind, table.path),
    index('idx_storage_scan_items_state').on(table.passId, table.state),
  ]
)

/** Latest completed measurement of each box home, kept across passes. */
export const storageHomeResults = pgTable(
  'storage_home_results',
  {
    machineId: uuid('machine_id').notNull(),
    home: text('home').notNull(),
    generation: integer('generation').notNull(),
    bytes: bigint('bytes', { mode: 'number' }),
    /**
     * True: bytes came from one du of the whole home (hard-linked files counted once). False: the sum
     * of separately measured parts, where a file hard-linked into several counts in each. Null:
     * measured before exactness was recorded (unknown), shown without a marker until re-measured.
     */
    totalExact: boolean('total_exact'),
    status: varchar('status', { length: 16 }).$type<'available' | 'partial' | 'unavailable'>().notNull(),
    errors: jsonb('errors').$type<Array<'scan_timeout' | 'permission_denied'>>().notNull().default([]),
    folder: jsonb('folder').$type<import('@ficus/shared').StorageFolder>().notNull(),
    measuredAt: timestamp('measured_at', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.machineId, table.home] })]
)

/**
 * Bounded history (pruned after 8 days) for growth: subject is a box home path or 'host' (df used).
 * Home samples are written only for exact, complete totals, so growth always compares like with like.
 */
export const storageUsageSamples = pgTable(
  'storage_usage_samples',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    machineId: uuid('machine_id').notNull(),
    subject: text('subject').notNull(),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
    measuredAt: timestamp('measured_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_storage_usage_samples_subject').on(table.machineId, table.subject, table.measuredAt)]
)

// Decision model calls: what was asked, who answered (or that none could), and how fast. The input
// itself is never kept, only its hash; rows older than 30 days are pruned.
export const decisionLog = pgTable(
  'decision_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    purpose: varchar('purpose', { length: 64 }).notNull(),
    outcome: varchar('outcome', { length: 16 }).$type<'answered' | 'unavailable' | 'unconfigured'>().notNull(),
    providerId: varchar('provider_id', { length: 64 }),
    model: varchar('model', { length: 128 }),
    latencyMs: integer('latency_ms').notNull(),
    /** Input tokens the answering provider billed, or an estimate when it didn't say (`costEstimated`). */
    inputTokens: integer('input_tokens'),
    /** What the answer cost, in billionths of a dollar (decision models bill input only). */
    costNanodollars: integer('cost_nanodollars'),
    costEstimated: boolean('cost_estimated').notNull().default(false),
    inputSha256: varchar('input_sha256', { length: 64 }).notNull(),
    answers: jsonb('answers').$type<Record<string, import('@ficus/shared').DecisionAnswer>>(),
    errors: jsonb('errors').$type<Array<{ providerId: string; error: string }>>(),
    /** Where the question came from, e.g. `{ kind: 'github', squadId }`. */
    source: jsonb('source').$type<Record<string, string>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_decision_log_created_at').on(table.createdAt),
    index('idx_decision_log_purpose_created_at').on(table.purpose, table.createdAt),
  ]
)

/**
 * The inference cost ledger: one row per provider call (agent turns, compaction, decisions, Lite tier,
 * transcription, TTS, embeddings, ...), written through `recordInferenceUsage`. No foreign keys: spend
 * must survive deleting the agent, execution, squad or work stream it is attributed to. Rows older than
 * the retention setting are rolled up into `inference_usage_daily` and then pruned.
 * See docs/wiki/inference-usage.md.
 */
export const inferenceUsage = pgTable(
  'inference_usage',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    /** Feature id from INFERENCE_FEATURES, e.g. `agent-turn`, `decision:tool-results`, `lite:reply-suggestions`. */
    feature: varchar('feature', { length: 64 }).notNull(),
    /** pi provider id, service provider (`openai`, `google`) or decision provider kind; null when unknown. */
    provider: varchar('provider', { length: 64 }),
    model: varchar('model', { length: 128 }),
    /** Provider account id, decision provider id, or `openai-services` / `google-cloud` for integration keys. */
    accountId: varchar('account_id', { length: 64 }),
    billing: varchar('billing', { length: 16 })
      .$type<import('@ficus/shared').InferenceBilling>()
      .notNull()
      .default('unknown'),
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }).notNull().default(0),
    cacheWriteTokens: bigint('cache_write_tokens', { mode: 'number' }).notNull().default(0),
    /**
     * The part of `cache_write_tokens` written with one-hour retention (a subset, never added to it).
     * Null when the split is not known: the provider did not report it, or the row predates the column.
     */
    cacheWrite1hTokens: bigint('cache_write_1h_tokens', { mode: 'number' }),
    /** Non-token quantities: `{ audioSeconds, characters, images }`. */
    units: jsonb('units').$type<import('@ficus/shared').InferenceUnits>(),
    /** What was actually billed, in billionths of a dollar. 0 for subscription and self-hosted calls. */
    costNanodollars: bigint('cost_nanodollars', { mode: 'number' }).notNull().default(0),
    /** The same call at list price; null when no price is known. */
    listCostNanodollars: bigint('list_cost_nanodollars', { mode: 'number' }),
    costEstimated: boolean('cost_estimated').notNull().default(false),
    squadId: uuid('squad_id'),
    workStreamId: uuid('work_stream_id'),
    attemptId: integer('attempt_id'),
    stepId: varchar('step_id', { length: 100 }),
    agentId: uuid('agent_id'),
    executionId: uuid('execution_id'),
    parentAgentId: uuid('parent_agent_id'),
    parentExecutionId: uuid('parent_execution_id'),
    /** The human whose action caused the call, when known. */
    userId: uuid('user_id'),
    /** Context such as `{ backfilled, from, purpose, tier, stopReason, rawStopReason, responseId }`. Never prompt text. */
    source: jsonb('source').$type<Record<string, unknown>>(),
    /** Natural key for at-most-once writes (backfill): `exec:<id>`, `decision_log:<id>`, `agent-gap:<id>`. */
    dedupeKey: varchar('dedupe_key', { length: 160 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_inference_usage_occurred_at').on(table.occurredAt),
    index('idx_inference_usage_squad_occurred').on(table.squadId, table.occurredAt),
    index('idx_inference_usage_work_stream_occurred').on(table.workStreamId, table.occurredAt),
    index('idx_inference_usage_agent_occurred').on(table.agentId, table.occurredAt),
    index('idx_inference_usage_execution').on(table.executionId),
    uniqueIndex('idx_inference_usage_dedupe_key')
      .on(table.dedupeKey)
      .where(sql`${table.dedupeKey} IS NOT NULL`),
    check('inference_usage_billing_valid', sql`${table.billing} IN ('api', 'subscription', 'self-hosted', 'unknown')`),
  ]
)

/**
 * Daily totals of `inference_usage`, kept indefinitely so long-range charts survive pruning. Rebuilt per
 * whole UTC day (delete the day, insert its GROUP BY), so there is no unique index. Spend queries read
 * detail rows inside the retention window and these rows before it, never both for one day.
 */
export const inferenceUsageDaily = pgTable(
  'inference_usage_daily',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    day: date('day', { mode: 'string' }).notNull(),
    feature: varchar('feature', { length: 64 }).notNull(),
    provider: varchar('provider', { length: 64 }),
    model: varchar('model', { length: 128 }),
    accountId: varchar('account_id', { length: 64 }),
    billing: varchar('billing', { length: 16 }).$type<import('@ficus/shared').InferenceBilling>().notNull(),
    squadId: uuid('squad_id'),
    workStreamId: uuid('work_stream_id'),
    agentId: uuid('agent_id'),
    userId: uuid('user_id'),
    calls: integer('calls').notNull().default(0),
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }).notNull().default(0),
    cacheWriteTokens: bigint('cache_write_tokens', { mode: 'number' }).notNull().default(0),
    /** Sum of the known one-hour parts of `cache_write_tokens`. */
    cacheWrite1hTokens: bigint('cache_write_1h_tokens', { mode: 'number' }).notNull().default(0),
    /**
     * The `cache_write_tokens` of calls whose one-hour part is known. The rest have an unknown split, so
     * the default of 0 is right for days rolled up before the split was recorded.
     */
    cacheWriteSplitTokens: bigint('cache_write_split_tokens', { mode: 'number' }).notNull().default(0),
    costNanodollars: bigint('cost_nanodollars', { mode: 'number' }).notNull().default(0),
    /** Sum of the known list costs. */
    listCostNanodollars: bigint('list_cost_nanodollars', { mode: 'number' }).notNull().default(0),
    /** Calls without a known list price. */
    listUnknownCalls: integer('list_unknown_calls').notNull().default(0),
    estimatedCalls: integer('estimated_calls').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_inference_usage_daily_day').on(table.day),
    index('idx_inference_usage_daily_squad_day').on(table.squadId, table.day),
    index('idx_inference_usage_daily_work_stream_day').on(table.workStreamId, table.day),
    index('idx_inference_usage_daily_agent_day').on(table.agentId, table.day),
  ]
)

/**
 * A user's correction of a decision (a routing pill change, a composer mode override, "Wrong
 * squad?"), saved as a candidate eval case for `bun run decisions:eval --inbox`. Opt-in, off by
 * default, and never on hosted tenants: it holds what someone actually typed, so it stays on this
 * instance unless a developer accepts it into an eval's cases.
 */
export const decisionEvalCandidates = pgTable(
  'decision_eval_candidates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The eval it is a case for, e.g. `composer-delivery`. */
    evalName: varchar('eval_name', { length: 64 }).notNull(),
    purpose: varchar('purpose', { length: 64 }).notNull(),
    request: jsonb('request').$type<import('@ficus/shared').DecisionRequest>().notNull(),
    /** What the eval's rule needs besides the answers (e.g. routing's option keys). */
    context: jsonb('context'),
    /** What the user said was right: `{ expect }` or `{ accept: [...] }`, in the eval's outcome terms. */
    expected: jsonb('expected').$type<{ expect?: unknown; accept?: unknown[] }>().notNull(),
    /** What the model had answered, when known. */
    modelAnswers: jsonb('model_answers').$type<Record<string, import('@ficus/shared').DecisionAnswer>>(),
    /** A one-line preview for the inbox. */
    summary: text('summary').notNull(),
    source: jsonb('source').$type<Record<string, string>>(),
    status: varchar('status', { length: 16 }).$type<'new' | 'accepted' | 'dismissed'>().notNull().default('new'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_decision_eval_candidates_status_created_at').on(table.status, table.createdAt)]
)

// A personal Stream connection. The random id routes webhooks, the encrypted signing key authenticates them.
export const streamLinks = pgTable('stream_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  signingKey: text('signing_key'),
  grant: text('grant'),
  pendingGrant: text('pending_grant'),
  conversationId: uuid('conversation_id').notNull().defaultRandom(),
  paperId: uuid('paper_id').references(() => deviceTokens.id, { onDelete: 'set null' }),
  view: jsonb('view').$type<import('../services/stream-ring/protocol').PaperView>(),
  viewUntil: timestamp('view_until', { withTimezone: true }),
  problem: text('problem'),
  lastReceived: timestamp('last_received', { withTimezone: true }),
  lastDelivered: timestamp('last_delivered', { withTimezone: true }),
})

// One receipt per interaction. Retain only addressed requests. A draft is never an Assistant message.
export const streamTurns = pgTable(
  'stream_turns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    linkId: uuid('link_id')
      .notNull()
      .references(() => streamLinks.id, { onDelete: 'cascade' }),
    interaction: text('interaction').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    phase: text('phase').$type<'queued' | 'waiting' | 'ready' | 'writing' | 'done' | 'failed' | 'draft'>().notNull(),
    request: text('request').notNull(),
    view: jsonb('view').$type<import('../services/stream-ring/protocol').PaperView>(),
    paperId: uuid('paper_id'),
    seen: boolean('seen').notNull().default(false),
    agentId: uuid('agent_id'),
    answer: text('answer'),
    due: timestamp('due', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.linkId, t.interaction), index('stream_turn_due').on(t.phase, t.due)]
)
