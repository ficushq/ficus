/**
 * Squad People summaries (docs/wiki/squad-people.md): a short, model-written paragraph per (squad,
 * person, window) about the features and ideas the person is focused on in that squad.
 *
 * Generation is driven by the person's own actions, never by page loads: a squad event marks the
 * squad, a debounced sweep reads the squad's recent actions from the database (no model), and only a
 * (person, window) that is due gets one Lite-tier call. It is a convenience: any error, timeout or
 * invalid answer leaves the previous summary in place. This file is pure (its I/O is injected);
 * `runtime.ts` wires the database, events and models.
 */
import { SQUAD_PEOPLE_WINDOW_MS, SQUAD_PEOPLE_WINDOWS, type SquadPeopleWindow } from '@ficus/shared'
import type { LightCompletionRequest, LightCompletionResult } from '../model-tiers/light-completion'
import { parsePersonSummary } from './parse'
import {
  buildPersonSummaryPrompt,
  PERSON_SUMMARY_MAX_TOKENS,
  personSummarySystem,
  type PersonSummaryPromptInput,
} from './prompt'

export const PERSON_SUMMARY_TIER = 'lite'
/** Cost ledger purpose: shows in Settings → Spend as `lite:person-summary`. */
export const PERSON_SUMMARY_PURPOSE = 'person-summary'
/** Settings key for the instance-wide switch. */
export const PERSON_SUMMARIES_SETTING = 'PERSON_SUMMARIES_ENABLED'
/** New actions that make a refresh due on their own. */
export const PERSON_SUMMARY_ACTION_TRIGGER = 3
/** An unsummarized action older than this makes a refresh due even when it is alone. */
export const PERSON_SUMMARY_MAX_PENDING_MS = 30 * 60_000
/** At most one generation per (squad, person, window) in this interval. */
export const PERSON_SUMMARY_MIN_INTERVAL_MS: Record<SquadPeopleWindow, number> = {
  '24h': 15 * 60_000,
  '7d': 15 * 60_000,
  // A month moves slowly: a few times a day is enough to keep it meaningful.
  '30d': 3 * 60 * 60_000,
}
/** Model calls one sweep makes at most; the rest wait for the next sweep. */
export const PERSON_SUMMARY_MAX_CALLS_PER_SWEEP = 6
export const PERSON_SUMMARY_TIMEOUT_MS = 10_000
export const PERSON_SUMMARY_TOTAL_TIMEOUT_MS = 20_000

export interface StoredPersonSummary {
  text: string
  generatedAt: Date
  /** The newest action the summary covered; later actions are "new". */
  through: Date | null
}

/** One action, for deciding what is due: who and when. */
export interface PersonActionTime {
  userId: string
  at: Date
}

export const summaryKey = (userId: string, window: SquadPeopleWindow) => `${userId}:${window}`

export type PersonSummaryDecision =
  | { decision: 'refresh'; newest: Date }
  | { decision: 'no-input' }
  | { decision: 'not-due'; retryAt: Date | null }
  | { decision: 'throttled'; retryAt: Date }

/**
 * Whether one (person, window) summary should be regenerated now.
 * - Needs actions in the window, and at least one newer than the stored summary's `through`.
 * - At most once per {@link PERSON_SUMMARY_MIN_INTERVAL_MS} (from the stored `generatedAt`).
 * - Due when at least {@link PERSON_SUMMARY_ACTION_TRIGGER} new actions arrived, or when the oldest
 *   new one is {@link PERSON_SUMMARY_MAX_PENDING_MS} old.
 */
export function decidePersonSummary(input: {
  window: SquadPeopleWindow
  stored: StoredPersonSummary | null
  /** The person's actions, any order. */
  actions: readonly Date[]
  now: Date
  /** The last model call for this (squad, person, window), saved or not. */
  lastAttemptAt?: Date | null
}): PersonSummaryDecision {
  const { window, stored, now } = input
  const windowStart = now.getTime() - SQUAD_PEOPLE_WINDOW_MS[window]
  const inWindow = input.actions.filter((at) => at.getTime() >= windowStart)
  if (!inWindow.length) return { decision: 'no-input' }
  const through = stored?.through?.getTime() ?? -Infinity
  const fresh = inWindow.filter((at) => at.getTime() > through)
  if (!fresh.length) return { decision: 'not-due', retryAt: null }
  const oldest = Math.min(...fresh.map((at) => at.getTime()))
  const newest = new Date(Math.max(...fresh.map((at) => at.getTime())))
  const dueAt = fresh.length >= PERSON_SUMMARY_ACTION_TRIGGER ? now.getTime() : oldest + PERSON_SUMMARY_MAX_PENDING_MS
  // A failed call (no answer, an invalid one, an error) uses up the interval as a saved one does.
  const lastCall = Math.max(stored?.generatedAt.getTime() ?? -Infinity, input.lastAttemptAt?.getTime() ?? -Infinity)
  const allowedAt = lastCall + PERSON_SUMMARY_MIN_INTERVAL_MS[window]
  if (allowedAt > now.getTime()) return { decision: 'throttled', retryAt: new Date(Math.max(allowedAt, dueAt)) }
  if (dueAt > now.getTime()) return { decision: 'not-due', retryAt: new Date(dueAt) }
  return { decision: 'refresh', newest }
}

