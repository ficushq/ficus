#!/usr/bin/env bash
# REAL systemd/rootless Docker proof. NEVER run on a shared or live host.
# The normal PR CI job owns a disposable GitHub-hosted Ubuntu 24.04 VM.
set -euo pipefail

# Fail before any mutation, not a skip/success on unsupported environments.
if [ "${FICUS_TEST_DISPOSABLE_SYSTEMD:-}" != 1 ] || [ "${GITHUB_ACTIONS:-}" != true ] ||
  [ "${RUNNER_ENVIRONMENT:-}" != github-hosted ]; then
  echo 'Requires an explicitly opted-in disposable GitHub-hosted systemd VM' >&2
  exit 2
fi
[ "$(id -u)" = 0 ]
[ "$(cat /proc/1/comm)" = systemd ]
[ -z "${FICUS_HOST_ROOT:-}" ]
[ ! -e /opt/ficus ] && [ ! -L /opt/ficus ]
[ ! -e /etc/sysctl.d/90-ficus-box-ports.conf ]
if getent passwd | grep -q '^box_'; then
  echo 'Existing box accounts: refusing host' >&2
  exit 2
fi
# shellcheck source=/dev/null
. /etc/os-release
[ "$ID" = ubuntu ] && [ "$VERSION_ID" = 24.04 ]
[ -e /sys/fs/cgroup/cgroup.controllers ]
for tool in dockerd-rootless-setuptool.sh docker rootlesskit newuidmap slirp4netns python3 tmux; do command -v "$tool"; done
[ -x /usr/lib/systemd/systemd-socket-proxyd ]
# Core's own monitor commands, written by box-cgroup-monitor.ts.
MONITOR_COMMANDS="${FICUS_CI_MONITOR_DIR:?}"
[ -s "$MONITOR_COMMANDS/launch.sh" ] && [ -s "$MONITOR_COMMANDS/probe.sh" ]
MONITOR_DIR_NAME="$(cat "$MONITOR_COMMANDS/dir")"

TARGET="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/box-provision.sh"
TRACE="${TARGET%/*}/box-provision-ci-trace.sh"
CAPTURE="${TARGET%/*}/box-provision-ci-capture.sh"
# Where Core's SSH commands start as root: a directory no box user can enter.
cd /root
BOX="box_$(printf '%s' "${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}-${RANDOM}" | sha256sum | cut -c1-12)"
if id -u "$BOX" >/dev/null 2>&1; then exit 2; fi
OTHER="box_$(printf '%s' "$BOX-other" | sha256sum | cut -c1-12)"
if id -u "$OTHER" >/dev/null 2>&1 || [ -e /var/lib/ficus ]; then exit 2; fi
reserved="$(cat /proc/sys/net/ipv4/ip_local_reserved_ports)"
uid='' owned=false caller=''

# The box user's own manager, reached as box-provision.sh's sysu reaches it:
# systemctl --user run AS the box user (runuser's PAM stack has no
# pam_systemd) against /run/user/<uid>. Never --machine=<user>@.host, which
# opens a login-class logind session on every call. Answers only while the
# manager runs; userctl below starts it first.
manager_ctl() { # SECONDS UID SYSTEMCTL_ARGS...
  local limit="$1" id="$2"
  shift 2
  timeout --kill-after=2s "$limit" runuser -u "$BOX" -- \
    env -u DBUS_SESSION_BUS_ADDRESS "XDG_RUNTIME_DIR=/run/user/$id" systemctl --user "$@"
}
manager_running() { systemctl is-active --quiet "user@$1.service"; }

# CI fixture only: no credentials/config dumps or host-wide journal. Collect
# evidence before destroying the account, including when provisioning failed.
diagnose_runtime_failure() {
  local uid="$1"
  echo "Rootless runtime failure diagnostics for $BOX (uid=$uid)"
  # The manager itself: what it still holds, pending jobs, and what it logged.
  timeout --kill-after=2s 5s systemctl status --no-pager --lines=0 "user@$uid.service" || true
  timeout --kill-after=2s 5s systemctl show -p TimeoutStopUSec -p DropInPaths "user@$uid.service" || true
  timeout --kill-after=2s 5s systemctl list-jobs --no-pager || true
  manager_ctl 5s "$uid" list-jobs --no-pager || true
  # What each of the box's processes is waiting for.
  local pid
  for pid in $(pgrep -u "$uid" | head -n 20); do
    echo "pid $pid: $(tr '\\0' ' ' <"/proc/$pid/cmdline" | cut -c1-160) wchan=$(cat "/proc/$pid/wchan")"
    head -n 6 "/proc/$pid/stack"
  done 2>/dev/null || true
  timeout --kill-after=2s 5s ss -xanp 2>/dev/null | grep "/run/user/$uid/" | cut -c1-200 | head -n 40 || true
  timeout --kill-after=2s 5s journalctl --no-pager --boot --lines=60 --output=short-monotonic \
    "_UID=$uid" _COMM=systemd + "_PID=1" "UNIT=user@$uid.service" + "_PID=1" "UNIT=user-runtime-dir@$uid.service" || true
  manager_running "$uid" && manager_ctl 5s "$uid" \
    show docker.service -p ActiveState -p SubState -p Result -p ExecMainStatus -p ControlGroup || true
  timeout --kill-after=2s 5s journalctl --no-pager --boot --lines=80 --output=short-monotonic \
    "_UID=$uid" _SYSTEMD_USER_UNIT=docker.service || true
}

