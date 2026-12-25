import { currentWorkStreamRouting, runnableWorkStreamTargets } from '../workflows/current-routing'
import { isHumanFlowWait } from '../workflows/wait-policy'
import { recoveryAttemptIsCurrent } from '../recovery/ownership'
import { recoveryRecipients } from '../recovery/recipients'
import {
  workflowReviewBlockingWaits,
  activeWorkflowAttempts,
  effectiveWorkflowStep,
  selectWorkStreamPresentationState,
  workStreamTitle,
  workStreamWaitActor,
  workflowAttemptLimitPause,
  workflowGateApprover,
  workflowGateHasNoActiveAssignedReviewer,
  type WorkflowGateApprover,
} from '@ficus/shared'
import { resolveActingUser } from '../rbac'
import { eq, desc, isNull, and, sql, inArray } from 'drizzle-orm'
import {
  db,
  agents,
  squads,
  workStreams,
  workStreamWaits,
  workStreamFlowRuns,
  assistantConversations,
  assistantTasks,
  assistantUpdates,
  inbox,
  recoveryEpisodes,
} from '../../db'
import type {
  AssistantTaskActionData,
  PendingAction,
  PendingActionType,
  SquadQuestionActionData,
  AgentQuestionActionData,
  AgentErrorActionData,
  WorkStreamActionData,
  WorkStreamDeliveryActionData,
  WorkStreamPrompt,
  QuestionData,
} from '@ficus/shared'
import {
  canonicalCompletionMode,
  effectiveCompletionMode,
  isMergeCompletionMode,
  type WorkflowCompletion,
} from '@ficus/shared'
import { listActionableAgentQuestions } from './questions'
import { listErrorHaltedAgents, errorHaltReason, ERROR_HALT_QUESTION_IDS } from './resume'
import { WorkStream } from '../../entities/WorkStream'
import type { Identity } from '../rbac'
import { EMPTY_USER_ATTENTION, loadUserAttention } from '../attention/resolver'
import {
  evaluatePendingAction,
  loadDirectRecipientQuestionIds,
  loadQuestionWorkStreamOrigins,
  pendingActionAlertsViewer,
} from './pending-action-policy'
import { listOpenWaitsForStreams, toWaitJson } from '../work-streams/waits'
import { loadInactiveAssignedReviewers } from '../workflows/reviewers'
import { loadDeliveryPresentations } from '../workflows/delivery-state'
import { flowWaitReference, isDeliveryApprovalWait } from '../workflows/wait-policy'
import { deliveryView } from '../work-streams/delivery-pull-requests'
import { agentQuestionDeliveryAcknowledgements } from '../../db/schema'

// Priority: lower number = higher priority
const PRIORITY: Record<PendingActionType, number> = {
  'agent-error': 0,
  'squad-question': 1,
  'agent-question': 1,
  'assistant-needs-input': 1,
  'workstream-review': 2,
  'workstream-delivery': 2,
  'workstream-blocked': 3,
}

/**
 * Code-host delivery gates a person must act on: the server-classified delivery
 * is a human PR review or merge, and neither a pause nor an open wait (which
 * has its own action) takes display precedence. These
 * have no wait, so they are listed from the same batch classification the work
 * stream feed uses, never from provider calls.
 */
