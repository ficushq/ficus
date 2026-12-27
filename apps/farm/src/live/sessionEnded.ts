import { isHttpResponseError } from '@ficus/client-core'
import { ACCESS_ENDED_CLOSE_CODE } from '@ficus/shared'
import type { QueryClient } from '@tanstack/react-query'
import { farmQueries } from '../api/queries'

/**
 * A live connection was refused (`401` for its ticket) or ended by the server (its close code). When
 * that means the session is over, read it again: the farm then shows the sign-in screen, and its
 * connections stop retrying. A session that is still good (signed in again elsewhere) just reconnects.
 */
export function recheckEndedSession(queryClient: QueryClient, cause: unknown): void {
  const closed = (cause as { code?: unknown } | null)?.code === ACCESS_ENDED_CLOSE_CODE
  if (closed || (isHttpResponseError(cause) && cause.status === 401))
    void queryClient.invalidateQueries({ queryKey: farmQueries.session().queryKey })
}
