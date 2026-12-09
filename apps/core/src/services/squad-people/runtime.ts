import { sql } from 'drizzle-orm'
import {
  parseSquadActivityId,
  parseStoredWorkStreamSummary,
  SQUAD_PEOPLE_WINDOW_MS,
  SQUAD_PEOPLE_WINDOWS,
  WORK_STREAM_SUMMARY_METADATA_KEY,
  type SquadPeopleWindow,
} from '@ficus/shared'
import { db } from '../../db'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { createLogger } from '../../lib/infra/logger'
import { completeWithTier } from '../model-tiers/light-completion-runtime'
import { personActionsSql, personChatMessagesSql, squadSharedAgentsSql } from './actions'
import type { PersonSummaryChat, PersonSummaryQuestion, PersonSummaryWork } from './prompt'
import {
  PERSON_SUMMARY_MIN_INTERVAL_MS,
  SquadPeopleScheduler,
  summaryKey,
  sweepSquadPeople,
  type PersonActionTime,
  type PersonSummaryDeps,
  type PersonSummaryInput,
  type StoredPersonSummary,
} from './service'
import { personSummariesEnabled } from './visibility'

const log = createLogger('squad-people')

const rows = <T>(result: unknown) => result as T[]

/** The Activity lane of an agent's chat messages (a chat run's replies). */
const CHAT_MESSAGE_LANE = 10

/** Actions one sweep reads at most (newest kept); far above one squad's people activity in a month. */
const SWEEP_ACTION_LIMIT = 20_000
/** The person's newest messages the model reads. */
const INPUT_MESSAGES = 24
const INPUT_QUESTIONS = 6
const INPUT_WORK = 8

export async function loadStoredPersonSummaries(
  squadId: string,
  userIds?: readonly string[]
): Promise<Map<string, StoredPersonSummary>> {
  if (userIds && !userIds.length) return new Map()
  const result = rows<{
    user_id: string
    window: SquadPeopleWindow
    text: string
    generated_at: Date
    through: Date | null
  }>(
    await db.execute(sql`
      SELECT user_id, "window", text, generated_at, through FROM squad_person_summaries
      WHERE squad_id=${squadId}::uuid
        ${
          userIds
            ? sql`AND user_id IN (${sql.join(
                userIds.map((id) => sql`${id}::uuid`),
                sql`,`
              )})`
            : sql``
        }`)
  )
  return new Map(
    result.map((row) => [
      summaryKey(row.user_id, row.window),
      {
        text: row.text,
        generatedAt: new Date(row.generated_at),
        through: row.through ? new Date(row.through) : null,
      },
    ])
  )
}

