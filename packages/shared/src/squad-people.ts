/**
 * Squad People (docs/wiki/squad-people.md): what each person has been doing in one squad. Core
 * builds a plain timeline of their actions from the records that already name the acting user and
 * keeps a short model-written summary of the features and ideas they are focused on. Everything is
 * per (squad, user): nothing from another squad, a private Assistant conversation, farm chat or an
 * inbox message ever appears in a squad's view.
 */
import type { FarmLook } from './farm-look'

/** The windows the People tab can show, newest activity first. */
export const SQUAD_PEOPLE_WINDOWS = ['24h', '7d', '30d'] as const
export type SquadPeopleWindow = (typeof SQUAD_PEOPLE_WINDOWS)[number]
export const DEFAULT_SQUAD_PEOPLE_WINDOW: SquadPeopleWindow = '7d'

export const SQUAD_PEOPLE_WINDOW_MS: Record<SquadPeopleWindow, number> = {
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
  '30d': 30 * 24 * 60 * 60_000,
}

/** A window from a query string, or null when it is not one of the known windows. */
export function parseSquadPeopleWindow(value: unknown): SquadPeopleWindow | null {
  return typeof value === 'string' && (SQUAD_PEOPLE_WINDOWS as readonly string[]).includes(value)
    ? (value as SquadPeopleWindow)
    : null
}

/** Whether `value` is a user id (a UUID), as the People endpoints take for a person. */
export function isPersonUserId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

/** Longest summary kept, in characters. Longer model answers are discarded, never cut. */
export const SQUAD_PERSON_SUMMARY_MAX_CHARS = 360

/**
 * One kind of thing a person did in a squad:
 * - `chat`: messages they sent in a squad chat (manager, consultant or worker), grouped per chat and day
 * - `question_answered` / `question_dismissed`: an agent question they answered or dismissed
 * - `input_provided`: a work stream wait (task input, decision) they resolved
 * - `review_approved`: a review they approved
 * - `work_started`: a work stream they requested
 * - `recovery_decision`: a decision on an agent's stalled recovery
 * - `github_feedback_decision`: a trust decision on GitHub feedback waiting for the squad
 */
export const SQUAD_PERSON_ACTION_KINDS = [
  'chat',
  'question_answered',
  'question_dismissed',
  'input_provided',
  'review_approved',
  'work_started',
  'recovery_decision',
  'github_feedback_decision',
] as const
export type SquadPersonActionKind = (typeof SQUAD_PERSON_ACTION_KINDS)[number]

export interface SquadPersonWorkStreamRef {
  id: string
  number: number
  title: string
}

export interface SquadPersonAgentRef {
  id: string
  agentTypeId: string
  name: string | null
  purpose: string | null
}

/** One timeline row. Action-level detail lives here, never in the summary. */
export interface SquadPersonTimelineItem {
  /** Stable within a response, for list keys. */
  id: string
  kind: SquadPersonActionKind
  /** ISO time of the newest action the row covers. */
  at: string
  /** For `chat`: messages in the row (one chat, one day). 1 otherwise. */
  count: number
  workStream: SquadPersonWorkStreamRef | null
  agent: SquadPersonAgentRef | null
  /** A short, content-free qualifier: a recovery or GitHub decision's action name. */
  detail: string | null
}

/** Small count chips on a person's card. */
export interface SquadPersonCounts {
  /** Chat messages they sent. */
  chats: number
  /** Questions answered or dismissed and inputs provided. */
  answers: number
  reviews: number
  started: number
}

/** The summary as clients receive it. */
export interface SquadPersonSummary {
  /** One to three plain sentences, at most {@link SQUAD_PERSON_SUMMARY_MAX_CHARS} characters. */
  text: string
  /** ISO time it was generated. */
  generatedAt: string
}

export interface SquadPerson {
  userId: string
  /** Display name, or a neutral fallback; never an email. */
  name: string
  /** Their farm look, or null for the farm's pick. */
  look: FarmLook | null
  /** ISO time of their newest action in the window. */
  lastActiveAt: string
  counts: SquadPersonCounts
  /** Null while none has been written for this window, or while summaries are switched off. */
  summary: SquadPersonSummary | null
  /** Newest first, at most {@link SQUAD_PERSON_TIMELINE_LIMIT} rows. */
  timeline: SquadPersonTimelineItem[]
}

/** Timeline rows returned per person. */
export const SQUAD_PERSON_TIMELINE_LIMIT = 50

/**
 * GET /api/squads/:id/people?window=7d&user=<userId>. With `user`, `people` holds just that person,
 * or nothing when they did nothing in this squad in the window.
 */
export interface SquadPeopleResponse {
  squadId: string
  window: SquadPeopleWindow
  /** Whether the instance writes summaries (Settings: PERSON_SUMMARIES_ENABLED). */
  summariesEnabled: boolean
  /** People active in the window, most recently active first. */
  people: SquadPerson[]
}

/** One squad's part of a person's cross-squad activity: only that squad's data and summary. */
export interface PersonSquadActivity {
  squadId: string
  squadName: string
  person: SquadPerson
}

/**
 * GET /api/activity/people/:userId?window=7d: one person's activity in every squad the caller can
 * read, most recently active squad first. Squads where they did nothing, and squads the caller
 * cannot read, are left out.
 */
export interface PersonActivityResponse {
  userId: string
  /** Their display name from the first squad listed, or null when no readable squad lists them. */
  name: string | null
  window: SquadPeopleWindow
  summariesEnabled: boolean
  squads: PersonSquadActivity[]
}

/** One person in {@link ActivePeopleResponse}. */
export interface ActivePerson {
  userId: string
  /** Display name; never an email. */
  name: string
  lastActiveAt: string
  /** The readable squads they were active in, most recently active first. */
  squadIds: string[]
}

/**
 * GET /api/activity/people?window=7d: who was active in the squads the caller can read, for finding
 * a person by name without the user directory (`users:read`).
 */
export interface ActivePeopleResponse {
  window: SquadPeopleWindow
  /** Most recently active first. */
  people: ActivePerson[]
}

/** Initials for an avatar: the first letters of the first two words of a name. */
export function squadPersonInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const letters = words.slice(0, 2).map((word) => [...word][0] ?? '')
  return letters.join('').toUpperCase() || '?'
}
