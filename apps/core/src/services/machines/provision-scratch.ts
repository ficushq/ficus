import { createHash } from 'crypto'

/**
 * Where root-run provisioning files live on a machine while they are in use.
 *
 * `/tmp`, `/var/tmp` and the other world-writable directories are shared with
 * every box user on the machine, so nothing a privileged command reads, writes
 * or runs belongs there. This directory is root-owned and closed to box users.
 * Each use gets its own randomly named 0700 directory inside it.
 * `world-writable-paths.test.ts` keeps privileged paths out of the shared ones.
 */
export const PROVISION_SCRATCH_ROOT = '/var/lib/ficus/provision'

/**
 * Creates one private directory and prints its path. Runs as root under `sh -c`
 * with the arguments: root directory, uid and gid of the caller.
 *
 * The root directory is 0710 with the caller's group, because a passwordless
 * sudoer (not root) has to reach the directory made for it. Box users are never
 * in that group. A run that was killed before its own cleanup is removed by a
 * later one after a day, far beyond the longest provisioning budget.
 *
 * bootstrap.sh and scripts/setup/lib.sh are used without this module, so they
 * carry the same text; provision-scratch.test.ts keeps the copies identical.
 * It must not contain a single quote.
 */
export const PROVISION_SCRATCH_PROGRAM = `set -eu
umask 077
root=$1 uid=$2 gid=$3
for path in "\${root%/*}" "$root"; do
  [ ! -L "$path" ] || { echo "refusing linked provisioning directory: $path" >&2; exit 3; }
done
[ -d "\${root%/*}" ] || install -d -m 0755 -o root -g root "\${root%/*}"
install -d -m 0710 -o root -g "$gid" "$root"
find "$root" -mindepth 1 -maxdepth 1 -mmin +1440 -exec rm -rf -- {} + 2>/dev/null || true
[ "\${4:-}" != prepare ] || exit 0
dir=$(mktemp -d "$root/run.XXXXXXXX")
chown "$uid:$gid" "$dir"
printf "%s\\n" "$dir"`

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * One remote command that receives `content` on stdin, stores it in a private
 * directory, runs `run` with `"$file"` naming it, and removes the directory on
 * every exit. One command, because the path then never has to be known before
 * it exists, and no lost connection between two commands can leave it behind.
 *
 * The stored bytes are checked against their sha256 before `run` starts: a
 * connection that drops mid-transfer ends stdin early, and a truncated script
 * or archive must not be used.
 */
export function buildScratchFileCommand(opts: {
  fileName: string
  content: string | Uint8Array
  run: string
  /** Test seam; production always uses {@link PROVISION_SCRATCH_ROOT}. */
  root?: string
}): string {
  if (!/^[a-z0-9.-]+$/.test(opts.fileName)) throw new Error(`invalid scratch file name: ${opts.fileName}`)
  const digest = createHash('sha256').update(opts.content).digest('hex')
  const root = shellQuote(opts.root ?? PROVISION_SCRATCH_ROOT)
  return [
    'set -eu',
    'sudo=; [ "$(id -u)" = 0 ] || sudo=sudo',
    // Under sudo the group stays the SSH user's, so a root-run restore does not
    // close the directory to a bootstrap that is running as that user.
    `dir=$($sudo sh -c ${shellQuote(PROVISION_SCRATCH_PROGRAM)} sh ${root} "$(id -u)" "\${SUDO_GID:-$(id -g)}")`,
    `trap '$sudo rm -rf -- "$dir"' EXIT`,
    `trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM`,
    `file="$dir/${opts.fileName}"`,
    'cat > "$file"',
    `echo "${digest}  $file" | sha256sum -c - >/dev/null 2>&1 || ` +
      `{ echo 'the transferred file is incomplete; it was not used' >&2; exit 74; }`,
    opts.run,
  ].join('\n')
}
