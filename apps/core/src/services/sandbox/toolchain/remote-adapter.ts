import type { ManagedToolchainRequest } from '../types'
import { type BashResponse, SandboxClient, SandboxHttpError, SandboxTransportError } from '../client/http-client'
import { ToolchainAdapterError } from './provision'
import { withNixCacheMaintenance } from '../../machines/nix-cache-maintenance'
import { createLogger } from '../../../lib/infra/logger'
import type { SandboxPressure } from '@ficus/shared'
import { readPressureWithTimeout } from '../overload-backoff'

const log = createLogger('toolchain')

function quote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

/** Box-side limit on one toolchain command. */
const COMMAND_TIMEOUT_SECONDS = 600

async function run(
  client: SandboxClient,
  command: string,
  cwd: string,
  failure: 'install_failed' | 'setup_failed' | 'activation_failed' | 'readiness_failed',
  timeoutSeconds = COMMAND_TIMEOUT_SECONDS
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let exitCode: number | undefined
    let timedOut = false
    const stream = client.bash({ command, cwd, timeoutSeconds, sourceEnv: true, activateDevbox: false })
    stream.on('data', (response: BashResponse) => {
      if (response.exitCode !== undefined) exitCode = response.exitCode
      if (response.error && /timed? out|timeout/i.test(response.error)) timedOut = true
    })
    stream.on('error', () => reject(new ToolchainAdapterError(failure)))
    stream.on('end', () => {
      if (exitCode === 0) resolve()
      else if (timedOut) reject(new ToolchainAdapterError('timeout'))
      else reject(new ToolchainAdapterError(failure, exitCode))
    })
  })
}

export interface RemoteToolchainOptions {
  /** The box's current pressure; defaults to its `/healthz` reading. */
  readPressure?: () => Promise<SandboxPressure | null | undefined>
}

/**
 * Run the readiness checks. A failure or timeout is returned with the box's
 * pressure at that moment, so the provisioner can tell a check that failed on
 * an overloaded box from one that failed on a calm one. This never waits or
 * retries: the provisioner decides whether to defer, and waits outside its
 * provisioning lease (see provision.ts).
 */
async function runReadiness(
  client: SandboxClient,
  dir: string,
  workRoot: string,
  request: ManagedToolchainRequest,
  options: RemoteToolchainOptions
): Promise<void> {
  const timeoutSeconds = Math.max(
    1,
    Math.min(COMMAND_TIMEOUT_SECONDS, request.readinessTimeoutSeconds ?? COMMAND_TIMEOUT_SECONDS)
  )
  for (const check of request.readiness ?? []) {
    const command = `set -o pipefail; ${check.command} | grep -F -- ${quote(check.expectedSubstring)}`
    try {
      await run(
        client,
        `devbox run -c ${quote(dir)} -- bash -lc ${quote(command)}`,
        workRoot,
        'readiness_failed',
        timeoutSeconds
      )
    } catch (error) {
      if (error instanceof ToolchainAdapterError && (error.code === 'readiness_failed' || error.code === 'timeout')) {
        error.readinessCheckId = check.id
        error.pressure = await readPressureWithTimeout(
          options.readPressure ?? (async () => (await client.health()).pressure)
        )
      }
      throw error
    }
  }
}

/**
 * Confirm the box server's managed toolchain activation. A failure here was
 * previously surfaced as an unclassified error; name it so an overloaded box
 * reads as a timeout rather than an unknown provisioning failure.
 */
async function signalToolchainReady(client: SandboxClient, active: boolean, fingerprint?: string): Promise<void> {
  try {
    await client.toolchainReady(active, fingerprint)
  } catch (error) {
    const timedOut =
      (error instanceof SandboxTransportError && error.kind === 'timeout') ||
      (error instanceof SandboxHttpError && (error.status === 504 || error.code === 'timeout'))
    throw new ToolchainAdapterError(timedOut ? 'timeout' : 'activation_failed', undefined, error)
  }
}

async function readMarker(client: SandboxClient, dir: string, name = '.ready'): Promise<string> {
  try {
    const response = await client.read({ path: `${dir}/${name}` })
    return Buffer.from(response.content, 'base64').toString('utf8').trim()
  } catch {
    return ''
  }
}

async function write(client: SandboxClient, path: string, contents: string, mode?: string): Promise<void> {
  await client.write({ path, content: Buffer.from(contents).toString('base64'), createDirs: true, mode })
}

async function readResolvedLock(client: SandboxClient, dir: string): Promise<string | undefined> {
  try {
    const response = await client.read({ path: `${dir}/devbox.lock` })
    const content = Buffer.from(response.content, 'base64').toString('utf8')
    return content.trim() ? content : undefined
  } catch {
    return undefined
  }
}