# Every process/container belongs to this exact freshly created account. Never
# use host-wide Docker cleanup, process-name kills, or another fixture's data.
cleanup() {
  local rc=$?
  trap - EXIT
  if [ "$owned" = true ]; then
    # A failed provision may already have created the user/manager.
    uid="$(id -u "$BOX" 2>/dev/null)" || uid=''
    if [ -n "$uid" ]; then
      if [ "$rc" -ne 0 ]; then diagnose_runtime_failure "$uid"; fi
      if id -u "$OTHER" >/dev/null 2>&1; then
        timeout --kill-after=5s 60s bash "$TARGET" --unix-user "$OTHER" --remove || rc=1
      fi
      rm -rf -- "/etc/systemd/system/ficus-box-$OTHER.service.d"
      # A manager that is not running has nothing to stop; do not start one.
      if manager_running "$uid"; then
        manager_ctl 10s "$uid" stop \
          ficus-sandbox-server.socket ficus-sandbox-server-proxy.service ficus-sandbox-server.service docker.service || rc=1
      fi
      timeout --kill-after=5s 10s loginctl disable-linger "$BOX" || rc=1
      timeout --kill-after=5s 10s systemctl stop "user@$uid.service" || rc=1
      rm -f -- "/etc/systemd/system/user-$uid.slice.d/50-ficus-box.conf" \
        "/etc/systemd/system/user-$uid.slice.d/60-ficus-box-ports.conf"
      rmdir -- "/etc/systemd/system/user-$uid.slice.d" || rc=1
      rm -f -- "/etc/systemd/system/user@$uid.service.d/50-ficus-box-tmp.conf" "/etc/tmpfiles.d/ficus-box-$BOX.conf"
      rmdir -- "/etc/systemd/system/user@$uid.service.d" 2>/dev/null || true
      for slice in system.slice user.slice user-0.slice ficus.slice ficus-box.slice; do
        rm -f -- "/etc/systemd/system/$slice.d/50-ficus-memory-floor.conf"
        rmdir -- "/etc/systemd/system/$slice.d" 2>/dev/null || true
      done
      rm -f -- "/etc/systemd/user/ficus-docker.slice.d/50-ficus-oomd.conf"
      rmdir -- /etc/systemd/user/ficus-docker.slice.d 2>/dev/null || true
    fi
    if [ -n "$uid" ]; then timeout --kill-after=5s 10s userdel --remove "$BOX" || rc=1; fi
    rm -rf -- /opt/ficus /var/lib/ficus/box-tmp
    rm -f -- /etc/systemd/system/ficus-box-tmp@.service
    rm -f /etc/sysctl.d/90-ficus-box-ports.conf
    printf '%s\n' "$reserved" >/proc/sys/net/ipv4/ip_local_reserved_ports
    timeout --kill-after=5s 10s systemctl daemon-reload || rc=1
  fi
  if [ -n "$caller" ]; then rm -rf -- "$caller"; fi
  exit "$rc"
}
trap cleanup EXIT
# A command that fails without a message (a timeout, say) still names its line.
set -E
trap 'echo "Fixture command failed: line $LINENO, status $?" >&2' ERR
trap 'exit 130' INT
trap 'exit 143' TERM
owned=true
# Deliberately inaccessible caller config: HOME-only isolation reproduced the
# Docker setuptool failure on the first PR run. Keep this poison in every phase.
# Under /root, so the box can neither read nor recreate it in its own /tmp.
caller="$(mktemp -d /root/ficus-cgroup-caller.XXXXXX)"
export XDG_CONFIG_HOME="$caller/config" XDG_DATA_HOME="$caller/data" XDG_CACHE_HOME="$caller/cache"
export DOCKER_CONFIG="$caller/docker" DOCKER_HOST="unix://$caller/docker.sock" DOCKER_CONTEXT=caller-context

provision() { # [SCRIPT]
  local TARGET="${1:-$TARGET}"
  # Small bounded fixture: 1 CPU and 512 MiB for the entire box, no load test.
  # Own a bounded full stdout+stderr record and publish it with the original
  # exit code before teardown can obscure it. The unprivileged workflow also
  # publishes failed output to its step summary; no summary path reaches root.
  bash "$CAPTURE" 150s bash "$TRACE" "$TARGET" --sandbox-id squad_cgroup_ci --unix-user "$BOX" \
    --unit-mode user --with-docker --port 50123 --nproc 2 --memtotal-kb 1048576
  uid="$(id -u "$BOX")"
}
# Start (or wait for) the manager through PID1, then call into it.
userctl() { timeout --kill-after=5s 30s systemctl start "user@$uid.service" && manager_ctl 30s "$uid" "$@"; }
as_box() {
  timeout --kill-after=5s 40s runuser -u "$BOX" -- \
    env -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
    "HOME=/home/$BOX" "XDG_CONFIG_HOME=/home/$BOX/.config" \
    "XDG_DATA_HOME=/home/$BOX/.local/share" "XDG_CACHE_HOME=/home/$BOX/.cache" \
    "DOCKER_CONFIG=/home/$BOX/.docker" "DOCKER_HOST=unix:///run/user/$uid/docker.sock" \
    "XDG_RUNTIME_DIR=/run/user/$uid" \
    "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus" "$@"
}
docker_box() { as_box docker --host="unix:///run/user/$uid/docker.sock" "$@"; }

