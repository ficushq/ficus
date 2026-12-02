/**
 * Focused, DB-free Chromium check of editing the latest message in an agent chat, with the real
 * components and stylesheet and made-up messages: the pencil sits to the left of the person's latest
 * bubble, hidden until that row is hovered or the pencil has keyboard focus, and only on that message;
 * clicking it fills the composer with the message, marks it as editing, and cancel puts the previous
 * draft back; saving sends an edit, not a new message.
 * From apps/web: CHROMIUM_PATH=/path/to/chromium bun scripts/check-message-edit.ts
 * A message Stop held back before it reached the agent stays queued and gets the same pencil.
 * Optional SCREENSHOT_DIR saves screenshots (desktop and phone, light and dark): before editing existed,
 * the pencil on hover, the composer while editing, and the pencil on a message held back by Stop.
 * Uses Core's declared playwright-core dependency, without loading any Core test setup.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import { startFixtureServer } from './fixture-server'

const root = resolve(import.meta.dir, '..')
const { chromium } = createRequire(resolve(root, '../core/package.json'))(
  'playwright-core'
) as typeof import('playwright-core')
const screenshotDir = process.env.SCREENSHOT_DIR
if (screenshotDir) await mkdir(screenshotDir, { recursive: true })

const server = await startFixtureServer({ path: '/message-edit-fixture', entry: '/scripts/fixtures/message-edit.tsx' })

const pencil = (page: Page) => page.getByRole('button', { name: 'Edit message' })
const opacity = (page: Page) => pencil(page).evaluate((el) => Number(getComputedStyle(el).opacity))
const latestBubble = (page: Page) => page.locator('[data-message-id~="m2"]').getByText('Please replay last nights')

let browser: Browser | undefined
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] })
  const errors: string[] = []
  for (const [width, height] of [
    [1280, 620],
    [390, 700],
  ] as const) {
    for (const appearance of ['light', 'dark']) {
      const label = `${width}px ${appearance}`
      const page = await browser.newPage({ viewport: { width, height } })
      page.setDefaultTimeout(10000)
      page.setDefaultNavigationTimeout(30000)
      await page.emulateMedia({ reducedMotion: 'reduce' })
      page.on('pageerror', (error) => errors.push(error.message))
      // The chat needs no server: answer any API request with a 404 (source modules under /src/api pass).
      await page.route('**/api/**', (route) =>
        new URL(route.request().url()).pathname.startsWith('/api/')
          ? route.fulfill({ status: 404, json: {} })
          : route.continue()
      )
      const url = `${server.resolvedUrls!.local[0]!}message-edit-fixture?appearance=${appearance}`

      // Before: no edit handler, no pencil, even on hover.
      await page.goto(`${url}&edit=0`)
      // The first load waits for the dev server to bundle dependencies.
      await latestBubble(page).waitFor({ timeout: 60000 })
      await latestBubble(page).hover()
      assert.equal(await pencil(page).count(), 0, `${label}: a pencil shows without an edit handler`)
      if (screenshotDir) await page.screenshot({ path: resolve(screenshotDir, `before-${width}-${appearance}.png`) })

      // After: one pencil, on the latest message only, hidden until its row is hovered.
      await page.goto(url)
      await latestBubble(page).waitFor()
      await page.mouse.move(5, 5)
      // Let a fade-out from the earlier hover finish before checking that it is hidden.
      await page.waitForTimeout(400)
      assert.equal(await pencil(page).count(), 1, `${label}: expected one pencil`)
      const row = await pencil(page).evaluate((el) => el.closest('[data-message-id]')?.getAttribute('data-message-id'))
      assert.deepEqual(new Set(row?.split(' ')), new Set(['m2']), `${label}: the pencil is not on the latest message`)
      assert.equal(await opacity(page), 0, `${label}: the pencil shows before hover`)
      await latestBubble(page).hover()
      await page.waitForTimeout(250)
      assert.equal(await opacity(page), 1, `${label}: the pencil stays hidden on hover`)
      const [pencilBox, bubbleBox] = await Promise.all([pencil(page).boundingBox(), latestBubble(page).boundingBox()])
      assert.ok(pencilBox!.x + pencilBox!.width <= bubbleBox!.x, `${label}: the pencil is not left of the bubble`)
      assert.ok(pencilBox!.width <= 28 && pencilBox!.height <= 28, `${label}: the pencil is not tiny`)
      if (screenshotDir) await page.screenshot({ path: resolve(screenshotDir, `hover-${width}-${appearance}.png`) })

      // Keyboard users reach it by Tab from the bubble's row, and it shows while focused. Whether Tab
      // reaches buttons depends on the platform (macOS can skip them), so focus it after a key press,
      // which is how browsers decide :focus-visible, and check it is in the tab order.
      await page.mouse.move(5, 5)
      assert.equal(await pencil(page).getAttribute('tabindex'), null, `${label}: the pencil is out of the tab order`)
      await page.keyboard.press('Shift')
      await pencil(page).focus()
      await page.waitForTimeout(250)
      assert.ok(
        await pencil(page).evaluate((el) => el.matches(':focus-visible')),
        `${label}: the focused pencil does not match :focus-visible`
      )
      assert.equal(await opacity(page), 1, `${label}: the focused pencil is hidden`)

      // Editing in the composer: the draft is kept, cancel brings it back.
      const textarea = page.locator('textarea')
      await textarea.fill('a draft for later')
      await latestBubble(page).hover()
      await pencil(page).click()
      assert.equal(await textarea.inputValue(), 'Please replay last nights import for the EU region only.')
      await page.getByTestId('composer-message-edit').waitFor()
      assert.equal(await page.getByRole('button', { name: 'Save edit' }).count(), 1, `${label}: no Save edit button`)
      if (screenshotDir) await page.screenshot({ path: resolve(screenshotDir, `editing-${width}-${appearance}.png`) })
      await page.getByRole('button', { name: 'Cancel', exact: true }).click()
      assert.equal(await textarea.inputValue(), 'a draft for later', `${label}: cancel lost the draft`)
      assert.equal(await page.getByTestId('composer-message-edit').count(), 0, `${label}: still editing`)

      // Saving sends the edit and puts the draft back.
      await latestBubble(page).hover()
      await pencil(page).click()
      await textarea.fill('Please replay last nights import for the EU and UK regions.')
      await page.getByRole('button', { name: 'Save edit' }).click()
      await page.getByTestId('composer-message-edit').waitFor({ state: 'detached' })
      const saved = await page.evaluate(() => (window as unknown as { savedEdits: unknown }).savedEdits)
      assert.deepEqual(
        saved,
        [{ messageId: 'm2', content: 'Please replay last nights import for the EU and UK regions.', imageIds: [] }],
        `${label}: the edit was not saved`
      )
      assert.equal(await textarea.inputValue(), 'a draft for later', `${label}: saving lost the draft`)

      // A message Stop held back before it reached the agent: queued, after the stop notice, and editable.
      await page.goto(`${url}&stopped=1`)
      const stoppedBubble = page.getByText('Please replay last nights')
      await stoppedBubble.waitFor()
      await page.getByText('Agent was interrupted.').waitFor()
      assert.equal(await pencil(page).count(), 1, `${label}: no pencil on the message held back by Stop`)
      await stoppedBubble.hover()
      await page.waitForTimeout(250)
      assert.equal(await opacity(page), 1, `${label}: the held-back message's pencil stays hidden on hover`)
      const [stoppedPencil, stoppedBox] = await Promise.all([pencil(page).boundingBox(), stoppedBubble.boundingBox()])
      assert.ok(stoppedPencil!.x + stoppedPencil!.width <= stoppedBox!.x, `${label}: the pencil is not left of it`)
      if (screenshotDir)
        await page.screenshot({ path: resolve(screenshotDir, `stopped-hover-${width}-${appearance}.png`) })
      await pencil(page).click()
      assert.equal(await textarea.inputValue(), 'Please replay last nights import for the EU region only.')
      await textarea.fill('Please replay last nights import for the UK region only.')
      await page.getByRole('button', { name: 'Save edit' }).click()
      await page.getByTestId('composer-message-edit').waitFor({ state: 'detached' })
      const savedStopped = await page.evaluate(() => (window as unknown as { savedEdits: unknown }).savedEdits)
      assert.deepEqual(
        savedStopped,
        [{ messageId: 'm2', content: 'Please replay last nights import for the UK region only.', imageIds: [] }],
        `${label}: the edit of the held-back message was not saved`
      )
      await page.close()
    }
  }
  assert.deepEqual(errors, [], 'No browser runtime errors')
  console.log(
    'Passed: the latest message, delivered or held back by Stop, is edited from a pencil beside it, at 1280 and 390px, light and dark.'
  )
} finally {
  await browser?.close()
  await server.close()
}
