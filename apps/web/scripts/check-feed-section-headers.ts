/** DB-free rendered check that every collapsible Feed section header's highlight contains its chevron.
 * The Feed hangs disclosure chevrons left of a shared title column (see src/components/feedSectionLayout.ts).
 * Each header's highlight (its hover fill, and its focus ring) must still contain the chevron with the
 * header's own padding, and every title, collapsible or not, must start on the same column.
 * From apps/web: CHROMIUM_PATH=/path/to/chromium bun scripts/check-feed-section-headers.ts
 * Optional SCREENSHOT_DIR saves each header hovered and the Recently completed toggle focused.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Browser, Locator, Page } from 'playwright-core'
import { startFixtureServer } from './fixture-server'

const root = resolve(import.meta.dir, '..')
const { chromium } = createRequire(resolve(root, '../core/package.json'))(
  'playwright-core'
) as typeof import('playwright-core')
const screenshotDir = process.env.SCREENSHOT_DIR
if (screenshotDir) await mkdir(screenshotDir, { recursive: true })
const server = await startFixtureServer({
  path: '/feed-section-headers-fixture',
  entry: '/scripts/fixtures/feed-section-headers.tsx',
})

type Box = { left: number; right: number; top: number; bottom: number }
const box = (locator: Locator) =>
  locator.evaluate((element): Box => {
    const { left, right, top, bottom } = element.getBoundingClientRect()
    return { left, right, top, bottom }
  })
const background = (locator: Locator) => locator.evaluate((element) => getComputedStyle(element).backgroundColor)
const token = (page: Page, name: string) =>
  page.evaluate((name) => {
    const probe = document.createElement('span')
    probe.style.backgroundColor = `rgb(var(${name}))`
    document.body.append(probe)
    const color = getComputedStyle(probe).backgroundColor
    probe.remove()
    return color
  }, name)
/** A header title: the semibold label, so a row or count with the same words never matches. */
const title = (page: Page, text: string) => page.locator('span.font-semibold', { hasText: new RegExp(`^${text}$`) })

let browser: Browser | undefined
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] })
  const errors: string[] = []
  for (const width of [390, 1024]) {
    for (const caughtUp of [false, true]) {
      const label = `${width}${caughtUp ? '-caught-up' : ''}`
      const page = await browser.newPage({ viewport: { width, height: 760 } })
      page.setDefaultTimeout(10000)
      page.on('pageerror', (error) => errors.push(`${label}: ${error.message}`))
      // Only the API itself: source modules under src/api match the same glob.
      await page.route('**/api/**', (route) =>
        new URL(route.request().url()).pathname.startsWith('/api/') ? route.fulfill({ json: [] }) : route.continue()
      )
      await page.goto(`${server.resolvedUrls!.local[0]!}feed-section-headers-fixture${caughtUp ? '?caughtup' : ''}`)
      await title(page, 'Recently completed').waitFor()
      const hover = await token(page, '--color-bg-surface-hover')
      // Below sm the chevron hangs into the page padding and keeps 4px inside the highlight; from sm up, 12px.
      const inset = width < 640 ? 4 : 12
      const titleColumn = (await box(title(page, 'Active work'))).left

      const headers = [
        {
          name: 'Updates',
          highlight: page.getByTestId('feed-visit-summary').locator('summary'),
          toggle: page.getByTestId('feed-visit-summary').locator('summary'),
        },
        caughtUp
          ? {
              name: 'Needs you',
              highlight: page.locator('button:disabled', { hasText: 'Needs you' }),
              toggle: undefined,
            }
          : {
              name: 'Needs you',
              highlight: page.locator('summary', { hasText: 'Needs you' }),
              toggle: page.locator('summary', { hasText: 'Needs you' }),
            },
        {
          name: 'Recently completed',
          // The fill covers the whole header row, view controls included, so the row paints it.
          highlight: page.locator('div:has(> button[data-section-toggle])', { hasText: 'Recently completed' }),
          toggle: page.locator('button[data-section-toggle]', { hasText: 'Recently completed' }),
        },
      ]
      for (const header of headers) {
        const at = `${label} ${header.name}`
        const chevron = (header.toggle ?? header.highlight).locator('svg').first()
        if (header.toggle) await header.toggle.hover()
        await page.waitForTimeout(150)
        if (screenshotDir && header.toggle)
          await page.screenshot({
            path: resolve(screenshotDir, `${label}-${header.name.replace(/ /g, '-')}-hover.png`),
          })
        if (header.toggle) assert.equal(await background(header.highlight), hover, `${at}: the header paints the fill`)
        const fill = await box(header.highlight)
        const icon = await box(chevron)
        assert.ok(
          Math.abs(icon.left - fill.left - inset) < 0.5,
          `${at}: chevron sits ${inset}px inside the highlight (chevron ${icon.left}, highlight ${fill.left})`
        )
        assert.ok(icon.right <= fill.right && icon.top >= fill.top && icon.bottom <= fill.bottom, `${at}: in the box`)
        assert.ok(fill.left >= 0, `${at}: the highlight stays on screen`)
        const titleLeft = (await box(title(page, header.name))).left
        assert.ok(Math.abs(titleLeft - titleColumn) < 0.5, `${at}: title ${titleLeft} on the column ${titleColumn}`)
      }

      // Keyboard focus rings the toggle, which must contain the chevron too.
      const toggle = page.locator('button[data-section-toggle]', { hasText: 'Recently completed' })
      await page.mouse.move(width - 1, 759)
      await toggle.focus()
      await page.keyboard.press('Shift+Tab')
      await page.keyboard.press('Tab')
      assert.equal(await toggle.evaluate((element) => element.matches(':focus-visible')), true)
      const ring = await box(toggle)
      const icon = await box(toggle.locator('svg').first())
      assert.ok(Math.abs(icon.left - ring.left - inset) < 0.5, `${label}: chevron inside the focused toggle`)
      if (screenshotDir)
        await page.screenshot({ path: resolve(screenshotDir, `${label}-Recently-completed-focus.png`) })
      console.log(`PASS ${label}: chevrons inside every header highlight, titles on one column`)
      await page.close()
    }
  }
  assert.deepEqual(errors, [], 'No browser runtime errors')
} finally {
  await browser?.close()
  await server.close()
}
