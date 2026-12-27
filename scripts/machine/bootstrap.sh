#!/usr/bin/env bash
#
# Ficus machine bootstrap
# =====================
# Prepares a VM host to run Ficus VM-based sandbox "boxes" (per-sandbox unix users
# managed by box-provision.sh, which this script installs into /opt/ficus/bin).
#
# Target OS : Ubuntu 24.04 LTS ONLY (systemd 255, bash 5.2). Other distros are
#             out of scope for this slice and untested.
# Privilege : must run as root, or as a passwordless sudoer (the SSH admin user).
# Idempotent: safe to re-run — every step checks-then-acts, so a drift
#             re-bootstrap (same or newer --version) converges without error.
# No secrets: this script embeds NO credentials. Config/secrets arrive later via
#             each box's ~/.ficus/server.env (pushed by the slice-2 manager).
# Invocation: works both when streamed + run over SSH (bootstrapMachine in
#             apps/core/src/services/machines/bootstrap.ts) and as a cloud-init
#             `runcmd` payload.
#
# Usage:
#   bootstrap.sh --version <hash> [--egress-lockdown] [--core-cidr <cidr>]...
#
# --version         opaque bootstrap version (sha256 of this file, computed by
#                   the caller) recorded in /opt/ficus/manifest.json.
# --egress-lockdown install nftables egress rules (default OFF this slice). The
#                   rules mirror k8s/network-policy.yaml: allow DNS + the public
#                   internet + any --core-cidr, drop RFC1918 / link-local /
#                   cloud-metadata / other special-use ranges.
# --core-cidr       (repeatable) a CIDR allowed through the egress lockdown even
#                   though it may fall inside a dropped private range — the Ficus
#                   Core endpoint the box must reach.
#
# Final line on stdout is exactly one machine-readable capabilities marker:
#   FICUS_CAPS_JSON: {"arch":...,"cpus":...,"memMb":...,"diskGb":...,"kernel":...,"docker":"rootless","forwarding":"yes","browser":"available"}
# `browser` is "available" once verify_browser confirms Chromium's sandbox is ON
# and the ficus-browser service is live, else "unavailable" with a "browserReason"
# token: install/setup — playwright_install_failed / chromium_download_failed /
# user_setup_failed / setup_failed / install_failed; runtime — apparmor_parser_missing
# / apparmor_load_failed / sandbox_check_failed / service_start_failed /
# service_inactive. An unavailable browser NEVER fails bootstrap — the machine
# still comes up; only browsing is off (never --no-sandbox).
# `docker` is "rootless" once the engine + rootless launcher are installed (this
# script installs them), else "none".
# All other (noisy) output is routed to stderr so that line stands alone.

set -euo pipefail

# Keep EXACTLY equal to .bun-version (host-bun.test.ts enforces this). This
# literal is portable: bootstrap is streamed standalone and shipped prebuilt,
# with no repository checkout or .bun-version on the target host.
BUN_VERSION="1.4.2"
BUN_LOCK_TIMEOUT_SECS=120

# Pinned nix + devbox toolchain — what box users need for `devbox install`
# (per-box comfort-set seeding, apps/core devbox-seed.ts). DEVBOX_VERSION tracks
# the devbox.json schema pin in devbox-seed.ts. Bump deliberately (each bump
# changes the bootstrap hash → re-bootstrap).
#
# CAVEAT on bumping NIX_VERSION: install_nix's idempotency is a MARKER SKIP (it
# no-ops when the installed nix already matches the pin). It is NOT an upgrade
# path — the official installer REFUSES to run over an existing /nix ("refusing
# to install because /nix already exists"). So on a host already bootstrapped at
# an older nix, a bare version bump makes install_nix re-run the installer, which
# then errors out; a real bump needs an explicit upgrade step (e.g. `nix upgrade-
# nix`, or tearing down /nix first). Treat a NIX_VERSION change as such.
NIX_VERSION="2.24.9"
DEVBOX_VERSION="0.14.0"

# Pinned Playwright for the shared per-machine browser service (install_browser,
# browser-tools-in-sandbox spec §4.1). MUST equal apps/core's `playwright`
# dependency (currently ^1.58.2 → 1.58.2) so the machine's Chromium matches the
# Playwright the core tools drive it with, and MUST stay in lockstep with the
# PLAYWRIGHT_VERSION ARG in packages/machine-image/Dockerfile and
# apps/core/docker-sandbox/Dockerfile (asserted by bootstrap.test.ts). Bump
# deliberately — it changes the bootstrap hash → re-bootstrap.
PLAYWRIGHT_VERSION="1.58.2"
# Upper bound on each Chromium download + extract attempt. A healthy run takes
# under a minute; Playwright's out-of-process extractor intermittently stalls
# forever mid-extract under the pinned bun (5 of 9 runs on an arm64 Ubuntu 24.04
# VM), which would otherwise hold bootstrap until Core's 15-minute SSH deadline
# and mark the whole machine unreachable. The stall is not sticky, so a stalled
# attempt is retried once; the worst case stays at 10 minutes.
BROWSER_DOWNLOAD_TIMEOUT_SECS=300
BROWSER_DOWNLOAD_ATTEMPTS=2

# Test seam: a temp root every host path below is placed under. Empty in
# production; only bootstrap.test.ts sets it (with the script sourced, which
# defines the functions and runs nothing).
FICUS_HOST_ROOT="${FICUS_HOST_ROOT:-}"

FICUS_ROOT="${FICUS_HOST_ROOT}/opt/ficus"
BUN_BIN_LINK="${FICUS_ROOT}/bin/bun"     # stable invocation path used by box-provision's unit

# Prebaked marker records the original image's tooling, not current adoption.
# Presence skips apt/nix/devbox/browser INSTALLS even on drift (reinstalling nix
# would brick provisioning). Bun alone is version-checked and atomically
# converged on both branches. Never rewrite the baked marker after an upgrade.
# --marker-file overrides it for the read-only prebaked-decision preview only.
PREBAKED_MARKER="${FICUS_ROOT}/prebaked"

# Multi-user nix lays its default profile here; the `nix` binary lives under it.
# devbox lands on the standard system PATH so every box user can invoke it.
NIX_PROFILE_BIN="/nix/var/nix/profiles/default/bin"
NIX_BIN="${NIX_PROFILE_BIN}/nix"
DEVBOX_BIN="/usr/local/bin/devbox"

# Shared per-machine browser service layout (install_browser). ONE Chromium per
# machine, root-owned + world-readable under /opt/ficus/browser, driven by the
# unprivileged `ficus-browser` system user over a group-restricted unix socket.
# See the browser-tools-in-sandbox spec §4.1/§4.2. install_browser installs the
# packages + the sandbox hard gate + the real service (per-box BrowserContext,
# token auth, caps — write_browser_service).
FICUS_BROWSER_USER="ficus-browser"
FICUS_BROWSER_ROOT="${FICUS_ROOT}/browser"
FICUS_BROWSER_HOME="${FICUS_BROWSER_ROOT}/home"            # writable HOME for the service user
FICUS_BROWSER_BROWSERS_PATH="${FICUS_BROWSER_ROOT}/ms-playwright"  # PLAYWRIGHT_BROWSERS_PATH
FICUS_BROWSER_SERVICE_JS="${FICUS_BROWSER_ROOT}/service/ficus-browser.js"
FICUS_BROWSER_VERIFY_JS="${FICUS_BROWSER_ROOT}/service/verify-sandbox.js"
# The socket path (/run/ficus-browser/sock, 0660 group ficus-browser) is fixed in the
# static unit + service program, not a shell constant.
FICUS_BROWSER_UNIT="${FICUS_HOST_ROOT}/etc/systemd/system/ficus-browser.service"
FICUS_BROWSER_APPARMOR="${FICUS_HOST_ROOT}/etc/apparmor.d/ficus-browser-chromium"

# Bootstrap requires the finalized machine layout before changing services.
# Durable, machine-readable availability markers written by verify_browser. On a
# host that CAN run the sandboxed browser: READY (timestamp), UNAVAILABLE removed.
# On a host that CANNOT: UNAVAILABLE (reason token + timestamp + detail), READY
# removed — browsing is disabled but the machine still comes up. These sit next
# to the capabilities.browser field the control plane consumes (a human debugging
# a VM reads them directly).
FICUS_BROWSER_READY_MARKER="${FICUS_BROWSER_ROOT}/READY"
FICUS_BROWSER_UNAVAILABLE_MARKER="${FICUS_BROWSER_ROOT}/UNAVAILABLE"

# Browser availability, reported to the control plane via capabilities.browser
# (print_capabilities). Set by install_browser/verify_browser; global so
# print_capabilities (run after main) sees it. Defaults to unavailable/not_verified
# so a caps line is honest even if neither ran.
#
# INVARIANT: the browser NEVER affects bootstrap's exit code. Every browser step —
# install (bun install / Chromium download / apt deps), setup (user, unit,
# AppArmor, layout), the sandbox verify, and the service start — is fail-open:
# on any failure it marks capabilities.browser=unavailable (durable marker + LOUD
# ERROR log + stopped/disabled unit) and lets bootstrap continue with exit 0. It
# NEVER falls back to --no-sandbox.
BROWSER_STATUS="unavailable"
BROWSER_REASON="not_verified"
# Reason token set by _browser_install_steps on the first failing install/setup
# step; read by install_browser to mark the browser unavailable.
BROWSER_INSTALL_REASON=""

BOOTSTRAP_VERSION=""
EGRESS_LOCKDOWN=false
PRINT_EGRESS_RULESET=false
PRINT_PREBAKED_DECISION=false
CORE_CIDRS=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      BOOTSTRAP_VERSION="${2:-}"
      shift 2
      ;;
    --egress-lockdown)
      EGRESS_LOCKDOWN=true
      shift
      ;;
    --core-cidr)
      CORE_CIDRS+=("${2:-}")
      shift 2
      ;;
    --print-egress-ruleset)
      # Side-effect-free dry run: validate --core-cidr(s) then print the exact
      # `table inet tau_egress` ruleset apply_egress_lockdown would load and exit
      # (no apt, no nft, no sudo). Used by tests to assert + `nft -c -f` the rules.
      PRINT_EGRESS_RULESET=true
      shift
      ;;
    --print-prebaked-decision)
      # Side-effect-free dry run: read the prebaked marker (at --marker-file, or
      # the default path), print the install decision main() would take —
      # `skip` (use the baked tooling) when the marker is present, `install`
      # (full BYO path) when it is absent — plus any drift WARNING on stderr, then
      # exit (no apt, no nix, no install). Used by tests to assert the never-brick
      # prebaked semantics without running the real installs.
      PRINT_PREBAKED_DECISION=true
      shift
      ;;
    --marker-file)
      # Override the prebaked-marker path. For the --print-prebaked-decision dry
      # run ONLY (lets tests point at a fixture marker); never passed in production.
      PREBAKED_MARKER="${2:-}"
      shift 2
      ;;
    *)
      echo "bootstrap.sh: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

# Run privileged commands directly when root, else via sudo. Array form keeps
# expansion shellcheck-clean and correct when empty (bash 4.4+, Ubuntu ships 5.2).
if [ "$(id -u)" -eq 0 ]; then
  SUDO=()
else
  SUDO=(sudo)
fi

