#!/usr/bin/env bash
#
# Ficus box provisioning
# ====================
# Creates (or removes) ONE per-sandbox "box": a dedicated unix user that runs
# the Ficus sandbox server as a systemd service — either a per-box SYSTEM unit or
# a lingering systemd --user service, see --unit-mode.
#
# A box is THREE units, not one (spec D2, "socket activation + idle self-exit"):
#   <prefix>.socket        ListenStream=127.0.0.1:<port>. The only always-on
#                          unit; owns the box's port whether or not a server
#                          process exists, and activates the proxy below.
#   <prefix>-proxy.service systemd-socket-proxyd --exit-idle-time=30s <sock>,
#                          Requires=/After= the server, so the first connection
#                          after an idle exit brings the server back.
#   <prefix>.service       the bun server, bound to a UNIX socket
#                          (EXECUTOR_SOCKET) and exiting 0 after
#                          EXECUTOR_IDLE_EXIT_MS of quiet. NOT enabled: only the
#                          socket is, so an idle box costs zero RAM (measured
#                          2026-09-01 on a test host: 39 idle bun servers =
#                          1,672 MB).
# <prefix> is `ficus-box-<user>` in system mode and `ficus-sandbox-server` in user
# mode. Installed onto the host
# by bootstrap.sh at /opt/ficus/bin/box-provision.sh; INVOKED by the slice-2
# manager, never during bootstrap itself.
#
# Target OS : Ubuntu 24.04 LTS ONLY (systemd 255, bash 5.2).
# Privilege : provisioning/publication require root or a passwordless sudoer.
#             --prepare-nix-cache and --recover-docker-state run unprivileged
#             as the box user.
# Idempotent: safe to re-run — user creation, dirs, unit install, and linger all
#             check-then-act; --remove on an absent user is a no-op success.
# No secrets: embeds NO credentials. The server config/secrets arrive out-of-band
#             on the stdin of a later --write-server-env run by the slice-2
#             manager; the unit tolerates the absence of that file (and of the
#             server bundle) and simply starts once they appear.
#
# Box user naming convention (informational — the user is passed in as --unix-user,
# this script does NOT derive it): the manager names box users `box_<hash>`, where
# <hash> is the first 12 hex chars of sha256(sandboxId).
#
# --unix-user validation (security): provisioning accepts the general account
# charset `^[a-z_][a-z0-9_-]{0,30}$`. REMOVAL is stricter and only ever acts on
# `box_<12 hex>` users (AND requires a real UID >= 1000) — it will never archive
# or delete a host account like `root` or `ubuntu`. --port is validated as an
# integer in 1024-65535 before it is written into the systemd unit.
#
# Usage:
#   Provision (port required):
#     box-provision.sh --sandbox-id <id> --unix-user <user> --port <port> \
#                      [--unit-mode system|user] [--with-docker]
#   Restore/remove (port unused and optional):
#     box-provision.sh --unix-user <user> --remove
#     box-provision.sh --unix-user <user> --restore <tar>
#     box-provision.sh --unix-user <user> --restore-stream \
#                      --codec <gzip|zstd> --state-dirs "<dirs>"
#
#   Server environment (port unused, KEY=value lines on stdin):
#     box-provision.sh --unix-user <user> --unit-mode system|user --write-server-env
#
#   Cache maintenance (port unused):
#     box-provision.sh --unix-user <user> --prepare-nix-cache [--keep-private-nix-objects]
#     box-provision.sh --sandbox-id devbox-prewarm-<role>-<machine> \
#                      --unix-user <user> --publish-nix-cache
#
#   Rootless Docker recovery (docker.service ExecStartPre, port unused):
#     box-provision.sh --unix-user <user> --recover-docker-state
#
# --port <port>
#            --port is required for provisioning only. Restore and removal do
#            not configure or connect to a server port, so they may omit it. If
#            supplied in any mode, it must be a separate value in 1024-65535.
#
# --lock-wait-seconds <seconds>
#            Bounded whole-run lock acquisition (default180s). Core passes a
#            value below its SSH/stream deadline; argv survives sudo env_reset.
#            Timeout exits73 naming the holder, before mutation/containment.
#
# --defer-socket-start
#            Internal idle-runtime adoption only. The owning Core holds setup
#            and host admission fences; leave the socket inactive until it has
#            published server.env and started the replacement server.
#
# --unit-mode system|user
#            WHICH systemd manager runs the box server. Defaults from
#            --sandbox-id: `agent_*` → system, everything else (`squad_*`,
#            `system_manager_*`, and any legacy/unknown id) → user, matching
#            box-manager's `boxUnitControl` seam exactly — the two sides must
#            never disagree about which unit exists, so the manager passes the
#            flag explicitly.
#
#            user   — today's layout: `ficus-sandbox-server.service` under the box
#                     user's own lingering `systemd --user` manager. Required
#                     for --with-docker (rootless dockerd IS a user service).
#            system — one root-owned unit per box,
#                     /etc/systemd/system/ficus-box-<user>.service with
#                     User=/Group=<user> and Slice=ficus-box-<user>.slice. No
#                     linger, so a light box costs no `systemd --user` + dbus
#                     pair (measured 2026-09-01 on a test host: ~13 MB per box
#                     × 45 managers ≈ 585 MB of pure idle overhead).
#
#            Mode changes are MIGRATED, detected from what is on disk (never
#            from the flag): re-provisioning a box that carries the other mode's
#            unit tears that one down (stop, disable, remove its unit + slice
#            drop-in, drop linger when leaving user mode) before installing the
#            new one.
#
# --write-server-env
#            Read the box server's environment from stdin (never argv, which every
#            user on the host can read) and store it 0600 in ~/.ficus/server.env,
#            written AS the box user (see "Files in a box's home"). A system-mode
#            unit is read by PID1, which is root, so that unit gets its own
#            root-only copy instead of a path in the home (see unit_env_path).
#            Like removal, only ever acts on box_<12 hex> users.
#
# --with-docker  Provision a per-box ROOTLESS dockerd as the box user's own
#            systemd --user service (default OFF). Squad + system-manager boxes
#            pass it; agent (light) boxes do NOT (they never run containers),
#            mirroring k8s where the agent role skips dockerd. Requires the box
#            user's linger (enabled here) + a /etc/subuid+/etc/subgid range
#            (useradd auto-allocates on Ubuntu 24.04; allocated here if missing).
#            The daemon listens on unix:///run/user/<uid>/docker.sock. NO shared
#            rootful daemon is ever started — bootstrap.sh masks the system one.
#            Requires cgroup v2 CPU/memory controllers and verified root-owned
#            user-<uid>.slice caps above the user manager, daemon and containers.
#            Failed containment/startup is fatal, including on existing boxes.
#
# On provisioning, the box user's useradd-assigned UID (NOT deterministic) is
# printed as the sole stdout line `FICUS_BOX_UID=<uid>` so the caller (box-manager)
# can bake DOCKER_HOST. All other output goes to stderr.
#
# --remove   Stop all three units (socket first, so it cannot re-activate the
#            proxy mid-teardown), disable linger, stop the user manager, end
#            the user's logind sessions and processes and wait (bounded) until
#            none remain, ARCHIVE the whole home to
#            /opt/ficus/archive/<user>-<epoch>.tar.gz (timestamped, never
#            overwriting), then `userdel -r`. If a session or process is still
#            there at the bound, exit 76 (BOX_SESSIONS_REMAIN_EXIT) without
#            deleting the account (the check runs before the archive and again
#            before `userdel`, so a failure at the second leaves the archive);
#            running --remove again is safe. The archive includes the workspace;
#            slice 2's manager must pull any archives it cares about BEFORE
#            calling --remove.
#
# --restore <tar>
#            Extract a previously pulled state archive (gzip'd tar whose top
#            members are the box's state dirs — `.private` for agent/
#            system-manager boxes, and `workspace` alongside `.private` for a
#            SQUAD box — pushed to <tar> by a core-side caller holding an
#            at-rest archive; box MIGRATION does not use this mode, it streams
#            host→host via --restore-stream below)
#            into the box user's HOME, then lock every member (workspace 0755,
#            private trees 0700). The extraction runs AS the box user, so
#            everything it creates belongs to the box. Idempotent — overwriting an
#            existing tree is fine. A missing/empty <tar> is a successful no-op
#            (mirrors the pull side, which emits an EMPTY archive for a box that
#            had nothing to archive). Like removal, restore only ever acts on
#            box_<12 hex> users.
#
# --restore-stream --codec <gzip|zstd> --state-dirs "<dirs>"
#            The STREAMING sibling of --restore, used by box migration: the tar
#            arrives on STDIN (piped straight from the source machine's `tar c`
#            over SSH) and is extracted into the box HOME without ever being
#            staged on this host's disk — a multi-GB squad ~/workspace would
#            otherwise need transient headroom equal to itself, on a machine
#            that may be migrating BECAUSE of disk pressure.
#            --codec must equal the codec the SOURCE wrote with: a stream can
#            only be read once, so unlike --restore this mode cannot re-read the
#            archive to learn anything about it. For the same reason the members
#            to lock are supplied as --state-dirs (the role-derived set) rather
#            than listed from the tar. Modes are applied by the SAME helper
#            --restore uses (workspace 0755, private trees 0700), so the two
#            paths cannot drift. Like removal, only ever acts on
#            box_<12 hex> users.

set -euo pipefail

ORIGINAL_ARGS=("$@")

SANDBOX_ID=""
UNIX_USER=""
PORT=""
PORT_SUPPLIED=false
REMOVE=false
RESTORE=false
RESTORE_TAR=""
RESTORE_STREAM=false
CODEC="gzip"
STATE_DIRS=""
STAGING_ID=""
WITH_DOCKER=false
DEFER_SOCKET_START=false
UNIT_MODE=""
PRINT_SUBID_START=false
PRINT_SLICE_LIMITS=false
PRINT_UNITS=false
PRINT_PORT_GUARD=false
PREPARE_NIX_CACHE=false
RECOVER_DOCKER_STATE=false
KEEP_PRIVATE_NIX_OBJECTS=false
PUBLISH_NIX_CACHE=false
WRITE_SERVER_ENV=false
MEMTOTAL_KB_OVERRIDE=""
SWAPTOTAL_KB_OVERRIDE=""
BOX_COUNT_OVERRIDE=""
PRINT_HOST_FLOORS=false
NPROC_OVERRIDE=""
BOX_LOCK_WAIT_SECONDS="${FICUS_BOX_LOCK_WAIT_SECONDS:-180}"

# The subordinate-id maps ensure_subid_range allocates from. Real paths in
# production; overridable ONLY so the side-effect-free --print-subid-start dry run
# can point the overlap scan at test fixtures (mirrors bootstrap's
# --print-egress-ruleset). Nothing else changes these.
SUBUID_FILE="/etc/subuid"
SUBGID_FILE="/etc/subgid"

# Test seam: a temp root every host path this script reads or writes is placed
# under (never a path written INTO a unit). Empty in production; only
# box-provision.test.sh sets it.
FICUS_HOST_ROOT="${FICUS_HOST_ROOT:-}"
SYSTEMD_SYSTEM_DIR="${FICUS_HOST_ROOT}/etc/systemd/system"
# Read (never written) to count the host's box accounts for the floor pool.
PASSWD_FILE="${FICUS_HOST_ROOT}/etc/passwd"
# Linux pressure stall information; read to classify a reload timeout.
HOST_PRESSURE_MEMORY_FILE="${FICUS_HOST_ROOT}/proc/pressure/memory"
LINGER_DIR="${FICUS_HOST_ROOT}/var/lib/systemd/linger"

# The box HOME dot dir: host.env and server.env (the units' EnvironmentFiles),
# the box's devbox and toolchain, its skills.
HOME_DOT_DIR=".ficus"

# Provisioning requires the finalized machine and box layout.

while [ "$#" -gt 0 ]; do
  case "$1" in
    --sandbox-id)
      SANDBOX_ID="${2:-}"
      shift 2
      ;;
    --unix-user)
      UNIX_USER="${2:-}"
      shift 2
      ;;
    --port)
      # Do not consume another option as the value. Besides producing a precise
      # error, this keeps mode flags such as --restore-stream from disappearing
      # when a caller accidentally emits a bare --port.
      if [ "$#" -lt 2 ] || [[ "${2}" == --* ]]; then
        echo "box-provision.sh: --port requires a value" >&2
        exit 2
      fi
      PORT="${2}"
      PORT_SUPPLIED=true
      shift 2
      ;;
    --lock-wait-seconds)
      if [ "$#" -lt 2 ] || [[ ! "${2}" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
        echo 'box-provision.sh: --lock-wait-seconds requires a nonnegative number' >&2
        exit 2
      fi
      BOX_LOCK_WAIT_SECONDS="$2"
      shift 2
      ;;
    --defer-socket-start)
      # Internal normal-reconciliation handoff: Core already claimed an idle
      # socket. Do not reopen it before server.env and the new server are ready.
      DEFER_SOCKET_START=true
      shift
      ;;
    --with-docker)
      WITH_DOCKER=true
      shift
      ;;
    --unit-mode)
      UNIT_MODE="${2:-}"
      shift 2
      ;;
    --prepare-nix-cache)
      PREPARE_NIX_CACHE=true
      shift
      ;;
    --recover-docker-state)
      # docker.service's ExecStartPre: clear what a killed rootless daemon left
      # behind (see recover_docker_state). Unprivileged, never provisions.
      RECOVER_DOCKER_STATE=true
      shift
      ;;
    --keep-private-nix-objects)
      # Set by in-session callers (after a Devbox install): other box commands
      # may be running Nix, so only the concurrency-safe prune-packed runs.
      KEEP_PRIVATE_NIX_OBJECTS=true
      shift
      ;;
    --publish-nix-cache)
      PUBLISH_NIX_CACHE=true
      shift
      ;;
    --write-server-env)
      WRITE_SERVER_ENV=true
      shift
      ;;
    --remove)
      REMOVE=true
      shift
      ;;
    --restore)
      RESTORE=true
      RESTORE_TAR="${2:-}"
      shift 2
      ;;
    --restore-stream)
      RESTORE_STREAM=true
      shift
      ;;
    --codec)
      CODEC="${2:-}"
      shift 2
      ;;
    --state-dirs)
      STATE_DIRS="${2:-}"
      shift 2
      ;;
    --staging-id)
      STAGING_ID="${2:-}"
      shift 2
      ;;
    --print-slice-limits)
      # Side-effect-free dry run: print the per-box slice resource limits this
      # host would install (MemoryLow/MemoryHigh/MemoryMax/MemorySwapMax/
      # TasksMax/CPUQuota), then exit. Pair with --memtotal-kb, --swaptotal-kb,
      # --box-count and --nproc to pin the host. Used by tests.
      PRINT_SLICE_LIMITS=true
      shift
      ;;
    --memtotal-kb)
      MEMTOTAL_KB_OVERRIDE="${2:-}"
      shift 2
      ;;
    --swaptotal-kb)
      # Dry-run seam like --memtotal-kb: pin the host's swap size.
      SWAPTOTAL_KB_OVERRIDE="${2:-}"
      shift 2
      ;;
    --box-count)
      # Dry-run seam: pin the number of boxes sharing the floor pool.
      BOX_COUNT_OVERRIDE="${2:-}"
      shift 2
      ;;
    --print-host-floors)
      # Side-effect-free dry run: print the host-level slice floors
      # (install_host_memory_floors) as <slice>=<bytes>, then exit.
      PRINT_HOST_FLOORS=true
      shift
      ;;
    --nproc)
      NPROC_OVERRIDE="${2:-}"
      shift 2
      ;;
    --print-units)
      # Side-effect-free dry run: print the THREE unit files this invocation
      # would install — server, socket, proxy — each as a `# path: <path>`
      # header then the file body, then exit. Pair with
      # --unit-mode/--unix-user/--port/--sandbox-id. Used by tests.
      PRINT_UNITS=true
      shift
      ;;
    --print-port-guard)
      # Side-effect-free dry run: print the slice drop-in that keeps this box's
      # processes off the Ficus port range (see render_port_guard), then exit.
      # Pair with --unit-mode/--port. Used by tests.
      PRINT_PORT_GUARD=true
      shift
      ;;
    --print-subid-start)
      # Side-effect-free dry run: scan the subuid/subgid maps and print the start
      # ensure_subid_range would allocate for a fresh 65536 block, then exit. No
      # useradd, no tee, no sudo. Used by tests to assert the overlap scan.
      PRINT_SUBID_START=true
      shift
      ;;
    --subuid-file)
      SUBUID_FILE="${2:-}"
      shift 2
      ;;
    --subgid-file)
      SUBGID_FILE="${2:-}"
      shift 2
      ;;
    *)
      echo "box-provision.sh: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

# --- Unit mode ---------------------------------------------------------------
#
# Resolved BEFORE anything privileged runs so the --with-docker conflict below
# is caught by argument validation rather than half-way through a provision.
# The default is derived from the sandboxId PREFIX — the same authority that
# decides a box's role (#1315) — and is mirrored 1:1 by box-manager's
# `boxUnitControl` seam, which also passes --unit-mode explicitly. An unknown
# prefix (a legacy id that is neither agent_/squad_/system_manager_) keeps the
# historical user-manager layout: unknown must never silently move a live box
# onto a different unit.
if [ -z "${UNIT_MODE}" ]; then
  case "${SANDBOX_ID}" in
    agent_*) UNIT_MODE="system" ;;
    *) UNIT_MODE="user" ;;
  esac
fi
case "${UNIT_MODE}" in
  system | user) ;;
  *)
    echo "box-provision.sh: invalid --unit-mode '${UNIT_MODE}' (must be system or user)" >&2
    exit 2
    ;;
esac

# Rootless docker IS a systemd --user service (dockerd-rootless-setuptool writes
# ~/.config/systemd/user/docker.service and the daemon listens on
# /run/user/<uid>/docker.sock, which only a user manager + linger create). A
# docker box therefore cannot drop its user manager; refuse the combination
# loudly instead of provisioning a box whose docker socket never appears.
if [ "${WITH_DOCKER}" = true ] && [ "${UNIT_MODE}" = "system" ]; then
  echo "box-provision.sh: --with-docker requires --unit-mode user (rootless docker needs the box user's systemd --user manager)" >&2
  exit 2
fi

# Subordinate-id allocation: one 65536-wide block per box user, starting here.
SUBID_COUNT=65536
SUBID_BASE=100000

# Highest (start+count) end across all entries in a subuid/subgid map file,
# floored at SUBID_BASE (the conventional base for the first block). Returns
# SUBID_BASE for an absent/empty file. Malformed lines are skipped defensively.
# Read-only + unprivileged: the maps are world-readable.
# --- Per-box resource limits -------------------------------------------------
#
# Every box runs under its own user-<uid>.slice. The cpu/memory/pids
# controllers are delegated to user slices, so CPU is already fair-shared per
# box — but MemoryHigh/MemoryMax defaulted to infinity, so ONE box's build
# (measured 2026-09-01: four rustc @650MB + go + a 1.8GB Chromium on an 8GB
# host carrying 53 boxes) drove the host to ~80MB free and 180MB/s of
# page-cache re-reads, and every co-located sandbox-server stopped answering
# health probes: the squad box flapped "Box server unresponsive → Starting →
# Running" for an hour. The drop-in below caps each box relative to host RAM:
# memory.high throttles the greedy slice before it can starve the others, and
# memory.max is the hard stop (the kernel OOM-kills inside THAT slice only).
# TasksMax bounds fork bombs the same way. Written as root under
# /etc/systemd/system so a box user cannot raise its own limits.
#
# The memory model (docs/wiki/machines/memory-model.md): a box may BURST to a
# sizable share of an otherwise idle host, and neighbors are protected by
# memory floors (MemoryLow), a little swap, and systemd-oomd killing the
# box's own workloads under sustained pressure, not only by the cap. One box
# taking ~8 GB of a 16 GB host at once (incident 2026-11-16) was still too much,
# so the caps scale with host size: a percentage on large hosts, most of the
# host on small ones (where the floors, swap and oomd protect the neighbors).
#   reserve    R    = max(SLICE_HOST_RESERVE_FLOOR, SLICE_HOST_RESERVE_PCT% of MemTotal)
#   MemoryMax       = min(MemTotal - R, max(SLICE_MEMORY_MAX_PCT%, SLICE_MEMORY_MAX_FLOOR))
#   MemoryHigh      = min(MemoryMax - SLICE_MEMORY_HIGH_HEADROOM,
#                         max(SLICE_MEMORY_HIGH_PCT%, SLICE_MEMORY_HIGH_FLOOR))
# 2 GiB host: 1.5 / 1.25 GiB; 4 GiB: 3 / 2.5; 8 GiB: 3.2 / 2.5; 16 GiB: 6.4 / 4.8.
# Every box role gets the same caps (the database-squad 45%/50% special case
# went with the flat percentages).
SLICE_HOST_RESERVE_FLOOR_KB=$((512 * 1024))
SLICE_HOST_RESERVE_PCT=10
SLICE_MEMORY_MAX_PCT=40
SLICE_MEMORY_MAX_FLOOR_KB=$((3 * 1024 * 1024))
SLICE_MEMORY_HIGH_PCT=30
SLICE_MEMORY_HIGH_FLOOR_KB=$((2560 * 1024))
SLICE_MEMORY_HIGH_HEADROOM_KB=$((256 * 1024))
# Protection floor (MemoryLow): memory the kernel reclaims from a box only when
# every unprotected page on the host is gone, so a greedy neighbor reclaims
# from itself first. At most SLICE_MEMORY_LOW_MAX per box, and all box floors
# together stay within SLICE_MEMORY_LOW_POOL_PCT% of the box budget
# (MemTotal - R): 57 boxes x 256 MiB would be 14.6 GB on a 16 GB host. The
# share is recomputed from the box count on every provision, and the parent
# slices carry the pool as a hard bound in between (install_host_memory_floors).
SLICE_MEMORY_LOW_MAX_KB=$((256 * 1024))
SLICE_MEMORY_LOW_POOL_PCT=40
# Swap: one box may use at most this share of the host's swap, so a single box
# cannot fill it and leave the others nothing to page to.
SLICE_SWAP_MAX_PCT=25
# Host-critical floors, as shares of the reserve R: system.slice (systemd,
# journald, sshd, every box's socket proxy, the browser service) and the
# provisioning user's own session slice (Core's SSH commands and tunnels; root
# is user-0). These keep the control path answering under pressure.
HOST_SYSTEM_MEMORY_LOW_PCT=50
HOST_ADMIN_MEMORY_LOW_PCT=25
SLICE_TASKS_MAX=8192
# CPU: one box may use at most half the host's cores (never below one full
# core). Memory caps (above) stop a build from paging the host out; this stops
# it from taking every core, so co-located sandbox-servers keep answering.
SLICE_CPU_SHARE_PCT=50

# How long a socket-activated box server stays resident with nothing to do
# before it exits(0) and hands the port back to its .socket unit. Measured
# 2026-09-01 on a test host: 39 idle bun servers held 1,672 MB — the whole
# point of the socket layout. The gate that makes the exit safe (no live bash
# invocation, no open shell, no active watcher) lives in the server itself;
# see packages/sandbox-server/src/services/idle-exit.ts.
IDLE_EXIT_MS=600000

host_nproc() {
  if [ -n "${NPROC_OVERRIDE}" ]; then
    printf '%s' "${NPROC_OVERRIDE}"
    return
  fi
  nproc
}

# The parallelism a box's builds should default to: half the host's cores,
# at least one. Written to ~/.ficus/host.env as FICUS_BOX_CPUS; the server derives
# CARGO_BUILD_JOBS / MAKEFLAGS / GOMAXPROCS / CMAKE_BUILD_PARALLEL_LEVEL for
# every child it spawns unless the caller set them explicitly.
box_cpus() {
  local n
  n="$(host_nproc)"
  case "${n}" in
    ''|*[!0-9]*)
      echo "box-provision.sh: could not read nproc (${n:-empty})" >&2
      return 1
      ;;
  esac
  local cpus=$(( n * SLICE_CPU_SHARE_PCT / 100 ))
  [ "${cpus}" -lt 1 ] && cpus=1
  printf '%s' "${cpus}"
}

host_memtotal_kb() {
  if [ -n "${MEMTOTAL_KB_OVERRIDE}" ]; then
    printf '%s' "${MEMTOTAL_KB_OVERRIDE}"
    return
  fi
  awk '/^MemTotal:/ {print $2}' /proc/meminfo
}

host_swaptotal_kb() {
  if [ -n "${SWAPTOTAL_KB_OVERRIDE}" ]; then
    printf '%s' "${SWAPTOTAL_KB_OVERRIDE}"
    return
  fi
  awk '/^SwapTotal:/ {print $2}' /proc/meminfo
}

# Box accounts on this host (box_<12 hex>), and how many of them run under the
# system manager (a ficus-box-<user>.service unit). Read from the account and
# unit files only: never from box homes, and never refusing anything.
host_box_count() {
  if [ -n "${BOX_COUNT_OVERRIDE}" ]; then
    printf '%s' "${BOX_COUNT_OVERRIDE}"
    return
  fi
  local n
  n="$(awk -F: '$1 ~ /^box_[0-9a-f]{12}$/ { n++ } END { print n + 0 }' "${PASSWD_FILE}" 2>/dev/null)" || n=0
  # The box being provisioned counts even before its account exists.
  if [[ "${UNIX_USER}" =~ ^box_[0-9a-f]{12}$ ]] && ! awk -F: -v u="${UNIX_USER}" '$1 == u { found = 1 } END { exit !found }' "${PASSWD_FILE}" 2>/dev/null; then
    n=$((n + 1))
  fi
  [ "${n:-0}" -ge 1 ] || n=1
  printf '%s' "${n}"
}

host_system_box_count() {
  local n=0 unit
  for unit in "${SYSTEMD_SYSTEM_DIR}"/ficus-box-box_*.service; do
    # The server unit only, never its -proxy sibling.
    [[ "${unit##*/}" =~ ^ficus-box-box_[0-9a-f]{12}\.service$ ]] && [ -f "${unit}" ] && n=$((n + 1))
  done
  printf '%s' "${n}"
}

min_kb() { if [ "$1" -le "$2" ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }
max_kb() { if [ "$1" -ge "$2" ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

read_memtotal_kb() {
  local total_kb
  total_kb="$(host_memtotal_kb)"
  case "${total_kb}" in
    ''|*[!0-9]*)
      echo "box-provision.sh: could not read MemTotal (${total_kb:-empty})" >&2
      return 1
      ;;
  esac
  printf '%s' "${total_kb}"
}

# The memory kept for the host's own services: R in the model above.
host_reserve_kb() {
  max_kb "${SLICE_HOST_RESERVE_FLOOR_KB}" "$(( $1 * SLICE_HOST_RESERVE_PCT / 100 ))"
}

# One box's protection floor: its share of the floor pool, at most
# SLICE_MEMORY_LOW_MAX. Args: MemTotal kB, number of boxes.
box_memory_low_kb() {
  local reserve pool
  reserve="$(host_reserve_kb "$1")"
  pool=$(( ($1 - reserve) * SLICE_MEMORY_LOW_POOL_PCT / 100 ))
  min_kb "${SLICE_MEMORY_LOW_MAX_KB}" "$(( pool / $2 ))"
}

# Prints this box's slice properties, one KEY=VALUE per line: MemoryLow,
# MemoryHigh, MemoryMax, MemorySwapMax (bytes), TasksMax and CPUQuota.
slice_limits() {
  local total_kb reserve_kb high_kb max_kb low_kb swap_kb boxes
  total_kb="$(read_memtotal_kb)" || return 1
  reserve_kb="$(host_reserve_kb "${total_kb}")"
  max_kb="$(min_kb "$(( total_kb - reserve_kb ))" \
    "$(max_kb "$(( total_kb * SLICE_MEMORY_MAX_PCT / 100 ))" "${SLICE_MEMORY_MAX_FLOOR_KB}")")"
  high_kb="$(min_kb "$(( max_kb - SLICE_MEMORY_HIGH_HEADROOM_KB ))" \
    "$(max_kb "$(( total_kb * SLICE_MEMORY_HIGH_PCT / 100 ))" "${SLICE_MEMORY_HIGH_FLOOR_KB}")")"
  boxes="$(host_box_count)"
  case "${boxes}" in
    ''|*[!0-9]*|0)
      echo "box-provision.sh: invalid box count (${boxes:-empty})" >&2
      return 1
      ;;
  esac
  low_kb="$(box_memory_low_kb "${total_kb}" "${boxes}")"
  swap_kb="$(host_swaptotal_kb)"
  case "${swap_kb}" in
    ''|*[!0-9]*) swap_kb=0 ;;
  esac
  local n quota
  n="$(host_nproc)"
  case "${n}" in
    ''|*[!0-9]*)
      echo "box-provision.sh: could not read nproc (${n:-empty})" >&2
      return 1
      ;;
  esac
  quota=$(( n * SLICE_CPU_SHARE_PCT ))
  [ "${quota}" -lt 100 ] && quota=100
  printf 'MemoryLow=%s\nMemoryHigh=%s\nMemoryMax=%s\nMemorySwapMax=%s\nTasksMax=%s\nCPUQuota=%s%%\n' \
    "$(( low_kb * 1024 ))" "$(( high_kb * 1024 ))" "$(( max_kb * 1024 ))" \
    "$(( swap_kb * SLICE_SWAP_MAX_PCT / 100 * 1024 ))" "${SLICE_TASKS_MAX}" "${quota}"
}

