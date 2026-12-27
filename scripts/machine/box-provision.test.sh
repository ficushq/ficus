#!/usr/bin/env bash
# box-provision.test.sh — unit tests for box-provision.sh's pure helpers.
# Run: bash scripts/machine/box-provision.test.sh
#
# box-provision.sh dispatches at the bottom, so it cannot simply be sourced.
# Each test extracts the one function under test and evaluates it against a
# temporary archive directory.
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)
TARGET="${SCRIPT_DIR}/box-provision.sh"

PASS=0 FAIL=0
expect_eq() { # DESCRIPTION ACTUAL EXPECTED
  if [[ $2 == "$3" ]]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL: %s — expected %q, got %q\n' "$1" "$3" "$2" >&2
  fi
}

# --- per-box memory model (docs/wiki/machines/memory-model.md) ---------------
# Caps scale with host size: a percentage on large hosts, most of the host on
# small ones. reserve R = max(512 MiB, 10%); MemoryMax = min(MemTotal - R,
# max(40%, 3 GiB)); MemoryHigh = min(MemoryMax - 256 MiB, max(30%, 2.5 GiB)).
# Every role gets the same caps. Values in KiB, printed in bytes.
limits_for() { # MEM_KB [ARGS...]
  local mem_kb=$1
  shift
  bash "$TARGET" --print-slice-limits --memtotal-kb "$mem_kb" --swaptotal-kb 0 --box-count 1 --nproc 8 "$@"
}
memory_line() { # KEY LIMITS
  sed -n "s/^$1=//p" <<<"$2"
}
GIB=$((1024 * 1024))
MIB=1024
#            host   MemoryMax (KiB)                MemoryHigh (KiB)
for row in \
  "2  $((1536 * MIB))               $((1280 * MIB))" \
  "4  $((3 * GIB))                  $((2560 * MIB))" \
  "8  $((8 * GIB * 40 / 100))       $((2560 * MIB))" \
  "16 $((16 * GIB * 40 / 100))      $((16 * GIB * 30 / 100))" \
  "32 $((32 * GIB * 40 / 100))      $((32 * GIB * 30 / 100))"; do
  read -r gib max_kb high_kb <<<"$row"
  for role in squad_test agent_test system_manager_test legacy; do
    for docker in false true; do
      args=(--sandbox-id "$role" --unit-mode user)
      [ "$docker" = false ] || args+=(--with-docker)
      limits="$(limits_for "$((gib * GIB))" "${args[@]}")"
      expect_eq "caps: ${gib} GiB host ${role} docker=${docker}: MemoryMax" \
        "$(memory_line MemoryMax "$limits")" "$((max_kb * 1024))"
      expect_eq "caps: ${gib} GiB host ${role} docker=${docker}: MemoryHigh" \
        "$(memory_line MemoryHigh "$limits")" "$((high_kb * 1024))"
    done
  done
done
# The amendment's worked examples, in GiB (two decimals).
for row in '2 1.50 1.25' '4 3.00 2.50' '8 3.20 2.50' '16 6.40 4.80' '32 12.80 9.60'; do
  read -r gib max high <<<"$row"
  limits="$(limits_for "$((gib * GIB))" --sandbox-id squad_test --with-docker)"
  expect_eq "caps: ${gib} GiB host in GiB" \
    "$(awk -v m="$(memory_line MemoryMax "$limits")" -v h="$(memory_line MemoryHigh "$limits")" \
      'BEGIN { printf "%.2f %.2f", m / 1073741824, h / 1073741824 }')" "${max} ${high}"
done
expect_eq 'slice limits: the full drop-in for one 16 GiB host box with 4 GiB of swap' \
  "$(bash "$TARGET" --print-slice-limits --memtotal-kb $((16 * GIB)) --swaptotal-kb $((4 * GIB)) --box-count 1 --nproc 1)" \
  "$(printf 'MemoryLow=%s\nMemoryHigh=%s\nMemoryMax=%s\nMemorySwapMax=%s\nTasksMax=8192\nCPUQuota=100%%' \
    $((256 * MIB * 1024)) $((16 * GIB * 30 / 100 * 1024)) $((16 * GIB * 40 / 100 * 1024)) $((GIB * 1024)))"

# Protection floor: 256 MiB per box until the boxes would together claim more
# than 40% of the box budget (MemTotal - reserve), then an equal share of it.
# 57 boxes x 256 MiB = 14.6 GB was already too much for the 16 GB incident host.
budget_kb=$((16 * GIB - 16 * GIB * 10 / 100))
for row in "1 $((256 * MIB))" "23 $((256 * MIB))" "24 $((budget_kb * 40 / 100 / 24))" "57 $((budget_kb * 40 / 100 / 57))"; do
  read -r boxes low_kb <<<"$row"
  expect_eq "floor: 16 GiB host with ${boxes} boxes" \
    "$(memory_line MemoryLow "$(bash "$TARGET" --print-slice-limits --memtotal-kb $((16 * GIB)) --swaptotal-kb 0 --box-count "$boxes" --nproc 8)")" \
    "$((low_kb * 1024))"
done
expect_eq 'floor: 57 boxes on a 16 GiB host stay within 40% of the box budget' \
  "$(( $(memory_line MemoryLow "$(bash "$TARGET" --print-slice-limits --memtotal-kb $((16 * GIB)) --swaptotal-kb 0 --box-count 57 --nproc 8)") * 57 <= budget_kb * 1024 * 40 / 100 ))" 1
# Swap: one box may use a quarter of the host's swap, and none without swap.
expect_eq 'swap share: a quarter of 4 GiB' \
  "$(memory_line MemorySwapMax "$(limits_for $((16 * GIB)) --swaptotal-kb $((4 * GIB)))")" "$((GIB * 1024))"
expect_eq 'swap share: none on a host without swap' "$(memory_line MemorySwapMax "$(limits_for $((16 * GIB)))")" 0
expect_eq 'slice limits: unreadable MemTotal fails instead of installing garbage' \
  "$(bash "$TARGET" --print-slice-limits --memtotal-kb bogus >/dev/null 2>&1 && echo ok || echo failed)" failed

# Host floors: system.slice and the provisioning user keep the control path
# answering; user.slice and ficus.slice carry the boxes' pool as a hard bound.
floors_for() { # SUDO_UID BOX_COUNT UNIT_MODE
  SUDO_UID="$1" bash "$TARGET" --print-host-floors --memtotal-kb $((16 * GIB)) --box-count "$2" \
    --unix-user box_aaaaaaaaaaaa --port 20001 --unit-mode "$3"
}
reserve_kb=$((16 * GIB * 10 / 100))
share_kb=$((budget_kb * 40 / 100 / 57))
FLOOR_ROOT=$(mktemp -d)
expect_eq 'host floors: 57 user-mode boxes provisioned by root' \
  "$(FICUS_HOST_ROOT="$FLOOR_ROOT" floors_for 0 57 user)" \
  "$(printf 'system.slice=%s\nuser-0.slice=%s\nuser.slice=%s\nficus.slice=0\nficus-box.slice=0' \
    $((reserve_kb / 2 * 1024)) $((reserve_kb / 4 * 1024)) $(( (57 * share_kb + reserve_kb / 4) * 1024 )))"
expect_eq 'host floors: a system-mode box provisioned through sudo by uid 1000' \
  "$(FICUS_HOST_ROOT="$FLOOR_ROOT" floors_for 1000 57 system)" \
  "$(printf 'system.slice=%s\nuser-0.slice=%s\nuser-1000.slice=%s\nuser.slice=%s\nficus.slice=%s\nficus-box.slice=%s' \
    $((reserve_kb / 2 * 1024)) $((reserve_kb / 4 * 1024)) $((reserve_kb / 4 * 1024)) \
    $(( (56 * share_kb + 2 * (reserve_kb / 4)) * 1024 )) $((share_kb * 1024)) $((share_kb * 1024)))"
rm -rf "$FLOOR_ROOT"

# Pull prune_box_archives out of the script, with SUDO stubbed to nothing.
extract_prune() {
  awk '/^prune_box_archives\(\) \{/,/^}/' "${TARGET}"
}

setup_fixture() { # DIR
  local d=$1
  mkdir -p "$d"
  # Three retries of one box, plus a second box with a single archive.
  : >"$d/box_aaaaaaaaaaaa-1000.tar.gz"
  : >"$d/box_aaaaaaaaaaaa-2000.tar.gz"
  : >"$d/box_aaaaaaaaaaaa-3000.tar.gz"
  : >"$d/box_bbbbbbbbbbbb-1500.tar.gz"
  # Not ours: must survive untouched.
  : >"$d/unrelated.txt"
}

run_prune() { # DIR [RETENTION_DAYS]
  local d=$1 keep=${2:-14}
  # shellcheck disable=SC2034
  SUDO=() FICUS_ARCHIVE_DIR="$d" FICUS_ARCHIVE_RETENTION_DAYS="$keep" \
    bash -c "
      # No -u: bash 3.2 (macOS) treats \"\${SUDO[@]}\" on an EMPTY array as an
      # unbound variable, which the real script never hits because machine hosts
      # run bash 5. The function under test is what matters here, not the shell.
      set -eo pipefail
      SUDO=()
      FICUS_ARCHIVE_DIR='$d'
      FICUS_ARCHIVE_RETENTION_DAYS='$keep'
      $(extract_prune)
      prune_box_archives
    "
}

# --- supersede: one tarball per box -----------------------------------------
# Every retry of a box that cannot be removed writes ANOTHER full-size tarball.
# Three boxes doing that produced 240 tarballs and 42GB on a live machine host
# and filled its disk, which then made removal itself fail with ENOSPC.
TMP=$(mktemp -d)
setup_fixture "$TMP"
run_prune "$TMP"
expect_eq 'keeps exactly one tarball for the retried box' \
  "$(ls -1 "$TMP" | grep -c '^box_aaaaaaaaaaaa-')" '1'
expect_eq 'and it is the NEWEST one' \
  "$(ls -1 "$TMP" | grep '^box_aaaaaaaaaaaa-' || true)" 'box_aaaaaaaaaaaa-3000.tar.gz'
expect_eq 'a box with a single archive is left alone' \
  "$(ls -1 "$TMP" | grep -c '^box_bbbbbbbbbbbb-')" '1'
expect_eq 'unrelated files are never touched' \
  "$([[ -f "$TMP/unrelated.txt" ]] && echo present || echo gone)" 'present'
rm -rf "$TMP"

# --- age cap ----------------------------------------------------------------
TMP=$(mktemp -d)
setup_fixture "$TMP"
# `touch -d '30 days ago'` is GNU-only; BSD touch (macOS) needs an explicit
# stamp. python3 is present on both and this file must run on both.
old_stamp=$(python3 -c 'import time; print(time.strftime("%Y%m%d%H%M", time.localtime(time.time() - 30*86400)))')
touch -t "${old_stamp}" "$TMP/box_bbbbbbbbbbbb-1500.tar.gz"
run_prune "$TMP" 14
expect_eq 'an archive older than the retention window is removed' \
  "$(ls -1 "$TMP" | grep -c '^box_bbbbbbbbbbbb-' || true)" '0'
expect_eq 'a fresh archive survives the age cap' \
  "$(ls -1 "$TMP" | grep -c '^box_aaaaaaaaaaaa-')" '1'
rm -rf "$TMP"

# --- idempotence + empty dir ------------------------------------------------
TMP=$(mktemp -d)
setup_fixture "$TMP"
run_prune "$TMP"
before=$(ls -1 "$TMP" | wc -l | tr -d ' ')
run_prune "$TMP"
expect_eq 'a second prune changes nothing' "$(ls -1 "$TMP" | wc -l | tr -d ' ')" "$before"
rm -rf "$TMP"

TMP=$(mktemp -d)
prune_rc=0
run_prune "$TMP" || prune_rc=$?
expect_eq 'an empty archive dir is not an error' "${prune_rc}" '0'
rm -rf "$TMP"

# Housekeeping in front of a removal must never block the removal.
missing_rc=0
run_prune "/nonexistent/archive/dir" || missing_rc=$?
expect_eq 'a missing archive dir is not an error' "${missing_rc}" '0'

# --- provisioning against a fake systemd -------------------------------------
# Runs the real provision path with FICUS_HOST_ROOT pointing at a temp tree.
# Only the account and service managers are stubbed on PATH: systemctl records
# its argv and emulates enable/disable links, useradd/getent/id read and write
# a fake passwd, and install drops -o/-g so the run needs no real box user.
# Needs GNU coreutils (mv -T, find -printf), so a
# macOS run skips it; the Linux CI and the ubuntu:24.04 container run it.
if ! mv --version 2>/dev/null | grep -q GNU; then
  echo 'SKIP: provisioning harness (needs GNU coreutils)'
else
  BOX=box_aaaaaaaaaaaa
  # Every login-class session any harness run tried to open (see make_host).
  STUB_SESSIONS_LOG=$(mktemp)
  export STUB_SESSIONS_LOG

  shim() { # NAME BODY
    printf '#!/usr/bin/env bash\n%s\n' "$2" >"${R}/.shims/$1"
    chmod +x "${R}/.shims/$1"
  }

  make_host() {
    R=$(mktemp -d)
    mkdir -p "${R}/.shims" "${R}/etc/systemd/system" "${R}/usr/lib/systemd" "${R}/home" \
      "${R}/opt/ficus/bin" "${R}/var/lib/systemd/linger" "${R}/fakedb"
    : >"${R}/calls.log"
    # The kernel's reserved-ports list as /proc/sys shows it (empty by default).
    mkdir -p "${R}/proc/sys/net/ipv4"
    : >"${R}/proc/sys/net/ipv4/ip_local_reserved_ports"
    printf '#!/bin/sh\n' >"${R}/usr/lib/systemd/systemd-socket-proxyd"
    chmod +x "${R}/usr/lib/systemd/systemd-socket-proxyd"
    printf 'root:x:0:0:root:/root:/bin/bash\n' >"${R}/fakedb/passwd"
    # The account file the floor pool counts boxes in, and a calm host's PSI.
    mkdir -p "${R}/etc" "${R}/proc/pressure"
    ln -s ../fakedb/passwd "${R}/etc/passwd"
    printf 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n' \
      >"${R}/proc/pressure/memory"
    printf 'root:x:0:\nficus-browser:x:998:\n' >"${R}/fakedb/group"
    # run_as_box pins PATH for the box user; keep the shims first on it so the
    # docker tooling below is stubbed too (never the host's real setuptool).
    local keep_shims='a=(); for x in "$@"; do case "$x" in PATH=*) x="PATH=$STUB_R/.shims:${x#PATH=}" ;; esac; a+=("$x"); done; exec "${a[@]}"'
    # A login-class logind session for a box user is what wedged logind on
    # 2026-12-15. Every way of opening one from a host script is recorded in
    # STUB_SESSIONS_LOG and fails, so no test can pass through one: the
    # --machine=<user>@.host transport (systemd-run with PAMName=login), sudo
    # -i/--login, runuser -l and su (PAM stacks with pam_systemd), systemd-run
    # and machinectl. Plain sudo -u and runuser -u (no pam_systemd on Ubuntu
    # 24.04) set STUB_AS_USER, the account the fake systemctl --user runs as.
    local opens_session='echo "$(basename "$0") $*" >>"${STUB_SESSIONS_LOG:-$STUB_R/login-sessions.log}"; echo "$(basename "$0"): would open a logind session" >&2; exit 97'
    shim sudo "case \" \$* \" in *' -i '*|*' --login '*) ${opens_session} ;; esac; if [ \"\$1\" = -u ]; then export STUB_AS_USER=\"\$2\"; shift 2; fi; ${keep_shims}"
    shim runuser "[ \"\$1\" = -u ] && [ \"\$3\" = -- ] || { ${opens_session}; }; export STUB_AS_USER=\"\$2\"; shift 3; ${keep_shims}"
    shim su "${opens_session}"
    shim systemd-run "${opens_session}"
    shim machinectl "${opens_session}"
    shim getent 'grep -m1 "^$2:" "$STUB_R/fakedb/$1" || exit 2'
    shim id '
if [ "$1" = -u ] && [ $# -eq 1 ]; then echo "${STUB_CALLER_UID:-0}"; exit 0; fi
if [ "$1" = -un ] && [ -n "${STUB_CALLER_NAME:-}" ]; then echo "$STUB_CALLER_NAME"; exit 0; fi
if [ "$1" = -nG ]; then
  printf "%s" "$2"
  while IFS=: read -r group _ _ members; do
    case ",$members," in *",$2,"*) printf " %s" "$group" ;; esac
  done <"$STUB_R/fakedb/group"
  printf "\n"; exit 0
fi
if [ "$1" = -u ] && [ -n "${2:-}" ]; then l=$(grep -m1 "^$2:" "$STUB_R/fakedb/passwd") || exit 1; echo "$l" | cut -d: -f3; exit 0; fi
exec /usr/bin/id "$@"'
    shim useradd 'echo "useradd $*" >>"$STUB_R/calls.log"; u="${!#}"; echo "$u:x:1001:1001::$STUB_R/home/$u:/bin/bash" >>"$STUB_R/fakedb/passwd"; mkdir -p "$STUB_R/home/$u"'
    shim usermod '
echo "usermod $*" >>"$STUB_R/calls.log"
[ "$1" = -aG ] || exit 2
while IFS=: read -r group pass gid members; do
  if [ "$group" = "$2" ]; then
    case ",$members," in *",$3,"*) ;; *) members="${members:+$members,}$3" ;; esac
  fi
  printf "%s:%s:%s:%s\n" "$group" "$pass" "$gid" "$members"
done <"$STUB_R/fakedb/group" >"$STUB_R/fakedb/group.new"
mv "$STUB_R/fakedb/group.new" "$STUB_R/fakedb/group"'
    shim chown 'echo "chown $*" >>"$STUB_R/calls.log"'
    # Never the CI host's own journal.
    shim logger 'echo "logger $*" >>"$STUB_R/calls.log"'
    # Socket-failure diagnostics read these fixtures: who holds the port, and
    # what systemd logged for the socket.
    shim ss 'echo "ss $*" >>"$STUB_R/calls.log"; cat "$STUB_R/fakedb/port-holder" 2>/dev/null; exit 0'
    shim journalctl 'echo "journalctl $*" >>"$STUB_R/calls.log"; cat "$STUB_R/fakedb/journal" 2>/dev/null; exit 0'
    shim install 'a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; exec /usr/bin/install "${a[@]}"'
    shim git 'for a in "$@"; do d=$a; done; case " $* " in *" init "*) mkdir -p "$d/objects" ;; esac; exit 0'
    # Starting the box manager (PID 4001) fixes the /tmp it sees until it is
    # stopped: the bind source of its drop-in, else the shared directory.
    mkdir -p "${R}/tmp" "${R}/dev/shm" "${R}/run/lock" "${R}/proc/1/ns" "${R}/proc/sys/kernel/random"
    ln -s 'ipc:[1]' "${R}/proc/1/ns/ipc"
    echo boot-1 >"${R}/proc/sys/kernel/random/boot_id"
    # The throwaway unit gets every setting its file names, unless a
    # test makes systemd refuse them (it does not start) or ignore them.
    # Its PID is its own, as boxes provision at the same time.
    shim fake-check-pid 'echo "$((5000 + $(cksum <<<"$1" | cut -d" " -f1) % 1000000))"'
    shim fake-check-start '
unit="$STUB_R/run/systemd/system/$1"
[ -f "$unit" ] && [ ! -f "$STUB_R/fakedb/refuse-box-tmp" ] && [ ! -f "$STUB_R/fakedb/trial-breaks" ] || exit 1
[ ! -f "$STUB_R/fakedb/trial-timeout" ] || exit 124
p="$STUB_R/proc/$(fake-check-pid "$1")"; rm -rf "$p"; mkdir -p "$p/root/var" "$p/root/dev/shm" "$p/root/run/lock" "$p/ns"
ln -s "ipc:[2]" "$p/ns/ipc"
ln -s "$STUB_R$(sed -n "s|^BindPaths=\(.*\):/tmp$|\1|p" "$unit")" "$p/root/tmp"
ln -s "$STUB_R$(sed -n "s|^BindPaths=\(.*\):/var/tmp$|\1|p" "$unit")" "$p/root/var/tmp"
[ ! -f "$STUB_R/fakedb/ignore-shm" ] || { rmdir "$p/root/dev/shm"; ln -s "$STUB_R/dev/shm" "$p/root/dev/shm"; }
[ ! -f "$STUB_R/fakedb/trial-dies" ] || rm -rf "$p"'
    shim fake-manager-start '
rm -f "$STUB_R/fakedb/manager-pid"
# A start that times out after the fork: a new PID, not in its mounts yet.
if [ -f "$STUB_R/fakedb/manager-late" ] && ls "$STUB_R/etc/systemd/system/user@1001.service.d/50-ficus-box-tmp.conf" >/dev/null 2>&1; then
  id -nG "$1" >"$STUB_R/fakedb/manager-groups"
  mkdir -p "$STUB_R/proc/4003/root"; ln -sfn "$STUB_R/tmp" "$STUB_R/proc/4003/root/tmp"
  echo 4003 >"$STUB_R/fakedb/manager-pid"; exit 124
fi
if [ -f "$STUB_R/fakedb/manager-slow" ] && ls "$STUB_R/etc/systemd/system/user@1001.service.d/50-ficus-box-tmp.conf" >/dev/null 2>&1; then exit 124; fi
[ ! -f "$STUB_R/fakedb/manager-refuses" ] || ! ls "$STUB_R/etc/systemd/system/user@1001.service.d/50-ficus-box-tmp.conf" >/dev/null 2>&1 || exit 1
id -nG "$1" >"$STUB_R/fakedb/manager-groups"
echo "manager started" >>"$STUB_R/calls.log"
src=$(sed -n "s|^BindPaths=\(.*\):/tmp$|\1|p" "$STUB_R/etc/systemd/system/user@1001.service.d/"*.conf 2>/dev/null)
mkdir -p "$STUB_R/proc/4001/root"
ln -sfn "$STUB_R${src:-/tmp}" "$STUB_R/proc/4001/root/tmp"'
    shim loginctl '
echo "loginctl $*" >>"$STUB_R/calls.log"
case "$1" in
  enable-linger)
    touch "$STUB_R/var/lib/systemd/linger/$2"
    # A running manager retains its old supplementary groups until stopped.
    [ -f "$STUB_R/fakedb/manager-groups" ] || fake-manager-start "$2" ;;
  disable-linger) rm -f "$STUB_R/var/lib/systemd/linger/$2" ;;
esac
exit 0'
    shim systemctl '
echo "${STUB_RUN:-single}" >>"$STUB_R/interleave.log"
if [ "${STUB_RUN:-}" = holder ] && [ ! -e "$STUB_R/holder-entered" ]; then
  touch "$STUB_R/holder-entered"
  for _ in $(seq 1 500); do
    [ ! -e "$STUB_R/hold" ] && break
    sleep .01
  done
fi
echo "systemctl $*" >>"$STUB_R/calls.log"
dir="$STUB_R/etc/systemd/system"; verb=""; units=""; manager_args=(); reload_args=(); root_args=()
for a in "$@"; do
  case "$a" in
    --machine=*|-M)
      echo "systemctl $*" >>"${STUB_SESSIONS_LOG:-$STUB_R/login-sessions.log}"
      echo "systemctl: --machine would open a logind session" >&2; exit 97 ;;
    --user)
      # A real systemctl --user reaches the manager of the account it runs as,
      # through $XDG_RUNTIME_DIR/systemd/private, and only while it is running.
      u="${STUB_AS_USER:-}"; manager_args=(--user)
      line=$(grep -m1 "^$u:" "$STUB_R/fakedb/passwd") || { echo "systemctl --user: not running as a box user" >&2; exit 1; }
      [ "${XDG_RUNTIME_DIR:-}" = "/run/user/$(echo "$line" | cut -d: -f3)" ] || { echo "systemctl --user: \$XDG_RUNTIME_DIR not the box manager" >&2; exit 1; }
      [ -f "$STUB_R/fakedb/manager-groups" ] || { echo "Failed to connect to bus: No such file or directory" >&2; exit 1; }
      dir="$(echo "$line" | cut -d: -f6)/.config/systemd/user" ;;
    --no-reload) reload_args=(--no-reload) ;;
    --root=*) root_args=("$a") ;;
    -*) ;;
    *) if [ -z "$verb" ]; then verb=$a; else units="$units $a"; fi ;;
  esac
