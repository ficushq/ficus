import { and, eq, inArray, sql } from 'drizzle-orm'
import type { WorkflowRun } from '@ficus/shared'
import { z } from 'zod'
import {
  chatSendReceipts,
  executions,
  messages,
  workStreamFlowRuns,
  workStreamWaits,
  type WorkStreamExecutionContext,
} from '../../db/schema'
import type { DbHandle } from '../work-streams/waits'
import { currentRoutingFor } from './current-routing-store'
import { workStreamTargetForExecution } from './current-routing'
import { scopedWakeAllowsState } from '../work-streams/scoped-wake'
import { legacyAssignmentOwnerWaitRef } from '../../db/legacy-work-stream-assignment'

export interface LegacyAssignmentInboxFact {
  id: string
  recipientId: string
  recipientType: string
  senderType: string
  metadata: Record<string, unknown> | null
}

function isScopedRecoveryWake(row: LegacyAssignmentInboxFact): boolean {
  return row.metadata?.source === 'workflow-wait-resolution' && typeof row.metadata.recoveryId === 'string'
}

function isScopedWaitControl(row: LegacyAssignmentInboxFact): boolean {
  return (
    (row.metadata?.source === 'workflow-wait-resolution' && !row.metadata.recoveryId) ||
    (row.metadata?.source === 'work-stream-stack' &&
      row.metadata.event === 'dependency_merged' &&
      typeof row.metadata.deliveryVersion === 'number')
  )
}

export function legacyAssignmentInboxStreamId(row: LegacyAssignmentInboxFact): string | null {
  const meta = row.metadata
  // Idle notices stored by earlier releases carry the continuation source, but
  // they report on a stream; they are not assignment or continuation mail.
  if (meta?.event === 'idle') return null
  const possible =
    meta?.event === 'assigned' ||
    isScopedRecoveryWake(row) ||
    isScopedWaitControl(row) ||
    ['workflow-legacy-assignment', 'workflow-legacy-resume', 'work-stream-continuation', 'work-stream-stack'].includes(
      String(meta?.source)
    )
  return possible && meta?.workStreamId && z.uuid().safeParse(meta.workStreamId).success
    ? String(meta.workStreamId)
    : null
}

export type LegacyInboxScope = { kind: 'ordinary' | 'held' } | { kind: 'borrowed'; context: WorkStreamExecutionContext }

/** Resolve persisted inbox identity, not arbitrary metadata supplied by an Agent API caller. */
export async function legacyAssignmentInboxScope(
  store: DbHandle,
  row: LegacyAssignmentInboxFact,
  agentId: string
): Promise<LegacyInboxScope> {
  const workStreamId = legacyAssignmentInboxStreamId(row)
  if (!workStreamId) return { kind: 'ordinary' }
  const [run] = await store
    .select({ state: workStreamFlowRuns.state, activated: workStreamFlowRuns.activated })
    .from(workStreamFlowRuns)
    .where(eq(workStreamFlowRuns.workStreamId, workStreamId))
  // An assignment quarantined at migration cannot become ordinary mail just
  // because staffing was unavailable or an existing workflow was unactivated.
  // The retained reference continues fencing old receipts after disposition.
  const wasQuarantined = async () => {
    const [hold] = await store
      .select({ id: workStreamWaits.id })
      .from(workStreamWaits)
      .where(
        and(
          eq(workStreamWaits.workStreamId, workStreamId),
          eq(workStreamWaits.referenceId, legacyAssignmentOwnerWaitRef(workStreamId)),
          eq(workStreamWaits.resolutionHandler, 'workflow')
        )
      )
      .limit(1)
    return !!hold
  }
  if (!run?.activated) return { kind: (await wasQuarantined()) ? 'held' : 'ordinary' }
  const recovery = isScopedRecoveryWake(row)
  const control = isScopedWaitControl(row)
  const stack = row.metadata?.source === 'work-stream-stack'
  const scopedWake =
    recovery ||
    control ||
    stack ||
    row.metadata?.source === 'work-stream-continuation' ||
    row.metadata?.source === 'workflow-legacy-resume'
  const marker = run.state.attempts.find((attempt) =>
    scopedWake
      ? attempt.legacyAssignment && attempt.id === row.metadata?.attemptId
      : attempt.legacyAssignment?.disposition === 'pending' && attempt.legacyAssignment.inboxId === row.id
  )
  if (!marker) {
    // Once converted, unmapped old assignment mail is diagnostic evidence,
    // not an instruction to wake the borrowed actor or a successor.
    return (run.state.attempts.some((attempt) => attempt.legacyAssignment) || (await wasQuarantined())) &&
      row.metadata?.source !== 'work-stream-continuation' &&
      !stack &&
      !recovery &&
      !control
      ? { kind: 'held' }
      : { kind: 'ordinary' }
  }
  if (row.senderType !== 'system' || row.recipientType !== 'agent' || row.recipientId !== agentId)
    return { kind: 'held' }
  if (recovery) {
    const { recoveryContinuationIsCurrent } = await import('../recovery/store')
    if (!(await recoveryContinuationIsCurrent(store, row.id, agentId))) return { kind: 'held' }
  }
  const routing = await currentRoutingFor(workStreamId, store)
  const version = typeof row.metadata?.deliveryVersion === 'number' ? row.metadata.deliveryVersion : undefined
  if (control && row.metadata?.delivery && version === undefined) return { kind: 'held' }
  const attempt =
    version === undefined
      ? routing?.attempts.find((item) => item.attemptId === marker.id)
      : routing?.delivery?.attemptId === marker.id
        ? routing.delivery
        : undefined
  if (!attempt || (stack && attempt.stepId !== row.metadata?.stepId)) return { kind: 'held' }
  const context = {
    workStreamId,
    attemptId: marker.id,
    stepId: attempt.stepId,
    ...(version === undefined ? {} : { deliveryVersion: version }),
  }
  const target = workStreamTargetForExecution(routing, workStreamId, agentId, context)
  if (!target || !scopedWakeAllowsState(target.state, control ? true : undefined)) return { kind: 'held' }
  return {
    kind: 'borrowed',
    context: {
      ...context,
      borrowedLegacyAssignment: true,
      ...(recovery ? { recoveryWakeInboxIds: [row.id] } : {}),
      ...(control ? { scopedControlWake: true } : {}),
    },
  }
}

