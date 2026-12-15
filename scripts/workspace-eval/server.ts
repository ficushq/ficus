import { isAbsolute } from 'node:path'
import { createApp } from './app'
import { exact, isDigest, loadReviewedBundle, readSmallFile } from './bundle'
import { securityHeaders } from './http'
import { createRunner } from './runner'

/** The launch script strips inherited auth, proxy, TLS, debug, preload and dotenv settings. */
export function serve(configPath: string, port: number, basePath: string | undefined) {
  // The path mount shares an origin with Core and other apps; do not trust its scripts or service workers with intake.
  if (basePath !== '/') throw new Error('A dedicated private Ficus app origin is required')
  const settings: unknown = JSON.parse(readSmallFile(configPath, 8192).toString('utf8'))
  if (
    !exact(settings, [
      'origin',
      'ownerDigest',
      'operatorDigests',
      'repo',
      'bundle',
      'bundleDigest',
      'stateDir',
      'ttlMs',
    ]) ||
    typeof settings.origin !== 'string' ||
    !isDigest(settings.ownerDigest) ||
    !Array.isArray(settings.operatorDigests) ||
    !settings.operatorDigests.every(isDigest) ||
    !isDigest(settings.bundleDigest) ||
    typeof settings.ttlMs !== 'number'
  ) {
    throw new Error('Invalid launch configuration')
  }
  const urls = new URL(settings.origin)
  if (urls.protocol !== 'https:' || urls.origin !== settings.origin) throw new Error('Invalid dedicated origin')
  const path = (value: unknown) => {
    if (typeof value !== 'string' || !isAbsolute(value)) throw new Error('Invalid launch path')
    return value
  }
  const bundle = loadReviewedBundle(path(settings.bundle), settings.bundleDigest, path(settings.repo))
  const runner = createRunner({
    bundle,
    bundleDigest: settings.bundleDigest,
    stateDir: path(settings.stateDir),
    ttlMs: settings.ttlMs,
  })
  const app = createApp({
    runner,
    origin: settings.origin,
    ownerDigest: settings.ownerDigest,
    operatorDigests: settings.operatorDigests,
  })
  const server = Bun.serve({
    hostname: '0.0.0.0',
    port,
    maxRequestBodySize: 512,
    idleTimeout: 10,
    fetch: app,
    error: () => new Response(null, { status: 500, headers: securityHeaders }),
  })
  return {
    port: server.port,
    stop: async () => {
      runner.shutdown()
      await server.stop(true)
      await runner.idle()
    },
  }
}

if (import.meta.main) {
  try {
    const port = Number(process.env.PORT)
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || process.argv.length !== 3)
      throw new Error('Invalid launch')
    const server = serve(process.argv[2]!, port, process.env.FICUS_APP_BASE_PATH)
    function stop() {
      void server.stop().catch(() => {
        process.exitCode = 1
      })
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
  } catch {
    console.error(
      'Workspace eval runner startup refused. Check the private origin, reviewed bundle, provenance and role configuration.'
    )
    process.exitCode = 1
  }
}
