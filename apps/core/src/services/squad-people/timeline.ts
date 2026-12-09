/**
 * Pure grouping of a squad's raw person actions into People cards: per person, the newest action,
 * the count chips and a timeline where a day's messages in one chat read as one row.
 */
import { SQUAD_PERSON_TIMELINE_LIMIT, type SquadPersonActionKind, type SquadPersonCounts } from '@ficus/shared'
import type { PersonActionRow } from './actions'

export interface PersonTimelineRow {
  id: string
  kind: SquadPersonActionKind
  at: Date
  count: number
  workStreamId: string | null
  agentId: string | null
  detail: string | null
}

export interface PersonActivity {
  userId: string
  lastActiveAt: Date
  counts: SquadPersonCounts
  /** Newest first. */
  timeline: PersonTimelineRow[]
}

const utcDay = (at: Date) => at.toISOString().slice(0, 10)

/** One entry per person with any action, most recently active first. `rows` must be newest first. */
export function groupPersonActivity(
  rows: readonly PersonActionRow[],
  timelineLimit = SQUAD_PERSON_TIMELINE_LIMIT
): PersonActivity[] {
  const people = new Map<string, PersonActivity & { chatRows: Map<string, PersonTimelineRow> }>()
  for (const row of rows) {
    let person = people.get(row.userId)
    if (!person) {
      person = {
        userId: row.userId,
        lastActiveAt: row.at,
        counts: { chats: 0, answers: 0, reviews: 0, started: 0 },
        timeline: [],
        chatRows: new Map(),
      }
      people.set(row.userId, person)
    }
    if (row.at > person.lastActiveAt) person.lastActiveAt = row.at
    countAction(person.counts, row.kind)
    if (row.kind === 'chat') {
      // Messages in one chat on one (UTC) day read as one row: "12 messages with a consultant".
      const key = `${row.agentId}:${utcDay(row.at)}`
      const grouped = person.chatRows.get(key)
      if (grouped) {
        grouped.count += 1
        if (row.at > grouped.at) grouped.at = row.at
        continue
      }
      const entry: PersonTimelineRow = {
        id: `chat:${row.agentId}:${utcDay(row.at)}`,
        kind: 'chat',
        at: row.at,
        count: 1,
        workStreamId: null,
        agentId: row.agentId,
        detail: null,
      }
      person.chatRows.set(key, entry)
      person.timeline.push(entry)
      continue
    }
    person.timeline.push({
      id: `${row.kind}:${row.refId}`,
      kind: row.kind,
      at: row.at,
      count: 1,
      workStreamId: row.workStreamId,
      agentId: row.agentId,
      detail: row.detail,
    })
  }
  return [...people.values()]
    .map(({ chatRows: _chatRows, ...person }) => ({
      ...person,
      timeline: person.timeline.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, timelineLimit),
    }))
    .sort((a, b) => b.lastActiveAt.getTime() - a.lastActiveAt.getTime() || a.userId.localeCompare(b.userId))
}

function countAction(counts: SquadPersonCounts, kind: SquadPersonActionKind): void {
  if (kind === 'chat') counts.chats += 1
  else if (kind === 'question_answered' || kind === 'question_dismissed' || kind === 'input_provided')
    counts.answers += 1
  else if (kind === 'review_approved') counts.reviews += 1
  else if (kind === 'work_started') counts.started += 1
}
