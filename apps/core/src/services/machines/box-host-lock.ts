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

export function withBoxHostLock(unixUser: string, command: string, timeoutMs = DEFAULT_BOX_SSH_TIMEOUT_MS): string {
  const script = `set -e\n${boxHostLockScript(unixUser, timeoutMs)}${command}`
  return `sudo -n bash -c '${script.replace(/'/g, `'\\''`)}'`
}
