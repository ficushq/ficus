import type { RestartContext } from '@ficus/shared/restart-context'
import { BASH_HEARTBEAT_INTERVAL_MS, bashHeartbeatFrame } from '@ficus/shared/bash-heartbeat'
import { integrationWrapperPreamble, INTEGRATION_BIN_RELATIVE_PATH } from '@ficus/shared/integration-wrapper-path'
/**
 * Bash execution service.
 *
 * Runs commands inside the sandbox with optional preamble that mirrors
 * the Docker spawnHook behavior: source .ficus/.env and activate devbox.
 *
 * Returns a streaming response (SSE) with stdout/stderr chunks and exit code.
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'child_process'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { getWorkspace, getFicusEnvPath, rebaseLogicalRoot } from '../paths'
import { getDevboxShellEnv, refreshDevboxShellEnvIfDirty } from './devbox-env'
import vmDevboxRouting from './devbox-routing.sh' with { type: 'text' }
import { buildSandboxChildEnv } from './env'
import { readExecutorCommandIdentity } from './command-identity'
import { waitForDockerReady } from '../docker'
import { checkDevServerPort, DEV_SERVER_PORT_HELD_EXIT_CODE, devServerPort } from './dev-server-guard'
import { workloadKillMessage, type WorkloadCgroups } from './workload-cgroup'
import { LeftoverProcesses, linuxLeftoverBackend, requestOwnership } from './leftover-processes'
import {
  processSessionDriver,
  terminateOwnedSession,
  type ProcessIdentity,
  type ProcessSessionDriver,
} from './process-session'
import { BashInvocationRegistry, type BashInvocationLease, type BashInvocationRecord } from './bash-invocation-registry'

// Matches a `docker` (or `docker-compose`) invocation as a command token —
// at the start of the command or after a shell separator, optionally via sudo.
// Used to decide whether to wait for dockerd before running (see handleBash).
const DOCKER_INVOCATION = /(?:^|[\s;&|(])(?:sudo\s+)?docker(?:[-\s]|$)/

/** True if the command appears to invoke docker / docker-compose. */
export function commandUsesDocker(command: string): boolean {
  return DOCKER_INVOCATION.test(command)
}

/**
 * How long a command whose shell has exited may keep sending output. Normally the output ends with the
 * shell. A process it left running (a dev server, a file watcher) can hold the output open for as long
 * as it lives, and the command must not appear to run until its time limit because of that.
 */
export const EXIT_OUTPUT_GRACE_MS = 5_000

/** Told to the agent when {@link EXIT_OUTPUT_GRACE_MS} ended a command's output. */
export const OUTPUT_HELD_NOTICE =
  'Ficus: the command has ended, but a process it started is still running and holds its output open. ' +
  'What that process prints from now on is not shown; redirect it to a file to read it.'

export const DEFAULT_BASH_TIMEOUT_SECONDS = 180
export const MAX_BASH_TIMEOUT_SECONDS = 3_600

/** Internal callers may omit a timer; explicit invalid values use the public default. */
export function normalizeBashTimeoutSeconds(timeout?: number): number | undefined {
  if (timeout === undefined) return undefined
  if (!Number.isFinite(timeout) || timeout <= 0) return DEFAULT_BASH_TIMEOUT_SECONDS
  return Math.min(timeout, MAX_BASH_TIMEOUT_SECONDS)
}

interface BashRequest {
  command: string
  invocationId?: string
  cwd?: string
  env?: Record<string, string>
  timeoutSeconds?: number
  sourceEnv?: boolean
  activateDevbox?: boolean
  /**
   * The agent the command runs for (Core's agent id). Routes notices about
   * this agent's own background processes back to it, and attributes what the
   * command leaves running to it (leftover-processes.ts).
   */
  owner?: string
  /** The work stream the agent's command runs for, if any. */
  workStreamId?: string
  /** The flow attempt the agent's command runs for, if any. */
  attemptId?: number
  /** The slot claims the agent held when the command started, if any. */
  slotClaimIds?: string[]
}

