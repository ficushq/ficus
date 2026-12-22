#!/usr/bin/env bash
# Proves Core's post-quantum hybrid SSH key support (ssh-mldsa44-ed25519)
# against a real OpenSSH 10.6 sshd and client, which no CI runner or developer
# Mac ships. Runs apps/core/src/services/machines/hybrid-ssh.integration.test.ts
# inside debian:trixie with openssh-server/-client from trixie-backports.
#
# Needs Docker. BUN_BIN is a LINUX bun binary to mount into the container; it
# defaults to the `bun` on PATH, which is right on a Linux CI runner and wrong
# on macOS (set BUN_BIN there).
#
# The repo is mounted read-only, the container is --rm and publishes no ports.
# Fails if the test was skipped, no test ran, OpenSSH lacks the type, or
# apt/docker fail. No key material is printed: the test never logs a key.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Relative to apps/core, where the container runs it (its bunfig preload applies).
test_file=src/services/machines/hybrid-ssh.integration.test.ts
image=debian:trixie

command -v docker >/dev/null || { echo '::error::docker is required' >&2; exit 1; }

bun_bin="${BUN_BIN:-$(command -v bun || true)}"
[[ -n "${bun_bin}" && -f "${bun_bin}" ]] || { echo "::error::no bun binary to mount (set BUN_BIN to a Linux bun)" >&2; exit 1; }
bun_bin="$(cd "$(dirname "${bun_bin}")" && pwd)/$(basename "${bun_bin}")" # docker -v reads a relative path as a volume name
# ELF magic: a macOS (Mach-O) bun cannot run in the Linux container.
[[ "$(head -c 4 "${bun_bin}" | od -An -c | tr -d ' ')" == '177ELF' ]] || {
  echo "::error::${bun_bin} is not a Linux binary; set BUN_BIN to a Linux bun" >&2
  exit 1
}

# Runs inside the container. Single-quoted on purpose: it expands there.
# shellcheck disable=SC2016
inner='
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
echo "deb http://deb.debian.org/debian trixie-backports main" > /etc/apt/sources.list.d/backports.list
install_ok=0
for attempt in 1 2 3; do
  if timeout --kill-after=5s 120s apt-get update -qq && timeout --kill-after=5s 240s apt-get install -y -qq -t trixie-backports openssh-server openssh-client >/dev/null; then
    install_ok=1
    break
  fi
  echo "apt attempt ${attempt} failed" >&2
  # A killed install can leave dpkg interrupted, which would fail every later attempt.
  dpkg --configure -a >&2 || true
  sleep $((attempt * 5))
done
[ "${install_ok}" = 1 ] || { echo "::error::could not install OpenSSH from trixie-backports" >&2; exit 1; }
ssh -V
key_types=$(ssh -Q key)
grep -qx ssh-mldsa44-ed25519 <<<"${key_types}" || { echo "::error::installed OpenSSH lacks ssh-mldsa44-ed25519" >&2; exit 1; }
mkdir -p /run/sshd
cd /repo/apps/core
out=$(mktemp)
status=0
FICUS_TEST_HYBRID_SSH=1 DATABASE_URL=postgres://unused:unused@127.0.0.1:1/unused HOME_DIR=/tmp/ficus-home \
  bun test "${TEST_FILE}" 2>&1 | tee "${out}" || status=$?
[ "${status}" = 0 ] || exit "${status}"
# Bun exits 0 when everything is skipped or nothing matched: require a real pass.
grep -Eq "^ *1 pass$" "${out}" || { echo "::error::the hybrid test did not run and pass" >&2; exit 1; }
grep -Eq "^ *0 fail$" "${out}" || { echo "::error::the hybrid test reported failures" >&2; exit 1; }
if grep -Eq "^ *[1-9][0-9]* skip$" "${out}"; then echo "::error::the hybrid test was skipped" >&2; exit 1; fi
'

# A stalled pull must reach the retry. macOS has no `timeout`: use coreutils'
# `gtimeout` if installed, else run unbounded (the CI step has its own limit).
if command -v timeout >/dev/null; then
  with_timeout=(timeout --kill-after=5s 120s)
elif command -v gtimeout >/dev/null; then
  with_timeout=(gtimeout --kill-after=5s 120s)
else
  with_timeout=()
fi

pulled=0
for attempt in 1 2 3; do
  if ${with_timeout[@]+"${with_timeout[@]}"} docker pull -q "${image}" >/dev/null; then
    pulled=1
    break
  fi
  echo "docker pull attempt ${attempt} failed" >&2
  sleep $((attempt * 5))
done
[[ "${pulled}" == 1 ]] || { echo "::error::could not pull ${image}" >&2; exit 1; }

docker run --rm \
  -e "TEST_FILE=${test_file}" \
  -v "${repo_root}:/repo:ro" \
  -v "${bun_bin}:/usr/local/bin/bun:ro" \
  "${image}" bash -c "${inner}"
