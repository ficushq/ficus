/**
 * Shell helpers that give Ficus-managed long-running commands (managed apps,
 * agent monitors) their own workload cgroup leaf on a VM box.
 *
 * On a box whose sandbox server runs commands in workload cgroups
 * (packages/sandbox-server/src/services/workload-cgroup.ts), systemd-oomd
 * kills one leaf at a time under sustained memory pressure. Managed apps and
 * monitors run under the box's single tmux server, so without these helpers
 * every app and monitor would share the leaf of whichever command first
 * started tmux, and one kill would stop all of them. Instead:
 *
 * - `ficus_tmux_new` moves the tmux server and the new session's launcher into
 *   `workload/tmux-server`, a leaf the sandbox server marks for systemd-oomd to
 *   skip (it holds only tmux and the small launchers, and killing it would end
 *   every session);
 * - each launcher moves its command (not itself) into `app-<id>` or
 *   `monitor-<id>`, so a kill stops only that command, and the launcher lives
 *   on to record the exit status and why it ended.
 *
 * ## Why the workload directory is passed explicitly
 * A tmux built with systemd support (Ubuntu's, and the nix one) moves every new
 * pane into a transient `tmux-spawn-<uuid>.scope` of the box user's systemd
 * manager, outside the sandbox server's unit, wherever a user bus is reachable:
 * every squad box (user-mode units). A launcher that derived its workload
 * directory from its own cgroup then found none and silently ran its command in
 * that scope, together with itself, so a memory kill took both and nothing was
 * recorded. `ficus_tmux_new` therefore resolves the directory in the command
 * that creates the session (a sandbox-server invocation, still in its
 * `workload/inv-<id>` leaf), hands it to the session as `FICUS_WORKLOAD_DIR`,
 * and moves the pane back out of tmux's scope.
 *
 * Everywhere else (k8s and Docker sandboxes, host runtime, boxes provisioned
 * before workload cgroups) there is no workload directory: the helpers do not
 * move anything, and `ficus_workload_place` says why.
 */

/** The leaf the tmux server is moved into; the sandbox server creates it marked user.oomd_omit. */
export const TMUX_SERVER_WORKLOAD_LEAF = 'tmux-server'

/** Session environment variable carrying the box's workload directory into tmux sessions. */
export const WORKLOAD_DIR_ENV = 'FICUS_WORKLOAD_DIR'

/**
 * The full avg10 memory pressure (percent) of a killed leaf above which its
 * SIGKILL suggests systemd-oomd when the kill count is unavailable.
 * Read right after the kill, while the 10-second average still shows it.
 */
const OOMD_PRESSURE_EVIDENCE = 30

/** `ficus_workload_kill_kind` answers. */
export const WORKLOAD_KILL_KERNEL = 'oom-kernel'
export const WORKLOAD_KILL_OOMD = 'oom-systemd-confirmed'
const WORKLOAD_KILL_OOMD_INFERRED = 'oom-systemd-inferred'

/**
 * Bash function definitions:
 * - `ficus_workload_dir`: print the box's workload directory ($FICUS_WORKLOAD_DIR
 *   when it names one, else the `workload/` this shell's cgroup is in), or fail.
 * - `ficus_workload_leaf_dir NAME`: print leaf NAME's directory, or fail.
 * - `ficus_workload_leaf NAME [PID]`: move PID (default: the calling
 *   (sub)shell) into leaf NAME. Never fails.
 * - `ficus_workload_place NAME [PID]`: the same, verified. Returns 0 when PID
 *   is in the leaf and the leaf has memory accounting, else 1 with the reason
 *   in `ficus_workload_error`. Works in bash 3.2 (macOS), which has no $BASHPID.
 * - `ficus_workload_oom_kills NAME`: print the leaf's kernel OOM kill count (0
 *   when unknown), the baseline for `ficus_workload_kill_kind`.
 * - `ficus_workload_baseline NAME`: print kernel:oomd counts, leaving oomd empty if unavailable.
 * - `ficus_workload_kill_kind NAME [BASELINE [STATUS]]`: print
 *   {@link WORKLOAD_KILL_KERNEL} or {@link WORKLOAD_KILL_OOMD} when leaf NAME's
 *   processes were killed for memory since BASELINE, or nothing. A pressure-only guess is labeled
 *   oom-systemd-inferred when the counter cannot be compared. With STATUS,
 *   only a SIGKILL exit (137) is attributed to systemd-oomd.
 * - `ficus_workload_kill_reason NAME [BASELINE [STATUS]]`: print one sentence
 *   naming that kill, or nothing.
 */