# Files this script needs while it runs go in a private directory under a
# root-owned one that box users cannot enter, never in /tmp or another
# world-writable directory: bootstrap also runs on machines that already host
# boxes. The program is the same text as PROVISION_SCRATCH_PROGRAM in
# apps/core/src/services/machines/provision-scratch.ts (which explains it).
PROVISION_SCRATCH_ROOT="${FICUS_HOST_ROOT}/var/lib/ficus/provision"
PROVISION_SCRATCH_PROGRAM='set -eu
umask 077
root=$1 uid=$2 gid=$3 parent=${1%/*}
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
[ "${4:-}" != prepare ] || exit 0
dir=$(mktemp -d "$root/run.XXXXXXXX")
chown "$uid:$gid" "$dir"
printf "%s\n" "$dir"'

# Sets SCRATCH_DIR to this run's private directory, owned by the calling user.
# The EXIT trap at the end of this script removes it, also after a failure.
SCRATCH_DIR=''
ensure_scratch_dir() {
  [ -z "${SCRATCH_DIR}" ] || return 0
  SCRATCH_DIR="$("${SUDO[@]}" sh -c "${PROVISION_SCRATCH_PROGRAM}" sh "${PROVISION_SCRATCH_ROOT}" "$(id -u)" "$(id -g)")"
}
remove_scratch_dir() {
  [ -z "${SCRATCH_DIR}" ] || "${SUDO[@]}" rm -rf -- "${SCRATCH_DIR}"
}

# Every apt-get in this script waits for the dpkg lock instead of failing on
# it. On a FRESH droplet's first boot, cloud-init and unattended-upgrades run
# their own apt-get and hold /var/lib/dpkg/lock-frontend for a minute or more
# — and the platform's wait-for-SSH probe now gets us onto the box fast
# enough that we reliably arrive while they still do. Seen live (smoke4):
# `E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process
# 1612 (apt-get)` → bootstrap exit 100 → whole provision attempt burned.
# DPkg::Lock::Timeout makes apt block-and-wait up to N seconds (apt >= 2.0;
# Ubuntu 24.04 ships 2.7) rather than exiting 100. 600s comfortably covers a
# slow first-boot unattended-upgrades run while staying far inside
# bootstrap's own wall-clock bound.
#
# The cloud-init wait BELOW is belt to this suspenders: on first boot it
# blocks until cloud-init has finished entirely (including its package
# phase), so we usually never contend at all; the lock timeout then covers
# the one thing cloud-init doesn't serialize — unattended-upgrades kicking
# off on its own timer. `|| true`: a broken/absent cloud-init must not fail
# bootstrap over what is only an optimization.
if ! (return 0 2>/dev/null); then
  command -v cloud-init >/dev/null 2>&1 && "${SUDO[@]}" cloud-init status --wait >/dev/null 2>&1 || true
fi
APT_LOCK_WAIT=(-o DPkg::Lock::Timeout=600)

# Docker's apt source + signing keyring and the os-release it keys off. Under
# FICUS_HOST_ROOT (empty in production) so tests can place them in a temp root.
DOCKER_KEYRING="${FICUS_HOST_ROOT}/etc/apt/keyrings/docker.gpg"
DOCKER_APT_LIST="${FICUS_HOST_ROOT}/etc/apt/sources.list.d/docker.list"
OS_RELEASE_FILE="${FICUS_HOST_ROOT}/etc/os-release"

# True when every named package is fully installed (dpkg status
# "install ok installed"). Read-only; never touches apt, so it is safe to call
# before deciding whether an `apt-get update`/`install` is needed at all.
apt_packages_installed() {
  local pkg
  for pkg in "$@"; do
    # shellcheck disable=SC2016  # ${Status} is a dpkg-query format field, not a shell expansion
    [ "$(dpkg-query -W -f='${Status}' "${pkg}" 2>/dev/null)" = "install ok installed" ] || return 1
  done
}

# Why the apt steps below are check-then-act: since the platform's early
# bootstrap (control plane runs this script while the core is still building)
# the script runs TWICE per new machine host. The second, core-driven run is
# authoritative and gates readiness but lands on a host that already has
# everything; re-running `apt-get update`/`install` there is pure wall-clock on
# the provision's critical path. When every package is already installed the
# step makes no apt call at all; if ANY is missing it updates and installs the
# full list exactly as before so versions stay consistent.
install_base_packages() {
  export DEBIAN_FRONTEND=noninteractive
  # Base toolchain + rootless-container prerequisites (uidmap/slirp4netns/
  # dbus-user-session/fuse-overlayfs). `unzip` is required by the official bun
  # installer (install_bun below unpacks the release with it) and is absent on a
  # truly minimal Ubuntu 24.04 image. `ca-certificates`/`gnupg` are needed to
  # add Docker's apt repo (install_docker_packages).
  local packages=(
    git
    curl
    unzip
    tmux
    jq
    build-essential
    ca-certificates
    gnupg
    uidmap
    dbus-user-session
    slirp4netns
    fuse-overlayfs
  )
  if apt_packages_installed "${packages[@]}"; then
    return 0
  fi
  "${SUDO[@]}" apt-get "${APT_LOCK_WAIT[@]}" update -y
  "${SUDO[@]}" apt-get "${APT_LOCK_WAIT[@]}" install -y --no-install-recommends "${packages[@]}"
}

make_dirs() {
  # /opt/ficus/server and /opt/ficus/cli receive core-pushed machine artifacts (the
  # sandbox-server bundle and the ficus CLI); the push's `install -D` also creates
  # them, so pre-creating here is belt-and-braces.
  "${SUDO[@]}" mkdir -p "${FICUS_ROOT}/bin" "${FICUS_ROOT}/server" "${FICUS_ROOT}/cli"
}

install_docker_packages() {
  # Install the Docker ENGINE + rootless launcher scripts SYSTEM-WIDE, but run NO
  # shared daemon: on a multi-box VM a single rootful dockerd is root-equivalent
  # for every box user (spec §5). Per-user rootless setup
  # (`dockerd-rootless-setuptool.sh install`) is box-provision.sh's job; bootstrap
  # only lays down the binaries + rootless scripts (dockerd-rootless.sh,
  # dockerd-rootless-setuptool.sh, rootlesskit) that per-box provisioning needs.
  export DEBIAN_FRONTEND=noninteractive

  # Docker's official apt repo (docker-ce-rootless-extras is NOT in Ubuntu's
  # default repos). Idempotent: the keyring + list are overwritten, not appended.
  # Check-then-act (see the note above install_base_packages): the key fetch +
  # source rewrite run only when the source/keyring is not already in place with
  # the expected content, and the `apt-get update` + install run only when a
  # docker package is missing. A fresh host does all of it, in the old order.
  local arch codename expected_source
  arch="$(dpkg --print-architecture)"
  # shellcheck disable=SC1090,SC1091  # os-release is a runtime file, not a source input
  codename="$(. "${OS_RELEASE_FILE}" && printf '%s' "${VERSION_CODENAME}")"
  expected_source="$(printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu %s stable' \
    "${arch}" "${codename}")"

  local docker_packages=(docker-ce docker-ce-cli containerd.io docker-ce-rootless-extras)
  local source_ok=false
  if [ -s "${DOCKER_KEYRING}" ] && [ -f "${DOCKER_APT_LIST}" ] \
    && [ "$(cat "${DOCKER_APT_LIST}")" = "${expected_source}" ]; then
    source_ok=true
  fi

  if [ "${source_ok}" != true ]; then
    "${SUDO[@]}" install -m 0755 -d "${DOCKER_KEYRING%/*}"
    # The signing key is fetched to a file first and dearmored only when it is
    # non-empty, with a bounded network budget: each attempt is capped at 5 s to
    # connect and 10 s in total, and any failure is retried twice, 2 s apart, so
    # a stalled server costs at most 34 s instead of hanging bootstrap. The same
    # budget as fetch_apt_source_file in scripts/setup/lib.sh, which this
    # standalone script cannot source. Every attempt failing stops bootstrap;
    # there is no unverified fallback source.
    local docker_key_url=https://download.docker.com/linux/ubuntu/gpg docker_key
    ensure_scratch_dir
    docker_key="${SCRATCH_DIR}/docker.asc"
    if ! curl -fsSL --connect-timeout 5 --max-time 10 --retry 2 --retry-delay 2 --retry-all-errors \
      -o "${docker_key}" "${docker_key_url}" || [ ! -s "${docker_key}" ]; then
      echo "bootstrap.sh: could not fetch Docker's apt signing key from ${docker_key_url} after 3 attempts" >&2
      exit 1
    fi
    "${SUDO[@]}" gpg --batch --yes --dearmor -o "${DOCKER_KEYRING}" <"${docker_key}"
    "${SUDO[@]}" chmod a+r "${DOCKER_KEYRING}"

    printf '%s\n' "${expected_source}" | "${SUDO[@]}" tee "${DOCKER_APT_LIST}" >/dev/null
  fi

  if ! apt_packages_installed "${docker_packages[@]}"; then
    "${SUDO[@]}" apt-get "${APT_LOCK_WAIT[@]}" update -y
    "${SUDO[@]}" apt-get "${APT_LOCK_WAIT[@]}" install -y --no-install-recommends "${docker_packages[@]}"
  fi

  # Close the root hole: the package enables a rootful system daemon by default.
  # Disable AND mask both the service and its socket so nothing (including
  # socket-activation) ever brings a shared rootful dockerd up. Each box runs its
  # OWN rootless daemon as a systemd --user service instead (box-provision.sh).
  "${SUDO[@]}" systemctl disable --now docker.service docker.socket >/dev/null 2>&1 || true
  "${SUDO[@]}" systemctl mask docker.service docker.socket >/dev/null 2>&1 || true
}

# Bun is the ONLY baked tool we upgrade in place. Never run the installer over
# the current executable: a running server retains its old inode until normal
# idle box reconciliation restarts it. No service control happens here.
install_bun() {
  "${SUDO[@]}" bash -s -- "${FICUS_ROOT}" "${BUN_VERSION}" "${BUN_LOCK_TIMEOUT_SECS}" <<'FICUS_BUN_INSTALL'
set -euo pipefail
root=$1 version=$2 lock_wait=$3
# Parent layout has already passed require_machine_layout_ready. Refuse linked
# child directories/lock rather than following an unexpected destination.
for path in "$root" "$root/bun" "$root/bun/bin" "$root/bun/bin/bun" "$root/bin" "$root/bun-install.lock"; do
  [ ! -L "$path" ] || { echo "Bun upgrade: unsafe linked path: $path" >&2; exit 3; }
done
# Refuse FIFOs/devices before opening: flock timeout cannot bound a blocked open.
if [ -e "$root/bun-install.lock" ] && [ ! -f "$root/bun-install.lock" ]; then
  echo 'Bun upgrade: refusing non-regular install lock' >&2
  exit 3
fi
bin="$root/bun/bin/bun"
link="$root/bin/bun"
# A safe deferred exit is distinct from success and from unusable/unsafe state.
# Capture the original inode before taking the lock; a concurrent checked swap
# is also usable, but an arbitrary changed executable is not rollback proof.
old_version='' old_inode=''
if [ -f "$bin" ] && [ ! -L "$bin" ] && [ -x "$bin" ] &&
   [ "$(readlink "$link" 2>/dev/null || :)" = "$bin" ]; then
  old_version=$("$bin" --version 2>/dev/null || :)
  if [[ "$old_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    old_inode=$(stat -c '%d:%i' "$bin")
  fi
fi
link_bun() {
  [ "$(readlink "$link" 2>/dev/null || :)" != "$bin" ] || return 0
  ln -s "$bin" "$stage/link"
  mv -Tf "$stage/link" "$link"
}
stage=''
switched=false committed=false had_previous=false rollback_failed=false
cleanup() {
  local rc=$?
  if [ "$switched" = true ] && [ "$committed" = false ]; then
    if [ "$had_previous" = true ]; then
      if ! { ln "$bin.previous" "$stage/restore" && mv -Tf "$stage/restore" "$bin"; }; then
        echo 'Bun upgrade: rollback failed; previous executable retained for operator recovery' >&2
        rc=3
        rollback_failed=true
      fi
    else
      rm -f "$bin" || rc=3
    fi
  fi
  [ -z "$stage" ] || rm -rf -- "$stage"
  if [ "$rc" != 0 ] && [ "$rc" -lt 128 ] && [ "$rollback_failed" = false ] && [ -n "$old_inode" ] &&
     [ -f "$bin" ] && [ ! -L "$bin" ] && [ -x "$bin" ] &&
     [ "$(readlink "$link" 2>/dev/null || :)" = "$bin" ]; then
    local retained_version retained_inode
    retained_version=$("$bin" --version 2>/dev/null || :)
    retained_inode=$(stat -c '%d:%i' "$bin" 2>/dev/null || :)
    if [ "$retained_version" = "$version" ] ||
       { [ "$retained_inode" = "$old_inode" ] && [ "$retained_version" = "$old_version" ]; }; then
      echo 'Bun upgrade: deferred; checked usable runtime retained' >&2
      rc=10
    fi
  fi
  exit "$rc"
}
trap cleanup EXIT
mkdir -p "$root/bun/bin" "$root/bin"
exec 9>"$root/bun-install.lock"
flock -x -w "$lock_wait" 9 || { echo 'Bun upgrade: install lock busy' >&2; exit 3; }
stage=$(mktemp -d "$root/.bun-stage.XXXXXXXX")
if [ -x "$bin" ] && [ "$("$bin" --version)" = "$version" ]; then
  link_bun
  exit 0
fi
# The installer (including its release download) is bounded by timeout. Only
# transport retries inside this attempt; no blind retry of a remote invocation.
curl -fsSL --connect-timeout 15 --max-time 60 --retry 2 https://bun.sh/install > "$stage/install.sh"
# Keep installer profile/completion side effects out of the admin's real HOME.
mkdir "$stage/home"
env HOME="$stage/home" BUN_INSTALL="$stage/runtime" timeout -k 10 180 bash "$stage/install.sh" "bun-v$version"
candidate="$stage/runtime/bin/bun"
[ -f "$candidate" ] && [ ! -L "$candidate" ] && [ -x "$candidate" ]
[ "$("$candidate" --version)" = "$version" ] || { echo 'Bun upgrade: candidate version mismatch' >&2; exit 3; }
# Retain the previous inode BEFORE switching. A crash after the switch leaves a
# complete checked binary and the previous binary, never a truncated executable.
chmod 0755 "$candidate"
if [ -e "$bin" ]; then
  [ -f "$bin" ] && [ ! -L "$bin" ]
  ln "$bin" "$stage/previous"
  mv -Tf "$stage/previous" "$bin.previous"
  had_previous=true
fi
mv -Tf "$candidate" "$bin"
switched=true
if [ "$("$bin" --version)" != "$version" ]; then
  echo 'Bun upgrade: installed version failed verification; rolling back' >&2
  exit 3
fi
link_bun
committed=true
printf 'Bun upgrade: installed %s; running boxes adopt through idle provisioning reconciliation\n' "$version" >&2
FICUS_BUN_INSTALL
}

# Put `nix` on the STANDARD system PATH. The multi-user installer only wires nix
# into login shells (its /etc/profile.d entry), but the sandbox-server runs box
# commands in a NON-login shell (bash -c), which never sources that — so devbox
# would not find nix. A symlink on /usr/local/bin fixes it. A non-root box user's
# nix auto-connects to the root nix-daemon socket for store writes (see below).
link_nix_on_path() {
  "${SUDO[@]}" ln -sf "${NIX_BIN}" /usr/local/bin/nix
}

# Install nix in MULTI-USER (daemon) mode. Rationale: one machine hosts MANY
# unprivileged box users, and only the daemon mode (a root-owned /nix/store whose
# writes are mediated over a socket) lets ANY of them realize store paths / run
# `devbox install`. A single-user store is owned by exactly one user and cannot
# serve the others, so it is unusable here. Pinned to an exact release; idempotent
# (skip when the installed nix already matches the pin).
install_nix() {
  if [ -x "${NIX_BIN}" ] && "${NIX_BIN}" --version 2>/dev/null | grep -q "${NIX_VERSION}"; then
    link_nix_on_path
    return 0
  fi
  # Official pinned installer. `--daemon` = multi-user; `--yes` (and the no-tty
  # headless mode this non-interactive ssh/cloud-init run is already in) answers
  # every prompt yes so it never blocks on a read; `--no-channel-add` keeps it
  # lean — devbox pins its own nixpkgs inputs, so a system channel is dead weight.
  curl -fsSL "https://releases.nixos.org/nix/nix-${NIX_VERSION}/install" \
    | "${SUDO[@]}" sh -s -- --daemon --yes --no-channel-add
  link_nix_on_path
}

# Install the pinned devbox RELEASE binary (the exact static artifact the official
# launcher would otherwise fetch at runtime) straight to /usr/local/bin, so it is
# on every box user's PATH with no per-user runtime download or ~/.cache priming.
# Pinned + idempotent (skip when the installed devbox already matches the pin).
install_devbox() {
  if [ -x "${DEVBOX_BIN}" ] && "${DEVBOX_BIN}" version 2>/dev/null | grep -q "${DEVBOX_VERSION}"; then
    return 0
  fi
  # dpkg arch (amd64|arm64) matches the release asset naming exactly.
  local arch asset
  arch="$(dpkg --print-architecture)"
  asset="devbox_${DEVBOX_VERSION}_linux_${arch}.tar.gz"
  ensure_scratch_dir
  curl -fsSL "https://github.com/jetify-com/devbox/releases/download/${DEVBOX_VERSION}/${asset}" \
    -o "${SCRATCH_DIR}/devbox.tar.gz"
  tar -xzf "${SCRATCH_DIR}/devbox.tar.gz" -C "${SCRATCH_DIR}"
  "${SUDO[@]}" install -m 0755 "${SCRATCH_DIR}/devbox" "${DEVBOX_BIN}"
}

# ---------------------------------------------------------------------------
# Shared per-machine browser service (browser-tools-in-sandbox spec §4.1).
#
# PHASE 1 scope: install Playwright + Chromium into /opt/ficus/browser
# (root-owned, world-readable), create the `ficus-browser` system user, and lay
# down the `ficus-browser.service` SYSTEM unit + AppArmor profile. The service
# PROGRAM (write_browser_service) is now the real Phase 2 implementation
# (browser-tools-in-sandbox spec §4.2): per-box BrowserContext, token auth,
# caps — see scripts/machine/browser/ficus-browser.js for the source of truth.
#
# The Chromium sandbox stays ON (spec §5): the service NEVER passes --no-sandbox.
# verify_browser() (run on every boot in main) confirms the sandbox is enabled;
# if it cannot be, browsing is marked UNAVAILABLE (capabilities.browser + durable
# marker + ERROR log + a stopped/disabled unit) but bootstrap STILL succeeds — an
# un-sandboxable host gets NO browser, never an unsafe one. KEEP IN LOCKSTEP with
# the RUN layer in packages/machine-image/Dockerfile (same pin, layout, user/unit).
# ---------------------------------------------------------------------------

# Write the service program: per-box BrowserContext, token auth, caps
# (browser-tools-in-sandbox spec §4.2). The Chromium sandbox stays ON (no
# --no-sandbox).
write_browser_service() {
  "${SUDO[@]}" tee "${FICUS_BROWSER_SERVICE_JS}" >/dev/null <<'BROWSER_SERVICE_JS'
// @ts-check
// ficus-browser.service program — per-box BrowserContext, token auth, caps
// (browser-tools-in-sandbox spec §4.2, Phase 2). Serves a small JSON verb
// protocol over the unix socket: one Playwright BrowserContext per
// authenticated box user, run-id-keyed pages inside it. A box can never
// reach another box's context or pages — identity comes from auth, no verb
// accepts a context identifier.
//
// SINGLE SOURCE OF TRUTH: packages/machine-image/Dockerfile COPYs this file, and
// scripts/machine/bootstrap.sh (write_browser_service) embeds it verbatim
// (it is streamed standalone over SSH and cannot COPY siblings). bootstrap.test.ts
// asserts the two copies stay byte-identical.
import fs from 'node:fs'
import crypto from 'node:crypto'

const SOCK = process.env.FICUS_BROWSER_SOCK || '/run/ficus-browser/sock'
// A SIBLING of /opt/ficus/browser, not a child — install_browser recursively
// chown/chmods /opt/ficus/browser to root:root + a+rX (every box user must
// read the browser binaries), which would world-expose token digests if they
// lived inside it.
const DEFAULT_TOKENS_DIR = '/opt/ficus/browser-tokens'
const DEFAULT_MEMORY_HIGH_MB = 8192

const VIEWPORT = { width: 1280, height: 720 }
const MAX_CONSOLE_ENTRIES = 50
const MAX_PAGES_PER_BOX = 3
const MEMORY_MB_PER_PAGE = 256
const PAGE_IDLE_MS = 10 * 60 * 1000
const CONTEXT_IDLE_MS = 15 * 60 * 1000
const SWEEP_INTERVAL_MS = 60 * 1000

// Also the path-traversal defense for the token filename below.
const BOX_USER_RE = /^box_[0-9a-f]{12}$/

// A box-user name safe to interpolate into a token filename: alphanumerics,
// underscore and hyphen only — no '/', no '.', no NUL — so it can never traverse
// out of tokensDir. box_<hex> already satisfies this; this guard exists for the
// docker-dev escape hatch below (R-B17), whose allowed user is an arbitrary OS
// username and must be filename-safe before it reaches readFileSync.
function isSafeTokenUser(name) {
  return typeof name === 'string' && /^[A-Za-z0-9_-]+$/.test(name)
}

// A fixed-length decoy digest so a missing/invalid token file compares against
// something the same shape as a real sha256 digest (32 bytes) — the timing and
// code path stay identical to a real mismatch, never leaking "no such file" vs
// "wrong token" (R-B8).
const DECOY_DIGEST = crypto.createHash('sha256').update('decoy').digest()

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function errorResponse(status, message) {
  return jsonResponse(status, { error: message })
}

/**
 * @param {number} status
 * @param {string} message
 * @returns {Error & { status: number }}
 */
function httpError(status, message) {
  const err = /** @type {Error & { status: number }} */ (new Error(message))
  err.status = status
  return err
}

function toBase64(data) {
  return (Buffer.isBuffer(data) ? data : Buffer.from(data)).toString('base64')
}

// Upper bound on waitForRenderedFrame: a page that never runs animation
// frames (main thread busy, page hidden) still gets its screenshot attempted.
export const FRAME_WAIT_MS = 2000

// Resolves once the page's CURRENT document has rendered a frame, or after
// timeoutMs (FRAME_WAIT_MS by default). Page.captureScreenshot copies the
// render widget's compositor surface, and Chrome fails it outright ("Unable to
// capture screenshot") when that copy comes back empty, as it does before the
// widget has a frame to copy. Chrome's own retries are back-to-back, not paced
// by frames. With
// RenderDocument at its desktop default by Chrome 154 (all frames; 145 only
// swapped subframes), every main-frame navigation commits into a brand-new
// widget, so a capture right after goto()/click() can land before that
// widget's first frame. The second requestAnimationFrame callback runs only
// after the first frame was produced.
export async function waitForRenderedFrame(page, timeoutMs = FRAME_WAIT_MS) {
  let timer
  try {
    await Promise.race([
      page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))))
      ),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } catch {
    // The document went away mid-wait (navigation, close). Nothing to wait
    // for; the screenshot that follows reports any real failure itself.
  } finally {
    clearTimeout(timer)
  }
}

