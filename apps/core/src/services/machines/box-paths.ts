/**
 * Deterministic vm-box naming + home-layout derivation, and the systemd-unit
 * control seam derived from the same sandboxId.
 *
 * Pure leaf module (crypto only, no db/network imports) so that BOTH
 * box-manager (provisioning) and services/sandbox/workspace-layout (agent
 * path resolution) can derive a box's unix user / HOME without importing each
 * other — a box's paths are fully derivable from its sandboxId alone, no live
 * box or db row required. {@link boxUnitControl} lives here for the same
 * reason: box-migrate and the platform's box-control ops script need the box's
 * unit commands without pulling in box-manager's db/ssh surface.
 */

import { createHash } from 'crypto'

/** The single source of truth for a box's unix user: `box_<first 12 hex of
 *  sha256(sandboxId)>`. Must match box-provision.sh's removal guard. */
export function boxUnixUser(sandboxId: string): string {
  const hash = createHash('sha256').update(sandboxId).digest('hex').slice(0, 12)
  return `box_${hash}`
}

/** A box user's HOME (Ubuntu `useradd --create-home` default). */
export function boxHomeForUser(unixUser: string): string {
  return `/home/${unixUser}`
}

/** A box's HOME derived straight from its sandboxId. */
export function boxHome(sandboxId: string): string {
  return boxHomeForUser(boxUnixUser(sandboxId))
}

/**
 * The dot dir in a box user's HOME that holds its `server.env`, `host.env`,
 * devbox, toolchain and skills. Normal provisioning requires a canonical
 * layout.
 */
export const BOX_DOT_DIR = '.ficus'
/** A box's HOME dot dir (`<home>/.ficus`). */
export function boxDotDir(home: string): string {
  return `${home}/${BOX_DOT_DIR}`
}

/** The machine root every box runs from (box-provision.sh, the server bundle, bun). */
export const MACHINE_ROOT = '/opt/ficus'

const BOX_UNIT_PREFIX = 'ficus-box'
const USER_UNIT_PREFIX = 'ficus-sandbox-server'

/**
 * WHICH systemd manager runs a box's sandbox-server.
 *
 * - `system` — one root-owned unit per box under /etc/systemd/system
 *   (`ficus-box-<user>.service`, `User=`/`Group=<user>`, its own
 *   `ficus-box-<user>.slice`). No linger, so the box costs no `systemd --user`
 *   manager + dbus pair.
 * - `user` — the historical layout: `ficus-sandbox-server.service` inside the box
 *   user's own lingering user manager. Required by rootless docker, whose
 *   daemon IS a user service on /run/user/<uid>/docker.sock.
 */
export type BoxUnitMode = 'system' | 'user'

/**
 * The sandboxId PREFIX decides the unit mode, exactly as it decides the role
 * (#1315: "the prefix is authoritative"). `agent_*` boxes are light — they
 * never run containers (`roleWantsDocker` is false) — so they get the system
 * unit; `squad_*` / `system_manager_*` boxes keep the user manager their
 * rootless dockerd requires.
 *
 * An unknown prefix keeps the USER layout rather than falling through to the
 * agent default: role-wise an unknown id counts as an agent, but moving a live
 * legacy box onto a different unit is a change with teeth, and box-provision.sh
 * derives the same conservative default from the same prefix.
 */
export function boxUnitMode(sandboxId: string): BoxUnitMode {
  return sandboxId.startsWith('agent_') ? 'system' : 'user'
}

/** One box's three units under one naming. */
export interface BoxUnitNames {
  /** The SERVER unit — what `restart` targets, and what may be `inactive` on a
   *  perfectly healthy socket-activated box. */
  unit: string
  /** The socket unit that owns the box's 127.0.0.1:<port>. Always-on. */
  socket: string
  /** The systemd-socket-proxyd unit the socket activates. */
  proxy: string
  /** socket, proxy and server, space-joined in the order a teardown must stop
   *  them — the socket FIRST, or it re-activates the proxy mid-stop. */
  allUnits: string
}

