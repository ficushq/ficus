/**
 * DB-free Chromium check of how the chat composer prepares images, with the real worker, HEIC decoder and
 * canvas encoders: a HEIC picked in the composer shows its upload size and sends as JPEG, a HEIC converts to JPEG, an AVIF and a BMP convert to formats the server takes, a 12 MP
 * phone photo shrinks to the model's resolution with its EXIF rotation applied and its metadata gone, four
 * of them fit one message, a text-heavy screenshot stays lossless, an animated GIF is left untouched and an
 * unreadable file is reported by name. It runs again with no worker support, as on older browsers.
 *
 * From apps/web: CHROMIUM_PATH=/path/to/chromium bun scripts/check-chat-image-processing.ts
 * Optional SCREENSHOT_DIR saves a 1:1 crop of the processed screenshot, to judge text sharpness.
 * Optional SAMPLE_IMAGES=dir also prepares every file in that folder (real phone photos, for example) and
 * prints a before and after size table.
 * Uses Core's declared playwright-core dependency, without loading any Core test setup.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import type { PreparedSummary } from './fixtures/chat-image-processing'
import { startFixtureServer } from './fixture-server'

const root = resolve(import.meta.dir, '..')
const { chromium } = createRequire(resolve(root, '../core/package.json'))(
  'playwright-core'
) as typeof import('playwright-core')
const screenshotDir = process.env.SCREENSHOT_DIR
if (screenshotDir) await mkdir(screenshotDir, { recursive: true })

const MB = 1024 * 1024
const server = await startFixtureServer({
  path: '/chat-image-processing-fixture',
  entry: '/scripts/fixtures/chat-image-processing.tsx',
})
const rows: string[][] = []

const megabytes = (bytes: number) => `${(bytes / MB).toFixed(2)} MB`
function report(label: string, original: { type: string; size: number; dimensions?: string }, result: PreparedSummary) {
  rows.push([
    label,
    `${original.type}, ${original.dimensions ?? '?'}, ${megabytes(original.size)}`,
    result.ok ? `${result.type}, ${result.width}x${result.height}, ${megabytes(result.size)}` : 'not readable',
    `${result.milliseconds} ms`,
  ])
}

/** Whether an RGB sample is close to a colour, allowing for JPEG and noise. */
function near(sample: [number, number, number], colour: [number, number, number]) {
  return sample.every((value, index) => Math.abs(value - colour[index]!) < 50)
}
const RED: [number, number, number] = [208, 48, 32]
const GREEN: [number, number, number] = [48, 176, 64]
const BLUE: [number, number, number] = [32, 64, 208]

async function openFixture(
  browser: Browser,
  workers: boolean
): Promise<{ page: Page; errors: string[]; requests: string[]; workerCount: () => number }> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.setDefaultTimeout(60000)
  page.setDefaultNavigationTimeout(60000)
  const errors: string[] = []
  const requests: string[] = []
  let workerCount = 0
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('request', (request) => requests.push(request.url()))
  page.on('worker', (worker) => {
    workerCount += 1
    worker.on('console', () => undefined)
  })
  // Without worker drawing (Safari before 16.4), preparation runs on the page instead.
  if (!workers) await page.addInitScript(() => Reflect.deleteProperty(globalThis, 'OffscreenCanvas'))
  // The composer needs no server: answer any API request with a 404 (source modules under /src/api pass).
  await page.route('**/api/**', (route) =>
    new URL(route.request().url()).pathname.startsWith('/api/')
      ? route.fulfill({ status: 404, json: {} })
      : route.continue()
  )
  await page.goto(`${server.resolvedUrls!.local[0]!}chat-image-processing-fixture`)
  await page.getByText('Chat image processing fixture ready').waitFor({ timeout: 120000 })
  return { page, errors, requests, workerCount: () => workerCount }
}

const prepareMade = (page: Page, name: string, withDataUrl = false) =>
  page.evaluate(([n, d]) => window.chatImages.prepareMade(n as string, d as boolean), [name, withDataUrl] as const)
const make = (page: Page, kind: string, name: string, quality?: number) =>
  page.evaluate(([k, n, q]) => window.chatImages.make(k as 'phonePhoto', n as string, q as number | undefined), [
    kind,
    name,
    quality,
  ] as const)
