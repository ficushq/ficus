import type { SandboxClient, BashResponse } from '../sandbox/client/http-client'
import type { ISandboxManager } from '../sandbox'
import { getSandboxManager } from '../sandbox'
import { loadLaunchPathLines, recordLaunchPathCommand, runWithLaunchPath } from '../sandbox/launch-path'
import type { LocalDeploymentLastStop, LocalDeploymentMemoryGroup } from '@ficus/shared'
import {
  FICUS_TMUX_SOCKET,
  TMUX_UNREACHABLE_EXIT_CODE,
  TmuxServerUnreachableError,
  tmuxShellFunctions,
  tmuxUnreachableFromOutput,
} from '../sandbox/tmux'
import { resolveWorkspaceLayout } from '../sandbox/workspace-layout'
import { WORKSPACE_DOT_DIR } from '../workspace/dot-dir'
import { localDeploymentBrowserPath } from './local-deployment-auth'
import {
  buildResolveAttachedLogPathCommand,
  buildStreamAttachedLogCommand,
  LocalDeploymentLogPathOutsideWorkspaceError,
  parseResolveAttachedLogPathOutput,
  shellQuote,
} from './local-deployment-log-path'
import { getHostedAppsDomain } from './local-deployment-service'
import { TMUX_SERVER_WORKLOAD_LEAF, WORKLOAD_DIR_ENV, WORKLOAD_LEAF_SHELL_FUNCTIONS } from '../sandbox/workload-leaf'
import {
  LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS,
  LocalDeploymentCleanupUnverifiedError,
  MEMORY_BASELINE_FILE,
  MEMORY_GROUP_FILE,
  MEMORY_GROUP_MARKER,
  STOP_RECORD_FILE,
  STOP_RECORD_MARKER,
  STOP_REQUEST_FILE,
  lastStopFromRecord,
  parseMemoryGroupOutput,
  parseStopRecordOutput,
  requestedStop,
  runtimeReplacedStop,
  type LocalDeploymentStopRequest,
} from './local-deployment-stop-reason'

/** The executor reported a terminal, nonzero launch exit (not a lost stream). */
export class LocalDeploymentLaunchFailedError extends Error {
  constructor() {
    super('Managed app launch failed; verify the command/runtime and startup logs.')
  }
}

export interface StartManagedLocalDeploymentArgs {
  localDeploymentId: string
  sandboxId: string
  command: string
  cwd?: string | null
  port: number
  /** Durable generation allocated by Core before invoking the executor. */
  runId?: string
  /** The runtime incarnation Core bound the generation to; launch refuses any other. */
  runtimeIdentity?: string | null
  /** Legacy callers only. Owned generations never use a saved tmux handle. */
  processId?: string
  /** Why a still-running session is being replaced; recorded with its stop. Default `restart`. */
  stopRequest?: LocalDeploymentStopRequest
}

export interface StartManagedLocalDeploymentResult {
  processId: string
  /** The new launch's memory group; null or absent when its launcher did not report one in time. */
  memoryGroup?: LocalDeploymentMemoryGroup | null
  /** How the previous run ended (stopped by this start, or earlier); null or absent when nothing is known. */
  previousStop?: LocalDeploymentLastStop | null
}

export interface ManagedLocalDeploymentRun {
  localDeploymentId: string
  runId: string
  /**
   * Hash of the runtime incarnation (boot and init process) the run was
   * dispatched into, read before dispatch. A different incarnation proves the
   * run's processes are gone. Null when the runtime could not report one.
   */
  runtimeIdentity?: string | null
}

export class LocalDeploymentLaunchUnverifiedError extends Error {
  constructor() {
    super(
      'Managed app launch outcome is unverified. Check this deployment before retrying; Ficus will not launch a duplicate.'
    )
  }
}

export function ownedLocalDeploymentSessionName({ localDeploymentId, runId }: ManagedLocalDeploymentRun): string {
  if (![localDeploymentId, runId].every((id) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)))
    throw new Error('Invalid managed app identity')
  return `ficus-app-${localDeploymentId}-${runId}`
}

const OWNED_ALIVE = 'FICUS_MANAGED_SESSION_OWNED'
const OWNED_STOPPED = 'FICUS_MANAGED_CLEANUP_CONFIRMED'
const EXITED_AT_LAUNCH = 'FICUS_MANAGED_EXITED_BEFORE_ACK'
// Neither generic success nor generic failure proves an owned observation.
// Some managers use 0/1 for absent or truncated transport results.
const RUN_ALIVE = 84
const RUN_FINISHED = 85
const RUN_UNKNOWN = 87
const RUNTIME_REPLACED = 'FICUS_MANAGED_RUNTIME_REPLACED'
const RUNTIME_CHANGED_AT_LAUNCH = 'FICUS_MANAGED_RUNTIME_CHANGED'

/**
 * Prints a hash of this runtime's incarnation: the kernel boot ID and the
 * start time of the box's init process (PID 1 in its PID namespace). A host
 * reboot, a box placed on another machine or a recreated container changes
 * it; files under the run directory, which can be lost or aged out, do not.
 */
const RUNTIME_IDENTITY_FUNCTION = `ficus_runtime_identity() {
  local boot='' init='' sum=''
  if [ -r /proc/sys/kernel/random/boot_id ]; then boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null) || boot=''
  else boot=$(sysctl -n kern.bootsessionuuid 2>/dev/null) || boot=''; fi
  if [ -r /proc/1/stat ]; then init=$(sed 's/^.*) //' /proc/1/stat 2>/dev/null | cut -d' ' -f20) || init=''
  else init=$(LC_ALL=C TZ=UTC ps -o lstart= -p 1 2>/dev/null | tr -s ' ') || init=''; fi
  [ -n "$boot" ] && [ -n "$init" ] || return 1
  sum=$(printf '%s/%s' "$boot" "$init" | { sha256sum 2>/dev/null || shasum -a 256 2>/dev/null; } | cut -c1-64) || return 1
  case "$sum" in *[!0-9a-f]*|'') return 1 ;; esac
  printf '%s\\n' "$sum"
}`

