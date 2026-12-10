import { sql } from 'drizzle-orm'
import {
  parseStoredWorkStreamSummary,
  SQUAD_PEOPLE_WINDOW_MS,
  SQUAD_PEOPLE_WINDOWS,
  WORK_STREAM_SUMMARY_METADATA_KEY,
  type SquadPeopleWindow,
  type WorkStreamStatus,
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
  type SquadPeopleSweepResult,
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
      SELECT ws.title, ws.metadata, ws.status FROM touched t
      JOIN work_streams ws ON ws.id=t.work_stream_id AND ws.squad_id=${squadId}::uuid
      ORDER BY t.at DESC LIMIT ${INPUT_WORK}`),
  ])
  const chats = new Map<string, PersonSummaryChat>()
  // Newest first from the query; each chat's messages read oldest first.
  for (const row of rows<{
    agent_id: string
    content: string
    at: Date
    agent_type_id: string | null
    purpose: string | null
  }>(messages)) {
    let chat = chats.get(row.agent_id)
    if (!chat) {
      // The first row of each chat is its newest message.
      chat = { agentTypeId: row.agent_type_id, topic: row.purpose || null, messages: [], latestAt: new Date(row.at) }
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
    work: rows<{ title: string; metadata: unknown; status: WorkStreamStatus | null }>(work).map(
      (row): PersonSummaryWork => ({
        title: row.title,
        state: row.status ?? null,
        summary:
          parseStoredWorkStreamSummary({
            [WORK_STREAM_SUMMARY_METADATA_KEY]: (row.metadata as Record<string, unknown> | null)?.[
              WORK_STREAM_SUMMARY_METADATA_KEY
            ],
          })?.text ?? null,
      })
    ),
  }
}

/**
 * Store a summary only while no other save happened since it was read (the stored `generated_at`
 * is still `previousGeneratedAt`, or there is none yet).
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
  // The sweep tells clients once, after all of its saves (runSquadPeopleSweep).
  return saved.length > 0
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

/** Summaries this old describe no window any more. */
const SUMMARY_RETENTION_MS = SWEEP_SPAN_MS + 24 * 60 * 60_000

/**
 * One sweep of one squad, after a person acted there. With the switch off it reads nothing and only
 * tells open People tabs to refetch. With it on, it reads the squad's action times once, regenerates
 * the summaries that are due, drops expired ones, and sends `squad.peopleUpdated` at most once: when
 * the activity changed or a summary was saved.
 */
export async function runSquadPeopleSweep(
  squadId: string,
  deps: PersonSummaryDeps,
  fingerprints: Map<string, string>
): Promise<SquadPeopleSweepResult> {
  if (!deps.isEnabled()) {
    eventEmitter.emit('squad.peopleUpdated', { squadId })
    return { attempts: new Map(), nextAt: null }
  }
  const now = deps.now?.() ?? new Date()
  const actions = await deps.loadActionTimes(squadId, new Date(now.getTime() - SWEEP_SPAN_MS))
  const fingerprint = activityFingerprint(actions)
  const changed = fingerprints.get(squadId) !== fingerprint
  fingerprints.set(squadId, fingerprint)
  pruneAttempts(deps.attempts, now)
  const result = await sweepSquadPeople(squadId, deps, actions)
  const saved = [...result.attempts.values()].some((outcome) => outcome === 'saved' || outcome === 'reused')
  if (changed || saved) eventEmitter.emit('squad.peopleUpdated', { squadId })
  await db.execute(sql`
    DELETE FROM squad_person_summaries
    WHERE squad_id=${squadId}::uuid AND generated_at<${new Date(now.getTime() - SUMMARY_RETENTION_MS).toISOString()}::timestamptz`)
  // Ids and outcomes only, never text, so a missing summary can be explained.
  if (result.attempts.size)
    log.debug(`People summaries for squad ${squadId}: ${JSON.stringify(Object.fromEntries(result.attempts))}`)
  return result
}

/**
 * Keep People tabs live and summaries current. Register once, in the API process: it receives every
 * process's events. Only a person's own actions wake it (`squadPeople.personActed`, answered or
 * dismissed questions, new streams), never agent activity; each names only a squad, and one
 * debounced sweep per squad follows (runSquadPeopleSweep). Squads where nobody acts cost nothing.
 */
export function registerSquadPeople(deps: PersonSummaryDeps = personSummaryRuntimeDeps): () => void {
  if (scheduler) return () => {}
  const fingerprints = new Map<string, string>()
  const active = new SquadPeopleScheduler({ sweep: (squadId) => runSquadPeopleSweep(squadId, deps, fingerprints) })
  scheduler = active
  const hint = (squadId: string | null | undefined) => {
    if (squadId) active.noteSquad(squadId)
  }
  const unsubscribers = [
    eventEmitter.on('squadPeople.personActed', ({ squadId }) => hint(squadId)),
    ...(['agent-question.answered', 'agent-question.dismissed'] as const).map((event) =>
      eventEmitter.on(event, ({ squadId }) => hint(squadId))
    ),
    eventEmitter.on('workStream.created', ({ squadId }) => hint(squadId)),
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
