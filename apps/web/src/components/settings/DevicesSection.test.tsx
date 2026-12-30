import { afterEach, describe, expect, it } from 'bun:test'
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { fireEvent, getByRole, waitFor } from '@testing-library/dom'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { acquireDomHarness } from '../../test/domHarness'
import { untilSettled } from '../../test/untilRendered'
import { queryKeys } from '../../queryKeys'
import type { DeviceAuthorizationPreview, DeviceSummary } from '../../api/devices'
import { StreamRingSection } from './StreamRingSection'
import { DevicesSection } from './DevicesSection'
import { deviceApprovalErrorMessage, devicePlatformLabel, inspectedPlatform } from './deviceAuthorizationApprovalLogic'
import { DeviceAuthorizationApproval } from './DeviceAuthorizationApproval'

describe('Paired Devices platform labels', () => {
  it('renders known platforms and safely falls back for unknown values', () => {
    expect(['ios', 'android', 'cli', 'desktop', 'paper', 'pi-roam', 'future'].map(devicePlatformLabel)).toEqual([
      'iOS',
      'Android',
      'Ficus CLI',
      'Ficus Desktop',
      'Ficus Paper',
      'Pi Roam',
      'Device',
    ])
  })

  it('labels desktop devices and phrases approval by platform', () => {
    expect(devicePlatformLabel('desktop')).toBe('Ficus Desktop')
    expect(deviceApprovalErrorMessage(new Error(), 'desktop')).toBe(
      'Approval failed because this request is expired or already used. Start again from Ficus Desktop.'
    )
    expect(deviceApprovalErrorMessage(new Error(), 'cli')).toContain('ficus auth login')
  })

  it('phrases a Ficus Paper approval failure for a device with no command line', () => {
    expect(deviceApprovalErrorMessage(new Error(), 'paper')).toBe(
      'Approval failed because this request is expired or already used. Scan the new code on the device.'
    )
  })

  it('sends a failed Pi Roam approval back to Pi Roam, not the CLI', () => {
    expect(deviceApprovalErrorMessage(new Error(), 'pi-roam')).toBe(
      'Approval failed because this request is expired or already used. Start pairing again from Pi Roam.'
    )
  })
})

describe('DeviceAuthorizationApproval heading by platform', () => {
  const expiresAt = '2030-01-01T12:00:00.000Z'

  it('renders the Ficus Desktop heading for a desktop pairing request', () => {
    const html = renderToStaticMarkup(
      <DeviceAuthorizationApproval preview={{ name: 'MacBook', platform: 'desktop', expiresAt }} onApprove={() => {}} />
    )
    expect(html).toContain('Approve Ficus Desktop sign-in')
  })

  it('renders the Ficus Paper heading for a paper pairing request', () => {
    const html = renderToStaticMarkup(
      <DeviceAuthorizationApproval
        preview={{ name: 'M5Stack PaperMono Lite', platform: 'paper', expiresAt }}
        onApprove={() => {}}
      />
    )
    expect(html).toContain('Approve Ficus Paper pairing')
  })

  it('asks to approve Pi Roam for a Pi Roam pairing request', () => {
    const html = renderToStaticMarkup(
      <DeviceAuthorizationApproval preview={{ name: 'Pi Roam', platform: 'pi-roam', expiresAt }} onApprove={() => {}} />
    )
    expect(html).toContain('Approve Pi Roam pairing')
    expect(html).not.toContain('Ficus CLI')
  })

  it('renders the Ficus CLI heading for a cli pairing request', () => {
    const html = renderToStaticMarkup(
      <DeviceAuthorizationApproval preview={{ name: 'atlas', platform: 'cli', expiresAt }} onApprove={() => {}} />
    )
    expect(html).toContain('Approve Ficus CLI login')
  })

  it('names no client while the request loads or when it expired before it could be inspected', () => {
    for (const state of [{ isLoading: true }, { invalid: true }]) {
      const html = renderToStaticMarkup(<DeviceAuthorizationApproval {...state} onApprove={() => {}} />)
      expect(html).toContain('Approve device pairing')
      expect(html).not.toContain('Ficus CLI')
    }
    const message = deviceApprovalErrorMessage(new Error(), inspectedPlatform(undefined))
    expect(message).toContain('Start pairing again from the device or app you want to connect.')
    expect(message).not.toContain('ficus auth login')
  })

  it('keeps the CLI wording for an inspected request that carries no platform', () => {
    const { platform: _platform, ...preview } = { name: 'atlas', platform: 'cli' as const, expiresAt }
    const html = renderToStaticMarkup(
      <DeviceAuthorizationApproval preview={preview as DeviceAuthorizationPreview} onApprove={() => {}} />
    )
    expect(html).toContain('Approve Ficus CLI login')
    expect(deviceApprovalErrorMessage(new Error(), inspectedPlatform(preview))).toContain('ficus auth login')
  })
})