export const WORKLOAD_LEAF_SHELL_FUNCTIONS = `ficus_workload_dir() {
  local cg
  if [ -n "\${${WORKLOAD_DIR_ENV}:-}" ] && [ -d "$${WORKLOAD_DIR_ENV}" ]; then
    printf '%s' "$${WORKLOAD_DIR_ENV}"
    return 0
  fi
  cg=$(sed -n 's/^0:://p' "\${FICUS_WORKLOAD_SELF_CGROUP:-/proc/self/cgroup}" 2>/dev/null) || return 1
  case "$cg" in */workload/*) ;; *) return 1 ;; esac
  printf '%s/workload' "\${FICUS_WORKLOAD_CGROUP_FS:-/sys/fs/cgroup}\${cg%%/workload/*}"
}
ficus_workload_leaf_dir() {
  local base
  base=$(ficus_workload_dir) || return 1
  printf '%s/%s' "$base" "$1"
}
ficus_workload_leaf() {
  ficus_workload_place "$@" || true
  return 0
}
ficus_workload_error=''
ficus_workload_place() {
  local dir pid
  ficus_workload_error=''
  if ! dir=$(ficus_workload_leaf_dir "$1"); then
    ficus_workload_error='this sandbox does not run commands in workload memory groups (a box provisioned before them, or a Docker, Kubernetes or host-runtime sandbox)'
    return 1
  fi
  # The calling (sub)shell's pid. Not $BASHPID: bash 3.2 (macOS /bin/bash) has
  # none, and under set -u reading it would end the caller. The command
  # substitution's child execs sh, whose parent is the calling shell.
  pid="\${2:-}"
  [ -n "$pid" ] || pid=$(exec sh -c 'echo "$PPID"')
  if ! mkdir -p "$dir" 2>/dev/null; then
    ficus_workload_error="could not create the memory group $dir"
    return 1
  fi
  if ! echo "$pid" > "$dir/cgroup.procs" 2>/dev/null; then
    ficus_workload_error="could not move the process into the memory group $dir"
    return 1
  fi
  if ! grep -qx "$pid" "$dir/cgroup.procs" 2>/dev/null; then
    ficus_workload_error="the process did not stay in the memory group $dir"
    return 1
  fi
  # Placed, but without memory accounting a memory kill cannot be attributed to it.
  if ! grep -qw memory "\${dir%/*}/cgroup.subtree_control" 2>/dev/null; then
    ficus_workload_error="the memory controller is not enabled for workload memory groups, so a memory kill of this process cannot be told apart"
    return 1
  fi
  return 0
}
ficus_workload_oom_kills() {
  local dir kills
  dir=$(ficus_workload_leaf_dir "$1") || { echo 0; return 0; }
  kills=$(sed -n 's/^oom_kill //p' "$dir/memory.events" 2>/dev/null)
  case "$kills" in ''|*[!0-9]*) echo 0 ;; *) echo "$kills" ;; esac
}
ficus_workload_oomd_count() {
  local socket="\${FICUS_BOX_HOME:-\${HOME:-}}/.ficus/runtime/launcher-counts/counts.sock" count
  [ -S "$socket" ] || return 1
  count=$(curl -q -fsS --max-time 1 --noproxy '*' --unix-socket "$socket" "http://localhost/$1" 2>/dev/null) || return 1
  case "$count" in ''|*[!0-9]*) return 1 ;; *) echo "$count" ;; esac
}
ficus_workload_baseline() {
  printf '%s:%s' "$(ficus_workload_oom_kills "$1")" "$(ficus_workload_oomd_count "$1")"
}
ficus_workload_kill_kind() {
  local dir kills full base="\${2:-0}" status="\${3:-}"
  [ "$base" != unplaced ] || return 0
  dir=$(ficus_workload_leaf_dir "$1") || return 0
  local before='' after
  case "$base" in *:*) before=\${base#*:}; base=\${base%%:*} ;; esac
  kills=$(ficus_workload_oom_kills "$1")
  case "$base" in ''|*[!0-9]*) base=0 ;; esac
  if [ "$kills" -gt "$base" ]; then
    echo ${WORKLOAD_KILL_KERNEL}
    return 0
  fi
  [ -z "$status" ] || [ "$status" = 137 ] || return 0
  if after=$(ficus_workload_oomd_count "$1"); then
    [ "$after" != 0 ] || return 0
    case "$before" in ''|*[!0-9]*) ;; *)
      [ "$after" -gt "$before" ] && echo ${WORKLOAD_KILL_OOMD}
      return 0 ;;
    esac
  fi
  full=$(sed -n 's/^full avg10=\\([0-9]*\\).*/\\1/p' "$dir/memory.pressure" 2>/dev/null)
  if [ "\${full:-0}" -ge ${OOMD_PRESSURE_EVIDENCE} ] 2>/dev/null; then
    echo ${WORKLOAD_KILL_OOMD_INFERRED}
  fi
  return 0
}
ficus_workload_kill_message() {
  case "$1" in
    ${WORKLOAD_KILL_KERNEL}) echo "[ficus] Killed by the kernel OOM killer: this box reached its memory limit." ;;
    ${WORKLOAD_KILL_OOMD}) echo "[ficus] Killed by systemd-oomd: the memory group recorded a kill." ;;
    ${WORKLOAD_KILL_OOMD_INFERRED}) echo "[ficus] Possible systemd-oomd kill: inferred from memory pressure because the kill count was unavailable." ;;
  esac
  return 0
}
ficus_workload_kill_reason() {
  ficus_workload_kill_message "$(ficus_workload_kill_kind "$@")"
}`
