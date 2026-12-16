import { loadWorkflowBriefSteps } from '../workflows/run-brief'
import {
  ACTIVITY_WORK_STREAM_CARD_LIMIT,
  resolveCodeHostReference,
  viewerCanActOnWait,
  workStreamNeedsHumanAttention,
  workStreamWaitDisplayType,
  workStreamWaitNeedsHuman,
  workStreamWaitsOnViewer,
  type ActivityWorkStreamCard,
  type GlobalActivityPresence,
  type WorkStreamDeliveryPresentation,
  type WorkStreamViewer,
  type WorkStreamViewerFacts,
  workStreamDeliveryCiState,
  workStreamDeliveryContextLabels,
  sortCanonicalWorkStreams,
  type WorkStreamPriority,
  type WorkStreamStatus,
} from '@ficus/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db'
import { agents, workStreams } from '../../db/schema'
import type { Identity } from '../rbac'
import { resolveWorkStreamViewers } from '../rbac/work-stream-viewer'
import { EMPTY_USER_ATTENTION, loadUserAttention } from '../attention/resolver'
import { computeDerivedStates } from '../work-streams/derived-state'
import { computePriorityAnnotations } from '../work-streams/priority-annotations'
import { computeAutomatedReviewGates, type AutomatedReviewGateStream } from '../work-streams/automated-review-gate'
import { loadInactiveAssignedReviewersForOpenGates } from '../workflows/reviewers'
import { resolveGlobalActivityAccess, resolveSquadActivityAccess } from './access'
import type { GlobalActivitySquadAccess } from './global-activity'
import { loadWorkStreamSteps } from './row-context'
import { presentWorkStreamSummary, streamSummariesEnabled } from '../stream-summaries/visibility'
import { activityRetentionFloor } from '../squad/activity-cursor'

/**
 * Build the global activity presence strip from only the squads and resource
 * types the authenticated identity may read. Callers supply no squad ids: the
 * same per-squad resolver as the global activity feed is authoritative here.
 */
/**
 * `steps`: each card also carries its flow's Progress list (one more read for the returned cards).
 * `order: 'canonical'`: the returned cards are in the order every work stream list uses
 * (sortCanonicalWorkStreams: what is being worked on first, waiting and queued after). Which cards are
 * returned is decided as before; only their order changes.
 */
export interface ActivityPresenceOptions {
  steps?: boolean
  order?: 'canonical'
}

export async function projectGlobalActivityPresence(
  identity: Identity,
  options: ActivityPresenceOptions = {}
): Promise<GlobalActivityPresence> {
  return projectActivityPresence(identity, await resolveGlobalActivityAccess(identity), options)
}

/** One squad's presence (the squad Activity tab); null when the identity cannot read its activity. */
export async function projectSquadActivityPresence(
  identity: Identity,
  squadId: string
): Promise<GlobalActivityPresence | null> {
  const access = await resolveSquadActivityAccess(identity, squadId)
  return access ? projectActivityPresence(identity, [{ squadId, access }]) : null
}

/** Aggregate CI from delivery tracking only (shared with clients as `workStreamDeliveryCiState`). */
export const deliveryCiState = workStreamDeliveryCiState

function primaryPullRequest(
  metadata: unknown,
  delivery: WorkStreamDeliveryPresentation | undefined
): ActivityWorkStreamCard['pullRequest'] {
  const reference = resolveCodeHostReference(metadata)
  const number = reference?.changeRequest?.number
  if (!reference || !number) return null
  const url =
    reference.changeRequest?.url ??
    (reference.integration === 'github' ? `https://github.com/${reference.repository}/pull/${number}` : undefined)
  const observed = delivery?.explanation?.pullRequests?.find((pr) => pr.number === number)?.state
  return { number, repository: reference.repository, ...(url ? { url } : {}), state: observed ?? 'open' }
}

