/** The Feed URL param that focuses one Needs-you item: its card opens, scrolls into view and is highlighted. */
export const FEED_ACTION_PARAM = 'action'

/**
 * The Feed with one Needs-you item focused: where every link to a pending action opens (notices, inbox
 * messages, push notifications, the farm, and the retired `/actions/<id>` page). `search` keeps the
 * params already in the URL, such as the Feed's squad filter.
 */
export function feedActionPath(actionId: string, search = ''): string {
  const params = new URLSearchParams(search)
  params.set(FEED_ACTION_PARAM, actionId)
  return `/?${params}`
}