describe('Paired Devices pairing (shared with Mobile through usePhonePairing)', () => {
  let cleanup: (() => Promise<void>) | undefined
  afterEach(async () => {
    await cleanup?.()
    cleanup = undefined
  })
  const device = (id: string): DeviceSummary => ({
    id,
    name: id,
    platform: 'ios',
    createdAt: '2026-10-01T12:00:00.000Z',
    lastUsedAt: null,
    revokedAt: null,
  })

  it('starts pairing, keeps the QR up for known devices and closes it when a new phone pairs', async () => {
    const dom = await acquireDomHarness({ url: 'https://ficus.example.com/settings?section=devices' })
    let devices = [device('existing')]
    const requests: string[] = []
    const previousFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input))
      requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
      if (url.pathname === '/api/auth/pair/start')
        return Response.json({
          code: 'pair-code-2',
          serverUrl: 'https://ficus.example.com',
          expiresAt: new Date(Date.now() + 90_000).toISOString(),
        })
      if (url.pathname === '/api/stream-ring') return Response.json({ available: true, connected: false })
      if (url.pathname === '/api/auth/devices') return Response.json(devices)
      return Response.json({ error: 'Unexpected request' }, { status: 404 })
    }) as typeof fetch
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    client.setQueryData(queryKeys.devices.list(), devices)
    cleanup = async () => {
      globalThis.fetch = previousFetch
      await dom.cleanup()
      client.clear()
    }
    const { root, container } = dom.createRoot()
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <DevicesSection />
        </QueryClientProvider>
      )
    )
    const ring = getByRole(container, 'region', { name: 'Sandbar Stream Ring' })
    expect(ring.parentElement?.lastElementChild).toBe(ring)
    expect(ring.previousElementSibling?.querySelector('h3')?.textContent).toBe('Paired devices')
    await dom.act(async () => fireEvent.click(getByRole(container, 'button', { name: 'Generate pairing QR' })))
    await waitFor(() => expect(container.querySelector('img[alt="Pairing QR code"]')).not.toBeNull())
    expect(requests).toContain('POST /api/auth/pair/start')

    // The device already paired before the code was minted never reads as new.
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.devices.list() })
      await new Promise<void>((resolve) => notifyManager.schedule(resolve))
    })
    expect(container.querySelector('img[alt="Pairing QR code"]')).not.toBeNull()

    devices = [...devices, device('new-phone')]
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.devices.list() })
      await new Promise<void>((resolve) => notifyManager.schedule(resolve))
    })
    expect(container.querySelector('img[alt="Pairing QR code"]')).toBeNull()
  })
})

