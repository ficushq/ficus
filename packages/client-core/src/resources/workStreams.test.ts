import { expect, test } from 'bun:test'
import type { RequestOptions, Transport } from '../transport'
import { workStreamsResource } from './workStreams'

test('cleanup setting uses the supported PATCH route and preserves explicit false', async () => {
  const calls: Array<{ path: string; options?: RequestOptions }> = []
  const transport: Transport = {
    request: async <T>(path: string, options?: RequestOptions) => {
      calls.push({ path, options })
      return { id: 'stream' } as T
    },
    openStream: async () => {
      throw Error('not used')
    },
    wsUrl: (path) => `ws://test${path}`,
    url: (path) => `http://test${path}`,
  }
  await workStreamsResource(transport).setAutoCleanupWorktree('stream/path', false)
  expect(calls).toEqual([
    { path: '/workstreams/stream%2Fpath', options: { method: 'PATCH', body: { autoCleanupWorktree: false } } },
  ])
})

test('a review without a Changes snapshot reads as null, never undefined', async () => {
  const calls: Array<{ path: string; options?: RequestOptions }> = []
  const transport: Transport = {
    // An empty or null JSON body reaches resources as undefined.
    request: async <T>(path: string, options?: RequestOptions) => {
      calls.push({ path, options })
      return undefined as T
    },
    openStream: async () => {
      throw Error('not used')
    },
    wsUrl: (path) => `ws://test${path}`,
    url: (path) => `http://test${path}`,
  }
  const resource = workStreamsResource(transport)
  expect(await resource.reviewChanges('s', 'w/1')).toBeNull()
  expect(await resource.refreshReviewChanges('s', 'w/1')).toBeNull()
  expect(calls.map((call) => call.path)).toEqual([
    '/workstreams/s/reviews/w%2F1/changes',
    '/workstreams/s/reviews/w%2F1/changes/refresh',
  ])
})
