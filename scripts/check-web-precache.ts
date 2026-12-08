#!/usr/bin/env bun
/**
 * Build invariant: the service worker in apps/web/dist precaches the whole app
 * shell. If the entry chunk is left out, the installed app opens offline with no
 * JavaScript. Workbox only warns about a file over maximumFileSizeToCacheInBytes
 * (vite-plugin-pwa makes that one case a build error unless
 * showMaximumFileSizeToCacheInBytesWarning is set), and says nothing when a
 * globIgnores or globPatterns change drops a file. This fails in every case:
 *
 * - every script, stylesheet and modulepreload that index.html loads from
 *   assets/ (the entry chunk and its CSS) is in the precache manifest;
 * - every other .js and .css file in the build is precached too, unless it
 *   matches one of the deliberate exclusions in apps/web/pwaPrecache.ts;
 * - every precached file exists and is within the size limit.
 *
 * Usage: bun scripts/check-web-precache.ts [distDir]  (default apps/web/dist)
 * Exits 1 and lists every problem when the invariant does not hold.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { PRECACHE_GLOB_IGNORES, PRECACHE_MAX_FILE_BYTES } from '../apps/web/pwaPrecache'

// Workbox's default injectManifest globPatterns are **/*.{js,css,html}; the app config keeps them.
const APP_ASSET = /\.(?:js|css)$/
// injectManifest replaces self.__WB_MANIFEST with a JSON array of { revision, url } entries.
const PRECACHE_MANIFEST = /\[\{"(?:revision|url)":[\s\S]*?\}\]/
const ENTRY_TAG = /<(?:script|link)\b[^>]*>/g

export type PrecacheOptions = { maxFileBytes?: number; globIgnores?: string[] }
export type PrecacheReport = { problems: string[]; entries: { url: string; bytes: number }[]; precached: number }

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) yield* walk(path)
    else yield path
  }
}

function readPrecacheUrls(worker: string): string[] | string {
  const match = PRECACHE_MANIFEST.exec(worker)
  if (!match) return 'sw.js has no injected precache manifest'
  try {
    const entries = JSON.parse(match[0]) as { url?: unknown }[]
    const urls = entries.map((entry) => entry.url)
    if (urls.some((url) => typeof url !== 'string')) return 'sw.js precache manifest has an entry without a url'
    return urls as string[]
  } catch (error) {
    return `sw.js precache manifest is not valid JSON: ${(error as Error).message}`
  }
}

/** The assets/ files index.html loads at startup, as dist-relative paths (the entry chunk first). */
export function entryAssets(html: string): string[] {
  const assets: string[] = []
  for (const [tag] of html.matchAll(ENTRY_TAG)) {
    const isModuleScript = tag.startsWith('<script') && /\btype=["']module["']/.test(tag)
    const isLoadedLink = tag.startsWith('<link') && /\brel=["'](?:stylesheet|modulepreload)["']/.test(tag)
    if (!isModuleScript && !isLoadedLink) continue
    const url = /\b(?:src|href)=["']([^"']+)["']/.exec(tag)?.[1]
    // index.html URLs are root-absolute (Core rebases them per request); keep the dist-relative part.
    const asset = url?.match(/(?:^|\/)(assets\/[^?#]+)/)?.[1]
    if (asset && !assets.includes(asset)) assets.push(asset)
  }
  return assets
}

export function checkWebPrecache(dist: string, options: PrecacheOptions = {}): PrecacheReport {
  const maxFileBytes = options.maxFileBytes ?? PRECACHE_MAX_FILE_BYTES
  const ignores = (options.globIgnores ?? PRECACHE_GLOB_IGNORES).map((pattern) => new Bun.Glob(pattern))
  const report: PrecacheReport = { problems: [], entries: [], precached: 0 }
  const { problems } = report
  const indexPath = join(dist, 'index.html')
  const workerPath = join(dist, 'sw.js')
  if (!existsSync(indexPath)) problems.push(`${dist}/index.html does not exist: build the web app first`)
  if (!existsSync(workerPath)) problems.push(`${dist}/sw.js does not exist: build the web app first`)
  if (problems.length) return report

  const urls = readPrecacheUrls(readFileSync(workerPath, 'utf8'))
  if (typeof urls === 'string') {
    problems.push(urls)
    return report
  }
  const precached = new Set(urls)
  report.precached = precached.size
  if (!precached.has('index.html')) problems.push('index.html is not precached')

  const sizeOf = (rel: string) => (existsSync(join(dist, rel)) ? statSync(join(dist, rel)).size : undefined)
  const tooBig = (bytes: number) =>
    `${bytes.toLocaleString('en-US')} bytes, limit ${maxFileBytes.toLocaleString('en-US')}`

  const entries = entryAssets(readFileSync(indexPath, 'utf8'))
  if (!entries.some((asset) => asset.endsWith('.js'))) problems.push('index.html loads no entry script from assets/')
  for (const asset of entries) {
    const bytes = sizeOf(asset)
    if (bytes === undefined) {
      problems.push(`index.html loads ${asset}, which is not in the build`)
      continue
    }
    report.entries.push({ url: asset, bytes })
    if (!precached.has(asset)) {
      const reason = bytes > maxFileBytes ? ` (${tooBig(bytes)})` : ''
      problems.push(`entry asset ${asset} is not precached${reason}: the offline shell would load without it`)
    }
  }

  for (const file of walk(dist)) {
    const rel = relative(dist, file).replaceAll('\\', '/')
    if (rel === 'sw.js' || !APP_ASSET.test(rel) || precached.has(rel) || entries.includes(rel)) continue
    if (ignores.some((glob) => glob.match(rel))) continue
    const bytes = statSync(file).size
    const reason = bytes > maxFileBytes ? ` (${tooBig(bytes)})` : ''
    problems.push(
      `${rel} is not precached${reason} and is not one of the deliberate exclusions in apps/web/pwaPrecache.ts`
    )
  }

  for (const url of precached) {
    const bytes = sizeOf(url)
    if (bytes === undefined) problems.push(`precached ${url} is not in the build`)
    else if (bytes > maxFileBytes) problems.push(`precached ${url} is over the size limit (${tooBig(bytes)})`)
  }
  return report
}

if (import.meta.main) {
  const dist = process.argv[2] ?? join(import.meta.dir, '..', 'apps', 'web', 'dist')
  const { problems, entries, precached } = checkWebPrecache(dist)
  if (problems.length) {
    console.error(`The web service worker does not precache the whole app shell (${dist}):`)
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exit(1)
  }
  console.log(`${dist}: ${precached} files precached, including every entry asset:`)
  for (const { url, bytes } of entries) {
    const headroom = PRECACHE_MAX_FILE_BYTES - bytes
    console.log(
      `  ${url}: ${bytes.toLocaleString('en-US')} bytes (${headroom.toLocaleString('en-US')} bytes of headroom)`
    )
  }
}
