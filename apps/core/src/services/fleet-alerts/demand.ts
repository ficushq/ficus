import {
  activeWorkflowAttempts,
  type WorkflowRun,
  type InboxMessageSenderType,
  LIVE_AGENT_STATUSES,
} from '@ficus/shared'
import { sql, type SQL } from 'drizzle-orm'
import { inbox } from '../../db/schema'
import { isInboxMessageWakeEligible } from '../../entities/InboxMessage'
import { liveMonitorCondition } from '../monitors/live-monitors'
import { getStreamDemandClocks, type StreamDemandRoute } from './scoped-progress'
import { awaitsCodeHostDelivery } from '../workflows/delivery-state'
import { borrowedWorkflowActorIdsSql, currentWorkflowActorIdsSql } from '../workflows/membership-sql'
import { currentWorkStreamRouting } from '../workflows/current-routing'
import {
  FLOW_MESSAGE_FIELDS,
  FLOW_MESSAGE_METADATA_FIELDS,
  type FlowMessage,
  type FlowMessageMetadata,
} from '../workflows/flow-message'
import { agentsOfParkedFlowsSql, heldByParkedStreamSql } from '../work-streams/parked-crew'
import { judgeLiveRuns, type LiveRuns } from './live-runs'
import { findOverdueToolCalls, readSavedSteps } from './overdue-tool-calls'
import { SnapshotTimeLimit } from './snapshot-time-limit'
import { FOREGROUND_PROGRESS_WINDOW_MS, stalledWorkBefore, type StalledWork, type UnlistedWork } from './stalled-work'

export { FOREGROUND_PROGRESS_WINDOW_MS }

export interface SquadDemandSnapshot {
  count: number
  firstDemandAt: Date | null
  /**
   * Earliest unserved demand after execution-specific progress and admission
   * gates have been checked. When present, unrelated squad run starts must not
   * reset this clock. Aggregate-only callers can omit it.
   */
  unservedSince?: Date | null
  /** Present only when every demand item has a known executable agent route. */
  agentIds?: string[]
  /** The agents and streams without progress for the whole foreground window, longest first. */
  stalled?: StalledWork[]
  /** Counted items that `stalled` does not contain. */
  unlisted?: UnlistedWork
}

const liveAgentStatusSql = sql.join(
  [...LIVE_AGENT_STATUSES].map((status) => sql`${status}`),
  sql`, `
)

/** Freshness window for managed local apps and their owners' check-ins. */
export const SUPERVISED_ACTIVITY_WINDOW_MS = 2 * 60 * 60_000

interface StreamDemand {
  id: string
  flowCreatedAt?: string
  flowVersion?: number
  createdAt: string
  lastAdmittedAt?: string | null
  metadata: unknown
  participants: string[]
  busy: boolean
  waits: Array<{ id?: string; flowAttemptId: number | null }>
  state: WorkflowRun | null
  attemptAgents: Record<string, string>
  /**
   * Owned stream agents whose supervised
   * background work has a recent health confirmation: a running monitor
   * confirmed alive by its supervisor, or a running managed
   * local app the agent created in the stream's squad while the agent ran recently.
   */
  supervisingAgents?: string[]
}

interface RunnableStreamRoute {
  agentId?: string
  attemptId?: number
  stepId?: string
  deliveryVersion?: number
  responseRequestId?: string
}

