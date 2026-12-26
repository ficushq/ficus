/** Remote lock acquisition must finish well inside the SSH/stream budget.
 * Keep at least three quarters for connection setup, work and cleanup. */
export function boxLockWaitSeconds(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid box SSH timeout')
  return Math.min(180, Math.floor(timeoutMs / 4_000))
}

export const DEFAULT_BOX_SSH_TIMEOUT_MS = 30_000

export function boxProvisionLockArgs(timeoutMs: number): string {
  // argv survives sudo env_reset, unlike FICUS_BOX_LOCK_WAIT_SECONDS.
  return `--lock-wait-seconds ${boxLockWaitSeconds(timeoutMs)}`
}

/** Same lock file and inherited FD as box-provision.sh. Run INSIDE root's
 * shell, holding through every mutation/readback; never unlink the file.
 * box-provision.sh --remove unlinks it while holding it, so after locking,
 * re-check that the path still names the locked inode and otherwise reopen it,
 * within the same overall wait.
 * FICUS_HOST_ROOT is the same owned synthetic-host seam as the provisioner. */
export function boxHostLockScript(unixUser: string, timeoutMs: number): string {
  if (!/^[a-z_][a-z0-9_-]{0,30}$/.test(unixUser)) throw new Error('Invalid box unix user')
  const wait = boxLockWaitSeconds(timeoutMs)
  return `box_lock_dir="\${FICUS_HOST_ROOT:-}/run/ficus-box-locks"
[ ! -L "$box_lock_dir" ] || exit 2
install -d -m 0755 "$box_lock_dir"
box_lock_path="$box_lock_dir/ficus-box-${unixUser}.lock"
box_lock_deadline=$((SECONDS + ${wait}))
box_lock_wait=${wait}
while :; do
[ ! -L "$box_lock_path" ] || exit 2
(umask 022; touch "$box_lock_path")
exec 200<>"$box_lock_path"
if ! flock -x -w $box_lock_wait 200; then
  box_lock_holder=$(cat "$box_lock_path" 2>/dev/null)
  echo "FICUS_BOX_LOCK_TIMEOUT box=${unixUser} holder_pid=\${box_lock_holder:-unknown} wait_seconds=${wait} lock=$box_lock_path" >&2
  exit 73
fi
[ "$(stat -c %d:%i "$box_lock_path" 2>/dev/null)" != "$(stat -L -c %d:%i /dev/fd/200)" ] || break
exec 200>&-
box_lock_wait=$((box_lock_deadline - SECONDS))
[ "$box_lock_wait" -gt 0 ] || box_lock_wait=0
done
: >"$box_lock_path"
printf '%s\\n' "$$" >&200
`
}

/**
 * The one time limit of a locked command, in seconds: lock wait, every call in
 * it and their repeats. It ends on the machine before the caller's own limit
 * does, so the lock is free again when Core gives up.
 */
export function boxCallLimitSeconds(timeoutMs: number): number {
  boxLockWaitSeconds(timeoutMs) // the same validation
  const seconds = Math.floor(timeoutMs / 1_000)
  return Math.max(1, seconds - Math.min(5, Math.ceil(seconds / 2)))
}

/** Exit codes of a command that was ended at its time limit (`timeout`: TERM, then KILL). */
export function boxCallTimedOut(exitCode: number): boolean {
  return exitCode === 124 || exitCode === 137
}

/**
 * Run `command` as root on the machine, under the box's lock and one time limit.
 *
 * - `box_call_deadline` is the limit on this shell's SECONDS clock;
 *   boxUserSystemctl gives each call what is left of it. It is a little shorter
 *   than the whole limit, so that such a call can still say what did not answer.
 * - `timeout`, as root, ends whatever is still running, whoever is waiting for
 *   it. The command itself does not inherit the lock's file descriptor, so a
 *   process that outlives it cannot keep the lock.
 *
 * `limitMs` is for a caller whose own limit is longer than its lock budget.
 */
export function withBoxHostLock(
  unixUser: string,
  command: string,
  timeoutMs = DEFAULT_BOX_SSH_TIMEOUT_MS,
  limitMs = timeoutMs
): string {
  const limit = boxCallLimitSeconds(limitMs)
  const script =
    `set -e\nbox_call_deadline=${Math.max(1, limit - 3)}\n${boxHostLockScript(unixUser, timeoutMs)}` +
    `{\n${command}\n} 200>&-`
  const guard =
    `rc=0; timeout -k 2s ${limit}s bash -c "$1" box-lock || rc=$?; ` +
    `case $rc in 124|137) [ "$SECONDS" -lt ${limit} ] || ` +
    `echo "box ${unixUser}: its commands on the machine did not finish within ${limit}s" >&2 ;; esac; exit $rc`
  return `sudo -n bash -c ${quote(guard)} box-lock ${quote(script)}`
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
