/**
 * Why a managed local app stopped, and whether it ran in its own memory group.
 *
 * The launcher (local-deployment-process-supervisor.ts) writes both facts to
 * small files in the app's directory on the box:
 *   - `memoryGroup`: `isolated`, or `unavailable<TAB><reason>`;
 *   - `stopRecord`: `key=value` lines (`reason`, `exitCode`, `request`,
 *     `forced`, `grace`, `at`) written once the app has ended.
 * Core reads them back (the start and stop commands print them with a marker,
 * and a crashed app's are read when its session is found gone) and stores the
 * result on the deployment, so every place that shows the app's status shows it.
 */
import type { LocalDeploymentLastStop, LocalDeploymentMemoryGroup, LocalDeploymentStopReason } from '@ficus/shared'

/** Seconds between SIGTERM and SIGKILL when Ficus stops or restarts an app. */
export const LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS = 30

/** What Ficus asked for when it stopped a session; the launcher records it as `request`. */
export type SandboxStopRequest = 'sandbox-stop' | 'sandbox-restart' | 'migration'
export type LocalDeploymentStopRequest =
  'manual-stop' | 'restart' | 'health-check-restart' | 'archive' | SandboxStopRequest

/** Launcher file names, in the app's directory on the box. */
export const STOP_REQUEST_FILE = 'stopRequest'
export const STOP_RECORD_FILE = 'stopRecord'
export const MEMORY_GROUP_FILE = 'memoryGroup'
export const MEMORY_BASELINE_FILE = 'memoryBaseline'

/** Output markers of the box commands that print these files. */
export const STOP_RECORD_MARKER = 'FICUS_STOP_RECORD'
export const MEMORY_GROUP_MARKER = 'FICUS_MEMORY_GROUP'

const REQUEST_REASONS: Record<LocalDeploymentStopRequest, LocalDeploymentStopReason> = {
  'manual-stop': 'manual_stop',
  restart: 'restart',
  'health-check-restart': 'health_check_restart',
  archive: 'archived',
  migration: 'migration',
  'sandbox-stop': 'sandbox_stop',
  'sandbox-restart': 'sandbox_restart',
}

const SIGNAL_NAMES: Record<number, string> = { 1: 'SIGHUP', 2: 'SIGINT', 9: 'SIGKILL', 15: 'SIGTERM' }

export function stopReasonForRequest(request: LocalDeploymentStopRequest): LocalDeploymentStopReason {
  return REQUEST_REASONS[request]
}

/** The launcher's stop record as printed by a box command, or null when none was printed. */
export function parseStopRecordOutput(output: string): Record<string, string> | null {
  const fields: Record<string, string> = {}
  let found = false
  for (const line of output.split('\n')) {
    if (!line.startsWith(`${STOP_RECORD_MARKER} `)) continue
    const entry = line.slice(STOP_RECORD_MARKER.length + 1)
    const separator = entry.indexOf('=')
    if (separator <= 0) continue
    fields[entry.slice(0, separator)] = entry.slice(separator + 1).trim()
    found = true
  }
  return found ? fields : null
}

/** The memory group state as printed by a box command, or null when the launcher has not reported one. */
export function parseMemoryGroupOutput(output: string): LocalDeploymentMemoryGroup | null {
  const line = output.split('\n').find((candidate) => candidate.startsWith(`${MEMORY_GROUP_MARKER} `))
  if (!line) return null
  const [state, ...rest] = line.slice(MEMORY_GROUP_MARKER.length + 1).split('\t')
  if (state?.trim() === 'isolated') return { state: 'isolated', detail: null }
  if (state?.trim() === 'unavailable') {
    const reason = rest.join('\t').trim().slice(0, 500)
    return { state: 'unavailable', detail: reason || 'the memory group could not be set up' }
  }
  return null
}

function signalDescription(exitCode: number | null): string {
  if (exitCode === null || exitCode <= 128) return 'a signal'
  const signal = exitCode - 128
  return SIGNAL_NAMES[signal] ? `${SIGNAL_NAMES[signal]} (signal ${signal})` : `signal ${signal}`
}

/**
 * The stop to store for a launcher record. A stop the record names no Ficus
 * request for is reported as a signal from elsewhere, never as a Ficus stop.
 * `fallback.request` (what this caller asked for) is used only for a record
 * this version cannot read.
 */