# Name the failing check: a bare [ ] under set -e fails without saying which.
check() { # DESCRIPTION ACTUAL EXPECTED
  if [ "$2" != "$3" ]; then
    printf 'CHECK FAILED: %s: expected %q, got %q\n' "$1" "$3" "$2" >&2
    return 1
  fi
}
assert_pid() {
  local pid="$1" role="$2" cg
  cg="$(sed -n 's/^0:://p' "/proc/$pid/cgroup")"
  case "$cg" in "$parent"/*) ;; *)
    echo "$role escaped box boundary: $cg" >&2
    return 1
    ;;
  esac
  printf '%s pid=%s cgroup=%s\n' "$role" "$pid" "$cg"
}
assert_caps() {
  local quota period extra high page_size
  parent="/user.slice/user-$uid.slice"
  [ "$(systemctl show -p ControlGroup --value "user@$uid.service")" = "$parent/user@$uid.service" ]
  [ "$(cat "/sys/fs/cgroup$parent/memory.max")" = 536870912 ]
  # A 1 GiB host keeps a 512 MiB reserve, so the cap is the other 512 MiB and
  # the soft cap 256 MiB below it (docs/wiki/machines/memory-model.md). The
  # previous 45% value must NOT pass.
  high="$(cat "/sys/fs/cgroup$parent/memory.high")"
  page_size="$(getconf PAGESIZE)"
  [ "$high" -eq "$((268435456 / page_size * page_size))" ]
  # The floor and swap share the provisioner computed for this host reach the
  # kernel (page-rounded); the slice is never left unprotected.
  local expected low swap
  expected="$(bash "$TARGET" --print-slice-limits --memtotal-kb 1048576 --nproc 2 --unix-user "$BOX" --sandbox-id squad_cgroup_ci --with-docker)"
  low="$(sed -n 's/^MemoryLow=//p' <<<"$expected")"
  swap="$(sed -n 's/^MemorySwapMax=//p' <<<"$expected")"
  check 'box floor is set' "$([ "$low" -gt 0 ] && echo yes)" yes
  check 'box memory.low' "$(cat "/sys/fs/cgroup$parent/memory.low")" "$((low / page_size * page_size))"
  check 'box memory.swap.max' "$(cat "/sys/fs/cgroup$parent/memory.swap.max")" "$((swap / page_size * page_size))"
  check 'user.slice floor' "$([ "$(systemctl show -p MemoryLow --value user.slice)" -gt 0 ] && echo yes)" yes
  check 'system.slice floor' "$([ "$(systemctl show -p MemoryLow --value system.slice)" -gt 0 ] && echo yes)" yes
  # systemd 255 accepts the oomd policy on the server unit and Docker's slice.
  # `show` prints the limit as a fraction of 2^32: 50% is 2147483648.
  check 'server unit delegation and oomd policy' \
    "$(userctl show -p Delegate -p DelegateSubgroup -p ManagedOOMMemoryPressure -p ManagedOOMMemoryPressureLimit \
      ficus-sandbox-server.service | LC_ALL=C sort | paste -sd' ' -)" \
    'Delegate=yes DelegateSubgroup=supervisor ManagedOOMMemoryPressure=kill ManagedOOMMemoryPressureLimit=2147483648'
  check 'Docker slice oomd policy' "$(userctl show -p ManagedOOMMemoryPressure --value ficus-docker.slice)" kill
  read -r quota period extra <"/sys/fs/cgroup$parent/cpu.max"
  [ -z "$extra" ] && [ "$quota" -gt 0 ] && [ "$quota" -eq "$period" ]
  [ "$(docker_box info --format '{{.CgroupDriver}} {{.CgroupVersion}}')" = 'systemd 2' ]
  # The box UID cannot raise its ancestor's root-owned CPU or memory limits.
  # Expansion belongs to the unprivileged child shell, not the root test shell.
  # shellcheck disable=SC2016
  if as_box sh -c 'printf max >"$1/memory.max"' sh "/sys/fs/cgroup$parent" 2>/dev/null; then return 1; fi
  # shellcheck disable=SC2016
  if as_box sh -c 'printf "max 100000" >"$1/cpu.max"' sh "/sys/fs/cgroup$parent" 2>/dev/null; then return 1; fi
  [ "$(cat "/sys/fs/cgroup$parent/memory.max")" = 536870912 ]
}
assert_workload() { # PHASE [CONTAINER_PARENT]
  local phase="$1" container_parent="${2:-}" cid scope pids pid role
  local -a parent_args=()
  if [ -n "$container_parent" ]; then parent_args=("--cgroup-parent=$container_parent"); fi
  assert_caps
  # No network, no restart policy, tiny sleeping payload, hard lifetime even if
  # the assertion fails and Docker stops answering. Only one container at a time.
  cid="$(docker_box create --name "$phase" --network=none --restart=no --stop-timeout=3 \
    "${parent_args[@]}" busybox:1.37.0 sleep 120)"
  docker_box start "$cid" >/dev/null
  scope="$(userctl show -p ControlGroup --value "docker-$cid.scope")"
  case "$scope" in "$parent/user@$uid.service/"*) ;; *)
    echo "payload scope escaped: $scope" >&2
    return 1
    ;;
  esac
  if [ -z "$container_parent" ]; then
    [ "$scope" = "$parent/user@$uid.service/ficus.slice/ficus-docker.slice/docker-$cid.scope" ]
  fi
  pids="$(cat "/sys/fs/cgroup$scope/cgroup.procs")"
  [ -n "$pids" ]
  for pid in $pids; do assert_pid "$pid" payload; done
  for role in dockerd containerd; do
    pids="$(pgrep -u "$uid" -x "$role")"
    [ -n "$pids" ]
    for pid in $pids; do assert_pid "$pid" "$role"; done
  done
  pids="$(pgrep -u "$uid" -f containerd-shim-runc-v2)"
  [ -n "$pids" ]
  for pid in $pids; do assert_pid "$pid" shim; done
  assert_pid "$(userctl show -p MainPID --value docker.service)" rootlesskit
  [ "$(cat "/sys/fs/cgroup$parent/memory.current")" -gt 0 ]
  [ "$(awk '$1 == "usage_usec" {print $2}' "/sys/fs/cgroup$parent/cpu.stat")" -gt 0 ]
  docker_box rm --force "$cid" >/dev/null
  echo "PASS real cgroup ancestry and caps: $phase"
}

# The sandbox server's own steps (packages/sandbox-server/src/services/
# workload-cgroup.ts), run by python under a unit with the same delegation
# settings, in both managers: start in supervisor/, enable memory+pids below
# the unit, mark supervisor user.oomd_omit, and move a child into
# workload/inv-<id>. Proves ownership, xattr and controller semantics on real
# systemd 255 + kernel; oomd itself is not exercised here.
WORKLOAD_PROBE='
import os, subprocess, sys, time
own = open("/proc/self/cgroup").read().strip().split("::", 1)[1]
assert own.endswith("/supervisor"), own
sup = "/sys/fs/cgroup" + own
unit = os.path.dirname(sup)
with open(unit + "/cgroup.subtree_control", "w") as f: f.write("+memory +pids")
os.setxattr(sup, "user.oomd_omit", b"1")
os.makedirs(unit + "/workload/inv-ci", exist_ok=True)
with open(unit + "/workload/cgroup.subtree_control", "w") as f: f.write("+memory +pids")
child = subprocess.Popen(["sleep", "60"])
with open(unit + "/workload/inv-ci/cgroup.procs", "w") as f: f.write(str(child.pid))
with open(sys.argv[1], "w") as f: f.write(unit)
time.sleep(60)
'
assert_delegated_workloads() { # MANAGER(system|user)
  local manager="$1" marker_dir marker unit_cg
  # The box user writes its unit's cgroup path here; never into the poisoned
  # caller dir, and not in /tmp, which is the box's own (assert_private_tmp).
  marker_dir="$(mktemp -d "/home/$BOX/ficus-delegate.XXXXXX")"
  chown "$BOX" "$marker_dir"
  marker="$marker_dir/unit"
  local -a run=(timeout --kill-after=5s 30s)
  if [ "$manager" = system ]; then
    run+=(systemd-run --uid "$BOX" --gid "$BOX")
  else
    # The box manager, reached as userctl reaches it (no logind session).
    timeout --kill-after=5s 30s systemctl start "user@$uid.service"
    run+=(runuser -u "$BOX" -- env -u DBUS_SESSION_BUS_ADDRESS "XDG_RUNTIME_DIR=/run/user/$uid" systemd-run --user)
  fi
  run+=(--unit "ficus-ci-delegate-$manager" --collect
    -p Delegate=yes -p DelegateSubgroup=supervisor -p ManagedOOMMemoryPressure=kill -p ManagedOOMMemoryPressureLimit=50%)
  "${run[@]}" /usr/bin/python3 -c "$WORKLOAD_PROBE" "$marker"
  for _ in $(seq 1 100); do [ -s "$marker" ] && break; sleep 0.1; done
  unit_cg="$(cat "$marker")"
  python3 - "$unit_cg" <<'PY'
import os, sys
unit = sys.argv[1]
assert os.getxattr(unit + "/supervisor", "user.oomd_omit") == b"1"
pids = open(unit + "/workload/inv-ci/cgroup.procs").read().split()
assert len(pids) == 1, pids
assert os.path.exists(unit + "/workload/inv-ci/memory.current"), "memory controller missing in the leaf"
assert open(unit + "/supervisor/cgroup.procs").read().split(), "server left its supervisor subgroup"
PY
  if [ "$manager" = system ]; then
    timeout --kill-after=5s 20s systemctl stop "ficus-ci-delegate-$manager.service"
  else
    userctl stop "ficus-ci-delegate-$manager.service"
  fi
  rm -rf -- "$marker_dir"
  echo "PASS delegated workload cgroups: $manager manager"
}

# nix-store-cleanup.sh reads box homes as root and stops at any file system mounted
# inside one. A running container with a volume must not look like that, or no
# machine with one would ever get a complete report.
assert_store_cleanup_reads_docker_home() {
  local cid pid state
  cid="$(docker_box create --name store-cleanup --network=none --restart=no --stop-timeout=3 \
    -v store-cleanup-data:/data busybox:1.37.0 sh -c 'echo x >/data/x; sleep 120')"
  docker_box start "$cid" >/dev/null
  pid="$(docker_box inspect -f '{{.State.Pid}}' "$cid")"
  check 'the container has an overlay root and a volume' \
    "$(awk '$5 == "/" { root = / - (fuse\.)?(fuse-)?overlay/ } $5 == "/data" { data = 1 } END { print root "" data }' "/proc/$pid/mountinfo")" 11
  state="$(mktemp -d /root/ficus-store-cleanup.XXXXXX)"
  check 'the Nix store cleanup reads a home with a running container completely' "$(
    bash -c '
      . "$1"
      STATE_DIR=$2 WORK=$2/work SCAN_UNTIL=$(($(now) + 60))
      mkdir "$WORK"
      printf "mounts=%s " "$(mounts_below "/home/$3" | wc -l)"
      if scan_owner box "$3" "/home/$3"; then echo read; else echo "$SCAN_ERROR"; fi
    ' _ "${TARGET%/*}/nix-store-cleanup.sh" "$state" "$BOX"
  )" 'mounts=0 read'
  rm -rf -- "$state"
  docker_box rm --force "$cid" >/dev/null
  docker_box volume rm store-cleanup-data >/dev/null
}

# systemd-oomd can kill docker.service alone: its cgroup holds rootlesskit,
# dockerd, containerd and the shims, while payloads live in sibling scopes and
# survive. The user manager restarts Docker into a new rootless namespace that
# cannot stop a payload running as a non-root container user, and without the
# provisioned ExecStartPre recovery its next start fails with "container with
# given ID already exists" (2026-11-30). Kill exactly that cgroup, as oomd
# does, and require Docker's own restart policy to bring the container back.
assert_killed_daemon_recovery() {
  local kept idle kept_pid idle_pid daemon daemon_cg state
  # The hook runs the installed copy, as bootstrap.sh installs it on a host.
  install -D -m 0755 "$TARGET" /opt/ficus/bin/box-provision.sh
  # Tiny sleeping payloads with no network and a hard lifetime; one keeps a
  # restart policy, the other has none and must stay stopped.
  kept="$(docker_box run -d --name killed-daemon-kept --network=none --restart=unless-stopped \
    --user 65534:65534 busybox:1.37.0 sleep 300)"
  idle="$(docker_box run -d --name killed-daemon-idle --network=none --restart=no \
    --user 65534:65534 busybox:1.37.0 sleep 300)"
  kept_pid="$(docker_box inspect -f '{{.State.Pid}}' "$kept")"
  idle_pid="$(docker_box inspect -f '{{.State.Pid}}' "$idle")"
  daemon="$(userctl show -p MainPID --value docker.service)"
  daemon_cg="$(userctl show -p ControlGroup --value docker.service)"
  check 'Docker service cgroup is in the box Docker slice' \
    "$daemon_cg" "$parent/user@$uid.service/ficus.slice/ficus-docker.slice/docker.service"
  printf 1 >"/sys/fs/cgroup$daemon_cg/cgroup.kill"
  # The orphan state this phase is about: daemon gone, payloads still alive.
  check 'payload outlives the killed daemon' "$(kill -0 "$kept_pid" 2>/dev/null && echo alive)" alive
  for _ in $(seq 1 120); do
    if [ "$(userctl show -p ActiveState --value docker.service)" = active ] &&
      [ "$(userctl show -p MainPID --value docker.service)" != "$daemon" ] &&
      [ "$(docker_box inspect -f '{{.State.Running}}' "$kept" 2>/dev/null)" = true ]; then
      break
    fi
    sleep 1
  done
  check 'Docker restarted after the kill' "$(userctl show -p ActiveState --value docker.service)" active
  state="$(docker_box inspect -f '{{.State.Running}} {{.State.Error}}' "$kept")"
  check 'restart-policy container runs again' "$state" 'true '
  check 'its orphaned predecessor was stopped' "$(kill -0 "$kept_pid" 2>/dev/null && echo alive || echo gone)" gone
  check 'no restart policy: orphan stopped too' "$(kill -0 "$idle_pid" 2>/dev/null && echo alive || echo gone)" gone
  check 'no restart policy: not started by recovery' "$(docker_box inspect -f '{{.State.Running}}' "$idle")" false
  docker_box start "$idle" >/dev/null
  check 'no restart policy: starts again on request' "$(docker_box inspect -f '{{.State.Running}}' "$idle")" true
  check 'recovery stopped both orphans' \
    "$(timeout --kill-after=2s 5s journalctl --no-pager --boot --output=cat "_UID=$uid" _SYSTEMD_USER_UNIT=docker.service |
      grep -c 'docker recovery: stopping orphaned container')" 2
  docker_box rm --force "$kept" "$idle" >/dev/null
  echo 'PASS killed-daemon recovery'
}

# Two real boxes on one host, one per unit mode: neither can list, read or
# replace what the other keeps in the world-writable directories, by the
# literal path. BOX runs in its user manager, OTHER in its own system unit.
SHARED_DIRS='/tmp /var/tmp /dev/shm /run/lock'
in_box() { # SCRIPT: as BOX, inside the namespaces of a process its manager started
  local pid
  pid="$(userctl show -p MainPID --value ficus-ci-tmp.service)"
  if [ "$pid" = 0 ]; then
    # Type=exec: started only once the process is inside its namespaces.
    timeout --kill-after=5s 30s runuser -u "$BOX" -- env -u DBUS_SESSION_BUS_ADDRESS "XDG_RUNTIME_DIR=/run/user/$uid" \
      systemd-run --user --quiet --collect --unit ficus-ci-tmp -p Type=exec /bin/sleep 600
    pid="$(userctl show -p MainPID --value ficus-ci-tmp.service)"
  fi
  timeout --kill-after=5s 60s nsenter --mount --ipc --target "$pid" runuser -u "$BOX" -- \
    env -u DOCKER_CONTEXT "HOME=/home/$BOX" "DOCKER_CONFIG=/home/$BOX/.docker" \
    "DOCKER_HOST=unix:///run/user/$uid/docker.sock" /bin/bash -c "$1" </dev/null
}
in_other() { # SCRIPT: as OTHER, inside the namespaces of its running unit
  timeout --kill-after=5s 60s nsenter --mount --ipc --target "$(systemctl show -p MainPID --value "ficus-box-$OTHER.service")" \
    runuser -u "$OTHER" -- /bin/bash -c "$1" </dev/null
}
provision_other() { # [SCRIPT]
  local TARGET="${1:-$TARGET}"
  bash "$CAPTURE" 150s bash "$TRACE" "$TARGET" --sandbox-id agent_tmp_ci --unix-user "$OTHER" \
    --unit-mode system --port 50124 --nproc 2 --memtotal-kb 1048576
}
# The state line one provision printed.
tmp_state() { sed -n 's/^box-provision.sh: FICUS_BOX_TMP box=[^ ]* state=//p' <<<"$1"; }
assert_private_tmp() {
  local dir manager out old=/tmp/ficus-ci-old-file kept broken unclear since backing=/var/lib/ficus/box-tmp
  manager="$(systemctl show -p MainPID --value "user@$uid.service")"
  provision_other
  # No server bundle here: keep the installed unit, with a sleeping main process.
  # Type=exec: start returns only once that process is inside its namespaces.
  install -d "/etc/systemd/system/ficus-box-$OTHER.service.d"
  printf '[Service]\nType=exec\nExecStart=\nExecStart=/bin/sleep 600\n' \
    >"/etc/systemd/system/ficus-box-$OTHER.service.d/ci.conf"
  systemctl daemon-reload
  systemctl start "ficus-box-$OTHER.service"
  for dir in $SHARED_DIRS; do
    in_box "umask 022; echo from-box >$dir/ficus-ci-name"
    # shellcheck disable=SC2016
    check "$dir: the other box cannot list it" "$(in_other "ls -A $dir")" ''
    check "$dir: nor read it" "$(in_other "cat $dir/ficus-ci-name 2>/dev/null || echo refused")" refused
    in_other "umask 022; echo from-other >$dir/ficus-ci-name; echo x >$dir/ficus-ci-other"
    check "$dir: writing the same name replaces nothing" "$(in_box "cat $dir/ficus-ci-name")" from-box
    check "$dir: and the first box sees nothing of the other" \
      "$(in_box "ls -A $dir | grep -c ficus-ci-other || true")" 0
    check "$dir: nothing reached the host's own directory" "$([ -e "$dir/ficus-ci-name" ] && echo yes || echo no)" no
  done
  for out in "/var/lib/ficus/box-tmp" "/var/lib/ficus/box-tmp/$BOX/tmp" "/proc/$manager/root/tmp"; do
    check "the other box cannot reach $out" "$(in_other "ls $out >/dev/null 2>&1 && echo reached || echo refused")" refused
  done
  # System V shared memory and POSIX message queues.
  in_box 'ipcmk --shmem 4096 >/dev/null && : >/dev/mqueue/ficus-ci-queue'
  check 'the box sees its own IPC objects' "$(in_box 'ipcs -m | grep -c "$(whoami | cut -c1-10)"; ls /dev/mqueue' | paste -sd' ' -)" '1 ficus-ci-queue'
  check 'the other box sees none' "$(in_other 'ipcs -m | grep -c 4096; ls /dev/mqueue' | paste -sd' ' -)" 0

  # Sockets in /tmp, each used by a second command of the same box.
  # shellcheck disable=SC2016
  in_box 'cd && pg=$(ls -d /usr/lib/postgresql/*/bin | tail -n 1) && "$pg/initdb" -D ci-pg -A trust >/dev/null &&
    "$pg/pg_ctl" -D ci-pg -w -l ci-pg.log -o "-k /tmp -c listen_addresses=" start >/dev/null'
  check 'Postgres over its /tmp socket' "$(in_box 'psql -h /tmp -d postgres -Atc "select 41 + 1"')" 42
  check 'which the other box does not see' "$(in_other '[ -e /tmp/.s.PGSQL.5432 ] && echo seen || echo no')" no
  # shellcheck disable=SC2016
  in_box '"$(ls -d /usr/lib/postgresql/*/bin | tail -n 1)/pg_ctl" -D ~/ci-pg -w -m fast stop >/dev/null'
  in_box 'mkdir -m 700 ~/ci-ssh && cd ~/ci-ssh && ssh-keygen -q -t ed25519 -N "" -f host && ssh-keygen -q -t ed25519 -N "" -f user &&
    chmod 600 host user && cp user.pub authorized && echo "[127.0.0.1]:50222 $(cat host.pub)" >known && printf "%s\n" "ListenAddress 127.0.0.1" "Port 50222" "HostKey $PWD/host" "PidFile $PWD/pid" \
      "AuthorizedKeysFile $PWD/authorized" "UsePAM no" "StrictModes no" >config && /usr/sbin/sshd -f "$PWD/config" &&
    ssh -F none -o ControlMaster=yes -S /tmp/ficus-ci-ssh -fN -p 50222 -i user -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$PWD/known" \
      -o LogLevel=ERROR 127.0.0.1 >/dev/null 2>&1'
  check 'SSH reuses a control path in /tmp' "$(in_box 'ssh -F none -S /tmp/ficus-ci-ssh ci true && echo reused')" reused
  check 'which the other box does not see' "$(in_other '[ -e /tmp/ficus-ci-ssh ] && echo seen || echo no')" no
  in_box 'ssh -F none -S /tmp/ficus-ci-ssh -O exit ci 2>/dev/null; kill "$(cat ~/ci-ssh/pid)"'

  # Docker resolves a /tmp path to the files the box's commands see.
  check 'Docker bind mount of a /tmp path' "$(in_box 'mkdir -p /tmp/ficus-ci-mount && echo in >/tmp/ficus-ci-mount/in &&
    docker run --rm --network=none -v /tmp/ficus-ci-mount:/m busybox:1.37.0 sh -c "cat /m/in; echo out >/m/out" &&
    cat /tmp/ficus-ci-mount/out' | paste -sd' ' -)" 'in out'

  # An agent box's server stops when idle: its files must still be there after.
  systemctl restart "ficus-box-$OTHER.service"
  check 'files survive a restart of the unit' "$(in_other 'cat /tmp/ficus-ci-name /var/tmp/ficus-ci-name' | paste -sd' ' -)" \
    'from-other from-other'
  # The boot-time cleanup, for this box's rule only.
  systemctl stop "ficus-box-$OTHER.service"
  systemd-tmpfiles --create --remove --boot "/etc/tmpfiles.d/ficus-box-$OTHER.conf"
  systemctl start "ficus-box-$OTHER.service"
  check 'boot empties /tmp and keeps /var/tmp' \
    "$(in_other 'ls -A /tmp; stat -c %a /tmp; cat /var/tmp/ficus-ci-name' | paste -sd' ' -)" '1777 from-other'

  # A missing directory: the box does not start, its unit says which path, and
  # the ordinary provision repairs it. Both unit modes.
  systemctl stop "ficus-box-$OTHER.service"
  timeout --kill-after=5s 60s systemctl stop "user@$uid.service"
  rm -rf -- "$backing/$OTHER/tmp" "$backing/$BOX/tmp"
  since="$(date '+%Y-%m-%d %H:%M:%S')"
  for out in "$OTHER ficus-box-$OTHER.service" "$BOX user@$uid.service"; do
    check "$out does not start without its directory" \
      "$(timeout --kill-after=5s 60s systemctl start "${out#* }" >/dev/null 2>&1 && echo started || echo refused)" refused
    check "$out: the log names the missing directory and the repair" \
      "$(journalctl --no-pager --output=cat --since "$since" | grep -cF "$backing/${out% *}/tmp is missing, so ${out% *} cannot start. The next Ficus provision" | sed 's/^[1-9].*/named/')" named
    check "$out: so does the failed unit" \
      "$(journalctl --no-pager --output=cat --since "$since" -u "ficus-box-tmp@${out% *}.service" | grep -c "^Failed to start .*$backing/${out% *}/tmp" | sed 's/^[1-9].*/named/')" named
    systemctl stop "${out#* }"
  done
  provision_other
  systemctl start "ficus-box-$OTHER.service"
  provision
  check 'a provision repairs both' "$(in_other 'echo ok >/tmp/x && cat /tmp/x') $(in_box 'echo ok >/tmp/x && cat /tmp/x')" 'ok ok'

  # A box from before this: its manager runs on the host's /tmp, and one
  # provision must not stop its container or its own service for a private one.
  rm -f "/etc/systemd/system/user@$uid.service.d/50-ficus-box-tmp.conf"
  systemctl daemon-reload
  timeout --kill-after=5s 60s systemctl stop "user@$uid.service"
  timeout --kill-after=5s 60s systemctl start "user@$uid.service"
  userctl start docker.service
  in_box "umask 022; echo old >$old"
  check 'fixture: the old manager uses the host /tmp' "$(stat -c '%U %a' "$old")" "$BOX 644"
  manager="$(systemctl show -p MainPID --value "user@$uid.service")"
  kept="$(docker_box run -d --name tmp-kept --network=none --restart=no busybox:1.37.0 sleep 300)"
  out="$(provision)"
  printf '%s\n' "$out"
  check 'a running container and a user service postpone the change' \
    "$(tmp_state "$out" | sed "s/docker-[0-9a-f]*/docker-ID/; s/running=//" | tr ' ,' '\n\n' | LC_ALL=C sort | paste -sd' ' -)" \
    'count=2 docker-ID.scope ficus-ci-tmp.service waiting'
  check 'and keeps the manager' "$(systemctl show -p MainPID --value "user@$uid.service")" "$manager"
  check 'and the container' "$(docker_box inspect -f '{{.State.Running}}' "$kept")" true
  docker_box rm --force "$kept" >/dev/null
  userctl stop ficus-ci-tmp.service

  # Settings systemd refuses (a doubled percent sign, a real mistake once):
  # found before any box unit uses them, and both boxes keep working as before.
  broken="$(mktemp /root/ficus-broken-provision.XXXXXX)"
  sed 's/size=50%/size=50%%/' "$TARGET" >"$broken"
  check 'fixture: the copy is broken' "$(grep -c 'size=50%%' "$broken")" 1
  out="$(provision "$broken")"
  printf '%s\n' "$out"
  check 'refused settings: reported' "$(tmp_state "$out" | cut -d' ' -f1)" failed
  check 'refused settings: the manager was not restarted' "$(systemctl show -p MainPID --value "user@$uid.service")" "$manager"
  out="$(provision_other "$broken")"
  printf '%s\n' "$out"
  check 'refused settings: reported in system mode' "$(tmp_state "$out" | cut -d' ' -f1)" failed
  systemctl restart "ficus-box-$OTHER.service"
  check 'refused settings: the box starts, on the shared /tmp' "$(in_other "cat $old")" old
  provision_other
  systemctl restart "ficus-box-$OTHER.service"
  check 'good settings are tried at once' "$(in_other "[ -e $old ] && echo shared || echo private")" private

  # A trial that only times out says nothing about the settings: a box that has
  # them keeps them, and one that has none is tried again.
  unclear="$(mktemp /root/ficus-unclear-provision.XXXXXX)"
  sed 's/20s systemctl start "${unit}"/0.001s systemctl start "${unit}"/' "$TARGET" >"$unclear"
  check 'fixture: the copy times out' "$(grep -c '0.001s systemctl start "${unit}"' "$unclear")" 1
  out="$(provision_other "$unclear")"
  printf '%s\n' "$out"
  systemctl restart "ficus-box-$OTHER.service"
  check 'unclear trial: a private box in system mode stays private' \
    "$(tmp_state "$out") $(in_other "[ -e $old ] && echo shared || echo private")" 'private private'
  out="$(provision "$unclear")"
  printf '%s\n' "$out"
  check 'unclear trial: a shared box waits, and its manager runs on' \
    "$(tmp_state "$out" | cut -d' ' -f1) $(systemctl show -p MainPID --value "user@$uid.service")" "waiting $manager"

  provision
  check 'without one the box gets its private /tmp' "$(in_box "[ -e $old ] && echo shared || echo private")" private
  check 'its old file stays, closed to other boxes' "$(stat -c '%U %a' "$old")" "$BOX 600"

  # The same two answers for a user-mode box that is private already.
  manager="$(systemctl show -p MainPID --value "user@$uid.service")"
  userctl stop ficus-ci-tmp.service
  out="$(provision "$unclear")"
  printf '%s\n' "$out"
  check 'unclear trial: a private box in user mode stays private' \
    "$(tmp_state "$out") $(systemctl show -p MainPID --value "user@$uid.service")" "private $manager"
  out="$(provision "$broken")"
  printf '%s\n' "$out"
  check 'refused settings: a private box says it is private until its manager restarts' \
    "$(tmp_state "$out" | cut -d' ' -f1) $(in_box "[ -e $old ] && echo shared || echo private")" 'private_until_restart private'
  userctl stop ficus-ci-tmp.service
  timeout --kill-after=5s 60s systemctl stop "user@$uid.service"
  timeout --kill-after=5s 60s systemctl start "user@$uid.service"
  check 'and shared after it, but running' "$(in_box "[ -e $old ] && echo shared || echo private")" shared
  userctl stop ficus-ci-tmp.service
  provision
  check 'good settings bring it back' "$(in_box "[ -e $old ] && echo shared || echo private")" private
  rm -f -- "$old" "$broken" "$unclear"

  bash "$TARGET" --unix-user "$OTHER" --remove
  check 'removal deletes only that box' "$(ls /var/lib/ficus/box-tmp)" "$BOX"
  rm -rf -- "/etc/systemd/system/ficus-box-$OTHER.service.d"
  userctl stop ficus-ci-tmp.service
  echo 'PASS private tmp'
}