/**
 * The stored summary while it still describes this window and still passes the validator. One whose
 * newest covered action has left the window, or one saved before a rule it breaks (commentary about
 * the prompt, say), is neither shown nor carried forward into the next one; the next refresh
 * replaces it without a migration.
 */
export function currentSummary(stored: StoredPersonSummary | null, windowStart: Date): StoredPersonSummary | null {
  if (!stored?.through || stored.through.getTime() < windowStart.getTime()) return null
  const text = parsePersonSummary(stored.text)
  return text ? { ...stored, text } : null
}

export type PersonSummaryInput = Omit<PersonSummaryPromptInput, 'window' | 'now' | 'previous'>

export interface PersonSummaryDeps {
  /** The Settings switch, read before anything else and again before saving. */
  isEnabled: () => boolean
  /** Every person's action times in the squad since `since`. */
  loadActionTimes: (squadId: string, since: Date) => Promise<PersonActionTime[]>
  /** Stored summaries of the squad, by {@link summaryKey}. */
  loadStored: (squadId: string) => Promise<Map<string, StoredPersonSummary>>
  /** The person's own words and the work they touched in the window, for the prompt. */
  loadInput: (squadId: string, userId: string, since: Date) => Promise<PersonSummaryInput>
  complete: (request: LightCompletionRequest) => Promise<LightCompletionResult | null>
  /**
   * Store the summary and notify clients, only while the stored `generatedAt` is still
   * `previousGeneratedAt` (no concurrent save); resolves whether it saved.
   */
  save: (
    squadId: string,
    userId: string,
    window: SquadPeopleWindow,
    summary: StoredPersonSummary,
    previousGeneratedAt: Date | null
  ) => Promise<boolean>
  now?: () => Date
  onError?: (error: unknown) => void
  /**
   * When each (squad, person, window) last asked the model, saved or not, by
   * {@link attemptKey}. Kept by the caller (in memory in the API process) so a failing answer
   * cannot be retried more often than the interval allows.
   */
  attempts?: Map<string, Date>
}

export const attemptKey = (squadId: string, userId: string, window: SquadPeopleWindow) =>
  `${squadId}:${userId}:${window}`

/** Outcomes after which the model was asked (or could have been): only these use the sweep's call budget. */
const MODEL_OUTCOMES: ReadonlySet<PersonSummaryOutcome> = new Set(['no-answer', 'invalid', 'stale', 'saved', 'error'])

/**
 * - `no-input`: nothing the model could read (only decisions with no text); no call.
 * - `reused`: another window of the same person had the same input in this sweep; its answer was saved, no call.
 */
export type PersonSummaryOutcome =
  'disabled' | 'no-input' | 'no-answer' | 'invalid' | 'stale' | 'saved' | 'reused' | 'error'

export interface SquadPeopleSweepResult {
  /** Outcome of each generation attempted, by {@link summaryKey}. */
  attempts: Map<string, PersonSummaryOutcome>
  /** When something not yet due will be; null when nothing is pending. */
  nextAt: Date | null
}

const isEmptyInput = (input: PersonSummaryInput) =>
  !input.chats.some((chat) => chat.messages.length) && !input.questions.length && !input.work.length

/**
 * Look at one squad: regenerate every (person, window) summary that is due, at most
 * {@link PERSON_SUMMARY_MAX_CALLS_PER_SWEEP} model calls. Never throws, and does nothing while the
 * switch is off.
 */
