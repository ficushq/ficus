/** Exercises the generated production worker, not Vite's dev server, at both deployment bases. */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'

const webRoot = resolve(import.meta.dir, '..')
const timeout = 20_000
// A complete auth-off status: the app only trusts /auth/status bodies with every field it branches on.
const authDisabledStatus = {
  authEnabled: false,
  mode: 'password',
  hasUsers: false,
  hasAdminUser: false,
  emailConfigured: false,
  canSelfRegister: false,
}

async function navigate(page: Page, url: string) {
  return page.goto(url, { waitUntil: 'domcontentloaded', timeout })
}

async function checkBase(browser: Browser, dist: string, base: string) {
  const indexHtml = await Bun.file(join(dist, 'index.html')).text()

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname, origin } = new URL(request.url)
      if (!pathname.startsWith(base)) return new Response('Outside app', { status: 404 })
      const path = pathname.slice(base.length)
      const headers = { 'Cache-Control': 'no-store' }
      if (path === 'api/auth/status') return Response.json(authDisabledStatus, { headers })
      if (path === 'api' || path.startsWith('api/'))
        return Response.json({ error: 'Fixture API' }, { status: 404, headers })
      if (path === 'online-probe') return new Response('Network response', { status: 418, headers })
      if (path === '' || path === 'index.html') {
        // Mirror Core's runtime base rewrite for this root build, including the precache fetch.
        const html = indexHtml
          .replace(/\b(src|href|content)="\/(?!\/)/g, (_match, attribute) => `${attribute}="${base}`)
          .replaceAll('__FICUS_BASE_PATH__', base)
          .replaceAll('__FICUS_ORIGIN__', origin + base.slice(0, -1))
        return new Response(html, { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } })
      }
      const file = Bun.file(join(dist, path))
      return (await file.exists())
        ? new Response(file, { headers })
        : new Response('Not found', { status: 404, headers })
    },
  })
  const origin = server.url.origin
  const at = (path: string) => `${origin}${base}${path}`
  try {
    const context = await browser.newContext()
    try {
      const prime = await context.newPage()
      await navigate(prime, at(''))
      await prime.waitForFunction(
        (workerUrl) => navigator.serviceWorker.controller?.scriptURL === workerUrl,
        at('sw.js'),
        {
          timeout,
        }
      )
      // Prime auth after activation: the initial render may have requested it before the worker took control.
      assert(await prime.evaluate(async (url) => (await fetch(url)).ok, at('api/auth/status')))
      const online = await navigate(prime, at('online-probe'))
      assert.equal(online?.status(), 418, `${base} must keep the online network response`)
      assert.equal(await online.text(), 'Network response')
      await prime.close()
      await server.stop(true)

      const home = await context.newPage()
      const homeResponse = await navigate(home, at(''))
      assert(homeResponse?.ok() && homeResponse.fromServiceWorker(), `${base} must still boot from the precache`)
      await home.getByTestId('app-shell').waitFor({ timeout })
      await home.close()

      const deepLink = await context.newPage()
      const voiceUrl = at('voice?offline=1')
      const voice = await navigate(deepLink, voiceUrl)
      assert.equal(voice?.status(), 200, `${base} cold Voice navigation must receive the offline app shell`)
      assert(voice.fromServiceWorker())
      assert.equal(deepLink.url(), voiceUrl, 'the shell must not replace the requested route or query')
      await deepLink.getByRole('radiogroup', { name: 'Voice input mode' }).waitFor({ timeout })
      const squadPath = 'squads/00000000-0000-4000-8000-000000000001'
      const squadUrl = at(squadPath)
      const [squadData, squad] = await Promise.all([
        deepLink.waitForResponse((response) => new URL(response.url()).pathname === `${base}api/${squadPath}`, {
          timeout,
        }),
        navigate(deepLink, squadUrl),
      ])
      assert(squad?.ok() && squad.fromServiceWorker(), `${base} a nested route must also load the shell`)
      assert.equal(deepLink.url(), squadUrl)
      await deepLink.getByTestId('app-shell').waitFor({ timeout })
      assert.equal(squadData.status(), 503, 'uncached squad data must remain unavailable')
      console.log(
        `${base} offline entry, cold Voice and a nested squad route rendered; uncached squad data stayed unavailable.`
      )

      const api = await navigate(deepLink, at('api/offline-probe'))
      assert.equal(api?.status(), 503, `${base} a cold cacheable API should return the API offline response`)
      assert(api.fromServiceWorker())
      assert.match(api.headers()['content-type'], /^application\/json\b/)
      assert.deepEqual(await api.json(), { error: 'Offline and no cached data available' })

      const bypassed = [
        'api',
        'api/farm-chat/rooms',
        'api/probe/stream',
        'api/app/example/preview',
        'docs/start/',
        'farm/beds',
        'health',
        'health/db',
        'health/address-check/probe-token',
        'ready',
      ]
      const urls = bypassed.map(at)
      if (base !== '/') urls.push(`${origin}/voice`, `${origin}${base.slice(0, -1)}-other/voice`)
      for (const url of urls) {
        await assert.rejects(navigate(deepLink, url), /net::ERR_CONNECTION_REFUSED/, `${url} must bypass the shell`)
      }
      console.log(
        `${base} API, sibling, health and (for a nested base) out-of-base navigations did not receive the shell.`
      )
    } finally {
      await context.close()
    }
  } finally {
    await server.stop(true)
  }
}

const dist = await mkdtemp(join(tmpdir(), 'ficus-pwa-check-'))
try {
  const build = Bun.spawn(['bun', 'run', 'vite', 'build', '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn'], {
    cwd: webRoot,
    env: { ...process.env, APP_BASE_PATH: '/' },
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  assert.equal(await build.exited, 0, 'production web build failed')
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  try {
    for (const base of ['/', '/ficus/']) {
      try {
        await checkBase(browser, dist, base)
      } catch (error) {
        console.error(`${base} offline navigation check failed:`, error)
        process.exitCode = 1
      }
    }
  } finally {
    await browser.close()
  }
} finally {
  await rm(dist, { recursive: true, force: true })
}