done
# PID1 answers one D-Bus call at a time, and none while it reloads: every
# call that reaches it holds pid1.lock until it is answered. --root edits the
# links client-side, --machine talks to a user manager, and --version asks
# nobody, so those never wait.
if [ -n "$verb" ] && [ -z "${manager_args[*]}" ] && [ -z "${root_args[*]}" ] && [ -z "${STUB_IN_PID1:-}" ]; then
  exec 9>>"$STUB_R/pid1.lock"
  flock 9
  export STUB_IN_PID1=1
fi
installs() { sed -n "s/^$1=//p" "$dir/$2" 2>/dev/null; }
case "$verb" in
  daemon-reload)
    # The concurrency test sees every PID1 reload start, and holds each one in
    # progress until it opens the gate.
    if [ -z "${manager_args[*]}" ] && [ -p "$STUB_R/events" ]; then echo reload-start >>"$STUB_R/events"; fi
    if [ -z "${manager_args[*]}" ] && [ -p "$STUB_R/reload-gate" ]; then read -r _ <"$STUB_R/reload-gate"; fi
    # A PID1 reload that does not finish in time: timeout(1) reports 124.
    if [ -z "${manager_args[*]}" ] && [ -f "$STUB_R/fakedb/reload-timeout" ]; then exit 124; fi
    if [ -z "${manager_args[*]}" ] && [ -d "$STUB_R/sys/fs/cgroup/user.slice/user-1001.slice" ]; then
      [ ! -f "$STUB_R/fakedb/fail-limits" ] || exit 91
      cg="$STUB_R/sys/fs/cgroup/user.slice/user-1001.slice"
      while IFS= read -r a; do
        case "$a" in
          MemoryHigh=*) echo "${a#*=}" >"$cg/memory.high" ;;
          MemoryMax=*) echo "${a#*=}" >"$cg/memory.max" ;;
          CPUQuota=*) n=${a#*=}; echo "$(( ${n%%%} * 1000 )) 100000" >"$cg/cpu.max" ;;
        esac
      done <"$STUB_R/etc/systemd/system/user-1001.slice.d/50-ficus-box.conf"
      for name in memory.max memory.high cpu.max; do
        if [ -f "$STUB_R/fakedb/$name" ]; then cat "$STUB_R/fakedb/$name" >"$cg/$name"; fi
      done
    fi
    if [ -n "${manager_args[*]}" ] && [ -f "$STUB_R/fakedb/fail-docker-reload" ]; then exit 92; fi
    # A user manager re-executing its bus drops the caller once: the reload
    # completed, but the client reports a transport error.
    if [ -n "${manager_args[*]}" ] && [ -f "$STUB_R/fakedb/flaky-docker-reload" ]; then
      rm -f "$STUB_R/fakedb/flaky-docker-reload"
      echo "Reload daemon failed: Transport endpoint is not connected" >&2
      exit 1
    fi ;;
  show)
    case " $* " in
      *" DropInPaths "*)
        unit="${!#}"
        if [ "$unit" = docker.service ] && [ -f "$dir/docker.service.d/override.conf" ]; then
          echo "DropInPaths=$dir/docker.service.d/override.conf"
        else
          echo "DropInPaths="
        fi
        # A reload that genuinely never ran leaves the manager reporting one pending.
        if [ -f "$STUB_R/fakedb/fail-docker-reload" ]; then echo NeedDaemonReload=yes; else echo NeedDaemonReload=no; fi
        exit 0 ;;
    esac
    # The user manager dropped the bus connection of this caller once (live
    # incident 2026-10-28): the readback itself is fine on the next attempt.
    if [ -n "${manager_args[*]}" ] && [ -f "$STUB_R/fakedb/flaky-readback" ]; then
      rm -f "$STUB_R/fakedb/flaky-readback"
      echo "Failed to get properties: Transport endpoint is not connected" >&2
      exit 1
    fi
    case " $* " in
      *" MainPID "*" user@1001.service "*) if [ -f "$STUB_R/fakedb/manager-groups" ]; then cat "$STUB_R/fakedb/manager-pid" 2>/dev/null || echo 4001; else echo 0; fi; exit 0 ;;
      # 226 is systemd saying it could not apply the mounts or namespaces.
      *" ExecMainStatus "*)
        code=0
        case "${!#}" in
          user@*) [ ! -f "$STUB_R/fakedb/manager-refuses" ] || code=226 ;;
          *) [ ! -f "$STUB_R/fakedb/refuse-box-tmp" ] || code=226; [ ! -f "$STUB_R/fakedb/trial-breaks" ] || code=1 ;;
        esac
        printf "ExecMainStatus=%s\nLoadState=loaded\n" "$code"; exit 0 ;;
      *" MainPID "*" ficus-box-tmp-check-"*) fake-check-pid "${!#}"; exit 0 ;;
      *" ControlGroup "*)
        unit="${!#}"
        case "$unit" in
          user-1001.slice) echo /user.slice/user-1001.slice ;;
          user@1001.service) cat "$STUB_R/fakedb/manager-cgroup" ;;
          ficus-docker.slice) cat "$STUB_R/fakedb/docker-slice-cgroup" ;;
          docker.service) cat "$STUB_R/fakedb/docker-cgroup" ;;
        esac
        exit 0 ;;
    esac
    [ ! -f "$STUB_R/fakedb/fail-readback" ] || exit 90
    [ ! -f "$STUB_R/fakedb/empty-readback" ] || exit 0
    u="${!#}"
    case " $* " in
      *" UnitFileState "*)
        if [ -L "$dir/sockets.target.wants/$u" ]; then echo enabled; else echo disabled; fi ;;
      *" ActiveState "*)
        if [ -f "$STUB_R/fakedb/active-$u" ]; then echo active; else echo inactive; fi ;;
    esac ;;
  list-units)
    # Active slices (fakedb/active-slices, one "unit load active sub" per line)
    # or not-found units, as the --state filter asks.
    case " $* " in
      *" --state=active "*) cat "$STUB_R/fakedb/active-slices" 2>/dev/null ;;
      *) cat "$STUB_R/fakedb/not-found-units" 2>/dev/null ;;
    esac ;;
  is-failed) exit 1 ;;
  is-active)
    case "$units" in *" user@1001.service"*) [ -f "$STUB_R/fakedb/manager-groups" ]; exit $? ;; esac ;;
  stop)
    # A stopped box slice is no longer active, and its cgroup goes with it.
    for u in $units; do
      case "$u" in ficus-box-box_*.slice)
        if [ -f "$STUB_R/fakedb/active-slices" ]; then
          grep -v "^$u " "$STUB_R/fakedb/active-slices" >"$STUB_R/fakedb/active-slices.new" || true
          mv "$STUB_R/fakedb/active-slices.new" "$STUB_R/fakedb/active-slices"
        fi
        rm -rf "$STUB_R/sys/fs/cgroup/ficus.slice/ficus-box.slice/$u" ;;
      esac
    done
    # What ends together with the box server, as a test describes it.
    case "$units" in *" ficus-sandbox-server.service"*) [ ! -f "$STUB_R/fakedb/on-server-stop" ] || . "$STUB_R/fakedb/on-server-stop" ;; esac
    case "$units" in *" docker.service"*) [ ! -f "$STUB_R/fakedb/fail-docker-stop" ] || exit 94 ;; esac
    case "$units" in *" docker.service"*) rm -f "$STUB_R/fakedb/active-docker.service" ;; esac
    case "$units" in *" user@1001.service"*)
      [ ! -f "$STUB_R/fakedb/fail-manager-stop" ] || exit 89
      rm -f "$STUB_R/fakedb/manager-groups" ;;
    esac ;;
  start|restart)
    # Starting the box user manager through PID1 (no logind session): it comes
    # up with the current supplementary groups of the account.
    case "$units" in " user@1001.service")
      [ -n "${manager_args[*]}" ] && exit 1
      [ -f "$STUB_R/fakedb/manager-groups" ] || fake-manager-start "$(grep -m1 ":x:1001:" "$STUB_R/fakedb/passwd" | cut -d: -f1)"
      exit $? ;;
      " ficus-box-tmp-check-"*) fake-check-start "${units# }"; exit $? ;;
    esac
    case "$units" in *" docker.service"*) [ ! -f "$STUB_R/fakedb/fail-docker-start" ] || exit 93 ;; esac
    [ ! -f "$STUB_R/fakedb/fail-start" ] || exit 86
    for u in $units; do
      [ -e "$dir/$u" ] || exit 1
      touch "$STUB_R/fakedb/active-$u"
    done ;;
  reenable) "$0" "${root_args[@]}" "${manager_args[@]}" "${reload_args[@]}" disable $units || exit $?; "$0" "${root_args[@]}" "${manager_args[@]}" "${reload_args[@]}" enable $units ;;
  enable) [ ! -f "$STUB_R/fakedb/fail-enable" ] || exit 87
    for u in $units; do [ -e "$dir/$u" ] || exit 1
      for t in $(installs WantedBy "$u"); do mkdir -p "$dir/$t.wants"; ln -sfn "$dir/$u" "$dir/$t.wants/$u"; done
      for al in $(installs Alias "$u"); do if [ -e "$dir/$al" ] && [ ! -L "$dir/$al" ]; then exit 1; fi; ln -sfn "$dir/$u" "$dir/$al"; done
    done ;;
  disable) [ ! -f "$STUB_R/fakedb/fail-disable" ] || exit 88
    for u in $units; do
      for l in "$dir"/*.wants/"$u"; do [ -L "$l" ] && rm -f "$l"; done
      for l in "$dir"/* "$dir"/*.wants/*; do
        [ -L "$l" ] || continue
        target=$(readlink "$l")
        if [ "$target" = "$dir/$u" ] || [ "$target" = "$u" ]; then rm "$l"; fi
      done
    done ;;
esac
exit 0'
  }

  # Rootless docker tooling, for --with-docker runs. The setuptool (re)writes the
  # user docker.service from fakedb/docker-exec, as a reinstall over a changed
  # template would; pgrep reports a stale `--iptables=false` dockerd only while
  # fakedb/stale-dockerd exists.
  docker_shims() {
    printf '/usr/bin/dockerd-rootless.sh --iptables=false\n' >"${R}/fakedb/docker-exec"
    shim dockerd-rootless-setuptool.sh '
echo "setuptool $*" >>"$STUB_R/calls.log"
# Match Docker 28.0.4 setuptool init/install_systemd config resolution.
d="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"; mkdir -p "$d"
printf "%s\n" "$HOME" "${XDG_CONFIG_HOME:-}" "${XDG_DATA_HOME:-}" "${XDG_CACHE_HOME:-}" "${DOCKER_CONFIG:-}" "${DOCKER_HOST:-}" "${DOCKER_CONTEXT-unset}" "${DOCKER_TLS-unset}" "${DOCKER_TLS_VERIFY-unset}" "${DOCKER_CERT_PATH-unset}" >"$STUB_R/fakedb/box-env"
printf "[Service]\nExecStart=%s\n[Install]\nWantedBy=default.target\n" "$(cat "$STUB_R/fakedb/docker-exec")" >"$d/docker.service"'
    shim pgrep 'echo "pgrep $*" >>"$STUB_R/calls.log"; [ -f "$STUB_R/fakedb/stale-dockerd" ]'
    local cg=/user.slice/user-1001.slice manager=/user.slice/user-1001.slice/user@1001.service
    mkdir -p "${R}/sys/fs/cgroup${manager}"
    echo 'cpu memory pids' >"${R}/sys/fs/cgroup/cgroup.controllers"
    echo max >"${R}/sys/fs/cgroup${cg}/memory.max"
    echo max >"${R}/sys/fs/cgroup${cg}/memory.high"
    echo 'max 100000' >"${R}/sys/fs/cgroup${cg}/cpu.max"
    echo "$manager" >"${R}/fakedb/manager-cgroup"
    echo "$manager/ficus.slice/ficus-docker.slice" >"${R}/fakedb/docker-slice-cgroup"
    echo "$manager/ficus.slice/ficus-docker.slice/docker.service" >"${R}/fakedb/docker-cgroup"
    echo 'systemd 2' >"${R}/fakedb/docker-info"
    shim docker 'echo "docker $*" >>"$STUB_R/calls.log"; cat "$STUB_R/fakedb/docker-info"'
    : >"${R}/subuid"
    : >"${R}/subgid"
  }

  provision() { # ARGS... → stdout of the run; rc in PROV_RC
    PROV_RC=0
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" \
      bash "${TARGET}" --unix-user "${BOX}" --port 20001 "$@" >"${R}/stdout.log" 2>"${R}/stderr.log" || PROV_RC=$?
  }

  host_snapshot() {
    (cd "${R}" && find . \( -path ./run/ficus-box-locks -o -path ./run/ficus-box-reload -o -path ./interleave.log -o -path ./calls.log -o -path ./stderr.log -o -path ./stdout.log -o -path ./.shims \) -prune -o -printf '%p %y %l %m\n' | sort
      find . \( -path ./run/ficus-box-locks -o -path ./run/ficus-box-reload -o -path ./interleave.log -o -path ./calls.log -o -path ./stderr.log -o -path ./stdout.log -o -path ./.shims \) -prune -o -type f -exec sha256sum {} + | sort -k2)
  }

  is_link_to() { [[ -L $1 && $(readlink "$1") == "$2" ]] && echo yes || echo no; }

  # Each invocation runs against owned fake services only; children are waited
  # before fixture removal. The first systemctl pauses the holder mid-provision.
  start_locked_provision() {
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" STUB_RUN="$1" \
      FICUS_BOX_LOCK_WAIT_SECONDS="${2:-3}" bash "${TARGET}" \
      --unix-user "${3:-${BOX}}" --port 20001 --sandbox-id squad_lock --with-docker \
      --subuid-file "${R}/subuid" --subgid-file "${R}/subgid" --memtotal-kb 8131584 --nproc 8 \
      >"${R}/$1.out" 2>"${R}/$1.err" &
    CHILD=$!
  }
  wait_holder() {
    for _ in $(seq 1 500); do
      [ -e "${R}/holder-entered" ] && return
      sleep .01
    done
    echo 'holder did not reach fake systemctl' >&2
    return 1
  }

  for wait_arg in '' -1 NaN --remove; do
    make_host
    provision --lock-wait-seconds "$wait_arg"
    expect_eq "lock wait argv: invalid '$wait_arg' refuses before privilege" "$PROV_RC" 2
    expect_eq 'lock wait argv: invalid input never reaches systemctl' "$(cat "${R}/calls.log")" ''
    expect_eq 'lock wait argv: invalid input creates no host lock' \
      "$([[ -e ${R}/run/ficus-box-locks ]] && echo yes || echo no)" no
    rm -rf "${R}"
  done

  make_host
  docker_shims
  provision --sandbox-id squad_lock --with-docker --subuid-file "${R}/subuid" --subgid-file "${R}/subgid" --memtotal-kb 8131584 --nproc 8
  : >"${R}/interleave.log"
  echo 9999999999999999999 >"${R}/run/ficus-box-locks/ficus-box-${BOX}.lock"
  touch "${R}/hold"
  start_locked_provision holder
  holder=$CHILD
  wait_holder
  expect_eq 'store cleanup lock: held for the whole provision' \
    "$(flock -x -n "${R}/run/ficus-nix-store.lock" echo free || echo held)" held
  # Longer than one whole provision on a loaded host; this case is about waiting.
  start_locked_provision waiter 20
  waiter=$CHILD
  sleep .15
  expect_eq 'full-run lock: waiter cannot reach systemctl while holder runs' \
    "$(grep -c '^waiter$' "${R}/interleave.log" || true)" 0
  rm "${R}/hold"
  holder_rc=0; wait "$holder" || holder_rc=$?
  waiter_rc=0; wait "$waiter" || waiter_rc=$?
  expect_eq 'full-run lock: holder succeeds' "$holder_rc" 0
  expect_eq 'full-run lock: waiter succeeds' "$waiter_rc" 0
  expect_eq 'full-run lock: systemctl traces do not interleave' \
    "$(uniq "${R}/interleave.log" | paste -sd, -)" holder,waiter
  rm -rf "${R}"

  make_host
  docker_shims
  provision --sandbox-id squad_lock --with-docker --subuid-file "${R}/subuid" --subgid-file "${R}/subgid" --memtotal-kb 8131584 --nproc 8
  : >"${R}/interleave.log"
  echo 9999999999999999999 >"${R}/run/ficus-box-locks/ficus-box-${BOX}.lock"
  touch "${R}/hold"
  start_locked_provision holder
  holder=$CHILD
  wait_holder
  start_locked_provision timeout 0.1
  waiter=$CHILD
  waiter_rc=0; wait "$waiter" || waiter_rc=$?
  expect_eq 'lock timeout: distinct temporary failure exit' "$waiter_rc" 73
  expect_eq 'lock timeout: names box and actual holder PID' \
    "$(grep -c "FICUS_BOX_LOCK_TIMEOUT.*${BOX}.*holder_pid=${holder} wait_seconds=" "${R}/timeout.err" || true)" 1
  expect_eq 'lock timeout: never calls systemctl or containment on holder' \
    "$(grep -c '^timeout$' "${R}/interleave.log" || true)" 0
  rm "${R}/hold"
  holder_rc=0; wait "$holder" || holder_rc=$?
  expect_eq 'lock timeout: owner still provisions successfully' "$holder_rc" 0
  expect_eq 'lock timeout: Docker remains active for holder' \
    "$([[ -f ${R}/fakedb/active-docker.service ]] && echo yes || echo no)" yes
  rm -rf "${R}"

  # Manual non-root entry must survive sudo env_reset. The shim refuses to
  # exec unless argv restores the fake root, so a regression cannot touch /run.
  for wait_source in env argv; do
    make_host
    shim sudo '
[ "$1" = env ] && [ "$2" = "FICUS_HOST_ROOT=$STUB_R" ] || exit 98
exec env -i PATH="$PATH" STUB_R="$STUB_R" "$@"'
    mkdir -p "${R}/run/ficus-box-locks"
    echo 4242 >"${R}/run/ficus-box-locks/ficus-box-${BOX}.lock"
    exec 7<>"${R}/run/ficus-box-locks/ficus-box-${BOX}.lock"
    flock -x 7
    wait_args=()
    env_wait=0.1
    if [ "$wait_source" = argv ]; then
      wait_args=(--lock-wait-seconds 0.1)
      env_wait=30
    fi
    reentry_rc=0
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" STUB_CALLER_UID=1001 \
      FICUS_BOX_LOCK_WAIT_SECONDS="$env_wait" timeout 3 bash "${TARGET}" \
      --unix-user "${BOX}" --port 20001 "${wait_args[@]}" \
      >"${R}/stdout.log" 2>"${R}/stderr.log" || reentry_rc=$?
    expect_eq "sudo env_reset ($wait_source): timeout survives re-entry" "$reentry_rc" 73
    expect_eq "sudo env_reset ($wait_source): preserves root, holder and effective wait" \
      "$(grep -Fc "holder_pid=4242 wait_seconds=0.1 lock=${R}/run/ficus-box-locks/ficus-box-${BOX}.lock" "${R}/stderr.log" || true)" 1
    expect_eq "sudo env_reset ($wait_source): no provisioning or containment" "$(cat "${R}/calls.log")" ''
    exec 7>&-
    rm -rf "${R}"
  done

  # A held lock for another account must not block this box. Acquire the actual
  # lock inode directly, with no fake systemd shared state between different UIDs.
  make_host
  mkdir -p "${R}/run/ficus-box-locks"
  exec 7>"${R}/run/ficus-box-locks/ficus-box-box_bbbbbbbbbbbb.lock"
  flock -x 7
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'different box lock: provisioning is independent' "$PROV_RC" 0
  exec 7>&-
  rm -rf "${R}"

  # The Nix store cleanup never deletes while a box is provisioned, and never
  # makes one wait for it to finish (docs/wiki/machines/nix-store-cleanup.md).
  make_host
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'store cleanup lock: nothing is stopped when no cleanup runs' \
    "$PROV_RC $(grep -c nix-store-cleanup "${R}/calls.log" || true)" '0 0'
  expect_eq 'store cleanup lock: free again after the provision' \
    "$(flock -x -n "${R}/run/ficus-nix-store.lock" echo free || echo held)" free
  : >"${R}/calls.log"
  (
    flock -x 7
    for _ in $(seq 1 500); do
      ! grep -q 'stop --no-block ficus-nix-store-cleanup.service' "${R}/calls.log" || exit 0
      sleep .02
    done
    exit 1
  ) 7>>"${R}/run/ficus-nix-store.lock" &
  cleanup_holder=$!
  for _ in $(seq 1 200); do
    flock -x -n "${R}/run/ficus-nix-store.lock" true || break
    sleep .01
  done
  provision --sandbox-id agent_x --unit-mode system
  holder_rc=0; wait "$cleanup_holder" || holder_rc=$?
  expect_eq 'store cleanup lock: a provision stops a running cleanup and continues' "$PROV_RC $holder_rc" '0 0'
  rm -rf "${R}"

  # Service ExecStartPre must not recursively wait for the owning provision.
  make_host
  provision --sandbox-id agent_x --unit-mode system
  exec 7>"${R}/run/ficus-box-locks/ficus-box-${BOX}.lock"
  flock -x 7
  prepare_rc=0
  PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" \
    STUB_CALLER_UID=1001 STUB_CALLER_NAME="${BOX}" FICUS_BOX_LOCK_WAIT_SECONDS=0.1 \
    bash "${TARGET}" --unix-user "${BOX}" --prepare-nix-cache \
    >"${R}/stdout.log" 2>"${R}/stderr.log" || prepare_rc=$?
  expect_eq 'cache preparation: unprivileged startup does not reacquire provision lock' "$prepare_rc" 0
  exec 7>&-
  rm -rf "${R}"

  make_host
  publish_rc=0
  PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" STUB_CALLER_UID=1001 \
    bash "${TARGET}" --sandbox-id devbox-prewarm-agent-synthetic --unix-user "${BOX}" --publish-nix-cache \
    >"${R}/stdout.log" 2>"${R}/stderr.log" || publish_rc=$?
  expect_eq 'cache publication: remains root-only without sudo elevation' "$publish_rc" 2
  expect_eq 'cache publication: non-root refusal creates no lock directory' \
    "$([[ -e ${R}/run/ficus-box-locks ]] && echo yes || echo no)" no
  expect_eq 'cache publication: non-root refusal touches no services' "$(cat "${R}/calls.log")" ''
  rm -rf "${R}"

  for operation in remove restore restore-stream; do
    make_host
    guard_args=(--unix-user root)
    case "$operation" in
      remove) guard_args+=(--remove) ;;
      restore) guard_args+=(--restore "${R}/absent.tar.gz") ;;
      restore-stream) guard_args+=(--restore-stream --codec gzip --state-dirs workspace --staging-id 00000000-0000-4000-8000-000000000000) ;;
    esac
    guard_rc=0
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" STUB_CALLER_UID=1001 \
      bash "${TARGET}" "${guard_args[@]}" >"${R}/stdout.log" 2>"${R}/stderr.log" || guard_rc=$?
    expect_eq "$operation guard: unsafe user refused without elevation" "$guard_rc" 2
    expect_eq "$operation guard: explicit refusal preserved" "$(grep -c 'refusing to.*non-box user' "${R}/stderr.log" || true)" 1
    expect_eq "$operation guard: no privileged lock mutation" "$([[ -e ${R}/run/ficus-box-locks ]] && echo yes || echo no)" no
    rm -rf "${R}"
  done

  # -- a fresh system-mode box ------------------------------------------------
  make_host
  provision --sandbox-id agent_x --unit-mode system
  S="${R}/etc/systemd/system"
  H="${R}/home/${BOX}"
  expect_eq 'fresh system box: provision succeeds' "${PROV_RC}" '0'
  expect_eq 'fresh system box: the uid is the only stdout line' "$(cat "${R}/stdout.log")" 'FICUS_BOX_UID=1001'
  expect_eq 'fresh system box: the socket is enabled under the Ficus name' \
    "$(is_link_to "${S}/sockets.target.wants/ficus-box-${BOX}.socket" "${S}/ficus-box-${BOX}.socket")" 'yes'
  expect_eq 'fresh system box: the server unit has no legacy Alias' \
    "$(grep -c '^Alias=' "${S}/ficus-box-${BOX}.service" || true)" '0'
  expect_eq 'fresh system box: the socket unit has no legacy Alias' \
    "$(grep -c '^Alias=' "${S}/ficus-box-${BOX}.socket" || true)" '0'
  expect_eq 'fresh system box: the unit runs from /opt/ficus with the root-only env copies' \
    "$(grep -c -e '^ExecStart=/opt/ficus/bin/bun /opt/ficus/server/server.js --service-cgroup$' \
      -e "^EnvironmentFile=-/var/lib/ficus/box-tmp/${BOX}/server.env$" -e '^Environment=FICUS_BROWSER_SOCK=/run/ficus-browser/sock$' \
      "${S}/ficus-box-${BOX}.service")" '3'
  expect_eq 'fresh system box: slice limits under the Ficus slice' \
    "$([[ -f ${S}/ficus-box-${BOX}.slice.d/50-ficus-box.conf ]] && echo yes || echo no)" 'yes'
  expect_eq 'fresh system box: root records the layout' "$(cat "${R}/var/lib/ficus/box-tmp/${BOX}/layout")" 'ficus'
  expect_eq 'fresh system box: host.env lands in ~/.ficus' "$([[ -f ${H}/.ficus/host.env ]] && echo yes || echo no)" 'yes'
  before=$(host_snapshot)
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'fresh system box: a second run succeeds' "${PROV_RC}" '0'
  expect_eq 'fresh system box: a second run changes nothing' "$(host_snapshot)" "${before}"
  rm -rf "${R}"

  # A full reprovision of a parked box must repair persistent enablement, and
  # must not print a success/UID marker if enable/start or readback fails.
  for mode in system user; do
    sandbox_id=agent_park
    [ "$mode" = system ] || sandbox_id=squad_park
    for failure in enable disable start readback empty-readback; do
      make_host
      case "$failure" in
        empty-readback) touch "${R}/fakedb/empty-readback" ;;
        *) touch "${R}/fakedb/fail-${failure}" ;;
      esac
      provision --sandbox-id "$sandbox_id" --unit-mode "$mode"
      expect_eq "$mode provision: $failure failure is not success" "$([[ $PROV_RC != 0 ]] && echo failed || echo success)" failed
      # Everything the box's own manager refuses names the box, the unit and why.
      case "$mode:$failure" in
        user:disable | user:start | user:readback)
          expect_eq "$mode provision: $failure failure names box, unit and reason" \
            "$(grep -cE "box ${BOX}: 'systemctl --user .*ficus-sandbox-server\\.(service|socket)' .* failed: exit [0-9]+: " "${R}/stderr.log" | sed 's/^[1-9][0-9]*$/yes/')" yes ;;
        user:enable)
          expect_eq "$mode provision: $failure failure names box, units and states" \
            "$(grep -c "readback failed for ${BOX}: .*\\.socket is 'disabled' (expected enabled)" "${R}/stderr.log")" 1 ;;
        *:empty-readback)
          expect_eq "$mode provision: $failure failure names box, units and states" \
            "$(grep -c "readback failed for ${BOX}: .*\\.service is '' (expected disabled), .*\\.socket is '' (expected enabled) and ''" "${R}/stderr.log")" 1 ;;
      esac
      # A box whose own manager fails still does not hold back the machine.
      expect_eq "$mode provision: $failure failure comes after the layout record" "$(cat "${R}/var/lib/ficus/box-tmp/${BOX}/layout" 2>&1)" ficus
      expect_eq "$mode provision: $failure failure emits no UID marker" "$(grep -c '^FICUS_BOX_UID=' "${R}/stdout.log" || true)" 0
      rm -rf "${R}"
    done
    if [ "$mode" = user ]; then
      # A transient bus disconnect on the enablement readback is retried through
      # the user-manager wrapper, not treated as a failed readback.
      make_host
      touch "${R}/fakedb/flaky-readback"
      provision --sandbox-id "$sandbox_id" --unit-mode "$mode"
      expect_eq 'user provision: transient readback disconnect still succeeds' "$PROV_RC" 0
      expect_eq 'user provision: transient readback disconnect was retried' \
        "$(grep -c "user manager bus disconnected during 'systemctl --user show'; retrying" "${R}/stderr.log" || true)" 1
      expect_eq 'user provision: transient readback disconnect emits the UID marker' \
        "$(grep -c '^FICUS_BOX_UID=' "${R}/stdout.log" || true)" 1
      rm -rf "${R}"
    fi
    make_host
    provision --sandbox-id "$sandbox_id" --unit-mode "$mode"
    if [ "$mode" = system ]; then
      units="${R}/etc/systemd/system"; socket="ficus-box-${BOX}.socket"
    else
      units="${R}/home/${BOX}/.config/systemd/user"; socket=ficus-sandbox-server.socket
    fi
    rm -f "$units/sockets.target.wants/$socket" "${R}/fakedb/active-$socket"
    printf 'preserve-auth\n' >"${R}/home/${BOX}/.ficus/server.env"
    provision --sandbox-id "$sandbox_id" --unit-mode "$mode"
    expect_eq "$mode reprovision: succeeds" "$PROV_RC" 0
    expect_eq "$mode reprovision: parked socket enabled again" "$(is_link_to "$units/sockets.target.wants/$socket" "$units/$socket")" yes
    expect_eq "$mode reprovision: preserves server.env" "$(cat "${R}/home/${BOX}/.ficus/server.env")" preserve-auth
    rm -rf "${R}"
  done

  # -- user mode ----------------------------------------------------------------
  make_host
  provision --sandbox-id squad_x --unit-mode user
  H="${R}/home/${BOX}"
  U="${H}/.config/systemd/user"
  expect_eq 'fresh user box: provision succeeds' "${PROV_RC}" '0'
  expect_eq 'fresh user box: ficus-sandbox-server.socket is enabled in the user manager' \
    "$(is_link_to "${U}/sockets.target.wants/ficus-sandbox-server.socket" "${U}/ficus-sandbox-server.socket")" 'yes'
  expect_eq 'fresh user box: the enable went to the box user manager' \
    "$(grep -c "^systemctl --user reenable --no-reload ficus-sandbox-server.socket$" "${R}/calls.log")" '1'
  expect_eq 'fresh user box: the socket was explicitly started by the box user manager' \
    "$(grep -c "^systemctl --user start ficus-sandbox-server.socket$" "${R}/calls.log")" '1'
  expect_eq 'fresh user box: its first manager inherits browser membership' \
    "$(grep -c -w ficus-browser "${R}/fakedb/manager-groups" || true)" '1'
  expect_eq 'fresh user box: no existing manager needs stopping' \
    "$(grep -c '^systemctl stop user@1001.service$' "${R}/calls.log" || true)" '0'
  rm -rf "${R}"

  # A canonical user-manager box created before the browser group existed
  # must refresh only that manager when the group later becomes available.
  make_host
  printf 'root:x:0:\n' >"${R}/fakedb/group"
  provision --sandbox-id squad_x --unit-mode user
  expect_eq 'pre-browser user box: provision succeeds' "$PROV_RC" 0
  H="${R}/home/${BOX}"
  mkdir -p "${H}/workspace"
  printf 'keep workspace\n' >"${H}/workspace/keep"
  printf 'preserve-auth\n' >"${H}/.ficus/server.env"
  printf 'ficus-browser:x:998:\n' >>"${R}/fakedb/group"
  : >"${R}/calls.log"
  touch "${R}/fakedb/fail-manager-stop"
  provision --sandbox-id squad_x --unit-mode user
  expect_eq 'manager stop failure: provision fails before group mutation' "$PROV_RC" 89
  expect_eq 'manager stop failure: no usermod occurred' \
    "$(grep -c '^usermod ' "${R}/calls.log" || true)" 0
  expect_eq 'manager stop failure: original manager groups remain' "$(cat "${R}/fakedb/manager-groups")" "$BOX"
  rm "${R}/fakedb/fail-manager-stop"
  : >"${R}/calls.log"
  provision --sandbox-id squad_x --unit-mode user
  expect_eq 'manager refresh: retry succeeds' "$PROV_RC" 0
  expect_eq 'manager refresh: only this manager stopped once' \
    "$(grep -c '^systemctl stop user@1001.service$' "${R}/calls.log" || true)" 1
  expect_eq 'manager refresh: group membership inherited' \
    "$(grep -c -w ficus-browser "${R}/fakedb/manager-groups" || true)" 1
  expect_eq 'manager refresh: workspace content preserved' "$(cat "${H}/workspace/keep")" 'keep workspace'
  expect_eq 'manager refresh: server env preserved' "$(cat "${H}/.ficus/server.env")" 'preserve-auth'
  : >"${R}/calls.log"
  provision --sandbox-id squad_x --unit-mode user
  expect_eq 'manager refresh: repeat succeeds' "$PROV_RC" 0
  expect_eq 'manager refresh: repeat does not stop the manager' \
    "$(grep -c '^systemctl stop user@1001.service$' "${R}/calls.log" || true)" 0
  expect_eq 'manager refresh: repeat does not add the group' \
    "$(grep -c '^usermod -aG ficus-browser ' "${R}/calls.log" || true)" 0
  rm -rf "${R}"

  # -- rootless docker ----------------------------------------------------------
  # A re-provision of a healthy box (spec/env drift) must not bounce dockerd:
  # that kills every running container, test databases included. It restarts
  # only when the launch config changed or the daemon still runs stale flags.
  docker_provision() {
    : >"${R}/calls.log"
    provision --sandbox-id squad_x --unit-mode user --with-docker \
      --subuid-file "${R}/subuid" --subgid-file "${R}/subgid" --memtotal-kb 8131584 --swaptotal-kb 0 --nproc 8
  }
  docker_verbs() { # VERB → how many times provisioning ran it on docker.service
    grep -c "^systemctl --user $1 docker.service$" "${R}/calls.log" || true
  }
  # sudo/runuser may preserve the caller's XDG/Docker config. Docker's real
  # setuptool uses XDG_CONFIG_HOME for its unit, independently of HOME:
  # https://github.com/moby/moby/blob/v28.0.4/contrib/dockerd-rootless-setuptool.sh
  make_host
  docker_shims
  mkdir -p "${R}/caller/config" "${R}/caller/docker"
  printf preserve >"${R}/caller/config/sentinel"
  printf preserve >"${R}/caller/docker/sentinel"
  XDG_CONFIG_HOME="${R}/caller/config" XDG_DATA_HOME="${R}/caller/data" \
    XDG_CACHE_HOME="${R}/caller/cache" DOCKER_CONFIG="${R}/caller/docker" \
    DOCKER_HOST=unix:///caller/docker.sock DOCKER_CONTEXT=caller-context \
    DOCKER_TLS=1 DOCKER_TLS_VERIFY=1 DOCKER_CERT_PATH="${R}/caller/certs" docker_provision
  expect_eq 'docker caller config: provision succeeds with poisoned caller config' "$PROV_RC" 0
  H="${R}/home/${BOX}"
  expect_eq 'docker caller config: unit belongs to box, not caller' \
    "$([[ -f ${H}/.config/systemd/user/docker.service ]] && echo yes || echo no)" yes
  expect_eq 'docker caller config: caller files untouched' \
    "$(find "${R}/caller" -type f | wc -l | tr -d ' ')" 2
  expect_eq 'docker caller config: all child config and endpoint paths are box-owned' \
    "$(cat "${R}/fakedb/box-env")" \
    "$(printf '%s\n' "$H" "$H/.config" "$H/.local/share" "$H/.cache" "$H/.docker" 'unix:///run/user/1001/docker.sock' unset unset unset unset)"
  rm -rf "${R}"

  make_host
  docker_shims
  docker_provision
  DU="${R}/home/${BOX}/.config/systemd/user"
  expect_eq 'docker first create: provision succeeds' "$PROV_RC" 0
  expect_eq 'docker first create: the setuptool ran' "$(grep -c '^setuptool install --skip-iptables$' "${R}/calls.log")" 1
  expect_eq 'docker first create: the drop-in strips --iptables=false' \
    "$(grep -E '^(\[Service\]|ExecStart=|Slice=|Delegate=)' "${DU}/docker.service.d/override.conf")" "$(printf '[Service]\nExecStart=\nExecStart=/usr/bin/dockerd-rootless.sh --exec-opt native.cgroupdriver=systemd --cgroup-parent=ficus-docker.slice\nSlice=ficus-docker.slice\nDelegate=yes')"
  expect_eq 'docker service environment: overrides inherited user-manager runtime/config paths' \
    "$(grep '^Environment=' "${DU}/docker.service.d/override.conf" || true)" \
    "$(printf '%s\n' "Environment=HOME=${R}/home/${BOX}" \
      'Environment=XDG_RUNTIME_DIR=/run/user/1001' \
      "Environment=XDG_CONFIG_HOME=${R}/home/${BOX}/.config" \
      "Environment=XDG_DATA_HOME=${R}/home/${BOX}/.local/share" \
      "Environment=XDG_CACHE_HOME=${R}/home/${BOX}/.cache" \
      "Environment=DOCKER_CONFIG=${R}/home/${BOX}/.docker" \
      'Environment=DOCKER_HOST=unix:///run/user/1001/docker.sock' \
      'Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus')"
  expect_eq 'docker service environment: removes inherited caller context/TLS selectors' \
    "$(grep '^UnsetEnvironment=' "${DU}/docker.service.d/override.conf" || true)" \
    'UnsetEnvironment=DOCKER_CONTEXT DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH'
  expect_eq 'docker first create: the daemon recovers a killed predecessor before it starts' \
    "$(grep '^ExecStartPre=' "${DU}/docker.service.d/override.conf" || true)" \
    "ExecStartPre=-/bin/bash /opt/ficus/bin/box-provision.sh --unix-user ${BOX} --recover-docker-state"
  expect_eq 'docker first create: docker.service is enabled' \
    "$(is_link_to "${DU}/default.target.wants/docker.service" "${DU}/docker.service")" yes
  expect_eq 'docker first create: the auto-started daemon is restarted onto the drop-in' "$(docker_verbs restart)" 1
  expect_eq 'docker first create: docker is running' "$([[ -f ${R}/fakedb/active-docker.service ]] && echo yes || echo no)" yes
  expect_eq 'docker first create: subuid range allocated' "$(grep -c "^${BOX}:" "${R}/subuid")" 1

  docker_provision
  expect_eq 'docker unchanged reprovision: succeeds' "$PROV_RC" 0
  expect_eq 'docker unchanged reprovision: does not restart docker' "$(docker_verbs restart)" 0
  expect_eq 'docker unchanged reprovision: only ensures it is started' "$(docker_verbs start)" 1
  expect_eq 'docker unchanged reprovision: checked for a stale daemon' "$(grep -c '^pgrep ' "${R}/calls.log")" 1

  rm "${R}/fakedb/active-docker.service"
  docker_provision
  expect_eq 'docker stopped + unchanged: no restart' "$(docker_verbs restart)" 0
  expect_eq 'docker stopped + unchanged: started again' "$([[ -f ${R}/fakedb/active-docker.service ]] && echo yes || echo no)" yes

  touch "${R}/fakedb/stale-dockerd"
  docker_provision
  expect_eq 'docker still on --iptables=false: restarted' "$(docker_verbs restart)" 1
  rm "${R}/fakedb/stale-dockerd"

  printf '/usr/bin/dockerd-rootless.sh --iptables=false --experimental\n' >"${R}/fakedb/docker-exec"
  docker_provision
  expect_eq 'docker unit changed: provision succeeds' "$PROV_RC" 0
  expect_eq 'docker unit changed: restarted' "$(docker_verbs restart)" 1
  expect_eq 'docker unit changed: drop-in follows the new unit' \
    "$(sed -n 3p "${DU}/docker.service.d/override.conf")" 'ExecStart=/usr/bin/dockerd-rootless.sh --experimental --exec-opt native.cgroupdriver=systemd --cgroup-parent=ficus-docker.slice'

  docker_provision
  expect_eq 'docker after a change: the next unchanged run does not restart' "$(docker_verbs restart)" 0

  rm "${DU}/docker.service.d/override.conf"
  docker_provision
  expect_eq 'docker drop-in lost: rewritten and restarted' "$(docker_verbs restart)" 1
  # Existing boxes with the old launcher converge once, without touching peers.
  printf '[Service]\nExecStart=\nExecStart=/usr/bin/dockerd-rootless.sh --experimental\n' >"${DU}/docker.service.d/override.conf"
  docker_provision
  expect_eq 'docker legacy drop-in: converges and restarts once' "$(docker_verbs restart)" 1
  # A box provisioned before the recovery hook existed gains it without a
  # bounce: it only runs at the next daemon start.
  sed -i '/^ExecStartPre=/d' "${DU}/docker.service.d/override.conf"
  docker_provision
  expect_eq 'docker recovery hook added: provision succeeds' "$PROV_RC" 0
  expect_eq 'docker recovery hook added: running daemon is not restarted' "$(docker_verbs restart)" 0
  expect_eq 'docker recovery hook added: hook is installed' \
    "$(grep -c '^ExecStartPre=.*--recover-docker-state$' "${DU}/docker.service.d/override.conf")" 1
  expect_eq 'docker recovery hook added: the manager reloads the drop-in' \
    "$(grep -c "^systemctl --user daemon-reload$" "${R}/calls.log" || true)" 2
  expect_eq 'docker containment: persistent cap reload precedes linger/autostart' \
    "$(grep -E '^systemctl daemon-reload$|^loginctl enable-linger|^setuptool' "${R}/calls.log" | head -n1)" \
    'systemctl daemon-reload'
  expect_eq 'docker containment: kernel CPU cap matches the owning box' \
    "$(cat "${R}/sys/fs/cgroup/user.slice/user-1001.slice/cpu.max")" '400000 100000'
  # 8131584 kB host: reserve 10%, MemoryMax 40%, MemoryHigh the 2.5 GiB floor,
  # the only box gets the full 256 MiB floor; this host has no swap.
  expect_eq 'docker squad: provision writes the host-scaled floor and caps' \
    "$(cat "${R}/etc/systemd/system/user-1001.slice.d/50-ficus-box.conf")" \
    "$(printf '[Slice]\nMemoryLow=%s\nMemoryHigh=%s\nMemoryMax=%s\nMemorySwapMax=0\nTasksMax=8192\nCPUQuota=400%%' \
      "$((256 * 1024 * 1024))" "$((2560 * 1024 * 1024))" "$((8131584 * 40 / 100 * 1024))")"
  # Model an already-provisioned slice still using the previous 45% soft cap.
  sed -i "s/^MemoryHigh=.*/MemoryHigh=$((8131584 * 45 / 100 * 1024))/" \
    "${R}/etc/systemd/system/user-1001.slice.d/50-ficus-box.conf"
  echo "$((8131584 * 45 / 100 * 1024))" >"${R}/sys/fs/cgroup/user.slice/user-1001.slice/memory.high"
  docker_provision
  expect_eq 'docker squad: reprovision converges the existing slice to the trimmed soft cap' \
    "$(cat "${R}/sys/fs/cgroup/user.slice/user-1001.slice/memory.high")" "$((2560 * 1024 * 1024))"
  expect_eq 'docker squad: changing only the memory cap does not restart Docker' "$(docker_verbs restart)" 0
  expect_eq 'docker containment: no global or peer service mutation' \
    "$(grep -c -E '^systemctl (stop|restart|set-property).*user@(1000|1002)|^systemctl (stop|restart) docker.service' "${R}/calls.log" || true)" 0
  # A transient "Transport endpoint is not connected" from the user manager's
  # daemon-reload is not a containment failure: the drop-in is loaded, so the
  # run must succeed without stopping or disabling Docker (live incident 2026-10-28).
  touch "${R}/fakedb/flaky-docker-reload"
  docker_provision
  expect_eq 'docker reload disconnect: provisioning succeeds' "$PROV_RC" 0
  # Two manager reloads per run (box unit, containment drop-in) plus the one
  # retry the wrapper makes after the disconnect; the drop-in is verified once.
  expect_eq 'docker reload disconnect: reload was retried' \
    "$(grep -c "^systemctl --user daemon-reload$" "${R}/calls.log" || true)" 3
  expect_eq 'docker reload disconnect: drop-in verified through the manager' \
    "$(grep -c "^systemctl --user show -p DropInPaths -p NeedDaemonReload docker.service$" "${R}/calls.log" || true)" 1
  expect_eq 'docker reload disconnect: no containment failure' \
    "$(grep -c 'Docker containment failed' "${R}/stderr.log" || true)" 0
  expect_eq 'docker reload disconnect: docker not stopped or disabled' \
    "$(( $(docker_verbs stop) + $(docker_verbs disable) ))" 0
  expect_eq 'docker reload disconnect: daemon still running' \
    "$([[ -f ${R}/fakedb/active-docker.service ]] && echo yes || echo no)" yes
  rm -rf "${R}"

  # -- rootless Docker recovery after a killed daemon -------------------------
  # docker.service's ExecStartPre, run as the box user, against real processes
  # standing in for container inits. /proc and the cgroup tree are fixtures
  # under FICUS_HOST_ROOT: each fake /proc/<pid>/stat links to the real one, so
  # a process that exits disappears from both.
  make_host
  RU=$(/usr/bin/id -u)
  H="${R}/home/${BOX}"
  printf '%s:x:%s:%s::%s:/bin/bash\n' "${BOX}" "${RU}" "${RU}" "${H}" >>"${R}/fakedb/passwd"
  ST="${R}/run/user/${RU}/docker/runtime-runc/moby"
  DATA="${H}/.local/share/docker"
  SCOPES="/user.slice/user-${RU}.slice/user@${RU}.service/ficus.slice/ficus-docker.slice"
  mkdir -p "${ST}" "${DATA}/volumes/db/_data" "${DATA}/image/overlay2" "${DATA}/containers"
  printf 'rows\n' >"${DATA}/volumes/db/_data/table"
  printf 'layers\n' >"${DATA}/image/overlay2/repositories.json"
  FIXTURE_PIDS=()
  cid() { printf '%s' "$1" | sha256sum | cut -c1-64; }
  spawn() { # BASH_BODY → pid of a detached process running it
    bash -c "$1" </dev/null >/dev/null 2>&1 &
    LAST_PID=$!
    # Not a job: the shell still reaps it, without a "Killed" notice.
    disown "${LAST_PID}"
    FIXTURE_PIDS+=("${LAST_PID}")
  }
  # NAME PID CGROUP [START_OFFSET] [STOP_SIGNAL]: a runc state dir for container
  # NAME whose init is PID, as runc records it, plus the init's fake /proc entry.
  # CGROUP gets an empty cgroup.procs: what the kernel shows once the payload
  # is gone (the fake processes are not really in these cgroups).
  container() {
    local id pid=$2 start
    id=$(cid "$1")
    mkdir -p "${ST}/${id}" "${R}/proc/${pid}" "${R}/sys/fs/cgroup$3" "${DATA}/containers/${id}"
    [ -e "${R}/sys/fs/cgroup$3/cgroup.procs" ] || : >"${R}/sys/fs/cgroup$3/cgroup.procs"
    ln -sfn "/proc/${pid}/stat" "${R}/proc/${pid}/stat"
    printf '0::%s\n' "$3" >"${R}/proc/${pid}/cgroup"
    start=$(awk '{ sub(/.*\) /, ""); print $20 }' "/proc/${pid}/stat" 2>/dev/null || echo 1)
    printf '{"id":"%s","init_process_pid":%s,"init_process_start":%s,"created":"2026-11-30T02:00:00Z"}' \
      "${id}" "${pid}" "$((start + ${4:-0}))" >"${ST}/${id}/state.json"
    printf '{"ID":"%s","Config":{"StopSignal":"%s"},"State":{"Running":true}}' \
      "${id}" "${5:-}" >"${DATA}/containers/${id}/config.v2.json"
  }
  alive() { # PID → yes while it runs (a zombie has exited)
    local st
    st=$(awk '{ sub(/.*\) /, ""); print $1 }' "/proc/$1/stat" 2>/dev/null) || st=''
    [ -n "${st}" ] && [ "${st}" != Z ] && echo yes || echo no
  }
  has_state() { [ -e "${ST}/$(cid "$1")" ] && echo yes || echo no; }
  recover() {
    RECOVER_RC=0
    : >"${R}/calls.log"
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" STUB_CALLER_UID="${RU}" \
      STUB_CALLER_NAME="${BOX}" FICUS_DOCKER_RECOVERY_GRACE_SECONDS=1 \
      bash "${TARGET}" --unix-user "${BOX}" --recover-docker-state \
      >"${R}/stdout.log" 2>"${R}/stderr.log" || RECOVER_RC=$?
  }
  data_snapshot() { (cd "${DATA}" && find . -type f -exec sha256sum {} + | sort -k2); }

  # An orphan that stops on SIGTERM, like most services.
  spawn 'trap "exit 0" TERM; while :; do sleep 0.05; done'
  polite=${LAST_PID}
  container polite "${polite}" "${SCOPES}/docker-$(cid polite).scope"
  # One that ignores SIGTERM and has to be killed.
  spawn 'trap "" TERM; while :; do sleep 0.05; done'
  stubborn=${LAST_PID}
  container stubborn "${stubborn}" "${SCOPES}/docker-$(cid stubborn).scope"
  # One whose image names its own stop signal (postgres uses SIGINT; a
  # background test process cannot trap SIGINT, so this uses SIGUSR1).
  spawn 'trap "" TERM; trap "exit 0" USR1; while :; do sleep 0.05; done'
  custom=${LAST_PID}
  container custom "${custom}" "${SCOPES}/docker-$(cid custom).scope" 0 SIGUSR1
  # A container that died with the daemon: only its state is left.
  spawn 'exit 0'
  dead=${LAST_PID}
  while [ "$(alive "${dead}")" = yes ]; do sleep 0.05; done
  container dead "${dead}" "${SCOPES}/docker-$(cid dead).scope"
  # The recorded PID now belongs to an unrelated process (start time differs).
  spawn 'trap "exit 0" TERM; while :; do sleep 0.05; done'
  reused=${LAST_PID}
  container reused "${reused}" "${SCOPES}/docker-$(cid reused).scope" 7
  # The recorded process is alive but not in that container's scope.
  spawn 'trap "exit 0" TERM; while :; do sleep 0.05; done'
  foreign=${LAST_PID}
  container foreign "${foreign}" "${SCOPES}/docker-$(cid other).scope"
  # Entries that are not a container's state dir are not ours.
  mkdir -p "${ST}/not-a-container" "${R}/elsewhere"
  printf 'keep\n' >"${R}/elsewhere/state.json"
  ln -s "${R}/elsewhere" "${ST}/$(cid linked)"
  before_data=$(data_snapshot)

  # A daemon of this box still running: nothing is touched.
  spawn 'trap "exit 0" TERM; while :; do sleep 0.05; done'
  daemon=${LAST_PID}
  mkdir -p "${R}/proc/${daemon}"
  printf 'dockerd\n' >"${R}/proc/${daemon}/comm"
  printf '%s\n' "${daemon}" >"${R}/run/user/${RU}/docker.pid"
  recover
  expect_eq 'docker recovery with a live daemon: exits cleanly' "${RECOVER_RC}" 0
  expect_eq 'docker recovery with a live daemon: no container is signalled' \
    "$(alive "${polite}") $(alive "${stubborn}") $(alive "${custom}")" 'yes yes yes'
  expect_eq 'docker recovery with a live daemon: all runtime state kept' \
    "$(has_state polite) $(has_state dead) $(has_state reused)" 'yes yes yes'
  expect_eq 'docker recovery with a live daemon: says why' \
    "$(grep -c "dockerd ${daemon} is still running" "${R}/stderr.log" || true)" 1

  # The daemon was killed: its pidfile names a dead process.
  kill "${daemon}" 2>/dev/null || true
  while [ "$(alive "${daemon}")" = yes ]; do sleep 0.05; done
  rm -rf "${R}/proc/${daemon}"
  recover
  expect_eq 'docker recovery: exits cleanly' "${RECOVER_RC}" 0
  expect_eq 'docker recovery: orphan stopped with SIGTERM' "$(alive "${polite}")" no
  expect_eq 'docker recovery: orphan ignoring SIGTERM is killed after the grace period' "$(alive "${stubborn}")" no
  expect_eq 'docker recovery: the whole scope is killed, not only its init' \
    "$(cat "${R}/sys/fs/cgroup${SCOPES}/docker-$(cid stubborn).scope/cgroup.kill" 2>/dev/null)" 1
  expect_eq 'docker recovery: orphan stopped with its configured stop signal' "$(alive "${custom}")" no
  expect_eq 'docker recovery: a configured stop signal is used, not SIGTERM' \
    "$(grep -c "$(cid custom | cut -c1-12) (init ${custom}, SIGUSR1)" "${R}/stderr.log" || true)" 1
  expect_eq 'docker recovery: a stopped orphan is not killed' \
    "$([ -e "${R}/sys/fs/cgroup${SCOPES}/docker-$(cid polite).scope/cgroup.kill" ] && echo yes || echo no)" no
  expect_eq 'docker recovery: a reused PID is never signalled' "$(alive "${reused}")" yes
  expect_eq 'docker recovery: a process outside the container scope is never signalled' "$(alive "${foreign}")" yes
  expect_eq 'docker recovery: stale state of stopped, dead and reused containers removed' \
    "$(has_state polite) $(has_state stubborn) $(has_state custom) $(has_state dead) $(has_state reused)" \
    'no no no no no'
  expect_eq 'docker recovery: state of a live process outside its scope is kept' "$(has_state foreign)" yes
  expect_eq 'docker recovery: unrelated entries and symlink targets untouched' \
    "$([ -d "${ST}/not-a-container" ] && [ -L "${ST}/$(cid linked)" ] && cat "${R}/elsewhere/state.json")" keep
  expect_eq 'docker recovery: images, volumes and container configs untouched' "$(data_snapshot)" "${before_data}"
  expect_eq 'docker recovery: starts nothing and calls no service manager' "$(cat "${R}/calls.log")" ''

  # A second run (the next restart) finds nothing more to do.
  recover
  expect_eq 'docker recovery rerun: exits cleanly' "${RECOVER_RC}" 0
  expect_eq 'docker recovery rerun: only the kept container is reported' \
    "$(grep -c 'docker recovery:' "${R}/stderr.log" || true)" 2
  for pid in "${FIXTURE_PIDS[@]}"; do kill -9 "${pid}" 2>/dev/null || true; done

  # A state.json that cannot be read or parsed says nothing about the init, so
  # the container's own scope decides: processes left there are stopped like
  # an orphan, and state goes only once that scope has no processes. NAME
  # STATE_JSON [STOP_SIGNAL]: a runc state dir with that raw content (none when
  # empty) and the container's config, with no scope yet.
  broken_state() {
    mkdir -p "${ST}/$(cid "$1")" "${DATA}/containers/$(cid "$1")"
    [ -z "$2" ] || printf '%s' "$2" >"${ST}/$(cid "$1")/state.json"
    printf '{"ID":"%s","Config":{"StopSignal":"%s"}}' \
      "$(cid "$1")" "${3:-}" >"${DATA}/containers/$(cid "$1")/config.v2.json"
  }
  scope_dir() { printf '%s' "${R}/sys/fs/cgroup${SCOPES}/docker-$(cid "$1").scope"; }
  # NAME CGROUP_NAME PID...: lists real processes in NAME's scope fixture, each
  # with a fake /proc/<pid>/cgroup naming CGROUP_NAME's scope.
  in_scope() {
    local name=$1 owner=$2 pid
    shift 2
    mkdir -p "$(scope_dir "${name}")"
    for pid in "$@"; do
      mkdir -p "${R}/proc/${pid}"
      printf '0::%s/docker-%s.scope\n' "${SCOPES}" "$(cid "${owner}")" >"${R}/proc/${pid}/cgroup"
      printf '%s\n' "${pid}" >>"$(scope_dir "${name}")/cgroup.procs"
    done
  }
  # SCOPE_DIR...: stands in for the kernel on these scope fixtures only. An
  # exited process leaves cgroup.procs, and cgroup.kill ends every listed one.
  fake_kernel() {
    local s p live
    set +e
    while :; do
      for s in "$@"; do
        if [ "$(cat "$s/cgroup.kill" 2>/dev/null)" = 1 ]; then
          while read -r p; do kill -9 "$p" 2>/dev/null; done <"$s/cgroup.procs"
        fi
        live=''
        while read -r p; do
          [ "$(alive "$p")" = no ] || live+="$p"$'\n'
        done <"$s/cgroup.procs"
        printf '%s' "${live}" >"$s/cgroup.procs.new" && mv "$s/cgroup.procs.new" "$s/cgroup.procs"
      done
      sleep 0.05
    done
  }
  # Processes the kernel cannot list for us: never signalled one by one, and
  # a scope whose cgroup.kill cannot be written is not stopped at all.
  broken_state populated '{"id":"truncat'
  mkdir -p "$(scope_dir populated)/cgroup.kill"
  printf '4242\n4243\n' >"$(scope_dir populated)/cgroup.procs"
  broken_state empty 'not json'
  mkdir -p "$(scope_dir empty)"
  : >"$(scope_dir empty)/cgroup.procs"
  broken_state noscope '{"init_process_pid":"garbage"}'
  broken_state nostatefile ''
  # A scope whose process list cannot be read cannot vouch for anything.
  broken_state unreadable '{}'
  mkdir -p "$(scope_dir unreadable)"
  # The same guard holds for a readable state whose init is gone.
  spawn 'exit 0'
  while [ "$(alive "${LAST_PID}")" = yes ]; do sleep 0.05; done
  container lingering "${LAST_PID}" "${SCOPES}/docker-$(cid lingering).scope"
  printf '4244\n' >"$(scope_dir lingering)/cgroup.procs"
  # A populated scope with an unparsable state.json, whose processes honour
  # the image's stop signal (SIGUSR1 here) but not SIGTERM.
  broken_state strayterm '{"init_process_pid":' SIGUSR1
  spawn 'trap "" TERM; trap "exit 0" USR1; while :; do sleep 0.05; done'
  strayterm1=${LAST_PID}
  spawn 'trap "" TERM; trap "exit 0" USR1; while :; do sleep 0.05; done'
  strayterm2=${LAST_PID}
  in_scope strayterm strayterm "${strayterm1}" "${strayterm2}"
  # A populated scope whose recorded init is dead, holding a process that
  # ignores the stop signal, so only cgroup.kill ends it.
  spawn 'exit 0'
  while [ "$(alive "${LAST_PID}")" = yes ]; do sleep 0.05; done
  container straykill "${LAST_PID}" "${SCOPES}/docker-$(cid straykill).scope"
  spawn 'trap "" TERM; while :; do sleep 0.05; done'
  straykill=${LAST_PID}
  in_scope straykill straykill "${straykill}"
  # A scope that refuses to empty: cgroup.kill is written but the (fake)
  # kernel never ends its process. Its list also names a process that has
  # since moved to another scope, which must not be signalled.
  broken_state refusing 'not json'
  spawn 'trap "" TERM; while :; do sleep 0.05; done'
  refusing=${LAST_PID}
  spawn 'trap "exit 0" TERM; while :; do sleep 0.05; done'
  moved=${LAST_PID}
  in_scope refusing refusing "${refusing}"
  in_scope refusing other "${moved}"
  ( fake_kernel "$(scope_dir strayterm)" "$(scope_dir straykill)" ) </dev/null >/dev/null 2>&1 &
  kernel=$!
  disown "${kernel}"
  recover
  kill -9 "${kernel}" 2>/dev/null || true
  expect_eq 'docker recovery, unreadable state: exits cleanly' "${RECOVER_RC}" 0
  expect_eq 'docker recovery, unreadable state: processes left in its scope get the stop signal' \
    "$(alive "${strayterm1}") $(alive "${strayterm2}")" 'no no'
  expect_eq 'docker recovery, unreadable state: a scope that stops in time is not killed' \
    "$([ -e "$(scope_dir strayterm)/cgroup.kill" ] && echo yes || echo no)" no
  expect_eq 'docker recovery, unreadable state: says it stops the scope with the configured signal' \
    "$(grep -c "$(cid strayterm | cut -c1-12) has no live init in its runtime state, but its scope still has processes; stopping them (SIGUSR1 to 2)" \
      "${R}/stderr.log" || true)" 1
  expect_eq 'docker recovery, unreadable state: removed once its stopped scope is empty' \
    "$(has_state strayterm)" no
  expect_eq 'docker recovery, dead init: a scope ignoring the stop signal is killed after the grace period' \
    "$(cat "$(scope_dir straykill)/cgroup.kill" 2>/dev/null) $(alive "${straykill}")" '1 no'
  expect_eq 'docker recovery, dead init: removed once its killed scope is empty' "$(has_state straykill)" no
  expect_eq 'docker recovery: a scope that refuses to empty is killed but its state kept' \
    "$(cat "$(scope_dir refusing)/cgroup.kill" 2>/dev/null) $(has_state refusing)" '1 yes'
  expect_eq 'docker recovery: says why it keeps a scope that refuses to empty' \
    "$(grep -c "$(cid refusing | cut -c1-12) has no live init in its runtime state, but 2 process(es) remain in its scope after it was stopped; keeping" \
      "${R}/stderr.log" || true)" 1
  expect_eq 'docker recovery: a process that left the scope is never signalled' "$(alive "${moved}")" yes
  expect_eq 'docker recovery, unreadable state: kept while processes remain in its scope' \
    "$(has_state populated)" yes
  expect_eq 'docker recovery, unreadable state: processes it cannot attribute are not signalled' \
    "$(grep -c "$(cid populated | cut -c1-12) has no live init in its runtime state, but its scope still has processes; stopping them (SIGTERM to 0)" \
      "${R}/stderr.log" || true)" 1
  expect_eq 'docker recovery, unreadable state: says why it cannot kill a scope' \
    "$(grep -c "cannot kill the scope of container $(cid populated | cut -c1-12): .*/cgroup.kill cannot be written" \
      "${R}/stderr.log" || true)" 1
  expect_eq 'docker recovery, unreadable state: says why it keeps a populated scope' \
    "$(grep -c "$(cid populated | cut -c1-12) has no live init in its runtime state, but 2 process(es) remain in its scope after it was stopped; keeping" \
      "${R}/stderr.log" || true)" 1
  for pid in "${FIXTURE_PIDS[@]}"; do kill -9 "${pid}" 2>/dev/null || true; done
  : >"$(scope_dir refusing)/cgroup.procs"
  expect_eq 'docker recovery, unreadable state: removed once its scope is empty' "$(has_state empty)" no
  expect_eq 'docker recovery, unreadable state: removed once its scope is gone' \
    "$(has_state noscope) $(has_state nostatefile)" 'no no'
  expect_eq 'docker recovery: a dead init'\''s state is kept while processes remain in its scope' \
    "$(has_state lingering)" yes
  expect_eq 'docker recovery, unreadable state: kept when its scope cannot be checked' \
    "$(has_state unreadable)" yes
  expect_eq 'docker recovery, unreadable state: says why it cannot check the scope' \
    "$(grep -c "$(cid unreadable | cut -c1-12) has no live init .*/cgroup.procs is unreadable); keeping" \
      "${R}/stderr.log" || true)" 1

  # Once the populated scope empties, the next run removes its state.
  : >"$(scope_dir populated)/cgroup.procs"
  recover
  expect_eq 'docker recovery, unreadable state: removed after its scope empties' \
    "${RECOVER_RC} $(has_state populated)" '0 no'

  # Without the box's ficus-docker.slice there is no scope to check at all.
  broken_state noslice 'not json'
  mv "${R}/sys/fs/cgroup${SCOPES}" "${R}/sys/fs/cgroup${SCOPES}.gone"
  recover
  expect_eq 'docker recovery, unreadable state: kept when the slice is missing' \
    "${RECOVER_RC} $(has_state noslice)" '0 yes'
  expect_eq 'docker recovery, unreadable state: says the slice is missing' \
    "$(grep -c "$(cid noslice | cut -c1-12) has no live init .*ficus-docker.slice is missing); keeping" \
      "${R}/stderr.log" || true)" 1
  mv "${R}/sys/fs/cgroup${SCOPES}.gone" "${R}/sys/fs/cgroup${SCOPES}"

  # Without any runtime state (a fresh box, or a clean stop) it is a no-op.
  rm -rf "${R}/run"
  recover
  expect_eq 'docker recovery without state: exits cleanly and silently' \
    "${RECOVER_RC} $(wc -c <"${R}/stderr.log" | tr -d ' ')" '0 0'
  rm -rf "${R}"

  # Negative cases exercise the real provision path against fake readbacks.
  # These do NOT prove kernel enforcement: no systemd, Docker or cgroup writes
  # outside this temporary host tree are allowed by the harness.
  for defect in manager-escape peer-prefix daemon-escape slice-escape no-v2 missing-cpu fail-limits unbounded-memory unbounded-cpu excess-memory excess-cpu wrong-driver wrong-version empty-manager docker-start-failure docker-reload-failure cleanup-failure missing-unit; do
    make_host
    docker_shims
    case "$defect" in
      manager-escape) echo /user.slice/user@1001.service >"${R}/fakedb/manager-cgroup" ;;
      peer-prefix) echo /user.slice/user-1001.slice-other/user@1001.service >"${R}/fakedb/manager-cgroup" ;;
      daemon-escape) echo /system.slice/docker.service >"${R}/fakedb/docker-cgroup" ;;
      slice-escape) echo /user.slice/user-1002.slice/user@1002.service/ficus.slice/ficus-docker.slice >"${R}/fakedb/docker-slice-cgroup" ;;
      no-v2) rm "${R}/sys/fs/cgroup/cgroup.controllers" ;;
      missing-cpu) echo memory >"${R}/sys/fs/cgroup/cgroup.controllers" ;;
      fail-limits) touch "${R}/fakedb/fail-limits" ;;
      unbounded-memory) echo max >"${R}/fakedb/memory.max" ;;
      unbounded-cpu) echo 'max 100000' >"${R}/fakedb/cpu.max" ;;
      excess-memory) echo 9999999999999 >"${R}/fakedb/memory.max" ;;
      excess-cpu) echo '500000 100000' >"${R}/fakedb/cpu.max" ;;
      wrong-version) echo 'systemd 1' >"${R}/fakedb/docker-info" ;;
      empty-manager) : >"${R}/fakedb/manager-cgroup" ;;
      cleanup-failure) echo 'none 2' >"${R}/fakedb/docker-info"; touch "${R}/fakedb/fail-docker-stop" ;;
      wrong-driver) echo 'none 2' >"${R}/fakedb/docker-info" ;;
      docker-start-failure) touch "${R}/fakedb/fail-docker-start" ;;
      docker-reload-failure) touch "${R}/fakedb/fail-docker-reload" ;;
      missing-unit) shim dockerd-rootless-setuptool.sh 'exit 1' ;;
    esac
    touch "${R}/fakedb/active-docker.service"
    docker_provision
    expect_eq "docker $defect: provisioning fails closed" "$([[ $PROV_RC != 0 ]] && echo yes || echo no)" yes
    expect_eq "docker $defect: no success UID marker" "$(cat "${R}/stdout.log")" ''
    # All containment failures stop only the owning user daemon, including an
    # already running daemon when installing the root-owned boundary failed.
    expect_eq "docker $defect: owning daemon stop attempted" "$(docker_verbs stop)" 1
    if [ "$defect" = cleanup-failure ]; then
      expect_eq 'docker cleanup failure: warns that containment remains unverified' \
        "$(grep -c 'WARNING.*Docker may still be running' "${R}/stderr.log" || true)" 1
    else
      expect_eq "docker $defect: existing daemon is no longer running" \
        "$([[ -f ${R}/fakedb/active-docker.service ]] && echo yes || echo no)" no
    fi
    expect_eq "docker $defect: actionable containment error" \
      "$(grep -c 'Docker containment failed' "${R}/stderr.log" || true)" 1
    rm -rf "${R}"
  done

  # -- memory protection: units, host floors, oomd, pressure ------------------------
  make_host
  docker_shims
  docker_provision
  expect_eq 'oomd: provision succeeds' "$PROV_RC" 0
  UNIT_FILE="${R}/home/${BOX}/.config/systemd/user/ficus-sandbox-server.service"
  expect_eq 'oomd: the server unit is delegated, runs in supervisor/, and is monitored at 50%' \
    "$(grep -E '^(Delegate|DelegateSubgroup|ManagedOOM[A-Za-z]*)=' "${UNIT_FILE}")" \
    "$(printf 'Delegate=yes\nDelegateSubgroup=supervisor\nManagedOOMMemoryPressure=kill\nManagedOOMMemoryPressureLimit=50%%')"
  expect_eq 'oomd: rootless Docker (dockerd and every container) is monitored too, root-owned' \
    "$(cat "${R}/etc/systemd/user/ficus-docker.slice.d/50-ficus-oomd.conf")" \
    "$(printf '[Slice]\nManagedOOMMemoryPressure=kill\nManagedOOMMemoryPressureLimit=50%%')"
  expect_eq 'host floors: system.slice is protected' \
    "$(cat "${R}/etc/systemd/system/system.slice.d/50-ficus-memory-floor.conf")" \
    "$(printf '[Slice]\nMemoryLow=%s' "$((8131584 * 10 / 100 / 2 * 1024))")"
  expect_eq 'host floors: the provisioning user (root) is protected' \
    "$(cat "${R}/etc/systemd/system/user-0.slice.d/50-ficus-memory-floor.conf")" \
    "$(printf '[Slice]\nMemoryLow=%s' "$((8131584 * 10 / 100 / 4 * 1024))")"
  expect_eq 'host floors: user.slice bounds the user-mode boxes plus root' \
    "$(cat "${R}/etc/systemd/system/user.slice.d/50-ficus-memory-floor.conf")" \
    "$(printf '[Slice]\nMemoryLow=%s' "$(( (256 * 1024 + 8131584 * 10 / 100 / 4) * 1024 ))")"
  # After the reload, so the run asks PID1 nothing before its reload ticket.
  expect_eq 'failed units: dead user managers are reset after the reload' \
    "$(grep -E "^systemctl (reset-failed|daemon-reload)" "${R}/calls.log" | head -n2 | paste -sd'|' -)" \
    'systemctl daemon-reload|systemctl reset-failed user@*.service user-runtime-dir@*.service'
  rm -rf "${R}"

  # A reload that times out while the HOST is under memory pressure is a
  # transient, named host condition (exit 69, Core retries), not a Docker
  # containment failure; Docker is left exactly as it was.
  make_host
  docker_shims
  docker_provision
  touch "${R}/fakedb/active-docker.service" "${R}/fakedb/reload-timeout"
  printf 'some avg10=97.10 avg60=88.00 avg300=60.00 total=1\nfull avg10=95.03 avg60=80.00 avg300=50.00 total=1\n' \
    >"${R}/proc/pressure/memory"
  docker_provision
  expect_eq 'pressure: exits with the host-pressure status' "$PROV_RC" 69
  expect_eq 'pressure: prints the marker with the PSI reading' \
    "$(grep -c "^box-provision.sh: FICUS_HOST_MEMORY_PRESSURE box=${BOX} some avg10=97.10 full avg10=95.03$" "${R}/stderr.log")" 1
  expect_eq 'pressure: names host memory pressure' \
    "$(grep -c 'host memory pressure: systemctl daemon-reload did not finish within 20s' "${R}/stderr.log")" 1
  expect_eq 'pressure: not reported as a containment failure' \
    "$(grep -c 'Docker containment failed' "${R}/stderr.log" || true)" 0
  expect_eq 'pressure: Docker is not stopped or disabled' "$(( $(docker_verbs stop) + $(docker_verbs disable) ))" 0
  expect_eq 'pressure: no success UID marker' "$(cat "${R}/stdout.log")" ''
  expect_eq 'pressure: linger untouched in the failed run' "$(grep -c '^loginctl enable-linger' "${R}/calls.log" || true)" 0
  # The same timeout on a calm host is still a containment failure.
  printf 'some avg10=0.50 avg60=0.10 avg300=0.00 total=1\nfull avg10=0.20 avg60=0.10 avg300=0.00 total=1\n' \
    >"${R}/proc/pressure/memory"
  docker_provision
  expect_eq 'no pressure: a reload timeout stays a terminal failure' "$PROV_RC" 1
  expect_eq 'no pressure: reported as a containment failure' \
    "$(grep -c 'Docker containment failed' "${R}/stderr.log")" 1
  expect_eq 'no pressure: no host-pressure marker' "$(grep -c FICUS_HOST_MEMORY_PRESSURE "${R}/stderr.log" || true)" 0
  # A host without PSI cannot prove pressure either.
  rm "${R}/proc/pressure/memory"
  docker_provision
  expect_eq 'no PSI: a reload timeout stays a terminal failure' "$PROV_RC" 1
  rm -rf "${R}"

  # A reload that FAILS (rather than timing out) under pressure is not blamed on it.
  make_host
  docker_shims
  touch "${R}/fakedb/fail-limits"
  printf 'some avg10=97.10 avg60=0 avg300=0 total=1\nfull avg10=95.03 avg60=0 avg300=0 total=1\n' \
    >"${R}/proc/pressure/memory"
  docker_provision
  expect_eq 'pressure + reload error: stays a containment failure' "$PROV_RC" 1
  expect_eq 'pressure + reload error: no host-pressure marker' "$(grep -c FICUS_HOST_MEMORY_PRESSURE "${R}/stderr.log" || true)" 0
  rm -rf "${R}"

  # Removal stops the box's user manager through systemd (never only SIGKILL)
  # and resets its units, so dead managers do not pile up as failed units.
  make_host
  provision --sandbox-id squad_x --unit-mode user
  shim pkill 'echo "pkill $*" >>"$STUB_R/calls.log"'
  shim pgrep 'exit 1'
  shim userdel 'echo "userdel $*" >>"$STUB_R/calls.log"; grep -v "^${!#}:" "$STUB_R/fakedb/passwd" >"$STUB_R/fakedb/passwd.new"; mv "$STUB_R/fakedb/passwd.new" "$STUB_R/fakedb/passwd"'
  : >"${R}/calls.log"
  PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" \
    bash "${TARGET}" --unix-user "${BOX}" --remove >"${R}/stdout.log" 2>"${R}/stderr.log" || PROV_RC=$?
  expect_eq 'remove: the user manager is stopped through systemd before any SIGKILL' \
    "$(grep -E '^(systemctl stop user@1001.service|pkill )' "${R}/calls.log" | head -n1)" 'systemctl stop user@1001.service'
  expect_eq 'remove: its units are reset after the account is gone' \
    "$(grep -E '^(userdel|systemctl reset-failed user@1001)' "${R}/calls.log" | cut -d' ' -f1-3 | paste -sd'|' -)" \
    'userdel -r box_aaaaaaaaaaaa|systemctl reset-failed user@1001.service'
  rm -rf "${R}"

  # Removal ends the box user's logind sessions and waits for them (and its
  # processes) to be gone before it archives or deletes anything. Deleting the
  # account under a session that was still closing wedged systemd-logind and
  # every new SSH login on the host (2026-12-15). A fake logind: list-sessions
  # prints fakedb/sessions; terminate-user clears that uid's sessions unless
  # fakedb/sticky-sessions exists; fakedb/logind-down makes list-sessions fail.
  logind_host() {
    make_host
    provision --sandbox-id squad_x --unit-mode user
    mkdir -p "${R}/run/systemd/system"
    printf '375496 1001 %s - - closing\n375500 1001 %s - - closing\n7 0 root - pts/0 active\n' "${BOX}" "${BOX}" \
      >"${R}/fakedb/sessions"
    shim loginctl '
echo "loginctl $*" >>"$STUB_R/calls.log"
case "$1" in
  list-sessions) [ ! -f "$STUB_R/fakedb/logind-down" ] || exit 1; cat "$STUB_R/fakedb/sessions" ;;
  terminate-user)
    [ -f "$STUB_R/fakedb/sticky-sessions" ] && exit 0
    awk -v uid="$2" "\$2 != uid" "$STUB_R/fakedb/sessions" >"$STUB_R/fakedb/sessions.new"
    mv "$STUB_R/fakedb/sessions.new" "$STUB_R/fakedb/sessions" ;;