export async function sweepSquadPeople(
  squadId: string,
  deps: PersonSummaryDeps,
  /** The squad's action times since the longest window, when the caller already read them. */
  preloaded?: readonly PersonActionTime[]
): Promise<SquadPeopleSweepResult> {
  const attempts = new Map<string, PersonSummaryOutcome>()
  let nextAt: number | null = null
  const later = (at: Date | null) => {
    if (at && (nextAt === null || at.getTime() < nextAt)) nextAt = at.getTime()
  }
  try {
    if (!deps.isEnabled()) return { attempts, nextAt: null }
    const now = deps.now ?? (() => new Date())
    const started = now()
    const longest = Math.max(...SQUAD_PEOPLE_WINDOWS.map((window) => SQUAD_PEOPLE_WINDOW_MS[window]))
    const [actions, stored] = await Promise.all([
      preloaded ?? deps.loadActionTimes(squadId, new Date(started.getTime() - longest)),
      deps.loadStored(squadId),
    ])
    const byUser = new Map<string, Date[]>()
    for (const action of actions) byUser.set(action.userId, [...(byUser.get(action.userId) ?? []), action.at])
    const due: Array<{ userId: string; window: SquadPeopleWindow; newest: Date }> = []
    for (const [userId, times] of byUser) {
      for (const window of SQUAD_PEOPLE_WINDOWS) {
        const decision = decidePersonSummary({
          window,
          stored: stored.get(summaryKey(userId, window)) ?? null,
          actions: times,
          now: started,
          lastAttemptAt: deps.attempts?.get(attemptKey(squadId, userId, window)) ?? null,
        })
        if (decision.decision === 'refresh') due.push({ userId, window, newest: decision.newest })
        else if (decision.decision === 'throttled' || decision.decision === 'not-due') later(decision.retryAt)
      }
    }
    // A person active only recently has the same input in every window: one answer serves them all.
    const answers = new Map<string, string>()
    let calls = 0
    for (const item of due) {
      if (calls >= PERSON_SUMMARY_MAX_CALLS_PER_SWEEP) {
        // Over this sweep's budget: look again shortly.
        later(new Date(now().getTime() + 60_000))
        break
      }
      const previous = stored.get(summaryKey(item.userId, item.window)) ?? null
      const attemptedAt = now()
      const outcome = await refreshPersonSummary(
        squadId,
        item.userId,
        item.window,
        previous,
        item.newest,
        deps,
        answers
      )
      attempts.set(summaryKey(item.userId, item.window), outcome)
      if (outcome === 'disabled') return { attempts, nextAt: null }
      if (MODEL_OUTCOMES.has(outcome)) calls += 1
      // Every look counts against the interval, with or without a call, so nothing is retried each sweep.
      deps.attempts?.set(attemptKey(squadId, item.userId, item.window), attemptedAt)
      // Come back when the interval allows another try, in case this one did not save.
      if (outcome !== 'saved' && outcome !== 'reused')
        later(new Date(attemptedAt.getTime() + PERSON_SUMMARY_MIN_INTERVAL_MS[item.window]))
    }
    return { attempts, nextAt: nextAt === null ? null : new Date(nextAt) }
  } catch (error) {
    deps.onError?.(error)
    return { attempts, nextAt: nextAt === null ? null : new Date(nextAt) }
  }
}

/** Regenerate one (person, window) summary. Never throws. */
export async function refreshPersonSummary(
  squadId: string,
  userId: string,
  window: SquadPeopleWindow,
  previous: StoredPersonSummary | null,
  newest: Date,
  deps: PersonSummaryDeps,
  /** Answers already parsed in this sweep, by person and input; reused instead of a new call. */
  answers?: Map<string, string>
): Promise<PersonSummaryOutcome> {
  try {
    if (!deps.isEnabled()) return 'disabled'
    const now = deps.now ?? (() => new Date())
    const windowStart = new Date(now().getTime() - SQUAD_PEOPLE_WINDOW_MS[window])
    const input = await deps.loadInput(squadId, userId, windowStart)
    if (isEmptyInput(input)) return 'no-input'
    const save = async (text: string) =>
      deps.save(squadId, userId, window, { text, generatedAt: now(), through: newest }, previous?.generatedAt ?? null)
    const inputKey = `${userId}:${JSON.stringify(input)}`
    const reused = answers?.get(inputKey)
    if (reused) return (await save(reused)) ? 'reused' : 'stale'
    const previousText = currentSummary(previous, windowStart)?.text ?? null
    const answer = await deps.complete({
      tier: PERSON_SUMMARY_TIER,
      system: personSummarySystem({ hasPrevious: previousText !== null }),
      prompt: buildPersonSummaryPrompt({ ...input, window, now: now(), previous: previousText }),
      maxTokens: PERSON_SUMMARY_MAX_TOKENS,
      timeoutMs: PERSON_SUMMARY_TIMEOUT_MS,
      totalTimeoutMs: PERSON_SUMMARY_TOTAL_TIMEOUT_MS,
      purpose: PERSON_SUMMARY_PURPOSE,
      source: { squadId, userId },
    })
    if (!answer) return 'no-answer'
    const text = parsePersonSummary(answer.text)
    if (!text) return 'invalid'
    // Switched off while the model was answering: drop the answer.
    if (!deps.isEnabled()) return 'disabled'
    answers?.set(inputKey, text)
    return (await save(text)) ? 'saved' : 'stale'
  } catch (error) {
    deps.onError?.(error)
    return 'error'
  }
}