# Host-level memory floors (MemoryLow) for the slices ABOVE the boxes, written
# on every provision (only rewritten when the value changed) and reloaded by
# install_slice_limits' daemon-reload:
#   system.slice          host services, so the control path keeps working
#   user-0.slice and the provisioning user's own user-<uid>.slice
#   user.slice            the user-mode boxes' floors plus the two above
#   ficus.slice, ficus-box.slice   the system-mode boxes' floors
# A child's floor is only effective up to its parent's, so the parents are the
# hard bound on the total even when a box provisioned earlier (with fewer
# neighbors) still carries a larger share.
host_memory_floors() {
  local total_kb reserve_kb boxes system_boxes user_boxes low_kb system_low admin_low admin_uid
  total_kb="$(read_memtotal_kb)" || return 1
  reserve_kb="$(host_reserve_kb "${total_kb}")"
  boxes="$(host_box_count)"
  system_boxes="$(host_system_box_count)"
  # The box being provisioned in system mode may not have its unit yet.
  if [ "${UNIT_MODE}" = system ] && [ ! -f "$(system_unit_path)" ]; then
    system_boxes=$((system_boxes + 1))
  fi
  [ "${system_boxes}" -le "${boxes}" ] || system_boxes="${boxes}"
  user_boxes=$((boxes - system_boxes))
  low_kb="$(box_memory_low_kb "${total_kb}" "${boxes}")"
  system_low=$(( reserve_kb * HOST_SYSTEM_MEMORY_LOW_PCT / 100 ))
  admin_low=$(( reserve_kb * HOST_ADMIN_MEMORY_LOW_PCT / 100 ))
  admin_uid="${SUDO_UID:-0}"
  [[ "${admin_uid}" =~ ^[0-9]+$ ]] || admin_uid=0
  printf 'system.slice=%s\n' "$(( system_low * 1024 ))"
  printf 'user-0.slice=%s\n' "$(( admin_low * 1024 ))"
  local user_slice_kb=$(( user_boxes * low_kb + admin_low ))
  if [ "${admin_uid}" != 0 ]; then
    printf 'user-%s.slice=%s\n' "${admin_uid}" "$(( admin_low * 1024 ))"
    user_slice_kb=$(( user_slice_kb + admin_low ))
  fi
  printf 'user.slice=%s\n' "$(( user_slice_kb * 1024 ))"
  printf 'ficus.slice=%s\n' "$(( system_boxes * low_kb * 1024 ))"
  printf 'ficus-box.slice=%s\n' "$(( system_boxes * low_kb * 1024 ))"
}

HOST_FLOOR_DROPIN=50-ficus-memory-floor.conf

# Writes host_memory_floors as one drop-in per slice. Returns 0 either way the
# content compares; the caller's daemon-reload applies it.
install_host_memory_floors() {
  local floors line slice bytes dir file
  floors="$(host_memory_floors)" || return 1
  while IFS= read -r line; do
    slice="${line%%=*}"
    bytes="${line#*=}"
    dir="${SYSTEMD_SYSTEM_DIR}/${slice}.d"
    file="${dir}/${HOST_FLOOR_DROPIN}"
    if [ "$(cat "${file}" 2>/dev/null)" = "$(printf '[Slice]\nMemoryLow=%s' "${bytes}")" ]; then
      continue
    fi
    "${SUDO[@]}" install -d -m 0755 "${dir}" || return 1
    printf '[Slice]\nMemoryLow=%s\n' "${bytes}" | install_shared_root_file "${file}" || return 1
  done <<<"${floors}"
}

# Replaces a root-owned file that every box on the host shares with stdin.
# Concurrent provisions write these at the same time, and install(1) unlinks
# the old file and then creates the new one exclusively, so one of two writers
# failed with "File exists" and its provision with it. Each writer installs
# its own temporary file (not *.conf, so systemd never reads it) and renames
# it into place: the rename is atomic, and the last writer wins.
install_shared_root_file() { # PATH
  local tmp="$1.tmp.$$"
  if "${SUDO[@]}" install -o root -g root -m 0644 /dev/stdin "${tmp}" && "${SUDO[@]}" mv -fT "${tmp}" "$1"; then
    return 0
  fi
  "${SUDO[@]}" rm -f "${tmp}"
  return 1
}

# ~/.ficus/host.env: per-box facts the HOST decides (Core never sees nproc). The
# unit loads it BEFORE server.env, so anything Core pushes still wins.
write_host_env() {
  local cpus
  cpus="$(box_cpus)" || return 1
  printf 'FICUS_BOX_CPUS=%s\n' "${cpus}" | box_home write "${HOME_DOT_DIR}/host.env" 0644 || return 1
  if [ "${UNIT_MODE}" = system ]; then
    printf 'FICUS_BOX_CPUS=%s\n' "${cpus}" | install_unit_env host.env
  fi
}

# A system-mode unit's EnvironmentFile= is opened by PID1, as root, on every
# start, so it must not be a path the box user can change. The unit reads
# root-only copies kept beside the box's other root-only records; removal and
# the leftover cleanup delete them with that directory. ~/.ficus keeps its own
# files: a Core that predates the copies installs a unit that reads those.
unit_env_path() { # NAME
  printf '%s/%s/%s' "${BOX_TMP_ROOT}" "${UNIX_USER}" "$1"
}

# Atomic, so that a start never reads half a file.
install_unit_env() { # NAME, content on stdin
  local path
  path="${FICUS_HOST_ROOT}$(unit_env_path "$1")"
  if "${SUDO[@]}" install -o root -g root -m 0600 /dev/stdin "${path}.tmp.$$" &&
    "${SUDO[@]}" mv -fT "${path}.tmp.$$" "${path}"; then
    return 0
  fi
  "${SUDO[@]}" rm -f "${path}.tmp.$$"
  return 1
}

# A box whose installed unit still reads ~/.ficus/server.env (provisioned by an
# older Core) keeps that environment until Core sends the new one: without it,
# a request in between would start a server that has no token and exits. Read as
# the box user. Never fatal, because Core's push follows either way.
seed_unit_server_env() {
  local env
  [ "${UNIT_MODE}" = system ] || return 0
  if "${SUDO[@]}" test -s "${FICUS_HOST_ROOT}$(unit_env_path server.env)" &&
    grep -qsF "$(unit_env_path server.env)" "$(system_unit_path)"; then
    return 0
  fi
  env="$(BOX_COMMAND_TIMEOUT=15 box_home read "${HOME_DOT_DIR}/server.env" 2>/dev/null)" || return 0
  [ -z "${env}" ] || printf '%s\n' "${env}" | install_unit_env server.env || true
}

# --write-server-env. The content stays in this shell's memory and in pipes.
write_server_env() {
  validate_box_target 'write the environment of' || return $?
  if ! id -u "${UNIX_USER}" >/dev/null 2>&1; then
    echo "box-provision.sh: user ${UNIX_USER} does not exist; cannot write its environment" >&2
    return 1
  fi
  local home content
  home="$(user_home)"
  if [ -z "${home}" ]; then
    echo "box-provision.sh: could not resolve home for ${UNIX_USER}" >&2
    return 1
  fi
  content="$(cat)"
  if [ -z "${content}" ]; then
    echo "box-provision.sh: --write-server-env received nothing on stdin; keeping the current environment" >&2
    return 1
  fi
  if [ "${UNIT_MODE}" = system ]; then
    printf '%s\n' "${content}" | install_unit_env server.env || return 1
  fi
  claim_box_home "${home}" || return 1
  box_home dirs "${HOME_DOT_DIR}" 0700 || return 1
  printf '%s\n' "${content}" | box_home write "${HOME_DOT_DIR}/server.env" 0600
}

# Where the limits land depends on WHICH slice the box's server runs under:
# user mode inherits the box user's own user-<uid>.slice, system mode carries
# its own ficus-box-<user>.slice (named in the unit's `Slice=`). Both live under
# /etc/systemd/system so a box user cannot raise its own limits.
user_slice_dropin_dir() {
  printf '%s/user-%s.slice.d' "${SYSTEMD_SYSTEM_DIR}" "$(box_uid)"
}

system_slice_dropin_dir() {
  printf '%s/ficus-box-%s.slice.d' "${SYSTEMD_SYSTEM_DIR}" "${UNIX_USER}"
}


slice_dropin_dir() {
  if [ "${UNIT_MODE}" = "system" ]; then
    system_slice_dropin_dir
  else
    user_slice_dropin_dir
  fi
}

# --- Private /tmp per box -----------------------------------------------------
#
# Every box is a unix user on a shared host, so the host's world-writable
# directories would be shared between boxes: names collide, and files written
# with the default umask are readable by the others. Each box therefore gets
# its own view of them, in the mount namespace of the unit that starts all of
# its processes:
#   system mode  ficus-box-<user>.service itself
#   user mode    user@<uid>.service, through a root-owned drop-in: the box's
#                manager, its server, every command and rootless Docker all
#                descend from it, so Docker bind mounts of /tmp paths resolve
#                to the same files the box's commands see
#
# /tmp and /var/tmp are bind mounts of directories under BOX_TMP_ROOT, not
# PrivateTmp=, because systemd deletes a PrivateTmp when the unit stops and an
# agent box's server stops after every idle window. BOX_TMP_ROOT and the box's
# directory in it are root-only, and only the two leaves are writable (1777,
# owned by root, like the real /tmp). They are deliberately NOT in the box's
# home: systemd follows symlinks in a bind source, so a source path the box can
# change could be pointed at another box's directory.
#
# A missing source directory keeps the unit from starting rather than letting it
# fall back to the shared /tmp. Every unit with the settings requires
# ficus-box-tmp@<user>.service, which runs outside the mounts before each start
# and logs the missing directory; the mount error alone would only say "/tmp: No
# such file or directory". The tmpfiles rule recreates it at boot,
# and every provision does.
#
# Settings that do not work on this host must never cost a box its start, and a
# slow host must never cost a box its private /tmp. Every provision tries them
# on a throwaway unit (try_box_tmp) and tells three answers apart: they work,
# this host refuses them, or it is unclear (a timeout, say).
#
# Not covered: a box user's cron jobs, which start from cron.service, and
# /var/crash and /run/screen (docs/wiki/machines/runtime-provisioning.md).
BOX_TMP_ROOT="/var/lib/ficus/box-tmp"
BOX_TMP_DROPIN=50-ficus-box-tmp.conf
# This run's result, for report_box_tmp:
#   private                the box has its own directories
#   private_until_restart  its running manager has them, but its unit does not
#                          (refused, or not confirmed again yet): shared after
#                          the next restart
#   waiting                still shared; the next provision tries again
#   failed                 still shared; not tried again until something changes
BOX_TMP_STATE=private
BOX_TMP_DETAIL=""
# What the box's unit gets: the current settings, the ones last seen to work
# for this box (proven), or none.
BOX_TMP_USE=current

BOX_TMP_GUARD=ficus-box-tmp@.service

# One template for every box on the host. It is a oneshot that leaves nothing
# behind, so it runs again before each start of a unit that requires it.
render_box_tmp_guard() {
  printf '%s\n' \
    '[Unit]' \
    "Description=Check that ${BOX_TMP_ROOT}/%i/tmp and var-tmp exist" \
    'CollectMode=inactive-or-failed' \
    'StartLimitIntervalSec=0' \
    '' \
    '[Service]' \
    'Type=oneshot' \
    "ExecStart=/bin/sh -c 'for d in tmp var-tmp; do [ -d \"${BOX_TMP_ROOT}/\$\$1/\$\$d\" ] || { echo \"${BOX_TMP_ROOT}/\$\$1/\$\$d is missing, so \$\$1 cannot start. The next Ficus provision of the box recreates it.\" >&2; exit 1; }; done' sh %i"
}

render_box_tmp_requirement() {
  local guard="${BOX_TMP_GUARD/@/@${UNIX_USER}}"
  printf '%s\n' "Requires=${guard}" "After=${guard}"
}

render_box_tmp_directives() {
  local dir="${BOX_TMP_ROOT}/${UNIX_USER}"
  # The options are passed to the kernel as written: systemd expands specifiers
  # only in the path, so the percent sign must NOT be doubled.
  printf '%s\n' \
    "BindPaths=${dir}/tmp:/tmp" \
    "BindPaths=${dir}/var-tmp:/var/tmp" \
    'TemporaryFileSystem=/dev/shm:mode=1777,nosuid,nodev,size=50%' \
    'TemporaryFileSystem=/run/lock:mode=1777,nosuid,nodev,noexec,size=5M' \
    'PrivateIPC=yes'
}

# The cleanup Ubuntu applies to the real directories: /tmp is emptied at boot
# and loses entries older than 30 days, /var/tmp is left alone.
render_box_tmpfiles() {
  local dir="${BOX_TMP_ROOT}/${UNIX_USER}"
  printf '%s\n' \
    "d ${BOX_TMP_ROOT} 0700 root root -" \
    "d ${dir} 0700 root root -" \
    "D ${dir}/tmp 1777 root root 30d" \
    "d ${dir}/var-tmp 1777 root root -"
}

box_tmpfiles_path() { # BOX_USER
  printf '%s/etc/tmpfiles.d/ficus-box-%s.conf' "${FICUS_HOST_ROOT}" "$1"
}

# Never without a uid: user@.service.d applies to every user on the host.
user_manager_dropin_dir() {
  local uid
  uid="$(box_uid)" && [ -n "${uid}" ] || return 1
  printf '%s/user@%s.service.d' "${SYSTEMD_SYSTEM_DIR}" "${uid}"
}

box_tmp_check_unit() {
  printf 'ficus-box-tmp-check-%s.service' "${UNIX_USER}"
}

# What a refused attempt was made with. The same attempt is not repeated until
# the settings, systemd or the boot change, so a host where it cannot work does
# not restart a box's manager on every provision.
box_tmp_fingerprint() {
  {
    render_box_tmp_guard
    render_box_tmp_directives
    systemctl --version 2>/dev/null | head -n 1
    cat "${FICUS_HOST_ROOT}/proc/sys/kernel/random/boot_id" 2>/dev/null || true
  } | sha256sum | cut -d' ' -f1
}

# Root-only records beside the directories: `proven` (the settings that last
# worked for this box), `refused` (a fingerprint) and `restarts` (a fingerprint
# and how many manager restarts with it stayed unclear).
box_tmp_record() {
  printf '%s%s/%s/%s' "${FICUS_HOST_ROOT}" "${BOX_TMP_ROOT}" "${UNIX_USER}" "$1"
}

write_box_tmp_record() { # NAME, content on stdin
  "${SUDO[@]}" install -o root -g root -m 0600 /dev/stdin "$(box_tmp_record "$1")"
}

current_box_tmp_settings() {
  echo '[Unit]'
  render_box_tmp_requirement
  echo '[Service]'
  render_box_tmp_directives
}

box_tmp_settings() {
  case "${BOX_TMP_USE}" in
    current) current_box_tmp_settings ;;
    proven) "${SUDO[@]}" cat "$(box_tmp_record proven)" ;;
  esac
}

box_tmp_section() { # Unit|Service
  box_tmp_settings | awk -v want="[$1]" '/^\[/ { section = $0; next } section == want'
}

# Puts what BOX_TMP_USE names on disk; the caller reloads.
write_box_tmp_settings() {
  local dropin
  if [ "${UNIT_MODE}" = system ]; then
    install_unit "$(user_home)"
    return
  fi
  dropin="$(user_manager_dropin_dir)" || return 1
  if [ "${BOX_TMP_USE}" = none ]; then
    remove_user_manager_dropin "${dropin}"
    return 0
  fi
  "${SUDO[@]}" install -d -m 0755 "${dropin}" || return 1
  box_tmp_settings | "${SUDO[@]}" install -o root -g root -m 0644 /dev/stdin "${dropin}/${BOX_TMP_DROPIN}"
}

# The directories, their cleanup rule, the throwaway check unit and, for a
# user-mode box, the manager's drop-in. Runs before the provision's reload,
# which loads them, and so before linger can start a new box's manager.
install_box_tmp() {
  local root="${FICUS_HOST_ROOT}${BOX_TMP_ROOT}" leaf
  for leaf in tmp var-tmp; do
    if [ -e "$(box_tmpfiles_path "${UNIX_USER}")" ] && ! "${SUDO[@]}" test -d "${root}/${UNIX_USER}/${leaf}"; then
      echo "box-provision.sh: NOTE ${BOX_TMP_ROOT}/${UNIX_USER}/${leaf} was missing, which keeps ${UNIX_USER} from starting; recreating it" >&2
    fi
  done
  "${SUDO[@]}" mkdir -p "${root%/*}" "${FICUS_HOST_ROOT}/etc/tmpfiles.d" "${FICUS_HOST_ROOT}/run/systemd/system" || return 1
  "${SUDO[@]}" install -d -o root -g root -m 0700 "${root}" "${root}/${UNIX_USER}" || return 1
  "${SUDO[@]}" install -d -o root -g root -m 1777 "${root}/${UNIX_USER}/tmp" "${root}/${UNIX_USER}/var-tmp" || return 1
  render_box_tmpfiles | "${SUDO[@]}" install -o root -g root -m 0644 /dev/stdin "$(box_tmpfiles_path "${UNIX_USER}")" || return 1
  if [ "$("${SUDO[@]}" cat "$(box_tmp_record refused)" 2>/dev/null)" = "$(box_tmp_fingerprint)" ]; then
    BOX_TMP_STATE=failed
    BOX_TMP_DETAIL='this host refused the settings; not repeated until the settings, systemd or the boot change'
    BOX_TMP_USE=none
    [ "${UNIT_MODE}" = system ] || write_box_tmp_settings
    return
  fi
  if [ "$(cat "${SYSTEMD_SYSTEM_DIR}/${BOX_TMP_GUARD}" 2>/dev/null)" != "$(render_box_tmp_guard)" ]; then
    render_box_tmp_guard | install_shared_root_file "${SYSTEMD_SYSTEM_DIR}/${BOX_TMP_GUARD}" || return 1
  fi
  {
    echo '[Unit]'
    render_box_tmp_requirement
    printf '%s\n' '[Service]' 'Type=exec' "User=${UNIX_USER}" 'ExecStart=/bin/sleep 60'
    render_box_tmp_directives
  } | "${SUDO[@]}" install -o root -g root -m 0644 /dev/stdin "${FICUS_HOST_ROOT}/run/systemd/system/$(box_tmp_check_unit)" || return 1
  [ "${UNIT_MODE}" = system ] || write_box_tmp_settings
}

# $1 = a user@<uid>.service.d directory. Only our file: the directory may hold
# an operator's own drop-in.
remove_user_manager_dropin() {
  [ -n "$1" ] || return 0
  "${SUDO[@]}" rm -f "$1/${BOX_TMP_DROPIN}"
  "${SUDO[@]}" rmdir "$1" 2>/dev/null || true
}

# Root's own record that this box was provisioned with the current layout. The
# machine layout preflight (bootstrap.sh, machine-layout-preflight.ts) accepts
# the box on it and does not look into its home, where the box could change what
# it finds. Beside the other root-only records, so no box can create, change or
# remove it, and a removal deletes it with them. Written once the home and the
# units are in place, before anything asks the box's own manager.
record_box_layout() {
  [ "$("${SUDO[@]}" cat "$(box_tmp_record layout)" 2>/dev/null)" = ficus ] || echo ficus | write_box_tmp_record layout
}

# A removed box's private directories. $1 = box user; its processes are gone.
# Kept while a manager drop-in still names them: a Core older than this feature
# removes a box without its drop-in, and a new box with the same uid then starts
# through it until its next provision rewrites it.
remove_box_tmp() {
  [[ "$1" =~ ^box_[0-9a-f]{12}$ ]] || return 1
  "${SUDO[@]}" rm -f "${FICUS_HOST_ROOT}${BOX_TMP_ROOT}/$1/layout"
  if grep -qsF -- "${BOX_TMP_ROOT}/$1/" "${SYSTEMD_SYSTEM_DIR}"/user@*.service.d/"${BOX_TMP_DROPIN}"; then
    return 0
  fi
  "${SUDO[@]}" rm -f "$(box_tmpfiles_path "$1")"
  "${SUDO[@]}" rm -rf --one-file-system "${FICUS_HOST_ROOT}${BOX_TMP_ROOT}/$1"
}

file_id() { # PATH
  "${SUDO[@]}" stat -L -c '%d:%i' "$1" 2>/dev/null
}

# Whether process $1 sees the box's own /tmp: 0 yes, 1 no, 2 when that cannot be
# read (the process is gone, systemd did not answer).
process_tmp_private() {
  local seen own
  [[ "$1" =~ ^[1-9][0-9]*$ ]] || return 2
  seen="$(file_id "${FICUS_HOST_ROOT}/proc/$1/root/tmp")" || return 2
  own="$(file_id "${FICUS_HOST_ROOT}${BOX_TMP_ROOT}/${UNIX_USER}/tmp")" || return 2
  [ "${seen}" = "${own}" ]
}

# Whether process $1 has every private setting, with the same three answers.
# systemd only warns about a directive it does not know, so a unit that starts
# proves nothing by itself.
process_fully_private() {
  local proc="${FICUS_HOST_ROOT}/proc/$1" seen host dir
  process_tmp_private "$1" || return $?
  seen="$(file_id "${proc}/root/var/tmp")" || return 2
  host="$(file_id "${FICUS_HOST_ROOT}${BOX_TMP_ROOT}/${UNIX_USER}/var-tmp")" || return 2
  [ "${seen}" = "${host}" ] || return 1
  for dir in /dev/shm /run/lock; do
    seen="$(file_id "${proc}/root${dir}")" || return 2
    host="$(file_id "${FICUS_HOST_ROOT}${dir}")" || continue
    [ "${seen}" != "${host}" ] || return 1
  done
  seen="$("${SUDO[@]}" readlink "${proc}/ns/ipc")" || return 2
  host="$("${SUDO[@]}" readlink "${FICUS_HOST_ROOT}/proc/1/ns/ipc")" || return 2
  [ "${seen}" != "${host}" ]
}

unit_main_pid() { # SYSTEM UNIT
  "${SUDO[@]}" timeout --kill-after=5s 20s systemctl show -p MainPID --value "$1"
}

# Whether systemd itself says it could not apply a unit's settings: it failed
# setting up the mounts or namespaces (exit status 226, NAMESPACE) or could not
# load the unit. Any other failed start can have a passing cause.
unit_refused() { # SYSTEM UNIT
  local props
  props="$("${SUDO[@]}" timeout --kill-after=5s 20s systemctl show -p ExecMainStatus -p LoadState "$1" 2>/dev/null)" || return 1
  grep -qxE 'ExecMainStatus=226|LoadState=bad-setting' <<<"${props}"
}

# Try the settings on a unit nothing depends on. Runs after the reload that
# loaded it. Returns 0 when they work, 1 when this host refuses them and 2 when
# it stays unclear, with the reason in BOX_TMP_DETAIL.
check_box_tmp() {
  local unit rc=0 start=0
  unit="$(box_tmp_check_unit)"
  "${SUDO[@]}" timeout --kill-after=5s 20s systemctl start "${unit}" >&2 || start=$?
  if [ "${start}" = 0 ]; then
    process_fully_private "$(unit_main_pid "${unit}")" || rc=$?
    case "${rc}" in
      0) ;;
      1) BOX_TMP_DETAIL='a test unit ran without some of the settings' ;;
      *) BOX_TMP_DETAIL='the test unit could not be inspected' ;;
    esac
  elif [ "${start}" = 124 ] || [ "${start}" = 137 ]; then
    rc=2
    BOX_TMP_DETAIL='the test unit did not start in time'
  elif unit_refused "${unit}"; then
    rc=1
    BOX_TMP_DETAIL='systemd could not apply the settings to a test unit'
  else
    rc=2
    BOX_TMP_DETAIL='the test unit did not start, for a reason other than the settings'
  fi
  "${SUDO[@]}" timeout --kill-after=5s 20s systemctl stop "${unit}" >/dev/null 2>&1 || true
  if [ "${rc}" != 0 ]; then
    "${SUDO[@]}" timeout --kill-after=2s 10s systemctl reset-failed "${unit}" >/dev/null 2>&1 || true
  fi
  "${SUDO[@]}" rm -f "${FICUS_HOST_ROOT}/run/systemd/system/${unit}"
  return "${rc}"
}

# This host refuses the settings: take them out of the box's unit, so that it
# always starts, and remember not to try the same again.
refuse_box_tmp() {
  BOX_TMP_USE=none
  box_tmp_fingerprint | write_box_tmp_record refused || return 1
  "${SUDO[@]}" rm -f "$(box_tmp_record proven)" "$(box_tmp_record restarts)"
  write_box_tmp_settings || return 1
  reload_system_manager 'removing the private /tmp settings'
}

# Runs the trial and leaves the box's unit with settings it can start with.
# BOX_TMP_TRIAL is then works, refused or unclear. Fails only when the unit
# files could not be written or loaded.
BOX_TMP_TRIAL=""
try_box_tmp() {
  local rc=0 current
  current="$(current_box_tmp_settings)"
  check_box_tmp || rc=$?
  case "${rc}" in
    0)
      BOX_TMP_TRIAL=works
      if [ "$("${SUDO[@]}" cat "$(box_tmp_record proven)" 2>/dev/null)" != "${current}" ]; then
        printf '%s\n' "${current}" | write_box_tmp_record proven || return 1
      fi
      "${SUDO[@]}" rm -f "$(box_tmp_record refused)"
      ;;
    1)
      BOX_TMP_TRIAL=refused
      refuse_box_tmp
      ;;
    *)
      # Nothing was learned, so nothing changes for the box: it keeps the
      # settings that worked for it before, or stays without any.
      BOX_TMP_TRIAL=unclear
      if ! "${SUDO[@]}" test -s "$(box_tmp_record proven)"; then
        BOX_TMP_USE=none
      elif [ "$("${SUDO[@]}" cat "$(box_tmp_record proven)")" != "${current}" ]; then
        BOX_TMP_USE=proven
      else
        return 0
      fi
      write_box_tmp_settings || return 1
      reload_system_manager 'restoring the previous /tmp settings'
      ;;
  esac
}

# What a manager restart would stop although a reprovision leaves it running:
# containers, and any service or scope the box user started in this manager
# itself. Prints their names. What the sandbox server started is in the server's
# own unit, which a reprovision restarts anyway, except for the tmux scopes
# below. Docker without containers, D-Bus and the GnuPG services start again on
# demand. Fails when this cannot be read, so an unreadable slice never counts
# as idle. A unit that ends while this looks is gone, not unreadable: systemd
# removes a tmux scope in the moment its last process ends, and find then fails.
# Ubuntu's find does so even with -ignore_readdir_race, so its message decides.
box_manager_work() {
  local uid manager units errors unit name
  uid="$(box_uid)" || return 1
  manager="${FICUS_HOST_ROOT}/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service"
  [ -d "${manager}" ] || return 1
  if ! units="$("${SUDO[@]}" env LC_ALL=C find "${manager}" -mindepth 1 -type d \( -name '*.service' -o -name '*.scope' \) -prune -print 2>&1)"; then
    errors="$(grep '^find: ' <<<"${units}")" || return 1
    ! grep -qv ': No such file or directory$' <<<"${errors}" || return 1
  fi
  while IFS= read -r unit; do
    # Not a path: a message.
    case "${unit}" in /*) ;; *) continue ;; esac
    name="${unit##*/}"
    case "${name}" in
      '' | init.scope | "${USER_UNIT_NAME}" | "${USER_PROXY_NAME}" | docker.service | dbus.service | dbus-broker.service) continue ;;
      gpg-agent.service | dirmngr.service | keyboxd.service) continue ;;
    esac
    grep -qx 'populated 0' "${unit}/cgroup.events" 2>/dev/null || printf '%s\n' "${name}"
  done <<<"${units}"
  # A transient timer, path or socket has no process, and is lost with the manager.
  for unit in "${FICUS_HOST_ROOT}/run/user/${uid}/systemd/transient"/*.timer \
    "${FICUS_HOST_ROOT}/run/user/${uid}/systemd/transient"/*.path \
    "${FICUS_HOST_ROOT}/run/user/${uid}/systemd/transient"/*.socket; do
    [ -e "${unit}" ] && printf '%s\n' "${unit##*/}"
  done
  return 0
}

# tmux built with systemd support moves each new pane into a scope of its own,
# outside the server's unit. Ficus moves the pane's first process back, but what
# that had already started stays: a monitor's launcher leaves its log writer and
# its deadline watchdog there for as long as the monitor runs.
#
# The name does not say whose scope it is, or whether a reprovision ends it: the
# box user can run tmux too. So it only marks the scopes worth asking about, and
# the answer is what happens. The server's unit is stopped first, exactly as the
# restart that ends every reprovision does. Helpers and panes of a tmux server in
# that unit end with it. Whatever is still in a scope then is work a reprovision
# leaves running, and the box waits for it.
#
# Stopping the unit first also keeps a monitor's end what it always is, a loss.
# If systemd ended the scope first, the launcher could record an exit code, and
# a monitor that should restart would count as finished.
without_tmux_scopes() {
  sed -E '/^tmux-spawn-[0-9a-f-]+\.scope$/d'
}

# How long the server's unit may take to stop, and then the scopes to empty: a
# monitor's watchdog notices within 10 seconds that its launcher is gone.
BOX_SERVER_STOP_SECONDS=30
BOX_TMUX_SCOPE_SECONDS=12