esac
exit 0'
    shim pkill 'echo "pkill $*" >>"$STUB_R/calls.log"'
    shim pgrep 'echo "pgrep $*" >>"$STUB_R/calls.log"; [ -f "$STUB_R/fakedb/procs" ] && cat "$STUB_R/fakedb/procs"'
    shim userdel 'echo "userdel $*" >>"$STUB_R/calls.log"; grep -v "^${!#}:" "$STUB_R/fakedb/passwd" >"$STUB_R/fakedb/passwd.new"; mv "$STUB_R/fakedb/passwd.new" "$STUB_R/fakedb/passwd"'
    : >"${R}/calls.log"
  }
  session_remove_run() {
    PROV_RC=0
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" FICUS_BOX_SESSION_WAIT_SECONDS=1 \
      bash "${TARGET}" --unix-user "${BOX}" --remove >"${R}/stdout.log" 2>"${R}/stderr.log" || PROV_RC=$?
  }
  user_kept() { grep -q "^${BOX}:" "${R}/fakedb/passwd" && echo yes || echo no; }
  archives() { find "${R}/opt/ficus/archive" -name '*.tar.gz' 2>/dev/null | wc -l | tr -d ' '; }

  logind_host
  session_remove_run
  expect_eq 'sessions: removal succeeds once the sessions are gone' "$PROV_RC" 0
  # Once before the archive, and again right before the account goes.
  expect_eq 'sessions: terminate-user, then a session check, then userdel' \
    "$(grep -E '^(loginctl terminate-user 1001|loginctl list-sessions|userdel)' "${R}/calls.log" | cut -d' ' -f1-2 | uniq | paste -sd'|' -)" \
    'loginctl terminate-user|loginctl list-sessions|loginctl terminate-user|loginctl list-sessions|userdel -r'
  expect_eq 'sessions: processes are checked before userdel' \
    "$(grep -E '^(pgrep -u 1001|userdel)' "${R}/calls.log" | cut -d' ' -f1 | uniq | paste -sd'|' -)" 'pgrep|userdel'
  expect_eq "sessions: another user's session is left alone" "$(cut -d' ' -f1 "${R}/fakedb/sessions")" 7
  expect_eq 'sessions: removal opens no session of the box user (no --machine=<user>@.host call)' \
    "$(grep -c -- '--machine=' "${R}/calls.log" || true)" 0
  rm -rf "${R}"

  # A user-mode box with its user manager running (linger on) and sessions
  # still closing: the manager is stopped through PID1 first, then the
  # sessions are drained, then the box slice is stopped, then the account
  # goes. A user-mode box never has a ficus-box-<user>.slice, so that stop is
  # a no-op there; it matters for system-mode boxes (tested below).
  logind_host
  expect_eq 'live manager: the user manager runs before the removal' \
    "$([[ -f ${R}/fakedb/manager-groups && -e ${R}/var/lib/systemd/linger/${BOX} ]] && echo yes || echo no)" yes
  : >"${STUB_SESSIONS_LOG}.case"
  PROV_RC=0
  PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" FICUS_BOX_SESSION_WAIT_SECONDS=1 \
    STUB_SESSIONS_LOG="${STUB_SESSIONS_LOG}.case" \
    bash "${TARGET}" --unix-user "${BOX}" --remove >"${R}/stdout.log" 2>"${R}/stderr.log" || PROV_RC=$?
  expect_eq 'live manager: user-mode removal succeeds' "$PROV_RC" 0
  expect_eq 'live manager: linger off, manager stopped, sessions drained, slice stopped, account deleted, one reload' \
    "$(grep -E '^(loginctl disable-linger|systemctl stop user@1001\.service$|loginctl terminate-user 1001|loginctl list-sessions|systemctl stop ficus-box-'"${BOX}"'\.slice$|userdel|systemctl daemon-reload$)' "${R}/calls.log" | cut -d' ' -f1-2 | uniq | paste -sd'|' -)" \
    'loginctl disable-linger|systemctl stop|loginctl terminate-user|loginctl list-sessions|loginctl terminate-user|loginctl list-sessions|systemctl stop|userdel -r|systemctl daemon-reload'
  expect_eq 'live manager: the manager no longer runs' \
    "$([[ -f ${R}/fakedb/manager-groups ]] && echo yes || echo no)" no
  expect_eq 'live manager: removal never calls into the user manager' \
    "$(grep -c '^systemctl --user' "${R}/calls.log" || true)" 0
  expect_eq 'live manager: and opens no session' "$(cat "${STUB_SESSIONS_LOG}.case")" ''
  expect_eq 'live manager: no user-slice drop-in, unit or lock of the box remains' \
    "$(find "${R}/etc/systemd/system" "${R}/run/ficus-box-locks" \( -name 'user-1001.slice.d' -o -name "*${BOX}*" \) | wc -l)" 0
  rm -f "${STUB_SESSIONS_LOG}.case"
  rm -rf "${R}"

  # Sessions that outlive the bound: a specific failure, and nothing deleted.
  logind_host
  touch "${R}/fakedb/sticky-sessions"
  session_remove_run
  expect_eq 'sticky sessions: exits with the sessions-remain status' "$PROV_RC" 76
  expect_eq 'sticky sessions: no userdel' "$(grep -c '^userdel' "${R}/calls.log" || true)" 0
  expect_eq 'sticky sessions: the account is kept' "$(user_kept)" yes
  expect_eq 'sticky sessions: nothing is archived' "$(archives)" 0
  expect_eq 'sticky sessions: names the sessions that remain' \
    "$(grep -c "^box-provision.sh: FICUS_BOX_SESSIONS_REMAIN box=${BOX} uid=1001 sessions=375496,375500 processes=none wait_seconds=1$" "${R}/stderr.log")" 1
  # The removal is retryable: once logind lets the sessions go, the next run completes.
  rm "${R}/fakedb/sticky-sessions"
  : >"${R}/calls.log"
  session_remove_run
  expect_eq 'sticky sessions, retry: succeeds' "$PROV_RC" 0
  expect_eq 'sticky sessions, retry: the account is deleted' "$(user_kept)" no
  expect_eq 'sticky sessions, retry: exactly one archive' "$(archives)" 1
  rm -rf "${R}"

  # A process of the user that will not die blocks userdel the same way.
  logind_host
  echo 4242 >"${R}/fakedb/procs"
  session_remove_run
  expect_eq 'stuck process: exits with the sessions-remain status' "$PROV_RC" 76
  expect_eq 'stuck process: no userdel' "$(grep -c '^userdel' "${R}/calls.log" || true)" 0
  expect_eq 'stuck process: names it' "$(grep -c 'FICUS_BOX_SESSIONS_REMAIN .* sessions=none processes=4242 ' "${R}/stderr.log")" 1
  rm -rf "${R}"

  # logind that does not answer cannot confirm "no sessions": refuse too.
  logind_host
  touch "${R}/fakedb/logind-down"
  session_remove_run
  expect_eq 'logind down: exits with the sessions-remain status' "$PROV_RC" 76
  expect_eq 'logind down: no userdel' "$(grep -c '^userdel' "${R}/calls.log" || true)" 0
  expect_eq 'logind down: the account is kept' "$(user_kept)" yes
  rm -rf "${R}"

  # A session that appears while the home is being archived fails the SECOND
  # check, right before userdel: the account is kept, but the archive is already
  # written (prune_box_archives bounds those across retries).
  logind_host
  real_tar=$(command -v tar)
  shim tar "\"${real_tar}\" \"\$@\" || exit \$?