/** The unit + the command prefixes that drive it. See {@link boxUnitControl}. */
export interface BoxUnitControl extends BoxUnitNames {
  mode: BoxUnitMode
  /** Full systemctl command prefix INCLUDING sudo: `${systemctl} restart ${unit}`. */
  systemctl: string
  /** Canonical journalctl command through `-u <unit>`; callers append limits. */
  journalctl: string
  /** The `is-active` probe of one unit in this box's manager, as one command. */
  isActiveCommandOf: (unit: string) => string
  /** The SERVER unit's `is-active` probe, as one complete command. */
  isActiveCommand: () => string
  /** The SOCKET unit's `is-active` probe. An active socket is the box's real
   *  liveness signal: it means the port is held and the chain can wake. */
  socketIsActiveCommand: () => string
  /** Apply a command to the canonical units; finalized hosts never adopt old names. */
  onHost: (fn: (names: BoxUnitNames) => string) => string
}

function unitNames(prefix: string): BoxUnitNames {
  const unit = `${prefix}.service`
  const socket = `${prefix}.socket`
  const proxy = `${prefix}-proxy.service`
  return { unit, socket, proxy, allUnits: `${socket} ${proxy} ${unit}` }
}

/**
 * The ONE seam every systemctl/journalctl string this codebase builds for a box
 * goes through, so the manager and box-provision.sh can never disagree about
 * which unit exists (the script is also passed `--unit-mode` explicitly, derived
 * from {@link boxUnitMode}).
 *
 * A user-mode box's manager is reached without ever opening a logind session
 * for the box user. `systemctl --machine=<user>@.host --user` is not used: it
 * runs `systemd-run -pPAMName=login` under the hood, so every call opened a
 * login-class session, and sessions still closing when the account was
 * deleted wedged logind on 2026-12-15. Control verbs go through
 * {@link boxUserSystemctl}; the read-only probes drop to the box user with
 * `sudo -u <user> env XDG_RUNTIME_DIR=…`. Neither PAM stack (sudo's
 * common-session-noninteractive, runuser) loads pam_systemd on Ubuntu 24.04.
 *
 * CONTRACT: the user-mode `journalctl` / `isActiveCommand()` strings reference
 * a `$uid` REMOTE shell variable, which the
 * calling command must define first (`uid=$(id -u <user>)`) — as box-manager's
 * machine snapshot does.
 */
export function boxUnitControl(input: { sandboxId: string; unixUser: string }): BoxUnitControl {
  const { unixUser } = input
  const mode = boxUnitMode(input.sandboxId)
  const asBoxUser = `sudo -u ${shellQuoteBoxPath(unixUser)} env XDG_RUNTIME_DIR=/run/user/$uid`
  const names = unitNames(mode === 'system' ? `${BOX_UNIT_PREFIX}-${unixUser}` : USER_UNIT_PREFIX)
  const systemctl = mode === 'system' ? 'sudo systemctl' : boxUserSystemctl(unixUser)
  const isActiveCommandOf =
    mode === 'system'
      ? (unit: string) => `sudo systemctl is-active ${unit}`
      : (unit: string) => `${asBoxUser} systemctl --user is-active ${unit}`
  return {
    mode,
    ...names,
    systemctl,
    journalctl:
      mode === 'system' ? `sudo journalctl -u ${names.unit}` : `${asBoxUser} journalctl --user -u ${names.unit}`,
    isActiveCommandOf,
    isActiveCommand: () => isActiveCommandOf(names.unit),
    socketIsActiveCommand: () => isActiveCommandOf(names.socket),
    onHost: (fn) => fn(names),
  }
}

/**
 * The script behind {@link boxUserSystemctl}, run by root as
 * `sh -c SCRIPT box-userctl <user> <seconds> <systemctl args…>`. Starting
 * user@<uid>.service through PID1 is a no-op while the manager runs, waits for
 * it while it is still starting, and brings it up when it is not (the
 * `--machine` transport started it too, through its login session).
 * `systemctl --user` with XDG_RUNTIME_DIR set connects straight to the
 * manager's own `$XDG_RUNTIME_DIR/systemd/private` socket, so no session bus
 * is involved. box-provision.sh's `sysu` reaches the manager the same way.
 *
 * Both calls share `<seconds>` (120 when empty). A call that was interrupted or
 * did not answer in the first half is repeated once in what is left. systemd keeps
 * working on a job whose client is gone, and a repeated stop or start joins that
 * job. A repeated restart would begin a start in progress again, so it is sent as
 * a start when systemd already took up the first one. `timeout`, as root, ends the client; systemctl says nothing then, so the
 * script names the box, the call and the reason, and exits 124 for both.
 */
