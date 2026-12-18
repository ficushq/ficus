import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { acquireDomHarness } from './test/domHarness'
import type { AuthStatus, AuthValidation } from './api/auth'
import { farmNavigation } from './components/navModel'

/**
 * Top-level gate: which of {nothing, login/setup, app shell} App renders for a given
 * auth state. The regression under test is the refresh path — a valid bootstrap
 * password cookie on an instance with zero users used to render the (adminless,
 * unusable) app shell instead of the first-admin funnel.
 */

let status: AuthStatus
let validSession: boolean
let validation: AuthValidation = { valid: true }
/** When set, answers /auth/status instead of `status` (an outage, a proxy error page, a bad body). */
let statusOverride: (() => Response | Promise<Response>) | null = null

const baseStatus: AuthStatus = {
  authEnabled: true,
  mode: 'password',
  hasUsers: false,
  hasAdminUser: false,
  emailConfigured: false,
  canSelfRegister: true,
}

describe('App auth gate', () => {
  let dom: Awaited<ReturnType<typeof acquireDomHarness>>
  let container: HTMLDivElement
  let root: import('react-dom/client').Root
  let render: (path?: string) => Promise<void>
  let queryClient: import('@tanstack/react-query').QueryClient | null = null

  beforeEach(async () => {
    dom = await acquireDomHarness({
      url: 'http://localhost/',
      configureWindow: (window) => {
        Object.assign(window, { SyntaxError, TypeError })
        Object.defineProperty(window.navigator, 'serviceWorker', {
          configurable: true,
          value: { controller: null, addEventListener() {}, ready: new Promise(() => {}) },
        })
      },
      beforeUnmount: () => queryClient?.cancelQueries(),
      // Clearing the cache while the tree is mounted would refetch its queries.
      afterUnmount: () => queryClient?.clear(),
    })
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/auth/status')) {
        if (statusOverride) return statusOverride()
        return Response.json(status)
      }
      if (url.includes('/auth/validate')) {
        return validSession ? Response.json(validation) : Response.json({ error: 'nope' }, { status: 401 })
      }
      // The inbox popup reads the paged inbox API, which answers with a page rather than a list.
      if (url.includes('/inbox/') && url.includes('limit=')) {
        return Response.json({ items: [], hasMore: false, nextCursor: null, totalCount: 0 })
      }
      // Everything else the app shell fetches on mount: empty collections.
      return Response.json([])
    }) as typeof fetch

    const [
      { default: App },
      { AuthProvider },
      { WebSocketContext },
      { QueryClient, QueryClientProvider },
      router,
      { ThemeProvider },
    ] = await Promise.all([
      import('./App'),
      import('./providers/AuthProvider'),
      import('./hooks/useWebSocket'),
      import('@tanstack/react-query'),
      import('react-router'),
      import('./providers/ThemeProvider'),
    ])
    const { MemoryRouter } = router
    ;({ container, root } = dom.createRoot())
    render = async (path = '/') => {
      queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      await dom.act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={[path]}>
              <ThemeProvider>
                <AuthProvider>
                  <WebSocketContext.Provider value={{ subscribe: () => () => {}, isConnected: true }}>
                    <App />
                  </WebSocketContext.Provider>
                </AuthProvider>
              </ThemeProvider>
            </MemoryRouter>
          </QueryClientProvider>
        )
      })
    }
  })

  afterEach(async () => {
    await dom.cleanup()
    queryClient = null
    validation = { valid: true }
    statusOverride = null
  })

  describe('when the sign-in mode cannot be determined', () => {
    const passkeyStatus = (): AuthStatus => ({ ...baseStatus, mode: 'passkey', hasUsers: true, hasAdminUser: true })
    const offline = () => {
      throw new TypeError('Failed to fetch')
    }

    /** No sign-in method, setup funnel or app content is on screen; only the connection error. */
    function expectOnlyConnectionError() {
      expect(container.querySelector('[data-testid="auth-unavailable"]')).not.toBeNull()
      expect(container.querySelector('input[type="password"]')).toBeNull()
      expect(container.textContent).not.toContain('Sign in with passkey')
      expect(container.textContent).not.toContain('Set up Ficus')
      expect(container.textContent).not.toContain('Login')
      expect(container.querySelector('[data-testid="app-shell"]')).toBeNull()
      expect(container.querySelector('button')?.textContent).toBe('Retry')
    }

    async function clickRetry() {
      const retry = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Retry')
      if (!retry) throw new Error('no Retry button')
      await dom.act(async () => {
        retry.click()
      })
    }

    test('offline shows a connection error, not a password form', async () => {
      status = passkeyStatus()
      validSession = false
      statusOverride = offline
      await render('/')

      expectOnlyConnectionError()
      expect(container.textContent).toContain("Couldn't connect to the Ficus server")
    })

    test('an HTML 502 from a proxy shows the HTTP status', async () => {
      status = passkeyStatus()
      validSession = false
      statusOverride = () =>
        new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', {
          status: 502,
          headers: { 'Content-Type': 'text/html' },
        })
      await render('/')

      expectOnlyConnectionError()
      expect(container.textContent).toContain('HTTP 502')
      expect(container.textContent).not.toContain('Bad Gateway')
    })

    test('a JSON 5xx shows the HTTP status and the server reason', async () => {
      status = passkeyStatus()
      validSession = false
      statusOverride = () => Response.json({ error: 'Database unavailable' }, { status: 503 })
      await render('/')

      expectOnlyConnectionError()
      expect(container.textContent).toContain('HTTP 503')
      expect(container.textContent).toContain('Database unavailable')
    })

    test('a JSON error object with a 200 is not treated as auth disabled', async () => {
      status = passkeyStatus()
      validSession = false
      statusOverride = () => Response.json({ error: 'Something went wrong' })
      await render('/')

      expectOnlyConnectionError()
      expect(container.textContent).toContain('unexpected response')
    })

    test('a malformed status shows the error instead of guessing a mode', async () => {
      status = passkeyStatus()
      validSession = false
      statusOverride = () => Response.json({ authEnabled: true, hasUsers: true })
      await render('/')

      expectOnlyConnectionError()
    })

    test('a still-valid session cookie does not open the app while the mode is unknown', async () => {
      status = passkeyStatus()
      validSession = true
      statusOverride = offline
      await render('/settings')

      expectOnlyConnectionError()
    })

    test('the error covers deep links too, and Retry resumes them at the same address', async () => {
      status = { ...passkeyStatus(), canSelfRegister: false }
      validSession = false
      statusOverride = offline
      await render('/register?token=some-invite-token')

      expectOnlyConnectionError()

      statusOverride = null
      await clickRetry()

      expect(container.querySelector('[data-testid="auth-unavailable"]')).toBeNull()
      // The invite ceremony, not the login page: the address and its token survived.
      expect(container.textContent).toContain('passkey')
      expect(container.textContent).not.toContain('Sign in with passkey')
    })

    test('Retry after the server recovers restores passkey sign-in without a reload', async () => {
      status = passkeyStatus()
      validSession = false
      statusOverride = () => new Response('Bad Gateway', { status: 502 })
      await render('/')
      expectOnlyConnectionError()

      statusOverride = null
      await clickRetry()

      expect(container.querySelector('[data-testid="auth-unavailable"]')).toBeNull()
      expect(container.textContent).toContain('Sign in with passkey')
      expect(container.querySelector('input[type="password"]')).toBeNull()
    })

    test('Retry also rechecks the session, so a valid cookie opens the app', async () => {
      status = passkeyStatus()
      validSession = true
      statusOverride = offline
      await render('/')
      expectOnlyConnectionError()

      statusOverride = null
      await clickRetry()

      expect(container.querySelector('[data-testid="app-shell"]')).not.toBeNull()
    })

    test('a Retry that fails again keeps the error with the new reason', async () => {
      status = passkeyStatus()
      validSession = false
      statusOverride = offline
      await render('/')

      statusOverride = () => Response.json({ error: 'Starting up' }, { status: 503 })
      await clickRetry()

      expectOnlyConnectionError()
      expect(container.textContent).toContain('Starting up')
    })

    test('Retry into a fresh instance shows first-admin setup', async () => {
      status = { ...baseStatus }
      validSession = false
      statusOverride = offline
      await render('/')
      expectOnlyConnectionError()

      statusOverride = null
      await clickRetry()

      expect(container.textContent).toContain('Set up Ficus')
      expect(container.textContent).toContain('Enter the instance password')
    })
  })

  test('the bootstrap session with an unfinished admin renders the finish screen, not the shell', async () => {
    // The first-admin passkey step failed after its account was created: users exist,
    // no admin has a passkey, and the instance password cookie is still valid.
    status = { ...baseStatus, hasUsers: true }
    validSession = true
    validation = {
      valid: true,
      identityType: 'legacy',
      firstAdmin: { adminExists: false, accounts: [{ id: 'u1', email: 'owner@example.com', displayName: null }] },
    }
    await render('/settings')

    expect(container.textContent).toContain('Finish creating your admin account')
    expect(container.textContent).toContain('owner@example.com')
    expect(container.querySelector('[data-testid="app-shell"]')).toBeNull()
  })

  test("the bootstrap session with nobody waiting keeps today's shell", async () => {
    status = { ...baseStatus, hasUsers: true }
    validSession = true
    validation = { valid: true, identityType: 'legacy', firstAdmin: { adminExists: false, accounts: [] } }
    await render()

    expect(container.querySelector('[data-testid="app-shell"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Finish creating your admin account')
  })

  test('authenticated bootstrap session with zero users renders first-admin setup', async () => {
    // Refresh mid-setup: the instance password cookie validates, but no admin exists.
    status = { ...baseStatus }
    validSession = true
    await render()

    expect(container.textContent).toContain('Set up Ficus')
    expect(container.textContent).toContain('Create the first admin account')
    // The bootstrap password was already accepted — don't ask for it again.
    expect(container.textContent).not.toContain('Enter the instance password')
    expect(container.querySelector('[data-testid="app-shell"]')).toBeNull()
  })

  test('authenticated with users present renders the app shell', async () => {
    status = { ...baseStatus, mode: 'passkey', hasUsers: true, hasAdminUser: true }
    validSession = true
    await render()

    expect(container.querySelector('[data-testid="app-shell"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Set up Ficus')
  })

  test('unauthenticated with zero users keeps the bootstrap password step', async () => {
    status = { ...baseStatus }
    validSession = false
    await render()

    expect(container.textContent).toContain('Set up Ficus')
    expect(container.textContent).toContain('Enter the instance password')
    expect(container.querySelector('[data-testid="app-shell"]')).toBeNull()
  })

  test('auth disabled renders the app shell', async () => {
    status = { ...baseStatus, authEnabled: false }
    validSession = false
    await render()

    expect(container.querySelector('[data-testid="app-shell"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Set up Ficus')
  })

  // The invite / recovery deep link is opened by someone with NO session — the gate
  // would otherwise swallow /register and show the login page, which is exactly how
  // invites became a dead end on invite-only instances.
  test('an unauthenticated /register?token=… lands on the passkey ceremony, not login', async () => {
    status = { ...baseStatus, mode: 'passkey', hasUsers: true, hasAdminUser: true, canSelfRegister: false }
    validSession = false
    await render('/register?token=some-invite-token')

    expect(container.textContent).toContain('passkey')
    expect(container.textContent).not.toContain('Sign in with passkey')
    expect(container.querySelector('[data-testid="app-shell"]')).toBeNull()
  })

  describe('the farm sign-in link', () => {
    const originalGo = farmNavigation.go
    let went: string[] = []
    beforeEach(() => {
      went = []
      farmNavigation.go = (url) => void went.push(url)
    })
    afterEach(() => {
      farmNavigation.go = originalGo
    })

    test('signed out, it shows the login page and stays put', async () => {
      status = { ...baseStatus, mode: 'passkey', hasUsers: true, hasAdminUser: true }
      validSession = false
      await render('/farm-sign-in')

      expect(container.textContent).toContain('Sign in with passkey')
      expect(went).toEqual([])
    })

    test('signed in, it goes back to the farm', async () => {
      status = { ...baseStatus, mode: 'passkey', hasUsers: true, hasAdminUser: true }
      validSession = true
      await render('/farm-sign-in')

      expect(went).toEqual(['/farm/'])
      expect(container.querySelector('[data-testid="app-shell"]')).toBeNull()
    })
  })

  describe('the integration OAuth callback', () => {
    for (const path of [
      '/settings/integrations/oauth/callback',
      '/settings/integrations/oauth/callback/github',
      '/settings/integrations/oauth/callback/linear/',
    ]) {
      test(`signed in, ${path} is a standalone screen without the app shell`, async () => {
        status = { ...baseStatus, mode: 'passkey', hasUsers: true, hasAdminUser: true }
        validSession = true
        await render(path)

        expect(container.querySelector('[data-testid="app-shell"]')).toBeNull()
        expect(container.querySelector('main h1')?.textContent).toBe("Couldn't finish the connection")
        expect(container.textContent).toContain('Go to Ficus home')
      })
    }

    test('signed out, the callback still asks the visitor to sign in first', async () => {
      status = { ...baseStatus, mode: 'passkey', hasUsers: true, hasAdminUser: true }
      validSession = false
      await render('/settings/integrations/oauth/callback')

      expect(container.textContent).toContain('Sign in with passkey')
      expect(container.textContent).not.toContain('Go to Ficus home')
    })
  })

  test('an already-signed-in visitor opening an invite still gets the ceremony', async () => {
    // The link may be for a DIFFERENT account than the current session.
    status = { ...baseStatus, mode: 'passkey', hasUsers: true, hasAdminUser: true }
    validSession = true
    await render('/register?token=some-invite-token')

    expect(container.querySelector('[data-testid="app-shell"]')).toBeNull()
    expect(container.textContent).toContain('passkey')
  })
})