export async function reconcileBashRecord(
  record: BashInvocationRecord,
  driver: ProcessSessionDriver = processSessionDriver
): Promise<void> {
  const recordedStartToken = record.startToken ?? (record.startTicks ? `linux:${record.startTicks}` : undefined)
  if (!record.pid || !recordedStartToken) throw new Error('prior invocation ownership is ambiguous')
  const current = await driver.readIdentity(record.pid)
  if (!record.pgid || !record.sid) {
    if (!current) return
    if (current.startToken !== recordedStartToken) throw new Error('prior starting invocation identity is ambiguous')
    driver.signal(record.pid, 'SIGKILL')
    if (!(await driver.waitForExit(record.pid, 5_000))) {
      throw new Error('prior starting invocation direct child survived cleanup')
    }
    return
  }
  if (!current) {
    await terminateOwnedSession(
      { pid: record.pid, pgid: record.pgid, sid: record.sid, startToken: recordedStartToken },
      driver
    )
    return
  }
  if (current.startToken !== recordedStartToken || current.pgid !== record.pgid || current.sid !== record.sid) {
    throw new Error('prior invocation process identity is ambiguous')
  }
  await terminateOwnedSession(
    { pid: record.pid, pgid: record.pgid, sid: record.sid, startToken: recordedStartToken },
    driver
  )
}

const bashInvocationRegistry = new BashInvocationRegistry({
  runtimeDir: join(process.env.FICUS_BOX_HOME ?? process.env.HOME ?? '/tmp', '.ficus/runtime/bash-invocations'),
  reconcile: reconcileBashRecord,
})

/**
 * Start requests that have not yet decided whether to spawn, by invocation id. `/bash/cancel`
 * arrives on its own connection and can overtake its start request while that request is still
 * waiting for Docker or for registry ownership, before any record exists. The registry alone
 * would answer "no remaining processes" and the start request could spawn afterwards; a cancel
 * therefore forbids the pending start and waits for its spawn decision before reporting.
 */
const pendingAdmissions = new Map<string, { cancel(): void; decided: Promise<void> }>()

export async function cancelBashInvocation(
  invocationId: string,
  reason?: string,
  registry: BashInvocationRegistryPort = bashInvocationRegistry,
  restart?: RestartContext
): Promise<{ remainingPids: [] }> {
  const pending = pendingAdmissions.get(invocationId)
  if (pending) {
    pending.cancel()
    await pending.decided
  }
  return registry.terminate(invocationId, reason, restart)
}

export async function reconcileBashInvocations() {
  return bashInvocationRegistry.reconcileAll()
}

export async function terminateAllBashInvocations(): Promise<void> {
  await bashInvocationRegistry.terminateAll()
}

/** Idle-exit gate: any bash invocation still starting/running/cancelling here. */
export function hasActiveBashInvocations(): boolean {
  return bashInvocationRegistry.hasActiveInvocations()
}

/**
 * Build a preamble script that mirrors the Docker spawnHook behavior:
 * 1. Source .ficus/.env for secrets/environment variables
 * 2. Activate devbox if devbox.json exists in workspace
 * 3. Normalize runtime environment for Nix Python and browser tooling
 */
// Deprioritize the workload relative to the sandbox-server so a command that
// saturates the box (an in-box build/benchmark pegging every CPU, or driving the
// box OOM) can never starve the server's /healthz probes — which is what got
// healthy boxes condemned + recreated mid-work (see box-health-under-load).
// On the machine-host runtime the server is an unprivileged `--user` systemd
// unit that can't negative-nice ITSELF, so we positive-nice the WORKLOAD instead
// (both ops are allowed unprivileged: raising own niceness and raising own
// oom_score_adj). Complements the Docker runtime's root-nices-the-server shield.
// Fail-open: any box lacking renice or a writable oom_score_adj still runs.
const WORKLOAD_DEPRIORITIZE =
  'renice 19 $$ >/dev/null 2>&1 || true\n' +
  // Guard the write with `[ -w ]` so a box without /proc (or a read-only
  // oom_score_adj) never even attempts the redirect — an unopened redirect
  // target prints a shell error that `2>/dev/null` cannot suppress.
  '[ -w /proc/$$/oom_score_adj ] && echo 500 >/proc/$$/oom_score_adj 2>/dev/null || true\n'

