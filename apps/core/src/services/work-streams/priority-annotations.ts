import { inArray } from 'drizzle-orm'
import {
  computeEffectivePriorities,
  isDependencyEdgeSatisfied,
  type WorkStreamCapacity,
  type WorkStreamPriority,
} from '@ficus/shared'
import { admissionOrder } from './arrivals'
import { deriveWorkStreamCapacities } from './capacity'
import { db } from '../../db'
import { workStreams } from '../../db/schema'
import { admissionBlockedStreamIds } from './wait-scope'

export interface PriorityAnnotations {
  effectivePriority: WorkStreamPriority
  /** Title of the dependent that produced the boost — only when effective differs from stored. */
  effectivePriorityVia?: string
  /** 1-based admission-queue position — only for ELIGIBLE (deps-done) `queued` streams. */
  queuePosition?: number
  /** Queued but dep-blocked: not in the admission order until every dependency is done. */
  waitingOnDependencies?: boolean
  /** Which kind of waiting the stream is in (see services/work-streams/capacity.ts). */
  capacity?: WorkStreamCapacity
}

/**
 * Compute the surfaced priority annotations for a set of streams: effective
 * priority (blocker boosting over each stream's squad graph), the boosting
 * dependent's title when it differs from the stored priority, and the
 * admission-queue position for queued streams (ordered exactly like the
 * admission controller: effective priority desc, a person's pending work
 * first, created_at asc, id asc).
 */
export async function computePriorityAnnotations(
  streams: { id: string; squadId: string }[]
): Promise<Map<string, PriorityAnnotations>> {
  const result = new Map<string, PriorityAnnotations>()
  const squadIds = [...new Set(streams.map((s) => s.squadId))]
  if (squadIds.length === 0) return result

  const rows = await db
    .select({
      id: workStreams.id,
      squadId: workStreams.squadId,
      title: workStreams.title,
      status: workStreams.status,
      priority: workStreams.priority,
      dependsOn: workStreams.dependsOn,
      dependencyEdges: workStreams.dependencyEdges,
      createdAt: workStreams.createdAt,
      pause: workStreams.pause,
      assigneeAgentId: workStreams.assigneeAgentId,
      agentIds: workStreams.agentIds,
    })
    .from(workStreams)
    .where(inArray(workStreams.squadId, squadIds))

  // Dependencies may live outside the loaded squads — resolve unknown ids
  // globally so eligibility matches the admission controller exactly.
  const knownIds = new Set(rows.map((r) => r.id))
  const externalDepIds = [
    ...new Set(rows.filter((r) => r.status === 'queued').flatMap((r) => r.dependsOn ?? [])),
  ].filter((id) => !knownIds.has(id))
  const externalDeps =
    externalDepIds.length > 0
      ? await db
          .select({ id: workStreams.id, status: workStreams.status })
          .from(workStreams)
          .where(inArray(workStreams.id, externalDepIds))
      : []
  const statusOf = new Map<string, string>([
    ...rows.map((r): [string, string] => [r.id, r.status]),
    ...externalDeps.map((r): [string, string] => [r.id, r.status]),
  ])
  const isDepsSatisfied = (row: Pick<(typeof rows)[number], 'dependsOn' | 'dependencyEdges'>): boolean =>
    (row.dependsOn ?? []).every((d) => isDependencyEdgeSatisfied(row.dependencyEdges, d, statusOf.get(d)))

  // Open waits gate admissibility exactly like the admission controller: a wait on the whole stream,
  // or a wait on every active branch of its flow, holds the stream out of the queue.
  const queuedIds = rows.filter((r) => r.status === 'queued').map((r) => r.id)
  const hasOpenWait = await admissionBlockedStreamIds(db, queuedIds)

  const wanted = new Set(streams.map((s) => s.id))
  const queueLengths = new Map<string, number>()
  for (const squadId of squadIds) {
    const squadRows = rows.filter((r) => r.squadId === squadId)
    const graph = squadRows.map((r) => ({
      id: r.id,
      title: r.title,
      priority: r.priority,
      status: r.status,
      dependsOn: r.dependsOn ?? [],
    }))
    const effective = computeEffectivePriorities(graph)
    const titleOf = new Map(squadRows.map((r) => [r.id, r.title]))

    // Position counts ELIGIBLE queued streams only — a dep-blocked stream is
    // not "next in line" no matter how old or high-priority it is. Eligibility
    // and order are admission's own (rule (a) or (b), person-first ties).
    const queueOrder = await admissionOrder(
      db,
      squadRows
        .filter((r) => r.status === 'queued' && !r.pause && isDepsSatisfied(r))
        .map((r) => ({
          id: r.id,
          createdAt: r.createdAt,
          effective: effective.get(r.id)?.effective ?? r.priority,
        })),
      hasOpenWait
    )
    const positions = new Map(queueOrder.map((entry, index) => [entry.id, index + 1]))

    for (const row of squadRows) {
      if (!wanted.has(row.id)) continue
      const entry = effective.get(row.id)
      const effectivePriority = entry?.effective ?? row.priority
      const annotations: PriorityAnnotations = { effectivePriority }
      if (effectivePriority !== row.priority && entry?.viaId) {
        annotations.effectivePriorityVia = titleOf.get(entry.viaId) ?? entry.viaId
      }
      const position = positions.get(row.id)
      if (position !== undefined) {
        annotations.queuePosition = position
        queueLengths.set(row.id, queueOrder.length)
      }
      if (row.status === 'queued' && !isDepsSatisfied(row)) annotations.waitingOnDependencies = true
      result.set(row.id, annotations)
    }
  }
  const capacities = await deriveWorkStreamCapacities(
    db,
    rows.filter((row) => wanted.has(row.id)),
    new Map(
      [...result].flatMap(([id, annotations]) =>
        annotations.queuePosition === undefined
          ? []
          : [[id, { position: annotations.queuePosition, queueLength: queueLengths.get(id)! }] as const]
      )
    )
  )
  for (const [id, capacity] of capacities) result.get(id)!.capacity = capacity
  return result
}