printf '375600 1001 ${BOX} - - closing\n' >>\"\$STUB_R/fakedb/sessions\"
touch \"\$STUB_R/fakedb/sticky-sessions\""
  session_remove_run
  expect_eq 'session during archive: exits with the sessions-remain status' "$PROV_RC" 76
  expect_eq 'session during archive: checked before the archive and again before userdel' \
    "$(grep -E '^(loginctl terminate-user 1001|loginctl list-sessions|userdel)' "${R}/calls.log" | cut -d' ' -f1-2 | uniq | paste -sd'|' -)" \
    'loginctl terminate-user|loginctl list-sessions|loginctl terminate-user|loginctl list-sessions'
  expect_eq 'session during archive: no userdel' "$(grep -c '^userdel' "${R}/calls.log" || true)" 0
  expect_eq 'session during archive: the account is kept' "$(user_kept)" yes
  expect_eq 'session during archive: the archive written before the check stays' "$(archives)" 1
  expect_eq 'session during archive: names the session that appeared' \
    "$(grep -c "FICUS_BOX_SESSIONS_REMAIN box=${BOX} uid=1001 sessions=375600 " "${R}/stderr.log")" 1
  rm -rf "${R}"

  # -- the box user manager is reached without a logind session ----------------
  # sysu starts user@<uid>.service through PID1 (a no-op when it runs, a wait
  # while it starts) and then runs `systemctl --user` as the box user with
  # runuser. The fake systemctl --user answers only for the box account, with
  # its /run/user/<uid>, while the fake manager runs; every session-opening
  # path fails into STUB_SESSIONS_LOG.
  first_user_manager_call() {
    grep -E '^systemctl (--user |start user@1001\.service$)' "${R}/calls.log" | head -n1
  }
  # Provisioning always runs as root (a non-root caller re-enters through sudo
  # first), so this one run covers every sysu call of a user-mode Docker box.
  make_host
  docker_shims
  : >"${STUB_SESSIONS_LOG}.case"
  PROV_RC=0
  PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" STUB_SESSIONS_LOG="${STUB_SESSIONS_LOG}.case" \
    bash "${TARGET}" --unix-user "${BOX}" --port 20001 --sandbox-id squad_nosession --unit-mode user --with-docker \
    --subuid-file "${R}/subuid" --subgid-file "${R}/subgid" --memtotal-kb 8131584 --nproc 8 \
    >"${R}/stdout.log" 2>"${R}/stderr.log" || PROV_RC=$?
  expect_eq 'no session: user-mode Docker provision succeeds' "$PROV_RC" 0
  expect_eq 'no session: no session-opening call' "$(cat "${STUB_SESSIONS_LOG}.case")" ''
  expect_eq 'no session: the manager is started before the first call into it' \
    "$(first_user_manager_call)" 'systemctl start user@1001.service'
  expect_eq 'no session: every call into the box manager follows a start of it' \
    "$(awk '/^systemctl start user@1001\.service$/ { started = 1; next }
      /^systemctl --user / {
        if (nested > 0) { nested--; next }  # the fake reenable runs disable and enable itself
        if (!started) bad++
        started = 0
        if (/ reenable /) nested = 2
      }
      END { print bad + 0 }' "${R}/calls.log")" 0
  expect_eq 'no session: Docker and the socket were started in the box manager' \
    "$(grep -cE '^systemctl --user (start|restart) (docker\.service|ficus-sandbox-server\.socket)$' "${R}/calls.log")" 2
  rm -f "${STUB_SESSIONS_LOG}.case"
  rm -rf "${R}"

  # Converting a user-mode box whose manager is down (or still starting) to the
  # system unit: sysu brings the manager up to stop and disable the old units,
  # and the conversion stops it again, since no session or linger owns it.
  make_host
  provision --sandbox-id squad_convert --unit-mode user
  expect_eq 'conversion: user-mode provision succeeds' "$PROV_RC" 0
  rm -f "${R}/fakedb/manager-groups"
  : >"${R}/calls.log"
  provision --sandbox-id squad_convert --unit-mode system
  expect_eq 'conversion: system-mode provision succeeds' "$PROV_RC" 0
  expect_eq 'conversion: the stopped manager is started before the old units are stopped' \
    "$(first_user_manager_call)" 'systemctl start user@1001.service'
  expect_eq 'conversion: the old socket was disabled in the box manager' \
    "$([[ -L ${R}/home/${BOX}/.config/systemd/user/sockets.target.wants/ficus-sandbox-server.socket ]] && echo yes || echo no)" no
  expect_eq 'conversion: the manager is stopped after the last call into it' \
    "$(grep -E '^systemctl (--user |stop user@1001\.service$)' "${R}/calls.log" | tail -n1)" 'systemctl stop user@1001.service'
  expect_eq 'conversion: no user manager is left running' \
    "$([[ -f ${R}/fakedb/manager-groups ]] && echo yes || echo no)" no
  rm -rf "${R}"

  # -- one PID1 reload per provision and per removal ---------------------------
  # `systemctl daemon-reload` stalls every new SSH login on the host while PID1
  # re-reads its units (8-10s on the 2026-12-15 incident host, four per
  # system-mode provision). Count the explicit reloads, and make sure no
  # enable/disable/reenable reloads implicitly (only --no-reload skips that).
  pid1_reloads() { grep -c '^systemctl daemon-reload$' "${R}/calls.log" || true; }
  user_reloads() { grep -c "^systemctl --user daemon-reload$" "${R}/calls.log" || true; }
  implicit_reloads() { # enable/disable/reenable calls that would reload a manager
    grep -E '^systemctl .*(^| )(enable|disable|reenable)( |$)' "${R}/calls.log" | grep -vc -- '--no-reload' || true
  }
  remove_run() {
    shim pkill 'echo "pkill $*" >>"$STUB_R/calls.log"'
    shim pgrep 'exit 1'
    shim userdel 'echo "userdel $*" >>"$STUB_R/calls.log"; grep -v "^${!#}:" "$STUB_R/fakedb/passwd" >"$STUB_R/fakedb/passwd.new"; mv "$STUB_R/fakedb/passwd.new" "$STUB_R/fakedb/passwd"'
    PROV_RC=0
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" \
      bash "${TARGET}" --unix-user "${1:-${BOX}}" --remove >"${R}/stdout.log" 2>"${R}/stderr.log" || PROV_RC=$?
  }

  for mode in system user; do
    sandbox_id=agent_reload
    [ "$mode" = system ] || sandbox_id=squad_reload
    make_host
    provision --sandbox-id "$sandbox_id" --unit-mode "$mode"
    expect_eq "reload count: fresh $mode provision succeeds" "$PROV_RC" 0
    expect_eq "reload count: fresh $mode provision reloads PID1 once" "$(pid1_reloads)" 1
    expect_eq "reload count: fresh $mode provision has no implicit reloads" "$(implicit_reloads)" 0
    # Concurrent provisions coalesce only if none asks PID1 anything before
    # its reload ticket: PID1 answers nothing while another reload runs. That
    # includes the start of the box user manager that every call into it makes
    # first: in user mode none happens before the reload.
    expect_eq "reload count: fresh $mode provision asks PID1 nothing before its reload" \
      "$(sed '/^systemctl daemon-reload$/q' "${R}/calls.log" | grep '^systemctl ' |
        grep -v -e ' --root=' -e '^systemctl --version$' -e '^systemctl daemon-reload$' || true)" ''
    if [ "$mode" = system ]; then
      expect_eq 'reload count: fresh system provision never reloads a user manager' "$(user_reloads)" 0
      expect_eq 'reload count: system enablement links are written client-side' \
        "$(grep -E '^systemctl .*(enable|disable)' "${R}/calls.log" | grep -vc -- " --root=${R} " || true)" 0
      expect_eq 'reload count: system enablement links are written before the one reload' \
        "$(grep -E "^systemctl (--root=${R} reenable|daemon-reload)" "${R}/calls.log" | sed 's/ --root=[^ ]*//' | cut -d' ' -f2 | paste -sd'|' -)" \
        'reenable|daemon-reload'
    else
      expect_eq 'reload count: fresh user provision reloads its own manager once' "$(user_reloads)" 1
      expect_eq 'reload count: user enablement links are written before its manager reload' \
        "$(grep -E "^systemctl --user (reenable|daemon-reload)" "${R}/calls.log" | cut -d' ' -f3 | paste -sd'|' -)" \
        'reenable|daemon-reload'
    fi
    expect_eq "reload count: fresh $mode box socket readback still passes" \
      "$(grep -c '^FICUS_BOX_UID=1001$' "${R}/stdout.log")" 1
    : >"${R}/calls.log"
    provision --sandbox-id "$sandbox_id" --unit-mode "$mode"
    expect_eq "reload count: $mode reprovision reloads PID1 once" "$(pid1_reloads)" 1
    expect_eq "reload count: $mode reprovision has no implicit reloads" "$(implicit_reloads)" 0
    : >"${R}/calls.log"
    remove_run
    expect_eq "reload count: $mode removal succeeds" "$PROV_RC" 0
    expect_eq "reload count: $mode removal reloads PID1 once" "$(pid1_reloads)" 1
    expect_eq "reload count: $mode removal has no implicit reloads" "$(implicit_reloads)" 0
    expect_eq "reload count: $mode removal disables the system units client-side" \
      "$(grep -c "^systemctl --root=${R} disable --no-reload ficus-box-${BOX}.socket ficus-box-${BOX}.service$" "${R}/calls.log")" 1
    expect_eq "reload count: $mode removal reloads after userdel" \
      "$(grep -E '^(userdel|systemctl daemon-reload)' "${R}/calls.log" | cut -d' ' -f1-2 | paste -sd'|' -)" \
      'userdel -r|systemctl daemon-reload'
    rm -rf "${R}"
  done

  # Switching modes tears the other layout down with the same single reload.
  make_host
  provision --sandbox-id squad_x --unit-mode user
  : >"${R}/calls.log"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'reload count: user to system switch succeeds' "$PROV_RC" 0
  expect_eq 'reload count: user to system switch reloads PID1 once' "$(pid1_reloads)" 1
  : >"${R}/calls.log"
  provision --sandbox-id squad_x --unit-mode user
  expect_eq 'reload count: system to user switch reloads PID1 once' "$(pid1_reloads)" 1
  expect_eq 'reload count: system to user switch has no implicit reloads' "$(implicit_reloads)" 0
  rm -rf "${R}"

  # A docker box: still one PID1 reload; its manager reloads for the unit and
  # for the Docker containment drop-in.
  make_host
  docker_shims
  provision --sandbox-id squad_x --unit-mode user --with-docker --subuid-file "${R}/subuid" \
    --subgid-file "${R}/subgid" --memtotal-kb 8131584 --nproc 8
  expect_eq 'reload count: docker provision succeeds' "$PROV_RC" 0
  expect_eq 'reload count: docker provision reloads PID1 once' "$(pid1_reloads)" 1
  rm -rf "${R}"

  # -- concurrent provisions coalesce their reloads ------------------------------
  # The stub's PID1 answers one call at a time and none while it reloads, as
  # systemd does. Box A's reload is held in progress while five more provisions
  # start. None of them may need PID1 before its reload ticket, so all five
  # ticket during A's reload, and the next reload covers them all: six
  # provisions cost two reloads. (On systemd 255 they cost six while the
  # enablement links still went through PID1: each run then took its ticket
  # only after the reload in progress, and every run reloaded on its own.)
  #
  # Every step waits for an event the runs report through a FIFO, never for
  # time: the flock shim reports each run reaching the host reload lock (its
  # ticket is taken by then), and the stub reports each PID1 reload starting,
  # then holds it until the test opens the gate. The reload timeout and the
  # reload lock bound are lifted for these runs (both are tested on their own),
  # so no outcome depends on how fast the machine is. The read guard only turns
  # a deadlock into a failure instead of a hung job.
  make_host
  # The accounts exist already: the fake account files are not safe for
  # concurrent writers, the provisioning path under test is.
  printf 'root:x:0:\n' >"${R}/fakedb/group"
  conc_boxes=()
  for b in a b c d e f; do
    u="box_${b}${b}${b}${b}${b}${b}${b}${b}${b}${b}${b}${b}"
    conc_boxes+=("$u")
    mkdir -p "${R}/home/${u}"
    printf '%s:x:1001:1001::%s:/bin/bash\n' "$u" "${R}/home/${u}" >>"${R}/fakedb/passwd"
  done
  shim flock "case \" \$* \" in *' 203 '*) echo reload-lock >>\"\$STUB_R/events\" ;; esac; exec $(command -v flock) \"\$@\""
  # timeout(1) without the deadline: drop its options and duration.
  shim timeout 'while [ $# -gt 0 ]; do case "$1" in -*) shift ;; *) shift; break ;; esac; done; exec "$@"'
  mkfifo "${R}/events" "${R}/reload-gate"
  exec 8<>"${R}/events"
  conc_pids=()
  conc_run() { # USER SANDBOX
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" FICUS_DAEMON_RELOAD_LOCK_WAIT_SECONDS=3600 \
      setsid bash "${TARGET}" --unix-user "$1" --port 20001 --sandbox-id "$2" --unit-mode system \
      >"${R}/$1.out" 2>"${R}/$1.err" &
    conc_pids+=("$!")
  }
  next_event() { # → conc_event
    conc_event=''
    read -r -t 120 -u 8 conc_event || conc_event='nothing (deadlock)'
  }
  coalesce_scenario() {
    local seen i
    conc_run "${conc_boxes[0]}" agent_a
    next_event; seen=$conc_event; next_event; seen="${seen} ${conc_event}"
    expect_eq 'coalesce: A takes its ticket and starts reloading' "$seen" 'reload-lock reload-start'
    [ "$seen" = 'reload-lock reload-start' ] || return 1
    for i in 1 2 3 4 5; do conc_run "${conc_boxes[$i]}" "agent_$i"; done
    seen=''
    for i in 1 2 3 4 5; do next_event; seen="${seen}${seen:+ }${conc_event}"; done
    expect_eq 'coalesce: the other five reach the reload lock while PID1 is busy reloading for A' \
      "$seen" 'reload-lock reload-lock reload-lock reload-lock reload-lock'
    [ "$seen" = 'reload-lock reload-lock reload-lock reload-lock reload-lock' ] || return 1
    expect_eq 'coalesce: all six tickets are taken during that reload' "$(cat "${R}/run/ficus-box-reload/requested")" 6
    expect_eq 'coalesce: only A has reloaded so far' "$(pid1_reloads)" 1
    # A's reload finishes; one waiting run reloads for all five.
    echo go >"${R}/reload-gate"
    next_event
    expect_eq 'coalesce: one more reload starts' "$conc_event" reload-start
    [ "$conc_event" = reload-start ] || return 1
    # The last one held: any further reload would run straight through.
    exec 7>"${R}/reload-gate"
    rm "${R}/reload-gate"
    echo go >&7
    exec 7>&-
  }
  if coalesce_scenario; then
    conc_rcs=''
    for pid in "${conc_pids[@]}"; do
      rc=0; wait "$pid" || rc=$?
      conc_rcs="${conc_rcs}${rc}"
    done
    expect_eq 'coalesce: all six provisions succeed' "$conc_rcs" 000000
    expect_eq 'coalesce: six provisions cost two PID1 reloads' "$(pid1_reloads)" 2
    expect_eq 'coalesce: four runs skipped their reload' \
      "$(cat "${R}"/box_*.err | grep -c 'coalesced: a reload that started after' || true)" 4
    expect_eq 'coalesce: the covered tickets are recorded' "$(cat "${R}/run/ficus-box-reload/completed")" 6
    expect_eq 'coalesce: no run reloaded without the lock' \
      "$(cat "${R}"/box_*.err | grep -c 'reloading for .* without coalescing' || true)" 0
  else
    # Show where each run is stuck, then never leave a blocked run behind.
    for pid in "${conc_pids[@]}"; do
      echo "coalesce: run ${pid} processes: $(ps -o args= -s "$pid" 2>/dev/null | paste -sd'|' -)"
    done
    for f in "${R}"/box_*.err; do echo "coalesce: ${f##*/}: $(tail -n 3 "$f" | paste -sd'|' -)"; done
    rm -f "${R}/reload-gate"
    for pid in "${conc_pids[@]}"; do kill -KILL -- "-$pid" 2>/dev/null || true; done
    for pid in "${conc_pids[@]}"; do wait "$pid" 2>/dev/null || true; done
  fi
  exec 8<&-
  rm -rf "${R}"

  # A lost or truncated ticket counter never makes new writes look covered by
  # an earlier reload: the next ticket starts above what was completed.
  for requested in missing 0 garbage; do
    make_host
    mkdir -p "${R}/run/ficus-box-reload"
    echo 7 >"${R}/run/ficus-box-reload/completed"
    case "$requested" in
      0) echo 0 >"${R}/run/ficus-box-reload/requested" ;;
      garbage) printf 'x\n' >"${R}/run/ficus-box-reload/requested" ;;
    esac
    provision --sandbox-id agent_x --unit-mode system
    expect_eq "coalesce: $requested ticket counter, provision succeeds" "$PROV_RC" 0
    expect_eq "coalesce: $requested ticket counter still reloads" "$(pid1_reloads)" 1
    expect_eq "coalesce: $requested ticket counter continues above completed" \
      "$(cat "${R}/run/ficus-box-reload/requested")" 8
    rm -rf "${R}"
  done

  # A reload lock held past the bound does not hold this box up: it reloads
  # without coalescing instead of waiting longer.
  make_host
  mkdir -p "${R}/run/ficus-box-reload"
  exec 7<>"${R}/run/ficus-box-reload/reload.lock"
  flock -x 7
  start_ms=$(date +%s%3N)
  PROV_RC=0
  PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" FICUS_DAEMON_RELOAD_LOCK_WAIT_SECONDS=0.3 \
    bash "${TARGET}" --unix-user "${BOX}" --port 20001 --sandbox-id agent_x --unit-mode system \
    >"${R}/stdout.log" 2>"${R}/stderr.log" || PROV_RC=$?
  expect_eq 'reload lock held: provision still succeeds' "$PROV_RC" 0
  expect_eq 'reload lock held: reloads once on its own' "$(pid1_reloads)" 1
  expect_eq 'reload lock held: says it did not coalesce' \
    "$(grep -c 'held the host reload lock for 0.3s; reloading for' "${R}/stderr.log")" 1
  expect_eq 'reload lock held: bounded wait' "$(( $(date +%s%3N) - start_ms < 10000 ))" 1
  exec 7>&-
  rm -rf "${R}"

  # -- account files locked by another account change -----------------------------
  # Concurrent account changes make useradd/usermod give up at once ("cannot
  # lock /etc/passwd; try again later"). ensure_user retries just that, a
  # bounded number of times (no pauses here: the delays are lifted), then
  # fails with a specific error. Any other failure is not retried.
  # The tool fails FAILURES times with ERROR and STATUS, then runs the usual
  # shim (which logs the call itself).
  locked_tool() { # TOOL FAILURES ERROR [STATUS]
    mv "${R}/.shims/$1" "${R}/.shims/$1.real"
    printf '%s\n' "$2" >"${R}/fakedb/$1-failures"
    printf '%s\n' "$3" >"${R}/fakedb/$1-error"
    printf '%s\n' "${4:-1}" >"${R}/fakedb/$1-status"
    shim "$1" '
tool=${0##*/}
left=$(cat "$STUB_R/fakedb/$tool-failures")
if [ "$left" -gt 0 ]; then
  echo "$tool $*" >>"$STUB_R/calls.log"
  echo $((left - 1)) >"$STUB_R/fakedb/$tool-failures"
  echo "$tool wrote to stdout"
  echo "$tool: $(cat "$STUB_R/fakedb/$tool-error")" >&2
  exit "$(cat "$STUB_R/fakedb/$tool-status")"
fi
exec "$0.real" "$@"'
  }
  lock_provision() {
    PROV_RC=0
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" FICUS_ACCOUNT_LOCK_RETRY_DELAYS='0 0 0 0' \
      bash "${TARGET}" --unix-user "${BOX}" --port 20001 --sandbox-id agent_x --unit-mode system \
      >"${R}/stdout.log" 2>"${R}/stderr.log" || PROV_RC=$?
  }
  account_calls() { grep -c "^$1 " "${R}/calls.log" || true; }

  make_host
  locked_tool useradd 2 'cannot lock /etc/passwd; try again later.'
  lock_provision
  expect_eq 'account lock: useradd locked out twice still provisions' "$PROV_RC" 0
  expect_eq 'account lock: useradd ran three times' "$(account_calls useradd)" 3
  expect_eq 'account lock: each retry is reported' \
    "$(grep -c 'useradd found the host account files locked for box_aaaaaaaaaaaa; retrying in 0s' "${R}/stderr.log")" 2
  expect_eq 'account lock: the box is complete' "$(grep -c '^FICUS_BOX_UID=1001$' "${R}/stdout.log")" 1
  expect_eq 'account lock: the tool'"'"'s stdout stays on stdout' \
    "$(grep -c '^useradd wrote to stdout$' "${R}/stdout.log")|$(grep -c 'useradd wrote to stdout' "${R}/stderr.log" || true)" '2|0'
  rm -rf "${R}"

  make_host
  locked_tool useradd 99 'cannot lock /etc/passwd; try again later.'
  lock_provision
  expect_eq 'account lock: a lock that never clears fails the provision' "$PROV_RC" 1
  expect_eq 'account lock: useradd ran five times, then gave up' "$(account_calls useradd)" 5
  expect_eq 'account lock: the specific error names the tool and the box' \
    "$(grep -c 'FICUS_ACCOUNT_FILES_LOCKED useradd could not lock the host account files for box_aaaaaaaaaaaa in 5 attempts' "${R}/stderr.log")" 1
  expect_eq 'account lock: useradd'"'"'s own error is passed through' \
    "$(grep -c '^useradd: cannot lock /etc/passwd; try again later.$' "${R}/stderr.log")" 5
  expect_eq 'account lock: nothing after the account was attempted' "$(grep -c '^systemctl ' "${R}/calls.log" || true)" 0
  rm -rf "${R}"

  make_host
  locked_tool useradd 1 "user 'box_aaaaaaaaaaaa' already exists" 9
  lock_provision
  expect_eq 'account lock: any other useradd failure is not retried' "$(account_calls useradd)" 1
  expect_eq 'account lock: and keeps its exit status' "$PROV_RC" 9
  expect_eq 'account lock: and is not reported as a lock' "$(grep -c 'FICUS_ACCOUNT_FILES_LOCKED\|retrying in' "${R}/stderr.log" || true)" 0
  rm -rf "${R}"

  make_host
  locked_tool usermod 1 'cannot lock /etc/group; try again later.'
  lock_provision
  expect_eq 'account lock: usermod locked out once still provisions' "$PROV_RC" 0
  expect_eq 'account lock: usermod ran twice' "$(account_calls usermod)" 2
  expect_eq 'account lock: the box joined ficus-browser' "$(grep -c '^ficus-browser:x:998:box_aaaaaaaaaaaa$' "${R}/fakedb/group")" 1
  rm -rf "${R}"

  # -- removal leaves nothing behind ------------------------------------------------
  # A system-mode box: its units run in ficus-box-<user>.slice, which stays
  # active after they stop unless removal stops it (2,201 such slices on one
  # host, 2026-12-16).
  make_host
  provision --sandbox-id agent_x --unit-mode system
  S="${R}/etc/systemd/system"
  mkdir -p "${R}/sys/fs/cgroup/ficus.slice/ficus-box.slice/ficus-box-${BOX}.slice"
  printf 'populated 0\n' >"${R}/sys/fs/cgroup/ficus.slice/ficus-box.slice/ficus-box-${BOX}.slice/cgroup.events"
  echo "ficus-box-${BOX}.slice loaded active active Slice" >"${R}/fakedb/active-slices"
  # A link an earlier failed `disable` left behind.
  mkdir -p "${S}/multi-user.target.wants"
  ln -s "${S}/ficus-box-${BOX}.service" "${S}/multi-user.target.wants/ficus-box-${BOX}.service"
  : >"${R}/calls.log"
  remove_run
  expect_eq 'removal leftovers: removal succeeds' "$PROV_RC" 0
  expect_eq 'removal leftovers: no unit file, link or drop-in of the box remains' \
    "$(find "${S}" -name "*${BOX}*" | wc -l)" 0
  expect_eq 'removal leftovers: its lock file is deleted' \
    "$([[ -e ${R}/run/ficus-box-locks/ficus-box-${BOX}.lock ]] && echo present || echo gone)" gone
  expect_eq 'removal leftovers: its failed units are reset' \
    "$(grep -c "^systemctl reset-failed ficus-box-${BOX}.socket ficus-box-${BOX}-proxy.service ficus-box-${BOX}.service ficus-box-${BOX}.slice$" "${R}/calls.log")" 1
  expect_eq 'system-mode removal: its slice is stopped after the session drain, before the account and the reload go' \
    "$(grep -nE "^(pkill |systemctl stop ficus-box-${BOX}.slice$|userdel |systemctl daemon-reload$)" "${R}/calls.log" | cut -d: -f2- | cut -d' ' -f1-2 | uniq | paste -sd'|' -)" \
    "pkill -KILL|systemctl stop|userdel -r|systemctl daemon-reload"
  expect_eq 'system-mode removal: the slice is no longer active' \
    "$([[ -d ${R}/sys/fs/cgroup/ficus.slice/ficus-box.slice/ficus-box-${BOX}.slice ]] && echo yes || echo no)" no
  # A retried removal of an already-deleted account clears what is left.
  provision --sandbox-id agent_x --unit-mode system
  grep -v "^${BOX}:" "${R}/fakedb/passwd" >"${R}/fakedb/passwd.new"; mv "${R}/fakedb/passwd.new" "${R}/fakedb/passwd"
  : >"${R}/calls.log"
  remove_run
  expect_eq 'retried removal: succeeds' "$PROV_RC" 0
  expect_eq 'retried removal: clears the units and links' "$(find "${S}" -name "*${BOX}*" | wc -l)" 0
  expect_eq 'retried removal: deletes the lock file' \
    "$([[ -e ${R}/run/ficus-box-locks/ficus-box-${BOX}.lock ]] && echo present || echo gone)" gone
  expect_eq 'retried removal: one reload for what it deleted' "$(pid1_reloads)" 1
  : >"${R}/calls.log"
  remove_run
  expect_eq 'retried removal with nothing left: no reload' "$(pid1_reloads)" 0
  expect_eq 'retried removal with nothing left: no slice stop either' \
    "$(grep -c "^systemctl stop ficus-box-${BOX}.slice$" "${R}/calls.log" || true)" 0
  # An earlier removal left the slice active: a retry stops it while it is
  # empty, and leaves it alone while anything runs in it.
  SLICE_CG="${R}/sys/fs/cgroup/ficus.slice/ficus-box.slice/ficus-box-${BOX}.slice"
  mkdir -p "${SLICE_CG}"
  printf 'populated 1\n' >"${SLICE_CG}/cgroup.events"
  : >"${R}/calls.log"
  remove_run
  expect_eq 'retried removal: a populated slice is not stopped' \
    "$(grep -c "^systemctl stop ficus-box-${BOX}.slice$" "${R}/calls.log" || true)" 0
  printf 'populated 0\n' >"${SLICE_CG}/cgroup.events"
  remove_run
  expect_eq 'retried removal: an empty leftover slice is stopped' \
    "$(grep -c "^systemctl stop ficus-box-${BOX}.slice$" "${R}/calls.log")" 1
  expect_eq 'retried removal: without a reload' "$(pid1_reloads)" 0
  rm -rf "${R}"

  # A manager drop-in of another uid still names the removed box's directories:
  # they stay for it, but nothing the box was given does.
  make_host
  provision --sandbox-id agent_env --unit-mode system
  RECORDS="${R}/var/lib/ficus/box-tmp/${BOX}"
  printf 'TOKEN=synthetic\n' >"${RECORDS}/server.env"
  printf 'TOKEN=synthetic\n' >"${RECORDS}/server.env.tmp.4242"
  touch "${RECORDS}/tmp/kept"
  mkdir -p "${R}/etc/systemd/system/user@1777.service.d"
  printf '[Service]\nBindPaths=/var/lib/ficus/box-tmp/%s/tmp:/tmp\n' "${BOX}" \
    >"${R}/etc/systemd/system/user@1777.service.d/50-ficus-box-tmp.conf"
  remove_run
  expect_eq 'removal while a drop-in names the box: only its directories stay' \
    "$PROV_RC $(ls "${RECORDS}" | paste -sd' ' -) $(ls "${RECORDS}/tmp")" '0 tmp var-tmp kept'
  rm -rf "${R}/etc/systemd/system/user@1777.service.d"
  remove_run
  expect_eq 'removal once nothing names the box: everything goes' \
    "$PROV_RC $([ -e "${RECORDS}" ] && echo present || echo gone)" '0 gone'
  rm -rf "${R}"

  # A waiter that opened the lock file before a removal unlinked it must not
  # hold a lock nobody else can see: it reopens the path.
  make_host
  docker_shims
  provision --sandbox-id squad_lock --with-docker --subuid-file "${R}/subuid" --subgid-file "${R}/subgid" --memtotal-kb 8131584 --nproc 8
  LOCK="${R}/run/ficus-box-locks/ficus-box-${BOX}.lock"
  # A removal: holds the lock, unlinks the file while holding it, exits. Its own
  # process, so no waiter inherits its descriptor.
  touch "${R}/removal-hold"
  ( exec 7<>"${LOCK}"; flock -x 7; touch "${R}/removal-locked"
    while [ -e "${R}/removal-hold" ]; do sleep .01; done; rm -f "${LOCK}" ) 7>&- &
  removal=$!
  for _ in $(seq 1 500); do [ -e "${R}/removal-locked" ] && break; sleep .01; done
  touch "${R}/hold"
  rm -f "${R}/holder-entered"
  start_locked_provision holder 5
  holder=$CHILD
  sleep .3
  rm "${R}/removal-hold"
  wait "$removal"
  wait_holder
  expect_eq 'unlinked lock: the waiter reopened the path and holds it' \
    "$(flock -x -n "${LOCK}" true && echo free || echo held)" held
  rm "${R}/hold"
  holder_rc=0; wait "$holder" || holder_rc=$?
  expect_eq 'unlinked lock: the waiter provisions successfully' "$holder_rc" 0
  rm -rf "${R}"

  # -- leftovers of earlier removals are cleared by provisioning ------------------
  make_host
  S="${R}/etc/systemd/system"
  L="${R}/run/ficus-box-locks"
  mkdir -p "${L}" "${S}/sockets.target.wants"
  # A live neighbor: everything it has stays.
  printf 'box_bbbbbbbbbbbb:x:1002:1002::%s/home/box_bbbbbbbbbbbb:/bin/bash\n' "${R}" >>"${R}/fakedb/passwd"
  : >"${L}/ficus-box-box_bbbbbbbbbbbb.lock"
  printf '[Socket]\n' >"${S}/ficus-box-box_bbbbbbbbbbbb.socket"
  # Removed boxes: lock files only, and one with its whole system layout.
  for b in 000000000001 000000000002 000000000003; do : >"${L}/ficus-box-box_${b}.lock"; done
  for f in .service .socket -proxy.service; do printf '[Unit]\n' >"${S}/ficus-box-box_dead00000000${f}"; done
  ln -s "${S}/ficus-box-box_dead00000000.socket" "${S}/sockets.target.wants/ficus-box-box_dead00000000.socket"
  mkdir -p "${S}/ficus-box-box_dead00000000.slice.d" "${S}/user-1500.slice.d" "${S}/user-1002.slice.d" "${S}/user-1600.slice.d"
  printf '[Slice]\n' >"${S}/ficus-box-box_dead00000000.slice.d/50-ficus-box.conf"
  # uid 1500 is gone and its drop-in is old; 1002 is the live neighbor; 1600 is
  # gone but was written a moment ago, as a box being created right now would.
  for u in 1500 1002 1600; do printf '[Slice]\n' >"${S}/user-${u}.slice.d/50-ficus-box.conf"; done
  touch -d '1 hour ago' "${S}/user-1500.slice.d/50-ficus-box.conf" "${S}/user-1002.slice.d/50-ficus-box.conf"
  # Private directories: a removed box's go, the live neighbor's stay.
  mkdir -p "${R}/var/lib/ficus/box-tmp/box_dead00000000/tmp" "${R}/var/lib/ficus/box-tmp/box_bbbbbbbbbbbb/tmp" \
    "${R}/etc/tmpfiles.d" "${S}/user@1500.service.d" "${S}/user@1002.service.d" "${S}/user@1600.service.d"
  : >"${R}/etc/tmpfiles.d/ficus-box-box_dead00000000.conf"
  for u in 1500 1002 1600; do printf '[Service]\n' >"${S}/user@${u}.service.d/50-ficus-box-tmp.conf"; done
  touch -d '1 hour ago' "${S}/user@1500.service.d/50-ficus-box-tmp.conf" "${S}/user@1002.service.d/50-ficus-box-tmp.conf"
  # A removed box whose provision or removal is running right now.
  : >"${L}/ficus-box-box_bee000000000.lock"
  exec 7<>"${L}/ficus-box-box_bee000000000.lock"
  flock -x 7
  printf '%s\n' 'ficus-box-box_dead00000000.service not-found failed failed x' \
    'ficus-box-box_000000000001-proxy.service not-found failed failed x' \
    'ficus-box-box_bbbbbbbbbbbb.service not-found failed failed x' >"${R}/fakedb/not-found-units"
  # Active slices PID1 still has loaded: an orphan of a removed box (no unit
  # file, no drop-in, empty cgroup), the live neighbor's, a removed box's with
  # a process in it, a removed box's whose cgroup cannot be read, and the busy
  # removed box's.
  CG="${R}/sys/fs/cgroup/ficus.slice/ficus-box.slice"
  for b in 0fa000000000 bbbbbbbbbbbb 0cc000000000 bee000000000; do
    mkdir -p "${CG}/ficus-box-box_${b}.slice"
    printf 'populated 0\nfrozen 0\n' >"${CG}/ficus-box-box_${b}.slice/cgroup.events"
  done
  printf 'populated 1\nfrozen 0\n' >"${CG}/ficus-box-box_0cc000000000.slice/cgroup.events"
  for b in 0fa000000000 bbbbbbbbbbbb 0cc000000000 0ead00000000 bee000000000; do
    echo "ficus-box-box_${b}.slice loaded active active Slice"
  done >"${R}/fakedb/active-slices"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'leftovers: provision succeeds' "$PROV_RC" 0
  expect_eq 'leftovers: only the empty orphan slice of a removed box is stopped, in one call' \
    "$(grep '^systemctl stop ficus-box-box_.*\.slice' "${R}/calls.log" || true)" \
    'systemctl stop ficus-box-box_0fa000000000.slice'
  expect_eq 'leftovers: the live, busy, populated and unreadable slices stay active' \
    "$(cut -d' ' -f1 "${R}/fakedb/active-slices" | paste -sd' ' -)" \
    'ficus-box-box_bbbbbbbbbbbb.slice ficus-box-box_0cc000000000.slice ficus-box-box_0ead00000000.slice ficus-box-box_bee000000000.slice'
  expect_eq 'leftovers: the lock taken to stop the orphan slice is not left behind' \
    "$([[ -e ${L}/ficus-box-box_0fa000000000.lock || -e ${L}/ficus-box-box_0cc000000000.lock ]] && echo present || echo gone)" gone
  expect_eq 'leftovers: lock files of removed boxes are gone, live and busy ones stay' \
    "$(cd "${L}" && ls | sort | paste -sd' ' -)" \
    "ficus-box-${BOX}.lock ficus-box-box_bbbbbbbbbbbb.lock ficus-box-box_bee000000000.lock"
  expect_eq 'leftovers: a removed box layout is gone, the live neighbor stays' \
    "$(cd "${S}" && find . -name 'ficus-box-box_*' ! -name "*${BOX}*" | sort | paste -sd' ' -)" \
    './ficus-box-box_bbbbbbbbbbbb.socket'
  expect_eq 'leftovers: a still-listening socket of a removed box is stopped first' \
    "$(grep -c '^systemctl stop ficus-box-box_dead00000000.socket ficus-box-box_dead00000000-proxy.service ficus-box-box_dead00000000.service$' "${R}/calls.log")" 1
  expect_eq 'leftovers: only stale user-slice drop-ins are removed' \
    "$(cd "${S}" && ls -d user-*.slice.d | sort | paste -sd' ' -)" 'user-0.slice.d user-1002.slice.d user-1600.slice.d'
  expect_eq 'leftovers: private directories and manager drop-ins of removed boxes go the same way' \
    "$(ls "${R}/var/lib/ficus/box-tmp" | paste -sd' ' -)|$(ls "${R}/etc/tmpfiles.d")|$(cd "${S}" && ls -d user@*.service.d | paste -sd' ' -)" \
    "${BOX} box_bbbbbbbbbbbb|ficus-box-${BOX}.conf|user@1002.service.d user@1600.service.d"
  expect_eq 'leftovers: not-found units of removed boxes are reset, live ones are not' \
    "$(grep -c '^systemctl reset-failed ficus-box-box_dead00000000.service ficus-box-box_000000000001-proxy.service$' "${R}/calls.log")" 1
  expect_eq 'leftovers: the deletions ride the one reload' "$(pid1_reloads)" 1
  expect_eq 'leftovers: PID1 is asked about slices and not-found units only after the reload' \
    "$(grep -E '^systemctl (list-units|reset-failed ficus-box-|stop ficus-box-box_0fa0|daemon-reload)' "${R}/calls.log" | cut -d' ' -f2 | paste -sd'|' -)" \
    'daemon-reload|list-units|stop|list-units|reset-failed'
  summary='FICUS_BOX_LEFTOVER_CLEANUP box=box_aaaaaaaaaaaa removed_boxes=4 slices_stopped=1 units_reset=2 unit_files_removed=3 dropins_removed=3 locks_removed=3'
  expect_eq 'leftovers: the run reports what it cleared in one stderr line' \
    "$(grep -c "^box-provision.sh: ${summary}$" "${R}/stderr.log")" 1
  expect_eq 'leftovers: and in the host journal' \
    "$(grep -c "^logger -t ficus-box-provision -- ${summary}$" "${R}/calls.log")" 1
  expect_eq 'leftovers: no other cleanup notes' "$(grep -c 'NOTE cleared\|NOTE reset' "${R}/stderr.log" || true)" 0
  exec 7>&-
  : >"${R}/fakedb/not-found-units"
  # The slices are checked on their own below.
  files_snapshot() { host_snapshot | grep -v -e 'sys/fs/cgroup/ficus.slice/ficus-box.slice/' -e 'fakedb/active-slices'; }
  before=$(files_snapshot)
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'leftovers: the next run is idempotent' "$PROV_RC" 0
  expect_eq 'leftovers: the next run clears the no-longer-busy lock only' \
    "$(cd "${L}" && ls | sort | paste -sd' ' -)" "ficus-box-${BOX}.lock ficus-box-box_bbbbbbbbbbbb.lock"
  expect_eq 'leftovers: and changes nothing else' "$(files_snapshot)" "${before}"
  expect_eq 'leftovers: the next run reports that lock and slice' \
    "$(grep -c 'FICUS_BOX_LEFTOVER_CLEANUP .* removed_boxes=1 slices_stopped=1 units_reset=0 unit_files_removed=0 dropins_removed=0 locks_removed=1$' "${R}/stderr.log")" 1
  # The busy box's lock is free now, so its empty slice goes too; nothing else.
  expect_eq 'leftovers: the next run stops the no-longer-busy slice only' \
    "$(grep '^systemctl stop ficus-box-box_.*\.slice' "${R}/calls.log" | tail -1)" 'systemctl stop ficus-box-box_bee000000000.slice'
  : >"${R}/calls.log"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'leftovers: a run with nothing left stops no slice' \
    "$(grep -c '^systemctl stop ficus-box-box_.*\.slice' "${R}/calls.log" || true)" 0
  expect_eq 'leftovers: and reports nothing' "$(grep -c FICUS_BOX_LEFTOVER_CLEANUP "${R}/stderr.log" || true)" 0
  expect_eq 'leftovers: and logs nothing to the journal' "$(grep -c '^logger ' "${R}/calls.log" || true)" 0
  rm -rf "${R}"

  # Bounded: each provision stops at most FICUS_BOX_LEFTOVER_SLICE_LIMIT
  # orphan slices, in one call and with no reload of its own.
  make_host
  CG="${R}/sys/fs/cgroup/ficus.slice/ficus-box.slice"
  for b in 000000000001 000000000002 000000000003 000000000004 000000000005; do
    mkdir -p "${CG}/ficus-box-box_${b}.slice"
    printf 'populated 0\n' >"${CG}/ficus-box-box_${b}.slice/cgroup.events"
    echo "ficus-box-box_${b}.slice loaded active active Slice"
  done >"${R}/fakedb/active-slices"
  slice_bounded_run() {
    : >"${R}/calls.log"
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" FICUS_BOX_LEFTOVER_SLICE_LIMIT=2 \
      bash "${TARGET}" --unix-user "${BOX}" --port 20001 --sandbox-id agent_x --unit-mode system \
      >"${R}/stdout.log" 2>"${R}/stderr.log"
  }
  slice_bounded_run
  expect_eq 'slice limit: first run stops two, in one call' \
    "$(grep '^systemctl stop ficus-box-box_.*\.slice' "${R}/calls.log")" \
    'systemctl stop ficus-box-box_000000000001.slice ficus-box-box_000000000002.slice'
  expect_eq 'slice limit: and adds no reload' "$(pid1_reloads)" 1
  expect_eq 'slice limit: and reports two' \
    "$(grep -c 'FICUS_BOX_LEFTOVER_CLEANUP .* slices_stopped=2 ' "${R}/stderr.log")" 1
  expect_eq 'slice limit: three remain active' "$(wc -l <"${R}/fakedb/active-slices")" 3
  slice_bounded_run
  slice_bounded_run
  expect_eq 'slice limit: later runs stop the rest' "$(wc -l <"${R}/fakedb/active-slices")" 0
  expect_eq 'slice limit: and leave no lock files of removed boxes' \
    "$(find "${R}/run/ficus-box-locks" -name 'ficus-box-box_0*' | wc -l)" 0
  rm -rf "${R}"

  # Bounded: each provision clears at most the limit, and the rest later.
  make_host
  mkdir -p "${R}/run/ficus-box-locks"
  for b in 000000000001 000000000002 000000000003 000000000004 000000000005; do
    : >"${R}/run/ficus-box-locks/ficus-box-box_${b}.lock"
  done
  bounded_run() {
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" FICUS_BOX_LEFTOVER_CLEANUP_LIMIT=2 \
      bash "${TARGET}" --unix-user "${BOX}" --port 20001 --sandbox-id agent_x --unit-mode system \
      >"${R}/stdout.log" 2>"${R}/stderr.log"
  }
  bounded_run
  expect_eq 'leftover limit: first run clears two' "$(find "${R}/run/ficus-box-locks" -name 'ficus-box-box_0*' | wc -l)" 3
  bounded_run
  bounded_run
  expect_eq 'leftover limit: later runs clear the rest' "$(find "${R}/run/ficus-box-locks" -name 'ficus-box-box_0*' | wc -l)" 0
  rm -rf "${R}"

  # Without a readable account list every box would look removed: do nothing.
  make_host
  provision --sandbox-id agent_x --unit-mode system
  : >"${R}/run/ficus-box-locks/ficus-box-box_000000000001.lock"
  printf 'garbage\n' >"${R}/fakedb/passwd.bad"
  (
    PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}"
    rm "${R}/etc/passwd"; ln -s ../fakedb/passwd.bad "${R}/etc/passwd"
    bash "${TARGET}" --unix-user "${BOX}" --port 20001 --sandbox-id agent_x --unit-mode system >/dev/null 2>&1 || true
  )
  expect_eq 'leftovers: no cleanup when this box is missing from the account list' \
    "$([[ -e ${R}/run/ficus-box-locks/ficus-box-box_000000000001.lock ]] && echo kept || echo deleted)" kept
  rm -rf "${R}"

  # -- private /tmp per box ---------------------------------------------------------
  # Isolation itself is proven with two real boxes by box-cgroup.integration.sh;
  # this covers what gets installed, when an existing manager is restarted, and
  # what removal and the leftover cleanup delete.
  tmp_mode() { stat -c %a "${R}/var/lib/ficus/box-tmp$1"; }
  manager_dropins() { printf '%s/etc/systemd/system/user@1001.service.d' "${R}"; }
  manager_tmp() { readlink "${R}/proc/4001/root/tmp"; }
  manager_starts() { grep -c '^manager started$' "${R}/calls.log" || true; }
  user_provision() {
    : >"${R}/calls.log"
    provision --sandbox-id squad_tmp --with-docker --subuid-file "${R}/subuid" --subgid-file "${R}/subgid" --memtotal-kb 8131584 --nproc 8 "$@"
  }
  # A box from before private directories: its manager runs on the shared /tmp.
  legacy_box() {
    make_host
    docker_shims
    user_provision
    rm -rf "${R}/var/lib/ficus" "$(manager_dropins)" "${R}/etc/tmpfiles.d"
    ln -sfn "${R}/tmp" "${R}/proc/4001/root/tmp"
  }
  make_host
  docker_shims
  user_provision
  expect_eq 'private tmp: a new user-mode box provisions' "$PROV_RC" 0
  expect_eq 'private tmp: the manager drop-in' "$(cat "$(manager_dropins)/50-ficus-box-tmp.conf")" "[Unit]
