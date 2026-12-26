import type { Machine } from './queries'
import type { SshRunner } from './ssh'

const READY = 'FICUS_MACHINE_LAYOUT=ready'
const OPERATOR_REQUIRED = 'FICUS_MACHINE_LAYOUT=operator-required'
const BOX_SET_ASIDE = 'FICUS_MACHINE_BOX_SET_ASIDE='

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Read-only counterpart of bootstrap.sh's migration-needed/pending checks.
 * Run every check under sudo, including journal enumeration, so inaccessible
 * paths cannot be mistaken for an already migrated host. root is a fixture seam.
 * Root-owned state alone decides about the machine. A box whose home is
 * unexpected is named in a line of its own before the ready line.
 */
export const MACHINE_LAYOUT_PREFLIGHT_PROGRAM = String.raw`set -eu
root=$1
needs_operator() { printf '%s\n' 'FICUS_MACHINE_LAYOUT=operator-required'; exit 0; }
for journal in "$root/var/backups/ficus-host-migrate"/machine-*; do
  [ -f "$journal/STEPS" ] || continue
  if [ ! -e "$journal/DONE" ] && [ ! -e "$journal/REVERSED" ]; then needs_operator; fi
done
# ficus-p5-bridge: refusal-only checks; never migrate or remove these paths.
old_root="$root/opt/tau"
if [ -d "$old_root" ] && [ ! -L "$old_root" ]; then needs_operator; fi
old_browser="$root/etc/systemd/system/tau-browser.service"
if [ -f "$old_browser" ] && [ ! -L "$old_browser" ]; then needs_operator; fi
if [ -f "$root/etc/apparmor.d/tau-browser-chromium" ]; then needs_operator; fi
if [ -f "$root/opt/ficus/browser/service/tau-browser.js" ]; then needs_operator; fi
for old_unit in "$root/etc/systemd/system/tau-box"-box_*; do
  if [ -f "$old_unit" ] && [ ! -L "$old_unit" ]; then needs_operator; fi
done
account_exists() {
  if getent "$1" "$2" >/dev/null; then return 0; else
    rc=$?
    [ "$rc" = 2 ] && return 1
    exit "$rc"
  fi
}
if account_exists passwd tau-browser && ! account_exists passwd ficus-browser; then needs_operator; fi
if account_exists group tau-browser && ! account_exists group ficus-browser; then needs_operator; fi
if [ -e "$root/opt/ficus" ] || [ -L "$root/opt/ficus" ]; then
  [ -d "$root/opt/ficus" ] && [ ! -L "$root/opt/ficus" ] || needs_operator
fi
aside=
for home in "$root"/home/box_*; do
  name=$(basename "$home")
  if [ ! -e "$home" ] && [ ! -L "$home" ]; then
    # The pattern itself: no box homes. Otherwise a home root cannot read.
    if [ "$name" = "box_*" ]; then continue; fi
  elif [ ! -d "$home" ] || [ -L "$home" ]; then
    needs_operator
  fi
  # Written by root when box-provision.sh set this box up with the current layout.
  proof="$root/var/lib/ficus/box-tmp/$name/layout"
  if [ -f "$proof" ] && [ ! -L "$proof" ]; then continue; fi
  # Every provision before the rename left this root-owned limits file. The
  # release that migrated boxes deleted it, and so does a removal. A provision
  # today leaves it, but writes the record above. Without that record, the box
  # still counts as not migrated, and so does its machine.
  account=$(getent passwd "$name") || {
    rc=$?
    [ "$rc" = 2 ] || exit "$rc"
  }
  uid=$(printf "%s\n" "$account" | cut -d: -f3)
  for old_limits in "$root/etc/systemd/system/user-$uid.slice.d/50-tau-box.conf" "$root/etc/systemd/system/tau-box-$name.slice.d/50-tau-box.conf"; do
    if [ -f "$old_limits" ]; then needs_operator; fi
  done
  # The home decides only whether this box is reported, never whether the
  # machine is ready.
  unexpected=
  if [ -e "$home/.tau" ] && [ ! -L "$home/.tau" ]; then unexpected=1; fi
  for old_unit in "$home/.config/systemd/user/tau-sandbox-server.service" "$home/.config/systemd/user/tau-sandbox-server.socket" "$home/.config/systemd/user/tau-sandbox-server-proxy.service"; do
    if [ -f "$old_unit" ] && [ ! -L "$old_unit" ]; then unexpected=1; fi
  done
  if [ ! -d "$home/.ficus" ] || [ -L "$home/.ficus" ]; then unexpected=1; fi
  system="$root/etc/systemd/system/ficus-box-$name.service"
  user="$home/.config/systemd/user/ficus-sandbox-server.service"
  if [ ! -f "$system" ] || [ -L "$system" ]; then
    if [ ! -f "$user" ] || [ -L "$user" ]; then unexpected=1; fi
  fi
  [ -n "$unexpected" ] || continue
  # A machine with boxes but without the current root was never set up with it.
  [ -d "$root/opt/ficus" ] || needs_operator
  aside="$aside $name"
done
for name in $aside; do printf "%s\n" "FICUS_MACHINE_BOX_SET_ASIDE=$name"; done
printf '%s\n' 'FICUS_MACHINE_LAYOUT=ready'`

export function machineLayoutPreflightCommand(root = ''): string {
  return `sudo -n bash -c ${quote(MACHINE_LAYOUT_PREFLIGHT_PROGRAM)} machine-layout-preflight ${quote(root)}`
}

/** Throw on an indeterminate probe. The automatic caller must defer without
 * claiming or updating the machine; only an explicit bootstrap may migrate it.
 */
export async function requiresMachineLayoutMigration(machine: Machine, runner?: SshRunner): Promise<boolean> {
  const ssh = runner ?? (await import('./ssh')).defaultSshRunner
  const result = await ssh.run(machine, machineLayoutPreflightCommand(), { timeoutMs: 30_000 })
  if (result.exitCode !== 0) throw new Error(`machine layout preflight failed (exit ${result.exitCode})`)
  const output = result.stdout.trim()
  if (output === OPERATOR_REQUIRED) return true
  // Boxes set aside do not hold the machine back; its bootstrap reports them.
  const lines = output.split('\n').filter((line) => !line.startsWith(BOX_SET_ASIDE))
  if (lines.length === 1 && lines[0] === READY) return false
  throw new Error('machine layout preflight returned an unknown result')
}

/**
 * The warnings of a successful bootstrap.sh run that name a box whose home it did
 * not expect. The machine is ready without them, so nothing else reports them.
 */
export function boxSetAsideWarnings(stderr: string): string[] {
  return stderr.split('\n').filter((line) => /^bootstrap\.sh: WARNING box \S+ set aside: /.test(line))
}
