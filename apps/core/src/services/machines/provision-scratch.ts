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
 * Root's directories are in the root directory itself. A passwordless sudoer
 * (not root) has to reach the directory made for it, so those are in a second
 * root-owned one next to it, named after the caller's group (`provision.1000`)
 * and 0710 with that group. Box users are never in that group. Callers with
 * different groups never share a directory, so none changes another's access.
 *
 * Such a caller also has to pass through the parent directory. One that exists
 * with a stricter mode gets only the search permission, not read. Its entries
 * relied on that mode, so they first lose their permissions for other users
 * (what an entry grants to its own group stays).
 *
 * A run that was killed before its own cleanup is removed by a later one of any
 * caller after a day, far beyond the longest provisioning budget.
 *
 * bootstrap.sh and scripts/setup/lib.sh are used without this module, so they
 * carry the same text; provision-scratch.test.ts keeps the copies identical.
 * It must not contain a single quote.
 */
export const PROVISION_SCRATCH_PROGRAM = `set -eu
umask 077
root=$1 uid=$2 gid=$3 parent=\${1%/*}
[ "$gid" = 0 ] || root=$root.$gid
for path in "$parent" "$root"; do
  [ ! -L "$path" ] || { echo "refusing linked provisioning directory: $path" >&2; exit 3; }
done
[ -d "$parent" ] || install -d -m 0755 -o root -g root "$parent"
if [ "$uid" != 0 ]; then
  [ -n "$(find "$parent" -prune -perm -001)" ] ||
    find "$parent" -mindepth 1 -maxdepth 1 ! -type l -exec chmod o-rwx {} +
  chmod a+x "$parent"
fi
install -d -m 0710 -o root -g "$gid" "$root"
find "$1" "$1".* -mindepth 1 -maxdepth 1 -mmin +1440 -exec rm -rf -- {} + 2>/dev/null || true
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
    `dir=$($sudo sh -c ${shellQuote(PROVISION_SCRATCH_PROGRAM)} sh ${root} "$(id -u)" "$(id -g)")`,
    `trap '$sudo rm -rf -- "$dir"' EXIT`,
    `trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM`,
    `file="$dir/${opts.fileName}"`,
    'cat > "$file"',
    `echo "${digest}  $file" | sha256sum -c - >/dev/null 2>&1 || ` +
      `{ echo 'the transferred file is incomplete; it was not used' >&2; exit 74; }`,
    opts.run,
  ].join('\n')
}
