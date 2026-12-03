import { Navigate, useLocation, useParams } from 'react-router'
import { feedActionPath } from '../lib/feedActionPath'

/**
 * The retired Action Center page. Pending actions live in the Feed's Needs you, so `/actions` opens the
 * Feed and `/actions/<id>` (older notifications, inbox messages and farm links) opens it with that item
 * focused. Other params in the URL, such as an open Assistant, are kept.
 */
export function ActionsRedirect() {
  const { actionId } = useParams<{ actionId: string }>()
  const { search, hash } = useLocation()
  const to = actionId ? `${feedActionPath(actionId, search)}${hash}` : { pathname: '/', search, hash }
  return <Navigate to={to} replace />
}
