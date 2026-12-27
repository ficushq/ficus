import { describe, expect, test } from 'bun:test'
import { HttpResponseError } from '@ficus/client-core'
import { QueryClient } from '@tanstack/react-query'
import { farmQueries } from '../api/queries'
import { recheckEndedSession } from './sessionEnded'

describe('recheckEndedSession', () => {
  const rechecks = (cause: unknown) => {
    const queryClient = new QueryClient()
    const { queryKey } = farmQueries.session()
    queryClient.setQueryData(queryKey, { id: 'me' } as never)
    recheckEndedSession(queryClient, cause)
    return queryClient.getQueryState(queryKey)!.isInvalidated
  }

  test('reads the session again when the server ended it or refuses a ticket', () => {
    expect(rechecks({ code: 4401, reason: 'Your session ended. Sign in again.' })).toBe(true)
    expect(rechecks(new HttpResponseError(401, 'Unauthorized'))).toBe(true)
  })

  test('leaves it alone when the connection just dropped', () => {
    expect(rechecks({ code: 1006, reason: '' })).toBe(false)
    expect(rechecks({ code: 1012, reason: 'Ficus is restarting' })).toBe(false)
    expect(rechecks(new HttpResponseError(503, 'Unavailable'))).toBe(false)
    expect(rechecks(new TypeError('Failed to fetch'))).toBe(false)
  })
})