# A box that runs a real tmux with systemd support and a real monitor. The
# monitor's helpers are in a tmux scope outside the server's unit. That must not
# keep the box on the shared /tmp, and what a reprovision leaves running must.
#
# There is no server bundle here, so the installed unit runs this instead: it
# sets up the unit's workload cgroups as the server does, and runs each command
# file in a leaf of its own.
CI_SERVER='
import glob, os, subprocess, time
own = open("/proc/self/cgroup").read().strip().split("::", 1)[1]
assert own.endswith("/supervisor"), own
unit = os.path.dirname("/sys/fs/cgroup" + own)
with open(unit + "/cgroup.subtree_control", "w") as f: f.write("+memory +pids")
os.makedirs(unit + "/workload", exist_ok=True)
with open(unit + "/workload/cgroup.subtree_control", "w") as f: f.write("+memory +pids")
while True:
    for path in glob.glob(os.path.expanduser("~/ci-server/*.sh")):
        name = path[:-3]
        leaf = unit + "/workload/inv-" + os.path.basename(name)
        os.makedirs(leaf, exist_ok=True)
        with open(name + ".out", "w") as out:
            rc = subprocess.call(["bash", "-c", "echo $$ >\"$0/cgroup.procs\" && exec bash \"$1\"", leaf, path],
                stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT)
        os.unlink(path)
        with open(name + ".tmp", "w") as f: f.write(str(rc))
        os.rename(name + ".tmp", name + ".rc")
    time.sleep(0.1)
