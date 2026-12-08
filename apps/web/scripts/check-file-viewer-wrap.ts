/**
 * Focused, DB-free Chromium check of the workspace file viewer's long-line wrapping, with the real
 * component and stylesheet and a synthetic markdown file. Wrapping is on by default: nothing scrolls
 * sideways (a long unbroken URL included), every line number sits in one fixed-width gutter level with
 * the first visual row of its line, and wrapped continuation rows start at the text column, never under
 * the gutter. The "Wrap long lines" toggle sits right before the download button; turning it off brings
 * back today's layout (one row per line, horizontal scroll), and a stored opt-out opens unwrapped.
 * Desktop and narrow, light and dark.
 * From apps/web: CHROMIUM_PATH=/path/to/chromium bun scripts/check-file-viewer-wrap.ts
 * Optional SCREENSHOT_DIR saves a screenshot of every state (taken before that state's assertions).
 * Uses Core's declared playwright-core dependency, without loading any Core test setup.
 */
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

/** Pixels of slack for sub-pixel layout and the baseline offset between the gutter and code fonts. */
const SLACK = 3

const server = await startFixtureServer({
  path: '/file-viewer-wrap-fixture',
  entry: '/scripts/fixtures/file-viewer-wrap.tsx',
})

interface Layout {
  pageOverflows: boolean
  scrollerOverflows: boolean
  pressed: string | null
  toggleBeforeDownload: boolean
  toggleVisible: boolean
  numbers: number
  rows: {
    number: string
    numberLeft: number
    numberRight: number
    numberTop: number
    numberHeight: number
    textLeft: number
    textTop: number
    textHeight: number
    /** Leftmost edge of any visual row of the line's text. */
    textMinLeft: number
  }[]
}

/** Runs in the page: measures the viewer as the browser laid it out. */
function measure(): Layout {
  const toggle = document.querySelector<HTMLElement>('button[aria-label="Wrap long lines"]')
  // The theme makes the <pre> its own scroller; its parent scrolls too, so either may carry the overflow.
  const pre = document.querySelector('pre')!
  const scrollers = [pre, pre.parentElement!]
  const toggleRect = toggle?.getBoundingClientRect()
  const rows = [...document.querySelectorAll<HTMLElement>('code .file-viewer-line')].map((row) => {
    const number = row.querySelector<HTMLElement>('.linenumber')!
    const text = row.querySelector<HTMLElement>('.file-viewer-line-text')!
    const range = document.createRange()
    range.selectNodeContents(text)
    const fragments = [...range.getClientRects()].filter((rect) => rect.width > 0)
    const n = number.getBoundingClientRect()
    const t = text.getBoundingClientRect()
    return {
      number: number.textContent ?? '',
      numberLeft: n.left,
      numberRight: n.right,
      numberTop: n.top,
      numberHeight: n.height,
      textLeft: t.left,
      textTop: t.top,
      textHeight: t.height,
      textMinLeft: Math.min(t.left, ...fragments.map((rect) => rect.left)),
    }
  })
  return {
    pageOverflows: document.documentElement.scrollWidth > innerWidth,
    scrollerOverflows: scrollers.some((scroller) => scroller.scrollWidth > scroller.clientWidth + 1),
    pressed: toggle?.getAttribute('aria-pressed') ?? null,
    toggleBeforeDownload: toggle?.nextElementSibling?.getAttribute('title') === 'Download file',
    toggleVisible: !!toggleRect && toggleRect.width > 0 && toggleRect.left >= 0 && toggleRect.right <= innerWidth,
    numbers: document.querySelectorAll('code .linenumber').length,
    rows,
  }
}

const failures: string[] = []
const check = (ok: boolean, message: string) => {
  if (!ok) failures.push(message)
}