// Every verb's screenshot goes through here, never page.screenshot directly.
export async function screenshotPng(page) {
  await waitForRenderedFrame(page)
  return page.screenshot({ type: 'png' })
}

// SSRF guard (R-B9 / R-B14). Blocks host-local, link-local and cloud-metadata
// surfaces — used both by open()'s own check and the per-context route()
// handler below (defense in depth for redirects/iframes/subresources).
// Deliberately conservative: loopback + link-local + metadata names only.
// RFC1918 private ranges are NOT blocked (R-B15) — a box's `bash` already
// reaches them, so blocking only in-browser would be inconsistent.
//
// WHATWG URL normalizes hostnames but keeps IPv6 addresses bracketed
// ('[::1]') and can leave a trailing '.' on FQDNs — both defeated the naive
// string-equality/endsWith checks this replaces (R-B14 proof: [::1],
// [::ffff:127.0.0.1], [::ffff:169.254.169.254], [::], a trailing-dot
// metadata.google.internal., and a trailing-dot localhost. all slipped
// through). This version normalizes first, then checks.

function isBlockedIPv4(h) {
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h)
  if (!m) return false
  if (h === '0.0.0.0') return true
  const first = Number(m[1])
  const second = Number(m[2])
  if (first === 127) return true // 127.0.0.0/8 (loopback)
  if (first === 169 && second === 254) return true // 169.254.0.0/16 (incl. the 169.254.169.254 cloud metadata IP)
  return false
}

// Converts a bare "hex:hex" IPv4-in-hex tail (the last 32 bits of an
// IPv4-mapped IPv6 address, e.g. "7f00:1") to dotted-quad. Returns null if
// the tail isn't that shape.
function hexPairToDottedQuad(tail) {
  const m = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail)
  if (!m) return null
  const hi = parseInt(m[1], 16)
  const lo = parseInt(m[2], 16)
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff].join('.')
}

function isBlockedIPv6(h) {
  // h is already lowercase with surrounding [ ] stripped.
  if (h === '::1' || h === '::') return true
  // Fully-expanded loopback ("0:0:0:0:0:0:0:1" and zero-padded variants) —
  // WHATWG URL always compresses to "::1", but this stays defensive against
  // any input that reaches isBlockedHost some other way.
  const groups = h.split(':')
  if (groups.length === 8 && groups.slice(0, 7).every((g) => /^0*$/.test(g)) && /^0*1$/.test(groups[7])) {
    return true
  }
  // IPv4-embedding IPv6 prefixes: IPv4-mapped (::ffff:a.b.c.d /
  // ::ffff:HHHH:HHHH), IPv4-translated (::ffff:0:0/96, one extra zero group
  // vs IPv4-mapped), and NAT64 well-known (64:ff9b::/96). Each embeds the
  // target as the low 32 bits, in either dotted-quad or bare hex-pair form —
  // extract and re-classify it as IPv4.
  for (const prefixRe of [/^::ffff:(.+)$/i, /^::ffff:0:(.+)$/i, /^64:ff9b::(.+)$/i]) {
    const m = prefixRe.exec(h)
    if (!m) continue
    const tail = m[1]
    const dotted = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(tail) ? tail : hexPairToDottedQuad(tail)
    if (dotted && isBlockedIPv4(dotted)) return true
  }
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true // fe80::/10 (link-local)
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true // fc00::/7 (unique-local)
  return false
}

function isBlockedHost(hostname) {
  let h = (hostname || '').toLowerCase()
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1)
  h = h.replace(/\.+$/, '') || h // strip ALL trailing FQDN root dots (guard: never reduce to '')
  if (h === 'localhost' || h === 'metadata' || h === 'metadata.google.internal') return true
  if (h.endsWith('.internal')) return true
  if (h.includes(':')) return isBlockedIPv6(h)
  return isBlockedIPv4(h)
}

// Installed on every BrowserContext (R-B9b). Applies to every request the
// context makes — top-level navigation, redirects, iframes, subresources —
// not just the `open` verb's initial goto, which only validates the URL the
// caller supplied. `blockedHost` is the host predicate in force for this
// service (the built-in one unless createService was given deps.isBlockedHost).
async function routeHandler(route, blockedHost = isBlockedHost) {
  let target
  try {
    target = new URL(route.request().url())
  } catch {
    await route.abort()
    return
  }
  const bad = !/^https?:$/.test(target.protocol) || blockedHost(target.hostname)
  if (bad) {
    await route.abort()
  } else {
    await route.continue()
  }
}

// Playwright defaults chromiumSandbox to false. Use full Chromium's new
// headless mode so the verifier and service share the same sandbox-capable
// binary and chrome://sandbox diagnostics (headless-shell omits that WebUI).
export const CHROMIUM_LAUNCH_OPTIONS = Object.freeze({
  headless: true,
  channel: 'chromium',
  chromiumSandbox: true,
})