'
CI_COMMANDS=0
in_server() { # SCRIPT: as a command the box's server runs
  local base rc
  CI_COMMANDS=$((CI_COMMANDS + 1))
  base="/home/$BOX/ci-server/$CI_COMMANDS-$RANDOM"
  printf '%s\n' "$1" | as_box tee "$base.new" >/dev/null
  as_box mv "$base.new" "$base.sh"
  for _ in $(seq 1 300); do [ -e "$base.rc" ] && break; sleep 0.1; done
  cat "$base.out"
  rc="$(cat "$base.rc")"
  [ "$rc" = 0 ] || { echo "server command failed: $rc" >&2; return 1; }
}
monitor_command() { sed "s|@HOME@|/home/$BOX|g" "$MONITOR_COMMANDS/$1"; }
# Prints nothing while the monitor runs, and otherwise what Core would read.
probe_monitor() { in_server "$(monitor_command probe.sh)"; }
# The processes in tmux's scopes, as "SCOPE COMMAND" lines.
tmux_scopes() {
  local scope pid
  for scope in "/sys/fs/cgroup$parent/user@$uid.service/app.slice"/tmux-spawn-*.scope; do
    [ -d "$scope" ] || continue
    while read -r pid; do
      echo "${scope##*/} $(tr '\0' ' ' <"/proc/$pid/cmdline")"
    done <"$scope/cgroup.procs"
  done 2>/dev/null
}
scoped() { tmux_scopes | grep -- "$1" >/dev/null; } # COMMAND_PATTERN
# Polls until the command succeeds. The check after it reports what is missing.
wait_until() { # COMMAND...
  for _ in $(seq 1 300); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 0.1
  done
}
# The same in a box's script, and there: until this process is in a tmux scope.
BOX_WAIT='for _ in $(seq 1 300); do'
UNTIL_IN_SCOPE="$BOX_WAIT if grep -q /tmux-spawn- /proc/self/cgroup; then break; fi; sleep 0.1; done"
# As Core starts one, with the order of two things forced. tmux forks the
# launcher and then has the user manager move it into a scope, while the launcher
# starts its helpers. What it starts before the move stays in the server's unit,
# what it starts after it stays in the scope, and either lasts as long as the
# monitor. Left to itself it is one or the other, by the load of the VM.
#   scope: the launcher starts its helpers once it is in the scope, and Core's
#          command moves it back out once they have started.
#   unit:  the user manager is stopped until the helpers have started.
start_monitor() { # scope|unit
  local launch line dir="/home/$BOX/${MONITOR_DIR_NAME#@HOME@/}" started until_started edits in_scope=''
  local forks='set -m' forked='  watchdog=$!' create='  if out=$("$FICUS_TMUX" -L ficus new-session' back='    # Out of the creating command'
  launch="$(monitor_command launch.sh)"
  for line in "$forks" "$forked" "$create" "$back"; do
    check "fixture: the launch command has one line to change at: $line" \
      "$(awk -v line="$line" 'index($0, line) == 1 { n++ } END { print n + 0 }' <<<"$launch")" 1
  done
  started="$dir/ci-helpers-started"
  rm -f "$started"
  until_started="$BOX_WAIT if [ -e $started ]; then break; fi; sleep 0.1; done"
  edits="s|^  watchdog=\\\$!\$|&; : >$started|"
  case "$1" in
    scope) edits="$edits
