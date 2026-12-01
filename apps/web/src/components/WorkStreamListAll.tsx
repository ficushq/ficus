import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { queries } from '../queryOptions'
import { useInfiniteDoneWorkStreams } from '../hooks/useInfiniteDoneWorkStreams'
import { useURLStringArrayState } from '../hooks/useURLState'
import { WorkStreamList, VALID_WS_STATUS_FILTERS, WS_DONE_STATUSES } from './WorkStreamList'

/** How many finished streams the Feed's collapsed "Recently completed" preview shows. */
const RECENT_COMPLETED_LIMIT = 10
const RECENT_COMPLETED_STATUSES = ['done'] as const

export function WorkStreamListAll({ filterContainer }: { filterContainer?: HTMLElement | null }) {
  const [statusFilters] = useURLStringArrayState('status', VALID_WS_STATUS_FILTERS)
  const [squadFilters] = useURLStringArrayState('squad')
  const { data: activeWorkStreams = [], isLoading: wsLoading } = useQuery(queries.squads.attentionWorkStreams())
  const { data: squads = [], isLoading: squadsLoading } = useQuery(queries.squads.list())
  // A row needs its assignee's type and status, for finished streams too: summary rows of every
  // agent, not every agent's full record.
  const { data: allAgents = [] } = useQuery(queries.agents.summaries())

  const selectedDoneStatuses = WS_DONE_STATUSES.filter((status) => statusFilters.includes(status))
  // No status filter shows "Recently completed": a preview of the latest finished work at any age,
  // which "See all" expands in place. Choosing done or canceled shows "Completed work" instead.
  const recentOnly = statusFilters.length === 0
  // Plain state on purpose: a reload starts collapsed again.
  const [recentExpanded, setRecentExpanded] = useState(false)
  const recentCollapsed = recentOnly && !recentExpanded
  const doneEnabled = recentOnly || selectedDoneStatuses.length > 0
  // Recently completed is finished work only; canceled streams stay behind the canceled filter.
  const doneStatuses = recentOnly ? RECENT_COMPLETED_STATUSES : selectedDoneStatuses
  const { doneStreams, doneTotalCount, hasMoreDone, isFetchingMoreDone, isLoadingDone, isDoneError, fetchMoreDone } =
    useInfiniteDoneWorkStreams({
      // Keep the singular endpoint optimization for one selection; use its
      // aggregate filter for multiple selections.
      squadId: squadFilters.length === 1 ? squadFilters[0] : undefined,
      squadIds: squadFilters.length > 1 ? squadFilters : undefined,
      statuses: doneStatuses,
      enabled: doneEnabled,
      // The collapsed preview is this list's first page, so expanding keeps those rows in place and
      // only appends the pages after them.
      firstPageSize: recentOnly ? RECENT_COMPLETED_LIMIT : undefined,
      omitDescription: recentOnly,
    })
  const shownDoneStreams = !doneEnabled
    ? []
    : recentCollapsed
      ? doneStreams.slice(0, RECENT_COMPLETED_LIMIT)
      : doneStreams
  const hasMoreRecent = doneStreams.length > RECENT_COMPLETED_LIMIT || hasMoreDone
  // The cap is known before the request, so the label never waits for it; a shorter result corrects it.
  const recentCount =
    isLoadingDone || shownDoneStreams.length >= RECENT_COMPLETED_LIMIT
      ? RECENT_COMPLETED_LIMIT
      : shownDoneStreams.length

  // Build maps
  const squadMap = useMemo(() => new Map(squads.map((s) => [s.id, s])), [squads])
  const agentMap = useMemo(() => new Map(allAgents.map((a) => [a.id, a])), [allAgents])

  return (
    <WorkStreamList
      filterContainer={filterContainer}
      workStreams={activeWorkStreams}
      squadMap={squadMap}
      agentMap={agentMap}
      squads={squads}
      squadsLoading={squadsLoading}
      showSquadFilter={true}
      feedLayout
      doneTitle={recentOnly ? 'Recently completed' : 'Completed work'}
      doneCountLabel={recentCollapsed ? `Latest ${recentCount}` : undefined}
      doneFooter={
        recentCollapsed &&
        hasMoreRecent && (
          <button
            className="ficus-button ficus-button-secondary ml-5 mt-1 rounded px-2 py-1.5 text-xs font-medium sm:ml-11"
            onClick={() => setRecentExpanded(true)}
          >
            See all →
          </button>
        )
      }
      loadingError={recentOnly && isDoneError ? 'Recent completions could not be loaded.' : undefined}
      isLoading={wsLoading}
      isLoadingDone={doneEnabled && isLoadingDone}
      doneStreams={shownDoneStreams}
      doneTotalCount={doneEnabled ? doneTotalCount : 0}
      hasMoreDone={!recentCollapsed && doneEnabled && hasMoreDone}
      isFetchingMoreDone={isFetchingMoreDone}
      onLoadMoreDone={fetchMoreDone}
      emptyMessage="No active work right now"
      summarySurface="feed"
    />
  )
}