# Prints what box_manager_work still finds once the server's unit has stopped.
# The socket stops too, so that no connection starts the server again meanwhile.
box_work_without_server() {
  local uid events work end
  uid="$(box_uid)" || return 1
  events="${FICUS_HOST_ROOT}/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${USER_UNIT_NAME}/cgroup.events"
  echo "box-provision.sh: stopping ${UNIX_USER}'s sandbox server to see which tmux scopes end with it" >&2
  sysu stop --no-block "${USER_SOCKET_NAME}" "${USER_PROXY_NAME}" "${USER_UNIT_NAME}" >&2 || return 1
  end=$((SECONDS + BOX_SERVER_STOP_SECONDS))
  while grep -qsx 'populated 1' "${events}"; do
    [ "${SECONDS}" -lt "${end}" ] || return 1
    sleep 1
  done
  end=$((SECONDS + BOX_TMUX_SCOPE_SECONDS))
  while :; do
    work="$(box_manager_work)" || return 1
    [ -n "${work}" ] && [ "${SECONDS}" -lt "${end}" ] || break
    sleep 1
  done
  printf '%s' "${work}"
}

# stop and start, not restart: in CI a restart hung while the new manager came
# up. Whether the manager runs afterwards is for the caller to check.
restart_user_manager() {
  local uid
  uid="$(box_uid)" || return 1
  "${SUDO[@]}" timeout --kill-after=5s 60s systemctl stop "user@${uid}.service" || true
  "${SUDO[@]}" timeout --kill-after=2s 10s systemctl reset-failed "user@${uid}.service" "user-runtime-dir@${uid}.service" >/dev/null 2>&1 || true
  "${SUDO[@]}" timeout --kill-after=5s 60s systemctl start "user@${uid}.service"
}

# How many unclear restarts in a row are allowed before the settings count as
# refused: each one stops and starts the box's manager twice.
BOX_TMP_RESTART_LIMIT=3

# Restart an existing box's manager so that it starts with the settings. When it
# does not come up with them, go back to how it ran before; only a manager that
# does not start without the settings either fails the provision.
convert_user_manager() { # MANAGER UNIT
  local rc=0 count=0 started=0 fingerprint saved
  echo "box-provision.sh: restarting ${UNIX_USER}'s user manager to give it a private /tmp" >&2
  if [ "${DEFER_SOCKET_START}" = true ]; then
    # Core holds this socket closed: the new manager must not start it at
    # boot. provision_box enables it again, without starting it.
    box_home remove ".config/systemd/user/sockets.target.wants/${USER_SOCKET_NAME}" || return 1
  fi
  restart_user_manager || started=$?
  process_tmp_private "$(unit_main_pid "$1")" || rc=$?
  # Only a manager that finished starting shows what the settings do. After a
  # failed or timed-out start, the process can be the old one, or a new one that
  # has not entered its mounts yet: systemd names it as soon as it is forked.
  if [ "${rc}" = 1 ] && [ "${started}" != 0 ]; then rc=2; fi
  if [ "${rc}" = 0 ]; then
    "${SUDO[@]}" rm -f "$(box_tmp_record restarts)"
    return 0
  fi
  if [ "${rc}" = 1 ] || unit_refused "$1"; then
    BOX_TMP_STATE=failed
    BOX_TMP_DETAIL='the user manager did not come up with the settings'
    refuse_box_tmp || return $?
  else
    fingerprint="$(box_tmp_fingerprint)"
    read -r saved count < <("${SUDO[@]}" cat "$(box_tmp_record restarts)" 2>/dev/null) || true
    [ "${saved:-}" = "${fingerprint}" ] && [[ "${count:-}" =~ ^[0-9]+$ ]] || count=0
    count=$((count + 1))
    if [ "${count}" -ge "${BOX_TMP_RESTART_LIMIT}" ]; then
      BOX_TMP_STATE=failed
      BOX_TMP_DETAIL="the user manager did not come up in time with the settings in ${count} provisions"
      refuse_box_tmp || return $?
    else
      BOX_TMP_STATE=waiting
      BOX_TMP_DETAIL="the user manager did not come up in time with the settings (${count} of ${BOX_TMP_RESTART_LIMIT})"
      printf '%s %s\n' "${fingerprint}" "${count}" | write_box_tmp_record restarts || return 1
      BOX_TMP_USE=none
      "${SUDO[@]}" rm -f "$(box_tmp_record proven)"
      write_box_tmp_settings || return 1
      reload_system_manager 'removing the private /tmp settings' || return $?
    fi
  fi
  restart_user_manager
}

# User mode, after the reload and before linger. A new box's manager starts with
# the drop-in. One that was already running keeps the mounts it started with, so
# a box provisioned before this existed needs its manager restarted ONCE, and
# that waits until it would stop nothing a reprovision leaves running (see
# box_manager_work). The next provision, or a reboot, converts it.
adopt_private_tmp() {
  local uid work other unit_manager rc=0
  uid="$(box_uid)" || return 1
  unit_manager="user@${uid}.service"
  if [ "${BOX_TMP_STATE}" = failed ]; then
    BOX_TMP_TRIAL=refused
  else
    try_box_tmp || return $?
  fi
  if ! "${SUDO[@]}" systemctl is-active --quiet "${unit_manager}"; then
    # Failed starts, for instance over a missing directory, must not block the
    # start that linger or sysu makes next.
    ! "${SUDO[@]}" systemctl is-failed --quiet "${unit_manager}" ||
      "${SUDO[@]}" timeout --kill-after=2s 10s systemctl reset-failed "${unit_manager}" "user-runtime-dir@${uid}.service" >/dev/null 2>&1 || true
    # It starts with whatever its drop-in holds now.
    [ "${BOX_TMP_USE}" = none ] && rc=1
  else
    process_tmp_private "$(unit_main_pid "${unit_manager}")" || rc=$?
  fi
  case "${BOX_TMP_TRIAL}:${rc}" in
    refused:0) BOX_TMP_STATE=private_until_restart ;;
    refused:*) BOX_TMP_STATE=failed ;;
    unclear:0)
      # After an earlier refusal the box has no proven settings to keep.
      if [ "${BOX_TMP_USE}" = none ]; then
        BOX_TMP_STATE=private_until_restart
        BOX_TMP_DETAIL="${BOX_TMP_DETAIL}; the next provision tries again"
      else
        BOX_TMP_STATE=private
        BOX_TMP_DETAIL=""
      fi
      ;;
    *:0)
      BOX_TMP_STATE=private
      BOX_TMP_DETAIL=""
      ;;
    unclear:*) BOX_TMP_STATE=waiting ;;
    works:1)
      if ! work="$(box_manager_work)"; then work=unknown; fi
      other="$(without_tmux_scopes <<<"${work}")"
      if [ -n "${other}" ]; then
        # The box waits in any case, so its server and tmux are left alone.
        work="${other}"
      elif [ -n "${work}" ]; then
        if ! work="$(box_work_without_server)"; then work=unknown; fi
        # Still shared: reachable again until Core restarts the server.
        if [ -n "${work}" ] && [ "${DEFER_SOCKET_START}" != true ]; then
          sysu start "${USER_SOCKET_NAME}" >&2 || true
        fi
      fi
      if [ -n "${work}" ]; then
        BOX_TMP_STATE=waiting
        # Unit names are the box user's text: one line, plain characters, bounded.
        BOX_TMP_DETAIL="running=$(tr -c 'A-Za-z0-9@_.:\n-' '?' <<<"${work}" | cut -c1-80 | head -n 5 | paste -sd, -) count=$(wc -l <<<"${work}" | tr -d ' ')"
      else
        convert_user_manager "${unit_manager}" || return $?
      fi
      ;;
    *)
      BOX_TMP_STATE=waiting
      BOX_TMP_DETAIL='the user manager could not be inspected'
      ;;
  esac
  if [ "${BOX_TMP_STATE}" = private ]; then close_shared_tmp_entries; fi
}

# System mode, after the units and the reload, before the socket starts. The
# caller restarts the server, which then runs with what the unit holds now.
settle_system_box_tmp() {
  [ "${BOX_TMP_STATE}" != failed ] || return 0
  try_box_tmp || return $?
  if [ "${BOX_TMP_TRIAL}" = refused ]; then
    BOX_TMP_STATE=failed
  elif [ "${BOX_TMP_USE}" = none ]; then
    BOX_TMP_STATE=waiting
  else
    BOX_TMP_DETAIL=""
    close_shared_tmp_entries
  fi
}

# One line per provision; Core records the state on the box's row and logs any
# state but private.
report_box_tmp() {
  echo "box-provision.sh: FICUS_BOX_TMP box=${UNIX_USER} state=${BOX_TMP_STATE}${BOX_TMP_DETAIL:+ ${BOX_TMP_DETAIL}}" >&2
}

# What the box left in the host's shared directories stays there (it no longer
# sees it, and the host's own cleanup removes it), but closed to boxes that
# still use them. Only top-level entries this user owns, and run AS the box
# user, so nothing of another box can be touched. Never fatal.
close_shared_tmp_entries() {
  local dir uid
  local -a dirs=()
  for dir in /tmp /var/tmp /dev/shm /run/lock; do
    [ -d "${FICUS_HOST_ROOT}${dir}" ] && dirs+=("${FICUS_HOST_ROOT}${dir}")
  done
  [ "${#dirs[@]}" -gt 0 ] && uid="$(box_uid)" || return 0
  # From /: find -exec returns to the directory it started in, and the box user
  # cannot enter root's home, where an SSH login starts. Its messages are
  # dropped: they carry file names the box chose, and Core reads this stderr.
  (cd / && BOX_COMMAND_TIMEOUT=60 run_as_box find "${dirs[@]}" -mindepth 1 -maxdepth 1 -uid "${uid}" \
    ! -type l -perm /077 -exec chmod go-rwx -- {} +) >/dev/null 2>&1 ||
    echo "box-provision.sh: NOTE could not close every old file of ${UNIX_USER} in the shared /tmp" >&2
  return 0
}

# --- systemd-oomd backstop ----------------------------------------------------
#
# Floors and swap slow a runaway box down; systemd-oomd ends it. Under
# sustained memory pressure (the full avg10 PSI of the monitored cgroup above
# OOMD_MEMORY_PRESSURE_LIMIT for oomd.conf's DefaultMemoryPressureDurationSec,
# 20s, set by bootstrap.sh) oomd SIGKILLs the leaf cgroup below it that is
# reclaiming the most. It never picks the box's sandbox server:
#   - the server unit is delegated, and the server itself runs in the
#     `supervisor` subgroup systemd creates for it (DelegateSubgroup=). Every
#     command it runs is moved into workload/<invocation> before it starts
#     (packages/sandbox-server/src/services/workload-cgroup.ts), and the server
#     marks `supervisor` with the user.oomd_omit xattr, which oomd honors for a
#     cgroup owned by the same user as the monitored unit;
#   - a user-mode box's rootless Docker (ficus-docker.slice: dockerd and every
#     container scope) is monitored separately with the same limit.
# 50% full pressure means the box's tasks are all stalled on memory half the
# time: it is thrashing, not merely busy (oomd's own default is 60%). The
# server names the kill to the agent that ran the command.
OOMD_MEMORY_PRESSURE_LIMIT=50%
SERVER_OOM_DIRECTIVES=(
  'Delegate=yes'
  'DelegateSubgroup=supervisor'
  'ManagedOOMMemoryPressure=kill'
  "ManagedOOMMemoryPressureLimit=${OOMD_MEMORY_PRESSURE_LIMIT}"
)
# Read by every user manager on the host (root-owned, like the slice limits).
USER_DOCKER_OOMD_DROPIN="${FICUS_HOST_ROOT}/etc/systemd/user/ficus-docker.slice.d/50-ficus-oomd.conf"

render_docker_oomd_dropin() {
  printf '%s\n' \
    '[Slice]' \
    'ManagedOOMMemoryPressure=kill' \
    "ManagedOOMMemoryPressureLimit=${OOMD_MEMORY_PRESSURE_LIMIT}"
}

install_docker_oomd_dropin() {
  if [ "$(cat "${USER_DOCKER_OOMD_DROPIN}" 2>/dev/null)" = "$(render_docker_oomd_dropin)" ]; then
    return 0
  fi
  "${SUDO[@]}" install -d -m 0755 "$(dirname "${USER_DOCKER_OOMD_DROPIN}")" || return 1
  render_docker_oomd_dropin | install_shared_root_file "${USER_DOCKER_OOMD_DROPIN}"
}

# --- Host memory pressure -----------------------------------------------------
#
# Exit status for "systemd could not finish reloading because the HOST is
# under memory pressure". Core treats exactly this status as transient and
# retries with backoff (BOX_HOST_MEMORY_PRESSURE_EXIT_CODE in
# apps/core/src/services/machines/box-host-memory-pressure.ts). 69 is sysexits'
# EX_UNAVAILABLE. A reload that fails or times out on a host WITHOUT pressure
# stays a terminal containment failure: this must never hide another cause.
HOST_MEMORY_PRESSURE_EXIT=69
# The full avg10 (percent of the last 10s in which every task on the host was
# stalled on memory) at or above which a reload timeout is blamed on pressure.
# Measured 95% during the 2026-11-16 incident; a healthy host reads 0.
HOST_MEMORY_PRESSURE_FULL_AVG10_MIN=10
DAEMON_RELOAD_TIMEOUT=20s

# Prints "some avg10=<x> full avg10=<y>" from /proc/pressure/memory and
# returns 0 when full avg10 is at or above the threshold. Returns 1 when PSI is
# unavailable or below it.
host_memory_pressure() {
  local some full
  [ -r "${HOST_PRESSURE_MEMORY_FILE}" ] || return 1
  some="$(awk '$1 == "some" { for (i = 2; i <= NF; i++) if ($i ~ /^avg10=/) { sub(/^avg10=/, "", $i); print $i } }' "${HOST_PRESSURE_MEMORY_FILE}")"
  full="$(awk '$1 == "full" { for (i = 2; i <= NF; i++) if ($i ~ /^avg10=/) { sub(/^avg10=/, "", $i); print $i } }' "${HOST_PRESSURE_MEMORY_FILE}")"
  [[ "${full}" =~ ^[0-9]+([.][0-9]+)?$ ]] || return 1
  printf 'some avg10=%s full avg10=%s' "${some:-unknown}" "${full}"
  awk -v f="${full}" -v t="${HOST_MEMORY_PRESSURE_FULL_AVG10_MIN}" 'BEGIN { exit !(f + 0 >= t + 0) }'
}

# Dead per-user managers stay loaded as failed units (user@<uid>.service,
# user-runtime-dir@<uid>.service) until reset. The host in the 2026-11-16
# incident carried 1,107 of them, and every unit makes each daemon-reload
# slower. Clearing a failed state never stops anything (and unloads the unit
# at once, without a reload). Runs after the provision's reload, so the next
# reload is the faster one. Bounded, never fatal.
reset_failed_user_managers() {
  "${SUDO[@]}" timeout --kill-after=2s 10s systemctl reset-failed 'user@*.service' 'user-runtime-dir@*.service' \
    >/dev/null 2>&1 || true
}

# --- The one PID1 reload ------------------------------------------------------
#
# `systemctl daemon-reload` re-reads every unit on the host, and while PID1
# reloads, logind cannot start a session scope, so every new SSH login on the
# host waits for it. On a host with ~2,900 loaded units one reload took 8-10s,
# a system-mode provision used to trigger four of them back to back (an
# explicit reload for the limits, another for the units, and the implicit ones
# inside `systemctl disable` and `reenable`), and a burst of new boxes queued
# 52 reloads in 10 minutes: provisioning steps then missed Core's 30s SSH limit
# (incident 2026-12-15). So a provision batches every system unit-file write
# (limits, port guard, host floors, units and their enablement links, removed
# leftovers) and then reloads PID1 exactly once; enable/disable never reload
# (system_links). A removal does the same with its deletions.
#
# Concurrent provisions coalesce: each takes a ticket after its writes are
# done, and a reload that STARTED after a ticket was taken covers that ticket's
# writes, so a run that finds its ticket already covered skips its own reload.
# That only works if a provision reaches its ticket without asking PID1
# anything: PID1 answers no D-Bus call while it reloads, so a run that made one
# (even `disable --no-reload`) took its ticket only after the reload in
# progress, and on a real systemd 255 host six concurrent provisions still made
# six reloads. So the enablement links are written client-side (system_links)
# and PID1 housekeeping runs after the reload. Runs that arrive while a reload
# is in progress now all ticket during it, and the next reload covers them all:
# N provisions that arrive during one reload cost one more reload, not N.
# Reloads are serialized under a host-wide lock that is held only for one
# bounded reload (DAEMON_RELOAD_TIMEOUT plus timeout's kill grace); a run that
# cannot get it within that bound reloads without it rather than wait longer.
# Everything lives in tmpfs /run, so a reboot starts both counters at zero.
BOX_RELOAD_DIR="${FICUS_HOST_ROOT}/run/ficus-box-reload"
# Overridable only so the tests need not wait 25s; anything else gets 25.
DAEMON_RELOAD_LOCK_WAIT_SECONDS=25
if [ -n "${FICUS_HOST_ROOT}" ] && [[ "${FICUS_DAEMON_RELOAD_LOCK_WAIT_SECONDS:-}" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  DAEMON_RELOAD_LOCK_WAIT_SECONDS="${FICUS_DAEMON_RELOAD_LOCK_WAIT_SECONDS}"
fi

# A counter file's value, 0 when absent or unreadable.
reload_counter() {
  local value
  value="$(cat "${BOX_RELOAD_DIR}/$1" 2>/dev/null)" || value=0
  [[ "${value}" =~ ^[0-9]+$ ]] || value=0
  printf '%s' "${value}"
}

# Prints a new ticket: the number of writers whose unit files are complete.
reload_ticket() (
  exec 202<>"${BOX_RELOAD_DIR}/requested.lock"
  flock -x -w 5 202 || exit 1
  local next requested completed
  # Never below what a reload already covered: a lost or truncated counter
  # must not turn into tickets that look covered.
  requested="$(reload_counter requested)"
  completed="$(reload_counter completed)"
  [ "${completed}" -le "${requested}" ] || requested="${completed}"
  next=$((requested + 1))
  printf '%s\n' "${next}" >"${BOX_RELOAD_DIR}/requested"
  printf '%s' "${next}"
)

# The highest ticket taken so far, read under the ticket lock.
reload_tickets_taken() (
  exec 202<>"${BOX_RELOAD_DIR}/requested.lock"
  flock -x -w 5 202 || exit 1
  reload_counter requested
)

# Reload PID1 once for this run's writes, coalescing with concurrent runs.
# Returns HOST_MEMORY_PRESSURE_EXIT when a reload timed out under host memory
# pressure, the reload's status on any other failure. $1 names the work for
# the error messages.
reload_system_manager() {
  local context="$1" ticket="" covers="" locked=false rc=0 pressure
  if [ ! -L "${BOX_RELOAD_DIR}" ] && install -d -m 0755 "${BOX_RELOAD_DIR}" 2>/dev/null &&
    ticket="$(reload_ticket)"; then
    exec 203<>"${BOX_RELOAD_DIR}/reload.lock"
    if flock -x -w "${DAEMON_RELOAD_LOCK_WAIT_SECONDS}" 203; then
      locked=true
      if [ "$(reload_counter completed)" -ge "${ticket}" ]; then
        exec 203>&-
        echo "box-provision.sh: NOTE systemd reload for ${UNIX_USER} coalesced: a reload that started after this run's unit writes already covered them" >&2
        return 0
      fi
      # Every ticket up to here belongs to a run whose writes are on disk.
      covers="$(reload_tickets_taken)" || covers=""
    else
      exec 203>&-
      echo "box-provision.sh: NOTE another systemd reload held the host reload lock for ${DAEMON_RELOAD_LOCK_WAIT_SECONDS}s; reloading for ${UNIX_USER} without coalescing" >&2
    fi
  fi
  "${SUDO[@]}" timeout --kill-after=5s "${DAEMON_RELOAD_TIMEOUT}" systemctl daemon-reload || rc=$?
  if [ "${rc}" = 0 ] && [ -n "${covers}" ] && [ "${covers}" -gt "$(reload_counter completed)" ]; then
    printf '%s\n' "${covers}" >"${BOX_RELOAD_DIR}/completed" || true
  fi
  [ "${locked}" = true ] && exec 203>&-
  [ "${rc}" = 0 ] && return 0
  # timeout(1): 124 when the reload was stopped at the deadline, 137 when it
  # then had to be killed.
  if { [ "${rc}" = 124 ] || [ "${rc}" = 137 ]; } && pressure="$(host_memory_pressure)"; then
    echo "box-provision.sh: FICUS_HOST_MEMORY_PRESSURE box=${UNIX_USER} ${pressure}" >&2
    echo "box-provision.sh: host memory pressure: systemctl daemon-reload did not finish within ${DAEMON_RELOAD_TIMEOUT} while ${context} for ${UNIX_USER}; this is transient, retry once the host recovers" >&2
    return "${HOST_MEMORY_PRESSURE_EXIT}"
  fi
  echo "box-provision.sh: systemctl daemon-reload failed (exit ${rc}) while ${context} for ${UNIX_USER}" >&2
  return "${rc}"
}

# Writes the root-owned limits. A user-mode box reloads PID1 here, because the
# limits must be loaded before linger can start its manager (and an enabled
# Docker with it); its units belong to its own manager, so this is its only
# PID1 reload. A system-mode box defers the reload until its units and their
# enablement links are written too (provision_box).
install_slice_limits() {
  local limits
  limits="$(slice_limits)" || return 1
  local dir
  dir="$(slice_dropin_dir)" || return 1
  "${SUDO[@]}" install -d -m 0755 "${dir}" || return 1
  printf '[Slice]\n%s\n' "${limits}" \
    | "${SUDO[@]}" install -o root -g root -m 0644 /dev/stdin "${dir}/50-ficus-box.conf" || return 1
  # The port guard, the host floors, the private /tmp and the user managers'
  # Docker oomd policy reach systemd with the same daemon-reload.
  install_port_guard || return 1
  install_host_memory_floors || return 1
  install_box_tmp || return 1
  if [ "${WITH_DOCKER}" = true ]; then
    install_docker_oomd_dropin || return 1
  fi
  if [ "${UNIT_MODE}" = user ]; then
    reload_system_manager 'installing the limits'
  fi
}

# Removal drops BOTH modes' drop-ins: the box is going away entirely, and a box
# that was migrated between modes at some point may carry the other one. The
# caller's single reload applies the deletion.
remove_slice_limits() {
  "${SUDO[@]}" rm -rf "$(user_slice_dropin_dir)" "$(system_slice_dropin_dir)"
  local manager_dropin
  if manager_dropin="$(user_manager_dropin_dir)"; then remove_user_manager_dropin "${manager_dropin}"; fi
}

# --- Box port guard ----------------------------------------------------------
#
# A box user could otherwise bind any unallocated or parked box port (or the
# callback port) and squat it: the owning box then cannot start, and Core's
# traffic for that box would reach the squatter. systemd's SocketBindDeny=
# attaches a cgroup bind filter to the box's slice, so every process in it is
# refused, rootless docker/rootlesskit port publishing included.
#
# What it must NOT block:
#   system mode  PID1 binds the box's socket from the socket unit's cgroup
#                (system.slice, never this slice), so the slice denies the
#                whole range.
#   user mode    the box user's own systemd --user manager binds the socket,
#                and it runs INSIDE user-<uid>.slice. An allow rule wins over a
#                deny rule in the same unit, so the slice allows exactly this
#                box's own port. The box can bind its own port and nothing else
#                in the range.
#   Core's sshd forwards, Core itself and the server's unix socket are outside
#   these cgroups or not TCP, so they are unaffected.
#
# Enforcement needs systemd built with BPF_FRAMEWORK. Ubuntu 24.04's systemd 255
# is built without it and silently ignores the directives, so on stock hosts the
# drop-in is inert until systemd gains it. socket_bind_enforced reports which
# case a host is in.
render_port_guard() {
  local -a lines=('[Slice]')
  if [ "${UNIT_MODE}" = "user" ]; then
    lines+=("SocketBindAllow=ipv4:tcp:${PORT}")
  fi
  local range family
  for range in ${FICUS_BOX_RESERVED_PORTS//,/ }; do
    for family in ipv4 ipv6; do
      lines+=("SocketBindDeny=${family}:tcp:${range}")
    done
  done
  printf '%s\n' "${lines[@]}"
}

port_guard_path() {
  printf '%s/60-ficus-box-ports.conf' "$(slice_dropin_dir)"
}

# 0 when this host's systemd enforces SocketBindAllow=/SocketBindDeny=.
socket_bind_enforced() {
  systemctl --version 2>/dev/null | grep -q -- '+BPF_FRAMEWORK'
}

install_port_guard() {
  "${SUDO[@]}" install -d -m 0755 "$(slice_dropin_dir)" || return 1
  render_port_guard | "${SUDO[@]}" install -o root -g root -m 0644 /dev/stdin "$(port_guard_path)" || return 1
  if ! socket_bind_enforced; then
    echo "box-provision.sh: NOTE systemd here lacks BPF_FRAMEWORK, so the box port guard (SocketBindDeny) is not enforced" >&2
  fi
}

# >>> ficus-box-ports: kept byte-identical in bootstrap.sh and box-provision.sh
#
# Ports Ficus owns on this machine's loopback: Core's reverse-tunnel callback
# (50080) and the box socket range (50100-59999). Core allocates box ports from
# the same range (apps/core/src/services/machines/box-ports.ts), and
# box-ports.test.ts keeps all three copies in agreement.
#
# The kernel's default ephemeral range (32768-60999) contains all of them, so an
# outgoing loopback connection (Core's sshd forwards, box -> callback traffic)
# could take a box port as its local port. That box's socket then fails to bind
# with EADDRINUSE. Listing the ports in net.ipv4.ip_local_reserved_ports stops
# the kernel from auto-assigning them. Explicit binds still work: PID1, the box
# user managers and sshd keep binding their sockets.
FICUS_BOX_RESERVED_PORTS="50080,50100-59999"
FICUS_BOX_PORTS_SYSCTL_KEY="net.ipv4.ip_local_reserved_ports"
# Late in sysctl.d order so it applies after the distro defaults. It carries the
# MERGED value (whatever was already reserved, plus ours), so applying it at
# boot keeps the other reservations too.
FICUS_BOX_PORTS_SYSCTL_DROPIN="${FICUS_HOST_ROOT}/etc/sysctl.d/90-ficus-box-ports.conf"
FICUS_BOX_PORTS_PROC="${FICUS_HOST_ROOT}/proc/sys/net/ipv4/ip_local_reserved_ports"

# 0 when the reserved-ports list $1 (the kernel's `a,b-c` syntax) covers every
# Ficus port. The kernel prints its list merged into maximal ranges, so each of
# our ranges is covered exactly when one listed range contains it.
box_ports_reserved_in() {
  local list="${1//[[:space:]]/}" want lo hi item ilo ihi covered
  for want in ${FICUS_BOX_RESERVED_PORTS//,/ }; do
    lo="${want%-*}"
    hi="${want#*-}"
    covered=false
    for item in ${list//,/ }; do
      ilo="${item%-*}"
      ihi="${item#*-}"
      [[ "${ilo}" =~ ^[0-9]+$ && "${ihi}" =~ ^[0-9]+$ ]] || continue
      if [ "${ilo}" -le "${lo}" ] && [ "${ihi}" -ge "${hi}" ]; then
        covered=true
        break
      fi
    done
    [ "${covered}" = true ] || return 1
  done
}

# Reserve the Ficus ports, live and across reboots, without dropping anything
# already reserved. Idempotent: a host whose live value and drop-in both cover
# the range is left untouched. Writing /proc/sys is exactly what `sysctl -w`
# does; going through the file keeps the FICUS_HOST_ROOT test seam honest.
ensure_box_port_reservation() {
  local live merged persisted
  live="$(cat "${FICUS_BOX_PORTS_PROC}" 2>/dev/null)" || {
    echo "box ports: cannot read ${FICUS_BOX_PORTS_PROC}" >&2
    return 1
  }
  live="${live//[[:space:]]/}"
  if box_ports_reserved_in "${live}"; then
    merged="${live}"
  else
    merged="${live:+${live},}${FICUS_BOX_RESERVED_PORTS}"
    printf '%s\n' "${merged}" | "${SUDO[@]}" tee "${FICUS_BOX_PORTS_PROC}" >/dev/null || {
      echo "box ports: failed to set ${FICUS_BOX_PORTS_SYSCTL_KEY}=${merged}" >&2
      return 1
    }
    echo "box ports: reserved ${FICUS_BOX_RESERVED_PORTS} (${FICUS_BOX_PORTS_SYSCTL_KEY} was '${live}')" >&2
  fi
  persisted="$(sed -n 's/^net\.ipv4\.ip_local_reserved_ports[[:space:]]*=[[:space:]]*//p' \
    "${FICUS_BOX_PORTS_SYSCTL_DROPIN}" 2>/dev/null | tail -n1)"
  if ! box_ports_reserved_in "${persisted}"; then
    "${SUDO[@]}" install -d -m 0755 "$(dirname "${FICUS_BOX_PORTS_SYSCTL_DROPIN}")"
    printf '# Ficus box ports (callback + box sockets), merged with prior reservations.\n%s = %s\n' \
      "${FICUS_BOX_PORTS_SYSCTL_KEY}" "${merged}" \
      | "${SUDO[@]}" install -m 0644 /dev/stdin "${FICUS_BOX_PORTS_SYSCTL_DROPIN}"
  fi
}
# <<< ficus-box-ports

highest_subid_end() {
  local file="$1" highest="${SUBID_BASE}" s c end
  [ -r "${file}" ] || {
    printf '%s' "${highest}"
    return 0
  }
  while IFS=: read -r _ s c; do
    [[ "${s}" =~ ^[0-9]+$ ]] || continue
    [[ "${c}" =~ ^[0-9]+$ ]] || continue
    end=$((s + c))
    if [ "${end}" -gt "${highest}" ]; then highest="${end}"; fi
  done <"${file}"
  printf '%s' "${highest}"
}

# The start of the next non-overlapping 65536 block across BOTH maps: the max end
# over subuid and subgid. Since it sits at/above every existing range's end, the
# allocated block [start, start+65536) cannot overlap any existing entry.
next_subid_start() {
  local u g
  u="$(highest_subid_end "${SUBUID_FILE}")"
  g="$(highest_subid_end "${SUBGID_FILE}")"
  if [ "${u}" -ge "${g}" ]; then printf '%s' "${u}"; else printf '%s' "${g}"; fi
}

# Side-effect-free dry run (tests): print the computed start and exit, no privilege.
if [ "${PRINT_SLICE_LIMITS}" = true ]; then
  slice_limits
  exit $?
fi

if [ "${PRINT_SUBID_START}" = true ]; then
  next_subid_start
  printf '\n'
  exit 0
fi

if [ -z "${UNIX_USER}" ]; then
  echo "box-provision.sh: --unix-user is required" >&2
  exit 2
fi

# Validate --unix-user BEFORE any privileged call. Provisioning accepts the
# general account charset below; removal (see remove_box) narrows further and
# ONLY ever acts on `box_<hash>` users this tooling created — that guard, not
# this charset, is what stops `--unix-user ubuntu --remove` from deleting a host
# admin account.
if [[ ! "${UNIX_USER}" =~ ^[a-z_][a-z0-9_-]{0,30}$ ]]; then
  echo "box-provision.sh: invalid --unix-user '${UNIX_USER}' (must match ^[a-z_][a-z0-9_-]{0,30}\$)" >&2
  exit 2
fi

# Validate --port BEFORE it is baked into the root-written systemd unit, so a
# newline (or any non-digit) can never inject arbitrary unit directives. --port
# is REQUIRED on the provision path: an empty value would otherwise write
# `Environment=FICUS_BOX_PORT=` into the unit. Removal and restore modes do not
# use a port, so omission is safe there. If a caller does supply --port in any
# mode, validate it consistently rather than silently accepting malformed input.
if [ "${REMOVE}" != true ] && [ "${RESTORE}" != true ] && [ "${RESTORE_STREAM}" != true ] && [ "${PORT_SUPPLIED}" != true ] && [ "${PREPARE_NIX_CACHE}" != true ] && [ "${PUBLISH_NIX_CACHE}" != true ] && [ "${RECOVER_DOCKER_STATE}" != true ] && [ "${WRITE_SERVER_ENV}" != true ]; then
  echo "box-provision.sh: --port is required for provisioning" >&2
  exit 2
fi
if [ "${PORT_SUPPLIED}" = true ]; then
  if [[ ! "${PORT}" =~ ^[0-9]+$ ]] || [ "${PORT}" -lt 1024 ] || [ "${PORT}" -gt 65535 ]; then
    echo "box-provision.sh: invalid --port '${PORT}' (must be an integer 1024-65535)" >&2
    exit 2
  fi
fi

# Validate the stream-restore inputs BEFORE any privileged call, for the same
# reason --port is validated above: both values are interpolated into commands
# that run as root or as the box user. --codec selects a tar flag; --state-dirs names the HOME
# members whose modes are set, so each must be a plain path segment (no `..`, no
# separators, no shell metacharacters) — the caller only ever sends the fixed
# role-derived literals, and this re-asserts that independently.
if [ "${RESTORE_STREAM}" = true ]; then
  case "${CODEC}" in
    gzip | zstd) ;;
    *)
      echo "box-provision.sh: invalid --codec '${CODEC}' (must be gzip or zstd)" >&2
      exit 2
      ;;
  esac
  # An EMPTY list is rejected, not tolerated: the per-entry loop below passes it
  # vacuously, and the restore would then lock only `.private` (see the lock
  # action of BOX_HOME_PROGRAM) and still exit 0 — leaving a streamed ~/workspace
  # with its archived mode on a box that reports success. A restore that cannot
  # name what it is restoring is not a restore.
  if [[ ! "${STATE_DIRS}" =~ [^[:space:]] ]]; then
    echo "box-provision.sh: --restore-stream requires a non-empty --state-dirs" >&2
    exit 2
  fi
  for d in ${STATE_DIRS}; do
    if [[ ! "${d}" =~ ^[A-Za-z0-9._-]+$ ]] || [ "${d}" = "." ] || [ "${d}" = ".." ]; then
      echo "box-provision.sh: invalid --state-dirs entry '${d}' (must be a plain path segment)" >&2
      exit 2
    fi
  done
fi

if [ "$(id -u)" -eq 0 ]; then
  SUDO=()
else
  SUDO=(sudo)
fi

# The user-manager unit name is FIXED (one per box user, in that user's own
# manager); the system unit is per-box, so it carries the user in its name.
USER_UNIT_PREFIX="ficus-sandbox-server"
USER_UNIT_NAME="${USER_UNIT_PREFIX}.service"
USER_SOCKET_NAME="${USER_UNIT_PREFIX}.socket"
USER_PROXY_NAME="${USER_UNIT_PREFIX}-proxy.service"

# systemd's socket proxy. Absent on a pre-density machine image; provisioning
# refuses rather than installing a socket whose activated service cannot exist.
SOCKET_PROXYD="/usr/lib/systemd/systemd-socket-proxyd"

# The machine root the units run from (bootstrap.sh's FICUS_ROOT). Written into
# units, so never under FICUS_HOST_ROOT.
FICUS_ROOT="/opt/ficus"

system_unit_prefix() {
  printf 'ficus-box-%s' "${UNIX_USER}"
}

system_unit_name() {
  printf '%s.service' "$(system_unit_prefix)"
}

system_socket_name() {
  printf '%s.socket' "$(system_unit_prefix)"
}

system_proxy_name() {
  printf '%s-proxy.service' "$(system_unit_prefix)"
}

system_unit_path() {
  printf '%s/%s' "${SYSTEMD_SYSTEM_DIR}" "$(system_unit_name)"
}

system_socket_path() {
  printf '%s/%s' "${SYSTEMD_SYSTEM_DIR}" "$(system_socket_name)"
}

system_proxy_path() {
  printf '%s/%s' "${SYSTEMD_SYSTEM_DIR}" "$(system_proxy_name)"
}

system_slice_name() {
  printf 'ficus-box-%s.slice' "${UNIX_USER}"
}

user_unit_path() {
  printf '%s/.config/systemd/user/%s' "$1" "${USER_UNIT_NAME}"
}

user_socket_path() {
  printf '%s/.config/systemd/user/%s' "$1" "${USER_SOCKET_NAME}"
}

user_proxy_path() {
  printf '%s/.config/systemd/user/%s' "$1" "${USER_PROXY_NAME}"
}

# The units this invocation's --unit-mode installs, and where they land
# ($1 = home, for the user-mode paths).
unit_name() {
  if [ "${UNIT_MODE}" = "system" ]; then
    system_unit_name
  else
    printf '%s' "${USER_UNIT_NAME}"
  fi
}

socket_name() {
  if [ "${UNIT_MODE}" = "system" ]; then
    system_socket_name
  else
    printf '%s' "${USER_SOCKET_NAME}"
  fi
}

proxy_name() {
  if [ "${UNIT_MODE}" = "system" ]; then
    system_proxy_name
  else
    printf '%s' "${USER_PROXY_NAME}"
  fi
}

unit_path() {
  if [ "${UNIT_MODE}" = "system" ]; then
    system_unit_path
  else
    user_unit_path "$1"
  fi
}

socket_path() {
  if [ "${UNIT_MODE}" = "system" ]; then
    system_socket_path
  else
    user_socket_path "$1"
  fi
}

proxy_path() {
  if [ "${UNIT_MODE}" = "system" ]; then
    system_proxy_path
  else
    user_proxy_path "$1"
  fi
}

# The RuntimeDirectory= the SERVER unit declares, and the unix socket inside it
# that the server binds and the proxy connects to. Both units must name the
# SAME path; in user mode `%t` (XDG_RUNTIME_DIR) resolves identically in both
# because they share one user manager, so no uid lookup is needed and the
# --print-units dry run stays pure. In a SYSTEM unit `%t` is /run, so the
# concrete path is spelled out (and is per-box, hence the user in its name).
runtime_dir_name() {
  if [ "${UNIT_MODE}" = "system" ]; then
    system_unit_prefix
  else
    printf 'ficus-sandbox'
  fi
}

box_socket_file() {
  if [ "${UNIT_MODE}" = "system" ]; then
    printf '/run/%s/server.sock' "$(system_unit_prefix)"
  else
    printf '%%t/ficus-sandbox/server.sock'
  fi
}

# systemd-socket-proxyd connects to the backend ONCE per accepted connection and
# does not retry, so the first request after a cold start would be dropped in the
# window between `systemctl start <server>` returning (Type=simple: exec'd, not
# yet listening) and the server actually binding its socket. Wait for the socket
# to exist first — bounded at 30s, then fail loudly so a genuinely broken server
# surfaces as a failed proxy rather than a silent hang.
#
# `$$` is systemd's escape for a literal `$` in an Exec line (systemd would
# otherwise try to expand `$n` itself); `%t` is expanded by systemd before the
# shell ever sees it.
proxy_wait_command() {
  local sock="$1"
  printf "/bin/sh -c 'n=0; while [ ! -S %s ] && [ \$\$n -lt 300 ]; do sleep 0.1; n=\$\$((n+1)); done; test -S %s'" \
    "${sock}" "${sock}"
}

# Run systemctl against ANOTHER user's --user manager non-interactively, without
# opening a logind session for that user.
#
# `systemctl --machine=<user>@.host --user` is NOT used: systemd implements it
# as `systemd-run -pUser=<user> -pPAMName=login systemd-stdio-bridge`, so every
# call opens (and then closes) a login-class logind session for the box user.
# Sessions still closing when the account was deleted wedged logind on
# 2026-12-15 and hung every new SSH login on the host.
#
# Instead: start the manager through PID1, then drop to the box user with
# `runuser -u` (PAM service "runuser", not "runuser-l") and point systemctl at
# the manager's runtime directory. `systemctl --user` with XDG_RUNTIME_DIR set
# connects straight to $XDG_RUNTIME_DIR/systemd/private, the manager's own
# socket, so no session bus is needed either. On Ubuntu 24.04 neither
# /etc/pam.d/runuser nor /etc/pam.d/sudo (common-session-noninteractive) loads
# pam_systemd: libpam-systemd registers itself Session-Interactive-Only, and
# only runuser-l, su-l, sudo-i, login and sshd pull it in. So no session.
#
# `systemctl start user@<uid>.service` is a no-op when the manager is running,
# waits for it while it is still starting (user@.service is a notify unit, so
# the start job ends only once the manager is up), and starts it when it is
# not (the --machine form started it too, through the login session).
# Everything that calls in here runs while the account exists; removal does
# not call in at all.
# Bound client calls too: a wedged user manager must not hang provisioning or
# containment-failure cleanup indefinitely. This does not kill unrelated work.
# A box user manager re-executing its D-Bus connection answers the caller with
# "Transport endpoint is not connected" even when the verb completed (seen on a
# live host on 2026-10-28 on both daemon-reload and a property readback; each
# failed the whole ensure). That error is about the connection, not the verb:
# retry it briefly. Every other failure, and stdout, pass through unchanged.
#
# The client runs as the box, so a process of the box can stop or end it. A call
# that ran out of time or was ended by a signal is repeated with the box paused, except for its manager.
# Every failure ends with one line that names the box, the call with its unit,
# and the reason; systemctl alone says nothing when it is stopped at the limit.
sysu() {
  local rc=0 kind=manager err="" reason
  case " $* " in *" docker.service "*) kind=docker ;; esac
  {
    if [ ! -e "$(box_pause_file disturbed)" ]; then
      err="$(sysu_once "$@" 2>&1 >&3 3>&-)" || rc=$?
    else
      rc=124
    fi
    # 124: stopped at the limit. Above 128: ended by a signal. Any other status
    # is systemctl's own answer, which a repeat would not change.
    if [ "${rc}" = 124 ] || { [ "${rc}" -gt 128 ] && [ "${rc}" -le 192 ]; }; then
      rc=0
      err="$(undisturbed "${kind}" sysu_once "$@" 2>&1 >&3 3>&-)" || rc=$?
    fi
  } 3>&1
  [ -z "${err}" ] || printf '%s\n' "${err}" >&2
  [ "${rc}" != 0 ] || return 0
  case "${rc}" in
    124 | 137) reason='the user manager or the unit did not answer in time, also with the other processes of the box paused' ;;
    129 | 1[3-8]? | 19[0-2]) reason="signal $((rc - 128)) ended the call, also with the other processes of the box paused" ;;
    *) reason="exit ${rc}: $(printf '%s\n' "${err:-systemctl gave no message}" | tail -n 1)" ;;
  esac
  echo "box-provision.sh: box ${UNIX_USER}: 'systemctl --user $*' (user@$(box_uid).service) failed: ${reason}" >&2
  return "${rc}"
}