interface ScheduledSquad {
  /** When the next sweep is set to run, while a timer is pending. */
  at?: number
  cancelTimer?: () => void
  running: boolean
  /** A hint arrived while a sweep was running. */
  dirty: boolean
  lastSweepAt?: number
}

export interface SquadPeopleSchedulerOptions {
  sweep: (squadId: string) => Promise<SquadPeopleSweepResult>
  /** Wait after a hint before sweeping, so a burst of events makes one sweep. */
  debounceMs?: number
  /** Least time between two sweeps of one squad. */
  minGapMs?: number
  /** Sweeps running at once, instance-wide. */
  maxInFlight?: number
  now?: () => number
  setTimer?: (fire: () => void, ms: number) => () => void
}

const defaultSetTimer = (fire: () => void, ms: number) => {
  const handle = setTimeout(fire, ms)
  handle.unref?.()
  return () => clearTimeout(handle)
}

/**
 * Decides when to sweep a squad. A hint (an event that may be a person's action in the squad) sets
 * one debounced sweep; a sweep that finds something pending but not yet due sets one timer for it.
 * Squads with no hints and nothing pending get no timers and no work. All state is in memory: after
 * a restart the next hint starts it again, and the stored `generatedAt` still enforces the interval.
 */
export class SquadPeopleScheduler {
  private readonly squads = new Map<string, ScheduledSquad>()
  private inFlight = 0
  private readonly debounceMs: number
  private readonly minGapMs: number
  private readonly maxInFlight: number
  private readonly now: () => number
  private readonly setTimer: (fire: () => void, ms: number) => () => void

  constructor(private readonly options: SquadPeopleSchedulerOptions) {
    this.debounceMs = options.debounceMs ?? 60_000
    this.minGapMs = options.minGapMs ?? 2 * 60_000
    this.maxInFlight = options.maxInFlight ?? 1
    this.now = options.now ?? Date.now
    this.setTimer = options.setTimer ?? defaultSetTimer
  }

  /** Something in the squad may be a person's new action. */
  noteSquad(squadId: string): void {
    const entry = this.entry(squadId)
    if (entry.running) {
      entry.dirty = true
      return
    }
    const now = this.now()
    this.scheduleAt(squadId, entry, Math.max(now + this.debounceMs, (entry.lastSweepAt ?? -Infinity) + this.minGapMs))
  }

  /** Drop the squad (archived or deleted). */
  forget(squadId: string): void {
    this.squads.get(squadId)?.cancelTimer?.()
    this.squads.delete(squadId)
  }

  /** Drop everything (the switch was turned off, or shutdown). */
  clear(): void {
    for (const entry of this.squads.values()) entry.cancelTimer?.()
    this.squads.clear()
  }

  /** Squads with state, for tests and diagnostics. */
  get size(): number {
    return this.squads.size
  }

  private entry(squadId: string): ScheduledSquad {
    let entry = this.squads.get(squadId)
    if (!entry) {
      entry = { running: false, dirty: false }
      this.squads.set(squadId, entry)
    }
    return entry
  }

  /** Run at `at`, unless an earlier sweep is already set. */
  private scheduleAt(squadId: string, entry: ScheduledSquad, at: number): void {
    if (entry.cancelTimer && entry.at !== undefined && entry.at <= at) return
    entry.cancelTimer?.()
    entry.at = at
    entry.cancelTimer = this.setTimer(
      () => {
        entry.cancelTimer = undefined
        entry.at = undefined
        this.start(squadId, entry)
      },
      Math.max(0, at - this.now())
    )
  }

  private start(squadId: string, entry: ScheduledSquad): void {
    if (this.squads.get(squadId) !== entry) return
    if (this.inFlight >= this.maxInFlight) return this.scheduleAt(squadId, entry, this.now() + 30_000)
    entry.running = true
    entry.dirty = false
    entry.lastSweepAt = this.now()
    this.inFlight += 1
    void this.options
      .sweep(squadId)
      .catch((): SquadPeopleSweepResult => ({ attempts: new Map(), nextAt: null }))
      .then((result) => {
        this.inFlight -= 1
        entry.running = false
        if (this.squads.get(squadId) !== entry) return
        if (entry.dirty) this.noteSquad(squadId)
        if (result.nextAt) this.scheduleAt(squadId, entry, Math.max(result.nextAt.getTime(), this.now()))
        // Nothing pending and no timer: the squad is idle and costs nothing until the next hint.
        if (!entry.cancelTimer) this.squads.delete(squadId)
      })
  }
}