/** Where run receipts live: the box user's home, not a temp directory a cleaner may age out. */
function runRootShell(root: string | undefined): string {
  return root === undefined ? '"${HOME:-/tmp}/.ficus/managed-runs"' : shellQuote(root)
}

// Runtime-local, not in the migrated workspace. Its absence alone (after
// executor loss, or on another box) is not evidence the original app exited;
// a changed runtime incarnation is.
function ownedRunPrelude(
  run: ManagedLocalDeploymentRun,
  runtimeStateRoot: string | undefined,
  identityFunction: string
): string {
  const session = ownedLocalDeploymentSessionName(run)
  return `${tmuxShellFunctions()}
${identityFunction}
run_root=${runRootShell(runtimeStateRoot)}
run_dir="$run_root/${session}"
run_identity=${shellQuote(run.runtimeIdentity ?? '')}
# True only when both identities are known and differ: the runtime this run
# was dispatched into no longer exists, and nothing in it can be running.
ficus_runtime_replaced() {
  local current=''
  [ -n "$run_identity" ] || return 1
  current=$(ficus_runtime_identity) || return 1
  [ -n "$current" ] && [ "$current" != "$run_identity" ]
}
run_session=${shellQuote(`=${session}`)}
# Exact lookup, on the socket this generation was actually created on. The
# session carries its own generation, installed atomically by new-session.
ficus_owned_session() {
  local status=0
  ficus_tmux_try -L ${FICUS_TMUX_SOCKET} has-session -t "$run_session" || status=$?
  [ "$status" = 0 ] || return "$status"
  ficus_tmux_try -L ${FICUS_TMUX_SOCKET} show-environment -t "$run_session" FICUS_MANAGED_RUN || return 2
  [ "$ficus_tmux_out" = ${shellQuote(`FICUS_MANAGED_RUN=${run.runId}`)} ] || return 2
}
ficus_run_finished() {
  [ "$(readlink "$run_dir/decision" 2>/dev/null)" = cancelled ] || [ -f "$run_dir/finished" ]
}
`
}

function ownedSessionStatusCommand(
  run: ManagedLocalDeploymentRun,
  runtimeStateRoot: string | undefined,
  identityFunction: string
): string {
  return `${ownedRunPrelude(run, runtimeStateRoot, identityFunction)}
ficus_runtime_replaced && exit ${RUN_FINISHED}
ficus_run_finished && exit ${RUN_FINISHED}
[ -f "$run_dir/ready" ] || exit ${RUN_UNKNOWN}
ficus_owned_session && exit ${RUN_ALIVE}
# A missing pane or server is not proof the process group has exited.
ficus_run_finished && exit ${RUN_FINISHED}
exit ${RUN_UNKNOWN}`
}

/** Session state markers printed by the start and stop commands. */
const SESSION_STOPPED_MARKER = 'FICUS_SESSION_STOPPED'
/** Longest wait for a new launcher to report its memory group, in tenths of a second. */
const MEMORY_GROUP_WAIT_TENTHS = 30

/** Launch state the start command clears before it creates the new session. */
const LAUNCH_STATE_FILES = [STOP_REQUEST_FILE, MEMORY_GROUP_FILE, MEMORY_BASELINE_FILE]
/**
 * How the previous run ended. Only the new launcher clears these, as its first
 * step: a start whose stream drops before the new session exists leaves them
 * on the box, so the next health check still reads how that run ended instead
 * of reporting the session lost.
 */
const OUTCOME_FILES = [STOP_RECORD_FILE, 'exitCode', 'exitedAt']

/** How a stopped run ended, from a start or stop command's output. */
function stopFromOutput(output: string, request: LocalDeploymentStopRequest): LocalDeploymentLastStop | null {
  const record = parseStopRecordOutput(output)
  if (record) return lastStopFromRecord(record, { request })
  // A launcher from before stop records, or one killed outright: Ficus's request is all that is known.
  return output.split('\n').includes(SESSION_STOPPED_MARKER) ? requestedStop(request) : null
}

export function managedLocalDeploymentSessionName(localDeploymentId: string): string {
  return `ficus-local-deployment-${localDeploymentId.slice(0, 8)}`
}

function localDeploymentDir(sandboxId: string, localDeploymentId: string): string {
  const squadId = sandboxId.replace(/^squad_/, '')
  const { workspaceMount } = resolveWorkspaceLayout({ squadId })
  return `${workspaceMount}/${WORKSPACE_DOT_DIR}/local-deployments/${localDeploymentId}`
}

/**
 * `date -Is` is a GNU abbreviation BSD date rejects ("invalid argument 's' for
 * -I"), so on the host runtime on macOS it exited 1 under `set -e` and killed
 * the launcher on its FOURTH line — before the log file existed, before the
 * app ran. The UI then sat on "Waiting for logs…" forever because `tail -F`
 * was following a file nothing would ever write to. `+FORMAT` is POSIX and
 * byte-identical on GNU and BSD; `|| true` additionally demotes these
 * breadcrumbs (nothing reads them — they are diagnostics) so no future
 * portability wrinkle in a timestamp can ever again abort a deployment.
 */
const TIMESTAMP = `date -u '+%Y-%m-%dT%H:%M:%SZ'`

