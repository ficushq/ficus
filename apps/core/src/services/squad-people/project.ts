/**
 * GET /api/squads/:id/people: the People tab of one squad, read straight from the database. A page
 * load never asks a model for anything; it shows the summary the background refresh last saved.
 */
import { sql } from 'drizzle-orm'
import {
  SQUAD_PEOPLE_WINDOW_MS,
  type SquadPeopleResponse,
  type SquadPeopleWindow,
  type SquadPerson,
  type SquadPersonAgentRef,
  type SquadPersonWorkStreamRef,
} from '@ficus/shared'
import { db } from '../../db'
import { presenceProfile, personName } from '../ws/presence'
import { loadPersonActions } from './actions'
import { loadStoredPersonSummaries } from './runtime'
import { currentSummary, summaryKey } from './service'
import { groupPersonActivity } from './timeline'
import { personSummariesEnabled } from './visibility'

/** Actions read per page load at most, newest kept: far above one squad's people activity in a month. */
const PAGE_ACTION_LIMIT = 20_000

const rows = <T>(result: unknown) => result as T[]

export async function projectSquadPeople(input: {
  squadId: string
  window: SquadPeopleWindow
  now?: Date
  enabled?: boolean
}): Promise<SquadPeopleResponse> {
  const now = input.now ?? new Date()
  const enabled = input.enabled ?? personSummariesEnabled()
  const windowStart = new Date(now.getTime() - SQUAD_PEOPLE_WINDOW_MS[input.window])
  const actions = await loadPersonActions({
    squadId: input.squadId,
    since: windowStart,
    limit: PAGE_ACTION_LIMIT,
  })
  const people = groupPersonActivity(actions)
  const streamIds = new Set<string>()
  const agentIds = new Set<string>()
  for (const person of people)
    for (const row of person.timeline) {
      if (row.workStreamId) streamIds.add(row.workStreamId)
      if (row.agentId) agentIds.add(row.agentId)
    }
  const userIds = people.map((person) => person.userId)
  const [streams, agentRefs, summaries, profiles] = await Promise.all([
    loadStreamRefs(input.squadId, [...streamIds]),
    loadAgentRefs(input.squadId, [...agentIds]),
    enabled ? loadStoredPersonSummaries(input.squadId, userIds) : Promise.resolve(new Map()),
    Promise.all(userIds.map((userId) => presenceProfile(userId))),
  ])
  return {
    squadId: input.squadId,
    window: input.window,
    summariesEnabled: enabled,
    people: people.map((person, index): SquadPerson => {
      // A summary whose newest action has left the window no longer describes it.
      const summary = currentSummary(summaries.get(summaryKey(person.userId, input.window)) ?? null, windowStart)
      return {
        userId: person.userId,
        // Names only, never an email: a squad reader may not hold users:read.
        name: personName({ ...profiles[index], email: null }, false),
        look: profiles[index].look,
        lastActiveAt: person.lastActiveAt.toISOString(),
        counts: person.counts,
        summary: summary ? { text: summary.text, generatedAt: summary.generatedAt.toISOString() } : null,
        timeline: person.timeline.map((row) => ({
          id: row.id,
          kind: row.kind,
          at: row.at.toISOString(),
          count: row.count,
          workStream: row.workStreamId ? (streams.get(row.workStreamId) ?? null) : null,
          agent: row.agentId ? (agentRefs.get(row.agentId) ?? null) : null,
          detail: row.detail,
        })),
      }
    }),
  }
}

/** Streams of this squad only: a reference to another squad's stream is dropped. */
async function loadStreamRefs(squadId: string, ids: string[]): Promise<Map<string, SquadPersonWorkStreamRef>> {
  if (!ids.length) return new Map()
  const result = rows<{ id: string; number: number; title: string }>(
    await db.execute(sql`
      SELECT id, number, title FROM work_streams
      WHERE squad_id=${squadId}::uuid AND id IN (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`,`
      )})`)
  )
  return new Map(result.map((row) => [row.id, { id: row.id, number: Number(row.number), title: row.title }]))
}

/** Agents of this squad only. */
async function loadAgentRefs(squadId: string, ids: string[]): Promise<Map<string, SquadPersonAgentRef>> {
  if (!ids.length) return new Map()
  const result = rows<{ id: string; agent_type_id: string; name: string | null; purpose: string | null }>(
    await db.execute(sql`
      SELECT id, agent_type_id, metadata->>'name' name, metadata->>'purpose' purpose FROM agents
      WHERE squad_id=${squadId}::uuid AND id IN (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`,`
      )})`)
  )
  return new Map(
    result.map((row) => [
      row.id,
      { id: row.id, agentTypeId: row.agent_type_id, name: row.name || null, purpose: row.purpose || null },
    ])
  )
}
