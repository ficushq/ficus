import clsx from 'clsx'
import { useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import {
  TIME_WORKED_DEFINITION,
  computeWorkStreamElapsedMs,
  formatWaitedDuration,
  formatWorkStreamDuration,
  workStreamPersonWait,
  workStreamTimeTickMs,
  type Squad,
  type WorkStream,
  type WorkStreamViewer,
} from '@ficus/shared'
import { useTick } from '../hooks/useTick'
import { workStreamPullRequestFacts, type WorkStreamPullRequestFact } from '../lib/workStreamGithub'
import { ClockIcon, FlagIcon, HourglassIcon, PullRequestIcon, SquadIcon } from './icons'
import { DELIVERY_CI_LABELS } from './squads/squadActivityView'

/** Pull request chips shown before the rest collapse into "+N". */
const KEY_FACTS_MAX_PULL_REQUESTS = 3

const ICON = 'block h-3.5 w-3.5'

/** A small decorative icon set into the text line, so the line wraps as ordinary text. */
function FactIcon({ children }: { children: ReactNode }) {
  return (
    <span aria-hidden="true" className="mr-1 inline-block align-[-0.2em]">
      {children}
    </span>
  )
}

/**
 * A pull request chip's parts, read with dots between them: "PR #12 · open · CI passing",
 * "PR #12 · merged". CI shows only while the pull request is open.
 */
function pullRequestFactParts(fact: WorkStreamPullRequestFact): string[] {
  const parts = [`PR #${fact.pullRequest.number}`, fact.state]
  if (fact.ci && fact.state === 'open') parts.push(DELIVERY_CI_LABELS[fact.ci])
  return parts
}

/**
 * "high priority", or "normal priority, effective high via #12" when a dependent lifts it; null
 * when the stream is plainly normal.
 */
export function workStreamPriorityFact(
  workStream: Pick<WorkStream, 'priority' | 'effectivePriority' | 'effectivePriorityVia'>
): string | null {
  const priority = workStream.priority ?? 'normal'
  const effective = workStream.effectivePriority
  if (effective && effective !== priority)
    return `${priority} priority, effective ${effective}${workStream.effectivePriorityVia ? ` via ${workStream.effectivePriorityVia}` : ''}`
  return priority === 'normal' ? null : `${priority} priority`
}

function PullRequestChip({ fact }: { fact: WorkStreamPullRequestFact }) {
  const { pullRequest } = fact
  const title = `${pullRequest.repository}#${pullRequest.number} (${fact.state})`
  const content = (
    <>
      <FactIcon>
        <PullRequestIcon className={ICON} />
      </FactIcon>
      {pullRequestFactParts(fact).map((part, index) => (
        <span
          key={part}
          className={clsx(
            fact.ci === 'failing' &&
              part === DELIVERY_CI_LABELS.failing &&
              'text-status-danger-600 dark:text-status-danger-400'
          )}
        >
          {index > 0 && ' · '}
          {part}
        </span>
      ))}
    </>
  )
  // Each chip wraps as one unit; the line breaks between chips, never inside one.
  const className = 'whitespace-nowrap [&:not(:last-child)]:mr-3'
  return pullRequest.url ? (
    <a
      href={pullRequest.url}
      target="_blank"
      rel="noopener noreferrer"
      title={`Open ${title} in a new tab`}
      className={clsx(className, 'text-accent-light hover:text-link-hover hover:underline')}
      data-key-fact-pull-request={pullRequest.number}
    >
      {content}
    </a>
  ) : (
    <span title={title} className={className} data-key-fact-pull-request={pullRequest.number}>
      {content}
    </span>
  )
}

/**
 * The detail modal's key facts, one wrapping line under the header: squad, live time worked, how
 * long a person has been waited on, the delivery pull requests with their state and CI, and a
 * priority that is not normal. It ticks on its own, so the rest of the modal does not re-render.
 */
export function WorkStreamKeyFacts({
  workStream,
  squad,
  squadHref,
  viewer,
  onNavigate,
}: {
  workStream: WorkStream
  squad: Squad | undefined
  squadHref: string
  /** Who is looking, once their permissions load; without one the wait never says "you". */
  viewer?: WorkStreamViewer
  onNavigate: () => void
}) {
  const [showAllPullRequests, setShowAllPullRequests] = useState(false)
  const timeTickMs = workStreamTimeTickMs(workStream)
  const now = useTick(timeTickMs ?? 60_000, timeTickMs !== null)
  const elapsed = computeWorkStreamElapsedMs(workStream, now)
  const personWait = workStreamPersonWait(workStream, viewer)
  const pullRequests = workStreamPullRequestFacts(workStream)
  const hiddenPullRequests = showAllPullRequests ? 0 : Math.max(0, pullRequests.length - KEY_FACTS_MAX_PULL_REQUESTS)
  const shownPullRequests = hiddenPullRequests ? pullRequests.slice(0, KEY_FACTS_MAX_PULL_REQUESTS) : pullRequests
  const priority = workStreamPriorityFact(workStream)

  return (
    // Plain inline flow rather than flex, so a long line wraps between facts like a sentence and
    // the dot separators never sit alone on a line of their own.
    <ul
      aria-label="Key facts"
      data-testid="work-stream-key-facts"
      className="min-w-0 text-xs leading-5 text-muted [&>li]:inline [&>li+li]:before:mx-1.5 [&>li+li]:before:content-['·']"
    >
      <li data-key-fact="squad">
        <FactIcon>
          <SquadIcon className={ICON} />
        </FactIcon>
        {squad ? (
          <Link
            to={squadHref}
            onClick={onNavigate}
            title={`Open squad ${squad.name}`}
            className="wrap-break-word text-accent-light hover:text-link-hover hover:underline"
          >
            {squad.name}
          </Link>
        ) : (
          <span className="italic">Unknown squad</span>
        )}
      </li>
      <li data-key-fact="time-worked">
        <span className="whitespace-nowrap tabular-nums" title={TIME_WORKED_DEFINITION}>
          <FactIcon>
            <ClockIcon className={ICON} />
          </FactIcon>
          {formatWorkStreamDuration(elapsed)} worked
        </span>
      </li>
      {personWait && (
        <li data-key-fact="person-wait">
          <span
            className={clsx(
              'whitespace-nowrap tabular-nums',
              personWait.you && 'font-medium text-status-attention-600 dark:text-status-attention-400'
            )}
          >
            <FactIcon>
              <HourglassIcon className={ICON} />
            </FactIcon>
            {personWait.label}{' '}
            <time dateTime={personWait.since.toISOString()} title={`Since ${personWait.since.toLocaleString()}`}>
              {formatWaitedDuration(now - personWait.since.getTime())}
            </time>
          </span>
        </li>
      )}
      {pullRequests.length > 0 && (
        <li data-key-fact="pull-requests">
          {shownPullRequests.map((fact) => (
            <PullRequestChip key={fact.pullRequest.key} fact={fact} />
          ))}
          {hiddenPullRequests > 0 && (
            <button
              type="button"
              onClick={() => setShowAllPullRequests(true)}
              aria-label={`Show ${hiddenPullRequests} more pull ${hiddenPullRequests === 1 ? 'request' : 'requests'}`}
              title={`Show ${hiddenPullRequests} more pull ${hiddenPullRequests === 1 ? 'request' : 'requests'}`}
              className="text-accent-light hover:text-link-hover hover:underline"
            >
              +{hiddenPullRequests}
            </button>
          )}
        </li>
      )}
      {priority && (
        <li data-key-fact="priority">
          <span title="Priority">
            <FactIcon>
              <FlagIcon className={ICON} />
            </FactIcon>
            {priority}
          </span>
        </li>
      )}
    </ul>
  )
}