export function createService(deps = {}) {
  const launch =
    deps.launch ||
    (async () => {
      // Dynamic import: the default path is only ever evaluated if a real
      // launch actually happens. Tests always inject a fake `launch`, so the
      // test suite has zero load-time dependency on the `playwright` package
      // being installed (Phase 3 drops it from apps/core entirely).
      const { chromium } = await import('playwright')
      return chromium.launch(CHROMIUM_LAUNCH_OPTIONS)
    })
  const now = deps.now || Date.now
  const tokensDir = deps.tokensDir || process.env.FICUS_BROWSER_TOKENS_DIR || DEFAULT_TOKENS_DIR
  // Docker-dev-only escape hatch (R-B17): the docker sandbox's box server runs as
  // a plain OS user (root) whose name never matches BOX_USER_RE, so the prod
  // box_<hex> gate would 401 every in-container browser call. When — and ONLY
  // when — FICUS_BROWSER_DEV_ALLOW_USER is set (prod NEVER sets it; the systemd
  // unit does not carry it), also accept a box user equal to it, still
  // constrained by isSafeTokenUser so the token filename can't traverse. With the
  // env unset the auth path is byte-identical to box_<hex>-only.
  const devAllowUser = deps.devAllowUser || process.env.FICUS_BROWSER_DEV_ALLOW_USER || ''
  const memoryHighMb = deps.memoryHighMb || Number(process.env.FICUS_BROWSER_MEMORY_HIGH_MB) || DEFAULT_MEMORY_HIGH_MB
  // The SSRF host guard is injectable so an embedder whose browser has no more
  // network reach than the caller already has can turn it off (the host sandbox
  // runtime runs this engine in-process on the user's own machine, where the
  // agent's `bash` already reaches localhost). Unset — every machine host and
  // container — this is the built-in blocklist, unchanged.
  const blockedHost = deps.isBlockedHost || isBlockedHost
  // The disconnect policy is injectable: the host sandbox runtime runs this
  // engine IN-PROCESS inside the long-lived core, where process.exit(1) on a
  // Chrome crash would kill the api/worker. Unset — the systemd unit and the
  // docker box — the production default is unchanged: exit(1), systemd
  // restarts the unit.
  const onDisconnected = deps.onDisconnected || (() => process.exit(1))
  const pageCeiling = Math.max(1, Math.floor(memoryHighMb / MEMORY_MB_PER_PAGE))

  let browser = null
  let browserPromise = null

  // boxUser -> { context, lastUsed, pages: Map<runId, {page, consoleLogs, lastUsed}>, pagePromises: Map<runId, Promise> }
  // Structurally isolated: every lookup below is scoped through this map keyed
  // on the AUTHENTICATED box user — no verb ever accepts or looks up a
  // context/box identifier, so cross-context reach is not expressible.
  const contexts = new Map()
  // In-flight context creations, keyed by boxUser (R-B10 / C2 fix). Closes the
  // TOCTOU window where concurrent requests for the same box would each pass
  // "no existing context" and each call newContext().
  const contextPromises = new Map()

  function totalPages() {
    let n = 0
    for (const ctxEntry of contexts.values()) n += ctxEntry.pages.size
    return n
  }

  // Pages currently being created anywhere on the machine but not yet in any
  // ctxEntry.pages map — counted toward the machine ceiling so concurrent
  // opens can't all pass the same capacity check before any of them finishes
  // creating (R-B10 / proven C2: "498 leaked pages, caps bypassed").
  function totalPending() {
    let n = 0
    for (const ctxEntry of contexts.values()) n += ctxEntry.pagePromises.size
    return n
  }

  function resetState() {
    // Close the OLD browser before dropping our reference — otherwise a
    // transient newPage()/newContext() failure on a still-alive Chromium
    // (renderer crash, "Target closed", allocation failure under memory
    // pressure) leaks the process: every other box's pages silently stop
    // counting toward pageCeiling (contexts.clear()), and the next open()
    // launches a SECOND Chromium in the same cgroup — a MemoryHigh feedback
    // loop where the response to memory pressure doubles memory use.
    const old = browser
    browser = null
    browserPromise = null
    contexts.clear()
    if (old) old.close().catch(() => {})
  }

  async function getBrowser() {
    if (browser) return browser
    if (!browserPromise) {
      browserPromise = Promise.resolve()
        .then(() => launch())
        .then((b) => {
          browser = b
          // Real Chromium exposes `.on`; the plain fakes used by most tests
          // don't. Systemd restarts the unit on crash (Restart=on-failure);
          // every box gets a clean recovery once the service comes back up —
          // an embedder that injected a different onDisconnected policy gets
          // that policy resolved here instead of the exit.
          if (typeof b.on === 'function') {
            b.on('disconnected', onDisconnected)
          }
          return b
        })
        .catch(() => {
          resetState()
          throw httpError(502, 'browser restarted')
        })
    }
    return browserPromise
  }

  // Builds (but does not await here) a fresh context for boxUser. Synchronous
  // up to its first await, and the caller registers the returned promise into
  // contextPromises BEFORE any other code can run — see getOrCreateContext.
  function createContext(boxUser) {
    return (async () => {
      const b = await getBrowser()
      let context
      try {
        context = await b.newContext({ viewport: VIEWPORT, acceptDownloads: false })
        await context.route('**', (route) => routeHandler(route, blockedHost))
      } catch {
        resetState()
        throw httpError(502, 'browser restarted')
      }
      const ctxEntry = { context, lastUsed: now(), pages: new Map(), pagePromises: new Map() }
      contexts.set(boxUser, ctxEntry)
      return ctxEntry
    })()
  }

  async function getOrCreateContext(boxUser) {
    const existing = contexts.get(boxUser)
    if (existing) {
      existing.lastUsed = now()
      return existing
    }
    const inFlight = contextPromises.get(boxUser)
    if (inFlight) return inFlight

    const p = createContext(boxUser)
    contextPromises.set(boxUser, p)
    try {
      return await p
    } finally {
      contextPromises.delete(boxUser)
    }
  }

  // Returns whether a slot was actually freed. Only a REALIZED page
  // (ctxEntry.pages) can be evicted — an in-flight reservation
  // (ctxEntry.pagePromises) isn't a page yet, so during a concurrent burst
  // where every slot is pending, there is nothing to evict (R-B16).
  function evictLruPage(ctxEntry) {
    let lruRunId = null
    let lruTime = Infinity
    for (const [runId, pageEntry] of ctxEntry.pages) {
      if (pageEntry.lastUsed < lruTime) {
        lruTime = pageEntry.lastUsed
        lruRunId = runId
      }
    }
    if (lruRunId === null) return false
    const pageEntry = ctxEntry.pages.get(lruRunId)
    ctxEntry.pages.delete(lruRunId)
    pageEntry.page.close().catch(() => {})
    return true
  }

  // Builds (but does not await here) a fresh page for runId inside ctxEntry.
  // Synchronous up to its first await; the caller registers the returned
  // promise into ctxEntry.pagePromises before any other code can run.
  function createPage(ctxEntry, runId) {
    return (async () => {
      let page
      try {
        page = await ctxEntry.context.newPage()
      } catch {
        resetState()
        throw httpError(502, 'browser restarted')
      }
      const consoleLogs = []
      page.on('console', (msg) => {
        consoleLogs.push({ type: msg.type(), text: msg.text() })
        if (consoleLogs.length > MAX_CONSOLE_ENTRIES) consoleLogs.shift()
      })
      const pageEntry = { page, consoleLogs, lastUsed: now() }
      // The page closing out from under us (crash, external close) drops the
      // tracked entry so it doesn't linger as a phantom slot against the caps.
      page.on('close', () => {
        if (ctxEntry.pages.get(runId) === pageEntry) {
          ctxEntry.pages.delete(runId)
        }
      })
      ctxEntry.pages.set(runId, pageEntry)
      return pageEntry
    })()
  }

  async function openPage(boxUser, runId) {
    const ctxEntry = await getOrCreateContext(boxUser)

    // Everything from here to the pagePromises.set() below runs with NO
    // `await` in between — a single synchronous turn — so concurrent opens
    // for other runIds cannot interleave between the capacity check and the
    // reservation that accounts for it (R-B10 / proven C2).
    const existing = ctxEntry.pages.get(runId)
    if (existing) {
      existing.lastUsed = now()
      return existing
    }
    const inFlight = ctxEntry.pagePromises.get(runId)
    if (inFlight) return inFlight

    const occupied = ctxEntry.pages.size + ctxEntry.pagePromises.size
    if (occupied >= MAX_PAGES_PER_BOX) {
      // A same-box LRU swap nets ZERO change to the machine-wide total (one
      // realized page leaves, one reservation joins), so it never needs the
      // ceiling check below — but if every one of this box's slots is
      // currently in-flight (a concurrent burst), there is nothing realized
      // to swap: reject rather than silently let the box exceed its own cap
      // (R-B16; proven: 10 concurrent opens on one box produced 10 live
      // pages because eviction only ever looked at ctxEntry.pages, which
      // stays empty until each page finishes creating).
      if (!evictLruPage(ctxEntry)) {
        throw httpError(429, `this box already has ${MAX_PAGES_PER_BOX} pages opening, retry shortly`)
      }
    } else if (totalPages() + totalPending() >= pageCeiling) {
      // A genuine net-new page against the machine-wide budget (not an
      // own-box swap, so it can't be absorbed by an eviction above).
      throw httpError(429, 'browser at capacity on this machine, retry shortly')
    }

    const p = createPage(ctxEntry, runId)
    ctxEntry.pagePromises.set(runId, p)
    try {
      return await p
    } finally {
      ctxEntry.pagePromises.delete(runId)
    }
  }

  // The ONLY way any verb reaches a page — scoped to the authenticated box's
  // own context, never any other box's.
  function getPage(boxUser, runId) {
    const ctxEntry = contexts.get(boxUser)
    if (!ctxEntry) return null
    const pageEntry = ctxEntry.pages.get(runId)
    if (!pageEntry) return null
    ctxEntry.lastUsed = now()
    pageEntry.lastUsed = now()
    return pageEntry
  }

  async function closePage(boxUser, runId) {
    const ctxEntry = contexts.get(boxUser)
    if (!ctxEntry) return
    const pageEntry = ctxEntry.pages.get(runId)
    if (!pageEntry) return
    ctxEntry.pages.delete(runId)
    try {
      await pageEntry.page.close()
    } catch {}
  }

  function sweepIdle() {
    const t = now()
    for (const [boxUser, ctxEntry] of contexts) {
      for (const [runId, pageEntry] of ctxEntry.pages) {
        if (t - pageEntry.lastUsed >= PAGE_IDLE_MS) {
          ctxEntry.pages.delete(runId)
          pageEntry.page.close().catch(() => {})
        }
      }
      if (t - ctxEntry.lastUsed >= CONTEXT_IDLE_MS) {
        contexts.delete(boxUser)
        for (const pageEntry of ctxEntry.pages.values()) {
          pageEntry.page.close().catch(() => {})
        }
        ctxEntry.context.close().catch(() => {})
      }
    }
  }

  // Programmatic close of one box's context — for the in-process host
  // embedder, which knows sandboxId -> boxUser and must not wait for the
  // 15-min idle sweep when a sandbox stops. The HTTP verb protocol never
  // accepts a box identifier; this is an embedder-only API. An in-flight
  // context creation for the same user may still land after a close — the
  // idle sweep collects it later, same race the engine already has.
  function closeContext(boxUser) {
    const ctxEntry = contexts.get(boxUser)
    if (!ctxEntry) return Promise.resolve(false)
    contexts.delete(boxUser)
    const closers = []
    for (const pageEntry of ctxEntry.pages.values()) closers.push(pageEntry.page.close().catch(() => {}))
    closers.push(ctxEntry.context.close().catch(() => {}))
    return Promise.all(closers).then(() => true)
  }

  // R-B8: token files store sha256(token) as 64 lowercase hex chars, NEVER the
  // raw token — a digest leaked via a misconfigured file:// serve or a
  // mis-permissioned file is unreplayable. Task 4's writer must write digests,
  // not raw tokens. We hash the bearer token from the request and compare
  // digests, always through a fixed-length timingSafeEqual (real digest or the
  // DECOY_DIGEST placeholder above) so an invalid/missing file takes the same
  // code path and shape as a genuine mismatch — never leaking which it was.
  function checkAuth(req) {
    // The box user arrives under x-ficus-box-user only; the bearer below must
    // still match that user's digest.
    const boxUser = req.headers.get('x-ficus-box-user') || ''
    const authHeader = req.headers.get('authorization') || ''
    const match = /^Bearer (.+)$/.exec(authHeader)
    // Prod gate: box_<hex> only. R-B17 dev escape hatch: additionally accept a
    // user equal to the (prod-unset) FICUS_BROWSER_DEV_ALLOW_USER, still
    // filename-safe. isSafeTokenUser is redundant for BOX_USER_RE matches but
    // mandatory for the dev user before it reaches readFileSync below.
    const allowed =
      BOX_USER_RE.test(boxUser) || (devAllowUser !== '' && boxUser === devAllowUser && isSafeTokenUser(boxUser))
    if (!allowed || !match) return null

    const provided = match[1]
    let storedHex = null
    try {
      storedHex = fs.readFileSync(`${tokensDir}/${boxUser}.token`, 'utf8').trim()
    } catch {
      // Missing token file — falls through to the same generic failure as a
      // mismatch below.
    }
    const validHex = typeof storedHex === 'string' && /^[0-9a-f]{64}$/i.test(storedHex)
    const providedDigest = crypto.createHash('sha256').update(provided).digest()
    const storedDigest = validHex ? Buffer.from(storedHex, 'hex') : DECOY_DIGEST
    const matches = crypto.timingSafeEqual(providedDigest, storedDigest)
    if (!validHex || !matches) return null
    return boxUser
  }

  async function routeVerb(verb, boxUser, body) {
    const runId = body && body.runId

    if (verb === 'open') {
      // R-B9a: validate the scheme of the caller-supplied URL before ever
      // touching page/context state. The per-context route (installed at
      // context creation) is the defense-in-depth layer that also covers
      // redirects/iframes/subresources — this is just the top-level check.
      let parsedUrl
      try {
        parsedUrl = new URL(body.url)
      } catch {
        throw httpError(400, 'invalid url')
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw httpError(400, 'invalid url')
      }
      // R-B14: open() enforces the SSRF guard itself — the primary attack
      // (opening a host-local/metadata URL directly) must not depend solely
      // on the per-context route() handler below.
      if (blockedHost(parsedUrl.hostname)) {
        throw httpError(400, 'invalid url')
      }
      const pageEntry = await openPage(boxUser, runId)
      await pageEntry.page.goto(parsedUrl.href, { waitUntil: 'domcontentloaded', timeout: 30000 })
      const title = await pageEntry.page.title()
      const screenshot = await screenshotPng(pageEntry.page)
      return jsonResponse(200, { title, screenshotBase64: toBase64(screenshot) })
    }

    if (verb === 'close') {
      await closePage(boxUser, runId)
      return jsonResponse(200, { ok: true })
    }

    const pageEntry = getPage(boxUser, runId)
    if (!pageEntry) throw httpError(404, 'unknown runId')

    switch (verb) {
      case 'click': {
        if (body.selector) {
          await pageEntry.page.locator(body.selector).click({ timeout: 5000 })
        } else if (body.x != null && body.y != null) {
          await pageEntry.page.mouse.click(body.x, body.y)
        } else {
          throw httpError(400, 'Provide either a selector or x/y coordinates.')
        }
        const result = { ok: true }
        if (body.returnScreenshot === true) {
          result.screenshotBase64 = toBase64(await screenshotPng(pageEntry.page))
        }
        return jsonResponse(200, result)
      }
      case 'type': {
        if (body.selector) {
          await pageEntry.page.locator(body.selector).fill(body.text, { timeout: 5000 })
        } else {
          await pageEntry.page.keyboard.type(body.text)
        }
        const result = { ok: true }
        if (body.returnScreenshot === true) {
          result.screenshotBase64 = toBase64(await screenshotPng(pageEntry.page))
        }
        return jsonResponse(200, result)
      }
      case 'scroll': {
        const delta = (body.amount ?? 500) * (body.direction === 'up' ? -1 : 1)
        await pageEntry.page.mouse.wheel(0, delta)
        await pageEntry.page.waitForTimeout(300)
        const result = { deltaPx: delta }
        if (body.returnScreenshot === true) {
          result.screenshotBase64 = toBase64(await screenshotPng(pageEntry.page))
        }
        return jsonResponse(200, result)
      }
      case 'screenshot': {
        const screenshot = await screenshotPng(pageEntry.page)
        return jsonResponse(200, { screenshotBase64: toBase64(screenshot) })
      }
      case 'read': {
        const text = body.selector
          ? ((await pageEntry.page.locator(body.selector).textContent({ timeout: 5000 })) ?? '')
          : await pageEntry.page.evaluate(() => document.body.innerText)
        return jsonResponse(200, { text })
      }
      case 'console': {
        return jsonResponse(200, { entries: pageEntry.consoleLogs })
      }
      default:
        throw httpError(404, 'unknown verb')
    }
  }

  async function fetchHandler(req) {
    const url = new URL(req.url)

    if (req.method === 'GET' && url.pathname === '/healthz') {
      return jsonResponse(200, { ok: true, pages: totalPages(), contexts: contexts.size })
    }
    if (req.method !== 'POST') {
      return errorResponse(404, 'not found')
    }

    const boxUser = checkAuth(req)
    if (!boxUser) return errorResponse(401, 'unauthorized')

    let body
    try {
      body = await req.json()
    } catch {
      return errorResponse(400, 'invalid JSON body')
    }
    if (body === null || typeof body !== 'object') {
      return errorResponse(400, 'invalid JSON body')
    }

    const verb = url.pathname.slice(1)
    try {
      return await routeVerb(verb, boxUser, body)
    } catch (err) {
      const status = (err && err.status) || 500
      const message = err && err.status ? err.message : err instanceof Error ? err.message : String(err)
      return errorResponse(status, message)
    }
  }

  const sweepTimer = setInterval(sweepIdle, SWEEP_INTERVAL_MS)
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref()

  function shutdown() {
    clearInterval(sweepTimer)
    const closers = []
    for (const ctxEntry of contexts.values()) {
      for (const pageEntry of ctxEntry.pages.values()) {
        closers.push(pageEntry.page.close().catch(() => {}))
      }
      closers.push(ctxEntry.context.close().catch(() => {}))
    }
    contexts.clear()
    const b = browser
    browser = null
    browserPromise = null
    if (b) closers.push(b.close().catch(() => {}))
    return Promise.all(closers)
  }

  return { fetch: fetchHandler, shutdown, sweepIdle, closeContext }
}

if (import.meta.main) {
  const service = createService()

  try {
    fs.unlinkSync(SOCK)
  } catch {}

  Bun.serve({ unix: SOCK, fetch: service.fetch, maxRequestBodySize: 1 << 20 })

  try {
    fs.chmodSync(SOCK, 0o660)
  } catch (err) {
    console.error('ficus-browser: could not chmod socket', err)
  }

  const onShutdown = () => {
    service.shutdown().finally(() => process.exit(0))
  }
  process.on('SIGTERM', onShutdown)
  process.on('SIGINT', onShutdown)
}
BROWSER_SERVICE_JS
}

# Write the one-shot Chromium sandbox verification program (the hard gate, run by
# verify_browser). Launches headless Chromium WITHOUT --no-sandbox and confirms a
# chrome://sandbox positively confirms namespace and seccomp-BPF isolation.
write_browser_verify() {
  "${SUDO[@]}" tee "${FICUS_BROWSER_VERIFY_JS}" >/dev/null <<'BROWSER_VERIFY_JS'
// One-shot Linux Chromium sandbox gate. Missing or unreadable diagnostics are
// failures; a working renderer alone does not prove Chromium enabled isolation.
// Bootstrap leaves browsing unavailable when this program fails.
//
// SINGLE SOURCE OF TRUTH: the image COPYs this file and bootstrap.sh embeds it
// verbatim. Both launchers use the service's exact pinned launch options.
import { CHROMIUM_LAUNCH_OPTIONS } from './ficus-browser.js'

export function assertSandboxStatus(text) {
  // Chromium's sandboxGood requires a layer-one namespace sandbox (including
  // PID and network namespaces) plus the layer-two seccomp-BPF sandbox.
  if (!/(?:^|\n)Layer 1 Sandbox\s+Namespace(?:\s|$)/i.test(text)) {
    throw new Error('Chromium sandbox status did not confirm the namespace sandbox')
  }
  for (const label of ['PID namespaces', 'Network namespaces', 'Seccomp-BPF sandbox']) {
    if (!new RegExp(`(?:^|\\n)${label}\\s+Yes(?:\\s|$)`, 'i').test(text)) {
      throw new Error(`Chromium sandbox status did not confirm ${label}`)
    }
  }
  if (!/(?:^|\n)You are adequately sandboxed\.(?:\s|$)/i.test(text)) {
    throw new Error('Chromium did not report adequate sandboxing')
  }
}

export async function verifySandbox(chromium) {
  const browser = await chromium.launch(CHROMIUM_LAUNCH_OPTIONS)
  try {
    const page = await browser.newPage()
    await page.goto('chrome://sandbox', { timeout: 15000 })
    const text = await page.innerText('body', { timeout: 15000 })
    assertSandboxStatus(text)
  } finally {
    await browser.close()
  }
}

if (import.meta.main) {
  try {
    const { chromium } = await import('playwright')
    await verifySandbox(chromium)
    console.error('ficus-browser: sandbox verification passed (namespace, PID, network, seccomp-BPF)')
  } catch (err) {
    console.error('ficus-browser: sandbox verification FAILED —', err && err.message ? err.message : err)
    process.exitCode = 1
  }
}
BROWSER_VERIFY_JS
}

# Write the AppArmor profile that grants unprivileged user-namespace creation to
# the pinned Chromium binaries. Ubuntu 24.04 restricts unprivileged userns via
# AppArmor by default — the same mechanism gates its own browser packages — so
# Chromium's sandbox cannot enter a namespace without this grant. The glob
# attachment matches full Chromium and Playwright's separate headless-shell tree
# across Playwright build directories, so it is version-independent.
write_browser_apparmor() {
  "${SUDO[@]}" tee "${FICUS_BROWSER_APPARMOR}" >/dev/null <<'BROWSER_APPARMOR'
# ficus-browser: grant unprivileged user-namespace creation to the pinned Chromium
# so its renderer sandbox works under the unprivileged ficus-browser user. KEEP the
# sandbox ON — never --no-sandbox (browser-tools-in-sandbox spec §4.1/§5).
#
# SINGLE SOURCE OF TRUTH: packages/machine-image/Dockerfile COPYs this file to
# /etc/apparmor.d/ficus-browser-chromium, and scripts/machine/bootstrap.sh
# (write_browser_apparmor) embeds it verbatim. bootstrap.test.ts asserts the two
# copies stay byte-identical.
abi <abi/4.0>,
include <tunables/global>

profile ficus-browser-chromium /opt/ficus/browser/ms-playwright/{chromium-*/chrome-linux*/chrome,chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell} flags=(unconfined) {
  userns,

  include if exists <local/ficus-browser-chromium>
}
BROWSER_APPARMOR
}

# Write the ficus-browser.service SYSTEM unit. Runs as the unprivileged
# `ficus-browser` user. RuntimeDirectory gives /run/ficus-browser (0750, group
# ficus-browser) so box users added to the group at provision (Phase 2) can reach
# the 0660 socket. The memory cap is NOT baked here — it is host-specific and
# written per-boot by write_browser_memory_dropin (so a prebaked image, built on
# a different-sized builder, still gets THIS VM's cap).
# The unit body is fully static (all paths are fixed /opt/ficus constants), so it
# is embedded verbatim — byte-identical to scripts/machine/browser/ficus-browser.service
# (which the machine image COPYs), asserted by bootstrap.test.ts. C-FIN writes
# only the canonical unit.
write_browser_unit() {
  "${SUDO[@]}" tee "${FICUS_BROWSER_UNIT}" >/dev/null <<'BROWSER_UNIT'
[Unit]
Description=Ficus shared browser service (per-box contexts, token auth, caps)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ficus-browser
Group=ficus-browser
RuntimeDirectory=ficus-browser
RuntimeDirectoryMode=0750
Environment=HOME=/opt/ficus/browser/home
Environment=PLAYWRIGHT_BROWSERS_PATH=/opt/ficus/browser/ms-playwright
Environment=FICUS_BROWSER_SOCK=/run/ficus-browser/sock
ExecStart=/opt/ficus/bin/bun /opt/ficus/browser/service/ficus-browser.js
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
BROWSER_UNIT
  "${SUDO[@]}" chmod 0644 "${FICUS_BROWSER_UNIT}"
}