export function lastStopFromRecord(
  fields: Record<string, string>,
  fallback: { request?: LocalDeploymentStopRequest; at?: Date } = {}
): LocalDeploymentLastStop {
  const parsedExit = Number.parseInt(fields.exitCode ?? '', 10)
  const exitCode = Number.isSafeInteger(parsedExit) ? parsedExit : null
  const parsedAt = fields.at ? new Date(fields.at) : null
  const at = (parsedAt && !Number.isNaN(parsedAt.getTime()) ? parsedAt : (fallback.at ?? new Date())).toISOString()
  const forced = fields.forced === '1'
  const parsedGrace = Number.parseInt(fields.grace ?? '', 10)
  const grace = Number.isSafeInteger(parsedGrace) ? parsedGrace : LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS
  switch (fields.reason) {
    case 'oom-kernel':
      return {
        reason: 'oom_kernel',
        detail: 'Killed by the kernel OOM killer: the box reached its memory limit.',
        exitCode,
        at,
      }
    case 'oom-systemd': // Older launchers used pressure alone.
    case 'oom-systemd-inferred':
    case 'oom-systemd-confirmed':
      return {
        reason: 'oom_systemd',
        detail:
          fields.reason === 'oom-systemd-confirmed'
            ? 'Killed by systemd-oomd: the memory group recorded a kill.'
            : 'Possible systemd-oomd kill: inferred from memory pressure because the kill count was unavailable.',
        exitCode,
        at,
      }
    case 'signal':
      return {
        reason: 'signal',
        detail: `Ended by ${signalDescription(exitCode)}, sent from outside Ficus; no memory kill was recorded for its memory group.`,
        exitCode,
        at,
      }
    case 'exited':
      return {
        reason: 'exited',
        detail:
          exitCode === 0
            ? 'The app exited on its own (status 0).'
            : `The app exited on its own with status ${exitCode ?? 'unknown'}.`,
        exitCode,
        at,
      }
    case 'stopped':
    case 'stopped-unrequested': {
      const ending = forced
        ? `It did not exit within ${grace} ${grace === 1 ? 'second' : 'seconds'} of SIGTERM, so it was force-killed.`
        : 'It exited after SIGTERM.'
      // Ficus always writes its request before it signals the launcher. A stop
      // without one came from elsewhere: never report it as a Ficus action.
      if (fields.reason === 'stopped' && isStopRequest(fields.request)) {
        return {
          reason: stopReasonForRequest(fields.request),
          detail: `${requestSentence(fields.request)} ${ending}`,
          exitCode,
          at,
        }
      }
      const signal = /^[A-Z]{2,8}$/.test(fields.signal ?? '') ? `SIG${fields.signal}` : 'a signal'
      return {
        reason: 'signal',
        detail: `Its launcher received ${signal}, which Ficus did not send (for example tmux kill-server, or the box stopping), and stopped the app. ${ending}`,
        exitCode,
        at,
      }
    }
    default:
      // A record this version does not know: only a stop this caller made is certain.
      if (fallback.request) return requestedStop(fallback.request, fallback.at)
      return {
        reason: 'session_lost',
        detail: 'The app ended, but its launcher left a record Ficus could not read.',
        exitCode,
        at,
      }
  }
}

/** A stop Ficus requested, before (or without) the launcher's own record. */
export class LocalDeploymentCleanupUnverifiedError extends Error {
  constructor() {
    super(
      "Managed app cleanup unverified: Ficus could not confirm that the app's process exited. Retry once its box is reachable. If you have confirmed the process is gone, release the app with force (ficus deploy local stop or archive --force)."
    )
  }
}

export function cleanupUnverifiedStop(): LocalDeploymentLastStop {
  return {
    reason: 'cleanup_unverified',
    detail:
      'Ficus recorded the stop request but could not verify that the owned app exited. Retry cleanup before archiving or restarting.',
    exitCode: null,
    at: new Date().toISOString(),
  }
}

export function requestedStop(request: LocalDeploymentStopRequest, at: Date = new Date()): LocalDeploymentLastStop {
  return {
    reason: stopReasonForRequest(request),
    detail: requestSentence(request),
    exitCode: null,
    at: at.toISOString(),
  }
}

/** A session found gone with no record from its launcher. */
/** A run whose runtime was rebooted, recreated or replaced since it was dispatched. */
export function runtimeReplacedStop(at: Date = new Date()): LocalDeploymentLastStop {
  return {
    reason: 'session_lost',
    detail:
      "The app's box was restarted or replaced after the app was launched, so the app ended with it; nothing recorded how.",
    exitCode: null,
    at: at.toISOString(),
  }
}

