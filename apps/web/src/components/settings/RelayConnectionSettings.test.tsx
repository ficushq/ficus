import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { act } from 'react'
import { fireEvent, getByRole, queryByRole, waitFor } from '@testing-library/dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { acquireDomHarness } from '../../test/domHarness'
import { PermissionsProvider, type PermissionsResult } from '../../hooks/usePermissions'
import { serverConnectionQueryKeys } from '../../queryKeys'
import type { ServerConnection } from '../../api/serverConnection'
import { webkitTap } from '../../test/webkitTap'
import { MemoryRouter } from 'react-router'
import { RelayConnectionSettings } from './RelayConnectionSettings'

let cleanup: (() => Promise<void>) | undefined
afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
})

const selfHosted: ServerConnection = {
  managed: false,
  connected: false,
  configured: false,
  origin: 'https://ficus.example.com',
  baseUrl: 'https://ficus.sh',
  manageUrl: 'https://ficus.sh/account/pro',
}
const connectedStatus = (overrides: Partial<NonNullable<ServerConnection['status']>> = {}): ServerConnection => ({
  ...selfHosted,
  connected: true,
  configured: true,
  status: {
    instanceId: 'server-1',
    name: 'Studio',
    origin: selfHosted.origin!,
    instancePro: false,
    allowance: null,
    used: 0,
    registered: 0,
    ...overrides,
  },
})

async function render(data: ServerConnection, write = true, human = true) {
  const dom = await acquireDomHarness({ url: 'https://ficus.example.com' })
  const requests: string[] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
    if (url.pathname === '/api/push/server-connection' && init?.method === 'DELETE')
      return Response.json({ disconnected: true })
    return Response.json(data)
  }) as typeof fetch
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  queryClient.setQueryData(serverConnectionQueryKeys.status(), data)
  cleanup = async () => {
    globalThis.fetch = previousFetch
    await dom.cleanup()
    queryClient.clear()
  }
  const { root, container } = dom.createRoot()
  const permissions: PermissionsResult = {
    permissions: ['settings:read', ...(write ? ['settings:write'] : [])],
    identity: human ? { type: 'user', userId: 'test-user' } : undefined,
    can: (permission) => permission === 'settings:read' || (permission === 'settings:write' && write),
    isLoading: false,
    isError: false,
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <PermissionsProvider usePermissions={() => permissions}>
          <MemoryRouter>
            <RelayConnectionSettings />
          </MemoryRouter>
        </PermissionsProvider>
      </QueryClientProvider>
    )
  )
  return { container, dom, requests }
}

test('Cloud access is one tidy row without credentials or subscription controls', async () => {
  const { container } = await render({ ...selfHosted, managed: true, connected: true, configured: true })
  expect(container.textContent).toContain('Ficus Cloud manages this automatically. Nothing to set up.')
  expect(queryByRole(container, 'button', { name: /Connect|Disconnect/i })).toBeNull()
  expect(queryByRole(container, 'textbox')).toBeNull()
  expect(queryByRole(container, 'link', { name: /Manage Pro and devices/ })).toBeNull()
})

test('not connected: the status row offers Connect Ficus account as the primary action', async () => {
  const { container } = await render(selfHosted)
  expect(container.textContent).toContain('Not connected')
  expect(getByRole(container, 'button', { name: 'Connect Ficus account' }).className).toContain('ficus-button-primary')
  expect(getByRole(container, 'link', { name: 'Mobile setup guide' }).getAttribute('href')).toBe(
    'https://ficus.example.com/docs/connect/mobile/'
  )
  expect(container.textContent).not.toContain('Connection & Pro coverage')
})

test('the explanation says Connect Ficus account, not push relay, and covers personal Pro', async () => {
  const { container } = await render(selfHosted)
  const text = container.textContent ?? ''
  expect(text).toContain('Connecting this server to a Ficus account lets it use the shared relays Ficus runs')
  expect(text).toContain('It doesn’t start a subscription.')
  expect(text).toContain('You don’t need Instance Pro to connect.')
  expect(text).toContain('People with their own Ficus Pro get push notifications and Live Activities')
  expect(text).not.toMatch(/push relay/i)
})

test('the server name is prefilled from the server address, never a placeholder', async () => {
  const { container } = await render(selfHosted)
  const field = getByRole(container, 'textbox', { name: 'Server name' }) as HTMLInputElement
  expect(field.value).toBe('ficus.example.com')
  expect(container.innerHTML).not.toContain('My Ficus server')
})

test('the Instance Pro empty state shows before connecting', async () => {
  const { container } = await render(selfHosted)
  expect(getByRole(container, 'heading', { name: 'Instance Pro' })).toBeTruthy()
  expect(container.textContent).toContain('Connect a Ficus account to see this server’s Instance Pro allowance.')
})

