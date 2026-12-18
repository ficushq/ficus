// Run with CHROMIUM_PATH set. Uses synthetic connection status and never contacts Sandbar.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import type { Browser } from 'playwright-core'
import { startFixtureServer } from './fixture-server'

const { chromium } = createRequire(resolve(import.meta.dir, '../../core/package.json'))(
  'playwright-core'
) as typeof import('playwright-core')
const server = await startFixtureServer({ path: '/ring-fixture', entry: '/scripts/fixtures/stream-ring.tsx' })
let browser: Browser | undefined
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] })
  for (const width of [360, 1024]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } })
    let connected = true
    let saved: { paperId: string; secret: string } | undefined
    await page.route('**/api/stream-ring', async (route) => {
      const req = route.request()
      if (req.method() === 'PUT') saved = req.postDataJSON()
      if (req.method() === 'DELETE') connected = false
      await route.fulfill({
        json: {
          available: true,
          connected,
          signed: !!saved && connected,
          paperId: saved?.paperId ?? null,
          url: connected ? 'https://ficus.example.org/api/webhooks/stream/362d5b55-cd4e-4c43-946b-a5a8f32af4ad' : null,
        },
      })
    })
    await page.goto(server.resolvedUrls!.local[0]! + 'ring-fixture' + (width === 360 ? '' : '?dark'))
    const field = page.getByPlaceholder('swh_…')
    await field.waitFor()
    const save = page.getByRole('button', { name: 'Save Stream settings' })
    assert(await save.isDisabled())
    await page.getByLabel(/Xteink/).check()
    await field.fill('swh_fixture_only_12345')
    await save.click()
    await page.getByText('Webhook configured').waitFor()
    assert.deepEqual(saved, { paperId: '362d5b55-cd4e-4c43-946b-a5a8f32af4ad', secret: 'swh_fixture_only_12345' })
    assert.equal(await page.getByPlaceholder('Saved securely').inputValue(), '')
    assert(await page.locator('section').evaluate((el) => el.scrollWidth <= el.clientWidth))
    if (process.env.SCREENSHOT_DIR)
      await page.screenshot({ path: resolve(process.env.SCREENSHOT_DIR, 'stream-ring-' + width + '.png') })
    await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
    await page.getByRole('button', { name: 'Disconnect Stream?' }).click()
    await page.getByRole('button', { name: 'Connect Stream', exact: true }).waitFor()
    assert.equal(connected, false)
    await page.close()
  }
} finally {
  await browser?.close()
  await server.close()
}