sysu_once() {
  local attempt rc err uid
  uid="$(box_uid)" || return 1
  for attempt in 1 2 3; do
    rc=0
    # stderr is captured in memory, never in a file; stdout passes through fd 3.
    { err="$({
      "${SUDO[@]}" timeout --kill-after=5s 20s systemctl start "user@${uid}.service" &&
        "${SUDO[@]}" timeout --kill-after=5s 20s runuser -u "${UNIX_USER}" -- \
          env -u DBUS_SESSION_BUS_ADDRESS "XDG_RUNTIME_DIR=/run/user/${uid}" systemctl --user "$@"
    } 2>&1 >&3 3>&-)" || rc=$?; } 3>&1
    if [ "${rc}" = 0 ] || [ "${attempt}" = 3 ] || [[ "${err}" != *'Transport endpoint is not connected'* ]]; then
      [ -z "${err}" ] || printf '%s\n' "${err}" >&2
      return "${rc}"
    fi
    echo "box-provision.sh: NOTE ${UNIX_USER} user manager bus disconnected during 'systemctl --user $1'; retrying" >&2
    sleep 1
  done
}

# systemctl for THIS box's server unit, whichever manager owns it. Everything
# that touches the box unit goes through here so a mode change can never leave a
# verb pointed at the wrong manager.
sysbox() {
  if [ "${UNIT_MODE}" = "system" ]; then
    "${SUDO[@]}" systemctl "$@"
  else
    sysu "$@"
  fi
}

# Enable/disable/reenable SYSTEM units without asking PID1: with --root,
# systemctl edits the enablement links on disk itself (systemd's
# install_client_side(); --root=/ is the running host), where a plain call,
# even with --no-reload, is a D-Bus request that PID1 answers only after any
# reload in progress. That wait is what kept concurrent provisions from
# coalescing on a real host (see reload_system_manager). The next reload
# applies the links, exactly as with --no-reload. $1 = verb, then the units.
system_links() {
  "${SUDO[@]}" systemctl --root="${FICUS_HOST_ROOT:-/}" "$1" --no-reload "${@:2}"
}

# Enablement links of THIS box's units: client-side for a system unit, through
# the box's own manager (which no other box waits on) for a user unit.
sysbox_links() {
  if [ "${UNIT_MODE}" = "system" ]; then
    system_links "$@"
  else
    sysu "$1" --no-reload "${@:2}"
  fi
}

user_home() {
  getent passwd "${UNIX_USER}" | cut -d: -f6
}

box_uid() {
  id -u "${UNIX_USER}"
}



# Run a command AS the box user inside its own lingering systemd --user session.
# Also used for cache maintenance/publication reads, which need only UID/HOME
# isolation and do not require a running user manager.
# linger (enabled in provision_box) guarantees the user manager + its
# XDG_RUNTIME_DIR (/run/user/<uid>) exist, which the rootless docker tooling and
# `systemctl --user` both need. HOME is set explicitly because the privilege drop
# does not reliably reset it — the setuptool writes ~/.config/systemd/user +
# ~/.docker, so a wrong HOME would land them under the invoking user. PATH is
# pinned so the box user's (possibly empty) environment still finds the system
# dockerd-rootless scripts. HOME alone is insufficient: the Docker setuptool
# resolves its unit through XDG_CONFIG_HOME, and Docker CLI contexts through
# DOCKER_CONFIG. Pin all writable config roots and the endpoint to this box;
# never inherit the provisioning caller's paths, context or TLS configuration.
#
# The drop-to-box-user command cannot be `"${SUDO[@]}" -u` — when box-provision
# itself runs AS ROOT (a root SSH admin user), SUDO is the empty array, so that
# would expand to a bare `-u …` and try to exec `-u` as a command. Select the
# drop tool by privilege: `runuser -u` when already root (util-linux, always
# present, needs no sudo), `sudo -u` when a passwordless sudoer.
#
# The box user can stop or trace any process that runs as it. So `timeout` runs
# outside the drop, where the box cannot reach it (BOX_COMMAND_TIMEOUT seconds;
# the default is short, because this run holds the box lock meanwhile),
# and the lock descriptors stay with root: a box that held one open would keep
# this box, or every reload on the host, locked after this run is gone.
run_as_box() {
  local uid runtime_dir home
  uid="$(box_uid)"
  runtime_dir="/run/user/${uid}"
  home="$(user_home)"
  local -a as_box=(timeout --kill-after=5s "${BOX_COMMAND_TIMEOUT:-60}")
  if [ "$(id -u)" -eq 0 ]; then
    as_box+=(runuser -u "${UNIX_USER}" --)
  else
    as_box+=(sudo -u "${UNIX_USER}")
  fi
  "${as_box[@]}" \
    env -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
      "HOME=${home}" \
      "XDG_CONFIG_HOME=${home}/.config" \
      "XDG_DATA_HOME=${home}/.local/share" \
      "XDG_CACHE_HOME=${home}/.cache" \
      "DOCKER_CONFIG=${home}/.docker" \
      "DOCKER_HOST=unix://${runtime_dir}/docker.sock" \
      "XDG_RUNTIME_DIR=${runtime_dir}" \
      "DBUS_SESSION_BUS_ADDRESS=unix:path=${runtime_dir}/bus" \
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
      "$@" 200>&- 203>&-
}

# --- Files in a box's home ----------------------------------------------------
#
# The box user controls every name below its home, at any moment, so root never
# acts there by path: the name may stand for another file by the time root uses
# it. Everything that writes, deletes, changes a mode or unpacks below a home
# goes through box_home (or run_as_box), which runs AS the box user. Whatever a
# name stands for by then, the box's own rights decide what happens to it.
#
# Root itself touches only
#   - the home directory entry, whose parent /home belongs to root
#     (claim_box_home), and
#   - a state directory that belongs to another account, through the directory
#     root has already entered and located, never by its name
#     (reclaim_box_dir).
# The archive of a removal is read by root without following links, after every
# process of the box has ended.
# box-home-paths.test.ts fails on a new root command that names a path in a home.
#
# A box must not lock itself out either:
#   - Whatever stands where a needed file or directory belongs is renamed to
#     <name>.replaced-<random> and reported, never deleted and never followed
#     out of the home.
#   - A step that fails or takes too long is repeated once with every other
#     process of the box paused (undisturbed) and with the box's own mounts
#     taken off the paths the script needs (detach_box_mounts). The rest of the
#     run then pauses them for each step from the start. A run in which every
#     step works the first time pauses and detaches nothing.
#
# Paths are relative to the home. exists, read and foreign answer "no" with
# status 10, which box_home returns as 1. Actions:
#   dirs (NAME MODE)...  make each a usable directory with that mode, in order.
#                        A link to a directory of the box inside its home stays,
#                        except for .ficus, which must be a real directory
#   write NAME MODE      replace the file with stdin, atomically. Makes its
#                        directories usable first (0700), so that one step is
#                        enough whatever changed since the last one
#   read NAME            print a regular file, at most 1 MiB
#   exists NAME          whether anything has that name
#   remove NAME...       delete files
#   plain NAME...        move away what is not a regular file
#   aside NAME...        move away whatever is there
#   clear NAME           delete a tree
#   open NAME...         give the box access to its own directories below
#   foreign NAME...      whether something below belongs to another account
#   lock BASE MEMBER...  the modes of restored trees below BASE
# shellcheck disable=SC2016 # expanded by the box user's bash
BOX_HOME_PROGRAM='set -euo pipefail
umask 077
cd /
home=$1 action=$2
shift 2
real_home=$(cd -P -- "$home" && pwd -P)
present() { [ -e "$1" ] || [ -L "$1" ]; }
set_aside() {
  local kept
  kept=$(mktemp -u -- "$1.replaced-XXXXXXXX")
  mv -nT -- "$1" "$kept"
  ! present "$1" || return 1
  echo "box-provision.sh: NOTE $1 was not usable as it was; kept as $kept" >&2
}
usable_dir() { # NAME
  local path="$home/$1" target
  [ -d "$path" ] && [ -O "$path" ] || return 1
  [ -L "$path" ] || return 0
  [ "$1" != .ficus ] || return 1
  target=$(cd -P -- "$path" 2>/dev/null && pwd -P) || return 1
  case "$target" in "$real_home"/*) return 0 ;; esac
  return 1
}
# One at a time and parents first, so that a closed directory is open before
# find enters it.
open_dirs() {
  [ ! -d "$1" ] || [ -L "$1" ] || find "$1" -type d -uid "$(id -u)" ! -perm -700 -exec chmod u+rwx -- {} \;
}
make_dir() { # NAME MODE
  if present "$home/$1" && ! usable_dir "$1"; then set_aside "$home/$1"; fi
  [ -d "$home/$1" ] || mkdir -- "$home/$1"
  chmod -- "$2" "$home/$1"
}
case "$action" in
  dirs)
    while [ "$#" -gt 0 ]; do
      make_dir "$1" "$2"
      shift 2
    done ;;
  write)
    path="$home/$1" parent=""
    rest="${1%/*}/"
    while [ -n "$rest" ]; do
      parent="$parent${parent:+/}${rest%%/*}"
      rest="${rest#*/}"
      make_dir "$parent" 0700
    done
    temp=$(mktemp -- "${path%/*}/.ficus-write.XXXXXXXX")
    trap "rm -f -- \"\$temp\"" EXIT
    cat >"$temp"
    chmod -- "$2" "$temp"
    if [ -d "$path" ] && [ ! -L "$path" ]; then set_aside "$path"; fi
    mv -fT -- "$temp" "$path" ;;
  read)
    [ -f "$home/$1" ] && [ ! -L "$home/$1" ] || exit 10
    head -c 1048576 -- "$home/$1" ;;
  exists)
    present "$home/$1" || exit 10 ;;
  remove)
    for name in "$@"; do
      if [ -d "$home/$name" ] && [ ! -L "$home/$name" ]; then set_aside "$home/$name"; else rm -f -- "$home/$name"; fi
    done ;;
  plain)
    for name in "$@"; do
      ! present "$home/$name" || { [ -f "$home/$name" ] && [ ! -L "$home/$name" ]; } || set_aside "$home/$name"
    done ;;
  aside)
    for name in "$@"; do
      ! present "$home/$name" || set_aside "$home/$name"
    done ;;
  clear)
    open_dirs "$home/$1"
    rm -rf -- "$home/$1" ;;
  open)
    for name in "$@"; do open_dirs "$home/$name"; done ;;
  foreign)
    for name in "$@"; do
      [ -z "$(find "$home/$name" ! -uid "$(id -u)" -print -quit 2>/dev/null)" ] || exit 0
    done
    exit 10 ;;
  lock)
    base="$home${1:+/$1}"
    shift
    [ -d "$base/.private" ] || mkdir -- "$base/.private"
    for name in "$@" .private; do
      case "$name" in "" | . | ..) continue ;; esac
      # A mode change follows a link, so a restored link keeps its target as is.
      [ -e "$base/$name" ] && [ ! -L "$base/$name" ] || continue
      if [ "$name" = workspace ]; then chmod 755 -- "$base/$name"; else chmod 700 -- "$base/$name"; fi
    done ;;
  *) exit 2 ;;
esac'

box_home() { # ACTION ARGS...
  local content="" rc=0 first="${BOX_COMMAND_TIMEOUT:-15}" again="${BOX_COMMAND_TIMEOUT:-60}"
  # A second attempt needs the content again. It stays in memory, and the x
  # keeps the trailing newlines.
  if [ "$1" = write ]; then
    content="$(cat; printf x)"
    content="${content%x}"
  fi
  if [ -e "$(box_pause_file disturbed)" ]; then
    printf '%s' "${content}" | undisturbed files box_home_once "${again}" "$@" || rc=$?
  else
    printf '%s' "${content}" | box_home_once "${first}" "$@" || rc=$?
  fi
  case "${rc}" in
    0) return 0 ;;
    10) return 1 ;;
  esac
  echo "box-provision.sh: NOTE a step in the home of ${UNIX_USER} did not work ($1, exit ${rc}); repeating it with the box's processes paused" >&2
  rc=0
  printf '%s' "${content}" | undisturbed files box_home_repeat "${again}" "$@" || rc=$?
  [ "${rc}" != 10 ] || rc=1
  return "${rc}"
}

box_home_once() { # SECONDS ACTION ARGS...
  local limit="$1"
  shift
  BOX_COMMAND_TIMEOUT="${limit}" run_as_box bash -c "${BOX_HOME_PROGRAM}" box-home "$(user_home)" "$@"
}

box_home_repeat() { # SECONDS ACTION ARGS...
  detach_box_mounts needed </dev/null || true
  box_home_once "$@"
}

# --- Pausing a box ------------------------------------------------------------
#
# A process of the box may stop, kill or outrun any command that runs as the
# box, from a cron job or a user unit that no restart of the box server ends.
# undisturbed runs a command while the box's other processes are paused with
# SIGSTOP, and resumes exactly those afterwards, however it ends. A run that was
# killed outright leaves its record, and the next run of this box resumes them
# (settle_box_pause).
#
# "The box's processes" are those with the box's uid, or one of its subordinate
# uids, as any of their ids: a process in the box's own user namespace has
# rights over the box's files under those too.
BOX_PAUSE_DIR="${FICUS_HOST_ROOT}/run/ficus-box-paused"

box_pause_file() { # paused|disturbed
  printf '%s/%s.%s' "${BOX_PAUSE_DIR}" "${UNIX_USER}" "$1"
}

# Every line of /proc/PID/stat behind its file name, so that a process name,
# which may hold a newline, cannot pass for another process.
process_stats() {
  grep -asH '' "${FICUS_HOST_ROOT}/proc/"[0-9]*/stat 2>/dev/null || true
}

# What one pass has to do, from one look at all processes (a box may have
# thousands, so nothing here starts a command for each). $1 is this run's own
# process: its descendants are left out, and resumed when the box stopped them.
# $2 lists other PIDs to leave alone. Prints
#   record PID START   what to resume later
#   stop PID           what to pause; "running" when one of them was not waiting
#                      for the disk (that one stops as soon as it is back)
#   wake PID           an own command that was stopped
box_pause_plan() {
  local uid ranges
  uid="$(box_uid)" || return 1
  [ "${uid}" -ge 1000 ] || return 1
  ranges="$(sed -n "s/^${UNIX_USER}:\([0-9]*\):\([0-9]*\)$/\1 \2/p" "${SUBUID_FILE}" 2>/dev/null | paste -sd' ' -)" || ranges=""
  {
    grep -asH '^Uid:' "${FICUS_HOST_ROOT}/proc/"[0-9]*/status 2>/dev/null || true
    process_stats
  } | awk -v uid="${uid}" -v ranges="${ranges}" -v own="$1" -v keep="$2" -v skip="${#FICUS_HOST_ROOT}" '
    BEGIN {
      n = split(ranges, r, " ")
      count = split(keep, k, " ")
      for (i = 1; i <= count; i++) kept[k[i]] = 1
    }
    function boxed(id,  i) {
      if (id == uid) return 1
      for (i = 1; i < n; i += 2) if (id >= r[i] && id < r[i] + r[i + 1]) return 1
      return 0
    }
    {
      line = substr($0, skip + 7)
      pid = line + 0
      line = substr(line, index(line, "/") + 1)
      if (line ~ /^status:/) {
        split(line, ids, /[ \t]+/)
        if (boxed(ids[2]) || boxed(ids[3]) || boxed(ids[4]) || boxed(ids[5])) box[pid] = 1
      } else if (sub(/^.*\) /, "", line)) {
        split(line, f, " ")
        state[pid] = f[1]; parent[pid] = f[2]; start[pid] = f[20]
      }
    }
    END {
      for (pid in state) {
        for (up = pid; up in parent && up != own && up > 1; up = parent[up]);
        if (up == own) {
          if (pid != own && state[pid] == "T") print "wake", pid
          continue
        }
        if (!(pid in box) || pid in kept || state[pid] ~ /^[TtZX]$/) continue
        print "record", pid, start[pid]
        # sudo and runuser stop themselves when their child stops. Resuming a
        # process that runs does nothing.
        up = parent[pid]
        if (up > 1 && up in state && state[up] != "T" && !(up in noted)) { noted[up] = 1; print "record", up, start[up] }
        print "stop", pid
        if (state[pid] != "D") running = 1
      }
      if (running) print "running"
    }'
}

