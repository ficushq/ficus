#!/usr/bin/env bash
# nix-store-cleanup.integration.sh — nix-store-cleanup.sh with real Nix.
# Run: bash scripts/machine/nix-store-cleanup.integration.sh
#
# Starts one disposable Ubuntu container with its OWN /nix/store (the Nix version
# pinned in bootstrap.sh), and removes it. Needs Docker and network access. Never
# run its inner part on a machine: it refuses to without the container's marker.
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)

if [ "${1:-}" != --inside ]; then
  version=$(sed -n 's/^NIX_VERSION="\(.*\)"$/\1/p' "${SCRIPT_DIR}/bootstrap.sh")
  exec docker run --rm --memory 3g -v "${SCRIPT_DIR}:/scripts:ro" -e FICUS_DISPOSABLE_NIX=1 -e "NIX_VERSION=${version}" \
    ubuntu:24.04 bash /scripts/nix-store-cleanup.integration.sh --inside
fi
[ "${FICUS_DISPOSABLE_NIX:-}" = 1 ] && [ -f /.dockerenv ] || { echo 'refusing: not the disposable container' >&2; exit 2; }

PASS=0 FAIL=0
expect() { # DESCRIPTION COMMAND...
  local what=$1
  shift
  if "$@"; then PASS=$((PASS + 1)); echo "PASS ${what}"; else FAIL=$((FAIL + 1)); echo "FAIL ${what}"; fi
}
gone() { [ ! -e "$1" ]; }
result() { grep -q "\"result\":\"$1\"" /var/lib/ficus/nix-store-cleanup/status.json; }

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl xz-utils procps gcc libc6-dev sudo >/dev/null
curl -fsSL "https://releases.nixos.org/nix/nix-${NIX_VERSION}/install" -o /tmp/install-nix
sh /tmp/install-nix --daemon --yes --no-channel-add >/tmp/install.log 2>&1 || { tail -30 /tmp/install.log; exit 1; }
export PATH="/nix/var/nix/profiles/default/bin:${PATH}"
# A container cannot load Nix's build sandbox; only this store is concerned.
printf 'sandbox = false\nfilter-syscalls = false\nexperimental-features = nix-command flakes\n' >>/etc/nix/nix.conf
nix-daemon --daemon >/tmp/daemon.log 2>&1 &
sleep 1

# Real store paths with real references, built by a box user through the daemon.
useradd --create-home box_aaaaaaaaaaaa
useradd --create-home box_bbbbbbbbbbbb
as() { local user=$1; shift; runuser -u "${user}" -- env HOME="/home/${user}" PATH="${PATH}" NIX_REMOTE=daemon "$@"; }
build() { # NAME
  as box_aaaaaaaaaaaa nix-build --no-out-link -E "derivation {
    name = \"$1\"; system = builtins.currentSystem; builder = \"/bin/sh\";
    args = [ \"-c\" \"echo $1 > \$out\" ];
  }" 2>/tmp/build.err
}
add() { # NAME [REFERENCED PATH]: a text path that refers to another one
  as box_aaaaaaaaaaaa nix-instantiate --eval --strict --read-write-mode -E \
    "builtins.toFile \"$1\" \"$1 ${2:+\${builtins.storePath ${2}}}\"" 2>/tmp/eval.err | tr -d '"'
}
lib=$(add lib)
profile=$(add profile "${lib}")
text_lib=$(add text-lib)
text=$(add text-only "${text_lib}")
program=$(add program-only)
archived=$(add archived "${lib}")
unused_lib=$(add unused-lib)
unused=$(add unused "${unused_lib}")
late_lib=$(add late-lib)
late=$(add late "${late_lib}")
running=$(add running)
built=$(build built-output)
for path in "${lib}" "${profile}" "${text}" "${program}" "${archived}" "${unused}" "${late}" "${running}" "${built}"; do
  [ -e "${path}" ] || { echo "fixture path missing: '${path}'"; cat /tmp/eval.err; exit 1; }
done
nix-store -q --references "${unused}" | grep -q "${unused_lib}"

box=/home/box_aaaaaaaaaaaa
as box_aaaaaaaaaaaa mkdir -p "${box}/.ficus/devbox/.devbox" "${box}/bin"
as box_aaaaaaaaaaaa nix-store --realise "${profile}" --add-root "${box}/.ficus/devbox/.devbox/profile" >/dev/null
as box_aaaaaaaaaaaa sh -c "echo '{\"CC\":\"${text}/bin/cc\"}' >${box}/.ficus/devbox/.devbox/.nix-print-dev-env-cache"
printf 'int main(void){return 0;}' >/tmp/main.c
gcc -o "${box}/bin/tool" /tmp/main.c -Wl,-rpath,"${program}/lib"
ln -s "${archived}" /home/box_bbbbbbbbbbbb/default-1-link
mkdir -p /opt/ficus/archive
tar czf /opt/ficus/archive/box_bbbbbbbbbbbb-1000.tar.gz -C /home box_bbbbbbbbbbbb
userdel -r box_bbbbbbbbbbbb 2>/dev/null
sleep 3600 3<"${running}" &

