import { FeedVisitSummary } from './FeedVisitSummary'
import { type ComponentProps, type ComponentType, useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { useQueryClient } from '../reactQueryHooks'
import { WorkStreamListAll } from './WorkStreamListAll'
import { ActionCenterContent } from './ActionCenterContent'
import { PullToRefresh } from './PullToRefresh'
import { pendingActionsPresentation, usePendingActions } from '../hooks/usePendingActions'
import { queryKeys } from '../queryKeys'
import { SkeletonBlock } from './loading/Skeleton'
import clsx from 'clsx'
import { ChevronRightIcon } from './icons'
import { FEED_DISCLOSURE_CHEVRON_CLASS, FEED_DISCLOSURE_HEADER_CLASS } from './feedSectionLayout'
import { useURLStringArrayState } from '../hooks/useURLState'
import { filterPendingActionsBySquads } from '../lib/pendingActionSquads'
import { useAdjustOnChange } from '../hooks/useAdjustOnChange'
import { FEED_ACTION_PARAM } from '../lib/feedActionPath'

/** The Feed's squad filter, shared through the `squad` URL param with the work stream list's Filters menu. */
function useFeedSquadFilters(): string[] {
  return useURLStringArrayState('squad')[0]
}

/** The Needs-you item a link opened (`?action=<id>`, see `feedActionPath`), if any. */
function useFeedFocusedActionId(): string | undefined {
  const [searchParams] = useSearchParams()
  return searchParams.get(FEED_ACTION_PARAM) || undefined
}

interface FeedPageDependencies {
  FeedVisitSummary: typeof FeedVisitSummary
  usePendingActions: typeof usePendingActions
  useSquadFilters: () => string[]
  useFocusedActionId: () => string | undefined
  WorkStreamListAll: ComponentType<ComponentProps<typeof WorkStreamListAll>>
  ActionCenterContent: ComponentType<ComponentProps<typeof ActionCenterContent>>
}

interface FeedPageProps {
  dependencies?: Partial<FeedPageDependencies>
}

export function FeedPage({ dependencies = {} }: FeedPageProps) {
  const {
    FeedVisitSummary: VisitSummary = FeedVisitSummary,
    usePendingActions: usePendingActionsHook = usePendingActions,
    useSquadFilters = useFeedSquadFilters,
    useFocusedActionId = useFeedFocusedActionId,
    WorkStreamListAll: WorkStreamList = WorkStreamListAll,
    ActionCenterContent: ActionCenter = ActionCenterContent,
  } = dependencies
  const queryClient = useQueryClient()
  const [filterContainer, setFilterContainer] = useState<HTMLDivElement | null>(null)
  const pendingQuery = usePendingActionsHook()
  const { actions: allActions, status: actionsStatus } = pendingActionsPresentation(pendingQuery)
  // The squad filter is display-only: every section shows the selected squads' share of the same data.
  const squadFilters = useSquadFilters()
  const inSelectedSquads = filterPendingActionsBySquads(allActions, squadFilters)
  // A link to one item (`?action=<id>`) focuses it: its card opens, scrolls into view and is highlighted.
  // When the squad filter would hide it, the filter is kept as the user set it and the item alone is shown
  // anyway, in its usual place. A focused id that is no longer pending focuses nothing.
  const focusActionId = useFocusedActionId()
  const focusedBypassesFilter =
    focusActionId !== undefined &&
    !inSelectedSquads.some((action) => action.id === focusActionId) &&
    allActions.some((action) => action.id === focusActionId)
  const actions = focusedBypassesFilter
    ? allActions.filter((action) => action.id === focusActionId || inSelectedSquads.includes(action))
    : inSelectedSquads
  const focusedIsShown = focusActionId !== undefined && actions.some((action) => action.id === focusActionId)
  const hiddenByFilter = allActions.length > actions.length
  const { error, refetch } = pendingQuery
  const actionsLoading = actionsStatus === 'loading'
  const actionsError = actionsStatus === 'error'
  // Needs you shows a disabled header while it is empty, so its list mounts when the first item
  // arrives. That item arrived live (and is highlighted) only when the loaded list was empty under
  // the same view just before: not on first load, and not because the filter (or a focused item
  // shown past it) changed.
  const viewKey = JSON.stringify(focusedBypassesFilter ? [squadFilters, focusActionId] : squadFilters)
  const hasActions = actions.length > 0
  const [firstActionArrivedLive, setFirstActionArrivedLive] = useState(false)
  useAdjustOnChange([actionsStatus, hasActions, viewKey] as const, (previous) => {
    const [previousStatus, previouslyHadActions, previousViewKey] = previous ?? []
    setFirstActionArrivedLive(
      previousStatus === 'ready' &&
        previouslyHadActions === false &&
        previousViewKey === viewKey &&
        actionsStatus === 'ready' &&
        hasActions
    )
  })
  // Opening an item reopens Needs you if it was collapsed, before the card scrolls itself into view.
  const needsYouRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (focusedIsShown && needsYouRef.current) needsYouRef.current.open = true
  }, [focusActionId, focusedIsShown])

  const refreshFeed = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.squads.all }),
      queryClient.invalidateQueries({ queryKey: queryKeys.actions.pending() }),
    ])
  }, [queryClient])

  return (
    <PullToRefresh id="feed-pull-to-refresh" onRefresh={refreshFeed} label="feed" data-testid="feed-pull-to-refresh">
      <div className="flex items-center justify-between mb-5">
        <h2 className="ficus-page-title">Feed</h2>
        <div ref={setFilterContainer} />
      </div>

      <VisitSummary squadIds={squadFilters} />

      {actionsError || actions.length > 0 ? (
        <details ref={needsYouRef} open className="mb-4 group">
          <summary
            className={clsx(
              'ficus-button ficus-button-ghost flex cursor-pointer list-none items-center gap-2 py-2 text-left marker:hidden [&::-webkit-details-marker]:hidden',
              FEED_DISCLOSURE_HEADER_CLASS
            )}
          >
            <span
              aria-hidden="true"
              className={clsx(
                'shrink-0 text-placeholder transition-transform group-open:rotate-90 motion-reduce:transition-none',
                FEED_DISCLOSURE_CHEVRON_CLASS
              )}
            >
              <ChevronRightIcon className="h-4 w-4" />
            </span>
            <span className="text-sm font-semibold text-secondary">Needs you</span>
            <span className="text-xs text-muted tabular-nums">
              {actionsError ? 'Unavailable' : `${actions.length} pending`}
            </span>
          </summary>
          <div className="pb-3 pt-3">
            <ActionCenter
              actions={actions}
              isLoading={false}
              isError={actionsError}
              error={error}
              onRetry={() => void refetch()}
              showSectionCounts={false}
              focusActionId={focusedIsShown ? focusActionId : undefined}
              liveMotionKey={viewKey}
              liveMotionArrived={firstActionArrivedLive}
            />
          </div>
        </details>
      ) : (
        <button
          type="button"
          disabled
          className={clsx(
            'ficus-button ficus-button-ghost mb-4 flex w-full items-center gap-2 py-2 text-left text-muted',
            FEED_DISCLOSURE_HEADER_CLASS
          )}
          aria-busy={actionsLoading || undefined}
        >
          <span
            aria-hidden="true"
            className={clsx('shrink-0 text-placeholder opacity-50', FEED_DISCLOSURE_CHEVRON_CLASS)}
          >
            <ChevronRightIcon className="h-4 w-4" />
          </span>
          <span className="text-sm font-semibold">Needs you</span>
          {actionsLoading ? (
            <span role="status">
              <span className="sr-only">Loading pending actions</span>
              <SkeletonBlock className="h-4 w-28" />
            </span>
          ) : (
            <span className="text-xs">
              {hiddenByFilter ? 'Nothing pending in the selected squads' : 'You’re all caught up'}
            </span>
          )}
        </button>
      )}

      <WorkStreamList filterContainer={filterContainer} />
    </PullToRefresh>
  )
}