test('connected: the status row shows Connected as the server name, with no primary button', async () => {
  const { container } = await render(connectedStatus())
  expect(container.textContent).toContain('Connected')
  expect(container.textContent).toContain('as Studio')
  expect(container.querySelector('.ficus-button-primary')).toBeNull()
  expect(queryByRole(container, 'button', { name: /Reconnect Ficus account/ })).toBeNull()
  expect(container.textContent).not.toContain('Reconnecting replaces')
  expect(container.textContent).not.toContain('Disconnecting stops')
})

test('connected: the server name is read-only', async () => {
  const { container } = await render(connectedStatus())
  expect(queryByRole(container, 'textbox')).toBeNull()
  expect(container.textContent).toContain('NameStudio')
})

test('connected: the menu actions open confirmations', async () => {
  const { container, dom, requests } = await render(connectedStatus())
  const openMenu = () =>
    dom.act(async () => fireEvent.click(getByRole(container, 'button', { name: 'Ficus account actions' })))

  await openMenu()
  await dom.act(async () => fireEvent.click(getByRole(document.body, 'menuitem', { name: 'Reconnect…' })))
  const reconnect = getByRole(document.body, 'dialog', { name: 'Reconnect Ficus account' })
  expect(reconnect.textContent).toContain('replaces this server’s saved credential')
  expect((getByRole(reconnect, 'textbox', { name: 'Server name' }) as HTMLInputElement).value).toBe('Studio')
  await dom.act(async () => fireEvent.click(getByRole(reconnect, 'button', { name: 'Cancel' })))

  await openMenu()
  await dom.act(async () => fireEvent.click(getByRole(document.body, 'menuitem', { name: 'Disconnect…' })))
  const disconnect = getByRole(document.body, 'dialog', { name: 'Disconnect Ficus account?' })
  expect(disconnect.textContent).toContain('subscription isn’t cancelled')
  expect(requests).not.toContain('DELETE /api/push/server-connection')
  await dom.act(async () => fireEvent.click(getByRole(disconnect, 'button', { name: 'Disconnect' })))
  await waitFor(() => expect(requests).toContain('DELETE /api/push/server-connection'))
})