/** Match workflow dispatch: a blocked branch must not hide a runnable sibling. */
function runnableStreamRoutes(stream: StreamDemand): RunnableStreamRoute[] {
  if (stream.waits.some((wait) => wait.flowAttemptId == null)) return []
  const supervising = new Set(stream.supervisingAgents ?? [])
  if (!stream.state)
    return !stream.busy && stream.waits.length === 0 && supervising.size === 0
      ? stream.participants.map((agentId) => ({ agentId }))
      : []
  if (stream.state.status === 'completion-ready') {
    const delivery = currentWorkStreamRouting(
      { id: stream.id, status: 'active' },
      {
        activated: true,
        version: stream.flowVersion ?? stream.state.version,
        state: stream.state,
        attemptAgents: stream.attemptAgents,
      },
      stream.waits.map((wait, index) => ({ id: wait.id ?? String(index), flowAttemptId: wait.flowAttemptId })),
      { awaitsExternalDelivery: awaitsCodeHostDelivery(stream.state, stream.metadata) }
    )?.delivery
    return delivery?.state === 'actionable' &&
      stream.participants.includes(delivery.agentId) &&
      !supervising.has(delivery.agentId)
      ? [
          {
            agentId: delivery.agentId,
            attemptId: delivery.attemptId,
            stepId: delivery.stepId,
            deliveryVersion: delivery.version,
          },
        ]
      : []
  }
  if (stream.state.status !== 'running') return []
  return activeWorkflowAttempts(stream.state).flatMap((attempt) => {
    const step = attempt.step ?? stream.state!.definition.steps.find((step) => step.id === attempt.stepId)
    const attemptAgent = stream.attemptAgents[String(attempt.id)]
    if (step?.kind !== 'agent' || stream.waits.some((wait) => wait.flowAttemptId === attempt.id)) return []
    let owners: Array<string | undefined>
    if (attemptAgent) {
      owners = stream.participants.includes(attemptAgent) && !supervising.has(attemptAgent) ? [attemptAgent] : []
    } else {
      // No pinned owner: retain the stream-level busy fallback, then use only
      // its own available participants (or the unassigned routing demand).
      owners = stream.busy ? [] : stream.participants.length ? stream.participants : [undefined]
    }
    return owners.map((agentId) => ({
      agentId,
      attemptId: attempt.id,
      stepId: attempt.stepId,
      responseRequestId: attempt.responseAssignment?.requestId,
    }))
  })
}

export function hasRunnableStreamDemand(stream: StreamDemand): boolean {
  return runnableStreamRoutes(stream).length > 0
}

interface InboxDemand extends FlowMessage {
  id: string
  recipientId: string
  senderType: InboxMessageSenderType
  metadata: FlowMessageMetadata & { wakeEligible?: unknown }
  createdAt: string
  agentStatus: string
  readyAt?: string
}

interface DemandRow extends Record<string, unknown> {
  squadId: string
  count: number | string
  firstDemandAt: Date | string | null
  unservedSince: Date | string | null
  streams: StreamDemand[] | null
  agentIds: string[] | null
  agentDemand: Array<{ agentId: string; since: string }> | null
  unknownRoutes: boolean
  messages: InboxDemand[] | null
}

/** The text as a UUID, or null when it is none, so a comparison can use the index of a UUID column. */
function uuidOrNullSql(text: SQL): SQL {
  return sql`(CASE WHEN ${text} ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    THEN (${text})::uuid END)`
}

/**
 * What the delivery rules read of the undelivered row `message` ({@link FlowMessage}), and whether it wakes
 * a dormant agent. A metadata field the row does not have stays absent, because the rules tell that from a
 * stored null. Never the content.
 */
const flowMessageSql = sql`jsonb_build_object(${sql.join(
  FLOW_MESSAGE_FIELDS.map((field) => sql`${sql.raw(`'${field}'`)}, message.${sql.identifier(inbox[field].name)}`),
  sql`, `
)}, 'metadata', COALESCE((
  SELECT jsonb_object_agg(field.key, field.value)
  FROM jsonb_each(CASE WHEN jsonb_typeof(message.metadata) = 'object' THEN message.metadata END) AS field
  WHERE field.key IN (${sql.join(
    [...FLOW_MESSAGE_METADATA_FIELDS, 'wakeEligible'].map((field) => sql.raw(`'${field}'`)),
    sql`, `
  )})), '{}'::jsonb))`

/** Whether the delivery rule of the undelivered row `message` holds it while its stream or attempt has an open wait. */
const heldByWaitSql = sql`(message.metadata->>'source'
    IN ('workflow', 'work-stream-continuation', 'work-stream-stack', 'delivery-readiness')
  OR (message.metadata->>'source' = 'workflow-wait-resolution' AND message.metadata->>'recoveryId' IS NOT NULL))`

/**
 * The active squad with this ID, as a LATERAL item. Joined to `active_squads` directly, Postgres may start
 * from the squads, when it expects only one, and read the open work again for each of them.
 */
function activeSquadSql(squadId: SQL): SQL {
  return sql`(SELECT id, manager_agent_id FROM active_squads WHERE id = ${squadId} OFFSET 0)`
}

/**
 * The base read of the snapshot. It runs every minute, so its work must follow the active streams and
 * unfinished work, not the agents, executions and messages a squad has collected, nor the number of squads.
 * Every step therefore starts from such rows and looks agents and squads up by ID. `OFFSET 0` keeps Postgres
 * from turning a lookup into a join, which could read a whole table or repeat the earlier steps. What the
 * last step joins to each squad is `MATERIALIZED` for the same reason: it is read once, however often it is
 * joined.
 */