export async function projectActivityPresence(
  identity: Identity,
  access: GlobalActivitySquadAccess[],
  options: ActivityPresenceOptions = {}
): Promise<GlobalActivityPresence> {
  const agentSquadIds = access.filter((entry) => entry.access.agentsRead).map((entry) => entry.squadId)
  const workStreamSquadIds = access.filter((entry) => entry.access.workstreamsRead).map((entry) => entry.squadId)

  const [workingAgents, activeStreams, attention] = await Promise.all([
    agentSquadIds.length === 0
      ? []
      : db
          .select({ id: agents.id })
          .from(agents)
          .where(and(inArray(agents.squadId, agentSquadIds), eq(agents.status, 'active'))),
    workStreamSquadIds.length === 0
      ? []
      : db
          .select({
            id: workStreams.id,
            number: workStreams.number,
            title: workStreams.title,
            squadId: workStreams.squadId,
            status: workStreams.status,
            priority: workStreams.priority,
            pause: workStreams.pause,
            metadata: workStreams.metadata,
            createdAt: workStreams.createdAt,
            updatedAt: workStreams.updatedAt,
            agentIds: workStreams.agentIds,
            assignedReviewerIds: workStreams.assignedReviewerIds,
            requestingUserId: workStreams.requestingUserId,
          })
          .from(workStreams)
          .where(
            and(inArray(workStreams.squadId, workStreamSquadIds), inArray(workStreams.status, ['queued', 'active']))
          ),
    identity.type === 'user' ? loadUserAttention(identity.userId) : EMPTY_USER_ATTENTION,
  ])

  const derived = await computeDerivedStates(activeStreams)
  const inactiveReviewers = await loadInactiveAssignedReviewersForOpenGates(activeStreams, derived)
  const workingAgentIds = workingAgents.map((agent) => agent.id).sort()
  // The strip is a personal summary: muting a kind removes that squad's work from ITS count and
  // from nobody else's. Agents are not attention-scoped — the working count is about the instance.
  // "Waiting on you" is about this viewer, applied here per request: a stream needing a person
  // counts only when the viewer may act on one of its waits, by the shared rule every client shows.
  const facts = new Map(
    activeStreams.map((stream) => {
      const presentation = derived.get(stream.id)
      return [
        stream.id,
        {
          status: stream.status,
          pause: stream.pause,
          delivery: presentation?.delivery,
          derivedState: presentation?.derivedState,
          openWaits: presentation?.openWaits,
          assignedReviewerIds: stream.assignedReviewerIds,
          inactiveAssignedReviewerIds: inactiveReviewers.get(stream.id),
          requestingUserId: stream.requestingUserId,
        },
      ]
    })
  )
  const needingPerson = activeStreams.filter((stream) => workStreamNeedsHumanAttention(facts.get(stream.id)!))
  // Cards label every open wait for the viewer too, so squads with any open wait need one.
  const viewers = await resolveWorkStreamViewers(identity, [
    ...needingPerson.map((stream) => stream.squadId),
    ...activeStreams.filter((stream) => facts.get(stream.id)!.openWaits?.length).map((stream) => stream.squadId),
  ])
  const needsYou = new Set(
    needingPerson
      .filter((stream) => {
        if (attention.forWorkStream(stream.id, stream.squadId).decisions === 'mute') return false
        return workStreamWaitsOnViewer(facts.get(stream.id)!, viewers.get(stream.squadId))
      })
      .map((stream) => stream.id)
  )
  const shownStreams = activeStreams.filter(
    (stream) => attention.forWorkStream(stream.id, stream.squadId).progress !== 'mute'
  )

  return {
    workingAgentIds,
    workingCount: workingAgentIds.length,
    needsYouCount: needsYou.size,
    streamCount: shownStreams.length,
    streams: await buildWorkStreamCards(
      shownStreams,
      derived,
      facts,
      needsYou,
      new Set(agentSquadIds),
      viewers,
      options
    ),
  }
}

