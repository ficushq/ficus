import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import {
  agents,
  db,
  executions,
  inbox,
  messages,
  squads,
  workflowContinuations,
  workflowContinuationImportHolds,
  workStreams,
  type DbTx,
} from '../../db'
import { readDatabaseClock } from '../../db/clock'
import { jsonbObjectRecovered } from '../../db/jsonb'
import { isDurableProviderTransportFailure } from '../../lib/error'
import { createLogger } from '../../lib/infra/logger'
import { refreshAgentActivity } from '../agents/activity-summary'
import { listTrustedContinuationExecutionIds, listTrustedWorkStreamOriginsForExecution } from './execution-provenance'
import { Agent } from '../../entities/Agent'
import { InboxMessage } from '../../entities/InboxMessage'
import { workStreamLabel } from '@ficus/shared'
import { acquireAgentQueueLock } from '../execution/agent-admission'
import { ACTIVE_EXECUTION_STATUSES } from '../execution/status'
import { prepareInboxDelivery } from '../inbox/inboxDelivery'
import { maintenanceStore } from '../maintenance/store'
import { listAgentsWithLiveMonitors } from '../monitors/live-monitors'
import { listActiveSlotWaits } from '../slots/active-waits'
import {
  runnableWorkStreamTargets,
  workflowContinuationKey,
  workStreamTargetForExecution,
  type WorkStreamWakeTarget,
} from '../workflows/current-routing'
import { currentRoutingFor, loadCurrentWorkStreamRouting } from '../workflows/current-routing-store'
import {
  buildNormalContinuationPrompt,
  continuationDelay,
  transportContinuationDelay,
  CONTINUATION_CLAIM_LEASE_MS,
  CONTINUATION_MAX_DELIVERY_ATTEMPTS,
  NORMAL_IDLE_NOTICE_DELAY_MS,
  TRANSPORT_CONTINUATION_MAX_ATTEMPTS,
} from './continuation-policy'
import { exhaustContinuationRecovery, lastErrorLine, publishRecoveryDecision } from '../recovery/store'
import { persistWorkStreamPersistentIdleInTransaction } from '../squad/work-stream-notifications'

const log = createLogger('workflow-target-continuation')
type Cycle = typeof workflowContinuations.$inferSelect

type Candidate = WorkStreamWakeTarget & { workStreamId: string }
type CycleIdentity = { workStreamId: string; targetKey: string }
const identityOf = (target: Candidate) => ({
  workStreamId: target.workStreamId,
  targetKey: workflowContinuationKey(target.kind === 'delivery' ? target : { attemptId: target.attemptId }),
})
const cycleWhere = ({ workStreamId, targetKey }: CycleIdentity) =>
  and(eq(workflowContinuations.workStreamId, workStreamId), eq(workflowContinuations.targetKey, targetKey))

/** Lock order matches execution acceptance: maintenance, stream, then the shared agent queue fence. */
async function lockCandidate(tx: DbTx, target: Candidate) {
  if ((await maintenanceStore.readLocked(tx)).effective) return
  const [locked] = await tx.select().from(workStreams).where(eq(workStreams.id, target.workStreamId)).for('update')
  if (!locked || locked.status !== 'active' || locked.pause) return
  const [hold] = await tx
    .select({ keys: workflowContinuationImportHolds.blockedTargetKeys })
    .from(workflowContinuationImportHolds)
    .where(eq(workflowContinuationImportHolds.workStreamId, locked.id))
  if (hold && (hold.keys === null || hold.keys.includes(identityOf(target).targetKey))) return
  const current = runnableWorkStreamTargets(await currentRoutingFor(locked.id, tx))
  if (
    !current.some(
      (next) =>
        next.agentId === target.agentId &&
        next.stepId === target.stepId &&
        identityOf({ ...next, workStreamId: locked.id }).targetKey === identityOf(target).targetKey
    )
  )
    return
  await acquireAgentQueueLock(tx, target.agentId)
  if ((await listActiveSlotWaits(tx, [target.agentId])).length) return
  const [recipient] = await tx
    .select({ agent: agents, squadStatus: squads.status })
    .from(agents)
    .innerJoin(squads, eq(squads.id, agents.squadId))
    .where(eq(agents.id, target.agentId))
  if (
    !recipient ||
    recipient.squadStatus !== 'active' ||
    recipient.agent.status !== 'idle' ||
    recipient.agent.terminatedAt ||
    recipient.agent.pendingDormancyAt
  )
    return
  const [active] = await tx
    .select({ id: executions.id })
    .from(executions)
    .where(and(eq(executions.agentId, target.agentId), inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES])))
    .limit(1)
  if (active) return
  return { stream: locked, agent: recipient.agent }
}

