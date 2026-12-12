import { db } from '../../db'
import { currentVmProvisionAttemptId } from '../sandbox/vm/provision-flight'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { WORK_STREAM_ADMITTED_STATUSES } from '@ficus/shared'
import {
  agents,
  executions,
  machineBoxes,
  machineCapacityClaims,
  machines,
  squads,
  workflowBindings,
  workStreamFlowRuns,
  workStreams,
} from '../../db/schema'
import { isVmRuntime } from '../sandbox/runtime'
import type { DbTransaction } from './queries'
import {
  HostCapacityUnavailableError,
  claimHostCapacity,
  pendingStreamBox,
  readHostCapacity,
  type HostClaimResult,
} from './host-capacity-store'

export { HostCapacityUnavailableError } from './host-capacity-store'

/** Reserve a pending participant and its shared box before flow dispatch creates
 * agents. Sticky/pinned squad placement is authoritative. Unbound work tries
 * existing shared machines only: saturation never provisions infrastructure.
 * With no registered ready target, normal placement/bootstrap remains the
 * authority; its physical start must acquire the same quota gate after placement.
 */
export async function reserveWorkStreamHostCapacity(
  tx: DbTransaction,
  input: { squadId: string; streamId: string }
): Promise<HostClaimResult> {
  if (!isVmRuntime()) return { allowed: true }
  const [squad] = await tx.select({ machineId: squads.machineId }).from(squads).where(eq(squads.id, input.squadId))
  const sandboxId = `squad_${input.squadId}`
  const [box] = await tx
    .select({ machineId: machineBoxes.machineId })
    .from(machineBoxes)
    .where(eq(machineBoxes.sandboxId, sandboxId))
  // A non-ready explicit pin belongs to the normal placement/readiness retry
  // path, not a silent admission refusal. Unreachable recorded placements can move.
  if (squad?.machineId && !(await machineIsReady(tx, squad.machineId))) return { allowed: true }
  const pinned = squad?.machineId ?? (box && (await machineIsReady(tx, box.machineId)) ? box.machineId : undefined)
  const candidates = pinned
    ? [{ id: pinned }]
    : await tx
        .select({ id: machines.id })
        .from(machines)
        .where(and(eq(machines.status, 'ready'), eq(machines.scope, 'shared')))
        .orderBy(asc(machines.createdAt), asc(machines.id))
  if (candidates.length === 0) return { allowed: true }
  let result: HostClaimResult = { allowed: false, reason: 'unknown' }
  for (const machine of candidates) {
    result = await claimHostCapacity(tx, { kind: 'stream', workStreamId: input.streamId }, [
      { machineId: machine.id, sandboxId },
      { machineId: machine.id, sandboxId: pendingStreamBox(input.streamId) },
    ])
    if (result.allowed || result.reason === 'busy') return result
  }
  return result
}

/** Actual accessible sandbox identities replace the pending stream agent.
 * Pickup commits this reservation with its queued -> running CAS. Placement
 * remains authoritative and rechecks capacity before any physical setup.
 */