s|^set -m\$|$UNTIL_IN_SCOPE\n&|
s|^$back|    $until_started\n&|" ;;
    unit) edits="$edits
s|^  if out=.*FICUS_TMUX.* new-session|  kill -STOP $(manager_pid); { $until_started; kill -CONT $(manager_pid); } >/dev/null 2>\&1 \&\n&|" ;;
  esac
  in_server "$(sed "$edits" <<<"$launch")" >/dev/null
  check 'fixture: the monitor has started its helpers' "$([ -e "$started" ] && echo started)" started
  if scoped '/monitors/.*/run\.sh'; then in_scope=scope; fi
  if [ "${in_scope:-unit}" != "$1" ]; then
    echo "CHECK FAILED: the monitor's helpers are not in the $1" >&2
    { tmux_scopes; userctl list-units --no-pager --type=scope; userctl show-environment | grep -E '^(DBUS|XDG_RUNTIME)'; cat "$dir/logs/current.log"; } >&2 || true
    return 1
  fi
  check 'the monitor runs' "$(probe_monitor)" ''
}
more_ticks() { [ "$(grep -c tick "$1/logs/current.log")" -gt "$2" ]; } # MONITOR_DIR COUNT
restart_server() { userctl restart ficus-sandbox-server.service; } # as Core does after each provision
manager_pid() { systemctl show -p MainPID --value "user@$uid.service"; }
# As a box from before private directories.
share_tmp_again() {
  rm -f "/etc/systemd/system/user@$uid.service.d/50-ficus-box-tmp.conf"
  systemctl daemon-reload
  timeout --kill-after=5s 60s systemctl stop "user@$uid.service"
  timeout --kill-after=5s 60s systemctl start "user@$uid.service"
  check 'fixture: the box is on the shared /tmp' \
    "$([ "/proc/$(manager_pid)/root/tmp" -ef /tmp ] && echo shared)" shared
}
assert_tmux_scopes() {
  local dropin="/home/$BOX/.config/systemd/user/ficus-sandbox-server.service.d" monitor manager server out survivor kept ticks
  monitor="/home/$BOX/${MONITOR_DIR_NAME#@HOME@/}"
  as_box mkdir -p "$dropin" "/home/$BOX/ci-server"
  printf '%s' "$CI_SERVER" | as_box tee "/home/$BOX/ci-server.py" >/dev/null
  # GitHub's image sets the runner's own XDG_RUNTIME_DIR for every account. With
  # that, this box's tmux does not reach the box's bus and makes no scopes.
  printf '%s\n' '[Service]' "Environment=XDG_RUNTIME_DIR=/run/user/$uid DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus" \
    'ExecStartPre=' 'ExecStart=' 'ExecStart=/usr/bin/python3 %h/ci-server.py' | as_box tee "$dropin/ci.conf" >/dev/null
  share_tmp_again
  manager="$(manager_pid)"
  restart_server

  in_server "cd && tmux -vv -L probe new-session -d 'sleep 902'"
  wait_until scoped 'sleep 902'
  if ! scoped 'sleep 902'; then
    echo 'CHECK FAILED: fixture: this tmux puts no pane into a scope' >&2
    {
      in_server 'type -a tmux; env | grep -E "^(DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR)="; busctl --user --no-pager list | head -n 5' || true
      grep -hiE 'cgroup|scope|bus' "/home/$BOX"/tmux-server-*.log | head -n 20 || true
      userctl status --no-pager --lines=5 dbus.socket dbus.service || true
    } >&2
    return 1
  fi
  in_server 'tmux -L probe kill-server; rm -f ~/tmux-*.log'

  # A process a person started in tmux that survives its tmux server, as it
  # survives a reprovision: the box waits for it, and for nothing else.
  start_monitor scope
  printf '%s\n' "$UNTIL_IN_SCOPE" 'nohup setsid --fork sleep 900 </dev/null >/dev/null 2>&1' |
    as_box tee "/home/$BOX/ci-server/person" >/dev/null
  in_server 'tmux -L person new-session -d "bash ~/ci-server/person"'
  wait_until pgrep -u "$uid" -xf 'sleep 900'
  survivor="$(pgrep -u "$uid" -xf 'sleep 900')"
  check 'fixture: the survivor is in a tmux scope' "$(tmux_scopes | grep -c 'sleep 900')" 1
  out="$(provision)"
  printf '%s\n' "$out"
  check 'a surviving process in a tmux scope postpones the change, the monitor does not' \
    "$(tmp_state "$out" | sed 's/tmux-spawn-[0-9a-f-]*/tmux-ID/')" 'waiting running=tmux-ID.scope count=1'
  check 'the survivor runs on, in the same manager' "$(pgrep -u "$uid" -xf 'sleep 900') $(manager_pid)" "$survivor $manager"
  check 'the box can be reached' "$(userctl show -p ActiveState --value ficus-sandbox-server.socket)" active
  kill "$survivor"
  restart_server
  check 'the stopped monitor is a loss, not an exit' "$(probe_monitor)" __MONITOR_PROCESS_GONE__

  # Beside a container the box waits in any case, so its monitor is left alone.
  start_monitor scope
  in_server "tmux new-session -d 'sleep 901'"
  server="$(userctl show -p MainPID --value ficus-sandbox-server.service)"
  userctl start docker.service
  kept="$(docker_box run -d --name tmux-kept --network=none --restart=no busybox:1.37.0 sleep 300)"
  out="$(provision)"
  printf '%s\n' "$out"
  check 'a container is what the box waits for' "$(tmp_state "$out" | sed 's/docker-[0-9a-f]*/docker-ID/')" \
    'waiting running=docker-ID.scope count=1'
  check 'the container runs on' "$(docker_box inspect -f '{{.State.Running}}' "$kept")" true
  check 'so do the server and the monitor' \
    "$(userctl show -p MainPID --value ficus-sandbox-server.service) $(probe_monitor)" "$server "
  docker_box rm --force "$kept" >/dev/null

  # A monitor and a person's tmux, both under the box's server: a reprovision
  # ends both, so neither keeps the box on the shared /tmp.
  check 'fixture: both are in tmux scopes' \
    "$(tmux_scopes | grep -c 'sleep 901') $(tmux_scopes | grep '/run\.sh' >/dev/null && echo monitor)" '1 monitor'
  out="$(provision)"
  printf '%s\n' "$out"
  check 'a box with a monitor gets its private /tmp' "$(tmp_state "$out")" private
  check 'from a new manager' "$([ "$(manager_pid)" != "$manager" ] && echo new)" new
  ticks="$(grep -c tick "$monitor/logs/current.log")"
  restart_server
  check 'the monitor ended as a loss, which restarts it or fails it with the usual reason' \
    "$(probe_monitor) $([ -e "$monitor/exitCode" ] && echo exited)" '__MONITOR_PROCESS_GONE__ '
  # What the supervisor does for a monitor that restarts on loss. Which side of
  # the scope its helpers land on does not matter here.
  in_server "$(monitor_command launch.sh)" >/dev/null
  wait_until more_ticks "$monitor" "$ticks"
  check 'the relaunched monitor runs' "$(probe_monitor)" ''
  check 'relaunched, it goes on in the same log' \
    "$(more_ticks "$monitor" "$ticks" && echo more)" more
  check 'and writes to the private /tmp' "$([ -e "/var/lib/ficus/box-tmp/$BOX/tmp/ficus-ci-monitor" ] && echo private)" private

  # The other side: helpers in the server's unit end with it too, and leave no
  # scope to ask about.
  share_tmp_again
  manager="$(manager_pid)"
  restart_server
  start_monitor unit
  out="$(provision)"
  printf '%s\n' "$out"
  check 'a box whose monitor left nothing in a scope gets its private /tmp' "$(tmp_state "$out")" private
  check 'from a new manager too' "$([ "$(manager_pid)" != "$manager" ] && echo new)" new
  restart_server
  check 'that monitor ended as a loss too' \
    "$(probe_monitor) $([ -e "$monitor/exitCode" ] && echo exited)" '__MONITOR_PROCESS_GONE__ '

  userctl stop ficus-sandbox-server.service
  rm -f /tmp/ficus-ci-monitor
  rm -rf -- "$dropin" "/home/$BOX/ci-server" "/home/$BOX/ci-server.py"
  userctl daemon-reload
  echo 'PASS tmux scopes'
}