# One pass: pauses what runs. Returns 0 when nothing of the box ran any more.
pause_box_pass() { # OWN PID, PIDS TO LEAVE ALONE
  local plan stop wake
  plan="$(box_pause_plan "$1" "$2")" || return 1
  [ -n "${plan}" ] || return 0
  # Recorded first, so that no interruption leaves a process paused for good.
  printf '%s\n' "${plan}" | sed -n 's/^record //p' >>"$(box_pause_file paused)" || return 1
  stop="$(printf '%s\n' "${plan}" | sed -n 's/^stop //p')"
  wake="$(printf '%s\n' "${plan}" | sed -n 's/^wake //p')"
  # shellcheck disable=SC2086 # one argument for each PID; kill goes on after one that is gone
  [ -z "${stop}" ] || kill -s STOP ${stop} 2>/dev/null || true
  # shellcheck disable=SC2086
  [ -z "${wake}" ] || kill -s CONT ${wake} 2>/dev/null || true
  case "${plan}" in *running) return 1 ;; esac
}

resume_box_processes() {
  local record pids
  record="$(box_pause_file paused)"
  [ -f "${record}" ] || return 0
  # Only a process that is still the recorded one: same PID and start time.
  pids="$({
    sed 's/^/record /' "${record}"
    process_stats
  } | awk -v skip="${#FICUS_HOST_ROOT}" '
    $1 == "record" { if (!(($2, $3) in seen)) { seen[$2, $3] = 1; pid[++n] = $2; want[n] = $3 }; next }
    {
      line = substr($0, skip + 7); id = line + 0
      if (sub(/^.*\) /, "", line)) { split(line, f, " "); start[id] = f[20] }
    }
    END { for (i = 1; i <= n; i++) if (pid[i] > 1 && want[i] != "" && start[pid[i]] == want[i]) print pid[i] }')"
  # shellcheck disable=SC2086
  [ -z "${pids}" ] || kill -s CONT ${pids} 2>/dev/null || true
  rm -f "${record}"
}

# Once per run, under the box lock.
settle_box_pause() {
  [ ! -L "${BOX_PAUSE_DIR}" ] || return 1
  install -d -m 0700 "${BOX_PAUSE_DIR}" || return 1
  resume_box_processes
  rm -f "$(box_pause_file disturbed)"
}

cgroup_processes() { # DIRECTORY
  find "$1" -name cgroup.procs -exec cat {} + 2>/dev/null | paste -sd' ' -
}

# Runs a command with the box paused. Its stdin and status pass through.
#   files    pauses everything, and also what starts meanwhile (a cron job)
#   manager  for a command to the box's user manager: leaves that process
#            running, and does not pause what the command starts
#   docker   the same, and leaves rootless Docker and its containers running: a
#            paused container cannot stop cleanly when its daemon restarts
undisturbed() ( # files|manager|docker COMMAND...
  kind="$1"
  shift
  own="${BASHPID}" keeper="" pass=0 keep="" needed="" docker=""
  # The status of the command stays the status of this subshell.
  trap 'set +e; [ -z "${keeper}" ] || { kill "${keeper}"; wait "${keeper}"; } 2>/dev/null; resume_box_processes; true' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  : >"$(box_pause_file disturbed)" || exit 1
  if [ "${kind}" != files ]; then
    uid="$(box_uid)"
    pid="$(unit_main_pid "user@${uid}.service")" || pid=""
    if [[ "${pid}" =~ ^[0-9]+$ ]] && [ "${pid}" -gt 1 ]; then needed="${pid}"; fi
  fi
  if [ "${kind}" = docker ]; then
    docker="${FICUS_HOST_ROOT}/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/ficus.slice/ficus-docker.slice"
    needed="${needed} $(cgroup_processes "${docker}/docker.service")"
    keep="$(cgroup_processes "${docker}")"
  fi
  until pause_box_pass "${own}" "${needed} ${keep}" || [ "${pass}" -ge 40 ]; do
    pass=$((pass + 1))
    sleep 0.05
  done
  # The box may have paused its manager or Docker's daemon itself, and the
  # command needs them. Its containers stay as they are.
  # shellcheck disable=SC2086
  [ -z "${needed// /}" ] || kill -s CONT ${needed} 2>/dev/null || true
  if [ "${kind}" = files ]; then
    # Not the lock descriptors: they belong to the run, not to this helper.
    (
      trap - EXIT HUP INT TERM
      while sleep 0.5; do pause_box_pass "${own}" "" || true; done
    ) </dev/null >/dev/null 2>&1 200>&- 203>&- &
    keeper=$!
  fi
  rc=0
  "$@" || rc=$?
  exit "${rc}"
)

# --- A box's own mounts ---------------------------------------------------------
#
# A box user can mount FUSE file systems on its own directories (fusermount is
# setuid), and such a mount outlives the process that served it: every access
# then fails, for root too. Only mounts the box user made are touched, which the
# kernel marks with its uid, never an operator's. They are detached as the box
# user, by the same setuid helper, because the paths are the box's.
#
# needed: those that cover a path this script uses. all: every one at or below
# the home, for a removal. The list comes from the kernel; no path is opened.
BOX_NEEDED_PATHS=(.private .ficus/host.env .ficus/server.env workspace
  .config/systemd/user/ficus-sandbox-server.service .config/systemd/user/ficus-sandbox-server.socket
  .config/systemd/user/ficus-sandbox-server-proxy.service
  .config/systemd/user/docker.service .config/systemd/user/docker.service.d/override.conf .ficus-migrate)

box_mounts() { # needed|all — mount points, the latest first, NUL-terminated
  local home uid line point fields name covers
  local -a found=()
  home="$(user_home)"
  uid="$(box_uid)" || return 1
  home="$(cd -P -- "${home%/*}" && /bin/pwd -P)/${home##*/}" || return 1
  while IFS= read -r line; do
    # ID PARENT DEV ROOT POINT OPTIONS... - TYPE SOURCE SUPER_OPTIONS
    fields="${line##* - }"
    [[ "${fields%% *}" =~ ^fuse(\.|$) ]] || continue
    [[ ",${fields##* }," == *",user_id=${uid},"* ]] || continue
    point="$(cut -d' ' -f5 <<<"${line}")x"
    # Space, tab, newline and backslash are written as octal escapes.
    printf -v point '%b' "${point}"
    point="${point%x}"
    case "${point}" in "${home}" | "${home}"/*) ;; *) continue ;; esac
    if [ "$1" = needed ]; then
      covers=false
      for name in "${BOX_NEEDED_PATHS[@]}"; do
        case "${home}/${name}/" in "${point}"/*) covers=true ;; esac
      done
      case "${point}" in "${home}/.ficus-migrate"/*) covers=true ;; esac
      [ "${covers}" = true ] || continue
    fi
    found=("${point}" ${found[@]+"${found[@]}"})
  done < <(cat "${FICUS_HOST_ROOT}/proc/self/mountinfo" 2>/dev/null)
  [ "${#found[@]}" = 0 ] || printf '%s\0' "${found[@]}"
}

detach_box_mounts() { # needed|all
  local tool="" name point deadline=$((SECONDS + 45))
  local -a points
  for name in fusermount3 fusermount; do
    if [ -z "${tool}" ] && command -v "${name}" >/dev/null 2>&1; then tool="${name}"; fi
  done
  while :; do
    points=()
    while IFS= read -r -d '' point; do points+=("${point}"); done < <(box_mounts "$1")
    [ "${#points[@]}" -gt 0 ] || return 0
    [ -n "${tool}" ] && [ "${SECONDS}" -lt "${deadline}" ] || break
    echo "box-provision.sh: NOTE detaching ${#points[@]} mount(s) ${UNIX_USER} made in its home" >&2
    for point in "${points[@]}"; do
      [ "${SECONDS}" -lt "${deadline}" ] || break
      BOX_COMMAND_TIMEOUT=10 run_as_box "${tool}" -u -z -- "${point}" >/dev/null 2>&1 || true
    done
    sleep 0.1
  done
  echo "box-provision.sh: ${#points[@]} mount(s) of ${UNIX_USER} in its home could not be detached" >&2
  return 1
}

# The home itself: owned by the box and closed to every other user. Ubuntu's
# useradd leaves 0755 (login.defs sets no HOME_MODE), which would let every
# co-located box user on the shared machine read this box's ~/memory,
# ~/.ficus/skills, ~/bin, ... Runs on every provision, so an EXISTING box is
# tightened too, and one whose home changed hands gets it back.
claim_box_home() { # HOME
  claim_box_home_entry "$1" 2>/dev/null && return 0
  # Root is refused by a mount of the box on the home itself.
  undisturbed files detach_box_mounts needed </dev/null || true
  claim_box_home_entry "$1"
}

claim_box_home_entry() { # HOME
  local home="$1" owner
  owner="$(stat -c %u -- "${home}")" || return 1
  if [ "${owner}" != "$(box_uid)" ]; then
    "${SUDO[@]}" chown "${UNIX_USER}:${UNIX_USER}" "${home}" || return 1
  fi
  "${SUDO[@]}" chmod 700 "${home}"
}

# Gives a directory directly below the home back to the box when another account
# owns it (an interrupted restore of an older Core left them to root). A name
# could change between a check and a chown, so root enters the directory first,
# confirms from the kernel's answer where it is, and only then changes the
# directory it stands in. A directory has no hard links, and one that stands in
# the home can only have been made there.
reclaim_box_dir() ( # HOME NAME
  cd -P -- "$1" 2>/dev/null || exit 0
  parent="$(/bin/pwd -P)" || exit 0
  cd -P -- "./$2" 2>/dev/null || exit 0
  [ "$(/bin/pwd -P)" = "${parent}/$2" ] || exit 0
  [ "$(stat -c %u .)" != "$(box_uid)" ] || exit 0
  "${SUDO[@]}" chown "${UNIX_USER}:${UNIX_USER}" . && "${SUDO[@]}" chmod u+rwx .
)

# Rootless docker needs a /etc/subuid + /etc/subgid subordinate-id range for the
# box user. useradd on Ubuntu 24.04 auto-allocates one; when it is missing we
# allocate a 65536-wide range ourselves. The old keyed formula
# (100000+(uid-1000)*65536) could OVERLAP an auto-allocated peer's range after a
# uid was freed and reused (a fresh box getting a recycled uid maps onto a live
# peer's block). Instead SCAN both maps for the highest existing range end and
# append the next block ABOVE it — provably non-overlapping. Idempotent: a user
# already present in a map is left as-is (never duplicated).
ensure_subid_range() {
  local in_uid=false in_gid=false start
  grep -q "^${UNIX_USER}:" "${SUBUID_FILE}" 2>/dev/null && in_uid=true
  grep -q "^${UNIX_USER}:" "${SUBGID_FILE}" 2>/dev/null && in_gid=true

  # Already allocated in both maps (correct existing entry / useradd default) → leave.
  if [ "${in_uid}" = true ] && [ "${in_gid}" = true ]; then
    return 0
  fi

  # One start for both maps (mirrors useradd's paired allocation), chosen above
  # the highest end across BOTH so it collides with neither.
  start="$(next_subid_start)"

  if [ "${in_uid}" != true ]; then
    printf '%s:%s:%s\n' "${UNIX_USER}" "${start}" "${SUBID_COUNT}" | "${SUDO[@]}" tee -a "${SUBUID_FILE}" >/dev/null
  fi
  if [ "${in_gid}" != true ]; then
    printf '%s:%s:%s\n' "${UNIX_USER}" "${start}" "${SUBID_COUNT}" | "${SUDO[@]}" tee -a "${SUBGID_FILE}" >/dev/null
  fi
}

# Fingerprint of the box's rootless docker launch config: the setuptool-written
# unit plus our drop-in. Compared before/after provision_docker rewrites them to
# tell whether the running daemon (if any) was launched from a different config.
# A missing file contributes nothing, so a never-installed box hashes as "empty".
#
# ExecStartPre lines are left out: they run only when the daemon next starts,
# so adding or changing the recovery hook must not bounce a running daemon and
# every container on it.
docker_unit_fingerprint() {
  local unit_dir=.config/systemd/user
  {
    box_home read "${unit_dir}/docker.service" 2>/dev/null || true
    printf '\n--drop-in--\n'
    { box_home read "${unit_dir}/docker.service.d/override.conf" 2>/dev/null || true; } | grep -v '^ExecStartPre=' || true
  } | sha256sum | cut -d' ' -f1
}

# True when a dockerd of this box user is still running with `--iptables=false`
# (container egress broken) — e.g. the setuptool's own auto-start on first
# install, or a box whose drop-in landed but whose daemon was never bounced.
# rootlesskit and dockerd both carry the daemon flags on their argv.
docker_running_with_stale_flags() {
  "${SUDO[@]}" pgrep -u "${UNIX_USER}" -f -- 'dockerd.*--iptables=false' >/dev/null 2>&1
}

# Root-owned user-<uid>.slice is the security/accounting boundary, NOT
# docker.service: Docker's systemd driver creates payload scopes as siblings of
# the daemon. A user manager can move work within its delegated subtree, but
# cannot move it above this root-owned ancestor. Never fix a failed check by
# granting host privileges or removing the port/security guards.
docker_containment_failure() {
  echo "box-provision.sh: Docker containment failed for ${UNIX_USER}: $1" >&2
  # Includes existing boxes: don't leave an unverified daemon running or enabled.
  sysu stop docker.service >/dev/null \
    || echo "box-provision.sh: WARNING ${UNIX_USER} Docker may still be running; bounded stop failed" >&2
  sysu disable docker.service >/dev/null \
    || echo "box-provision.sh: WARNING ${UNIX_USER} Docker disable failed" >&2
  return 1
}

# The user manager has loaded the containment drop-in: it lists override.conf
# among the unit's drop-ins and reports no pending reload.
docker_dropin_loaded() {
  local props
  props="$(sysu show -p DropInPaths -p NeedDaemonReload docker.service)" || return 1
  case "${props}" in
    *"docker.service.d/override.conf"*) ;;
    *) return 1 ;;
  esac
  case "${props}" in
    *"NeedDaemonReload=no"*) return 0 ;;
    *) return 1 ;;
  esac
}

# A `daemon-reload` of the box's user manager (sysu) can exit non-zero with
# "Reload daemon failed: Transport endpoint is not connected" while the user
# manager re-executes its bus, even though the reload itself completed (seen on
# a live host on 2026-10-28; it took every ensure down and disabled Docker on
# the box). The client exit status is not evidence either way: retry briefly
# and ask the manager whether the drop-in is loaded, like the box unit reload.
reload_docker_dropin() {
  for _ in 1 2 3 4 5; do
    # Keep stderr: a persistent failure must be diagnosable from the ensure log.
    sysu daemon-reload || true
    if docker_dropin_loaded; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# install_slice_limits reloads the root-owned drop-in before linger/startup.
# Verify its effect on the kernel (including ALREADY ACTIVE slices), not just
# systemd configuration. No additional system.control overrides that could
# outlive this box account are created.
verify_box_cgroup() {
  local uid parent manager cg limits line key expected actual quota period extra
  uid="$(box_uid)" || return 1
  parent="/user.slice/user-${uid}.slice"
  cg="${FICUS_HOST_ROOT}/sys/fs/cgroup${parent}"
  for key in cpu memory; do
    grep -qw "${key}" "${FICUS_HOST_ROOT}/sys/fs/cgroup/cgroup.controllers" || return 1
  done
  limits="$(slice_limits)" || return 1
  actual="$("${SUDO[@]}" timeout --kill-after=5s 20s systemctl show -p ControlGroup --value "user-${uid}.slice")" || return 1
  [ "${actual}" = "${parent}" ] || return 1
  manager="$("${SUDO[@]}" timeout --kill-after=5s 20s systemctl show -p ControlGroup --value "user@${uid}.service")" || return 1
  [ "${manager}" = "${parent}/user@${uid}.service" ] || return 1

  for key in MemoryHigh MemoryMax; do
    expected="$(sed -n "s/^${key}=//p" <<<"${limits}")"
    case "${key}" in MemoryHigh) line=memory.high ;; MemoryMax) line=memory.max ;; esac
    actual="$(cat "${cg}/${line}")" || return 1
    [[ "${actual}" =~ ^[0-9]+$ ]] && [ "${actual}" -gt 0 ] && [ "${actual}" -le "${expected}" ] || return 1
  done
  read -r quota period extra <"${cg}/cpu.max" || return 1
  [[ "${quota}" =~ ^[0-9]+$ && "${period}" =~ ^[0-9]+$ ]] || return 1
  [ -z "${extra}" ] && [ "${quota}" -gt 0 ] && [ "${period}" -gt 0 ] || return 1
  expected="$(sed -n 's/^CPUQuota=\([0-9]*\)%$/\1/p' <<<"${limits}")"
  [ "$((quota * 100))" -le "$((expected * period))" ]
}

# Verify both daemon and scope parent after starting/recreating. The daemon's
# children (containerd/shims) inherit its cgroup; systemd-created payload scopes
# live in the same slice. Even an explicit container --cgroup-parent can only
# select another descendant of this user's manager, still under the box cap.
docker_cgroup_info() { # UID
  BOX_COMMAND_TIMEOUT=25 run_as_box timeout --kill-after=5s 15s docker \
    --host="unix:///run/user/$1/docker.sock" info --format '{{.CgroupDriver}} {{.CgroupVersion}}'
}

verify_docker_cgroup() {
  local uid manager slice daemon info
  uid="$(box_uid)" || return 1
  manager="/user.slice/user-${uid}.slice/user@${uid}.service"
  slice="$(sysu show -p ControlGroup --value ficus-docker.slice)" || return 1
  [ "${slice}" = "${manager}/ficus.slice/ficus-docker.slice" ] || return 1
  daemon="$(sysu show -p ControlGroup --value docker.service)" || return 1
  [ "${daemon}" = "${slice}/docker.service" ] || return 1
  if ! info="$(docker_cgroup_info "${uid}")" && ! info="$(undisturbed docker docker_cgroup_info "${uid}")"; then
    echo "box-provision.sh: box ${UNIX_USER}: docker.service did not answer 'docker info'" >&2
    return 1
  fi
  [ "${info}" = 'systemd 2' ]
}

# The daemon is launched by systemd, NOT by run_as_box: the user manager may
# carry stale caller paths (observed XDG_RUNTIME_DIR=/run/user/<other-uid>).
# Pin that second environment boundary too, without changing the manager or
# another service. Explicit paths do not rely on inherited XDG specifiers.
render_docker_override() {
  local launcher="$1" home="$2" uid="$3"
  printf '%s\n' \
    '[Service]' \
    'ExecStart=' \
    "ExecStart=${launcher} --exec-opt native.cgroupdriver=systemd --cgroup-parent=ficus-docker.slice" \
    'Slice=ficus-docker.slice' \
    'Delegate=yes' \
    'UnsetEnvironment=DOCKER_CONTEXT DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH' \
    "Environment=HOME=${home}" \
    "Environment=XDG_RUNTIME_DIR=/run/user/${uid}" \
    "Environment=XDG_CONFIG_HOME=${home}/.config" \
    "Environment=XDG_DATA_HOME=${home}/.local/share" \
    "Environment=XDG_CACHE_HOME=${home}/.cache" \
    "Environment=DOCKER_CONFIG=${home}/.docker" \
    "Environment=DOCKER_HOST=unix:///run/user/${uid}/docker.sock" \
    "Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus" \
    "ExecStartPre=-/bin/bash ${FICUS_ROOT}/bin/box-provision.sh --unix-user ${UNIX_USER} --recover-docker-state"
}

# --- Rootless Docker recovery after an abrupt kill ----------------------------
#
# systemd-oomd watches ficus-docker.slice and SIGKILLs the cgroup below it that
# reclaims the most. When that is docker.service (rootlesskit, dockerd,
# containerd and every shim), the container payloads live on in their own
# docker-<id>.scope siblings: orphans no daemon manages, cut off from the
# network that died with rootlesskit. systemd restarts the service into a NEW
# rootlesskit user namespace. Its containerd cleans up the dead shims by
# running `runc delete --force`, which cannot signal an orphan running as a
# non-root container user: that process belongs to the OLD namespace, and the
# new one holds no capability over it. runc then keeps the container's state
# under the exec root, and every later start of that container fails with
# "container with given ID already exists" (2026-11-30: after systemd-oomd
# killed a squad's Docker service, two of its three compose containers failed
# this way). Root-running containers recover, because the box UID still
# matches; a private rootless daemon reproduces both outcomes.
#
# This runs as docker.service's ExecStartPre, as the box user, BEFORE the new
# daemon exists. The user manager's own namespace owns every rootless
# namespace, so the box user can stop what the new daemon cannot. For each runc
# state dir it finds, it stops the container's init only when that exact
# process (PID and start time from state.json) is still alive in the
# container's own docker-<id>.scope: first with the image's stop signal (as
# `docker stop` would), then SIGKILL for the whole scope after a grace period.
# A state dir whose init is gone (or whose state.json cannot be read) while
# processes still remain in that container's own docker-<id>.scope under this
# box's ficus-docker.slice gets the same treatment: the stop signal to each
# process that provably sits in that scope, then the scope's cgroup.kill after
# the grace period. Nothing outside that one scope is ever signalled.
# Then it deletes the state dirs whose init is gone, but only while that
# container's scope provably has no processes left: a state.json that cannot be
# read or parsed never frees the ID of a container still running beside its
# volumes, and a scope that cannot be read or does not empty keeps its state
# (logged) for the next start to retry. Docker's own restart
# policies decide what starts again; nothing here starts a container, and
# nothing touches images, volumes, container configs or the data root. It is
# bounded, never fails the unit (ExecStartPre=-), and does nothing while a
# daemon of this box is still running.
DOCKER_RECOVERY_GRACE_SECONDS="${FICUS_DOCKER_RECOVERY_GRACE_SECONDS:-10}"
DOCKER_RECOVERY_KILL_WAIT_SECONDS=5

docker_recovery_log() {
  echo "box-provision.sh: docker recovery: $*" >&2
}

# Prints field 22 of /proc/<pid>/stat (start time in clock ticks) of a live
# process; a zombie (Z) or dead (X) one counts as gone. The command name may
# contain spaces or parentheses, so fields count from the last ')'.
proc_start_time() {
  local stat
  stat="$(cat "${FICUS_HOST_ROOT}/proc/$1/stat" 2>/dev/null)" || return 1
  stat="${stat##*) }"
  # shellcheck disable=SC2086 # word splitting into fields is the point
  set -- ${stat}
  [ "$#" -ge 20 ] || return 1
  case "$1" in Z | X) return 1 ;; esac
  printf '%s' "${20}"
}

# Returns 0 while state.json's init PID is still the process runc started
# (same start time) and prints "<pid> <cgroup>", the cgroup relative to the
# cgroup root. A gone or reused PID, or a missing or unreadable state file,
# returns 1: that container is not running.
docker_container_init() {
  local state="$1" id="$2" pid start actual cgroup
  pid="$(grep -o '"init_process_pid":[0-9]*' "${state}" 2>/dev/null | head -n1 | cut -d: -f2)" || return 1
  start="$(grep -o '"init_process_start":"\{0,1\}[0-9]*' "${state}" 2>/dev/null | head -n1 | cut -d: -f2 | tr -d '"')" || return 1
  [[ "${pid}" =~ ^[0-9]+$ ]] && [ "${pid}" -gt 1 ] && [[ "${start}" =~ ^[0-9]+$ ]] || return 1
  actual="$(proc_start_time "${pid}")" || return 1
  [ "${actual}" = "${start}" ] || return 1
  cgroup="$(sed -n 's/^0:://p' "${FICUS_HOST_ROOT}/proc/${pid}/cgroup" 2>/dev/null)" || cgroup=""
  printf '%s %s' "${pid}" "${cgroup:-unknown}"
}

# True for a container init's cgroup that is that container's own systemd scope:
# the only processes this recovery ever signals.
in_container_scope() { # CGROUP ID
  case "$1" in
    */docker-"$2".scope) return 0 ;;
    *) return 1 ;;
  esac
}

# Returns 0 only when the container's own docker-<id>.scope under this box's
# ficus-docker.slice provably has no processes: its cgroup.procs is readable
# and empty, or the scope is gone while the slice is there (systemd removes a
# scope once it empties). Otherwise prints why and returns 2 when processes
# remain, or 1 when the slice or the scope's process list cannot be read. A
# state dir is only ever removed after this check, so even an unreadable or
# unparsable state.json never frees the ID of a container that still runs
# beside its volumes.
docker_scope_empty() { # ID
  local scope procs
  if [ ! -d "${SLICE_ROOT}" ] || [ -L "${SLICE_ROOT}" ]; then
    printf 'its scope cannot be checked (%s is missing)' "${SLICE_ROOT#"${FICUS_HOST_ROOT}"}"
    return 1
  fi
  scope="${SLICE_ROOT}/docker-$1.scope"
  [ -e "${scope}" ] || [ -L "${scope}" ] || return 0
  if [ -L "${scope}" ] || ! procs="$(cat "${scope}/cgroup.procs" 2>/dev/null)"; then
    printf 'its scope cannot be checked (%s/cgroup.procs is unreadable)' "${scope#"${FICUS_HOST_ROOT}"}"
    return 1
  fi
  [ -n "${procs//[[:space:]]/}" ] || return 0
  printf '%s process(es) remain in its scope' "$(wc -w <<<"${procs}" | tr -d ' ')"
  return 2
}

# True while processes remain in the container's own scope (see
# docker_scope_empty); false when it is empty or cannot be read.
docker_scope_populated() { # ID
  local rc=0
  docker_scope_empty "$1" >/dev/null || rc=$?
  [ "${rc}" = 2 ]
}