/** An operator released a run whose exit Ficus could not verify. */
export function cleanupReleasedStop(
  request: 'manual-stop' | 'archive',
  at: Date = new Date()
): LocalDeploymentLastStop {
  return {
    reason: 'cleanup_released',
    detail: `An operator released this app (${request === 'archive' ? 'archive' : 'stop'} with force) without proof that its process exited. Ficus no longer tracks that process.`,
    exitCode: null,
    at: at.toISOString(),
  }
}

export function lostSessionStop(at: Date = new Date()): LocalDeploymentLastStop {
  return {
    reason: 'session_lost',
    detail:
      'The app and its launcher ended together without recording why: they were killed at once (for example by a memory kill outside its memory group, or a box restart). The time is when Ficus found it gone.',
    exitCode: null,
    at: at.toISOString(),
  }
}

function isStopRequest(value: string | undefined): value is LocalDeploymentStopRequest {
  return value !== undefined && Object.hasOwn(REQUEST_REASONS, value)
}

function requestSentence(request: LocalDeploymentStopRequest | undefined): string {
  switch (request) {
    case 'restart':
      return 'Restarted on request.'
    case 'health-check-restart':
      return 'Restarted by Ficus because it stopped answering its health check.'
    case 'archive':
      return 'Stopped because the app was archived.'
    case 'sandbox-stop':
      return 'Stopped because its sandbox was stopped.'
    case 'sandbox-restart':
      return 'Stopped to restart its sandbox.'
    case 'migration':
      return 'Stopped to move its box to another machine.'
    default:
      return 'Stopped on request.'
  }
}

/** One automatic restart the health poller is holding off because the app's box is overloaded. */
export interface LocalDeploymentRestartDeferral {
  deferral: number
  maxDeferrals: number
  retryAfterMs: number
}

/** The note a deferral puts in front of the last stop's sentence; {@link withoutRestartDeferral} removes it. */
const RESTART_DEFERRAL_NOTE = /^Restart deferred: box overloaded \(deferral \d+ of \d+\)[^.]*\. ?/

function restartDeferralSentence(deferral: LocalDeploymentRestartDeferral): string {
  const seconds = Math.max(1, Math.round(deferral.retryAfterMs / 1000))
  const wait = seconds < 120 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`
  return `Restart deferred: box overloaded (deferral ${deferral.deferral} of ${deferral.maxDeferrals}); next try in about ${wait}.`
}

/**
 * The last stop while an automatic restart is deferred for overload. The
 * deferral is a note in front of the recorded stop's sentence, so the real
 * cause (often a memory kill) keeps its reason, exit status and time. An app
 * with no recorded stop gets a `restart_deferred` entry that only carries the
 * note. `status` words that entry; `at` is when the deferral was decided.
 */
export function withRestartDeferral(
  stop: LocalDeploymentLastStop | null,
  deferral: LocalDeploymentRestartDeferral,
  status: string,
  at: Date = new Date()
): LocalDeploymentLastStop {
  const base = withoutRestartDeferral(stop)
  const note = restartDeferralSentence(deferral)
  if (base) return { ...base, detail: base.detail ? `${note} ${base.detail}` : note }
  const state =
    status === 'crashed'
      ? 'Its session is gone, and how it ended was not recorded.'
      : 'No stop was recorded; it is not answering its health check.'
  return { reason: 'restart_deferred', detail: `${note} ${state}`, exitCode: null, at: at.toISOString() }
}

/** The last stop without a restart deferral note: the recorded stop as it was, or null for a note-only entry. */
export function withoutRestartDeferral(
  stop: LocalDeploymentLastStop | null | undefined
): LocalDeploymentLastStop | null {
  if (!stop || stop.reason === 'restart_deferred') return null
  const detail = stop.detail.replace(RESTART_DEFERRAL_NOTE, '')
  return detail === stop.detail ? stop : { ...stop, detail }
}

/** Whether the last stop carries a restart deferral note. */
export function hasRestartDeferral(stop: LocalDeploymentLastStop | null | undefined): boolean {
  return !!stop && (stop.reason === 'restart_deferred' || RESTART_DEFERRAL_NOTE.test(stop.detail))
}

/** Columns of `local_deployments` that hold a {@link LocalDeploymentLastStop}. */
export function lastStopColumns(stop: LocalDeploymentLastStop) {
  return {
    lastStopReason: stop.reason,
    lastStopDetail: stop.detail,
    lastExitCode: stop.exitCode,
    lastStoppedAt: new Date(stop.at),
  }
}

/** Columns of `local_deployments` that hold a {@link LocalDeploymentMemoryGroup}. */
export function memoryGroupColumns(group: LocalDeploymentMemoryGroup) {
  return { memoryGroup: group.state, memoryGroupDetail: group.detail }
}
