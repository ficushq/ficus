import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PRECACHE_GLOB_IGNORES } from '../apps/web/pwaPrecache'
import { checkWebPrecache, entryAssets } from './check-web-precache'

const INDEX_HTML = `<!doctype html><html><head>
<meta name="ficus-base-path" content="__FICUS_BASE_PATH__">
<script type="module" crossorigin src="/assets/index-Abc12345.js"></script>
<link rel="modulepreload" crossorigin href="/assets/react-Def67890.js">
<link rel="stylesheet" crossorigin href="/assets/index-Ghi13579.css">
<link rel="icon" href="/icons/icon.svg">
<link rel="manifest" href="/manifest.webmanifest">
</head><body><div id="root"></div></body></html>`

const APP_FILES: Record<string, number> = {
  'index.html': 0,
  'assets/index-Abc12345.js': 4_000,
  'assets/react-Def67890.js': 1_000,
  'assets/index-Ghi13579.css': 500,
  'assets/PresentationChart-Jkl24680.js': 2_000,
  'voice/dtln/processor.js': 100,
  // Deliberately excluded in apps/web/pwaPrecache.ts.
  'voice/dtln/dtln.js': 9_000,
  'assets/pdf-Mno11223.js': 9_000,
  'assets/pdf.worker.min-Pqr44556.js': 9_000,
  'assets/pdf.worker.min-Stu77889.mjs': 9_000,
  'farm/index.html': 10,
  'farm/assets/index-Vwx99001.js': 9_000,
  'social-preview.png': 9_000,
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A built dist with every file in `files`, whose sw.js precaches `precached` the way injectManifest writes it. */
function fixture(precached: string[], files: Record<string, number> = APP_FILES): string {
  const dist = mkdtempSync(join(tmpdir(), 'web-precache-'))
  dirs.push(dist)
  for (const [rel, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(dist, rel)), { recursive: true })
    writeFileSync(join(dist, rel), rel === 'index.html' ? INDEX_HTML : 'x'.repeat(bytes))
  }
  const manifest = precached.map((url) => ({ revision: url.startsWith('assets/') ? null : 'a71d1ebd43a6', url }))
  writeFileSync(
    join(dist, 'sw.js'),
    `function e(e){return e}var t=[];self.addEventListener(\`install\`,()=>{});e(${JSON.stringify(manifest)}||[]);`
  )
  return dist
}

const PRECACHED = [
  'index.html',
  'voice/dtln/processor.js',
  'assets/index-Abc12345.js',
  'assets/react-Def67890.js',
  'assets/index-Ghi13579.css',
  'assets/PresentationChart-Jkl24680.js',
]

describe('checkWebPrecache', () => {
  test('passes when every app asset is precached and only the deliberate exclusions are left out', () => {
    const report = checkWebPrecache(fixture(PRECACHED), { maxFileBytes: 5_000 })
    expect(report.problems).toEqual([])
    expect(report.precached).toBe(PRECACHED.length)
    expect(report.entries).toEqual([
      { url: 'assets/index-Abc12345.js', bytes: 4_000 },
      { url: 'assets/react-Def67890.js', bytes: 1_000 },
      { url: 'assets/index-Ghi13579.css', bytes: 500 },
    ])
  })

  test('fails when Workbox dropped an oversized entry chunk from the precache', () => {
    const dist = fixture(PRECACHED.filter((url) => url !== 'assets/index-Abc12345.js'))
    expect(checkWebPrecache(dist, { maxFileBytes: 3_999 }).problems).toEqual([
      'entry asset assets/index-Abc12345.js is not precached (4,000 bytes, limit 3,999): the offline shell would load without it',
    ])
  })

  test('fails when the entry stylesheet or a modulepreload is missing', () => {
    const dist = fixture(
      PRECACHED.filter((url) => url !== 'assets/index-Ghi13579.css' && url !== 'assets/react-Def67890.js')
    )
    expect(checkWebPrecache(dist, { maxFileBytes: 5_000 }).problems).toEqual([
      'entry asset assets/react-Def67890.js is not precached: the offline shell would load without it',
      'entry asset assets/index-Ghi13579.css is not precached: the offline shell would load without it',
    ])
  })

  test('fails when a lazy app chunk that is not deliberately excluded is missing', () => {
    const dist = fixture(PRECACHED.filter((url) => url !== 'assets/PresentationChart-Jkl24680.js'))
    expect(checkWebPrecache(dist, { maxFileBytes: 1_500 }).problems).toEqual([
      'assets/PresentationChart-Jkl24680.js is not precached (2,000 bytes, limit 1,500) and is not one of the deliberate exclusions in apps/web/pwaPrecache.ts',
      'precached assets/index-Abc12345.js is over the size limit (4,000 bytes, limit 1,500)',
    ])
  })

  test('only the configured exclusions excuse a missing file', () => {
    const report = checkWebPrecache(fixture(PRECACHED), {
      maxFileBytes: 5_000,
      globIgnores: PRECACHE_GLOB_IGNORES.filter((pattern) => pattern !== '**/assets/pdf-*.js'),
    })
    expect(report.problems).toEqual([
      'assets/pdf-Mno11223.js is not precached (9,000 bytes, limit 5,000) and is not one of the deliberate exclusions in apps/web/pwaPrecache.ts',
    ])
  })

  test('fails when index.html itself is not precached or a precached file is not in the build', () => {
    const dist = fixture([...PRECACHED.filter((url) => url !== 'index.html'), 'assets/gone-Zzz00000.js'])
    expect(checkWebPrecache(dist, { maxFileBytes: 5_000 }).problems).toEqual([
      'index.html is not precached',
      'precached assets/gone-Zzz00000.js is not in the build',
    ])
  })

  test('fails on a build without an injected precache manifest', () => {
    const dist = fixture(PRECACHED)
    writeFileSync(join(dist, 'sw.js'), 'precacheAndRoute(self.__WB_MANIFEST)')
    expect(checkWebPrecache(dist).problems).toEqual(['sw.js has no injected precache manifest'])
  })

  test('fails on a missing build', () => {
    const dist = join(tmpdir(), 'web-precache-missing')
    expect(checkWebPrecache(dist).problems).toEqual([
      `${dist}/index.html does not exist: build the web app first`,
      `${dist}/sw.js does not exist: build the web app first`,
    ])
  })
})

describe('entryAssets', () => {
  test('reads module scripts, stylesheets and modulepreloads at any base path, ignoring other links', () => {
    expect(entryAssets(INDEX_HTML)).toEqual([
      'assets/index-Abc12345.js',
      'assets/react-Def67890.js',
      'assets/index-Ghi13579.css',
    ])
    expect(
      entryAssets(
        `<script type="module" src="/ficus/assets/index-A.js?v=1"></script><script src="/legacy.js"></script>`
      )
    ).toEqual(['assets/index-A.js'])
  })

  test('a build with no entry script fails the check', () => {
    const dist = fixture(PRECACHED)
    writeFileSync(join(dist, 'index.html'), '<html><body></body></html>')
    expect(checkWebPrecache(dist, { maxFileBytes: 5_000 }).problems).toEqual([
      'index.html loads no entry script from assets/',
    ])
  })
})