# Prints, one per line, the PIDs listed in the container's own scope whose
# /proc/<pid>/cgroup still names that scope (or a cgroup below it): the only
# processes a leftover scope's stop signal goes to. A PID that has exited or
# moved since the list was read is skipped.
docker_scope_members() { # ID
  local scope="${SLICE_ROOT}/docker-$1.scope" rel pid cgroup procs
  rel="${scope#"${FICUS_HOST_ROOT}/sys/fs/cgroup"}"
  [ -d "${scope}" ] && [ ! -L "${scope}" ] || return 0
  procs="$(cat "${scope}/cgroup.procs" 2>/dev/null)" || return 0
  for pid in ${procs}; do
    [[ "${pid}" =~ ^[0-9]+$ ]] && [ "${pid}" -gt 1 ] || continue
    cgroup="$(sed -n 's/^0:://p' "${FICUS_HOST_ROOT}/proc/${pid}/cgroup" 2>/dev/null)" || continue
    case "${cgroup}" in
      "${rel}" | "${rel}"/*) printf '%s\n' "${pid}" ;;
    esac
  done
}

# Ends every process left in the container's own scope (cgroup.kill also
# reaches cgroups below it). Prints why and returns 1 when it cannot.
docker_scope_kill() { # ID
  local scope="${SLICE_ROOT}/docker-$1.scope"
  if [ ! -d "${scope}" ] || [ -L "${scope}" ]; then
    printf '%s is not a cgroup directory' "${scope#"${FICUS_HOST_ROOT}"}"
    return 1
  fi
  if ! { echo 1 >"${scope}/cgroup.kill"; } 2>/dev/null; then
    printf '%s/cgroup.kill cannot be written' "${scope#"${FICUS_HOST_ROOT}"}"
    return 1
  fi
}

# The container's configured stop signal (Dockerfile STOPSIGNAL or --stop-signal),
# SIGTERM when unset or not a plain signal name/number.
docker_container_stop_signal() {
  local config="$1" signal
  signal="$(grep -o '"StopSignal":"[^"]*"' "${config}" 2>/dev/null | head -n1 | cut -d'"' -f4)" || signal=""
  if [[ "${signal}" =~ ^(SIG)?[A-Z0-9+]+$ ]] && kill -l "${signal#SIG}" >/dev/null 2>&1; then
    printf '%s' "${signal#SIG}"
  elif [[ "${signal}" =~ ^[0-9]+$ ]] && kill -l "${signal}" >/dev/null 2>&1; then
    printf '%s' "${signal}"
  else
    printf 'TERM'
  fi
}

# True while the container still runs: its state dir's init is alive, or
# processes remain in its own scope.
docker_container_running() { # ID
  docker_container_init "${STATE_ROOT}/$1/state.json" "$1" >/dev/null || docker_scope_populated "$1"
}

# Waits up to $1 seconds for every listed container to stop running.
docker_recovery_wait() {
  local seconds="$1" deadline id
  shift
  deadline=$((SECONDS + seconds))
  while :; do
    local alive=0
    for id in "$@"; do
      if docker_container_running "${id}"; then
        alive=1
        break
      fi
    done
    [ "${alive}" = 1 ] || return 0
    [ "${SECONDS}" -lt "${deadline}" ] || return 1
    sleep 0.2
  done
}

recover_docker_state() (
  set -uo pipefail
  local uid home run pidfile daemon_pid dir id state config found pid cgroup signal why rc count
  local -a orphans=() ids=()
  # IDs whose leftover scope (no live init) this run tried to stop.
  local strays=' '
  uid="$(box_uid)" || exit 0
  home="$(user_home)"
  run="${FICUS_HOST_ROOT}/run/user/${uid}"
  # Where systemd puts every container scope of this box's daemon (see
  # verify_docker_cgroup).
  SLICE_ROOT="${FICUS_HOST_ROOT}/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/ficus.slice/ficus-docker.slice"
  # Docker's rootless defaults: exec root $XDG_RUNTIME_DIR/docker, whose runc
  # root is runtime-runc/<containerd namespace>; data root ~/.local/share/docker.
  STATE_ROOT="${run}/docker/runtime-runc/moby"
  [ -d "${STATE_ROOT}" ] && [ ! -L "${STATE_ROOT}" ] || exit 0

  # Never touch the state of a daemon that is running: this box's dockerd
  # still owns its pidfile's PID.
  pidfile="${run}/docker.pid"
  daemon_pid="$(cat "${pidfile}" 2>/dev/null)" || daemon_pid=""
  if [[ "${daemon_pid}" =~ ^[0-9]+$ ]] \
    && [ "$(cat "${FICUS_HOST_ROOT}/proc/${daemon_pid}/comm" 2>/dev/null)" = dockerd ] \
    && [ "$(stat -c %u "${FICUS_HOST_ROOT}/proc/${daemon_pid}" 2>/dev/null)" = "${uid}" ]; then
    docker_recovery_log "dockerd ${daemon_pid} is still running; leaving its state alone"
    exit 0
  fi

  for dir in "${STATE_ROOT}"/*; do
    id="$(basename "${dir}")"
    [[ "${id}" =~ ^[0-9a-f]{64}$ ]] && [ -d "${dir}" ] && [ ! -L "${dir}" ] || continue
    ids+=("${id}")
    state="${dir}/state.json"
    config="${home}/.local/share/docker/containers/${id}/config.v2.json"
    signal="$(docker_container_stop_signal "${config}")"
    if ! found="$(docker_container_init "${state}" "${id}")"; then
      # No live init (or no readable state), yet the container's own scope
      # still holds processes: stop that scope, never anything else.
      docker_scope_populated "${id}" || continue
      count=0
      for pid in $(docker_scope_members "${id}"); do
        kill -s "${signal}" "${pid}" 2>/dev/null && count=$((count + 1))
      done
      docker_recovery_log "container ${id:0:12} has no live init in its runtime state, but its scope still has processes; stopping them (SIG${signal#SIG} to ${count})"
      strays+="${id} "
      orphans+=("${id}")
      continue
    fi
    read -r pid cgroup <<<"${found}"
    if ! in_container_scope "${cgroup}" "${id}"; then
      docker_recovery_log "container ${id:0:12} init ${pid} runs outside its scope (${cgroup}); leaving it alone"
      continue
    fi
    docker_recovery_log "stopping orphaned container ${id:0:12} (init ${pid}, SIG${signal#SIG}) left by a killed daemon"
    kill -s "${signal}" "${pid}" 2>/dev/null || true
    orphans+=("${id}")
  done
  [ "${#ids[@]}" -gt 0 ] || exit 0

  if [ "${#orphans[@]}" -gt 0 ] && ! docker_recovery_wait "${DOCKER_RECOVERY_GRACE_SECONDS}" "${orphans[@]}"; then
    for id in "${orphans[@]}"; do
      if ! found="$(docker_container_init "${STATE_ROOT}/${id}/state.json" "${id}")"; then
        docker_scope_populated "${id}" || continue
        docker_recovery_log "the scope of container ${id:0:12} did not empty within ${DOCKER_RECOVERY_GRACE_SECONDS}s; killing it"
        why="$(docker_scope_kill "${id}")" \
          || docker_recovery_log "cannot kill the scope of container ${id:0:12}: ${why}"
        continue
      fi
      read -r pid cgroup <<<"${found}"
      in_container_scope "${cgroup}" "${id}" || continue
      docker_recovery_log "container ${id:0:12} did not stop within ${DOCKER_RECOVERY_GRACE_SECONDS}s; killing it"
      # cgroup.kill ends every process in the scope, not only the init.
      echo 1 >"${FICUS_HOST_ROOT}/sys/fs/cgroup${cgroup}/cgroup.kill" 2>/dev/null || true
      kill -s KILL "${pid}" 2>/dev/null || true
    done
    docker_recovery_wait "${DOCKER_RECOVERY_KILL_WAIT_SECONDS}" "${orphans[@]}" || true
  fi

  # Only runc's runtime record goes; containerd and dockerd rebuild theirs.
  for id in "${ids[@]}"; do
    if docker_container_init "${STATE_ROOT}/${id}/state.json" "${id}" >/dev/null; then
      docker_recovery_log "container ${id:0:12} is still running; keeping its runtime state"
      continue
    fi
    rc=0
    why="$(docker_scope_empty "${id}")" || rc=$?
    if [ "${rc}" != 0 ]; then
      case "${strays}" in
        *" ${id} "*) why="${why} after it was stopped" ;;
      esac
      docker_recovery_log "container ${id:0:12} has no live init in its runtime state, but ${why}; keeping its runtime state"
      continue
    fi
    if rm -rf -- "${STATE_ROOT:?}/${id}"; then
      docker_recovery_log "removed stale runtime state of container ${id:0:12}"
    fi
  done
  exit 0
)

install_docker_unit() {
  BOX_COMMAND_TIMEOUT=75 run_as_box timeout --kill-after=5s 60s dockerd-rootless-setuptool.sh install --skip-iptables
}

docker_unit_exec() {
  box_home read .config/systemd/user/docker.service 2>/dev/null | sed -n 's/^ExecStart=//p' | head -n1 || true
}

# Provision the box user's OWN rootless dockerd (a systemd --user service). NEVER
# starts a shared rootful daemon (bootstrap.sh masks the system one) — closing
# the multi-box root hole (spec §5). Idempotent: setuptool tolerates an existing
# install; failed containment or startup is fatal. A re-provision with unchanged
# config leaves a running daemon (and its containers) alone.
provision_docker() {
  if ! verify_box_cgroup; then
    docker_containment_failure 'owning user slice/controller limits or user-manager ancestry could not be verified'
    return 1
  fi
  ensure_subid_range

  # The setuptool writes through whatever has these names.
  if ! box_home plain .config/systemd/user/docker.service; then
    docker_containment_failure 'the rootless Docker unit path could not be cleared'
    return 1
  fi

  local config_before
  config_before="$(docker_unit_fingerprint)"

  # dockerd-rootless-setuptool.sh sets up the box user's ~/.config/systemd/user
  # docker.service. It is idempotent (tolerates "already installed"); its stdout
  # is routed to stderr so it never pollutes the FICUS_BOX_UID marker line.
  #
  # `--skip-iptables` makes the setuptool's iptables pre-flight check pass on
  # kernels where the nf_tables backend is BUILT INTO the kernel but listed in
  # neither /proc/modules nor modules.builtin — e.g. exe.dev's custom kernel,
  # where `iptables` works fine via the nft backend yet `modprobe nf_tables`
  # FATALs ("Module nf_tables not found"). Without the flag that false-negative
  # check aborts install ("Missing system requirements"), no unit is written,
  # and the box's docker.service never exists (observed live on exe 2026-07-14).
  #
  # Repeated with the box paused when it failed and left no unit to work with.
  local installed=0
  if [ -e "$(box_pause_file disturbed)" ]; then
    undisturbed docker install_docker_unit >&2 || installed=$?
  else
    install_docker_unit >&2 || installed=$?
    if [ "${installed}" != 0 ] && [ -z "$(docker_unit_exec)" ]; then
      installed=0
      undisturbed docker install_docker_unit >&2 || installed=$?
    fi
  fi
  [ "${installed}" = 0 ] ||
    echo "box-provision.sh: dockerd-rootless-setuptool.sh returned ${installed} for ${UNIX_USER} (may already be installed)" >&2

  # The flag's catch: when (and only when) that pre-flight check tripped, the
  # setuptool bakes `--iptables=false` into the unit's ExecStart — which disables
  # the container bridge's MASQUERADE, so containers get a default route but NO
  # egress (verified live on exe: TCP to any off-box address fails). iptables
  # itself works on such kernels (nft backend), so strip the flag back out with a
  # systemd drop-in that reproduces the setuptool's own launch line minus
  # `--iptables=false`. A drop-in (not an in-place unit edit) survives the
  # setuptool REWRITING docker.service on every re-provision. On a host whose
  # kernel lists the module normally the check passes, no flag is baked, and the
  # drop-in reproduces the stock ExecStart verbatim — a harmless no-op.
  local home exec_line launcher_cmd override_dir
  home="$(user_home)"
  exec_line="$(docker_unit_exec)"
  launcher_cmd="${exec_line// --iptables=false/}"
  if [ -z "${launcher_cmd}" ]; then
    docker_containment_failure 'rootless Docker unit has no ExecStart'
    return 1
  fi
  override_dir=.config/systemd/user/docker.service.d
  # Pin both daemon and systemd payload scopes below the owning user manager.
  # Flags intentionally fail startup on conflicting daemon.json settings rather
  # than silently accepting an unverified cgroup driver or parent.
  if ! box_home dirs "${override_dir}" 0700 \
    || ! render_docker_override "${launcher_cmd}" "${home}" "$(box_uid)" \
      | box_home write "${override_dir}/override.conf" 0600 \
    || ! reload_docker_dropin; then
    docker_containment_failure 'could not install/reload Docker containment drop-in'
    return 1
  fi

  # Enable the user docker daemon and make sure unix:///run/user/<uid>/docker.sock
  # exists with the corrected flags. RESTART only when the running daemon may be
  # on an old config: the unit or drop-in changed in this run (first create — the
  # setuptool auto-STARTS docker.service during install with `--iptables=false`
  # still baked in, so a plain `start` would no-op against it), or a dockerd still
  # carries `--iptables=false`. Otherwise just `start` (a no-op when running):
  # re-provisions also happen on healthy boxes (spec/env drift), and a bounce
  # there would kill every running container, test databases included. Either
  # verb starts a stopped daemon, so this never leaves docker down.
  local verb=start
  if [ "$(docker_unit_fingerprint)" != "${config_before}" ] || docker_running_with_stale_flags; then
    verb=restart
  fi
  if ! sysu enable docker.service || ! sysu "${verb}" docker.service || ! verify_docker_cgroup; then
    docker_containment_failure 'rootless Docker startup/driver/scope ancestry could not be verified'
    return 1
  fi
}

# Pure guard, also checked before lock acquisition/privilege elevation. Each
# destructive helper reasserts it independently of its dispatch caller.
validate_box_target() {
  local action="$1"
  if [[ ! "${UNIX_USER}" =~ ^box_[0-9a-f]{12}$ ]]; then
    echo "box-provision.sh: refusing to ${action} non-box user '${UNIX_USER}' (must match box_<12hex>)" >&2
    return 2
  fi
}

remove_box() {
  # SAFETY: removal ARCHIVES the home and `userdel -r`s the account — it must
  # ONLY ever touch users this tooling created, which always follow the
  # `box_<12 hex>` convention. Refuse anything else outright (this catches
  # `root`, `ubuntu`, and any other host account that passes the general
  # provisioning charset). Checked before existence, before any destructive effect.
  validate_box_target remove || return $?

  if ! id -u "${UNIX_USER}" >/dev/null 2>&1; then
    echo "box-provision.sh: user ${UNIX_USER} does not exist; nothing to remove" >&2
    # A retried or interrupted removal still clears what the box left on the
    # host, with one reload only when there was something to unload.
    local prefix="${SYSTEMD_SYSTEM_DIR}/ficus-box-${UNIX_USER}"
    if [ -e "${prefix}.socket" ] || [ -e "${prefix}.service" ] || [ -e "${prefix}-proxy.service" ] ||
      [ -e "${prefix}.slice.d" ]; then
      "${SUDO[@]}" systemctl stop "$(system_socket_name)" "$(system_proxy_name)" "$(system_unit_name)" >/dev/null 2>&1 || true
      remove_system_unit_files "${UNIX_USER}"
      "${SUDO[@]}" rm -rf "$(system_slice_dropin_dir)"
      reload_system_manager 'removing the units and limits' >/dev/null 2>&1 || true
    fi
    # An earlier removal may have left the slice active (see stop_box_slice);
    # with the account gone, only a slice nothing runs in is stopped.
    if box_slice_empty "${UNIX_USER}"; then
      stop_box_slice "${UNIX_USER}"
    fi
    remove_box_tmp "${UNIX_USER}" || true
    release_box_lock_file
    return 0
  fi

  # Defense-in-depth: never delete a system/service account even if it somehow
  # carried a box_* name — require a real login UID (>= 1000).
  local uid
  uid="$(id -u "${UNIX_USER}")"
  if [ "${uid}" -lt 1000 ]; then
    echo "box-provision.sh: refusing to remove '${UNIX_USER}' with system UID ${uid} (< 1000)" >&2
    exit 2
  fi

  # Best-effort teardown of the running service before the manager goes away.
  # Removal is mode-AGNOSTIC (it may run without a --sandbox-id, and a box may
  # carry the other mode's leftovers): tear down BOTH layouts unconditionally.
  # Socket first: it would otherwise re-activate the proxy (and through it the
  # server) between the stops below.
  #
  # The user-mode units are NOT stopped through sysu here. Removal used to stop
  # them with `systemctl --machine=<user>@.host --user`, which opens a logind
  # session for the box user; those sessions were still closing when userdel
  # ran on 2026-12-15, and logind wedged. sysu no longer opens sessions, but it
  # would start the manager only to stop it again: stopping user@<uid>.service
  # below stops every unit of that manager, and their unit files go with the
  # home, so removal never calls into the user manager at all.
  #
  # No implicit reload anywhere: the deletions below reach PID1 with ONE reload
  # at the end of the removal (see reload_system_manager).
  "${SUDO[@]}" systemctl stop "$(system_socket_name)" "$(system_proxy_name)" "$(system_unit_name)" >/dev/null 2>&1 || true
  system_links disable "$(system_socket_name)" "$(system_unit_name)" >/dev/null 2>&1 || true
  remove_system_unit_files "${UNIX_USER}"
  "${SUDO[@]}" loginctl disable-linger "${UNIX_USER}" >/dev/null 2>&1 || true
  remove_slice_limits
  # Stop the manager through systemd BEFORE the pkill below. A manager that is
  # SIGKILLed instead leaves user@<uid>.service failed, and failed units stay
  # loaded until reset: they piled up to 1,107 on one host and slowed every
  # daemon-reload (2026-11-16).
  "${SUDO[@]}" timeout --kill-after=5s 20s systemctl stop "user@${uid}.service" >/dev/null 2>&1 || true

  # Nothing of the user may remain before its home is archived and the account
  # deleted: no logind session (not even one still closing) and no process.
  # Fails, before any archive or userdel, when that cannot be confirmed.
  end_box_sessions "${uid}" || return $?

  # A mount the box left in its home would fail the archive and keep the home
  # from being deleted. Nothing of the box uses it any more.
  detach_box_mounts all || return 1

  local home
  home="$(user_home)"
  if [ -n "${home}" ] && [ -d "${home}" ]; then
    "${SUDO[@]}" mkdir -p "${FICUS_ARCHIVE_DIR}"
    prune_box_archives
    local epoch archive parent base
    epoch="$(date -u +%s)"
    archive="${FICUS_ARCHIVE_DIR}/${UNIX_USER}-${epoch}.tar.gz"
    parent="$(dirname "${home}")"
    base="$(basename "${home}")"
    # Archive the WHOLE home (workspace included) before deletion.
    #
    # A FAILED tar leaves a partial (often zero-byte) file behind, and removal
    # is retried — so without cleaning it up, every retry of a box that cannot
    # be removed adds another full-size tarball. See prune_box_archives.
    if ! "${SUDO[@]}" tar czf "${archive}" -C "${parent}" "${base}"; then
      "${SUDO[@]}" rm -f "${archive}"
      echo "box-provision.sh: archive of ${home} FAILED; removed partial ${archive}" >&2
      return 1
    fi
    echo "box-provision.sh: archived ${home} -> ${archive}" >&2
  fi

  # The archive can take a while: confirm again, right before the account goes.
  end_box_sessions "${uid}" || return $?
  detach_box_mounts all || return 1
  # Nothing of the box runs any more, so its slice can go: stopped, it is
  # unloaded once nothing references it (see stop_box_slice).
  stop_box_slice "${UNIX_USER}"
  "${SUDO[@]}" userdel -r "${UNIX_USER}" >/dev/null 2>&1 ||
    "${SUDO[@]}" userdel -rf "${UNIX_USER}" >/dev/null 2>&1 ||
    "${SUDO[@]}" userdel "${UNIX_USER}"
  # Not archived, like the shared /tmp before it. Never fatal: a later
  # provision's leftover cleanup retries it.
  remove_box_tmp "${UNIX_USER}" || true
  # The one PID1 reload of this removal: it forgets the deleted units, links
  # and drop-ins. Never fatal: the account is already gone, and the next
  # provision's reload on this host applies the same deletions.
  reload_system_manager 'removing the units and limits' >/dev/null 2>&1 || true
  # Whatever state the managers and units ended in, nothing of this account
  # remains to run: drop them from systemd's table. A failed unit otherwise
  # stays loaded, as not-found, until the host reboots.
  "${SUDO[@]}" timeout --kill-after=2s 10s systemctl reset-failed \
    "user@${uid}.service" "user-runtime-dir@${uid}.service" >/dev/null 2>&1 || true
  "${SUDO[@]}" timeout --kill-after=2s 10s systemctl reset-failed \
    "$(system_socket_name)" "$(system_proxy_name)" "$(system_unit_name)" "$(system_slice_name)" >/dev/null 2>&1 || true
  # Last: the box's own lock file (this run still holds it; see acquire_box_lock).
  release_box_lock_file
  echo "box-provision.sh: removed box user ${UNIX_USER}" >&2
}

# Exit status for "the box user still has logind sessions or processes, so it
# was not deleted". The account and home are untouched (only the check after the
# archive can leave a tarball behind, bounded by prune_box_archives), so removal
# can simply be run again; Core names it (BOX_SESSIONS_REMAIN_EXIT_CODE in
# apps/core/src/services/machines/box-sessions-remain.ts).
BOX_SESSIONS_REMAIN_EXIT=76
# How long removal waits for the box user's sessions and processes to go.
BOX_SESSION_WAIT_SECONDS="${FICUS_BOX_SESSION_WAIT_SECONDS:-10}"
[[ ${BOX_SESSION_WAIT_SECONDS} =~ ^[0-9]{1,3}$ ]] || BOX_SESSION_WAIT_SECONDS=10

# The logind session ids of uid $1, one per line. Fails when logind does not
# answer in time, so an unanswered query never reads as "no sessions".
box_session_ids() {
  local out
  out="$("${SUDO[@]}" timeout --kill-after=2s 5s loginctl list-sessions --no-legend --no-pager 2>/dev/null)" || return 1
  awk -v uid="$1" '$2 == uid { print $1 }' <<<"${out}"
}

# End every logind session and process of the box user (uid $1) and wait,
# bounded, until logind lists no session of that uid and no process of it is
# left. Deleting the account under a session that is still closing makes logind
# reject its ReleaseSession and spin, which hangs every new SSH login on the
# host until logind is restarted (2026-12-15). So when anything is still there
# at the bound, fail with BOX_SESSIONS_REMAIN_EXIT and leave the account alone.
#
# loginctl terminate-user is asynchronous and does not reliably reap a rootless
# dockerd (or other detached processes) that is not tracked in a session, so
# keep force-killing what the user owns while waiting.
#
# A host not booted with systemd has no logind and so no sessions: only
# processes are checked there.
end_box_sessions() {
  local uid="$1" deadline ids sessions="" procs="" logind=1
  if ! command -v loginctl >/dev/null 2>&1 || [ ! -d "${FICUS_HOST_ROOT}/run/systemd/system" ]; then
    logind=0
  fi
  if [ "${logind}" = 1 ]; then
    "${SUDO[@]}" timeout --kill-after=2s 5s loginctl terminate-user "${uid}" >/dev/null 2>&1 || true
  fi
  deadline=$((SECONDS + BOX_SESSION_WAIT_SECONDS))
  while :; do
    "${SUDO[@]}" pkill -KILL -u "${uid}" >/dev/null 2>&1 || true
    procs="$("${SUDO[@]}" pgrep -u "${uid}" 2>/dev/null | paste -sd, -)" || true
    if [ "${logind}" = 1 ]; then
      if ids="$(box_session_ids "${uid}")"; then
        sessions="$(printf '%s' "${ids}" | paste -sd, -)"
      else
        sessions='unknown(loginctl-did-not-answer)'
      fi
    fi
    [ -z "${sessions}" ] && [ -z "${procs}" ] && return 0
    [ "${SECONDS}" -lt "${deadline}" ] || break
    sleep 0.5
  done
  echo "box-provision.sh: FICUS_BOX_SESSIONS_REMAIN box=${UNIX_USER} uid=${uid} sessions=${sessions:-none} processes=${procs:-none} wait_seconds=${BOX_SESSION_WAIT_SECONDS}" >&2
  echo "box-provision.sh: ${UNIX_USER} still has logind sessions or processes after ${BOX_SESSION_WAIT_SECONDS}s; not deleting the account (run --remove again)" >&2
  return "${BOX_SESSIONS_REMAIN_EXIT}"
}

# A system-mode box's units run in ficus-box-<user>.slice, which systemd
# creates implicitly from their Slice= and keeps ACTIVE after the last of them
# stops: an active unit is never garbage-collected, and reset-failed does not
# touch it. Removal used to stop only the units, so every removed system-mode
# box left its slice loaded and active, with no unit file, no drop-in and an
# empty cgroup, until the host rebooted: 2,201 of them on one host, all
# slowing every PID1 reload (2026-12-16). Stopping a slice needs no reload;
# the stopped slice is unloaded once no loaded unit names it, which the
# removal's reload (or reset-failed of its not-found units) takes care of.
# $1 = box user. Never fatal.
stop_box_slice() {
  "${SUDO[@]}" timeout --kill-after=2s 10s systemctl stop "ficus-box-$1.slice" >/dev/null 2>&1 || true
}

# Whether box $1's slice provably runs nothing: its cgroup exists and the
# kernel reports it unpopulated (cgroup.events covers every cgroup below it
# too). A cgroup that cannot be read counts as NOT empty.
box_slice_empty() {
  local events="${FICUS_HOST_ROOT}/sys/fs/cgroup/ficus.slice/ficus-box.slice/ficus-box-$1.slice/cgroup.events" key value
  [ -r "${events}" ] || return 1
  while read -r key value; do
    [ "${key}" = populated ] && { [ "${value}" = 0 ]; return; }
  done <"${events}"
  return 1
}

# A system-mode box's unit files and every enablement link to them, including
# links a failed `systemctl disable` left behind. $1 = box user.
remove_system_unit_files() {
  local prefix="${SYSTEMD_SYSTEM_DIR}/ficus-box-$1"
  "${SUDO[@]}" rm -f "${prefix}.service" "${prefix}.socket" "${prefix}-proxy.service"
  local link
  for link in "${SYSTEMD_SYSTEM_DIR}"/*.wants/"ficus-box-$1".service \
    "${SYSTEMD_SYSTEM_DIR}"/*.wants/"ficus-box-$1".socket; do
    [ -L "${link}" ] && "${SUDO[@]}" rm -f "${link}"
  done
  return 0
}

# --- Leftovers of removed boxes ------------------------------------------------
#
# What a box leaves on the host outside its home: its lock file under
# /run/ficus-box-locks, its system units, their enablement links and its slice
# drop-ins (/etc/systemd/system), and failed units PID1 keeps loaded as
# not-found. Removal deletes its own; older removals did not delete the lock
# file or reset the box's failed units, and a box user deleted any other way
# leaves everything. One host carried 1,746 lock files for 93 box users
# (2026-12-15). Every provision clears up to BOX_LEFTOVER_CLEANUP_LIMIT removed
# boxes, under each one's own lock taken without waiting, before its single
# reload, so the deletions cost no reload of their own. A box counts as removed
# only while its account is absent from the passwd file; a box being created
# holds its lock, and its account is re-read after the lock is taken.
# Never fatal, and never reads a box home.
BOX_LEFTOVER_CLEANUP_LIMIT="${FICUS_BOX_LEFTOVER_CLEANUP_LIMIT:-200}"
# And at most this long per provision (it holds the box lock meanwhile); the
# next provisions continue where this one stopped.
BOX_LEFTOVER_CLEANUP_SECONDS=15
# A uid-keyed user-mode drop-in is only stale when nobody has rewritten it in
# this long: a new box with that uid rewrites it on every provision.
BOX_LEFTOVER_MIN_AGE_MINUTES=10

box_account_exists() {
  awk -F: -v u="$1" '$1 == u { found = 1 } END { exit !found }' "${PASSWD_FILE}" 2>/dev/null
}

box_uid_exists() {
  awk -F: -v u="$1" '$3 == u { found = 1 } END { exit !found }' "${PASSWD_FILE}" 2>/dev/null
}

cleanup_removed_box_leftovers() {
  # Without a readable account list every box would look removed.
  box_account_exists "${UNIX_USER}" || return 0
  local -A live=() seen=()
  local name
  while IFS=: read -r name _; do
    live["${name}"]=1
  done <"${PASSWD_FILE}"

  local lock_dir="${FICUS_HOST_ROOT}/run/ficus-box-locks" path box
  local -a candidates=()
  for path in "${lock_dir}"/ficus-box-box_*.lock "${SYSTEMD_SYSTEM_DIR}"/ficus-box-box_*.socket \
    "${SYSTEMD_SYSTEM_DIR}"/ficus-box-box_*.service "${SYSTEMD_SYSTEM_DIR}"/ficus-box-box_*.slice.d \
    "${SYSTEMD_SYSTEM_DIR}"/*.wants/ficus-box-box_* "${FICUS_HOST_ROOT}${BOX_TMP_ROOT}"/box_* \
    "${FICUS_HOST_ROOT}"/etc/tmpfiles.d/ficus-box-box_*.conf; do
    [[ "${path##*/}" =~ ^(ficus-box-)?(box_[0-9a-f]{12})(\.lock|\.socket|\.service|-proxy\.service|\.slice\.d|\.conf)?$ ]] || continue
    box="${BASH_REMATCH[2]}"
    [ -n "${live[${box}]:-}" ] || [ -n "${seen[${box}]:-}" ] && continue
    seen["${box}"]=1
    candidates+=("${box}")
    [ "${#candidates[@]}" -ge "${BOX_LEFTOVER_CLEANUP_LIMIT}" ] && break
  done

  local started="${SECONDS}" out units dropins locks
  for box in "${candidates[@]}"; do
    [ $((SECONDS - started)) -lt "${BOX_LEFTOVER_CLEANUP_SECONDS}" ] || break
    out="$(cleanup_removed_box "${box}")" || continue
    read -r units dropins locks <<<"${out}"
    LEFTOVER_BOXES=$((LEFTOVER_BOXES + 1))
    LEFTOVER_UNIT_FILES=$((LEFTOVER_UNIT_FILES + units))
    LEFTOVER_DROPINS=$((LEFTOVER_DROPINS + dropins))
    LEFTOVER_LOCKS=$((LEFTOVER_LOCKS + locks))
  done

  # user-<uid>.slice.d drop-ins of user-mode boxes whose uid no longer exists.
  local dir uid user_dropins=0
  for dir in "${SYSTEMD_SYSTEM_DIR}"/user-*.slice.d; do
    [[ "${dir##*/}" =~ ^user-([0-9]+)\.slice\.d$ ]] || continue
    uid="${BASH_REMATCH[1]}"
    [ "${uid}" -ge 1000 ] || continue
    [ -f "${dir}/50-ficus-box.conf" ] || [ -f "${dir}/60-ficus-box-ports.conf" ] || continue
    box_uid_exists "${uid}" && continue
    [ -z "$(find "${dir}" -maxdepth 1 -name '*-ficus-box*.conf' -mmin "-${BOX_LEFTOVER_MIN_AGE_MINUTES}" 2>/dev/null)" ] || continue
    "${SUDO[@]}" rm -f "${dir}/50-ficus-box.conf" "${dir}/60-ficus-box-ports.conf"
    "${SUDO[@]}" rmdir "${dir}" 2>/dev/null || true
    user_dropins=$((user_dropins + 1))
    LEFTOVER_DROPINS=$((LEFTOVER_DROPINS + 1))
    [ "${user_dropins}" -ge "${BOX_LEFTOVER_CLEANUP_LIMIT}" ] && break
  done
  # And their user@<uid>.service.d drop-ins, under the same age rule.
  for dir in "${SYSTEMD_SYSTEM_DIR}"/user@*.service.d; do
    [[ "${dir##*/}" =~ ^user@([0-9]+)\.service\.d$ ]] || continue
    uid="${BASH_REMATCH[1]}"
    [ "${uid}" -ge 1000 ] && [ -f "${dir}/${BOX_TMP_DROPIN}" ] || continue
    box_uid_exists "${uid}" && continue
    [ -z "$(find "${dir}/${BOX_TMP_DROPIN}" -mmin "-${BOX_LEFTOVER_MIN_AGE_MINUTES}" 2>/dev/null)" ] || continue
    remove_user_manager_dropin "${dir}"
    user_dropins=$((user_dropins + 1))
    LEFTOVER_DROPINS=$((LEFTOVER_DROPINS + 1))
    [ "${user_dropins}" -ge "${BOX_LEFTOVER_CLEANUP_LIMIT}" ] && break
  done
  return 0
}

