import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import clsx from 'clsx'
import {
  DEFAULT_SQUAD_PEOPLE_WINDOW,
  SQUAD_PEOPLE_WINDOWS,
  squadPersonInitials,
  type SquadPeopleWindow,
  type SquadPerson,
  type SquadPersonTimelineItem,
} from '@ficus/shared'
import { queries } from '../../queryOptions'
import { queryKeys } from '../../queryKeys'
import { useWebSocket } from '../../hooks/useWebSocket'
import { formatRelativeTime } from '../WorkStreamDetailModal'
import { timelineRowText } from './squadPeopleView'

const WINDOW_LABELS: Record<SquadPeopleWindow, string> = { '24h': '24h', '7d': '7 days', '30d': '30 days' }

function TimelineRow({ item, squadSlug }: { item: SquadPersonTimelineItem; squadSlug: string }) {
  return (
    <li className="flex items-baseline gap-2 text-sm" data-testid="squad-person-timeline-row">
      <span className="shrink-0 text-xs text-muted tabular-nums w-16">{formatRelativeTime(item.at)}</span>
      <span className="min-w-0 text-secondary">
        {timelineRowText(item)}
        {item.workStream && (
          <>
            {' on '}
            <Link
              className="text-accent hover:underline"
              to={`/squads/${squadSlug}/work?ws=${encodeURIComponent(String(item.workStream.number))}`}
            >
              {item.workStream.title}
            </Link>
          </>
        )}
        {item.agent && item.kind === 'chat' && (item.agent.purpose || item.agent.name) && (
          <>
            {' · '}
            <Link
              className="text-accent hover:underline"
              to={`/squads/${squadSlug}/agents?agent=${encodeURIComponent(item.agent.id)}`}
            >
              {item.agent.purpose || item.agent.name}
            </Link>
          </>
        )}
      </span>
    </li>
  )
}

function PersonCard({ person, squadSlug }: { person: SquadPerson; squadSlug: string }) {
  const [open, setOpen] = useState(false)
  const chips: Array<[string, number]> = [
    ['chats', person.counts.chats],
    ['answers', person.counts.answers],
    ['reviews', person.counts.reviews],
    ['started', person.counts.started],
  ]
  return (
    <article className="rounded-xl border border-default bg-surface p-4" data-testid="squad-person-card">
      <div className="flex items-center gap-3">
        <span
          aria-hidden="true"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-semibold text-white"
          style={{ backgroundColor: person.look?.shirtColor ?? 'var(--color-accent, #4a7c59)' }}
        >
          {squadPersonInitials(person.name)}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-primary">{person.name}</h3>
          <p className="text-xs text-muted">Active {formatRelativeTime(person.lastActiveAt)}</p>
        </div>
      </div>
      {person.summary && (
        <p className="mt-3 text-sm text-primary" data-testid="squad-person-summary">
          {person.summary.text}
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {chips
          .filter(([, count]) => count > 0)
          .map(([label, count]) => (
            <span key={label} className="rounded-full bg-surface-secondary px-2 py-0.5 text-xs text-secondary">
              {count} {label}
            </span>
          ))}
      </div>
      {person.timeline.length > 0 && (
        <div className="mt-3">
          <button
            type="button"
            className="text-xs font-medium text-accent hover:underline"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? 'Hide timeline' : `Show timeline (${person.timeline.length})`}
          </button>
          {open && (
            <ol className="mt-2 space-y-1">
              {person.timeline.map((item) => (
                <TimelineRow key={item.id} item={item} squadSlug={squadSlug} />
              ))}
            </ol>
          )}
        </div>
      )}
    </article>
  )
}

/**
 * The squad's People tab: one card per person active in the window (24h, 7 days or 30 days), with
 * what they are focused on and what they did. Core writes the summaries in the background; this tab
 * only reads them and refetches when Core says a card changed.
 */
export function SquadPeopleTab({ squadId, squadSlug }: { squadId: string; squadSlug: string }) {
  const [window, setWindow] = useState<SquadPeopleWindow>(DEFAULT_SQUAD_PEOPLE_WINDOW)
  const queryClient = useQueryClient()
  const { subscribe } = useWebSocket()
  const { data, isLoading, isError } = useQuery(queries.activity.squadPeople(squadId, window))

  useEffect(
    () =>
      subscribe(`squads:${squadId}`, ({ event }) => {
        if (event === 'squad.peopleUpdated')
          void queryClient.invalidateQueries({ queryKey: queryKeys.squads.peoplePrefix(squadId) })
      }),
    [subscribe, squadId, queryClient]
  )

  return (
    <div className="h-full overflow-y-auto p-4" data-testid="squad-people-tab">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-primary">People</h2>
        <div role="radiogroup" aria-label="Time window" className="flex gap-1 rounded-lg bg-surface-secondary p-1">
          {SQUAD_PEOPLE_WINDOWS.map((option) => (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={window === option}
              className={clsx(
                'rounded-md px-2.5 py-1 text-xs font-medium',
                window === option ? 'bg-surface text-primary shadow-sm' : 'text-muted hover:text-primary'
              )}
              onClick={() => setWindow(option)}
            >
              {WINDOW_LABELS[option]}
            </button>
          ))}
        </div>
      </div>
      {isLoading ? (
        <p className="text-sm text-muted">Loading people…</p>
      ) : isError ? (
        <p className="text-sm text-muted">Unable to load people.</p>
      ) : !data?.people.length ? (
        <p className="text-sm text-muted">No one has been active in this squad in the last {WINDOW_LABELS[window]}.</p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {data.people.map((person) => (
            <PersonCard key={person.userId} person={person} squadSlug={squadSlug} />
          ))}
        </div>
      )}
    </div>
  )
}