async function listDeliveryGateActions(): Promise<PendingAction[]> {
  // Polled by every open client: read the columns used below, not whole stream, squad and
  // flow-state rows (a squad's metadata alone can be tens of kilobytes).
  const rows = await db
    .select({
      ws: {
        id: workStreams.id,
        number: workStreams.number,
        title: workStreams.title,
        status: workStreams.status,
        pause: workStreams.pause,
        metadata: workStreams.metadata,
        updatedAt: workStreams.updatedAt,
      },
      squad: { id: squads.id, name: squads.name },
      completionMode: sql<string | null>`${workStreamFlowRuns.state}->'definition'->'completion'->>'mode'`,
    })
    .from(workStreamFlowRuns)
    .innerJoin(workStreams, eq(workStreams.id, workStreamFlowRuns.workStreamId))
    .innerJoin(squads, eq(squads.id, workStreams.squadId))
    .where(
      and(
        eq(workStreamFlowRuns.activated, true),
        sql`${workStreamFlowRuns.state}->>'status' = 'completion-ready'`,
        inArray(workStreams.status, ['active', 'queued'])
      )
    )
  const candidates = rows.filter(({ ws, completionMode: stored }) => {
    // Read in either spelling, so a run still stored with a former name is found.
    const completionMode = canonicalCompletionMode(stored)
    return (
      !ws.pause &&
      isMergeCompletionMode(completionMode) &&
      // A merge-mode stream that merges locally has no pull request to act on.
      effectiveCompletionMode(completionMode as WorkflowCompletion['mode'], ws.metadata) === completionMode
    )
  })
  if (candidates.length === 0) return []
  const ids = candidates.map(({ ws }) => ws.id)
  const [deliveries, waits] = await Promise.all([loadDeliveryPresentations(db, ids), listOpenWaitsForStreams(ids)])
  const actions: PendingAction[] = []
  for (const { ws, squad } of candidates) {
    const delivery = deliveries.get(ws.id)
    const state = selectWorkStreamPresentationState({
      status: ws.status,
      openWaits: (waits.get(ws.id) ?? []).map((row) => toWaitJson(row)),
      delivery,
    })
    if (state !== 'delivery_review' && state !== 'delivery_merge') continue
    const data: WorkStreamDeliveryActionData = {
      workStreamId: ws.id,
      workStreamNumber: ws.number,
      workStreamTitle: workStreamTitle(ws),
      squadId: squad.id,
      squadName: squad.name,
      deliveryKind: state === 'delivery_review' ? 'review' : 'merge',
      pullRequests: deliveryView(ws.metadata)
        .pullRequests.filter((pullRequest) => pullRequest.state === 'open')
        .map(({ repository, number, url }) => ({ repository, number, ...(url ? { url } : {}) })),
      focus: { kind: 'workstream', workStreamId: ws.id },
    }
    actions.push({
      id: `workstream-delivery:${ws.id}:${data.deliveryKind}`,
      type: 'workstream-delivery',
      priority: PRIORITY['workstream-delivery'],
      createdAt: ws.updatedAt.toISOString(),
      canRespond: false,
      squadId: squad.id,
      squadName: squad.name,
      data,
    })
  }
  return actions
}

/**
 * List all pending actions that require user attention.
 *
 * This aggregates:
 * - Squad agents waiting for human input (questions)
 * - Work streams in review or blocked status with prompts
 */
export interface PendingActionListOptions {
  /** Only list these action types. Omitted or empty lists every type, including view-only `workstream-delivery`. */
  types?: readonly PendingActionType[]
}

/** Every pending action type: the values the `types` filter accepts. */
export const PENDING_ACTION_TYPES = Object.keys(PRIORITY) as PendingActionType[]

const PENDING_ACTION_TYPE_SET: ReadonlySet<string> = new Set(PENDING_ACTION_TYPES)

export function isPendingActionType(value: string): value is PendingActionType {
  return PENDING_ACTION_TYPE_SET.has(value)
}

