import { isAbsolute } from 'node:path'
import { createApp } from './app'
import { exact, isDigest, readSmallFile } from './bundle'
import { securityHeaders } from './http'
import { createRunner, type Job } from './runner'
import { diagnosticJob, prepareV10 } from './v10'
import { scriptedProvider, VERIFICATION_KEY } from './verification'

/** The launch script strips inherited auth, proxy, TLS, debug, preload and dotenv settings. */
type LoadJob = (path: string, pin: string, repo: string) => { job: Job; clean: () => void }
const loadDiagnostic: LoadJob = (path, pin, repo) => {
  const prepared = prepareV10(path, pin, repo)
  return { job: { bundle: diagnosticJob, run: prepared.execute }, clean: prepared.clean }
}

export function serve(
  configPath: string,
  port: number,
  basePath: string | undefined,
  verify = false,
  load: LoadJob = loadDiagnostic
) {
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
  const { ttlMs, bundleDigest, ownerDigest, operatorDigests } = settings
  const stateDir = path(settings.stateDir)
  const origin = urls.origin
  const prepared = load(path(settings.bundle), bundleDigest, path(settings.repo))
  try {
    return start(prepared)
  } catch (error) {
    prepared.clean()
    throw error
  }

  function start(prepared: ReturnType<LoadJob>) {
    const runner = createRunner({
      ...prepared.job,
      ...(verify ? { transport: scriptedProvider(), verificationKey: VERIFICATION_KEY } : {}),
      bundleDigest,
      stateDir,
      ttlMs,
    })
    const app = createApp({
      runner,
      origin,
      ownerDigest,
      operatorDigests,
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
        try {
          await server.stop(true)
        } finally {
          try {
            await runner.idle()
          } finally {
            prepared.clean()
          }
        }
      },
    }
  }
}

if (import.meta.main) {
  try {
    const port = Number(process.env.PORT)
    if (
      !Number.isSafeInteger(port) ||
      port < 1 ||
      port > 65535 ||
      (process.argv.length !== 3 && !(process.argv.length === 4 && process.argv[3] === '--verify'))
    )
      throw new Error('Invalid launch')
    const server = serve(process.argv[2]!, port, process.env.FICUS_APP_BASE_PATH, process.argv[3] === '--verify')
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