/** The person's own words and the work they touched in the squad since `since`. */
export async function loadPersonSummaryInput(
  squadId: string,
  userId: string,
  since: Date
): Promise<PersonSummaryInput> {
  const sinceIso = since.toISOString()
  const [messages, questions, work] = await Promise.all([
    db.execute(sql`
      WITH shared_agents AS MATERIALIZED (${squadSharedAgentsSql(squadId)})
      SELECT c.agent_id, c.content, c.at, c.agent_type_id, a.metadata->>'purpose' purpose
      FROM (${personChatMessagesSql({ squadId, since, userId })}) c
      JOIN agents a ON a.id=c.agent_id
      ORDER BY c.at DESC LIMIT ${INPUT_MESSAGES}`),
    db.execute(sql`
      WITH shared_agents AS MATERIALIZED (${squadSharedAgentsSql(squadId)})
      SELECT q.question_data, CASE WHEN q.answered_by_user_id IS NOT NULL THEN q.answer END answer
      FROM agent_questions q
      JOIN shared_agents sa ON sa.id=q.agent_id
      WHERE q.squad_id=${squadId}::uuid
        AND (q.answered_by_user_id IS NOT NULL OR q.dismissed_by_user_id IS NOT NULL)
        AND COALESCE(q.answered_at, q.dismissed_at AT TIME ZONE 'UTC')>=${sinceIso}::timestamptz AT TIME ZONE 'UTC'
        AND COALESCE(q.answered_by_user_id, q.dismissed_by_user_id)=${userId}::uuid
      ORDER BY COALESCE(q.answered_at, q.dismissed_at AT TIME ZONE 'UTC') DESC LIMIT ${INPUT_QUESTIONS}`),
    db.execute(sql`
      WITH touched AS (
        SELECT DISTINCT ON (a.work_stream_id) a.work_stream_id, a.at
        FROM (${personActionsSql({ squadId, since, userId, limit: 500 })}) a
        WHERE a.work_stream_id IS NOT NULL
        ORDER BY a.work_stream_id, a.at DESC
      )
      SELECT ws.title, ws.metadata FROM touched t
      JOIN work_streams ws ON ws.id=t.work_stream_id AND ws.squad_id=${squadId}::uuid
      ORDER BY t.at DESC LIMIT ${INPUT_WORK}`),
  ])
  const chats = new Map<string, PersonSummaryChat>()
  // Newest first from the query; each chat's messages read oldest first.
  for (const row of rows<{ agent_id: string; content: string; agent_type_id: string | null; purpose: string | null }>(
    messages
  )) {
    let chat = chats.get(row.agent_id)
    if (!chat) {
      chat = { agentTypeId: row.agent_type_id, topic: row.purpose || null, messages: [] }
      chats.set(row.agent_id, chat)
    }
    if (/\S/.test(row.content)) chat.messages.unshift(row.content)
  }
  return {
    chats: [...chats.values()],
    questions: rows<{ question_data: unknown; answer: string | null }>(questions).flatMap(
      (row): PersonSummaryQuestion[] => {
        const items = (row.question_data as { questions?: Array<{ question?: unknown }> } | null)?.questions ?? []
        const text = items
          .map((item) => (typeof item.question === 'string' ? item.question : ''))
          .filter(Boolean)
          .join(' / ')
        return text ? [{ question: text, answer: row.answer?.trim() || null }] : []
      }
    ),
    work: rows<{ title: string; metadata: unknown }>(work).map((row): PersonSummaryWork => ({
      title: row.title,
      summary:
        parseStoredWorkStreamSummary({
          [WORK_STREAM_SUMMARY_METADATA_KEY]: (row.metadata as Record<string, unknown> | null)?.[
            WORK_STREAM_SUMMARY_METADATA_KEY
          ],
        })?.text ?? null,
    })),
  }
}

/**
 * Store a summary only while no other save happened since it was read (the stored `generated_at`
 * is still `previousGeneratedAt`, or there is none yet), then tell the squad's clients to refetch.
 */
export async function savePersonSummary(
  squadId: string,
  userId: string,
  window: SquadPeopleWindow,
  summary: StoredPersonSummary,
  previousGeneratedAt: Date | null
): Promise<boolean> {
  const generatedAt = summary.generatedAt.toISOString()
  const through = summary.through?.toISOString() ?? null
  const saved = rows<{ user_id: string }>(
    await db.execute(
      previousGeneratedAt
        ? sql`
          UPDATE squad_person_summaries
          SET text=${summary.text}, generated_at=${generatedAt}::timestamptz, through=${through}::timestamptz
          WHERE squad_id=${squadId}::uuid AND user_id=${userId}::uuid AND "window"=${window}
            AND generated_at=${previousGeneratedAt.toISOString()}::timestamptz
          RETURNING user_id`
        : sql`
          INSERT INTO squad_person_summaries (squad_id, user_id, "window", text, generated_at, through)
          VALUES (${squadId}::uuid, ${userId}::uuid, ${window}, ${summary.text}, ${generatedAt}::timestamptz, ${through}::timestamptz)
          ON CONFLICT (squad_id, user_id, "window") DO NOTHING
          RETURNING user_id`
    )
  )
  if (!saved.length) return false
  eventEmitter.emit('squad.peopleUpdated', { squadId })
  return true
}