Requires=ficus-box-tmp@${BOX}.service
After=ficus-box-tmp@${BOX}.service
[Service]
BindPaths=/var/lib/ficus/box-tmp/${BOX}/tmp:/tmp
BindPaths=/var/lib/ficus/box-tmp/${BOX}/var-tmp:/var/tmp
TemporaryFileSystem=/dev/shm:mode=1777,nosuid,nodev,size=50%
TemporaryFileSystem=/run/lock:mode=1777,nosuid,nodev,noexec,size=5M
PrivateIPC=yes"
  expect_eq 'private tmp: its parents are closed, its leaves behave like /tmp' \
    "$(tmp_mode '') $(tmp_mode "/${BOX}") $(tmp_mode "/${BOX}/tmp") $(tmp_mode "/${BOX}/var-tmp")" '700 700 1777 1777'
  expect_eq 'private tmp: cleaned like the real directories' \
    "$(tail -n 2 "${R}/etc/tmpfiles.d/ficus-box-${BOX}.conf")" \
    "D /var/lib/ficus/box-tmp/${BOX}/tmp 1777 root root 30d
d /var/lib/ficus/box-tmp/${BOX}/var-tmp 1777 root root -"
  expect_eq 'private tmp: a new manager starts with it, once' \
    "$(manager_starts) $(manager_tmp)" "1 ${R}/var/lib/ficus/box-tmp/${BOX}/tmp"
  touch "${R}/var/lib/ficus/box-tmp/${BOX}/tmp/kept"
  user_provision
  expect_eq 'private tmp: a converted box keeps its manager and files on reprovision' \
    "$PROV_RC $(manager_starts) $(ls "${R}/var/lib/ficus/box-tmp/${BOX}/tmp")" '0 0 kept'
  rm -rf "${R}"

  legacy_box
  user_provision
  expect_eq 'existing box, no containers: its manager is restarted once, onto the private /tmp' \
    "$PROV_RC $(manager_starts) $(manager_tmp)" "0 1 ${R}/var/lib/ficus/box-tmp/${BOX}/tmp"
  expect_eq 'existing box, no containers: the drop-in is loaded before the restart' \
    "$(grep -E '^(systemctl daemon-reload|systemctl stop user@1001\.service|manager started)$' "${R}/calls.log" | paste -sd'|' -)" \
    'systemctl daemon-reload|systemctl stop user@1001.service|manager started'
  rm -rf "${R}"

  # Nothing a reprovision leaves running is stopped for this: a container, or a
  # unit the box user started in this manager. The box converts later.
  tmp_state() { sed -n 's/^box-provision.sh: FICUS_BOX_TMP box=[^ ]* state=//p' "${R}/stderr.log"; }
  MANAGER_CG=sys/fs/cgroup/user.slice/user-1001.slice/user@1001.service
  for work in ficus.slice/ficus-docker.slice/docker-c1.scope app.slice/my-app.service app.slice/ssh-agent.service; do
    legacy_box
    UNIT_CG="${R}/${MANAGER_CG}/${work}"
    mkdir -p "${UNIT_CG}"
    printf 'populated 1\nfrozen 0\n' >"${UNIT_CG}/cgroup.events"
    user_provision
    expect_eq "existing box with ${work##*/}: provisions without touching the manager" \
      "$PROV_RC $(manager_starts) $(manager_tmp)" "0 0 ${R}/tmp"
    expect_eq "existing box with ${work##*/}: says what it waits for, in one line" \
      "$(tmp_state)" "waiting running=${work##*/} count=1"
    rm "${UNIT_CG}/cgroup.events"
    user_provision
    expect_eq "existing box: an unreadable ${work##*/} counts as running" "$PROV_RC $(manager_starts)" '0 0'
    printf 'populated 0\nfrozen 0\n' >"${UNIT_CG}/cgroup.events"
    user_provision
    expect_eq "existing box: converts once ${work##*/} is gone" \
      "$PROV_RC $(manager_starts) $(manager_tmp) $(tmp_state)" "0 1 ${R}/var/lib/ficus/box-tmp/${BOX}/tmp private"
    rm -rf "${R}"
  done
  # What a reprovision stops anyway, or starts on demand, is no reason to wait.
  legacy_box
  for work in init.scope app.slice/ficus-sandbox-server.service/workload/inv-1/x.scope session.slice/dbus.service \
    ficus.slice/ficus-docker.slice/docker.service app.slice/gpg-agent.service; do
    mkdir -p "${R}/${MANAGER_CG}/${work}"
    printf 'populated 1\n' >"${R}/${MANAGER_CG}/${work}/cgroup.events"
  done
  user_provision
  expect_eq 'existing box: its server, idle Docker and on-demand services do not delay it' \
    "$PROV_RC $(manager_starts) $(tmp_state)" '0 1 private'
  rm -rf "${R}"
  legacy_box
  mkdir -p "${R}/run/user/1001/systemd/transient"
  : >"${R}/run/user/1001/systemd/transient/run-1.timer"
  user_provision
  expect_eq 'existing box: a transient timer, which a restart would lose, delays it' \
    "$PROV_RC $(manager_starts) $(tmp_state)" '0 0 waiting running=run-1.timer count=1'
  rm -rf "${R}"

  # tmux puts each pane into a scope outside the server's unit. Whether one ends
  # with the server, as a reprovision's restart would end it, is found out by
  # stopping the server first. Real tmux and a real monitor: box-cgroup.integration.sh.
  TMUX_SCOPE=app.slice/tmux-spawn-199fd2ae-5212-400e-a575-861206bd5e35.scope
  SERVER_CG=app.slice/ficus-sandbox-server.service
  REAL_TARGET="${TARGET}"
  tmux_box() { # OTHER RUNNING UNIT...
    local work
    TARGET="${REAL_TARGET}"
    legacy_box
    TARGET="${R}/short-waits.sh"
    sed -E 's/^(BOX_SERVER_STOP_SECONDS|BOX_TMUX_SCOPE_SECONDS)=.*/\1=1/' "${REAL_TARGET}" >"${TARGET}"
    for work in "${TMUX_SCOPE}" "${SERVER_CG}" "$@"; do
      mkdir -p "${R}/${MANAGER_CG}/${work}"
      printf 'populated 1\n' >"${R}/${MANAGER_CG}/${work}/cgroup.events"
    done
    printf 'echo "populated 0" >"$STUB_R/%s/cgroup.events"\n' "${MANAGER_CG}/${SERVER_CG}" >"${R}/fakedb/on-server-stop"
  }
  stops() { grep -E '^systemctl (--user )?(stop|start) .*(ficus-sandbox-server|user@1001)' "${R}/calls.log" | grep -vF 'start user@1001.service' | sed -E 's/^systemctl (--user )?//; s/ficus-sandbox-server/server/g' | paste -sd'|' -; }
  expect_eq 'tmux scopes: the test shortens both waits' \
    "$(grep -cE '^(BOX_SERVER_STOP_SECONDS|BOX_TMUX_SCOPE_SECONDS)=[0-9]+$' "${REAL_TARGET}")" 2

  tmux_box
  printf 'echo "populated 0" >"$STUB_R/%s/cgroup.events"\n' "${MANAGER_CG}/${TMUX_SCOPE}" >>"${R}/fakedb/on-server-stop"
  user_provision
  expect_eq 'tmux scope that ends with the server: the box converts' \
    "$PROV_RC $(manager_starts) $(manager_tmp) $(tmp_state)" "0 1 ${R}/var/lib/ficus/box-tmp/${BOX}/tmp private"
  expect_eq 'tmux scope that ends with the server: socket and server stop before the manager' \
    "$(stops)" 'stop --no-block server.socket server-proxy.service server.service|stop user@1001.service|start server.socket'
  rm -rf "${R}"

  tmux_box
  user_provision
  expect_eq 'tmux scope that outlives the server: the box waits for it, manager untouched' \
    "$PROV_RC $(manager_starts) $(manager_tmp) $(tmp_state)" "0 0 ${R}/tmp waiting running=${TMUX_SCOPE##*/} count=1"
  expect_eq 'tmux scope that outlives the server: the box is reachable again' \
    "$(grep -c '^systemctl --user start ficus-sandbox-server.socket$' "${R}/calls.log")" 2
  user_provision --defer-socket-start
  expect_eq 'tmux scope that outlives the server: a socket Core holds closed stays closed' \
    "$(grep -c '^systemctl --user start ficus-sandbox-server.socket$' "${R}/calls.log")" 0
  rm -rf "${R}"

  # systemd removes a scope as its last process ends, which can be while the
  # provisioner reads the directory it is in. Forced here in the real find: of two
  # emptied scopes, the one it visits first removes the other, already listed one.
  vanishing_scopes() {
    tmux_box app.slice/tmux-spawn-2c0d6e1a-7f7b-4b0e-9a39-0d6f0f3c8a11.scope
    cat >"${R}/fakedb/on-server-stop" <<EOF
for e in "\$STUB_R/${MANAGER_CG}/${SERVER_CG}" "\$STUB_R/${MANAGER_CG}"/app.slice/tmux-spawn-*.scope; do echo 'populated 0' >"\$e/cgroup.events"; done
touch "\$STUB_R/fakedb/scopes-emptied"
EOF
    mkdir -p "${R}/.shims"
    cat >"${R}/.shims/find" <<EOF
#!/usr/bin/env bash
real=$(command -v find)
[ -e "\$STUB_R/fakedb/scopes-emptied" ] && [ "\$1" = "\$STUB_R/${MANAGER_CG}" ] || exec "\$real" "\$@"
args=()
for a in "\$@"; do
  [ "\$a" != -prune ] || args+=(-exec sh -c 'case "\$1" in *.scope) for s in "\${1%/*}"/tmux-spawn-*.scope; do [ "\$s" = "\$1" ] || { rm -r "\$s"; echo gone >>"\$STUB_R/fakedb/scopes-vanished"; }; done ;; esac' sh {} \;)
  args+=("\$a")
done
[ ! -e "\$STUB_R/fakedb/unreadable" ] || { "\$real" "\${args[@]}"; echo "find: '\$1/x.slice': Permission denied" >&2; exit 1; }
exec -a find "\$real" "\${args[@]}"
EOF
    chmod +x "${R}/.shims/find"
  }
  vanishing_scopes
  user_provision
  expect_eq 'tmux scope removed while it is looked at: one vanished during the scan' \
    "$(cat "${R}/fakedb/scopes-vanished" 2>/dev/null)" gone
  expect_eq 'tmux scope removed while it is looked at: the box converts' \
    "$PROV_RC $(manager_starts) $(tmp_state)" '0 1 private'
  rm -rf "${R}"
  vanishing_scopes
  touch "${R}/fakedb/unreadable"
  user_provision
  expect_eq 'tmux scope removed while another directory cannot be read: the box waits' \
    "$PROV_RC $(manager_starts) $(tmp_state)" '0 0 waiting running=unknown count=1'
  rm -rf "${R}"

  # The server did not stop in time, so nothing is known about the scope.
  tmux_box
  rm "${R}/fakedb/on-server-stop"
  user_provision
  expect_eq 'tmux scope, server still stopping: the box waits' \
    "$PROV_RC $(manager_starts) $(tmp_state)" '0 0 waiting running=unknown count=1'
  rm -rf "${R}"

  # Other work makes the box wait in any case: its server is not stopped to ask
  # about tmux, and the line names what it really waits for.
  for work in ficus.slice/ficus-docker.slice/docker-c1.scope app.slice/tmux-spawn-mine.scope app.slice/my-app.service; do
    tmux_box "${work}"
    user_provision
    expect_eq "tmux scope beside ${work##*/}: waits for that alone, and stops nothing" \
      "$PROV_RC $(manager_starts) $(tmp_state) $(stops)" "0 0 waiting running=${work##*/} count=1 start server.socket"
    rm -rf "${R}"
  done
  TARGET="${REAL_TARGET}"

  # Settings this host refuses, or ignores with a warning, are found on the
  # throwaway unit: no box unit keeps them, and the running manager is not
  # restarted for them. The attempt is repeated only once something changed.
  for fault in refuse-box-tmp ignore-shm; do
    legacy_box
    touch "${R}/fakedb/${fault}"
    user_provision
    expect_eq "${fault}: an existing user-mode box keeps running as before" \
      "$PROV_RC $(manager_starts) $(manager_tmp) $(tmp_state | cut -d' ' -f1)" "0 0 ${R}/tmp failed"
    expect_eq "${fault}: and its manager keeps no trace of the settings" \
      "$([ -e "$(manager_dropins)" ] && echo present || echo gone)" gone
    user_provision
    expect_eq "${fault}: the same attempt is not repeated" \
      "$PROV_RC $(grep -c 'start ficus-box-tmp-check' "${R}/calls.log" || true) $(tmp_state | cut -d' ' -f1)" '0 0 failed'
    rm "${R}/fakedb/${fault}"
    echo boot-2 >"${R}/proc/sys/kernel/random/boot_id"
    user_provision
    expect_eq "${fault}: after a reboot it is tried again, and converts" \
      "$PROV_RC $(manager_starts) $(tmp_state)" '0 1 private'
    rm -rf "${R}"

    make_host
    touch "${R}/fakedb/${fault}"
    provision --sandbox-id agent_x --unit-mode system
    expect_eq "${fault}: a system-mode box gets a unit without them, loaded before its socket starts" \
      "$PROV_RC $(tmp_state | cut -d' ' -f1) $(grep -cE 'ficus-box-tmp@|BindPaths|TemporaryFileSystem|PrivateIPC' "${R}/etc/systemd/system/ficus-box-${BOX}.service" || true) $(grep -E '^systemctl (daemon-reload|start ficus-box-box)' "${R}/calls.log" | cut -d' ' -f2 | paste -sd, -)" \
      '0 failed 0 daemon-reload,daemon-reload,start'
    rm -rf "${R}"
  done

  # An unclear trial (a timeout, a killed test process, a start that failed for
  # another reason) says nothing about the settings. A box that has them keeps
  # them, one that has none stays shared, and the next provision tries again,
  # in the same boot.
  settings_in() { grep -cE 'ficus-box-tmp@|BindPaths|TemporaryFileSystem|PrivateIPC' "$1" 2>/dev/null || true; }
  for fault in trial-timeout trial-dies trial-breaks; do
    make_host
    UNIT="${R}/etc/systemd/system/ficus-box-${BOX}.service"
    touch "${R}/fakedb/${fault}"
    provision --sandbox-id agent_x --unit-mode system
    expect_eq "${fault}: a new system-mode box starts without the settings and is to be retried" \
      "$PROV_RC $(settings_in "${UNIT}") $(tmp_state | cut -d' ' -f1)" '0 0 waiting'
    rm "${R}/fakedb/${fault}"
    provision --sandbox-id agent_x --unit-mode system
    expect_eq "${fault}: and gets them at the next provision" "$PROV_RC $(settings_in "${UNIT}") $(tmp_state)" '0 7 private'
    touch "${R}/fakedb/${fault}"
    provision --sandbox-id agent_x --unit-mode system
    expect_eq "${fault}: a converted system-mode box keeps them" "$PROV_RC $(settings_in "${UNIT}") $(tmp_state)" '0 7 private'
    # Proven settings also return after an older Core rewrote the unit.
    sed -i -E '/ficus-box-tmp@|BindPaths|TemporaryFileSystem|PrivateIPC/d' "${UNIT}"
    provision --sandbox-id agent_x --unit-mode system
    expect_eq "${fault}: and gets the proven ones back" "$PROV_RC $(settings_in "${UNIT}") $(tmp_state)" '0 7 private'
    rm "${R}/fakedb/${fault}"
    provision --sandbox-id agent_x --unit-mode system
    expect_eq "${fault}: the next provision of a converted box is private" "$PROV_RC $(settings_in "${UNIT}") $(tmp_state)" '0 7 private'
    rm -rf "${R}"

    legacy_box
    touch "${R}/fakedb/${fault}"
    user_provision
    expect_eq "${fault}: an existing user-mode box stays shared, with the reason, and its manager runs on" \
      "$PROV_RC $(manager_starts) $(manager_tmp) $(tmp_state | grep -c '^waiting the test unit ') $([ -e "$(manager_dropins)" ] && echo dropin)" "0 0 ${R}/tmp 1 "
    rm "${R}/fakedb/${fault}"
    user_provision
    expect_eq "${fault}: and converts at the next provision, without a reboot" \
      "$PROV_RC $(manager_starts) $(manager_tmp) $(tmp_state)" "0 1 ${R}/var/lib/ficus/box-tmp/${BOX}/tmp private"
    DROPIN_BEFORE="$(cat "$(manager_dropins)/50-ficus-box-tmp.conf")"
    touch "${R}/fakedb/${fault}"
    user_provision
    expect_eq "${fault}: a converted user-mode box keeps its settings and manager" \
      "$PROV_RC $(manager_starts) $(tmp_state) $([ "$(cat "$(manager_dropins)/50-ficus-box-tmp.conf")" = "${DROPIN_BEFORE}" ] && echo same)" '0 0 private same'
    rm "${R}/fakedb/${fault}"
    user_provision
    expect_eq "${fault}: and the next provision reports private" "$PROV_RC $(manager_starts) $(tmp_state)" '0 0 private'
    rm -rf "${R}"
  done

  # A release with other settings and an unclear trial: the box keeps the ones
  # that worked for it, never the untried ones.
  make_host
  docker_shims
  user_provision
  PROVEN="${R}/var/lib/ficus/box-tmp/${BOX}/proven"
  sed -i 's/size=5M/size=4M/' "${PROVEN}"
  touch "${R}/fakedb/trial-timeout"
  user_provision
  expect_eq 'changed settings, unclear trial: the proven ones stay' \
    "$PROV_RC $(grep -c size=4M "$(manager_dropins)/50-ficus-box-tmp.conf") $(tmp_state)" '0 1 private'
  rm "${R}/fakedb/trial-timeout"
  user_provision
  expect_eq 'changed settings: the new ones follow once they work' \
    "$PROV_RC $(grep -c size=5M "$(manager_dropins)/50-ficus-box-tmp.conf") $(grep -c size=5M "${PROVEN}") $(tmp_state)" '0 1 1 private'

  # A clear refusal while the running manager still has them: say both what the
  # box uses now and what comes next.
  touch "${R}/fakedb/refuse-box-tmp"
  for again in first next; do
    user_provision
    expect_eq "refused on a converted box, ${again} provision: private until its manager restarts" \
      "$PROV_RC $(manager_starts) $(tmp_state | cut -d' ' -f1) $([ -e "$(manager_dropins)" ] && echo dropin)" '0 0 private_until_restart '
  done
  PATH="${R}/.shims:${PATH}" STUB_R="${R}" systemctl stop user@1001.service
  user_provision
  expect_eq 'refused on a converted box: shared and reported so after the restart' \
    "$PROV_RC $(manager_tmp) $(tmp_state | cut -d' ' -f1)" "0 ${R}/tmp failed"
  rm -rf "${R}"

  # Settings to try again after such a refusal, but an unclear trial: the unit
  # still has none, so the box is private only until its manager restarts.
  make_host
  docker_shims
  user_provision
  touch "${R}/fakedb/refuse-box-tmp"
  user_provision
  rm "${R}/fakedb/refuse-box-tmp"
  echo boot-2 >"${R}/proc/sys/kernel/random/boot_id"
  touch "${R}/fakedb/trial-timeout"
  user_provision
  expect_eq 'unclear after a refusal: private until the manager restarts, and to be retried' \
    "$PROV_RC $(manager_starts) $(tmp_state)" \
    '0 0 private_until_restart the test unit did not start in time; the next provision tries again'
  rm "${R}/fakedb/trial-timeout"
  user_provision
  expect_eq 'unclear after a refusal: the next provision gives the unit its settings back' \
    "$PROV_RC $(manager_starts) $(tmp_state) $([ -e "$(manager_dropins)/50-ficus-box-tmp.conf" ] && echo dropin)" '0 0 private dropin'
  rm -rf "${R}"

  # The start times out with a new process that still sees the shared /tmp.
  # That is the moment before it enters its mounts, not a refusal.
  legacy_box
  touch "${R}/fakedb/manager-late"
  user_provision
  expect_eq 'late manager: one timed-out start is not a refusal' \
    "$PROV_RC $(manager_tmp) $(tmp_state)" \
    "0 ${R}/tmp waiting the user manager did not come up in time with the settings (1 of 3)"
  rm "${R}/fakedb/manager-late"
  user_provision
  expect_eq 'late manager: converts at the next provision, in the same boot' \
    "$PROV_RC $(manager_tmp) $(tmp_state)" "0 ${R}/var/lib/ficus/box-tmp/${BOX}/tmp private"
  rm -rf "${R}"

  # A manager that is only slow to come up is not refused: the box goes back to
  # the shared /tmp and is tried again, but not forever.
  legacy_box
  touch "${R}/fakedb/manager-slow"
  for n in 1 2; do
    user_provision
    expect_eq "slow manager, attempt ${n}: the box runs on the shared /tmp and waits" \
      "$PROV_RC $(manager_tmp) $(tmp_state)" \
      "0 ${R}/tmp waiting the user manager did not come up in time with the settings (${n} of 3)"
  done
  user_provision
  expect_eq 'slow manager, attempt 3: recorded as failed' "$PROV_RC $(manager_tmp) $(tmp_state | cut -d' ' -f1)" "0 ${R}/tmp failed"
  user_provision
  expect_eq 'slow manager: and not restarted for it again' "$PROV_RC $(manager_starts) $(tmp_state | cut -d' ' -f1)" '0 0 failed'
  rm -rf "${R}"
  legacy_box
  touch "${R}/fakedb/manager-slow"
  user_provision
  rm "${R}/fakedb/manager-slow"
  user_provision
  expect_eq 'slow manager once: converts at the next provision' \
    "$PROV_RC $(manager_tmp) $(tmp_state) $([ -e "${R}/var/lib/ficus/box-tmp/${BOX}/restarts" ] && echo counted)" \
    "0 ${R}/var/lib/ficus/box-tmp/${BOX}/tmp private "
  rm -rf "${R}"

  # The test unit passes but the manager itself does not start with them.
  legacy_box
  touch "${R}/fakedb/manager-refuses"
  user_provision
  expect_eq 'manager refuses: the box runs again on the shared /tmp' \
    "$PROV_RC $(manager_starts) $(manager_tmp) $(tmp_state | cut -d' ' -f1)" "0 1 ${R}/tmp failed"
  user_provision
  expect_eq 'manager refuses: later provisions do not restart it again' "$PROV_RC $(manager_starts)" '0 0'
  rm -rf "${R}"

  # A missing directory stops the box from starting; a provision repairs it.
  make_host
  docker_shims
  user_provision
  rm -rf "${R}/var/lib/ficus/box-tmp/${BOX}/tmp"
  user_provision
  expect_eq 'missing directory: a provision names and recreates it' \
    "$PROV_RC $(grep -c "NOTE /var/lib/ficus/box-tmp/${BOX}/tmp was missing" "${R}/stderr.log") $(tmp_mode "/${BOX}/tmp")" '0 1 1777'
  rm -rf "${R}"

  # An older Core removes a box without its manager drop-in, and a new box can
  # get the same uid. The directory it still starts from must stay.
  make_host
  OTHER_DROPIN="${R}/etc/systemd/system/user@1002.service.d/50-ficus-box-tmp.conf"
  mkdir -p "${R}/var/lib/ficus/box-tmp/box_dead00000000/tmp" "${OTHER_DROPIN%/*}"
  echo 'BindPaths=/var/lib/ficus/box-tmp/box_dead00000000/tmp:/tmp' >"${OTHER_DROPIN}"
  printf 'box_bbbbbbbbbbbb:x:1002:1002::%s/home/box_bbbbbbbbbbbb:/bin/bash\n' "${R}" >>"${R}/fakedb/passwd"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'reused uid: a directory a live manager still names is kept' "$(tmp_mode /box_dead00000000/tmp | wc -l)" 1
  rm "${OTHER_DROPIN}"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'reused uid: and goes once nothing names it' "$(ls "${R}/var/lib/ficus/box-tmp")" "${BOX}"
  rm -rf "${R}"

  # Core holds the socket closed during idle adoption: the restarted manager
  # must not find it enabled, or it would open it before the box is ready.
  legacy_box
  SOCKET_LINK="${R}/home/${BOX}/.config/systemd/user/sockets.target.wants/ficus-sandbox-server.socket"
  rm -f "${R}/fakedb/active-ficus-sandbox-server.socket"
  shim observe-link "[ -L '${SOCKET_LINK}' ] && echo enabled || echo disabled"
  sed -i "2i observe-link >>'${R}/link-at-start'" "${R}/.shims/fake-manager-start"
  user_provision --defer-socket-start
  expect_eq 'deferred socket: disabled while the manager restarts, enabled after' \
    "$PROV_RC $(head -n 1 "${R}/link-at-start") $([[ -L ${SOCKET_LINK} ]] && echo enabled)" '0 disabled enabled'
  rm -rf "${R}"

  # Changing to system mode drops the manager's drop-in; removal drops the rest.
  make_host
  docker_shims
  user_provision
  printf '[Service]\n' >"$(manager_dropins)/operator.conf"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'mode change: only our manager drop-in goes' "$PROV_RC $(ls "$(manager_dropins)")" '0 operator.conf'
  expect_eq 'mode change: the directories stay' "$(tmp_mode "/${BOX}/tmp")" 1777
  mkdir -p "${R}/var/lib/ficus/box-tmp/box_bbbbbbbbbbbb/tmp"
  remove_run
  expect_eq 'removal: deletes only its own private directories and cleanup rule' \
    "$PROV_RC $(ls "${R}/var/lib/ficus/box-tmp") $(ls "${R}/etc/tmpfiles.d")" '0 box_bbbbbbbbbbbb '
  rm -rf "${R}"

  # -- reserved box ports ---------------------------------------------------------
  # The kernel's ephemeral range contains the box range, so an outgoing loopback
  # connection could take a box port and stop that box's socket from binding.
  # Every provision reserves the range, live and across reboots, and keeps any
  # reservation that already existed.
  PROC_PORTS=proc/sys/net/ipv4/ip_local_reserved_ports
  SYSCTL_DROPIN=etc/sysctl.d/90-ficus-box-ports.conf
  make_host
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'reservation: provision succeeds' "$PROV_RC" 0
  expect_eq 'reservation: the live list now holds the callback port and the box range' \
    "$(cat "${R}/${PROC_PORTS}")" '50080,50100-59999'
  expect_eq 'reservation: persisted for boot' \
    "$(grep -v '^#' "${R}/${SYSCTL_DROPIN}")" 'net.ipv4.ip_local_reserved_ports = 50080,50100-59999'
  rm -rf "${R}"

  make_host
  printf '8080,9000-9010\n' >"${R}/${PROC_PORTS}"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'reservation merge: existing reservations are kept, live' \
    "$(cat "${R}/${PROC_PORTS}")" '8080,9000-9010,50080,50100-59999'
  expect_eq 'reservation merge: and for boot' \
    "$(grep -v '^#' "${R}/${SYSCTL_DROPIN}")" 'net.ipv4.ip_local_reserved_ports = 8080,9000-9010,50080,50100-59999'
  rm -rf "${R}"

  # The kernel prints its list merged into maximal ranges.
  make_host
  printf '50000-50090,50100-61000\n' >"${R}/${PROC_PORTS}"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'reservation already covered: live list untouched' "$(cat "${R}/${PROC_PORTS}")" '50000-50090,50100-61000'
  expect_eq 'reservation already covered: boot drop-in records the live list' \
    "$(grep -v '^#' "${R}/${SYSCTL_DROPIN}")" 'net.ipv4.ip_local_reserved_ports = 50000-50090,50100-61000'
  rm -rf "${R}"

  make_host
  printf '50080,50100-55000\n' >"${R}/${PROC_PORTS}"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'reservation partly covered: completed' "$(cat "${R}/${PROC_PORTS}")" '50080,50100-55000,50080,50100-59999'
  rm -rf "${R}"

  # A host that cannot set it still provisions, loudly.
  make_host
  rm "${R}/${PROC_PORTS}"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'reservation unavailable: provision still succeeds' "$PROV_RC" 0
  expect_eq 'reservation unavailable: warns' \
    "$(grep -c 'WARNING could not reserve the Ficus port range' "${R}/stderr.log")" 1
  rm -rf "${R}"

  # -- box port guard -------------------------------------------------------------
  # Box processes may not bind the Ficus range. In user mode the box's own
  # systemd --user manager (inside the guarded slice) binds the box socket, so
  # exactly that port stays allowed.
  guard_deny_lines=$'SocketBindDeny=ipv4:tcp:50080\nSocketBindDeny=ipv6:tcp:50080\nSocketBindDeny=ipv4:tcp:50100-59999\nSocketBindDeny=ipv6:tcp:50100-59999'
  make_host
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'system port guard: denies the whole range in the box slice, allows nothing' \
    "$(cat "${R}/etc/systemd/system/ficus-box-${BOX}.slice.d/60-ficus-box-ports.conf")" \
    "$(printf '[Slice]\n%s' "${guard_deny_lines}")"
  expect_eq 'system port guard: the socket unit stays outside the box slice (PID1 binds it there)' \
    "$(grep -c '^Slice=' "${R}/etc/systemd/system/ficus-box-${BOX}.socket" || true)" 0
  expect_eq 'system port guard: says when systemd cannot enforce it' \
    "$(grep -c 'port guard (SocketBindDeny) is not enforced' "${R}/stderr.log")" 1
  rm -rf "${R}"

  make_host
  provision --sandbox-id squad_x --unit-mode user
  expect_eq 'user port guard: allows only its own port, then denies the range' \
    "$(cat "${R}/etc/systemd/system/user-1001.slice.d/60-ficus-box-ports.conf")" \
    "$(printf '[Slice]\nSocketBindAllow=ipv4:tcp:20001\n%s' "${guard_deny_lines}")"
  expect_eq 'user port guard: the guard dry run renders the installed file' \
    "$(PATH="${R}/.shims:${PATH}" STUB_R="${R}" FICUS_HOST_ROOT="${R}" bash "${TARGET}" --unix-user "${BOX}" --port 20001 --unit-mode user --print-port-guard)" \
    "$(cat "${R}/etc/systemd/system/user-1001.slice.d/60-ficus-box-ports.conf")"
  # Switching modes moves the guard with the slice.
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'mode switch: the user-slice guard is gone' \
    "$([[ -e ${R}/etc/systemd/system/user-1001.slice.d/60-ficus-box-ports.conf ]] && echo present || echo gone)" gone
  expect_eq 'mode switch: the system-slice guard is in place' \
    "$([[ -f ${R}/etc/systemd/system/ficus-box-${BOX}.slice.d/60-ficus-box-ports.conf ]] && echo present || echo gone)" present
  rm -rf "${R}"

  # -- busy port --------------------------------------------------------------------
  # systemctl only says "Job failed". Provisioning prints systemd's own reason
  # and the port's holder, and exits 75 (transient, Core retries) only when the
  # port is really held.
  for mode in system user; do
    sandbox_id=agent_busy
    [ "$mode" = system ] || sandbox_id=squad_busy
    make_host
    touch "${R}/fakedb/fail-start"
    printf 'ESTAB 0 0 127.0.0.1:20001 127.0.0.1:50080 users:(("sshd",pid=4242,fd=9))\n' >"${R}/fakedb/port-holder"
    printf 'ficus.socket: Failed to create listening socket (127.0.0.1:20001): Address already in use\n' >"${R}/fakedb/journal"
    provision --sandbox-id "$sandbox_id" --unit-mode "$mode"
    expect_eq "$mode busy port: exits with the port-busy status" "$PROV_RC" 75
    expect_eq "$mode busy port: no UID marker" "$(grep -c '^FICUS_BOX_UID=' "${R}/stdout.log" || true)" 0
    expect_eq "$mode busy port: prints the marker line" \
      "$(grep -c '^box-provision.sh: FICUS_BOX_PORT_BUSY port=20001$' "${R}/stderr.log")" 1
    expect_eq "$mode busy port: prints the holder" "$(grep -c 'users:(("sshd",pid=4242' "${R}/stderr.log")" 1
    expect_eq "$mode busy port: prints systemd's reason" "$(grep -c 'Address already in use' "${R}/stderr.log")" 1
    expect_eq "$mode busy port: asked ss for the exact port" \
      "$(grep -c '^ss -Htanp sport = :20001$' "${R}/calls.log")" 1
    if [ "$mode" = system ]; then
      expect_eq 'system busy port: journal of the system socket unit' \
        "$(grep -c "^journalctl --no-pager -n 20 -u ficus-box-${BOX}.socket$" "${R}/calls.log")" 1
    else
      expect_eq 'user busy port: journal of the user socket unit under the box uid' \
        "$(grep -c '^journalctl --no-pager -n 20 _UID=1001 USER_UNIT=ficus-sandbox-server.socket$' "${R}/calls.log")" 1
    fi
    rm -rf "${R}"
  done

  # systemd's reason alone is enough (the holder may already be gone).
  make_host
  touch "${R}/fakedb/fail-start"
  printf 'Failed to create listening socket (127.0.0.1:20001): Address already in use\n' >"${R}/fakedb/journal"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'busy port from the journal alone: still the port-busy status' "$PROV_RC" 75
  rm -rf "${R}"

  # Any other socket failure stays a plain (terminal) failure.
  make_host
  touch "${R}/fakedb/fail-start"
  printf 'ficus.socket: Failed with result resources\n' >"${R}/fakedb/journal"
  provision --sandbox-id agent_x --unit-mode system
  expect_eq 'other socket failure: generic failure status' "$PROV_RC" 1
  expect_eq 'other socket failure: still prints systemd reason' "$(grep -c 'Failed with result resources' "${R}/stderr.log")" 1
  expect_eq 'other socket failure: no port-busy marker' "$(grep -c FICUS_BOX_PORT_BUSY "${R}/stderr.log" || true)" 0
  rm -rf "${R}"

  # Across every harness run above: no host-script path opened a login-class
  # logind session for a box user.
  expect_eq 'no harness run opened a logind session for a box user' "$(cat "${STUB_SESSIONS_LOG}")" ''
  rm -f "${STUB_SESSIONS_LOG}"