async function latestExecution(tx: DbTx, target: Candidate) {
  const scope = {
    workStreamId: target.workStreamId,
    attemptId: target.attemptId,
    stepId: target.stepId,
    ...(target.kind === 'delivery' ? { deliveryVersion: target.version } : {}),
  }
  const [latest] = await tx
    .select({
      id: executions.id,
      endedAt: executions.endedAt,
      status: executions.status,
      failureClass: executions.failureClass,
      error: executions.error,
    })
    .from(executions)
    .where(
      and(
        eq(executions.agentId, target.agentId),
        sql`${executions.flowContext} @> ${JSON.stringify(scope)}::jsonb`,
        target.kind === 'attempt' ? sql`NOT (${executions.flowContext} ? 'deliveryVersion')` : undefined,
        inArray(executions.status, ['completed', 'stopped', 'failed']),
        isNotNull(executions.endedAt)
      )
    )
    .orderBy(desc(executions.endedAt), desc(executions.id))
    .limit(1)
  return latest
}

function triggerKind(
  execution: NonNullable<Awaited<ReturnType<typeof latestExecution>>>
): 'normal' | 'transport' | null {
  if (execution.status === 'completed' || execution.status === 'stopped') return 'normal'
  if (
    execution.status === 'failed' &&
    (execution.failureClass === 'provider_transport' ||
      (execution.failureClass == null && isDurableProviderTransportFailure(execution.error)))
  )
    return 'transport'
  return null
}

async function triggerOriginMessages(tx: DbTx, target: Candidate, executionId: string) {
  const origins = await listTrustedWorkStreamOriginsForExecution(tx, { agentId: target.agentId, executionId })
  return origins.find((origin) => origin.workStreamId === target.workStreamId)?.messageIds ?? []
}

function continuationPrompt(
  stream: { id: string; title: string; number?: number | null },
  target: Candidate,
  kind: 'normal' | 'transport'
) {
  if (target.kind === 'delivery')
    return `Continue delivery of ${workStreamLabel(stream)}. Check the current workflow delivery instructions and all gates before acting.`
  return kind === 'transport'
    ? `Continue working on ${workStreamLabel(stream)}: ${stream.title}.`
    : buildNormalContinuationPrompt(stream)
}

async function exhaustTarget(
  tx: DbTx,
  target: Candidate,
  cycle: Cycle,
  kind: 'transport' | 'delivery',
  executionId: string,
  now: Date
) {
  await tx
    .update(workflowContinuations)
    .set({
      status: 'exhausted',
      triggerExecutionId: executionId,
      claimToken: null,
      claimedAt: null,
      nextAttemptAt: null,
      updatedAt: now,
    })
    .where(cycleWhere(cycle))
  const record = await exhaustContinuationRecovery(
    tx,
    { ...cycle, assigneeAgentId: target.agentId },
    kind,
    target.attemptId,
    executionId
  )
  return { recoveryId: record.id } as const
}