/**
 * The launcher a managed app's tmux session runs: it runs the app, records how
 * it ended, and stops it gracefully when Ficus asks.
 *
 * Memory group: the launcher moves itself into the tmux server's workload leaf
 * (never an oomd candidate) and the app job into its own `app-<id>` leaf
 * (workload-leaf.ts), so a memory kill stops only that app, never the launcher
 * or another app. Whether that worked is written to {@link MEMORY_GROUP_FILE}
 * (`isolated`, or `unavailable<TAB><reason>`) and logged, never skipped silently.
 *
 * Process group: `set -m` puts the app job (its subshell, its command and
 * everything they start) in a new process group whose id is the job's pid.
 * Signals go to that group, so they never reach the launcher, the tmux server
 * or other sessions. Without job control only the job's pid is signalled.
 *
 * Graceful stop: on an owned runtime stop request or a TERM, HUP or INT
 * signal, the launcher sends SIGTERM to the app's group, allows
 * `FICUS_LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS` (default
 * {@link LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS}), then SIGKILLs what is left.
 * Frameworks that save caches on SIGTERM (Next.js, Turbopack) get to finish.
 *
 * Record: when the app has ended the launcher writes {@link STOP_RECORD_FILE}
 * (`reason` stopped, stopped-unrequested, oom-kernel, oom-systemd-confirmed,
 * oom-systemd-inferred, signal or exited; `exitCode`; `request`; `signal`;
 * `forced`; `grace`; `at`) and a `[ficus]` line to the log, then `exitCode`.
 *
 * Its own output goes to the log file, never to the pane: tmux closes the pane
 * as soon as a session is killed, and a write to a closed pane would end it.
 * Its stdin stays on the pane, though: tmux also closes a pane (and HUPs it)
 * once no process holds the pane's terminal open.
 */
export const LAUNCHER_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
${WORKLOAD_LEAF_SHELL_FUNCTIONS}
dir="$FICUS_LOCAL_DEPLOYMENT_DIR"
run="\${FICUS_MANAGED_RUN_DIR:-}"
# The previous run's outcome, kept until this session exists (see OUTCOME_FILES).
rm -f ${OUTCOME_FILES.map((file) => `"$dir/${file}"`).join(' ')}
mkdir -p "$dir/logs"
# Output to the log only. Stdin stays on the pane, which tmux closes (ending
# the session) once no process holds it; the launcher never reads it.
exec >>"$dir/logs/current.log" 2>&1
${TIMESTAMP} > "$dir/startedAt" || true
${loadLaunchPathLines('FICUS_LOCAL_DEPLOYMENT_DIR')}
set +e
leaf="app-$FICUS_LOCAL_DEPLOYMENT_ID"
grace="\${FICUS_LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS:-${LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS}}"
case "$grace" in ''|*[!0-9]*) grace=${LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS} ;; esac
# Out of tmux's systemd scope and out of the app's leaf: a kill of the app never takes this launcher.
ficus_workload_leaf ${TMUX_SERVER_WORKLOAD_LEAF} "$$"
job=''
job_group=0
stopping=0
stop_signal=''
forced=0
job_alive() {
  [ -n "$job" ] || return 1
  if [ "$job_group" = 1 ]; then kill -0 -- -"$job" 2>/dev/null; else kill -0 "$job" 2>/dev/null; fi
}
signal_job() {
  [ -n "$job" ] || return 0
  if [ "$job_group" = 1 ]; then kill -"$1" -- -"$job" 2>/dev/null; else kill -"$1" "$job" 2>/dev/null; fi
  return 0
}
# SIGTERM the app, then SIGKILL whatever of it is left after the grace period.
stop_job() {
  local waited=0
  signal_job TERM
  while [ "$waited" -lt $(( grace * 10 )) ] && job_alive; do
    sleep 0.1
    waited=$(( waited + 1 ))
  done
  if job_alive; then
    forced=1
    signal_job KILL
  fi
  return 0
}
request_stop() {
  trap '' HUP INT TERM
  stopping=1
  stop_signal=$1
  stop_job
}
trap 'request_stop HUP' HUP
trap 'request_stop INT' INT
trap 'request_stop TERM' TERM
# The stop request is bound to this launcher, not a PID looked up by Core.
# If it arrived before startup, acknowledge without starting the command.
if [ -n "$run" ] && [ -s "$run/${STOP_REQUEST_FILE}" ]; then
  touch "$run/finished"
  exit $?
fi
if ! set -m && [ -n "$run" ]; then
  echo '[ficus] Cannot start a managed app without job control.'
  touch "$run/finished"
  exit 1
fi
(
  set +m
  unset FICUS_MANAGED_RUN FICUS_MANAGED_RUN_DIR
  if ficus_workload_place "$leaf"; then
    ficus_workload_baseline "$leaf" > "$dir/${MEMORY_BASELINE_FILE}"
    printf 'isolated\\n' > "$dir/${MEMORY_GROUP_FILE}"
  else
    echo unplaced > "$dir/${MEMORY_BASELINE_FILE}"
    printf 'unavailable\\t%s\\n' "$ficus_workload_error" > "$dir/${MEMORY_GROUP_FILE}"
    echo "[ficus] This app has no memory group of its own: $ficus_workload_error. Why a memory kill stopped it may not be recorded."
  fi
  unset ${WORKLOAD_DIR_ENV}
  echo "[ficus] starting localDeployment $FICUS_LOCAL_DEPLOYMENT_ID on port $FICUS_LOCAL_DEPLOYMENT_PORT"
  cd "$FICUS_LOCAL_DEPLOYMENT_CWD" && exec ${runWithLaunchPath('FICUS_LOCAL_DEPLOYMENT_COMMAND')}
) </dev/null &
job=$!
if [ -n "$run" ]; then
  # Job control assigns the new background job its own process group.
  job_group=1
else
  kill -0 -- -"$job" 2>/dev/null && job_group=1
fi
set +m
if [ -n "$run" ]; then
  [ "$stopping" = 0 ] || stop_job
  touch "$run/ready"
  while kill -0 "$job" 2>/dev/null && [ "$stopping" = 0 ]; do
    if [ -s "$run/${STOP_REQUEST_FILE}" ]; then
      request_stop TERM
      break
    fi
    sleep 0.2
  done
fi
wait "$job"
status=$?
if [ "$stopping" = 1 ]; then
  # The stop signal interrupted the wait; the handler has ended the app since.
  wait "$job" 2>/dev/null
  final=$?
  [ "$final" = 127 ] || status=$final
elif [ -n "$run" ]; then
  # A foreground command may exit before its children. The generation is not
  # complete until its whole managed process group has ended.
  job_alive && stop_job
elif [ "$job_group" = 1 ]; then
  # What a closing pane used to do to anything the app left running.
  signal_job HUP