async function buildWorkStreamCards(
  streams: Array<{
    id: string
    number: number
    title: string
    squadId: string
    status: 'queued' | 'active' | 'done' | 'canceled'
    pause?: unknown
    metadata: unknown
    priority: WorkStreamPriority
    createdAt: Date
    updatedAt: Date
  }>,
  derived: Awaited<ReturnType<typeof computeDerivedStates>>,
  factsByStream: ReadonlyMap<string, WorkStreamViewerFacts>,
  needsYou: Set<string>,
  agentReadableSquads: Set<string>,
  viewers: Map<string, WorkStreamViewer>,
  options: ActivityPresenceOptions = {}
): Promise<ActivityWorkStreamCard[]> {
  if (!streams.length) return []
  const agentStreamIds = streams.filter((stream) => agentReadableSquads.has(stream.squadId)).map((stream) => stream.id)
  const [working, lastEvents] = await Promise.all([
    agentStreamIds.length
      ? db.execute<{ work_stream_id: string; agent_id: string }>(sql`
          SELECT b.work_stream_id,a.id agent_id FROM workflow_bindings b JOIN agents a ON a.id=b.agent_id
          WHERE b.work_stream_id IN (${uuidList(agentStreamIds)}) AND a.status='active' ORDER BY a.id`)
      : [],
    agentStreamIds.length
      ? db.execute(workStreamLastEventsSql(agentStreamIds, activityRetentionFloor(new Date())))
      : [],
  ])
  const workingByStream = new Map<string, string[]>()
  for (const row of working as Array<{ work_stream_id: string; agent_id: string }>)
    workingByStream.set(row.work_stream_id, [...(workingByStream.get(row.work_stream_id) ?? []), row.agent_id])
  const lastEventByStream = new Map(
    (lastEvents as Array<{ work_stream_id: string; last_at: Date | string }>).map((row) => [
      row.work_stream_id,
      new Date(row.last_at).toISOString(),
    ])
  )
  const lastEventAt = (stream: (typeof streams)[number]) => {
    const updatedAt = new Date(stream.updatedAt).toISOString()
    const event = lastEventByStream.get(stream.id)
    return event && event > updatedAt ? event : updatedAt
  }

  // Order and cap first: only the returned cards pay for reading their flow step.
  const newest = [...streams]
    .sort(
      (a, b) =>
        Number(needsYou.has(b.id)) - Number(needsYou.has(a.id)) ||
        lastEventAt(b).localeCompare(lastEventAt(a)) ||
        b.number - a.number
    )
    .slice(0, ACTIVITY_WORK_STREAM_CARD_LIMIT)
  const shown = options.order === 'canonical' ? await inCanonicalOrder(newest, derived) : newest
  const [steps, progress] = await Promise.all([
    loadWorkStreamSteps(shown),
    options.steps
      ? loadWorkflowBriefSteps(
          shown.map((stream) => ({
            id: stream.id,
            status: stream.status,
            paused: !!stream.pause,
            openWaits: factsByStream.get(stream.id)!.openWaits ?? [],
            slotWait: derived.get(stream.id)?.slotWait,
          }))
        )
      : undefined,
  ])
  const summariesEnabled = streamSummariesEnabled()

  return shown.map((stream): ActivityWorkStreamCard => {
    const presentation = derived.get(stream.id)
    const facts = factsByStream.get(stream.id)!
    const openWaits = facts.openWaits ?? []
    const delivery = presentation?.delivery
    const deliveryContext = workStreamDeliveryContextLabels({ delivery, deliveryHeldBy: presentation?.deliveryHeldBy })
    const step = steps.get(stream.id) ?? null
    // The summary paraphrases participants' chat, so it needs agents:read like their Activity rows.
    const summary = agentReadableSquads.has(stream.squadId)
      ? presentWorkStreamSummary(stream.metadata, { status: stream.status, step }, summariesEnabled)
      : undefined
    return {
      id: stream.id,
      number: stream.number,
      squadId: stream.squadId,
      title: stream.title,
      status: stream.status,
      step,
      waits: openWaits.map((wait) => {
        const needsPerson = workStreamWaitNeedsHuman(wait, { openWaits, delivery })
        return {
          type: workStreamWaitDisplayType(wait),
          needsYou: needsPerson,
          // Whether this viewer is that person (the shared rule): "Waiting on you: review" only then.
          you: needsPerson && viewerCanActOnWait(wait, facts, viewers.get(stream.squadId)),
        }
      }),
      needsYou: needsYou.has(stream.id),
      pullRequest: primaryPullRequest(stream.metadata, delivery),
      ci: deliveryCiState(delivery),
      // A delivery a dependency holds names it ("Waiting on #2028"); narrow rows read "Dependency".
      deliveryLabel: deliveryContext.label,
      deliveryShortLabel: deliveryContext.shortLabel,
      workingAgentIds: workingByStream.get(stream.id) ?? [],
      lastEventAt: lastEventAt(stream),
      // Already computed for needsYou above: no extra read.
      ...(presentation?.derivedState ? { derivedState: presentation.derivedState } : {}),
      ...(presentation?.slotWait ? { slotWait: presentation.slotWait } : {}),
      ...(summary ? { summary: summary.text, summaryGeneratedAt: summary.generatedAt } : {}),
      ...(progress?.has(stream.id) ? { steps: progress.get(stream.id) } : {}),
    }
  })
}

