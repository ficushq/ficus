import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  agentTypeLabel,
  DEFAULT_SQUAD_PEOPLE_WINDOW,
  SQUAD_PEOPLE_WINDOWS,
  SQUAD_PERSON_TIMELINE_LIMIT,
  squadPersonInitials,
  type SquadPeopleWindow,
  type SquadPerson,
  type SquadPersonTimelineItem,
} from '@ficus/shared'
import { farmQueries } from '../../api/queries'
import { webAppUrl } from '../../api/base'
import { newestSummaryAt } from '../bulletin'
import { findPlot } from '../find'
import { ago } from '../time'
import { useFarmCard } from './context'

export const BULLETIN_WINDOW_LABELS: Record<SquadPeopleWindow, string> = {
  '24h': '24h',
  '7d': '7 days',
  '30d': '30 days',
}

/** How one timeline row reads (the web People tab's wording), without its links. */
export function bulletinRowText(item: SquadPersonTimelineItem): string {
  const agent = item.agent ? `a ${agentTypeLabel(item.agent.agentTypeId).toLowerCase()}` : 'an agent'
  const detail = item.detail ? ` (${item.detail.replace(/[_-]/g, ' ')})` : ''
  switch (item.kind) {
    case 'chat':
      return `${item.count} ${item.count === 1 ? 'message' : 'messages'} with ${agent}`
    case 'question_answered':
      return 'Answered a question'
    case 'question_dismissed':
      return 'Dismissed a question'
    case 'input_provided':
      return 'Provided input'
    case 'review_approved':
      return 'Approved a review'
    case 'work_started':
      return 'Started work'
    case 'recovery_decision':
      return `Decided an agent recovery${detail}`
    case 'github_feedback_decision':
      return `Decided on GitHub feedback${detail}`
  }
}

/** One timeline row: what they did, and a way to what it was about when that's on the farm. */
function TimelineRow({ item }: { item: SquadPersonTimelineItem }) {
  const env = useFarmCard()
  const stream = item.workStream
  const onFarm = stream && findPlot(env.layout, stream.id)
  const agent = item.kind === 'chat' && item.agent && env.agentsById.has(item.agent.id) ? item.agent : null
  return (
    <li className="g-bulletin-row">
      <time className="g-bulletin-row-at" dateTime={item.at}>
        {ago(item.at)}
      </time>
      <span className="g-bulletin-row-what">
        {bulletinRowText(item)}
        {stream && (
          <>
            {' on '}
            {onFarm ? (
              <button
                type="button"
                className="g-inline-link"
                title={`Show ${stream.title} on the farm`}
                onClick={() => env.flyTo({ kind: 'plot', streamId: stream.id })}
              >
                {stream.title}
              </button>
            ) : (
              stream.title
            )}
          </>
        )}
        {agent && (agent.purpose || agent.name) && (
          <>
            {' · '}
            <button type="button" className="g-inline-link" onClick={() => env.openChat(agent.id)}>
              {agent.purpose || agent.name}
            </button>
          </>
        )}
      </span>
    </li>
  )
}

/** One pinned note: who, when they were last active, what they're working on, and their timeline on demand. */
export function BulletinNote({ person, summariesEnabled }: { person: SquadPerson; summariesEnabled: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <article className="g-bulletin-note" aria-label={person.name}>
      <div className="g-person-card-head">
        <span className="g-person-initials" aria-hidden="true">
          {squadPersonInitials(person.name)}
        </span>
        <div className="g-bulletin-who">
          <h3 className="g-bulletin-name">{person.name}</h3>
          <p className="g-bulletin-meta">
            Active <time dateTime={person.lastActiveAt}>{ago(person.lastActiveAt)}</time>
          </p>
        </div>
      </div>
      {person.summary ? (
        <>
          <p className="g-card-text g-bulletin-summary">{person.summary.text}</p>
          <p className="g-bulletin-meta">
            Generated summary · updated{' '}
            <time dateTime={person.summary.generatedAt}>{ago(person.summary.generatedAt)}</time>
          </p>
        </>
      ) : (
        <p className="g-bulletin-meta">
          {summariesEnabled
            ? 'No summary yet: one is written after a few actions in this window.'
            : 'Summaries are turned off for this instance.'}
        </p>
      )}
      {person.timeline.length > 0 && (
        <>
          <button
            type="button"
            className="g-link g-bulletin-toggle"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? 'Hide timeline' : `Show timeline (${person.timeline.length})`}
          </button>
          {open && (
            <ol className="g-bulletin-timeline">
              {person.timeline.map((item) => (
                <TimelineRow key={item.id} item={item} />
              ))}
            </ol>
          )}
          {open && person.timeline.length >= SQUAD_PERSON_TIMELINE_LIMIT && (
            <p className="g-bulletin-meta">Showing the latest {SQUAD_PERSON_TIMELINE_LIMIT} entries.</p>
          )}
        </>
      )}
    </article>
  )
}