# Write the host-specific memory cap as a systemd drop-in: MemoryHigh = min(50%
# of MemTotal, 8 GB) (spec §8.1) — the cap sits on the process that actually
# consumes the memory. Computed from THIS host's /proc/meminfo and (re)written
# per-boot by verify_browser, so a prebaked image (baked on a differently-sized
# builder) still ends up with the correct cap for the VM it boots on.
write_browser_memory_dropin() {
  local mem_total_kb half_mb cap_mb mem_high_mb dropin_dir
  mem_total_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
  half_mb=$((mem_total_kb / 2 / 1024))
  cap_mb=8192 # 8 GB
  if [ "${half_mb}" -lt "${cap_mb}" ]; then
    mem_high_mb="${half_mb}"
  else
    mem_high_mb="${cap_mb}"
  fi
  dropin_dir="${FICUS_BROWSER_UNIT}.d"
  "${SUDO[@]}" mkdir -p "${dropin_dir}"
  printf '[Service]\nMemoryHigh=%sM\nEnvironment=FICUS_BROWSER_MEMORY_HIGH_MB=%s\n' "${mem_high_mb}" "${mem_high_mb}" \
    | "${SUDO[@]}" install -m 0644 /dev/stdin "${dropin_dir}/memory.conf"
}

# Create the ficus-browser system user + group (idempotent). No login shell; a
# writable HOME under /opt/ficus/browser for the browser's runtime state.
ensure_browser_user() {
  getent group "${FICUS_BROWSER_USER}" >/dev/null 2>&1 \
    || "${SUDO[@]}" groupadd --system "${FICUS_BROWSER_USER}"
  id -u "${FICUS_BROWSER_USER}" >/dev/null 2>&1 \
    || "${SUDO[@]}" useradd --system --gid "${FICUS_BROWSER_USER}" \
      --home-dir "${FICUS_BROWSER_HOME}" --create-home \
      --shell /usr/sbin/nologin "${FICUS_BROWSER_USER}"
}

# The actual Playwright + Chromium install and service-scaffolding steps. Returns
# non-zero (and sets BROWSER_INSTALL_REASON to a token) at the FIRST failing step,
# so install_browser can mark the browser unavailable and continue. It is ALWAYS
# called in a tested context (`if ! _browser_install_steps`), so `set -e` is
# disabled inside it — hence every fallible step is explicitly guarded with
# `|| { BROWSER_INSTALL_REASON=<token>; return 1; }` (bare failures would silently
# run on instead of aborting). The heavy Chromium download is the single most
# likely real-world failure (network/apt/disk); it must never brick provisioning.
_browser_install_steps() {
  BROWSER_INSTALL_REASON=""
  "${SUDO[@]}" mkdir -p "${FICUS_BROWSER_ROOT}/service" "${FICUS_BROWSER_BROWSERS_PATH}" \
    || { BROWSER_INSTALL_REASON=setup_failed; return 1; }

  # Pin Playwright via a private package.json + `bun install` into
  # /opt/ficus/browser/node_modules. Skip the (350 MB) download when the pinned
  # playwright is already installed AND a Chromium build is present.
  local installed=""
  if [ -f "${FICUS_BROWSER_ROOT}/node_modules/playwright/package.json" ]; then
    installed="$(jq -r '.version // ""' \
      "${FICUS_BROWSER_ROOT}/node_modules/playwright/package.json" 2>/dev/null || echo "")"
  fi
  # Playwright writes INSTALLATION_COMPLETE only after extraction finishes, so a
  # chrome binary without it is a truncated leftover from an interrupted
  # download — treat it as absent and re-download.
  local chromium_present=false
  compgen -G "${FICUS_BROWSER_BROWSERS_PATH}/chromium-*/chrome-linux*/chrome" >/dev/null 2>&1 \
    && compgen -G "${FICUS_BROWSER_BROWSERS_PATH}/chromium-*/INSTALLATION_COMPLETE" >/dev/null 2>&1 \
    && chromium_present=true
  if [ "${installed}" != "${PLAYWRIGHT_VERSION}" ] || [ "${chromium_present}" != true ]; then
    printf '{"name":"ficus-browser","private":true,"dependencies":{"playwright":"%s"}}\n' \
      "${PLAYWRIGHT_VERSION}" \
      | "${SUDO[@]}" tee "${FICUS_BROWSER_ROOT}/package.json" >/dev/null \
      || { BROWSER_INSTALL_REASON=setup_failed; return 1; }
    # Install the Playwright npm package(s) pinned exactly.
    "${SUDO[@]}" env "PLAYWRIGHT_BROWSERS_PATH=${FICUS_BROWSER_BROWSERS_PATH}" \
      "${BUN_BIN_LINK}" install --cwd "${FICUS_BROWSER_ROOT}" \
      || { BROWSER_INSTALL_REASON=playwright_install_failed; return 1; }
    # Download Chromium + its OS deps (--with-deps apt-installs libnss3/libatk/…).
    # The likeliest failure of the whole feature: a network blip, apt mirror
    # hiccup, or disk-full here marks the browser unavailable, never aborts.
    # Invoke Playwright through bun (cli.js) rather than its node_modules/.bin
    # shim: the shim is `#!/usr/bin/env node` and machine hosts install bun, NOT
    # node — the shim exits 127 ("node: not found"), the original cause of
    # chromium_download_failed on every do_droplet host.
    # `timeout` runs inside sudo so its process-group kill also reaches
    # Playwright's forked extractor, which is what stalls. A retry re-downloads:
    # the stalled attempt left no INSTALLATION_COMPLETE marker.
    local attempt
    for attempt in $(seq 1 "${BROWSER_DOWNLOAD_ATTEMPTS}"); do
      "${SUDO[@]}" env "PLAYWRIGHT_BROWSERS_PATH=${FICUS_BROWSER_BROWSERS_PATH}" \
        DEBIAN_FRONTEND=noninteractive \
        timeout -k 30 "${BROWSER_DOWNLOAD_TIMEOUT_SECS}" \
        "${BUN_BIN_LINK}" "${FICUS_BROWSER_ROOT}/node_modules/playwright/cli.js" install --with-deps chromium \
        && break
      [ "${attempt}" -lt "${BROWSER_DOWNLOAD_ATTEMPTS}" ] \
        || { BROWSER_INSTALL_REASON=chromium_download_failed; return 1; }
      echo "bootstrap.sh: WARNING Chromium install attempt ${attempt} failed or stalled; retrying" >&2
    done
  fi

  write_browser_service || { BROWSER_INSTALL_REASON=setup_failed; return 1; }
  write_browser_verify || { BROWSER_INSTALL_REASON=setup_failed; return 1; }
  write_browser_apparmor || { BROWSER_INSTALL_REASON=setup_failed; return 1; }
  ensure_browser_user || { BROWSER_INSTALL_REASON=user_setup_failed; return 1; }
  write_browser_unit || { BROWSER_INSTALL_REASON=setup_failed; return 1; }

  # Root-owned + world-readable so every box user's sandbox server can READ the
  # browser binaries (spec §4.1); the service user's HOME stays private + writable.
  "${SUDO[@]}" chown -R root:root "${FICUS_BROWSER_ROOT}" \
    || { BROWSER_INSTALL_REASON=setup_failed; return 1; }
  "${SUDO[@]}" chmod -R a+rX "${FICUS_BROWSER_ROOT}" \
    || { BROWSER_INSTALL_REASON=setup_failed; return 1; }
  "${SUDO[@]}" chown -R "${FICUS_BROWSER_USER}:${FICUS_BROWSER_USER}" "${FICUS_BROWSER_HOME}" \
    || { BROWSER_INSTALL_REASON=setup_failed; return 1; }
  "${SUDO[@]}" chmod 0700 "${FICUS_BROWSER_HOME}" \
    || { BROWSER_INSTALL_REASON=setup_failed; return 1; }
  return 0
}

# Install Playwright + Chromium (with OS deps) into /opt/ficus/browser and lay down
# the ficus-browser service scaffolding. Idempotent: the heavy download is skipped
# when the pinned Playwright is already present; the small service/unit/profile
# files are always (re)written so a drift re-bootstrap converges. Called from the
# non-prebaked install flow (alongside install_bun/install_devbox); on a prebaked
# image the exact same layout is baked by the Dockerfile RUN layer.
#
# FAIL-OPEN: ALWAYS returns 0. Any install/setup failure marks the browser
# unavailable (durable marker + capabilities.browser + LOUD ERROR log + stopped/
# disabled unit) with a reason token and lets bootstrap continue — a browser
# problem must NEVER brick provisioning.
install_browser() {
  if ! _browser_install_steps; then
    browser_mark_unavailable "${BROWSER_INSTALL_REASON:-install_failed}" \
      "browser install/setup step failed (see log above)"
    return 0
  fi
  # Install succeeded; verify_browser (called later in main) confirms the runtime
  # sandbox and decides READY vs a runtime reason.
}

# Mark browsing UNAVAILABLE on this host: durable machine-readable marker (reason
# token + timestamp + detail), READY removed, the service stopped AND disabled so
# a sandbox-broken unit does not flap (Restart=on-failure), and a LOUD ERROR log
# line naming the exact reason so a misconfigured host is visible in journald /
# the control plane. Sets the globals print_capabilities reports as
# capabilities.browser=unavailable + browserReason. NEVER exits non-zero — the
# machine still comes up; only browsing is off. NEVER falls back to --no-sandbox.
# `reason` is a fixed [a-z_] token (safe to embed unescaped in the caps JSON);
# `detail` is free-text for the marker + log only.
browser_mark_unavailable() {
  local reason="$1" detail="$2" ts
  BROWSER_STATUS="unavailable"
  BROWSER_REASON="${reason}"
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  "${SUDO[@]}" mkdir -p "${FICUS_BROWSER_ROOT}" 2>/dev/null || true
  printf 'reason=%s\ntimestamp=%s\ndetail=%s\n' "${reason}" "${ts}" "${detail}" \
    | "${SUDO[@]}" tee "${FICUS_BROWSER_UNAVAILABLE_MARKER}" >/dev/null 2>&1 || true
  "${SUDO[@]}" rm -f "${FICUS_BROWSER_READY_MARKER}" 2>/dev/null || true
  # Stop + disable so the unit does not crash-loop (and stays down across reboots)
  # on a host that cannot sandbox it.
  "${SUDO[@]}" systemctl disable --now ficus-browser.service >/dev/null 2>&1 || true
  echo "bootstrap.sh: ERROR browser unavailable on this host (reason=${reason}): ${detail} — browsing disabled; the machine still comes up. NEVER falling back to --no-sandbox." >&2
}

# Mark browsing READY: durable marker (timestamp), UNAVAILABLE removed, globals
# reported as capabilities.browser=available.
browser_mark_ready() {
  local ts
  BROWSER_STATUS="available"
  BROWSER_REASON=""
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'timestamp=%s\n' "${ts}" \
    | "${SUDO[@]}" tee "${FICUS_BROWSER_READY_MARKER}" >/dev/null 2>&1 || true
  "${SUDO[@]}" rm -f "${FICUS_BROWSER_UNAVAILABLE_MARKER}" 2>/dev/null || true
}

# SOFT GATE (spec §4.1/§5, softened 2026-08-24 per owner). Run on EVERY boot in
# main() — on both the prebaked (baked layout) and BYO (install_browser) paths,
# because loading the AppArmor profile into the running kernel and starting the
# SYSTEM service are per-boot actions. Loads the profile, runs the one-shot
# Chromium sandbox check as the ficus-browser user, and starts the service.
#
# NEVER fails bootstrap: on ANY failure the machine still comes up (return 0)
# with browsing marked UNAVAILABLE — durable marker + capabilities.browser +
# ERROR log + a stopped/disabled unit — so an un-sandboxable host gets NO browser
# rather than an unsafe one. NEVER falls back to --no-sandbox. Only the happy
# path (sandbox verified ON + service active) marks READY.
verify_browser() {
  # 0. If install_browser already marked the browser unavailable (e.g. the
  #    Chromium download failed), KEEP that more-specific reason — a runtime
  #    sandbox check on a half-installed browser would only overwrite it with a
  #    less useful token. Nothing to verify; the caps/marker already reflect it.
  if [ "${BROWSER_STATUS}" = "unavailable" ] && [ "${BROWSER_REASON}" != "not_verified" ]; then
    return 0
  fi

  # Refresh the embedded assets on prebaked/already-migrated hosts too. Stop
  # the previous process first so a stale launcher cannot keep serving pages.
  if ! "${SUDO[@]}" systemctl stop ficus-browser.service; then
    browser_mark_unavailable service_start_failed "could not stop the previous browser before verification"
    return 0
  fi
  if ! write_browser_service || ! write_browser_verify || ! write_browser_apparmor; then
    browser_mark_unavailable setup_failed "could not refresh the browser sandbox assets"
    return 0
  fi

  # 1. Load the AppArmor profile into the running kernel (grants Chromium the
  #    unprivileged userns its sandbox needs). Missing/failed → unavailable.
  if ! command -v apparmor_parser >/dev/null 2>&1; then
    browser_mark_unavailable apparmor_parser_missing \
      "apparmor_parser not found — cannot grant Chromium the userns its sandbox needs"
    return 0
  fi
  if ! "${SUDO[@]}" apparmor_parser -r -W "${FICUS_BROWSER_APPARMOR}" 2>/dev/null; then
    browser_mark_unavailable apparmor_load_failed \
      "failed to load ${FICUS_BROWSER_APPARMOR} into the running kernel"
    return 0
  fi

  # 2. One-shot sandbox check as the ficus-browser user (runuser: always available,
  #    no password, needs root — hence the SUDO wrapper). This is where a host
  #    that cannot enter the userns sandbox (or musl/Alpine that cannot run the
  #    glibc Chromium) fails — non-fatally.
  #
  #    Run it from ${FICUS_BROWSER_ROOT} (world-rX) rather than inheriting
  #    bootstrap's CWD: bootstrap runs as root from /root (0700), and runuser
  #    keeps the caller's CWD. bun started in a directory the target user cannot
  #    stat silently yields an EMPTY process.env — so PLAYWRIGHT_BROWSERS_PATH
  #    is dropped, Playwright falls back to $HOME/.cache/ms-playwright, the
  #    (correctly-installed) Chromium is "not found", and this gate fails with a
  #    misleading sandbox_check_failed. An accessible CWD is mandatory. Any
  #    ficus-browser bun invocation is subject to this (the SYSTEM unit is safe
  #    only because systemd's default WorkingDirectory=/ is accessible).
  if ! ( cd "${FICUS_BROWSER_ROOT}" && "${SUDO[@]}" runuser -u "${FICUS_BROWSER_USER}" -- \
    env "HOME=${FICUS_BROWSER_HOME}" "PLAYWRIGHT_BROWSERS_PATH=${FICUS_BROWSER_BROWSERS_PATH}" \
    "${BUN_BIN_LINK}" "${FICUS_BROWSER_VERIFY_JS}" ) >&2; then
    browser_mark_unavailable sandbox_check_failed \
      "Chromium sandbox one-shot verification failed as ${FICUS_BROWSER_USER} (see log above)"
    return 0
  fi

  # 3. Write THIS host's memory cap, then start (or restart) the SYSTEM service
  #    and confirm it stays active. A service that will not start/stay up →
  #    unavailable (and browser_mark_unavailable leaves it stopped + disabled).
  #    Each step guarded so it marks-unavailable-and-returns-0 rather than
  #    `set -e`-aborting bootstrap.
  if ! write_browser_memory_dropin; then
    browser_mark_unavailable service_start_failed \
      "failed to write the ficus-browser MemoryHigh drop-in"
    return 0
  fi
  if ! "${SUDO[@]}" systemctl daemon-reload; then
    browser_mark_unavailable service_start_failed "systemctl daemon-reload failed"
    return 0
  fi
  "${SUDO[@]}" systemctl enable ficus-browser.service >/dev/null 2>&1 || true
  if ! "${SUDO[@]}" systemctl restart ficus-browser.service 2>/dev/null; then
    browser_mark_unavailable service_start_failed \
      "systemctl restart ficus-browser.service failed"
    return 0
  fi
  if ! "${SUDO[@]}" systemctl is-active --quiet ficus-browser.service; then
    "${SUDO[@]}" systemctl status ficus-browser.service --no-pager -l >&2 2>/dev/null || true
    browser_mark_unavailable service_inactive \
      "ficus-browser.service did not stay active after start"
    return 0
  fi

  # Happy path: sandbox verified ON and the service is live.
  browser_mark_ready
}