/** The cards' streams in the order the work stream lists use, from the same facts those lists sort by. */
async function inCanonicalOrder<
  T extends AutomatedReviewGateStream & { status: WorkStreamStatus; priority: WorkStreamPriority; createdAt: Date },
>(streams: T[], derived: Awaited<ReturnType<typeof computeDerivedStates>>): Promise<T[]> {
  if (streams.length < 2) return streams
  const [priorities, automatedReviewGates] = await Promise.all([
    computePriorityAnnotations(streams),
    computeAutomatedReviewGates(streams, derived),
  ])
  const byId = new Map(streams.map((stream) => [stream.id, stream]))
  return sortCanonicalWorkStreams(
    streams.map((stream) => ({
      ...stream,
      ...(priorities.get(stream.id) ?? {}),
      ...(derived.get(stream.id) ?? {}),
      ...(automatedReviewGates.has(stream.id) ? { automatedReviewGate: true } : {}),
    }))
  ).map((sorted) => byId.get(sorted.id)!)
}

const uuidList = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`,`
  )

/**
 * Newest retained Activity row of each stream's bound participants: one `LIMIT 1` probe of
 * `idx_squad_activity_agent` (squad, agent, at DESC NULLS LAST; the ORDER BY must match it or
 * Postgres sorts the participant's whole history) per participant, never a scan of their
 * history. A stream's own rows (creation, waits, handoffs, PR events) have no index ordered by
 * time, so they are not read; the stream's `updatedAt` stands in for them, and the events that
 * matter to a participant (PR and CI notices, handoffs) reach its inbox and so its rows anyway.
 */
export function workStreamLastEventsSql(streamIds: string[], retentionFloor: Date) {
  // MATERIALIZED pins the join order: participants are resolved first, then probed once each.
  // Inlined, the planner can run the probe for every binding x stream pair before filtering.
  return sql`
    WITH participants AS MATERIALIZED (
      SELECT b.work_stream_id,b.agent_id,ws.squad_id FROM workflow_bindings b
      JOIN work_streams ws ON ws.id=b.work_stream_id
      WHERE b.work_stream_id IN (${uuidList(streamIds)})
    )
    SELECT p.work_stream_id,max(latest.at) AS last_at
    FROM participants p
    CROSS JOIN LATERAL (
      SELECT sa.at FROM squad_activity sa
      WHERE sa.squad_id=p.squad_id AND sa.agent_id=p.agent_id AND sa.at>=${retentionFloor.toISOString()}::timestamptz
      ORDER BY sa.at DESC NULLS LAST LIMIT 1
    ) latest
    GROUP BY p.work_stream_id`
}