export function buildPreamble(opts: { sourceEnv: boolean; activateDevbox: boolean }): string {
  let preamble = WORKLOAD_DEPRIORITIZE

  if (opts.sourceEnv) {
    const envPath = getFicusEnvPath()
    preamble += `[ -f "${envPath}" ] && set -a && . "${envPath}" && set +a\n`
  }

  if (opts.activateDevbox) {
    // Use cached devbox shellenv output instead of running `devbox shellenv`
    // on every command. Running it live corrupts the container filesystem
    // in privileged k3d pods (causes /usr/bin to disappear).
    const shellEnv = getDevboxShellEnv()
    if (shellEnv) {
      preamble += shellEnv + '\n'
    }
  }

  if (process.env.FICUS_BOX_HOME && process.env.FICUS_DEVBOX_DIR) {
    preamble += vmDevboxRouting + '\n'
  }

  // Apply Ficus's runtime normalization after devbox activation so Nix Python
  // native wheels see Nix runtime libraries and browser tooling uses /tmp.
  preamble += '[ -f /opt/sandbox/runtime-env.sh ] && . /opt/sandbox/runtime-env.sh\n'

  const wrapperRoot = process.env.FICUS_BOX_HOME ? `${process.env.FICUS_BOX_HOME}/workspace` : getWorkspace()
  preamble += integrationWrapperPreamble(`${wrapperRoot}/${INTEGRATION_BIN_RELATIVE_PATH}`, opts.sourceEnv)
  return preamble
}

export interface BashAdmissionDependencies {
  processDriver: ProcessSessionDriver
  admissionTimeoutMs: number
  waitForAdmissionPoll(): Promise<void>
  /** Move the stopped process into its workload cgroup before it runs (workload-cgroup.ts). */
  placeWorkload?(pid: number): Promise<unknown>
}

/** The exit status reported for a command whose processes were killed for memory (128 + SIGKILL). */
export const MEMORY_KILL_EXIT_CODE = 137

let activeWorkloadCgroups: WorkloadCgroups | null = null
/** Installed once at server start when the unit delegates workload cgroups. */
export function setWorkloadCgroups(workloads: WorkloadCgroups | null): void {
  activeWorkloadCgroups = workloads
}
export function getWorkloadCgroups(): WorkloadCgroups | null {
  return activeWorkloadCgroups
}

/** What owned commands left running in this box, for attribution and cleanup. */
const leftoverProcesses = new LeftoverProcesses(linuxLeftoverBackend(() => activeWorkloadCgroups))
export function getLeftoverProcesses(): LeftoverProcesses {
  return leftoverProcesses
}

interface BashDependencies extends BashAdmissionDependencies {
  waitForDockerReady: typeof waitForDockerReady
  spawn(command: string, args: readonly string[], options: SpawnOptions): ChildProcess
  scheduleTimeout(callback: () => void, delayMs: number): () => void
  onSpawnDecision?: (decision: 'cancelled' | 'spawn') => void
  /** Release the server request reservation once registry ownership or no-spawn cleanup is proven. */
  onAdmissionFenced?: () => void
  workloads(): WorkloadCgroups | null
  leftovers(): LeftoverProcesses
  /**
   * A refusal message when the command would start a second dev server on a
   * held port. Synchronously undefined for every other command, so admission
   * stays synchronous for them.
   */
  checkDevServerPort(command: string): Promise<string | undefined> | undefined
  /** How often the stream sends a heartbeat (`@ficus/shared/bash-heartbeat`); 0 sends none. */
  heartbeatIntervalMs: number
}

/** `EXECUTOR_BASH_HEARTBEAT_MS` is for tests: a shorter interval, or 0 to act like an older box server. */
function heartbeatIntervalFromEnv(raw = process.env.EXECUTOR_BASH_HEARTBEAT_MS): number {
  return raw && /^\d+$/.test(raw) ? Number(raw) : BASH_HEARTBEAT_INTERVAL_MS
}

const defaultBashDependencies: BashDependencies = {
  waitForDockerReady,
  processDriver: processSessionDriver,
  admissionTimeoutMs: 5_000,
  waitForAdmissionPoll: () => new Promise((resolve) => setTimeout(resolve, 10)),
  spawn,
  workloads: () => activeWorkloadCgroups,
  leftovers: () => leftoverProcesses,
  checkDevServerPort: (command) => (devServerPort(command) === undefined ? undefined : checkDevServerPort(command)),
  scheduleTimeout(callback, delayMs) {
    const timer = setTimeout(callback, delayMs)
    return () => clearTimeout(timer)
  },
  heartbeatIntervalMs: heartbeatIntervalFromEnv(),
}

function sameProcessIdentity(left: ProcessIdentity, right: ProcessIdentity): boolean {
  return (
    left.pid === right.pid && left.pgid === right.pgid && left.sid === right.sid && left.startToken === right.startToken
  )
}