fi
trap - HUP INT TERM
kind=$(ficus_workload_kill_kind "$leaf" "$(cat "$dir/${MEMORY_BASELINE_FILE}" 2>/dev/null)" "$status")
request=''
if [ "$stopping" = 1 ]; then
  request=$(head -c 64 "\${run:-$dir}/${STOP_REQUEST_FILE}" 2>/dev/null | tr -cd 'a-z-')
  if [ -n "$request" ]; then
    reason=stopped
    what="Stopped ($request)"
  else
    # Ficus writes its request before it signals: this SIG$stop_signal came from
    # elsewhere (tmux kill-server, the box stopping, the tmux server ending).
    reason=stopped-unrequested
    what="Stopped by SIG$stop_signal, which Ficus did not send"
  fi
  if [ "$forced" = 1 ]; then
    echo "[ficus] $what: the app did not exit within $grace seconds of SIGTERM, so it was force-killed."
  else
    echo "[ficus] $what: the app exited after SIGTERM."
  fi
elif [ -n "$kind" ]; then
  reason=$kind
  ficus_workload_kill_message "$kind"
elif [ "$status" -gt 128 ]; then
  reason=signal
  echo "[ficus] The app was ended by signal $(( status - 128 )) from outside Ficus; no memory kill was recorded for it."
else
  reason=exited
  echo "[ficus] The app exited with status $status."
fi
printf 'reason=%s\\nexitCode=%s\\nrequest=%s\\nsignal=%s\\nforced=%s\\ngrace=%s\\nat=%s\\n' "$reason" "$status" "$request" "$stop_signal" "$forced" "$grace" "$(${TIMESTAMP})" > "$dir/${STOP_RECORD_FILE}.tmp" && mv -f "$dir/${STOP_RECORD_FILE}.tmp" "$dir/${STOP_RECORD_FILE}"
rmdir "$(ficus_workload_leaf_dir "$leaf")" 2>/dev/null || true
set -e
echo "$status" > "$dir/exitCode"
${TIMESTAMP} > "$dir/exitedAt" || true
if [ -n "$run" ]; then
  # A signal is not an exit acknowledgement. Leave no completion receipt if
  # the group survived the signals (or if writing the record failed).
  for _ in {1..20}; do job_alive || break; sleep 0.1; done
  if ! job_alive && [ -s "$dir/${STOP_RECORD_FILE}" ]; then
    cp "$dir/${STOP_RECORD_FILE}" "$run/${STOP_RECORD_FILE}"
    [ ! -f "$dir/${MEMORY_GROUP_FILE}" ] || cp "$dir/${MEMORY_GROUP_FILE}" "$run/${MEMORY_GROUP_FILE}"
    touch "$run/finished"
  fi