fi

# Provisioning ONE box never inspects the machine's OTHER boxes. A machine-wide
# legacy-layout scan here (from the Tau-to-Ficus host migration) refused a box
# whenever any sibling box home was momentarily half-built or half-removed, and
# left the refused box stuck behind an unverifiable stop (2026-10-30). Machines
# that still need the migration are gated at the machine level: bootstrap.sh
# refuses them and the worker's boot reconcile defers them.
provision_body=$(sed -n '/^provision_box() {/,/^}/p' "$TARGET")
expect_eq 'provision_box does not run a machine-wide layout scan' \
  "$(grep -c 'require_machine_layout_ready' <<<"${provision_body}" || true)" 0
expect_eq 'box-provision.sh has no scan over every /home/box_* home' \
  "$(grep -cE 'home/box_\*' "$TARGET" || true)" 0

# The host scripts reach a box user's manager without --machine=<user>@.host,
# which opens a login-class logind session on every call (2026-12-15).
for script in box-provision.sh box-cgroup.integration.sh; do
  expect_eq "${script} never uses the --machine transport into a user manager" \
    "$(grep -v '^[[:space:]]*#' "${SCRIPT_DIR}/${script}" | grep -cE -- '--machine|machinectl|[[:space:]]-M[[:space:]]' || true)" 0
done

printf '\n%d passed, %d failed\n' "${PASS}" "${FAIL}"
[[ ${FAIL} -eq 0 ]]