# Read a string field from the prebaked marker JSON. Prefer jq (baked into the
# image alongside the toolchain — install_base_packages installs it); fall back
# to a grep/sed extraction so the check still works if jq is somehow absent.
# Prints the value (empty string when the field is missing). The caller has
# already confirmed the marker file exists.
marker_field() {
  local field="$1"
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg f "${field}" '.[$f] // ""' "${PREBAKED_MARKER}" 2>/dev/null || true
  else
    sed -n "s/.*\"${field}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" \
      "${PREBAKED_MARKER}" 2>/dev/null | head -n1
  fi
}

# Report the image baseline. Bun is separately converged by install_bun;
# nix/devbox/Playwright still use baked tooling on drift and require a rebake.
log_prebaked_decision() {
  local baked_bun baked_nix baked_devbox baked_playwright
  baked_bun="$(marker_field bunVersion)"
  baked_nix="$(marker_field nixVersion)"
  baked_devbox="$(marker_field devboxVersion)"
  baked_playwright="$(marker_field playwrightVersion)"
  if [ "${baked_bun}" = "${BUN_VERSION}" ] &&
    [ "${baked_nix}" = "${NIX_VERSION}" ] &&
    [ "${baked_devbox}" = "${DEVBOX_VERSION}" ] &&
    [ "${baked_playwright}" = "${PLAYWRIGHT_VERSION}" ]; then
    echo "bootstrap.sh: prebaked ficus-machine image detected (bun ${baked_bun}, nix ${baked_nix}, devbox ${baked_devbox}, playwright ${baked_playwright} match pins) — skipping baked toolchain installs; Bun is checked separately" >&2
    return 0
  fi
  # Never reinstall nix/devbox on drift. Bun has its own atomic upgrade path.
  [ "${baked_bun}" = "${BUN_VERSION}" ] ||
    echo "bootstrap.sh: WARNING prebaked image bun ${baked_bun} != script ${BUN_VERSION} — Bun will be version-checked and converged independently of the baked toolchain" >&2
  [ "${baked_nix}" = "${NIX_VERSION}" ] ||
    echo "bootstrap.sh: WARNING prebaked image nix ${baked_nix} != script ${NIX_VERSION} — using baked tooling; rebake the ficus-machine image to change pinned versions" >&2
  [ "${baked_devbox}" = "${DEVBOX_VERSION}" ] ||
    echo "bootstrap.sh: WARNING prebaked image devbox ${baked_devbox} != script ${DEVBOX_VERSION} — using baked tooling; rebake the ficus-machine image to change pinned versions" >&2
  [ "${baked_playwright}" = "${PLAYWRIGHT_VERSION}" ] ||
    echo "bootstrap.sh: WARNING prebaked image playwright ${baked_playwright} != script ${PLAYWRIGHT_VERSION} — using baked tooling; rebake the ficus-machine image to change pinned versions" >&2
}

write_manifest() {
  local ts installed_bun_version
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  installed_bun_version=$("${FICUS_ROOT}/bin/bun" --version)
  [[ "$installed_bun_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 3
  printf '{"bootstrapVersion":"%s","bunVersion":"%s","bunConvergence":"%s","nixVersion":"%s","devboxVersion":"%s","playwrightVersion":"%s","bootstrappedAt":"%s"}\n' \
    "${BOOTSTRAP_VERSION}" "${installed_bun_version}" "${BUN_CONVERGENCE:-deferred}" "${NIX_VERSION}" "${DEVBOX_VERSION}" "${PLAYWRIGHT_VERSION}" "${ts}" \
    | "${SUDO[@]}" tee "${FICUS_ROOT}/manifest.json" >/dev/null
}

# SECURITY-CRITICAL. Every --core-cidr is interpolated verbatim into the root
# `nft -f` input (render_egress_ruleset), so a hostile value must be rejected
# BEFORE any nft (or apt) call — otherwise it could inject nft syntax or widen
# the allow-list. Enforce a strict IPv4-CIDR shape AND numeric bounds (the regex
# alone still permits e.g. 999.0.0.0/40); the prefix must be 1..32, so a /0
# "allow the whole internet" value is rejected too. Exit 2 on the first bad value. Called
# unconditionally at startup, before main and before the print-ruleset path.
validate_core_cidrs() {
  # No CIDRs → nothing to validate. Guard the expansion so an empty array is not
  # an "unbound variable" under `set -u` on older bash (matches apply_egress's
  # count-guard pattern).
  [ "${#CORE_CIDRS[@]}" -gt 0 ] || return 0
  local cidr
  local re='^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})/([0-9]{1,2})$'
  for cidr in "${CORE_CIDRS[@]}"; do
    if [[ ! "${cidr}" =~ $re ]]; then
      echo "bootstrap.sh: invalid --core-cidr (not an IPv4 CIDR): ${cidr}" >&2
      exit 2
    fi
    # Reject leading-zero octets (e.g. 010.0.0.0). They are valid to the bounds
    # check below (10# reads them as decimal) but are a nonstandard/ambiguous form
    # — some parsers read 010 as octal — so refuse them outright before nft sees it.
    local octet
    for octet in "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}"; do
      if [ "${#octet}" -gt 1 ] && [ "${octet#0}" != "${octet}" ]; then
        echo "bootstrap.sh: invalid --core-cidr (leading-zero octet): ${cidr}" >&2
        exit 2
      fi
    done
    # 10#… forces base-10 so a leading-zero octet (e.g. 010) is not read as octal.
    # Prefix must be 1..32: reject /0 too — as an allow-exception, 0.0.0.0/0 would
    # match every destination and silently punch the whole egress lockdown open
    # (operator error), so require at least a /1.
    if [ "$((10#${BASH_REMATCH[1]}))" -gt 255 ] ||
      [ "$((10#${BASH_REMATCH[2]}))" -gt 255 ] ||
      [ "$((10#${BASH_REMATCH[3]}))" -gt 255 ] ||
      [ "$((10#${BASH_REMATCH[4]}))" -gt 255 ] ||
      [ "$((10#${BASH_REMATCH[5]}))" -gt 32 ] ||
      [ "$((10#${BASH_REMATCH[5]}))" -lt 1 ]; then
      echo "bootstrap.sh: invalid --core-cidr (octet>255 or prefix not in 1..32): ${cidr}" >&2
      exit 2
    fi
  done
}

# Print the exact `table inet tau_egress` nftables ruleset apply_egress_lockdown
# loads. Split out so it can be asserted + `nft -c -f`'d without root/nft
# (--print-egress-ruleset) and piped into the real `nft -f -`. Reads CORE_CIDRS,
# which validate_core_cidrs has already vetted — the ONLY untrusted input here.
render_egress_ruleset() {
  # v4 deny-list — byte-identical to the `except:` block of the 0.0.0.0/0 egress
  # rule in k8s/network-policy.yaml (private + link-local + cloud-metadata +
  # other special-use ranges). Keep in lockstep with that file. DNS and the
  # explicit --core-cidr allow-exceptions are accepted before the drop;
  # everything else (the public internet) is accepted by the default policy.
  local denied4="0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4"

  # v6 deny-list — closes the slice-2 dual-stack leak (a v4-only lockdown lets a
  # dual-stack VM reach internal ranges over IPv6). fc00::/7 (ULA) already
  # subsumes fd00::/8 and the AWS IPv6 IMDS address fd00:ec2::254; fe80::/10
  # (link-local) already subsumes the fe80::a9fe:a9fe metadata mapping of
  # 169.254.169.254. They are deliberately collapsed to these two non-overlapping
  # supernets: an nftables `flags interval` set REJECTS overlapping elements, so
  # listing fd00::/8 or the metadata addresses alongside their supernets would
  # make `nft -f` fail to load.
  local denied6="fc00::/7, fe80::/10"

  local -a rules=(
    'table inet tau_egress {'
    '  set denied4 {'
    '    type ipv4_addr'
    '    flags interval'
    "    elements = { ${denied4} }"
    '  }'
    '  set denied6 {'
    '    type ipv6_addr'
    '    flags interval'
    "    elements = { ${denied6} }"
    '  }'
    '  chain output {'
    '    type filter hook output priority 0; policy accept;'
    '    oif "lo" accept'
    '    ct state established,related accept'
    # DNS is allowed to ANY destination on :53 BY DESIGN — public egress is open
    # (default policy accept), and the resolver a box will use is not known at
    # bootstrap time. If a specific resolver CIDR becomes knowable later, scope
    # these two rules to it (`ip daddr <resolver> udp dport 53 accept`) to stop a
    # box exfiltrating over DNS to an arbitrary server; left open for now.
    '    udp dport 53 accept'
    '    tcp dport 53 accept'
  )
  # oif "lo" + established/related sit BEFORE any drop so the box->core REVERSE
  # tunnel keeps working under lockdown: it reaches core over 127.0.0.1:<port>
  # (loopback) and its payload rides the INBOUND ssh connection, whose return
  # traffic is `established` — both are permitted even if core is inside an
  # otherwise-dropped RFC1918 range.
  if [ "${#CORE_CIDRS[@]}" -gt 0 ]; then
    local joined
    joined="$(printf '%s, ' "${CORE_CIDRS[@]}")"
    joined="${joined%, }"
    rules+=("    ip daddr { ${joined} } accept")
  fi
  # Rootless-docker interaction (Task 1): a box's containers egress via
  # slirp4netns userspace NAT, which performs the actual outbound socket() calls
  # in the HOST network namespace as the box user. Those packets therefore
  # traverse THIS output hook and are subject to the same deny-list — a container
  # cannot bypass it to reach RFC1918, and ordinary container internet egress
  # (default policy accept) still works. Rootless docker's own iptables live in a
  # separate (rootlesskit) netns and do not collide with this inet table.
  rules+=(
    '    ip daddr @denied4 drop'
    '    ip6 daddr @denied6 drop'
    '  }'
    '}'
  )

  printf '%s\n' "${rules[@]}"
}

# Installs nftables when nft is missing. Refreshes apt's index first: on a
# converged host install_base_packages makes no apt call (see the note above
# it), so nothing earlier in this run has updated the index.
ensure_nftables() {
  command -v nft >/dev/null 2>&1 && return 0
  export DEBIAN_FRONTEND=noninteractive
  "${SUDO[@]}" apt-get "${APT_LOCK_WAIT[@]}" update -y
  "${SUDO[@]}" apt-get "${APT_LOCK_WAIT[@]}" install -y --no-install-recommends nftables
}

apply_egress_lockdown() {
  ensure_nftables

  # Idempotent: flush + recreate a dedicated table so re-runs never stack rules.
  "${SUDO[@]}" nft delete table inet tau_egress 2>/dev/null || true
  render_egress_ruleset | "${SUDO[@]}" nft -f -
}

# Read the first line a TCP endpoint sends within 5s and print it. sshd greets
# every connection with its version banner immediately, so this doubles as both
# a "is something listening" probe and a "did data flow" check. bash's /dev/tcp
# avoids a netcat dependency; the subshell scopes fd 3 so it always closes.
read_tcp_banner() {
  (
    exec 3<>"/dev/tcp/$1/$2" || exit 1
    local line
    IFS= read -r -t 5 line <&3 || exit 1
    printf '%s' "${line}"
  ) 2>/dev/null
}

# Empirical TCP-forwarding self-test (decision-ladder step 2 — see
# detect_forwarding): prove forwarding works by actually forwarding. Generates
# an ephemeral ed25519 key, authorizes it for the CURRENT user, opens an
# in-host `ssh -N -L <lport>:127.0.0.1:22` loopback back into the local sshd,
# then reads through the forwarded port. sshd's version banner arriving through
# the tunnel proves the direct-tcpip channel carried data; an authenticated
# session whose forwarded connection carries nothing means sshd refused the
# channel (AllowTcpForwarding no). Everything is cleaned up: the authorized_keys
# line (tagged with a unique comment), the temp key/known_hosts dir, the ssh pid.
#
# Returns 0 = forwarding works ("yes"), 1 = session up but channel refused
# ("no"), 2 = the self-test could not run at all (no local sshd on loopback:22,
# key auth refused, no ssh client, no HOME) — indeterminate, NOT "no".
forwarding_selftest() {
  [ -n "${HOME:-}" ] && [ -d "${HOME}" ] || return 2
  command -v ssh >/dev/null 2>&1 || return 2
  command -v ssh-keygen >/dev/null 2>&1 || return 2
  # The loopback needs a local sshd answering on the default port.
  read_tcp_banner 127.0.0.1 22 | grep -q '^SSH-' || return 2

  local tag tmp akf
  tag="tau-fwd-probe-$$"
  # In the calling user's own home, because ssh reads the key as that user.
  tmp="$(mktemp -d "${HOME}/.ficus-fwd-probe.XXXXXXXX")" || return 2
  if ! ssh-keygen -q -t ed25519 -N '' -C "${tag}" -f "${tmp}/key" 2>/dev/null; then
    rm -rf "${tmp}"
    return 2
  fi
  # Authorize the ephemeral key for the current user (0600/0700 so sshd's
  # StrictModes accepts it). The tagged line is removed again below.
  akf="${HOME}/.ssh/authorized_keys"
  if ! { mkdir -p "${HOME}/.ssh" && chmod 700 "${HOME}/.ssh" &&
    cat "${tmp}/key.pub" >>"${akf}" && chmod 600 "${akf}"; } 2>/dev/null; then
    rm -rf "${tmp}"
    return 2
  fi

  # Pin the local sshd's own host keys (read from /etc/ssh, never learned over
  # the wire): the loopback is checked strictly like every Ficus connection. No
  # readable host key -> the self-test cannot run (indeterminate), never TOFU.
  local hk
  for hk in /etc/ssh/ssh_host_*_key.pub; do
    [ -r "${hk}" ] || continue
    awk 'NF >= 2 { print "127.0.0.1", $1, $2 }' "${hk}" >>"${tmp}/known_hosts"
  done
  if [ ! -s "${tmp}/known_hosts" ]; then
    grep -vF "${tag}" "${akf}" >"${tmp}/ak" 2>/dev/null || true
    cat "${tmp}/ak" >"${akf}" 2>/dev/null || true
    rm -rf "${tmp}"
    return 2
  fi

  # ssh binds the -L port only AFTER authentication + forward setup succeed, so
  # "the local port answers" == "session established". ExitOnForwardFailure
  # makes a refused local bind fatal instead of a silent no-op session.
  local lport pid
  lport=$((20000 + RANDOM % 40000))
  ssh -i "${tmp}/key" \
    -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${tmp}/known_hosts" \
    -o GlobalKnownHostsFile=/dev/null -o UpdateHostKeys=no \
    -o ConnectTimeout=10 -o ExitOnForwardFailure=yes \
    -N -L "${lport}:127.0.0.1:22" "$(id -un)@127.0.0.1" 2>/dev/null &
  pid=$!

  # Wait (<=10s) for the client to authenticate and bind the forward port,
  # bailing out early if ssh itself dies (auth refused, port collision) —
  # that is "could not run the test", never "no".
  local up=false
  for _ in $(seq 1 50); do
    kill -0 "${pid}" 2>/dev/null || break
    if (exec 3<>"/dev/tcp/127.0.0.1/${lport}") 2>/dev/null; then
      up=true
      break
    fi
    sleep 0.2
  done

  # Verdict: banner through the tunnel = the forwarded channel carried data.
  local result=2
  if [ "${up}" = true ]; then
    if read_tcp_banner 127.0.0.1 "${lport}" | grep -q '^SSH-'; then
      result=0
    else
      result=1
    fi
  fi

  kill "${pid}" 2>/dev/null || true
  wait "${pid}" 2>/dev/null || true
  # Remove exactly the tagged key line (grep -F: literal match; rewrite through
  # cat so the file keeps its inode/permissions; grep exits 1 on an emptied
  # file, hence the || true).
  grep -vF "${tag}" "${akf}" >"${tmp}/ak" 2>/dev/null || true
  cat "${tmp}/ak" >"${akf}" 2>/dev/null || true
  rm -rf "${tmp}"
  return "${result}"
}

# Probe whether the host's sshd permits TCP forwarding. A machine with
# forwarding disabled cannot host tunnel-reached boxes; the slice-2 manager must
# reject it loudly at ensure rather than fail with opaque ECONNRESETs.
#
# Decision ladder — DEFINITIVE for any reachable host; "unknown" survives only
# as a last-ditch value when even the config files are unreadable:
#   1. `sshd -T` effective config (needs privilege + a valid config) — run via
#      the script's `${SUDO[@]}` wrapper so an unprivileged sudoer still gets a
#      real answer instead of sshd's "no hostkeys available" failure. An
#      explicit AllowTcpForwarding value maps to yes/no.
#   2. `sshd -T` unavailable (observed live: exe's exeuntu sshd) → EMPIRICAL
#      loopback self-test (forwarding_selftest above): actually forward a port
#      and see whether data flows. yes/no when the test runs to a verdict.
#   3. Self-test could not run (no local sshd loopback) → config files: an
#      explicit `AllowTcpForwarding no` in /etc/ssh/sshd_config or
#      sshd_config.d/*.conf → "no"; otherwise "yes", because OpenSSH's
#      compiled-in default is AllowTcpForwarding=yes — absence of an explicit
#      "no" means forwarding is enabled. Only when the main config exists but
#      cannot be read even via sudo do we report "unknown".
detect_forwarding() {
  local line value
  # Step 1: effective config. `sshd -T` failing (or emitting no match) leaves
  # the capture empty; the `if` swallows the non-zero so `set -e`/pipefail
  # don't abort here.
  if line="$("${SUDO[@]}" sshd -T 2>/dev/null | grep -i allowtcpforwarding)"; then
    value="$(printf '%s\n' "${line}" | awk 'NR==1 {print tolower($2)}')"
    case "${value}" in
      no)
        printf 'no'
        return
        ;;
      yes | all | local | remote)
        printf 'yes'
        return
        ;;
    esac
    # Unrecognized value: fall through to the empirical test.
  fi

  # Step 2: empirical loopback self-test.
  local rc=0
  forwarding_selftest || rc=$?
  case "${rc}" in
    0)
      printf 'yes'
      return
      ;;
    1)
      printf 'no'
      return
      ;;
  esac

  # Step 3: config files + OpenSSH's compiled-in default. Read via ${SUDO[@]}
  # (sshd_config is 0644 on Ubuntu but root-only on some hardened hosts);
  # missing sshd_config.d fragments are fine (cat's stderr is dropped).
  if "${SUDO[@]}" sh -c 'cat /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null' 2>/dev/null |
    grep -Eiq '^[[:space:]]*allowtcpforwarding[[:space:]]+no([[:space:]]|$)'; then
    printf 'no'
    return
  fi
  # No explicit "no". If the main config is readable (or absent entirely —
  # sshd would run on pure compiled-in defaults), the default (yes) applies.
  if [ ! -e /etc/ssh/sshd_config ] || "${SUDO[@]}" test -r /etc/ssh/sshd_config 2>/dev/null; then
    printf 'yes'
  else
    printf 'unknown'
  fi
}