fi
exit "$status"
`

/**
 * Bash functions for the start and stop commands (after {@link tmuxShellFunctions}):
 * - `ficus_app_stop SESSION DIR REQUEST GRACE`: stop the session's app the way
 *   the launcher expects: write REQUEST to the stop request file (when DIR is
 *   given), SIGTERM the launcher (the pane's process, on either socket), wait
 *   up to GRACE + 5 seconds for it to finish (its session gone and its stop
 *   record written), then kill the session. A live session whose pane cannot
 *   be read still gets the request before the kill, whose SIGHUP the launcher
 *   then records as this stop. Exits through `ficus_tmux_unreachable` when a
 *   tmux server cannot be reached.
 * - `ficus_app_print_state DIR`: print the launcher's stop record and memory
 *   group with their output markers.
 */
const APP_SHELL_FUNCTIONS = `ficus_app_stop() {
  local pane='' waited=0 status
  pane=$(ficus_tmux_pane_pid "$1") || pane=''
  if [ -z "$pane" ]; then
    status=0; ficus_tmux_has "$1" || status=$?
    [ "$status" != 0 ] || [ -z "$2" ] || printf '%s\\n' "$3" > "$2/${STOP_REQUEST_FILE}" 2>/dev/null || true
  else
    [ -z "$2" ] || printf '%s\\n' "$3" > "$2/${STOP_REQUEST_FILE}" 2>/dev/null || true
    kill -TERM "$pane" 2>/dev/null || true
    # Until the session is gone and, for a launcher that reported a memory
    # group (this version), until it has also written how the app ended: the
    # pane can close before a launcher that runs under a shell finishes.
    while [ "$waited" -lt $(( ($4 + 5) * 10 )) ]; do
      status=0; ficus_tmux_has "$1" || status=$?
      if [ "$status" != 0 ]; then
        [ -n "$2" ] && [ -f "$2/${MEMORY_GROUP_FILE}" ] && [ ! -f "$2/${STOP_RECORD_FILE}" ] || break
      fi
      sleep 0.1
      waited=$(( waited + 1 ))
    done
  fi
  ficus_tmux_kill "$1" || ficus_tmux_unreachable
}
ficus_app_stop_and_report() {
  local status=0
  ficus_tmux_has "$1" || status=$?
  [ "$status" = 2 ] && ficus_tmux_unreachable
  [ "$status" = 0 ] && echo ${SESSION_STOPPED_MARKER}
  ficus_app_stop "$@"
  [ -z "$2" ] || ficus_app_print_state "$2"
}
ficus_app_print_state() {
  [ -f "$1/${STOP_RECORD_FILE}" ] && sed 's/^/${STOP_RECORD_MARKER} /' "$1/${STOP_RECORD_FILE}"
  [ -f "$1/${MEMORY_GROUP_FILE}" ] && sed -n '1s/^/${MEMORY_GROUP_MARKER} /p' "$1/${MEMORY_GROUP_FILE}"
  return 0
}`

/** Exits 0 alive (either socket), 1 missing, {@link TMUX_UNREACHABLE_EXIT_CODE} unknown. */
function hasSessionCommand(processId: string): string {
  return [
    tmuxShellFunctions(),
    `ficus_tmux_status=0; ficus_tmux_has ${shellQuote(processId)} || ficus_tmux_status=$?`,
    '[ "$ficus_tmux_status" = 2 ] && ficus_tmux_unreachable',
    'exit "$ficus_tmux_status"',
  ].join('\n')
}

function sessionStatus(exitCode: number, owned = false): boolean {
  if (owned) {
    if (exitCode === RUN_ALIVE) return true
    if (exitCode === RUN_FINISHED) return false
    throw new Error('Managed app session is unverified')
  }
  if (exitCode === TMUX_UNREACHABLE_EXIT_CODE) throw new TmuxServerUnreachableError()
  if (exitCode !== 0 && exitCode !== 1) throw new Error('Managed app session is unverified')
  return exitCode === 0
}

export class LocalDeploymentProcessSupervisor {
  private readonly stopGraceSeconds: number
  private readonly runtimeStateRoot: string | undefined
  private readonly identityFunction: string

  constructor(
    private manager: ISandboxManager = getSandboxManager(),
    options: {
      stopGraceSeconds?: number
      runtimeStateRootForTesting?: string
      /** Tests only: a shell command printing the runtime identity in place of the real one. */
      runtimeIdentityCommandForTesting?: string
    } = {}
  ) {
    this.stopGraceSeconds = options.stopGraceSeconds ?? LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS
    this.runtimeStateRoot = options.runtimeStateRootForTesting
    this.identityFunction = options.runtimeIdentityCommandForTesting
      ? `ficus_runtime_identity() {\n  ${options.runtimeIdentityCommandForTesting}\n}`
      : RUNTIME_IDENTITY_FUNCTION
  }

  /**
   * The runtime incarnation a new run is bound to, read before dispatch. Null
   * when this runtime cannot report one: such a run can still be stopped with
   * its receipt, but a lost receipt can then only be released by an operator.
   */
  async readRuntimeIdentity(sandboxId: string, signal?: AbortSignal): Promise<string | null> {
    const output = await this.manager.exec(
      sandboxId,
      ['bash', '-lc', `${this.identityFunction}\nficus_runtime_identity || true`],
      signal ? { signal } : undefined
    )
    const identity = output.toString().trim()
    return /^[0-9a-f]{64}$/.test(identity) ? identity : null
  }

  async startManagedLocalDeployment(args: StartManagedLocalDeploymentArgs): Promise<StartManagedLocalDeploymentResult> {
    const stopRequest = args.stopRequest ?? 'restart'
    const run = args.runId
      ? { localDeploymentId: args.localDeploymentId, runId: args.runId, runtimeIdentity: args.runtimeIdentity }
      : undefined
    const processId = run
      ? ownedLocalDeploymentSessionName(run)
      : (args.processId ?? managedLocalDeploymentSessionName(args.localDeploymentId))
    const squadId = args.sandboxId.replace(/^squad_/, '')
    const { workspaceMount } = resolveWorkspaceLayout({ squadId })
    const dir = localDeploymentDir(args.sandboxId, args.localDeploymentId)
    const script = `${dir}/run.sh`
    const cwd = args.cwd?.trim() || workspaceMount
    const appEnv: Record<string, string> = {
      FICUS_LOCAL_DEPLOYMENT_ID: args.localDeploymentId,
      FICUS_LOCAL_DEPLOYMENT_PORT: String(args.port),
      // The conventional name. Ficus assigns the port now, so an app that reads
      // $PORT needs no configuration and cannot collide with a sibling box on
      // the same machine; FICUS_LOCAL_DEPLOYMENT_PORT stays for existing commands.
      PORT: String(args.port),
      // Hosted apps occupy their origin root; self-hosted apps keep the proxy
      // prefix under the public address's base path (`/ficus/api/app/<id>/`).
      // Passing both through one variable lets framework config stay portable
      // without hardcoding a deployment id. A base path change restarts managed
      // apps (local-deployment-base-path.ts) so this never goes stale.
      FICUS_APP_BASE_PATH: getHostedAppsDomain() ? '/' : localDeploymentBrowserPath(args.localDeploymentId),
      FICUS_LOCAL_DEPLOYMENT_CWD: cwd,
      FICUS_LOCAL_DEPLOYMENT_DIR: dir,
      FICUS_LOCAL_DEPLOYMENT_COMMAND: args.command,
      FICUS_LOCAL_DEPLOYMENT_STOP_GRACE_SECONDS: String(this.stopGraceSeconds),
    }
    const launchCommand = [
      ...Object.entries(appEnv).map(([key, value]) => `${key}=${shellQuote(value)}`),
      `${run ? 'exec ' : ''}bash ${shellQuote(script)}`,
    ].join(' ')

    const command = [
      'set -e',
      // Claim admission before touching shared logs or launching anything.
      // A replay cannot create a second session, even after the first exits.
      ...(run
        ? [
            ownedRunPrelude(run, this.runtimeStateRoot, this.identityFunction),
            // Not the runtime the generation was bound to: launch nothing here.
            `if [ -n "$run_identity" ] && [ "$(ficus_runtime_identity 2>/dev/null || true)" != "$run_identity" ]; then echo ${RUNTIME_CHANGED_AT_LAUNCH}; echo ${RUNTIME_CHANGED_AT_LAUNCH} >&2; exit 3; fi`,
            'mkdir -p "$run_root"',
            'mkdir -m 700 "$run_dir"',
            'ln -s launch "$run_dir/decision"',
            // Failures before dispatch cannot have launched a session. Once tmux
            // has been invoked, only the launcher's receipt can prove completion.
            `trap 'touch "$run_dir/finished"' EXIT`,
          ]
        : []),
      `mkdir -p ${dir}/logs`,
      `cat > ${script} <<'EOF'\n${LAUNCHER_SCRIPT}EOF`,
      `chmod +x ${script}`,
      recordLaunchPathCommand(dir),
      // Legacy callers keep the old session contract. Core stops the previous
      // owned generation separately before dispatching a replacement.
      ...(run
        ? []
        : [
            tmuxShellFunctions(),
            APP_SHELL_FUNCTIONS,
            `ficus_app_stop_and_report ${shellQuote(processId)} ${shellQuote(dir)} ${shellQuote(stopRequest)} ${this.stopGraceSeconds}`,
            `for _ in {1..20}; do ficus_tmux_status=0; ficus_tmux_has ${shellQuote(processId)} || ficus_tmux_status=$?; [ "$ficus_tmux_status" = 1 ] && break; [ "$ficus_tmux_status" = 2 ] && ficus_tmux_unreachable; sleep 0.1; done`,
          ]),
      `rm -f ${LAUNCH_STATE_FILES.map((file) => shellQuote(`${dir}/${file}`)).join(' ')}`,
      ...(run ? ['trap - EXIT'] : []),
      `ficus_tmux_status=0; ficus_tmux_new ${shellQuote(processId)} ${shellQuote(launchCommand)}${
        run ? ` ${shellQuote(`FICUS_MANAGED_RUN=${run.runId}`)} "FICUS_MANAGED_RUN_DIR=$run_dir"` : ''
      } || ficus_tmux_status=$?`,
      `[ "$ficus_tmux_status" = 2 ] && ficus_tmux_unreachable`,
      `[ "$ficus_tmux_status" = 0 ] || exit "$ficus_tmux_status"`,
      // The launcher reports its memory group as it starts the app.
      `for _ in $(seq 1 ${MEMORY_GROUP_WAIT_TENTHS}); do ${run ? 'ficus_run_finished && break; [ -f "$run_dir/ready" ] && ' : ''}[ -s ${shellQuote(`${dir}/${MEMORY_GROUP_FILE}`)} ] && break; sleep 0.1; done`,
      `sed -n '1s/^/${MEMORY_GROUP_MARKER} /p' ${shellQuote(`${dir}/${MEMORY_GROUP_FILE}`)} 2>/dev/null || true`,
      ...(run
        ? [
            `if ficus_run_finished; then echo ${EXITED_AT_LAUNCH}; exit 0; fi`,
            `if [ ! -f "$run_dir/ready" ] || ! ficus_owned_session; then exit ${RUN_UNKNOWN}; fi`,
            `echo ${OWNED_ALIVE} ${shellQuote(processId)}`,
          ]
        : []),
      'exit 0',
    ].join('\n')

    let output: string
    try {
      output = (await this.manager.exec(args.sandboxId, ['bash', '-lc', command])).toString()
    } catch (error) {
      if (error instanceof Error) {
        const unreachable = tmuxUnreachableFromOutput(error.message)
        if (unreachable) throw run ? new TmuxServerUnreachableError() : unreachable
      }
      // Refused before anything was created on this runtime.
      if (run && error instanceof Error && error.message.includes(RUNTIME_CHANGED_AT_LAUNCH))
        throw new LocalDeploymentLaunchFailedError()
      // Otherwise a command exit alone says nothing about whether tmux started the app.
      if (run) throw new LocalDeploymentLaunchUnverifiedError()
      if (error instanceof Error && /^Command failed with exit code \d+:/.test(error.message))
        throw new LocalDeploymentLaunchFailedError()
      throw error
    }
    if (run) {
      const lines = output.split('\n')
      if (lines.includes(EXITED_AT_LAUNCH)) throw new LocalDeploymentLaunchFailedError()
      if (!lines.includes(`${OWNED_ALIVE} ${processId}`)) throw new LocalDeploymentLaunchUnverifiedError()
    }
    return {
      processId,
      memoryGroup: parseMemoryGroupOutput(output),
      previousStop: stopFromOutput(output, stopRequest),
    }
  }

  /**
   * Request a graceful stop and require a receipt from the exact owned
   * generation. `signal` bounds the stop command, not the app's launcher.
   * The legacy handle-only form is not used by Core lifecycle operations.
   */
  async stopLocalDeployment(
    sandboxId: string,
    processId: string,
    options: {
      localDeploymentId?: string
      runId?: string
      runtimeIdentity?: string | null
      request?: LocalDeploymentStopRequest
      signal?: AbortSignal
    } = {}
  ): Promise<LocalDeploymentLastStop | null> {
    const request = options.request ?? 'manual-stop'
    if (options.runId && !options.localDeploymentId) throw new LocalDeploymentCleanupUnverifiedError()
    if (options.runId && options.localDeploymentId) {
      const run = {
        localDeploymentId: options.localDeploymentId,
        runId: options.runId,
        runtimeIdentity: options.runtimeIdentity,
      }
      const command = `${ownedRunPrelude(run, this.runtimeStateRoot, this.identityFunction)}