export function legacyInboxAcceptanceKey(id: string): string {
  return `legacy-assignment-inbox:${id}`
}

export async function findLegacyInboxAcceptance(store: DbHandle, agentId: string, streamId: string, inboxId: string) {
  const [receipt] = await store
    .select({ acceptedAt: chatSendReceipts.acceptedAt })
    .from(chatSendReceipts)
    .innerJoin(executions, eq(executions.id, chatSendReceipts.executionId))
    .innerJoin(messages, eq(messages.id, chatSendReceipts.messageId))
    .where(
      and(
        eq(chatSendReceipts.agentId, agentId),
        eq(chatSendReceipts.clientId, legacyInboxAcceptanceKey(inboxId)),
        eq(chatSendReceipts.state, 'accepted'),
        sql`${executions.flowContext}->>'workStreamId' = ${streamId}`,
        sql`${executions.flowContext}->>'borrowedLegacyAssignment' = 'true'`,
        sql`${messages.metadata}->'inboxMessageIds' = jsonb_build_array(${inboxId}::text)`
      )
    )
  return receipt?.acceptedAt ?? null
}

export function sameBorrowedAssignment(
  left: WorkStreamExecutionContext | null,
  right: WorkStreamExecutionContext | null
): boolean {
  return Boolean(
    left &&
    right &&
    left.borrowedLegacyAssignment &&
    right.borrowedLegacyAssignment &&
    left.workStreamId === right.workStreamId &&
    left.attemptId === right.attemptId &&
    left.stepId === right.stepId &&
    left.deliveryVersion === right.deliveryVersion
  )
}

export function borrowedWorkflowAgentIds(
  run: { state: WorkflowRun; attemptAgents: Record<string, string> } | undefined
) {
  return new Set(
    (run?.state.attempts ?? []).flatMap((attempt) => {
      const agentId = run?.attemptAgents[String(attempt.id)]
      return attempt.legacyAssignment && agentId ? [agentId] : []
    })
  )
}

export async function loadBorrowedWorkStreamActors(
  store: DbHandle,
  workStreamIds: string[]
): Promise<Map<string, Set<string>>> {
  if (!workStreamIds.length) return new Map()
  const rows = await store
    .select({
      id: workStreamFlowRuns.workStreamId,
      actors: sql<string[]>`ARRAY(SELECT DISTINCT ${workStreamFlowRuns.attemptAgents}->>(entry->>'id')
      FROM jsonb_array_elements(${workStreamFlowRuns.state}->'attempts') AS entry
      WHERE entry ? 'legacyAssignment' AND ${workStreamFlowRuns.attemptAgents}->>(entry->>'id') IS NOT NULL)`,
    })
    .from(workStreamFlowRuns)
    .where(and(inArray(workStreamFlowRuns.workStreamId, workStreamIds), eq(workStreamFlowRuns.activated, true)))
  return new Map(rows.filter((row) => row.actors.length).map(({ id, actors }) => [id, new Set(actors)]))
}

export async function borrowedActorsForWorkStream(store: DbHandle, workStreamId: string): Promise<Set<string>> {
  return (await loadBorrowedWorkStreamActors(store, [workStreamId])).get(workStreamId) ?? new Set()
}
