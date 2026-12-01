import { useInfiniteQuery } from '@tanstack/react-query'
import { listDoneWorkStreams, workStreamStatusesKey, WS_DONE_STATUSES } from '../api/squads'
import { queryKeys } from '../queryKeys'

const PAGE_SIZE = 50

export function useInfiniteDoneWorkStreams(opts: {
  squadId?: string
  squadIds?: readonly string[]
  statuses?: readonly string[]
  enabled?: boolean
  /**
   * Size of the first request only; later pages stay PAGE_SIZE. The server pages by a keyset cursor,
   * so a short first page (a capped preview) continues seamlessly into full pages.
   */
  firstPageSize?: number
  /** For lists whose rows show no description: it is most of a row's bytes. */
  omitDescription?: boolean
}) {
  const statuses = opts.statuses ?? WS_DONE_STATUSES
  const statusesKey = workStreamStatusesKey(statuses)
  const firstPageSize = opts.firstPageSize ?? PAGE_SIZE
  const omitDescription = opts.omitDescription ?? false
  const baseKey = queryKeys.squads.doneWorkStreamsInfinite(opts.squadId, statusesKey, opts.squadIds)
  // A differently shaped list must not share a cache entry with the default one (its first page
  // holds fewer rows or no descriptions); the default key stays unchanged for its existing callers.
  const queryKey =
    firstPageSize === PAGE_SIZE && !omitDescription ? baseKey : [...baseKey, { firstPageSize, omitDescription }]

  const query = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) =>
      listDoneWorkStreams({
        squadId: opts.squadId,
        squadIds: opts.squadIds,
        statuses,
        limit: pageParam ? PAGE_SIZE : firstPageSize,
        cursor: pageParam,
        omitDescription,
      }),
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
    initialPageParam: undefined as string | null | undefined,
    enabled: opts.enabled ?? true,
    staleTime: 30_000,
    select: (data) => ({
      pages: data.pages,
      pageParams: data.pageParams,
      doneStreams: data.pages.flatMap((p) => p.items),
      totalCount: data.pages[0]?.totalCount ?? 0,
      hasMore: data.pages[data.pages.length - 1]?.hasMore ?? false,
    }),
  })

  return {
    doneStreams: query.data?.doneStreams ?? [],
    doneTotalCount: query.data?.totalCount ?? 0,
    hasMoreDone: query.data?.hasMore ?? false,
    isFetchingMoreDone: query.isFetchingNextPage,
    isLoadingDone: query.isLoading,
    isDoneError: query.isError,
    fetchMoreDone: query.fetchNextPage,
  }
}