printf '#!/bin/sh\nprintf "F 1024-blocks Used Available Capacity M\\n/dev/x 100 9 1 91%%%% /\\n"\n' >/usr/local/bin/df
chmod +x /usr/local/bin/df
export FICUS_NIX_CLEANUP_SERVICE=1 FICUS_NIX_CLEANUP_MODE=auto FICUS_NIX_CLEANUP_MIN_MB=0 FICUS_NIX_CLEANUP_LOCK_WAIT_SECONDS=5 PATH="/usr/local/bin:${PATH}"
state=/var/lib/ficus/nix-store-cleanup
later() {
  awk '{ print $1, $2 - 345600 }' "${state}/unused" >/tmp/unused && cp /tmp/unused "${state}/unused"
  rm -f "${state}/last-check"
}
cleanup() { bash /scripts/nix-store-cleanup.sh 2>&1 | sed 's/^/    /'; }

echo '--- what plain Nix would do'
expect 'plain Nix calls the text-only package unused' sh -c "nix-store --gc --print-dead 2>/dev/null | grep -q '${text}'"
expect 'plain Nix calls the archived package unused' sh -c "nix-store --gc --print-dead 2>/dev/null | grep -q '${archived}'"

echo '--- first run'
cleanup
expect 'the first run is a dry run' result dry-run
expect 'and deletes nothing' test -e "${unused}"
expect 'Nix names the box as what keeps the package' sh -c "nix-store -q --roots '${text}' | grep -q 'gcroots/ficus/box/box_aaaaaaaaaaaa'"

echo '--- an installation is running'
later
as box_aaaaaaaaaaaa nix-build --no-out-link -E 'derivation { name = "slow"; system = builtins.currentSystem; builder = "/bin/sh"; args = [ "-c" "/bin/sleep 25; echo > $out" ]; }' >/dev/null 2>&1 &
slow=$!
for _ in $(seq 1 100); do pgrep -f 'sleep 25' >/dev/null && break; sleep 0.1; done
cleanup
expect 'nothing is deleted meanwhile' test -e "${unused}"
expect 'the run is busy' result busy
wait "${slow}" || true

echo '--- the first deletion; one package came into use since the dry run'
later
as box_aaaaaaaaaaaa nix-store --realise "${late}" --add-root "${box}/late" >/dev/null
cleanup
expect 'the run deleted the unused packages' gone "${unused}"
expect 'with what only they needed' gone "${unused_lib}"
expect 'and a built package nothing needs' gone "${built}"
expect 'a package with a Nix root stays' test -e "${late}"
expect 'with what it needs' test -e "${late_lib}"
expect 'the profile stays' test -e "${profile}"
expect 'a shared library stays' test -e "${lib}"
expect 'a package named only in the saved environment stays' test -e "${text}"
expect 'with what it needs' test -e "${text_lib}"
expect 'a package named only in a program stays' test -e "${program}"
expect 'a package of an archived box stays' test -e "${archived}"
expect 'a package a process has open stays' test -e "${running}"
expect 'Nix itself still works' nix-store --version
expect 'the store is consistent' nix-store --verify --check-contents

echo '--- Nix refuses a package that is in use'
(
  export FICUS_HOST_ROOT=''
  # shellcheck source=nix-store-cleanup.sh
  . /scripts/nix-store-cleanup.sh
  WORK=$(mktemp -d)
  : >"${WORK}/deleted"
  extra=$(add extra)
  printf '%s\n' "${late#/nix/store/}" "${extra#/nix/store/}" >"${WORK}/batch"
  delete_batch "${WORK}/batch"
  [ -e "${late}" ] && [ ! -e "${extra}" ]
) && refused=true || refused=false
expect 'the refused package stays and the rest of its group goes' "${refused}"

echo '--- the archive goes'
touch -d '20 days ago' /opt/ficus/archive/box_*.tar.gz
rm -f "${state}/last-check"
cleanup
expect 'the archive is deleted' gone /opt/ficus/archive/box_bbbbbbbbbbbb-1000.tar.gz
expect 'its package waits' test -e "${archived}"
later
cleanup
expect 'and is deleted later' gone "${archived}"
expect 'what others share stays' test -e "${lib}"

echo '--- an interrupted deletion'
mkdir /tmp/big
for i in $(seq 1 30000); do echo "$i" >"/tmp/big/$i"; done
chmod -R a+rX /tmp/big
big=$(as box_aaaaaaaaaaaa nix-store --add /tmp/big)
rm -f "${state}/last-check"
cleanup >/dev/null
later
bash /scripts/nix-store-cleanup.sh >/tmp/interrupted.log 2>&1 &
runner=$!
for _ in $(seq 1 3000); do pgrep -f 'nix-store --delete' >/dev/null && break; sleep 0.01; done
kill -TERM "${runner}"
wait "${runner}" || true
expect 'Nix does not go on deleting after the run' sh -c '! pgrep -x nix-store >/dev/null'
expect 'the run ends as interrupted or had just finished' sh -c "grep -qE '\"result\":\"(interrupted|cleaned)\"' ${state}/status.json"
sed 's/^/    /' /tmp/interrupted.log | tail -4
expect 'the store is consistent' nix-store --verify --check-contents
rm -f "${state}/last-check"
later
cleanup | tail -2
expect 'the next run finishes it' gone "${big}"

printf '%s passed, %s failed\n' "${PASS}" "${FAIL}"
[ "${FAIL}" -eq 0 ]