# The runtime was rebooted, recreated or replaced since dispatch: the run's
# processes ended with it, whatever its (possibly lost) receipt says.
if ficus_runtime_replaced; then
  printf '%s\\n' ${RUNTIME_REPLACED}
  printf '%s\\n' ${shellQuote(`${OWNED_STOPPED} ${ownedLocalDeploymentSessionName(run)}`)}
  exit 0
fi
set -e
[ -d "$run_dir" ]
# If dispatch has not claimed this receipt, seal it against a late launch.
ln -s cancelled "$run_dir/decision" 2>/dev/null || true
if ! ficus_run_finished; then
  [ "$(readlink "$run_dir/decision")" = launch ]
  status=0; ficus_owned_session || status=$?
  # An unrelated session under the same name is not ours to stop.
  [ "$status" != 2 ]
  printf '%s\\n' ${shellQuote(request)} > "$run_dir/${STOP_REQUEST_FILE}.tmp"
  mv -f "$run_dir/${STOP_REQUEST_FILE}.tmp" "$run_dir/${STOP_REQUEST_FILE}"
  for _ in $(seq 1 ${(this.stopGraceSeconds + 5) * 10}); do
    ficus_run_finished && break
    sleep 0.1
  done
fi
ficus_run_finished
if [ -f "$run_dir/${STOP_RECORD_FILE}" ]; then
  sed 's/^/${STOP_RECORD_MARKER} /' "$run_dir/${STOP_RECORD_FILE}"