# Report rootless-docker availability for the `docker` capability. "rootless"
# when the rootless daemon launcher is installed AND the kernel permits
# unprivileged user namespaces (what per-box rootless dockerd needs); "none"
# otherwise. Ubuntu 24.04 enables unprivileged userns by default, so the legacy
# `unprivileged_userns_clone` sysctl is often absent — treat absent as enabled,
# and only fail when it is present and explicitly 0.
detect_docker() {
  if ! command -v dockerd-rootless.sh >/dev/null 2>&1; then
    printf 'none'
    return
  fi
  local f=/proc/sys/kernel/unprivileged_userns_clone
  if [ -f "${f}" ] && [ "$(cat "${f}")" != "1" ]; then
    printf 'none'
    return
  fi
  printf 'rootless'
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

# Whether the kernel currently reserves the Ficus ports ("reserved") or could
# still hand one out as an ephemeral port ("unreserved").
detect_box_ports() {
  if box_ports_reserved_in "$(cat "${FICUS_BOX_PORTS_PROC}" 2>/dev/null)"; then
    printf 'reserved'
  else
    printf 'unreserved'
  fi
}

# Whether systemd enforces the box port guard (SocketBindDeny= in each box's
# slice, box-provision.sh render_port_guard). It needs systemd built with
# BPF_FRAMEWORK. Ubuntu 24.04's build lacks it and ignores the directive.
detect_socket_bind() {
  if systemctl --version 2>/dev/null | grep -q -- '+BPF_FRAMEWORK'; then
    printf 'enforced'
  else
    printf 'unsupported'
  fi
}

print_capabilities() {
  local arch cpus mem_mb disk_gb kernel docker forwarding browser_json box_ports socket_bind
  arch="$(uname -m)"
  cpus="$(nproc)"
  mem_mb="$(awk '/^MemTotal:/ {printf "%d", $2 / 1024}' /proc/meminfo)"
  disk_gb="$(df -BG --output=size / | awk 'NR==2 {gsub(/[^0-9]/, "", $1); print $1}')"
  kernel="$(uname -r)"
  docker="$(detect_docker)"
  forwarding="$(detect_forwarding)"
  box_ports="$(detect_box_ports)"
  socket_bind="$(detect_socket_bind)"
  # Browser availability, set by verify_browser (a global, seen here because main
  # runs in this same shell). The control plane reads capabilities.browser to show
  # a misconfigured host; on unavailable it also carries a fixed reason token.
  # BROWSER_REASON is [a-z_] only, so it is safe unquoted in the JSON.
  if [ "${BROWSER_STATUS:-unavailable}" = "available" ]; then
    browser_json='"browser":"available"'
  else
    browser_json="$(printf '"browser":"unavailable","browserReason":"%s"' "${BROWSER_REASON:-not_verified}")"
  fi
  printf 'FICUS_CAPS_JSON: {"arch":"%s","cpus":%s,"memMb":%s,"diskGb":%s,"kernel":"%s","docker":"%s","forwarding":"%s","boxPorts":"%s","socketBind":"%s","bunConvergence":"%s",%s}\n' \
    "${arch}" "${cpus}" "${mem_mb}" "${disk_gb}" "${kernel}" "${docker}" "${forwarding}" "${box_ports}" "${socket_bind}" "${BUN_CONVERGENCE:-deferred}" "${browser_json}"
}

# --- Host memory protection ---------------------------------------------------
#
# The host half of the memory model (docs/wiki/machines/memory-model.md); the
# per-box half (floors, caps, swap share, oomd policy) is installed by
# box-provision.sh on every provision. Both are per-boot convergent and NEVER
# fail bootstrap: a host without them still runs, as it did before.

MEMINFO_FILE="${FICUS_HOST_ROOT}/proc/meminfo"
FSTAB_FILE="${FICUS_HOST_ROOT}/etc/fstab"

# Swap: a modest SWAPFILE gives the kernel somewhere to put cold pages (idle
# sandbox servers, the unused heap of a dev server) so that reclaim under
# pressure is not limited to evicting the file cache every box shares, which
# is how one box stalled a whole 16 GB host on 2026-11-16 (no swap). A file,
# not zram: zram needs a kernel module some provider kernels lack, and its
# compressed pages still live in RAM and cost CPU exactly when the host has
# neither to spare. Each box may use only a share of it (MemorySwapMax in
# box-provision.sh), so one box cannot fill it.
# Same state machine as ensure_swapfile in scripts/setup/lib.sh (this script
# is streamed standalone, so it cannot source that file): keep an active
# managed swapfile, leave any other active swap alone, re-activate an existing
# file, otherwise allocate through a temporary file only when the disk has room.
SWAPFILE_PATH=/swapfile
MACHINE_SWAP_PCT=25
MACHINE_SWAP_MIN_MB=1024
MACHINE_SWAP_MAX_MB=4096
# Free disk the swapfile must leave behind: boxes' workspaces and archives
# need it more than the host needs swap.
MACHINE_SWAP_DISK_HEADROOM_MB=5120

# Swap size for this host: MACHINE_SWAP_PCT of MemTotal within [min, max].
machine_swap_mb() {
  local total_kb mb
  total_kb="$(awk '/^MemTotal:/ {print $2}' "${MEMINFO_FILE}")"
  [[ "${total_kb}" =~ ^[0-9]+$ ]] || return 1
  mb=$(( total_kb / 1024 * MACHINE_SWAP_PCT / 100 ))
  [ "${mb}" -ge "${MACHINE_SWAP_MIN_MB}" ] || mb="${MACHINE_SWAP_MIN_MB}"
  [ "${mb}" -le "${MACHINE_SWAP_MAX_MB}" ] || mb="${MACHINE_SWAP_MAX_MB}"
  printf '%s' "${mb}"
}

machine_swap_active() { # PATH
  swapon --show=NAME --noheadings 2>/dev/null | awk -v path="$1" '$1 == path { found = 1 } END { exit !found }'
}

ensure_machine_swap_fstab() {
  if awk -v path="${SWAPFILE_PATH}" '$1 == path && $3 == "swap" { found = 1 } END { exit !found }' "${FSTAB_FILE}" 2>/dev/null; then
    return 0
  fi
  printf '%s none swap sw 0 0\n' "${SWAPFILE_PATH}" | "${SUDO[@]}" tee -a "${FSTAB_FILE}" >/dev/null
}

ensure_machine_swap() {
  local file="${FICUS_HOST_ROOT}${SWAPFILE_PATH}" mb available temp
  if machine_swap_active "${file}"; then
    "${SUDO[@]}" chmod 0600 "${file}"
    ensure_machine_swap_fstab
    echo "swap: managed ${SWAPFILE_PATH} is active" >&2
    return 0
  fi
  if swapon --show=NAME --noheadings 2>/dev/null | awk 'NF { found = 1 } END { exit !found }'; then
    echo 'swap: another swap device is active; leaving it alone' >&2
    return 0
  fi
  if [ -e "${file}" ] && [ ! -f "${file}" ]; then
    echo "swap: ${SWAPFILE_PATH} exists and is not a regular file; not touching it" >&2
    return 1
  fi
  if [ -f "${file}" ]; then
    "${SUDO[@]}" chmod 0600 "${file}" && "${SUDO[@]}" swapon "${file}" || return 1
    ensure_machine_swap_fstab
    echo "swap: re-activated ${SWAPFILE_PATH}" >&2
    return 0
  fi
  mb="$(machine_swap_mb)" || return 1
  available="$(df -B1M --output=avail "$(dirname "${file}")" 2>/dev/null | awk 'NR == 2 { print $1 }')"
  if [[ ! "${available}" =~ ^[0-9]+$ ]] || [ "${available}" -lt $(( mb + MACHINE_SWAP_DISK_HEADROOM_MB )) ]; then
    echo "swap: only ${available:-unknown} MiB free; not creating a ${mb} MiB swapfile (needs ${MACHINE_SWAP_DISK_HEADROOM_MB} MiB left over)" >&2
    return 1
  fi
  temp="${file}.ficus-new.$$"
  "${SUDO[@]}" rm -f "${temp}"
  echo "swap: creating a ${mb} MiB swapfile at ${SWAPFILE_PATH}" >&2
  if ! { "${SUDO[@]}" fallocate -l "${mb}M" "${temp}" 2>/dev/null ||
    "${SUDO[@]}" dd if=/dev/zero of="${temp}" bs=1M count="${mb}" status=none; } ||
    ! "${SUDO[@]}" chmod 0600 "${temp}" ||
    ! "${SUDO[@]}" mkswap "${temp}" >/dev/null ||
    ! "${SUDO[@]}" mv "${temp}" "${file}"; then
    "${SUDO[@]}" rm -f "${temp}"
    return 1
  fi
  "${SUDO[@]}" swapon "${file}" || return 1
  ensure_machine_swap_fstab
}

# Each box's swap share (MemorySwapMax in its root-owned 50-ficus-box.conf) is
# computed by box-provision.sh from the host's SwapTotal at provision time, so a
# box provisioned before this host had swap carries a share of 0. Converge every
# existing box here, right after the swap exists, instead of waiting for each
# box's next re-provision: rewrite only the MemorySwapMax line where it differs
# (appending it to drop-ins that predate it) and reload systemd ONCE for the
# whole host. A converged host changes nothing and does not reload. This lives
# in bootstrap (not box-provision.sh) because bootstrap may run before the
# current box-provision.sh artifact reaches the host. Keep
# BOX_SWAP_SHARE_PCT equal to SLICE_SWAP_MAX_PCT in box-provision.sh
# (bootstrap.test.ts checks it). A provision racing this writes the same value,
# from the same SwapTotal; each file is replaced atomically.
BOX_SWAP_SHARE_PCT=25
BOX_SLICE_DROPIN=50-ficus-box.conf

refresh_box_swap_shares() {
  local swap_kb share file content updated changed=0
  swap_kb="$(awk '/^SwapTotal:/ {print $2}' "${MEMINFO_FILE}")"
  [[ "${swap_kb}" =~ ^[0-9]+$ ]] || return 1
  share=$(( swap_kb * BOX_SWAP_SHARE_PCT / 100 * 1024 ))
  for file in "${FICUS_HOST_ROOT}"/etc/systemd/system/user-*.slice.d/"${BOX_SLICE_DROPIN}" \
    "${FICUS_HOST_ROOT}"/etc/systemd/system/ficus-box-*.slice.d/"${BOX_SLICE_DROPIN}"; do
    [ -f "${file}" ] || continue
    content="$(cat "${file}")" || continue
    if grep -q '^MemorySwapMax=' <<<"${content}"; then
      updated="$(sed "s/^MemorySwapMax=.*/MemorySwapMax=${share}/" <<<"${content}")"
    else
      updated="$(printf '%s\nMemorySwapMax=%s' "${content}" "${share}")"
    fi
    [ "${updated}" = "${content}" ] && continue
    printf '%s\n' "${updated}" | "${SUDO[@]}" install -m 0644 /dev/stdin "${file}.ficus-new" &&
      "${SUDO[@]}" mv "${file}.ficus-new" "${file}" || return 1
    changed=$((changed + 1))
  done
  [ "${changed}" -gt 0 ] || return 0
  echo "swap: set the swap share of ${changed} existing box(es) to ${share} bytes" >&2
  "${SUDO[@]}" timeout --kill-after=5s 60s systemctl daemon-reload
}

# systemd-oomd: the backstop that ends a thrashing workload. box-provision.sh
# puts each box's commands and Docker under ManagedOOMMemoryPressure=kill at
# 50%; this sets how long the pressure must last. oomd's default is 30s; 20s
# ends a runaway sooner while still letting a build's short reclaim bursts
# (seconds) pass. Ubuntu ships oomd as its own package.
OOMD_BIN="${FICUS_HOST_ROOT}/usr/lib/systemd/systemd-oomd"
OOMD_DROPIN="${FICUS_HOST_ROOT}/etc/systemd/oomd.conf.d/50-ficus.conf"
OOMD_PRESSURE_DURATION=20s
# Ubuntu's package also ships two default policies, and a same-named file in
# /etc replaces each. Both are turned off here, because neither can be steered
# away from a box's sandbox server: oomd honors the server's user.oomd_omit
# mark only below a cgroup the box user owns.
#   -.slice: ManagedOOMSwap=kill kills whichever cgroup on the host swaps the
#     most once swap is 90% full; each box's MemorySwapMax bounds swap instead.
#   user@.service: ManagedOOMMemoryPressure=kill could pick the box's own user
#     manager (init.scope) or an admin session; box-provision.sh monitors the
#     box's server unit and Docker slice instead.
OOMD_DEFAULT_OVERRIDES=(
  "${FICUS_HOST_ROOT}/etc/systemd/system/-.slice.d/10-oomd-root-slice-defaults.conf"
  "${FICUS_HOST_ROOT}/etc/systemd/system/user@.service.d/10-oomd-user-service-defaults.conf"
)

render_oomd_dropin() {
  printf '%s\n' \
    '# Ficus machine host: see docs/wiki/machines/memory-model.md' \
    '[OOM]' \
    "DefaultMemoryPressureDurationSec=${OOMD_PRESSURE_DURATION}"
}

render_oomd_default_override() { # PATH
  printf '%s\n' '# Ficus machine host: replaces the systemd-oomd package default (docs/wiki/machines/memory-model.md)'
  case "$1" in
    */-.slice.d/*) printf '%s\n' '[Slice]' 'ManagedOOMSwap=auto' ;;
    *) printf '%s\n' '[Service]' 'ManagedOOMMemoryPressure=auto' ;;
  esac
}

ensure_oomd() {
  local changed=false units_changed=false override
  # Replace the package's default policies BEFORE installing it, so they never
  # apply, even for the moment between the install and this function's reload.
  for override in "${OOMD_DEFAULT_OVERRIDES[@]}"; do
    if [ "$(cat "${override}" 2>/dev/null)" != "$(render_oomd_default_override "${override}")" ]; then
      "${SUDO[@]}" install -d -m 0755 "$(dirname "${override}")" || return 1
      render_oomd_default_override "${override}" | "${SUDO[@]}" install -m 0644 /dev/stdin "${override}" || return 1
      units_changed=true
    fi
  done
  if [ "${units_changed}" = true ]; then
    "${SUDO[@]}" timeout --kill-after=5s 60s systemctl daemon-reload || return 1
  fi
  if [ ! -x "${OOMD_BIN}" ]; then
    export DEBIAN_FRONTEND=noninteractive
    "${SUDO[@]}" apt-get "${APT_LOCK_WAIT[@]}" update -y || return 1
    "${SUDO[@]}" apt-get "${APT_LOCK_WAIT[@]}" install -y --no-install-recommends systemd-oomd || return 1
  fi
  if [ "$(cat "${OOMD_DROPIN}" 2>/dev/null)" != "$(render_oomd_dropin)" ]; then
    "${SUDO[@]}" install -d -m 0755 "$(dirname "${OOMD_DROPIN}")" || return 1
    render_oomd_dropin | "${SUDO[@]}" install -m 0644 /dev/stdin "${OOMD_DROPIN}" || return 1
    changed=true
  fi
  "${SUDO[@]}" systemctl enable systemd-oomd.service >/dev/null 2>&1 || return 1
  if [ "${changed}" = true ]; then
    "${SUDO[@]}" systemctl restart systemd-oomd.service
  else
    "${SUDO[@]}" systemctl start systemd-oomd.service
  fi
}

# journald retention for the system journal and every box's user journal. Each
# box user gets its own active user-UID.journal, and journald counts ACTIVE
# files against SystemMaxFiles (default 100) while it only ever deletes
# ARCHIVED ones. A host with more than ~100 boxes is therefore always over the
# cap, so every vacuum deleted every archive. Because one journal needing
# rotation makes journald rotate them all, each box's history (and the system
# journal's) only reached back to the last rotation anywhere on the host; on
# 2026-11-30 that lost the start of a 19-minute incident. The file cap is now far
# above the box count, and size and age bound retention instead. Empty archives
# (idle boxes) are always deleted, so the cap only counts files with entries.
# Only limits change: per-uid split, storage and forwarding stay at the distro
# defaults, so a box still reads only its own journal. See
# docs/wiki/machines/journal-retention.md.
JOURNAL_RETENTION_DROPIN="${FICUS_HOST_ROOT}/etc/systemd/journald.conf.d/50-ficus-retention.conf"
JOURNAL_MAX_USE=4G
JOURNAL_MAX_FILES=10000
JOURNAL_MAX_RETENTION=7day

render_journal_retention_dropin() {
  printf '%s\n' \
    '# Ficus machine host: see docs/wiki/machines/journal-retention.md' \
    '[Journal]' \
    "SystemMaxUse=${JOURNAL_MAX_USE}" \
    "SystemMaxFiles=${JOURNAL_MAX_FILES}" \
    "RuntimeMaxFiles=${JOURNAL_MAX_FILES}" \
    "MaxRetentionSec=${JOURNAL_MAX_RETENTION}"
}

# journald 255 has no configuration reload, so a changed drop-in takes effect
# through a restart. journald keeps its clients' stream connections across a
# restart, and a converged host is not restarted at all.
ensure_journal_retention() {
  if [ "$(cat "${JOURNAL_RETENTION_DROPIN}" 2>/dev/null)" = "$(render_journal_retention_dropin)" ]; then
    return 0
  fi
  "${SUDO[@]}" install -d -m 0755 "$(dirname "${JOURNAL_RETENTION_DROPIN}")" || return 1
  render_journal_retention_dropin | "${SUDO[@]}" install -m 0644 /dev/stdin "${JOURNAL_RETENTION_DROPIN}" || return 1
  "${SUDO[@]}" timeout --kill-after=5s 60s systemctl restart systemd-journald.service
}

# The timer for nix-store-cleanup.sh, which Core delivers with box-provision.sh:
# removes packages nothing on the machine needs from the shared Nix store. Its
# own rules decide whether a run deletes anything. The units give it the lowest
# priority, a memory limit and a clean stop. See
# docs/wiki/machines/nix-store-cleanup.md.
NIX_CLEANUP_UNIT="${FICUS_HOST_ROOT}/etc/systemd/system/ficus-nix-store-cleanup"

render_nix_cleanup_service() {
  printf '%s\n' \
    '[Unit]' \
    'Description=Ficus shared Nix store cleanup' \
    'Documentation=https://github.com/ficushq/ficus/blob/main/docs/wiki/machines/nix-store-cleanup.md' \
    'ConditionPathExists=/opt/ficus/bin/nix-store-cleanup.sh' \
    '' \
    '[Service]' \
    'Type=oneshot' \
    'Environment=FICUS_NIX_CLEANUP_SERVICE=1' \
    'EnvironmentFile=-/etc/ficus/nix-store-cleanup.env' \
    'ExecStart=/bin/bash /opt/ficus/bin/nix-store-cleanup.sh' \
    '# Above the limits of the script itself (90 minutes to read, 10 to wait, 20 to delete).' \
    'TimeoutStartSec=150min' \
    'TimeoutStopSec=30s' \
    'Nice=19' \
    'CPUSchedulingPolicy=idle' \
    'CPUWeight=idle' \
    'IOSchedulingClass=idle' \
    'IOWeight=1' \
    'MemoryMax=2G' \
    'MemorySwapMax=0' \
    'OOMScoreAdjust=900'
}

render_nix_cleanup_timer() {
  printf '%s\n' \
    '[Unit]' \
    'Description=Ficus shared Nix store cleanup timer' \
    '' \
    '[Timer]' \
    'OnActiveSec=45min' \
    'OnUnitInactiveSec=6h' \
    'RandomizedDelaySec=15min' \
    '' \
    '[Install]' \
    'WantedBy=timers.target'
}

# Bootstrap installs packages, so nothing may be deleted meanwhile. The timer
# starts again in ensure_nix_store_cleanup; a bootstrap that fails before that
# leaves it stopped until the next one or a reboot.
stop_nix_store_cleanup() {
  [ -e "${NIX_CLEANUP_UNIT}.timer" ] || return 0
  "${SUDO[@]}" timeout --kill-after=5s 60s systemctl stop \
    ficus-nix-store-cleanup.timer ficus-nix-store-cleanup.service >/dev/null 2>&1
}

ensure_nix_store_cleanup() {
  if [ "$(cat "${NIX_CLEANUP_UNIT}.service" 2>/dev/null)" != "$(render_nix_cleanup_service)" ] ||
    [ "$(cat "${NIX_CLEANUP_UNIT}.timer" 2>/dev/null)" != "$(render_nix_cleanup_timer)" ]; then
    render_nix_cleanup_service | "${SUDO[@]}" install -m 0644 /dev/stdin "${NIX_CLEANUP_UNIT}.service" || return 1
    render_nix_cleanup_timer | "${SUDO[@]}" install -m 0644 /dev/stdin "${NIX_CLEANUP_UNIT}.timer" || return 1
    "${SUDO[@]}" timeout --kill-after=5s 60s systemctl daemon-reload || return 1
  fi
  "${SUDO[@]}" timeout --kill-after=5s 60s systemctl enable --now ficus-nix-store-cleanup.timer
}

# Dead per-user managers stay loaded as failed units until reset, and every
# loaded unit slows each daemon-reload (1,107 of them on one host,
# 2026-11-16). box-provision.sh now stops box managers cleanly on removal and
# runs this sweep on every provision; bootstrap clears what older removals left.
reset_failed_user_managers() {
  "${SUDO[@]}" timeout --kill-after=2s 30s systemctl reset-failed 'user@*.service' 'user-runtime-dir@*.service' \
    >/dev/null 2>&1 || true
}

# Older Cores left their bootstrap script, and sometimes a restore archive, at
# these names. Remove whatever is there now. Neither find nor rm follows a link,
# so only the entry itself goes, never what it points to. A recent archive is
# left for a later run: an older Core may still be restoring it.
remove_old_provisioning_files() {
  local tmp="${FICUS_HOST_ROOT}/tmp"
  [ -d "${tmp}" ] || return 0
  "${SUDO[@]}" find "${tmp}" -mindepth 1 -maxdepth 1 \
    \( -name ficus-bootstrap.sh -o -name 'ficus-restore-*.tar.gz' -mmin +60 \) \
    -exec rm -rf --one-file-system -- {} +
}

# C-FIN normal paths refuse old/pending layouts before any host effects.
# Kept byte-identical to Core's privileged automatic-bootstrap preflight.
require_machine_layout_ready() {
  local result line box
  if ! result=$("${SUDO[@]}" bash -s -- "${FICUS_HOST_ROOT}" <<'FICUS_LAYOUT_PREFLIGHT'
set -eu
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
printf '%s\n' 'FICUS_MACHINE_LAYOUT=ready'
FICUS_LAYOUT_PREFLIGHT
  ); then
    echo 'machine layout inventory failed; nothing was changed' >&2
    return 3
  fi
  if [ "${result##*$'\n'}" != FICUS_MACHINE_LAYOUT=ready ]; then
    echo 'this machine or box predates the finalized Ficus layout — upgrade through the ficus-host-layout-bridge Core release first; interrupted journals require its recovery tools' >&2
    return 3
  fi
  # Core logs these lines (see boxSetAsideWarnings in machine-layout-preflight.ts).
  while IFS= read -r line; do
    box="${line#FICUS_MACHINE_BOX_SET_ASIDE=}"
    [ "${box}" != "${line}" ] || continue
    echo "bootstrap.sh: WARNING box ${box} set aside: /home/${box} does not have the expected layout. The machine setup continues and nothing in that home was changed. Check it for a .tau directory with files that are still needed, then provision the box again, which records its layout" >&2
  done <<<"${result}"
}

main() {
  BUN_CONVERGENCE=current
  # Prebaked hosts skip all toolchain installs EXCEPT Bun. Its atomic checked
  # replacement never touches baked nix/devbox. Per-boot work remains common.
  # Refuse old/interrupted machine layouts before changing anything.
  require_machine_layout_ready || return $?
  # Never fails bootstrap: a cleanup that does not stop still sees the package
  # installations itself, and Nix refuses to delete what is in use.
  stop_nix_store_cleanup ||
    echo 'bootstrap.sh: WARNING the Nix store cleanup could not be stopped' >&2
  if [ -f "${PREBAKED_MARKER}" ]; then
    log_prebaked_decision
    make_dirs
    local bun_rc=0
    install_bun || bun_rc=$?
    case "$bun_rc" in
      0) ;;
      10) BUN_CONVERGENCE=deferred
          echo 'bootstrap.sh: WARNING Bun convergence deferred; existing runtime remains usable, adoption will retry after a later bootstrap' >&2 ;;
      *) return "$bun_rc" ;;
    esac
  else
    install_base_packages
    make_dirs
    install_docker_packages
    install_bun
    install_nix
    install_devbox
    # install_browser is fail-open (always returns 0); the `|| true` is
    # defence-in-depth so even an unexpected non-zero can never `set -e`-abort
    # bootstrap. The browser NEVER affects bootstrap's exit code.
    install_browser || true
  fi
  write_manifest
  # Per-boot on both paths (a prebaked image may predate them): swap, oomd and
  # failed-unit hygiene. Never fails bootstrap; see the memory model doc.
  ensure_machine_swap ||
    echo 'bootstrap.sh: WARNING no swap configured on this host; boxes cannot page out cold memory' >&2
  refresh_box_swap_shares ||
    echo 'bootstrap.sh: WARNING could not update the swap share of existing boxes; they converge on their next provision' >&2
  ensure_oomd ||
    echo 'bootstrap.sh: WARNING systemd-oomd is not running; a box thrashing under memory pressure will not be stopped' >&2
  ensure_journal_retention ||
    echo 'bootstrap.sh: WARNING could not apply the journald retention limits; box and system journals may keep only minutes of history' >&2
  ensure_nix_store_cleanup ||
    echo 'bootstrap.sh: WARNING could not start the Nix store cleanup timer; unused packages stay on this host' >&2
  reset_failed_user_managers
  remove_old_provisioning_files ||
    echo 'bootstrap.sh: WARNING could not remove old provisioning files; the next bootstrap tries again' >&2
  # Per-boot too: keep the kernel from auto-assigning Ficus's loopback ports
  # (see ensure_box_port_reservation). Never fails bootstrap. box-provision.sh
  # re-checks it on every provision, and the capabilities report the result.
  ensure_box_port_reservation ||
    echo "bootstrap.sh: WARNING could not reserve the Ficus port range (${FICUS_BOX_RESERVED_PORTS})" >&2
  # Chromium-sandbox check (spec §4.1/§5): loading the AppArmor profile into the
  # running kernel + starting the SYSTEM browser service are per-boot actions, so
  # this runs on BOTH the prebaked (baked layout) and BYO (install_browser) paths.
  # It NEVER fails bootstrap — if the sandbox cannot be enabled it marks browsing
  # unavailable (capabilities.browser + durable marker + ERROR log + stopped unit)
  # and the machine still comes up; it NEVER falls back to --no-sandbox. `|| true`
  # is defence-in-depth on the same invariant (verify_browser already returns 0).
  verify_browser || true
  if [ "${EGRESS_LOCKDOWN}" = true ]; then
    apply_egress_lockdown
  fi
}

# Sourced (bootstrap.test.ts): the functions above are defined; run nothing.
if (return 0 2>/dev/null); then return 0; fi

# Validate the (untrusted) --core-cidr input BEFORE any nft/apt call — see the
# security note on validate_core_cidrs. Runs on every invocation.
validate_core_cidrs

# Dry run: print the rendered egress ruleset and exit without touching the host.
if [ "${PRINT_EGRESS_RULESET}" = true ]; then
  render_egress_ruleset
  exit 0
fi

# Dry run: report the prebaked install decision main() would take (and any drift
# WARNING) without running a single install step. `skip` == marker present (use
# the baked tooling); `install` == no marker (full BYO install path).
if [ "${PRINT_PREBAKED_DECISION}" = true ]; then
  if [ -f "${PREBAKED_MARKER}" ]; then
    log_prebaked_decision
    printf 'skip\n'
  else
    printf 'install\n'
  fi
  exit 0
fi

# Route all incidental stdout from the provisioning steps to stderr so the only
# thing on real stdout is the single capabilities marker line below.
trap remove_scratch_dir EXIT
main 1>&2
print_capabilities
