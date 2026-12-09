import { useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import {
  DEFAULT_SQUAD_PEOPLE_WINDOW,
  SQUAD_PEOPLE_WINDOWS,
  SQUAD_PERSON_TIMELINE_LIMIT,
  squadPersonInitials,
  type SquadPeopleWindow,
  type SquadPerson,
  type SquadPersonTimelineItem,
} from '@ficus/shared'
import { queries } from '../../queryOptions'
import { SegmentedControl } from '../SegmentedControl'
import { formatRelativeTime } from '../WorkStreamDetailModal'
import { formatSummaryAge, GENERATED_SUMMARY_TITLE } from '../WorkStreamSummary'
import { countChipLabel, timelineRowText } from './squadPeopleView'

const WINDOW_LABELS: Record<SquadPeopleWindow, string> = { '24h': '24h', '7d': '7 days', '30d': '30 days' }

function TimelineRow({ item, squadSlug }: { item: SquadPersonTimelineItem; squadSlug: string }) {
  return (
    <li className="flex items-baseline gap-2 text-sm" data-testid="squad-person-timeline-row">
      <span className="shrink-0 text-xs text-muted tabular-nums w-16">{formatRelativeTime(item.at)}</span>
      <span className="min-w-0 flex-1 text-secondary wrap-break-word">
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

function PersonCard({
  person,
  squadSlug,
  summariesEnabled,
}: {
  person: SquadPerson
  squadSlug: string
  summariesEnabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const chips = (['chats', 'answers', 'reviews', 'started'] as const).map(
    (kind) => [kind, person.counts[kind]] as const
  )
  return (
    <article className="min-w-0 rounded-xl border border-th-border bg-surface p-4" data-testid="squad-person-card">
      <div className="flex items-center gap-3">
        <span
          aria-hidden="true"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-selection text-sm font-semibold text-accent-light"
        >
          {squadPersonInitials(person.name)}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-primary">{person.name}</h3>
          <p className="text-xs text-muted">Active {formatRelativeTime(person.lastActiveAt)}</p>
        </div>
      </div>
      {person.summary ? (
        <div className="mt-3">
          <p
            className="text-sm text-primary wrap-break-word"
            data-testid="squad-person-summary"
            title={GENERATED_SUMMARY_TITLE}
          >
            {person.summary.text}
          </p>
          {/* Same age line as the work stream summaries, from when this summary was written. */}
          <p className="mt-1 text-xs text-muted" data-testid="squad-person-summary-updated">
            Generated summary ·{' '}
            <time dateTime={person.summary.generatedAt} title={new Date(person.summary.generatedAt).toLocaleString()}>
              updated {formatSummaryAge(person.summary.generatedAt)}
            </time>
          </p>
        </div>
      ) : (
        <p className="mt-3 text-xs text-muted" data-testid="squad-person-summary-missing">
          {summariesEnabled
            ? 'No summary yet: one is written after a few actions in this window.'
            : 'Summaries are turned off for this instance.'}
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {chips
          .filter(([, count]) => count > 0)
          .map(([kind, count]) => (
            <span key={kind} className="rounded-full bg-surface-secondary px-2 py-0.5 text-xs text-secondary">
              {countChipLabel(kind, count)}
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
          {open && person.timeline.length >= SQUAD_PERSON_TIMELINE_LIMIT && (
            <p className="mt-2 text-xs text-muted">Showing the latest {SQUAD_PERSON_TIMELINE_LIMIT} entries.</p>
          )}
        </div>
      )}
    </article>
  )
}

/**
 * The squad's People tab: one card per person active in the window (24h, 7 days or 30 days), with
 * what they are focused on and what they did. Core writes the summaries in the background; this tab
 * only reads them. QueryInvalidator refetches them on `squad.peopleUpdated` (the `squadPeople` topic).
 */
export function SquadPeopleTab({ squadId, squadSlug }: { squadId: string; squadSlug: string }) {
  const [window, setWindow] = useState<SquadPeopleWindow>(DEFAULT_SQUAD_PEOPLE_WINDOW)
  const { data, isLoading, isError } = useQuery(queries.activity.squadPeople(squadId, window))

  return (
    <div className="h-full overflow-y-auto p-4" data-testid="squad-people-tab">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-primary">People</h2>
        <SegmentedControl
          ariaLabel="Time window"
          size="compact"
          options={SQUAD_PEOPLE_WINDOWS.map((option) => ({ value: option, label: WINDOW_LABELS[option] }))}
          value={window}
          onChange={setWindow}
        />
      </div>
      {/* A failed background refetch keeps the cards already shown. */}
      {isLoading && !data ? (
        <p className="text-sm text-muted">Loading people…</p>
      ) : isError && !data ? (
        <p className="text-sm text-muted">Unable to load people.</p>
      ) : !data?.people.length ? (
        <p className="text-sm text-muted">No one has been active in this squad in the last {WINDOW_LABELS[window]}.</p>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {data.people.map((person) => (
            <PersonCard
              key={person.userId}
              person={person}
              squadSlug={squadSlug}
              summariesEnabled={data.summariesEnabled}
            />
          ))}
        </div>
      )}
    </div>
  )
}