export function squadDemandQuery(input: {
  now: Date
  /** Running executions that are at work without a recent saved step. */
  atWork?: ReadonlySet<string>
}): SQL {
  const now = input.now.toISOString()
  const progressCutoff = new Date(input.now.getTime() - FOREGROUND_PROGRESS_WINDOW_MS).toISOString()
  const activityCutoff = new Date(input.now.getTime() - SUPERVISED_ACTIVITY_WINDOW_MS).toISOString()
  // Only an agent of an active squad has a readmission clock.
  const slotReadyAt = (agentId: SQL) => sql`(SELECT MAX(waiter.ended_at)
    FROM slot_waiters AS waiter
    CROSS JOIN LATERAL (SELECT squad_id FROM active_squad_pools WHERE id = waiter.pool_id OFFSET 0) AS pool
    JOIN agents AS owner ON owner.id = waiter.owner_agent_id AND owner.squad_id = pool.squad_id
    WHERE waiter.owner_agent_id = ${agentId}
      AND waiter.status IN ('granted', 'canceled') AND waiter.ended_at <= ${now}::timestamptz)`
  const scheduleTargetId = sql`(CASE WHEN schedule.action->'target'->>'type' = 'agent'
    THEN ${uuidOrNullSql(sql`schedule.action->'target'->>'agentId'`)} ELSE squad.manager_agent_id END)`
  return sql`
    WITH active_squads AS (
      SELECT id, manager_agent_id
      FROM squads
      WHERE status = 'active'
        AND NOT EXISTS (
          SELECT 1
          FROM instance_maintenance_state AS maintenance
          WHERE maintenance.id = 'global'
            AND (
              maintenance.admin_hold = true
              OR maintenance.platform_lease_expires_at > ${now}::timestamptz
            )
        )
    ), active_squad_pools AS MATERIALIZED (
      SELECT pool.id, pool.squad_id
      FROM slot_pools AS pool
      CROSS JOIN LATERAL ${activeSquadSql(sql`pool.squad_id`)} AS squad
    ), paused_agents AS MATERIALIZED (
      -- From the few paused streams to their agents, never from every agent to the streams.
      SELECT DISTINCT member.agent_id AS id
      FROM work_streams AS stream
      LEFT JOIN LATERAL (
        SELECT run.state, run.attempt_agents FROM work_stream_flow_runs AS run
        WHERE run.work_stream_id = stream.id AND run.activated OFFSET 0
      ) AS flow ON true
      CROSS JOIN LATERAL unnest(stream.agent_ids) AS member(agent_id)
      WHERE stream.status IN ('active', 'queued') AND stream.pause IS NOT NULL
        AND member.agent_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM (${borrowedWorkflowActorIdsSql(sql`flow`)}) AS borrowed(agent_id)
          WHERE borrowed.agent_id = member.agent_id::text)
    ), parked_agents AS MATERIALIZED (
      ${agentsOfParkedFlowsSql()}
    ), progressing_executions AS (
      -- An actual claimed start gives a bounded grace period. Afterwards only
      -- persisted assistant steps belonging to THIS execution prove progress,
      -- or its own live session (live-runs.ts).
      -- Lease/worker heartbeats, inbox traffic and box activity are not progress.
      SELECT execution.id, execution.agent_id
      FROM executions AS execution
      CROSS JOIN LATERAL (SELECT squad_id FROM agents WHERE id = execution.agent_id OFFSET 0) AS owner
      CROSS JOIN LATERAL ${activeSquadSql(sql`owner.squad_id`)} AS squad
      WHERE execution.status IN ('running', 'stopping')
        AND execution.run_started_at IS NOT NULL
        AND execution.run_started_at <= ${now}::timestamptz
        AND (execution.run_started_at > ${progressCutoff}::timestamptz
          OR execution.id = ANY(${`{${[...(input.atWork ?? [])].join(',')}}`}::uuid[]) OR EXISTS (
          SELECT 1 FROM messages AS message
          WHERE message.agent_id = execution.agent_id AND message.role = 'assistant'
            AND message.metadata->>'executionId' = execution.id::text
            AND message.created_at > ${progressCutoff}::timestamptz
            AND message.created_at <= ${now}::timestamptz
            AND message.created_at >= execution.run_started_at
          OFFSET 0
        ))
    ), waiting_agents AS MATERIALIZED (
      SELECT DISTINCT agent_id FROM executions
      WHERE status IN ('queued', 'waiting-maintenance', 'waiting-sandbox')
    ), eligible_inbox AS (
      SELECT message.*, agent.squad_id, agent.status AS agent_status
      FROM inbox AS message
      -- Cast the text side, not agents.id: a cast on the indexed side makes
      -- this unsargable and forces a sequential scan of the agents table.
      -- The guard keeps a recipient that is not an agent ID from raising.
      CROSS JOIN LATERAL (
        SELECT id, squad_id, status, pending_dormancy_at FROM agents
        WHERE id = ${uuidOrNullSql(sql`message.recipient_id`)} OFFSET 0
      ) AS agent
      CROSS JOIN LATERAL ${activeSquadSql(sql`agent.squad_id`)} AS squad
      WHERE message.recipient_type = 'agent'
        AND message.read_at IS NULL
        AND message.delivered_at IS NULL
        -- Delivery leaves terminated recipients' inbox history untouched.
        -- Those messages cannot run, just like their queued executions above.
        AND agent.status <> 'terminated'
        AND NOT EXISTS (SELECT 1 FROM paused_agents WHERE id = agent.id)
        AND agent.pending_dormancy_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM progressing_executions WHERE agent_id = agent.id)
        -- Observer delivery is informational and never starts an execution.
        AND message.metadata->>'source' IS DISTINCT FROM 'work-stream-observer'
        -- Only the answer-delivery protocol delivers an answer row; ordinary inbox
        -- delivery skips it. The row is executable only while that protocol still
        -- owes delivery. A terminal failure (a superseded attempt or exhausted
        -- retries) is never picked up again; its own failure alert and the Action
        -- Center retry cover it, so it is not a stalled worker.
        AND (message.metadata->>'source' IS DISTINCT FROM 'agent-question-answer' OR EXISTS (
          SELECT 1 FROM agent_questions AS question
          WHERE question.id = ${uuidOrNullSql(sql`message.metadata->>'questionId'`)}
            AND question.agent_id = agent.id
            AND question.status = 'answered'
            AND question.answer_delivery_status IN ('pending', 'delivering')
          OFFSET 0))
    ), unresolved_schedules AS MATERIALIZED (
      -- Schedules whose last work stream is still open, collected once and only when a due schedule asks.
      SELECT DISTINCT metadata->>'scheduleId' AS schedule_id
      FROM work_streams
      WHERE status IN ('active', 'queued') AND metadata->>'scheduleId' IS NOT NULL
    ), demand AS (
      SELECT agent.squad_id, execution.started_at AS demanded_at, agent.id AS agent_id,
        GREATEST(execution.started_at, ${slotReadyAt(sql`agent.id`)},
          -- Requeue retains the original creation timestamp. Only this exact
          -- execution's real service (not another turn's activity) moves it.
          CASE WHEN execution.run_started_at <= ${now}::timestamptz THEN GREATEST(execution.run_started_at,
            (SELECT message.created_at FROM messages AS message
              WHERE message.agent_id = execution.agent_id AND message.role = 'assistant'
                AND message.metadata->>'executionId' = execution.id::text
                AND message.created_at >= execution.run_started_at AND message.created_at <= ${now}::timestamptz
              ORDER BY message.created_at DESC LIMIT 1)) END) AS unserved_since
      FROM executions AS execution
      CROSS JOIN LATERAL (
        SELECT id, squad_id, status, pending_dormancy_at FROM agents WHERE id = execution.agent_id OFFSET 0
      ) AS agent
      CROSS JOIN LATERAL ${activeSquadSql(sql`agent.squad_id`)} AS squad
      WHERE execution.status = 'queued'
        AND (execution.startup_retry_at IS NULL OR execution.startup_retry_at <= ${now}::timestamptz)
        -- Match pickup's lifecycle gates, not merely the existence of a row.
        AND agent.status <> 'terminated'
        AND agent.pending_dormancy_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM progressing_executions WHERE agent_id = agent.id)
        AND (agent.status <> 'dormant' OR execution.wake_eligible)
        AND NOT EXISTS (SELECT 1 FROM paused_agents WHERE id = agent.id)
        -- Pickup holds these for a parked work stream until admission; only a person's chat runs.
        AND NOT ${heldByParkedStreamSql({ id: sql`execution.id`, startedByPersonChat: sql`execution.started_by_person_chat`, agentId: sql`agent.id`, boundToParkedFlow: sql`agent.id IN (SELECT id FROM parked_agents)` })}

      UNION ALL

      SELECT CASE
          WHEN schedule.scope_type = 'agent' THEN scoped_agent.squad_id
          ELSE schedule.scope_id
        END AS squad_id,
        schedule.next_trigger_at AS demanded_at, NULL::uuid AS agent_id,
        GREATEST(schedule.next_trigger_at, CASE WHEN schedule.action->>'type' = 'inbox_message'
          THEN ${slotReadyAt(scheduleTargetId)} END) AS unserved_since
      FROM schedules AS schedule
      LEFT JOIN LATERAL (
        SELECT squad_id, status FROM agents
        WHERE schedule.scope_type = 'agent' AND id = schedule.scope_id OFFSET 0
      ) AS scoped_agent ON true
      CROSS JOIN LATERAL ${activeSquadSql(sql`CASE
        WHEN schedule.scope_type = 'agent' THEN scoped_agent.squad_id
        ELSE schedule.scope_id
      END`)} AS squad
      WHERE schedule.enabled = true
        AND schedule.next_trigger_at IS NOT NULL
        AND schedule.next_trigger_at <= ${now}::timestamptz
        AND (schedule.scope_type <> 'agent' OR scoped_agent.status::text IN (${liveAgentStatusSql}))
        -- Match schedule lifecycle/reference gates: unavailable inbox targets
        -- cannot create executable work even before lifecycle reconciliation.
        AND (schedule.action->>'type' <> 'inbox_message' OR EXISTS (
          SELECT 1 FROM agents AS target
          WHERE target.status::text IN (${liveAgentStatusSql})
            AND target.pending_dormancy_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM progressing_executions WHERE agent_id = target.id)
            AND NOT EXISTS (SELECT 1 FROM paused_agents WHERE id = target.id)
            AND target.id = ${scheduleTargetId}
          OFFSET 0
        ))
        AND (
          (schedule.scope_type = 'agent' AND schedule.action->>'type' = 'inbox_message')
          OR
          (schedule.scope_type = 'squad' AND schedule.action->>'type' IN ('inbox_message', 'spawn_agent', 'create_work_stream'))
        )
        AND NOT (
          (
            schedule.action->>'type' = 'create_work_stream'
            OR (
              schedule.action->>'type' = 'spawn_agent'
              AND schedule.action->'workStream' IS NOT NULL
              AND schedule.action->'workStream' <> 'null'::jsonb
            )
          )
          AND schedule.schedule->>'skipIfUnresolved' IS DISTINCT FROM 'false'
          AND EXISTS (SELECT 1 FROM unresolved_schedules WHERE schedule_id = schedule.id::text)
        )

    ), aggregate_demand AS MATERIALIZED (
      SELECT squad_id, count(*)::integer AS count, min(demanded_at) AS first_demand_at, min(unserved_since) AS unserved_since,
        array_agg(DISTINCT agent_id) FILTER (WHERE agent_id IS NOT NULL) AS agent_ids,
        jsonb_agg(jsonb_build_object('agentId', agent_id, 'since', unserved_since)) FILTER (WHERE agent_id IS NOT NULL) AS agent_demand,
        bool_or(agent_id IS NULL) AS unknown_routes
      FROM demand
      GROUP BY squad_id
    )
    , active_streams AS MATERIALIZED (
      SELECT stream.id, stream.squad_id, stream.agent_ids, stream.created_at, stream.last_admitted_at, stream.metadata,
        flow.created_at AS flow_created_at, flow.version, flow.activated, flow.state, flow.attempt_agents
      FROM work_streams AS stream
      CROSS JOIN LATERAL ${activeSquadSql(sql`stream.squad_id`)} AS squad
      LEFT JOIN LATERAL (
        SELECT * FROM work_stream_flow_runs WHERE work_stream_id = stream.id OFFSET 0
      ) AS flow ON true
      WHERE stream.status = 'active' AND stream.pause IS NULL
    ), supervised_app_owners AS MATERIALIZED (
      SELECT DISTINCT app.created_by_agent_id AS agent_id, app.squad_id
      FROM local_deployments AS app
      WHERE app.archived_at IS NULL AND app.mode = 'managed' AND app.status = 'running'
        AND app.created_by_agent_id IS NOT NULL
        -- An app has no output signal here, so it counts only while it
        -- recently (re)started or its owner recently checked in.
        AND (app.updated_at >= ${activityCutoff}::timestamptz OR EXISTS (
          SELECT 1 FROM executions AS execution
          WHERE execution.agent_id = app.created_by_agent_id
            AND execution.run_started_at >= ${activityCutoff}::timestamptz
            AND execution.run_started_at <= ${now}::timestamptz
          OFFSET 0))
    ), stream_crew AS MATERIALIZED (
      -- The agents each stream lists or its flow currently holds, looked up by ID. Squads keep every
      -- agent they ever had, so nothing here may start from the squad's agents.
      SELECT stream.id AS stream_id, agent.id AS agent_id,
        agent.id IN (SELECT agent_id FROM waiting_agents) AS waiting,
        agent.id IN (SELECT agent_id FROM progressing_executions) AS progressing,
        agent.pending_dormancy_at IS NULL AND agent.status::text IN (${liveAgentStatusSql})
          AND agent.id NOT IN (SELECT id FROM paused_agents) AS available,
        -- Idle agents whose background work is supervised. Monitor process
        -- confirmation is independent of stdout; local apps retain their existing
        -- status/owner freshness policy.
        (
          -- Shared with the work-stream idle nudge: recent process
          -- confirmation, not stdout or a stale status row.
          EXISTS (SELECT 1 FROM monitors
            WHERE monitors.agent_id = agent.id AND ${liveMonitorCondition(input.now)} OFFSET 0)
          OR (agent.id, stream.squad_id) IN (SELECT agent_id, squad_id FROM supervised_app_owners)
        ) AND NOT (COALESCE(stream.activated, false) AND agent.id::text IN (${borrowedWorkflowActorIdsSql(sql`stream`)}))
          AS supervising
      FROM active_streams AS stream
      CROSS JOIN LATERAL (
        SELECT unnest(stream.agent_ids)
        UNION
        SELECT ${uuidOrNullSql(sql`actor.agent_id`)}
        FROM (${currentWorkflowActorIdsSql(sql`stream`)}) AS actor(agent_id)
        WHERE stream.activated
      ) AS member(agent_id)
      CROSS JOIN LATERAL (
        SELECT id, status, pending_dormancy_at FROM agents
        WHERE id = member.agent_id AND squad_id = stream.squad_id OFFSET 0
      ) AS agent
    ), stream_crews AS (
      SELECT stream_id, bool_or(waiting OR progressing) AS busy,
        jsonb_agg(agent_id ORDER BY agent_id) FILTER (WHERE supervising) AS supervising_agents,
        jsonb_agg(agent_id ORDER BY agent_id) FILTER (WHERE available AND NOT waiting) AS participants
      FROM stream_crew
      GROUP BY stream_id
    ), squad_streams AS MATERIALIZED (
      SELECT stream.squad_id, jsonb_agg(jsonb_build_object(
        'id', stream.id, 'createdAt', stream.created_at, 'lastAdmittedAt', stream.last_admitted_at, 'flowCreatedAt', stream.flow_created_at,
        'flowVersion', stream.version, 'metadata', stream.metadata,
        'busy', COALESCE(crew.busy, false),
        'state', CASE WHEN stream.activated THEN stream.state ELSE NULL END,
        'attemptAgents', COALESCE(stream.attempt_agents, '{}'::jsonb),
        'waits', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', wait.id, 'flowAttemptId', wait.flow_attempt_id)), '[]'::jsonb)
          FROM work_stream_waits AS wait WHERE wait.work_stream_id = stream.id AND wait.closed_at IS NULL),
        'supervisingAgents', COALESCE(crew.supervising_agents, '[]'::jsonb),
        'participants', COALESCE(crew.participants, '[]'::jsonb)
      )) AS streams
      FROM active_streams AS stream
      LEFT JOIN stream_crews AS crew ON crew.stream_id = stream.id
      GROUP BY stream.squad_id
    ), squad_messages AS MATERIALIZED (
      SELECT message.squad_id, jsonb_agg(${flowMessageSql} || jsonb_build_object(
        'createdAt', message.created_at, 'readyAt', GREATEST(
          ${slotReadyAt(sql`message.recipient_id::uuid`)},
          -- Old mail that a wait or a parked stream held back becomes newly executable
          -- when that ends. Independent mail and answer/control delivery never borrow
          -- these clocks. Any wait of the stream holds a readiness notice.
          CASE WHEN ${heldByWaitSql} THEN (
            SELECT MAX(wait.closed_at) FROM work_stream_waits AS wait
            WHERE wait.work_stream_id = ${uuidOrNullSql(sql`message.metadata->>'workStreamId'`)}
              AND (wait.flow_attempt_id IS NULL OR wait.flow_attempt_id::text = message.metadata->>'attemptId'
                OR message.metadata->>'source' = 'delivery-readiness')
              AND wait.closed_at <= ${now}::timestamptz
          ) END,
          CASE WHEN ${heldByWaitSql} OR message.metadata->>'source' IN ('merge-review-approval', 'merge-finish') THEN (
            SELECT stream.last_admitted_at FROM work_streams AS stream
            WHERE stream.id = ${uuidOrNullSql(sql`message.metadata->>'workStreamId'`)}
              AND stream.last_admitted_at <= ${now}::timestamptz
          ) END),
        'agentStatus', message.agent_status)) AS messages
      FROM eligible_inbox AS message
      GROUP BY message.squad_id
    )
    SELECT squad.id AS "squadId",
      COALESCE(aggregate.count, 0)::integer AS count,
      aggregate.first_demand_at AS "firstDemandAt", aggregate.unserved_since AS "unservedSince",
      aggregate.agent_ids AS "agentIds", aggregate.agent_demand AS "agentDemand", COALESCE(aggregate.unknown_routes, false) AS "unknownRoutes",
      messages.messages, streams.streams
    FROM active_squads AS squad
    LEFT JOIN aggregate_demand AS aggregate ON aggregate.squad_id = squad.id
    LEFT JOIN squad_messages AS messages ON messages.squad_id = squad.id
    LEFT JOIN squad_streams AS streams ON streams.squad_id = squad.id
  `
}