async function prepareFile(page: Page, path: string, name: string, type: string, withDataUrl = false) {
  const bytes = await readFile(path)
  const result = await page.evaluate(
    ([data, n, t, d]) => window.chatImages.prepareBytes(data as string, n as string, t as string, d as boolean),
    [bytes.toString('base64'), name, type, withDataUrl] as const
  )
  return { result, size: bytes.length }
}

/** Saves the top left of a prepared image at 1:1, where text sharpness can be judged. */
async function saveCrop(browser: Browser, dataUrl: string, name: string) {
  const crop = await browser.newPage({ viewport: { width: 1200, height: 700 } })
  await crop.setContent(`<body style="margin:0;background:#000"><img src="${dataUrl}"></body>`)
  await crop.screenshot({ path: resolve(screenshotDir!, name) })
  await crop.close()
}

let browser: Browser | undefined
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] })

  for (const workers of [true, false]) {
    const mode = workers ? 'worker' : 'page'
    const { page, errors, requests, workerCount } = await openFixture(browser, workers)

    // HEIC, reported with no type as browsers often do: converted to JPEG with the bundled decoder.
    const heic = await prepareFile(
      page,
      resolve(root, 'scripts/fixtures/chat-image-quadrants.heic'),
      'IMG_0001.HEIC',
      ''
    )
    assert.ok(heic.result.ok, `${mode}: the HEIC was not readable`)
    assert.equal(heic.result.type, 'image/jpeg', `${mode}: the HEIC did not become a JPEG`)
    assert.equal(heic.result.name, 'IMG_0001.jpg')
    assert.deepEqual([heic.result.width, heic.result.height], [640, 480])
    assert.ok(
      near(heic.result.quadrants[0]!, [220, 48, 40]),
      `${mode}: HEIC colours are wrong: ${heic.result.quadrants[0]}`
    )
    assert.ok(
      requests.some((url) => url.includes('libheif')),
      `${mode}: the HEIC decoder was not loaded on demand`
    )
    if (workers) report('HEIC (fixture)', { type: 'image/heic', size: heic.size, dimensions: '640x480' }, heic.result)

    // AVIF, which Chromium decodes natively: converted to JPEG.
    const avif = await prepareFile(
      page,
      resolve(root, 'scripts/fixtures/chat-image-quadrants.avif'),
      'photo.avif',
      'image/avif'
    )
    assert.equal(avif.result.type, 'image/jpeg', `${mode}: the AVIF did not become a JPEG`)

    // A 12 MP phone photo with EXIF rotation and GPS: scaled to the model's resolution, turned upright,
    // and re-encoded without metadata.
    const photoSize = await make(page, 'phonePhoto', 'phone.jpg')
    const photo = await prepareMade(page, 'phone.jpg')
    assert.equal(photo.type, 'image/jpeg')
    assert.deepEqual([photo.width, photo.height], [1677, 2236], `${mode}: the photo was not turned upright and scaled`)
    // Turned 90 degrees clockwise, the red top-left quadrant is now top right, and blue bottom-left is top left.
    assert.ok(
      near(photo.quadrants[1]!, RED) && near(photo.quadrants[0]!, BLUE),
      `${mode}: wrong rotation: ${JSON.stringify(photo.quadrants)}`
    )
    assert.equal(photo.exif, false, `${mode}: the photo kept its EXIF block`)
    assert.ok(photo.size < photoSize / 2, `${mode}: the photo barely shrank (${photoSize} to ${photo.size})`)
    if (workers)
      report(
        'phone photo, EXIF rotation and GPS',
        { type: 'image/jpeg', size: photoSize, dimensions: '4032x3024' },
        photo
      )

    // Four of them, about 3.2 MB each as chosen, fit within one message's 10 MB.
    if (workers) {
      const sizes: number[] = []
      for (const index of [1, 2, 3, 4]) {
        await make(page, 'phonePhoto', `photo-${index}.jpg`)
        sizes.push((await prepareMade(page, `photo-${index}.jpg`)).size)
      }
      const total = sizes.reduce((sum, size) => sum + size, 0)
      assert.ok(total < 10 * MB, `four photos still add up to ${megabytes(total)}`)
      rows.push(['four phone photos together', `${megabytes(photoSize * 4)}`, `${megabytes(total)}`, ''])
    }

    // A text-heavy Retina screenshot stays lossless PNG, scaled to the model's resolution.
    const screenshotSize = await make(page, 'textScreenshot', 'screenshot.png')
    const screenshot = await prepareMade(page, 'screenshot.png', Boolean(screenshotDir) && workers)
    assert.equal(screenshot.type, 'image/png', `${mode}: the screenshot was not kept lossless`)
    // Its original PNG is smaller than the browser's PNG of a scaled copy, so it goes up as it is.
    assert.deepEqual([screenshot.width, screenshot.height, screenshot.size], [2880, 1800, screenshotSize])
    if (workers)
      report(
        'text-heavy Retina screenshot',
        { type: 'image/png', size: screenshotSize, dimensions: '2880x1800' },
        screenshot
      )
    if (screenshot.dataUrl) await saveCrop(browser, screenshot.dataUrl, 'processed-screenshot-crop.png')

    // A BMP converts to PNG (a flat graphic stays lossless).
    const bmpSize = await make(page, 'bitmap', 'diagram.bmp')
    const bmp = await prepareMade(page, 'diagram.bmp')
    assert.equal(bmp.type, 'image/png', `${mode}: the BMP did not become a PNG`)
    assert.ok(near(bmp.quadrants[0]!, RED) && near(bmp.quadrants[1]!, GREEN))
    if (workers) report('BMP', { type: 'image/bmp', size: bmpSize, dimensions: '400x300' }, bmp)

    // An animated GIF goes up exactly as it was, so it keeps its frames.
    const gifSize = await make(page, 'animatedGif', 'party.gif')
    const gif = await prepareMade(page, 'party.gif')
    assert.deepEqual([gif.type, gif.size], ['image/gif', gifSize], `${mode}: the animated GIF was changed`)

    // Files that are not readable images are named, not dropped.
    const garbage = await page.evaluate(() =>
      window.chatImages.prepareBytes(btoa('not an image at all'), 'broken.heic', '')
    )
    assert.deepEqual([garbage.ok, garbage.name], [false, 'broken.heic'], `${mode}: an unreadable HEIC was not reported`)
    const badPng = await page.evaluate(() =>
      window.chatImages.prepareBytes(btoa('\x89PNG\r\n\x1a\nbroken'), 'broken.png', 'image/png')
    )
    assert.equal(badPng.ok, false, `${mode}: an unreadable PNG was not reported`)

    // End to end in the composer: a HEIC picked with no type shows the size it uploads at and sends as JPEG.
    await page.locator('input[type="file"][accept^="image/png"]').setInputFiles({
      name: 'IMG_0001.HEIC',
      mimeType: 'application/octet-stream',
      buffer: await readFile(resolve(root, 'scripts/fixtures/chat-image-quadrants.heic')),
    })
    await page.getByTestId('pending-image-size').waitFor()
    assert.match((await page.getByTestId('pending-image-size').textContent()) ?? '', /^\d+ KB$/)
    if (screenshotDir && workers) await page.screenshot({ path: resolve(screenshotDir, 'composer-heic-attached.png') })
    await page.locator('textarea').fill('what colours are these?')
    await page.locator('button[type="submit"]').click()
    await page.waitForFunction(() => window.sentMessages.length === 1)
    const uploads = await page.evaluate(() => window.uploadedImages.map((image) => image.mimeType))
    assert.deepEqual(uploads, ['image/jpeg'], `${mode}: the composer did not send the HEIC as a JPEG`)

    if (workers) assert.ok(workerCount() >= 1, 'no worker prepared the images')
    else assert.equal(workerCount(), 0, 'a worker ran although OffscreenCanvas was missing')
    assert.deepEqual(errors, [], `${mode}: page errors`)
    await page.close()
  }

  if (process.env.SAMPLE_IMAGES) {
    const { page } = await openFixture(browser, true)
    const types: Record<string, string> = {
      heic: '',
      heif: '',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      avif: 'image/avif',
      webp: 'image/webp',
    }
    for (const name of (await readdir(process.env.SAMPLE_IMAGES)).sort()) {
      const extension = name.split('.').pop()!.toLowerCase()
      if (!(extension in types)) continue
      const path = resolve(process.env.SAMPLE_IMAGES, name)
      const { result, size } = await prepareFile(page, path, name, types[extension]!, Boolean(screenshotDir))
      report(name, { type: types[extension] || `image/${extension}`, size }, result)
      if (result.dataUrl) await saveCrop(browser, result.dataUrl, `sample-${name}.png`)
    }
    await page.close()
  }

  console.log('| image | as chosen | as uploaded | time |\n| --- | --- | --- | --- |')
  for (const row of rows) console.log(`| ${row.join(' | ')} |`)
  console.log('chat image processing check passed')
} finally {
  await browser?.close()
  await server.close()
}