async function prepareTargetContinuation(target: Candidate, now: Date, afterCommit: Array<() => void>) {
  return db.transaction(async (tx) => {
    const locked = await lockCandidate(tx, target)
    if (!locked) return
    const identity = identityOf(target)
    const [cycle] = await tx.select().from(workflowContinuations).where(cycleWhere(identity))
    if (cycle?.status === 'pending') return cycle
    if (cycle?.status === 'exhausted') return
    const latest = await latestExecution(tx, target)
    if (!latest?.endedAt) return
    if (
      cycle &&
      (latest.id === cycle.triggerExecutionId ||
        latest.endedAt < cycle.cycleStartedAt ||
        (latest.endedAt.getTime() === cycle.cycleStartedAt.getTime() &&
          cycle.progressExecutionId &&
          latest.id <= cycle.progressExecutionId))
    )
      return
    const kind = triggerKind(latest)
    if (!kind) return
    if (kind === 'transport' && !(await triggerOriginMessages(tx, target, latest.id)).length) return
    if (kind === 'normal' && (await listAgentsWithLiveMonitors(tx, [target.agentId], now)).size) return
    const directCompletion =
      latest.status === 'completed' &&
      cycle?.deliveryExecutionId !== latest.id &&
      !(await listTrustedContinuationExecutionIds(tx, [{ agentId: target.agentId, executionId: latest.id }])).has(
        latest.id
      )
    const transportAttemptCount = directCompletion ? 0 : (cycle?.transportAttemptCount ?? 0)
    if (kind === 'normal' && cycle?.normalAttemptCount) {
      if (
        cycle.status === 'delivered' &&
        cycle.deliveryExecutionId === latest.id &&
        cycle.triggerExecutionId &&
        cycle.clientId &&
        !cycle.clientId.includes(':transport:') &&
        latest.endedAt.getTime() + NORMAL_IDLE_NOTICE_DELAY_MS <= now.getTime()
      ) {
        const [trigger] = await tx
          .select({ status: executions.status, context: executions.flowContext })
          .from(executions)
          .where(and(eq(executions.id, cycle.triggerExecutionId), eq(executions.agentId, target.agentId)))
        const routing = await currentRoutingFor(target.workStreamId, tx)
        if (
          trigger &&
          ['completed', 'stopped'].includes(trigger.status) &&
          workStreamTargetForExecution(routing, target.workStreamId, target.agentId, trigger.context)?.attemptId ===
            target.attemptId
        ) {
          await persistWorkStreamPersistentIdleInTransaction(
            tx,
            locked.stream,
            {
              generation: cycle.generation,
              normalExecutionId: latest.id,
              endedAt: latest.endedAt,
              targetKey: identity.targetKey,
              actorAgentId: target.agentId,
            },
            afterCommit
          )
        }
      }
      if (directCompletion)
        await tx
          .update(workflowContinuations)
          .set({
            transportAttemptCount,
            cycleStartedAt: latest.endedAt,
            progressExecutionId: latest.id,
            updatedAt: now,
          })
          .where(cycleWhere(identity))
      return
    }
    if (kind === 'transport' && cycle && transportAttemptCount >= TRANSPORT_CONTINUATION_MAX_ATTEMPTS)
      return exhaustTarget(tx, target, cycle, kind, latest.id, now)
    const generation = cycle?.generation ?? 1
    const ordinal = kind === 'transport' ? transportAttemptCount + 1 : 1
    const clientId = [
      'work-stream-continuation',
      identity.workStreamId,
      identity.targetKey,
      generation,
      kind,
      ordinal,
      latest.id,
    ].join(':')
    const delay = kind === 'transport' ? transportContinuationDelay(ordinal, clientId) : continuationDelay(ordinal)
    const pending = {
      status: 'pending' as const,
      triggerExecutionId: latest.id,
      clientId,
      deliveryPrompt: continuationPrompt(locked.stream, target, kind),
      nextAttemptAt: new Date(latest.endedAt.getTime() + delay),
      deliveryAttemptCount: 0,
      deliveryMessageId: null,
      deliveryExecutionId: null,
      lastError: null,
      transportAttemptCount,
      updatedAt: now,
      ...(directCompletion ? { cycleStartedAt: latest.endedAt, progressExecutionId: latest.id } : {}),
    }
    return (
      await tx
        .insert(workflowContinuations)
        .values({ ...identity, generation, cycleStartedAt: latest.endedAt, ...pending })
        .onConflictDoUpdate({
          target: [workflowContinuations.workStreamId, workflowContinuations.targetKey],
          set: pending,
        })
        .returning()
    )[0]
  })
}