/**
 * Returns a base database snapshot plus shared delivery-policy rechecks for
 * every active squad, including explicit zero-demand entries. Demand is executable backlog, not merely a
 * row that exists in an operational table.
 *
 * Throws `SnapshotTimeLimitError` when the reads together take too long: a partial snapshot would look
 * like recovery to the alerts.
 */
export async function getSquadDemandSnapshots(input: {
  now: Date
  timeLimitMs?: number
  /** What the worker's runs are doing. Without it, only saved steps show that a run is at work. */
  runs?: LiveRuns
}): Promise<Map<string, SquadDemandSnapshot>> {
  const limit = new SnapshotTimeLimit(input.timeLimitMs)
  const steps = await readSavedSteps(input.now, limit)
  const { atWork, noAnswer } = judgeLiveRuns(steps, input.runs ?? new Map(), input.now)
  const overdueCalls = findOverdueToolCalls(steps, input.now)
  const stuckCalls = [
    ...overdueCalls,
    ...noAnswer.filter((call) => !overdueCalls.some((overdue) => overdue.executionId === call.executionId)),
  ]
  const rows = await limit.read<DemandRow>(squadDemandQuery({ now: input.now, atWork }))

  // Use delivery's authoritative policy for integration subscriptions, question
  // origins, and attempt gates. Never inspect payloads or mutate inbox history.
  const { currentFlowMessages } = await import('../workflows/execution')
  // Participants are alternatives within one attempt (or a legacy/delivery
  // route), but independent attempts must retain their separate clocks.
  const routesByStream = new Map<StreamDemand, StreamDemandRoute[]>()
  for (const row of rows) {
    for (const stream of row.streams ?? []) {
      const readyTimes = [new Date(stream.createdAt).getTime()]
      for (const time of [stream.flowCreatedAt, stream.lastAdmittedAt])
        if (time && new Date(time) <= input.now) readyTimes.push(new Date(time).getTime())
      routesByStream.set(
        stream,
        runnableStreamRoutes(stream).map((route, index) => ({
          ...route,
          streamId: stream.id,
          key: `${stream.id}:${index}`,
          readyAt: new Date(Math.max(...readyTimes)),
        }))
      )
    }
  }
  const clocks = await getStreamDemandClocks([...routesByStream.values()].flat(), input.now, limit)
  const stalledCutoff = new Date(input.now.getTime() - FOREGROUND_PROGRESS_WINDOW_MS)
  const snapshots = new Map<string, SquadDemandSnapshot>()
  for (const row of rows) {
    const undelivered = row.messages ?? []
    const eligible = undelivered.length ? await limit.reads((store) => currentFlowMessages(undelivered, store)) : []
    const wakingAgents = new Set(eligible.filter(isInboxMessageWakeEligible).map((message) => message.recipientId))
    const messages = eligible.filter(
      (message) => message.agentStatus !== 'dormant' || wakingAgents.has(message.recipientId)
    )
    const streamClocks = new Map<StreamDemand, number>()
    const waiting: StalledWork[] = (row.agentDemand ?? []).map((item) => ({
      agentId: item.agentId,
      since: new Date(item.since),
    }))
    for (const stream of row.streams ?? []) {
      const groups = new Map<number | undefined, { busy: boolean; clocks: number[]; agentIds: string[] }>()
      for (const route of routesByStream.get(stream) ?? []) {
        const group = groups.get(route.attemptId) ?? { busy: false, clocks: [], agentIds: [] }
        const clock = clocks.get(route.key)!
        group.busy ||=
          clock.slotWaiting ||
          Boolean(
            clock.running &&
            ((clock.executionId && atWork.has(clock.executionId)) ||
              (clock.progressAt &&
                new Date(clock.progressAt).getTime() > input.now.getTime() - FOREGROUND_PROGRESS_WINDOW_MS))
          )
        // A long call or answer saves no step at its end, so the run itself knows better when it last did something.
        const run = clock.running && clock.executionId ? input.runs?.get(clock.executionId) : undefined
        group.clocks.push(Math.max(new Date(clock.unservedSince).getTime(), run?.lastActivityAt.getTime() ?? 0))
        if (route.agentId) group.agentIds.push(route.agentId)
        groups.set(route.attemptId, group)
      }
      // Any alternative can serve one route. Only independent runnable routes
      // compete for the oldest unserved clock; a stale sibling remains visible.
      const unserved = [...groups.values()]
        .filter((group) => !group.busy)
        // Alternatives for one route are equally able to serve it; naming the first is enough.
        .map((group) => ({ agentId: group.agentIds[0], since: Math.max(...group.clocks) }))
        .sort((a, b) => a.since - b.since)
      if (unserved[0]) streamClocks.set(stream, unserved[0].since)
      // Every attempt is named, but a stream is one counted item, however many of its attempts wait.
      for (const [index, { agentId, since }] of unserved.entries())
        waiting.push({ workStreamId: stream.id, agentId, since: new Date(since), ...(index ? { items: 0 } : {}) })
    }
    // A run stuck in a tool call still looks busy to every other source, and an agent without a stream
    // has no other source at all. Count it unless its stream is already listed as stalled.
    const stuck = stuckCalls.filter((call) => call.squadId === row.squadId)
    const stuckAlone = stuck.filter(
      (call) =>
        !waiting.some((item) => item.workStreamId && item.agentId === call.agentId && item.since <= stalledCutoff)
    )
    const streams = [...streamClocks.keys()]
    const dates = [
      ...streams.map((stream) => new Date(stream.createdAt).getTime()),
      ...messages.map((message) => new Date(message.createdAt).getTime()),
      ...stuckAlone.map((call) => call.since.getTime()),
    ]
    if (row.firstDemandAt) dates.push(new Date(row.firstDemandAt).getTime())
    const messageClocks = messages.map((message) => ({
      agentId: message.recipientId,
      since: new Date(
        Math.max(new Date(message.createdAt).getTime(), message.readyAt ? new Date(message.readyAt).getTime() : 0)
      ),
    }))
    const unservedTimes = [
      ...streamClocks.values(),
      ...messageClocks.map((message) => message.since.getTime()),
      ...stuckAlone.map((call) => call.since.getTime()),
    ]
    // Everything counted that belongs to an agent or a stream, so the alert can account for all of it.
    const work: StalledWork[] = [
      ...waiting,
      ...messageClocks,
      ...stuck.map((call) => ({
        agentId: call.agentId,
        since: call.since,
        toolName: call.toolName,
        ...(call.noAnswer ? { noAnswer: call.noAnswer } : {}),
        ...(stuckAlone.includes(call) ? {} : { items: 0 }),
      })),
    ]
    const stalled = stalledWorkBefore(stalledCutoff, work)
    const recent = work.reduce((sum, item) => sum + (item.since > stalledCutoff ? (item.items ?? 1) : 0), 0)
    const schedules = Number(row.count) - (row.agentDemand ?? []).length
    if (row.unservedSince) unservedTimes.push(new Date(row.unservedSince).getTime())
    // An undispatched stream or a schedule may still need routing/spawning.
    // Keep its demand, but do not invent a provider explanation for it.
    snapshots.set(row.squadId, {
      count: Number(row.count) + messages.length + streams.length + stuckAlone.length,
      firstDemandAt: dates.length ? new Date(Math.min(...dates)) : null,
      unservedSince: unservedTimes.length ? new Date(Math.min(...unservedTimes)) : null,
      ...(stalled.length ? { stalled } : {}),
      ...(recent || schedules ? { unlisted: { recent, schedules } } : {}),
      ...(!row.unknownRoutes && streams.length === 0 && stuckAlone.length === 0 && dates.length > 0
        ? { agentIds: [...new Set([...(row.agentIds ?? []), ...messages.map((message) => message.recipientId)])] }
        : {}),
    })
  }
  return snapshots
}