export async function listPendingActions(options: PendingActionListOptions = {}): Promise<PendingAction[]> {
  const wanted = options.types?.length ? new Set<PendingActionType>(options.types) : null
  const pendingActions: PendingAction[] = []

  // 1. Get squad-bound agents waiting for input (context has squadId)
  const waitingSquadAgents = await db
    .select({
      agent: agents,
      squad: squads,
    })
    .from(agents)
    .innerJoin(squads, eq(agents.squadId, squads.id))
    .where(and(eq(agents.status, 'waiting-input'), sql`${agents.questionData} IS NOT NULL`))
    .orderBy(desc(agents.updatedAt))

  for (const { agent, squad } of waitingSquadAgents) {
    // Provider-exhaustion / rate-limit halts are surfaced as 'agent-error' (below), not as questions.
    const qid = (agent.questionData as QuestionData | null)?.questions?.[0]?.id
    if (qid && ERROR_HALT_QUESTION_IDS.has(qid)) continue
    const data: SquadQuestionActionData = {
      agentId: agent.id,
      agentName: (agent.metadata as Record<string, unknown>)?.name as string | null,
      agentTypeId: agent.agentTypeId,
      squadId: squad.id,
      squadName: squad.name,
      questionData: agent.questionData as QuestionData,
    }

    pendingActions.push({
      id: `squad-question:${agent.id}`,
      type: 'squad-question',
      priority: PRIORITY['squad-question'],
      createdAt: agent.updatedAt.toISOString(),
      canRespond: false,
      squadId: squad.id,
      squadName: squad.name,
      data,
    })
  }

  // 1b. Async agent questions (status open). Scoping to the right user happens in the route.
  const openQuestions = await listActionableAgentQuestions()
  if (openQuestions.length > 0) {
    const agentIds = [...new Set(openQuestions.map((q) => q.agentId))]
    const agentRows = agentIds.length ? await db.select().from(agents).where(inArray(agents.id, agentIds)) : []
    const agentMap = new Map(agentRows.map((a) => [a.id, a]))
    const squadIds = [...new Set(openQuestions.map((q) => q.squadId).filter((id): id is string => Boolean(id)))]
    const squadRows = squadIds.length ? await db.select().from(squads).where(inArray(squads.id, squadIds)) : []
    const squadMap = new Map(squadRows.map((s) => [s.id, s]))
    const questionWorkStreams = await loadSingleOriginWorkStreams(openQuestions.map((q) => q.id))

    for (const q of openQuestions) {
      const agent = agentMap.get(q.agentId)
      const squad = q.squadId ? squadMap.get(q.squadId) : null
      const data: AgentQuestionActionData = {
        questionId: q.id,
        agentId: q.agentId,
        agentName: ((agent?.metadata as Record<string, unknown>)?.name as string | null) ?? null,
        agentTypeId: agent?.agentTypeId ?? 'unknown',
        squadId: q.squadId,
        squadName: squad?.name ?? null,
        ownerUserId: q.ownerUserId,
        questionData: q.questionData,
        ...(q.answerDelivery ? { answerDelivery: q.answerDelivery } : {}),
        ...(questionWorkStreams.has(q.id) ? { workStream: questionWorkStreams.get(q.id)! } : {}),
      }
      pendingActions.push({
        id: `agent-question:${q.id}`,
        type: 'agent-question',
        priority: PRIORITY['agent-question'],
        createdAt: q.createdAt,
        canRespond: false,
        squadId: q.squadId ?? undefined,
        squadName: squad?.name,
        data,
      })
    }
  }

  // 1c. Agents halted by a provider/rate-limit error (squad-bound and squad-less). Scoping happens
  // in the route; these support individual + bulk "Continue".
  const haltedAgents = await listErrorHaltedAgents()
  if (haltedAgents.length > 0) {
    const haltedSquadIds = [...new Set(haltedAgents.map((a) => a.squadId).filter((id): id is string => Boolean(id)))]
    const haltedSquadRows = haltedSquadIds.length
      ? await db.select().from(squads).where(inArray(squads.id, haltedSquadIds))
      : []
    const haltedSquadMap = new Map(haltedSquadRows.map((s) => [s.id, s]))

    for (const agent of haltedAgents) {
      const squad = agent.squadId ? haltedSquadMap.get(agent.squadId) : null
      const data: AgentErrorActionData = {
        agentId: agent.id,
        agentName: ((agent.metadata as Record<string, unknown>)?.name as string | null) ?? null,
        agentTypeId: agent.agentTypeId,
        squadId: agent.squadId,
        squadName: squad?.name ?? null,
        ownerUserId: agent.ownerUserId,
        reason: errorHaltReason(agent),
      }
      pendingActions.push({
        id: `agent-error:${agent.id}`,
        type: 'agent-error',
        priority: PRIORITY['agent-error'],
        createdAt: agent.updatedAt.toISOString(),
        canRespond: false,
        squadId: agent.squadId ?? undefined,
        squadName: squad?.name,
        data,
      })
    }
  }

  // Standalone task recoveries reuse the established agent action vocabulary,
  // but their typed decisions are never generic provider-resume actions.
  const recoveries = await db
    .select({ record: recoveryEpisodes, agent: agents, squad: squads })
    .from(recoveryEpisodes)
    .innerJoin(agents, eq(agents.id, recoveryEpisodes.agentId))
    .leftJoin(squads, eq(squads.id, agents.squadId))
    .where(
      and(
        isNull(recoveryEpisodes.workStreamId),
        sql`${recoveryEpisodes.state}->>'state' IN ('waiting-owner', 'waiting-manager')`
      )
    )
  const { recoveryWaitSnapshot } = await import('../recovery/store')
  for (const { record, agent, squad } of recoveries) {
    const audience = await recoveryRecipients(record)
    if (audience.target !== 'owner' || !audience.ownerUserIds.length) continue
    const structured = recoveryWaitSnapshot(record)
    const data: AgentErrorActionData = {
      agentId: agent.id,
      agentName: null,
      agentTypeId: agent.agentTypeId,
      squadId: agent.squadId,
      squadName: squad?.name ?? null,
      ownerUserId: audience.ownerUserIds[0]!,
      reason: structured.summary.text,
      recovery: { id: record.id, structured },
    }
    pendingActions.push({
      id: `agent-recovery:${record.id}`,
      type: 'agent-error',
      priority: PRIORITY['agent-error'],
      createdAt: record.updatedAt.toISOString(),
      canRespond: false,
      squadId: agent.squadId ?? undefined,
      squadName: squad?.name,
      data,
    })
  }

  // 2. Get work streams needing human response: a non-terminal stream with an
  // open review or manual wait (waits replaced the review/blocked statuses).
  const actionableWorkStreams = await db
    .select({
      ws: workStreams,
      squad: squads,
      wait: workStreamWaits,
    })
    .from(workStreamWaits)
    .innerJoin(workStreams, eq(workStreamWaits.workStreamId, workStreams.id))
    .innerJoin(squads, eq(workStreams.squadId, squads.id))
    .where(
      and(
        isNull(workStreamWaits.closedAt),
        inArray(workStreamWaits.type, ['review', 'manual']),
        inArray(workStreams.status, ['active', 'queued'])
      )
    )
    .orderBy(desc(workStreamWaits.openedAt))

  const candidateIds = [...new Set(actionableWorkStreams.map((row) => row.ws.id))]
  const [allWaits, candidateRuns, inactiveReviewers] = await Promise.all([
    listOpenWaitsForStreams(candidateIds),
    candidateIds.length
      ? db.select().from(workStreamFlowRuns).where(inArray(workStreamFlowRuns.workStreamId, candidateIds))
      : [],
    loadInactiveAssignedReviewers(
      actionableWorkStreams.filter(({ wait }) => isHumanFlowWait(wait)).map(({ ws }) => ws)
    ),
  ])
  const runsByStream = new Map(candidateRuns.map((run) => [run.workStreamId, run]))
  for (const { ws, squad, wait } of actionableWorkStreams) {
    // Who decides a workflow gate, so a card can say why its viewer may not.
    let gateApprover: WorkflowGateApprover | undefined
    if (isHumanFlowWait(wait)) {
      const run = runsByStream.get(ws.id)
      const attempt = run && activeWorkflowAttempts(run.state).find((a) => a.id === wait.flowAttemptId)
      const step = attempt && effectiveWorkflowStep(run!.state, attempt)
      gateApprover = step ? workflowGateApprover(step) : undefined
      if (
        ws.pause ||
        run?.state.status !== 'running' ||
        !attempt ||
        !(step?.kind === 'human-approval' || (step?.kind === 'decision' && attempt.decision?.awaitingPerson)) ||
        workflowReviewBlockingWaits(
          toWaitJson(wait),
          (allWaits.get(ws.id) ?? []).map((row) => toWaitJson(row))
        ).length
      )
        continue
    }
    // Only manual waits a human must clear are human actions. Owner-actor
    // waits still block the stream, but are not "Needs you".
    if (wait.structured?.stopped) continue
    if (wait.structured?.request.kind === 'continue') {
      const [record] = await db
        .select()
        .from(recoveryEpisodes)
        .where(eq(recoveryEpisodes.id, wait.structured.request.recoveryId))
      // Its step has ended: Ficus clears it, so it is never offered as a decision.
      if (!record || !(await recoveryAttemptIsCurrent(db, record))) continue
      const audience = await recoveryRecipients(record)
      if (audience.target !== 'owner' || !audience.ownerUserIds.length) continue
      wait.actor = 'human' // Current routing may fall back after manager availability changes.
    } else if (wait.type === 'manual' && workStreamWaitActor(wait) !== 'human') continue
    const isReview = wait.type === 'review'
    // Synthesize the legacy prompt shape from the wait so the Action Center
    // respond flows (#970) keep working unchanged.
    const structured = wait.structured
    const prompt: WorkStreamPrompt = structured
      ? structured.request.kind === 'continue'
        ? {
            type: 'select',
            message: structured.summary.text,
            options: ['Continue', 'Stop'],
          }
        : structured.request.kind === 'decide'
          ? {
              type: 'select',
              message: structured.summary.text,
              options: structured.request.options.map((option) => option.label),
            }
          : { type: 'text', message: structured.summary.text }
      : isReview
        ? {
            type: 'select',
            message: wait.message ?? ws.handoffMessage ?? `Work stream "${workStreamTitle(ws)}" is ready for review.`,
            options: ['Approve', 'Request changes'],
          }
        : {
            type: 'text',
            message: wait.message ?? `Work stream "${workStreamTitle(ws)}" is blocked and needs attention.`,
          }
    // An attempt-limit pause carries what the card needs to raise or remove the limit in place.
    const limitRun = runsByStream.get(ws.id)
    const limitPause =
      limitRun &&
      wait.resolutionHandler === 'workflow' &&
      wait.referenceId === flowWaitReference(ws.id, 'limit', limitRun.version)
        ? workflowAttemptLimitPause(limitRun.state)
        : null

    // These legacy wire fields identify the requester, not a routing destination.
    // Ignore this wait itself when finding the worker it is asking for help;
    // other gates, including a different whole-stream wait, still count.
    let assigneeAgentId = wait.createdByAgentId ?? null
    if (wait.flowAttemptId != null) {
      assigneeAgentId = limitRun?.attemptAgents[String(wait.flowAttemptId)] ?? assigneeAgentId
    } else if (!assigneeAgentId) {
      const otherWaits = (allWaits.get(ws.id) ?? []).filter((row) => row.id !== wait.id)
      const targets = runnableWorkStreamTargets(currentWorkStreamRouting(ws, limitRun, otherWaits)).filter(
        (target) => target.kind === 'attempt'
      )
      if (targets.length === 1) assigneeAgentId = targets[0]!.agentId
    }
    let assigneeName: string | null = null
    let assigneeAgentTypeId: string | undefined
    if (assigneeAgentId) {
      const [assignee] = await db.select().from(agents).where(eq(agents.id, assigneeAgentId))
      if (assignee) {
        const name = (assignee.metadata as Record<string, unknown> | null)?.name
        assigneeName = typeof name === 'string' ? name : null
        assigneeAgentTypeId = assignee.agentTypeId
      }
    }

    const entity = new WorkStream(ws)
    const data: WorkStreamActionData = {
      workStreamId: ws.id,
      workStreamNumber: ws.number,
      workStreamTitle: structured?.request.kind === 'continue' ? 'Continue recovery?' : workStreamTitle(ws),
      squadId: squad.id,
      squadName: squad.name,
      waitId: wait.id,
      wait: toWaitJson(wait, gateApprover),
      ...(gateApprover === 'assigned-reviewers' &&
      workflowGateHasNoActiveAssignedReviewer(ws.assignedReviewerIds, inactiveReviewers.get(ws.id))
        ? { noActiveAssignedReviewer: true as const }
        : {}),
      ...(isDeliveryApprovalWait(ws.id, wait) ? { deliveryApproval: true as const } : {}),
      // The delivery approval of a flow that is not review-approval is a merge review before a local merge.
      ...(isDeliveryApprovalWait(ws.id, wait) &&
      wait.resolutionHandler === 'workflow' &&
      runsByStream.get(ws.id)?.state.definition.completion.mode !== 'review-approval'
        ? { mergeReview: true as const }
        : {}),
      ...(limitPause ? { attemptLimit: { ...limitPause, flowVersion: limitRun!.version } } : {}),
      focus: { kind: 'workstream-wait', workStreamId: ws.id, waitId: wait.id },
      assigneeAgentId,
      assigneeName,
      ...(assigneeAgentTypeId ? { assigneeAgentTypeId } : {}),
      completionMode: entity.completionMode,
      ...(entity.mergeMethod ? { mergeMethod: entity.mergeMethod } : {}),
      prompt,
    }

    pendingActions.push({
      id: `workstream-${isReview ? 'review' : 'blocked'}:${ws.id}:${wait.id}`,
      type: isReview ? 'workstream-review' : 'workstream-blocked',
      priority: PRIORITY[isReview ? 'workstream-review' : 'workstream-blocked'],
      createdAt: wait.openedAt.toISOString(),
      canRespond: false,
      squadId: squad.id,
      squadName: squad.name,
      data,
    })
  }

  // 3. Code-host delivery gates that need a person on the code host (no wait exists).
  if (!wanted || wanted.has('workstream-delivery')) pendingActions.push(...(await listDeliveryGateActions()))

  // Sort by priority (ascending) then by createdAt (descending - most recent first)
  pendingActions.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority
    }
    return Date.parse(b.createdAt) - Date.parse(a.createdAt)
  })

  // 4. Assistant tasks whose delegate reported needs-input: blocked on the conversation owner's
  //    answer, which is given inside that saved conversation. Scoped to the owner in the policy.
  const waitingTasks = await db
    .select({
      task: assistantTasks,
      conversationTitle: assistantConversations.title,
      ownerUserId: assistantConversations.ownerUserId,
      squadName: squads.name,
      updateMessageId: sql<string | null>`latest.message_id`,
      updateContent: sql<string | null>`latest.content`,
      updateCreatedAt: sql<Date | null>`latest.created_at`,
    })
    .from(assistantTasks)
    .innerJoin(
      assistantConversations,
      and(eq(assistantConversations.id, assistantTasks.conversationId), eq(assistantConversations.kind, 'assistant'))
    )
    .leftJoin(squads, eq(squads.id, assistantTasks.squadId))
    .leftJoin(
      sql`LATERAL (
        SELECT au.message_id, i.content, au.created_at FROM ${assistantUpdates} au
        JOIN ${inbox} i ON i.id = au.message_id
        WHERE au.task_id = ${assistantTasks.id}
          AND au.request_id = ${assistantTasks.currentRequestId}
          AND au.reported_status = 'needs-input'
        ORDER BY au.sequence DESC LIMIT 1
      ) latest`,
      sql`true`
    )
    // Archiving a squad cancels its tasks (and a sweep closes older ones); never list a question no
    // live squad can act on while that settles. Tasks with no squad join no row and stay listed.
    .where(and(eq(assistantTasks.status, 'needs-input'), isNull(squads.archivedAt)))
    .orderBy(desc(assistantTasks.updatedAt))
  for (const row of waitingTasks) {
    const data: AssistantTaskActionData = {
      conversationId: row.task.conversationId,
      conversationTitle: row.conversationTitle,
      taskId: row.task.id,
      taskLabel: row.task.label,
      ownerUserId: row.ownerUserId,
      agentId: row.task.agentId,
      squadId: row.task.squadId,
      squadName: row.squadName ?? null,
      question: row.updateContent ?? 'The task is waiting for your answer.',
      updateMessageId: row.updateMessageId,
      updateCreatedAt: row.updateCreatedAt ? new Date(row.updateCreatedAt).toISOString() : null,
    }
    pendingActions.push({
      id: `assistant-needs-input:${row.task.id}`,
      type: 'assistant-needs-input',
      priority: PRIORITY['assistant-needs-input'],
      createdAt: row.task.updatedAt.toISOString(),
      canRespond: false,
      ...(row.task.squadId && row.squadName ? { squadId: row.task.squadId, squadName: row.squadName } : {}),
      data,
    })
  }

  return wanted ? pendingActions.filter((action) => wanted.has(action.type)) : pendingActions
}

