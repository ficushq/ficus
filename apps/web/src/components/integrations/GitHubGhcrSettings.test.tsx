import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, getByLabelText } from '@testing-library/dom'
import type { GitHubGhcrSettings as Settings } from '@ficus/shared'
import { acquireDomHarness } from '../../test/domHarness'
import { integrationQueryKeys } from '../../queryKeys'
import { GitHubGhcrSettings } from './GitHubGhcrSettings'

let harness: Awaited<ReturnType<typeof acquireDomHarness>>
let client: QueryClient
let originalFetch: typeof fetch
beforeEach(async () => {
  harness = await acquireDomHarness({ url: 'http://localhost/settings' })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  originalFetch = globalThis.fetch
})
afterEach(async () => {
  globalThis.fetch = originalFetch
  await harness.cleanup()
  client.clear()
})

const settings: Settings = {
  connectionId: 'account',
  connectionAvailable: true,
  isGlobalDefault: false,
  assignments: [{ squadId: 'squad', name: 'Example squad', isDefault: true }],
  revision: 'one',
  enabled: false,
  username: null,
  images: [],
  credential: { present: false, expired: false, expiresAt: null },
}

test('background refreshes keep what someone is typing in the GHCR form', async () => {
  client.setQueryData(integrationQueryKeys.githubGhcr('account'), settings)
  const { root, container } = harness.createRoot()
  await harness.act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <GitHubGhcrSettings connectionId="account" canWrite />
      </QueryClientProvider>
    )
  )
  const disclosure = container.querySelector('details')!
  await harness.act(async () => {
    disclosure.open = true
    fireEvent(disclosure, new Event('toggle'))
  })
  const login = () => getByLabelText(container, 'Registry reader login') as HTMLInputElement
  const typed = login()
  await harness.act(async () => fireEvent.change(typed, { target: { value: 'example-reader' } }))
  const refresh = async (response: () => Response) => {
    globalThis.fetch = (async () => response()) as typeof fetch
    await harness.act(async () => {
      await client.invalidateQueries({ queryKey: integrationQueryKeys.githubGhcr('account') })
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
  // The same settings again, as on window focus: the form is not rebuilt.
  await refresh(() => Response.json(settings))
  expect(login()).toBe(typed)
  expect(typed.value).toBe('example-reader')
  // A failed refresh keeps the form too, instead of swapping it for the load error.
  await refresh(() => Response.json({ error: 'Unavailable' }, { status: 503 }))
  expect(client.getQueryState(integrationQueryKeys.githubGhcr('account'))?.status).toBe('error')
  expect(container.textContent).not.toContain('Could not load GHCR settings')
  expect(login()).toBe(typed)
  expect(typed.value).toBe('example-reader')
})