async function dispatchTargetContinuation(target: Candidate, clientId: string, now: Date) {
  const afterCommit: Array<() => void | Promise<void>> = []
  const exhausted = await db.transaction(async (tx) => {
    const locked = await lockCandidate(tx, target)
    if (!locked) return
    const where = cycleWhere(identityOf(target))
    const [cycle] = await tx.select().from(workflowContinuations).where(where)
    if (
      !cycle ||
      cycle.status !== 'pending' ||
      cycle.clientId !== clientId ||
      !cycle.nextAttemptAt ||
      cycle.nextAttemptAt > now ||
      (cycle.claimedAt && cycle.claimedAt.getTime() + CONTINUATION_CLAIM_LEASE_MS > now.getTime())
    )
      return
    const latest = await latestExecution(tx, target)
    if (!latest?.endedAt) return
    if (latest.id !== cycle.triggerExecutionId) {
      await tx
        .update(workflowContinuations)
        .set({
          status: 'idle',
          triggerExecutionId: null,
          clientId: null,
          claimToken: null,
          claimedAt: null,
          deliveryPrompt: null,
          nextAttemptAt: null,
          updatedAt: now,
        })
        .where(where)
      return
    }
    const kind = triggerKind(latest)
    if (!kind) return
    if (
      kind === 'normal' &&
      (cycle.normalAttemptCount > 0 || (await listAgentsWithLiveMonitors(tx, [target.agentId], now)).size)
    )
      return
    if (cycle.deliveryAttemptCount >= CONTINUATION_MAX_DELIVERY_ATTEMPTS)
      return exhaustTarget(tx, target, cycle, 'delivery', latest.id, now)
    if (kind === 'transport' && cycle.transportAttemptCount >= TRANSPORT_CONTINUATION_MAX_ATTEMPTS)
      return exhaustTarget(tx, target, cycle, kind, latest.id, now)
    const ordinal = kind === 'transport' ? cycle.transportAttemptCount + 1 : 1
    if (kind === 'transport') {
      const messageIds = await triggerOriginMessages(tx, target, latest.id)
      if (!messageIds.length) return
      await tx
        .update(messages)
        .set({
          pending: false,
          metadata: sql`jsonb_set(${jsonbObjectRecovered(messages.metadata)}, '{terminalTransportReconciledAt}', to_jsonb(statement_timestamp()), true)`,
        })
        .where(and(inArray(messages.id, messageIds), eq(messages.agentId, target.agentId), eq(messages.pending, true)))
      await refreshAgentActivity(target.agentId, tx)
    }
    const receipt = await InboxMessage.persistSystemAgentOnceInTransaction(
      tx,
      {
        recipientId: target.agentId,
        content: cycle.deliveryPrompt ?? continuationPrompt(locked.stream, target, kind),
        metadata: {
          source: 'work-stream-continuation',
          workStreamId: target.workStreamId,
          attemptId: target.attemptId,
          ...(target.kind === 'delivery' ? { deliveryVersion: target.version } : {}),
          clientId,
          generation: cycle.generation,
          kind,
          attempt: ordinal,
        },
        wakeEligible: true,
        deliveryMode: 'steer',
      },
      clientId,
      afterCommit
    )
    const [claim] = await tx
      .update(inbox)
      .set({ deliveredAt: now })
      .where(and(eq(inbox.id, receipt.id), isNull(inbox.deliveredAt)))
      .returning({ id: inbox.id })
    const exactMessage = () =>
      tx
        .select({ id: messages.id, executionId: sql<string | null>`${messages.metadata}->>'executionId'` })
        .from(messages)
        .where(
          and(
            eq(messages.agentId, target.agentId),
            sql`${messages.metadata}->'inboxMessageIds' @> ${JSON.stringify([receipt.id])}::jsonb`
          )
        )
        .limit(1)
    let [message] = await exactMessage()
    let executionId = message?.executionId
    if (!message && claim) {
      const delivery = prepareInboxDelivery([receipt], 'steer', 'steer')
      const queued = await new Agent(locked.agent).queueExecutionInTransaction(
        tx,
        {
          message: delivery.prompt,
          metadata: { ...delivery.metadata, clientId: `${clientId}:inbox` },
        },
        afterCommit
      )
      executionId = queued.id
      ;[message] = await exactMessage()
    }
    if (!message || !executionId) throw new Error('Continuation receipt has no exact accepted execution')
    const [accepted] = await tx
      .select({ context: executions.flowContext })
      .from(executions)
      .where(and(eq(executions.id, executionId), eq(executions.agentId, target.agentId)))
    const bound = workStreamTargetForExecution(
      await currentRoutingFor(target.workStreamId, tx),
      target.workStreamId,
      target.agentId,
      accepted?.context
    )
    if (!bound || workflowContinuationKey(bound) !== identityOf(target).targetKey)
      throw new Error('Continuation receipt belongs to another execution scope')
    await tx
      .update(workflowContinuations)
      .set({
        status: 'delivered',
        normalAttemptCount: kind === 'normal' ? 1 : cycle.normalAttemptCount,
        transportAttemptCount: kind === 'transport' ? ordinal : cycle.transportAttemptCount,
        deliveryAttemptCount: 0,
        lastError: null,
        deliveryMessageId: message.id,
        deliveryExecutionId: executionId,
        nextAttemptAt: null,
        claimToken: null,
        claimedAt: null,
        lastDeliveredAt: now,
        updatedAt: now,
      })
      .where(where)
  })
  if (exhausted) await publishRecoveryDecision(exhausted.recoveryId)
  for (const emit of afterCommit) await emit()
}