export const BOX_USER_SYSTEMCTL_SCRIPT = `u=$1; t=\${2:-120}; shift 2; uid=$(id -u -- "$u") || exit 1
[ "$t" -ge 1 ] || { echo "box $u: systemctl --user $*: no time was left for this call" >&2; exit 124; }
s=$(date +%s); m=$(((t + 1) / 2)); again=1
b=$(date +%s%6N)
left() { l=$((s + m - $(date +%s))); [ "$l" -ge 1 ] || l=1; }
user() { left; timeout -k 1s "\${l}s" runuser -u "$u" -- env -u DBUS_SESSION_BUS_ADDRESS "XDG_RUNTIME_DIR=/run/user/$uid" systemctl --user "$@"; }
taken_up() {
job=$(user show -p Job --value "$1") && at=$(user show --timestamp=us+utc -p InactiveExitTimestamp --value "$1") || return 2
case $job in ''|0) at=$(date -d "\${at:-@0}" +%s%6N 2>/dev/null) || at=0; [ "$at" -ge "$b" ] ;; esac
}
while :; do
rc=0; left; timeout -k 1s "\${l}s" systemctl start "user@$uid.service" || rc=$?
if [ "$rc" = 0 ]; then
if [ "$again" = 0 ] && [ "$1" = restart ]; then
known=0; taken_up "$2" || known=$?
[ "$known" != 2 ] || { rc=124; break; }
[ "$known" = 1 ] || { shift; set -- start "$@"; }
fi
user "$@" || rc=$?
fi
[ "$rc" = 124 ] || [ "$rc" -gt 128 ] || exit "$rc"
[ "$again" = 1 ] && [ $((s + t - $(date +%s))) -ge 2 ] || break
again=0; m=$t
done
why="was interrupted (exit $rc)"
case $rc in 124|137) [ "$(date +%s)" -lt $((s + m)) ] || why="did not answer within \${t}s" ;; esac
echo "box $u: systemctl --user $* $why" >&2
exit 124`

/**
 * A complete `systemctl` command prefix for the box user's own `--user`
 * manager that opens no logind session. It is one simple command, so callers
 * can append a verb and units, capture it with `$(…)` or chain it with `&&`
 * and `||` exactly like `sudo systemctl`. It needs no remote `$uid`. Inside
 * withBoxHostLock it gets what is left of that command's time limit.
 */
export function boxUserSystemctl(unixUser: string): string {
  return (
    `sudo sh -c ${shellQuoteBoxPath(BOX_USER_SYSTEMCTL_SCRIPT)} box-userctl ${shellQuoteBoxPath(unixUser)} ` +
    '"${box_call_deadline:+$((box_call_deadline - SECONDS))}"'
  )
}

/**
 * A root command that runs `script` with bash AS the box user, with `args` as
 * `$1`, `$2`, ….
 *
 * The box user controls every name below its home at any moment, so root never
 * writes, deletes, changes or reads the contents of a file there by path: the
 * name may stand for another file by then. Running as the box user makes the
 * box's own rights decide. `timeout` stays outside, as root, because a box user
 * can stop any process that runs as it. box-provision.sh's `box_home` is the
 * same thing on the machine side; box-home-paths.test.ts guards both.
 */
export function boxUserShell(unixUser: string, script: string, args: readonly string[] = [], seconds = 60): string {
  if (!Number.isInteger(seconds) || seconds <= 0) throw new Error('invalid box command time limit')
  const words = [`cd /\n${script}`, 'box-user', ...args].map(shellQuoteBoxPath).join(' ')
  return `sudo timeout --kill-after=5s ${seconds}s runuser -u ${shellQuoteBoxPath(unixUser)} -- bash -c ${words}`
}

/** Prints the environment file of a box's server, read as the box user. */
export function readBoxServerEnvCommand(unixUser: string): string {
  return boxUserShell(
    unixUser,
    'set -eu\n[ ! -L "${1%/*}" ] && [ -f "$1" ] && [ ! -L "$1" ] || { echo "no regular server.env" >&2; exit 1; }\nhead -c 1048576 -- "$1"',
    [`${boxDotDir(boxHomeForUser(unixUser))}/server.env`],
    25
  )
}

/** Single-quote a value for safe interpolation into a remote shell command
 *  (same shape as box-manager's local helper, kept here so this stays a leaf). */
function shellQuoteBoxPath(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}