/**
 * A squad's bulletin board: a note pinned for each person active in it in the
 * window (24h, 7 days or 30 days), with what they're working on, the same as
 * the web app's People tab (docs/wiki/squad-people.md). It stays live with the
 * squad's `squad.peopleUpdated` events, and opening it clears the board's
 * new-since-you-looked marker.
 */
export function BulletinCard({ squadId }: { squadId: string }) {
  const env = useFarmCard()
  const [range, setRange] = useState<SquadPeopleWindow>(DEFAULT_SQUAD_PEOPLE_WINDOW)
  const bulletin = useQuery(farmQueries.squadPeople(squadId, range))
  // The board's marker follows the default window (useFreshBoards); reading either clears it.
  const board = useQuery(farmQueries.squadPeople(squadId, DEFAULT_SQUAD_PEOPLE_WINDOW))
  const newest = Math.max(newestSummaryAt(bulletin.data), newestSummaryAt(board.data))
  const { markBoardSeen } = env
  useEffect(() => {
    // Now, or the newest summary shown if this browser's clock runs behind Core's.
    markBoardSeen(squadId, Math.max(Date.now(), newest))
  }, [squadId, newest, markBoardSeen])

  const yard = env.layout.yards.find((y) => y.squad.id === squadId)
  const squadName = yard?.squad.name ?? env.squadsById.get(squadId)?.name ?? 'Squad'
  const data = bulletin.data
  const people = data?.people ?? []

  return (
    <>
      <p className="g-eyebrow">{squadName} · bulletin board</p>
      <h2 className="g-card-title">
        {people.length
          ? `${people.length} ${people.length === 1 ? 'person' : 'people'} at work`
          : 'Who’s working on what'}
      </h2>
      <div className="g-log-filters g-bulletin-windows" role="group" aria-label="Time window">
        {SQUAD_PEOPLE_WINDOWS.map((option) => (
          <button
            key={option}
            type="button"
            className="g-log-filter"
            aria-pressed={range === option}
            onClick={() => setRange(option)}
          >
            {BULLETIN_WINDOW_LABELS[option]}
          </button>
        ))}
      </div>
      {/* A failed background refetch keeps the notes already pinned. */}
      {bulletin.isPending ? (
        <p className="g-card-text">Reading the board…</p>
      ) : data === null ? (
        <p className="g-card-text">You can’t read this squad’s board.</p>
      ) : !data ? (
        <p className="g-card-text">The board couldn’t be read right now.</p>
      ) : people.length === 0 ? (
        <p className="g-card-text">No one has been active here in the last {BULLETIN_WINDOW_LABELS[range]}.</p>
      ) : (
        <div className="g-bulletin-notes">
          {people.map((person) => (
            <BulletinNote key={person.userId} person={person} summariesEnabled={data.summariesEnabled} />
          ))}
        </div>
      )}
      <a
        className="g-link"
        href={webAppUrl(`/squads/${encodeURIComponent(squadId)}/people`)}
        target="_blank"
        rel="noopener noreferrer"
      >
        Open People in Ficus
      </a>
    </>
  )
}
