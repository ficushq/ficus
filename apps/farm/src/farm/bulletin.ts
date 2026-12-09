import { useCallback, useMemo, useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import {
  DEFAULT_SQUAD_PEOPLE_WINDOW,
  FARM_BULLETIN_SEEN_MAX,
  isFarmBulletinSeen,
  type SquadPeopleResponse,
} from '@ficus/shared'
import { farmQueries } from '../api/queries'
import { isDemo } from '../app/demo'
import { useAccountSettings } from '../settings/useAccountSettings'
import type { FarmLayout } from './types'

/*
 * Each squad's bulletin board (cards/BulletinCard): what everyone active in
 * the squad is working on, from Core's People summaries (docs/wiki/squad-people.md).
 * A board wears a small marker while someone's summary changed since you last
 * opened it. When you last opened each board follows your account (the farm
 * setting `bulletinSeen`), with a copy in this browser for signed-out, demo
 * and offline visits; the later of the two counts.
 */

/** squadId → ms you last opened its board. */
export type BulletinSeen = Readonly<Record<string, number>>

const seenKey = (demo: boolean) => (demo ? 'ficus-farm:bulletin-seen:demo' : 'ficus-farm:bulletin-seen')

/** The newest summary on a board, in ms (0 when it has none). */
export function newestSummaryAt(people: SquadPeopleResponse | null | undefined): number {
  let newest = 0
  for (const person of people?.people ?? []) {
    const at = person.summary ? Date.parse(person.summary.generatedAt) : 0
    if (Number.isFinite(at) && at > newest) newest = at
  }
  return newest
}

/** Whether a board has a summary written after you last opened it (any summary, if you never have). */
export function hasNewSince(people: SquadPeopleResponse | null | undefined, seenAt: number | undefined): boolean {
  const newest = newestSummaryAt(people)
  return newest > 0 && newest > (seenAt ?? 0)
}

/** Two seen maps as one: the later time for each board. */
export function mergeSeen(...maps: ReadonlyArray<BulletinSeen | null | undefined>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const map of maps)
    for (const [squadId, at] of Object.entries(map ?? {})) if (at > (out[squadId] ?? 0)) out[squadId] = at
  return out
}

/** A seen map as the account stores it: ISO times, only the most recently opened boards. */
export function toStoredSeen(seen: BulletinSeen): Record<string, string> {
  return Object.fromEntries(
    Object.entries(seen)
      .filter(([, at]) => Number.isFinite(at) && at > 0)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, FARM_BULLETIN_SEEN_MAX)
      .map(([squadId, at]) => [squadId, new Date(at).toISOString()])
  )
}

/** A stored seen map (the account's or this browser's) back as times; anything unreadable is ignored. */
export function fromStoredSeen(stored: unknown): Record<string, number> {
  if (!isFarmBulletinSeen(stored)) return {}
  return Object.fromEntries(Object.entries(stored).map(([squadId, at]) => [squadId, Date.parse(at)]))
}

function readLocal(): Record<string, number> {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(seenKey(isDemo))
    return raw ? fromStoredSeen(JSON.parse(raw)) : {}
  } catch {
    return {}
  }
}

function writeLocal(seen: BulletinSeen) {
  try {
    localStorage.setItem(seenKey(isDemo), JSON.stringify(toStoredSeen(seen)))
  } catch {
    // Storage unavailable: the account still remembers it (when signed in).
  }
}

export interface BulletinSeenState {
  /** When you last opened each board; null while your account's copy isn't known yet. */
  seen: BulletinSeen | null
  /** You've read this board up to `at` (ms). */
  markSeen: (squadId: string, at: number) => void
}

/** When you last opened each bulletin board, and a way to say you just did. */
export function useBulletinSeen(): BulletinSeenState {
  const account = useAccountSettings()
  const [local, setLocal] = useState(readLocal)
  const accountSeen = useMemo(() => fromStoredSeen(account.saved?.bulletinSeen), [account.saved?.bulletinSeen])
  const seen = useMemo(
    () => (isDemo || account.ready ? mergeSeen(local, accountSeen) : null),
    [local, accountSeen, account.ready]
  )
  const { save, userId } = account
  const markSeen = useCallback(
    (squadId: string, at: number) => {
      if (!(at > (local[squadId] ?? 0)) && !(at > (accountSeen[squadId] ?? 0))) return
      const nextLocal = mergeSeen(local, { [squadId]: at })
      setLocal(nextLocal)
      writeLocal(nextLocal)
      if (userId && at > (accountSeen[squadId] ?? 0))
        void save({ bulletinSeen: toStoredSeen(mergeSeen(accountSeen, { [squadId]: at })) })
    },
    [local, accountSeen, save, userId]
  )
  return { seen, markSeen }
}

/** The yards whose bulletin board has something new since you last opened it. */
export function useFreshBoards(layout: FarmLayout, seen: BulletinSeen | null): ReadonlySet<string> {
  const squadIds = layout.yards.filter((yard) => yard.board).map((yard) => yard.squad.id)
  const bulletins = useQueries({
    queries: squadIds.map((squadId) => ({
      ...farmQueries.squadPeople(squadId, DEFAULT_SQUAD_PEOPLE_WINDOW),
      // Only reads what the farm already fetched for its boards.
      notifyOnChangeProps: ['data' as const],
    })),
  })
  const key = seen ? squadIds.filter((squadId, k) => hasNewSince(bulletins[k]?.data, seen[squadId])).join(',') : ''
  return useMemo(() => new Set(key.split(',').filter(Boolean)), [key])
}
