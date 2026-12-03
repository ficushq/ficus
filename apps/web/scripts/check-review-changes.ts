/**
 * DB-free synthetic browser proof of a review's Changes tab: a normal diff, an empty one, a
 * truncated one, an unavailable snapshot, and the merge review screen including changes that were
 * updated while it was open. Both appearances, phone and desktop widths. Owns and closes its exact
 * browser and Vite server.
 *
 * CHROMIUM_PATH=/path/to/chromium SCREENSHOT_DIR=/path/outside/repository bun scripts/check-review-changes.ts
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import { startFixtureServer } from './fixture-server'

const root = resolve(import.meta.dir, '..')
// Run from apps/web like the other checks (Tailwind reads its sources from src/tailwind.css).
process.chdir(root)
const { chromium } = createRequire(resolve(root, '../core/package.json'))(
  'playwright-core'
) as typeof import('playwright-core')
const screenshotDir = process.env.SCREENSHOT_DIR
if (screenshotDir) await mkdir(screenshotDir, { recursive: true })
const server = await startFixtureServer({ path: '/review-changes', entry: '/scripts/fixtures/review-changes.tsx' })
let browser: Browser | undefined
const errors: string[] = []
let passed = 0

/** The page never scrolls sideways: wide content scrolls inside its own box. */
async function assertNoPageOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  assert.ok(overflow <= 1, `${label}: the page scrolls sideways by ${overflow}px`)
}

try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] })
  const page = await browser.newPage()
  page.setDefaultTimeout(10000)
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.route('**/api/**', (route) => {
    if (!new URL(route.request().url()).pathname.startsWith('/api/')) return route.continue()
    errors.push(`Unexpected backend request: ${route.request().method()} ${new URL(route.request().url()).pathname}`)
    return route.abort()
  })
  for (const width of [390, 1280])
    for (const dark of [false, true])
      for (const mode of ['ready', 'empty', 'truncated', 'unavailable', 'merge', 'merge-updated']) {
        const name = `${mode} ${width} ${dark ? 'dark' : 'light'}`
        await page.setViewportSize({ width, height: 900 })
        await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' })
        const query = mode === 'merge-updated' ? 'mode=merge&updated' : `mode=${mode}`
        await page.goto(`${server.resolvedUrls!.local[0]}review-changes?${query}${dark ? '&dark' : ''}`, {
          waitUntil: 'domcontentloaded',
          timeout: 30000,
        })
        if (mode === 'ready') {
          const panel = page.locator('[data-review-changes]')
          await panel.getByText('Comparing main at 1a2b3c4 with work/local-review at 9f8e7d6').waitFor()
          await panel.getByText('5 files changed, 4,213 additions, 2 deletions').waitFor()
          await panel.getByText('Binary file, not shown').waitFor()
          await panel.getByText('Large diff, not shown (4,210 changed lines)').waitFor()
          await panel.getByText('Renamed without changes').waitFor()
          assert.equal(await panel.locator('[data-review-patch]').count(), 2, `${name}: both text diffs open`)
          // The long line scrolls inside its file.
          const long = panel.locator('[data-review-patch]').nth(1)
          const box = await long.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }))
          assert.ok(box.scroll > box.client, `${name}: the long line overflows inside its file`)
          // Added and removed lines differ from context lines in color.
          const colors = await panel
            .locator('[data-review-patch]')
            .first()
            .evaluate((el) => [...el.querySelectorAll('tr')].map((row) => getComputedStyle(row).backgroundColor))
          assert.ok(new Set(colors).size >= 3, `${name}: added, removed and context rows are distinct`)
        } else if (mode === 'empty') {
          await page.getByText('No changes: the branch head is the same as its base.').waitFor()
        } else if (mode === 'truncated') {
          await page.getByText('This review stores at most 1 MB of diff text.', { exact: false }).waitFor()
          await page.getByText('and 37 more files not listed.').waitFor()
          assert.equal(await page.getByText('Not shown: this review reached its stored diff limit').count(), 2)
        } else if (mode === 'unavailable') {
          await page.getByText("The squad's runtime could not be reached", { exact: false }).waitFor()
          await page.getByRole('button', { name: 'Try again' }).waitFor()
        } else {
          const dialog = page.getByRole('dialog')
          await dialog.waitFor()
          const tabs = await dialog.getByRole('tab').allInnerTexts()
          assert.deepEqual(tabs, ['Handoff', 'Changes (5)'], `${name}: Changes is its own tab after the handoff`)
          await dialog.getByRole('tab', { name: 'Changes (5)' }).click()
          await dialog.locator('[data-review-changes]').waitFor()
          if (mode === 'merge') {
            await dialog
              .getByText('Approving lets the delivering agent merge commit 9f8e7d6 into main', { exact: false })
              .waitFor()
            assert.equal(await dialog.getByRole('button', { name: 'Approve merge of 9f8e7d6' }).isEnabled(), true)
          } else {
            await dialog.getByText('The changes were updated since you opened this review.').waitFor()
            const approve = dialog.getByRole('button', { name: 'Approve merge of 5555555' })
            assert.equal(await approve.isDisabled(), true, `${name}: approval waits for the acknowledgement`)
            await dialog.getByText('the branch moved from 9f8e7d6 to 5555555', { exact: false }).waitFor()
            await dialog.getByRole('button', { name: 'I have reviewed the updated changes' }).click()
            assert.equal(await approve.isEnabled(), true)
          }
        }
        await assertNoPageOverflow(page, name)
        if (screenshotDir)
          await page.screenshot({
            path: resolve(screenshotDir, `review-changes-${name.replaceAll(' ', '-')}.png`),
            fullPage: true,
          })
        passed++
      }
  assert.deepEqual(errors, [])
  console.log(
    `PASS review Changes tab: ${passed} cases (ready, empty, truncated, unavailable, merge, updated) at 390 and 1280 px, light and dark.`
  )
} finally {
  await browser?.close()
  await server.close()
}
