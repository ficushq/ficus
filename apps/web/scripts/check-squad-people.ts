/**
 * Focused, DB-free Chromium check of the squad People tab with the real component and stylesheet and
 * made-up people: at desktop and phone widths, light and dark, the cards stay inside the tab (no
 * sideways overflow at 390px, even with a long name, summary word and timeline links), the card
 * outline is the theme border rather than the text colour, and a count of one reads "1 chat".
 * From apps/web: CHROMIUM_PATH=/path/to/chromium bun scripts/check-squad-people.ts
 * Optional SCREENSHOT_DIR saves screenshots (desktop and narrow; light and dark).
 * Uses Core's declared playwright-core dependency, without loading any Core test setup.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Browser } from 'playwright-core'
import { startFixtureServer } from './fixture-server'

const root = resolve(import.meta.dir, '..')
const { chromium } = createRequire(resolve(root, '../core/package.json'))(
  'playwright-core'
) as typeof import('playwright-core')
const screenshotDir = process.env.SCREENSHOT_DIR
if (screenshotDir) await mkdir(screenshotDir, { recursive: true })

const server = await startFixtureServer({ path: '/squad-people-fixture', entry: '/scripts/fixtures/squad-people.tsx' })

let browser: Browser | undefined
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] })
  const page = await browser.newPage()
  page.setDefaultTimeout(10000)
  page.setDefaultNavigationTimeout(30000)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/api/**', (route) =>
    new URL(route.request().url()).pathname.startsWith('/api/')
      ? route.fulfill({ status: 404, json: {} })
      : route.continue()
  )
  const base = `${server.resolvedUrls!.local[0]!}squad-people-fixture`

  for (const appearance of ['light', 'dark'] as const) {
    for (const [label, width] of [
      ['desktop', 1280],
      ['narrow', 390],
    ] as const) {
      const where = `${label} ${appearance}`
      await page.setViewportSize({ width, height: 900 })
      await page.goto(`${base}?${appearance === 'dark' ? 'dark' : ''}`)
      const cards = page.locator('[data-testid="squad-person-card"]')
      await cards.first().waitFor()
      // Open every timeline: its links are the widest content on a card.
      // A clicked toggle becomes "Hide timeline", so the first remaining "Show" button is the next one.
      const show = page.getByRole('button', { name: /Show timeline/ })
      while ((await show.count()) > 0) await show.first().click()
      assert.equal(await page.locator('[data-testid="squad-person-timeline-row"]').count(), 6, `${where}: timelines`)

      const sizes = await page.evaluate(() => {
        const tab = document.querySelector<HTMLElement>('[data-testid="squad-people-tab"]')!
        const cardRights = [...document.querySelectorAll('[data-testid="squad-person-card"]')].map(
          (card) => card.getBoundingClientRect().right
        )
        return {
          viewport: window.innerWidth,
          page: document.documentElement.scrollWidth,
          tabScroll: tab.scrollWidth,
          tabClient: tab.clientWidth,
          cardRight: Math.max(...cardRights),
        }
      })
      assert.ok(sizes.page <= sizes.viewport, `${where}: the page scrolls sideways (${sizes.page} > ${sizes.viewport})`)
      assert.ok(
        sizes.tabScroll <= sizes.tabClient,
        `${where}: the tab overflows (${sizes.tabScroll} > ${sizes.tabClient})`
      )
      assert.ok(sizes.cardRight <= sizes.viewport, `${where}: a card runs past the edge (${sizes.cardRight})`)

      // The outline is the theme border, never the text colour (which drew white outlines in dark mode).
      const [border, text] = await cards
        .first()
        .evaluate((card) => [getComputedStyle(card).borderTopColor, getComputedStyle(card).color])
      assert.notEqual(border, text, `${where}: the card border is the text colour`)

      const chips = await cards.nth(1).textContent()
      assert.ok(chips?.includes('1 chat') && !chips.includes('1 chats'), `${where}: "1 chat" is not singular`)
      if (screenshotDir)
        await page.screenshot({ path: resolve(screenshotDir, `${label}-${appearance}.png`), fullPage: true })
    }
  }
  assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`)
  console.log('Squad People checks passed.')
} finally {
  await browser?.close()
  await server.close()
}