/** Record a failed delivery only if the exact logical receipt still owns the pending cycle. */
async function recordDeliveryFailure(target: Candidate, observed: Cycle, error: unknown, now: Date) {
  const locked = await db.transaction(async (tx) => {
    const ready = await lockCandidate(tx, target)
    if (!ready || !observed.clientId) return
    const attempts = observed.deliveryAttemptCount + 1
    await tx
      .update(workflowContinuations)
      .set({
        deliveryAttemptCount: attempts,
        claimToken: null,
        claimedAt: null,
        lastError: lastErrorLine(error),
        nextAttemptAt: new Date(now.getTime() + continuationDelay(attempts)),
        updatedAt: now,
      })
      .where(
        and(
          cycleWhere(observed),
          eq(workflowContinuations.status, 'pending'),
          eq(workflowContinuations.clientId, observed.clientId),
          eq(workflowContinuations.generation, observed.generation),
          eq(workflowContinuations.deliveryAttemptCount, observed.deliveryAttemptCount)
        )
      )
    return true
  })
  if (locked)
    log.warn('Continuation delivery deferred', { workStreamId: target.workStreamId, targetKey: observed.targetKey })
}

/**
 * Reconcile idle and transport continuation by exact workflow target. The periodic
 * worker is not switched over while the old per-stream watchdog is still
 * authoritative. The cutover must fence old workers and import their receipts.
 */
export async function reconcileWorkflowTargetContinuationsOnce({
  squadId,
  now,
}: { squadId?: string; now?: Date } = {}) {
  const observedAt = now ?? (await readDatabaseClock())
  const streams = await db
    .select({ id: workStreams.id })
    .from(workStreams)
    .where(
      and(
        eq(workStreams.status, 'active'),
        isNull(workStreams.pause),
        squadId ? eq(workStreams.squadId, squadId) : undefined
      )
    )
  const routing = await loadCurrentWorkStreamRouting(
    db,
    streams.map(({ id }) => id)
  )
  for (const [workStreamId, view] of routing) {
    for (const target of runnableWorkStreamTargets(view)) {
      const candidate = { ...target, workStreamId }
      const afterCommit: Array<() => void> = []
      const result = await prepareTargetContinuation(candidate, observedAt, afterCommit)
      for (const emit of afterCommit) emit()
      if (result && 'recoveryId' in result) await publishRecoveryDecision(result.recoveryId)
      else if (result?.clientId && result.nextAttemptAt && result.nextAttemptAt <= observedAt) {
        try {
          await dispatchTargetContinuation(candidate, result.clientId, observedAt)
        } catch (error) {
          await recordDeliveryFailure(candidate, result, error, observedAt)
        }
      }
    }
  }
}
