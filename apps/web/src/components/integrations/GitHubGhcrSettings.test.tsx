import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, getByLabelText, getByRole } from '@testing-library/dom'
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
  accountLogin: 'example-account',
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

async function openPanel(value: Settings) {
  client.setQueryData(integrationQueryKeys.githubGhcr('account'), value)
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
  return container
}

test('the reader login starts as the connected account and saves an allow-all, non-expiring setup', async () => {
  const container = await openPanel(settings)
  const login = getByLabelText(container, 'Registry reader login') as HTMLInputElement
  expect(login.value).toBe('example-account')
  expect(login.getAttribute('aria-describedby')).toBeTruthy()
  expect(container.textContent).toContain('The GitHub username that owns the PAT below')
  expect(container.textContent).toContain('Leave empty to allow every image the token can read')
  expect(container.textContent).toContain('this account takes precedence over the other accounts')
  const requests: { method?: string; body: unknown }[] = []
  const pat = `ghp_${'SYNTHETIC'.repeat(4)}`
  const saved: Settings = {
    ...settings,
    revision: 'two',
    enabled: true,
    username: 'package-reader',
    credential: { present: true, expired: false, expiresAt: null },
  }
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    requests.push({ method: init?.method, body: JSON.parse(String(init?.body)) })
    return Response.json(saved)
  }) as typeof fetch
  await harness.act(async () => {
    fireEvent.change(login, { target: { value: 'package-reader' } })
    fireEvent.click(getByLabelText(container, 'Enable managed GHCR pulls'))
    fireEvent.change(getByLabelText(container, 'Classic PAT'), { target: { value: pat } })
  })
  await harness.act(async () => {
    fireEvent.click(getByRole(container, 'button', { name: 'Save GHCR settings' }))
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(requests).toEqual([
    {
      method: 'PATCH',
      body: { enabled: true, username: 'package-reader', images: [], credential: { pat }, expectedRevision: 'one' },
    },
  ])
  expect(container.textContent).toContain('GHCR pulls are enabled for every image the registry token can read.')
  expect(container.textContent).toContain('Token expiry: No expiration')
})

test('tag references are accepted, malformed ones are refused, and a past expiry is still rejected', async () => {
  const container = await openPanel({ ...settings, username: 'example-reader' })
  let requests = 0
  globalThis.fetch = (async () => {
    requests += 1
    return Response.json(settings)
  }) as typeof fetch
  const save = async () =>
    harness.act(async () => {
      fireEvent.click(getByRole(container, 'button', { name: 'Save GHCR settings' }))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  const list = getByLabelText(container, 'Approved images (optional)')
  await harness.act(async () => fireEvent.change(list, { target: { value: 'ghcr.io/example-org/example-image' } }))
  await save()
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('tag or digest references')
  await harness.act(async () => {
    fireEvent.change(list, { target: { value: 'ghcr.io/example-org/example-image:latest' } })
    fireEvent.change(getByLabelText(container, 'Classic PAT'), { target: { value: `ghp_${'SYNTHETIC'.repeat(4)}` } })
    fireEvent.change(getByLabelText(container, 'New token expiry (optional, local time)'), {
      target: { value: '2001-01-01T00:00' },
    })
  })
  await save()
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('a future expiry')
  expect(container.textContent).toContain('takes precedence')
  expect(requests).toBe(0)
})

test('the precedence note is only shown for an allow-all default account', async () => {
  const listed = await openPanel({ ...settings, images: ['ghcr.io/example-org/example-image:latest'] })
  expect(listed.textContent).not.toContain('takes precedence')
  await harness.cleanup()
  harness = await acquireDomHarness({ url: 'http://localhost/settings' })
  const additional = await openPanel({
    ...settings,
    assignments: [{ squadId: 'squad', name: 'Example squad', isDefault: false }],
  })
  expect(additional.textContent).not.toContain('takes precedence')
})
