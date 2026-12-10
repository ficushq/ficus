/**
 * DB-free Chromium proof that the workflow diagram's scrollbars never flicker. With classic
 * (always visible) scrollbars, the editor once sized its layout from the viewport's client area,
 * which shrinks when a scrollbar appears: at some window sizes both scrollbars toggled every frame.
 * The check resizes the settings editor dialog and a read-only preview through those sizes and
 * samples each one over several frames.
 * From apps/web: CHROMIUM_PATH=/path/to/chromium bun scripts/check-workflow-graph-scrollbars.ts
 * Optional SCREENSHOT_DIR saves screenshots. Owns and closes its exact browser and the shared fixture server.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Browser, Locator, Page } from 'playwright-core'
import { startFixtureServer } from './fixture-server'

const root = resolve(import.meta.dir, '..')
process.chdir(root)
const { chromium } = createRequire(resolve(root, '../core/package.json'))(
  'playwright-core'
) as typeof import('playwright-core')
const screenshotDir = process.env.SCREENSHOT_DIR
if (screenshotDir) await mkdir(screenshotDir, { recursive: true })
const server = await startFixtureServer({
  path: '/workflow-graph-scrollbars',
  entry: '/scripts/fixtures/workflow-graph-scrollbars.tsx',
})

/** The viewport's client size and which scrollbars it shows, on each of several frames after settling. */
function sample(viewport: Locator) {
  return viewport.evaluate(async (element) => {
    const frame = () => new Promise((done) => requestAnimationFrame(() => done(null)))
    for (let i = 0; i < 4; i++) await frame()
    const states: string[] = []
    for (let i = 0; i < 12; i++) {
      await frame()
      const horizontal = element.scrollWidth > element.clientWidth ? 'H' : '-'
      const vertical = element.scrollHeight > element.clientHeight ? 'V' : '-'
      states.push(`${element.clientWidth}x${element.clientHeight} ${horizontal}${vertical}`)
    }
    return [...new Set(states)]
  })
}

/** The scrollable extent covers the whole client area, so the editor is a full-size workspace. */
async function fillsViewport(viewport: Locator) {
  return viewport.evaluate((element) => {
    const extent = element.firstElementChild as HTMLElement
    return extent.offsetWidth >= element.clientWidth && extent.offsetHeight >= element.clientHeight
  })
}

async function open(page: Page, query: string) {
  await page.goto(`${server.resolvedUrls!.local[0]}workflow-graph-scrollbars${query}`, {
    waitUntil: 'domcontentloaded',
    timeout: 30000,
  })
  const viewport = page.locator('[role="region"][aria-label$="flow diagram"]')
  await viewport.waitFor()
  // Let the editor measure itself and settle on its arranged layout.
  await page.waitForFunction(() => {
    const surface = document.querySelector<HTMLElement>('[role="region"] .origin-top-left')
    return !!surface && surface.style.transform !== ''
  })
  return viewport
}

let browser: Browser | undefined
const errors: string[] = []
let passed = 0
try {
  // Headless Chromium hides scrollbars by default; the flicker needs classic ones.
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--no-sandbox'],
    ignoreDefaultArgs: ['--hide-scrollbars'],
  })
  for (const deviceScaleFactor of [1, 2]) {
    const page = await browser.newPage({ viewport: { width: 880, height: 900 }, deviceScaleFactor })
    page.setDefaultTimeout(10000)
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text())
    })
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url())
      if (!pathname.startsWith('/api/')) return route.continue()
      if (route.request().method() === 'GET' && ['/api/workflows', '/api/agent-types'].includes(pathname))
        return route.fulfill({ json: [] })
      errors.push(`Unexpected backend request: ${route.request().method()} ${pathname}`)
      return route.abort()
    })

    // The editor dialog opens in a narrow window, so the arranged steps wrap onto a second row.
    // Zoomed in to 110%, widening the window passes the sizes where the scrollbars used to flicker.
    let viewport = await open(page, '?dark')
    await page.getByRole('button', { name: 'Zoom in flow' }).click()
    await page.waitForFunction(
      () => document.querySelector<HTMLElement>('[role="region"] .origin-top-left')?.style.transform === 'scale(1.1)'
    )
    for (let width = 905; width <= 935; width++) {
      await page.setViewportSize({ width, height: 900 })
      const states = await sample(viewport)
      assert.equal(
        states.length,
        1,
        `editor ${width}px @${deviceScaleFactor}x: scrollbars toggle: ${states.join(' | ')}`
      )
      assert.ok(
        await fillsViewport(viewport),
        `editor ${width}px @${deviceScaleFactor}x: the workspace fills the viewport`
      )
    }
    if (screenshotDir) await page.screenshot({ path: resolve(screenshotDir, `editor-920-${deviceScaleFactor}x.png`) })
    passed++
    console.log(`PASS editor @${deviceScaleFactor}x`)

    // Zoomed out, the workspace still fills the viewport and shows no scrollbars.
    for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'Zoom out flow' }).click()
    for (const width of [900, 1100, 1400]) {
      await page.setViewportSize({ width, height: 900 })
      const states = await sample(viewport)
      assert.deepEqual(states.length, 1, `zoomed out ${width}px: ${states.join(' | ')}`)
      assert.match(states[0]!, / --$/, `zoomed out ${width}px shows no scrollbars`)
      assert.ok(await fillsViewport(viewport), `zoomed out ${width}px: the workspace fills the viewport`)
    }
    passed++
    console.log(`PASS editor zoomed out @${deviceScaleFactor}x`)

    // A read-only preview fits the flow to its box at every size, so it never scrolls.
    await page.setViewportSize({ width: 1280, height: 900 })
    viewport = await open(page, '?preview')
    for (const [width, height] of [
      [600, 300],
      [700.5, 260.25],
      [820, 410.5],
      [1000.75, 520],
    ] as const)
      for (let step = 0; step < 6; step++) {
        await page.evaluate(([w, h]) => window.setPreviewBox(w, h), [width + step * 0.75, height + step] as const)
        const states = await sample(viewport)
        assert.equal(states.length, 1, `preview ${width + step * 0.75}x${height + step}: ${states.join(' | ')}`)
        assert.match(states[0]!, / --$/, `preview ${width + step * 0.75}x${height + step} needs no scrollbars`)
      }
    if (screenshotDir) await page.screenshot({ path: resolve(screenshotDir, `preview-${deviceScaleFactor}x.png`) })
    passed++
    console.log(`PASS preview @${deviceScaleFactor}x`)
    await page.close()
  }
  assert.deepEqual(errors, [])
  console.log(`${passed} workflow graph scrollbar checks passed`)
} finally {
  await browser?.close()
  await server.close()
}
