import clsx from 'clsx'
import { useState } from 'react'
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

const ICON = 'h-3.5 w-3.5 shrink-0'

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
      <span aria-hidden="true" className="inline-flex">
        <PullRequestIcon className={ICON} />
      </span>
      <span>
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
      </span>
    </>
  )
  return pullRequest.url ? (
    <a
      href={pullRequest.url}
      target="_blank"
      rel="noopener noreferrer"
      title={`Open ${title} in a new tab`}
      className="inline-flex items-center gap-1 text-accent-light hover:text-link-hover hover:underline"
      data-key-fact-pull-request={pullRequest.number}
    >
      {content}
    </a>
  ) : (
    <span title={title} className="inline-flex items-center gap-1" data-key-fact-pull-request={pullRequest.number}>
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
    <ul
      aria-label="Key facts"
      data-testid="work-stream-key-facts"
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted [&>li+li]:before:mr-2 [&>li+li]:before:text-muted [&>li+li]:before:content-['·']"
    >
      <li className="inline-flex min-w-0 items-center" data-key-fact="squad">
        <span className="inline-flex min-w-0 items-center gap-1">
          <span aria-hidden="true" className="inline-flex">
            <SquadIcon className={ICON} />
          </span>
          {squad ? (
            <Link
              to={squadHref}
              onClick={onNavigate}
              title={`Open squad ${squad.name}`}
              className="truncate text-accent-light hover:text-link-hover hover:underline"
            >
              {squad.name}
            </Link>
          ) : (
            <span className="italic">Unknown squad</span>
          )}
        </span>
      </li>
      <li className="inline-flex items-center" data-key-fact="time-worked">
        <span className="inline-flex items-center gap-1 tabular-nums" title={TIME_WORKED_DEFINITION}>
          <ClockIcon className={ICON} />
          {formatWorkStreamDuration(elapsed)} worked
        </span>
      </li>
      {personWait && (
        <li className="inline-flex items-center" data-key-fact="person-wait">
          <span
            className={clsx(
              'inline-flex items-center gap-1 tabular-nums',
              personWait.you && 'font-medium text-status-attention-600 dark:text-status-attention-400'
            )}
          >
            <HourglassIcon className={ICON} />
            {personWait.label}{' '}
            <time dateTime={personWait.since.toISOString()} title={`Since ${personWait.since.toLocaleString()}`}>
              {formatWaitedDuration(now - personWait.since.getTime())}
            </time>
          </span>
        </li>
      )}
      {pullRequests.length > 0 && (
        <li className="inline-flex min-w-0 items-center" data-key-fact="pull-requests">
          <span className="inline-flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            {shownPullRequests.map((fact) => (
              <PullRequestChip key={fact.pullRequest.key} fact={fact} />
            ))}
            {hiddenPullRequests > 0 && (
              <button
                type="button"
                onClick={() => setShowAllPullRequests(true)}
                aria-label={`Show ${hiddenPullRequests} more pull ${hiddenPullRequests === 1 ? 'request' : 'requests'}`}
                title={`Show ${hiddenPullRequests} more pull ${hiddenPullRequests === 1 ? 'request' : 'requests'}`}
                className="rounded px-1 text-accent-light hover:text-link-hover hover:underline"
              >
                +{hiddenPullRequests}
              </button>
            )}
          </span>
        </li>
      )}
      {priority && (
        <li className="inline-flex items-center" data-key-fact="priority">
          <span className="inline-flex items-center gap-1" title="Priority">
            <FlagIcon className={ICON} />
            {priority}
          </span>
        </li>
      )}
    </ul>
  )
}