export const personSummaryRuntimeDeps: PersonSummaryDeps = {
  isEnabled: personSummariesEnabled,
  loadActionTimes: async (squadId, since): Promise<PersonActionTime[]> =>
    rows<{ user_id: string; at: Date }>(
      await db.execute(personActionsSql({ squadId, since, limit: SWEEP_ACTION_LIMIT }))
    ).map((row) => ({ userId: row.user_id, at: new Date(row.at) })),
  loadStored: (squadId) => loadStoredPersonSummaries(squadId),
  loadInput: loadPersonSummaryInput,
  complete: (request) => completeWithTier(request),
  save: savePersonSummary,
  onError: (error) => log.warn('Could not summarize a person', error),
  attempts: new Map(),
}

/** Attempts older than the longest interval no longer throttle anything; drop them now and then. */
function pruneAttempts(attempts: Map<string, Date> | undefined, now: Date): void {
  if (!attempts || attempts.size < 2_000) return
  const longest = Math.max(...SQUAD_PEOPLE_WINDOWS.map((window) => PERSON_SUMMARY_MIN_INTERVAL_MS[window]))
  for (const [key, at] of attempts) if (now.getTime() - at.getTime() > longest) attempts.delete(key)
}

let scheduler: SquadPeopleScheduler | null = null

/** The longest window: a sweep reads this far back. */
const SWEEP_SPAN_MS = Math.max(...SQUAD_PEOPLE_WINDOWS.map((window) => SQUAD_PEOPLE_WINDOW_MS[window]))

/** What a squad's people activity looked like at its last sweep: count and newest action. */
function activityFingerprint(actions: readonly PersonActionTime[]): string {
  const newest = actions.reduce((max, action) => Math.max(max, action.at.getTime()), 0)
  return `${actions.length}:${newest}`
}

/**
 * Keep People tabs live and summaries current. Register once, in the API process: it receives every
 * process's events. A hint names only a squad; the debounced sweep reads that squad's actions from
 * the database, tells open People tabs to refetch when they changed, and (while the switch is on)
 * regenerates the summaries that are due. Squads without hints cost nothing.
 */
export function registerSquadPeople(deps: PersonSummaryDeps = personSummaryRuntimeDeps): () => void {
  if (scheduler) return () => {}
  const fingerprints = new Map<string, string>()
  const active = new SquadPeopleScheduler({
    sweep: async (squadId) => {
      const now = deps.now?.() ?? new Date()
      const actions = await deps.loadActionTimes(squadId, new Date(now.getTime() - SWEEP_SPAN_MS))
      const fingerprint = activityFingerprint(actions)
      if (fingerprints.get(squadId) !== fingerprint) {
        fingerprints.set(squadId, fingerprint)
        eventEmitter.emit('squad.peopleUpdated', { squadId })
      }
      pruneAttempts(deps.attempts, now)
      const result = await sweepSquadPeople(squadId, deps, actions)
      // Ids and outcomes only, never text, so a missing summary can be explained.
      if (result.attempts.size)
        log.debug(`People summaries for squad ${squadId}: ${JSON.stringify(Object.fromEntries(result.attempts))}`)
      return result
    },
  })
  scheduler = active
  const hint = (squadId: string | null | undefined) => {
    if (squadId) active.noteSquad(squadId)
  }
  const unsubscribers = [
    // A person's chat message starts a chat run, whose messages project Activity rows for the squad.
    eventEmitter.on('squadActivity.projected', ({ squadId, operation, item }) => {
      if (operation === 'upsert' && parseSquadActivityId(item.id)?.lane === CHAT_MESSAGE_LANE) hint(squadId)
    }),
    ...(['agent-question.answered', 'agent-question.dismissed'] as const).map((event) =>
      eventEmitter.on(event, ({ squadId }) => hint(squadId))
    ),
    ...(['workStream.created', 'workStream.updated', 'workStream.done'] as const).map((event) =>
      eventEmitter.on(event, ({ squadId }) => hint(squadId))
    ),
    eventEmitter.on('githubFeedback.updated', ({ squadId }) => hint(squadId)),
    eventEmitter.on('squad.archived', ({ squadId }) => {
      active.forget(squadId)
      fingerprints.delete(squadId)
    }),
  ]
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe()
    active.clear()
    fingerprints.clear()
    scheduler = null
  }
}