function checkWrapped(name: string, layout: Layout, width: number) {
  check(layout.pressed === 'true', `${name}: the toggle is not pressed`)
  check(!layout.pageOverflows, `${name}: the page overflows sideways`)
  check(!layout.scrollerOverflows, `${name}: the viewer scrolls sideways while wrapping`)
  check(layout.rows.length === 15, `${name}: ${layout.rows.length} wrapped rows, expected 15`)
  const [first] = layout.rows
  if (!first) return
  for (const row of layout.rows) {
    const at = `${name} line ${row.number}`
    check(Math.abs(row.numberLeft - first.numberLeft) < 0.5, `${at}: the gutter starts at another x`)
    check(Math.abs(row.numberRight - first.numberRight) < 0.5, `${at}: the gutter has another width`)
    check(Math.abs(row.textLeft - first.textLeft) < 0.5, `${at}: the text starts at another x`)
    check(row.textLeft >= row.numberRight - 0.5, `${at}: the text overlaps the gutter`)
    check(row.textMinLeft >= row.textLeft - 0.5, `${at}: a wrapped row runs under the gutter`)
    check(Math.abs(row.numberTop - row.textTop) <= SLACK, `${at}: the number is not level with the first row`)
  }
  // The long paragraph wraps at either width; the list item and the unbroken URL also wrap when narrow.
  for (const index of width < 640 ? [2, 4, 7] : [2]) {
    const row = layout.rows[index]!
    check(row.textHeight >= row.numberHeight * 2 - SLACK, `${name} line ${row.number}: did not wrap`)
  }
}

function checkUnwrapped(name: string, layout: Layout) {
  check(layout.pressed === 'false', `${name}: the toggle is still pressed`)
  check(layout.rows.length === 0, `${name}: rows are still laid out for wrapping`)
  check(layout.numbers === 15, `${name}: ${layout.numbers} line numbers, expected 15`)
  check(layout.scrollerOverflows, `${name}: long lines do not scroll sideways`)
  check(!layout.pageOverflows, `${name}: the page itself overflows sideways`)
}

async function shotAndMeasure(page: Page, name: string) {
  await page.locator('pre').waitFor()
  if (screenshotDir) await page.screenshot({ path: resolve(screenshotDir, `${name}.png`) })
  return page.evaluate(measure)
}

let browser: Browser | undefined
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] })
  const page = await browser.newPage({ deviceScaleFactor: 2 })
  page.setDefaultTimeout(10000)
  page.setDefaultNavigationTimeout(30000)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const base = `${server.resolvedUrls!.local[0]!}file-viewer-wrap-fixture`

  for (const [width, height, label] of [
    [1280, 720, 'desktop'],
    [390, 844, 'narrow'],
  ] as const) {
    for (const appearance of ['light', 'dark'] as const) {
      const name = `${label}-${appearance}`
      const theme = appearance === 'dark' ? '?dark' : '?'
      await page.setViewportSize({ width, height })

      await page.goto(`${base}${theme}`)
      const wrapped = await shotAndMeasure(page, `${name}-wrapped`)
      check(wrapped.toggleBeforeDownload, `${name}: the toggle is not right before the download button`)
      check(wrapped.toggleVisible, `${name}: the toggle is not fully on screen`)
      checkWrapped(`${name} wrapped`, wrapped, width)

      const toggle = page.locator('button[aria-label="Wrap long lines"]')
      if ((await toggle.count()) === 0) {
        check(false, `${name}: no "Wrap long lines" toggle`)
        continue
      }
      await toggle.click()
      checkUnwrapped(`${name} toggled off`, await shotAndMeasure(page, `${name}-unwrapped`))
      await toggle.click()
      checkWrapped(`${name} toggled on`, await page.evaluate(measure), width)

      await page.goto(`${base}${theme}&nowrap`)
      checkUnwrapped(`${name} stored opt-out`, await shotAndMeasure(page, `${name}-stored-nowrap`))
    }
  }
  check(errors.length === 0, `page errors:\n${errors.join('\n')}`)
} finally {
  await browser?.close()
  await server.close()
}

if (failures.length) {
  console.error(`FAIL: file viewer wrapping\n${failures.join('\n')}`)
  process.exit(1)
}
console.log('PASS: file viewer wraps long lines by default with an aligned gutter (desktop and narrow, light and dark)')