/**
 * The work stream each question was asked from, for questions with exactly one origin: the same
 * rule the question's push notification uses to name its work, so the in-app notice and the push
 * agree. Two batched reads, whatever the number of questions.
 */
async function loadSingleOriginWorkStreams(
  questionIds: readonly string[]
): Promise<Map<string, NonNullable<AgentQuestionActionData['workStream']>>> {
  const result = new Map<string, NonNullable<AgentQuestionActionData['workStream']>>()
  const origins = await loadQuestionWorkStreamOrigins(questionIds)
  const single = [...origins].filter(([, workStreamIds]) => workStreamIds.length === 1)
  if (single.length === 0) return result
  const rows = await db
    .select({ id: workStreams.id, number: workStreams.number, title: workStreams.title })
    .from(workStreams)
    .where(inArray(workStreams.id, [...new Set(single.map(([, workStreamIds]) => workStreamIds[0]!))]))
  const byId = new Map(rows.map((row) => [row.id, row]))
  for (const [questionId, [workStreamId]] of single) {
    const row = byId.get(workStreamId!)
    if (row) result.set(questionId, { id: row.id, number: row.number, title: row.title })
  }
  return result
}

export async function listPendingActionsForIdentity(
  identity: Identity,
  options: PendingActionListOptions = {}
): Promise<PendingAction[]> {
  identity = (await resolveActingUser(identity)) ?? identity
  const userId = identity.type === 'user' ? identity.userId : null
  // One attention load per request; every action below resolves precedence against it in memory.
  const attention = userId ? await loadUserAttention(userId) : EMPTY_USER_ATTENTION
  const actions = await listPendingActions(options)
  // With no work-stream rows every origin resolves to its squad's level, so the policy never asks
  // for origins and loading them would be pure cost.
  const questionOrigins =
    attention.workStreams.size === 0
      ? undefined
      : await loadQuestionWorkStreamOrigins(
          actions
            .filter((action) => action.type === 'agent-question')
            .map((action) => (action.data as AgentQuestionActionData).questionId)
        )
  const failedIds = userId
    ? actions
        .filter(
          (action) =>
            action.type === 'agent-question' &&
            (action.data as AgentQuestionActionData).answerDelivery?.status === 'failed'
        )
        .map((action) => (action.data as AgentQuestionActionData).questionId)
    : []
  const acknowledgements = failedIds.length
    ? await db
        .select()
        .from(agentQuestionDeliveryAcknowledgements)
        .where(
          and(
            eq(agentQuestionDeliveryAcknowledgements.userId, userId!),
            inArray(agentQuestionDeliveryAcknowledgements.questionId, failedIds)
          )
        )
    : []
  const acknowledged = new Map(acknowledgements.map((row) => [row.questionId, row.generation]))
  // One recipient query per request, shared by visibility and the `alerts` flag below.
  const directRecipientQuestionIds = userId
    ? await loadDirectRecipientQuestionIds(
        userId,
        actions
          .filter((action) => action.type === 'agent-question')
          .map((action) => (action.data as AgentQuestionActionData).questionId)
      )
    : undefined
  const context = { attention, questionOrigins, directRecipientQuestionIds }
  const visible: PendingAction[] = []
  for (const action of actions) {
    if (action.type === 'agent-question') {
      const data = action.data as AgentQuestionActionData
      if (
        data.answerDelivery?.status === 'failed' &&
        acknowledged.get(data.questionId) === data.answerDelivery.generation
      )
        continue
    }
    const decision = await evaluatePendingAction(identity, action, context)
    if (decision.visible) {
      if (action.type === 'agent-question') {
        const data = action.data as AgentQuestionActionData
        if (data.answerDelivery?.status === 'failed') {
          visible.push({
            ...action,
            canRespond: decision.canRespond,
            data: {
              ...data,
              answerDelivery: { ...data.answerDelivery, canRetry: decision.canRespond && data.answerDelivery.canRetry },
            },
          })
          continue
        }
      }
      // A failed answer delivery above is a retry, not a new ask, so only these can alert.
      const alerts = await pendingActionAlertsViewer(identity, action, context)
      visible.push({
        ...action,
        canRespond: decision.canRespond,
        ...(decision.workflowGateFallbackBasis
          ? { workflowGateFallbackBasis: decision.workflowGateFallbackBasis }
          : {}),
        ...(alerts ? { alerts } : {}),
      })
    }
  }
  return visible
}