provision
assert_delegated_workloads system
assert_delegated_workloads user
# One small public fixture image; no workload/build/test DB images or host daemon.
docker_box pull busybox:1.37.0 >/dev/null
assert_workload first-provision
assert_store_cleanup_reads_docker_home
assert_private_tmp
assert_tmux_scopes
# systemd launches the daemon independently of the provisioning shell. Poison
# this fixture's own manager too; the Docker unit must override these paths.
userctl set-environment "HOME=$caller" "XDG_RUNTIME_DIR=$caller/run" \
  "XDG_CONFIG_HOME=$caller/config" "XDG_DATA_HOME=$caller/data" "XDG_CACHE_HOME=$caller/cache" \
  "DOCKER_CONFIG=$caller/docker" "DOCKER_HOST=unix://$caller/docker.sock" DOCKER_CONTEXT=caller-context \
  "DBUS_SESSION_BUS_ADDRESS=unix:path=$caller/bus"
before="$(userctl show -p MainPID --value docker.service)"
provision
[ "$(userctl show -p MainPID --value docker.service)" = "$before" ]
assert_workload unchanged-reprovision
userctl restart docker.service
assert_workload daemon-restart
# A caller-selected parent may choose another USER slice, never escape the
# root-owned box ancestor. This catches reliance on docker.service alone.
assert_workload custom-parent escape.slice
# Emulate the persisted-home recreation/startup path with no user manager alive.
userctl stop docker.service
timeout --kill-after=5s 20s loginctl disable-linger "$BOX"
timeout --kill-after=5s 20s systemctl stop "user@$uid.service"
provision
assert_workload manager-recreation
assert_killed_daemon_recovery
printf '2 delegated workload phases passed\n'
printf '1 killed-daemon recovery phase passed\n'
printf '1 store cleanup phase passed\n'
printf '1 private tmp phase passed\n'
printf '1 tmux scope phase passed\n'
printf '5 real rootless containment phases passed\n'