function stoppedIdentityMatches(current: ProcessIdentity | undefined, observed: ProcessIdentity): boolean {
  return Boolean(current && sameProcessIdentity(current, observed) && (current.state === 'T' || current.state === 't'))
}

async function bounded<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded deadline`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

class BashAdmissionError extends Error {
  constructor(
    message: string,
    readonly ownedObservation?: ProcessIdentity
  ) {
    super(message)
  }
}

export function stoppedBashArguments(command: string): string[] {
  return ['-c', 'kill -STOP $$; exec "$@"', '--', 'bash', '-c', command]
}

export async function admitStoppedProcess(
  proc: { pid?: number },
  lease: BashInvocationLease,
  dependencies: BashAdmissionDependencies,
  exited: Promise<number | null>
): Promise<ProcessIdentity> {
  const started = Date.now()
  let pinnedStartToken: string | undefined
  let ownedObservation: ProcessIdentity | undefined
  while (Date.now() - started < dependencies.admissionTimeoutMs) {
    const observed = await dependencies.processDriver.readIdentity(proc.pid!)
    if (observed) {
      if (observed.pid !== proc.pid || observed.pid <= 1) {
        throw new BashAdmissionError('spawned bash admission PID changed', ownedObservation)
      }
      if (pinnedStartToken === undefined) {
        pinnedStartToken = observed.startToken
        ownedObservation = observed
        await lease.markStarting({ pid: observed.pid, startToken: observed.startToken })
      } else if (observed.startToken !== pinnedStartToken) {
        throw new BashAdmissionError('spawned bash admission start token changed', ownedObservation)
      }
      if (
        observed.pid === observed.pgid &&
        observed.pid === observed.sid &&
        observed.pid > 1 &&
        (observed.state === 'T' || observed.state === 't')
      ) {
        await lease.markRunning({
          pid: observed.pid,
          pgid: observed.pgid,
          sid: observed.sid,
          startToken: observed.startToken,
        })
        // Still stopped: nothing it starts can be left behind in the server's cgroup.
        await dependencies.placeWorkload?.(observed.pid)
        const confirmed = await dependencies.processDriver.readIdentity(observed.pid)
        if (!stoppedIdentityMatches(confirmed, observed)) {
          throw new BashAdmissionError('spawned bash identity changed before CONT', observed)
        }
        dependencies.processDriver.signal(-observed.pgid, 'SIGCONT')
        return observed
      }
    }
    const turn = await Promise.race([
      exited.then(() => 'exit' as const),
      dependencies.waitForAdmissionPoll().then(() => 'poll' as const),
    ])
    if (turn === 'exit') {
      throw new BashAdmissionError('spawned bash exited before stopped-session admission', ownedObservation)
    }
  }
  throw new BashAdmissionError('spawned bash stopped-session admission exceeded deadline', ownedObservation)
}

async function cleanupUnadmittedProcess(
  proc: ChildProcess,
  dependencies: BashDependencies,
  observation: ProcessIdentity | undefined,
  exited: Promise<number | null>
): Promise<void> {
  if (observation) {
    const current = await dependencies.processDriver.readIdentity(observation.pid)
    if (current && !sameProcessIdentity(current, observation)) {
      throw new Error('unadmitted bash identity changed before cleanup')
    }
    if (current) {
      if (
        observation.pid === proc.pid &&
        observation.pid === observation.pgid &&
        observation.pid === observation.sid &&
        observation.pid > 1
      )
        dependencies.processDriver.signal(-observation.pgid, 'SIGKILL')
      else proc.kill('SIGKILL')
    }
  } else proc.kill('SIGKILL')
  await bounded(exited, dependencies.admissionTimeoutMs, 'unadmitted bash join')
  if (observation?.sid && observation.sid > 1) {
    const survivors = await dependencies.processDriver.scanSessionIdentities(observation.sid)
    if (survivors.length) throw new Error('unadmitted bash session survived cleanup')
  }
}

type BashInvocationRegistryPort = Pick<BashInvocationRegistry, 'acquire' | 'terminate'>

export function handleBash(
  req: BashRequest,
  registry: BashInvocationRegistryPort = bashInvocationRegistry,
  dependencyOverrides: Partial<BashDependencies> = {}
): Response {
  const dependencies = { ...defaultBashDependencies, ...dependencyOverrides }
  // On a VM box, a logical cwd (/private, /workspace/<squadId>) is rebased onto
  // the box HOME layout; identity on k8s/docker (FICUS_BOX_HOME unset).
  const cwd = rebaseLogicalRoot(req.cwd || getWorkspace())
  const sourceEnv = req.sourceEnv !== false
  const activateDevbox = req.activateDevbox !== false

  refreshDevboxShellEnvIfDirty()
  const preamble = buildPreamble({ sourceEnv, activateDevbox })
  const fullCommand = preamble + req.command
  const invocationId = req.invocationId ?? randomUUID()
  const ownership = requestOwnership(req)
  const owner = ownership?.agentId
  let activeProcess: ChildProcess | undefined
  let activeLease: BashInvocationLease | undefined
  let initialized: Promise<void> = Promise.resolve()
  let admitted = false
  let cancellation: Promise<void> | undefined
  let admissionFenceSettled = false
  const settleAdmissionFence = () => {
    if (admissionFenceSettled) return
    admissionFenceSettled = true
    dependencies.onAdmissionFenced?.()
  }
  // A /bash/cancel for this invocation that overtook this request (see pendingAdmissions).
  let cancelRequested = false
  // The caller is gone. Tracked here because the controller's desiredSize is also 0
  // while a heartbeat is waiting to be read.
  let streamCancelled = false
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let admitting = false
  const spawnDecision = Promise.withResolvers<void>()
  const pendingAdmission = {
    cancel() {
      cancelRequested = true
      // Before ownership is requested the flag alone forbids the spawn; nothing to wait for.
      if (!admitting) decideSpawn()
    },
    decided: spawnDecision.promise,
  }
  const decideSpawn = () => {
    spawnDecision.resolve()
    if (pendingAdmissions.get(invocationId) === pendingAdmission) pendingAdmissions.delete(invocationId)
  }
  pendingAdmissions.set(invocationId, pendingAdmission)

  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      let closed = false

      const send = (data: Record<string, unknown>) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`))
        } catch {
          // Controller may be closed externally (client disconnect, idleTimeout)
          closed = true
          streamCancelled = true
          clearInterval(heartbeat)
        }
      }
      const callerLeft = () => streamCancelled || controller.desiredSize === null

      // From the start, so that Core knows at once that this box sends them.
      if (dependencies.heartbeatIntervalMs > 0) {
        const beat = () => {
          try {
            controller.enqueue(encoder.encode(bashHeartbeatFrame(dependencies.heartbeatIntervalMs)))
          } catch {
            streamCancelled = true
            clearInterval(heartbeat)
          }
        }
        heartbeat = setInterval(beat, dependencies.heartbeatIntervalMs)
        beat()
      }

      const done = () => {
        if (closed) return
        closed = true
        clearInterval(heartbeat)
        try {
          controller.close()
        } catch {
          // Already cancelled by the client (disconnect or /bash/cancel overtaking it)
        }
      }

      // Do not return the admission promise from start(): Web Streams defer the
      // underlying cancel callback until that promise settles, which can strand
      // the server request reservation behind an unbounded readiness wait.
      void (async () => {
        // The squad box reports pod-ready before dockerd finishes cold-start, so
        // the first docker command can land before the daemon is up. Wait for it
        // here (no-op on agent boxes); if it never comes up, fall through and let
        // docker emit its own error.
        if (commandUsesDocker(req.command)) {
          try {
            await dependencies.waitForDockerReady()
          } catch (error) {
            settleAdmissionFence()
            send({
              error: `Failed to start bash invocation: ${error instanceof Error ? error.message : String(error)}`,
              exitCode: 127,
            })
            done()
            return
          }
        }

        // Observe transport cancellation before acquiring ownership so a
        // disconnected caller can never spawn.
        if (callerLeft() || cancelRequested) {
          dependencies.onSpawnDecision?.('cancelled')
          settleAdmissionFence()
          done()
          return
        }
        // A second copy of a dev server on a port this box already holds is
        // refused before anything spawns (dev-server-guard.ts).
        const portCheck = dependencies.checkDevServerPort(req.command)
        const refusal = portCheck ? await portCheck.catch(() => undefined) : undefined
        if (refusal) {
          settleAdmissionFence()
          send({ error: refusal, exitCode: DEV_SERVER_PORT_HELD_EXIT_CODE })
          done()
          return
        }
        admitting = true
        const workloads = dependencies.workloads()
        const leftovers = dependencies.leftovers()
        let placedInLeaf = false

        let proc: ChildProcess
        let lease: BashInvocationLease | undefined
        let exited: Promise<number | null> | undefined
        let cancelTimer: (() => void) | undefined
        let shellExited = false
        let outputHeld = false
        try {
          const commandDigest = createHash('sha256')
            .update(JSON.stringify({ command: fullCommand, cwd, sourceEnv, activateDevbox }))
            .digest('hex')
          lease = await registry.acquire(invocationId, commandDigest)
          // acquire() has populated the registry's active map. From here onward
          // that map, rather than the request reservation, blocks idle exit.
          settleAdmissionFence()
          if (callerLeft() || cancelRequested) {
            await lease.complete('failed')
            dependencies.onSpawnDecision?.('cancelled')
            done()
            return
          }
          dependencies.onSpawnDecision?.('spawn')
          const commandIdentity = readExecutorCommandIdentity(process.env)
          const bashArgs = stoppedBashArguments(fullCommand)
          const childEnv = buildSandboxChildEnv(process.env, req.env)
          if (commandIdentity) {
            childEnv.HOME = commandIdentity.home
            childEnv.USER = commandIdentity.user
            childEnv.LOGNAME = commandIdentity.user
            childEnv.DOCKER_HOST = 'unix:///run/ficus-docker/docker.sock'
          }
          proc = dependencies.spawn(
            commandIdentity ? 'su-exec' : 'bash',
            commandIdentity ? [commandIdentity.user, 'bash', ...bashArgs] : bashArgs,
            {
              // su-exec replaces itself, preserving the proven stopped PID.
              cwd,
              env: childEnv,
              detached: process.platform !== 'win32',
            }
          )
          activeProcess = proc
          activeLease = lease
          proc.once('error', () => {
            /* close/exited drives bounded admission cleanup and reporting */
          })
          proc.stdout?.on('data', (chunk: Buffer) => {
            send({ stdout: chunk.toString('base64') })
          })
          proc.stderr?.on('data', (chunk: Buffer) => {
            send({ stderr: chunk.toString('base64') })
          })
          // `close` waits for every process holding the output, `exit` only for the shell. The output
          // stays piped and is discarded afterwards, so what holds it neither blocks nor gets SIGPIPE.
          exited = new Promise((resolve) => {
            proc.once('close', resolve)
            proc.once('exit', (code) => {
              shellExited = true
              // The command met its time limit; only its output is still open.
              cancelTimer?.()
              const cancelGrace = dependencies.scheduleTimeout(() => {
                outputHeld = true
                resolve(code)
              }, EXIT_OUTPUT_GRACE_MS)
              proc.once('close', cancelGrace)
            })
          })
          const admission = workloads
            ? {
                ...dependencies,
                placeWorkload: async (pid: number) => {
                  placedInLeaf = await workloads.place(pid, invocationId, req.command, owner)
                  return placedInLeaf
                },
              }
            : dependencies
          initialized = admitStoppedProcess(proc, lease, admission, exited).then(async (identity) => {
            admitted = true
            leftovers.record(invocationId, ownership, req.command, identity, placedInLeaf)
            send({
              invocation: {
                id: invocationId,
                generation: lease!.generation,
                pid: identity.pid,
                pgid: identity.pgid,
                sid: identity.sid,
                commandDigest,
                startedAt: new Date().toISOString(),
              },
            })
            // This agent's earlier commands' background processes killed for
            // memory since its last command: say so before this command's output.
            const notices = (await workloads?.takeNotices(owner).catch(() => [])) ?? []
            for (const notice of notices) send({ stderr: Buffer.from(`${notice}\n`).toString('base64') })
          })
          await initialized
        } catch (error) {
          const failures: unknown[] = [error]
          if (activeProcess && exited) {
            try {
              await cleanupUnadmittedProcess(
                activeProcess,
                dependencies,
                error instanceof BashAdmissionError ? error.ownedObservation : undefined,
                exited
              )
            } catch (cleanupError) {
              failures.push(cleanupError)
            }
          }
          if (failures.length === 1) {
            try {
              await lease?.complete('failed')
            } catch (completionError) {
              failures.push(completionError)
            }
          }
          settleAdmissionFence()
          const primary = failures[0] instanceof Error ? failures[0].message : String(failures[0])
          if (failures.length === 1) send({ error: `Failed to start bash invocation: ${primary}`, exitCode: 127 })
          else send({ error: `Bash admission cleanup could not be proven: ${primary}` })
          done()
          return
        }

        const processExited = exited!

        // Timeout handling. Settlement is delayed until the entire owned session
        // has been terminated and verified empty; a caller can therefore safely
        // retry only after receiving the terminal SSE event.
        let terminating = false
        const timeoutSeconds = normalizeBashTimeoutSeconds(req.timeoutSeconds)
        if (timeoutSeconds !== undefined && !shellExited) {
          cancelTimer = dependencies.scheduleTimeout(() => {
            terminating = true
            void initialized
              .then(() => registry.terminate(invocationId, 'timeout'))
              .then(async () => {
                await lease!.complete('terminated')
                send({ error: `Command timed out after ${timeoutSeconds}s`, exitCode: 124 })
                done()
              })
              .catch((error) => {
                // Deliberately omit a terminal exit code: cleanup-unproven must
                // fail closed and cannot authorize a retry generation.
                send({ error: `Command cleanup could not be proven: ${error.message}` })
                done()
              })
          }, timeoutSeconds * 1000)
        }

        void processExited.then(async (code) => {
          cancelTimer?.()
          // What it started and left running is a leftover from now on. Marked
          // synchronously; the check that forgets a command that left nothing
          // (one leaf read or session scan) runs beside the reply, never delaying it.
          void leftovers.detach(invocationId)
          refreshDevboxShellEnvIfDirty()
          // Always taken (it also hands later kills of this leaf to the notices);
          // only a failed command is explained by it.
          const kills = await workloads?.takeInvocationKills(invocationId).catch(() => undefined)
          const killMessage = code !== 0 && kills ? workloadKillMessage(kills) : undefined
          if (!terminating) {
            if (outputHeld) send({ stderr: Buffer.from(`${OUTPUT_HELD_NOTICE}\n`).toString('base64') })
            void initialized
              .then(() => lease!.complete(code === 0 ? 'success' : 'failed'))
              .then(() => {
                if (killMessage) send({ error: killMessage, exitCode: MEMORY_KILL_EXIT_CODE })
                else send({ exitCode: code ?? 1 })
                done()
              })
              .catch((error) => {
                send({ error: `Bash invocation initialization failed: ${error.message}` })
                done()
              })
          }
        })

        proc.on('error', (err) => {
          cancelTimer?.()
          // Same root bug as the spawn catch above: a process 'error' (the common
          // async spawn failure — ENOENT etc.) closes the stream with no exitCode.
          // Carry an explicit 127 so the client sees a failure, not success.
          void initialized
            .finally(() => lease!.complete('failed'))
            .then(() => {
              send({ error: `Process error: ${err.message}`, exitCode: 127 })
              done()
            })
            .catch(() => {
              send({ error: `Process error: ${err.message}`, exitCode: 127 })
              done()
            })
        })
      })()
        .catch((error) => {
          settleAdmissionFence()
          send({
            error: `Failed to start bash invocation: ${error instanceof Error ? error.message : String(error)}`,
            exitCode: 127,
          })
          done()
        })
        // Admission is the whole of this task: by now the command never spawned, or it
        // spawned and its ownership is recorded, so a waiting cancel can terminate it.
        .finally(decideSpawn)
    },
    cancel() {
      streamCancelled = true
      clearInterval(heartbeat)
      // Cancellation may arrive before Docker readiness, registry acquisition,
      // or process creation. Always release the transferred request reservation.
      settleAdmissionFence()
      if (!activeProcess || !activeLease) return
      if (!admitted) {
        activeProcess.kill('SIGKILL')
        cancellation ??= initialized.catch(() => undefined)
      } else {
        // The stream's cancel handler runs on client disconnect; a rejection
        // here is an unhandled rejection that KILLS the whole box server (Bun
        // treats them as fatal), which then resets every other client — the
        // 2026-08-26 crash-feedback loop. Terminate failure means cleanup is
        // unproven: leave the record for reconcile/quarantine and log.
        cancellation ??= registry
          .terminate(invocationId, 'transport-loss')
          .then(() => activeLease!.complete('terminated'))
          .catch((error) => {
            console.error(`[sandbox] cancel cleanup unproven for ${invocationId}: ${error?.message ?? error}`)
          })
      }
      return cancellation
    },
  })

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    },
  })
}