describe('approving a device pairing keeps the user signed in', () => {
  let cleanup: (() => Promise<void>) | undefined
  afterEach(async () => {
    await cleanup?.()
    cleanup = undefined
  })

  // The reported bug: after Approve, invalidating every devices query refetched the
  // approval preview, POST /auth/device/inspect answered 401 for the now-spent code,
  // and the global 401 interceptor signed a valid session out to the passkey screen.
  for (const platform of ['cli', 'desktop', 'paper', 'pi-roam'] as const) {
    it(`stays signed in and lists the new ${platform} device after approval`, async () => {
      const dom = await acquireDomHarness({
        url: 'https://ficus.example.com/settings?section=devices#device_request=ABCD-EFGH',
      })
      const { AuthProvider, useAuth } = await import('../../providers/AuthProvider')
      const { MemoryRouter } = await import('react-router')
      let approved = false
      const requests: string[] = []
      const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        switch (url.pathname) {
          case '/api/auth/status':
            return Response.json({ authEnabled: true, mode: 'passkey', hasUsers: true, hasAdminUser: true })
          case '/api/auth/validate':
            return Response.json({ valid: true, identityType: 'user' })
          case '/api/auth/device/inspect':
            return approved
              ? Response.json({ error: 'Invalid or expired authorization' }, { status: 401 })
              : Response.json({ name: 'atlas', platform, expiresAt: '2030-01-01T12:00:00.000Z' })
          case '/api/auth/device/approve':
            approved = true
            return Response.json({ ok: true })
          case '/api/stream-ring':
            return Response.json({ available: false, connected: false, signed: false, url: null, paperId: null })
          case '/api/auth/devices':
            return Response.json(
              approved ? [{ ...deviceRow, id: 'new', name: 'atlas', platform }] : ([] as DeviceSummary[])
            )
          default:
            return Response.json({ error: 'Unexpected request' }, { status: 404 })
        }
      }) as typeof fetch
      // The interceptor wraps window.fetch; the API client calls the global fetch.
      const previousFetch = globalThis.fetch
      window.fetch = stub
      globalThis.fetch = ((...args: Parameters<typeof fetch>) => window.fetch(...args)) as typeof fetch
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      let auth: ReturnType<typeof useAuth> | undefined
      function Gate() {
        auth = useAuth()
        return auth.isAuthenticated ? <DevicesSection /> : <p>Sign in with passkey</p>
      }
      cleanup = async () => {
        globalThis.fetch = previousFetch
        await client.cancelQueries()
        await dom.cleanup()
        client.clear()
      }
      const { root, container } = dom.createRoot()
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <MemoryRouter>
              <AuthProvider>
                <Gate />
              </AuthProvider>
            </MemoryRouter>
          </QueryClientProvider>
        )
      )
      // Each wait settles the mocked requests inside act, so no update lands outside it.
      await untilSettled(dom, () => {
        getByRole(container, 'button', { name: 'Approve' })
        expect(requests).toContain('GET /api/stream-ring')
      })
      const streamRingReads = () => requests.filter((r) => r === 'GET /api/stream-ring').length
      const streamRingBefore = streamRingReads()
      await dom.act(async () => fireEvent.click(getByRole(container, 'button', { name: 'Approve' })))

      await untilSettled(dom, () => {
        getByRole(container, 'button', { name: 'Approved' })
        expect(container.textContent).toContain(`atlas(${devicePlatformLabel(platform)})`)
      })
      expect(auth?.isAuthenticated).toBe(true)
      expect(container.textContent).not.toContain('Sign in with passkey')
      // The spent code is never inspected again, and the fragment is gone.
      expect(requests.filter((r) => r === 'POST /api/auth/device/inspect')).toHaveLength(1)
      expect(window.location.hash).toBe('')
      // Stream Ring's Paper display list is still refreshed with the devices.
      await untilSettled(dom, () => expect(streamRingReads()).toBeGreaterThan(streamRingBefore))
    })
  }
})

const deviceRow: DeviceSummary = {
  id: 'row',
  name: 'row',
  platform: 'cli',
  createdAt: '2026-10-01T12:00:00.000Z',
  lastUsedAt: null,
  revokedAt: null,
}

describe('Stream Ring', () => {
  it('shows the native voice handoff and offers only active Paper displays', () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    client.setQueryData(queryKeys.devices.streamRing(), {
      available: true,
      connected: true,
      signed: true,
      url: 'https://example.org/api/webhooks/stream/id',
      paperId: 'paper1',
      problem: null,
      received: null,
      delivered: null,
    })
    const devices = ['paper', 'ios', 'paper'].map((platform, index) => ({
      id: 'paper' + index,
      name: 'Display ' + index,
      platform,
      createdAt: '2026-01-01',
      lastUsedAt: null,
      revokedAt: index === 2 ? '2026-01-02' : null,
    }))
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <StreamRingSection devices={devices} />
      </QueryClientProvider>
    )
    expect(html).toContain('What did Ficus say?')
    expect(html).toContain('four recent exchanges')
    expect(html).toContain('15 minutes')
    expect(html).toContain('Display 0')
    expect(html).not.toContain('Display 1')
    expect(html).not.toContain('Display 2')
    expect(html).toContain('type="password"')
    expect(html).toContain('Ring only')
    client.clear()
  })
})