/**
 * Install the managed Devbox, from the squad's pinned lock when there is one.
 *
 * A pinned install reuses a nixpkgs commit earlier boxes already realized, so
 * it skips downloading the current nixpkgs tip. If it fails (the pin cannot be
 * realized here), the box falls back to a fresh resolution, exactly as it
 * would without a pin. A fresh resolution always starts without a lock: a
 * changed configuration resolves `@latest` again, and a lock left in the
 * directory cannot leak into the one Ficus records. A timeout is not retried;
 * it fails the reconcile like any other install timeout.
 *
 * Returns the freshly resolved lock (read before the setup script runs), or
 * undefined when the pin was used or the lock could not be read.
 */
async function installManagedDevbox(
  client: SandboxClient,
  dir: string,
  workRoot: string,
  pinnedLock: string | undefined
): Promise<{ resolvedLock?: string; unrealizable: boolean }> {
  const lockPath = `${dir}/devbox.lock`
  const install = () =>
    run(client, withNixCacheMaintenance(`devbox install -c ${quote(dir)}`), workRoot, 'install_failed')
  if (pinnedLock !== undefined) {
    try {
      await write(client, lockPath, pinnedLock)
      await install()
      return { unrealizable: false }
    } catch (error) {
      if (error instanceof ToolchainAdapterError && error.code === 'timeout') throw error
      log.warn(`Pinned toolchain lock did not install in ${dir}; resolving afresh`, error)
    }
  }
  await run(client, `rm -f ${quote(lockPath)}`, workRoot, 'install_failed')
  await install()
  return { resolvedLock: await readResolvedLock(client, dir), unrealizable: pinnedLock !== undefined }
}

export async function reconcileRemoteToolchain(
  client: SandboxClient,
  dir: string,
  workRoot: string,
  request: ManagedToolchainRequest,
  trackSetupWork: <T>(operation: () => Promise<T>) => Promise<T> = (operation) => operation(),
  options: RemoteToolchainOptions = {}
): Promise<'unchanged' | 'applied' | 'cleared'> {
  if (!request.config || !request.fingerprint || !request.devboxJson) {
    return trackSetupWork(async () => {
      await run(client, `rm -f ${quote(`${dir}/.ready`)} ${quote(`${dir}/.installed`)}`, workRoot, 'activation_failed')
      await signalToolchainReady(client, false)
      return 'cleared' as const
    })
  }

  const config = request.config
  const fingerprint = request.fingerprint
  const devboxJson = request.devboxJson

  if ((await readMarker(client, dir)) === fingerprint) {
    await runReadiness(client, dir, workRoot, request, options)
    await signalToolchainReady(client, true, fingerprint)
    return 'unchanged'
  }

  // Resuming after an overload deferral: install and setup already finished
  // for this exact fingerprint, so only readiness and activation are left.
  // Never reinstall just because a readiness check was deferred.
  if (request.resumeAfterOverloadDeferral && (await readMarker(client, dir, '.installed')) === fingerprint) {
    return trackSetupWork(async () => {
      await runReadiness(client, dir, workRoot, request, options)
      await signalToolchainReady(client, true, fingerprint)
      await write(client, `${dir}/.ready`, `${fingerprint}\n`)
      return 'applied' as const
    })
  }

  return trackSetupWork(async () => {
    await run(client, `rm -f ${quote(`${dir}/.ready`)} ${quote(`${dir}/.installed`)}`, workRoot, 'activation_failed')
    await write(client, `${dir}/devbox.json`, devboxJson)
    if (config.setupScript) await write(client, `${dir}/setup.sh`, config.setupScript, '0700')
    else await run(client, `rm -f ${quote(`${dir}/setup.sh`)}`, workRoot, 'activation_failed')

    await request.reportStage('installing')
    const installed = await installManagedDevbox(client, dir, workRoot, await request.loadPinnedLock?.())
    if (config.setupScript) {
      await request.reportStage('running_setup')
      await run(client, `devbox run -c ${quote(dir)} -- bash ${quote(`${dir}/setup.sh`)}`, workRoot, 'setup_failed')
    }
    // Install and setup are done; a readiness retry after an overload deferral may resume here.
    await write(client, `${dir}/.installed`, `${fingerprint}\n`)
    try {
      await runReadiness(client, dir, workRoot, request, options)
      await signalToolchainReady(client, true, fingerprint)
      await write(client, `${dir}/.ready`, `${fingerprint}\n`)
    } catch (error) {
      // A retry after an overload deferral resumes past the install and has no
      // lock to report, so hand it to the provisioner with the failure.
      if (error instanceof ToolchainAdapterError && installed.resolvedLock !== undefined)
        error.resolvedLock = { lock: installed.resolvedLock, unrealizable: installed.unrealizable }
      throw error
    }
    if (installed.resolvedLock !== undefined && request.recordResolvedLock) {
      await request
        .recordResolvedLock(installed.resolvedLock, { unrealizable: installed.unrealizable })
        .catch((error: unknown) => log.warn(`Recording the resolved toolchain lock failed for ${dir}`, error))
    }
    return 'applied' as const
  })
}