# Units PID1 still has loaded for removed boxes, as not-found (failed, or
# referenced by a link the reload dropped): reset them so they are unloaded.
# Asks PID1, so it runs after the provision's reload (see provision_box).
reset_removed_box_units() {
  box_account_exists "${UNIX_USER}" || return 0
  local -A live=()
  local name
  while IFS=: read -r name _; do
    live["${name}"]=1
  done <"${PASSWD_FILE}"
  local -a stale=()
  local unit
  while read -r unit _; do
    [[ "${unit}" =~ ^ficus-box-(box_[0-9a-f]{12})(\.socket|\.service|-proxy\.service|\.slice)$ ]] || continue
    [ -n "${live[${BASH_REMATCH[1]}]:-}" ] && continue
    stale+=("${unit}")
    [ "${#stale[@]}" -ge "${BOX_LEFTOVER_CLEANUP_LIMIT}" ] && break
  done < <("${SUDO[@]}" timeout --kill-after=2s 10s systemctl list-units --all --plain --no-legend \
    --state=not-found 'ficus-box-box_*' 2>/dev/null || true)
  if [ "${#stale[@]}" -gt 0 ]; then
    "${SUDO[@]}" timeout --kill-after=2s 10s systemctl reset-failed "${stale[@]}" >/dev/null 2>&1 || true
    LEFTOVER_UNITS_RESET=$((LEFTOVER_UNITS_RESET + ${#stale[@]}))
  fi
  return 0
}

# Active ficus-box-box_<id>.slice units of removed boxes (see stop_box_slice
# for how removals left them behind). Each is stopped only while its box's
# lock is held without waiting, its account is absent from the passwd file
# and the kernel reports its cgroup unpopulated, so a slice with a live
# account or any process in it is never touched. At most
# BOX_LEFTOVER_SLICE_LIMIT per provision, in ONE systemctl stop: stopping an
# empty slice is a no-op job, so the call costs about one PID1 round trip,
# and it needs no reload. The next provisions continue with the rest. Asks
# PID1, so it runs after the provision's reload (see provision_box), and
# before reset_removed_box_units, whose resets then let PID1 unload the
# stopped slices.
BOX_LEFTOVER_SLICE_LIMIT="${FICUS_BOX_LEFTOVER_SLICE_LIMIT:-100}"
[[ ${BOX_LEFTOVER_SLICE_LIMIT} =~ ^[0-9]{1,4}$ ]] || BOX_LEFTOVER_SLICE_LIMIT=100

stop_removed_box_slices() {
  box_account_exists "${UNIX_USER}" || return 0
  [ "${BOX_LEFTOVER_SLICE_LIMIT}" -gt 0 ] || return 0
  local -A live=()
  local name
  while IFS=: read -r name _; do
    live["${name}"]=1
  done <"${PASSWD_FILE}"
  local unit box lock_dir="${FICUS_HOST_ROOT}/run/ficus-box-locks" path fd
  local -a slices=() paths=() fds=()
  while read -r unit _; do
    [[ "${unit}" =~ ^ficus-box-(box_[0-9a-f]{12})\.slice$ ]] || continue
    box="${BASH_REMATCH[1]}"
    [ -n "${live[${box}]:-}" ] && continue
    box_slice_empty "${box}" || continue
    path="${lock_dir}/ficus-box-${box}.lock"
    [ ! -L "${lock_dir}" ] && [ ! -L "${path}" ] || continue
    (umask 022; : >>"${path}") 2>/dev/null || continue
    exec {fd}<>"${path}" || continue
    if flock -x -n "${fd}" && same_lock_inode "${path}" "${fd}" &&
      ! box_account_exists "${box}" && box_slice_empty "${box}"; then
      slices+=("${unit}")
      paths+=("${path}")
      fds+=("${fd}")
    else
      exec {fd}>&-
    fi
    [ "${#slices[@]}" -ge "${BOX_LEFTOVER_SLICE_LIMIT}" ] && break
  done < <("${SUDO[@]}" timeout --kill-after=2s 10s systemctl list-units --all --plain --no-legend \
    --type=slice --state=active 'ficus-box-box_*' 2>/dev/null || true)
  [ "${#slices[@]}" -gt 0 ] || return 0
  if "${SUDO[@]}" timeout --kill-after=2s 15s systemctl stop "${slices[@]}" >/dev/null 2>&1; then
    LEFTOVER_SLICES=$((LEFTOVER_SLICES + ${#slices[@]}))
  fi
  # The lock files were only taken for this: a removed box keeps none.
  local i
  for i in "${!slices[@]}"; do
    rm -f "${paths[i]}"
    fd="${fds[i]}"
    exec {fd}>&-
  done
  return 0
}

# What this run cleared of removed boxes, as ONE line where an operator looks:
# on stderr, which Core's worker logs for every provision that reports it
# (box-manager.ts), and in the host journal under the ficus-box-provision tag.
# Printed on exit, so a provision that fails after cleaning still reports.
LEFTOVER_BOXES=0 LEFTOVER_SLICES=0 LEFTOVER_UNITS_RESET=0 LEFTOVER_UNIT_FILES=0 LEFTOVER_DROPINS=0 LEFTOVER_LOCKS=0
report_leftover_cleanup() {
  [ $((LEFTOVER_BOXES + LEFTOVER_SLICES + LEFTOVER_UNITS_RESET + LEFTOVER_DROPINS + LEFTOVER_LOCKS)) -gt 0 ] || return 0
  local line="FICUS_BOX_LEFTOVER_CLEANUP box=${UNIX_USER} removed_boxes=${LEFTOVER_BOXES} slices_stopped=${LEFTOVER_SLICES} units_reset=${LEFTOVER_UNITS_RESET} unit_files_removed=${LEFTOVER_UNIT_FILES} dropins_removed=${LEFTOVER_DROPINS} locks_removed=${LEFTOVER_LOCKS}"
  echo "box-provision.sh: ${line}" >&2
  if command -v logger >/dev/null 2>&1; then
    logger -t ficus-box-provision -- "${line}" >/dev/null 2>&1 || true
  fi
  return 0
}

# One removed box's leftovers, under its own lock taken without waiting: a
# provision or removal of that box that is running now keeps everything.
# Prints what it removed: "<unit files> <slice drop-ins> <lock files>".
cleanup_removed_box() (
  local box="$1" lock_dir="${FICUS_HOST_ROOT}/run/ficus-box-locks" path had_lock=0
  path="${lock_dir}/ficus-box-${box}.lock"
  [ ! -L "${lock_dir}" ] && [ ! -L "${path}" ] || exit 1
  install -d -m 0755 "${lock_dir}" || exit 1
  [ -e "${path}" ] && had_lock=1
  (umask 022; touch "${path}") || exit 1
  exec 204<>"${path}"
  flock -x -n 204 || exit 1
  same_lock_inode "${path}" 204 || exit 1
  box_account_exists "${box}" && exit 1
  local prefix="${SYSTEMD_SYSTEM_DIR}/ficus-box-${box}" units=0 dropins=0 f
  for f in "${prefix}.socket" "${prefix}.service" "${prefix}-proxy.service"; do
    [ -e "${f}" ] && units=$((units + 1))
  done
  if [ "${units}" -gt 0 ]; then
    # A socket left listening would hold a port Core may have given another box.
    "${SUDO[@]}" timeout --kill-after=2s 10s systemctl stop "ficus-box-${box}.socket" \
      "ficus-box-${box}-proxy.service" "ficus-box-${box}.service" >/dev/null 2>&1 || true
  fi
  remove_system_unit_files "${box}"
  [ -e "${prefix}.slice.d" ] && dropins=1
  "${SUDO[@]}" rm -rf "${prefix}.slice.d"
  remove_box_tmp "${box}"
  rm -f "${path}"
  printf '%s %s %s\n' "${units}" "${dropins}" "${had_lock}"
)

# Bound /opt/ficus/archive before writing another tarball into it.
#
# Removal archives a box's whole home to <user>-<epoch>.tar.gz, "timestamped,
# never overwriting" — and until now NOTHING ever deleted them. On a host with
# ordinary churn that is a slow leak; on a host where removal keeps failing it
# is not slow at all.
#
# What happened: a box's removal started failing, the tenant retried every 60s,
# and each retry re-tarred the same LIVE 549MB home. Three boxes produced 240
# tarballs and 42GB in hours, filled the host to 100%, and then tar itself
# began failing with ENOSPC — which made removal fail, which caused more
# retries. The host could not recover on its own because the thing that needed
# space was the thing consuming it.
#
# Two bounds, both cheap and both applied BEFORE writing:
#   * one tarball per box — older ones are superseded retries or superseded
#     snapshots; the newest is the one worth keeping
#   * an age cap for the rest
#
# Never fatal: this is housekeeping in front of a removal, and a failure to
# prune must not block the removal itself.
prune_box_archives() {
  local keep_days="${FICUS_ARCHIVE_RETENTION_DAYS:-14}"
  [ -d "${FICUS_ARCHIVE_DIR}" ] || return 0

  # Supersede: keep only the newest tarball per box.
  local b stamps n
  for b in $("${SUDO[@]}" ls -1 "${FICUS_ARCHIVE_DIR}" 2>/dev/null |
    sed -nE 's/^(box_[0-9a-f]+)-[0-9]+\.tar\.gz$/\1/p' | sort -u); do
    stamps="$("${SUDO[@]}" ls -1 "${FICUS_ARCHIVE_DIR}" 2>/dev/null |
      sed -nE "s/^${b}-([0-9]+)\.tar\.gz\$/\\1/p" | sort -n)"
    n="$(printf '%s\n' "${stamps}" | grep -c . || true)"
    [ "${n}" -le 1 ] && continue
    printf '%s\n' "${stamps}" | head -n "$((n - 1))" | while read -r ts; do
      [ -n "${ts}" ] || continue
      "${SUDO[@]}" rm -f "${FICUS_ARCHIVE_DIR}/${b}-${ts}.tar.gz" || true
    done
  done

  # Age cap for whatever survives the supersede pass.
  "${SUDO[@]}" find "${FICUS_ARCHIVE_DIR}" -maxdepth 1 -name 'box_*.tar.gz' \
    -mtime "+${keep_days}" -delete 2>/dev/null || true
  return 0
}

# tar's flag for the selected --codec. The SAME mapping box-manager uses to
# WRITE on the source, so read and write can never disagree.
tar_codec_flag() {
  if [ "${CODEC}" = "zstd" ]; then
    printf '%s' '--zstd'
  else
    printf '%s' '-z'
  fi
}

# Extraction can take as long as the archive is large; Core's own SSH budget ends
# the transfer long before this does.
BOX_RESTORE_TIMEOUT=21600

# Locks the trees a restore unpacked. The extraction runs as the box user, so
# they already belong to it. Modes mirror ensure_dirs: ~/workspace 0755, every
# private tree 0700. An EMPTY archive carries no member, so ~/.private is
# created: a restore never fails a box that had nothing to restore.
#
# Shared by BOTH restore modes (--restore reads its members from the tar,
# --restore-stream is told them, since a stream can only be read once) so the
# streamed path can never drift from the file path.
#
# $1 = the directory below the home ("" for the home); then the member names.
lock_members() {
  box_home lock "$@"
}

restore_stream() {
  # SAFETY: only ever a box this tooling created — the same guard --restore
  # carries, for the same reason.
  validate_box_target 'restore into' || return $?

  if ! id -u "${UNIX_USER}" >/dev/null 2>&1; then
    echo "box-provision.sh: user ${UNIX_USER} does not exist; cannot restore" >&2
    exit 1
  fi

  local home
  home="$(user_home)"
  if [ -z "${home}" ] || ! claim_box_home "${home}"; then
    echo "box-provision.sh: could not resolve home for ${UNIX_USER}" >&2
    exit 1
  fi

  if [[ ! "${STAGING_ID}" =~ ^[0-9a-f-]{36}$ ]]; then
    echo "box-provision.sh: --restore-stream requires a UUID --staging-id" >&2
    exit 2
  fi
  local staging_name=".ficus-migrate/${STAGING_ID}"
  local staging="${home}/${staging_name}"
  box_home dirs .ficus-migrate 0700
  BOX_COMMAND_TIMEOUT=600 box_home clear "${staging_name}"
  box_home dirs "${staging_name}" 0700

  # The tar arrives on STDIN and extracts into fresh operation staging.
  #
  # Fail-closed: a stream truncated ANYWHERE fails the decompressor, tar exits
  # non-zero, and `set -e` propagates that to the caller (which aborts the
  # migration with the SOURCE box still fully intact). Nothing below this line
  # runs on a failed extraction.
  # migrateBox sanitizes managed plaintext before its immutable source scan.
  # Do not filter here: staged/final manifests must match that source exactly.
  # --same-permissions is root's default only, and this runs as the box user.
  # Paused throughout: a stream cannot be repeated, and no work runs in a box
  # that is still being restored.
  BOX_COMMAND_TIMEOUT="${BOX_RESTORE_TIMEOUT}" undisturbed files run_as_box tar -x "$(tar_codec_flag)" --no-same-owner --same-permissions --no-overwrite-dir -f - -C "${staging}"

  # Unquoted on purpose: STATE_DIRS is a space-separated list, and arg
  # validation has already proved it non-empty and made every entry a plain path
  # segment. Non-emptiness is load-bearing HERE: with an empty list this would
  # lock only `.private` and still exit 0, leaving a streamed ~/workspace with
  # its archived mode on a box that reports success.
  lock_members "${staging_name}" ${STATE_DIRS}
  echo "box-provision.sh: restored streamed archive -> staging (codec ${CODEC}, members ${STATE_DIRS})" >&2
}

restore_box() {
  # SAFETY: restore overwrites files in a user's HOME. Like
  # removal, only ever act on `box_<12 hex>` users this tooling created (this
  # refuses `root`, `ubuntu`, and any other host account that passes the
  # general provisioning charset). Checked before any destructive effect.
  validate_box_target 'restore into' || return $?

  if [ -z "${RESTORE_TAR}" ]; then
    echo "box-provision.sh: --restore requires a tar path" >&2
    exit 2
  fi

  # A missing/empty tar is a successful no-op: the pull side emits an EMPTY
  # archive for a box that never had ~/.private, so there is nothing to restore.
  if [ ! -s "${RESTORE_TAR}" ]; then
    echo "box-provision.sh: restore tar '${RESTORE_TAR}' is absent or empty; nothing to restore" >&2
    return 0
  fi

  if ! id -u "${UNIX_USER}" >/dev/null 2>&1; then
    echo "box-provision.sh: user ${UNIX_USER} does not exist; cannot restore" >&2
    exit 1
  fi

  local home
  home="$(user_home)"
  if [ -z "${home}" ] || ! claim_box_home "${home}"; then
    echo "box-provision.sh: could not resolve home for ${UNIX_USER}" >&2
    exit 1
  fi

  # The tar's top members are the box's state dirs (box-manager's pull creates
  # it via `tar czf - -C <home> <dir>...`): `.private` for agent/system-manager
  # boxes, and `workspace` alongside `.private` for a SQUAD box (its
  # authoritative working tree). Read them from the tar itself rather than
  # assuming `.private`. This also reads the archive to its end, so a damaged one
  # is refused before anything in the home changes.
  local listing member
  local -a members=()
  if ! listing="$("${SUDO[@]}" tar tzf "${RESTORE_TAR}")"; then
    echo "box-provision.sh: restore tar '${RESTORE_TAR}' cannot be read; nothing was restored" >&2
    return 1
  fi
  while IFS= read -r member; do
    [ -z "${member}" ] || members+=("${member}")
  done < <(printf '%s\n' "${listing}" | sed 's#/.*##' | sort -u)

  ensure_dirs "${home}"
  # The box, unlike root, cannot replace files in its own read-only directories.
  # The archive's modes are set again at the end of the extraction.
  BOX_COMMAND_TIMEOUT=600 box_home open ${members[@]+"${members[@]}"} || true
  if ! extract_restore_tar "${home}"; then
    # An older Core unpacked as root and could be interrupted before it handed
    # the tree to the box, which then cannot overwrite it. Any other failure is
    # not repaired by moving the tree away.
    BOX_COMMAND_TIMEOUT=600 box_home foreign ${members[@]+"${members[@]}"} || return 1
    box_home aside ${members[@]+"${members[@]}"}
    extract_restore_tar "${home}" || return 1
  fi
  lock_members "" ${members[@]+"${members[@]}"}
  echo "box-provision.sh: restored ${RESTORE_TAR} -> ${home} (${members[*]-})" >&2
}

# Extracts straight into the HOME; overwrite-in-place keeps this idempotent. Root
# opens the tar, which the box user cannot read, and hands over only the stream.
extract_restore_tar() { # HOME
  local home="$1"
  "${SUDO[@]}" cat "${RESTORE_TAR}" |
    BOX_COMMAND_TIMEOUT="${BOX_RESTORE_TIMEOUT}" undisturbed files run_as_box tar xzf - --no-same-owner --same-permissions --exclude='*/.ficus/agent-secrets.env' --anchored --exclude='workspace/.ficus/.env' --no-anchored -C "${home}"
}

# useradd, usermod and friends lock the host account files (/etc/passwd,
# /etc/group, their shadows, /etc/subuid) and give up at once when another
# account change holds them: "useradd: cannot lock /etc/passwd; try again
# later." Concurrent provisions hit exactly that. Retry such a lock failure
# after these pauses (7.5s in all), then fail with a specific error. Any other
# failure is returned at once.
ACCOUNT_LOCK_RETRY_DELAYS=(0.5 1 2 4)
# Overridable only so the tests need not sleep.
if [ -n "${FICUS_HOST_ROOT}" ] && [[ "${FICUS_ACCOUNT_LOCK_RETRY_DELAYS:-}" =~ ^[0-9.]+( [0-9.]+)*$ ]]; then
  read -r -a ACCOUNT_LOCK_RETRY_DELAYS <<<"${FICUS_ACCOUNT_LOCK_RETRY_DELAYS}"
fi

# Runs an account tool ($1, then its arguments) as root, retrying while the
# account files are locked. Its stdout goes to stdout; its stderr is captured
# (fd 3 is this function's stdout, opened outside the capture) and passed on.
account_tool() {
  local tool="$1" err rc attempt=1 attempts=$((${#ACCOUNT_LOCK_RETRY_DELAYS[@]} + 1))
  while :; do
    rc=0
    { err="$("${SUDO[@]}" "$@" 2>&1 >&3 3>&-)" || rc=$?; } 3>&1
    [ -z "${err}" ] || printf '%s\n' "${err}" >&2
    [ "${rc}" = 0 ] && return 0
    [[ "${err}" == *"cannot lock "*"try again later"* ]] || return "${rc}"
    if [ "${attempt}" -ge "${attempts}" ]; then
      echo "box-provision.sh: FICUS_ACCOUNT_FILES_LOCKED ${tool} could not lock the host account files for ${UNIX_USER} in ${attempts} attempts; another account change kept them locked, retry the provision" >&2
      return "${rc}"
    fi
    echo "box-provision.sh: NOTE ${tool} found the host account files locked for ${UNIX_USER}; retrying in ${ACCOUNT_LOCK_RETRY_DELAYS[attempt - 1]}s" >&2
    sleep "${ACCOUNT_LOCK_RETRY_DELAYS[attempt - 1]}"
    attempt=$((attempt + 1))
  done
}

ensure_user() {
  local created=false
  if ! id -u "${UNIX_USER}" >/dev/null 2>&1; then
    account_tool useradd --create-home --shell /bin/bash "${UNIX_USER}" || return $?
    created=true
  fi
  # Join the box user to the ficus-browser group so it can reach the 0660
  # /run/ficus-browser/sock (Phase 2). Fail-open: a machine provisioned before
  # the browser service exists has no ficus-browser group yet — that must not
  # fail provisioning, only skip the membership (no browser calls until the
  # box is recreated on a browser-capable machine).
  if getent group ficus-browser >/dev/null 2>&1; then
    local groups uid
    groups="$(id -nG "${UNIX_USER}")" || return 1
    case " ${groups} " in
      *" ficus-browser "*) return 0 ;;
    esac
    # An account created just now has no manager yet, so PID1 need not be
    # asked (nothing may ask it before the reload ticket; see
    # reload_system_manager).
    if [ "${UNIT_MODE}" = "user" ] && [ "${created}" = false ]; then
      uid="$(box_uid)" || return 1
      if "${SUDO[@]}" test -e "${LINGER_DIR}/${UNIX_USER}" ||
        "${SUDO[@]}" systemctl is-active --quiet "user@${uid}.service"; then
        # A lingering manager keeps the supplementary groups it started with,
        # even after usermod; every box server it launches inherits that stale
        # list. Stop only this box's manager before adding the group. Stopping
        # first keeps a failed stop retryable (membership is still absent).
        # provision_box re-enables linger after removing the old units, starting
        # a new manager with the updated groups. HOME and workspace stay intact.
        echo "box-provision.sh: refreshing ${UNIX_USER}'s user manager for browser group membership" >&2
        "${SUDO[@]}" loginctl disable-linger "${UNIX_USER}" || return 1
        "${SUDO[@]}" systemctl stop "user@${uid}.service" || return $?
      fi
    fi
    account_tool usermod -aG ficus-browser "${UNIX_USER}"
  else
    echo "box-provision.sh: ficus-browser group not found; skipping browser group membership (pre-browser machine)" >&2
  fi
}

# Only the dedicated, pristine machine prewarmer may populate this store.
# Ordinary boxes READ shared objects via Git alternates; their fetcher SQLite
# databases, credentials, custom sources and new objects remain private.
NIX_CACHE_ROOT="${FICUS_HOST_ROOT:-}/opt/ficus/cache/nix"

init_shared_nix_cache() (
  umask 022
  local name
  "${SUDO[@]}" install -d -o root -g root -m 0755 "${NIX_CACHE_ROOT}"
  for name in tarball-cache tarball-cache-v2; do
    "${SUDO[@]}" git -c init.defaultBranch=main init --bare --quiet "${NIX_CACHE_ROOT}/${name}"
    "${SUDO[@]}" chmod 0755 "${NIX_CACHE_ROOT}/${name}" "${NIX_CACHE_ROOT}/${name}/objects"
  done
)

# Runs entirely AS THE BOX USER, including directory creation and atomic
# alternate updates. Never traverse an agent-controlled path as root.
attach_nix_cache() (
  set -euo pipefail
  local cache="$1" shared="$2" alternate temp
  [ -d "${shared}/objects" ] || exit 0
  if [ ! -e "${cache}/HEAD" ]; then
    git -c init.defaultBranch=main init --bare --quiet "${cache}"
  fi
  mkdir -p "${cache}/objects/info"
  exec 9>"${cache}/objects/info/.tau-shared.lock"
  flock -w 1 9 || exit 0
  alternate="${cache}/objects/info/alternates"
  if ! grep -Fxq "${shared}/objects" "${alternate}" 2>/dev/null; then
    temp="$(mktemp "${alternate}.XXXXXX")"
    trap 'rm -f "${temp:-}"' EXIT
    if [ -f "${alternate}" ]; then cat "${alternate}" >"${temp}"; fi
    printf '\n%s\n' "${shared}/objects" >>"${temp}"
    mv -f "${temp}" "${alternate}"
  fi
  # prune-packed removes ONLY loose duplicates already readable from a pack
  # (including alternates). Never gc/prune: Nix stores roots in SQLite, not refs.
  # Nix can recreate loose objects even with alternates attached. Recheck on
  # every start and after seeding, including when the shared pack is unchanged.
  # Bound work; an interrupted pass safely retries on the next invocation.
  timeout 5s nice -n 19 git --git-dir="${cache}" prune-packed || exit 0
)

# Drop the box's PRIVATE Nix download objects. Runs entirely as the box user.
#
# Nix keeps fetched source trees (mostly nixpkgs, ~400 MB loose per revision)
# as Git objects in ~/.cache/nix/tarball-cache, and never removes them. Devbox
# resolves unpinned packages (the managed toolchain) against the moving
# nixpkgs-unstable tip, so every box downloads a revision the shared cache does
# not hold yet. The objects are a pure download cache: realized sources live in
# /nix/store, and Nix 2.24 refetches any tree whose root object is missing
# ("has disappeared from the cache, refetching").
#
# Only safe when no Nix process of this box can be importing: ExecStartPre,
# before the box server (and every command it runs) starts. The repository is
# renamed away in ONE step, so Nix never sees a tree root without its
# children; a bounded removal that times out is finished on the next start.
# Fetcher metadata (~/.cache/nix/*.sqlite) and shared objects are untouched.
reset_private_nix_objects() (
  set -euo pipefail
  local cache="$1" parent base stale
  parent="$(dirname "${cache}")"
  base="$(basename "${cache}")"
  [ -d "${parent}" ] || exit 0
  for stale in "${parent}/.${base}.reset."*; do
    if [ -e "${stale}" ] || [ -L "${stale}" ]; then
      timeout 30s nice -n 19 rm -rf -- "${stale}" || exit 0
    fi
  done
  [ -d "${cache}/objects" ] && [ ! -L "${cache}" ] || exit 0
  # Loose objects or private packs; alternates alone are not worth a reset.
  if [ -z "$(find "${cache}/objects" -mindepth 2 -maxdepth 2 -type f \( -path "${cache}/objects/[0-9a-f][0-9a-f]/*" -o -name '*.pack' \) -print -quit)" ]; then
    exit 0
  fi
  stale="$(mktemp -d "${parent}/.${base}.reset.XXXXXX")"
  mv -- "${cache}" "${stale}/repo"
  timeout 30s nice -n 19 rm -rf -- "${stale}" || exit 0
)

prepare_nix_cache() {
  local home name
  local -a keep=()
  home="$(user_home)"
  [ -n "${home}" ] || return 1
  if [ "${KEEP_PRIVATE_NIX_OBJECTS}" = true ]; then keep=(--keep-private-nix-objects); fi
  # ExecStartPre runs unprivileged. Operator invocations drop privileges too,
  # so poisoned cache paths cannot escape the box UID.
  if [ "$(id -un)" != "${UNIX_USER}" ]; then
    BOX_COMMAND_TIMEOUT=600 run_as_box bash "${FICUS_ROOT}/bin/box-provision.sh" --unix-user "${UNIX_USER}" --prepare-nix-cache "${keep[@]}"
    return
  fi
  for name in tarball-cache tarball-cache-v2; do
    if [ "${KEEP_PRIVATE_NIX_OBJECTS}" != true ]; then
      reset_private_nix_objects "${home}/.cache/nix/${name}" || true
    fi
    attach_nix_cache "${home}/.cache/nix/${name}" "${NIX_CACHE_ROOT}/${name}"
  done
}

publish_nix_cache() (
  set -euo pipefail
  # The caller is the Core prewarm path, never a normal/customized agent box.
  if [[ ! "${SANDBOX_ID}" =~ ^devbox-prewarm-(squad|agent)-[a-zA-Z0-9-]+$ ]]; then
    echo 'box-provision.sh: only a dedicated devbox prewarm may publish Nix objects' >&2
    exit 2
  fi
  local expected home name shared cache staging pack
  expected="box_$(printf '%s' "${SANDBOX_ID}" | sha256sum | cut -c1-12)"
  [ "${UNIX_USER}" = "${expected}" ] || exit 2
  # Publication is root-only; the box users never get write permission here.
  [ "$(id -u)" -eq 0 ] || exit 2
  init_shared_nix_cache
  home="$(user_home)"
  exec 8>"${NIX_CACHE_ROOT}/.publish.lock"
  flock -w 120 8
  staging="$(mktemp -d "${NIX_CACHE_ROOT}/.publish.XXXXXX")"
  trap 'rm -rf "${staging}"' EXIT
  for name in tarball-cache tarball-cache-v2; do
    cache="${home}/.cache/nix/${name}"
    shared="${NIX_CACHE_ROOT}/${name}"
    [ -d "${cache}/objects" ] || continue
    # Run all reads of the prewarmer's repository AS that user. Git object IDs
    # include content hashes; index-pack --strict verifies the incoming pack.
    BOX_COMMAND_TIMEOUT=1800 run_as_box git --git-dir="${cache}" cat-file --batch-all-objects --batch-check='%(objectname)' | LC_ALL=C sort -u >"${staging}/source"
    git --git-dir="${shared}" cat-file --batch-all-objects --batch-check='%(objectname)' | LC_ALL=C sort -u >"${staging}/shared"
    LC_ALL=C comm -23 "${staging}/source" "${staging}/shared" >"${staging}/new"
    [ -s "${staging}/new" ] || continue
    BOX_COMMAND_TIMEOUT=1800 run_as_box nice -n 19 git --git-dir="${cache}" pack-objects --stdout --threads=1 --window=0 <"${staging}/new" \
      | git --git-dir="${shared}" index-pack --stdin --strict >"${staging}/result"
    pack="$(awk '{print $2}' "${staging}/result")"
    [[ "${pack}" =~ ^[0-9a-f]{40}$ ]] || exit 1
    chmod 0444 "${shared}/objects/pack/pack-${pack}.pack" "${shared}/objects/pack/pack-${pack}.idx"
  done
)

# ~/.private (0700) private scratch, ~/.ficus (0700) holds server.env secrets,
# ~/workspace the box's working tree.
ensure_dirs() {
  local home="$1" name
  claim_box_home "${home}" || return 1
  for name in .private "${HOME_DOT_DIR}" workspace; do
    reclaim_box_dir "${home}" "${name}" || return 1
  done
  box_home dirs .private 0700 "${HOME_DOT_DIR}" 0700 workspace 0755
}

# The unit file body for --unit-mode, printed to stdout ($1 = the box HOME).
# PURE: no privilege, no writes — install_unit pipes it, the --print-units dry
# run prints it, so what tests assert is byte-for-byte what a machine receives.
#
# EnvironmentFile is prefixed with `-` so the unit is valid (and can be
# enabled/started) even before the slice-2 manager pushes server.env or the
# server bundle. The server binds EXECUTOR_PORT, which the manager writes into
# server.env (box-manager `derivedBoxEnv`) BEFORE the first unit restart, so the
# real listen port always comes from there. FICUS_BOX_PORT is never read as a
# port (kept range-validated above only so the unit always carries a concrete,
# injection-safe value) — but the server DOES read its presence as the
# VM-runtime marker for the fail-closed gate: because it is baked into the
# unit itself, a unit activated before server.env lands still identifies as a
# VM boot, sees no EXECUTOR_AUTH_TOKEN, and exits instead of serving
# unauthenticated (packages/sandbox-server/src/server.ts). host.env is listed
# FIRST so anything Core pushes in server.env still wins.
#
# The service-cgroup ownership marker rides ExecStart, NOT Environment=:
# systemd applies EnvironmentFile= content OVER Environment= values regardless
# of unit order (systemd.exec(5)), so a configurable host.env/server.env value
# for EXECUTOR_SERVICE_CGROUP could silently disable the server's residual-
# child census while KillMode=control-group still kills those children at
# service exit. argv belongs to this root-installed unit, so the
# `--service-cgroup` switch is the one channel those files cannot override.
#
# The system unit names root-only copies of both files (see unit_env_path),
# because PID1 opens them as root. The user unit is read by the box's own
# manager, with the box's own rights, and keeps `%h`.
render_unit() {
  local home="$1"
  local -a unit box_tmp=() box_tmp_unit=()
  local line
  if [ "${UNIT_MODE}" = "system" ]; then
    # No mapfile: the dry run also runs under macOS's bash 3.2.
    while IFS= read -r line; do box_tmp+=("${line}"); done < <(box_tmp_section Service)
    while IFS= read -r line; do box_tmp_unit+=("${line}"); done < <(box_tmp_section Unit)
    unit=(
      '[Unit]'
      'Description=Ficus sandbox server'
      'After=network-online.target'
      'Wants=network-online.target'
      ${box_tmp_unit[@]+"${box_tmp_unit[@]}"}
      ''
      '[Service]'
      'Type=simple'
      "User=${UNIX_USER}"
      "Group=${UNIX_USER}"
      "WorkingDirectory=${home}"
      "RuntimeDirectory=$(runtime_dir_name)"
      ${box_tmp[@]+"${box_tmp[@]}"}
      "Environment=FICUS_BOX_PORT=${PORT}"
      'Environment=FICUS_BROWSER_SOCK=/run/ficus-browser/sock'
      "Environment=EXECUTOR_SOCKET=$(box_socket_file)"
      "Environment=EXECUTOR_IDLE_EXIT_MS=${IDLE_EXIT_MS}"
      "EnvironmentFile=-$(unit_env_path host.env)"
      "EnvironmentFile=-$(unit_env_path server.env)"
      "ExecStartPre=-/bin/bash ${FICUS_ROOT}/bin/box-provision.sh --unix-user ${UNIX_USER} --prepare-nix-cache"
      "ExecStart=${FICUS_ROOT}/bin/bun ${FICUS_ROOT}/server/server.js --service-cgroup"
      "${SERVER_OOM_DIRECTIVES[@]}"
      'ExitType=main'
      'KillMode=control-group'
      'Restart=on-failure'
      'RestartSec=2'
      "Slice=$(system_slice_name)"
      ''
      '[Install]'
      'WantedBy=multi-user.target'
    )
  else
    unit=(
      '[Unit]'
      'Description=Ficus sandbox server'
      'After=network-online.target'
      'Wants=network-online.target'
      ''
      '[Service]'
      'Type=simple'
      "RuntimeDirectory=$(runtime_dir_name)"
      "Environment=FICUS_BOX_PORT=${PORT}"
      'Environment=FICUS_BROWSER_SOCK=/run/ficus-browser/sock'
      "Environment=EXECUTOR_SOCKET=$(box_socket_file)"
      "Environment=EXECUTOR_IDLE_EXIT_MS=${IDLE_EXIT_MS}"
      'EnvironmentFile=-%h/.ficus/host.env'
      'EnvironmentFile=-%h/.ficus/server.env'
      "ExecStartPre=-/bin/bash ${FICUS_ROOT}/bin/box-provision.sh --unix-user ${UNIX_USER} --prepare-nix-cache"
      "ExecStart=${FICUS_ROOT}/bin/bun ${FICUS_ROOT}/server/server.js --service-cgroup"
      "${SERVER_OOM_DIRECTIVES[@]}"
      'ExitType=main'
      'KillMode=control-group'
      'Restart=on-failure'
      'RestartSec=2'
      ''
      '[Install]'
      'WantedBy=default.target'
    )
  fi
  printf '%s\n' "${unit[@]}"
}

# The SOCKET unit: the only thing that is always "on". It owns the box's
# 127.0.0.1:<port> forever (so Core's tunnel forward always finds a listener,
# whether or not a server process exists) and activates the PROXY — hence the
# explicit `Service=`, since the socket's name does not match the proxy's.
# PURE, like render_unit.
render_socket_unit() {
  printf '%s\n' \
    '[Unit]' \
    'Description=Ficus sandbox server socket' \
    '' \
    '[Socket]' \
    "ListenStream=127.0.0.1:${PORT}" \
    'NoDelay=true' \
    "Service=$(proxy_name)" \
    '' \
    '[Install]' \
    'WantedBy=sockets.target'
}

# The PROXY unit: socket-activated, forwards the accepted TCP connection to the
# server's unix socket, and exits after 30s idle. Its idle time is deliberately
# far SHORTER than the server's (10 min), so a live proxy never fronts a server
# that has already gone away. `Requires=`+`After=` on the server unit is what
# brings the server back on the first connection after an idle exit.
# PURE, like render_unit.
render_proxy_unit() {
  local sock
  sock="$(box_socket_file)"
  local -a unit
  unit=(
    '[Unit]'
    'Description=Ficus sandbox server socket proxy'
    "Requires=$(unit_name)"
    "After=$(unit_name)"
    ''
    '[Service]'
    'Type=simple'
  )
  # A system-mode proxy must run AS the box user to reach a socket the box user
  # owns; a user-mode proxy already does, by living in that user's manager.
  if [ "${UNIT_MODE}" = "system" ]; then
    unit+=("User=${UNIX_USER}" "Group=${UNIX_USER}")
  fi
  unit+=(
    'PrivateTmp=no'
    "ExecStartPre=$(proxy_wait_command "${sock}")"
    "ExecStart=${SOCKET_PROXYD} --exit-idle-time=30s ${sock}"
  )
  printf '%s\n' "${unit[@]}"
}

# Install all THREE units (server, socket, proxy) for this --unit-mode.
install_unit() {
  local home="$1"

  if [ "${UNIT_MODE}" = "system" ]; then
    # Root-owned 0644 under /etc/systemd/system: the box user must not be able
    # to rewrite the units that run as it.
    render_unit "${home}" \
      | "${SUDO[@]}" install -o root -g root -m 0644 /dev/stdin "$(system_unit_path)"
    render_socket_unit \
      | "${SUDO[@]}" install -o root -g root -m 0644 /dev/stdin "$(system_socket_path)"
    render_proxy_unit \
      | "${SUDO[@]}" install -o root -g root -m 0644 /dev/stdin "$(system_proxy_path)"
    return
  fi

  box_home dirs .config 0700 .config/systemd 0700 .config/systemd/user 0700 || return 1
  render_unit "${home}" | box_home write ".config/systemd/user/${USER_UNIT_NAME}" 0644 || return 1
  render_socket_unit | box_home write ".config/systemd/user/${USER_SOCKET_NAME}" 0644 || return 1
  render_proxy_unit | box_home write ".config/systemd/user/${USER_PROXY_NAME}" 0644
}

# The socket layout is not optional: without systemd-socket-proxyd the socket
# would own the box's port and activate a proxy that cannot start, so every
# request to the box would hang. Refuse loudly instead of silently falling back
# to the old single-unit layout (spec: "never silently installs the old layout").
assert_socket_proxyd() {
  if [ ! -x "${FICUS_HOST_ROOT}${SOCKET_PROXYD}" ]; then
    echo "box-provision.sh: ${SOCKET_PROXYD} is missing; this machine image is too old for socket-activated boxes" >&2
    exit 1
  fi
}

# Converge a box that was provisioned under the OTHER unit mode. Detection is by
# WHAT EXISTS ON DISK, never by a flag: whichever caller re-provisions the box
# next (a spec-hash drift re-provision, a migrate, an operator run) must be able
# to see the stale layout without being told about it.
#
# Leaving user mode also KILLS the old user manager (disable-linger, a stop of
# user@<uid>.service, terminate-user) before the new system unit is installed:
# the outgoing ficus-sandbox-server still holds FICUS_BOX_PORT, and the
# incoming unit binds the same port. Belt-and-braces — the caller starts the
# unit only after this returns — but a lingering manager would otherwise
# survive indefinitely.
reconcile_unit_mode() {
  if [ "${UNIT_MODE}" = "system" ]; then
    local units=.config/systemd/user
    if box_home exists "${units}/${USER_UNIT_NAME}" || "${SUDO[@]}" test -e "${LINGER_DIR}/${UNIX_USER}"; then
      echo "box-provision.sh: converting ${UNIX_USER} from the user unit to the system unit" >&2
      sysu stop "${USER_SOCKET_NAME}" "${USER_PROXY_NAME}" "${USER_UNIT_NAME}" >/dev/null 2>&1 || true
      sysu disable --no-reload "${USER_SOCKET_NAME}" "${USER_UNIT_NAME}" >/dev/null 2>&1 || true
      box_home remove "${units}/${USER_UNIT_NAME}" "${units}/${USER_SOCKET_NAME}" "${units}/${USER_PROXY_NAME}"
      sysu daemon-reload >/dev/null 2>&1 || true
      "${SUDO[@]}" rm -rf "$(user_slice_dropin_dir)"
      remove_user_manager_dropin "$(user_manager_dropin_dir)"
      "${SUDO[@]}" loginctl disable-linger "${UNIX_USER}" >/dev/null 2>&1 || true
      # sysu starts the manager through PID1 when it is down, and no logind
      # session owns a manager started that way, so stop it explicitly rather
      # than relying on terminate-user to take it down.
      "${SUDO[@]}" timeout --kill-after=5s 20s systemctl stop "user@$(box_uid).service" >/dev/null 2>&1 || true
      "${SUDO[@]}" loginctl terminate-user "${UNIX_USER}" >/dev/null 2>&1 || true
      # PID1 learns about the removed drop-in from the provision's one reload.
    fi
  else
    local old_unit
    old_unit="$(system_unit_path)"
    if "${SUDO[@]}" test -e "${old_unit}"; then
      echo "box-provision.sh: converting ${UNIX_USER} from the system unit to the user unit" >&2
      "${SUDO[@]}" systemctl stop "$(system_socket_name)" "$(system_proxy_name)" "$(system_unit_name)" >/dev/null 2>&1 || true
      system_links disable "$(system_socket_name)" "$(system_unit_name)" >/dev/null 2>&1 || true
      "${SUDO[@]}" rm -f "${old_unit}" "$(system_socket_path)" "$(system_proxy_path)" \
        "${FICUS_HOST_ROOT}$(unit_env_path host.env)" "${FICUS_HOST_ROOT}$(unit_env_path server.env)"
      "${SUDO[@]}" rm -rf "$(system_slice_dropin_dir)"
      # PID1 learns about the removed units from install_slice_limits' reload.
    fi
  fi
}

# Exit status for "the box socket could not bind because something else holds
# its port". Core treats exactly this status as transient and retries the run
# with backoff (BOX_PORT_BUSY_EXIT_CODE in apps/core/src/services/machines/
# box-port-busy.ts). Every other provisioning failure stays terminal. 75 is
# sysexits' EX_TEMPFAIL.
BOX_PORT_BUSY_EXIT=75

# systemctl only says "Job failed. See journalctl -xe". Print what systemd
# actually logged for the socket, and who holds the port, so the failure Core
# records names the real cause. User-mode units log through the box user's
# manager, which tags its lines USER_UNIT= under the box user's _UID.
socket_failure_journal() {
  if [ "${UNIT_MODE}" = "system" ]; then
    "${SUDO[@]}" journalctl --no-pager -n 20 -u "$(socket_name)"
  else
    "${SUDO[@]}" journalctl --no-pager -n 20 "_UID=$(box_uid)" "USER_UNIT=$(socket_name)"
  fi
}

# Any TCP socket on this port right after our bind failed is the holder: a
# squatting listener, or an outgoing connection that took it as its local port
# before the range was reserved (ESTABLISHED or TIME_WAIT). Needs root for -p.
socket_port_holders() {
  "${SUDO[@]}" ss -Htanp "sport = :${PORT}"
}

report_socket_start_failure() {
  local status journal holders
  status="$(sysbox status --no-pager --lines=0 "$(socket_name)" 2>&1)" || true
  journal="$(socket_failure_journal 2>&1)" || true
  holders="$(socket_port_holders 2>&1)" || true
  {
    echo "box-provision.sh: $(socket_name) failed to start (ListenStream=127.0.0.1:${PORT})"
    echo "--- systemctl status $(socket_name) ---"
    printf '%s\n' "${status:-<no status>}"
    echo "--- journal for $(socket_name) (last 20 lines) ---"
    printf '%s\n' "${journal:-<no journal entries>}"
    echo "--- sockets holding port ${PORT} (ss -tanp 'sport = :${PORT}') ---"
    printf '%s\n' "${holders:-<none>}"
  } >&2
  if [ -n "${holders}" ] || [[ "${journal}" == *"Address already in use"* ]]; then
    echo "box-provision.sh: FICUS_BOX_PORT_BUSY port=${PORT}" >&2
    return "${BOX_PORT_BUSY_EXIT}"
  fi
  return 1
}

provision_box() {
  # No machine-wide legacy-layout scan here. Machines that still need the
  # Tau-to-Ficus migration are gated at the machine level (bootstrap.sh refuses
  # them; the worker's boot reconcile defers them). Scanning every sibling box
  # home on each provision refused healthy boxes whenever a neighbor was
  # momentarily half-built or half-removed (2026-10-30).
  assert_socket_proxyd
  ensure_user

  local home
  home="$(user_home)"
  if [ -z "${home}" ]; then
    echo "box-provision.sh: could not resolve home for ${UNIX_USER}" >&2
    exit 1
  fi

  # Everything below acts in the home as the box user, who must be able to.
  claim_box_home "${home}"
  # Reconcile the other canonical unit mode. Pre-rename layouts were refused
  # before any effects.
  reconcile_unit_mode
  # Removed boxes' host leftovers go with this run's reload. Never fatal.
  trap report_leftover_cleanup EXIT
  cleanup_removed_box_leftovers || true

  ensure_dirs "${home}"
  init_shared_nix_cache
  local limits_rc=0
  install_slice_limits || limits_rc=$?
  if [ "${limits_rc}" = "${HOST_MEMORY_PRESSURE_EXIT}" ]; then
    # Not a containment failure: the reload never finished, so the limits
    # loaded by the last successful provision still apply, and linger (which
    # would start Docker) has not been touched in this run. Stopping Docker
    # now would only queue more work on a manager that cannot answer.
    return "${limits_rc}"
  fi
  if [ "${limits_rc}" != 0 ]; then
    if [ "${WITH_DOCKER}" = true ]; then
      docker_containment_failure 'could not install/reload the root-owned box limits'
    fi
    return 1
  fi
  # Install/reload the root-owned boundary BEFORE linger can auto-start an
  # already-enabled Docker unit (including re-created/restored users).
  if [ "${UNIT_MODE}" = "user" ]; then
    # Linger keeps the user's systemd manager running with no login session, which
    # is what keeps the service up; sysu reaches that manager without a session.
    # System mode deliberately has NO linger: skipping the per-box
    # `systemd --user` + dbus pair is the entire point (~13 MB each).
    adopt_private_tmp || return $?
    "${SUDO[@]}" loginctl enable-linger "${UNIX_USER}"
  fi

  # Converge hosts bootstrapped before the reservation existed: every
  # provision checks it and fixes it before the socket binds. Never fatal; a
  # host where it cannot be set still provisions, with a loud warning.
  ensure_box_port_reservation ||
    echo "box-provision.sh: WARNING could not reserve the Ficus port range (${FICUS_BOX_RESERVED_PORTS}); box sockets can still collide with ephemeral ports on this host" >&2
  write_host_env
  seed_unit_server_env
  install_unit "${home}"
  record_box_layout

  # Only the SOCKET is enabled+started. It costs nothing (a listening fd) and
  # is what makes an idle box reachable with no server process at all: the first
  # connection activates the proxy, which `Requires=` the server.
  #
  # The SERVER unit is explicitly DISABLED. It keeps an `[Install]` section only
  # so this `disable` can find and remove the boot-time symlink a pre-socket
  # provision of this same box left behind — leaving it enabled would start
  # every box's server at host boot and give back exactly the RAM this layout
  # reclaims. Nothing else in the system enables it.
  # Failure here is recoverable by reprovision, but is NOT a provisioned box.
  # Keep command failures and empty/failed readbacks out of the success marker.
  #
  # Both only rewrite links on disk (sysbox_links: client-side for a system
  # unit, so PID1 is not asked at all), BEFORE the single reload below:
  # without it each would reload the whole manager itself. Ordering them first
  # also keeps the UnitFileState readback honest, because systemd caches a
  # unit's file state until the next reload.
  # The user manager may take a beat to come up after enable-linger; retry the
  # first call into it.
  local attempt
  for attempt in 1 2 3 4 5; do
    sysbox_links disable "$(unit_name)" && break
    [ "${UNIT_MODE}" = user ] && [ "${attempt}" -lt 5 ] || return 1
    sleep 1
  done
  # reenable refreshes the install links but does not reliably start the socket
  # (including with --now on the deployed systemd). Start it explicitly before
  # accepting the active-state readback.
  sysbox_links reenable "$(socket_name)" || return 1

  if [ "${UNIT_MODE}" = "user" ]; then
    # The box's own manager, not PID1: it holds only this box's units. A
    # reload that fails leaves the units unloaded, and the start below fails.
    # Its message stays, as the reason for that.
    sysu daemon-reload >/dev/null || true
  else
    reload_system_manager 'installing the units and limits' || return $?
    settle_system_box_tmp || return $?
  fi
  # PID1 housekeeping runs only now, after the reload: a PID1 call before the
  # reload ticket would wait out any reload in progress and make this run miss
  # the reload that could have covered it. Never fatal.
  reset_failed_user_managers
  stop_removed_box_slices || true
  reset_removed_box_units || true

  local expected_socket_state=active
  if [ "${DEFER_SOCKET_START}" = true ]; then
    expected_socket_state=inactive
  elif ! sysbox start "$(socket_name)"; then
    # Always non-zero: BOX_PORT_BUSY_EXIT when the port is held, else 1.
    local start_rc=0
    report_socket_start_failure || start_rc=$?
    return "${start_rc}"
  fi
  local server_enabled socket_enabled socket_active
  server_enabled="$(sysbox show -p UnitFileState --value "$(unit_name)")" || return $?
  socket_enabled="$(sysbox show -p UnitFileState --value "$(socket_name)")" || return $?
  socket_active="$(sysbox show -p ActiveState --value "$(socket_name)")" || return $?
  if [ "${server_enabled}" != disabled ] || [ "${socket_enabled}" != enabled ] || [ "${socket_active}" != "${expected_socket_state}" ]; then
    echo "box-provision.sh: socket activation readback failed for ${UNIX_USER}: $(unit_name) is '${server_enabled}' (expected disabled), $(socket_name) is '${socket_enabled}' (expected enabled) and '${socket_active}' (expected ${expected_socket_state})" >&2
    return 1
  fi
  # The SERVER is deliberately NOT started here. server.env — which carries the box's
  # EXECUTOR_AUTH_TOKEN and EXECUTOR_BIND=127.0.0.1 — is pushed by box-manager
  # only AFTER this script returns, so a unit started now would boot token-less
  # on 0.0.0.0: an unauthenticated executor any co-located box could drive for
  # the whole provision window (a minute+ for docker roles). The manager's
  # post-env `systemctl restart` (which starts an inactive unit fine) performs
  # the first real activation; nothing in this script needs the unit running.
  # Belt-and-braces: the server itself refuses to start when FICUS_BOX_PORT (baked
  # into this unit below, so present even without server.env) or EXECUTOR_BIND
  # is set without EXECUTOR_AUTH_TOKEN (packages/sandbox-server/src/server.ts), so
  # even a stray pre-env start fails closed instead of serving.

  # Per-box rootless docker (squad + system-manager); agent light boxes skip it.
  if [ "${WITH_DOCKER}" = true ]; then
    provision_docker
  fi

  report_box_tmp
  echo "box-provision.sh: provisioned box ${UNIX_USER} (sandbox ${SANDBOX_ID}, port ${PORT}, unit-mode ${UNIT_MODE}, docker ${WITH_DOCKER})" >&2

  # Sole stdout line: the box user's useradd-assigned UID, so box-manager can bake
  # DOCKER_HOST=unix:///run/user/<uid>/docker.sock. Everything else went to stderr.
  printf 'FICUS_BOX_UID=%s\n' "$(box_uid)"
}

FICUS_ARCHIVE_DIR="${FICUS_HOST_ROOT}/opt/ficus/archive"

# Side-effect-free dry run (tests): print the three unit files this invocation
# would install (server, socket, proxy), each prefixed with a `# path: <path>`
# header, and exit. Dispatched HERE —
# after every function it calls is DEFINED, and after argument validation, so
# the printed unit is exactly what a real provision would write (an earlier
# dispatch, next to --print-slice-limits, would call render_unit/unit_path
# before bash has read them). Reads nothing and writes nothing: the HOME is the
# `useradd --create-home` default (matching box-paths.ts's boxHomeForUser)
# rather than a getent lookup, so it works for a user that does not exist.
if [ "${PRINT_UNITS}" = true ]; then
  PRINT_HOME="/home/${UNIX_USER}"
  printf '# path: %s\n' "$(unit_path "${PRINT_HOME}")"
  render_unit "${PRINT_HOME}"
  printf '# path: %s\n' "$(socket_path "${PRINT_HOME}")"
  render_socket_unit
  printf '# path: %s\n' "$(proxy_path "${PRINT_HOME}")"
  render_proxy_unit
  exit 0
fi

# Side-effect-free dry run (tests): print this box's port guard drop-in.
if [ "${PRINT_PORT_GUARD}" = true ]; then
  render_port_guard
  exit 0
fi

# Side-effect-free dry run (tests): print the host-level slice floors.
if [ "${PRINT_HOST_FLOORS}" = true ]; then
  host_memory_floors
  exit $?
fi

# 0 when the lock FD ($2) still refers to the file at path $1. A removal (or
# the leftover cleanup) unlinks a lock file while holding it; a waiter that
# opened the old inode then wins a lock nobody else can see, so it must reopen.
same_lock_inode() {
  local on_disk held
  on_disk="$(stat -c '%d:%i' "$1" 2>/dev/null)" || return 1
  held="$(stat -L -c '%d:%i' "/dev/fd/$2" 2>/dev/null)" || return 1
  [ "${on_disk}" = "${held}" ]
}

# Removal's last step, while it still holds the lock: delete the lock file, so
# removed boxes leave nothing under /run/ficus-box-locks. Safe because every
# acquirer re-checks the inode after locking (acquire_box_lock and Core's
# boxHostLockScript).
release_box_lock_file() {
  local path="${FICUS_HOST_ROOT}/run/ficus-box-locks/ficus-box-${UNIX_USER}.lock"
  same_lock_inode "${path}" 200 && rm -f "${path}"
  return 0
}

# Keep this FD through the entire dispatch, including failure containment. The
# restore extraction/cache locks below are separate and must not replace it.
# Only removal unlinks the lock file, while holding it; a waiter that then
# wins the unlinked inode reopens the path within the same overall wait.
acquire_box_lock() {
  local dir="${FICUS_HOST_ROOT}/run/ficus-box-locks" path holder_pid wait_seconds
  path="${dir}/ficus-box-${UNIX_USER}.lock"
  wait_seconds="${BOX_LOCK_WAIT_SECONDS}"
  if [[ ! "${wait_seconds}" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
    echo 'box-provision.sh: invalid FICUS_BOX_LOCK_WAIT_SECONDS' >&2
    return 2
  fi
  if [ -L "${dir}" ]; then
    echo "box-provision.sh: refusing symlink lock directory ${dir}" >&2
    return 2
  fi
  install -d -m 0755 "${dir}"
  local deadline_ms remaining
  deadline_ms=$(( $(date +%s%3N) + $(awk -v s="${wait_seconds}" 'BEGIN { printf "%d", s * 1000 }') ))
  while :; do
    # /run/ficus-box-locks is root-owned; never follow an operator-created symlink.
    if [ -L "${path}" ]; then
      echo "box-provision.sh: refusing symlink lock ${path}" >&2
      return 2
    fi
    (umask 022; touch "${path}")
    exec 200<>"${path}"
    remaining="$(awk -v ms=$(( deadline_ms - $(date +%s%3N) )) 'BEGIN { if (ms < 0) ms = 0; printf "%.3f", ms / 1000 }')"
    if ! flock -x -w "${remaining}" 200; then
      holder_pid="$(cat "${path}" 2>/dev/null)"
      echo "box-provision.sh: FICUS_BOX_LOCK_TIMEOUT box=${UNIX_USER} holder_pid=${holder_pid:-unknown} wait_seconds=${wait_seconds} lock=${path}" >&2
      return 73
    fi
    same_lock_inode "${path}" 200 && break
    exec 200>&-
  done
  # flock(1) exits after locking our inherited FD; its kernel PID is not the
  # script holder. Publish the script PID ONLY after acquisition, never truncate
  # from a waiter. Diagnostics may name a just-exited owner at the timeout edge.
  : >"${path}"
  printf '%s\n' "$$" >&200
}

# ExecStartPre cache preparation and Docker recovery are unprivileged and do
# not provision; they must not wait for provisioning, which may itself start a
# service invoking them. Publication retains its existing root-only guard
# (never elevate a box user).
if [ "${PREPARE_NIX_CACHE}" != true ] && [ "${RECOVER_DOCKER_STATE}" != true ]; then
  if [ "${REMOVE}" = true ]; then
    validate_box_target remove || exit $?
  elif [ "${WRITE_SERVER_ENV}" = true ]; then
    validate_box_target 'write the environment of' || exit $?
  elif [ "${RESTORE}" = true ] || [ "${RESTORE_STREAM}" = true ]; then
    validate_box_target 'restore into' || exit $?
    if [ "${RESTORE_STREAM}" = true ] && [[ ! "${STAGING_ID}" =~ ^[0-9a-f-]{36}$ ]]; then
      echo 'box-provision.sh: --restore-stream requires a UUID --staging-id' >&2
      exit 2
    fi
  fi
  if [ "${PUBLISH_NIX_CACHE}" = true ] && [ "$(id -u)" -ne 0 ]; then
    echo 'box-provision.sh: Nix cache publication requires root' >&2
    exit 2
  fi
  if [ "$(id -u)" -ne 0 ]; then
    # sudo env_reset drops manual overrides. Carry only these non-secret
    # values as argv; preserve explicit CLI precedence on the second parse.
    exec sudo env "FICUS_HOST_ROOT=${FICUS_HOST_ROOT}" "FICUS_BOX_LOCK_WAIT_SECONDS=${BOX_LOCK_WAIT_SECONDS}" \
      bash "${BASH_SOURCE[0]}" "${ORIGINAL_ARGS[@]}"
  fi
  acquire_box_lock || exit $?
  settle_box_pause || exit $?
fi

if [ "${PREPARE_NIX_CACHE}" = true ]; then
  prepare_nix_cache
elif [ "${RECOVER_DOCKER_STATE}" = true ]; then
  # An operator run drops to the box user, like cache preparation: the
  # recovery never needs, and must never use, more than the box's own rights.
  if [ "$(id -un)" != "${UNIX_USER}" ]; then
    BOX_COMMAND_TIMEOUT=600 run_as_box bash "${FICUS_ROOT}/bin/box-provision.sh" --unix-user "${UNIX_USER}" --recover-docker-state
  else
    recover_docker_state
  fi
elif [ "${PUBLISH_NIX_CACHE}" = true ]; then
  publish_nix_cache
elif [ "${REMOVE}" = true ]; then
  remove_box
elif [ "${RESTORE}" = true ]; then
  restore_box
elif [ "${RESTORE_STREAM}" = true ]; then
  restore_stream
elif [ "${WRITE_SERVER_ENV}" = true ]; then
  write_server_env
else
  provision_box
fi