// The iPhone bug: the menu sits in `<section data-setting-target tabIndex={-1}>`. WebKit never focuses a tapped
// button; it focuses that section instead, and a menu that closed on that blur made its items inert before the
// tap's click arrived, so Reconnect…/Disconnect… did nothing.
for (const touch of [false, true]) {
  test(`connected: tapping a menu action in Safari/iOS (${touch ? 'touch' : 'mouse'} order) opens its confirmation`, async () => {
    const { container, dom } = await render(connectedStatus())
    const trigger = getByRole(container, 'button', { name: 'Ficus account actions' })
    expect(trigger.closest('section')?.getAttribute('tabindex')).toBe('-1')

    await dom.act(async () => fireEvent.click(trigger))
    expect(document.activeElement?.textContent).toBe('Reconnect…')
    expect(await webkitTap(getByRole(document.body, 'menuitem', { name: 'Reconnect…' }), { touch })).toBe(true)
    const reconnect = getByRole(document.body, 'dialog', { name: 'Reconnect Ficus account' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    await dom.act(async () => fireEvent.click(getByRole(reconnect, 'button', { name: 'Cancel' })))

    await dom.act(async () => fireEvent.click(trigger))
    expect(await webkitTap(getByRole(document.body, 'menuitem', { name: 'Disconnect…' }), { touch })).toBe(true)
    expect(getByRole(document.body, 'dialog', { name: 'Disconnect Ficus account?' })).toBeTruthy()
  })
}

test('connected: the actions menu closes on an outside tap, Escape, and Tab out — never on a section focus', async () => {
  const { container, dom } = await render(connectedStatus())
  const trigger = getByRole(container, 'button', { name: 'Ficus account actions' })
  const outside = document.body.appendChild(document.createElement('button'))
  const open = async () => {
    await dom.act(async () => fireEvent.click(trigger))
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
  }

  await open()
  await webkitTap(outside)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')

  await open()
  await dom.act(async () => trigger.closest<HTMLElement>('section')!.focus())
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  await dom.act(async () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' }))
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(trigger)

  await open()
  await dom.act(async () => outside.focus())
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  outside.remove()
})

test('connected: the Instance Pro rows show the allowance and slot use', async () => {
  const none = await render(connectedStatus())
  expect(none.container.textContent).toContain('AllowanceNone')
  expect(none.container.textContent).toContain('Devices using instance slots0')
  expect(none.container.textContent).toContain('without using a slot')

  await cleanup?.()
  const allowance = await render(connectedStatus({ instancePro: true, allowance: 5, used: 2, registered: 4 }))
  expect(allowance.container.textContent).toContain('2 of 5 slots used')
  expect(allowance.container.textContent).toContain('Devices using instance slots2')
  const manage = getByRole(allowance.container, 'link', { name: 'Manage Pro and devices on ficus.sh' })
  expect(manage.getAttribute('href')).toBe('https://ficus.sh/account/pro')
  expect(manage.getAttribute('target')).toBe('_blank')
  expect(manage.getAttribute('rel')).toContain('noopener')
})

test('read-only settings show coverage without mutation controls', async () => {
  const { container } = await render(connectedStatus({ instancePro: true, allowance: 5, used: 2 }), false)
  expect(container.textContent).toContain('2 of 5 slots used')
  expect(queryByRole(container, 'button')).toBeNull()
})

test('an identity without a human account cannot see relay management', async () => {
  const { container } = await render(selfHosted, true, false)
  expect(container.textContent).toBe('')
})

test('a saved credential can be repaired or disconnected when Cloud verification is unavailable', async () => {
  const { container } = await render({ ...selfHosted, configured: true, error: 'Could not reach Ficus Cloud.' })
  expect(container.textContent).toContain('Connection needs attention')
  expect(getByRole(container, 'button', { name: 'Reconnect Ficus account' })).toBeTruthy()
  expect(getByRole(container, 'button', { name: 'Disconnect…' })).toBeTruthy()
  expect(container.textContent).toContain('Could not reach Ficus Cloud.')
})

// ConnectedSince adds the year when the connection isn't from its own `new Date()`
// year at render, so the fixture, that render and the expectations share one
// pinned clock instead of the real one, which can cross New Year mid-run.
const NOW = new Date(2026, 9, 20, 12)
const connectedOct6 = new Date(2026, 9, 6, 12).toISOString()
const withRecord = (connection: ServerConnection['connection']): ServerConnection => ({
  ...connectedStatus({ name: 'mini4pro' }),
  connection,
})

describe('connection record', () => {
  beforeEach(() => setSystemTime(NOW))
  afterEach(() => setSystemTime())

  test('connected: the status row shows since when and who connected the Ficus account', async () => {
    const { container } = await render(
      withRecord({ connectedAt: connectedOct6, connectedBy: 'Noah', accountEmail: 'owner@example.com' })
    )
    const text = container.textContent ?? ''
    const since = new Date(connectedOct6).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    expect(text).toContain(`as mini4pro· since ${since}`)
    const time = container.querySelector('time')!
    expect(time.getAttribute('dateTime')).toBe(connectedOct6)
    expect(time.getAttribute('title')).toContain('2026')
    expect(text).toContain('Ficus account owner@example.com · connected by Noah')
    expect(text).toContain('Push notifications and Live Activities are on for phones with Pro.')
  })

  test('connected: the record shows only the parts it has', async () => {
    const byOnly = await render(withRecord({ connectedAt: connectedOct6, connectedBy: 'Noah' }))
    expect(byOnly.container.textContent).toContain('Connected by Noah')
    expect(byOnly.container.textContent).not.toContain('Ficus account owner')

    await cleanup?.()
    const emailOnly = await render(withRecord({ connectedAt: connectedOct6, accountEmail: 'owner@example.com' }))
    expect(emailOnly.container.textContent).toContain('Ficus account owner@example.com')
    expect(emailOnly.container.textContent).not.toMatch(/connected by/i)
  })

  test('connected before records existed: no since, account or connected-by noise', async () => {
    for (const connection of [null, undefined]) {
      const { container } = await render(withRecord(connection))
      const text = container.textContent ?? ''
      // The status row goes straight from the name to the usual description.
      expect(text).toContain('as mini4proPush notifications and Live Activities are on')
      expect(text).not.toMatch(/since|connected by|unknown/i)
      expect(container.querySelector('time')).toBeNull()
      await cleanup?.()
      cleanup = undefined
    }
  })
})

test('Mobile & Pro shows the public address read-only and links to Server address', async () => {
  const { container } = await render(selfHosted)
  const row = container.querySelector('[data-public-address-summary]')
  expect(row?.textContent).toContain('Public address')
  expect(row?.textContent).toContain('https://ficus.example.com')
  expect(getByRole(container, 'link', { name: 'Change in Server address →' }).getAttribute('href')).toBe(
    '/settings?section=server-address&setting=server-address'
  )
  expect(queryByRole(container, 'button', { name: /public address/i })).toBeNull()
  expect(queryByRole(container, 'textbox', { name: 'New public address' })).toBeNull()
})

test('the HTTPS setup error points to Server address', async () => {
  const { container } = await render({
    ...selfHosted,
    origin: 'http://localhost:61896',
    setupError: 'Set this server’s public address to an HTTPS URL before connecting.',
  })
  const status = [...container.querySelectorAll('[role="status"]')].find((el) => el.textContent?.includes('HTTPS URL'))
  expect(status?.querySelector('a')?.getAttribute('href')).toBe(
    '/settings?section=server-address&setting=server-address'
  )
})