export async function reserveExecutionHostCapacity(
  tx: DbTransaction,
  input: { executionId: string; agentId: string; sandboxIds: string[] }
): Promise<HostClaimResult> {
  if (!isVmRuntime() || !input.sandboxIds.length) return { allowed: true }
  const [turn] = await tx
    .select({ context: executions.flowContext })
    .from(executions)
    .where(and(eq(executions.id, input.executionId), eq(executions.agentId, input.agentId)))
  const [owned] =
    turn && !turn.context
      ? await tx
          .select({ id: workflowBindings.workStreamId })
          .from(workflowBindings)
          .where(eq(workflowBindings.agentId, input.agentId))
      : []
  const scopeId = turn?.context?.workStreamId ?? owned?.id
  // The execution's captured scope wins. For old unattributed crew turns,
  // substitute a pending box only when one pre-flow stream owns the demand.
  const scopes = turn
    ? await tx
        .select({ id: workStreams.id })
        .from(workStreams)
        .where(
          and(
            inArray(workStreams.status, WORK_STREAM_ADMITTED_STATUSES),
            scopeId
              ? eq(workStreams.id, scopeId)
              : sql`${input.agentId}::uuid = ANY(${workStreams.agentIds}) AND NOT EXISTS (
        SELECT 1 FROM ${workStreamFlowRuns} WHERE ${workStreamFlowRuns.workStreamId} = ${workStreams.id} AND ${workStreamFlowRuns.activated}
      )`
          )
        )
        .limit(2)
    : []
  const stream = scopes.length === 1 ? scopes[0] : undefined
  const [reserved] = stream
    ? await tx
        .select({ id: machineCapacityClaims.machineId })
        .from(machineCapacityClaims)
        .where(
          and(
            eq(machineCapacityClaims.streamId, stream.id),
            eq(machineCapacityClaims.sandboxId, pendingStreamBox(stream.id))
          )
        )
    : []
  const planned = [] as { sandboxId: string; machineId?: string }[]
  for (const sandboxId of new Set(input.sandboxIds)) {
    const [box] = await tx
      .select({ machineId: machineBoxes.machineId })
      .from(machineBoxes)
      .where(eq(machineBoxes.sandboxId, sandboxId))
    let pin: string | null | undefined
    if (sandboxId.startsWith('squad_')) {
      const [squad] = await tx
        .select({ machineId: squads.machineId })
        .from(squads)
        .where(eq(squads.id, sandboxId.slice('squad_'.length)))
      pin = squad?.machineId
    } else {
      const ownerId = sandboxId.startsWith('agent_') ? sandboxId.slice('agent_'.length) : input.agentId
      const [owner] = await tx.select({ machineId: agents.machineId }).from(agents).where(eq(agents.id, ownerId))
      pin = owner?.machineId
    }
    if (pin && !(await machineIsReady(tx, pin))) return { allowed: true }
    planned.push({
      sandboxId,
      machineId: pin ?? (box && (await machineIsReady(tx, box.machineId)) ? box.machineId : undefined),
    })
  }
  const candidates =
    reserved && (await machineIsReady(tx, reserved.id))
      ? [reserved]
      : await tx
          .select({ id: machines.id })
          .from(machines)
          .where(and(eq(machines.status, 'ready'), eq(machines.scope, 'shared')))
          .orderBy(asc(machines.createdAt), asc(machines.id))
  if (!candidates.length) {
    const known = planned.find((resource) => resource.machineId)
    if (!known) return { allowed: true } // normal first-host bootstrap, gated again after placement
    candidates.push({ id: known.machineId! })
  }
  let result: HostClaimResult = { allowed: false, reason: 'unknown' }
  for (const candidate of candidates) {
    result = await claimHostCapacity(
      tx,
      {
        kind: 'execution',
        executionId: input.executionId,
        workStreamId: stream?.id,
      },
      planned.map((resource) => ({ sandboxId: resource.sandboxId, machineId: resource.machineId ?? candidate.id }))
    )
    if (result.allowed || result.reason === 'busy') return result
  }
  return result
}

/** The claim follows the entire coalesced physical generation, not the SSH
 * call or a timer. Returning from this function closes the short transaction;
 * the generation's terminal record is what releases its host startup lane.
 */
export async function reservePhysicalHostCapacity(machineId: string, sandboxId: string): Promise<void> {
  const provisionAttemptId = currentVmProvisionAttemptId()
  if (provisionAttemptId === undefined) throw new Error('Physical host admission requires a provision generation')
  const result = await db.transaction(async (tx) => {
    const workStreamId = await streamForSandbox(tx, sandboxId)
    const background = !(await sandboxHasWaitingWork(tx, sandboxId))
    return claimHostCapacity(tx, { kind: 'provision', provisionAttemptId, workStreamId, background }, [
      { machineId, sandboxId },
    ])
  })
  if (!result.allowed) throw new HostCapacityUnavailableError(result)
}

