/**
 * A deploy that lands while the installed app is open must apply itself when the new worker is
 * ready late (Workbox installs the precache one entry at a time, so on a real network that takes
 * several seconds), as long as the user has not touched the app since opening or resuming it. Once
 * they have, the update waits behind the banner and the page never reloads under them.
 *
 * Runs the production build and its real service worker in Chromium at `/` and `/ficus/`. One build
 * stands in for both deploys: the server swaps build A's id for build B's in everything it sends,
 * which changes `sw.js` and the page bundle exactly the way a new build does (the precache install
 * refetches every entry either way), and it adds latency to every `assets/` response so the install
 * finishes well after the old 3 second window.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'

const webRoot = resolve(import.meta.dir, '..')
const timeout = 30_000
const buildA = 'pwa-update-check-a'
const buildB = 'pwa-update-check-b'
/** The window before this change; a check that applies sooner would not show the new behaviour. */
const oldWindowMs = 3_000
/** Target install time for the new worker: past the old window, well inside the new one. */
const targetInstallMs = 7_000
const bannerText = 'A new version is available'

/** Which build the server is deploying; the test flips it to fake a deploy. */
type Deploy = { build: 'a' | 'b' }

/** Serves `dist` as build A, or as build B with `assetDelayMs` added to every `assets/` response. */
function startServer(dist: string, indexHtml: string, deploy: Deploy, assetDelayMs: number) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname, origin } = new URL(request.url)
      const base = pathname.startsWith('/ficus/') ? '/ficus/' : '/'
      const path = pathname.slice(base.length)
      const headers = { 'Cache-Control': 'no-store' }
      if (path === 'api/auth/status') return Response.json({ authEnabled: false }, { headers })
      if (path === 'api' || path.startsWith('api/'))
        return Response.json({ error: 'Fixture API' }, { status: 404, headers })
      const asB = (text: string) => (deploy.build === 'b' ? text.replaceAll(buildA, buildB) : text)
      if (path === '' || path === 'index.html') {
        // Mirror Core's runtime base rewrite for this root build, including the precache fetch.
        const html = asB(indexHtml)
          .replace(/\b(src|href|content)="\/(?!\/)/g, (_match, attribute) => `${attribute}="${base}`)
          .replaceAll('__FICUS_BASE_PATH__', base)
          .replaceAll('__FICUS_ORIGIN__', origin + base.slice(0, -1))
        return new Response(html, { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } })
      }
      const file = Bun.file(join(dist, path))
      if (!(await file.exists())) return new Response('Not found', { status: 404, headers })
      // Only build B is slow, so the old worker's install is quick and the new one's is late.
      if (path.startsWith('assets/') && deploy.build === 'b') await Bun.sleep(assetDelayMs)
      if (/\.(js|mjs|html|webmanifest)$/.test(path)) {
        return new Response(asB(await file.text()), { headers: { ...headers, 'Content-Type': file.type } })
      }
      return new Response(file, { headers })
    },
  })
}

/** Versions the page can see: the controlling worker's and the waiting worker's, over GET_VERSION. */
function workerVersions(page: Page) {
  return page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration()
    const ask = (worker: ServiceWorker | null | undefined) =>
      worker
        ? new Promise<string | null>((done) => {
            const channel = new MessageChannel()
            channel.port1.onmessage = (event) => done(event.data?.version ?? null)
            worker.postMessage({ type: 'GET_VERSION' }, [channel.port2])
            setTimeout(() => done(null), 2_000)
          })
        : Promise.resolve(null)
    return {
      controller: await ask(navigator.serviceWorker.controller),
      waiting: await ask(registration?.waiting),
    }
  })
}

/** Opens the app on build A and waits until build A's worker controls a fresh, rendered page. */
async function openOnBuildA(context: BrowserContext, url: string) {
  const page = await context.newPage()
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout })
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout })
  await page.reload({ waitUntil: 'domcontentloaded', timeout })
  await page.getByTestId('app-shell').waitFor({ timeout })
  assert.deepEqual(await workerVersions(page), { controller: buildA, waiting: null })
  return page
}

/** The app coming back to the foreground, as a PWA switched back to or a tab restored from bfcache. */
async function resume(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')))
}

function countLoads(page: Page) {
  const loads: number[] = []
  page.on('load', () => loads.push(Date.now()))
  return loads
}

async function lateUpdateAppliesWithoutInteraction(browser: Browser, origin: string, base: string, deploy: Deploy) {
  const context = await browser.newContext()
  try {
    deploy.build = 'a'
    const page = await openOnBuildA(context, `${origin}${base}`)
    const loads = countLoads(page)

    deploy.build = 'b'
    const resumedAt = Date.now()
    await resume(page)
    await page.waitForEvent('load', { timeout })
    const appliedAfterMs = loads[0]! - resumedAt
    assert(
      appliedAfterMs > oldWindowMs,
      `${base} the update applied after ${appliedAfterMs} ms; it must be later than ${oldWindowMs} ms to test a late install`
    )
    await page.getByTestId('app-shell').waitFor({ timeout })
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout })
    assert.deepEqual(await workerVersions(page), { controller: buildB, waiting: null })
    // A second reload would mean a loop; give one the time to happen.
    await page.waitForTimeout(3_000)
    assert.equal(loads.length, 1, `${base} must reload exactly once`)
    assert.equal(await page.getByText(bannerText).count(), 0, `${base} must not show the banner after applying`)
    console.log(`${base} a late update (${appliedAfterMs} ms after the resume) applied itself with one reload.`)
  } finally {
    await context.close()
  }
}

async function interactionKeepsTheBanner(
  browser: Browser,
  origin: string,
  base: string,
  deploy: Deploy,
  interaction: { name: string; run: (page: Page) => Promise<void> }
) {
  const context = await browser.newContext()
  try {
    deploy.build = 'a'
    const page = await openOnBuildA(context, `${origin}${base}`)
    const loads = countLoads(page)

    deploy.build = 'b'
    await resume(page)
    await page.waitForTimeout(500)
    await interaction.run(page)
    await page.getByText(bannerText).waitFor({ timeout })
    assert.deepEqual(await workerVersions(page), { controller: buildA, waiting: buildB })
    // The update must stay behind the banner, not apply a moment later.
    await page.waitForTimeout(2_000)
    assert.equal(loads.length, 0, `${base} must not reload after a ${interaction.name}`)
    assert.equal(await page.getByText(bannerText).count(), 1, `${base} the banner must stay`)
    console.log(`${base} after a ${interaction.name} the update waited behind the banner and nothing reloaded.`)
  } finally {
    await context.close()
  }
}

/** The per-asset delay that makes the precache install take about `targetInstallMs`. */
async function assetDelayFor(dist: string) {
  const worker = await Bun.file(join(dist, 'sw.js')).text()
  const assets = new Set(worker.match(/assets\/[\w.-]+\.\w+/g) ?? [])
  assert(assets.size >= 10, `expected the precache manifest in sw.js to list the built assets, found ${assets.size}`)
  return { count: assets.size, delayMs: Math.ceil(targetInstallMs / assets.size) }
}

/** Fails loudly if the build id is not where the A-to-B swap needs it, instead of testing nothing. */
async function assertBuildIdIsSwappable(dist: string) {
  assert((await Bun.file(join(dist, 'sw.js')).text()).includes(buildA), 'sw.js must contain the build id')
  const assets = await readdir(join(dist, 'assets'))
  let found = false
  for (const name of assets.filter((asset) => asset.endsWith('.js'))) {
    if ((await Bun.file(join(dist, 'assets', name)).text()).includes(buildA)) found = true
  }
  assert(found, 'the page bundle must contain the build id')
}

const dist = await mkdtemp(join(tmpdir(), 'ficus-pwa-update-check-'))
try {
  const build = Bun.spawn(['bun', 'run', 'vite', 'build', '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn'], {
    cwd: webRoot,
    env: { ...process.env, APP_BASE_PATH: '/', FICUS_BUILD_ID: buildA },
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  assert.equal(await build.exited, 0, 'production web build failed')
  await assertBuildIdIsSwappable(dist)
  const { count, delayMs } = await assetDelayFor(dist)
  console.log(`${count} precached assets, ${delayMs} ms added to each during the second deploy's install.`)

  const deploy: Deploy = { build: 'a' }
  const server = startServer(dist, await Bun.file(join(dist, 'index.html')).text(), deploy, delayMs)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  try {
    const interactions = {
      '/': {
        name: 'tap',
        run: async (page: Page) => {
          // An empty spot in the app shell; a real tap that opens nothing.
          const box = await page.getByTestId('app-shell').boundingBox()
          assert(box, 'the app shell must be visible')
          await page.mouse.move(box.x + box.width - 4, box.y + box.height - 4)
          await page.mouse.down()
          await page.mouse.up()
        },
      },
      '/ficus/': {
        name: 'scroll',
        run: async (page: Page) => {
          await page.mouse.move(200, 200)
          await page.mouse.wheel(0, 300)
        },
      },
    } as const
    for (const base of ['/', '/ficus/'] as const) {
      try {
        await lateUpdateAppliesWithoutInteraction(browser, server.url.origin, base, deploy)
        await interactionKeepsTheBanner(browser, server.url.origin, base, deploy, interactions[base])
      } catch (error) {
        console.error(`${base} PWA update auto-apply check failed:`, error)
        process.exitCode = 1
      }
    }
  } finally {
    await browser.close()
    await server.stop(true)
  }
} finally {
  await rm(dist, { recursive: true, force: true })
}
