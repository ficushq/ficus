/**
 * Service worker precache settings, shared by vite.config.ts (which hands them to
 * Workbox) and scripts/check-web-precache.ts (which fails CI when the built
 * precache manifest is missing an app asset). Workbox itself only warns about a
 * file it leaves out, and vite-plugin-pwa turns that into an error only for the
 * size limit; a glob that matches too much drops files with no message at all.
 */

// The app chunk has been precached near this size for a while (the
// theme token system plus ordinary main growth pushed it just past
// 4 MiB). Keep offline behavior unchanged by allowing a little more
// headroom instead of dropping the app chunk from the precache.
export const PRECACHE_MAX_FILE_BYTES = 5 * 1024 * 1024

// The link-preview image is for crawlers, not the offline shell.
// The farm is built into dist/farm but is its own app: never precache it.
// pdf.js (~0.5 MB) only loads when someone opens a PDF attachment, so installed
// apps shouldn't download it in the background; PDF preview needs the network.
export const PRECACHE_GLOB_IGNORES = [
  '**/voice/dtln/dtln.js',
  '**/social-preview.png',
  'farm/**',
  '**/assets/pdf-*.js',
  '**/assets/pdf.worker*',
]