/** Execution states in which a turn is waiting on (or setting up) its boxes. */
const WAITING_EXECUTION_STATUSES = ['queued', 'waiting-sandbox', 'running'] as const

/**
 * Whether a turn is waiting on this box: an execution of its agent (`agent_<id>`)
 * or of any agent in its squad (`squad_<id>`, `consultants_<id>`) is queued,
 * waiting for a sandbox or running. Everything else (warmups, spec reconciles,
 * devbox prewarm, unknown roles) is background and cannot take the last free
 * startup slot (host-capacity-policy.ts). Squad granularity over-counts slightly
 * (any squad turn marks the squad's boxes), which only ever favors a start.
 */
export async function sandboxHasWaitingWork(tx: DbTransaction, sandboxId: string): Promise<boolean> {
  const agentMatch = /^agent_([0-9a-f-]{36})$/.exec(sandboxId)
  const squadMatch = /^(?:squad|consultants)_([0-9a-f-]{36})$/.exec(sandboxId)
  if (!agentMatch && !squadMatch) return false
  const [row] = await tx
    .select({ id: executions.id })
    .from(executions)
    .innerJoin(agents, eq(agents.id, executions.agentId))
    .where(
      and(
        inArray(executions.status, [...WAITING_EXECUTION_STATUSES]),
        agentMatch ? eq(agents.id, agentMatch[1]!) : eq(agents.squadId, squadMatch![1]!)
      )
    )
    .limit(1)
  return row !== undefined
}

async function streamForSandbox(tx: DbTransaction, sandboxId: string): Promise<string | undefined> {
  if (!sandboxId.startsWith('agent_')) return undefined
  const [stream] = await tx
    .select({ id: workStreams.id })
    .from(workflowBindings)
    .innerJoin(workStreams, eq(workStreams.id, workflowBindings.workStreamId))
    .where(
      and(
        inArray(workStreams.status, WORK_STREAM_ADMITTED_STATUSES),
        sql`${workflowBindings.agentId}::text = ${sandboxId.slice(6)}`
      )
    )
    .limit(1)
  return stream?.id
}

/** Placement preflight only; concurrent physical starts still claim atomically. */
export async function canHostSandbox(machineId: string, sandboxId: string): Promise<boolean> {
  if (!isVmRuntime()) return true
  return db.transaction(async (tx) => {
    const workStreamId = await streamForSandbox(tx, sandboxId)
    return (await readHostCapacity(tx, machineId, sandboxId ? [sandboxId] : [], workStreamId)).allowed
  })
}

/** Header readout uses only durable facts: no SSH/probe and no idle-box wake. */
export async function readSandboxHostCapacity(sandboxId: string, squadId?: string) {
  return db
    .transaction(async (tx) => {
      const [box] = await tx
        .select({ machineId: machineBoxes.machineId })
        .from(machineBoxes)
        .where(eq(machineBoxes.sandboxId, sandboxId))
      const [squad] = squadId
        ? await tx.select({ machineId: squads.machineId }).from(squads).where(eq(squads.id, squadId))
        : []
      const [planned] = await tx
        .select({ machineId: machineCapacityClaims.machineId })
        .from(machineCapacityClaims)
        .innerJoin(workStreams, eq(workStreams.id, machineCapacityClaims.streamId))
        .where(
          and(
            eq(machineCapacityClaims.sandboxId, sandboxId),
            inArray(workStreams.status, WORK_STREAM_ADMITTED_STATUSES)
          )
        )
        .limit(1)
      const machineId = box?.machineId ?? squad?.machineId ?? planned?.machineId
      return machineId ? readHostCapacity(tx, machineId, [sandboxId]) : undefined
    })
    .catch(() => ({ allowed: false, reason: 'unknown' as const }))
}

async function machineIsReady(tx: DbTransaction, machineId: string): Promise<boolean> {
  const [machine] = await tx.select({ status: machines.status }).from(machines).where(eq(machines.id, machineId))
  return machine?.status === 'ready'
}