fi
printf '%s\\n' ${shellQuote(`${OWNED_STOPPED} ${ownedLocalDeploymentSessionName(run)}`)}`
      let output: string
      try {
        output = (
          await this.manager.exec(
            sandboxId,
            ['bash', '-lc', command],
            options.signal ? { signal: options.signal } : undefined
          )
        ).toString()
      } catch {
        throw new LocalDeploymentCleanupUnverifiedError()
      }
      if (!output.split('\n').includes(`${OWNED_STOPPED} ${ownedLocalDeploymentSessionName(run)}`))
        throw new LocalDeploymentCleanupUnverifiedError()
      if (output.split('\n').includes(RUNTIME_REPLACED)) return runtimeReplacedStop()
      return stopFromOutput(output, request)
    }
    const dir = options.localDeploymentId ? localDeploymentDir(sandboxId, options.localDeploymentId) : ''
    const command = [
      'bash',
      '-lc',
      `${tmuxShellFunctions()}\n${APP_SHELL_FUNCTIONS}\nficus_app_stop_and_report ${shellQuote(processId)} ${shellQuote(dir)} ${shellQuote(request)} ${this.stopGraceSeconds}`,
    ]
    let output: string
    try {
      output = (
        await (options.signal
          ? this.manager.exec(sandboxId, command, { signal: options.signal })
          : this.manager.exec(sandboxId, command))
      ).toString()
    } catch (error) {
      throw (error instanceof Error && tmuxUnreachableFromOutput(error.message)) || error
    }
    return stopFromOutput(output, request)
  }

  /**
   * How a managed app's last run ended and its memory group, as its launcher
   * recorded them on the box. For a session found gone; null fields when the
   * launcher left no record. `signal` stops the box command (it bounds the read).
   */
  async readLocalDeploymentState(
    sandboxId: string,
    localDeploymentId: string,
    signal?: AbortSignal,
    run?: ManagedLocalDeploymentRun
  ): Promise<{ lastStop: LocalDeploymentLastStop | null; memoryGroup: LocalDeploymentMemoryGroup | null }> {
    const dir = run
      ? `${runRootShell(this.runtimeStateRoot)}/${shellQuote(ownedLocalDeploymentSessionName(run))}`
      : shellQuote(localDeploymentDir(sandboxId, localDeploymentId))
    const output = (
      await this.manager.exec(
        sandboxId,
        ['bash', '-lc', `${APP_SHELL_FUNCTIONS}\nficus_app_print_state ${dir}`],
        signal ? { signal } : undefined
      )
    ).toString()
    const record = parseStopRecordOutput(output)
    return { lastStop: record ? lastStopFromRecord(record) : null, memoryGroup: parseMemoryGroupOutput(output) }
  }

  /**
   * Whether the session is alive on either socket. Throws
   * {@link TmuxServerUnreachableError} when that cannot be determined: an
   * unreachable server is never "session gone".
   */
  async hasSession(
    sandboxId: string,
    processId: string,
    signal?: AbortSignal,
    owned?: ManagedLocalDeploymentRun
  ): Promise<boolean> {
    const command = owned
      ? ownedSessionStatusCommand(owned, this.runtimeStateRoot, this.identityFunction)
      : hasSessionCommand(processId)
    if (signal) return this.observeSession(sandboxId, command, signal, owned ? undefined : processId)
    const status = await this.manager.execStatus(sandboxId, ['bash', '-lc', command])
    return sessionStatus(status, Boolean(owned))
  }

  private async observeSession(
    sandboxId: string,
    command: string,
    signal: AbortSignal,
    legacyProcessId?: string
  ): Promise<boolean> {
    const manager = this.manager as ISandboxManager & {
      getOrAttachClient?: (id: string) => Promise<SandboxClient | null>
      getClientForSandbox?: (id: string) => SandboxClient | null
    }
    const client = manager.getOrAttachClient
      ? await manager.getOrAttachClient(sandboxId)
      : manager.getClientForSandbox?.(sandboxId)
    signal.throwIfAborted()
    if (client) {
      const stream = client.bash({ command })
      return new Promise<boolean>((resolve, reject) => {
        let exitCode: number | undefined
        let failure: unknown
        const abort = () => {
          // This is only the owned read invocation, never the app's session.
          void stream.cancelAndWait('tool-abort').then(() => reject(new Error('Session observation cancelled')), reject)
        }
        signal.addEventListener('abort', abort, { once: true })
        stream.on('data', (response: BashResponse) => {
          if (response.exitCode !== undefined) exitCode = response.exitCode
        })
        stream.on('error', (error: Error) => {
          failure = error
          abort()
        })
        stream.on('end', () => {
          signal.removeEventListener('abort', abort)
          if (signal.aborted || failure) return
          if (exitCode === undefined) abort()
          else {
            try {
              resolve(sessionStatus(exitCode, legacyProcessId === undefined))
            } catch (error) {
              reject(error)
            }
          }
        })
      })
    }
    // Host runtime has no executor client. Use the manager-owned stream with
    // a result marker and cancellation/reaping, instead of an unbounded exec.
    if (!manager.streamExec) throw new Error('Sandbox observation is unavailable')
    return new Promise<boolean>((resolve, reject) => {
      let output = ''
      const abort = () => {
        void stop().then(() => reject(new Error('Session observation cancelled')), reject)
      }
      const stop = async () => {
        signal.removeEventListener('abort', abort)
        if (stream.cancelAndWait) await stream.cancelAndWait()
        else stream.cancel()
      }
      const stream = manager.streamExec!(
        sandboxId,
        [
          'bash',
          '-lc',
          (legacyProcessId
            ? `${tmuxShellFunctions()}\nficus_tmux_status=0; ficus_tmux_has ${shellQuote(legacyProcessId)} || ficus_tmux_status=$?\n`
            : `ficus_tmux_status=0; bash -c ${shellQuote(command)} || ficus_tmux_status=$?\n`) +
            (legacyProcessId
              ? 'case "$ficus_tmux_status" in 0) echo FICUS_SESSION_ALIVE ;; 1) echo FICUS_SESSION_MISSING ;; ' +
                '2) echo "FICUS_SESSION_UNREACHABLE $ficus_tmux_error" ;; *) echo FICUS_SESSION_UNKNOWN ;; esac'
              : `case "$ficus_tmux_status" in ${RUN_ALIVE}) echo FICUS_SESSION_ALIVE ;; ${RUN_FINISHED}) echo FICUS_SESSION_MISSING ;; *) echo FICUS_SESSION_UNKNOWN ;; esac`),
        ],
        (chunk) => {
          output += chunk.toString()
          const unreachable = /FICUS_SESSION_UNREACHABLE([^\n]*)\n/.exec(output)
          if (unreachable) void stop().then(() => reject(new TmuxServerUnreachableError(unreachable[1])), reject)
          else if (output.includes('FICUS_SESSION_UNKNOWN\n'))
            void stop().then(() => reject(new Error('Managed app session is unverified')), reject)
          else if (/FICUS_SESSION_(ALIVE|MISSING)/.test(output))
            void stop().then(() => resolve(output.includes('FICUS_SESSION_ALIVE')), reject)
        },
        () => {
          void stop().then(() => reject(new Error('Session observation failed')), reject)
        }
      )
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }

  streamLogs(
    sandboxId: string,
    localDeploymentId: string,
    tail: number,
    onLine: (line: string) => void,
    onError: (error: Error) => void = () => {}
  ): { cancel: () => void } {
    if (!this.manager.streamExec) throw new Error('Sandbox manager does not support streaming exec')

    const logFile = `${localDeploymentDir(sandboxId, localDeploymentId)}/logs/current.log`
    const command = [
      `mkdir -p ${shellQuote(localDeploymentDir(sandboxId, localDeploymentId) + '/logs')}`,
      `touch ${shellQuote(logFile)}`,
      `tail -n ${shellQuote(tail)} -F ${shellQuote(logFile)}`,
    ].join(' && ')
    let buffer = ''
    const flush = (chunk: Buffer) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) onLine(line)
    }

    return this.manager.streamExec(sandboxId, ['bash', '-lc', command], flush, (chunk) =>
      onError(new Error(chunk.toString()))
    )
  }

  async tailLogs(sandboxId: string, localDeploymentId: string, tail: number): Promise<string[]> {
    const logFile = `${localDeploymentDir(sandboxId, localDeploymentId)}/logs/current.log`
    const exists = await this.manager.execStatus(sandboxId, ['bash', '-lc', `test -f ${shellQuote(logFile)}`])
    if (exists !== 0) {
      return []
    }

    const output = await this.manager.exec(sandboxId, [
      'bash',
      '-lc',
      `tail -n ${shellQuote(tail)} ${shellQuote(logFile)}`,
    ])
    return output
      .toString()
      .split('\n')
      .filter((line) => line.length > 0)
  }

  /**
   * Resolve an attached deployment's registered log path INSIDE its sandbox.
   * Follows symlinks when the runtime's tooling allows (realpath cascade) and
   * re-pins containment to the deployment's own squad workspace on EVERY read,
   * so a symlink created after registration cannot redirect the read outside.
   * Throws typed {@link LocalDeploymentLogPathOutsideWorkspaceError} on escape.
   */
  async resolveAttachedLogPath(sandboxId: string, logPath: string): Promise<{ resolved: string; exists: boolean }> {
    const squadId = sandboxId.replace(/^squad_/, '')
    const { workspaceMount } = resolveWorkspaceLayout({ squadId })
    const output = await this.manager.exec(sandboxId, [
      'bash',
      '-lc',
      buildResolveAttachedLogPathCommand(workspaceMount, logPath),
    ])
    if (output.toString().split('\n')[0] === 'OUTSIDE') {
      throw new LocalDeploymentLogPathOutsideWorkspaceError('Attached log path must stay inside the squad workspace')
    }
    return parseResolveAttachedLogPathOutput(output.toString())
  }

  /**
   * Bounded read of an attached deployment's log file. `unavailable` (not an
   * exception) when the file is missing or cannot be read — the route renders
   * a `[ficus]` notice for that instead of failing the request.
   */
  async tailAttachedLogs(
    sandboxId: string,
    logPath: string,
    tail: number
  ): Promise<{ kind: 'lines'; lines: string[] } | { kind: 'unavailable' }> {
    const { resolved, exists } = await this.resolveAttachedLogPath(sandboxId, logPath)
    if (!exists) return { kind: 'unavailable' }
    try {
      const output = await this.manager.exec(sandboxId, [
        'bash',
        '-lc',
        `tail -n ${shellQuote(tail)} ${shellQuote(resolved)}`,
      ])
      return {
        kind: 'lines',
        lines: output
          .toString()
          .split('\n')
          .filter((line) => line.length > 0),
      }
    } catch {
      return { kind: 'unavailable' } // e.g. unreadable; the notice explains instead of a raw 500
    }
  }

  /**
   * Live tail of an ALREADY-RESOLVED attached log path (call
   * {@link resolveAttachedLogPath} first): `tail -F` follows rotation/truncation
   * exactly like the managed stream, with an inline containment guard.
   */
  streamAttachedLogs(
    sandboxId: string,
    resolvedLogPath: string,
    tail: number,
    onLine: (line: string) => void,
    onError: (error: Error) => void = () => {}
  ): { cancel: () => void } {
    if (!this.manager.streamExec) throw new Error('Sandbox manager does not support streaming exec')

    const squadId = sandboxId.replace(/^squad_/, '')
    const { workspaceMount } = resolveWorkspaceLayout({ squadId })
    const command = buildStreamAttachedLogCommand(workspaceMount, resolvedLogPath, tail)
    let buffer = ''
    const flush = (chunk: Buffer) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) onLine(line)
    }

    return this.manager.streamExec(sandboxId, ['bash', '-lc', command], flush, (chunk) =>
      onError(new Error(chunk.toString()))
    )
  }
}
