#!/usr/bin/env bash
# lib.test.sh — unit tests for the pure helpers in lib.sh.
# Run: bash scripts/setup/lib.test.sh   (needs mikefarah yq v4 on PATH for the
# config-parsing cases; those are skipped with a warning if yq is missing).
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)
# shellcheck source=lib.sh
source "${SCRIPT_DIR}/lib.sh"
# The pre-Ficus encryption key the naming guards look for (from lib.sh).
PFK="${PRE_FICUS_ENV_PREFIX}_ENCRYPTION_KEY"
# Historical names used only to prove retired release artifacts are rejected.
RETIRED_RELEASE_MARKER=.tau-release-complete
RETIRED_BUILD_STAMP=.tau-build-stamp
RETIRED_ARTIFACT_ROOT_PREFIX=tau-core-

PASS=0 FAIL=0

expect_eq() { # DESCRIPTION ACTUAL EXPECTED
  if [[ $2 == "$3" ]]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    log_error "FAIL: $1 — expected '$3', got '$2'"
  fi
}

expect_not_match() { # DESCRIPTION ACTUAL REGEX
  if [[ $2 =~ $3 ]]; then
    FAIL=$((FAIL + 1))
    log_error "FAIL: $1 — '$2' unexpectedly matches /$3/"
  else
    PASS=$((PASS + 1))
  fi
}

expect_match() { # DESCRIPTION ACTUAL REGEX
  if [[ $2 =~ $3 ]]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    log_error "FAIL: $1 — '$2' does not match /$3/"
  fi
}

# Some sections below RUN helpers that install ROOT-OWNED files (`install -o
# root -g root`, chown root:root). macOS has no `root` GROUP at all — it is
# `wheel` — and an unprivileged user cannot chown to root on any platform, so
# there those helpers cannot execute at all.
#
# That mattered far more than it looks: `x=$( ... )` takes the status of its
# command substitution, so one failing section ended the ENTIRE runner through
# `set -e` — no summary line, and every assertion after it silently unreached
# (which is how two whole sections sat dead here). Probe the capability ONCE
# and let the affected sections skip loudly instead.
ROOT_INSTALL_PROBE_DIR=$(mktemp -d)
if install -o root -g root -m 644 /dev/null "${ROOT_INSTALL_PROBE_DIR}/probe" 2>/dev/null; then
  FICUS_TEST_ROOT_INSTALL=1
  # Machine-readable positive marker, emitted ONLY when the root-install
  # sections will actually execute. CI's root step greps the full output for
  # exactly this line, so a run where they self-skipped again (any skip
  # cause, present or future) can never look green — the summary line alone
  # cannot tell those apart. Deliberately printed BEFORE the summary so the
  # tail -n 1 summary gates are unaffected, and as a bare echo (no timestamp
  # or level prefix) so the token stays stable.
  echo 'FICUS root-install sections: ENABLED'
else
  FICUS_TEST_ROOT_INSTALL=0
  log_warn 'this host cannot install root:root files — the sections that RUN those helpers (ensure_system_bun_node, ensure_swapfile) will be skipped; they run on Linux CI'
fi
rm -rf "${ROOT_INSTALL_PROBE_DIR}"

# --- toolkit temp files ------------------------------------------------------
# A privileged run's files stay out of the world-writable temp directory; an
# unprivileged one (provision.sh on a workstation) keeps its platform default.
TS_T=$(mktemp -d)
expect_eq 'toolkit_mktemp: an initialized run gets a file in its own directory' \
  "$(TOOLKIT_SCRATCH=${TS_T}; f=$(toolkit_mktemp); [[ -f ${f} ]] && dirname "${f}")" "${TS_T}"
expect_eq 'toolkit_mktemp -d: ...and a directory' \
  "$(TOOLKIT_SCRATCH=${TS_T}; d=$(toolkit_mktemp -d); [[ -d ${d} ]] && dirname "${d}")" "${TS_T}"
if [[ ${EUID} -ne 0 ]]; then
  expect_eq 'toolkit_mktemp: an unprivileged run keeps the platform default' \
    "$(export TMPDIR=${TS_T}; f=$(toolkit_mktemp); dirname "${f}")" "${TS_T}"
fi
expect_eq 'toolkit_scratch_init: a run gets a directory, removed on exit after a failure' \
  "$( (
    as_root() { if [[ $1 == sh ]]; then mkdir "${TS_T}/run" && printf '%s\n' "${TS_T}/run"; else "$@"; fi; }
    cleanup_git_askpass() { :; }
    host_migrate_on_exit() { [[ -d ${TS_T}/run ]] && printf 'present until settled '; }
    trap 'toolkit_exit_trap $?' EXIT
    toolkit_scratch_init
    f=$(toolkit_mktemp)
    printf '%s ' "$(dirname "${f}")"
    exit 9
  ) || true; [[ -e ${TS_T}/run ]] && printf 'left behind' || printf 'removed')" "${TS_T}/run present until settled removed"
expect_match 'toolkit_scratch_init: fails closed, never back to the shared directory' \
  "$( (as_root() { return 1; }; toolkit_scratch_init; echo continued) 2>&1 || true)" '^[^\n]*could not create a private directory under /var/lib/ficus/provision$'
if [[ ${FICUS_TEST_ROOT_INSTALL} -eq 1 && ${EUID} -eq 0 ]]; then
  ts_out=$(PROVISION_SCRATCH_ROOT=${TS_T}/ficus/provision; f=$(toolkit_mktemp); d=$(toolkit_mktemp -d)
    stat -c '%U %a' "${PROVISION_SCRATCH_ROOT%/*}" "${PROVISION_SCRATCH_ROOT}" "${f}" "${d}" | paste -sd, -)
  expect_eq 'toolkit_mktemp: root gets private files in a closed root-owned directory' "${ts_out}" 'root 755,root 710,root 600,root 700'
  mkdir "${TS_T}/elsewhere" "${TS_T}/linked"
  ln -s "${TS_T}/elsewhere" "${TS_T}/linked/provision"
  expect_match 'toolkit_mktemp: root refuses a linked directory' \
    "$( (PROVISION_SCRATCH_ROOT=${TS_T}/linked/provision; toolkit_mktemp) 2>&1 || true)" '^refusing linked provisioning directory'
  expect_eq 'toolkit_mktemp: ...and writes nothing through it' "$(ls -A "${TS_T}/elsewhere")" ''

  # Real users (ids without accounts): root and two admin users whose runs
  # overlap, and a box user. /var/lib/ficus exists with a strict mode.
  TS_P=${TS_T}/strict/provision
  ts_as() { local id=$1; shift; setpriv --reuid="${id}" --regid="${id}" --clear-groups -- "$@"; }
  ts_run() { sh -c "${PROVISION_SCRATCH_PROGRAM}" sh "${TS_P}" "$1" "$1"; }
  ts_try() { "$@" >/dev/null 2>&1 && printf 'yes' || printf 'no'; }
  chmod 711 "${TS_T}"
  install -d -m 0700 "${TS_P%/*}"
  mkdir -m 0755 "${TS_P%/*}/open-dir"
  echo private >"${TS_P%/*}/open-file"
  echo private >"${TS_P%/*}/open-dir/file"
  chmod 644 "${TS_P%/*}/open-file" "${TS_P%/*}/open-dir/file"
  ts_root=$(ts_run 0)
  expect_eq 'provision directory: a run as root leaves a strict parent as it is' "$(stat -c %a "${TS_P%/*}")" '700'
  ts_a=$(ts_run 64001)
  ts_b=$(ts_run 64002)
  ts_root2=$(ts_run 0)
  expect_eq 'provision directory: overlapping runs of different users all keep their access' \
    "$(ts_try touch "${ts_root}/f") $(ts_try ts_as 64001 touch "${ts_a}/f") $(ts_try ts_as 64002 touch "${ts_b}/f") $(ts_try touch "${ts_root2}/f")" \
    'yes yes yes yes'
  expect_eq 'provision directory: each is root-owned, closed, and has the group of its callers' \
    "$(stat -c '%u:%g %a' "${TS_P}" "${TS_P}.64001" "${TS_P}.64002" | paste -sd, -)" '0:0 710,0:64001 710,0:64002 710'
  expect_eq 'provision directory: a box user can enter none of them' \
    "$(for d in "${TS_P}" "${TS_P}.64001" "${TS_P}.64002"; do ts_try ts_as 64003 test -e "${d}/."; done)" 'nonono'
  expect_eq 'provision directory: one admin user cannot enter the directory of another' \
    "$(ts_try ts_as 64001 test -e "${TS_P}.64002/.")" 'no'
  expect_eq 'strict parent: other users may pass it, but not list it' \
    "$(stat -c %a "${TS_P%/*}") $(ts_try ts_as 64003 ls "${TS_P%/*}")" '711 no'
  expect_eq 'strict parent: what was in it stays unreadable' \
    "$(ts_try ts_as 64003 cat "${TS_P%/*}/open-file") $(ts_try ts_as 64003 cat "${TS_P%/*}/open-dir/file")" 'no no'
  mkdir -m 0755 "${TS_T}/usual"
  echo public >"${TS_T}/usual/file"
  chmod 644 "${TS_T}/usual/file"
  (TS_P=${TS_T}/usual/provision; ts_run 64001 >/dev/null)
  expect_eq 'usual parent: it and what is in it keep their modes' \
    "$(stat -c %a "${TS_T}/usual" "${TS_T}/usual/file" | paste -sd' ' -)" '755 644'
fi
rm -rf "${TS_T}"

# --- gen_hex_secret ---------------------------------------------------------
expect_match 'gen_hex_secret default is 64 hex chars' "$(gen_hex_secret)" '^[0-9a-f]{64}$'
expect_match 'gen_hex_secret 16 is 32 hex chars' "$(gen_hex_secret 16)" '^[0-9a-f]{32}$'
expect_eq 'gen_hex_secret is random' "$([[ $(gen_hex_secret) == $(gen_hex_secret) ]] && echo same || echo differs)" 'differs'

# --- redact_secret ----------------------------------------------------------
expect_eq 'redact_secret empty' "$(redact_secret '')" '<empty>'
out=$(redact_secret 'sk-supersecretvalue')
expect_match 'redact_secret shows only prefix' "${out}" '^sk-s… \(19 chars, redacted\)$'
expect_eq 'redact_secret hides the value' "$([[ ${out} == *supersecret* ]] && echo leaked || echo hidden)" 'hidden'

# --- expand_tilde -----------------------------------------------------------
expect_eq 'expand_tilde bare ~' "$(expand_tilde '~')" "${HOME}"
# shellcheck disable=SC2088 # passing a literal tilde is the point of the test
expect_eq 'expand_tilde ~/x' "$(expand_tilde '~/x/y')" "${HOME}/x/y"
expect_eq 'expand_tilde absolute untouched' "$(expand_tilde '/a/b')" '/a/b'
expect_eq 'expand_tilde empty' "$(expand_tilde '')" ''

# --- cfg_env_pairs / entrypoint tilde expansion ------------------------------
# NOTE (fixed): the require_env_file_sandbox_runtime section below once invoked
# a helper that can die() — which is `exit 1` — OUTSIDE a subshell, so `|| true`
# could not catch it and the runner exited silently at that line, leaving every
# assertion after it unreachable (including this cfg_env_pairs block). The rule
# that came out of it: anything here that can die() is invoked only inside
# `( ... )` or `$( ... )`, or the suite stops without printing its summary.
if yq_is_mikefarah; then
  tilde_cfg=$(mktemp)
  cat >"${tilde_cfg}" <<'EOF'
core:
  env:
    HOME_DIR: ~/.tau-x
    FICUS_LOG_FILE_API: /var/log/tau/api.log
    FICUS_MAX_MACHINES: '10'
    FICUS_OTHER_HOME: ~someoneelse/.tau
EOF
  cfg_load "${tilde_cfg}"
  # A .env is not a shell: nothing downstream expands `~`, so a config value
  # written `~/.tau-x` reached the core verbatim and it created a directory
  # literally named `~`. Absolute values, non-path-shaped values and `~user`
  # (which expand_tilde deliberately does not resolve) are untouched.
  expect_eq 'cfg_env_pairs expands a leading ~ in a core.env value' \
    "$(cfg_env_pairs '.core.env')" \
    "HOME_DIR=${HOME}/.tau-x
FICUS_LOG_FILE_API=/var/log/tau/api.log
FICUS_MAX_MACHINES=10
FICUS_OTHER_HOME=~someoneelse/.tau"
  rm -f "${tilde_cfg}"

  tilde_cfg=$(mktemp)
  cat >"${tilde_cfg}" <<'EOF'
platform:
  env:
    PLATFORM_DO_SSH_KEY_PATH: ~/keys/do-deploy
EOF
  cfg_load "${tilde_cfg}"
  expect_eq 'cfg_env_pairs expands a leading ~ in a platform.env value too' \
    "$(cfg_env_pairs '.platform.env')" \
    "PLATFORM_DO_SSH_KEY_PATH=${HOME}/keys/do-deploy"
  rm -f "${tilde_cfg}"

  # A *_ENV value is an env var NAME resolving to a SECRET, never a path. The
  # whole point of the indirection is that secret values never live in the
  # yaml, so a secret that happens to start with `~` must not be rewritten.
  tilde_cfg=$(mktemp)
  cat >"${tilde_cfg}" <<'EOF'
core:
  env:
    FICUS_TOKEN_ENV: FICUS_TILDE_TEST_SECRET
EOF
  cfg_load "${tilde_cfg}"
  FICUS_TILDE_TEST_SECRET='~/not-a-path-just-a-secret'
  expect_eq 'cfg_env_pairs never rewrites a *_ENV-resolved secret' \
    "$(cfg_env_pairs '.core.env')" \
    'FICUS_TOKEN=~/not-a-path-just-a-secret'
  unset FICUS_TILDE_TEST_SECRET
  rm -f "${tilde_cfg}"
fi

# source.dest and platform.cli_dir are directories the toolkit creates and
# clones into, so `~` there has to be expanded before first use, not after.
# Every entrypoint reads source.dest through cfg_source_dest (which expands it,
# and defaults it to the host layout's install root) — never raw.
for tilde_script in setup-host.sh upgrade-host.sh seed.sh apply-artifacts.sh retarget-origin.sh; do
  expect_eq "${tilde_script} reads source.dest only through cfg_source_dest (which expands ~)" \
    "$(grep -c "cfg_source_dest" "${SCRIPT_DIR}/${tilde_script}" | awk '{ print ($1 > 0) }'):$(grep -c "cfg_get '.source.dest'" "${SCRIPT_DIR}/${tilde_script}" || true)" '1:0'
done
if yq_is_mikefarah; then
  tilde_cfg=$(mktemp)
  printf 'source:\n  dest: ~/core-dest\n' >"${tilde_cfg}"
  expect_eq 'cfg_source_dest expands a leading ~' "$(cfg_load "${tilde_cfg}" && cfg_source_dest)" "${HOME}/core-dest"
  printf 'source:\n  mode: artifact\n' >"${tilde_cfg}"
  expect_eq "cfg_source_dest defaults to the layout's install root (without the test host root)" \
    "$(cfg_load "${tilde_cfg}" && cfg_source_dest)" "${HL_DEST#"${FICUS_HOST_ROOT:-}"}"
  rm -f "${tilde_cfg}"
fi

# --- trim_ws ----------------------------------------------------------------
expect_eq 'trim_ws strips both ends' "$(trim_ws '  vm  ')" 'vm'
expect_eq 'trim_ws strips tabs and newlines' "$(trim_ws "$(printf '\t vm \n')")" 'vm'
expect_eq 'trim_ws leaves inner spaces alone' "$(trim_ws '  a b  ')" 'a b'
expect_eq 'trim_ws on whitespace-only is empty' "$(trim_ws '   ')" ''
expect_eq 'trim_ws on empty is empty' "$(trim_ws '')" ''

# --- require_sandbox_runtime -------------------------------------------------
# ONE definition of the five supported runtimes, shared by every entrypoint
# that reads runtime.sandbox. There is no default and no auto-detection: the
# core itself refuses to start without FICUS_SANDBOX_RUNTIME, so a config that
# never chose one — or that still names a retired spelling — must die here.
for valid_runtime in docker-sysbox docker-socket k8s vm host; do
  expect_eq "require_sandbox_runtime accepts ${valid_runtime}" \
    "$( (require_sandbox_runtime "${valid_runtime}" && echo ok) 2>&1)" 'ok'
done
rsr_empty=$( (require_sandbox_runtime '') 2>&1 || true)
expect_match 'require_sandbox_runtime: empty says it is required' "${rsr_empty}" 'runtime.sandbox is required'
expect_match 'require_sandbox_runtime: empty names all five values' \
  "${rsr_empty}" 'docker-sysbox, docker-socket, k8s, vm, host'
rsr_none=$( (require_sandbox_runtime none) 2>&1 || true)
expect_match 'require_sandbox_runtime: an unknown value names all five and quotes what it got' \
  "${rsr_none}" "runtime.sandbox must be one of docker-sysbox, docker-socket, k8s, vm, host \(got 'none'\)"
rsr_sysbox=$( (require_sandbox_runtime sysbox) 2>&1 || true)
expect_match 'require_sandbox_runtime: legacy sysbox gets its rename hint' "${rsr_sysbox}" 'use docker-sysbox'
rsr_socket=$( (require_sandbox_runtime socket) 2>&1 || true)
expect_match 'require_sandbox_runtime: legacy socket gets its rename hint' "${rsr_socket}" 'use docker-socket'
for legacy_auto in auto docker; do
  rsr_auto=$( (require_sandbox_runtime "${legacy_auto}") 2>&1 || true)
  expect_match "require_sandbox_runtime: ${legacy_auto} says auto-detection was removed" \
    "${rsr_auto}" 'auto-detection was removed'
done
# Parity with the core's requireSandboxRuntime, which trims before matching: a
# yaml value that picked up stray whitespace is a typo, not a sixth runtime.
# Case is NOT normalized on either side — the five values are exact.
expect_eq 'require_sandbox_runtime accepts a whitespace-padded value' \
  "$( (require_sandbox_runtime '  vm  ' && echo ok) 2>&1)" 'ok'
expect_eq 'require_sandbox_runtime accepts a tab/newline-padded value' \
  "$( (require_sandbox_runtime "$(printf '\tdocker-socket\n')" && echo ok) 2>&1)" 'ok'
expect_match 'require_sandbox_runtime: whitespace-only is "required", not an unknown value' \
  "$( (require_sandbox_runtime '   ') 2>&1 || true)" 'runtime.sandbox is required'
expect_match 'require_sandbox_runtime: a padded legacy spelling still gets its rename hint' \
  "$( (require_sandbox_runtime ' sysbox ') 2>&1 || true)" "got 'sysbox'.* use docker-sysbox"
expect_match 'require_sandbox_runtime does NOT lowercase' \
  "$( (require_sandbox_runtime 'Host') 2>&1 || true)" "got 'Host'"
expect_eq 'require_sandbox_runtime: a rejected value exits non-zero' \
  "$( (require_sandbox_runtime none) >/dev/null 2>&1 && echo zero || echo nonzero)" 'nonzero'

# --- require_env_file_sandbox_runtime ----------------------------------------
# An upgrade rewrites no .env, so a host whose .env predates the mandatory
# FICUS_SANDBOX_RUNTIME (or still names a retired spelling) would be restarted
# into two units that immediately die. The upgrade must refuse BEFORE it
# restarts anything — and must never pick a runtime on the operator's behalf.
RSR_ENV_TMP=$(mktemp -d)
printf 'DATABASE_URL=postgres://x\nFICUS_SANDBOX_RUNTIME=vm\n' >"${RSR_ENV_TMP}/ok.env"
expect_eq 'require_env_file_sandbox_runtime accepts a valid value' \
  "$( (require_env_file_sandbox_runtime "${RSR_ENV_TMP}/ok.env" && echo ok) 2>&1)" 'ok'
printf 'FICUS_SANDBOX_RUNTIME="docker-socket"\n' >"${RSR_ENV_TMP}/quoted.env"
expect_eq 'require_env_file_sandbox_runtime tolerates a quoted value' \
  "$( (require_env_file_sandbox_runtime "${RSR_ENV_TMP}/quoted.env" && echo ok) 2>&1)" 'ok'
printf 'DATABASE_URL=postgres://x\n' >"${RSR_ENV_TMP}/missing.env"
rsr_env_missing=$( (require_env_file_sandbox_runtime "${RSR_ENV_TMP}/missing.env") 2>&1 || true)
expect_match 'require_env_file_sandbox_runtime: an .env with no runtime dies naming the file' \
  "${rsr_env_missing}" "${RSR_ENV_TMP}/missing.env"
expect_match 'require_env_file_sandbox_runtime: the missing-value error names all five' \
  "${rsr_env_missing}" 'docker-sysbox, docker-socket, k8s, vm, host'
expect_eq 'require_env_file_sandbox_runtime: a missing value exits non-zero' \
  "$( (require_env_file_sandbox_runtime "${RSR_ENV_TMP}/missing.env") >/dev/null 2>&1 && echo zero || echo nonzero)" \
  'nonzero'
for retired in auto docker sysbox socket; do
  printf 'FICUS_SANDBOX_RUNTIME=%s\n' "${retired}" >"${RSR_ENV_TMP}/${retired}.env"
  rsr_env_legacy=$( (require_env_file_sandbox_runtime "${RSR_ENV_TMP}/${retired}.env") 2>&1 || true)
  expect_match "require_env_file_sandbox_runtime: the retired '${retired}' spelling dies" \
    "${rsr_env_legacy}" "got '${retired}'"
done
expect_match 'require_env_file_sandbox_runtime: sysbox gets its rename hint' \
  "$( (require_env_file_sandbox_runtime "${RSR_ENV_TMP}/sysbox.env") 2>&1 || true)" 'docker-sysbox'
expect_match 'require_env_file_sandbox_runtime: an absent env file is fatal, not skipped' \
  "$( (require_env_file_sandbox_runtime "${RSR_ENV_TMP}/nope.env") 2>&1 || true)" \
  "env file '${RSR_ENV_TMP}/nope.env' not found"
# It must NOT repair the file: choosing between docker-sysbox and docker-socket
# is a security decision, and a silent rewrite would make it for the operator.
# Subshell, like every other call in this section: die() is `exit 1`, so an
# unwrapped call ends the whole runner right here — silently, before the summary.
( require_env_file_sandbox_runtime "${RSR_ENV_TMP}/auto.env" ) >/dev/null 2>&1 || true
expect_eq 'require_env_file_sandbox_runtime never rewrites the env file' \
  "$(cat "${RSR_ENV_TMP}/auto.env")" 'FICUS_SANDBOX_RUNTIME=auto'
# Ruling 31: an .env this (non-root) run cannot read is refused by name —
# re-run as root — never read, and never mistaken for "no runtime set".
if [[ ${EUID} -ne 0 ]]; then
  printf 'FICUS_SANDBOX_RUNTIME=vm\nSECRET=rsr-sekrit\n' >"${RSR_ENV_TMP}/locked.env"
  chmod 0000 "${RSR_ENV_TMP}/locked.env"
  rsr_locked=$( (require_env_file_sandbox_runtime "${RSR_ENV_TMP}/locked.env") 2>&1; echo "rc=$?")
  expect_match 'require_env_file_sandbox_runtime: an unreadable .env names the file, re-run as root' \
    "${rsr_locked}" "cannot read ${RSR_ENV_TMP}/locked\.env as .*re-run this as root.*rc=1"
  expect_eq 'require_env_file_sandbox_runtime: an unreadable .env leaks none of its contents' \
    "$(printf '%s' "${rsr_locked}" | grep -c 'rsr-sekrit' || true)" '0'
  chmod 0600 "${RSR_ENV_TMP}/locked.env"
else
  printf 'SKIP: require_env_file_sandbox_runtime unreadable-.env refusal (root ignores mode 000; covered by the unprivileged run)\n' >&2
fi
rm -rf "${RSR_ENV_TMP}"

# The upgrade primitive has to actually CALL it — a check nothing runs is not a
# check, and the failure it prevents (both units dead after the tree moved) is
# only visible on a real box.
expect_eq 'upgrade-host.sh preflights the target env file' \
  "$(grep -c 'require_env_file_sandbox_runtime' "${SCRIPT_DIR}/upgrade-host.sh" || true)" '2'

# --- resolve_exe_key_path ----------------------------------------------------
# Non-interactive (no TTY): an empty ssh_key_path must be TOLERATED — resolve
# to empty with a warning, not die/hang. This is the headless-provisioning
# path the platform control plane's job executor relies on for the BYO tier
# (it runs setup-host.sh/seed.sh over `ssh -o BatchMode=yes`, no pty).
is_tty() { return 1; }
expect_eq 'resolve_exe_key_path: vm + empty + no TTY -> empty (no prompt, no die)' \
  "$(resolve_exe_key_path vm '' 'test prompt' 2>/dev/null)" ''
expect_eq 'resolve_exe_key_path: vm + already-set path is returned untouched' \
  "$(resolve_exe_key_path vm '/some/key' 'test prompt' 2>/dev/null)" '/some/key'
expect_eq 'resolve_exe_key_path: non-vm sandbox is untouched even if empty' \
  "$(resolve_exe_key_path docker '' 'test prompt' 2>/dev/null)" ''
warn_out=$(resolve_exe_key_path vm '' 'test prompt' 2>&1 >/dev/null)
expect_match 'resolve_exe_key_path: no-TTY skip logs a warning' "${warn_out}" 'skipping'
source "${SCRIPT_DIR}/lib.sh"

# Interactive (TTY): empty ssh_key_path is still prompted for, same as before.
is_tty() { return 0; }
prompt_value() { printf -v "$2" '%s' '/prompted/key'; }
expect_eq 'resolve_exe_key_path: vm + empty + TTY -> prompts' \
  "$(resolve_exe_key_path vm '' 'test prompt')" '/prompted/key'
source "${SCRIPT_DIR}/lib.sh"

# --- render_bootstrap_token_block --------------------------------------------
# Non-TTY stdout: a freshly-generated token must be WITHHELD (only the
# .env-file pointer is printed) — piping setup-host.sh's output to a log
# must never leak the plaintext bootstrap credential.
is_stdout_tty() { return 1; }
out=$(render_bootstrap_token_block 1 'sekrit-value' 'generated (openssl rand -hex 32)' '/opt/ficus-core/.env')
expect_eq 'render_bootstrap_token_block: generated + no stdout TTY -> value withheld' \
  "$([[ ${out} == *sekrit-value* ]] && echo leaked || echo withheld)" 'withheld'
expect_match 'render_bootstrap_token_block: generated + no stdout TTY -> points at the .env file' \
  "${out}" 'Bootstrap token withheld .* /opt/ficus-core/\.env'
source "${SCRIPT_DIR}/lib.sh"

# TTY stdout: a freshly-generated token IS printed, same as before.
is_stdout_tty() { return 0; }
out=$(render_bootstrap_token_block 1 'sekrit-value' 'generated (openssl rand -hex 32)' '/opt/ficus-core/.env')
expect_match 'render_bootstrap_token_block: generated + stdout TTY -> value printed' "${out}" 'sekrit-value'
source "${SCRIPT_DIR}/lib.sh"

# Not generated (pre-existing FICUS_PASSWORD): never printed either way, TTY or not.
is_stdout_tty() { return 1; }
out=$(render_bootstrap_token_block 0 'sekrit-value' 'existing /opt/ficus-core/.env' '/opt/ficus-core/.env')
expect_eq 'render_bootstrap_token_block: not generated -> value never printed (no TTY)' \
  "$([[ ${out} == *sekrit-value* ]] && echo leaked || echo withheld)" 'withheld'
expect_match 'render_bootstrap_token_block: not generated -> shows the source' "${out}" 'existing /opt/ficus-core/\.env'
source "${SCRIPT_DIR}/lib.sh"

# --- envfile_get ------------------------------------------------------------
tmp_env=$(mktemp)
printf 'A=1\nFICUS_PASSWORD=first\nFICUS_PASSWORD=second\nB=x=y\n' >"${tmp_env}"
expect_eq 'envfile_get last assignment wins' "$(envfile_get "${tmp_env}" 'FICUS_PASSWORD')" 'second'
expect_eq 'envfile_get value containing =' "$(envfile_get "${tmp_env}" 'B')" 'x=y'
expect_eq 'envfile_get missing key rc' "$(envfile_get "${tmp_env}" 'NOPE' && echo found || echo missing)" 'missing'
expect_eq 'envfile_get missing file rc' "$(envfile_get '/nonexistent-file' 'A' && echo found || echo missing)" 'missing'
rm -f "${tmp_env}"

# The env file is rendered whole by setup-platform.sh's build_env_content, and
# the Stripe signing secret is emitted LAST — an .env is last-assignment-wins
# (systemd and envfile_get both), so a stale STRIPE_WEBHOOK_SECRET_ENV left in
# platform.env can never shadow the registered endpoint's own secret.
tmp_env=$(mktemp)
printf 'STRIPE_WEBHOOK_SECRET=whsec_stale\nSTRIPE_WEBHOOK_SECRET=whsec_registered\n' >"${tmp_env}"
expect_eq 'envfile_get: a later STRIPE_WEBHOOK_SECRET wins over an earlier one' \
  "$(envfile_get "${tmp_env}" 'STRIPE_WEBHOOK_SECRET')" 'whsec_registered'
rm -f "${tmp_env}"

# --- envfile_set --------------------------------------------------------------
# The write-side counterpart, used by retarget-origin.sh to patch APP_URL /
# FICUS_WEB_ORIGIN / FICUS_PLATFORM_INGEST_URL in an already-rendered .env
# without re-rendering the whole file (which would need secrets that are
# deliberately unavailable off-box on a hosted tenant).
tmp_env=$(mktemp)
printf '# a comment\nAPP_URL=https://old.ficus.sh\n\nFICUS_WEB_ORIGIN=https://old.ficus.sh\nFICUS_ENCRYPTION_KEY=deadbeef\n' >"${tmp_env}"
envfile_set "${tmp_env}" APP_URL 'https://acme.ficus.sh'
envfile_set "${tmp_env}" FICUS_WEB_ORIGIN 'https://acme.ficus.sh'
expect_eq 'envfile_set: updates the targeted keys' \
  "$(envfile_get "${tmp_env}" APP_URL)/$(envfile_get "${tmp_env}" FICUS_WEB_ORIGIN)" \
  'https://acme.ficus.sh/https://acme.ficus.sh'
expect_eq 'envfile_set: preserves every other line byte-for-byte (comment, blank line, secret, ordering)' \
  "$(cat "${tmp_env}")" \
  '# a comment
APP_URL=https://acme.ficus.sh

FICUS_WEB_ORIGIN=https://acme.ficus.sh
FICUS_ENCRYPTION_KEY=deadbeef'
after_first=$(cat "${tmp_env}")
envfile_set "${tmp_env}" APP_URL 'https://acme.ficus.sh'
envfile_set "${tmp_env}" FICUS_WEB_ORIGIN 'https://acme.ficus.sh'
expect_eq 'envfile_set: re-running with the same values is a no-op (idempotent)' "$(cat "${tmp_env}")" "${after_first}"
rm -f "${tmp_env}"

tmp_env=$(mktemp)
printf 'A=1\n' >"${tmp_env}"
envfile_set "${tmp_env}" FICUS_PLATFORM_INGEST_URL 'https://ficus.sh'
expect_eq 'envfile_set: appends a key that is not already present' \
  "$(cat "${tmp_env}")" $'A=1\nFICUS_PLATFORM_INGEST_URL=https://ficus.sh'
envfile_set "${tmp_env}" FICUS_PLATFORM_INGEST_URL 'https://ficus.sh'
expect_eq 'envfile_set: re-running an appended key is still a no-op (idempotent)' \
  "$(cat "${tmp_env}")" $'A=1\nFICUS_PLATFORM_INGEST_URL=https://ficus.sh'
rm -f "${tmp_env}"

tmp_env=$(mktemp)
printf 'FICUS_PASSWORD=first\nFICUS_PASSWORD=second\n' >"${tmp_env}"
envfile_set "${tmp_env}" FICUS_PASSWORD 'third'
expect_eq 'envfile_set: rewrites every existing assignment of a duplicated key, not just the last' \
  "$(cat "${tmp_env}")" $'FICUS_PASSWORD=third\nFICUS_PASSWORD=third'
rm -f "${tmp_env}"

# envfile_set dies (exit 1) on a missing file — die() is `exit 1`, so this
# MUST run inside a subshell, or it would end the whole runner right here.
expect_eq 'envfile_set: a missing file dies (non-zero)' \
  "$( (envfile_set '/nonexistent-file' A 1) >/dev/null 2>&1 && echo zero || echo nonzero)" 'nonzero'

# --- envfile_set: FAILURE INJECTION -------------------------------------------
# A round-3 regression review found the previous implementation relied on
# errexit to catch a failing write inside a span that can be called from a
# subshell used as an if/&&/||-condition (retarget-origin.sh's cert-restore
# span does exactly that) — bash suppresses -e for the WHOLE dynamic extent
# of evaluating such a condition, including a `set -e` restated inside a
# nested subshell, so a failing write there was SILENTLY IGNORED and the
# function returned success with a truncated file installed. Reproduced
# before the fix: input `A=1/SECRET=keep/C=3`, the write forced to fail,
# result was a TRUNCATED file with no error. envfile_set now builds the
# whole replacement in memory and checks the write/mv explicitly — this
# proves that fix holds, standing in for the `if !( … )`-suppressed-errexit
# scenario without needing to reconstruct that exact calling context here
# (retarget-origin.test.sh's own mutation-phase failure injection covers
# the real end-to-end path).
tmp_env=$(mktemp)
printf 'A=1\nSECRET=keep\nC=3\n' >"${tmp_env}"
envfile_set_before=$(cat "${tmp_env}")
envfile_set_inject_rc=0
(
  # Shadow the printf BUILTIN so ONLY envfile_set's checked staged write
  # (`printf '%s' "${content}" >"${tmp}"` — the one two-argument '%s' call)
  # fails; every other printf (the read's sentinel, die()'s log_error) runs
  # the real builtin, so this reaches — and exercises — the write check.
  printf() {
    [[ $# -eq 2 && $1 == '%s' ]] && return 1
    # shellcheck disable=SC2059 # pass-through shim: forwards the caller's own format
    builtin printf "$@"
  }
  envfile_set "${tmp_env}" A 9
) >/dev/null 2>&1 || envfile_set_inject_rc=$?
expect_eq 'envfile_set failure injection: a failing write returns non-zero' "${envfile_set_inject_rc}" '1'
expect_eq 'envfile_set failure injection: the live .env is byte-identical to before (not truncated)' \
  "$(cat "${tmp_env}")" "${envfile_set_before}"
expect_eq 'envfile_set failure injection: no staged temp file is left behind' \
  "$(find "$(dirname "${tmp_env}")" -maxdepth 1 -name ".$(basename "${tmp_env}").??????" 2>/dev/null | wc -l | tr -d ' ')" '0'
rm -f "${tmp_env}"

# --- envfile_set: READ-SIDE FAILURE INJECTION ---------------------------------
# A round-4 review found the input read (`while read …; done <FILE`) was
# unchecked: inside retarget-origin.sh's errexit-suppressed span, a FILE that
# could not be opened left the rebuilt content as just `KEY=value`, which was
# then mv'd over the live .env with rc=0 — every other line (secrets
# included) gone. Each case below runs envfile_set in BOTH contexts:
#   plain      — `( set -e; envfile_set … )` as a bare statement (errexit live)
#   suppressed — the same subshell as an `if` condition, where bash ignores
#                errexit for everything inside it (retarget-origin.sh's shape)
# and asserts: non-zero exit, the .env byte-identical (cmp, so trailing
# newlines/NULs count), and no staging file left next to it.
efs_setup_none() { :; }
efs_setup_short_read_exit0() {
  # A read that "succeeds" (exit 0) but returns only the first line — what a
  # file truncated mid-read looks like to the reader.
  cat() {
    local a
    for a in "$@"; do
      [[ ${a} == "${EFS_FILE}" ]] && {
        command head -n 1 "${a}"
        return 0
      }
    done
    command cat "$@"
  }
}
efs_setup_read_error_midfile() {
  # A read that errors partway: first line delivered, then a non-zero exit.
  cat() {
    local a
    for a in "$@"; do
      [[ ${a} == "${EFS_FILE}" ]] && {
        command head -n 1 "${a}"
        return 1
      }
    done
    command cat "$@"
  }
}
efs_invoke() { # CONTEXT SETUP_FN — runs envfile_set "${EFS_FILE}" A 9; sets EFS_RC
  EFS_RC=0
  if [[ $1 == plain ]]; then
    set +e
    (
      set -e
      "$2"
      envfile_set "${EFS_FILE}" A 9
    ) >/dev/null 2>&1
    EFS_RC=$?
    set -e
  elif (
    set -e
    "$2"
    envfile_set "${EFS_FILE}" A 9
  ) >/dev/null 2>&1; then
    EFS_RC=0
  else
    EFS_RC=$?
  fi
}
efs_case() { # LABEL SETUP_FN CONTENT_PRINTF_FORMAT [chmod-000]
  local ctx dir
  for ctx in plain suppressed; do
    dir=$(mktemp -d)
    EFS_FILE="${dir}/.env"
    # shellcheck disable=SC2059 # the format IS the fixture (may carry \0)
    printf "$3" >"${EFS_FILE}"
    cp -p "${EFS_FILE}" "${dir}/pristine"
    [[ ${4:-} == chmod-000 ]] && chmod 000 "${EFS_FILE}"
    efs_invoke "${ctx}" "$2"
    chmod 600 "${EFS_FILE}"
    expect_eq "envfile_set read injection (${1}, ${ctx}): returns non-zero" \
      "$([[ ${EFS_RC} -ne 0 ]] && echo nonzero || echo "zero")" 'nonzero'
    expect_eq "envfile_set read injection (${1}, ${ctx}): the live .env is byte-identical" \
      "$(cmp -s "${EFS_FILE}" "${dir}/pristine" && echo same || echo differs)" 'same'
    expect_eq "envfile_set read injection (${1}, ${ctx}): no staging file is left behind" \
      "$(find "${dir}" -maxdepth 1 -name '..env.??????' | wc -l | tr -d ' ')" '0'
    rm -rf "${dir}"
  done
}
EFS_FIXTURE='A=1\nSECRET=keep\nC=3\n'
if [[ ${EUID} -eq 0 ]]; then
  # Root reads a mode-000 file regardless, so the file cannot be made
  # unreadable here; CI's unprivileged lib.test.sh run executes this case.
  printf 'SKIP: envfile_set unreadable-.env injection (root ignores mode 000; covered by the unprivileged run)\n' >&2
else
  efs_case 'unreadable .env' efs_setup_none "${EFS_FIXTURE}" chmod-000
fi
efs_case 'read returns only part of the file, exit 0' efs_setup_short_read_exit0 "${EFS_FIXTURE}"
efs_case 'read errors mid-file' efs_setup_read_error_midfile "${EFS_FIXTURE}"
efs_case 'file contains a NUL byte the shell cannot hold' efs_setup_none 'A=1\nSEC\0RET=keep\nC=3\n'

# The byte-count check must count BYTES: a multi-byte UTF-8 value must not
# look like a short read, in either the C locale or a UTF-8 one.
tmp_env=$(mktemp)
printf 'A=1\nNAME=caf\xc3\xa9 \xe2\x9c\x93\nC=3\n' >"${tmp_env}"
for efs_locale in C en_US.UTF-8 C.UTF-8; do
  (
    export LC_ALL=${efs_locale}
    envfile_set "${tmp_env}" A 2
  ) 2>/dev/null || true
  expect_eq "envfile_set: a UTF-8 value is not mistaken for a short read (LC_ALL=${efs_locale})" \
    "$(od -An -tx1 "${tmp_env}" | tr -d ' \n')" \
    "$(printf 'A=2\nNAME=caf\xc3\xa9 \xe2\x9c\x93\nC=3\n' | od -An -tx1 | tr -d ' \n')"
  printf 'A=1\nNAME=caf\xc3\xa9 \xe2\x9c\x93\nC=3\n' >"${tmp_env}"
done
rm -f "${tmp_env}"

# --- caddy_write_and_reload: FAILURE INJECTION --------------------------------
# Same round-3 finding, different call site: caddy_write_and_reload's own
# Caddyfile-backup line (`[[ ${had_current} -eq 1 ]] && as_root cat
# "${CADDYFILE_PATH}" >"${backup}"`) had no explicit check either. A failed
# backup write there must die WITHOUT installing the new Caddyfile — not
# silently proceed with a 0-byte backup that a later failed reload would
# then "restore".
cwr_tmp=$(mktemp -d)
CWR_CADDYFILE="${cwr_tmp}/Caddyfile"
printf 'old-content\n' >"${CWR_CADDYFILE}"
cwr_before=$(cat "${CWR_CADDYFILE}")
cwr_inject_rc=0
(
  CADDYFILE_PATH="${CWR_CADDYFILE}"
  as_root() { "$@"; }
  caddy() { return 0; } # caddy validate always "passes" in this test
  systemctl() { return 0; }
  # Drop -o/-g so caddy_install_atomically's `install -o root -g root`
  # SUCCEEDS unprivileged too — otherwise an unprivileged run would die
  # there (can't chown to root) and pass even without the backup-write
  # check this test is about.
  install() {
    local a=()
    while [[ $# -gt 0 ]]; do
      case $1 in
        -o | -g) shift 2 ;;
        *)
          a+=("$1")
          shift
          ;;
      esac
    done
    command install "${a[@]}"
  }
  cat() {
    # Fail only reads/backups of CWR_CADDYFILE — never `cat` in general.
    for a in "$@"; do [[ ${a} == "${CWR_CADDYFILE}" ]] && return 1; done
    command cat "$@"
  }
  caddy_write_and_reload 'new-content'
) >/dev/null 2>&1 || cwr_inject_rc=$?
expect_eq 'caddy_write_and_reload failure injection: a failing backup write dies (non-zero)' "${cwr_inject_rc}" '1'
expect_eq 'caddy_write_and_reload failure injection: the live Caddyfile is completely untouched' \
  "$(cat "${CWR_CADDYFILE}")" "${cwr_before}"
rm -rf "${cwr_tmp}"

# A failed STAGED write must die before anything is installed — with
# `caddy validate` mocked to always pass, so the write check itself (not
# validate as a backstop) is what is under test. Same -o/-g-dropping
# install shim as above, so an unprivileged run cannot pass by dying at
# the install instead.
cwr_tmp=$(mktemp -d)
CWR_CADDYFILE="${cwr_tmp}/Caddyfile"
printf 'old-content\n' >"${CWR_CADDYFILE}"
cwr_before=$(cat "${CWR_CADDYFILE}")
cwr_inject_rc=0
(
  CADDYFILE_PATH="${CWR_CADDYFILE}"
  as_root() { "$@"; }
  caddy() { return 0; }
  systemctl() { return 0; }
  install() {
    local a=()
    while [[ $# -gt 0 ]]; do
      case $1 in
        -o | -g) shift 2 ;;
        *)
          a+=("$1")
          shift
          ;;
      esac
    done
    command install "${a[@]}"
  }
  # Fail only the staged write (`printf '%s' "${rendered}" >"${staged}"`).
  printf() {
    [[ $# -eq 2 && $1 == '%s' && $2 == 'new-content' ]] && return 1
    # shellcheck disable=SC2059 # pass-through shim: forwards the caller's own format
    builtin printf "$@"
  }
  caddy_write_and_reload 'new-content'
) >/dev/null 2>&1 || cwr_inject_rc=$?
expect_eq 'caddy_write_and_reload failure injection: a failing staged write dies (non-zero)' "${cwr_inject_rc}" '1'
expect_eq 'caddy_write_and_reload failure injection: a failing staged write leaves the live Caddyfile untouched' \
  "$(cat "${CWR_CADDYFILE}")" "${cwr_before}"
rm -rf "${cwr_tmp}"

# --- caddy_write_and_reload: systemd's stuck "reloading" state ---------------
# Caddy before 2.11.3 tells systemd it is reloading and never says it finished
# when it rejects a new configuration, so systemd keeps caddy.service
# "reloading" until its 90-second timeout, and a `systemctl reload` or start
# job in that window waits behind it (caddyserver/caddy issue 7385). The
# shims model exactly that: a rejected `caddy reload` leaves the unit
# reloading, an accepted one ends it (Caddy's READY=1), `systemctl reload`
# runs the unit's ExecReload, and a reload or start against a reloading unit
# is recorded as BLOCKED instead of waiting 90 seconds. A Caddyfile containing
# 'reject-me' (or any Caddyfile while CWS_REJECT_ALL is set) is rejected on
# reload but passes `caddy validate`, like a key the caddy user cannot read.
cws_tmp=$(mktemp -d)
cws_log="${cws_tmp}/calls.log"
cws_state="${cws_tmp}/unit-state"
cws_run() { # CONTENT — one caddy_write_and_reload in a shimmed subshell; prints its exit code
  local rc=0
  (
    CADDYFILE_PATH="${cws_tmp}/Caddyfile"
    as_root() { "$@"; }
    timeout() {
      printf 'timeout %s\n' "$1" >>"${cws_log}"
      "${@:2}"
    }
    setpriv() {
      printf 'setpriv' >>"${cws_log}"
      while [[ $1 == --* ]]; do
        printf ' %s' "$1" >>"${cws_log}"
        shift
      done
      printf '\n' >>"${cws_log}"
      "$@"
    }
    caddy() {
      printf 'caddy %s\n' "$*" >>"${cws_log}"
      case $1 in
        validate) return 0 ;;
        reload)
          if [[ -n ${CWS_REJECT_ALL:-} ]] || grep -q 'reject-me' "${CADDYFILE_PATH}"; then
            printf 'reloading' >"${cws_state}"
            return 1
          fi
          printf 'active' >"${cws_state}"
          ;;
        *) return 1 ;;
      esac
    }
    systemctl() {
      printf 'systemctl %s\n' "$*" >>"${cws_log}"
      local state
      state=$(<"${cws_state}")
      case "$*" in
        'is-active --quiet caddy') [[ ${state} == active || ${state} == reloading ]] ;;
        'enable caddy') return 0 ;;
        'reload caddy' | 'enable --now caddy' | 'start caddy' | 'restart caddy')
          if [[ ${state} == reloading ]]; then
            printf 'BLOCKED systemctl %s\n' "$*" >>"${cws_log}"
            return 1
          fi
          if [[ $1 == reload ]]; then
            caddy reload --config "${CADDYFILE_PATH}" --force
          else
            printf 'active' >"${cws_state}"
          fi
          ;;
        *) return 1 ;;
      esac
    }
    install() {
      local a=()
      while [[ $# -gt 0 ]]; do
        case $1 in
          -o | -g) shift 2 ;;
          *)
            a+=("$1")
            shift
            ;;
        esac
      done
      command install "${a[@]}"
    }
    caddy_write_and_reload "$1"
  ) >/dev/null 2>&1 || rc=$?
  printf '%s' "${rc}"
}
cws_blocked() { grep -c '^BLOCKED' "${cws_log}" || true; }

# A rejected reload: the backup is restored and reloaded directly, which ends
# the stuck state, and the next reload goes straight through.
printf 'good-old' >"${cws_tmp}/Caddyfile"
printf 'active' >"${cws_state}"
: >"${cws_log}"
expect_eq 'caddy stuck reload: a rejected reload fails the install' "$(cws_run 'reject-me')" '1'
expect_eq 'caddy stuck reload: ... and restores the previous Caddyfile' "$(cat "${cws_tmp}/Caddyfile")" 'good-old'
expect_eq 'caddy stuck reload: ... reloads the restored file without blocking' \
  "$(grep -c '^caddy reload' "${cws_log}")|$(cws_blocked)" '2|0'
expect_eq 'caddy stuck reload: ... which also ends the reloading state' "$(<"${cws_state}")" 'active'
expect_eq 'caddy stuck reload: ... and never goes through systemctl reload or a start job' \
  "$(grep -cE '^systemctl (reload|start|restart|enable --now)' "${cws_log}" || true)" '0'
expect_eq 'caddy stuck reload: every reload is the ExecReload command, as the caddy user, under a time limit' \
  "$(grep -E '^(timeout|setpriv|caddy reload)' "${cws_log}" | sort -u)" \
  "caddy reload --config ${cws_tmp}/Caddyfile --adapter caddyfile --force
setpriv --reuid=caddy --regid=caddy --clear-groups --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all
timeout ${CADDY_RELOAD_TIMEOUT_SECS}"
: >"${cws_log}"
expect_eq 'caddy stuck reload: the next install after a rejected one succeeds' "$(cws_run 'good-new')" '0'
expect_eq 'caddy stuck reload: ... with the new Caddyfile live' "$(cat "${cws_tmp}/Caddyfile")" 'good-new'
expect_eq 'caddy stuck reload: ... reloaded once, without blocking' \
  "$(grep -c '^caddy reload' "${cws_log}")|$(cws_blocked)" '1|0'

# The restore reload is rejected too (the same unreadable key breaks both), so
# the unit is still reloading when the next install starts. That install must
# neither queue a start job nor go through systemctl reload, and its own
# accepted reload ends the stuck state.
printf 'good-old' >"${cws_tmp}/Caddyfile"
printf 'active' >"${cws_state}"
: >"${cws_log}"
expect_eq 'caddy stuck reload: a rejected reload whose rollback is rejected too still fails' \
  "$(CWS_REJECT_ALL=1 cws_run 'good-new')" '1'
expect_eq 'caddy stuck reload: ... restores the previous Caddyfile' "$(cat "${cws_tmp}/Caddyfile")" 'good-old'
expect_eq 'caddy stuck reload: ... leaves the unit reloading, without blocking' \
  "$(<"${cws_state}")|$(cws_blocked)" 'reloading|0'
: >"${cws_log}"
expect_eq 'caddy stuck reload: an install while the unit is still reloading succeeds' "$(cws_run 'good-new')" '0'
expect_eq 'caddy stuck reload: ... without blocking on the stuck reload' "$(cws_blocked)" '0'
expect_eq 'caddy stuck reload: ... enabling the running unit without a start job' \
  "$(grep '^systemctl enable' "${cws_log}")" 'systemctl enable caddy'
expect_eq 'caddy stuck reload: ... and its accepted reload ends the reloading state' "$(<"${cws_state}")" 'active'

# A Caddy that is not running yet starts with the new file: enable --now, and
# no reload.
printf 'good-old' >"${cws_tmp}/Caddyfile"
printf 'inactive' >"${cws_state}"
: >"${cws_log}"
expect_eq 'caddy stuck reload: a stopped Caddy is started with the new file' "$(cws_run 'good-new')" '0'
expect_eq 'caddy stuck reload: ... by enable --now and no reload' \
  "$(grep '^systemctl enable' "${cws_log}")|$(grep -c '^caddy reload' "${cws_log}" || true)" 'systemctl enable --now caddy|0'
rm -rf "${cws_tmp}"

# --- retry_until ------------------------------------------------------------
expect_eq 'retry_until immediate success' "$(retry_until 5 1 'true' true && echo ok)" 'ok'
marker=$(mktemp -u)
succeed_second_try() { [[ -e ${marker} ]] || {
  touch "${marker}"
  return 1
}; }
expect_eq 'retry_until succeeds on retry' "$(retry_until 10 1 'second try' succeed_second_try && echo ok)" 'ok'
rm -f "${marker}"
expect_eq 'retry_until times out' "$(retry_until 1 1 'never' false 2>/dev/null && echo ok || echo timeout)" 'timeout'

# --- render_caddyfile / caddy_host_from_origin -------------------------------
# TLS is a SUPPLIED Cloudflare Origin CA certificate now, never ACME. These
# two cases are the PORT of the previous 'render_caddyfile without email' /
# 'with email adds a global options block' pair (signature was HOST PORT
# ACME_EMAIL): Let's Encrypt caps a registered domain at 50 certs/week across
# every *.ficus.sh subdomain, and issuance happens AFTER payment — so
# per-tenant ACME turns a rate limit into paid-but-broken tenants.
# The global block is only the client-address trust (servers options), never
# ACME or an email.
cf_ranges='173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32'
expect_eq 'render_caddyfile serves the supplied origin certificate and one verified client address' \
  "$(render_caddyfile 'ficus.example.com' 3000 '/etc/caddy/tls/origin.crt' '/etc/caddy/tls/origin.key')" \
  "{
    servers {
        trusted_proxies static ${cf_ranges}
        trusted_proxies_strict
        client_ip_headers CF-Connecting-IP
    }
}

ficus.example.com {
    tls /etc/caddy/tls/origin.crt /etc/caddy/tls/origin.key
    reverse_proxy 127.0.0.1:3000 {
        header_up X-Forwarded-For {client_ip}
        header_up X-Forwarded-Host {host}
        header_up X-Forwarded-Proto {scheme}
    }
}"
expect_match 'render_caddyfile trusts extra proxies after the Cloudflare ranges' \
  "$(render_caddyfile 'ficus.example.com' 3000 '/c.crt' '/c.key' 203.0.113.40 2001:db8::/64)" \
  "trusted_proxies static ${cf_ranges//./\\.} 203\\.0\\.113\\.40 2001:db8::/64"
caddy_rendered=$(render_caddyfile 'ficus.example.com' 3000 '/etc/caddy/tls/origin.crt' '/etc/caddy/tls/origin.key')
# Never read the client address from X-Forwarded-For: Cloudflare APPENDS to a
# client-written one, and when the appended address is inside a Cloudflare
# range (a Worker's egress, 2a06:98c0::/29) a right-to-left walk over trusted
# hops returns the entry the client wrote ('6.6.6.6, 2a06:98c0:3600::103'
# became 6.6.6.6 under real Caddy 2.10.2). CF-Connecting-IP is one address
# the client cannot set.
expect_eq 'render_caddyfile reads the client address from CF-Connecting-IP only' \
  "$(grep -c 'client_ip_headers' <<<"${caddy_rendered}")|$(grep -c 'client_ip_headers CF-Connecting-IP$' <<<"${caddy_rendered}")" '1|1'
# trusted_proxies makes reverse_proxy keep a trusted peer's X-Forwarded-Host
# and -Proto, and Cloudflare passes a client-sent X-Forwarded-Host through, so
# both are pinned to this request's own values (a visitor's 'evil.example'
# otherwise reached Core under real Caddy 2.10.2).
expect_eq 'render_caddyfile pins X-Forwarded-Host and X-Forwarded-Proto to the request itself' \
  "$(grep -cxF '        header_up X-Forwarded-Host {host}' <<<"${caddy_rendered}")|$(grep -cxF '        header_up X-Forwarded-Proto {scheme}' <<<"${caddy_rendered}")" '1|1'
expect_eq 'render_caddyfile has no local-app bridge route without extra trusted proxies' \
  "$(grep -c 'app_bridge' <<<"${caddy_rendered}" || true)" '0'
# The control plane's bridge names a local app's own origin in X-Forwarded-Host;
# only it (the immediate peer, never Cloudflare) and only on /api/app/* keeps
# that header. Under real Caddy 2.11.4: the bridge's app host reached Core on
# /api/app/*, while a visitor's forged one and the bridge's on /api/me or
# /api/apps were pinned to the tenant host.
expect_eq 'render_caddyfile keeps X-Forwarded-Host only for the bridge peer on the local-app mount' \
  "$(render_caddyfile 'ficus.example.com' 3000 '/c.crt' '/c.key' 203.0.113.40 2001:db8::/64 | sed -n '/^ficus.example.com {$/,$p')" \
  "ficus.example.com {
    tls /c.crt /c.key
    @app_bridge {
        remote_ip 203.0.113.40 2001:db8::/64
        path /api/app/*
    }
    reverse_proxy @app_bridge 127.0.0.1:3000 {
        header_up X-Forwarded-For {client_ip}
        header_up X-Forwarded-Proto {scheme}
    }
    reverse_proxy 127.0.0.1:3000 {
        header_up X-Forwarded-For {client_ip}
        header_up X-Forwarded-Host {host}
        header_up X-Forwarded-Proto {scheme}
    }
}"
expect_eq 'render_caddyfile emits no ACME email / issuer' \
  "$([[ ${caddy_rendered} == *email* || ${caddy_rendered} == *acme* || ${caddy_rendered} == *issuer* ]] && echo present || echo gone)" 'gone'

# ingress.trusted_proxies: optional list, validated before it reaches a Caddyfile.
if yq_is_mikefarah; then
  trusted_cfg=$(mktemp)
  printf 'ingress:\n  caddy: true\n' >"${trusted_cfg}"
  cfg_load "${trusted_cfg}"
  expect_eq 'ingress_trusted_proxies_from_config: absent list trusts nothing extra' \
    "$(ingress_trusted_proxies_from_config)" ''
  printf 'ingress:\n  trusted_proxies: [203.0.113.40, 10.0.0.0/8, "2001:db8::1", "2001:db8::/64"]\n' >"${trusted_cfg}"
  expect_eq 'ingress_trusted_proxies_from_config: IPs and CIDRs, one per line' \
    "$(ingress_trusted_proxies_from_config)" '203.0.113.40
10.0.0.0/8
2001:db8::1
2001:db8::/64'
  # Real addresses with in-range prefixes only; catch-alls (/0) and anything
  # broader than IPv4 /8 or IPv6 /16 are refused (see the function's comment).
  printf 'ingress:\n  trusted_proxies: ["64.225.53.136/32", "0.0.0.0/8", "2001:db8::/16", "::1/128", "fe80::1:2"]\n' >"${trusted_cfg}"
  expect_eq 'ingress_trusted_proxies_from_config: boundary prefixes are accepted' \
    "$(ingress_trusted_proxies_from_config | tr '\n' ' ')" '64.225.53.136/32 0.0.0.0/8 2001:db8::/16 ::1/128 fe80::1:2 '
  for bad in 'private_ranges' '0.0.0.0/0 }' 'example.com' '12' '0.0.0.0/0' '::/0' '10.0.0.0/7' '2000::/3' \
    '2001:db8::/15' '10.0.0.0/33' '2001:db8::/129' '10.0.0.0/08' '10.0.0.0/' '256.1.1.1' '01.2.3.4' '1.2.3' \
    '1:2:3:4:5:6:7' '1::2::3' ':1::2' '::ffff:1.2.3.4' '12345::1'; do
    printf 'ingress:\n  trusted_proxies: ["%s"]\n' "${bad}" >"${trusted_cfg}"
    trusted_rc=0
    (ingress_trusted_proxies_from_config) >/dev/null 2>&1 || trusted_rc=$?
    expect_eq "ingress_trusted_proxies_from_config rejects '${bad}'" \
      "$([[ ${trusted_rc} -ne 0 ]] && echo rejected || echo accepted)" 'rejected'
  done
  rm -f "${trusted_cfg}"
fi

# --- upgrade_caddy_prepare / upgrade_caddy_apply (upgrade-host.sh) ----------
# Hosted tenants only ever get a new Caddyfile through upgrade-host.sh (a full
# setup-host.sh re-run needs secrets deleted after provisioning), so the
# upgrade re-renders it. caddy/systemctl are shims that log their calls; the
# CADDY_FAIL_VALIDATE / CADDY_FAIL_RELOAD switches inject failures.
if yq_is_mikefarah; then
  uc_tmp=$(mktemp -d)
  uc_log="${uc_tmp}/calls.log"
  printf 'cert' >"${uc_tmp}/origin.crt"
  printf 'key' >"${uc_tmp}/origin.key"
  printf 'PORT=4100\n' >"${uc_tmp}/.env"
  uc_old='example.com {
    reverse_proxy 127.0.0.1:3000
}'
  uc_write_cfg() { # CADDY_ENABLED TRUSTED_YAML
    printf 'core:\n  origin: https://acme.ficus.sh\n  port: 3000\ningress:\n  caddy: %s\n  trusted_proxies: %s\n' "$1" "$2" >"${uc_tmp}/cfg.yaml"
  }
  uc_run() { # prepare+apply in a subshell with shims; prints the exit code
    local rc=0
    (
      CADDYFILE_PATH="${uc_tmp}/Caddyfile"
      CADDY_TLS_CERT_PATH="${uc_tmp}/origin.crt"
      CADDY_TLS_KEY_PATH="${uc_tmp}/origin.key"
      as_root() { "$@"; }
      timeout() { "${@:2}"; }
      setpriv() {
        while [[ $1 == --* ]]; do shift; done
        "$@"
      }
      caddy() {
        printf 'caddy %s\n' "$1" >>"${uc_log}"
        [[ $1 != validate || -z ${CADDY_FAIL_VALIDATE:-} ]] &&
          [[ $1 != reload || -z ${CADDY_FAIL_RELOAD:-} ]]
      }
      systemctl() {
        printf 'systemctl %s\n' "$*" >>"${uc_log}"
      }
      install() {
        local a=()
        while [[ $# -gt 0 ]]; do
          case $1 in
            -o | -g) shift 2 ;;
            *)
              a+=("$1")
              shift
              ;;
          esac
        done
        command install "${a[@]}"
      }
      cfg_load "${uc_tmp}/cfg.yaml"
      upgrade_caddy_prepare "${uc_tmp}/.env"
      upgrade_caddy_apply
    ) >/dev/null 2>&1 || rc=$?
    printf '%s' "${rc}"
  }
  uc_expected=$(render_caddyfile 'acme.ficus.sh' 4100 "${uc_tmp}/origin.crt" "${uc_tmp}/origin.key" 64.225.53.136)

  # A Caddy host re-renders: Cloudflare ranges + ingress.trusted_proxies, the
  # .env's PORT (not core.port), the canonical certificate pair; one reload.
  printf '%s\n' "${uc_old}" >"${uc_tmp}/Caddyfile"
  uc_write_cfg true '[64.225.53.136]'
  : >"${uc_log}"
  expect_eq 'upgrade caddy: a Caddy host re-renders successfully' "$(uc_run)" '0'
  expect_eq 'upgrade caddy: the live Caddyfile is render_caddyfile with the configured trusted proxies' \
    "$(cat "${uc_tmp}/Caddyfile")" "${uc_expected}"
  expect_match 'upgrade caddy: the trust is Cloudflare then the bridge' \
    "$(cat "${uc_tmp}/Caddyfile")" 'trusted_proxies static 173\.245\.48\.0/20 .* 2c0f:f248::/32 64\.225\.53\.136[[:space:]]'
  expect_eq 'upgrade caddy: validated, then reloaded once, never through systemctl reload' \
    "$(grep -c '^caddy validate' "${uc_log}")|$(grep -c '^caddy reload' "${uc_log}")|$(grep -c '^systemctl reload' "${uc_log}" || true)" '2|1|0'

  # Unchanged: a no-op, no reload.
  : >"${uc_log}"
  expect_eq 'upgrade caddy: a re-run succeeds' "$(uc_run)" '0'
  expect_eq 'upgrade caddy: an unchanged Caddyfile is not reloaded' "$(grep -c 'reload' "${uc_log}" || true)" '0'
  expect_eq 'upgrade caddy: an unchanged Caddyfile keeps its bytes' "$(cat "${uc_tmp}/Caddyfile")" "${uc_expected}"

  # No ingress.caddy: skipped, nothing called, nothing written.
  printf '%s\n' "${uc_old}" >"${uc_tmp}/Caddyfile"
  uc_write_cfg false '[64.225.53.136]'
  : >"${uc_log}"
  expect_eq 'upgrade caddy: a host without caddy ingress is skipped' "$(uc_run)" '0'
  expect_eq 'upgrade caddy: skipped means no caddy or systemctl call' "$(wc -l <"${uc_log}" | tr -d ' ')" '0'
  expect_eq 'upgrade caddy: skipped means the Caddyfile is untouched' "$(cat "${uc_tmp}/Caddyfile")" "${uc_old}"
  printf 'core:\n  origin: https://acme.ficus.sh\n' >"${uc_tmp}/cfg.yaml"
  expect_eq 'upgrade caddy: an absent ingress section is skipped too' "$(uc_run)" '0'

  # An invalid trusted_proxies entry fails in prepare: nothing validated or written.
  uc_write_cfg true '["0.0.0.0/0"]'
  : >"${uc_log}"
  expect_eq 'upgrade caddy: an invalid trusted_proxies entry fails the upgrade' "$(uc_run)" '1'
  expect_eq 'upgrade caddy: ... before caddy is even asked' "$(wc -l <"${uc_log}" | tr -d ' ')" '0'
  expect_eq 'upgrade caddy: ... leaving the Caddyfile untouched' "$(cat "${uc_tmp}/Caddyfile")" "${uc_old}"

  # caddy rejects the render: fails before the swap.
  uc_write_cfg true '[64.225.53.136]'
  : >"${uc_log}"
  expect_eq 'upgrade caddy: a failed validation fails the upgrade' "$(CADDY_FAIL_VALIDATE=1 uc_run)" '1'
  expect_eq 'upgrade caddy: a failed validation never reloads' "$(grep -c 'reload' "${uc_log}" || true)" '0'
  expect_eq 'upgrade caddy: a failed validation leaves the Caddyfile untouched' "$(cat "${uc_tmp}/Caddyfile")" "${uc_old}"

  # A failed reload: the prior file is back and the upgrade fails.
  : >"${uc_log}"
  expect_eq 'upgrade caddy: a failed reload fails the upgrade' "$(CADDY_FAIL_RELOAD=1 uc_run)" '1'
  expect_eq 'upgrade caddy: a failed reload restores the previous Caddyfile' "$(cat "${uc_tmp}/Caddyfile")" "${uc_old}"
  expect_eq 'upgrade caddy: a failed reload is followed by one reload of the restored file' \
    "$(grep -c '^caddy reload' "${uc_log}")" '2'
  expect_eq 'upgrade caddy: no staged file is left next to the live one' \
    "$(compgen -G "${uc_tmp}/Caddyfile.ficus-new.*" >/dev/null && echo left || echo none)" 'none'

  # A missing origin certificate fails before anything changes.
  rm -f "${uc_tmp}/origin.key"
  : >"${uc_log}"
  expect_eq 'upgrade caddy: a missing origin key fails the upgrade' "$(uc_run)" '1'
  expect_eq 'upgrade caddy: ... leaving the Caddyfile untouched' "$(cat "${uc_tmp}/Caddyfile")" "${uc_old}"
  rm -rf "${uc_tmp}"
fi

# --- TLS source preflight + install (source pair -> canonical pair) ----------
tls_preflight_tmp=$(mktemp -d)
printf 'certificate' >"${tls_preflight_tmp}/apps.crt"
preflight_tls_source 'ingress.apps_tls_cert_path' "${tls_preflight_tmp}/apps.crt"
tls_preflight_rc=0
tls_preflight_err=$(preflight_public_certificate \
  'platform.env.PLATFORM_ORIGIN_CA_PATH' "${tls_preflight_tmp}/apps.crt" 2>&1) || tls_preflight_rc=$?
expect_eq 'preflight_public_certificate: malformed public root fails before host mutation' \
  "$([[ ${tls_preflight_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
expect_match 'preflight_public_certificate: malformed root error names the env key without PEM content' \
  "${tls_preflight_err}" 'PLATFORM_ORIGIN_CA_PATH: file does not contain a valid X.509 CA certificate'
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=not-a-ca' \
  -addext 'basicConstraints=critical,CA:FALSE' \
  -keyout "${tls_preflight_tmp}/leaf.key" -out "${tls_preflight_tmp}/leaf.crt" >/dev/null 2>&1
tls_preflight_rc=0
tls_preflight_err=$(preflight_public_certificate \
  'platform.env.PLATFORM_ORIGIN_CA_PATH' "${tls_preflight_tmp}/leaf.crt" 2>&1) || tls_preflight_rc=$?
expect_eq 'preflight_public_certificate: a valid leaf certificate is rejected as the public root' \
  "$([[ ${tls_preflight_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
tls_preflight_rc=0
tls_preflight_err=$(preflight_tls_source \
  'ingress.apps_tls_key_path' "${tls_preflight_tmp}/missing.key" 2>&1) || tls_preflight_rc=$?
expect_eq 'preflight_tls_source: missing apps key fails before later phases can mutate the host' \
  "$([[ ${tls_preflight_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
expect_match 'preflight_tls_source: missing apps key names its config field and source path' \
  "${tls_preflight_err}" 'ingress\.apps_tls_key_path: file not found: .*missing\.key'
printf 'private key' >"${tls_preflight_tmp}/unreadable.key"
chmod 000 "${tls_preflight_tmp}/unreadable.key"
if [[ ! -r ${tls_preflight_tmp}/unreadable.key ]]; then
  tls_preflight_rc=0
  tls_preflight_err=$(preflight_tls_source \
    'ingress.apps_tls_key_path' "${tls_preflight_tmp}/unreadable.key" 2>&1) || tls_preflight_rc=$?
  expect_eq 'preflight_tls_source: unreadable apps key fails before host mutation' \
    "$([[ ${tls_preflight_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
  expect_match 'preflight_tls_source: unreadable apps key has an actionable error' \
    "${tls_preflight_err}" 'ingress\.apps_tls_key_path: file is not readable'
fi
chmod 600 "${tls_preflight_tmp}/unreadable.key"

# --- tls_pair_matches ---------------------------------------------------------
# retarget-origin.sh's key/cert-mismatch validation: catches a pushed origin
# cert paired with the WRONG key (or vice versa) before anything on the host
# is touched. Compares derived public keys, not moduli, so it holds for RSA
# and EC pairs alike.
tls_pair_a_key="${tls_preflight_tmp}/pair-a.key"
tls_pair_a_crt="${tls_preflight_tmp}/pair-a.crt"
tls_pair_b_key="${tls_preflight_tmp}/pair-b.key"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=pair-a' \
  -keyout "${tls_pair_a_key}" -out "${tls_pair_a_crt}" >/dev/null 2>&1
openssl genrsa -out "${tls_pair_b_key}" 2048 >/dev/null 2>&1
expect_eq 'tls_pair_matches: a certificate matches its own key' \
  "$(tls_pair_matches "${tls_pair_a_crt}" "${tls_pair_a_key}" && echo match || echo mismatch)" 'match'
expect_eq 'tls_pair_matches: a certificate does NOT match an unrelated key' \
  "$(tls_pair_matches "${tls_pair_a_crt}" "${tls_pair_b_key}" && echo match || echo mismatch)" 'mismatch'
expect_eq 'tls_pair_matches: a missing certificate is a mismatch, not a die' \
  "$(tls_pair_matches "${tls_preflight_tmp}/nope.crt" "${tls_pair_a_key}" && echo match || echo mismatch)" 'mismatch'
expect_eq 'tls_pair_matches: a missing key is a mismatch, not a die' \
  "$(tls_pair_matches "${tls_pair_a_crt}" "${tls_preflight_tmp}/nope.key" && echo match || echo mismatch)" 'mismatch'
ec_key="${tls_preflight_tmp}/ec.key"
ec_crt="${tls_preflight_tmp}/ec.crt"
if openssl ecparam -name prime256v1 -genkey -noout -out "${ec_key}" >/dev/null 2>&1 &&
  openssl req -x509 -new -key "${ec_key}" -days 1 -subj '/CN=ec-pair' -out "${ec_crt}" >/dev/null 2>&1; then
  expect_eq 'tls_pair_matches: also holds for an EC certificate/key pair' \
    "$(tls_pair_matches "${ec_crt}" "${ec_key}" && echo match || echo mismatch)" 'match'
  expect_eq 'tls_pair_matches: an EC certificate does not match an RSA key' \
    "$(tls_pair_matches "${ec_crt}" "${tls_pair_a_key}" && echo match || echo mismatch)" 'mismatch'
else
  printf 'SKIP: openssl ecparam unavailable — skipping EC tls_pair_matches cases\n' >&2
fi
rm -rf "${tls_preflight_tmp}"

cert_install_tmp=$(mktemp -d)
mkdir -p "${cert_install_tmp}/source" "${cert_install_tmp}/canonical"
printf 'origin-cert-content' >"${cert_install_tmp}/source/origin.crt"
printf 'origin-key-content' >"${cert_install_tmp}/source/origin.key"
printf 'existing-origin-cert' >"${cert_install_tmp}/canonical/origin.crt"
printf 'existing-origin-key' >"${cert_install_tmp}/canonical/origin.key"
printf 'apps-cert-content' >"${cert_install_tmp}/source/apps-origin.crt"
printf 'apps-key-content' >"${cert_install_tmp}/source/apps-origin.key"
cert_install_log="${cert_install_tmp}/install.log"
(
  # Keep the ownership contract observable without requiring a real caddy
  # account in CI. The actual install runs as the current test user.
  id() { return 0; }
  as_root() {
    printf '%q ' "$@" >>"${cert_install_log}"
    printf '\n' >>"${cert_install_log}"
    local -a translated=()
    while [[ $# -gt 0 ]]; do
      case "$1" in
        -o)
          translated+=("$1" "$(command id -un)")
          shift 2
          ;;
        -g)
          translated+=("$1" "$(command id -gn)")
          shift 2
          ;;
        *)
          translated+=("$1")
          shift
          ;;
      esac
    done
    command "${translated[@]}"
  }
  CADDY_TLS_DIR="${cert_install_tmp}/canonical"
  CADDY_TLS_CERT_PATH="${cert_install_tmp}/canonical/origin.crt"
  CADDY_TLS_KEY_PATH="${cert_install_tmp}/canonical/origin.key"
  install_origin_cert \
    "${cert_install_tmp}/source/origin.crt" \
    "${cert_install_tmp}/source/origin.key" \
    "${cert_install_tmp}/canonical/origin.crt" \
    "${cert_install_tmp}/canonical/origin.key"
  install_origin_cert \
    "${cert_install_tmp}/source/apps-origin.crt" \
    "${cert_install_tmp}/source/apps-origin.key" \
    "${cert_install_tmp}/canonical/apps-origin.crt" \
    "${cert_install_tmp}/canonical/apps-origin.key"
)
expect_eq 'install_origin_cert: installs the requested certificate bytes' \
  "$(cat "${cert_install_tmp}/canonical/apps-origin.crt" 2>/dev/null || true)" 'apps-cert-content'
expect_eq 'install_origin_cert: installs the requested private-key bytes' \
  "$(cat "${cert_install_tmp}/canonical/apps-origin.key" 2>/dev/null || true)" 'apps-key-content'
expect_eq 'install_origin_cert: apps install leaves the canonical origin certificate byte-identical' \
  "$(cat "${cert_install_tmp}/canonical/origin.crt")" 'origin-cert-content'
expect_eq 'install_origin_cert: apps install leaves the canonical origin key byte-identical' \
  "$(cat "${cert_install_tmp}/canonical/origin.key")" 'origin-key-content'
expect_match 'install_origin_cert: existing origin certificate remains 0644 root:root through the generalized helper' \
  "$(cat "${cert_install_log}")" 'install -m 0644 -o root -g root .*source/origin\.crt .*canonical/origin\.crt'
expect_match 'install_origin_cert: existing origin key remains 0600 caddy:caddy through the generalized helper' \
  "$(cat "${cert_install_log}")" 'install -m 0600 -o caddy -g caddy .*source/origin\.key .*canonical/origin\.key'
expect_match 'install_origin_cert: apps certificate is 0644 root:root' \
  "$(cat "${cert_install_log}")" 'install -m 0644 -o root -g root .*apps-origin\.crt'
expect_match 'install_origin_cert: apps private key is 0600 caddy:caddy' \
  "$(cat "${cert_install_log}")" 'install -m 0600 -o caddy -g caddy .*apps-origin\.key'
rm -rf "${cert_install_tmp}"

# --- dsn_host_port -----------------------------------------------------------
# Reachability-probe target for a postgres DSN. Prints ONLY host + port — a
# DSN embeds a password, and this value is logged.
expect_eq 'dsn_host_port: plain dsn' \
  "$(dsn_host_port 'postgres://postgres:pw@127.0.0.1:5432/tau')" '127.0.0.1 5432'
expect_eq 'dsn_host_port: managed dsn with query params' \
  "$(dsn_host_port 'postgresql://doadmin:pw@private-db.example.internal:25060/defaultdb?sslmode=require')" \
  'private-db.example.internal 25060'
expect_eq 'dsn_host_port: never echoes the password' \
  "$([[ $(dsn_host_port 'postgres://u:sup3rsecret@h.example:5432/d') == *sup3rsecret* ]] && echo leaked || echo hidden)" \
  'hidden'
expect_eq 'dsn_host_port: portless dsn yields nothing (caller skips the probe)' \
  "$(dsn_host_port 'postgres://postgres@dbhost/tau')" ''
expect_eq 'dsn_host_port: empty dsn yields nothing' "$(dsn_host_port '')" ''

expect_eq 'caddy_host_from_origin extracts host' \
  "$(caddy_host_from_origin 'https://acme.ficus.sh')" 'acme.ficus.sh'
# die() calls exit, which would abort this whole test script if invoked
# directly — run it in a real forked subshell so only that subshell dies, and
# check its exit status from the outer (unaffected) shell.
caddy_port_rc=0
(caddy_host_from_origin 'https://acme.ficus.sh:3000' >/dev/null 2>&1) || caddy_port_rc=$?
expect_eq 'caddy_host_from_origin rejects an explicit port' "${caddy_port_rc}" '1'

# --- origin_host --------------------------------------------------------------
expect_eq 'origin_host strips scheme, no port' \
  "$(origin_host 'https://acme.ficus.sh')" 'acme.ficus.sh'
expect_eq 'origin_host strips scheme and port' \
  "$(origin_host 'https://acme.exe.xyz:3000')" 'acme.exe.xyz'
expect_eq 'origin_host handles http' \
  "$(origin_host 'http://acme.example.com:8080')" 'acme.example.com'

# --- backup_oncalendar_from_schedule -----------------------------------------
expect_eq 'backup_oncalendar_from_schedule renders daily OnCalendar' \
  "$(backup_oncalendar_from_schedule '03:15')" '*-*-* 03:15:00'
expect_eq 'backup_oncalendar_from_schedule midnight' \
  "$(backup_oncalendar_from_schedule '00:00')" '*-*-* 00:00:00'
expect_eq 'backup_oncalendar_from_schedule end of day' \
  "$(backup_oncalendar_from_schedule '23:59')" '*-*-* 23:59:00'
bad_schedule_rc=0
(backup_oncalendar_from_schedule '25:00' >/dev/null 2>&1) || bad_schedule_rc=$?
expect_eq 'backup_oncalendar_from_schedule rejects an invalid hour' "${bad_schedule_rc}" '1'
bad_schedule_rc=0
(backup_oncalendar_from_schedule '3:15' >/dev/null 2>&1) || bad_schedule_rc=$?
expect_eq 'backup_oncalendar_from_schedule rejects a non-zero-padded hour' "${bad_schedule_rc}" '1'
bad_schedule_rc=0
(backup_oncalendar_from_schedule 'nope' >/dev/null 2>&1) || bad_schedule_rc=$?
expect_eq 'backup_oncalendar_from_schedule rejects garbage' "${bad_schedule_rc}" '1'

# --- sh_single_quote ----------------------------------------------------------
expect_eq 'sh_single_quote plain value' "$(sh_single_quote 'AKIA123')" "'AKIA123'"
expect_eq 'sh_single_quote empty value' "$(sh_single_quote '')" "''"
expect_eq 'sh_single_quote escapes an embedded single quote' \
  "$(sh_single_quote "it's a test")" "'it'\\''s a test'"

# A tenant DSN carries `&` (`?sslmode=verify-full&sslrootcert=…`). Both
# secrets.env and backup.env are SOURCED, and a bare value backgrounds at the
# `&`: the variable arrives UNSET while the remainder parses as a second,
# harmless assignment — no syntax error, no warning. A live provision died on
# "database.mode=external needs database.dsn" this way, with the DSN being
# forwarded correctly the whole time. Only a real source round-trip proves it.
SQ_DSN_PROBE='postgres://u:p@h.example:25060/db?sslmode=verify-full&sslrootcert=%2Fetc%2Ftau%2Fdatabase-ca.crt'
SQ_TMP=$(mktemp)
printf 'PROBE=%s\n' "$(sh_single_quote "${SQ_DSN_PROBE}")" >"${SQ_TMP}"
expect_eq 'sh_single_quote: a value containing & survives being sourced' \
  "$(
    set -a
    # shellcheck source=/dev/null
    . "${SQ_TMP}"
    set +a
    printf '%s' "${PROBE:-<UNSET>}"
  )" "${SQ_DSN_PROBE}"
rm -f "${SQ_TMP}"

# The fix only holds if provision.sh actually routes forwarded secrets through
# it — secrets.env is written inline there, so this guards the call site.
expect_eq 'provision.sh: secrets.env values go through sh_single_quote' \
  "$(grep -cF 'sh_single_quote "${!name}"' "${SCRIPT_DIR}/provision.sh" || true)" '1'

# --- provision.sh pushes every unit template setup-host.sh renders ----------
# Five provisions have now failed after the droplet was created and paid for
# because provision.sh never sent a template setup-host.sh renders on the VM
# (the latest, 2026-10-29: ficus-pgbouncer.service.tmpl, once pooling became
# the only layout). The pushed list is one array; it must equal the set of
# unit templates setup-host.sh and lib.sh reference, and both the pre-push
# existence check and the scp must read it.
PT_RENDERED=$({ grep -ohE 'ficus-[a-z-]+\.(service|timer)\.tmpl' "${SCRIPT_DIR}/setup-host.sh" "${SCRIPT_DIR}/lib.sh" || true; } | sort -u)
PT_PUSHED=$({ sed -n '/^PROVISION_UNIT_TEMPLATES=(/,/^)/p' "${SCRIPT_DIR}/provision.sh" | grep -oE 'ficus-[a-z-]+\.(service|timer)\.tmpl' || true; } | sort -u)
expect_eq 'provision.sh: PROVISION_UNIT_TEMPLATES is every unit template setup-host.sh renders' \
  "${PT_PUSHED}" "${PT_RENDERED}"
expect_eq 'provision.sh: the existence check and the scp both read PROVISION_UNIT_TEMPLATES' \
  "$(grep -cF '"${PROVISION_UNIT_TEMPLATES[@]/#/${SCRIPT_DIR}/systemd/}"' "${SCRIPT_DIR}/provision.sh" || true)" '2'
expect_eq 'provision.sh: no systemd template is named outside PROVISION_UNIT_TEMPLATES' \
  "$({ grep -v '^  ficus-' "${SCRIPT_DIR}/provision.sh" || true; } | grep -cE 'systemd/ficus-[a-z-]+\.(service|timer)\.tmpl' || true)" '0'
unset PT_RENDERED PT_PUSHED

# --- render_backup_env_content -----------------------------------------------
expect_eq 'render_backup_env_content real mode single-quotes values' \
  "$(render_backup_env_content real 'AKIA123' 's3cret' 'passphrase-value')" \
  "# Generated by scripts/setup/setup-host.sh — backup S3 credentials +
# encryption passphrase. 0600 root-owned; read by the backup script. Never log or
# print these values in full. Values are single-quoted so this file sources
# safely even if a secret contains spaces, \$(...), or backticks.
FICUS_BACKUP_S3_ACCESS_KEY='AKIA123'
FICUS_BACKUP_S3_SECRET_KEY='s3cret'
FICUS_BACKUP_PASSPHRASE='passphrase-value'"

redacted=$(render_backup_env_content redact 'AKIA123456789' 's3cretvalue12345' 'passphrase-supersecret')
expect_match 'render_backup_env_content redact mode hides the access key' \
  "${redacted}" "FICUS_BACKUP_S3_ACCESS_KEY='AKIA… \(13 chars, redacted\)'"
expect_match 'render_backup_env_content redact mode hides the secret key' \
  "${redacted}" "FICUS_BACKUP_S3_SECRET_KEY='s3cr… \(16 chars, redacted\)'"
expect_match 'render_backup_env_content redact mode hides the passphrase' \
  "${redacted}" "FICUS_BACKUP_PASSPHRASE='pass… \(22 chars, redacted\)'"
expect_eq 'render_backup_env_content redact mode leaks nothing of the secret values' \
  "$([[ ${redacted} == *'AKIA123456789'* || ${redacted} == *'s3cretvalue12345'* || ${redacted} == *'passphrase-supersecret'* ]] && echo leaked || echo hidden)" \
  'hidden'

placeholder=$(render_backup_env_content redact '<supplied-at-run-time>' '<supplied-at-run-time>' '<supplied-at-run-time>')
expect_match 'render_backup_env_content redact mode shows dry-run placeholders verbatim (quoted)' \
  "${placeholder}" "FICUS_BACKUP_S3_ACCESS_KEY='<supplied-at-run-time>'"

# Finding 2 (review): a passphrase containing shell metacharacters (spaces,
# single quotes, $(...) command substitution, backticks) must round-trip
# LITERALLY through render → write-to-disk → `source`, and must execute
# NOTHING — a bare/unquoted FICUS_BACKUP_PASSPHRASE=${passphrase} assignment
# would let `$(touch ...)`/backticks run as root when the rendered
# backup.env is sourced.
metachar_marker=$(mktemp -u)
metachar_passphrase="it's \$(touch ${metachar_marker}) \`touch ${metachar_marker}\` \"quoted\" and spaces"
metachar_env=$(mktemp)
render_backup_env_content real 'AKIA123' 's3cret' "${metachar_passphrase}" >"${metachar_env}"
(
  # shellcheck disable=SC1090
  source "${metachar_env}"
  printf '%s' "${FICUS_BACKUP_PASSPHRASE}" >"${metachar_env}.sourced"
)
expect_eq 'render_backup_env_content metachar passphrase round-trips literally through source' \
  "$(cat "${metachar_env}.sourced")" "${metachar_passphrase}"
expect_eq 'render_backup_env_content metachar passphrase executes nothing when sourced ($(...) / backticks)' \
  "$([[ -e ${metachar_marker} ]] && echo executed || echo safe)" 'safe'
rm -f "${metachar_env}" "${metachar_env}.sourced" "${metachar_marker}"

# --- config parsing (needs mikefarah yq) -------------------------------------
if yq_is_mikefarah; then
  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
core:
  origin: https://x.example.com:3000
  port: 3000
  serve_web: false
database:
  dsn: ''
EOF
  cfg_load "${tmp_cfg}"
  expect_eq 'cfg_get string' "$(cfg_get '.core.origin')" 'https://x.example.com:3000'
  expect_eq 'cfg_get number' "$(cfg_get '.core.port')" '3000'
  expect_eq 'cfg_bool false stays false (no // footgun)' "$(cfg_bool '.core.serve_web' 'true')" 'false'
  expect_eq 'cfg_get missing → default' "$(cfg_get '.core.nope' 'dflt')" 'dflt'
  expect_eq 'cfg_get empty string → default' "$(cfg_get '.database.dsn' 'dflt')" 'dflt'
  expect_eq 'cfg_get missing section → default' "$(cfg_get '.runtime.exe.ssh_key_path' '')" ''
  rm -f "${tmp_cfg}"

  # --- cfg_set (write-side counterpart, used by retarget-origin.sh) ---------
  cfg_set_tmp=$(mktemp)
  cat >"${cfg_set_tmp}" <<'EOF'
source:
  repo: git@example.com:acme/ficus.git
  dest: /opt/ficus-core
core:
  origin: https://old.ficus.sh
  port: 3000
  env: {}
ingress:
  tls_cert_path: /etc/caddy/tls/origin.crt
  tls_key_path: /etc/caddy/tls/origin.key
EOF
  cfg_load "${cfg_set_tmp}"
  cfg_set '.core.origin' 'https://acme.ficus.sh'
  cfg_set '.ingress.tls_cert_path' '/etc/caddy/tls/new.crt'
  cfg_set '.ingress.tls_key_path' '/etc/caddy/tls/new.key'
  cfg_set '.core.env.FICUS_PLATFORM_INGEST_URL' 'https://ficus.sh'
  expect_eq 'cfg_set: rewrote core.origin' "$(cfg_get '.core.origin')" 'https://acme.ficus.sh'
  expect_eq 'cfg_set: rewrote ingress.tls_cert_path' "$(cfg_get '.ingress.tls_cert_path')" '/etc/caddy/tls/new.crt'
  expect_eq 'cfg_set: rewrote ingress.tls_key_path' "$(cfg_get '.ingress.tls_key_path')" '/etc/caddy/tls/new.key'
  expect_eq 'cfg_set: created a NEW key under an existing empty map (core.env.FICUS_PLATFORM_INGEST_URL)' \
    "$(cfg_get '.core.env.FICUS_PLATFORM_INGEST_URL')" 'https://ficus.sh'
  expect_eq 'cfg_set: touched NOTHING else — source.repo untouched' \
    "$(cfg_get '.source.repo')" 'git@example.com:acme/ficus.git'
  expect_eq 'cfg_set: touched NOTHING else — source.dest untouched' \
    "$(cfg_get '.source.dest')" '/opt/ficus-core'
  expect_eq 'cfg_set: touched NOTHING else — core.port untouched' "$(cfg_get '.core.port')" '3000'
  cfg_set '.core.origin' 'https://acme.ficus.sh'
  cfg_set '.ingress.tls_cert_path' '/etc/caddy/tls/new.crt'
  cfg_set '.ingress.tls_key_path' '/etc/caddy/tls/new.key'
  cfg_set '.core.env.FICUS_PLATFORM_INGEST_URL' 'https://ficus.sh'
  expect_eq 'cfg_set: re-running with the same values is idempotent (core.origin still correct)' \
    "$(cfg_get '.core.origin')" 'https://acme.ficus.sh'
  expect_eq 'cfg_set: idempotent re-run still touched nothing else' "$(cfg_get '.core.port')" '3000'
  # A value carrying yq-expression-looking characters must land LITERALLY —
  # it travels through the environment (strenv()), never spliced into the yq
  # expression string, precisely so a cert PATH (or any future caller's
  # value) can never be read as yq syntax.
  cfg_set '.dns.zone' "weird'value.with:colons"
  expect_eq "cfg_set: a value containing quotes/colons is written literally, not interpreted as yq syntax" \
    "$(cfg_get '.dns.zone')" "weird'value.with:colons"
  rm -f "${cfg_set_tmp}"

  # --- cfg_has (structural presence, unlike cfg_get's "empty means unset") --
  # do-machine-mode-part2 Task 7: provision.sh must only call
  # resolve_exe_key_path (which can warn/prompt) when runtime.exe was actually
  # configured — a do_droplet config (runtime.sandbox: vm, no runtime.exe
  # section at all) must emit no exe warning.
  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
runtime:
  sandbox: vm
EOF
  cfg_load "${tmp_cfg}"
  expect_eq 'cfg_has: no runtime.exe section at all -> absent' \
    "$(cfg_has '.runtime.exe.ssh_key_path' && echo present || echo absent)" 'absent'
  rm -f "${tmp_cfg}"

  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
runtime:
  sandbox: vm
  exe:
    ssh_key_path: ''
EOF
  cfg_load "${tmp_cfg}"
  expect_eq 'cfg_has: runtime.exe.ssh_key_path present but empty -> present (self-hoster prompt path)' \
    "$(cfg_has '.runtime.exe.ssh_key_path' && echo present || echo absent)" 'present'
  rm -f "${tmp_cfg}"

  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
runtime:
  sandbox: vm
  exe:
    ssh_key_path: /root/keys/exe
EOF
  cfg_load "${tmp_cfg}"
  expect_eq 'cfg_has: runtime.exe.ssh_key_path present with a value -> present' \
    "$(cfg_has '.runtime.exe.ssh_key_path' && echo present || echo absent)" 'present'
  rm -f "${tmp_cfg}"

  # --- cfg_env_pairs / cfg_env_forward_names (core.env passthrough) ---------
  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
core:
  origin: https://x.example.com:3000
  env: {}
EOF
  cfg_load "${tmp_cfg}"
  expect_eq 'cfg_env_pairs empty map yields nothing' "$(cfg_env_pairs '.core.env')" ''
  expect_eq 'cfg_env_forward_names empty map yields nothing' "$(cfg_env_forward_names '.core.env')" ''
  rm -f "${tmp_cfg}"

  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
core:
  origin: https://x.example.com:3000
  env:
    FICUS_MAX_MACHINES: '10'
    FICUS_PLATFORM_INGEST_URL: https://ingest.example.com
EOF
  cfg_load "${tmp_cfg}"
  expect_eq 'cfg_env_pairs renders two literal pairs' \
    "$(cfg_env_pairs '.core.env')" \
    'FICUS_MAX_MACHINES=10
FICUS_PLATFORM_INGEST_URL=https://ingest.example.com'
  rm -f "${tmp_cfg}"

  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
core:
  origin: https://x.example.com:3000
  env:
    not-a-valid-key: whatever
EOF
  cfg_load "${tmp_cfg}"
  invalid_key_rc=0
  (cfg_env_pairs '.core.env' >/dev/null 2>&1) || invalid_key_rc=$?
  expect_eq 'cfg_env_pairs dies on an invalid key' "${invalid_key_rc}" '1'
  rm -f "${tmp_cfg}"

  # --- looks_like_literal_secret / literal-secret rejection ------------------
  # The *_ENV indirection exists so no secret VALUE lives in the yaml, but for a
  # long time nothing enforced it — a live control plane shipped raw object-
  # storage credentials in its config file. The detector must be sharp in BOTH
  # directions: a literal credential is a hard failure, and a path, an id, an
  # empty placeholder or a plain endpoint must stay legal or every existing
  # config breaks.
  expect_secret() { # DESCRIPTION KEY VALUE
    if looks_like_literal_secret "$2" "$3"; then
      PASS=$((PASS + 1))
    else
      FAIL=$((FAIL + 1))
      log_error "FAIL: $1 — '$2' was NOT flagged as a literal secret"
    fi
  }
  expect_not_secret() { # DESCRIPTION KEY VALUE
    if looks_like_literal_secret "$2" "$3"; then
      FAIL=$((FAIL + 1))
      log_error "FAIL: $1 — '$2' was wrongly flagged as a literal secret"
    else
      PASS=$((PASS + 1))
    fi
  }

  expect_secret 'a credential-shaped key with a literal value' 'PLATFORM_BACKUP_S3_SECRET_KEY' 'wJalrXUtnFEMI'
  expect_secret 'an access key under an obvious name' 'SPACES_KEY' 'AKIAIOSFODNN7EXAMPLE'
  expect_secret 'a Stripe secret key under an innocuous name' 'SOME_VALUE' 'sk_live_abcdef'
  expect_secret 'a webhook signing secret under an innocuous name' 'ANYTHING' 'whsec_abcdef'
  expect_secret 'a DigitalOcean token under an innocuous name' 'ANYTHING' 'dop_v1_abcdef'
  expect_secret 'a GitHub PAT under an innocuous name' 'ANYTHING' 'github_pat_abcdef'
  expect_secret 'a PEM body under an innocuous name' 'ANYTHING' '-----BEGIN PRIVATE KEY-----'
  expect_secret 'a connection string with an inline password' 'PLATFORM_SHARED_DATABASE_URL' 'postgres://u:p@h:5432/db'

  # Representative environment values must remain non-secret. A false
  # positive here does not annoy an operator — it stops setup dead.
  expect_not_secret 'a *_KEY_PATH pointing at a file' 'PLATFORM_ORIGIN_KEY_PATH' '/etc/tau/tls/origin.key'
  expect_not_secret 'a signing *_KEY_PATH' 'PLATFORM_CORE_ARTIFACT_SIGNING_KEY_PATH' '/etc/tau/keys/x.pem'
  expect_not_secret 'an empty *_KEY_ID placeholder' 'PLATFORM_DO_SSH_KEY_ID' ''
  expect_not_secret 'a plain https endpoint' 'PLATFORM_BACKUP_S3_ENDPOINT' 'https://nyc3.digitaloceanspaces.com'
  expect_not_secret 'a connection URL with no inline password' 'SOME_URL' 'https://user@example.com/path'
  expect_not_secret 'a bare domain' 'PLATFORM_TENANT_DOMAIN' 'ficus.sh'
  expect_not_secret 'an operator email' 'PLATFORM_OPERATOR_EMAIL' 'ops@ficus.sh'
  expect_not_secret 'a region' 'AWS_SES_REGION' 'us-east-1'
  expect_not_secret 'a *_ENV pointer naming an env var' 'STRIPE_SECRET_KEY_ENV' 'STRIPE_SECRET_KEY'

  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
core:
  origin: https://x.example.com:3000
  env:
    FICUS_PLATFORM_USAGE_TOKEN: sk_live_pastedstraightintotheyaml
EOF
  cfg_load "${tmp_cfg}"
  literal_secret_rc=0
  (cfg_env_pairs '.core.env' >/dev/null 2>&1) || literal_secret_rc=$?
  expect_eq 'cfg_env_pairs dies on a literal secret value' "${literal_secret_rc}" '1'
  # The message has to name the fix, and must never echo the secret itself.
  literal_secret_msg=$( (cfg_env_pairs '.core.env' 2>&1 >/dev/null) || true )
  expect_match 'the literal-secret die names the *_ENV fix' "${literal_secret_msg}" 'FICUS_PLATFORM_USAGE_TOKEN_ENV'
  expect_not_match 'the literal-secret die never echoes the value' "${literal_secret_msg}" 'pastedstraightintotheyaml'
  rm -f "${tmp_cfg}"

  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
core:
  origin: https://x.example.com:3000
  env:
    FICUS_PLATFORM_USAGE_TOKEN_ENV: PLATFORM_USAGE_TOKEN
EOF
  cfg_load "${tmp_cfg}"
  PLATFORM_USAGE_TOKEN='sk-supersecretvalue'
  expect_eq 'cfg_env_pairs resolves *_ENV indirection from the environment' \
    "$(cfg_env_pairs '.core.env')" \
    'FICUS_PLATFORM_USAGE_TOKEN=sk-supersecretvalue'
  redacted=$(cfg_env_pairs '.core.env' redact)
  expect_match 'cfg_env_pairs redact mode hides the *_ENV secret value' \
    "${redacted}" '^FICUS_PLATFORM_USAGE_TOKEN=sk-s… \(19 chars, redacted\)$'
  expect_eq 'cfg_env_forward_names lists the underlying env var name' \
    "$(cfg_env_forward_names '.core.env')" 'PLATFORM_USAGE_TOKEN'
  unset PLATFORM_USAGE_TOKEN
  unset_env_rc=0
  (cfg_env_pairs '.core.env' >/dev/null 2>&1) || unset_env_rc=$?
  expect_eq 'cfg_env_pairs dies when the *_ENV-referenced var is unset' "${unset_env_rc}" '1'
  rm -f "${tmp_cfg}"

  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
core:
  origin: https://x.example.com:3000
  env:
    FICUS_MULTI: |
      line one
      line two
EOF
  cfg_load "${tmp_cfg}"
  newline_rc=0
  (cfg_env_pairs '.core.env' >/dev/null 2>&1) || newline_rc=$?
  expect_eq 'cfg_env_pairs dies on a value containing a newline' "${newline_rc}" '1'
  rm -f "${tmp_cfg}"

  # Finding 1 (review): the newline check must run on the RESOLVED *_ENV
  # secret, not on the yaml value (which is just an env var NAME and can
  # never contain a newline — that would be a dead check). A multi-line
  # secret (e.g. a PEM) must die, not render a corrupted multi-line .env
  # entry, and the secret value itself must never appear in the die message.
  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
core:
  origin: https://x.example.com:3000
  env:
    FICUS_SECRET_ENV: MULTILINE_SECRET
EOF
  cfg_load "${tmp_cfg}"
  MULTILINE_SECRET=$'SEKRET-LINE-ONE\nSEKRET-LINE-TWO'
  multiline_env_rc=0 multiline_env_out=''
  multiline_env_out=$( (cfg_env_pairs '.core.env' >/dev/null) 2>&1 ) || multiline_env_rc=$?
  unset MULTILINE_SECRET
  expect_eq 'cfg_env_pairs dies when a *_ENV-resolved secret contains a newline' "${multiline_env_rc}" '1'
  expect_match 'cfg_env_pairs newline die message names the key/var, not the secret' \
    "${multiline_env_out}" 'FICUS_SECRET_ENV'
  expect_eq 'cfg_env_pairs newline die message does not leak the secret value' \
    "$([[ ${multiline_env_out} == *'SEKRET-LINE'* ]] && echo leaked || echo hidden)" 'hidden'
  rm -f "${tmp_cfg}"

  # Finding 2 (review): cfg_env_forward_names must validate the *_ENV value's
  # shape too (not just cfg_env_pairs) — provision.sh only calls
  # cfg_env_forward_names on the control machine, so a malformed env-var name
  # must fail fast there instead of silently forwarding nothing and only
  # surfacing on the remote target after VM provisioning.
  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
core:
  origin: https://x.example.com:3000
  env:
    FICUS_X_ENV: bad-name
EOF
  cfg_load "${tmp_cfg}"
  bad_env_name_rc=0
  (cfg_env_forward_names '.core.env' >/dev/null 2>&1) || bad_env_name_rc=$?
  expect_eq 'cfg_env_forward_names dies on a malformed *_ENV value' "${bad_env_name_rc}" '1'
  rm -f "${tmp_cfg}"

  # --- cfg_do_fallbacks (provision.digitalocean.fallbacks ordered pairs) ----
  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
provision:
  digitalocean:
    size: s-1vcpu-2gb
    region: nyc3
    fallbacks:
      - { size: s-1vcpu-2gb, region: sfo3 }
      - { size: s-2vcpu-2gb, region: nyc3 }
EOF
  cfg_load "${tmp_cfg}"
  expect_eq 'cfg_do_fallbacks lists SIZE REGION pairs in config order' \
    "$(cfg_do_fallbacks '.provision.digitalocean.fallbacks')" \
    's-1vcpu-2gb sfo3
s-2vcpu-2gb nyc3'
  rm -f "${tmp_cfg}"

  tmp_cfg=$(mktemp)
  cat >"${tmp_cfg}" <<'EOF'
provision:
  digitalocean:
    size: s-1vcpu-2gb
    region: nyc3
EOF
  cfg_load "${tmp_cfg}"
  expect_eq 'cfg_do_fallbacks yields nothing when fallbacks is absent (optional)' \
    "$(cfg_do_fallbacks '.provision.digitalocean.fallbacks')" ''
  rm -f "${tmp_cfg}"
else
  log_warn "mikefarah yq not on PATH — skipping cfg_* tests"
fi

# --- api_request keeps secrets out of curl argv ------------------------------
# Stub curl as a shell function: record argv, the --config file content, and
# stdin, then emulate `-o FILE` + `-w %{http_code}` the way api_request expects.
FICUS_API_BASE='http://api.test'
FICUS_BEARER='sekret-bearer"with\quirks'
CURL_SPY_DIR=$(mktemp -d)
curl() {
  printf '%s\n' "$@" >"${CURL_SPY_DIR}/argv"
  local prev='' arg outfile='' cfg=''
  for arg in "$@"; do
    case "${prev}" in
      -o) outfile=${arg} ;;
      --config) cfg=${arg} ;;
    esac
    prev=${arg}
  done
  # Read --config BEFORE stdin (matches real curl, which parses its config at
  # startup; macOS bash 3.2 also invalidates the proc-sub fd for functions in
  # a pipeline once the pipe stdin has been drained).
  [[ -n ${cfg} ]] && cat "${cfg}" >"${CURL_SPY_DIR}/config"
  cat >"${CURL_SPY_DIR}/stdin"
  [[ -n ${outfile} ]] && printf '{"ok":true}' >"${outfile}"
  printf '200'
}

api_request POST '/spy' '{"key":"topsecret-api-key"}'
expect_eq 'api_request rc/status contract kept' "${API_STATUS}" '200'
expect_eq 'api_request body contract kept' "${API_BODY}" '{"ok":true}'
expect_eq 'bearer absent from curl argv' "$(grep -c 'sekret-bearer' "${CURL_SPY_DIR}/argv" || true)" '0'
expect_eq 'request body absent from curl argv' "$(grep -c 'topsecret-api-key' "${CURL_SPY_DIR}/argv" || true)" '0'
expect_eq 'request body travels via stdin' "$(cat "${CURL_SPY_DIR}/stdin")" '{"key":"topsecret-api-key"}'
expect_eq 'bearer travels via --config, curl-escaped' \
  "$(cat "${CURL_SPY_DIR}/config")" 'header = "Authorization: Bearer sekret-bearer\"with\\quirks"'

api_request GET '/spy' ''
expect_eq 'GET has no data flag in argv' "$(grep -c -- '--data' "${CURL_SPY_DIR}/argv" || true)" '0'
expect_eq 'GET sends empty stdin' "$(cat "${CURL_SPY_DIR}/stdin")" ''

unset -f curl
rm -rf "${CURL_SPY_DIR}"

# --- http_bearer_request keeps secrets out of curl argv, is overridable -----
# Same doctrine as api_request's test above, but exercised through the
# FICUS_SETUP_HTTP_CMD seam (a distinct command name, not a `curl` shadow) so
# hcloud/Cloudflare traffic never touches a real network in tests.
HTTP_SPY_DIR=$(mktemp -d)
fake_http_cmd() {
  printf '%s\n' "$@" >"${HTTP_SPY_DIR}/argv"
  local prev='' arg outfile='' cfg=''
  for arg in "$@"; do
    case "${prev}" in
      -o) outfile=${arg} ;;
      --config) cfg=${arg} ;;
    esac
    prev=${arg}
  done
  [[ -n ${cfg} ]] && cat "${cfg}" >"${HTTP_SPY_DIR}/config"
  cat >"${HTTP_SPY_DIR}/stdin"
  [[ -n ${outfile} ]] && printf '{"servers":[]}' >"${outfile}"
  printf '200'
}
FICUS_SETUP_HTTP_CMD=fake_http_cmd

http_bearer_request 'https://api.hetzner.cloud/v1' 'hz-secret-token' GET '/servers?name=acme' ''
expect_eq 'http_bearer_request rc/status contract kept' "${HTTP_STATUS}" '200'
expect_eq 'http_bearer_request body contract kept' "${HTTP_BODY}" '{"servers":[]}'
expect_eq 'http_bearer_request GET has no data flag in argv' "$(grep -c -- '--data' "${HTTP_SPY_DIR}/argv" || true)" '0'
expect_eq 'http_bearer_request token absent from curl argv' "$(grep -c 'hz-secret-token' "${HTTP_SPY_DIR}/argv" || true)" '0'
expect_eq 'http_bearer_request token travels via --config' \
  "$(cat "${HTTP_SPY_DIR}/config")" 'header = "Authorization: Bearer hz-secret-token"'
expect_eq 'http_bearer_request hits the requested base+path' \
  "$(grep -c 'https://api.hetzner.cloud/v1/servers?name=acme' "${HTTP_SPY_DIR}/argv" || true)" '1'

http_bearer_request 'https://api.cloudflare.com/client/v4' 'cf-secret-token' POST '/zones/z1/dns_records' '{"content":"1.2.3.4"}'
expect_eq 'http_bearer_request POST body absent from curl argv' "$(grep -c '1.2.3.4' "${HTTP_SPY_DIR}/argv" || true)" '0'
expect_eq 'http_bearer_request POST body travels via stdin' "$(cat "${HTTP_SPY_DIR}/stdin")" '{"content":"1.2.3.4"}'

unset -f fake_http_cmd
unset FICUS_SETUP_HTTP_CMD
rm -rf "${HTTP_SPY_DIR}"

# --- hcloud pure helpers (request builders / response parsers / reuse branch) -
expect_eq 'hcloud_server_create_body shape' \
  "$(hcloud_server_create_body 'acme' 'cx32' 'fsn1' 'ubuntu-24.04' 'platform-deploy')" \
  '{
  "name": "acme",
  "server_type": "cx32",
  "location": "fsn1",
  "image": "ubuntu-24.04",
  "ssh_keys": [
    "platform-deploy"
  ]
}'

expect_eq 'hcloud_server_lookup finds an existing server by name (reuse branch)' \
  "$(hcloud_server_lookup '{"servers":[{"id":123,"status":"running","public_net":{"ipv4":{"ip":"1.2.3.4"}}}]}')" \
  'running 123 1.2.3.4'
expect_eq 'hcloud_server_lookup yields nothing when no server matches (create branch)' \
  "$(hcloud_server_lookup '{"servers":[]}')" ''
expect_eq 'hcloud_server_lookup handles a server with no IP yet' \
  "$(hcloud_server_lookup '{"servers":[{"id":9,"status":"initializing","public_net":{"ipv4":null}}]}')" \
  'initializing 9 '

expect_eq 'hcloud_server_status_id_ip parses a create/get response' \
  "$(hcloud_server_status_id_ip '{"server":{"id":42,"status":"running","public_net":{"ipv4":{"ip":"5.6.7.8"}}}}')" \
  'running 42 5.6.7.8'
expect_eq 'hcloud_server_status_id_ip handles a not-yet-running server' \
  "$(hcloud_server_status_id_ip '{"server":{"id":42,"status":"initializing","public_net":{"ipv4":null}}}')" \
  'initializing 42 '

# --- digitalocean pure helpers (request builder / response parsers / reuse
# branch / public-vs-private IPv4 pick / capacity-error matcher) -------------
expect_eq 'do_droplet_create_body shape' \
  "$(do_droplet_create_body 'acme' 'nyc3' 's-1vcpu-2gb' 'ubuntu-24-04-x64' 'abc123' 'ficus-tenant')" \
  '{
  "name": "acme",
  "region": "nyc3",
  "size": "s-1vcpu-2gb",
  "image": "ubuntu-24-04-x64",
  "ssh_keys": [
    "abc123"
  ],
  "tags": [
    "ficus-tenant"
  ]
}'

# vpc_uuid pins the droplet to a specific VPC network instead of whatever the
# region's DEFAULT VPC happens to be at create time. That default is a
# console setting that can change without warning, and a droplet in the wrong
# VPC cannot reach the shared Postgres cluster's private host — which is the
# host every tenant DSN uses.
expect_eq 'do_droplet_create_body pins vpc_uuid when one is given' \
  "$(do_droplet_create_body 'acme' 'nyc3' 's-1vcpu-2gb' 'ubuntu-24-04-x64' 'abc123' 'ficus-tenant' 'vpc-abc-123' | jq -c .)" \
  '{"name":"acme","region":"nyc3","size":"s-1vcpu-2gb","image":"ubuntu-24-04-x64","ssh_keys":["abc123"],"tags":["ficus-tenant"],"vpc_uuid":"vpc-abc-123"}'
expect_eq 'do_droplet_create_body omits vpc_uuid entirely when it is empty (DO then picks the default VPC)' \
  "$(do_droplet_create_body 'acme' 'nyc3' 's-1vcpu-2gb' 'ubuntu-24-04-x64' 'abc123' 'ficus-tenant' '' | jq -c .)" \
  '{"name":"acme","region":"nyc3","size":"s-1vcpu-2gb","image":"ubuntu-24-04-x64","ssh_keys":["abc123"],"tags":["ficus-tenant"]}'

# --- SSH host-key pinning (no trust on first use) -----------------------------
# Fingerprints contain regex metacharacters (+ /), so they are checked as
# plain substrings.
expect_has() { # DESCRIPTION ACTUAL SUBSTRING
  expect_eq "$1" "$([[ $2 == *"$3"* ]] && echo contains || echo "lacks '$3' in: $2")" contains
}
HK_TMP=$(mktemp -d)
ssh-keygen -q -t ed25519 -N '' -f "${HK_TMP}/a" </dev/null
ssh-keygen -q -t ecdsa -N '' -f "${HK_TMP}/b" </dev/null
HK_A=$(awk '{ print $1 " " $2 }' "${HK_TMP}/a.pub")
HK_B=$(awk '{ print $1 " " $2 }' "${HK_TMP}/b.pub")
HK_A_FP=$(ssh-keygen -E sha256 -lf "${HK_TMP}/a.pub" | awk '{ print $2 }')
HK_B_FP=$(ssh-keygen -E sha256 -lf "${HK_TMP}/b.pub" | awk '{ print $2 }')
HK_SCANNED=$(printf '%s\n%s\n' "${HK_B}" "${HK_A}")

ssh_key_opts /k/id "${HK_TMP}/kh"
expect_eq 'ssh_key_opts: strict checking against only the pinned file, no global file, no key updates' \
  "${SSH_KEY_OPTS[*]}" \
  "-i /k/id -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${HK_TMP}/kh -o GlobalKnownHostsFile=/dev/null -o UpdateHostKeys=no"
hk_rc=0
(ssh_key_opts /k/id '') >/dev/null 2>&1 || hk_rc=$?
expect_eq 'ssh_key_opts: refuses to build options without a pinned known_hosts file' "${hk_rc}" '1'
hk_rc=0
(ssh_key_opts /k/id '/a b/kh') >/dev/null 2>&1 || hk_rc=$?
expect_eq 'ssh_key_opts: refuses a known_hosts path with whitespace (ssh would split it)' "${hk_rc}" '1'

expect_eq 'host_key_fingerprint: SHA256 of a "<type> <key>"' "$(host_key_fingerprint "${HK_A}")" "${HK_A_FP}"
expect_eq 'normalize_host_key_fingerprint: keeps a prefixed value' \
  "$(normalize_host_key_fingerprint "${HK_A_FP}")" "${HK_A_FP}"
expect_eq 'normalize_host_key_fingerprint: adds a missing SHA256: prefix and trims' \
  "$(normalize_host_key_fingerprint "  ${HK_A_FP#SHA256:}  ")" "${HK_A_FP}"
hk_rc=0
(normalize_host_key_fingerprint 'MD5:16:27:ac:a5:76:28:2d:36:63:1b:56:4d:eb:df:a6:48') >/dev/null 2>&1 || hk_rc=$?
expect_eq 'normalize_host_key_fingerprint: refuses an MD5 fingerprint' "${hk_rc}" '1'

expect_eq 'select_host_key_by_fingerprint: picks the key with that fingerprint' \
  "$(select_host_key_by_fingerprint "${HK_SCANNED}" "${HK_B_FP}")" "${HK_B}"
hk_rc=0
select_host_key_by_fingerprint "${HK_A}" "${HK_B_FP}" >/dev/null || hk_rc=$?
expect_eq 'select_host_key_by_fingerprint: no match is a failure' "${hk_rc}" '1'
expect_eq 'preferred_host_key: ed25519 first' "$(preferred_host_key "${HK_SCANNED}")" "${HK_A}"
expect_eq 'preferred_host_key: else ecdsa' "$(preferred_host_key "${HK_B}")" "${HK_B}"

# scan_host_keys strips the host field and comments (fake ssh-keyscan; no network).
hk_fake_keyscan() { printf '# %s:22 SSH-2.0-OpenSSH\n%s %s\n%s %s\n' "${*: -1}" "${*: -1}" "${HK_B}" "${*: -1}" "${HK_A}"; }
FICUS_SETUP_KEYSCAN_CMD=hk_fake_keyscan
expect_eq 'scan_host_keys: one "<type> <key>" per offered key' "$(scan_host_keys 203.0.113.5)" "${HK_SCANNED}"
unset FICUS_SETUP_KEYSCAN_CMD

# confirm_scanned_host_key: the fail-closed fallback.
is_tty() { return 1; }
unset FICUS_SETUP_HOST_KEY_FINGERPRINT
hk_rc=0
hk_out=$(confirm_scanned_host_key 203.0.113.5 "${HK_SCANNED}" 'in the console' 2>&1) || hk_rc=$?
expect_eq 'confirm_scanned_host_key: non-interactive with no fingerprint refuses' "${hk_rc}" '1'
expect_has 'confirm_scanned_host_key: the refusal shows the fingerprint to verify' "${hk_out}" "${HK_A_FP}"
expect_match 'confirm_scanned_host_key: the refusal names the flag to pass' "${hk_out}" '--host-key-fingerprint'
expect_eq 'confirm_scanned_host_key: a matching supplied fingerprint selects that key' \
  "$(FICUS_SETUP_HOST_KEY_FINGERPRINT=${HK_B_FP} confirm_scanned_host_key 203.0.113.5 "${HK_SCANNED}" x 2>/dev/null)" "${HK_B}"
hk_rc=0
hk_out=$(FICUS_SETUP_HOST_KEY_FINGERPRINT=${HK_B_FP} confirm_scanned_host_key 203.0.113.5 "${HK_A}" x 2>&1) || hk_rc=$?
expect_eq 'confirm_scanned_host_key: a supplied fingerprint the host does not offer refuses' "${hk_rc}" '1'
expect_has 'confirm_scanned_host_key: that refusal lists what the host offers' "${hk_out}" "${HK_A_FP}"
hk_rc=0
(confirm_scanned_host_key 203.0.113.5 '' x) >/dev/null 2>&1 || hk_rc=$?
expect_eq 'confirm_scanned_host_key: no scanned key refuses' "${hk_rc}" '1'
is_tty() { return 0; }
expect_eq 'confirm_scanned_host_key: interactive "yes" accepts the shown (ed25519) key' \
  "$(confirm_scanned_host_key 203.0.113.5 "${HK_SCANNED}" x 2>/dev/null <<<'yes')" "${HK_A}"
hk_out=$(confirm_scanned_host_key 203.0.113.5 "${HK_SCANNED}" 'in the console' 2>&1 >/dev/null <<<'yes')
expect_has 'confirm_scanned_host_key: interactive prompt shows the fingerprint' "${hk_out}" "${HK_A_FP}"
for hk_answer in no y '' YES; do
  hk_rc=0
  (confirm_scanned_host_key 203.0.113.5 "${HK_SCANNED}" x <<<"${hk_answer}") >/dev/null 2>&1 || hk_rc=$?
  expect_eq "confirm_scanned_host_key: interactive answer '${hk_answer}' refuses" "${hk_rc}" '1'
done
source "${SCRIPT_DIR}/lib.sh"

# Pins on disk.
pin_host_key "${HK_TMP}/kh" 203.0.113.5 "${HK_A}"
expect_eq 'pin_host_key: writes a known_hosts line' "$(cat "${HK_TMP}/kh")" "203.0.113.5 ${HK_A}"
expect_eq 'host_key_pin_path: keyed by provider and server id under FICUS_SETUP_STATE_DIR' \
  "$(FICUS_SETUP_STATE_DIR=/st host_key_pin_path hetzner 42)" '/st/host-keys/hetzner-42.pub'
expect_eq 'host_key_pin_path: defaults under XDG_STATE_HOME' \
  "$(unset FICUS_SETUP_STATE_DIR; XDG_STATE_HOME=/xdg host_key_pin_path digitalocean 7)" '/xdg/ficus-setup/host-keys/digitalocean-7.pub'
save_host_key_pin "${HK_TMP}/state/host-keys/hetzner-1.pub" "${HK_A}"
expect_eq 'save/load_host_key_pin round-trip' "$(load_host_key_pin "${HK_TMP}/state/host-keys/hetzner-1.pub")" "${HK_A}"
expect_eq 'save_host_key_pin: pin file is 0600' "$(stat -c %a "${HK_TMP}/state/host-keys/hetzner-1.pub" 2>/dev/null || stat -f %Lp "${HK_TMP}/state/host-keys/hetzner-1.pub")" '600'
expect_eq 'load_host_key_pin: no file is no pin' "$(load_host_key_pin "${HK_TMP}/none.pub")" ''

# Generated VM host key + cloud-init user_data.
mkdir -p "${HK_TMP}/gen"
generate_vm_host_key "${HK_TMP}/gen"
hk_ud=$(vm_host_key_user_data "${HK_TMP}/gen")
expect_eq 'vm_host_key_user_data: written next to the key' "${hk_ud}" "${HK_TMP}/gen/user_data"
expect_eq 'vm_host_key_user_data: 0600 (it holds the private key)' "$(stat -c %a "${hk_ud}" 2>/dev/null || stat -f %Lp "${hk_ud}")" '600'
expect_eq 'vm_host_key_user_data: is #cloud-config' "$(head -n1 "${hk_ud}")" '#cloud-config'
if yq_is_mikefarah; then
  expect_eq 'vm_host_key_user_data: drops the image keys' "$(yq '.ssh_deletekeys' "${hk_ud}")" 'true'
  # cloud-init's schema needs at least one entry (an empty list fails
  # validation, so `cloud-init status --wait` exits 2 on every first boot). With
  # ssh_keys present cc_ssh never generates a key; the list only matters if it
  # did, and then it must name nothing but the pinned type.
  expect_eq 'vm_host_key_user_data: generates no key type but the pinned ed25519 (schema-valid, non-empty)' \
    "$(yq -o=json -I=0 '.ssh_genkeytypes' "${hk_ud}")" '["ed25519"]'
  expect_eq 'vm_host_key_user_data: public key is the generated one' \
    "$(yq '.ssh_keys.ed25519_public' "${hk_ud}")" "$(awk '{ print $1 " " $2 }' "${HK_TMP}/gen/ssh_host_ed25519_key.pub")"
  (umask 077 && yq '.ssh_keys.ed25519_private' "${hk_ud}" >"${HK_TMP}/roundtrip")
  expect_eq 'vm_host_key_user_data: private key parses back to the same key pair' \
    "$(ssh-keygen -y -f "${HK_TMP}/roundtrip" | awk '{ print $1 " " $2 }')" "$(yq '.ssh_keys.ed25519_public' "${hk_ud}")"
else
  log_warn "mikefarah yq not on PATH — skipping the user_data YAML cases"
fi
# First-boot packages: cloud-init installs setup-host.sh's source tools so the
# apt work overlaps provision.sh's SSH wait and toolkit push.
mkdir -p "${HK_TMP}/gen-pkgs"
generate_vm_host_key "${HK_TMP}/gen-pkgs"
hk_ud_pkgs=$(vm_host_key_user_data "${HK_TMP}/gen-pkgs" jq unzip ca-certificates)
if yq_is_mikefarah; then
  expect_eq 'vm_host_key_user_data: no packages, no first-boot apt work' \
    "$(yq -o=json -I=0 '[has("packages"), has("package_update")]' "${hk_ud}")" '[false,false]'
  expect_eq 'vm_host_key_user_data: packages are installed on first boot' \
    "$(yq -o=json -I=0 '.packages' "${hk_ud_pkgs}")" '["jq","unzip","ca-certificates"]'
  expect_eq 'vm_host_key_user_data: with an apt index refresh, no upgrade' \
    "$(yq -o=json -I=0 '[.package_update, has("package_upgrade")]' "${hk_ud_pkgs}")" '[true,false]'
  # The first-boot apt-get update skips the indexes a server never reads. Its
  # Post-Invoke hooks and index processing for appstream (DEP-11) and
  # command-not-found (CNF) were ~60% of a first-boot update in a 24.04
  # benchmark (8.7 s -> 3.2 s). write_files runs in cloud-init's init stage,
  # before the final-stage package install, and leaves the apt mirror alone.
  expect_eq 'vm_host_key_user_data: apt skips translation, appstream and command-not-found indexes' \
    "$(yq -o=json -I=0 '[.write_files[] | select(.path == "/etc/apt/apt.conf.d/60ficus-lean-indexes") | .content]' "${hk_ud_pkgs}")" \
    '["Acquire::Languages \"none\";\nAcquire::IndexTargets::deb::DEP-11::DefaultEnabled \"false\";\nAcquire::IndexTargets::deb::CNF::DefaultEnabled \"false\";\n"]'
  expect_eq 'vm_host_key_user_data: the apt index config is world-readable, root-owned' \
    "$(yq -o=json -I=0 '[.write_files[] | select(.path == "/etc/apt/apt.conf.d/60ficus-lean-indexes") | [.permissions, .owner]]' "${hk_ud_pkgs}")" \
    '[["0644","root:root"]]'
  expect_eq 'vm_host_key_user_data: packages do not disturb the host key' \
    "$(yq '.ssh_keys.ed25519_public' "${hk_ud_pkgs}")" "$(awk '{ print $1 " " $2 }' "${HK_TMP}/gen-pkgs/ssh_host_ed25519_key.pub")"
fi
expect_eq 'host_source_tool_packages: git modes need git' "$(host_source_tool_packages git-https)" 'git curl jq openssl unzip'
expect_eq 'host_source_tool_packages: artifact mode never clones' "$(host_source_tool_packages artifact)" 'curl jq openssl unzip'
expect_match 'setup-host.sh prepare_source_tools: checks the shared source-tool list' \
  "$(sed -n '/^prepare_source_tools() {/,/^}/p' "${SCRIPT_DIR}/setup-host.sh")" 'host_source_tool_packages "\$\{SRC_MODE\}"'
# The missing list must be taken AFTER cloud-init's first-boot install: taken
# before, it still names what cloud-init installs during the wait, and setup
# repeats an apt-get update + install for packages already present (observed on
# a DigitalOcean provision, 2026-11-09: "installing missing packages: unzip"
# right after cloud-init had installed unzip).
pst_body=$(sed -n '/^prepare_source_tools() {/,/^}/p' "${SCRIPT_DIR}/setup-host.sh")
pst_wait=$(grep -n '^[[:space:]]*wait_for_first_boot_apt$' <<<"${pst_body}" | head -n1 | cut -d: -f1)
pst_check=$(grep -n 'missing+=("${pkg}")' <<<"${pst_body}" | head -n1 | cut -d: -f1)
expect_eq 'setup-host.sh prepare_source_tools: checks for missing tools only after the first-boot cloud-init wait' \
  "$([[ -n ${pst_wait} && -n ${pst_check} && ${pst_wait} -lt ${pst_check} ]] && echo after || echo "before (wait line ${pst_wait:-none}, check line ${pst_check:-none})")" 'after'

expect_eq 'hcloud_server_create_body: carries user_data from the file' \
  "$(hcloud_server_create_body acme cx32 fsn1 ubuntu-24.04 k "${hk_ud}" | jq -r .user_data)" "$(cat "${hk_ud}")"
expect_eq 'do_droplet_create_body: carries user_data from the file' \
  "$(do_droplet_create_body acme nyc3 s ubuntu k t '' "${hk_ud}" | jq -r .user_data)" "$(cat "${hk_ud}")"
expect_eq 'do_droplet_create_body: user_data alongside vpc_uuid' \
  "$(do_droplet_create_body acme nyc3 s ubuntu k t vpc-1 "${hk_ud}" | jq -r '.vpc_uuid + " " + (.user_data | length > 0 | tostring)')" 'vpc-1 true'
expect_eq 'hcloud_server_create_body: no user_data without a file' \
  "$(hcloud_server_create_body acme cx32 fsn1 ubuntu-24.04 k | jq 'has("user_data")')" 'false'

# git-ssh source: only github.com, against GitHub's published keys.
expect_eq 'git_ssh_url_host: scp-style' "$(git_ssh_url_host git@github.com:ficushq/ficus.git)" 'github.com'
expect_eq 'git_ssh_url_host: ssh:// URL' "$(git_ssh_url_host ssh://git@github.com/ficushq/ficus.git)" 'github.com'
expect_eq 'git_ssh_url_host: ssh:// URL with port' "$(git_ssh_url_host ssh://git@ssh.github.com:443/ficushq/ficus.git)" 'ssh.github.com'
expect_eq 'git_ssh_url_port: ssh:// URL with port' "$(git_ssh_url_port ssh://git@github.com:2222/ficushq/ficus.git)" '2222'
expect_eq 'git_ssh_url_port: none' "$(git_ssh_url_port git@github.com:ficushq/ficus.git)" ''
expect_eq 'git_ssh_url_host: https is not an SSH URL' "$(git_ssh_url_host https://github.com/ficushq/ficus.git)" ''
hk_cmd=$(git_ssh_command git@github.com:ficushq/ficus.git '/keys/deploy key')
expect_eq 'git_ssh_command: deploy key, strict checking against github_known_hosts only' "${hk_cmd}" \
  "ssh -i '/keys/deploy key' -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${SCRIPT_DIR}/github_known_hosts -o GlobalKnownHostsFile=/dev/null -o UpdateHostKeys=no"
for hk_url in git@gitlab.com:org/repo.git ssh://git@ssh.github.com:443/org/repo.git ssh://git@github.com:2222/org/repo.git https://github.com/org/repo.git; do
  hk_rc=0
  hk_out=$(git_ssh_command "${hk_url}" /k 2>&1) || hk_rc=$?
  expect_eq "git_ssh_command: refuses ${hk_url} (no pinned keys)" "${hk_rc}" '1'
  expect_match "git_ssh_command: refusal for ${hk_url} points at git-https" "${hk_out}" 'git-https'
done
expect_eq 'git_env_setup (git-ssh): exports the pinned GIT_SSH_COMMAND' \
  "$(SRC_MODE=git-ssh SRC_REPO=git@github.com:o/r.git SRC_DEPLOY_KEY=/k git_env_setup && printf '%s' "${GIT_SSH_COMMAND}")" \
  "$(git_ssh_command git@github.com:o/r.git /k)"
hk_rc=0
(SRC_MODE=git-ssh SRC_REPO=git@gitlab.com:o/r.git SRC_DEPLOY_KEY=/k git_env_setup) >/dev/null 2>&1 || hk_rc=$?
expect_eq 'git_env_setup (git-ssh): a non-GitHub SSH host stops the run' "${hk_rc}" '1'
hk_rc=0
(FICUS_SETUP_LIB_DIR=${HK_TMP}/nowhere git_ssh_command git@github.com:o/r.git /k) >/dev/null 2>&1 || hk_rc=$?
expect_eq 'git_ssh_command: a toolkit copy without github_known_hosts stops the run' "${hk_rc}" '1'

# github_known_hosts: every key is github.com's, and the fingerprints are
# exactly the published ones recorded in the file's header.
hk_gh_fps=$(ssh-keygen -E sha256 -lf "${SCRIPT_DIR}/github_known_hosts" | awk '{ print $2 }' | sort)
hk_gh_header=$(awk '/^#   (Ed25519|ECDSA|RSA) +SHA256:/ { print $3 }' "${SCRIPT_DIR}/github_known_hosts" | sort)
expect_eq 'github_known_hosts: fingerprints match the published ones in its header' "${hk_gh_fps}" "${hk_gh_header}"
expect_eq 'github_known_hosts: three keys (ed25519, ecdsa, rsa)' "$(grep -c '^github\.com ' "${SCRIPT_DIR}/github_known_hosts")" '3'
expect_eq 'github_known_hosts: only github.com entries' "$(grep -v '^#' "${SCRIPT_DIR}/github_known_hosts" | grep -cv '^github\.com ' || true)" '0'
expect_match 'github_known_hosts: GitHub Ed25519 fingerprint' "${hk_gh_fps}" 'SHA256:\+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU'
expect_eq 'EXE_DEV_HOST_KEY_FINGERPRINT: the value exe.dev publishes' \
  "${EXE_DEV_HOST_KEY_FINGERPRINT}" 'SHA256:JJOP/lwiBGOMilfONPWZCXUrfK154cnJFXcqlsi6lPo'

rm -rf "${HK_TMP}"
unset -f hk_fake_keyscan

# Droplet-create has NO project_id field — assignment is a separate call to
# POST /projects/<id>/resources with the droplet's URN.
expect_eq 'do_project_assign_body builds the droplet URN' \
  "$(do_project_assign_body 12345 | jq -c .)" \
  '{"resources":["do:droplet:12345"]}'

# The easiest thing to get wrong per the DO API: a droplet response carries
# BOTH a public and a private v4 entry — the public one must be picked
# regardless of array order.
expect_eq 'do_droplet_lookup picks the PUBLIC ipv4 when a private one is also present (reuse branch)' \
  "$(do_droplet_lookup '{"droplets":[{"id":123,"name":"acme","status":"active","networks":{"v4":[{"ip_address":"10.0.0.5","type":"private"},{"ip_address":"203.0.113.9","type":"public"}]}}]}' 'acme')" \
  'active 123 203.0.113.9'
expect_eq 'do_droplet_lookup picks the public ipv4 even when it is listed FIRST' \
  "$(do_droplet_lookup '{"droplets":[{"id":123,"name":"acme","status":"active","networks":{"v4":[{"ip_address":"203.0.113.9","type":"public"},{"ip_address":"10.0.0.5","type":"private"}]}}]}' 'acme')" \
  'active 123 203.0.113.9'
expect_eq 'do_droplet_lookup filters to the exact NAME (tag_name alone can return other tagged droplets)' \
  "$(do_droplet_lookup '{"droplets":[{"id":1,"name":"other-tenant","status":"active","networks":{"v4":[{"ip_address":"198.51.100.1","type":"public"}]}}]}' 'acme')" \
  ''
expect_eq 'do_droplet_lookup yields nothing when no droplet matches (create branch)' \
  "$(do_droplet_lookup '{"droplets":[]}' 'acme')" ''
expect_eq 'do_droplet_lookup handles a droplet with no public ip yet' \
  "$(do_droplet_lookup '{"droplets":[{"id":9,"name":"acme","status":"new","networks":{"v4":[]}}]}' 'acme')" \
  'new 9 '

expect_eq 'do_droplet_status_id_ip parses a create/get response, picking the public ipv4' \
  "$(do_droplet_status_id_ip '{"droplet":{"id":42,"status":"active","networks":{"v4":[{"ip_address":"10.0.0.9","type":"private"},{"ip_address":"5.6.7.8","type":"public"}]}}}')" \
  'active 42 5.6.7.8'
expect_eq 'do_droplet_status_id_ip handles a not-yet-active droplet (no networks yet)' \
  "$(do_droplet_status_id_ip '{"droplet":{"id":42,"status":"new","networks":{"v4":[]}}}')" \
  'new 42 '

expect_eq 'do_is_capacity_error: 422 with a capacity-shaped message → true' \
  "$(do_is_capacity_error 422 '{"message":"The size s-1vcpu-2gb is not available in this region."}' && echo yes || echo no)" 'yes'
expect_eq 'do_is_capacity_error: 503 with a capacity-shaped message → true' \
  "$(do_is_capacity_error 503 '{"message":"insufficient capacity in this datacenter"}' && echo yes || echo no)" 'yes'
expect_eq 'do_is_capacity_error: 401 (auth) never matches, regardless of message → false' \
  "$(do_is_capacity_error 401 '{"message":"Unable to authenticate you."}' && echo yes || echo no)" 'no'
expect_eq 'do_is_capacity_error: 403 (forbidden) never matches → false' \
  "$(do_is_capacity_error 403 '{"message":"not available to your account — forbidden"}' && echo yes || echo no)" 'no'
expect_eq 'do_is_capacity_error: 422 with a non-capacity message (invalid image) → false' \
  "$(do_is_capacity_error 422 '{"message":"You specified an invalid image for Droplet creation."}' && echo yes || echo no)" 'no'
expect_eq 'do_is_capacity_error: 200 (success) never matches → false' \
  "$(do_is_capacity_error 200 '{"message":"ok"}' && echo yes || echo no)" 'no'

expect_eq 'do_is_account_limit_error: 422 droplet-limit message → true' \
  "$(do_is_account_limit_error 422 '{"id":"unprocessable_entity","message":"You have reached your droplet limit. Please contact support to request an increase."}' && echo yes || echo no)" 'yes'
expect_eq 'do_is_account_limit_error: 422 with a size-stockout message → false (that is capacity, not the account)' \
  "$(do_is_account_limit_error 422 '{"message":"The size s-1vcpu-2gb is not available in this region."}' && echo yes || echo no)" 'no'
expect_eq 'do_is_account_limit_error: 503 never matches → false' \
  "$(do_is_account_limit_error 503 '{"message":"droplet limit"}' && echo yes || echo no)" 'no'
expect_eq 'PROVISION_EXIT_PERMANENT is the platform executor contract (66)' "${PROVISION_EXIT_PERMANENT}" '66'

# --- cloudflare pure helpers (parsers / idempotent-upsert branch / body) -----
expect_eq 'cf_zone_id_from_list finds the zone id' \
  "$(cf_zone_id_from_list '{"result":[{"id":"zone123","name":"ficus.sh"}]}')" 'zone123'
expect_eq 'cf_zone_id_from_list yields nothing when the zone is not found' \
  "$(cf_zone_id_from_list '{"result":[]}')" ''

expect_eq 'cf_dns_record_id_from_list finds the existing record (update branch)' \
  "$(cf_dns_record_id_from_list '{"result":[{"id":"rec456","type":"A"}]}')" 'rec456'
expect_eq 'cf_dns_record_id_from_list yields nothing when no record exists (create branch)' \
  "$(cf_dns_record_id_from_list '{"result":[]}')" ''

# PORTED from 'cf_dns_record_body shape (unproxied A record)': the record must
# now be PROXIED. A Cloudflare Origin CA certificate is trusted by Cloudflare's
# proxy and by nothing else — an unproxied (grey-cloud) record would put that
# certificate in front of real browsers, which reject it. There is no
# half-measure: proxied records and origin certs go together.
expect_eq 'cf_dns_record_body shape (PROXIED A record — origin certs require the orange cloud)' \
  "$(cf_dns_record_body 'acme.ficus.sh' '1.2.3.4')" \
  '{
  "type": "A",
  "name": "acme.ficus.sh",
  "content": "1.2.3.4",
  "proxied": true
}'

# --- provision.sh integration: SERVER_IP contract + robust boot polling -----
# Runs provision.sh as a real subprocess (not just its pure helpers) with
# fake `ssh`/`scp` and a fake FICUS_SETUP_HTTP_CMD exported as bash functions
# (bash-to-bash function export — provision.sh is invoked as `bash
# provision.sh`, a child bash process that inherits them) so a full
# hetzner/exe success path can run with no real network or SSH target.
if yq_is_mikefarah; then
  PROV_TMP=$(mktemp -d)

  # Shared no-op ssh/scp: every remote step (SSH wait, file pushes, remote
  # setup-host.sh run, secrets cleanup) just succeeds instantly.
  #
  # PROV_SSH_FAIL_MATCH (exported into a single provision.sh run) makes this
  # fake ssh FAIL for any invocation whose argv contains that substring —
  # how the mid-run-failure cases below simulate a provision that dies after
  # the VM exists (e.g. inside the remote setup-host.sh run) without
  # redefining/restoring the fake around each test.
  #
  # PROV_SSH_CAPTURE (exported into a single run) records each invocation's
  # argv, and the contents of the UserKnownHostsFile it was given, into
  # $PROV_SSH_CAPTURE/{argv,known_hosts}.
  ssh() {
    if [[ -n ${PROV_SSH_CAPTURE:-} ]]; then
      printf '%s\n' "$*" >>"${PROV_SSH_CAPTURE}/argv"
      local _ssh_o
      for _ssh_o in "$@"; do
        if [[ ${_ssh_o} == UserKnownHostsFile=* ]]; then cat "${_ssh_o#UserKnownHostsFile=}" >>"${PROV_SSH_CAPTURE}/known_hosts"; fi
      done
    fi
    if [[ -n ${PROV_SSH_FAIL_MATCH:-} ]]; then
      local _ssh_arg
      for _ssh_arg in "$@"; do
        if [[ ${_ssh_arg} == *"${PROV_SSH_FAIL_MATCH}"* ]]; then return 1; fi
      done
    fi
    return 0
  }
  # PROV_SCP_CAPTURE (exported into a single provision.sh run) turns the fake
  # scp into a recorder: every invocation's argv is appended to
  # $PROV_SCP_CAPTURE/log, and each local source file is copied into that
  # directory under the BASENAME it would have landed at on the VM. That is how
  # the database-CA delivery case below inspects both what was pushed and the
  # config rewriting that goes with it, with no real remote involved.
  scp() {
    if [[ -n ${PROV_SCP_CAPTURE:-} ]]; then
      printf '%s\n' "$*" >>"${PROV_SCP_CAPTURE}/log"
      local _scp_args=("$@") _scp_dst _scp_src _scp_last
      _scp_last=$((${#_scp_args[@]} - 1))
      _scp_dst=${_scp_args[${_scp_last}]}
      for _scp_src in "${_scp_args[@]:0:${_scp_last}}"; do
        [[ -f ${_scp_src} ]] || continue
        cp "${_scp_src}" "${PROV_SCP_CAPTURE}/$(basename "${_scp_dst}")"
      done
    fi
    return 0
  }
  export -f ssh scp

  # Host keys, with no network: a fake ssh-keyscan serving one generated test
  # key, and every host-key pin kept under PROV_TMP. The exe runs need the
  # test key's fingerprint supplied (it is not exe.dev's published one); the
  # cases further down that exercise the fail-closed paths unset it.
  ssh-keygen -q -t ed25519 -N '' -f "${PROV_TMP}/test_host_key" </dev/null
  PROV_TEST_HOST_KEY=$(awk '{ print $1 " " $2 }' "${PROV_TMP}/test_host_key.pub")
  PROV_TEST_HOST_FP=$(host_key_fingerprint "${PROV_TEST_HOST_KEY}")
  fake_keyscan() {
    [[ -n ${PROV_KEYSCAN_LOG:-} ]] && printf '%s\n' "$*" >>"${PROV_KEYSCAN_LOG}"
    printf '%s %s\n' "${*: -1}" "${PROV_TEST_HOST_KEY}"
  }
  export -f fake_keyscan
  export PROV_TEST_HOST_KEY FICUS_SETUP_KEYSCAN_CMD=fake_keyscan FICUS_SETUP_STATE_DIR="${PROV_TMP}/state"
  export FICUS_SETUP_HOST_KEY_FINGERPRINT=${PROV_TEST_HOST_FP}

  # Common request-arg parsing for the hcloud fakes below: pulls the request
  # URL and the `-o <file>` response-body destination out of curl-style argv,
  # drains stdin (POST bodies), and leaves them in $_url/$_outfile.
  _prov_parse_http_argv() {
    _url='' _outfile='' _prev=''
    local arg
    for arg in "$@"; do
      case "${_prev}" in
        -o) _outfile=${arg} ;;
      esac
      case "${arg}" in
        http*) _url=${arg} ;;
      esac
      _prev=${arg}
    done
    cat >/dev/null
  }
  export -f _prov_parse_http_argv

  touch "${PROV_TMP}/key"
  chmod 600 "${PROV_TMP}/key"

  cat >"${PROV_TMP}/hetzner.yaml" <<EOF
provision:
  provider: hetzner
  name: acme
  account_key_path: ${PROV_TMP}/key
  hetzner:
    server_type: cx32
    location: fsn1
    image: ubuntu-24.04
    ssh_key_name: platform-deploy
core:
  origin: https://acme.ficus.sh
source:
  mode: git-https
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
EOF

  cat >"${PROV_TMP}/exe.yaml" <<EOF
provision:
  provider: exe
  name: acme
  account_key_path: ${PROV_TMP}/key
core:
  origin: https://acme.exe.xyz:3000
source:
  mode: git-https
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
EOF

  cat >"${PROV_TMP}/digitalocean.yaml" <<EOF
provision:
  provider: digitalocean
  name: acme-do
  account_key_path: ${PROV_TMP}/key
  digitalocean:
    size: s-1vcpu-2gb
    region: nyc3
    image: ubuntu-24-04-x64
    ssh_key_id: '12345'
core:
  origin: https://acme-do.ficus.sh
source:
  mode: git-https
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
EOF

  cat >"${PROV_TMP}/digitalocean-fallback.yaml" <<EOF
provision:
  provider: digitalocean
  name: acme-fb
  account_key_path: ${PROV_TMP}/key
  digitalocean:
    size: s-1vcpu-2gb
    region: nyc3
    image: ubuntu-24-04-x64
    ssh_key_id: '12345'
    fallbacks:
      - { size: s-1vcpu-2gb, region: sfo3 }
      - { size: s-2vcpu-2gb, region: nyc3 }
core:
  origin: https://acme-fb.ficus.sh
source:
  mode: git-https
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
EOF

  # -- Finding 1: hetzner success path ends with `SERVER_IP=<ip>` as the LAST
  # stdout line (after the handoff banner); exe's output has no such line.
  fake_hcloud_http_ok() {
    _prov_parse_http_argv "$@"
    local body code
    case "${_url}" in
      *'?name='*) body='{"servers":[]}' code=200 ;;
      *'/servers/'*) body='{"server":{"id":555,"status":"running","public_net":{"ipv4":{"ip":"203.0.113.9"}}}}' code=200 ;;
      *) body='{"server":{"id":555,"status":"initializing","public_net":{"ipv4":null}}}' code=201 ;;
    esac
    [[ -n ${_outfile} ]] && printf '%s' "${body}" >"${_outfile}"
    printf '%s' "${code}"
  }
  export -f fake_hcloud_http_ok

  hetzner_out=$(HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_ok \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner.yaml")
  hetzner_last_line=$(printf '%s\n' "${hetzner_out}" | tail -n1)
  expect_match 'hetzner success path: last stdout line is SERVER_IP=<ip>' "${hetzner_last_line}" '^SERVER_IP=[0-9.]+$'
  expect_eq 'hetzner success path: SERVER_IP matches the polled server IP' "${hetzner_last_line}" 'SERVER_IP=203.0.113.9'
  # The outer-step markers land on stdout, in order, without displacing the
  # SERVER_IP trailer (asserted just above) — the early SERVER_IP sits inside
  # the vm phase, where the VM is created.
  expect_eq 'hetzner success path: provision.sh reports vm, ssh, push markers in order' \
    "$(printf '%s\n' "${hetzner_out}" | grep -E '^(FICUS_PHASE=|SERVER_IP=)' | paste -sd' ' -)" \
    'FICUS_PHASE=1/3 vm SERVER_IP=203.0.113.9 FICUS_PHASE=2/3 ssh FICUS_PHASE=3/3 push SERVER_IP=203.0.113.9'

  exe_out=$(bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/exe.yaml")
  expect_eq 'exe success path: output has no SERVER_IP line (byte-identical contract)' \
    "$(printf '%s\n' "${exe_out}" | grep -c '^SERVER_IP=' || true)" '0'
  expect_eq 'exe success path: provision.sh reports vm, ssh, push markers in order' \
    "$(printf '%s\n' "${exe_out}" | grep '^FICUS_PHASE=' | paste -sd' ' -)" \
    'FICUS_PHASE=1/3 vm FICUS_PHASE=2/3 ssh FICUS_PHASE=3/3 push'

  # -- provider: exe --dry-run stdout is byte-identical to before the
  # digitalocean provider was added (golden text, captured against the
  # pre-change script) — adding a new PROVIDER SEAM branch must never touch
  # the exe branch's own output. Compared via files, NOT a heredoc nested in
  # a `$(...)` command substitution: bash 3.2 (macOS's system bash) corrupts
  # backslash-newline pairs inside such a heredoc, collapsing the `exe.dev \`
  # continuation line into one line with extra spaces — a real bug this test
  # tripped over, not a hypothetical one.
  GH_TOKEN='' FICUS_SETUP_HOST_KEY_FINGERPRINT='' bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/exe.yaml" --dry-run 2>/dev/null |
    sed "s#${PROV_TMP}#TMPDIR#g" >"${PROV_TMP}/exe-dryrun-actual.txt"
  cat >"${PROV_TMP}/exe-dryrun-expected.txt" <<'EOF'

Step 1 — provision VM (provider seam: exe)
  ssh -i TMPDIR/key -o IdentitiesOnly=yes -o IdentityAgent=none exe.dev \
      new --name acme --image ghcr.io/ficushq/ficus-machine:latest --json
  (skipped if exedev@acme.exe.xyz already answers SSH — idempotent re-run)
  host key: exe.dev's key must have fingerprint SHA256:JJOP/lwiBGOMilfONPWZCXUrfK154cnJFXcqlsi6lPo; it is pinned for exe.dev and acme.exe.xyz (exe.dev's SSH proxy)

Step 2 — wait for SSH
  retry ssh exedev@acme.exe.xyz true (account key, IdentityAgent=none) until reachable (timeout 300s)

Step 3 — push toolkit + config + credentials (COPYFILE_DISABLE=1)
  → /home/exedev/ficus-setup/: lib.sh setup-host.sh seed.sh github_known_hosts systemd/*.tmpl
  → /home/exedev/ficus-setup/ficus-setup.yaml (key paths rewritten to /home/exedev/ficus-setup/keys/*)

Step 4 — run setup on the VM
  ssh exedev@acme.exe.xyz 'set -a; [ -f /home/exedev/ficus-setup/secrets.env ] && . /home/exedev/ficus-setup/secrets.env; set +a; bash /home/exedev/ficus-setup/setup-host.sh --config /home/exedev/ficus-setup/ficus-setup.yaml'
  then: setup-host.sh phases 0-8 (run it with --dry-run locally to see its full plan)

Step 5 — cleanup + handoff
  delete /home/exedev/ficus-setup/secrets.env on the VM
  print https://acme.exe.xyz:3000 + 'create your first admin passkey' handoff
EOF
  expect_eq 'provider: exe dry-run output unchanged (byte-identical)' \
    "$(cmp -s "${PROV_TMP}/exe-dryrun-actual.txt" "${PROV_TMP}/exe-dryrun-expected.txt" && echo identical || echo differs)" \
    'identical'

  # -- BYO-tier headless gap: `runtime.sandbox: vm` with NO
  # `runtime.exe.ssh_key_path` (the platform control plane renders exactly
  # this for the BYO tier — exe machines are registered by the tenant
  # post-handoff, not provisioned here) must NOT die at provision.sh's own
  # preflight, even though this run has no TTY (matches how the job
  # executor invokes it: `ssh -o BatchMode=yes`, no pty upstream either).
  cat >"${PROV_TMP}/hetzner-byo.yaml" <<EOF
provision:
  provider: hetzner
  name: acme-byo
  account_key_path: ${PROV_TMP}/key
  hetzner:
    server_type: cx32
    location: fsn1
    image: ubuntu-24.04
    ssh_key_name: platform-deploy
core:
  origin: https://acme-byo.ficus.sh
source:
  mode: git-https
runtime:
  sandbox: vm
ai:
  provider: openai-codex
EOF
  byo_out=$(HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_ok \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner-byo.yaml")
  byo_last_line=$(printf '%s\n' "${byo_out}" | tail -n1)
  expect_match 'BYO headless gap: vm sandbox + empty exe key + no TTY still reaches SERVER_IP (no die)' \
    "${byo_last_line}" '^SERVER_IP=[0-9.]+$'

  # -- do-machine-mode-part2 Task 7: hetzner-byo.yaml above has `runtime.sandbox:
  # vm` and NO `runtime.exe` section at all — the do_droplet shape (the
  # platform default). It must emit NO exe-key warning at all, not even the
  # "unset, skipping" one the same headless run used to log. A config that DOES
  # configure runtime.exe (even with an empty ssh_key_path — the self-hoster
  # "prompt me" shape) still gets it, unchanged.
  byo_stderr=$(HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_ok \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner-byo.yaml" 2>&1 >/dev/null)
  expect_eq 'do_droplet-shaped config (no runtime.exe section) emits no exe-key warning' \
    "$(printf '%s\n' "${byo_stderr}" | grep -c 'ssh_key_path is unset' || true)" '0'

  cat >"${PROV_TMP}/hetzner-exe-configured.yaml" <<EOF
provision:
  provider: hetzner
  name: acme-exe-cfg
  account_key_path: ${PROV_TMP}/key
  hetzner:
    server_type: cx32
    location: fsn1
    image: ubuntu-24.04
    ssh_key_name: platform-deploy
core:
  origin: https://acme-exe-cfg.ficus.sh
source:
  mode: git-https
runtime:
  sandbox: vm
  exe:
    ssh_key_path: ''
ai:
  provider: openai-codex
EOF
  exe_cfg_stderr=$(HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_ok \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner-exe-configured.yaml" 2>&1 >/dev/null)
  expect_eq 'runtime.exe present (even empty ssh_key_path): the exe-key warning still fires — unchanged' \
    "$(printf '%s\n' "${exe_cfg_stderr}" | grep -c 'ssh_key_path is unset' || true)" '1'

  # -- Early SERVER_IP: a run that dies AFTER the server exists (here: the
  # remote setup-host.sh invocation fails) must still have printed
  # SERVER_IP=<ip>. Same contract as the digitalocean case below — see that
  # test's comment for why this is the whole point of the line.
  hz_midfail_rc=0
  hz_midfail_out=$(HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_ok \
    PROV_SSH_FAIL_MATCH=setup-host.sh \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner.yaml" 2>/dev/null) || hz_midfail_rc=$?
  expect_eq 'hetzner mid-setup failure: provision.sh exits non-zero' \
    "$([[ ${hz_midfail_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
  expect_eq 'hetzner mid-setup failure: SERVER_IP was already printed (server exists and is billing)' \
    "$(printf '%s\n' "${hz_midfail_out}" | grep -c '^SERVER_IP=203\.0\.113\.9$' || true)" '1'

  unset -f fake_hcloud_http_ok

  # -- Finding 2: a transient hcloud 5xx during boot polling is retried, not
  # fatal. First GET /servers/<id> returns 503; second returns running. Before
  # the fix this died inside the (output-swallowed) poll and the run never
  # reached SERVER_IP.
  export PROV_POLL_COUNT_FILE="${PROV_TMP}/poll-count"
  printf '0' >"${PROV_POLL_COUNT_FILE}"
  fake_hcloud_http_transient() {
    _prov_parse_http_argv "$@"
    local body code n
    case "${_url}" in
      *'?name='*) body='{"servers":[]}' code=200 ;;
      *'/servers/'*)
        n=$(($(cat "${PROV_POLL_COUNT_FILE}") + 1))
        printf '%s' "${n}" >"${PROV_POLL_COUNT_FILE}"
        if ((n == 1)); then
          body='{"error":"internal server error"}' code=503
        else
          body='{"server":{"id":555,"status":"running","public_net":{"ipv4":{"ip":"203.0.113.9"}}}}' code=200
        fi
        ;;
      *) body='{"server":{"id":555,"status":"initializing","public_net":{"ipv4":null}}}' code=201 ;;
    esac
    [[ -n ${_outfile} ]] && printf '%s' "${body}" >"${_outfile}"
    printf '%s' "${code}"
  }
  export -f fake_hcloud_http_transient

  transient_out=$(HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_transient \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner.yaml")
  expect_eq 'transient 5xx during boot poll: run survives and reaches SERVER_IP (retried, not fatal)' \
    "$(printf '%s\n' "${transient_out}" | tail -n1)" 'SERVER_IP=203.0.113.9'
  expect_eq 'transient 5xx during boot poll: the fake actually saw two poll attempts' \
    "$(cat "${PROV_POLL_COUNT_FILE}")" '2'

  unset -f fake_hcloud_http_transient
  unset PROV_POLL_COUNT_FILE

  # -- Finding 3: a server landing in a terminal state (error/off/deleting)
  # fails fast (well under the 300s poll timeout) with a visible message
  # naming the observed status — not a silent hang to the full timeout.
  fake_hcloud_http_terminal() {
    _prov_parse_http_argv "$@"
    local body code
    case "${_url}" in
      *'?name='*) body='{"servers":[]}' code=200 ;;
      *'/servers/'*) body='{"server":{"id":555,"status":"error","public_net":{"ipv4":null}}}' code=200 ;;
      *) body='{"server":{"id":555,"status":"initializing","public_net":{"ipv4":null}}}' code=201 ;;
    esac
    [[ -n ${_outfile} ]] && printf '%s' "${body}" >"${_outfile}"
    printf '%s' "${code}"
  }
  export -f fake_hcloud_http_terminal

  terminal_rc=0
  terminal_err=''
  terminal_start=$(date +%s)
  terminal_err=$(HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_terminal \
    timeout 20 bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner.yaml" 2>&1 >/dev/null) || terminal_rc=$?
  terminal_elapsed=$(($(date +%s) - terminal_start))
  expect_eq 'terminal hcloud state: provision.sh exits non-zero' \
    "$([[ ${terminal_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
  expect_eq 'terminal hcloud state: fails fast, well under the 300s poll timeout' \
    "$([[ ${terminal_elapsed} -lt 60 ]] && echo fast || echo slow)" 'fast'
  expect_match 'terminal hcloud state: die message names the observed status, not swallowed' \
    "${terminal_err}" "terminal state 'error'"

  unset -f fake_hcloud_http_terminal

  # -- digitalocean success path: create → poll → SERVER_IP=<public ipv4>,
  # picking the PUBLIC entry even though the poll response also carries a
  # private one (the easiest thing to get wrong per the DO API).
  fake_do_http_ok() {
    _prov_parse_http_argv "$@"
    local body code
    case "${_url}" in
      *'?tag_name='*) body='{"droplets":[]}' code=200 ;;
      *'/droplets/'*)
        body='{"droplet":{"id":777,"status":"active","networks":{"v4":[{"ip_address":"10.116.0.5","type":"private"},{"ip_address":"198.51.100.9","type":"public"}]}}}'
        code=200
        ;;
      *) body='{"droplet":{"id":777,"status":"new","networks":{"v4":[]}}}' code=202 ;;
    esac
    [[ -n ${_outfile} ]] && printf '%s' "${body}" >"${_outfile}"
    printf '%s' "${code}"
  }
  export -f fake_do_http_ok

  do_out=$(DIGITALOCEAN_TOKEN=dummy-do-token FICUS_SETUP_HTTP_CMD=fake_do_http_ok \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/digitalocean.yaml")
  do_last_line=$(printf '%s\n' "${do_out}" | tail -n1)
  expect_match 'digitalocean success path: last stdout line is SERVER_IP=<ip>' "${do_last_line}" '^SERVER_IP=[0-9.]+$'
  expect_eq 'digitalocean success path: SERVER_IP picks the PUBLIC ipv4, not the private one' \
    "${do_last_line}" 'SERVER_IP=198.51.100.9'

  # -- Early SERVER_IP contract (production incident): the IP must reach
  # stdout the moment the droplet is known to exist, NOT only after host
  # setup finishes. Host setup runs for many minutes and is where failures
  # actually happen; the droplet is alive and billing the whole time. The
  # control plane persists this line to tenants.server_ip, and its cleanup
  # path (terminate → ssh to the VM) is unreachable without it — the observed
  # symptom was "tenant … has no serverIp — cannot ssh" against a live
  # droplet. Simulated here by failing the remote setup-host.sh run (step 4).
  do_midfail_rc=0
  do_midfail_out=$(DIGITALOCEAN_TOKEN=dummy-do-token FICUS_SETUP_HTTP_CMD=fake_do_http_ok \
    PROV_SSH_FAIL_MATCH=setup-host.sh \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/digitalocean.yaml" 2>/dev/null) || do_midfail_rc=$?
  expect_eq 'digitalocean mid-setup failure: provision.sh exits non-zero' \
    "$([[ ${do_midfail_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
  expect_eq 'digitalocean mid-setup failure: SERVER_IP was already printed (droplet exists and is billing)' \
    "$(printf '%s\n' "${do_midfail_out}" | grep -c '^SERVER_IP=198\.51\.100\.9$' || true)" '1'
  expect_eq 'digitalocean mid-setup failure: the handoff banner is NOT printed (the run really did fail)' \
    "$([[ ${do_midfail_out} == *'Tenant provisioned.'* ]] && echo claimed-success || echo failed)" 'failed'

  unset -f fake_do_http_ok

  # -- digitalocean idempotent reuse: an existing droplet (matched by tag +
  # exact name) is reused — the create endpoint (POST /droplets, no query,
  # no id in path) must never be called.
  export PROV_DO_CREATE_COUNT_FILE="${PROV_TMP}/do-create-count"
  printf '0' >"${PROV_DO_CREATE_COUNT_FILE}"
  fake_do_http_reuse() {
    _prov_parse_http_argv "$@"
    local body code
    case "${_url}" in
      *'?tag_name='*)
        body='{"droplets":[{"id":888,"name":"acme-do","status":"active","networks":{"v4":[{"ip_address":"198.51.100.9","type":"public"}]}}]}'
        code=200
        ;;
      *'/droplets/'*)
        body='{"droplet":{"id":888,"status":"active","networks":{"v4":[{"ip_address":"198.51.100.9","type":"public"}]}}}'
        code=200
        ;;
      *)
        printf '%s' "$(($(cat "${PROV_DO_CREATE_COUNT_FILE}") + 1))" >"${PROV_DO_CREATE_COUNT_FILE}"
        body='{"droplet":{"id":999,"status":"new","networks":{"v4":[]}}}'
        code=202
        ;;
    esac
    [[ -n ${_outfile} ]] && printf '%s' "${body}" >"${_outfile}"
    printf '%s' "${code}"
  }
  export -f fake_do_http_reuse

  reuse_out=$(DIGITALOCEAN_TOKEN=dummy-do-token FICUS_SETUP_HTTP_CMD=fake_do_http_reuse \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/digitalocean.yaml")
  expect_eq 'digitalocean idempotent reuse: SERVER_IP is the EXISTING droplet, not a new one' \
    "$(printf '%s\n' "${reuse_out}" | tail -n1)" 'SERVER_IP=198.51.100.9'
  expect_eq 'digitalocean idempotent reuse: create (POST /droplets) is never called' \
    "$(cat "${PROV_DO_CREATE_COUNT_FILE}")" '0'

  # The reuse path emits the early SERVER_IP too — a re-provision that adopts
  # an existing droplet and then fails mid-setup must still report the IP (the
  # control plane re-writes the same value; the write is idempotent).
  reuse_midfail_rc=0
  reuse_midfail_out=$(DIGITALOCEAN_TOKEN=dummy-do-token FICUS_SETUP_HTTP_CMD=fake_do_http_reuse \
    PROV_SSH_FAIL_MATCH=setup-host.sh \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/digitalocean.yaml" 2>/dev/null) || reuse_midfail_rc=$?
  expect_eq 'digitalocean reuse + mid-setup failure: provision.sh exits non-zero' \
    "$([[ ${reuse_midfail_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
  expect_eq 'digitalocean reuse + mid-setup failure: SERVER_IP of the EXISTING droplet was already printed' \
    "$(printf '%s\n' "${reuse_midfail_out}" | grep -c '^SERVER_IP=198\.51\.100\.9$' || true)" '1'

  unset -f fake_do_http_reuse
  unset PROV_DO_CREATE_COUNT_FILE

  # -- digitalocean VPC pinning + project assignment.
  #
  # vpc_uuid must be PASSED, not left to the region's default VPC: the default
  # is a console setting that can change without warning, and a droplet
  # outside the VPC cannot reach the shared Postgres cluster's private host —
  # the host every tenant DSN uses.
  #
  # project_id has no droplet-create field at all; it is a separate
  # POST /projects/<id>/resources call with the droplet's URN, made AFTER
  # create. It is cosmetic grouping, so it must never fail the provision and
  # orphan a paid droplet — see the 403 case below.
  export PROV_DO_CREATE_BODY_FILE="${PROV_TMP}/do-create-body"
  export PROV_DO_PROJECT_FILE="${PROV_TMP}/do-project-call"
  : >"${PROV_DO_CREATE_BODY_FILE}"
  : >"${PROV_DO_PROJECT_FILE}"

  # Like _prov_parse_http_argv, but KEEPS stdin (the POST body) so the request
  # payloads can be asserted on. PROJECT_CODE picks the project-call response.
  _fake_do_http_vpc_project() { # PROJECT_CODE ...ARGV
    local project_code=$1
    shift
    local _url='' _outfile='' _prev='' arg
    for arg in "$@"; do
      case "${_prev}" in
        -o) _outfile=${arg} ;;
      esac
      case "${arg}" in
        http*) _url=${arg} ;;
      esac
      _prev=${arg}
    done
    local sent_body
    sent_body=$(cat)

    local body code
    case "${_url}" in
      *'/projects/'*)
        printf '%s %s' "${_url}" "${sent_body}" >"${PROV_DO_PROJECT_FILE}"
        body='{"resources":[]}' code=${project_code}
        ;;
      *'?tag_name='*) body='{"droplets":[]}' code=200 ;;
      *'/droplets/'*)
        body='{"droplet":{"id":777,"status":"active","networks":{"v4":[{"ip_address":"198.51.100.9","type":"public"}]}}}'
        code=200
        ;;
      *)
        printf '%s' "${sent_body}" >"${PROV_DO_CREATE_BODY_FILE}"
        body='{"droplet":{"id":777,"status":"new","networks":{"v4":[]}}}' code=202
        ;;
    esac
    [[ -n ${_outfile} ]] && printf '%s' "${body}" >"${_outfile}"
    printf '%s' "${code}"
  }
  fake_do_http_project_ok() { _fake_do_http_vpc_project 201 "$@"; }
  fake_do_http_project_403() { _fake_do_http_vpc_project 403 "$@"; }
  export -f _fake_do_http_vpc_project fake_do_http_project_ok fake_do_http_project_403

  cat >"${PROV_TMP}/digitalocean-vpc.yaml" <<EOF
provision:
  provider: digitalocean
  name: acme-vpc
  account_key_path: ${PROV_TMP}/key
  digitalocean:
    size: s-1vcpu-2gb
    region: nyc3
    image: ubuntu-24-04-x64
    ssh_key_id: '12345'
    vpc_uuid: vpc-test-uuid
    project_id: proj-test-id
core:
  origin: https://acme-vpc.ficus.sh
source:
  mode: git-https
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
EOF

  vpc_out=$(DIGITALOCEAN_TOKEN=dummy-do-token FICUS_SETUP_HTTP_CMD=fake_do_http_project_ok \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/digitalocean-vpc.yaml")
  expect_eq 'digitalocean vpc: the create body pins vpc_uuid from config' \
    "$(jq -r '.vpc_uuid' <"${PROV_DO_CREATE_BODY_FILE}")" 'vpc-test-uuid'
  expect_eq 'digitalocean create: a new droplet is tagged ficus-tenant (only)' \
    "$(jq -c '.tags' <"${PROV_DO_CREATE_BODY_FILE}")" '["ficus-tenant"]'
  # (the recorded line is "<url> <body>", and the body is pretty-printed JSON
  # spanning several lines — hence head -1 before cutting the url off)
  expect_match 'digitalocean project: POST goes to /projects/<configured id>/resources' \
    "$(head -1 <"${PROV_DO_PROJECT_FILE}" | cut -d' ' -f1)" '/projects/proj-test-id/resources$'
  expect_eq 'digitalocean project: the body is the droplet URN' \
    "$(cut -d' ' -f2- <"${PROV_DO_PROJECT_FILE}" | jq -c .)" '{"resources":["do:droplet:777"]}'
  expect_eq 'digitalocean vpc/project: the provision still ends with SERVER_IP' \
    "$(printf '%s\n' "${vpc_out}" | tail -n1)" 'SERVER_IP=198.51.100.9'

  # The reachable failure state: droplet created, assignment refused. Losing a
  # cosmetic grouping must not fail the provision and orphan a paid droplet.
  : >"${PROV_DO_PROJECT_FILE}"
  proj_rc=0
  proj_out=$(DIGITALOCEAN_TOKEN=dummy-do-token FICUS_SETUP_HTTP_CMD=fake_do_http_project_403 \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/digitalocean-vpc.yaml" 2>"${PROV_TMP}/proj-err") || proj_rc=$?
  expect_eq 'digitalocean project assignment failure: provision.sh still exits 0' "${proj_rc}" '0'
  expect_eq 'digitalocean project assignment failure: SERVER_IP is still emitted' \
    "$(printf '%s\n' "${proj_out}" | tail -n1)" 'SERVER_IP=198.51.100.9'
  expect_match 'digitalocean project assignment failure: warns loudly instead of dying silently' \
    "$(cat "${PROV_TMP}/proj-err")" 'project'

  # Omitting both keys must leave the payload and the call sequence exactly as
  # they were — the toolkit is used outside the platform too.
  : >"${PROV_DO_CREATE_BODY_FILE}"
  : >"${PROV_DO_PROJECT_FILE}"
  DIGITALOCEAN_TOKEN=dummy-do-token FICUS_SETUP_HTTP_CMD=fake_do_http_project_ok \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/digitalocean.yaml" >/dev/null
  expect_eq 'digitalocean without vpc_uuid: no vpc_uuid key in the create body' \
    "$(jq -r 'has("vpc_uuid")' <"${PROV_DO_CREATE_BODY_FILE}")" 'false'
  expect_eq 'digitalocean without project_id: no project assignment call is made' \
    "$(cat "${PROV_DO_PROJECT_FILE}")" ''

  unset -f _fake_do_http_vpc_project fake_do_http_project_ok fake_do_http_project_403
  unset PROV_DO_CREATE_BODY_FILE PROV_DO_PROJECT_FILE

  # -- digitalocean ordered fallback: a capacity-shaped 422 on the PRIMARY
  # size/region advances to fallback #1 (config order), which succeeds.
  export PROV_DO_ATTEMPT_FILE="${PROV_TMP}/do-fallback-attempts"
  printf '0' >"${PROV_DO_ATTEMPT_FILE}"
  fake_do_http_capacity_fallback() {
    _prov_parse_http_argv "$@"
    local body code n
    case "${_url}" in
      *'?tag_name='*) body='{"droplets":[]}' code=200 ;;
      *'/droplets/'*)
        body='{"droplet":{"id":321,"status":"active","networks":{"v4":[{"ip_address":"203.0.113.50","type":"public"}]}}}'
        code=200
        ;;
      *)
        n=$(($(cat "${PROV_DO_ATTEMPT_FILE}") + 1))
        printf '%s' "${n}" >"${PROV_DO_ATTEMPT_FILE}"
        if ((n == 1)); then
          body='{"message":"The size s-1vcpu-2gb is not available in region nyc3 at this time."}'
          code=422
        else
          body='{"droplet":{"id":321,"status":"new","networks":{"v4":[]}}}'
          code=202
        fi
        ;;
    esac
    [[ -n ${_outfile} ]] && printf '%s' "${body}" >"${_outfile}"
    printf '%s' "${code}"
  }
  export -f fake_do_http_capacity_fallback

  fb_out=$(DIGITALOCEAN_TOKEN=dummy-do-token FICUS_SETUP_HTTP_CMD=fake_do_http_capacity_fallback \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/digitalocean-fallback.yaml")
  expect_eq 'digitalocean fallback: capacity error on the primary advances to fallback #1, which succeeds' \
    "$(printf '%s\n' "${fb_out}" | tail -n1)" 'SERVER_IP=203.0.113.50'
  expect_eq 'digitalocean fallback: exactly 2 create attempts (primary capacity-failed, fallback #1 succeeded)' \
    "$(cat "${PROV_DO_ATTEMPT_FILE}")" '2'

  unset -f fake_do_http_capacity_fallback
  unset PROV_DO_ATTEMPT_FILE

  # -- digitalocean ordered fallback: a 401 (bad auth) on the primary must
  # NOT burn through fallbacks — it dies immediately, on the first attempt.
  export PROV_DO_ATTEMPT_FILE="${PROV_TMP}/do-401-attempts"
  printf '0' >"${PROV_DO_ATTEMPT_FILE}"
  fake_do_http_401() {
    _prov_parse_http_argv "$@"
    local body code
    case "${_url}" in
      *'?tag_name='*) body='{"droplets":[]}' code=200 ;;
      *'/droplets/'*) body='{"droplet":{"id":1,"status":"active","networks":{"v4":[{"ip_address":"203.0.113.51","type":"public"}]}}}' code=200 ;;
      *)
        printf '%s' "$(($(cat "${PROV_DO_ATTEMPT_FILE}") + 1))" >"${PROV_DO_ATTEMPT_FILE}"
        body='{"id":"unauthorized","message":"Unable to authenticate you."}'
        code=401
        ;;
    esac
    [[ -n ${_outfile} ]] && printf '%s' "${body}" >"${_outfile}"
    printf '%s' "${code}"
  }
  export -f fake_do_http_401

  do401_rc=0
  do401_err=$(DIGITALOCEAN_TOKEN=dummy-do-token FICUS_SETUP_HTTP_CMD=fake_do_http_401 \
    timeout 20 bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/digitalocean-fallback.yaml" 2>&1 >/dev/null) || do401_rc=$?
  expect_eq 'digitalocean fallback: a 401 exits non-zero' "$([[ ${do401_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
  expect_eq 'digitalocean fallback: a 401 does NOT burn through fallbacks — only ONE create attempt is made' \
    "$(cat "${PROV_DO_ATTEMPT_FILE}")" '1'
  expect_match 'digitalocean fallback: 401 die message is visible' "${do401_err}" 'HTTP 401'

  unset -f fake_do_http_401
  unset PROV_DO_ATTEMPT_FILE

  # -- digitalocean terminal state: a droplet landing in 'archive' (DO's
  # "gone" state) fails fast, well under the 300s poll timeout, with a
  # visible message naming the observed status.
  fake_do_http_terminal() {
    _prov_parse_http_argv "$@"
    local body code
    case "${_url}" in
      *'?tag_name='*) body='{"droplets":[]}' code=200 ;;
      *'/droplets/'*) body='{"droplet":{"id":404,"status":"archive","networks":{"v4":[]}}}' code=200 ;;
      *) body='{"droplet":{"id":404,"status":"new","networks":{"v4":[]}}}' code=202 ;;
    esac
    [[ -n ${_outfile} ]] && printf '%s' "${body}" >"${_outfile}"
    printf '%s' "${code}"
  }
  export -f fake_do_http_terminal

  do_terminal_rc=0
  do_terminal_start=$(date +%s)
  do_terminal_err=$(DIGITALOCEAN_TOKEN=dummy-do-token FICUS_SETUP_HTTP_CMD=fake_do_http_terminal \
    timeout 20 bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/digitalocean.yaml" 2>&1 >/dev/null) || do_terminal_rc=$?
  do_terminal_elapsed=$(($(date +%s) - do_terminal_start))
  expect_eq 'digitalocean terminal state: provision.sh exits non-zero' \
    "$([[ ${do_terminal_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
  expect_eq 'digitalocean terminal state: fails fast, well under the 300s poll timeout' \
    "$([[ ${do_terminal_elapsed} -lt 60 ]] && echo fast || echo slow)" 'fast'
  expect_match 'digitalocean terminal state: die message names the observed status, not swallowed' \
    "${do_terminal_err}" "terminal state 'archive'"

  # -- database.ca_path: the shared managed Postgres cluster's CA, delivered
  # to the tenant VM over the SAME scp path as the Cloudflare origin
  # certificate. Tenant DSNs use sslmode=verify-full, which has no fallback:
  # if this file does not arrive at the path the DSN's `sslrootcert` names,
  # every connection on that tenant fails outright. So the checks belong
  # BEFORE the droplet is created and paid for, exactly like the origin cert's
  # (698de62f).
  printf -- '-----BEGIN CERTIFICATE-----\nfake-do-cluster-ca\n-----END CERTIFICATE-----\n' >"${PROV_TMP}/db-ca.crt"

  cat >"${PROV_TMP}/exe-dbca.yaml" <<EOF
provision:
  provider: exe
  name: acme
  account_key_path: ${PROV_TMP}/key
core:
  origin: https://acme.exe.xyz:3000
source:
  mode: git-https
database:
  mode: external
  ca_path: ${PROV_TMP}/db-ca.crt
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
EOF

  mkdir -p "${PROV_TMP}/scp-capture"
  PROV_SCP_CAPTURE="${PROV_TMP}/scp-capture" \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/exe-dbca.yaml" >/dev/null
  expect_match 'database CA: pushed to the VM alongside the other key material' \
    "$(cat "${PROV_TMP}/scp-capture/log")" '/home/exedev/ficus-setup/keys/database_ca\.pem'
  # The path in the config the VM receives must be the VM's path, not this
  # machine's — same rewrite the origin cert/key get.
  expect_eq 'database CA: the pushed config points at the CA on the VM, not on the control machine' \
    "$(yq '.database.ca_path' "${PROV_TMP}/scp-capture/ficus-setup.yaml")" \
    '/home/exedev/ficus-setup/keys/database_ca.pem'
  # Not a secret (it is a public certificate) — but it is still a real file
  # whose CONTENTS have to arrive intact.
  expect_match 'database CA: the certificate itself is what gets copied' \
    "$(cat "${PROV_TMP}/scp-capture/database_ca.pem")" 'fake-do-cluster-ca'

  # External mode must plan the PGDG postgresql-client install: the nightly
  # backup timer needs pg_dump, and its major must cover the managed
  # cluster's (Ubuntu 24.04 ships v16; the live cluster runs v18 — the first
  # real backup fired with no pg_dump at all, and even the distro package
  # would have failed on major). Asserted via setup-host.sh --dry-run, which
  # exits while printing the plan, before any phase can touch the host.
  # `|| true`: a die inside $() under set -e would otherwise abort the whole
  # suite with no summary line — observed; the expect_match then reports the
  # error output instead.
  cat >"${PROV_TMP}/sh-external.yaml" <<EOF
core:
  origin: https://acme.example:3000
source:
  mode: git-https
  repo: https://github.com/example/ficus.git
database:
  mode: external
  ca_path: ${PROV_TMP}/db-ca.crt
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
  model: gpt-5
EOF
  sh_dry_out=$(FICUS_SETUP_DATABASE_DSN='postgres://u:p@db.example:25060/t?sslmode=verify-full' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${PROV_TMP}/sh-external.yaml" --dry-run 2>&1) || true
  expect_match 'setup-host dry-run (external db): plans the PGDG pg_dump install' \
    "${sh_dry_out}" 'pg_dump via PGDG postgresql-client'

  # source.mode=artifact: the dry run must plan acquire → stage → activate
  # instead of the clone/build/db:migrate plan, and must NEVER print the
  # FICUS_ARTIFACT_* URL VALUES — only the env var names — since they are
  # presigned GET credentials borne by the environment.
  cat >"${PROV_TMP}/sh-artifact.yaml" <<EOF
core:
  origin: https://acme.example:3000
  run_user: ficus
source:
  mode: artifact
  repo: https://github.com/example/ficus.git
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
  model: gpt-5
EOF
  sh_artifact_dry_out=$(FICUS_ARTIFACT_TARBALL_URL='https://example.test/tarball?sig=ZZZ-SECRET-VALUE-ZZZ' \
    FICUS_ARTIFACT_MANIFEST_URL='https://example.test/manifest.json' \
    FICUS_ARTIFACT_SIG_URL='https://example.test/manifest.sig' \
    FICUS_ARTIFACT_PUBKEY_B64='ZZZ-PUBKEY-B64-ZZZ' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${PROV_TMP}/sh-artifact.yaml" --dry-run 2>&1) || true
  expect_match 'setup-host dry-run (artifact mode): plans acquire/stage, naming the env vars' \
    "${sh_artifact_dry_out}" 'FICUS_ARTIFACT_TARBALL_URL'
  expect_eq 'setup-host dry-run (artifact mode): the secret URL VALUE never reaches the plan' \
    "$(grep -c 'ZZZ-SECRET-VALUE-ZZZ' <<<"${sh_artifact_dry_out}" || true)" '0'

  # core.run_user naming an account that does not exist yet: the dry run
  # plans creating it (the home predicted at parse time, mutation-free)
  # instead of dying.
  cat >"${PROV_TMP}/sh-run-user.yaml" <<EOF
core:
  origin: https://acme.example:3000
  run_user: ficus-dry-run-svc
source:
  mode: artifact
  repo: https://github.com/example/ficus.git
runtime:
  sandbox: docker-sysbox
ai:
  provider: openai-codex
  model: gpt-5
EOF
  sh_run_user_out=$(FICUS_ARTIFACT_TARBALL_URL='https://example.test/t' FICUS_ARTIFACT_MANIFEST_URL='https://example.test/m' \
    FICUS_ARTIFACT_SIG_URL='https://example.test/s' FICUS_ARTIFACT_PUBKEY_B64='k' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${PROV_TMP}/sh-run-user.yaml" --dry-run 2>&1) || true
  expect_match 'setup-host dry-run: a missing core.run_user is planned for creation, with its groups' \
    "${sh_run_user_out}" 'create system user ficus-dry-run-svc \(home /home/ficus-dry-run-svc, shell /usr/sbin/nologin, groups systemd-journal,docker\)'
  expect_not_match 'setup-host dry-run: a missing core.run_user no longer stops the plan' \
    "${sh_run_user_out}" 'does not exist|could not resolve core.run_user'
  expect_eq 'setup-host dry-run: the missing user is never created by a dry run' \
    "$(id -u ficus-dry-run-svc >/dev/null 2>&1 && echo created || echo absent)" 'absent'
  # fail2ban is opt-in: an artifact (hosted) config without host.fail2ban plans none.
  expect_not_match 'setup-host dry-run: an artifact config plans no fail2ban by default' \
    "${sh_run_user_out}" 'fail2ban'
  printf 'host:\n  fail2ban: true\n' >>"${PROV_TMP}/sh-run-user.yaml"
  sh_f2b_out=$(FICUS_ARTIFACT_TARBALL_URL='https://example.test/t' FICUS_ARTIFACT_MANIFEST_URL='https://example.test/m' \
    FICUS_ARTIFACT_SIG_URL='https://example.test/s' FICUS_ARTIFACT_PUBKEY_B64='k' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${PROV_TMP}/sh-run-user.yaml" --dry-run 2>&1) || true
  expect_match 'setup-host dry-run: host.fail2ban: true plans the sshd jail' \
    "${sh_f2b_out}" 'ensure: fail2ban \(apt\) with the sshd jail'
  expect_match 'setup-host dry-run (artifact mode): the build phase is a no-op' \
    "${sh_artifact_dry_out}" 'nothing to build'
  expect_match 'setup-host dry-run (artifact mode): the migrate phase defers to activation' \
    "${sh_artifact_dry_out}" 'migrations run inside artifact_activate'
  expect_match 'setup-host dry-run (artifact mode): the services phase plans artifact_activate' \
    "${sh_artifact_dry_out}" 'artifact_activate'

  # A PARTIAL artifact input set must die naming what is missing — never
  # silently fall back to a source build.
  sh_artifact_partial_err=$(FICUS_ARTIFACT_TARBALL_URL='https://example.test/tarball' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${PROV_TMP}/sh-artifact.yaml" --dry-run 2>&1) || true
  expect_match 'setup-host dry-run (artifact mode, partial env): dies, refusing to fall back to a source build' \
    "${sh_artifact_partial_err}" 'artifact inputs are incomplete'
  expect_match 'setup-host dry-run (artifact mode, partial env): names a missing var' \
    "${sh_artifact_partial_err}" 'FICUS_ARTIFACT_MANIFEST_URL'

  # runtime.sandbox is REQUIRED and explicit: there is no default and no
  # auto-detection anywhere in the stack (the core refuses to start without
  # FICUS_SANDBOX_RUNTIME), so an unset value must die instead of silently
  # installing `vm`, and the retired spellings must die naming the five values.
  cat >"${PROV_TMP}/sh-no-sandbox.yaml" <<EOF
core:
  origin: https://acme.example:3000
source:
  mode: git-https
  repo: https://github.com/example/ficus.git
ai:
  provider: openai-codex
  model: gpt-5
EOF
  sh_no_sandbox_err=$(bash "${SCRIPT_DIR}/setup-host.sh" --config "${PROV_TMP}/sh-no-sandbox.yaml" --dry-run 2>&1) || true
  expect_match 'setup-host: an unset runtime.sandbox dies instead of defaulting to vm' \
    "${sh_no_sandbox_err}" 'runtime.sandbox is required'
  expect_match 'setup-host: the unset-runtime error names all five values' \
    "${sh_no_sandbox_err}" 'docker-sysbox, docker-socket, k8s, vm, host'

  cat >"${PROV_TMP}/sh-legacy-sandbox.yaml" <<EOF
core:
  origin: https://acme.example:3000
source:
  mode: git-https
  repo: https://github.com/example/ficus.git
runtime:
  sandbox: docker
ai:
  provider: openai-codex
  model: gpt-5
EOF
  sh_legacy_sandbox_err=$(bash "${SCRIPT_DIR}/setup-host.sh" --config "${PROV_TMP}/sh-legacy-sandbox.yaml" --dry-run 2>&1) || true

  # A yaml value with stray whitespace is a typo, not a sixth runtime: it must
  # be ACCEPTED (the trim happens where the value is read, so the rendered .env
  # gets `vm`, not ` vm ` — which would pass the core's trimming boot guard and
  # then fail every isVmRuntime() comparison).
  cat >"${PROV_TMP}/sh-padded-sandbox.yaml" <<EOF
core:
  origin: https://acme.example:3000
source:
  mode: git-https
  repo: https://github.com/example/ficus.git
runtime:
  sandbox: '  vm  '
ai:
  provider: openai-codex
  model: gpt-5
EOF
  sh_padded_out=$(bash "${SCRIPT_DIR}/setup-host.sh" --config "${PROV_TMP}/sh-padded-sandbox.yaml" --dry-run 2>&1) || true
  expect_eq 'setup-host: a whitespace-padded runtime.sandbox is accepted, not rejected' \
    "$([[ ${sh_padded_out} == *'runtime.sandbox must be one of'* ]] && echo rejected || echo accepted)" 'accepted'
  # The load-bearing half: the value must reach the rendered .env TRIMMED.
  # Validating a trimmed copy while writing the padded original is exactly the
  # failure this guards — ` vm ` passes the core's (trimming) boot guard and
  # then matches no isVmRuntime() comparison.
  expect_eq 'setup-host: the padded value lands trimmed in the rendered .env' \
    "$(printf '%s\n' "${sh_padded_out}" | sed -n 's/.*FICUS_SANDBOX_RUNTIME=//p' | tail -1)" 'vm'
  # Core logs at debug when neither LOG_LEVEL nor NODE_ENV=production is set,
  # and the units set neither: the rendered .env must default to info.
  expect_eq 'setup-host: the rendered .env defaults LOG_LEVEL to info' \
    "$(printf '%s\n' "${sh_padded_out}" | grep -c '^ *| LOG_LEVEL=info$' || true)" '1'
  # core.env.LOG_LEVEL replaces the default instead of adding a second line.
  cat >"${PROV_TMP}/sh-log-level.yaml" <<EOF
core:
  origin: https://acme.example:3000
  env:
    LOG_LEVEL: debug
source:
  mode: git-https
  repo: https://github.com/example/ficus.git
runtime:
  sandbox: vm
ai:
  provider: openai-codex
  model: gpt-5
EOF
  sh_log_level_out=$(bash "${SCRIPT_DIR}/setup-host.sh" --config "${PROV_TMP}/sh-log-level.yaml" --dry-run 2>&1) || true
  expect_eq 'setup-host: core.env.LOG_LEVEL replaces the default (exactly one LOG_LEVEL line)' \
    "$(printf '%s\n' "${sh_log_level_out}" | grep -E '^ *\| LOG_LEVEL=' | sed 's/^ *| //')" 'LOG_LEVEL=debug'
  expect_match 'setup-host: the retired `docker` spelling dies naming the five values' \
    "${sh_legacy_sandbox_err}" "runtime.sandbox must be one of docker-sysbox, docker-socket, k8s, vm, host \(got 'docker'\)"

  # provision.sh and seed.sh carry the same requirement (they read the same key
  # for their own decisions and must not invent a default either).
  for required_caller in provision.sh seed.sh; do
    expect_eq "${required_caller} reads runtime.sandbox with no default" \
      "$(grep -c "cfg_get '.runtime.sandbox')" "${SCRIPT_DIR}/${required_caller}" || true)" '1'
    expect_eq "${required_caller} validates it through lib.sh's shared helper" \
      "$(grep -c 'require_sandbox_runtime "\${RT_SANDBOX}"' "${SCRIPT_DIR}/${required_caller}" || true)" '1'
  done

  cat >"${PROV_TMP}/exe-dbca-missing.yaml" <<EOF
provision:
  provider: exe
  name: acme
  account_key_path: ${PROV_TMP}/key
core:
  origin: https://acme.exe.xyz:3000
source:
  mode: git-https
database:
  mode: external
  ca_path: ${PROV_TMP}/does-not-exist.crt
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
EOF
  dbca_missing_rc=0
  dbca_missing_err=$(bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/exe-dbca-missing.yaml" 2>&1 >/dev/null) ||
    dbca_missing_rc=$?
  expect_eq 'database CA: a missing certificate fails BEFORE any VM is created' \
    "$([[ ${dbca_missing_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
  expect_match 'database CA: the missing-file message names the config key' \
    "${dbca_missing_err}" 'database.ca_path'

  # READABILITY, not just existence — the control plane runs as an
  # unprivileged service user, so a root-owned 0600 CA would otherwise fail
  # with an opaque `scp: Permission denied` after the droplet exists.
  cp "${PROV_TMP}/db-ca.crt" "${PROV_TMP}/db-ca-unreadable.crt"
  chmod 000 "${PROV_TMP}/db-ca-unreadable.crt"
  if [[ -r ${PROV_TMP}/db-ca-unreadable.crt ]]; then
    # Running as root (or on a filesystem that ignores the mode): the
    # distinction this case exists to prove is unobservable here.
    log_warn 'skipping the unreadable-CA case — this user can read a 0000 file'
  else
    cat >"${PROV_TMP}/exe-dbca-unreadable.yaml" <<EOF
provision:
  provider: exe
  name: acme
  account_key_path: ${PROV_TMP}/key
core:
  origin: https://acme.exe.xyz:3000
source:
  mode: git-https
database:
  mode: external
  ca_path: ${PROV_TMP}/db-ca-unreadable.crt
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
EOF
    dbca_perm_rc=0
    dbca_perm_err=$(bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/exe-dbca-unreadable.yaml" 2>&1 >/dev/null) ||
      dbca_perm_rc=$?
    expect_eq 'database CA: an unreadable certificate fails BEFORE any VM is created' \
      "$([[ ${dbca_perm_rc} -ne 0 ]] && echo nonzero || echo zero)" 'nonzero'
    expect_match 'database CA: the permission message is actionable' \
      "${dbca_perm_err}" 'not readable'
  fi
  chmod 644 "${PROV_TMP}/db-ca-unreadable.crt"

  # -- source.mode=artifact forwards the four FICUS_ARTIFACT_* presigned-URL
  # values (and never GH_TOKEN — artifact mode never clones from GitHub);
  # source.mode=git-https is the mirror image (GH_TOKEN, none of the four).
  # Both are asserted against the CONTENT of the secrets.env actually pushed
  # to the VM (via PROV_SCP_CAPTURE, same mechanism as the database CA case
  # above), not just against provision.sh's source — a real run is what
  # proves FORWARD_ENVS assembly and the push loop agree.
  cat >"${PROV_TMP}/artifact-mode.yaml" <<EOF
provision:
  provider: exe
  name: acme
  account_key_path: ${PROV_TMP}/key
core:
  origin: https://acme.exe.xyz:3000
source:
  mode: artifact
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
EOF

  mkdir -p "${PROV_TMP}/scp-capture-artifact"
  PROV_SCP_CAPTURE="${PROV_TMP}/scp-capture-artifact" \
    GH_TOKEN='ZZZ-SHOULD-NOT-FORWARD-ZZZ' \
    FICUS_ARTIFACT_TARBALL_URL='https://example.test/tarball?sig=ZZZ' \
    FICUS_ARTIFACT_MANIFEST_URL='https://example.test/manifest.json' \
    FICUS_ARTIFACT_SIG_URL='https://example.test/manifest.sig' \
    FICUS_ARTIFACT_PUBKEY_B64='ZZZ-PUBKEY-B64-ZZZ' \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/artifact-mode.yaml" >/dev/null
  artifact_secrets=$(cat "${PROV_TMP}/scp-capture-artifact/secrets.env" 2>/dev/null || true)
  for artifact_env_name in FICUS_ARTIFACT_TARBALL_URL FICUS_ARTIFACT_MANIFEST_URL FICUS_ARTIFACT_SIG_URL FICUS_ARTIFACT_PUBKEY_B64; do
    expect_eq "source.mode=artifact: secrets.env forwards ${artifact_env_name}" \
      "$(grep -c "^${artifact_env_name}=" <<<"${artifact_secrets}" || true)" '1'
  done
  expect_eq 'source.mode=artifact: secrets.env does NOT forward GH_TOKEN' \
    "$(grep -c '^GH_TOKEN=' <<<"${artifact_secrets}" || true)" '0'

  mkdir -p "${PROV_TMP}/scp-capture-githttps"
  PROV_SCP_CAPTURE="${PROV_TMP}/scp-capture-githttps" \
    GH_TOKEN='ZZZ-GH-TOKEN-ZZZ' \
    FICUS_ARTIFACT_TARBALL_URL='https://example.test/tarball?sig=ZZZ' \
    FICUS_ARTIFACT_MANIFEST_URL='https://example.test/manifest.json' \
    FICUS_ARTIFACT_SIG_URL='https://example.test/manifest.sig' \
    FICUS_ARTIFACT_PUBKEY_B64='ZZZ-PUBKEY-B64-ZZZ' \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/exe.yaml" >/dev/null
  githttps_secrets=$(cat "${PROV_TMP}/scp-capture-githttps/secrets.env" 2>/dev/null || true)
  expect_eq 'source.mode=git-https: secrets.env still forwards GH_TOKEN' \
    "$(grep -c '^GH_TOKEN=' <<<"${githttps_secrets}" || true)" '1'
  for artifact_env_name in FICUS_ARTIFACT_TARBALL_URL FICUS_ARTIFACT_MANIFEST_URL FICUS_ARTIFACT_SIG_URL FICUS_ARTIFACT_PUBKEY_B64; do
    expect_eq "source.mode=git-https: secrets.env does NOT forward ${artifact_env_name}" \
      "$(grep -c "^${artifact_env_name}=" <<<"${githttps_secrets}" || true)" '0'
  done

  # -- SSH host keys: every provider path pins a key obtained out of band, or
  # fails closed. Fakes only: no provider API, no keyscan of a real host.
  ssh-keygen -q -t ed25519 -N '' -f "${PROV_TMP}/other_host_key" </dev/null
  PROV_OTHER_FP=$(ssh-keygen -E sha256 -lf "${PROV_TMP}/other_host_key.pub" | awk '{ print $2 }')

  # hcloud fake that records the create body. PROV_HZ_LIST is the list
  # response (default: no server, so it creates); polls return id 901 running
  # at 203.0.113.77.
  fake_hcloud_http_hostkey() {
    local _url='' _outfile='' _prev='' arg body code in
    for arg in "$@"; do
      if [[ ${_prev} == -o ]]; then _outfile=${arg}; fi
      if [[ ${arg} == http* ]]; then _url=${arg}; fi
      _prev=${arg}
    done
    in=$(cat)
    case "${_url}" in
      *'?name='*) body=${PROV_HZ_LIST:-'{"servers":[]}'} code=200 ;;
      *'/servers/'*) body='{"server":{"id":901,"status":"running","public_net":{"ipv4":{"ip":"203.0.113.77"}}}}' code=200 ;;
      *)
        printf '%s' "${in}" >"${PROV_HZ_POST}"
        body='{"server":{"id":901,"status":"initializing","public_net":{"ipv4":null}}}' code=201
        ;;
    esac
    printf '%s' "${body}" >"${_outfile}"
    printf '%s' "${code}"
  }
  export -f fake_hcloud_http_hostkey
  prov_hz_reuse_list() { # ID
    printf '{"servers":[{"id":%s,"status":"running","public_net":{"ipv4":{"ip":"203.0.113.77"}}}]}' "$1"
  }

  # Fresh hetzner server: the key is generated here and handed over in
  # cloud-init user_data — no scan, no prompt, no fingerprint needed.
  HKP=${PROV_TMP}/hk-create
  mkdir -p "${HKP}/ssh" "${HKP}/scp"
  hkp_rc=0
  hkp_out=$(PROV_SSH_CAPTURE="${HKP}/ssh" PROV_SCP_CAPTURE="${HKP}/scp" PROV_HZ_POST="${HKP}/post.json" \
    PROV_KEYSCAN_LOG="${HKP}/keyscan.log" FICUS_SETUP_HOST_KEY_FINGERPRINT='' \
    HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_hostkey \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner.yaml" </dev/null 2>&1) || hkp_rc=$?
  expect_eq 'host keys, hetzner create: succeeds non-interactively with no fingerprint supplied' "${hkp_rc}" '0'
  hkp_ud=$(jq -r '.user_data // empty' "${HKP}/post.json")
  expect_eq 'host keys, hetzner create: user_data is cloud-config' "$(head -n1 <<<"${hkp_ud}")" '#cloud-config'
  hkp_pub=$(yq '.ssh_keys.ed25519_public' <<<"${hkp_ud}")
  expect_match 'host keys, hetzner create: user_data installs an ed25519 host key' "${hkp_pub}" '^ssh-ed25519 [A-Za-z0-9+/=]+$'
  # No ca-certificates: every Ubuntu image ships it, and naming it makes apt
  # UPGRADE it on first boot (~18 s of update-ca-certificates on a droplet).
  expect_eq 'first boot, hetzner create: user_data installs the source tools (git-https), and does not upgrade ca-certificates' \
    "$(yq -o=json -I=0 '.packages' <<<"${hkp_ud}")" '["git","curl","jq","openssl","unzip"]'
  (umask 077 && yq '.ssh_keys.ed25519_private' <<<"${hkp_ud}" >"${HKP}/priv")
  expect_eq 'host keys, hetzner create: user_data private key matches its public key' \
    "$(ssh-keygen -y -f "${HKP}/priv" | awk '{ print $1 " " $2 }')" "${hkp_pub}"
  expect_eq 'host keys, hetzner create: the key is saved by provider and server id' \
    "$(cat "${PROV_TMP}/state/host-keys/hetzner-901.pub")" "${hkp_pub}"
  expect_eq 'host keys, hetzner create: the saved pin holds no private key' \
    "$(grep -c PRIVATE "${PROV_TMP}/state/host-keys/hetzner-901.pub" || true)" '0'
  expect_eq 'host keys, hetzner create: the private key is never logged' \
    "$(grep -c 'PRIVATE KEY' <<<"${hkp_out}" || true)" '0'
  expect_eq 'host keys, hetzner create: ssh knows exactly that key for the server IP' \
    "$(sort -u "${HKP}/ssh/known_hosts")" "203.0.113.77 ${hkp_pub}"
  expect_eq 'host keys, hetzner create: ssh-keyscan is never used' "$([[ -e ${HKP}/keyscan.log ]] && echo scanned || echo not-scanned)" 'not-scanned'
  expect_eq 'host keys, hetzner create: every ssh call checks strictly against only the pin' \
    "$(grep -vc 'StrictHostKeyChecking=yes .*GlobalKnownHostsFile=/dev/null' "${HKP}/ssh/argv" || true)" '0'
  expect_eq 'host keys, hetzner create: github_known_hosts is pushed with the toolkit' \
    "$(grep -c "${SCRIPT_DIR}/github_known_hosts .*:/root/ficus-setup/$" "${HKP}/scp/log" || true)" '1'

  # Re-run reusing that server: the saved pin, still no scan.
  HKP=${PROV_TMP}/hk-reuse
  mkdir -p "${HKP}/ssh"
  hkp_rc=0
  PROV_SSH_CAPTURE="${HKP}/ssh" PROV_HZ_POST="${HKP}/post.json" PROV_HZ_LIST=$(prov_hz_reuse_list 901) \
    PROV_KEYSCAN_LOG="${HKP}/keyscan.log" FICUS_SETUP_HOST_KEY_FINGERPRINT='' \
    HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_hostkey \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner.yaml" </dev/null >/dev/null 2>&1 || hkp_rc=$?
  expect_eq 'host keys, hetzner reuse with a saved pin: succeeds' "${hkp_rc}" '0'
  expect_eq 'host keys, hetzner reuse with a saved pin: pins the saved key' \
    "$(sort -u "${HKP}/ssh/known_hosts")" "203.0.113.77 ${hkp_pub}"
  expect_eq 'host keys, hetzner reuse with a saved pin: no scan, no create' \
    "$([[ -e ${HKP}/keyscan.log || -e ${HKP}/post.json ]] && echo touched || echo untouched)" 'untouched'

  # A reused server this machine holds no key for: fails closed.
  HKP=${PROV_TMP}/hk-unpinned
  mkdir -p "${HKP}/ssh"
  hkp_rc=0
  hkp_out=$(PROV_SSH_CAPTURE="${HKP}/ssh" PROV_HZ_POST="${HKP}/post.json" PROV_HZ_LIST=$(prov_hz_reuse_list 902) \
    FICUS_SETUP_HOST_KEY_FINGERPRINT='' \
    HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_hostkey \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner.yaml" </dev/null 2>&1) || hkp_rc=$?
  expect_eq 'host keys, unpinned reuse, non-interactive, no fingerprint: refuses' "${hkp_rc}" '1'
  expect_has 'host keys, unpinned reuse: the refusal shows the scanned fingerprint' "${hkp_out}" "${PROV_TEST_HOST_FP}"
  expect_match 'host keys, unpinned reuse: the refusal names --host-key-fingerprint' "${hkp_out}" '--host-key-fingerprint'
  expect_eq 'host keys, unpinned reuse: no ssh connection is attempted' \
    "$([[ -e ${HKP}/ssh/argv ]] && echo connected || echo not-connected)" 'not-connected'
  expect_eq 'host keys, unpinned reuse: nothing is saved' \
    "$([[ -e ${PROV_TMP}/state/host-keys/hetzner-902.pub ]] && echo saved || echo not-saved)" 'not-saved'

  hkp_rc=0
  hkp_out=$(PROV_SSH_CAPTURE="${HKP}/ssh" PROV_HZ_POST="${HKP}/post.json" PROV_HZ_LIST=$(prov_hz_reuse_list 902) \
    FICUS_SETUP_HOST_KEY_FINGERPRINT='' \
    HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_hostkey \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner.yaml" --host-key-fingerprint "${PROV_OTHER_FP}" </dev/null 2>&1) || hkp_rc=$?
  expect_eq 'host keys, unpinned reuse, wrong --host-key-fingerprint: refuses' "${hkp_rc}" '1'
  expect_match 'host keys, unpinned reuse, wrong fingerprint: says the host does not offer it' "${hkp_out}" 'offers no host key with fingerprint'
  expect_eq 'host keys, unpinned reuse, wrong fingerprint: no ssh connection is attempted' \
    "$([[ -e ${HKP}/ssh/argv ]] && echo connected || echo not-connected)" 'not-connected'

  hkp_rc=0
  PROV_SSH_CAPTURE="${HKP}/ssh" PROV_HZ_POST="${HKP}/post.json" PROV_HZ_LIST=$(prov_hz_reuse_list 902) \
    FICUS_SETUP_HOST_KEY_FINGERPRINT='' \
    HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_hostkey \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner.yaml" --host-key-fingerprint "${PROV_TEST_HOST_FP#SHA256:}" \
    </dev/null >/dev/null 2>&1 || hkp_rc=$?
  expect_eq 'host keys, unpinned reuse, verified --host-key-fingerprint: succeeds' "${hkp_rc}" '0'
  expect_eq 'host keys, unpinned reuse, verified fingerprint: pins the matching scanned key' \
    "$(sort -u "${HKP}/ssh/known_hosts")" "203.0.113.77 ${PROV_TEST_HOST_KEY}"
  expect_eq 'host keys, unpinned reuse, verified fingerprint: saved for the next run' \
    "$(cat "${PROV_TMP}/state/host-keys/hetzner-902.pub")" "${PROV_TEST_HOST_KEY}"

  # An unwritable pin directory stops the run before any server is created.
  HKP=${PROV_TMP}/hk-nostate
  mkdir -p "${HKP}"
  : >"${HKP}/not-a-dir"
  hkp_rc=0
  hkp_out=$(PROV_HZ_POST="${HKP}/post.json" FICUS_SETUP_STATE_DIR="${HKP}/not-a-dir/state" \
    HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_hostkey \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner.yaml" </dev/null 2>&1) || hkp_rc=$?
  expect_eq 'host keys, unwritable pin directory: refused' "${hkp_rc}" '1'
  expect_has 'host keys, unwritable pin directory: names FICUS_SETUP_STATE_DIR' "${hkp_out}" 'FICUS_SETUP_STATE_DIR'
  expect_eq 'host keys, unwritable pin directory: refused before any server is created' \
    "$([[ -e ${HKP}/post.json ]] && echo created || echo not-created)" 'not-created'

  # DigitalOcean create: same cloud-init hand-over.
  fake_do_http_hostkey() {
    local _url='' _outfile='' _prev='' arg body code in
    for arg in "$@"; do
      if [[ ${_prev} == -o ]]; then _outfile=${arg}; fi
      if [[ ${arg} == http* ]]; then _url=${arg}; fi
      _prev=${arg}
    done
    in=$(cat)
    case "${_url}" in
      *'?tag_name='*) body='{"droplets":[]}' code=200 ;;
      *'/droplets/'*) body='{"droplet":{"id":778,"status":"active","networks":{"v4":[{"ip_address":"198.51.100.10","type":"public"}]}}}' code=200 ;;
      *)
        printf '%s' "${in}" >"${PROV_DO_POST}"
        body='{"droplet":{"id":778,"status":"new","networks":{"v4":[]}}}' code=202
        ;;
    esac
    printf '%s' "${body}" >"${_outfile}"
    printf '%s' "${code}"
  }
  export -f fake_do_http_hostkey
  HKP=${PROV_TMP}/hk-do
  mkdir -p "${HKP}/ssh"
  hkp_rc=0
  PROV_SSH_CAPTURE="${HKP}/ssh" PROV_DO_POST="${HKP}/post.json" PROV_KEYSCAN_LOG="${HKP}/keyscan.log" \
    FICUS_SETUP_HOST_KEY_FINGERPRINT='' DIGITALOCEAN_TOKEN=dummy-do-token FICUS_SETUP_HTTP_CMD=fake_do_http_hostkey \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/digitalocean.yaml" </dev/null >/dev/null 2>&1 || hkp_rc=$?
  expect_eq 'host keys, digitalocean create: succeeds non-interactively with no fingerprint supplied' "${hkp_rc}" '0'
  hkp_pub=$(jq -r '.user_data' "${HKP}/post.json" | yq '.ssh_keys.ed25519_public')
  expect_match 'host keys, digitalocean create: user_data installs an ed25519 host key' "${hkp_pub}" '^ssh-ed25519 '
  expect_eq 'first boot, digitalocean create: user_data installs the source tools, and does not upgrade ca-certificates' \
    "$(jq -r '.user_data' "${HKP}/post.json" | yq -o=json -I=0 '[.package_update, .packages]')" '[true,["git","curl","jq","openssl","unzip"]]'
  expect_eq 'host keys, digitalocean create: ssh knows exactly that key for the droplet IP' \
    "$(sort -u "${HKP}/ssh/known_hosts")" "198.51.100.10 ${hkp_pub}"
  expect_eq 'host keys, digitalocean create: the key is saved by provider and droplet id' \
    "$(cat "${PROV_TMP}/state/host-keys/digitalocean-778.pub")" "${hkp_pub}"
  expect_eq 'host keys, digitalocean create: ssh-keyscan is never used' "$([[ -e ${HKP}/keyscan.log ]] && echo scanned || echo not-scanned)" 'not-scanned'

  # exe: exe.dev's key must match its PUBLISHED fingerprint. The fake key is
  # not exe.dev's, so without a supplied fingerprint the run refuses before
  # any ssh connection.
  HKP=${PROV_TMP}/hk-exe
  mkdir -p "${HKP}/ssh"
  hkp_rc=0
  hkp_out=$(PROV_SSH_CAPTURE="${HKP}/ssh" FICUS_SETUP_HOST_KEY_FINGERPRINT='' \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/exe.yaml" </dev/null 2>&1) || hkp_rc=$?
  expect_eq 'host keys, exe: a key that is not exe.dev'"'"'s published one is refused' "${hkp_rc}" '1'
  expect_match 'host keys, exe: the refusal points at the published fingerprint' "${hkp_out}" 'exe\.dev/docs/faq/host-key'
  expect_eq 'host keys, exe: no ssh connection is attempted' \
    "$([[ -e ${HKP}/ssh/argv ]] && echo connected || echo not-connected)" 'not-connected'
  hkp_rc=0
  PROV_SSH_CAPTURE="${HKP}/ssh" FICUS_SETUP_HOST_KEY_FINGERPRINT='' \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/exe.yaml" --host-key-fingerprint "${PROV_TEST_HOST_FP}" \
    </dev/null >/dev/null 2>&1 || hkp_rc=$?
  expect_eq 'host keys, exe with a supplied fingerprint: succeeds' "${hkp_rc}" '0'
  expect_eq 'host keys, exe: the verified proxy key is pinned for exe.dev and the VM' \
    "$(sort -u "${HKP}/ssh/known_hosts")" "$(printf 'acme.exe.xyz %s\nexe.dev %s' "${PROV_TEST_HOST_KEY}" "${PROV_TEST_HOST_KEY}")"
  expect_eq 'host keys, exe: every ssh call checks strictly against only the pin' \
    "$(grep -vc 'StrictHostKeyChecking=yes .*GlobalKnownHostsFile=/dev/null' "${HKP}/ssh/argv" || true)" '0'

  # git-ssh from a host with no pinned keys is refused before any VM exists.
  cat >"${PROV_TMP}/hetzner-gitlab.yaml" <<EOF
provision:
  provider: hetzner
  name: acme
  account_key_path: ${PROV_TMP}/key
  hetzner:
    ssh_key_name: platform-deploy
core:
  origin: https://acme.ficus.sh
source:
  mode: git-ssh
  repo: git@gitlab.com:org/ficus.git
  deploy_key_path: ${PROV_TMP}/key
runtime:
  sandbox: docker-socket
ai:
  provider: openai-codex
EOF
  HKP=${PROV_TMP}/hk-gitlab
  mkdir -p "${HKP}"
  hkp_rc=0
  hkp_out=$(PROV_HZ_POST="${HKP}/post.json" HCLOUD_TOKEN=dummy-hcloud-token FICUS_SETUP_HTTP_CMD=fake_hcloud_http_hostkey \
    bash "${SCRIPT_DIR}/provision.sh" --config "${PROV_TMP}/hetzner-gitlab.yaml" </dev/null 2>&1) || hkp_rc=$?
  expect_eq 'host keys, git-ssh from a non-GitHub host: refused' "${hkp_rc}" '1'
  expect_match 'host keys, git-ssh from a non-GitHub host: says why' "${hkp_out}" 'only github\.com has pinned SSH host keys'
  expect_eq 'host keys, git-ssh from a non-GitHub host: refused before any server is created' \
    "$([[ -e ${HKP}/post.json ]] && echo created || echo not-created)" 'not-created'

  unset -f fake_hcloud_http_hostkey fake_do_http_hostkey prov_hz_reuse_list fake_keyscan
  unset FICUS_SETUP_KEYSCAN_CMD FICUS_SETUP_STATE_DIR FICUS_SETUP_HOST_KEY_FINGERPRINT PROV_TEST_HOST_KEY

  unset -f fake_do_http_terminal ssh scp _prov_parse_http_argv
  rm -rf "${PROV_TMP}"
else
  log_warn "mikefarah yq not on PATH — skipping provision.sh integration tests"
fi

# --- restore_unpack_archive / restore_home_subdir ---------------------------
# A miniature backup envelope, encrypted with the SAME openssl params
# ficus-backup.sh.tmpl uses (aes-256-cbc, pbkdf2), round-tripped to prove the
# restore path can open a real backup and that the envelope-shape guards fire.
# The passphrase embeds a space AND a '&' — the presigned-URL/DSN metacharacter
# — to confirm `-pass file:` carries it verbatim.
RESTORE_TMP=$(mktemp -d)
RESTORE_PASS='corr3ct h0rse & battery'
mkdir -p "${RESTORE_TMP}/src/.tau/agents"
printf 'PGDUMPDATA' >"${RESTORE_TMP}/src/db.dump"
printf 'FICUS_ENCRYPTION_KEY=deadbeef\nAPP_URL=https://old.example\n' >"${RESTORE_TMP}/src/.env"
printf 'workspace-file\n' >"${RESTORE_TMP}/src/.tau/agents/a.txt"
# Same top-level member layout ficus-backup.sh.tmpl produces: db.dump, the
# HOME_DIR tree, and .env.
tar -czf "${RESTORE_TMP}/backup.tar.gz" \
  -C "${RESTORE_TMP}/src" db.dump \
  -C "${RESTORE_TMP}/src" .tau \
  -C "${RESTORE_TMP}/src" .env
RESTORE_PASSFILE="${RESTORE_TMP}/pass"
printf '%s' "${RESTORE_PASS}" >"${RESTORE_PASSFILE}"
openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:${RESTORE_PASSFILE}" \
  -in "${RESTORE_TMP}/backup.tar.gz" -out "${RESTORE_TMP}/backup.tar.gz.enc"

mkdir -p "${RESTORE_TMP}/out" && chmod 700 "${RESTORE_TMP}/out"
restore_unpack_archive "${RESTORE_TMP}/backup.tar.gz.enc" "${RESTORE_PASSFILE}" "${RESTORE_TMP}/out" 2>/dev/null
expect_eq 'restore_unpack_archive: db.dump extracted' "$(cat "${RESTORE_TMP}/out/db.dump")" 'PGDUMPDATA'
expect_match 'restore_unpack_archive: .env extracted (carries the encryption key)' \
  "$(cat "${RESTORE_TMP}/out/.env")" 'FICUS_ENCRYPTION_KEY=deadbeef'
expect_eq 'restore_unpack_archive: workspace tree extracted' \
  "$(cat "${RESTORE_TMP}/out/.tau/agents/a.txt")" 'workspace-file'
expect_eq 'restore_home_subdir: finds the sole workspace directory' \
  "$(restore_home_subdir "${RESTORE_TMP}/out")" "${RESTORE_TMP}/out/.tau"
# The encryption-key carry-forward seam phase_restore relies on.
expect_eq 'envfile_get pulls FICUS_ENCRYPTION_KEY from the restored .env (carry-forward seam)' \
  "$(envfile_get "${RESTORE_TMP}/out/.env" 'FICUS_ENCRYPTION_KEY')" 'deadbeef'

# Wrong passphrase: openssl bad-decrypt → die, extract nothing.
mkdir -p "${RESTORE_TMP}/out-bad" && chmod 700 "${RESTORE_TMP}/out-bad"
printf 'wrong-passphrase' >"${RESTORE_TMP}/pass-bad"
ru_rc=0
ru_err=$( (restore_unpack_archive "${RESTORE_TMP}/backup.tar.gz.enc" "${RESTORE_TMP}/pass-bad" "${RESTORE_TMP}/out-bad") 2>&1 >/dev/null ) || ru_rc=$?
expect_eq 'restore_unpack_archive: wrong passphrase dies' "${ru_rc}" '1'
expect_match 'restore_unpack_archive: wrong-passphrase message names decryption' "${ru_err}" 'decrypt'
expect_eq 'restore_unpack_archive: wrong passphrase extracts no db.dump' \
  "$([[ -e ${RESTORE_TMP}/out-bad/db.dump ]] && echo present || echo absent)" 'absent'

# RED-GREEN envelope-shape guard: an archive with no db.dump is rejected.
mkdir -p "${RESTORE_TMP}/nodump-src"
printf 'x\n' >"${RESTORE_TMP}/nodump-src/.env"
tar -czf "${RESTORE_TMP}/nodump.tar.gz" -C "${RESTORE_TMP}/nodump-src" .env
openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:${RESTORE_PASSFILE}" \
  -in "${RESTORE_TMP}/nodump.tar.gz" -out "${RESTORE_TMP}/nodump.tar.gz.enc"
mkdir -p "${RESTORE_TMP}/out-nodump" && chmod 700 "${RESTORE_TMP}/out-nodump"
rn_rc=0
rn_err=$( (restore_unpack_archive "${RESTORE_TMP}/nodump.tar.gz.enc" "${RESTORE_PASSFILE}" "${RESTORE_TMP}/out-nodump") 2>&1 >/dev/null ) || rn_rc=$?
expect_eq 'restore_unpack_archive: missing db.dump dies (envelope-shape guard)' "${rn_rc}" '1'
expect_match 'restore_unpack_archive: missing-db.dump message says not a ficus envelope' "${rn_err}" 'db.dump'

# setup-host.sh's real phase_restore, with the network, pg_restore and the
# workspace target stubbed: it checks the archived encryption key right after
# unpacking, so an archive from before the Ficus naming is refused with the
# database and the workspace tree untouched; a FICUS archive restores and
# carries its key forward.
pr_archive() { # NAME ENV_LINE [WORKSPACE_DIR_NAME]
  local ws=${3:-${HL_LEGACY_HOME_NAME}}
  mkdir -p "${RESTORE_TMP}/$1-src/${ws}"
  printf 'PGDUMPDATA' >"${RESTORE_TMP}/$1-src/db.dump"
  printf '%s\n' "$2" >"${RESTORE_TMP}/$1-src/.env"
  printf 'x\n' >"${RESTORE_TMP}/$1-src/${ws}/a.txt"
  tar -czf "${RESTORE_TMP}/$1.tar.gz" -C "${RESTORE_TMP}/$1-src" db.dump "${ws}" .env
  openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:${RESTORE_PASSFILE}" \
    -in "${RESTORE_TMP}/$1.tar.gz" -out "${RESTORE_TMP}/$1.tar.gz.enc"
}
pr_run() { # NAME — prints the output, then `rc=N enc=<FICUS_ENC_VALUE>`
  local rc=0
  rm -rf "${RESTORE_TMP}/pr-home" "${RESTORE_TMP}/pr.log" "${RESTORE_TMP}/pr-runhome"
  (
    eval "$(sed -n '/^phase_restore() {/,/^}/p' "${SCRIPT_DIR}/setup-host.sh")"
    phase_step() { :; }
    db_dsn() { printf 'postgres://u:p@db.invalid/db'; }
    curl() { # -fsSL -o FILE URL: "download" the fixture
      local out=''
      while [[ $# -gt 0 ]]; do [[ $1 == -o ]] && { out=$2; shift; }; shift; done
      cp "${RESTORE_TMP}/${PR_NAME}.tar.gz.enc" "${out}"
    }
    pg_restore() { echo pg_restore >>"${RESTORE_TMP}/pr.log"; }
    FICUS_SETUP_RESTORE_PASSPHRASE=${RESTORE_PASS} DB_PASSWORD=pw DB_MODE=external
    BACKUP_HOME_DIR=${PR_TARGET:-"${RESTORE_TMP}/pr-home"} RESTORE_URL='https://s3.invalid/a' RESTORE_STRIP_CREDENTIALS=0
    RUN_USER=$(id -un) FICUS_ENC_VALUE='' RESTORE_HOME_FROM=''
    RUN_USER_HOME="${RESTORE_TMP}/pr-runhome" CORE_ENV_HOME_DIR='' LAYOUT_HOME_DIR=''
    HL_LAYOUT=${PR_LAYOUT:-${HL_LAYOUT:-2}}
    mkdir -p "${RUN_USER_HOME}"
    PR_NAME=$1 phase_restore
    echo "enc=${FICUS_ENC_VALUE}"
    echo "from=${RESTORE_HOME_FROM}"
  ) 2>&1 || rc=$?
  echo "rc=${rc}"
}
pr_archive pre-ficus "${PFK}=archived-old-key"
pr_out=$(pr_run pre-ficus)
expect_match 'phase_restore: a pre-Ficus archive is refused' "${pr_out}" 'rc=1$'
expect_match 'phase_restore: ...naming the key' "${pr_out}" "this archive predates the Ficus naming \\(its \\.env holds ${PFK}\\)"
expect_not_match 'phase_restore: ...never the value' "${pr_out}" 'archived-old-key'
expect_eq 'phase_restore: ...before pg_restore ran or the workspace was written' \
  "$([[ -e ${RESTORE_TMP}/pr.log ]] && echo pg_restore || echo none):$([[ -e ${RESTORE_TMP}/pr-home ]] && echo home || echo none)" 'none:none'
pr_archive ficus 'FICUS_ENCRYPTION_KEY=archived-ficus-key' "${HL_NEW_HOME_NAME}"
pr_out=$(pr_run ficus)
expect_match 'phase_restore: a FICUS archive restores' "${pr_out}" 'rc=0$'
expect_match 'phase_restore: ...carries its key forward' "${pr_out}" 'enc=archived-ficus-key'
expect_eq 'phase_restore: ...after pg_restore and the workspace copy' \
  "$(cat "${RESTORE_TMP}/pr.log" 2>/dev/null):$(cat "${RESTORE_TMP}/pr-home/a.txt" 2>/dev/null)" 'pg_restore:x'

# Ruling 84: the HOME a restored backup was taken with. phase_restore records
# it (the archived .env's HOME_DIR, else the workspace dir's name under the run
# user's home, else the canonical default), and on layout 2 a legacy one becomes
# the compat link to the Ficus HOME the tree was restored into.
PR_RH="${RESTORE_TMP}/pr-runhome"
PR_TARGET="${PR_RH}/${HL_NEW_HOME_NAME}"
PR_LAYOUT=2
pr_archive legacy-home 'FICUS_ENCRYPTION_KEY=archived-ficus-key' "${HL_LEGACY_HOME_NAME}"
pr_out=$(pr_run legacy-home)
expect_match 'phase_restore: legacy HOME backup requires bridge toolkit' "${pr_out}" 'legacy HOME backup needs the ficus-host-layout-bridge'
expect_eq 'legacy restore refuses before database/workspace/link effects' \
  "$([[ -e ${RESTORE_TMP}/pr.log || -e ${PR_TARGET} || -L ${PR_RH}/${HL_LEGACY_HOME_NAME} ]] && echo changed || echo untouched)" untouched
pr_archive ficus-l2 "$(printf 'FICUS_ENCRYPTION_KEY=k2\nHOME_DIR=%s' "${PR_RH}/${HL_NEW_HOME_NAME}")" "${HL_NEW_HOME_NAME}"
PR_TARGET="${PR_RH}/${HL_NEW_HOME_NAME}"
PR_LAYOUT=2
pr_out=$(pr_run ficus-l2)
expect_match 'phase_restore (Ruling 84): a layout-2 backup on layout 2: its HOME is this host'"'"'s' "${pr_out}" \
  "from=${PR_RH}/${HL_NEW_HOME_NAME}"$'\n'
expect_eq '...nothing at the legacy HOME' \
  "$(cat "${PR_RH}/${HL_NEW_HOME_NAME}/a.txt" 2>/dev/null):$([[ -e ${PR_RH}/${HL_LEGACY_HOME_NAME} || -L ${PR_RH}/${HL_LEGACY_HOME_NAME} ]] && echo legacy || echo none)" 'x:none'
expect_match '...and says its stored paths stay' "${pr_out}" 'as this host'"'"'s — its stored paths stay as they are'
PR_TARGET="${PR_RH}/${HL_LEGACY_HOME_NAME}"
PR_LAYOUT=1
pr_out=$(pr_run ficus-l2)
expect_match 'phase_restore: even canonical backup cannot target a legacy HOME' "${pr_out}" 'legacy HOME backup needs the ficus-host-layout-bridge'
expect_eq 'legacy target is not created' "$([[ -e ${PR_TARGET} ]] && echo created || echo absent)" absent
unset PR_RH PR_TARGET PR_LAYOUT
unset -f pr_archive pr_run

rm -rf "${RESTORE_TMP}"

# --- restore_archived_home / restore_rebase_home ---
# (Ruling 84) The HOME a restored backup was taken with, the rebase of its
# stored paths to this host's HOME, and the legacy-HOME compat link.
RH_TMP=$(mktemp -d)
mkdir -p "${RH_TMP}/a1" "${RH_TMP}/a2/${HL_LEGACY_HOME_NAME}" "${RH_TMP}/a3/${HL_NEW_HOME_NAME}" "${RH_TMP}/a4" "${RH_TMP}/a5/${HL_LEGACY_HOME_NAME}"
printf 'FICUS_ENCRYPTION_KEY=k\nHOME_DIR=/srv/agents//home/\n' >"${RH_TMP}/a1/.env"
printf 'FICUS_ENCRYPTION_KEY=k\n' >"${RH_TMP}/a2/.env"
printf 'FICUS_ENCRYPTION_KEY=k\n' >"${RH_TMP}/a3/.env"
printf 'FICUS_ENCRYPTION_KEY=k\n' >"${RH_TMP}/a4/.env"
printf 'FICUS_ENCRYPTION_KEY=k\nHOME_DIR=%s\n' "'/home/me/${HL_NEW_HOME_NAME}'" >"${RH_TMP}/a5/.env"
expect_eq 'restore_archived_home: the archived .env'"'"'s HOME_DIR, normalized' "$(restore_archived_home "${RH_TMP}/a1" /root)" '/srv/agents/home'
expect_eq 'restore_archived_home: ...quoted, and over the workspace dir'"'"'s name' "$(restore_archived_home "${RH_TMP}/a5" /root)" "/home/me/${HL_NEW_HOME_NAME}"
expect_eq 'restore_archived_home: no HOME_DIR — the workspace dir'"'"'s name under the run user'"'"'s home (legacy)' \
  "$(restore_archived_home "${RH_TMP}/a2" /root)" "/root/${HL_LEGACY_HOME_NAME}"
expect_eq 'restore_archived_home: ...(Ficus)' "$(restore_archived_home "${RH_TMP}/a3" /home/u)" "/home/u/${HL_NEW_HOME_NAME}"
expect_eq 'restore_archived_home: no HOME_DIR and no workspace dir — the canonical default' \
  "$(restore_archived_home "${RH_TMP}/a4" /root)" "/root/${HL_NEW_HOME_NAME}"

# restore_rebase_home, with the program run stubbed (_hl_rebase_home runs the
# release's rebase-home.js; host-layout.test.sh and the e2e cover that).
rr_run() { # RC ARGS... — prints the output, the program's argv, then `rc=N`
  local rc=0 stub_rc=$1
  shift
  rm -f "${RH_TMP}/rr.log"
  (
    _hl_rebase_home() {
      printf '%s\n' "$*" >>"${RH_TMP}/rr.log"
      return "${RR_STUB_RC}"
    }
    RR_STUB_RC=${stub_rc} restore_rebase_home "$@"
  ) 2>&1 || rc=$?
  echo "argv=$(cat "${RH_TMP}/rr.log" 2>/dev/null)"
  echo "rc=${rc}"
}
rr_out=$(rr_run 0 /d/.env /rel "/root/${HL_NEW_HOME_NAME}" "/root/${HL_NEW_HOME_NAME}")
expect_match 'restore_rebase_home: the same HOME — nothing runs' "${rr_out}" $'argv=\nrc=0$'
expect_match '...and it says so' "${rr_out}" "the backup was taken with this host's HOME \\(/root/${HL_NEW_HOME_NAME}\\) — no stored path to rebase"
rr_out=$(rr_run 0 /d/.env /rel "/root/${HL_LEGACY_HOME_NAME}" "/root/${HL_NEW_HOME_NAME}")
expect_match 'restore_rebase_home: legacy → Ficus: the release'"'"'s program, from the archived HOME to this host'"'"'s' "${rr_out}" \
  "argv=/d/.env /rel /root/${HL_LEGACY_HOME_NAME} /root/${HL_NEW_HOME_NAME}"$'\nrc=0$'
expect_match '...with a clear log line' "${rr_out}" "restore: the backup was taken with HOME /root/${HL_LEGACY_HOME_NAME}, this host's is /root/${HL_NEW_HOME_NAME} — rebasing the restored database's stored HOME paths"
rr_out=$(rr_run 0 /d/.env /rel "/root/${HL_NEW_HOME_NAME}" "/root/${HL_LEGACY_HOME_NAME}")
expect_match 'restore_rebase_home: Ficus → legacy (a layout-2 backup on a layout-1 host): the other way' "${rr_out}" \
  "argv=/d/.env /rel /root/${HL_NEW_HOME_NAME} /root/${HL_LEGACY_HOME_NAME}"$'\nrc=0$'
rr_out=$(FICUS_REBASE_HOME_FORCE=1 rr_run 0 /d/.env /rel "/root/${HL_LEGACY_HOME_NAME}" "/root/${HL_NEW_HOME_NAME}")
expect_match 'restore_rebase_home: FICUS_REBASE_HOME_FORCE=1 passes --force' "${rr_out}" \
  "argv=/d/.env /rel /root/${HL_LEGACY_HOME_NAME} /root/${HL_NEW_HOME_NAME} --force"$'\nrc=0$'
rr_out=$(rr_run 3 /d/.env /rel "/root/${HL_LEGACY_HOME_NAME}" "/root/${HL_NEW_HOME_NAME}")
expect_match 'restore_rebase_home: the program refuses (rows under both) — the restore fails' "${rr_out}" 'rc=1$'
expect_match '...naming both HOMEs and the override' "${rr_out}" \
  "already holds paths under /root/${HL_NEW_HOME_NAME} next to the ones under /root/${HL_LEGACY_HOME_NAME}.*FICUS_REBASE_HOME_FORCE=1"
rr_out=$(rr_run 5 /d/.env /rel "/root/${HL_LEGACY_HOME_NAME}" "/root/${HL_NEW_HOME_NAME}")
expect_match 'restore_rebase_home: any other failure fails the restore' "${rr_out}" "HOME paths from /root/${HL_LEGACY_HOME_NAME} to /root/${HL_NEW_HOME_NAME} failed \\(5\\)"
unset -f rr_run

# setup-host.sh's git mode: the rebase runs right after the migrations, from
# the HOME the restore recorded to the one the .env names now; nothing without
# a restore. (Artifact mode: the pre-flip hook — host-migrate-e2e.test.sh EHL15.)
# shellcheck disable=SC2030,SC2034,SC2329 # the stubs and globals are for the eval'd functions
rs_run() { # RESTORE_HOME_FROM — prints the calls
  (
    eval "$(sed -n '/^restore_rebase_stored_home() {/,/^}/p;/^phase_migrate() {/,/^}/p' "${SCRIPT_DIR}/setup-host.sh")"
    phase_step() { :; }
    run_db_migrations() { echo "migrate $1"; }
    restore_rebase_home() { echo "rebase $*"; }
    SRC_MODE=git SRC_DEST=/opt/x ENV_FILE=/opt/x/.env RESTORE_HOME_FROM=$1
    CORE_ENV_HOME_DIR='' LAYOUT_HOME_DIR="/root/${HL_NEW_HOME_NAME}"
    phase_migrate
  ) 2>&1
}
expect_eq 'setup-host.sh git mode: after a restore, the migrations, then the rebase from the archived HOME' \
  "$(rs_run "/root/${HL_LEGACY_HOME_NAME}")" \
  "$(printf 'migrate /opt/x\nrebase /opt/x/.env /opt/x /root/%s /root/%s' "${HL_LEGACY_HOME_NAME}" "${HL_NEW_HOME_NAME}")"
expect_eq 'setup-host.sh git mode: no restore — the migrations only' "$(rs_run '')" 'migrate /opt/x'
expect_eq 'setup-host.sh artifact mode: the pre-flip hook is the restore rebase' \
  "$(grep -c '^    ARTIFACT_PREFLIP_HOOK=restore_rebase_stored_home$' "${SCRIPT_DIR}/setup-host.sh")" '1'
unset -f rs_run
# (Re-review M1) A restore is refused before anything changes when the same run
# would also move this host's layout; any other run is not.
# shellcheck disable=SC2030,SC2034,SC2329 # the stubs and globals are for the eval'd function
rt_run() { # RESTORE_URL NEEDED — prints the output, then `rc=N`
  local rc=0
  (
    eval "$(sed -n '/^require_ficus_target_release() {/,/^}/p' "${SCRIPT_DIR}/setup-host.sh")"
    core_release_is_ficus() { return 0; }
    core_release_host_layout() { echo 2; }
    host_migrate_require_privilege() { :; }
    host_migrate_needed() { printf '%s' "${RT_NEEDED}"; }
    ARTIFACT_RELEASE_DIR=/rel SRC_DEST=/opt/x RESTORE_URL=$1 RT_NEEDED=$2
    require_ficus_target_release
    echo passed
  ) 2>&1 || rc=$?
  echo "rc=${rc}"
}
expect_eq 'setup-host.sh: a canonical restore goes ahead' "$(rt_run 'https://s3.invalid/a' 'e2emark')" "$(printf 'passed\nrc=0')"
unset -f rt_run
unset rt_out
rm -rf "${RH_TMP}"

# --- install_rendered --------------------------------------------------------
# The staged render → verify → install path. A live tenant provision once
# piped a failed sed straight into `as_root tee`, installing a 0-byte
# tau-backup.service that daemon-reload accepted silently — these tests pin
# the guards that make that impossible. as_root is stubbed to plain execution
# (no sudo in tests); the closing `source` restores the real one.
as_root() { "$@"; }
# GNU stat and BSD (macOS) stat spell the mode differently, and a bare `stat -c`
# fails on macOS — inside `x=$( ... )` under `set -e` that ends the whole runner
# before it prints a summary. Every mode check in this file goes through here.
file_mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
IR_TMP=$(mktemp -d)
IR_DEST="${IR_TMP}/rendered.out"
IR_TMPL="${IR_TMP}/unit.tmpl"
printf 'User=@RUN_USER@\nExecStart=@BUN_BIN@ run\n' >"${IR_TMPL}"
ir_render_good() { sed -e 's|@RUN_USER@|ficus|g' -e 's|@BUN_BIN@|/usr/local/bin/bun|g' "${IR_TMPL}"; }
ir_render_unsubstituted() { sed -e 's|@NOT_IN_TEMPLATE@|x|g' "${IR_TMPL}"; } # sed "succeeds", markers survive
ir_render_empty() { :; }
ir_render_fail() { return 3; }

# Good render: lands with the requested mode and the rendered content.
(install_rendered --check-placeholders 0640 "$(id -un)" "$(id -gn)" "${IR_DEST}" ir_render_good) 2>/dev/null
expect_eq 'install_rendered: good render installs the rendered content' \
  "$(cat "${IR_DEST}")" $'User=ficus\nExecStart=/usr/local/bin/bun run'
expect_eq 'install_rendered: good render installs with the requested mode' \
  "$(file_mode "${IR_DEST}")" '640'
rm -f "${IR_DEST}"

# Empty render: dies (exit 1), names the destination, installs NOTHING.
ir_rc=0
ir_err=$( (install_rendered 0644 "$(id -un)" "$(id -gn)" "${IR_DEST}" ir_render_empty) 2>&1 >/dev/null ) || ir_rc=$?
expect_eq 'install_rendered: empty render dies' "${ir_rc}" '1'
expect_match 'install_rendered: empty-render message names the destination and the cause' \
  "${ir_err}" "refusing to install ${IR_DEST}.*empty"
expect_eq 'install_rendered: empty render installs nothing' \
  "$([[ -e ${IR_DEST} ]] && echo present || echo absent)" 'absent'

# Empty render over an EXISTING file: the previous good content survives —
# the exact regression a direct `> dest` / `| tee dest` cannot pass.
printf 'previous good content\n' >"${IR_DEST}"
ir_rc=0
(install_rendered 0644 "$(id -un)" "$(id -gn)" "${IR_DEST}" ir_render_empty) 2>/dev/null || ir_rc=$?
expect_eq 'install_rendered: empty render leaves an existing destination untouched' \
  "$(cat "${IR_DEST}")" 'previous good content'
rm -f "${IR_DEST}"

# A render whose sed matched nothing: exits 0, but the @PLACEHOLDER@ markers
# survive — with --check-placeholders that dies instead of installing.
ir_rc=0
ir_err=$( (install_rendered --check-placeholders 0644 "$(id -un)" "$(id -gn)" "${IR_DEST}" ir_render_unsubstituted) 2>&1 >/dev/null ) || ir_rc=$?
expect_eq 'install_rendered: unsubstituted @PLACEHOLDER@ markers die under --check-placeholders' "${ir_rc}" '1'
expect_match 'install_rendered: placeholder message names the destination' \
  "${ir_err}" "refusing to install ${IR_DEST}.*@PLACEHOLDER@"
expect_match 'install_rendered: the offending marker is shown' "${ir_err}" '@RUN_USER@'
expect_eq 'install_rendered: unsubstituted render installs nothing' \
  "$([[ -e ${IR_DEST} ]] && echo present || echo absent)" 'absent'

# Without --check-placeholders (env-style renders), `@…@` in a VALUE is legal
# content, not a marker — a DSN or S3 secret may contain it.
(install_rendered 0600 "$(id -un)" "$(id -gn)" "${IR_DEST}" printf 'SECRET=a@B@c\n') 2>/dev/null
expect_eq 'install_rendered: @…@ in values installs fine without --check-placeholders' \
  "$(cat "${IR_DEST}")" 'SECRET=a@B@c'
expect_eq 'install_rendered: env-style render lands 0600' "$(file_mode "${IR_DEST}")" '600'
rm -f "${IR_DEST}"

# A render command that FAILS dies too (not just empty output).
ir_rc=0
ir_err=$( (install_rendered 0644 "$(id -un)" "$(id -gn)" "${IR_DEST}" ir_render_fail) 2>&1 >/dev/null ) || ir_rc=$?
expect_eq 'install_rendered: failing render command dies' "${ir_rc}" '1'
expect_match 'install_rendered: failing-render message names the render command' \
  "${ir_err}" 'render command failed \(ir_render_fail\)'
expect_eq 'install_rendered: failing render installs nothing' \
  "$([[ -e ${IR_DEST} ]] && echo present || echo absent)" 'absent'

rm -rf "${IR_TMP}"

# --- core unit rendering (@DEST@ vs @RUN_ROOT@) ------------------------------
# The units carry TWO roots: the box install root (@DEST@ — where .env lives,
# in BOTH layouts) and the tree the services actually run from (@RUN_ROOT@ —
# <dest>/current once the box is on artifacts). Rendering both to the same
# value is exactly the bug this split exists to prevent: an artifact box whose
# WorkingDirectory never follows the flip keeps serving the old release.
CU_TMP=$(mktemp -d)
expect_eq 'core_run_root: a plain checkout runs from <dest>' \
  "$(core_run_root "${CU_TMP}")" "${CU_TMP}"
mkdir -p "${CU_TMP}/releases"
expect_eq 'core_run_root: a box with releases/ runs from <dest>/current' \
  "$(core_run_root "${CU_TMP}")" "${CU_TMP}/current"
rm -rf "${CU_TMP}/releases"
# shellcheck disable=SC2030 # the subshell scope IS the point: the override
# must not leak into the renders below.
expect_eq 'core_run_root: CORE_LAYOUT=artifact forces the artifact layout before releases/ exists' \
  "$( (CORE_LAYOUT=artifact; core_run_root "${CU_TMP}") )" "${CU_TMP}/current"

# render_core_unit reads caller globals, exactly as setup-host.sh/upgrade-host.sh
# supply them.
SRC_DEST="${CU_TMP}" RUN_USER=ficus BUN_BIN=/usr/local/bin/bun DB_MODE=container
cu_api=$(render_core_unit "${SCRIPT_DIR}/systemd/ficus-api.service.tmpl")
expect_eq 'render_core_unit: git layout runs from <dest>/apps/core' \
  "$(printf '%s\n' "${cu_api}" | grep -Fxc "WorkingDirectory=${CU_TMP}/apps/core")" '1'
expect_eq 'render_core_unit: git layout pins FICUS_ROOT to <dest>' \
  "$(printf '%s\n' "${cu_api}" | grep -Fxc "Environment=FICUS_ROOT=${CU_TMP}")" '1'
expect_eq 'render_core_unit: .env is read from <dest>, never from the run root' \
  "$(printf '%s\n' "${cu_api}" | grep -Fxc "EnvironmentFile=${CU_TMP}/.env")" '1'
expect_eq "render_core_unit: the optional platform-managed env file survives the split (the layout's etc dir)" \
  "$(printf '%s\n' "${cu_api}" | grep -Fxc "EnvironmentFile=-${HL_ETC#"${FICUS_HOST_ROOT:-}"}/managed.env")" '1'
expect_eq 'render_core_unit: no @PLACEHOLDER@ survives (install_rendered would refuse it)' \
  "$(printf '%s\n' "${cu_api}" | grep -c '@[A-Z_]*@' || true)" '0'
expect_eq 'render_core_unit: a container database adds the docker ordering' \
  "$(printf '%s\n' "${cu_api}" | grep -Fxc 'After=network-online.target docker.service')" '1'
# systemd applies EnvironmentFile= AFTER Environment= regardless of the order
# the lines appear in, so the unit's FICUS_ROOT does NOT win over one in .env —
# the line position below is cosmetic, and the real guard is setup-host.sh
# refusing a FICUS_ROOT through core.env (see the gate test).
expect_eq 'render_core_unit: the unit documents that EnvironmentFile overrides Environment' \
  "$(grep -Fc 'systemd applies EnvironmentFile= AFTER Environment=' "${SCRIPT_DIR}/systemd/ficus-api.service.tmpl")" '1'

mkdir -p "${CU_TMP}/releases"
cu_api_art=$(render_core_unit "${SCRIPT_DIR}/systemd/ficus-api.service.tmpl")
cu_worker_art=$(render_core_unit "${SCRIPT_DIR}/systemd/ficus-worker.service.tmpl")
for cu_pair in "tau-api:${cu_api_art}" "tau-worker:${cu_worker_art}"; do
  cu_name=${cu_pair%%:*}
  cu_body=${cu_pair#*:}
  expect_eq "render_core_unit: ${cu_name} on the artifact layout runs from <dest>/current/apps/core" \
    "$(printf '%s\n' "${cu_body}" | grep -Fxc "WorkingDirectory=${CU_TMP}/current/apps/core")" '1'
  expect_eq "render_core_unit: ${cu_name} on the artifact layout pins FICUS_ROOT to <dest>/current" \
    "$(printf '%s\n' "${cu_body}" | grep -Fxc "Environment=FICUS_ROOT=${CU_TMP}/current")" '1'
  expect_eq "render_core_unit: ${cu_name} still reads <dest>/.env — a release carries no secrets" \
    "$(printf '%s\n' "${cu_body}" | grep -Fxc "EnvironmentFile=${CU_TMP}/.env")" '1'
done
DB_MODE=external
cu_api_ext=$(render_core_unit "${SCRIPT_DIR}/systemd/ficus-api.service.tmpl")
expect_eq 'render_core_unit: an external database orders on network only' \
  "$(printf '%s\n' "${cu_api_ext}" | grep -Fxc 'After=network-online.target')" '1'
unset SRC_DEST RUN_USER BUN_BIN DB_MODE
rm -rf "${CU_TMP}"

# --- install_managed_env / install_artifacts -------------------------------
# Platform-managed artifact installs (the sync + provision landing functions).
# On the real (Linux, root) target these install 0600/mode-per-manifest files
# owned by root; here we run as a non-root macOS/CI user with no `root` group,
# so as_root is stubbed to run install(1) with the `-o`/`-g` ownership args
# STRIPPED (mode + content + atomicity are what these tests pin, not chown).
# FICUS_MANAGED_ENV_PATH / FICUS_ARTIFACTS_DIR are overridden so nothing touches
# the real /etc. The closing `source` restores the real as_root.
as_root() {
  if [[ ${1:-} == install ]]; then
    shift
    local args=()
    while (($#)); do
      case "$1" in
        -o | -g) shift 2 ;;
        *)
          args+=("$1")
          shift
          ;;
      esac
    done
    install "${args[@]}"
  else
    "$@"
  fi
}
AR_TMP=$(mktemp -d)
FICUS_MANAGED_ENV_PATH="${AR_TMP}/etc-ficus/managed.env"
FICUS_ARTIFACTS_DIR="${AR_TMP}/etc-ficus/artifacts"

# Staging dir with a managed.env and one file artifact.
AR_STAGE="${AR_TMP}/stage"
mkdir -p "${AR_STAGE}/files"
printf '# header\nSES_SMTP_PASSWORD=secret-value\n' >"${AR_STAGE}/managed.env"
printf 'APNS-CERT-BODY' >"${AR_STAGE}/files/apns.pem"
printf '0600 apns.pem\n' >"${AR_STAGE}/manifest"

install_managed_env "${AR_STAGE}"
expect_eq 'install_managed_env: installs managed.env content' \
  "$(cat "${FICUS_MANAGED_ENV_PATH}")" $'# header\nSES_SMTP_PASSWORD=secret-value'
expect_eq 'install_managed_env: managed.env lands 0600' "$(file_mode "${FICUS_MANAGED_ENV_PATH}")" '600'

install_artifacts "${AR_STAGE}"
expect_eq 'install_artifacts: installs the file body' \
  "$(cat "${FICUS_ARTIFACTS_DIR}/apns.pem")" 'APNS-CERT-BODY'
expect_eq 'install_artifacts: file lands with the manifest mode' \
  "$(file_mode "${FICUS_ARTIFACTS_DIR}/apns.pem")" '600'

# No managed.env in staging → install_managed_env is a no-op (dest untouched).
AR_STAGE2="${AR_TMP}/stage2"
mkdir -p "${AR_STAGE2}"
rm -f "${FICUS_MANAGED_ENV_PATH}"
install_managed_env "${AR_STAGE2}"
expect_eq 'install_managed_env: no managed.env in staging is a no-op' \
  "$([[ -e ${FICUS_MANAGED_ENV_PATH} ]] && echo present || echo absent)" 'absent'

# No manifest → install_artifacts is a no-op (existing artifacts untouched).
ar_before=$(ls "${FICUS_ARTIFACTS_DIR}")
install_artifacts "${AR_STAGE2}"
expect_eq 'install_artifacts: no manifest is a no-op' "$(ls "${FICUS_ARTIFACTS_DIR}")" "${ar_before}"

# Atomicity: a zero-byte managed.env is rejected by install_rendered and leaves
# any prior good file intact (never a truncating direct write).
printf 'GOOD=1\n' >"${FICUS_MANAGED_ENV_PATH}"
AR_STAGE3="${AR_TMP}/stage3"
mkdir -p "${AR_STAGE3}"
: >"${AR_STAGE3}/managed.env"
ar_rc=0
(install_managed_env "${AR_STAGE3}") 2>/dev/null || ar_rc=$?
expect_eq 'install_managed_env: empty managed.env dies' "${ar_rc}" '1'
expect_eq 'install_managed_env: empty managed.env leaves prior content intact' \
  "$(cat "${FICUS_MANAGED_ENV_PATH}")" 'GOOD=1'

# RED-GREEN guard: a manifest naming a path-traversal target is refused — an
# artifact may never escape the fixed /etc/tau/artifacts root.
AR_STAGE4="${AR_TMP}/stage4"
mkdir -p "${AR_STAGE4}/files"
printf 'escape' >"${AR_STAGE4}/files/x"
printf '0600 ../escape\n' >"${AR_STAGE4}/manifest"
ar_rc=0
ar_err=$( (install_artifacts "${AR_STAGE4}") 2>&1 >/dev/null ) || ar_rc=$?
expect_eq 'install_artifacts: unsafe (traversal) target dies' "${ar_rc}" '1'
expect_match 'install_artifacts: unsafe-target message names the offense' "${ar_err}" 'unsafe artifact target'

# --- the Core service user (ensure_run_user and friends) ---------------------
# The hosted non-root plan (docs/plans/2026-10-26-hosted-non-root-audit.md,
# 2.1): a missing core.run_user is created as a system account with its home
# at /home/<user> 0750, and gets systemd-journal always and docker only on the
# docker runtimes. Every host command goes through a recording as_root.
RU_TMP=$(mktemp -d)
ru_run() { # EXISTS(1|0) USER RUNTIME [BIGBRAIN] [MISSING_GROUP] — prints the as_root calls
  : >"${RU_TMP}/log"
  (
    RU_EXISTS=$1 RU_MISSING_GROUP=${5:-}
    id() {
      if [[ $1 == -u ]]; then
        [[ ${RU_EXISTS} == 1 ]] && { echo 999; return 0; }
        return 1
      fi
      command id "$@"
    }
    getent() { [[ $1 == group && $2 != "${RU_MISSING_GROUP}" ]]; }
    as_root() { printf '%s\n' "$*" >>"${RU_TMP}/log"; }
    log_info() { :; }
    ensure_run_user "$2" "$3" "${4:-false}"
  )
  cat "${RU_TMP}/log"
}
ru_out=$(ru_run 0 ficus vm)
expect_eq 'ensure_run_user: a missing user is created as a nologin system account, home /home/<user> 0750, then joins systemd-journal' \
  "${ru_out}" 'useradd --system --create-home --home-dir /home/ficus --shell /usr/sbin/nologin --user-group ficus
install -d -m 0750 -o ficus -g ficus /home/ficus
usermod -aG systemd-journal ficus'
for ru_rt in docker-sysbox docker-socket; do
  expect_match "ensure_run_user: ${ru_rt} adds docker" "$(ru_run 0 ficus "${ru_rt}")" $'\nusermod -aG systemd-journal,docker ficus$'
done
for ru_rt in vm k8s host; do
  expect_not_match "ensure_run_user: ${ru_rt} never adds docker (root-equivalent)" "$(ru_run 0 ficus "${ru_rt}")" 'docker'
done
expect_eq 'ensure_run_user: an existing account only gains groups (no useradd, no chmod of its home)' \
  "$(ru_run 1 ficus docker-socket)" 'usermod -aG systemd-journal,docker ficus'
expect_eq 'ensure_run_user: root is left alone' "$(ru_run 1 root docker-socket)" ''
expect_eq 'ensure_run_user: managed BigBrain adds the gateway client group (before the services start)' \
  "$(ru_run 1 ficus vm true)" 'usermod -aG systemd-journal,ficus-bigbrain-client ficus'
expect_eq 'run_user_groups: docker runtime with managed BigBrain' "$(run_user_groups docker-socket true)" \
  'systemd-journal,docker,ficus-bigbrain-client'
expect_eq 'ensure_run_user: a group that does not exist yet is created first (docker before docker.io)' \
  "$(ru_run 1 ficus docker-sysbox false docker)" 'groupadd --system docker
usermod -aG systemd-journal,docker ficus'
expect_not_match 'ensure_run_user: never replaces the group list (usermod -G without -a)' \
  "$(ru_run 1 ficus docker-sysbox)" 'usermod -G'

ru_home() { # EXISTS USER — run_user_predicted_home with getent/id stubbed
  (
    RU_EXISTS=$1
    getent() { [[ ${RU_EXISTS} == 1 && $1 == passwd ]] && printf '%s:x:999:999::/srv/%s:/bin/sh\n' "$2" "$2"; }
    id() { [[ ${RU_EXISTS} == 1 ]]; }
    run_user_predicted_home "$2"
  )
}
expect_eq 'run_user_predicted_home: a missing user is predicted at /home/<user>' "$(ru_home 0 ficus)" '/home/ficus'
expect_eq 'run_user_predicted_home: an existing user keeps its passwd home' "$(ru_home 1 ficus)" '/srv/ficus'
expect_eq 'run_user_predicted_home: root is never predicted under /home' "$(ru_home 0 root)" ''
expect_eq 'run_user_plan: the dry-run line for a missing user (docker runtime)' \
  "$( (id() { return 1; }; run_user_plan ficus docker-socket))" \
  'create system user ficus (home /home/ficus, shell /usr/sbin/nologin, groups systemd-journal,docker)'
expect_eq 'run_user_plan: the dry-run line for a missing user (vm runtime)' \
  "$( (id() { return 1; }; run_user_plan ficus vm))" \
  'create system user ficus (home /home/ficus, shell /usr/sbin/nologin, groups systemd-journal)'
expect_eq 'run_user_plan: nothing for an existing user' "$( (id() { echo 1; }; run_user_plan ficus vm))" ''
expect_eq 'run_user_plan: nothing for root' "$(run_user_plan root vm)" ''

# --- group-readable artifacts for a non-root Core (R7) ----------------------
expect_eq 'group_readable_mode: 0600 -> 0640' "$(group_readable_mode 0600)" '0640'
expect_eq 'group_readable_mode: 0400 -> 0440' "$(group_readable_mode 0400)" '0440'
expect_eq 'group_readable_mode: 0644 unchanged' "$(group_readable_mode 0644)" '0644'
expect_eq 'group_readable_mode: no owner read, no group read' "$(group_readable_mode 0200)" '0200'
ga_run() { # RUN_USER — install_artifacts of a 0600 manifest entry; prints "<mode> <owner>:<group>"
  local stage="${RU_TMP}/ga-stage"
  rm -rf "${stage}" "${RU_TMP}/ga-dest"
  mkdir -p "${stage}/files"
  printf 'KEY' >"${stage}/files/apns.p8"
  printf '0600 apns.p8\n' >"${stage}/manifest"
  (
    RUN_USER=$1 FICUS_ARTIFACTS_DIR="${RU_TMP}/ga-dest"
    id() { [[ $1 == -gn ]] && { printf '%s' "$2"; return 0; }; command id "$@"; }
    log_info() { :; }
    as_root() { # install: record -o/-g, run without them
      [[ $1 == install ]] || { "$@"; return; }
      shift
      local args=() o='' g=''
      while (($#)); do
        case "$1" in
          -o) o=$2; shift 2 ;;
          -g) g=$2; shift 2 ;;
          *) args+=("$1"); shift ;;
        esac
      done
      install "${args[@]}"
      [[ ${args[0]} == -d ]] || printf '%s:%s\n' "${o}" "${g}" >"${RU_TMP}/ga-owner"
    }
    install_artifacts "${stage}"
  )
  printf '%s %s' "$(file_mode "${RU_TMP}/ga-dest/apns.p8")" "$(cat "${RU_TMP}/ga-owner")"
}
expect_eq 'install_artifacts: a non-root Core reads a 0600 artifact through its group (root:<group> 0640)' \
  "$(ga_run svc)" '640 root:svc'
expect_eq 'install_artifacts: a root Core keeps the manifest mode and root:root' \
  "$(ga_run root)" '600 root:root'
expect_eq 'apply-artifacts.sh passes core.run_user to install_artifacts' \
  "$(grep -c "RUN_USER=\$(cfg_get '.core.run_user'" "${SCRIPT_DIR}/apply-artifacts.sh")" '1'

# --- restore_lay_down_home (T12) ---------------------------------------------
mkdir -p "${RU_TMP}/rh-src/sessions"
printf 's' >"${RU_TMP}/rh-src/sessions/a"
rh_log=$( (
  as_root() { printf '%s\n' "$*"; }
  restore_lay_down_home "${RU_TMP}/rh-src" "${RU_TMP}/rh-dst" svc
))
expect_eq 'restore_lay_down_home: copies the tree contents' "$(cat "${RU_TMP}/rh-dst/sessions/a")" 's'
expect_eq 'restore_lay_down_home: then gives the whole tree to the service user, never following a symlink' \
  "${rh_log}" "chown -R --no-dereference svc: ${RU_TMP}/rh-dst"
expect_match 'setup-host.sh phase_restore lays the HOME down through restore_lay_down_home' \
  "$(sed -n '/^phase_restore() {/,/^}/p' "${SCRIPT_DIR}/setup-host.sh")" 'restore_lay_down_home "\$\{home_src\}" "\$\{target_home\}" "\$\{RUN_USER\}"'

# --- assert_core_units_user (phase_report) -----------------------------------
cu_user() { # API_USER WORKER_USER EXPECTED — prints rc
  local rc=0
  (
    CU_API=$1 CU_WORKER=$2
    as_root() { [[ ${*: -1} == "${HL_UNIT_API}" ]] && printf '%s' "${CU_API}" || printf '%s' "${CU_WORKER}"; }
    log_info() { :; }
    assert_core_units_user "$3"
  ) >/dev/null 2>&1 || rc=$?
  printf '%s' "${rc}"
}
expect_eq 'assert_core_units_user: both units run as the service user' "$(cu_user ficus ficus ficus)" '0'
expect_eq 'assert_core_units_user: a worker still rendered for root fails the run' "$(cu_user ficus root ficus)" '1'
expect_eq 'assert_core_units_user: an api still rendered for root fails the run' "$(cu_user root ficus ficus)" '1'
expect_match 'setup-host.sh phase_report asserts the units'"'"' User=' \
  "$(sed -n '/^phase_report() {/,/^}/p' "${SCRIPT_DIR}/setup-host.sh")" 'assert_core_units_user "\$\{RUN_USER\}"'
expect_match 'setup-host.sh phase_preflight creates the service user' \
  "$(sed -n '/^phase_preflight() {/,/^}/p' "${SCRIPT_DIR}/setup-host.sh")" 'ensure_run_user "\$\{RUN_USER\}" "\$\{RT_SANDBOX\}"'
expect_not_match 'setup-host.sh no longer dies on a missing core.run_user' \
  "$(cat "${SCRIPT_DIR}/setup-host.sh")" 'does not exist on this host — create it first'
unset -f ru_run ru_home ga_run cu_user
rm -rf "${RU_TMP}"

# --- require_box_reprovision_settled: the journal under Core's HOME ----------
# box-reprovision.js runs as the account Core runs as and journals under its
# HOME (box-reprovision/, that account's 0700/0600). The toolkit refuses over an
# unfinished journal there, as it does in the root-era /var/backups location.
BR_TMP=$(mktemp -d)
mkdir -p "${BR_TMP}/dest" "${BR_TMP}/home"
printf 'HOME_DIR=%s\n' "${BR_TMP}/home" >"${BR_TMP}/dest/.env"
br_check() { (SRC_DEST="${BR_TMP}/dest" FICUS_HOST_ROOT="${BR_TMP}/hostroot" require_box_reprovision_settled) >/dev/null 2>&1 && echo settled || echo refused; }
expect_eq 'require_box_reprovision_settled: no journal anywhere' "$(br_check)" settled
br_journal="${BR_TMP}/home/box-reprovision/$(printf 'a%.0s' {1..64}).json"
mkdir -m 0700 "${BR_TMP}/home/box-reprovision"
printf '{"version":1,"done":false,"identity":"x","runtime":{}}' >"${br_journal}"
chmod 0600 "${br_journal}"
expect_eq 'require_box_reprovision_settled: an unfinished journal under HOME refuses' "$(br_check)" refused
printf '{"version":1,"done":true,"identity":"x","runtime":{"server":true,"socket":true,"proxy":true,"docker":false,"manager":true,"linger":true,"serverEnabled":true,"socketEnabled":true,"dockerEnabled":false}}' >"${br_journal}"
expect_eq 'require_box_reprovision_settled: a finished journal owned by HOME'"'"'s owner is settled' "$(br_check)" settled
chmod 0644 "${br_journal}"
expect_eq 'require_box_reprovision_settled: a loose journal file refuses' "$(br_check)" refused
rm -rf "${BR_TMP}"
unset -f br_check

# --- ensure_fail2ban (opt-in sshd brute-force protection) --------------------
F2B_TMP=$(mktemp -d)
f2b_run() { # INSTALLED(1|0) ACTIVE(1|0) — prints the as_root calls; rc in the last line
  local rc=0
  : >"${F2B_TMP}/log"
  (
    F2B_INSTALLED=$1 F2B_ACTIVE=$2 FAIL2BAN_JAIL="${F2B_TMP}/jail.d/ficus-sshd.local"
    have() { [[ $1 == fail2ban-client ]] && [[ ${F2B_INSTALLED} == 1 ]] && return 0; command -v "$1" >/dev/null 2>&1; }
    as_root() {
      printf '%s\n' "$*" >>"${F2B_TMP}/log"
      case "$1 $2" in
        'install -d') mkdir -p "${@: -1}" ;;
        'install -m') cp "${@: -2:1}" "${@: -1}" ;;
        'systemctl is-active') [[ ${F2B_ACTIVE} == 1 ]] ;;
        *) return 0 ;;
      esac
    }
    log_info() { :; }
    ensure_fail2ban
  ) || rc=$?
  grep -v '^install ' "${F2B_TMP}/log" || true
  echo "rc=${rc}"
}
expect_eq 'ensure_fail2ban: a fresh host gets the package, the jail, the service enabled and (re)started, then the jail is checked' \
  "$(f2b_run 0 0)" 'env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq fail2ban
systemctl enable fail2ban
systemctl restart fail2ban
fail2ban-client status sshd
rc=0'
expect_eq 'ensure_fail2ban: the jail enables sshd on the journal backend' \
  "$(grep -E '^(\[sshd\]|enabled|backend|mode|maxretry|findtime|bantime)' "${F2B_TMP}/jail.d/ficus-sshd.local" | tr '\n' ' ')" \
  '[sshd] enabled = true backend = systemd mode = normal maxretry = 5 findtime = 10m bantime = 1h '
expect_eq 'ensure_fail2ban: idempotent — installed, jail unchanged, running: no install, no restart' \
  "$(f2b_run 1 1)" 'systemctl enable fail2ban
systemctl is-active --quiet fail2ban
fail2ban-client status sshd
rc=0'
expect_eq 'ensure_fail2ban: a stopped service is restarted even with the jail unchanged' \
  "$(f2b_run 1 0 | grep -c 'systemctl restart fail2ban')" 1
printf '[sshd]\nenabled = false\n' >"${F2B_TMP}/jail.d/ficus-sshd.local"
expect_match 'ensure_fail2ban: an edited jail is put back and the service restarted' "$(f2b_run 1 1)" 'systemctl restart fail2ban'
expect_eq 'ensure_fail2ban: ...with the managed content' "$(grep -c '^enabled = true$' "${F2B_TMP}/jail.d/ficus-sshd.local")" 1
f2b_setting() { # YAML — prints the setting, or "dies" when it is refused
  printf '%s\n' "$1" >"${F2B_TMP}/cfg.yaml"
  (cfg_load "${F2B_TMP}/cfg.yaml" && fail2ban_setting) 2>/dev/null || echo dies
}
if yq_is_mikefarah; then
  # Off unless opted in, on every install mode: on a hosted (artifact) core sshd
  # is reachable only from the control plane, so a ban would lock it out.
  for f2b_mode in artifact git-ssh git-https; do
    expect_eq "fail2ban_setting: off by default (source.mode ${f2b_mode})" \
      "$(f2b_setting "source: {mode: ${f2b_mode}}")" false
  done
  expect_eq 'fail2ban_setting: host.fail2ban: true opts in' "$(f2b_setting 'source: {mode: artifact}
host: {fail2ban: true}')" true
  expect_eq 'fail2ban_setting: host.fail2ban: false stays off' "$(f2b_setting 'host: {fail2ban: false}')" false
  expect_eq 'fail2ban_setting: a non-boolean is refused (never silently off or on)' "$(f2b_setting 'host: {fail2ban: maybe}')" dies
fi
expect_match 'setup-host.sh preflight sets fail2ban up when enabled' \
  "$(sed -n '/^phase_preflight() {/,/^}/p' "${SCRIPT_DIR}/setup-host.sh")" 'FAIL2BAN_ON\} == true \]\]; then'$'\n''    ensure_fail2ban \|\| die'
expect_eq 'FAIL2BAN_JAIL lives under FICUS_HOST_ROOT (no test ever writes the real /etc/fail2ban)' \
  "$(FICUS_HOST_ROOT=/scratch-root FAIL2BAN_JAIL='' bash -c 'source "$1/lib.sh" >/dev/null 2>&1; printf %s "${FAIL2BAN_JAIL}"' _ "${SCRIPT_DIR}")" \
  '/scratch-root/etc/fail2ban/jail.d/ficus-sshd.local'
# The upgrade: never before the migration (E1: nothing restarts before it), and
# never a reason for an upgrade to fail.
f2b_up=$(cat "${SCRIPT_DIR}/upgrade-host.sh")
expect_not_match 'upgrade-host.sh: fail2ban is not set up before the migration (prepare_upgrade_host)' \
  "$(sed -n '/^prepare_upgrade_host() {/,/^}/p' "${SCRIPT_DIR}/upgrade-host.sh")" 'fail2ban'
expect_eq 'upgrade-host.sh: artifact mode sets fail2ban up after the activation committed' \
  "$(awk '/artifact_activate "\$\{SRC_DEST\}"/{a=NR} /host_migrate_commit/ && a && !c{c=NR} /ensure_fail2ban_best_effort/ && c && !f{f=NR} END{print (a && c && f > c) ? "after" : "before-or-missing"}' <<<"${f2b_up}")" after
expect_eq 'upgrade-host.sh: git mode sets fail2ban up after the restart' \
  "$(awk '/^restart_core_services "\$\{CORE_PORT\}"/{r=NR} /ensure_fail2ban_best_effort/{f=NR} END{print (r && f > r) ? "after" : "before-or-missing"}' <<<"${f2b_up}")" after
expect_match 'upgrade-host.sh: an invalid host.fail2ban is read at config-parse time' "${f2b_up}" 'FAIL2BAN_ON=\$\(fail2ban_setting'
f2b_best=$( (
  ensure_fail2ban() { return 1; }
  log_warn() { printf 'warn: %s\n' "$*" >&2; }
  ensure_fail2ban_best_effort && echo rc=0
) 2>&1)
expect_match 'ensure_fail2ban_best_effort: a failure warns and returns 0' "${f2b_best}" 'warn: fail2ban could not be set up.*'$'\n''rc=0'
expect_eq 'ensure_fail2ban_best_effort: nothing on stdout (the upgrade trailer)' \
  "$( (ensure_fail2ban() { echo noise; return 1; }; log_warn() { :; }; ensure_fail2ban_best_effort) 2>/dev/null)" ''
unset f2b_up f2b_best
rm -rf "${F2B_TMP}"
unset -f f2b_run f2b_setting

# --- managed_env_would_change ----------------------------------------------
# The sync restart driver: semantic change detection for managed.env.
AR_STAGE5="${AR_TMP}/stage5"
mkdir -p "${AR_STAGE5}"
expect_eq 'managed_env_would_change: no staged managed.env -> 0' \
  "$(managed_env_would_change "${AR_STAGE5}")" '0'

printf '# header\nKEY=v1\n' >"${AR_STAGE5}/managed.env"
printf '# header\nKEY=v1\n' >"${FICUS_MANAGED_ENV_PATH}"
expect_eq 'managed_env_would_change: identical dest -> 0' \
  "$(managed_env_would_change "${AR_STAGE5}")" '0'

printf '# header\nKEY=v2\n' >"${AR_STAGE5}/managed.env"
expect_eq 'managed_env_would_change: differing dest -> 1' \
  "$(managed_env_would_change "${AR_STAGE5}")" '1'

# Deletion case: the staged file SHRANK (env artifact removed) → changed.
printf '# header\n' >"${AR_STAGE5}/managed.env"
expect_eq 'managed_env_would_change: env deleted (header-only vs vars) -> 1' \
  "$(managed_env_would_change "${AR_STAGE5}")" '1'

# Absent dest + header-only staged file: loads zero vars either way — a
# semantic no-op that must NOT restart the fleet's services.
rm -f "${FICUS_MANAGED_ENV_PATH}"
expect_eq 'managed_env_would_change: absent dest + header-only staged -> 0' \
  "$(managed_env_would_change "${AR_STAGE5}")" '0'
printf '# header\nKEY=v1\n' >"${AR_STAGE5}/managed.env"
expect_eq 'managed_env_would_change: absent dest + staged vars -> 1' \
  "$(managed_env_would_change "${AR_STAGE5}")" '1'

# --- managed.env installs byte for byte; envfile_read -----------------------
AR_STAGE8="${AR_TMP}/stage8"
mkdir -p "${AR_STAGE8}"
printf '# c\r\nFICUS_MANAGED=1\r\nFICUS_X="a b"\nexport FICUS_Y=2\nOLD_Z=3\nPLAIN=1' >"${AR_STAGE8}/managed.env"
rm -f "${FICUS_MANAGED_ENV_PATH}"
install_managed_env "${AR_STAGE8}" 2>/dev/null
expect_eq 'install_managed_env: the staged copy (CRLF, quotes, another prefix, no final newline) installs byte for byte' \
  "$(cmp -s "${AR_STAGE8}/managed.env" "${FICUS_MANAGED_ENV_PATH}" && echo same)" 'same'
expect_eq 'install_managed_env: ...0600' "$(file_mode "${FICUS_MANAGED_ENV_PATH}")" '600'
expect_eq 'managed_env_would_change: ...and reads as unchanged next time' \
  "$(managed_env_would_change "${AR_STAGE8}")" '0'
ar_read=''
printf '# c\nFICUS_ENCRYPTION_KEY=first\n  export FICUS_ENCRYPTION_KEY="ar-read-key"\r\nOLD_ENCRYPTION_KEY=other\n' >"${AR_TMP}/read.env"
envfile_read ar_read "${AR_TMP}/read.env" FICUS_ENCRYPTION_KEY
expect_eq 'envfile_read: the last assignment wins, export and quotes stripped' "${ar_read}" 'ar-read-key'
expect_eq 'envfile_read: an absent key returns 1' \
  "$(envfile_read ar_read "${AR_TMP}/read.env" FICUS_PASSWORD && echo found || echo absent)" 'absent'
expect_eq 'envfile_read: an absent file returns 1' \
  "$(envfile_read ar_read "${AR_TMP}/none.env" FICUS_PASSWORD && echo found || echo absent)" 'absent'

# --- prune_artifacts --------------------------------------------------------
# The deletion half of reconciliation: files not in the manifest are removed,
# listed ones are kept, and everything stays inside FICUS_ARTIFACTS_DIR.
mkdir -p "${FICUS_ARTIFACTS_DIR}"
printf 'KEEP' >"${FICUS_ARTIFACTS_DIR}/apns.pem"
printf 'STALE' >"${FICUS_ARTIFACTS_DIR}/deleted-artifact.pem"
# A sibling OUTSIDE the artifacts dir (the database CA analogue) must survive.
printf 'CA' >"${AR_TMP}/etc-ficus/database-ca.crt"
AR_STAGE6="${AR_TMP}/stage6"
mkdir -p "${AR_STAGE6}"
printf '0600 apns.pem\n' >"${AR_STAGE6}/manifest"
prune_artifacts "${AR_STAGE6}"
expect_eq 'prune_artifacts: manifest-listed file kept' \
  "$([[ -f ${FICUS_ARTIFACTS_DIR}/apns.pem ]] && echo present || echo absent)" 'present'
expect_eq 'prune_artifacts: unlisted file removed' \
  "$([[ -e ${FICUS_ARTIFACTS_DIR}/deleted-artifact.pem ]] && echo present || echo absent)" 'absent'
expect_eq 'prune_artifacts: sibling outside the artifacts dir untouched' \
  "$(cat "${AR_TMP}/etc-ficus/database-ca.crt")" 'CA'

# Empty manifest = "no file artifact should exist": prunes the last one.
: >"${AR_STAGE6}/manifest"
prune_artifacts "${AR_STAGE6}"
expect_eq 'prune_artifacts: empty manifest prunes everything' \
  "$(ls "${FICUS_ARTIFACTS_DIR}" | wc -l | tr -d ' ')" '0'

# No manifest at all fails SAFE: set unknown → prune nothing.
printf 'X' >"${FICUS_ARTIFACTS_DIR}/survivor.pem"
AR_STAGE7="${AR_TMP}/stage7"
mkdir -p "${AR_STAGE7}"
prune_artifacts "${AR_STAGE7}"
expect_eq 'prune_artifacts: no manifest prunes nothing (fail-safe)' \
  "$([[ -f ${FICUS_ARTIFACTS_DIR}/survivor.pem ]] && echo present || echo absent)" 'present'

# --- ensure_managed_env_dropins ---------------------------------------------
# Pre-#689 units (no managed.env EnvironmentFile line) get a drop-in exactly
# once; post-#689 units (inline line) are left alone entirely.
FICUS_SYSTEMD_UNIT_DIR="${AR_TMP}/systemd"
mkdir -p "${FICUS_SYSTEMD_UNIT_DIR}"
# The units and the managed.env path are the host layout's (HL_*).
ME_ENV_LINE="EnvironmentFile=-${HL_ETC}/managed.env"
printf '[Service]\nEnvironmentFile=/srv/core/.env\n' >"${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service"
printf '[Service]\nEnvironmentFile=/srv/core/.env\n' >"${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_WORKER}.service"

ensure_managed_env_dropins
expect_eq 'ensure_managed_env_dropins: pre-#689 unit -> drop-in written + flagged' \
  "${MANAGED_ENV_DROPIN_CHANGED}" '1'
expect_eq 'ensure_managed_env_dropins: drop-in carries exactly the EnvironmentFile stanza' \
  "$(cat "${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service.d/managed-env.conf")" \
  "[Service]"$'\n'"${ME_ENV_LINE}"
expect_eq 'ensure_managed_env_dropins: worker drop-in written too' \
  "$([[ -f ${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_WORKER}.service.d/managed-env.conf ]] && echo present || echo absent)" 'present'

# Second run: drop-ins already correct → NOT flagged (no spurious daemon-reload).
ensure_managed_env_dropins
expect_eq 'ensure_managed_env_dropins: idempotent second run -> unflagged' \
  "${MANAGED_ENV_DROPIN_CHANGED}" '0'

# Post-#689 units already carry the line inline → nothing written, unflagged.
rm -rf "${FICUS_SYSTEMD_UNIT_DIR}"
mkdir -p "${FICUS_SYSTEMD_UNIT_DIR}"
printf '[Service]\nEnvironmentFile=/srv/core/.env\n%s\n' "${ME_ENV_LINE}" \
  >"${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service"
cp "${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service" "${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_WORKER}.service"
ensure_managed_env_dropins
expect_eq 'ensure_managed_env_dropins: inline-line unit -> no drop-in, unflagged' \
  "${MANAGED_ENV_DROPIN_CHANGED}" '0'
expect_eq 'ensure_managed_env_dropins: inline-line unit -> no drop-in dir created' \
  "$([[ -e ${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service.d ]] && echo present || echo absent)" 'absent'

# --- api memory guardrail -----------------------------------------------------
api_template="${SCRIPT_DIR}/systemd/ficus-api.service.tmpl"
worker_template="${SCRIPT_DIR}/systemd/ficus-worker.service.tmpl"
# The guardrail section runs against the layout's api unit (HL_UNIT_API).
GR_API="${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service"
GR_WORKER="${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_WORKER}.service"
for directive in 'MemoryAccounting=yes' 'MemoryHigh=25%' 'MemoryMax=35%' \
  'OOMPolicy=kill' 'Restart=on-failure' 'RestartSec=5s' \
  'StartLimitIntervalSec=300s' 'StartLimitBurst=5'; do
  expect_eq "tau-api unit contains ${directive}" \
    "$(grep -Fxc "${directive}" "${api_template}" || true)" '1'
done
for directive in 'MemoryAccounting=' 'MemoryHigh=' 'MemoryMax=' 'OOMPolicy='; do
  expect_eq "tau-worker unit excludes ${directive}" \
    "$(grep -Fc "${directive}" "${worker_template}" || true)" '0'
done

rm -rf "${FICUS_SYSTEMD_UNIT_DIR}"
mkdir -p "${FICUS_SYSTEMD_UNIT_DIR}"
printf '[Service]\nRestart=on-failure\n' >"${GR_API}"
printf '[Service]\n' >"${GR_WORKER}"
ensure_api_memory_guardrail
expect_eq 'legacy api unit gets memory guardrail and changed flag' "${FICUS_API_MEMORY_GUARDRAIL_CHANGED}" '1'
expected_guardrail=$'[Unit]\nStartLimitIntervalSec=300s\nStartLimitBurst=5\n\n[Service]\nMemoryAccounting=yes\nMemoryHigh=25%\nMemoryMax=35%\nOOMPolicy=kill\nRestart=on-failure\nRestartSec=5s'
expect_eq 'memory guardrail drop-in has exact canonical policy' \
  "$(cat "${GR_API}.d/memory-guardrail.conf")" "${expected_guardrail}"
expect_eq 'worker never gets memory guardrail' \
  "$([[ -e ${GR_WORKER}.d/memory-guardrail.conf ]] && echo present || echo absent)" 'absent'
ensure_api_memory_guardrail
expect_eq 'memory guardrail reconciliation is idempotent' "${FICUS_API_MEMORY_GUARDRAIL_CHANGED}" '0'
printf '%s\n' "${expected_guardrail/MemoryMax=35%/MemoryMax=99%}" \
  >"${GR_API}.d/memory-guardrail.conf"
ensure_api_memory_guardrail
expect_eq 'mutated MemoryMax is repaired and flagged' "${FICUS_API_MEMORY_GUARDRAIL_CHANGED}:$(grep -Fxc 'MemoryMax=35%' "${GR_API}.d/memory-guardrail.conf")" '1:1'
printf '%s\n' "${expected_guardrail/OOMPolicy=kill/OOMPolicy=continue}" \
  >"${GR_API}.d/memory-guardrail.conf"
ensure_api_memory_guardrail
expect_eq 'mutated OOMPolicy is repaired and flagged' "${FICUS_API_MEMORY_GUARDRAIL_CHANGED}:$(grep -Fxc 'OOMPolicy=kill' "${GR_API}.d/memory-guardrail.conf")" '1:1'
printf '%s\n' "${expected_guardrail/Restart=on-failure/Restart=always}" \
  >"${GR_API}.d/memory-guardrail.conf"
ensure_api_memory_guardrail
expect_eq 'mutated Restart is repaired and flagged' "${FICUS_API_MEMORY_GUARDRAIL_CHANGED}:$(grep -Fxc 'Restart=on-failure' "${GR_API}.d/memory-guardrail.conf")" '1:1'
printf '%s\nMemoryMax=infinity\n' "${expected_guardrail}" >"${GR_API}"
ensure_api_memory_guardrail
expect_eq 'later conflicting MemoryMax keeps canonical managed drop-in' \
  "${FICUS_API_MEMORY_GUARDRAIL_CHANGED}:$(grep -Fxc 'MemoryMax=35%' "${GR_API}.d/memory-guardrail.conf")" '0:1'
rm -rf "${GR_API}.d"
printf '[Service]\nStartLimitIntervalSec=300s\nStartLimitBurst=5\nMemoryAccounting=yes\nMemoryHigh=25%%\nMemoryMax=35%%\nOOMPolicy=kill\nRestart=on-failure\nRestartSec=5s\n' >"${GR_API}"
ensure_api_memory_guardrail
expect_eq 'unit directives in wrong section require canonical managed drop-in' \
  "${FICUS_API_MEMORY_GUARDRAIL_CHANGED}:$([[ -f ${GR_API}.d/memory-guardrail.conf ]] && echo present || echo absent)" '1:present'

rm -rf "${GR_API}.d"
printf '%s\n' "${expected_guardrail}" >"${GR_API}"
ensure_api_memory_guardrail
expect_eq 'inline canonical policy needs no managed drop-in' \
  "${FICUS_API_MEMORY_GUARDRAIL_CHANGED}:$([[ -e ${GR_API}.d/memory-guardrail.conf ]] && echo present || echo absent)" '0:absent'
mkdir -p "${GR_API}.d"
printf '[Service]\nMemoryMax=infinity\nOOMPolicy=continue\nRestart=no\n' >"${GR_API}.d/zzzzz-local.conf"
ensure_api_memory_guardrail
ordered_guardrail=$(find "${GR_API}.d" -maxdepth 1 -name "*.${HL_GUARDRAIL_SUFFIX}" -print)
expect_eq 'lexically later conflict installs a provably final managed policy and flags change' \
  "${FICUS_API_MEMORY_GUARDRAIL_CHANGED}:$(tail -n 6 "${ordered_guardrail}" | tr '\n' ' ')" \
  '1:MemoryAccounting=yes MemoryHigh=25% MemoryMax=35% OOMPolicy=kill Restart=on-failure RestartSec=5s '
expect_eq 'lexically later conflicting unrelated drop-in is preserved' \
  "$(cat "${GR_API}.d/zzzzz-local.conf")" $'[Service]\nMemoryMax=infinity\nOOMPolicy=continue\nRestart=no'
ensure_api_memory_guardrail
expect_eq 'dynamic final managed policy is idempotent on second run' "${FICUS_API_MEMORY_GUARDRAIL_CHANGED}" '0'
expect_eq 'dynamic managed filename sorts after the conflicting drop-in' \
  "$([[ $(basename "${ordered_guardrail}") > zzzzz-local.conf ]] && echo yes || echo no)" 'yes'


rm -rf "${AR_TMP}"
source "${SCRIPT_DIR}/lib.sh"

# Delivery paths must reconcile before reloading/restarting systemd.
for caller in setup-host.sh upgrade-host.sh; do
  guard_line=$(grep -n 'ensure_api_memory_guardrail' "${SCRIPT_DIR}/${caller}" | head -1 | cut -d: -f1)
  action_line=$(grep -nE 'systemctl daemon-reload|restart_core_services' "${SCRIPT_DIR}/${caller}" | tail -1 | cut -d: -f1)
  expect_eq "${caller} reconciles api guardrail before service action" \
    "$([[ ${guard_line} -lt ${action_line} ]] && echo yes || echo no)" 'yes'
done
expect_eq 'apply-artifacts emits api guardrail marker after existing markers' \
  "$(tail -3 "${SCRIPT_DIR}/apply-artifacts.sh" | grep -c '^echo "FICUS_.*_CHANGED=' || true)" '3'

# --- setup-host.sh --dry-run: restore phase gating -------------------------
# The restore step must appear in the plan ONLY when FICUS_SETUP_RESTORE_URL is
# set, and a restore plan must NEVER print the presigned URL's query string
# (it is a credential). A non-restore dry-run must be byte-identical to before
# this feature — so the same config with no restore env vars must contain no
# 'restore' plan text at all.
if yq_is_mikefarah; then
  SH_TMP=$(mktemp -d)
  cat >"${SH_TMP}/restore.yaml" <<'EOF'
source:
  mode: git-https
  repo: https://github.com/ficushq/ficus.git
  ref: main
core:
  origin: https://acme.ficus.sh
database:
  mode: external
runtime:
  sandbox: docker-socket
secrets:
  password_env: PLATFORM_FICUS_PASSWORD
ai:
  provider: openai-codex
  key_env: ''
  model: openai-codex:gpt-5.5
provision:
  provider: digitalocean
  name: acme
EOF

  # With restore env set: Phase 3.5 present, URL query string absent.
  sh_restore_out=$(FICUS_SETUP_DATABASE_DSN='postgres://u:p@h:5432/tau' \
    FICUS_SETUP_RESTORE_URL='https://s3.example.com/b/tenants/src/2026-08-01.tar.gz.enc?X-Amz-Signature=SECRETSIG&X-Amz-Expires=7200' \
    FICUS_SETUP_RESTORE_PASSPHRASE='pass' FICUS_SETUP_RESTORE_STRIP_CREDENTIALS=1 \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${SH_TMP}/restore.yaml" --dry-run 2>/dev/null)
  expect_eq 'setup-host --dry-run: restore config includes the restore phase' \
    "$([[ ${sh_restore_out} == *'Phase 3.5 — restore from backup'* ]] && echo yes || echo no)" 'yes'
  expect_eq 'setup-host --dry-run: restore config includes the base URL (query stripped)' \
    "$([[ ${sh_restore_out} == *'https://s3.example.com/b/tenants/src/2026-08-01.tar.gz.enc'* ]] && echo yes || echo no)" 'yes'
  expect_eq 'setup-host --dry-run: the presigned URL query string (a credential) never appears' \
    "$([[ ${sh_restore_out} == *SECRETSIG* ]] && echo leaked || echo hidden)" 'hidden'
  expect_eq 'setup-host --dry-run: cross-subdomain restore mentions the credential strip' \
    "$([[ ${sh_restore_out} == *'DELETE FROM user_credentials'* ]] && echo yes || echo no)" 'yes'

  # Without restore env: no restore phase, no restore text at all.
  sh_plain_out=$(FICUS_SETUP_DATABASE_DSN='postgres://u:p@h:5432/tau' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${SH_TMP}/restore.yaml" --dry-run 2>/dev/null)
  expect_eq 'setup-host --dry-run: non-restore config has no restore phase' \
    "$([[ ${sh_plain_out} == *'restore from backup'* ]] && echo present || echo absent)" 'absent'

  # An existing .env on FICUS_ names: the plan reads each secret ("existing"),
  # never generates one.
  mkdir -p "${SH_TMP}/dest"
  printf 'FICUS_ENCRYPTION_KEY=cur-key\nFICUS_PASSWORD=cur-pw\nFICUS_INTERNAL_EVENT_TOKEN=cur-tok\n' >"${SH_TMP}/dest/.env"
  yq -i ".source.dest = \"${SH_TMP}/dest\"" "${SH_TMP}/restore.yaml"
  printf '{"ficusHostLayout":2}\n' >"${SH_TMP}/dest/package.json"
  sh_cur_out=$(FICUS_SETUP_DATABASE_DSN='postgres://u:p@h:5432/db' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${SH_TMP}/restore.yaml" --dry-run 2>/dev/null)
  expect_eq 'setup-host --dry-run: an existing FICUS_ encryption key is "existing", not generated' \
    "$(grep -c "FICUS_ENCRYPTION_KEY from: existing ${SH_TMP}/dest/.env" <<<"${sh_cur_out}")" '1'
  expect_eq 'setup-host --dry-run: ...and so are the password and event token' \
    "$(grep -c -e "FICUS_PASSWORD (bootstrap bearer) from: existing" -e "FICUS_INTERNAL_EVENT_TOKEN (api↔worker event transport) from: existing" <<<"${sh_cur_out}")" '2'

  # A host whose .env predates the Ficus naming (its key under another
  # prefix only): even a dry run refuses, naming the key and never a value,
  # and never plans a generated key beside it.
  printf '%s=old-key\nOLD_PASSWORD=old-pw\n' "${PFK}" >"${SH_TMP}/dest/.env"
  sh_old_rc=0
  sh_old_out=$(FICUS_SETUP_DATABASE_DSN='postgres://u:p@h:5432/db' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${SH_TMP}/restore.yaml" --dry-run 2>&1) || sh_old_rc=$?
  expect_eq 'setup-host --dry-run: a pre-Ficus .env stops the run' "${sh_old_rc}" '1'
  expect_match 'setup-host --dry-run: ...naming the key and the bridge release' "${sh_old_out}" \
    "predate the Ficus naming \\(found ${PFK}\\); upgrade it through the ficus-rename-bridge Core release first"
  expect_eq 'setup-host --dry-run: ...never a value, and never "generated"' \
    "$(grep -c -e 'old-key' -e 'old-pw' -e 'generated' <<<"${sh_old_out}" || true)" '0'
  expect_eq 'setup-host --dry-run: ...and the .env is untouched' "$(cat "${SH_TMP}/dest/.env")" "${PFK}"$'=old-key\nOLD_PASSWORD=old-pw'

  rm -rf "${SH_TMP}"
else
  log_warn "mikefarah yq not on PATH — skipping setup-host.sh restore dry-run tests"
fi

# --- setup-host.sh --dry-run: the host layout --------------------------------
# A fresh host is set up on the Ficus host layout: its dry run names the Ficus
# install root, etc dir, units and container database. A host that already
# has the legacy api unit keeps the layout it is on (the names from lib.sh's
# HL_LEGACY_* constants, never retyped). A fresh host whose external DSN still
# names the CA under the legacy etc dir plans the compat link.
if yq_is_mikefarah; then
  HLD_TMP=$(mktemp -d)
  cat >"${HLD_TMP}/fresh.yaml" <<'EOF'
source:
  mode: git-https
  repo: https://example.invalid/core.git
core:
  origin: https://acme.ficus.sh
  run_user: root
database:
  mode: container
runtime:
  sandbox: docker-socket
backup:
  enabled: true
  s3_endpoint: https://s3.example.com
  s3_region: us-east-1
  s3_bucket: acme-backups
  s3_prefix: tenants/acme
EOF
  hld_run() { # HOST_ROOT CONFIG [ENV...]
    local root=$1 cfg=$2
    shift 2
    env FICUS_HOST_ROOT="${root}" FICUS_SYSTEMD_UNIT_DIR="${root}/etc/systemd/system" "$@" \
      bash "${SCRIPT_DIR}/setup-host.sh" --config "${cfg}" --dry-run 2>&1
  }
  mkdir -p "${HLD_TMP}/fresh/etc/systemd/system"
  hld_out=$(hld_run "${HLD_TMP}/fresh" "${HLD_TMP}/fresh.yaml") || true
  expect_match 'setup-host --dry-run (fresh host): the install root is /opt/ficus-core' "${hld_out}" 'clone .* → /opt/ficus-core '
  expect_match 'setup-host --dry-run (fresh host): the etc dir is /etc/ficus' "${hld_out}" "write ${HLD_TMP}/fresh/etc/ficus/backup.env "
  expect_match 'setup-host --dry-run (fresh host): the units are ficus-api / ficus-worker (with the legacy Alias= while the bridge lasts)' \
    "${hld_out}" "install /etc/systemd/system/ficus-api.service:.*enable ficus-api ficus-worker"
  expect_match 'setup-host --dry-run (fresh host): the container is ficus-postgres on ficus-pgdata, database ficus' \
    "${hld_out}" "docker run -d --name ficus-postgres .* -v ficus-pgdata:/var/lib/postgresql .*ensure database 'ficus' exists"
  expect_match "setup-host --dry-run (fresh host): the DSN names the database ficus" "${hld_out}" 'DATABASE_URL=postgres://postgres:<redacted>@127\.0\.0\.1:5432/ficus'
  expect_match 'setup-host --dry-run (fresh host): the .env names HOME_DIR explicitly (layout 2)' "${hld_out}" "\\| HOME_DIR=[^ ]*/${HL_NEW_HOME_NAME//./\\.}"
  expect_match 'setup-host --dry-run (fresh host): the backup HOME_DIR is .ficus, the unit ficus-backup' \
    "${hld_out}" "HOME_DIR resolved to: [^ ]*/\\.ficus.*install ficus-backup\\.service \\+ ficus-backup\\.timer"
  # A fresh host, external DSN naming the CA under the legacy etc dir (URL-encoded).
  hld_dsn="postgresql://tenant_x:pw@db.example:25060/x?sslmode=verify-full&sslrootcert=$(printf '%s/database-ca.crt' "${HL_LEGACY_ETC}" | sed 's:/:%2F:g')"
  printf 'ca\n' >"${HLD_TMP}/ca.crt"
  yq -i ".database.mode = \"external\" | .database.ca_path = \"${HLD_TMP}/ca.crt\"" "${HLD_TMP}/fresh.yaml"
  hld_out=$(hld_run "${HLD_TMP}/fresh" "${HLD_TMP}/fresh.yaml" FICUS_SETUP_DATABASE_DSN="${hld_dsn}") || true
  expect_match 'setup-host --dry-run refuses a legacy CA DSN before effects' \
    "${hld_out}" 'ficus-host-layout-bridge'
  hld_out=$(hld_run "${HLD_TMP}/fresh" "${HLD_TMP}/fresh.yaml" FICUS_SETUP_DATABASE_DSN="${hld_dsn//${HL_LEGACY_ETC##*/}%2F/ficus%2F}") || true
  expect_eq 'setup-host --dry-run (fresh host, DSN names /etc/ficus): no compat link' \
    "$([[ ${hld_out} == *"link ${HLD_TMP}/fresh${HL_LEGACY_ETC}"* ]] && echo link || echo none)" 'none'
  rm -rf "${HLD_TMP}"
  unset -f hld_run
else
  log_warn "mikefarah yq not on PATH — skipping the setup-host.sh host layout dry-run tests"
fi

# --- the container database keeps the PostgreSQL version of its volume -------
# docker is a stub: VOLUME_RC/VOLUME_ERR answer `volume inspect`, LIST_RC/LIST
# the listing of the databases in the volume.
vpm_run() { # VOLUME_RC VOLUME_ERR LIST_RC LIST
  (
    as_root() {
      case "$2 $3" in
        'volume inspect') printf '%s\n' "${vpm_volume_err}"; return "${vpm_volume_rc}" ;;
        'run --rm') printf '%s' "${vpm_list}"; return "${vpm_list_rc}" ;;
        *) printf 'unexpected: %s\n' "$*" >&2; return 99 ;;
      esac
    }
    vpm_volume_rc=$1 vpm_volume_err=$2 vpm_list_rc=$3 vpm_list=$4
    volume_postgres_major ficus-pgdata
    printf 'major=%s' "${VOLUME_POSTGRES_MAJOR}"
  ) 2>&1 || true
}
expect_eq 'volume_postgres_major: a volume that does not exist yet has no version' \
  "$(vpm_run 1 'Error response from daemon: get ficus-pgdata: no such volume' 99 '')" 'major='
expect_eq 'volume_postgres_major: an empty volume has no version' "$(vpm_run 0 '[]' 0 '')" 'major='
expect_eq 'volume_postgres_major: PostgreSQL 18 data' "$(vpm_run 0 '[]' 0 $'18/docker 18\n')" 'major=18'
expect_eq 'volume_postgres_major: PostgreSQL 19 data' "$(vpm_run 0 '[]' 0 $'19/docker 19\n')" 'major=19'
expect_eq 'volume_postgres_major: a leftover of an older layout does not hide the current data' \
  "$(vpm_run 0 '[]' 0 $'data 17\n18/docker 18\n')" 'major=18'
vpm_out=$(vpm_run 0 '[]' 0 $'18/docker 18\n19/docker 19\n')
expect_match 'volume_postgres_major: two databases die' "${vpm_out}" 'holds PostgreSQL 18 in 18/docker, PostgreSQL 19 in 19/docker'
expect_not_match 'volume_postgres_major: two databases never pick one' "${vpm_out}" 'major='
expect_match 'volume_postgres_major: only an older layout dies' "$(vpm_run 0 '[]' 0 $'data 17\n')" 'holds PostgreSQL 17 in data'
expect_match 'volume_postgres_major: docker not answering is not a new volume' \
  "$(vpm_run 1 'Cannot connect to the Docker daemon' 0 '')" 'cannot inspect the docker volume'
expect_match 'volume_postgres_major: a failed listing is not an empty volume' \
  "$(vpm_run 0 '[]' 125 '')" 'no database was started'
unset -f vpm_run

# --- the entrypoints adopt the host layout right after their reconcile -------
# Each reconcile may finish the host layout migration (in a subshell) or reverse
# it, so the layout lib.sh resolved at source time can be stale: every
# entrypoint runs host_layout_adopt right after it, BEFORE its first use of a
# path (require_host_env_ready reads <dest>/.env; apply-artifacts.sh installs
# under the etc dir). setup-host.sh then re-derives its layout globals, and does
# so again after its host_migrate moved the host.
hla_order() { # FILE LINE... — the line number of each exact LINE's first occurrence, joined by <
  local f=$1 p out=''
  shift
  for p in "$@"; do out+="$(grep -nxF -m1 -- "${p}" "${SCRIPT_DIR}/${f}" | cut -d: -f1)<"; done
  printf '%s' "${out%<}"
}
hla_sorted() { # "a<b<c" → yes when strictly ascending and every one found
  local IFS='<' n prev=0
  for n in $1; do [[ -n ${n} && ${n} -gt ${prev} ]] || { echo no; return; }; prev=${n}; done
  echo yes
}
expect_eq 'upgrade-host.sh: reconcile → traps → host_layout_adopt → SRC_DEST again → require_host_env_ready' \
  "$(hla_sorted "$(hla_order upgrade-host.sh 'host_migrate_reconcile || reconcile_rc=$?' 'host_migrate_install_traps' 'host_layout_adopt --no-repair' 'require_host_env_ready')")" 'yes'
# The Caddyfile is validated and swapped after the host checks and BEFORE
# either mode moves Core, so a failure leaves Core and the Caddyfile as they were.
expect_eq 'upgrade-host.sh: require_host_env_ready → caddy prepare → caddy apply → artifact/git modes' \
  "$(hla_sorted "$(hla_order upgrade-host.sh 'require_host_env_ready' '  upgrade_caddy_prepare "${SRC_DEST}/.env"' '  upgrade_caddy_apply' 'artifact_upgrade() {' 'if [[ ${ARTIFACT_MODE} -eq 1 ]]; then')")" 'yes'
expect_eq 'upgrade-host.sh: SRC_DEST is read again right after the adopt' \
  "$(grep -A1 -x 'host_layout_adopt --no-repair' "${SCRIPT_DIR}/upgrade-host.sh" | tail -n 1)" 'SRC_DEST=$(cfg_source_dest)'
expect_eq 'apply-artifacts.sh: reconcile → host_layout_adopt → the PENDING refusal → require_host_env_ready' \
  "$(hla_sorted "$(hla_order apply-artifacts.sh '  host_migrate_reconcile || reconcile_rc=$?' '  host_layout_adopt --no-repair' '  [[ ! -e $(host_migrate_backup_root)/PENDING ]] ||' '  require_host_env_ready')")" 'yes'
expect_eq 'setup-host.sh: reconcile → traps → host_layout_adopt → resolve_layout_globals → require_host_env_ready' \
  "$(hla_sorted "$(hla_order setup-host.sh '  host_migrate_reconcile || reconcile_rc=$?' '  host_migrate_install_traps' '  host_layout_adopt --no-repair' '  resolve_layout_globals' 'require_host_env_ready')")" 'yes'
expect_eq 'setup-host.sh: resolve_layout_globals follows its host_migrate' \
  "$(grep -A1 -F 'host_migrate "${ARTIFACT_RELEASE_DIR:-${SRC_DEST}}"' "${SCRIPT_DIR}/setup-host.sh" | tail -n 1)" 'resolve_layout_globals'
expect_eq 'the hooks: the host layout wrappers in upgrade-host.sh and setup-host.sh (whose pre-flip hook is the restore rebase)' \
  "$(grep -hoE 'ARTIFACT_(PREFLIP|ROLLBACK)_HOOK=[a-z_]+' "${SCRIPT_DIR}/upgrade-host.sh" "${SCRIPT_DIR}/setup-host.sh" | tr '\n' ' ')" \
  'ARTIFACT_PREFLIP_HOOK=host_migrate_for ARTIFACT_ROLLBACK_HOOK=host_layout_rollback_hook ARTIFACT_ROLLBACK_HOOK=host_layout_rollback_hook ARTIFACT_PREFLIP_HOOK=restore_rebase_stored_home '
# setup-host.sh's resolve_layout_globals, lifted out of the file: every
# layout-derived global follows the layout resolved last.
hla_globals() { # LAYOUT
  (
    host_layout_resolve "$1"
    # shellcheck disable=SC2034 # read by the lifted resolve_layout_globals
    CFG_FILE=${HLA_CFG} BACKUP_ENABLE=true CORE_ENV_HOME_DIR='' RUN_USER_HOME=${HLA_HOME}
    eval "$(sed -n '/^resolve_layout_globals() {$/,/^}$/p' "${SCRIPT_DIR}/setup-host.sh")"
    resolve_layout_globals
    printf '%s|%s|%s|%s|%s|%s|%s' "${SRC_DEST}" "${ENV_FILE}" "${DB_CONTAINER}" "${DB_VOLUME}" "${DB_NAME}" "${UPDATE_SUDOERS_FILE#"${FICUS_HOST_ROOT:-}"}" "${BACKUP_HOME_DIR}"
  )
}
if yq_is_mikefarah; then
  HLA_CFG=$(mktemp)
  printf 'source:\n  mode: artifact\n' >"${HLA_CFG}"
  HLA_HOME=$(mktemp -d) # the run user's home: a fresh one first
  expect_eq "setup-host.sh resolve_layout_globals on layout 2 (fresh home): the Ficus names" "$(hla_globals 2)" \
    "${HL_NEW_DEST}|${HL_NEW_DEST}/.env|${HL_NEW_DB_CONTAINER}|${HL_NEW_DB_VOLUME}|${HL_NEW_DB_NAME}|${HL_NEW_SUDOERS}|${HLA_HOME}/${HL_NEW_HOME_NAME}"
  mkdir -p "${HLA_HOME}/${HL_LEGACY_HOME_NAME}/sessions" # Core's data in the legacy home
  expect_match 'setup-host.sh refuses to hide a real legacy data HOME' "$(hla_globals 1 2>&1 || true)" 'ficus-host-layout-bridge'
  rm -rf "${HLA_HOME}"
  rm -f "${HLA_CFG}"
fi
# The update sudoers rule: the layout's units — plus the legacy spellings on
# layout 2 while the Alias= bridge lasts.
hla_sudoers() { # LAYOUT
  (
    host_layout_resolve "$1"
    RUN_USER=svc
    eval "$(sed -n '/^update_sudoers_content() {$/,/^}$/p' "${SCRIPT_DIR}/setup-host.sh")"
    update_sudoers_content
  )
}
expect_eq 'setup-host.sh update_sudoers_content on layout 2: the ficus units and the legacy spellings' "$(hla_sudoers 2)" \
  "$(host_layout_sudoers_content svc)"
expect_eq 'finalized sudoers names canonical units only' "$(hla_sudoers 2)" 'svc ALL=(root) NOPASSWD: /usr/bin/systemctl restart ficus-api, /usr/bin/systemctl restart ficus-worker'
unset -f hla_order hla_sorted hla_globals hla_sudoers

# --- setup-host.sh --dry-run: platform-managed artifacts phase -------------
# Phase 5.5 appears ONLY when artifacts.dir is set; the rendered units carry
# the optional managed.env EnvironmentFile line; and NO credential value ever
# reaches the plan output (only file names + modes from the manifest do).
if yq_is_mikefarah; then
  AH_TMP=$(mktemp -d)
  mkdir -p "${AH_TMP}/stage/files"
  printf '# header\nSES_SMTP_PASSWORD=TOPSECRETVALUE\n' >"${AH_TMP}/stage/managed.env"
  printf 'APNS' >"${AH_TMP}/stage/files/apns.pem"
  printf '0600 apns.pem\n' >"${AH_TMP}/stage/manifest"
  cat >"${AH_TMP}/base.yaml" <<EOF
source:
  mode: git-https
  repo: https://github.com/ficushq/ficus.git
  ref: main
core:
  origin: https://acme.ficus.sh
database:
  mode: external
runtime:
  sandbox: docker-socket
secrets:
  password_env: PLATFORM_FICUS_PASSWORD
ai:
  provider: openai-codex
  key_env: ''
  model: openai-codex:gpt-5.5
provision:
  provider: digitalocean
  name: acme
artifacts:
  dir: ${AH_TMP}/stage
EOF

  ah_out=$(FICUS_SETUP_DATABASE_DSN='postgres://u:p@h:5432/tau' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${AH_TMP}/base.yaml" --dry-run 2>/dev/null)
  expect_eq 'setup-host --dry-run: artifacts.dir set shows Phase 5.5' \
    "$([[ ${ah_out} == *'Phase 5.5 — platform-managed artifacts'* ]] && echo yes || echo no)" 'yes'
  expect_eq 'setup-host --dry-run: the managed.env credential VALUE is never printed' \
    "$([[ ${ah_out} == *TOPSECRETVALUE* ]] && echo leaked || echo hidden)" 'hidden'
  expect_eq 'setup-host --dry-run: the manifest file name + mode are shown' \
    "$([[ ${ah_out} == *'0600 apns.pem'* ]] && echo yes || echo no)" 'yes'
  expect_eq 'setup-host --dry-run: rendered units carry the optional managed.env EnvironmentFile line' \
    "$([[ ${ah_out} == *'EnvironmentFile=-/etc/ficus/managed.env'* ]] && echo yes || echo no)" 'yes'

  # No artifacts.dir → no Phase 5.5 at all (byte-identical to before this feature).
  yq -i 'del(.artifacts)' "${AH_TMP}/base.yaml"
  ah_plain=$(FICUS_SETUP_DATABASE_DSN='postgres://u:p@h:5432/tau' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${AH_TMP}/base.yaml" --dry-run 2>/dev/null)
  expect_eq 'setup-host --dry-run: no artifacts.dir means no artifacts phase' \
    "$([[ ${ah_plain} == *'platform-managed artifacts'* ]] && echo present || echo absent)" 'absent'

  rm -rf "${AH_TMP}"
else
  log_warn "mikefarah yq not on PATH — skipping setup-host.sh artifacts dry-run tests"
fi

# --- seed.sh / setup-host.sh --dry-run: ai:/squad seeding becomes optional --
# Provision-time seeding (starter squad + AI provider account) is being
# replaced by the in-app onboarding checklist
# (docs/history/superpowers/plans/2026-08-05-onboarding-checklist.md, Task 4). The
# toolkit must keep working UNCHANGED for self-hosters who explicitly
# configure ai:/squad — but a config with neither section must provision
# cleanly and seed nothing (setup-host.sh must not die on the old
# unconditional `cfg_require '.ai.model'`).
if yq_is_mikefarah; then
  SEED_TMP=$(mktemp -d)

  # Config WITH explicit ai: + squad — self-hosters keep today's exact
  # behaviour. Uses an api-key provider (not openai-codex) so this also
  # exercises the AI key resolution / "AI provider key from:" plan line that
  # the old code ran unconditionally.
  cat >"${SEED_TMP}/full.yaml" <<'EOF'
source:
  mode: git-https
  repo: https://github.com/ficushq/ficus.git
  ref: main
core:
  origin: https://acme.ficus.sh
database:
  mode: external
runtime:
  sandbox: docker-socket
secrets:
  password_env: PLATFORM_FICUS_PASSWORD
ai:
  provider: openai
  key_env: ''
  model: openai:gpt-5.5
squad:
  name: starter
  purpose: first squad for the new tenant
  agent:
    type: engineer
    model: ''
EOF

  # Config with NEITHER section — the new opt-in default.
  cat >"${SEED_TMP}/minimal.yaml" <<'EOF'
source:
  mode: git-https
  repo: https://github.com/ficushq/ficus.git
  ref: main
core:
  origin: https://acme.ficus.sh
database:
  mode: external
runtime:
  sandbox: docker-socket
secrets:
  password_env: PLATFORM_FICUS_PASSWORD
EOF

  # -- seed.sh --dry-run directly: explicit ai:+squad keeps today's exact plan
  # lines (byte-identical format strings; only reached via the new presence
  # guard, which is true here).
  seed_full_out=$(env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY \
    bash "${SCRIPT_DIR}/seed.sh" --config "${SEED_TMP}/full.yaml" --dry-run 2>/dev/null)
  expect_match 'seed.sh dry-run (explicit ai+squad): provider plan unchanged' \
    "${seed_full_out}" 'provider:       POST /api/provider-auth/openai/accounts \{key: \$OPENAI_API_KEY \(<empty>\), label: setup\}'
  expect_match 'seed.sh dry-run (explicit ai+squad): squad plan unchanged' \
    "${seed_full_out}" 'squad:          POST /api/squads \{name: starter, purpose: first squad for the new tenant\}'
  expect_match 'seed.sh dry-run (explicit ai+squad): agent plan unchanged, model falls back to ai.model' \
    "${seed_full_out}" 'agent:          POST /api/squads/<id>/spawn \{agentTypeId: engineer, model: openai:gpt-5.5\}'

  # -- seed.sh --dry-run directly: minimal config (no ai:, no squad.name)
  # reports both skipped and plans NO provider/squad/agent API call.
  seed_min_out=$(bash "${SCRIPT_DIR}/seed.sh" --config "${SEED_TMP}/minimal.yaml" --dry-run 2>/dev/null)
  expect_match 'seed.sh dry-run (no ai/squad): provider seeding reports skipped' \
    "${seed_min_out}" 'provider:       no ai.model in config — SKIP'
  expect_match 'seed.sh dry-run (no ai/squad): squad seeding reports skipped' \
    "${seed_min_out}" 'squad:          no squad.name in config — SKIP'
  expect_eq 'seed.sh dry-run (no ai/squad): no provider API call planned' \
    "$([[ ${seed_min_out} == *'POST /api/provider-auth'* ]] && echo present || echo absent)" 'absent'
  expect_eq 'seed.sh dry-run (no ai/squad): no squad-create API call planned' \
    "$([[ ${seed_min_out} == *'POST /api/squads {name:'* ]] && echo present || echo absent)" 'absent'
  expect_eq 'seed.sh dry-run (no ai/squad): no agent-spawn API call planned' \
    "$([[ ${seed_min_out} == *'POST /api/squads/<id>/spawn'* ]] && echo present || echo absent)" 'absent'

  # -- guard branches: the provider api_expect and the squad/agent api_expect
  # calls in seed.sh's EXECUTE path must sit lexically nested inside the
  # AI_SECTION_PRESENT / SQUAD_NAME presence guards (2-space indent under an
  # else branch), not run unconditionally — so a config with neither section
  # never reaches them, matching the dry-run plan above. Same technique as
  # the phase_step guard below (grep over the real source, not a description
  # of it).
  SEED_PROVIDER_BLOCK=$(mktemp)
  sed -n '/^# ---------------------------------------------------------------- provider$/,/^# ---------------------------------------------------------------- exe key$/p' \
    "${SCRIPT_DIR}/seed.sh" >"${SEED_PROVIDER_BLOCK}"
  expect_eq 'seed.sh: provider seeding is gated behind an AI_SECTION_PRESENT check' \
    "$(grep -cE '^if \[\[ \$\{AI_SECTION_PRESENT\} -eq 0 \]\]; then' "${SEED_PROVIDER_BLOCK}")" '1'
  expect_eq 'seed.sh: the provider-auth api_expect call is nested inside that guard' \
    "$(grep -cE '^[[:space:]]+api_expect GET "/api/provider-auth/\$\{AI_PROVIDER\}/accounts"' "${SEED_PROVIDER_BLOCK}")" '1'
  expect_eq 'seed.sh: no unguarded (top-level) provider-auth api_expect call' \
    "$(grep -cE '^api_expect.*provider-auth' "${SEED_PROVIDER_BLOCK}")" '0'
  rm -f "${SEED_PROVIDER_BLOCK}"

  SEED_SQUAD_BLOCK=$(mktemp)
  sed -n '/^# ---------------------------------------------------------------- squad$/,$p' \
    "${SCRIPT_DIR}/seed.sh" >"${SEED_SQUAD_BLOCK}"
  expect_eq 'seed.sh: squad/agent seeding is gated behind a SQUAD_NAME emptiness check' \
    "$(grep -cE '^if \[\[ -z \$\{SQUAD_NAME\} \]\]; then' "${SEED_SQUAD_BLOCK}")" '1'
  expect_eq 'seed.sh: the squad-create api_expect call is nested inside that guard' \
    "$(grep -cE "^[[:space:]]+api_expect POST '/api/squads'" "${SEED_SQUAD_BLOCK}")" '1'
  expect_eq 'seed.sh: the agent-spawn api_expect call is nested inside that guard' \
    "$(grep -cE '^[[:space:]]+api_expect POST "/api/squads/\$\{SQUAD_ID\}/spawn"' "${SEED_SQUAD_BLOCK}")" '1'
  expect_eq 'seed.sh: no unguarded (top-level) squad-create api_expect call' \
    "$(grep -cE "^api_expect POST '/api/squads'" "${SEED_SQUAD_BLOCK}")" '0'
  rm -f "${SEED_SQUAD_BLOCK}"

  # -- setup-host.sh --dry-run: minimal config (no ai:, no squad.name)
  # succeeds — it must NOT die on the old unconditional `.ai.model` require —
  # and its delegated Phase 7 (seed.sh --dry-run) reports both skipped.
  sh_min_rc=0
  sh_min_out=$(FICUS_SETUP_DATABASE_DSN='postgres://u:p@h:5432/tau' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${SEED_TMP}/minimal.yaml" --dry-run 2>&1) || sh_min_rc=$?
  expect_eq 'setup-host --dry-run (no ai/squad): exits 0 (does not die on missing ai.model)' "${sh_min_rc}" '0'
  expect_match 'setup-host --dry-run (no ai/squad): delegated seed plan reports provider skipped' \
    "${sh_min_out}" 'provider:       no ai.model in config — SKIP'
  expect_match 'setup-host --dry-run (no ai/squad): delegated seed plan reports squad skipped' \
    "${sh_min_out}" 'squad:          no squad.name in config — SKIP'
  expect_eq 'setup-host --dry-run (no ai/squad): no "AI provider key from" plan line' \
    "$([[ ${sh_min_out} == *'AI provider key from:'* ]] && echo present || echo absent)" 'absent'

  # -- setup-host.sh --dry-run: explicit ai:+squad config is unchanged —
  # the "AI provider key from:" line still appears, and the delegated seed
  # plan still shows the real squad/agent creation calls.
  sh_full_out=$(env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY FICUS_SETUP_DATABASE_DSN='postgres://u:p@h:5432/tau' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${SEED_TMP}/full.yaml" --dry-run 2>/dev/null)
  expect_match 'setup-host --dry-run (explicit ai+squad): AI provider key plan line unchanged' \
    "${sh_full_out}" 'AI provider key from: \$OPENAI_API_KEY \(unset — would prompt on a TTY, else fail\)'
  expect_match 'setup-host --dry-run (explicit ai+squad): delegated squad plan unchanged' \
    "${sh_full_out}" 'squad:          POST /api/squads \{name: starter, purpose: first squad for the new tenant\}'

  # -- CRITICAL regression: presence must key off ai.model, NOT ai.provider.
  # ai.provider has its own non-empty default ('openai'), so a config that
  # sets ONLY ai.model (relying on that default, exactly like the config
  # this toolkit required pre-change) must still seed a provider account —
  # not silently skip because ai.provider was never written down.
  cat >"${SEED_TMP}/partial-ai.yaml" <<'EOF'
source:
  mode: git-https
  repo: https://github.com/ficushq/ficus.git
  ref: main
core:
  origin: https://acme.ficus.sh
database:
  mode: external
runtime:
  sandbox: docker-socket
secrets:
  password_env: PLATFORM_FICUS_PASSWORD
ai:
  model: openai:gpt-5.5
EOF
  seed_partial_ai_out=$(env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY \
    bash "${SCRIPT_DIR}/seed.sh" --config "${SEED_TMP}/partial-ai.yaml" --dry-run 2>/dev/null)
  expect_match 'seed.sh dry-run (ai.model set, ai.provider omitted): still plans provider seeding (defaults to openai)' \
    "${seed_partial_ai_out}" 'provider:       POST /api/provider-auth/openai/accounts \{key: \$OPENAI_API_KEY \(<empty>\), label: setup\}'
  expect_eq 'seed.sh dry-run (ai.model set, ai.provider omitted): provider is NOT reported skipped' \
    "$([[ ${seed_partial_ai_out} == *'no ai.model in config — SKIP'* ]] && echo skipped || echo seeded)" 'seeded'

  # Same partial config through setup-host.sh: must not die on `.ai.model`,
  # and its delegated plan must show the same real provider POST (not the
  # old cfg_require unconditional AI_MODEL, and not a false "no ai.model"
  # skip driven off the ai.provider default).
  sh_partial_ai_rc=0
  sh_partial_ai_out=$(env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY \
    FICUS_SETUP_DATABASE_DSN='postgres://u:p@h:5432/tau' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${SEED_TMP}/partial-ai.yaml" --dry-run 2>&1) || sh_partial_ai_rc=$?
  expect_eq 'setup-host --dry-run (ai.model set, ai.provider omitted): exits 0' "${sh_partial_ai_rc}" '0'
  expect_match 'setup-host --dry-run (ai.model set, ai.provider omitted): AI provider key plan line present (section counted as configured)' \
    "${sh_partial_ai_out}" 'AI provider key from: \$OPENAI_API_KEY \(unset — would prompt on a TTY, else fail\)'
  expect_match 'setup-host --dry-run (ai.model set, ai.provider omitted): delegated seed plan still seeds the provider' \
    "${sh_partial_ai_out}" 'provider:       POST /api/provider-auth/openai/accounts'

  # -- Important: squad.name configured with no ai: (and no explicit
  # squad.agent.model) must die EARLY with a clear message, not deep inside
  # api_expect's raw-400 handling when the spawn call actually fires.
  cat >"${SEED_TMP}/squad-only.yaml" <<'EOF'
source:
  mode: git-https
  repo: https://github.com/ficushq/ficus.git
  ref: main
core:
  origin: https://acme.ficus.sh
database:
  mode: external
runtime:
  sandbox: docker-socket
secrets:
  password_env: PLATFORM_FICUS_PASSWORD
squad:
  name: starter
EOF
  seed_squad_only_rc=0
  seed_squad_only_err=$(bash "${SCRIPT_DIR}/seed.sh" --config "${SEED_TMP}/squad-only.yaml" --dry-run 2>&1 >/dev/null) ||
    seed_squad_only_rc=$?
  expect_eq 'seed.sh (squad.name set, no ai:, no squad.agent.model): dies (non-zero exit)' \
    "$([[ ${seed_squad_only_rc} -ne 0 ]] && echo dies || echo succeeds)" 'dies'
  expect_match 'seed.sh (squad.name set, no ai:, no squad.agent.model): error names the missing model, not a raw API 400' \
    "${seed_squad_only_err}" 'squad.name is set .*but no model is configured for its agent'
  expect_eq 'seed.sh (squad.name set, no ai:, no squad.agent.model): never reaches api_expect (no HTTP status in the error)' \
    "$([[ ${seed_squad_only_err} == *'returned HTTP'* ]] && echo reached-api || echo failed-early)" 'failed-early'

  # The same config through setup-host.sh --dry-run: Phase 7 delegates to
  # seed.sh --dry-run, so the early die must propagate (set -e) rather than
  # being swallowed by a plan that claims success.
  sh_squad_only_rc=0
  bash "${SCRIPT_DIR}/setup-host.sh" --config "${SEED_TMP}/squad-only.yaml" --dry-run >/dev/null 2>&1 ||
    sh_squad_only_rc=$?
  expect_eq 'setup-host --dry-run (squad.name set, no ai:): the delegated die propagates (non-zero exit)' \
    "$([[ ${sh_squad_only_rc} -ne 0 ]] && echo dies || echo succeeds)" 'dies'

  cat >"${SEED_TMP}/codex-openai-mismatch.yaml" <<'EOF'
source:
  mode: git-https
  repo: https://github.com/ficushq/ficus.git
  ref: main
core:
  origin: https://acme.ficus.sh
database:
  mode: external
runtime:
  sandbox: docker-socket
secrets:
  password_env: PLATFORM_FICUS_PASSWORD
ai:
  provider: openai-codex
  key_env: ''
  model: openai:gpt-5.5
provision:
  provider: digitalocean
  name: acme
EOF

  codex_openai_rc=0
  codex_openai_out=$(FICUS_SETUP_DATABASE_DSN='postgres://u:p@h:5432/tau' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${SEED_TMP}/codex-openai-mismatch.yaml" --dry-run 2>&1) ||
    codex_openai_rc=$?
  expect_eq 'setup rejects openai model under openai-codex auth namespace' "${codex_openai_rc}" '1'
  expect_match 'setup explains distinct openai auth namespaces' \
    "${codex_openai_out}" 'openai and openai-codex are distinct'

  rm -rf "${SEED_TMP}"
else
  log_warn "mikefarah yq not on PATH — skipping seed.sh/setup-host.sh optional-seeding tests"
fi

# --- hosted artifact Core must never be configured or upgraded as root ------
if yq_is_mikefarah; then
  HR_TMP=$(mktemp -d)
  cp "${SCRIPT_DIR}/"{lib.sh,setup-host.sh,upgrade-host.sh} "${HR_TMP}/"
  # Run the real entrypoints and parser, replacing only host operations. The
  # lock is the first mutation boundary: never let these tests cross it.
  cat >>"${HR_TMP}/lib.sh" <<'MOCKS'
id() {
  if [[ $* == -un ]]; then printf '%s\n' "${HR_INVOKER:-root}";
  elif [[ $* == '-u root-alias' ]]; then echo 0;
  else command id "$@"; fi
}
as_root() { "$@"; }
host_migrate_lock() { die 'TEST: mutation boundary'; }
require_artifact_conversion_ready() { :; }
systemctl() {
  printf '%s\n' "$*" >>"${HR_CALLS}"
  [[ $1 == show && $2 == -p && $3 == User && $4 == --value ]] || return 98
  case "$5" in
    ficus-api) [[ ${HR_API} != ERROR ]] || return 1; printf '%s' "${HR_API}" ;;
    ficus-worker) [[ ${HR_WORKER} != ERROR ]] || return 1; printf '%s' "${HR_WORKER}" ;;
    *) return 99 ;;
  esac
}
MOCKS
  hr_config() { # MODE USER ("absent" omits the key)
    printf 'source:\n  mode: %s\n  repo: https://example.invalid/core.git\n  dest: %s/core\ncore:\n  origin: https://example.invalid\n' "$1" "${HR_TMP}" >"${HR_TMP}/config.yaml"
    [[ $2 == absent ]] || printf '  run_user: %s\n' "$2" >>"${HR_TMP}/config.yaml"
    return 0
  }
  hr_run() { # SCRIPT API_USER WORKER_USER [INVOKER]
    local rc=0 out
    : >"${HR_TMP}/calls"
    out=$(HR_CALLS="${HR_TMP}/calls" HR_API="$2" HR_WORKER="$3" HR_INVOKER="${4:-root}" \
      FICUS_HOST_ROOT="${HR_TMP}/host" HOST_MIGRATE_BACKUP_ROOT="${HR_TMP}/backups" \
      FICUS_ARTIFACT_TARBALL_URL=${HR_INPUTS-t} FICUS_ARTIFACT_MANIFEST_URL=${HR_INPUTS-m} \
      FICUS_ARTIFACT_SIG_URL=${HR_INPUTS-s} FICUS_ARTIFACT_PUBKEY_B64=${HR_INPUTS-k} \
      bash "${HR_TMP}/$1" --config "${HR_TMP}/config.yaml" 2>&1) || rc=$?
    printf '%s\nrc=%s' "${out}" "${rc}"
  }
  for hr_script in setup-host.sh upgrade-host.sh; do
    for hr_user in root absent "''" null 0 root-alias; do
      hr_config artifact "${hr_user}"
      hr_out=$(hr_run "${hr_script}" ficus ficus)
      expect_match "${hr_script}: artifact core.run_user=${hr_user} refuses during config parsing" \
        "${hr_out}" 'core.run_user.*hosted Core runs as an unprivileged service user'
      expect_match "${hr_script}: artifact root config exits nonzero" "${hr_out}" 'rc=1$'
      expect_eq "${hr_script}: root config never inspects units or reaches mutations" \
        "$(cat "${HR_TMP}/calls")$(grep -o 'TEST: mutation boundary' <<<"${hr_out}" || true)" ''
    done
  done
  hr_config artifact root
  for hr_script in setup-host.sh upgrade-host.sh; do
    hr_out=$(HR_INPUTS='' hr_run "${hr_script}" ficus ficus)
    expect_match "${hr_script}: config root refuses even without artifact ENV inputs" \
      "${hr_out}" 'core.run_user.*hosted Core runs as an unprivileged service user'
  done
  if [[ ${EUID} -eq 0 ]]; then
    hr_out=$(bash "${HR_TMP}/upgrade-host.sh" --config "${HR_TMP}/config.yaml" --restore-host-backup "${HR_TMP}" 2>&1) || true
    expect_match 'artifact restore: provided root config refuses before rendering units' \
      "${hr_out}" 'core.run_user.*hosted Core runs as an unprivileged service user'
  fi
  hr_config artifact ficus
  for hr_unit in api worker; do
    for hr_user in root '' 0 root-alias; do
      hr_api=ficus hr_worker=ficus
      if [[ ${hr_unit} == api ]]; then hr_api=${hr_user}; else hr_worker=${hr_user}; fi
      hr_out=$(hr_run upgrade-host.sh "${hr_api}" "${hr_worker}")
      expect_match "artifact upgrade: ${hr_unit} User=${hr_user:-<empty>} refuses" \
        "${hr_out}" "ficus-${hr_unit}.*switch-run-user.sh"
      expect_match 'artifact upgrade: unit refusal explains hosted service user policy' \
        "${hr_out}" 'hosted Core runs as an unprivileged service user'
      expect_match 'artifact upgrade: root unit exits nonzero' "${hr_out}" 'rc=1$'
      expect_not_match 'artifact upgrade: root unit refuses before mutation boundary' "${hr_out}" 'TEST: mutation boundary'
    done
  done
  for hr_unit in api worker; do
    hr_api=ficus hr_worker=ficus
    if [[ ${hr_unit} == api ]]; then hr_api=ERROR; else hr_worker=ERROR; fi
    hr_out=$(hr_run upgrade-host.sh "${hr_api}" "${hr_worker}")
    expect_match 'artifact upgrade: failed unit query fails closed before changes' "${hr_out}" "could not.*ficus-${hr_unit}.*User"
    expect_not_match 'artifact upgrade: failed query never reaches mutation boundary' "${hr_out}" 'TEST: mutation boundary'
  done
  hr_out=$(hr_run upgrade-host.sh ficus ficus)
  expect_match 'artifact upgrade: non-root units reach the normal preflight' "${hr_out}" 'TEST: mutation boundary'
  expect_eq 'artifact upgrade: checks both effective unit users' "$(cat "${HR_TMP}/calls")" \
    $'show -p User --value ficus-api\nshow -p User --value ficus-worker'

  # Empty/missing source.mode still means git-ssh; artifact ENV inputs alone
  # do not turn a self-hosted checkout into a hosted install.
  for hr_mode in git-ssh git-https "''"; do
    for hr_user in root absent "''"; do
      hr_config "${hr_mode}" "${hr_user}"
      hr_out=$(hr_run upgrade-host.sh root root)
      expect_match "self-hosted ${hr_mode}/${hr_user}: root still reaches preflight" "${hr_out}" 'TEST: mutation boundary'
      expect_eq 'self-hosted upgrade: no hosted unit-user restriction' "$(cat "${HR_TMP}/calls")" ''
    done
  done
  # Exercise the shared resolver with a non-root invoker and all defaults.
  for hr_mode in artifact git-ssh git-https; do
    for hr_user in absent "''" null; do
      hr_config "${hr_mode}" "${hr_user}"
      hr_out=$(HR_INVOKER=ficus bash -c 'source "$1/lib.sh"; cfg_load "$1/config.yaml"; cfg_core_run_user' _ "${HR_TMP}" 2>&1) || true
      expect_eq "${hr_mode}: ${hr_user} keeps the invoking-user default" "${hr_out}" ficus
    done
  done
  rm -rf "${HR_TMP}"
else
  log_warn 'skipping hosted root refusal tests — mikefarah yq not available'
fi

# --- upgrade-host.sh mode selection (artifact vs git) -----------------------
# Runs the real script: both branches die before anything on the host is
# touched, which is exactly what makes them safe to exercise here.
if yq_is_mikefarah; then
  UH_TMP=$(mktemp -d)
  cat >"${UH_TMP}/tau-setup.yaml" <<EOF
source:
  mode: git-https
  repo: https://github.com/ficushq/ficus.git
  ref: main
  dest: ${UH_TMP}/no-such-checkout
core:
  origin: https://ficus.example.com
  port: 3000
EOF
  # SOME artifact inputs but not all: a delivery bug. Falling back to a source
  # build here would rebuild from git while the control plane records that it
  # shipped a verified artifact.
  uh_rc=0
  uh_out=$(FICUS_ARTIFACT_TARBALL_URL=https://example.invalid/t.tgz FICUS_ARTIFACT_SIG_URL=https://example.invalid/s \
    bash "${SCRIPT_DIR}/upgrade-host.sh" --config "${UH_TMP}/tau-setup.yaml" 2>&1) || uh_rc=$?
  expect_eq 'upgrade-host: a PARTIAL FICUS_ARTIFACT_* set dies' "${uh_rc}" '1'
  expect_match 'upgrade-host: the partial-set message refuses the source-build fallback' \
    "${uh_out}" 'refusing to fall back to a source build'
  expect_match 'upgrade-host: the partial-set message names a missing input' \
    "${uh_out}" 'FICUS_ARTIFACT_MANIFEST_URL'
  expect_eq 'upgrade-host: a partial set never reaches the git flow' \
    "$(grep -c 'is not a git checkout' <<<"${uh_out}" || true)" '0'
  # NO artifact inputs at all is plain git mode — which still refuses to run
  # against a dest that is not a checkout.
  uh_rc=0
  uh_out=$(bash "${SCRIPT_DIR}/upgrade-host.sh" --config "${UH_TMP}/tau-setup.yaml" 2>&1) || uh_rc=$?
  expect_eq 'upgrade-host: no artifact inputs = git mode' "${uh_rc}" '1'
  expect_match 'upgrade-host: git mode still requires a checkout at source.dest' \
    "${uh_out}" 'is not a git checkout — nothing to upgrade'
  rm -rf "${UH_TMP}"
else
  log_warn 'skipping the upgrade-host.sh mode-selection tests — mikefarah yq not available'
fi

# --- core release artifacts (acquire / stage / activate / retention) --------
#
# Behavioural coverage for the artifact_* helpers, driven against a REAL
# fixture: an Ed25519 keypair generated with openssl, a small artifact tree, a
# manifest whose per-file hashes and digest are computed exactly the way
# scripts/artifact/lib/manifest.ts computes them (sorted files map, sha256 over
# its canonical JSON), a real signature over the manifest bytes, a real gzip
# tarball — all served over file:// URLs, which curl speaks, so no test HTTP
# server is needed. The structural guard over the same code (verify ORDER, the
# flip recipe, the migrate env) lives in
# the managed artifact contract
#
# These helpers target Ubuntu: GNU coreutils (`mv -T`, `sha256sum -c`) and
# OpenSSL 3 (`pkeyutl -rawin`; LibreSSL cannot verify a raw Ed25519 signature
# at all). A macOS dev box has neither by default, so this section runs against
# a shim directory that puts GNU/OpenSSL-3 equivalents first on PATH — the same
# GNU/BSD accommodation file_mtime makes for stat(1) — and skips itself with a
# warning when they are not installed (the yq precedent).

# --- pure helpers (no toolchain needed) ---
expect_eq 'artifact_release_dir: <dest>/releases/<sha>-<digest12>' \
  "$(artifact_release_dir /opt/ficus-core 1111111111111111111111111111111111111111 0123456789ab)" \
  '/opt/ficus-core/releases/1111111111111111111111111111111111111111-0123456789ab'
expect_eq 'artifact_digest12: the first 12 hex of a sha256: digest' \
  "$(artifact_digest12 "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")" '0123456789ab'
expect_eq 'artifact_emit_release_trailer: the two lines the control plane parses' \
  "$(artifact_emit_release_trailer 'git-deadbeef' '1111-2222' | tr '\n' ' ')" \
  'FICUS_RELEASE_BEFORE=git-deadbeef FICUS_RELEASE_AFTER=1111-2222 '
ART_ID_TMP=$(mktemp -d)
expect_eq 'artifact_current_release_id: neither a release symlink nor a checkout -> unknown' \
  "$(artifact_current_release_id "${ART_ID_TMP}")" 'unknown'
mkdir -p "${ART_ID_TMP}/releases/abc-123"
ln -sfn "${ART_ID_TMP}/releases/abc-123" "${ART_ID_TMP}/current"
expect_eq 'artifact_current_release_id: reads the release id through current' \
  "$(artifact_current_release_id "${ART_ID_TMP}")" 'abc-123'
rm -rf "${ART_ID_TMP}"

# --- toolchain shim (or skip) ---
# Each probe captures the tool's output first and matches it after: under
# pipefail, `tool --version | grep -q …` fails whenever grep -q exits early and
# the tool dies of SIGPIPE, which once dropped this whole block at random.
ART_SKIP=''
ART_OPENSSL=''
ART_PATH_BEFORE=${PATH}
ART_SHIM=$(mktemp -d)
art_probe() { # CMD... — the command's stdout+stderr, never a failure
  "$@" 2>&1 || true
}
if [[ $(art_probe mv --version) == *'GNU coreutils'* ]]; then
  : # already GNU
elif have gmv; then
  ln -sfn "$(command -v gmv)" "${ART_SHIM}/mv"
else
  ART_SKIP='GNU mv (needs -T)'
fi
if [[ $(art_probe sha256sum --version) == *'GNU coreutils'* ]]; then
  : # already GNU
elif have gsha256sum; then
  ln -sfn "$(command -v gsha256sum)" "${ART_SHIM}/sha256sum"
else
  ART_SKIP=${ART_SKIP:-'GNU sha256sum (needs -c --strict)'}
fi
if [[ $(art_probe openssl pkeyutl -help) == *-rawin* ]]; then
  ART_OPENSSL=$(command -v openssl)
else
  for art_cand in /opt/homebrew/opt/openssl@3/bin/openssl /usr/local/opt/openssl@3/bin/openssl /opt/homebrew/bin/openssl /usr/local/bin/openssl; do
    if [[ -x ${art_cand} && $(art_probe "${art_cand}" pkeyutl -help) == *-rawin* ]]; then
      ART_OPENSSL=${art_cand}
      ln -sfn "${ART_OPENSSL}" "${ART_SHIM}/openssl"
      break
    fi
  done
fi
[[ -n ${ART_OPENSSL} ]] || ART_SKIP=${ART_SKIP:-'OpenSSL 3 (pkeyutl -rawin)'}
for art_cmd in python3 jq bun curl tar; do
  have "${art_cmd}" || ART_SKIP=${ART_SKIP:-"${art_cmd}"}
done

if [[ -n ${ART_SKIP} ]]; then
  # Loud: a skipped block must never pass for a green one. Every tool it needs
  # ships on the Linux lanes (CI, the Ubuntu container), so there a skip is a
  # failure; elsewhere (macOS without the GNU tools) it is a SKIP line.
  printf 'SKIP: the core release artifact tests did not run — %s not available\n' "${ART_SKIP}" >&2
  if [[ $(uname -s) == Linux ]]; then
    FAIL=$((FAIL + 1))
    log_error "FAIL: the core release artifact tests must run on Linux — ${ART_SKIP} not available"
  fi
else
  PATH="${ART_SHIM}:${PATH}"
  ART_TMP=$(mktemp -d)
  ART_BUN=$(bun --version | tr -d '[:space:]')
  ART_SHA_A='1111111111111111111111111111111111111111'
  ART_SHA_B='2222222222222222222222222222222222222222'
  ART_SHA_C='3333333333333333333333333333333333333333'
  ART_SHA_D='4444444444444444444444444444444444444444'

  # The manifest builder, replicating scripts/artifact/lib/manifest.ts:
  # sha256 per file (root artifact.json excluded from its own map), keys sorted,
  # digest = sha256 of the canonical (separator-free) JSON of that map.
  cat >"${ART_TMP}/manifest.py" <<'PYEOF'
import hashlib, json, os, sys

root, commit, commit_date, bun_version, builder = sys.argv[1:6]
files = {}
for dirpath, _dirnames, filenames in os.walk(root):
    for name in filenames:
        path = os.path.join(dirpath, name)
        rel = os.path.relpath(path, root).replace(os.sep, "/")
        if rel == "artifact.json":
            continue
        with open(path, "rb") as handle:
            files[rel] = "sha256:" + hashlib.sha256(handle.read()).hexdigest()
files = dict(sorted(files.items()))
digest = "sha256:" + hashlib.sha256(json.dumps(files, separators=(",", ":")).encode()).hexdigest()
manifest = {
    "schema": 1,
    "hostLayout": 2,
    "commit": commit,
    "commitDate": commit_date,
    "bun": bun_version,
    "platform": "linux-x64",
    "builder": builder,
    "files": files,
    "digest": digest,
}
sys.stdout.write(json.dumps(manifest, indent=2) + "\n")
PYEOF

  "${ART_OPENSSL}" genpkey -algorithm ed25519 -out "${ART_TMP}/key.pem" 2>/dev/null
  "${ART_OPENSSL}" pkey -in "${ART_TMP}/key.pem" -pubout -out "${ART_TMP}/pub.pem" 2>/dev/null
  # A second, unrelated key: proves the signature check is a real check and not
  # "any well-formed signature passes".
  "${ART_OPENSSL}" genpkey -algorithm ed25519 -out "${ART_TMP}/other-key.pem" 2>/dev/null

  # The tarball root: the Ficus prefix unless a refusal case sets another.
  ART_ROOT_PREFIX=${HL_NEW_ARTIFACT_ROOT_PREFIX}
  art_tree() { printf '%s/staging/%s%s\n' "$1" "${ART_ROOT_PREFIX}" "$2"; }

  # A miniature core release tree: the migration runner activate executes, the
  # CLI bundle (exec bit must survive the tarball round-trip) and a config file.
  art_make_tree() { # WORK SHA
    local tree
    tree=$(art_tree "$1" "$2")
    mkdir -p "${tree}/apps/core/dist" "${tree}/apps/cli/dist" "${tree}/config" "${1}/dist"
    mkdir -p "${tree}/apps/core/drizzle/meta"
    printf 'SELECT 1;\n' >"${tree}/apps/core/drizzle/ordinary.sql"
    printf '%s\n' '{"entries":[{"tag":"ordinary"}]}' >"${tree}/apps/core/drizzle/meta/_journal.json"
    cat >"${tree}/apps/core/dist/migrate.js" <<'JSEOF'
const fs = require('node:fs')
fs.writeFileSync(
  process.env.MIGRATE_PROOF,
  `FICUS_ROOT=${process.env.FICUS_ROOT}\nFICUS_MIGRATE_LIVE=${process.env.FICUS_MIGRATE_LIVE}\nDATABASE_URL=${process.env.DATABASE_URL}\nCWD=${process.cwd()}\nPW=${process.env.PW}\n`,
)
JSEOF
    printf '#!/usr/bin/env bun\nconsole.log("ficus")\n' >"${tree}/apps/cli/dist/ficus.js"
    chmod 755 "${tree}/apps/cli/dist/ficus.js"
    printf 'agent: fixture\n' >"${tree}/config/agent.yaml"
  }

  # NOTE: on a macOS dev box this is bsdtar; production runs GNU tar. The
  # helpers only use flags both implement (-tzf/-xzf, --no-same-owner,
  # --no-same-permissions), but a tar-behaviour claim proven here is proven
  # about bsdtar — the guards below are written to not depend on either one's
  # extraction quirks, which is the point of listing members before extracting.
  art_tar() { # WORK SHA
    # The archive name is independent of its rooted tree name.
    tar -C "${1}/staging" -czf "${1}/dist/${HL_NEW_ARTIFACT_ROOT_PREFIX}${2}-linux-x64.tar.gz" "${ART_ROOT_PREFIX}${2}"
  }

  # Repack a tarball with one extra member under an arbitrary (hostile) name.
  cat >"${ART_TMP}/repack.py" <<'PYREPACK'
import io, sys, tarfile

src, dst, extra_name = sys.argv[1:4]
with tarfile.open(src, "r:gz") as tin, tarfile.open(dst, "w:gz") as tout:
    for member in tin.getmembers():
        tout.addfile(member, tin.extractfile(member) if member.isfile() else None)
    payload = b"pwned\n"
    info = tarfile.TarInfo(extra_name)
    info.size = len(payload)
    tout.addfile(info, io.BytesIO(payload))
PYREPACK

  # Manifest the tree as it stands, copy the manifest into the tree (P1 writes
  # both), sign the manifest BYTES, and tar it up.
  art_seal() { # WORK SHA BUN_VERSION
    local tree
    tree=$(art_tree "$1" "$2")
    python3 "${ART_TMP}/manifest.py" "${tree}" "$2" '2026-08-25T00:00:00Z' "$3" 'test:fixture' >"${1}/dist/artifact.json"
    cp "${1}/dist/artifact.json" "${tree}/artifact.json"
    "${ART_OPENSSL}" pkeyutl -sign -inkey "${ART_TMP}/key.pem" -rawin \
      -in "${1}/dist/artifact.json" -out "${1}/dist/artifact.sig.raw"
    base64 <"${1}/dist/artifact.sig.raw" >"${1}/dist/artifact.sig"
    art_tar "$1" "$2"
  }

  # A whole publishable artifact in a fresh work dir.
  art_publish() { # WORK SHA BUN_VERSION
    mkdir -p "$1/staging" "$1/dist"
    art_make_tree "$1" "$2"
    art_seal "$1" "$2" "$3"
  }

  # How many session dirs the acquire staging area still holds.
  art_incoming_count() { # DEST
    { find "${1}/releases/.incoming" -mindepth 1 -maxdepth 1 2>/dev/null || true; } | wc -l | tr -d ' '
  }

  # --- the box under test ---
  ART_DEST=$(mktemp -d)/ficus-core
  mkdir -p "${ART_DEST}"
  ART_PROOF="${ART_TMP}/migrate-proof.txt"
  # FICUS_ROOT in the .env is deliberate: activate must pin the CANDIDATE, not
  # whatever the box's environment file claims.
  printf 'DATABASE_URL=postgres://fixture/db\nMIGRATE_PROOF=%s\nFICUS_ROOT=/should/never/win\n' \
    "${ART_PROOF}" >"${ART_DEST}/.env"

  ART_CALLS="${ART_TMP}/calls.log"
  : >"${ART_CALLS}"
  as_root() { printf 'as_root %s\n' "$*" >>"${ART_CALLS}"; }
  restart_core_services() {
    printf 'restart %s\n' "$1" >>"${ART_CALLS}"
    if [[ -f ${ART_TMP}/restart-fails ]]; then
      # Fail exactly once: the rollback restart that follows must succeed, so
      # the test can tell "rolled back and recovered" from "died twice".
      rm -f "${ART_TMP}/restart-fails"
      if [[ -n ${ART_REMOVE_ON_FAILED_HEALTH:-} ]]; then rm -- "${ART_REMOVE_ON_FAILED_HEALTH}"; fi
      die 'fake restart_core_services: core API failed to start'
    fi
  }

  # --- happy path: acquire ---
  ART_WORK_A="${ART_TMP}/work-a"
  art_publish "${ART_WORK_A}" "${ART_SHA_A}" "${ART_BUN}"
  ART_RC=0
  ART_OUT_A=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_A}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_A}/dist/artifact.json" \
    "file://${ART_WORK_A}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_acquire: a good artifact verifies (exit 0)' "${ART_RC}" '0'
  ART_LINE1=$(printf '%s\n' "${ART_OUT_A}" | sed -n 1p)
  ART_TREE_A=$(printf '%s\n' "${ART_OUT_A}" | sed -n 2p)
  ART_DIGEST12_A=$(printf '%s\n' "${ART_LINE1}" | awk '{print $2}')
  expect_eq 'artifact_acquire: line 1 is "<sha> <digest12>"' \
    "$(printf '%s\n' "${ART_LINE1}" | awk '{print $1, length($2)}')" "${ART_SHA_A} 12"
  expect_eq 'artifact_acquire: line 2 is the extracted tree' \
    "$([[ -f ${ART_TREE_A}/artifact.json ]] && echo tree || echo missing)" 'tree'
  expect_eq 'artifact_acquire: the tarball round-trip preserves exec bits' \
    "$([[ -x ${ART_TREE_A}/apps/cli/dist/ficus.js ]] && echo executable || echo plain)" 'executable'
  expect_eq 'artifact_acquire: prints nothing else on stdout (2 lines exactly)' \
    "$(printf '%s\n' "${ART_OUT_A}" | wc -l | tr -d ' ')" '2'

  # --- stage ---
  ART_RELEASE_A=$(artifact_release_dir "${ART_DEST}" "${ART_SHA_A}" "${ART_DIGEST12_A}")
  artifact_stage "${ART_DEST}" "${ART_TREE_A}" "${ART_SHA_A}" "${ART_DIGEST12_A}" 2>/dev/null
  expect_eq 'artifact_stage: the release lands at releases/<sha>-<digest12>' \
    "$([[ -f ${ART_RELEASE_A}/apps/core/dist/migrate.js ]] && echo staged || echo missing)" 'staged'
  expect_eq "artifact_stage: writes the ${HL_NEW_RELEASE_MARKER} marker" \
    "$([[ -f ${ART_RELEASE_A}/${HL_NEW_RELEASE_MARKER} ]] && echo marked || echo unmarked)" 'marked'
  expect_match 'artifact_stage: the marker records what was staged' \
    "$(<"${ART_RELEASE_A}/${HL_NEW_RELEASE_MARKER}")" "\"sha\":\"${ART_SHA_A}\".*\"digest\":\"sha256:[0-9a-f]{64}\""
  expect_eq 'artifact_stage: never recreates a legacy marker after finalization' \
    "$([[ -e ${ART_RELEASE_A}/${RETIRED_RELEASE_MARKER} ]] && echo present || echo absent)" 'absent'
  expect_eq 'artifact_stage: no marker staging file is left behind' \
    "$(find "${ART_RELEASE_A}" -maxdepth 1 -name '*.tmp' | wc -l | tr -d ' ')" '0'
  expect_eq 'artifact_stage: the incoming session dir is cleaned up' \
    "$(art_incoming_count "${ART_DEST}")" '0'

  # --- activate (first release: nothing to roll back to) ---
  ART_RC=0
  ART_ACT_OUT=$(artifact_activate "${ART_DEST}" "${ART_RELEASE_A}" 3000 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_activate: a healthy activation exits 0' "${ART_RC}" '0'
  expect_eq 'artifact_activate: reports FICUS_RELEASE_ROLLED_BACK=0' "${ART_ACT_OUT}" 'FICUS_RELEASE_ROLLED_BACK=0'
  expect_eq 'artifact_activate: current points at the new release' \
    "$(readlink "${ART_DEST}/current")" "${ART_RELEASE_A}"
  expect_eq 'artifact_activate: no previous on a first activation' \
    "$([[ -e ${ART_DEST}/previous ]] && echo present || echo absent)" 'absent'
  expect_match 'artifact_activate: the migrate ran with FICUS_ROOT pinned to the CANDIDATE' \
    "$(<"${ART_PROOF}")" "FICUS_ROOT=${ART_RELEASE_A}"
  expect_match 'artifact_activate: the migrate got FICUS_MIGRATE_LIVE=1' "$(<"${ART_PROOF}")" 'FICUS_MIGRATE_LIVE=1'
  expect_match 'artifact_activate: the migrate got the DB env from <dest>/.env' \
    "$(<"${ART_PROOF}")" 'DATABASE_URL=postgres://fixture/db'
  # Matched on the release directory's NAME, not its absolute path: macOS
  # resolves /var -> /private/var when a process cd's, so the recorded cwd is
  # the physical path of the same directory.
  expect_match 'artifact_activate: the migrate ran from the candidate apps/core' \
    "$(<"${ART_PROOF}")" "CWD=.*/$(basename "${ART_RELEASE_A}")/apps/core"
  expect_match 'artifact_activate: systemd was reloaded before the restart' \
    "$(<"${ART_CALLS}")" 'as_root systemctl daemon-reload'
  expect_match 'artifact_activate: the services were restarted on the core port' \
    "$(<"${ART_CALLS}")" 'restart 3000'

  # --- a second release: previous starts tracking the old current ---
  ART_WORK_B="${ART_TMP}/work-b"
  art_publish "${ART_WORK_B}" "${ART_SHA_B}" "${ART_BUN}"
  ART_RC=0
  ART_OUT_B=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_B}/dist/ficus-core-${ART_SHA_B}-linux-x64.tar.gz" \
    "file://${ART_WORK_B}/dist/artifact.json" \
    "file://${ART_WORK_B}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  ART_DIGEST12_B=$(printf '%s\n' "${ART_OUT_B}" | sed -n 1p | awk '{print $2}')
  ART_TREE_B=$(printf '%s\n' "${ART_OUT_B}" | sed -n 2p)
  ART_RELEASE_B=$(artifact_release_dir "${ART_DEST}" "${ART_SHA_B}" "${ART_DIGEST12_B}")
  artifact_stage "${ART_DEST}" "${ART_TREE_B}" "${ART_SHA_B}" "${ART_DIGEST12_B}" 2>/dev/null
  ART_RC=0
  ART_ACT_OUT=$(artifact_activate "${ART_DEST}" "${ART_RELEASE_B}" 3000 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_activate: second activation exits 0' "${ART_RC}" '0'
  expect_eq 'artifact_activate: current follows the new release' \
    "$(readlink "${ART_DEST}/current")" "${ART_RELEASE_B}"
  expect_eq 'artifact_activate: previous now points at the release it displaced' \
    "$(readlink "${ART_DEST}/previous")" "${ART_RELEASE_A}"

  # --- stage idempotency: a complete release is never rebuilt in place ---
  printf 'sentinel\n' >"${ART_RELEASE_B}/.sentinel"
  ART_RC=0
  ART_OUT_B2=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_B}/dist/ficus-core-${ART_SHA_B}-linux-x64.tar.gz" \
    "file://${ART_WORK_B}/dist/artifact.json" \
    "file://${ART_WORK_B}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  ART_TREE_B2=$(printf '%s\n' "${ART_OUT_B2}" | sed -n 2p)
  ART_RC=0
  artifact_stage "${ART_DEST}" "${ART_TREE_B2}" "${ART_SHA_B}" "${ART_DIGEST12_B}" 2>/dev/null || ART_RC=$?
  expect_eq 'artifact_stage: re-staging a complete release succeeds' "${ART_RC}" '0'
  expect_eq 'artifact_stage: re-staging leaves the existing release untouched' \
    "$([[ -f ${ART_RELEASE_B}/.sentinel ]] && echo untouched || echo replaced)" 'untouched'
  expect_eq 'artifact_stage: re-staging still cleans up the incoming dir' \
    "$(art_incoming_count "${ART_DEST}")" '0'

  # --- a release dir with no marker is debris, and gets replaced ---
  ART_PARTIAL="${ART_DEST}/releases/${ART_SHA_C}-deadbeefcafe"
  mkdir -p "${ART_PARTIAL}/half-extracted"
  ART_WORK_C="${ART_TMP}/work-c"
  art_publish "${ART_WORK_C}" "${ART_SHA_C}" "${ART_BUN}"
  ART_RC=0
  ART_OUT_C=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_C}/dist/ficus-core-${ART_SHA_C}-linux-x64.tar.gz" \
    "file://${ART_WORK_C}/dist/artifact.json" \
    "file://${ART_WORK_C}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  ART_DIGEST12_C=$(printf '%s\n' "${ART_OUT_C}" | sed -n 1p | awk '{print $2}')
  ART_TREE_C=$(printf '%s\n' "${ART_OUT_C}" | sed -n 2p)
  ART_RELEASE_C=$(artifact_release_dir "${ART_DEST}" "${ART_SHA_C}" "${ART_DIGEST12_C}")
  mv "${ART_PARTIAL}" "${ART_RELEASE_C}"
  artifact_stage "${ART_DEST}" "${ART_TREE_C}" "${ART_SHA_C}" "${ART_DIGEST12_C}" 2>/dev/null
  expect_eq 'artifact_stage: an unmarked (partial) release dir is replaced, not merged into' \
    "$([[ -d ${ART_RELEASE_C}/half-extracted ]] && echo merged || echo replaced)" 'replaced'
  expect_eq 'artifact_stage: the replacement is complete' \
    "$([[ -f ${ART_RELEASE_C}/${HL_NEW_RELEASE_MARKER} ]] && echo marked || echo unmarked)" 'marked'

  # --- the pre-flip hook: after the migrate, before the flip ---------------
  # upgrade-host.sh runs the host migrations here: the old release
  # must still be `current` while it runs, and it must never run when the
  # candidate's migration failed.
  epr_preflip() { echo "preflip $1 current=$(readlink "${ART_DEST}/current")" >>"${ART_CALLS}"; }
  : >"${ART_CALLS}"
  printf '[migrate-ran]\n' >"${ART_PROOF}"
  ART_PREFLIP_BEFORE=$(readlink "${ART_DEST}/current")
  ART_RC=0
  ART_ACT_OUT=$(ARTIFACT_PREFLIP_HOOK=epr_preflip artifact_activate "${ART_DEST}" "${ART_RELEASE_A}" 3000 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_activate: activation with a pre-flip hook exits 0' "${ART_RC}" '0'
  expect_match 'artifact_activate: the pre-flip hook runs with current still at the OLD release' \
    "$(<"${ART_CALLS}")" "preflip ${ART_RELEASE_A} current=${ART_PREFLIP_BEFORE}"
  expect_match 'artifact_activate: the pre-flip hook runs AFTER the candidate migration' \
    "$(<"${ART_PROOF}")" "FICUS_ROOT=${ART_RELEASE_A}"
  expect_match 'artifact_activate: the pre-flip hook runs before the restart' \
    "$(tr '\n' '|' <"${ART_CALLS}")" "preflip ${ART_RELEASE_A} current=[^|]*\\|.*restart 3000"
  # A failing hook: current untouched, no restart.
  epr_preflip_fails() { echo preflip-failed >>"${ART_CALLS}"; return 1; }
  : >"${ART_CALLS}"
  ART_RC=0
  ART_ACT_OUT=$(ARTIFACT_PREFLIP_HOOK=epr_preflip_fails artifact_activate "${ART_DEST}" "${ART_RELEASE_B}" 3000 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_activate: a failing pre-flip hook fails the activation' "$([[ ${ART_RC} -ne 0 ]] && echo failed)" 'failed'
  expect_eq 'artifact_activate: a failing pre-flip hook leaves current untouched' "$(readlink "${ART_DEST}/current")" "${ART_RELEASE_A}"
  expect_eq 'artifact_activate: a failing pre-flip hook restarts nothing' "$(grep -c '^restart' "${ART_CALLS}" || true)" '0'
  # A failing migrate: the hook never runs.
  mv "${ART_RELEASE_B}/apps/core/dist/migrate.js" "${ART_TMP}/migrate.js.saved"
  printf 'process.exit(3)\n' >"${ART_RELEASE_B}/apps/core/dist/migrate.js"
  : >"${ART_CALLS}"
  ART_RC=0
  ART_ACT_OUT=$(sleep() { :; }; ARTIFACT_PREFLIP_HOOK=epr_preflip artifact_activate "${ART_DEST}" "${ART_RELEASE_B}" 3000 2>/dev/null) || ART_RC=$?
  mv -f "${ART_TMP}/migrate.js.saved" "${ART_RELEASE_B}/apps/core/dist/migrate.js"
  expect_eq 'artifact_activate: a failed migrate fails the activation' "$([[ ${ART_RC} -ne 0 ]] && echo failed)" 'failed'
  expect_eq 'artifact_activate: with a failed migrate the pre-flip hook never runs' "$(grep -c '^preflip' "${ART_CALLS}" || true)" '0'
  # Back to the state the next case expects: B current, A previous.
  ART_RC=0
  artifact_activate "${ART_DEST}" "${ART_RELEASE_B}" 3000 >/dev/null 2>&1 || ART_RC=$?
  ln -sfn "${ART_RELEASE_A}" "${ART_DEST}/previous"
  expect_eq 'artifact_activate: (fixture) back on release B' "${ART_RC}:$(readlink "${ART_DEST}/current")" "0:${ART_RELEASE_B}"
  unset -f epr_preflip epr_preflip_fails

  # --- activate with a failing health check: flip back to previous ---
  # The rollback hook (upgrade-host.sh restores the env backup set there)
  # runs after the symlinks are swapped back and BEFORE the rollback restart.
  epr_hook() { echo hook >>"${ART_CALLS}"; }
  : >"${ART_CALLS}"
  touch "${ART_TMP}/restart-fails"
  ART_RC=0
  ART_ACT_OUT=$(ARTIFACT_ROLLBACK_HOOK=epr_hook artifact_activate "${ART_DEST}" "${ART_RELEASE_C}" 3000 2>/dev/null) || ART_RC=$?
  expect_match 'artifact_activate: the rollback hook runs before the rollback restart' \
    "$(tr '\n' '|' <"${ART_CALLS}")" '^([^|]*\|)*restart 3000\|([^|]*\|)*hook\|([^|]*\|)*restart 3000\|'
  unset -f epr_hook
  expect_eq 'artifact_activate: an unhealthy activation exits non-zero' \
    "$([[ ${ART_RC} -ne 0 ]] && echo failed || echo ok)" 'failed'
  expect_eq 'artifact_activate: reports FICUS_RELEASE_ROLLED_BACK=1' "${ART_ACT_OUT}" 'FICUS_RELEASE_ROLLED_BACK=1'
  expect_eq 'artifact_activate: current is flipped back to the release that was serving' \
    "$(readlink "${ART_DEST}/current")" "${ART_RELEASE_B}"
  expect_eq 'artifact_activate: previous is restored too' \
    "$(readlink "${ART_DEST}/previous")" "${ART_RELEASE_A}"
  expect_eq 'artifact_activate: the rollback restarts the services again' \
    "$(grep -c '^restart 3000$' "${ART_CALLS}" || true)" '2'

  # --- a migrated contraction keeps the candidate selected ---
  # Use the complete shipping journal and SQL, including older hyphenated tags.
  ART_SOURCE_DRIZZLE="${SCRIPT_DIR}/../../apps/core/drizzle"
  ART_CONTRACT_SQL=0296_sweet_fantastic_four.sql
  mv "${ART_RELEASE_C}/apps/core/drizzle" "${ART_TMP}/c-unmarked"
  cp -R "${ART_SOURCE_DRIZZLE}" "${ART_RELEASE_C}/apps/core/drizzle"
  epr_hook() { echo hook >>"${ART_CALLS}"; }
  : >"${ART_CALLS}"
  touch "${ART_TMP}/restart-fails"
  ART_RC=0
  ART_ACT_OUT=$(ARTIFACT_ROLLBACK_HOOK=epr_hook artifact_activate "${ART_DEST}" "${ART_RELEASE_C}" 3000 2>"${ART_TMP}/forward-error") || ART_RC=$?
  expect_eq 'artifact_activate: failed post-contract startup stays failed and reports no rollback' \
    "${ART_RC}:${ART_ACT_OUT}" '1:FICUS_RELEASE_ROLLED_BACK=0'
  expect_eq 'artifact_activate: leaves the migrated candidate selected' "$(readlink "${ART_DEST}/current")" "${ART_RELEASE_C}"
  expect_eq 'artifact_activate: does not invoke the rollback hook or restart again' \
    "$(grep -Ec '^(hook|restart 3000)$' "${ART_CALLS}" || true)" '1'
  expect_match 'artifact_activate: failed post-contract startup explains compatible forward recovery' \
    "$(cat "${ART_TMP}/forward-error")" 'roll forward with compatible Core'
  # A single missing registered step is unknown, not evidence of no contraction.
  ln -sfn "${ART_RELEASE_B}" "${ART_DEST}/current"
  : >"${ART_CALLS}"
  touch "${ART_TMP}/restart-fails"
  ART_RC=0
  ART_ACT_OUT=$(ART_REMOVE_ON_FAILED_HEALTH="${ART_RELEASE_C}/apps/core/drizzle/${ART_CONTRACT_SQL}" \
    ARTIFACT_ROLLBACK_HOOK=epr_hook artifact_activate "${ART_DEST}" "${ART_RELEASE_C}" 3000 2>"${ART_TMP}/missing-error") || ART_RC=$?
  expect_eq 'artifact_activate: missing one registered candidate SQL does not authorize rollback' \
    "${ART_RC}:${ART_ACT_OUT}:$(readlink "${ART_DEST}/current")" "1:FICUS_RELEASE_ROLLED_BACK=0:${ART_RELEASE_C}"
  expect_eq 'artifact_activate: missing registered bytes never restart the previous release' \
    "$(grep -Ec '^(hook|restart 3000)$' "${ART_CALLS}" || true)" '1'
  cp "${ART_SOURCE_DRIZZLE}/${ART_CONTRACT_SQL}" "${ART_RELEASE_C}/apps/core/drizzle/"
  # The exact shipped floor in both verified trees permits normal rollback.
  mv "${ART_RELEASE_B}/apps/core/drizzle" "${ART_TMP}/b-unmarked"
  cp -R "${ART_SOURCE_DRIZZLE}" "${ART_RELEASE_B}/apps/core/drizzle"
  ln -sfn "${ART_RELEASE_B}" "${ART_DEST}/current"
  ln -sfn "${ART_RELEASE_A}" "${ART_DEST}/previous"
  : >"${ART_CALLS}"
  touch "${ART_TMP}/restart-fails"
  ART_RC=0
  ART_ACT_OUT=$(ARTIFACT_ROLLBACK_HOOK=epr_hook artifact_activate "${ART_DEST}" "${ART_RELEASE_C}" 3000 2>"${ART_TMP}/compatible-error") || ART_RC=$?
  expect_eq 'artifact_activate: compatible marked rollback restores current and previous' \
    "${ART_RC}:${ART_ACT_OUT}:$(readlink "${ART_DEST}/current"):$(readlink "${ART_DEST}/previous")" "1:FICUS_RELEASE_ROLLED_BACK=1:${ART_RELEASE_B}:${ART_RELEASE_A}"
  expect_match 'artifact_activate: compatible marked rollback runs the normal hook and restart' \
    "$(tr '\n' '|' <"${ART_CALLS}")" 'restart 3000\|hook\|restart 3000\|'
  # Matching journals do not authorize rollback if any registered SQL differs.
  printf '\n-- changed previous migration bytes\n' >>"${ART_RELEASE_B}/apps/core/drizzle/0241_bun-runtime-failure.sql"
  ln -sfn "${ART_RELEASE_B}" "${ART_DEST}/current"
  : >"${ART_CALLS}"
  touch "${ART_TMP}/restart-fails"
  ART_RC=0
  ART_ACT_OUT=$(ARTIFACT_ROLLBACK_HOOK=epr_hook artifact_activate "${ART_DEST}" "${ART_RELEASE_C}" 3000 2>"${ART_TMP}/different-error") || ART_RC=$?
  expect_eq 'artifact_activate: marked journals with different SQL do not authorize rollback' \
    "${ART_RC}:${ART_ACT_OUT}:$(readlink "${ART_DEST}/current")" "1:FICUS_RELEASE_ROLLED_BACK=0:${ART_RELEASE_C}"
  mv "${ART_RELEASE_B}/apps/core/drizzle" "${ART_TMP}/b-marked"
  mv "${ART_RELEASE_C}/apps/core/drizzle" "${ART_TMP}/c-marked"
  mv "${ART_TMP}/b-unmarked" "${ART_RELEASE_B}/apps/core/drizzle"
  mv "${ART_TMP}/c-unmarked" "${ART_RELEASE_C}/apps/core/drizzle"
  unset -f epr_hook
  # Missing migration bytes cannot prove that restarting the old release is safe.
  ln -sfn "${ART_RELEASE_B}" "${ART_DEST}/current"
  mv "${ART_RELEASE_C}/apps/core/drizzle" "${ART_TMP}/unknown-sql"
  : >"${ART_CALLS}"
  touch "${ART_TMP}/restart-fails"
  ART_RC=0
  ART_ACT_OUT=$(artifact_activate "${ART_DEST}" "${ART_RELEASE_C}" 3000 2>"${ART_TMP}/unknown-error") || ART_RC=$?
  expect_eq 'artifact_activate: unknown contraction status reports failure without rollback' \
    "${ART_RC}:${ART_ACT_OUT}:$(readlink "${ART_DEST}/current")" "1:FICUS_RELEASE_ROLLED_BACK=0:${ART_RELEASE_C}"
  expect_match 'artifact_activate: unknown contraction status is named' "$(cat "${ART_TMP}/unknown-error")" \
    'could not verify the migration floor'
  mv "${ART_TMP}/unknown-sql" "${ART_RELEASE_C}/apps/core/drizzle"

  ln -sfn "${ART_RELEASE_B}" "${ART_DEST}/current"
  ln -sfn "${ART_RELEASE_A}" "${ART_DEST}/previous"

  # --- re-activating the release that is already current ---
  # Regression: activate set previous=cur_before unconditionally, so a re-run
  # of the SAME release made previous==current — losing the rollback target and
  # letting retention delete it from disk.
  ART_RC=0
  ART_ACT_OUT=$(artifact_activate "${ART_DEST}" "${ART_RELEASE_B}" 3000 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_activate: re-activating the current release exits 0' "${ART_RC}" '0'
  expect_eq 'artifact_activate: re-activating the current release leaves current alone' \
    "$(readlink "${ART_DEST}/current")" "${ART_RELEASE_B}"
  expect_eq 'artifact_activate: re-activating the current release does NOT clobber previous' \
    "$(readlink "${ART_DEST}/previous")" "${ART_RELEASE_A}"
  # …and with enough newer releases around to fill the two "newest other" slots,
  # retention still keeps the rollback target (it would have deleted it had
  # previous been clobbered above).
  mkdir -p "${ART_DEST}/releases/filler-1" "${ART_DEST}/releases/filler-2"
  touch -t 203001010000 "${ART_DEST}/releases/filler-1" "${ART_DEST}/releases/filler-2"
  artifact_retention "${ART_DEST}" 2>/dev/null
  expect_eq 'artifact_retention: the rollback target survives a prune' \
    "$([[ -d ${ART_RELEASE_A} ]] && echo kept || echo deleted)" 'kept'
  expect_eq 'artifact_retention: the current release survives a prune' \
    "$([[ -d ${ART_RELEASE_B} ]] && echo kept || echo deleted)" 'kept'
  # (counted with the same glob retention itself walks — `.incoming` is a dot
  # directory and is deliberately not a release)
  expect_eq 'artifact_retention: prunes the rest down to four' \
    "$({ ls -1d "${ART_DEST}"/releases/*/ 2>/dev/null || true; } | wc -l | tr -d ' ')" '4'
  expect_eq 'artifact_retention: the release nothing points at and nothing keeps fresh is the one that goes' \
    "$([[ -d ${ART_RELEASE_C} ]] && echo kept || echo deleted)" 'deleted'
  # A conversion-era node_modules compat symlink whose git release retention
  # just pruned must not be left dangling; one that still resolves must stay.
  ln -sfn "${ART_RELEASE_A}/node_modules" "${ART_DEST}/node_modules"
  mkdir -p "${ART_RELEASE_A}/node_modules"
  artifact_retention "${ART_DEST}" 2>/dev/null
  expect_eq 'artifact_retention: a compat symlink that still resolves is kept' \
    "$([[ -L ${ART_DEST}/node_modules && -e ${ART_DEST}/node_modules ]] && echo kept || echo gone)" 'kept'
  ln -sfn "${ART_DEST}/releases/no-such-release/node_modules" "${ART_DEST}/node_modules"
  artifact_retention "${ART_DEST}" 2>/dev/null
  expect_eq 'artifact_retention: a DANGLING compat symlink is swept' \
    "$([[ -L ${ART_DEST}/node_modules ]] && echo still-there || echo swept)" 'swept'

  # --- a box with nothing to roll back to ---
  # A first-ever activation that fails health has no earlier release to return
  # to: it must say so (ROLLED_BACK=0 — nothing was rolled back) and still exit
  # non-zero, rather than claim a rollback it never performed.
  ART_DEST2=$(mktemp -d)/tau-core
  mkdir -p "${ART_DEST2}"
  printf 'DATABASE_URL=postgres://fixture/db\nMIGRATE_PROOF=%s\n' "${ART_PROOF}" >"${ART_DEST2}/.env"
  ART_RC=0
  ART_OUT_A2=$(artifact_acquire "${ART_DEST2}" \
    "file://${ART_WORK_A}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_A}/dist/artifact.json" \
    "file://${ART_WORK_A}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  ART_TREE_A2=$(printf '%s\n' "${ART_OUT_A2}" | sed -n 2p)
  ART_RELEASE_A2=$(artifact_release_dir "${ART_DEST2}" "${ART_SHA_A}" "${ART_DIGEST12_A}")
  artifact_stage "${ART_DEST2}" "${ART_TREE_A2}" "${ART_SHA_A}" "${ART_DIGEST12_A}" 2>/dev/null
  touch "${ART_TMP}/restart-fails"
  ART_RC=0
  ART_ACT_OUT=$(artifact_activate "${ART_DEST2}" "${ART_RELEASE_A2}" 3000 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_activate: a failed first activation exits non-zero' \
    "$([[ ${ART_RC} -ne 0 ]] && echo failed || echo ok)" 'failed'
  expect_eq 'artifact_activate: with no rollback target it reports FICUS_RELEASE_ROLLED_BACK=0' \
    "${ART_ACT_OUT}" 'FICUS_RELEASE_ROLLED_BACK=0'
  expect_eq 'artifact_activate: with no rollback target current still points at the failed release' \
    "$(readlink "${ART_DEST2}/current")" "${ART_RELEASE_A2}"

  # …and a LATER failed activation on that same box (current set, previous
  # still absent) must restore it exactly — including REMOVING the `previous`
  # link the failed activation created.
  ART_RC=0
  ART_OUT_B3=$(artifact_acquire "${ART_DEST2}" \
    "file://${ART_WORK_B}/dist/ficus-core-${ART_SHA_B}-linux-x64.tar.gz" \
    "file://${ART_WORK_B}/dist/artifact.json" \
    "file://${ART_WORK_B}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  ART_TREE_B3=$(printf '%s\n' "${ART_OUT_B3}" | sed -n 2p)
  ART_RELEASE_B3=$(artifact_release_dir "${ART_DEST2}" "${ART_SHA_B}" "${ART_DIGEST12_B}")
  artifact_stage "${ART_DEST2}" "${ART_TREE_B3}" "${ART_SHA_B}" "${ART_DIGEST12_B}" 2>/dev/null
  touch "${ART_TMP}/restart-fails"
  ART_RC=0
  ART_ACT_OUT=$(artifact_activate "${ART_DEST2}" "${ART_RELEASE_B3}" 3000 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_activate: the rollback reports FICUS_RELEASE_ROLLED_BACK=1' \
    "${ART_ACT_OUT}" 'FICUS_RELEASE_ROLLED_BACK=1'
  expect_eq 'artifact_activate: the rollback restores current' \
    "$(readlink "${ART_DEST2}/current")" "${ART_RELEASE_A2}"
  expect_eq 'artifact_activate: the rollback removes a previous that did not exist before it' \
    "$([[ -e ${ART_DEST2}/previous ]] && echo present || echo absent)" 'absent'
  rm -rf "${ART_DEST2}"

  # --- a pre-flip hook that MOVES the install root (the host layout migration) ---
  # It moves <dest> to a new path (a compat link left at the old one), points
  # current/previous at the new path and says so in ARTIFACT_RELOCATED_FROM/TO.
  # Every link the activation writes after it — current, previous, and the
  # rollback swaps — must name the NEW absolute path, never the compat link.
  art_relocation_box() { # prints the old dest; releases A and B staged, current=A, previous=A
    local base old
    base=$(mktemp -d)
    old="${base}/old-core"
    mkdir -p "${old}/releases"
    cp -a "${ART_RELEASE_A}" "${old}/releases/A"
    cp -a "${ART_RELEASE_B}" "${old}/releases/B"
    printf 'DATABASE_URL=postgres://fixture/db\nMIGRATE_PROOF=%s\n' "${ART_PROOF}" >"${old}/.env"
    ln -s "${old}/releases/A" "${old}/current"
    ln -s "${old}/releases/A" "${old}/previous"
    printf '%s' "${old}"
  }
  epr_relocate() {
    local from=${ART_RELOC_OLD} to=${ART_RELOC_NEW} l
    mv -T "${from}" "${to}" && ln -s "${to}" "${from}" || return 1
    for l in current previous; do
      [[ -L ${to}/${l} ]] && _artifact_symlink_swap "${to}/$(readlink "${to}/${l}" | sed "s:^${from}/::")" "${to}/${l}"
    done
    # shellcheck disable=SC2034 # read by artifact_activate
    ARTIFACT_RELOCATED_FROM=${from} ARTIFACT_RELOCATED_TO=${to}
  }
  ART_RELOC_OLD=$(art_relocation_box)
  ART_RELOC_NEW="$(dirname "${ART_RELOC_OLD}")/new-core"
  ART_RC=0
  ART_ACT_OUT=$(ARTIFACT_PREFLIP_HOOK=epr_relocate artifact_activate "${ART_RELOC_OLD}" "${ART_RELOC_OLD}/releases/B" 3000 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_activate (relocating hook): a healthy activation exits 0' "${ART_RC}:${ART_ACT_OUT}" '0:FICUS_RELEASE_ROLLED_BACK=0'
  expect_eq 'artifact_activate (relocating hook): current names the NEW absolute path' \
    "$(readlink "${ART_RELOC_NEW}/current")" "${ART_RELOC_NEW}/releases/B"
  expect_eq 'artifact_activate (relocating hook): previous names the NEW absolute path' \
    "$(readlink "${ART_RELOC_NEW}/previous")" "${ART_RELOC_NEW}/releases/A"
  rm -rf "$(dirname "${ART_RELOC_OLD}")"
  ART_RELOC_OLD=$(art_relocation_box)
  ART_RELOC_NEW="$(dirname "${ART_RELOC_OLD}")/new-core"
  touch "${ART_TMP}/restart-fails"
  ART_RC=0
  ART_ACT_OUT=$(ARTIFACT_PREFLIP_HOOK=epr_relocate artifact_activate "${ART_RELOC_OLD}" "${ART_RELOC_OLD}/releases/B" 3000 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_activate (relocating hook): an unhealthy activation rolls back' \
    "$([[ ${ART_RC} -ne 0 ]] && echo failed):${ART_ACT_OUT}" 'failed:FICUS_RELEASE_ROLLED_BACK=1'
  expect_eq 'artifact_activate (relocating hook): the rollback swap names the NEW path (current and previous)' \
    "$(readlink "${ART_RELOC_NEW}/current"):$(readlink "${ART_RELOC_NEW}/previous")" \
    "${ART_RELOC_NEW}/releases/A:${ART_RELOC_NEW}/releases/A"
  rm -rf "$(dirname "${ART_RELOC_OLD}")"
  unset -f epr_relocate art_relocation_box

  # --- the migrate step READS <dest>/.env, it does not EXECUTE it ---
  # `set -a; . .env` would expand `$` inside a password and run backticks as
  # root, out of a file whose whole purpose is to hold unvetted secrets.
  ART_DEST3=$(mktemp -d)/tau-core
  mkdir -p "${ART_DEST3}"
  ART_SIDE="${ART_TMP}/side-effect.txt"
  ART_PROOF3="${ART_TMP}/migrate-proof-3.txt"
  {
    printf '# a comment line\n\n'
    printf 'DATABASE_URL=postgres://fixture/db\n'
    printf 'MIGRATE_PROOF=%s\n' "${ART_PROOF3}"
    printf 'PW=pa$$word\n'
    printf 'X=`touch %s`\n' "${ART_SIDE}"
    printf 'NOT_AN_ASSIGNMENT\n'
  } >"${ART_DEST3}/.env"
  ART_RC=0
  ART_OUT_A3=$(artifact_acquire "${ART_DEST3}" \
    "file://${ART_WORK_A}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_A}/dist/artifact.json" \
    "file://${ART_WORK_A}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  ART_TREE_A3=$(printf '%s\n' "${ART_OUT_A3}" | sed -n 2p)
  # …and while we hold a verified tree: staging it under the WRONG sha must die
  # before the move, leaving the tree where it was.
  ART_RC=0
  (artifact_stage "${ART_DEST3}" "${ART_TREE_A3}" "${ART_SHA_C}" 'deadbeefcafe' 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_stage: a tree whose artifact.json names another commit is refused' \
    "$([[ ${ART_RC} -ne 0 ]] && echo refused || echo staged)" 'refused'
  expect_eq 'artifact_stage: the refusal happens before the move (the tree is still there)' \
    "$([[ -f ${ART_TREE_A3}/artifact.json ]] && echo intact || echo moved)" 'intact'
  ART_RELEASE_A3=$(artifact_release_dir "${ART_DEST3}" "${ART_SHA_A}" "${ART_DIGEST12_A}")
  # An unmarked release dir must never be activated…
  mkdir -p "${ART_DEST3}/releases/unmarked"
  ART_RC=0
  (artifact_activate "${ART_DEST3}" "${ART_DEST3}/releases/unmarked" 3000 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_activate: refuses a release dir with no completion marker' \
    "$([[ ${ART_RC} -ne 0 ]] && echo refused || echo activated)" 'refused'
  expect_eq 'artifact_activate: the refusal happens before any flip' \
    "$([[ -e ${ART_DEST3}/current ]] && echo flipped || echo untouched)" 'untouched'
  # …while a release staged before the host migration (the legacy marker) is
  # complete: activation goes on to the migrations (which fail here: no tree).
  printf '{"hostLayout":2}\n' >"${ART_DEST3}/releases/unmarked/artifact.json"
  : >"${ART_DEST3}/releases/unmarked/${RETIRED_RELEASE_MARKER}"
  ART_ERR=$( (
    sleep() { :; }
    artifact_activate "${ART_DEST3}" "${ART_DEST3}/releases/unmarked" 3000
  ) 2>&1 >/dev/null) || true
  expect_match 'artifact_activate: a legacy-only completion marker is not accepted' \
    "${ART_ERR}" 'refusing to activate an unverified tree'
  expect_not_match 'artifact_activate: refusal precedes database migrations' "${ART_ERR}" 'database migrations failed'
  rm -f "${ART_DEST3}/releases/unmarked/${RETIRED_RELEASE_MARKER}"
  artifact_stage "${ART_DEST3}" "${ART_TREE_A3}" "${ART_SHA_A}" "${ART_DIGEST12_A}" 2>/dev/null
  ART_RC=0
  artifact_activate "${ART_DEST3}" "${ART_RELEASE_A3}" 3000 >/dev/null 2>&1 || ART_RC=$?
  expect_eq 'artifact_activate: a .env full of shell metacharacters still activates' "${ART_RC}" '0'
  expect_match 'artifact_activate: a $-bearing value reaches the migrate child verbatim' \
    "$(<"${ART_PROOF3}")" 'PW=pa\$\$word'
  expect_match 'artifact_activate: the ordinary values still arrive' \
    "$(<"${ART_PROOF3}")" 'DATABASE_URL=postgres://fixture/db'
  expect_eq 'artifact_activate: a backtick in .env is a VALUE, not a command' \
    "$([[ -e ${ART_SIDE} ]] && echo executed || echo inert)" 'inert'
  rm -rf "${ART_DEST3}"

  # --- a leaked .incoming session dir is swept by the next acquire ---
  mkdir -p "${ART_DEST}/releases/.incoming/stale-session/tree"
  printf 'leaked 70MB tarball stand-in\n' >"${ART_DEST}/releases/.incoming/stale-session/artifact.tar.gz"
  ART_RC=0
  artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_A}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_A}/dist/artifact.json" \
    "file://${ART_WORK_A}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" >/dev/null 2>&1 || ART_RC=$?
  expect_eq 'artifact_acquire: a leaked staging session from an earlier run is swept' \
    "$([[ -e ${ART_DEST}/releases/.incoming/stale-session ]] && echo leaked || echo swept)" 'swept'

  # --- tampered file: the manifest and the bytes disagree ---
  ART_WORK_T="${ART_TMP}/work-tamper-file"
  art_publish "${ART_WORK_T}" "${ART_SHA_A}" "${ART_BUN}"
  printf 'agent: TAMPERED\n' >"$(art_tree "${ART_WORK_T}" "${ART_SHA_A}")/config/agent.yaml"
  art_tar "${ART_WORK_T}" "${ART_SHA_A}" # re-tar WITHOUT re-signing
  ART_RC=0
  ART_ERR=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_T}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_T}/dist/artifact.json" \
    "file://${ART_WORK_T}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_acquire: a tampered file fails' "$([[ ${ART_RC} -ne 0 ]] && echo failed || echo ok)" 'failed'
  expect_eq 'artifact_acquire: a tampered file reports hash_mismatch' "${ART_ERR}" 'FICUS_ARTIFACT_ERROR=hash_mismatch'

  # --- an extra file the manifest never mentions ---
  ART_WORK_X="${ART_TMP}/work-extra-file"
  art_publish "${ART_WORK_X}" "${ART_SHA_A}" "${ART_BUN}"
  printf 'backdoor\n' >"$(art_tree "${ART_WORK_X}" "${ART_SHA_A}")/config/extra.yaml"
  art_tar "${ART_WORK_X}" "${ART_SHA_A}"
  ART_RC=0
  ART_ERR=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_X}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_X}/dist/artifact.json" \
    "file://${ART_WORK_X}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_acquire: a file the manifest never lists is fatal' \
    "${ART_ERR}" 'FICUS_ARTIFACT_ERROR=hash_mismatch'

  # --- tampered manifest: the signature no longer covers these bytes ---
  ART_WORK_M="${ART_TMP}/work-tamper-manifest"
  art_publish "${ART_WORK_M}" "${ART_SHA_A}" "${ART_BUN}"
  sed 's/"builder": "test:fixture"/"builder": "test:TAMPERED"/' \
    <"${ART_WORK_M}/dist/artifact.json" >"${ART_WORK_M}/dist/artifact.json.new"
  mv -f "${ART_WORK_M}/dist/artifact.json.new" "${ART_WORK_M}/dist/artifact.json"
  ART_RC=0
  ART_ERR=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_M}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_M}/dist/artifact.json" \
    "file://${ART_WORK_M}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_acquire: a tampered manifest fails' "$([[ ${ART_RC} -ne 0 ]] && echo failed || echo ok)" 'failed'
  expect_eq 'artifact_acquire: a tampered manifest reports sig_invalid' "${ART_ERR}" 'FICUS_ARTIFACT_ERROR=sig_invalid'

  # --- a perfectly valid artifact signed by the WRONG key ---
  ART_WORK_K="${ART_TMP}/work-wrong-key"
  art_publish "${ART_WORK_K}" "${ART_SHA_A}" "${ART_BUN}"
  "${ART_OPENSSL}" pkeyutl -sign -inkey "${ART_TMP}/other-key.pem" -rawin \
    -in "${ART_WORK_K}/dist/artifact.json" -out "${ART_WORK_K}/dist/artifact.sig.raw"
  base64 <"${ART_WORK_K}/dist/artifact.sig.raw" >"${ART_WORK_K}/dist/artifact.sig"
  ART_RC=0
  ART_ERR=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_K}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_K}/dist/artifact.json" \
    "file://${ART_WORK_K}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_acquire: a signature from another key reports sig_invalid' \
    "${ART_ERR}" 'FICUS_ARTIFACT_ERROR=sig_invalid'

  # --- the bun pin ---
  ART_WORK_BUN="${ART_TMP}/work-bun"
  art_publish "${ART_WORK_BUN}" "${ART_SHA_A}" '0.0.0-not-the-hosts-bun'
  ART_RC=0
  ART_ERR=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_BUN}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_BUN}/dist/artifact.json" \
    "file://${ART_WORK_BUN}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_acquire: a bun the host does not run is fatal' "$([[ ${ART_RC} -ne 0 ]] && echo failed || echo ok)" 'failed'
  expect_eq 'artifact_acquire: a bun mismatch reports bun_mismatch' "${ART_ERR}" 'FICUS_ARTIFACT_ERROR=bun_mismatch'

  # --- the bun pin: a mismatch against a VALID pin is repaired, not refused ---
  expect_eq 'bun_pin_is_valid: x.y.z' "$(bun_pin_is_valid 1.4.2 && echo yes || echo no)" 'yes'
  expect_eq 'bun_pin_is_valid: a suffix is refused' "$(bun_pin_is_valid 0.0.0-not-the-hosts-bun && echo yes || echo no)" 'no'
  expect_eq 'bun_pin_is_valid: two parts are refused' "$(bun_pin_is_valid 1.4 && echo yes || echo no)" 'no'
  expect_eq 'bun_pin_is_valid: empty is refused' "$(bun_pin_is_valid '' && echo yes || echo no)" 'no'

  ART_WORK_BUN2="${ART_TMP}/work-bun-install"
  art_publish "${ART_WORK_BUN2}" "${ART_SHA_A}" '9.9.9'
  ART_BUN_HOME="${ART_TMP}/bun-home"
  ART_RC=0
  ART_OUT_BUN=$(
    (
      HOME="${ART_BUN_HOME}"
      RUN_USER=''
      # The stub stands in for the official installer: it records the pin it
      # was asked for and plants a bun that reports it.
      bun_official_install() {
        printf '%s\n' "$1" >>"${ART_TMP}/bun-installs"
        mkdir -p "${HOME}/.bun/bin"
        printf '#!/bin/sh\necho 9.9.9\n' >"${HOME}/.bun/bin/bun"
        chmod 755 "${HOME}/.bun/bin/bun"
      }
      artifact_acquire "${ART_DEST}" \
        "file://${ART_WORK_BUN2}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
        "file://${ART_WORK_BUN2}/dist/artifact.json" \
        "file://${ART_WORK_BUN2}/dist/artifact.sig" \
        "${ART_TMP}/pub.pem"
    ) 2>/dev/null
  ) || ART_RC=$?
  expect_eq 'artifact_acquire: a mismatched but valid pin installs that bun and verifies (exit 0)' "${ART_RC}" '0'
  expect_eq 'artifact_acquire: the installer was asked for exactly the manifest pin' \
    "$(cat "${ART_TMP}/bun-installs" 2>/dev/null)" '9.9.9'
  expect_eq 'artifact_acquire: line 1 after a bun install is still "<sha> <digest12>"' \
    "$(printf '%s\n' "${ART_OUT_BUN}" | sed -n 1p | awk '{print $1}')" "${ART_SHA_A}"

  # --- the bun pin: an installer failure is still bun_mismatch ---------------
  ART_RC=0
  ART_ERR=$(
    (
      HOME="${ART_BUN_HOME}-fail"
      RUN_USER=''
      bun_official_install() { return 1; }
      artifact_acquire "${ART_DEST}" \
        "file://${ART_WORK_BUN2}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
        "file://${ART_WORK_BUN2}/dist/artifact.json" \
        "file://${ART_WORK_BUN2}/dist/artifact.sig" \
        "${ART_TMP}/pub.pem"
    ) 2>/dev/null
  ) || ART_RC=$?
  expect_eq 'artifact_acquire: a failed bun install reports bun_mismatch' "${ART_ERR}" 'FICUS_ARTIFACT_ERROR=bun_mismatch'

  # --- a URL that does not resolve ---
  ART_RC=0
  ART_ERR=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_TMP}/nope.tar.gz" "file://${ART_TMP}/nope.json" "file://${ART_TMP}/nope.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_acquire: an unreachable artifact reports download_failed' \
    "${ART_ERR}" 'FICUS_ARTIFACT_ERROR=download_failed'

  # --- a tarball that reaches outside its own root ---
  # The signature covers the MANIFEST, not the tarball, so extraction is the one
  # step that can still be handed hostile bytes: the member list is checked
  # first, and a bad one is never unpacked.
  ART_WORK_ESC="${ART_TMP}/work-escape"
  art_publish "${ART_WORK_ESC}" "${ART_SHA_A}" "${ART_BUN}"
  python3 "${ART_TMP}/repack.py" \
    "${ART_WORK_ESC}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "${ART_WORK_ESC}/dist/escaped.tar.gz" "${ART_ROOT_PREFIX}${ART_SHA_A}/../escape.txt"
  mv -f "${ART_WORK_ESC}/dist/escaped.tar.gz" "${ART_WORK_ESC}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz"
  ART_RC=0
  ART_ERR=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_ESC}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_ESC}/dist/artifact.json" \
    "file://${ART_WORK_ESC}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_acquire: a member traversing out of the root reports download_failed' \
    "${ART_ERR}" 'FICUS_ARTIFACT_ERROR=download_failed'
  expect_eq 'artifact_acquire: the escaping tarball is never unpacked' \
    "$({ find "${ART_DEST}" -name 'escape.txt' 2>/dev/null || true; } | wc -l | tr -d ' ')" '0'

  ART_WORK_ROOT="${ART_TMP}/work-second-root"
  art_publish "${ART_WORK_ROOT}" "${ART_SHA_A}" "${ART_BUN}"
  python3 "${ART_TMP}/repack.py" \
    "${ART_WORK_ROOT}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "${ART_WORK_ROOT}/dist/second-root.tar.gz" 'not-the-artifact-root/x.txt'
  mv -f "${ART_WORK_ROOT}/dist/second-root.tar.gz" "${ART_WORK_ROOT}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz"
  ART_RC=0
  ART_ERR=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_ROOT}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_ROOT}/dist/artifact.json" \
    "file://${ART_WORK_ROOT}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_acquire: a member outside ficus-core-<sha>/ reports download_failed' \
    "${ART_ERR}" 'FICUS_ARTIFACT_ERROR=download_failed'

  # Only ficus-core-<sha>/ is accepted; retired and unrelated roots are refused.
  art_acquire_rooted() { # WORK PREFIX -> acquire's stdout (its tree on line 2, or its error)
    local tarball
    ART_ROOT_PREFIX=$2 art_publish "$1" "${ART_SHA_A}" "${ART_BUN}"
    tarball=$(find "$1/dist" -name '*.tar.gz' | head -n 1)
    artifact_acquire "${ART_DEST}" \
      "file://${tarball}" \
      "file://$1/dist/artifact.json" \
      "file://$1/dist/artifact.sig" \
      "${ART_TMP}/pub.pem" 2>/dev/null
  }
  ART_OUT=$(art_acquire_rooted "${ART_TMP}/work-legacy-root" "${RETIRED_ARTIFACT_ROOT_PREFIX}") || true
  expect_eq 'artifact_acquire: a signed archive with a legacy root is refused' \
    "${ART_OUT}" 'FICUS_ARTIFACT_ERROR=download_failed'
  ART_ERR=$(art_acquire_rooted "${ART_TMP}/work-other-root" 'other-core-') || true
  expect_eq 'artifact_acquire: a tarball rooted at any other name is refused (download_failed)' \
    "${ART_ERR}" 'FICUS_ARTIFACT_ERROR=download_failed'
  { find "${ART_DEST}/releases/.incoming" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true; }
  unset -f art_acquire_rooted

  # --- the tree carries a DIFFERENT artifact.json than the signed one ---
  # (the in-tree copy is what core reads to self-report its version, so it has
  # to be the very bytes the signature covers)
  ART_WORK_IT="${ART_TMP}/work-intree"
  art_publish "${ART_WORK_IT}" "${ART_SHA_A}" "${ART_BUN}"
  sed 's/"builder": "test:fixture"/"builder": "test:in-tree-lie"/' \
    <"$(art_tree "${ART_WORK_IT}" "${ART_SHA_A}")/artifact.json" >"${ART_TMP}/intree.json"
  cp "${ART_TMP}/intree.json" "$(art_tree "${ART_WORK_IT}" "${ART_SHA_A}")/artifact.json"
  art_tar "${ART_WORK_IT}" "${ART_SHA_A}" # re-tar; the SIGNED manifest is untouched
  ART_RC=0
  ART_ERR=$(artifact_acquire "${ART_DEST}" \
    "file://${ART_WORK_IT}/dist/ficus-core-${ART_SHA_A}-linux-x64.tar.gz" \
    "file://${ART_WORK_IT}/dist/artifact.json" \
    "file://${ART_WORK_IT}/dist/artifact.sig" \
    "${ART_TMP}/pub.pem" 2>/dev/null) || ART_RC=$?
  expect_eq 'artifact_acquire: an in-tree artifact.json that differs from the signed one is fatal' \
    "${ART_ERR}" 'FICUS_ARTIFACT_ERROR=manifest_invalid'

  # --- every failed acquire cleans up after itself ---
  expect_eq 'artifact_acquire: failures leave no incoming debris behind' \
    "$(art_incoming_count "${ART_DEST}")" '0'

  # --- retention: current + previous + the 2 newest others ---
  # C-FIN refuses the conversion before moving either the checkout or units.
  ART_CONV=$(mktemp -d)
  mkdir -p "${ART_CONV}/.git" "${ART_CONV}/apps/core"
  printf 'sentinel\n' >"${ART_CONV}/apps/core/data"
  printf 'private fixture\n' >"${ART_CONV}/.env"
  ART_RC=0
  ART_ERR=$(artifact_convert_git_checkout "${ART_CONV}" 2>&1) || ART_RC=$?
  expect_eq 'convert: refused with bridge guidance' "${ART_RC}" 1
  expect_match 'convert: operator gets a precise bridge-release prerequisite' "${ART_ERR}" 'ficus-host-layout-bridge'
  expect_eq 'convert: original git/data/env remain, no releases or current created' \
    "$([[ -d ${ART_CONV}/.git && -f ${ART_CONV}/apps/core/data && -f ${ART_CONV}/.env && ! -e ${ART_CONV}/releases && ! -L ${ART_CONV}/current ]] && echo intact)" intact
  rm -rf "${ART_CONV}"

  ART_RET=$(mktemp -d)
  mkdir -p "${ART_RET}/releases"
  printf 'secrets\n' >"${ART_RET}/.env"
  for art_i in 1 2 3 4 5 6; do
    mkdir -p "${ART_RET}/releases/rel-${art_i}"
    touch -t "2026010${art_i}0000" "${ART_RET}/releases/rel-${art_i}"
  done
  ln -sfn "${ART_RET}/releases/rel-1" "${ART_RET}/current"
  ln -sfn "${ART_RET}/releases/rel-2" "${ART_RET}/previous"
  artifact_retention "${ART_RET}" 2>/dev/null
  expect_eq 'artifact_retention: prunes down to four releases' \
    "$(find "${ART_RET}/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')" '4'
  expect_eq 'artifact_retention: keeps current, previous and the two newest others' \
    "$(find "${ART_RET}/releases" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | LC_ALL=C sort | tr '\n' ' ')" \
    'rel-1 rel-2 rel-5 rel-6 '
  expect_eq 'artifact_retention: never touches anything outside releases/' \
    "$([[ -f ${ART_RET}/.env ]] && echo intact || echo gone)" 'intact'
  rm -rf "${ART_RET}"

  rm -rf "${ART_TMP}" "${ART_DEST}"
  PATH=${ART_PATH_BEFORE}
  source "${SCRIPT_DIR}/lib.sh"
fi
rm -rf "${ART_SHIM}"

# --- git_env_setup: git-https without a token clones anonymously -----------
# Core is public, so an unattended box with no $GH_TOKEN must clone rather
# than die. With a token the askpass path is unchanged.
GES_ANON=$(
  (
    SRC_MODE=git-https SRC_REPO=https://github.com/example-org/ficus.git
    unset GH_TOKEN
    is_tty() { return 1; }
    git_env_setup 2>/dev/null
    printf '%s|%s|%s' "${GIT_AUTH_URL}" "${GIT_CLEAN_URL}" "${GIT_ASKPASS:-unset}"
  )
)
expect_eq 'git_env_setup: git-https with no token → anonymous https URL, no askpass helper' \
  "${GES_ANON}" 'https://github.com/example-org/ficus.git|https://github.com/example-org/ficus.git|unset'
GES_SSH_STYLE=$(
  (
    SRC_MODE=git-https SRC_REPO=git@github.com:example-org/ficus.git
    unset GH_TOKEN
    is_tty() { return 1; }
    git_env_setup 2>/dev/null
    printf '%s' "${GIT_AUTH_URL}"
  )
)
expect_eq 'git_env_setup: anonymous clone still normalizes an ssh-style URL' \
  "${GES_SSH_STYLE}" 'https://github.com/example-org/ficus.git'
GES_TOKEN=$(
  (
    SRC_MODE=git-https SRC_REPO=https://github.com/example-org/ficus.git GH_TOKEN=ghp_test
    git_env_setup 2>/dev/null
    printf '%s|%s' "${GIT_AUTH_URL}" "$([[ -x ${GIT_ASKPASS:-/nonexistent} ]] && echo askpass || echo none)"
  )
)
expect_eq 'git_env_setup: git-https with a token keeps the x-access-token askpass path' \
  "${GES_TOKEN}" 'https://x-access-token@github.com/example-org/ficus.git|askpass'
# An entrypoint with a run directory and a trap of its own keeps that trap.
GES_T=$(mktemp -d)
cat >"${GES_T}/entry.sh" <<'EOF'
source "$1/lib.sh" >/dev/null 2>&1
T=$2
as_root() { if [[ $1 == sh ]]; then mkdir "${T}/run" && printf '%s\n' "${T}/run"; else "$@"; fi; }
SRC_MODE=git-https SRC_REPO=https://github.com/example-org/ficus.git GH_TOKEN=ghp_test
if [[ $3 == own-trap ]]; then
  trap 'printf "own trap ran\n"; toolkit_scratch_cleanup' EXIT
  toolkit_scratch_init
else
  toolkit_mktemp() { mktemp "${T}/tmp.XXXXXXXX"; }
fi
git_env_setup 2>/dev/null
[[ -x ${GIT_ASKPASS} ]] && printf 'helper in %s\n' "$(basename "$(dirname "${GIT_ASKPASS}")")"
exit 3
EOF
GES_OUT=$(bash "${GES_T}/entry.sh" "${SCRIPT_DIR}" "${GES_T}" own-trap && echo 'exit 0' || echo "exit $?")
expect_eq 'git_env_setup: keeps an existing EXIT trap and the exit status' \
  "$(paste -sd, - <<<"${GES_OUT}")" 'helper in run,own trap ran,exit 3'
expect_eq 'git_env_setup: ...so the run directory is removed with the helper in it' "$(ls "${GES_T}")" 'entry.sh'
bash "${GES_T}/entry.sh" "${SCRIPT_DIR}" "${GES_T}" no-trap >/dev/null || true
expect_eq 'git_env_setup: without a trap it still removes its helper on exit' "$(ls "${GES_T}")" 'entry.sh'
rm -rf "${GES_T}"

# --- ensure_system_bun_node -------------------------------------------------
# Managed hosts expose Bun through stable system paths so Node shebangs never
# resolve Bun's process-global /tmp shim.
SBN_TMP=$(mktemp -d)
SBN_SYS="${SBN_TMP}/system-bin"
SBN_SOURCE="${SBN_TMP}/source-bun"
cat >"${SBN_SOURCE}" <<'EOF'
#!/bin/sh
[ "$#" -eq 1 ] && [ -x "$1" ] || exit 81
grep -Fq 'console.log("stable-node-ok")' "$1" || exit 82
printf '%s\n' stable-node-ok
EOF
chmod 755 "${SBN_SOURCE}"
# These cases RUN ensure_system_bun_node, which installs root:root binaries —
# see the FICUS_TEST_ROOT_INSTALL probe at the top of this file.
if [[ ${FICUS_TEST_ROOT_INSTALL} -eq 1 ]]; then
  sbn_result=$(
    (
      FICUS_SYSTEM_BIN_DIR="${SBN_SYS}"
      PROVISION_SCRATCH_ROOT="${SBN_TMP}/ficus/provision"
      as_root() { "$@"; }
      getent() { [[ $1 == passwd && $2 == ficus-runner ]] && printf 'ficus-runner:x:1:1::%s:/bin/false\n' "${SBN_TMP}/runner-home"; }
      runuser() {
        [[ $1 == -u && $3 == -- ]] || return 91
        shift 3
        printf '%s\n' "$*" >>"${SBN_TMP}/runuser.calls"
        "$@"
      }
      if ! declare -F ensure_system_bun_node >/dev/null; then
        printf missing-helper
        exit 0
      fi
      ensure_system_bun_node ficus-runner "${SBN_SOURCE}"
      ensure_system_bun_node ficus-runner "${SBN_SOURCE}"
      printf '%s|%s|%s' "$(file_mode "${SBN_SYS}/bun")" \
        "$(readlink "${SBN_SYS}/node")" "$(tr '\n' ';' <"${SBN_TMP}/runuser.calls")"
    ) 2>/dev/null
  )
  expect_match 'ensure_system_bun_node installs mode-755 Bun and absolute Node link' \
    "${sbn_result}" "^755\\|${SBN_SYS}/bun\\|"
  expect_match 'ensure_system_bun_node verifies a Node shebang as RUN_USER with sanitized HOME and PATH' \
    "${sbn_result}" "env -i HOME=${SBN_TMP}/runner-home PATH=${SBN_SYS}:/usr/bin:/bin"
  expect_match 'ensure_system_bun_node verifies managed Bun as RUN_USER' \
    "${sbn_result}" "test -x ${SBN_SYS}/bun"
  expect_match 'ensure_system_bun_node verifies managed Node as RUN_USER' \
    "${sbn_result}" "test -x ${SBN_SYS}/node"
  expect_eq 'ensure_system_bun_node leaves exactly one Node compatibility link' \
    "$(find "${SBN_SYS}" -maxdepth 1 -type l -name node 2>/dev/null | wc -l | tr -d ' ')" '1'

  chmod 0777 "${SBN_SYS}/bun"
  sbn_mode_repaired=$(
    (
      FICUS_SYSTEM_BIN_DIR="${SBN_SYS}"
      PROVISION_SCRATCH_ROOT="${SBN_TMP}/ficus/provision"
      as_root() { "$@"; }
      getent() { printf 'ficus-runner:x:1:1::%s:/bin/false\n' "${SBN_TMP}/runner-home"; }
      runuser() { shift 3; "$@"; }
      ensure_system_bun_node ficus-runner "${SBN_SOURCE}"
      file_mode "${SBN_SYS}/bun"
    ) 2>/dev/null
  )
  expect_eq 'ensure_system_bun_node repairs metadata even when Bun bytes already match' "${sbn_mode_repaired}" '755'

  # The Node check runs as another user, on a host whose /var/lib/ficus is strict.
  if [[ ${EUID} -eq 0 ]]; then
    chmod 711 "${SBN_TMP}"
    install -d -m 0700 "${SBN_TMP}/strict"
    sbn_strict=$(
      (
        FICUS_SYSTEM_BIN_DIR="${SBN_SYS}"
        PROVISION_SCRATCH_ROOT="${SBN_TMP}/strict/provision"
        as_root() { "$@"; }
        getent() { printf 'ficus-runner:x:64001:64001::%s:/bin/false\n' "${SBN_TMP}/runner-home"; }
        runuser() { shift 3; setpriv --reuid=64001 --regid=64001 --clear-groups -- "$@"; }
        ensure_system_bun_node ficus-runner "${SBN_SOURCE}"
        printf '%s %s' "$(stat -c %a "${SBN_TMP}/strict")" "$(find "${SBN_TMP}/strict" -mindepth 2 | wc -l)"
      ) 2>/dev/null
    ) || true
    expect_eq 'ensure_system_bun_node: a strict parent does not become readable, and nothing is left' "${sbn_strict}" '711 0'
  fi

  SBN_BAD="${SBN_TMP}/bad-bun"
  printf bad >"${SBN_BAD}"
  sbn_bad=$(
    (
      FICUS_SYSTEM_BIN_DIR="${SBN_TMP}/bad-system"
      as_root() { "$@"; }
      runuser() { return 0; }
      ensure_system_bun_node ficus-runner "${SBN_BAD}"
    ) >/dev/null 2>&1 && echo accepted || echo rejected
  )
  expect_eq 'ensure_system_bun_node rejects a non-executable source before creating targets' "${sbn_bad}" 'rejected'
  expect_eq 'ensure_system_bun_node rejection leaves system targets absent' \
    "$([[ -e ${SBN_TMP}/bad-system/bun || -e ${SBN_TMP}/bad-system/node ]] && echo changed || echo absent)" 'absent'
else
  log_warn 'skipping the ensure_system_bun_node cases — this host cannot install root:root files'
fi
rm -rf "${SBN_TMP}"

# --- ensure_swapfile state-machine contract --------------------------------
SWAP_LIB_SOURCE=$(<"${SCRIPT_DIR}/lib.sh")
expect_match 'ensure_swapfile exposes an isolated fstab test seam' "${SWAP_LIB_SOURCE}" 'FICUS_SWAP_FSTAB'
expect_match 'ensure_swapfile allocates through a same-directory temporary file' "${SWAP_LIB_SOURCE}" '\.ficus-new\.\$\$'
expect_match 'ensure_swapfile capacity-checks with df before allocating' "${SWAP_LIB_SOURCE}" 'df .*--output=avail'
expect_match 'ensure_swapfile exact-matches fstab fields with awk' "${SWAP_LIB_SOURCE}" '\$1 == path && \$3 == "swap"'
expect_match 'ensure_swapfile cleanup clears its RETURN trap before root removal' \
  "${SWAP_LIB_SOURCE}" 'cleanup_swap_temp_on_return[^}]*trap - RETURN'
expect_eq 'ensure_swapfile no longer hard-codes a 4096 MiB dd fallback' \
  "$([[ ${SWAP_LIB_SOURCE} == *'count=4096'* ]] && echo hard-coded || echo derived)" 'derived'

# The cases below RUN ensure_swapfile, which allocates and installs a
# root-owned swapfile — same capability gate as ensure_system_bun_node above.
# (The source-contract assertions just above run everywhere; only the ones
# that execute the helper need a Linux host.)
if [[ ${FICUS_TEST_ROOT_INSTALL} -eq 1 ]]; then
  SWAP_TMP=$(mktemp -d)
  # Active managed path: no allocation, exact fstab row remains singular.
  swap_active_result=$(
    (
      path="${SWAP_TMP}/managed-swap"; : >"${path}"; : >"${SWAP_TMP}/fstab"
      FICUS_SWAP_FSTAB="${SWAP_TMP}/fstab"
      swapon() { [[ $1 == --show=* ]] && printf '%s\n' "${path}"; }
      as_root() { "$@"; }
      ensure_swapfile 1M "${path}"
      ensure_swapfile 1M "${path}"
      awk -v path="${path}" '$1 == path && $3 == "swap" { n++ } END { print n+0 }' "${SWAP_TMP}/fstab"
    ) 2>/dev/null
  )
  expect_eq 'ensure_swapfile active managed path persists exactly one fstab row' "${swap_active_result}" '1'

  swap_duplicate_result=$(
    (
      path="${SWAP_TMP}/duplicate-swap"
      : >"${path}"
      printf '%s none swap sw 0 0\n%s none swap defaults 0 0\n' "${path}" "${path}" >"${SWAP_TMP}/duplicate-fstab"
      FICUS_SWAP_FSTAB="${SWAP_TMP}/duplicate-fstab"
      swapon() { [[ $1 == --show=* ]] && printf '%s\n' "${path}"; }
      as_root() { "$@"; }
      ensure_swapfile 1M "${path}"
      grep -cF "${path} none swap sw 0 0" "${SWAP_TMP}/duplicate-fstab"
      awk -v path="${path}" '$1 == path && $3 == "swap" { n++ } END { print n+0 }' "${SWAP_TMP}/duplicate-fstab"
    ) 2>/dev/null | paste -sd '|' -
  )
  expect_eq 'ensure_swapfile normalizes duplicate managed fstab rows to one canonical row' "${swap_duplicate_result}" '1|1'

  # Unrelated active swap is preserved without allocation or persistence.
  swap_other_result=$(
    (
      : >"${SWAP_TMP}/other-fstab"; FICUS_SWAP_FSTAB="${SWAP_TMP}/other-fstab"
      swapon() { [[ $1 == --show=* ]] && printf '/other-swap\n'; }
      as_root() { printf '%s\n' "$1" >>"${SWAP_TMP}/other.calls"; "$@"; }
      ensure_swapfile 1M "${SWAP_TMP}/new-swap"
      printf '%s|%s' "$([[ -s ${SWAP_TMP}/other-fstab ]] && echo changed || echo empty)" \
        "$([[ -e ${SWAP_TMP}/other.calls ]] && cat "${SWAP_TMP}/other.calls" || echo no-calls)"
    ) 2>/dev/null
  )
  expect_eq 'ensure_swapfile preserves unrelated active swap without root mutations' "${swap_other_result}" 'empty|no-calls'

  # Capacity rejection happens before any allocation/root mutation.
  swap_space_result=$(
    (
      : >"${SWAP_TMP}/space-fstab"; FICUS_SWAP_FSTAB="${SWAP_TMP}/space-fstab"
      swapon() { return 0; }
      df() { printf 'Avail\n1\n'; }
      as_root() { printf called >>"${SWAP_TMP}/space.calls"; "$@"; }
      ensure_swapfile 2M "${SWAP_TMP}/space-swap"
    ) >/dev/null 2>&1 && echo accepted || echo rejected
  )
  expect_eq 'ensure_swapfile rejects insufficient capacity' "${swap_space_result}" 'rejected'
  expect_eq 'ensure_swapfile capacity rejection performs no root mutation' \
    "$([[ -e ${SWAP_TMP}/space.calls ]] && echo called || echo none)" 'none'

  # A failure after root allocation must remove the root-owned temporary file
  # through the root-capable seam rather than leaving a multi-GB orphan.
  swap_cleanup_result=$(
    (
      path="${SWAP_TMP}/cleanup-swap"; temp="${path}.ficus-new.$$"
      : >"${SWAP_TMP}/cleanup-fstab"; FICUS_SWAP_FSTAB="${SWAP_TMP}/cleanup-fstab"
      swapon() { return 0; }
      fallocate() { : >"$3"; }
      mkswap() { : >"${SWAP_TMP}/cleanup.calls"; return 1; }
      rm() {
        if [[ $2 == "${temp}" && ${AS_ROOT_CALL:-0} != 1 ]]; then
          return 1
        fi
        command rm "$@"
      }
      as_root() {
        printf '%s\n' "$1" >>"${SWAP_TMP}/cleanup.calls"
        AS_ROOT_CALL=1 "$@"
      }
      ensure_swapfile 1M "${path}"
    ) >/dev/null 2>&1 || true
    if find "${SWAP_TMP}" -maxdepth 1 -name 'cleanup-swap.ficus-new.*' -print -quit | grep -q .; then
      cleanup_state=orphaned
    else
      cleanup_state=removed
    fi
    printf '%s|%s' "${cleanup_state}" "$(grep -c '^rm$' "${SWAP_TMP}/cleanup.calls" 2>/dev/null || true)"
  )
  expect_eq 'ensure_swapfile root-cleans its temporary file after allocation failure' \
    "${swap_cleanup_result}" 'removed|1'

  swap_trap_result=$(
    (
      path="${SWAP_TMP}/trap-swap"; : >"${SWAP_TMP}/trap-fstab"
      FICUS_SWAP_FSTAB="${SWAP_TMP}/trap-fstab"
      swapon() { return 0; }; fallocate() { : >"$3"; }; mkswap() { return 1; }
      as_root() { printf '%s\n' "$1" >>"${SWAP_TMP}/trap.calls"; "$@"; }
      ensure_swapfile 1M "${path}" || true
      after_failed_swap_return() { :; }
      after_failed_swap_return
      grep -c '^rm$' "${SWAP_TMP}/trap.calls"
    ) 2>/dev/null
  )
  expect_eq 'ensure_swapfile clears its RETURN trap after failure cleanup' "${swap_trap_result}" '2'

  fstab_fault_result=$(
    (
      fstab="${SWAP_TMP}/fault-fstab"; printf 'ORIGINAL\n' >"${fstab}"
      FICUS_SWAP_FSTAB="${fstab}"
      as_root() { "$@"; }
      awk() {
        if [[ $* == *'{ print }'* ]]; then printf 'PARTIAL\n'; return 1; fi
        command awk "$@"
      }
      ensure_swap_fstab_entry /swapfile >/dev/null 2>&1 && status=accepted || status=rejected
      printf '%s|%s|%s' "${status}" "$(cat "${fstab}")" \
        "$(find "${SWAP_TMP}" -maxdepth 1 -name 'fault-fstab.ficus-new.*' -print | wc -l | tr -d ' ')"
    )
  )
  expect_eq 'ensure_swap_fstab_entry fails closed on a mid-stream read error' \
    "${fstab_fault_result}" 'rejected|ORIGINAL|0'

  fstab_sync_fault_result=$(
    (
      fstab="${SWAP_TMP}/sync-fault-fstab"; printf 'ORIGINAL\n' >"${fstab}"
      FICUS_SWAP_FSTAB="${fstab}"
      as_root() { [[ $1 == sync ]] && return 1; "$@"; }
      ensure_swap_fstab_entry /swapfile >/dev/null 2>&1 && status=accepted || status=rejected
      printf '%s|%s|%s' "${status}" "$(cat "${fstab}")" \
        "$(find "${SWAP_TMP}" -maxdepth 1 -name 'sync-fault-fstab.ficus-new.*' -print | wc -l | tr -d ' ')"
    )
  )
  expect_eq 'ensure_swap_fstab_entry preserves fstab and cleans staging when fsync fails' \
    "${fstab_sync_fault_result}" 'rejected|ORIGINAL|0'
  rm -rf "${SWAP_TMP}"
else
  log_warn 'skipping the ensure_swapfile runtime cases — this host cannot install root:root files'
fi

# Every supported memory-heavy build reconciles swap first, and every tenant
# path establishes the shared system Bun/Node runtime before building.
for caller in setup-host.sh upgrade-host.sh; do
  expect_eq "${caller} reconciles swap before its build" \
    "$(awk '/ensure_swapfile/{s=NR} /^phase_build$|build_app /{b=NR; if (s && s < b) { print "ordered"; exit }}' "${SCRIPT_DIR}/${caller}")" 'ordered'
done
for caller in setup-host.sh upgrade-host.sh; do
  expect_eq "${caller} installs stable runtime before its build" \
    "$(awk '/ensure_system_bun_node/{s=NR} /^phase_build$|build_app /{b=NR; if (s && s < b) { print "ordered"; exit }}' "${SCRIPT_DIR}/${caller}")" 'ordered'
done
for caller in setup-host.sh upgrade-host.sh; do
  expect_eq "${caller} establishes stable runtime before its build" \
    "$(awk '/ensure_system_bun_node/{s=NR} /^phase_build$|build_app /{b=NR; if (s && s < b) { print "ordered"; exit }}' "${SCRIPT_DIR}/${caller}")" 'ordered'
done
expect_match 'setup-host renders the stable system Bun path' "$(<"${SCRIPT_DIR}/setup-host.sh")" 'BUN_BIN=/usr/local/bin/bun'
expect_match 'upgrade docs require root capability from the invoking non-root operator' \
  "$(<"${SCRIPT_DIR}/README.md")" 'invoking operator must either be root or have non-interactive sudo'
expect_match 'upgrade docs require configured run_user and discoverable Bun source' \
  "$(<"${SCRIPT_DIR}/README.md")" 'Bun source discovery'

# --- bun_path_prepend -------------------------------------------------------
# Regression: upgrade-host.sh died with "required command 'bun' not found" on a
# tenant whose systemd units were happily RUNNING bun, because bun's installer
# only exports its PATH from the shell rc files and a non-interactive ssh shell
# never reads them. The platform suite passed throughout — its fakes had bun on
# PATH. These cases run in subshells so the real PATH is never mutated.

# A box where bun exists ONLY at the installer's location: the failing case.
BP_TMP=$(mktemp -d)
mkdir -p "${BP_TMP}/.bun/bin"
printf '#!/bin/sh\necho 1.3.14\n' >"${BP_TMP}/.bun/bin/bun"
chmod +x "${BP_TMP}/.bun/bin/bun"

bp_found=$(
  HOME="${BP_TMP}" PATH=/usr/bin:/bin bash -c '
    source "'"${SCRIPT_DIR}"'/lib.sh"
    have bun && { echo precondition-failed; exit 0; }
    bun_path_prepend
    have bun && echo found || echo missing'
)
expect_eq 'bun_path_prepend finds an rc-only bun installation' "${bp_found}" 'found'

# It must not DIE when bun is genuinely absent — the caller decides.
BP_EMPTY=$(mktemp -d)
bp_absent=$(
  HOME="${BP_EMPTY}" PATH=/usr/bin:/bin bash -c '
    source "'"${SCRIPT_DIR}"'/lib.sh"
    bun_path_prepend && echo "returned ok" || echo "returned failure"'
)
expect_eq 'bun_path_prepend is silent when bun is nowhere' "${bp_absent}" 'returned ok'

# Already-resolvable bun: leave PATH exactly as found.
bp_noop=$(
  HOME="${BP_TMP}" PATH="${BP_TMP}/.bun/bin:/usr/bin:/bin" bash -c '
    source "'"${SCRIPT_DIR}"'/lib.sh"
    before=${PATH}
    bun_path_prepend
    [[ ${PATH} == "${before}" ]] && echo unchanged || echo mutated'
)
expect_eq 'bun_path_prepend does not touch an already-good PATH' "${bp_noop}" 'unchanged'
rm -rf "${BP_TMP}" "${BP_EMPTY}"

# Guard the ORDERING too: a require_cmd that runs before the PATH is repaired is
# the exact shape of the original bug, and it would pass every case above.
expect_eq 'upgrade-host.sh repairs PATH before requiring bun' \
  "$(awk '/bun_path_prepend/{p=NR} /require_cmd bun/{r=NR} END{print (p && r && p < r) ? "ordered" : "unordered"}' \
    "${SCRIPT_DIR}/upgrade-host.sh")" 'ordered'
expect_eq 'setup-host.sh uses the shared helper rather than its own PATH line' \
  "$(grep -c 'bun_path_prepend' "${SCRIPT_DIR}/setup-host.sh")" '1'

# --- build stamp (idempotent build skip) ------------------------------------
# Live evidence: a provision retry against the SAME commit spent 2m44s of a
# 4m41s run (58%) rebuilding output it had already built 2m41s earlier in the
# failed attempt. These tests cover the stamp helpers directly (pure) and
# build_app's actual skip/no-skip/half-fail behaviour via a fake `bun` on
# PATH — the same "fake the command, assert what got called" technique
# bun_path_prepend's tests use above, extended to also let the fake produce
# the files build_app's own assertions require.

file_mtime() { stat -c '%Y' "$1" 2>/dev/null || stat -f '%m' "$1"; }

# --- pure helpers: build_stamp_path / build_lock_hash / build_outputs_present
expect_eq 'build_stamp_path lives next to the checkout' \
  "$(build_stamp_path /srv/core)" "/srv/core/${HL_NEW_BUILD_STAMP}"
BS_LEGACY=$(mktemp -d)
: >"${BS_LEGACY}/${RETIRED_BUILD_STAMP}"
expect_eq 'build_stamp_path: a legacy-only stamp is not read' \
  "$(build_stamp_path "${BS_LEGACY}")" "${BS_LEGACY}/${HL_NEW_BUILD_STAMP}"
expect_eq 'build_stamp_path --write: always the Ficus name' \
  "$(build_stamp_path "${BS_LEGACY}" --write)" "${BS_LEGACY}/${HL_NEW_BUILD_STAMP}"
: >"${BS_LEGACY}/${HL_NEW_BUILD_STAMP}"
expect_eq 'build_stamp_path: with both, the Ficus one' \
  "$(build_stamp_path "${BS_LEGACY}")" "${BS_LEGACY}/${HL_NEW_BUILD_STAMP}"
build_stamp_clear "${BS_LEGACY}"
expect_eq 'build_stamp_clear: leaves an unrelated retired record untouched' "$(find "${BS_LEGACY}" -mindepth 1 -printf '%f')" "${RETIRED_BUILD_STAMP}"
rm -rf "${BS_LEGACY}"

BS_TMP=$(mktemp -d)
printf 'lockfile contents A' >"${BS_TMP}/bun.lock"
lock_a=$(build_lock_hash "${BS_TMP}")
expect_match 'build_lock_hash: a sha256 hex digest' "${lock_a}" '^[0-9a-f]{64}$'
printf 'lockfile contents B' >"${BS_TMP}/bun.lock"
lock_b=$(build_lock_hash "${BS_TMP}")
expect_eq 'build_lock_hash: changes when bun.lock changes' \
  "$([[ ${lock_a} != "${lock_b}" ]] && echo differs || echo same)" 'differs'
rm -f "${BS_TMP}/bun.lock"
expect_eq 'build_lock_hash: missing bun.lock -> empty (never matches a real stamp)' \
  "$(build_lock_hash "${BS_TMP}")" ''

expect_eq 'build_outputs_present: nothing built yet -> false' \
  "$(build_outputs_present "${BS_TMP}" false && echo yes || echo no)" 'no'
mkdir -p "${BS_TMP}/apps/core/dist" "${BS_TMP}/apps/web/dist"
touch "${BS_TMP}/apps/core/dist/index.js"
expect_eq 'build_outputs_present: worker.js still missing -> false' \
  "$(build_outputs_present "${BS_TMP}" false && echo yes || echo no)" 'no'
touch "${BS_TMP}/apps/core/dist/worker.js"
touch "${BS_TMP}/apps/core/dist/migrate.js"
# Each of these leaves exactly ONE output missing, so every case proves the
# check it names rather than riding on a later one.
expect_eq 'build_outputs_present: core built but CLI bundle missing -> false' \
  "$(build_outputs_present "${BS_TMP}" false && echo yes || echo no)" 'no'
mkdir -p "${BS_TMP}/apps/cli/dist"
touch "${BS_TMP}/apps/cli/dist/ficus.js"
expect_eq 'build_outputs_present: core + CLI outputs present, serve_web=false -> true' \
  "$(build_outputs_present "${BS_TMP}" false && echo yes || echo no)" 'yes'
# The migration bundle is a build OUTPUT: the artifact path runs it directly,
# and a git box that skipped its rebuild without one has nothing to migrate
# with. Everything else is present here, so only this check can fail.
rm -f "${BS_TMP}/apps/core/dist/migrate.js"
expect_eq 'build_outputs_present: everything but migrate.js -> false' \
  "$(build_outputs_present "${BS_TMP}" false && echo yes || echo no)" 'no'
touch "${BS_TMP}/apps/core/dist/migrate.js"
expect_eq 'build_outputs_present: with migrate.js back -> true' \
  "$(build_outputs_present "${BS_TMP}" false && echo yes || echo no)" 'yes'
expect_eq 'build_outputs_present: serve_web=true but web/dist/index.html missing -> false' \
  "$(build_outputs_present "${BS_TMP}" true && echo yes || echo no)" 'no'
touch "${BS_TMP}/apps/web/dist/index.html"
expect_eq 'build_outputs_present: core + web outputs present, serve_web=true -> true' \
  "$(build_outputs_present "${BS_TMP}" true && echo yes || echo no)" 'yes'
rm -rf "${BS_TMP}"

# --- build_stamp_is_current: a real (throwaway) git checkout ---------------
BS_GIT=$(mktemp -d)
git -C "${BS_GIT}" init -q -b main
git -C "${BS_GIT}" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
head1=$(git -C "${BS_GIT}" rev-parse HEAD)
mkdir -p "${BS_GIT}/apps/core/dist" "${BS_GIT}/apps/cli/dist" "${BS_GIT}/apps/web/dist"
touch "${BS_GIT}/apps/core/dist/index.js" "${BS_GIT}/apps/core/dist/worker.js" "${BS_GIT}/apps/core/dist/migrate.js" "${BS_GIT}/apps/cli/dist/ficus.js" "${BS_GIT}/apps/web/dist/index.html"
printf 'lock-v1' >"${BS_GIT}/bun.lock"

expect_eq 'build_stamp_is_current: no stamp on disk -> not current' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'no'

build_stamp_write "${BS_GIT}" true
expect_eq 'build_stamp_write: only writes the canonical stamp' \
  "$([[ -f ${BS_GIT}/${HL_NEW_BUILD_STAMP} && ! -e ${BS_GIT}/${RETIRED_BUILD_STAMP} ]] && echo canonical)" canonical
expect_eq 'build_stamp_is_current: fresh stamp, commit+lock+outputs all match -> current (skip)' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'yes'

rm -f "${BS_GIT}/apps/web/dist/index.html"
expect_eq 'build_stamp_is_current: serve_web=true but web output missing -> NOT current' \
  "$(build_stamp_is_current "${BS_GIT}" true && echo yes || echo no)" 'no'
touch "${BS_GIT}/apps/web/dist/index.html"

git -C "${BS_GIT}" -c user.email=t@t -c user.name=t commit -q --allow-empty -m second
expect_eq 'build_stamp_is_current: HEAD moved past the stamped commit -> NOT current (no skip)' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'no'
git -C "${BS_GIT}" reset -q --hard "${head1}"
expect_eq 'build_stamp_is_current: back at the stamped commit -> current again' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'yes'

printf 'lock-v2-different' >"${BS_GIT}/bun.lock"
expect_eq 'build_stamp_is_current: bun.lock content changed -> NOT current (no skip)' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'no'
printf 'lock-v1' >"${BS_GIT}/bun.lock"
build_stamp_write "${BS_GIT}" true

rm -f "${BS_GIT}/apps/core/dist/worker.js"
expect_eq 'build_stamp_is_current: a build output was deleted after the stamp -> NOT current (no skip)' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'no'
touch "${BS_GIT}/apps/core/dist/worker.js"

rm -f "${BS_GIT}/apps/cli/dist/ficus.js"
expect_eq 'build_stamp_is_current: CLI bundle deleted after the stamp -> NOT current (no skip)' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'no'
touch "${BS_GIT}/apps/cli/dist/ficus.js"

rm -f "${BS_GIT}/apps/core/dist/migrate.js"
expect_eq 'build_stamp_is_current: migrate bundle deleted after the stamp -> NOT current (no skip)' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'no'
touch "${BS_GIT}/apps/core/dist/migrate.js"
# Content, not just presence: a truncated/rewritten migrate bundle must
# invalidate the stamp exactly like a rewritten index.js does.
printf 'tampered\n' >"${BS_GIT}/apps/core/dist/migrate.js"
expect_eq 'build_stamp_is_current: migrate bundle CONTENT changed after the stamp -> NOT current' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'no'
: >"${BS_GIT}/apps/core/dist/migrate.js"
expect_eq 'build_stamp_is_current: restoring the stamped migrate bundle -> current again' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'yes'
# An older-format stamp (written before migrate.js was an output) must fail
# CLOSED — a missing field is no proof, not a pass.
grep -v '^FICUS_BUILD_HASH_CORE_MIGRATE=' "$(build_stamp_path "${BS_GIT}")" >"${BS_GIT}/.stamp.legacy"
mv "${BS_GIT}/.stamp.legacy" "$(build_stamp_path "${BS_GIT}")"
expect_eq 'build_stamp_is_current: a legacy stamp with no migrate hash -> NOT current (fails closed)' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'no'
build_stamp_write "${BS_GIT}" true
# The CLI bundle is apps/cli/dist/ficus.js, stamped as FICUS_BUILD_HASH_CLI_FICUS.
expect_eq 'build_stamp_write: stamps the ficus.js CLI bundle under FICUS_BUILD_HASH_CLI_FICUS' \
  "$(envfile_get "$(build_stamp_path "${BS_GIT}")" FICUS_BUILD_HASH_CLI_FICUS)" \
  "$(build_output_hash "${BS_GIT}/apps/cli/dist/ficus.js")"
expect_eq 'build_stamp_write: the stamp carries exactly one CLI hash field' \
  "$(grep -c '^FICUS_BUILD_HASH_CLI_' "$(build_stamp_path "${BS_GIT}")")" '1'
# A stamp written before the CLI rename names the CLI hash differently, so it
# has no FICUS_BUILD_HASH_CLI_FICUS field: the first run after the rename must
# rebuild once rather than trust it.
grep -v '^FICUS_BUILD_HASH_CLI_FICUS=' "$(build_stamp_path "${BS_GIT}")" >"${BS_GIT}/.stamp.legacy"
mv "${BS_GIT}/.stamp.legacy" "$(build_stamp_path "${BS_GIT}")"
expect_eq 'build_stamp_is_current: a stamp without FICUS_BUILD_HASH_CLI_FICUS -> NOT current (rebuilds once)' \
  "$(build_stamp_is_current "${BS_GIT}" false && echo yes || echo no)" 'no'
build_stamp_write "${BS_GIT}" true
# Only ficus.js counts as the CLI bundle.
mv "${BS_GIT}/apps/cli/dist/ficus.js" "${BS_GIT}/apps/cli/dist/renamed.js"
expect_eq 'build_outputs_present: no apps/cli/dist/ficus.js -> false' \
  "$(build_outputs_present "${BS_GIT}" false && echo yes || echo no)" 'no'
mv "${BS_GIT}/apps/cli/dist/renamed.js" "${BS_GIT}/apps/cli/dist/ficus.js"

build_stamp_clear "${BS_GIT}"
expect_eq 'build_stamp_clear: removes the stamp file' \
  "$([[ -f $(build_stamp_path "${BS_GIT}") ]] && echo present || echo absent)" 'absent'

# --- build_app: skip vs. real build vs. half-failed build -------------------
# A fake `bun` on PATH that records every invocation and, on a "run build" /
# "run build:web" it is actually allowed to reach, drops in the files a real
# build would have produced — so build_app's own [[ -f ... ]] assertions
# still pass on a build that "ran". BUN_FAKE_FAIL_AT lets one case simulate
# the build dying partway through (a crash / OOM kill mid-build).
FAKE_BIN=$(mktemp -d)
cat >"${FAKE_BIN}/bun" <<'FAKEBUN'
#!/bin/sh
set -e
printf '%s\n' "bun $*" >>"${BUN_FAKE_LOG}"
if [ "${BUN_FAKE_FAIL_AT:-}" != "" ] && [ "$*" = "${BUN_FAKE_FAIL_AT}" ]; then
  exit 1
fi
if [ "$1 $2" = "run build" ]; then
  mkdir -p dist
  printf 'built\n' >dist/index.js
  printf 'built\n' >dist/worker.js
  printf 'built\n' >dist/migrate.js
  printf 'built\n' >dist/ficus.js
elif [ "$1 $2" = "run build:web" ]; then
  # The real build:web also writes the farm into apps/web/dist/farm.
  mkdir -p apps/web/dist/farm
  printf 'built\n' >apps/web/dist/index.html
  printf 'built\n' >apps/web/dist/farm/index.html
fi
exit 0
FAKEBUN
chmod +x "${FAKE_BIN}/bun"

# Case 1: no stamp at all -> build_app performs a REAL build (fake bun is
# invoked for every step), and a valid stamp exists afterward.
BA_TMP=$(mktemp -d)
git -C "${BA_TMP}" init -q -b main
git -C "${BA_TMP}" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
printf 'lock-v1' >"${BA_TMP}/bun.lock"
mkdir -p "${BA_TMP}/apps/core" "${BA_TMP}/apps/cli" # build_app's `(cd apps/core && bun run build)` and `(cd apps/cli && bun run build)` need the dirs to pre-exist, as they would in a real checkout
BA_LOG=$(mktemp -u)
: >"${BA_LOG}"
ba_skip1=$(
  PATH="${FAKE_BIN}:${PATH}" BUN_FAKE_LOG="${BA_LOG}" bash -c '
    source "'"${SCRIPT_DIR}"'/lib.sh"
    build_app "'"${BA_TMP}"'" true
    printf %s "${_ficus_build_skipped}"'
)
expect_eq 'build_app: no stamp -> does NOT skip (_ficus_build_skipped=false)' "${ba_skip1}" 'false'
expect_eq 'build_app: no stamp -> bun install actually ran' \
  "$(grep -c '^bun install --ignore-scripts$' "${BA_LOG}")" '1'
expect_eq 'build_app: no stamp -> bun run build actually ran (core + cli)' \
  "$(grep -c '^bun run build$' "${BA_LOG}")" '2'
expect_eq 'build_app: no stamp -> bun run build:web actually ran (serve_web=true)' \
  "$(grep -c '^bun run build:web$' "${BA_LOG}")" '1'
expect_eq 'build_app: a real build leaves a stamp that reads back as current' \
  "$(build_stamp_is_current "${BA_TMP}" true && echo yes || echo no)" 'yes'
expect_eq 'build_app: a real build produces the migrate bundle (asserted, not assumed)' \
  "$([[ -f ${BA_TMP}/apps/core/dist/migrate.js ]] && echo built || echo missing)" 'built'

# Case 2: that stamp is now valid for the current commit+lock -> a SECOND
# build_app call must skip entirely: fake bun must NEVER be invoked, and the
# build outputs' mtimes must still be bumped forward (the upgrade path's
# external mtime probe needs this — see lib.sh's comment on build_app).
mtime_before=$(file_mtime "${BA_TMP}/apps/core/dist/index.js")
mtime_migrate_before=$(file_mtime "${BA_TMP}/apps/core/dist/migrate.js")
sleep 1 # coarse (1s) mtime resolution on some filesystems
: >"${BA_LOG}"
ba_skip2=$(
  PATH="${FAKE_BIN}:${PATH}" BUN_FAKE_LOG="${BA_LOG}" bash -c '
    source "'"${SCRIPT_DIR}"'/lib.sh"
    build_app "'"${BA_TMP}"'" true
    printf %s "${_ficus_build_skipped}"'
)
expect_eq 'build_app: matching stamp -> DOES skip (_ficus_build_skipped=true)' "${ba_skip2}" 'true'
expect_eq 'build_app: matching stamp -> fake bun is never invoked' \
  "$([[ -s ${BA_LOG} ]] && echo called || echo untouched)" 'untouched'
mtime_after=$(file_mtime "${BA_TMP}/apps/core/dist/index.js")
expect_eq 'build_app: skip path still bumps the output mtime forward (honest re-assertion)' \
  "$([[ ${mtime_after} -gt ${mtime_before} ]] && echo advanced || echo stale)" 'advanced'
expect_eq 'build_app: skip path re-asserts the migrate bundle too' \
  "$([[ $(file_mtime "${BA_TMP}/apps/core/dist/migrate.js") -gt ${mtime_migrate_before} ]] && echo advanced || echo stale)" 'advanced'

ba_log_line=$(
  PATH="${FAKE_BIN}:${PATH}" BUN_FAKE_LOG="${BA_LOG}" bash -c '
    source "'"${SCRIPT_DIR}"'/lib.sh"
    build_app "'"${BA_TMP}"'" true' 2>&1 >/dev/null
)
expect_match 'build_app: skip path logs the stamped commit and "skipping rebuild"' \
  "${ba_log_line}" 'skipping rebuild'
rm -rf "${BA_TMP}"

# Case 3: a NEW commit invalidates the stamp -> build_app does NOT skip, so
# the mtime genuinely advances via a real rebuild (this is the path the
# platform's upgrade mtime probe relies on; see lib.sh's comment).
BA_TMP2=$(mktemp -d)
git -C "${BA_TMP2}" init -q -b main
git -C "${BA_TMP2}" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
printf 'lock-v1' >"${BA_TMP2}/bun.lock"
mkdir -p "${BA_TMP2}/apps/core/dist" "${BA_TMP2}/apps/cli/dist" "${BA_TMP2}/apps/web/dist"
touch "${BA_TMP2}/apps/core/dist/index.js" "${BA_TMP2}/apps/core/dist/worker.js" "${BA_TMP2}/apps/core/dist/migrate.js" "${BA_TMP2}/apps/cli/dist/ficus.js" "${BA_TMP2}/apps/web/dist/index.html"
build_stamp_write "${BA_TMP2}" true
git -C "${BA_TMP2}" -c user.email=t@t -c user.name=t commit -q --allow-empty -m 'new commit, stamp now stale'
mtime_stale_before=$(file_mtime "${BA_TMP2}/apps/core/dist/index.js")
sleep 1
: >"${BA_LOG}"
ba_skip3=$(
  PATH="${FAKE_BIN}:${PATH}" BUN_FAKE_LOG="${BA_LOG}" bash -c '
    source "'"${SCRIPT_DIR}"'/lib.sh"
    build_app "'"${BA_TMP2}"'" false
    printf %s "${_ficus_build_skipped}"'
)
expect_eq 'build_app: stamp for an OLD commit -> does NOT skip on the new commit' "${ba_skip3}" 'false'
expect_eq 'build_app: new-commit rebuild -> bun run build actually ran (core + cli)' \
  "$(grep -c '^bun run build$' "${BA_LOG}")" '2'
mtime_stale_after=$(file_mtime "${BA_TMP2}/apps/core/dist/index.js")
expect_eq 'build_app: new-commit rebuild genuinely advances the mtime (probe stays satisfied)' \
  "$([[ ${mtime_stale_after} -gt ${mtime_stale_before} ]] && echo advanced || echo stale)" 'advanced'
rm -rf "${BA_TMP2}"

# Case 4: a build that dies partway through must leave NO stamp — even if a
# (now-stale) stamp existed before this run started. Simulates a crash/OOM
# kill between the core build and the web build.
BA_TMP3=$(mktemp -d)
git -C "${BA_TMP3}" init -q -b main
git -C "${BA_TMP3}" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
printf 'lock-v1' >"${BA_TMP3}/bun.lock"
mkdir -p "${BA_TMP3}/apps/core/dist" "${BA_TMP3}/apps/cli/dist" "${BA_TMP3}/apps/web/dist"
touch "${BA_TMP3}/apps/core/dist/index.js" "${BA_TMP3}/apps/core/dist/worker.js" "${BA_TMP3}/apps/core/dist/migrate.js" "${BA_TMP3}/apps/cli/dist/ficus.js" "${BA_TMP3}/apps/web/dist/index.html"
build_stamp_write "${BA_TMP3}" true
printf 'lock-v2' >"${BA_TMP3}/bun.lock" # invalidates the stamp -> a real build will be attempted
: >"${BA_LOG}"
ba_rc4=0
PATH="${FAKE_BIN}:${PATH}" BUN_FAKE_LOG="${BA_LOG}" BUN_FAKE_FAIL_AT='run build:web' bash -c '
  set -euo pipefail
  source "'"${SCRIPT_DIR}"'/lib.sh"
  build_app "'"${BA_TMP3}"'" true' >/dev/null 2>&1 || ba_rc4=$?
expect_eq 'build_app: a build that dies mid-way exits non-zero' \
  "$([[ ${ba_rc4} -ne 0 ]] && echo died || echo survived)" 'died'
expect_eq 'build_app: half-failed build -> no stamp left behind (not even the stale one)' \
  "$([[ -f $(build_stamp_path "${BA_TMP3}") ]] && echo present || echo absent)" 'absent'
rm -rf "${BA_TMP3}"

# Case 5 (the review-blocking gap, reproduced exactly): build_stamp_is_current
# used to check ONLY [[ -f ]] for its outputs. Truncating apps/core/dist/
# index.js to 0 bytes left a file that still exists, so a stamp for the same
# commit+lock still read as current and build_app still skipped — shipping
# the corrupt (0-byte) bundle, and on the upgrade path the skip's
# touch-forward then makes the platform's mtime probe PASS over it. A stamp
# must prove CONTENT (a hash), not just presence.
BA_TMP4=$(mktemp -d)
git -C "${BA_TMP4}" init -q -b main
git -C "${BA_TMP4}" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
printf 'lock-v1' >"${BA_TMP4}/bun.lock"
# build_app's `(cd apps/core && bun run build)` AND `(cd apps/cli && bun run
# build)` both need their directory to pre-exist. The cli step was added to
# build_app later than this fixture: without apps/cli the build died, the
# `bash -c` around it exited non-zero, and `set -e` ended the whole runner here
# — silently, on every platform, taking the rest of the file with it.
mkdir -p "${BA_TMP4}/apps/core" "${BA_TMP4}/apps/cli"
: >"${BA_LOG}"
PATH="${FAKE_BIN}:${PATH}" BUN_FAKE_LOG="${BA_LOG}" bash -c '
  source "'"${SCRIPT_DIR}"'/lib.sh"
  build_app "'"${BA_TMP4}"'" true' >/dev/null
# Baseline: a real (fake-bun) successful build ran and left a stamp that
# reads as current, exactly like a legitimate prior provision/upgrade run.
expect_eq 'build_app corrupt-output repro: baseline build leaves a stamp that reads current' \
  "$(build_stamp_is_current "${BA_TMP4}" true && echo yes || echo no)" 'yes'

printf '' >"${BA_TMP4}/apps/core/dist/index.js" # truncate to 0 bytes -- the reviewer's exact repro; the stamp is untouched
: >"${BA_LOG}"
ba_skip5=$(
  PATH="${FAKE_BIN}:${PATH}" BUN_FAKE_LOG="${BA_LOG}" bash -c '
    source "'"${SCRIPT_DIR}"'/lib.sh"
    build_app "'"${BA_TMP4}"'" true
    printf %s "${_ficus_build_skipped}"'
)
expect_eq 'build_app: index.js truncated to 0 bytes under a valid stamp -> does NOT skip' "${ba_skip5}" 'false'
# Twice: build_app runs `bun run build` once in apps/core and once in apps/cli
# (the cli bundle the webhook actions exec). The point of the assertion is that
# it ran AT ALL rather than being skipped over a corrupt output.
expect_eq 'build_app: truncated-output rebuild -> bun run build actually ran (never ships the corrupt bundle)' \
  "$(grep -c '^bun run build$' "${BA_LOG}")" '2'
rm -rf "${BA_TMP4}"

# Case 6: the same gap, but the OTHER output is the one tampered with
# (worker.js) while index.js is untouched — proves every expected output is
# independently hash-checked, not just the first one.
BA_TMP5=$(mktemp -d)
git -C "${BA_TMP5}" init -q -b main
git -C "${BA_TMP5}" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
printf 'lock-v1' >"${BA_TMP5}/bun.lock"
mkdir -p "${BA_TMP5}/apps/core" "${BA_TMP5}/apps/cli" # both build_app cd targets must pre-exist
: >"${BA_LOG}"
PATH="${FAKE_BIN}:${PATH}" BUN_FAKE_LOG="${BA_LOG}" bash -c '
  source "'"${SCRIPT_DIR}"'/lib.sh"
  build_app "'"${BA_TMP5}"'" false' >/dev/null
printf 'corrupted' >"${BA_TMP5}/apps/core/dist/worker.js" # index.js left alone
: >"${BA_LOG}"
ba_skip6=$(
  PATH="${FAKE_BIN}:${PATH}" BUN_FAKE_LOG="${BA_LOG}" bash -c '
    source "'"${SCRIPT_DIR}"'/lib.sh"
    build_app "'"${BA_TMP5}"'" false
    printf %s "${_ficus_build_skipped}"'
)
expect_eq 'build_app: worker.js tampered (index.js untouched) under a valid stamp -> does NOT skip' "${ba_skip6}" 'false'
rm -rf "${BA_TMP5}"

# Case 7: an older-format stamp (written before the hash fields existed) must
# NOT be trusted as a free pass just because the commit/lock/existence checks
# all match -- a missing hash field is treated as no proof, same as no stamp.
BS_OLD=$(mktemp -d)
git -C "${BS_OLD}" init -q -b main
git -C "${BS_OLD}" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
mkdir -p "${BS_OLD}/apps/core/dist"
touch "${BS_OLD}/apps/core/dist/index.js" "${BS_OLD}/apps/core/dist/worker.js"
printf 'lock-v1' >"${BS_OLD}/bun.lock"
{
  printf 'FICUS_BUILD_COMMIT=%s\n' "$(git -C "${BS_OLD}" rev-parse HEAD)"
  printf 'FICUS_BUILD_LOCK_HASH=%s\n' "$(build_lock_hash "${BS_OLD}")"
  printf 'FICUS_BUILD_AT=%s\n' "$(date -u +%FT%TZ)"
} >"$(build_stamp_path "${BS_OLD}")" # deliberately no FICUS_BUILD_HASH_* fields
expect_eq 'build_stamp_is_current: old-format stamp (no hash fields) -> NOT current (no skip)' \
  "$(build_stamp_is_current "${BS_OLD}" false && echo yes || echo no)" 'no'
rm -rf "${BS_OLD}"

rm -rf "${FAKE_BIN}" "${BS_GIT}"
BA_LOG_LEFTOVER=${BA_LOG:-}
[[ -n ${BA_LOG_LEFTOVER} ]] && rm -f "${BA_LOG_LEFTOVER}"

# --- upgrade_result_message: the same-commit / build-skipped resolution ----
# upgrade-host.sh's mtime probe interaction (the hosted control plane's verifyUpgrade,
# which requires apps/core/dist/index.js's mtime to have strictly increased):
# a NEW commit always rebuilds for real (build_app's own mtime bump above),
# so that path is untouched. A SAME-commit re-run with a valid stamp instead
# gets an honest "nothing to do" message rather than the old (now potentially
# false) "rebuilt" claim — while build_app's skip path still bumps the mtime
# and upgrade-host.sh still restarts services, so the probe itself still
# passes; this message is purely what the operator sees.
expect_eq 'upgrade_result_message: different commits -> "upgraded A -> B"' \
  "$(upgrade_result_message 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' false)" \
  'upgraded aaaaaaaaaaaa → bbbbbbbbbbbb'
expect_eq 'upgrade_result_message: same commit + build skipped -> honest no-op' \
  "$(upgrade_result_message 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' true)" \
  'already at aaaaaaaaaaaa, build current — nothing to do (migrations re-checked, services restarted)'
expect_eq 'upgrade_result_message: same commit but build NOT skipped -> the old "rebuilt anyway" wording' \
  "$(upgrade_result_message 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' false)" \
  'already at aaaaaaaaaaaa — rebuilt and restarted anyway (idempotent re-run)'

# upgrade-host.sh must actually use this function (not a hand-rolled
# duplicate of the same branching) and must feed it build_app's own
# _ficus_build_skipped rather than assuming false — that's what keeps this file
# from silently drifting back to the "always claims rebuilt" bug.
expect_eq 'upgrade-host.sh calls the shared upgrade_result_message helper' \
  "$(grep -c 'upgrade_result_message "${BEFORE_SHA}" "${AFTER_SHA}"' "${SCRIPT_DIR}/upgrade-host.sh")" '1'
expect_eq 'upgrade-host.sh feeds it build_app'"'"'s own _ficus_build_skipped' \
  "$(grep -c '\${_ficus_build_skipped:-false}' "${SCRIPT_DIR}/upgrade-host.sh")" '1'


# --- phase_step ---------------------------------------------------------
# The marker is a CONTRACT with run-toolkit.ts. It must land on stdout (the
# only stream that pump() scans), while the human banner stays on stderr.
ps_out=$(
  bash -c '
    source "'"${SCRIPT_DIR}"'/lib.sh"
    phase_step preflight "phase 0/8: preflight"
    phase_step build "phase 2/8: dependencies + build"' 2>/dev/null
)
expect_eq 'phase_step marker 1 is on stdout' "$(printf '%s' "${ps_out}" | sed -n 1p)" 'FICUS_PHASE=1/15 preflight'
expect_eq 'phase_step ordinal increments' "$(printf '%s' "${ps_out}" | sed -n 2p)" 'FICUS_PHASE=2/15 build'

ps_err=$(
  bash -c '
    source "'"${SCRIPT_DIR}"'/lib.sh"
    phase_step preflight "phase 0/8: preflight"' 2>&1 >/dev/null
)
expect_eq 'phase_step still prints the human banner on stderr' \
  "$([[ ${ps_err} == *'==>'*'preflight'* ]] && echo yes || echo no)" 'yes'
expect_eq 'the human banner never leaks onto stdout' \
  "$([[ ${ps_out} == *'==>'* ]] && echo leaked || echo clean)" 'clean'

# The load-bearing guard: a phase added without a marker would silently
# freeze a customer's progress display, with nothing failing anywhere.
#
# Anchored to start-of-line-plus-indentation, NOT bare '^phase_step ' (every
# call site sits inside a function body) and NOT an unanchored match (which
# would also count a commented-out `# phase_step ...`, inflating the total and
# letting the guard pass while a real phase went unmarked).
declared=$(grep -cE '^[[:space:]]*phase_step ' "${SCRIPT_DIR}/setup-host.sh" || true)
expect_eq 'every phase in setup-host.sh goes through phase_step' \
  "$(grep -c 'log_step "phase' "${SCRIPT_DIR}/setup-host.sh" || true)" '0'
expect_eq 'FICUS_PHASE_TOTAL matches the number of phase_step call sites' \
  "${declared}" "$(bash -c 'source "'"${SCRIPT_DIR}"'/lib.sh"; printf %s "${FICUS_PHASE_TOTAL}"')"

# Host package and bun setup is its own measured phase, reported BEFORE
# source acquisition (which needs those tools), and source still precedes
# preflight (the deliberate order documented above phase_preflight).
# (Checked on the top-level call sequence, not definition order: phase_preflight
# is defined above phase_source but runs after it.)
sh_calls=$(grep -E '^(prepare_source_tools|phase_source|phase_preflight)$' "${SCRIPT_DIR}/setup-host.sh" | paste -sd' ' -)
expect_eq 'setup-host.sh: prepare_source_tools (packages) runs before phase_source, then phase_preflight' \
  "${sh_calls}" 'prepare_source_tools phase_source phase_preflight'
expect_eq 'setup-host.sh: the packages marker is the first line of prepare_source_tools' \
  "$(sed -n '/^prepare_source_tools() {/{n;p;}' "${SCRIPT_DIR}/setup-host.sh" | sed 's/^[[:space:]]*//')" \
  'phase_step packages "host packages + pinned bun"'

# provision.sh is a separate process with its own counter and total: the same
# pin, against its own call sites, so its markers read 1/3..3/3.
prov_declared=$(grep -cE '^[[:space:]]*phase_step ' "${SCRIPT_DIR}/provision.sh" || true)
expect_eq 'provision.sh: FICUS_PHASE_TOTAL matches its own phase_step call sites' \
  "$(grep -E '^FICUS_PHASE_TOTAL=' "${SCRIPT_DIR}/provision.sh" | cut -d= -f2)" "${prov_declared}"
expect_eq 'provision.sh: outer steps are reported as vm, ssh, push in that order' \
  "$(grep -oE '^[[:space:]]*phase_step [a-z_]+' "${SCRIPT_DIR}/provision.sh" | awk '{print $2}' | paste -sd' ' -)" 'vm ssh push'

# --- health probes hit the core's real public route -------------------------
# The core's public liveness route is GET /health (apps/core/src/index.ts);
# /api/health does not exist on the core, so probing it can only "succeed" by
# accident (a proxy answering anything). Stub curl as a shell function that
# records the argv it was given and emits FAKE_CODE as the http code.
HEALTH_SPY=$(mktemp)
FAKE_CODE=200
curl() {
  printf '%s\n' "$*" >>"${HEALTH_SPY}"
  printf '%s' "${FAKE_CODE}"
}
probe_status() {
  "$@" >/dev/null 2>&1 && printf ok || printf no
}

FAKE_CODE=200
expect_eq 'api_is_up: 200 means up' "$(probe_status api_is_up 'http://127.0.0.1:3000')" 'ok'
FAKE_CODE=401
expect_eq 'api_is_up: 401 means up (auth-gated)' "$(probe_status api_is_up 'http://127.0.0.1:3000')" 'ok'
FAKE_CODE=404
expect_eq 'api_is_up: 404 means down' "$(probe_status api_is_up 'http://127.0.0.1:3000')" 'no'
expect_eq 'api_is_up probes GET /health' "$(grep -c 'http://127.0.0.1:3000/health' "${HEALTH_SPY}" || true)" '3'
expect_eq 'api_is_up never probes /api/health' "$(grep -c '/api/health' "${HEALTH_SPY}" || true)" '0'

: >"${HEALTH_SPY}"
FAKE_CODE=200
expect_eq 'core_api_health_ok: 200 means ok' "$(probe_status core_api_health_ok 3000)" 'ok'
FAKE_CODE=401
expect_eq 'core_api_health_ok: 401 means ok' "$(probe_status core_api_health_ok 3000)" 'ok'
expect_eq 'core_api_health_ok probes GET /health' "$(grep -c 'http://127.0.0.1:3000/health' "${HEALTH_SPY}" || true)" '2'
: >"${HEALTH_SPY}"
FAKE_CODE=404
expect_eq 'core_api_health_ok: 404 means not ok' "$(probe_status core_api_health_ok 3000)" 'no'
# 404 on the first family falls through to the IPv6 loopback family.
expect_eq 'core_api_health_ok tried both address families on /health' \
  "$(grep -c 'http://\[::1\]:3000/health' "${HEALTH_SPY}" || true)" '1'
expect_eq 'core_api_health_ok never probes /api/health' "$(grep -c '/api/health' "${HEALTH_SPY}" || true)" '0'
unset -f curl
rm -f "${HEALTH_SPY}"

# ---------------------------------------------- gh version floor (`gh --attach`)

expect_eq 'version_at_least: equal versions pass' \
  "$(version_at_least 2.99.0 2.99.0 && echo yes || echo no)" 'yes'
expect_eq 'version_at_least: newer passes' \
  "$(version_at_least 2.99.1 2.99.0 && echo yes || echo no)" 'yes'
expect_eq 'version_at_least: older fails' \
  "$(version_at_least 2.98.9 2.99.0 && echo yes || echo no)" 'no'
# The reason this uses `sort -V` and not a lexical or float compare: 2.100.0 is
# NEWER than 2.99.0, and both of those get it backwards.
expect_eq 'version_at_least: 2.100.0 is newer than 2.99.0' \
  "$(version_at_least 2.100.0 2.99.0 && echo yes || echo no)" 'yes'
expect_eq 'version_at_least: empty installed version fails closed' \
  "$(version_at_least '' 2.99.0 && echo yes || echo no)" 'no'

# cmd_semver parses gh's actual output shape.
gh() { printf 'gh version 2.99.0 (2026-08-14)\nhttps://github.com/cli/cli/releases/tag/v2.99.0\n'; }
expect_eq 'cmd_semver extracts gh version' "$(cmd_semver gh)" '2.99.0'

# The check only speaks for the `host` runtime: every other runtime pins gh in
# its sandbox image, so the operator's own gh is irrelevant there.
gh() { printf 'gh version 2.50.0 (2025-01-01)\n'; }
expect_eq 'check_host_runtime_gh: silent for docker-sysbox even with old gh' \
  "$(check_host_runtime_gh docker-sysbox 2>&1)" ''
expect_eq 'check_host_runtime_gh: silent for k8s even with old gh' \
  "$(check_host_runtime_gh k8s 2>&1)" ''
expect_match 'check_host_runtime_gh: warns for host with old gh' \
  "$(check_host_runtime_gh host 2>&1)" '2\.50\.0 is older than 2\.99\.0'
# Warn, never abort: setup must survive an old gh, because gh is needed for one
# agent capability rather than for running Ficus.
expect_eq 'check_host_runtime_gh: old gh does not fail the caller' \
  "$(check_host_runtime_gh host >/dev/null 2>&1 && echo ok || echo died)" 'ok'

gh() { printf 'gh version 2.99.0 (2026-08-14)\n'; }
expect_eq 'check_host_runtime_gh: silent for host when gh is new enough' \
  "$(check_host_runtime_gh host 2>&1)" ''
unset -f gh

# gh absent entirely is a warning too, not a hard failure.
# lib.sh's own have() is put back afterwards: `unset -f have` used to remove it
# for the rest of the run, silently skipping every later `if have …` case.
HAVE_SAVED=$(declare -f have)
have() { [[ $1 != gh ]]; }
expect_match 'check_host_runtime_gh: warns when gh is missing' \
  "$(check_host_runtime_gh host 2>&1)" 'gh is not installed'
expect_eq 'check_host_runtime_gh: missing gh does not fail the caller' \
  "$(check_host_runtime_gh host >/dev/null 2>&1 && echo ok || echo died)" 'ok'
eval "${HAVE_SAVED}"
unset HAVE_SAVED

# =============================================================================
# Backup render extraction + retarget-backup.sh helpers
# =============================================================================

# --- render_backup_script_content: setup-host.sh's render is byte-identical --
# The golden reference is a VERBATIM copy of setup-host.sh's
# render_backup_script body from before the sed program moved into lib.sh.
# setup-host.sh's CURRENT render_backup_script (a wrapper now) is lifted out
# of the file and run with the same globals phase_backup sees; both must
# produce the same bytes, for both database modes. (One line was added to the
# golden since: the template's literal container database name became the
# @DB_NAME@ token, which layout 1 fills with that same name.)
RBS_TMP=$(mktemp -d)
_legacy_render_backup_script() {
  sed -e "s|@DEST@|${SRC_DEST}|g" \
    -e "s|@HOME_DIR@|${BACKUP_HOME_DIR}|g" \
    -e "s|@DB_MODE@|${DB_MODE}|g" \
    -e "s|@DB_CONTAINER@|${DB_CONTAINER}|g" \
    -e "s|@S3_ENDPOINT@|${BACKUP_S3_ENDPOINT}|g" \
    -e "s|@S3_REGION@|${BACKUP_S3_REGION}|g" \
    -e "s|@S3_BUCKET@|${BACKUP_S3_BUCKET}|g" \
    -e "s|@S3_PREFIX@|${BACKUP_S3_PREFIX}|g" \
    -e "s|@BACKUP_ENV_FILE@|${BACKUP_ENV_TARGET_LEGACY}|g" \
    -e "s|@DB_NAME@|${HL_NEW_DB_NAME}|g" \
    "${SCRIPT_DIR}/ficus-backup.sh.tmpl"
}
for rbs_mode in container external; do
  (
    unset BACKUP_SCRIPT_PATH BACKUP_ENV_TARGET
    source "${SCRIPT_DIR}/lib.sh"
    # setup-host.sh's old literals are the layout-1 names.
    host_layout_resolve 2
    SRC_DEST=/opt/ficus-core BACKUP_HOME_DIR=/home/ficus/.ficus DB_MODE=${rbs_mode} DB_CONTAINER=ficus-postgres
    BACKUP_S3_ENDPOINT=https://nyc3.digitaloceanspaces.com BACKUP_S3_REGION=nyc3
    BACKUP_S3_BUCKET=ficus-backups BACKUP_S3_PREFIX=tenants/acct-1/acme
    BACKUP_ENV_TARGET_LEGACY='/etc/ficus/backup.env' # setup-host.sh's old literal
    eval "$(sed -n '/^render_backup_script() {$/,/^}$/p' "${SCRIPT_DIR}/setup-host.sh")"
    declare -F render_backup_script >/dev/null && : >"${RBS_TMP}/${rbs_mode}.found"
    _legacy_render_backup_script >"${RBS_TMP}/${rbs_mode}.legacy"
    render_backup_script >"${RBS_TMP}/${rbs_mode}.new"
  )
  expect_eq "setup-host.sh's render_backup_script is still defined (${rbs_mode})" \
    "$([[ -e ${RBS_TMP}/${rbs_mode}.found ]] && echo yes || echo no)" 'yes'
  expect_eq "setup-host.sh renders the backup script byte-identically after the extraction (${rbs_mode})" \
    "$(cmp -s "${RBS_TMP}/${rbs_mode}.legacy" "${RBS_TMP}/${rbs_mode}.new" && echo same || echo differs)" 'same'
  expect_eq "the extracted render is non-trivial (${rbs_mode}: no @TOKEN@ left, bucket substituted)" \
    "$(grep -c '@[A-Z_]*@' "${RBS_TMP}/${rbs_mode}.new" || true) $(grep -c "^S3_BUCKET='ficus-backups'\$" "${RBS_TMP}/${rbs_mode}.new")" '0 1'
done
expect_eq 'backup paths default to what setup-host.sh always used' \
  "$(
    unset BACKUP_SCRIPT_PATH BACKUP_ENV_TARGET
    source "${SCRIPT_DIR}/lib.sh"
    host_layout_resolve 2
    printf '%s %s' "${BACKUP_SCRIPT_PATH}" "${BACKUP_ENV_TARGET}"
  )" '/usr/local/bin/ficus-backup.sh /etc/ficus/backup.env'
expect_eq 'setup-host.sh no longer defines the backup paths itself (one definition, in lib.sh)' \
  "$(grep -cE '^BACKUP_(SCRIPT_PATH|ENV_TARGET)=' "${SCRIPT_DIR}/setup-host.sh" || true)" '0'
# phase_backup's backup.env render is unchanged (render_backup_env_content was
# already in lib.sh and has its own golden test above): same call, same args.
expect_eq "phase_backup still renders backup.env with the same call" \
  "$(grep -cF 'render_backup_env_content real "${BACKUP_S3_ACCESS_KEY_VALUE}" "${BACKUP_S3_SECRET_KEY_VALUE}" "${BACKUP_PASSPHRASE_VALUE}"' "${SCRIPT_DIR}/setup-host.sh")" '1'
expect_eq "phase_backup still installs backup.env 0600 root and tau-backup.sh 0755 root at the lib.sh paths" \
  "$(grep -cF 'install_rendered 0600 root root "${BACKUP_ENV_TARGET}"' "${SCRIPT_DIR}/setup-host.sh") $(grep -cF 'install_rendered --check-placeholders 0755 root root "${BACKUP_SCRIPT_PATH}"' "${SCRIPT_DIR}/setup-host.sh")" '1 1'

# setup-host.sh --dry-run with backups on still plans the same files.
if yq_is_mikefarah; then
  cat >"${RBS_TMP}/backup.yaml" <<'EOF'
source:
  mode: git-https
  repo: https://github.com/ficushq/ficus.git
  ref: main
core:
  origin: https://acme.ficus.sh
  env:
    HOME_DIR: /home/ficus/.ficus
database:
  mode: external
runtime:
  sandbox: docker-socket
secrets:
  password_env: PLATFORM_FICUS_PASSWORD
backup:
  enabled: true
  s3_endpoint: https://nyc3.digitaloceanspaces.com
  s3_region: nyc3
  s3_bucket: ficus-backups
  s3_prefix: tenants/acct-1/acme
EOF
  rbs_dry=$(FICUS_SETUP_DATABASE_DSN='postgres://u:p@h:5432/tau' FICUS_BACKUP_S3_ACCESS_KEY='AKIADRYRUN123' \
    FICUS_BACKUP_S3_SECRET_KEY='dry-run-secret-value' FICUS_BACKUP_PASSPHRASE='dry-run-passphrase' \
    bash "${SCRIPT_DIR}/setup-host.sh" --config "${RBS_TMP}/backup.yaml" --dry-run 2>/dev/null) || true
  expect_contains_line() { # DESCRIPTION CONTENT LINE
    if grep -qxF -- "$3" <<<"$2"; then
      PASS=$((PASS + 1))
    else
      FAIL=$((FAIL + 1))
      log_error "FAIL: $1 — no line exactly '$3'"
    fi
  }
  # This host has no core unit, so setup-host.sh resolves the fresh (Ficus)
  # layout, exactly as this shell's lib.sh did.
  expect_match "setup-host --dry-run (backup on): plans the script render at the layout's path" "${rbs_dry}" \
    "(^|"$'\n'")  render ${HL_BACKUP_SCRIPT} from ficus-backup\\.sh\\.tmpl \\(dest=[^,]+, db\\.mode=external, s3=https://nyc3\\.digitaloceanspaces\\.com/ficus-backups\\)("$'\n'"|$)"
  expect_contains_line "setup-host --dry-run (backup on): plans backup.env at the layout's path" "${rbs_dry}" \
    "  write ${HL_ETC}/backup.env (0600 root-owned; secrets redacted below):"
  unset -f expect_contains_line
else
  log_warn "mikefarah yq not on PATH — skipping setup-host.sh backup dry-run test"
fi
rm -rf "${RBS_TMP}"

# --- helper-injection harness ---------------------------------------------------
# Each failure case runs a helper in BOTH contexts:
#   plain      — `( set -e; setup; helper … )` as a bare statement (errexit live)
#   suppressed — the same subshell as an `if` condition, where bash ignores
#                errexit for everything inside it (the retarget scripts' shape)
# HI_RC is the subshell's status; HI_OUT is what the subshell printed after
# the helper returned (only reached when errexit did not abort it) — so the
# suppressed context proves the helper RETURNS non-zero on its own, without
# errexit's help.
HI_OUT_FILE=$(mktemp)
hi_invoke() { # CTX SETUP_FN CMD...
  local ctx=$1 setup=$2
  shift 2
  # A ( … ) subshell, not $( … ): the suppression under test is the one a
  # subshell used as an if-condition gets (bash 3.2 does not extend it into a
  # command substitution the same way).
  if [[ ${ctx} == plain ]]; then
    set +e
    (
      set -e
      "${setup}"
      "$@" 2>/dev/null
      printf 'returned=0'
    ) >"${HI_OUT_FILE}"
    HI_RC=$?
    set -e
  elif (
    set -e
    "${setup}"
    "$@" 2>/dev/null
    printf 'returned=%s' "$?"
  ) >"${HI_OUT_FILE}"; then
    HI_RC=0
  else
    HI_RC=$?
  fi
  HI_OUT=$(cat "${HI_OUT_FILE}")
}
hi_expect_failed() { # LABEL — the helper failed in HI's last context
  expect_eq "$1: fails" "$([[ ${HI_RC} -ne 0 || ${HI_OUT} == *returned=[1-9]* ]] && echo failed || echo "succeeded (${HI_OUT})")" 'failed'
}
hi_none() { :; }

# --- read_file_exact ------------------------------------------------------------
RFE_TMP=$(mktemp -d)
printf 'a\nb\n\n' >"${RFE_TMP}/nl"
printf 'no-newline' >"${RFE_TMP}/nonl"
: >"${RFE_TMP}/empty"
printf 'caf\xc3\xa9 \xe2\x9c\x93\n' >"${RFE_TMP}/utf8"
for rfe_f in nl nonl empty utf8; do
  rfe_v='unset'
  read_file_exact "${RFE_TMP}/${rfe_f}" rfe_v
  expect_eq "read_file_exact: exact bytes (${rfe_f}), trailing newlines kept" \
    "$(printf '%s' "${rfe_v}" | od -An -tx1 | tr -d ' \n')" "$(od -An -tx1 "${RFE_TMP}/${rfe_f}" | tr -d ' \n')"
done
# shellcheck disable=SC2030,SC2031 # the locale change is meant to stay inside each subshell
for rfe_locale in C en_US.UTF-8 C.UTF-8; do
  expect_eq "read_file_exact: a UTF-8 file is not mistaken for a short read (LC_ALL=${rfe_locale})" \
    "$(
      export LC_ALL=${rfe_locale}
      read_file_exact "${RFE_TMP}/utf8" rfe_v 2>/dev/null && echo ok || echo refused
    )" 'ok'
done
printf 'first\nsecond\nthird\n' >"${RFE_TMP}/f"
printf 'A=1\0B=2\n' >"${RFE_TMP}/nul"
RFE_FILE="${RFE_TMP}/f"
rfe_short_read() { cat() { command head -n 1 "${RFE_FILE}"; return 0; }; }
rfe_read_error() { cat() { command head -n 1 "${RFE_FILE}"; return 1; }; }
rfe_case() { # LABEL SETUP FILE
  local ctx
  for ctx in plain suppressed; do
    hi_invoke "${ctx}" "$2" rfe_check "$3"
    hi_expect_failed "read_file_exact (${1}, ${ctx})"
    [[ ${ctx} == suppressed ]] &&
      expect_eq "read_file_exact (${1}, ${ctx}): leaves VAR untouched" "${HI_OUT}" 'VAR=untouched returned=1'
  done
}
rfe_check() { # FILE — prints VAR after the call, then lets hi_invoke print the status
  local VAR=untouched rc=0
  read_file_exact "$1" VAR || rc=$?
  printf 'VAR=%s ' "${VAR}"
  return "${rc}"
}
rfe_case 'missing file' hi_none "${RFE_TMP}/nope"
if [[ ${EUID} -eq 0 ]]; then
  printf 'SKIP: read_file_exact unreadable-file injection (root ignores mode 000; covered by the unprivileged run)\n' >&2
else
  cp "${RFE_TMP}/f" "${RFE_TMP}/locked"
  chmod 000 "${RFE_TMP}/locked"
  rfe_case 'unreadable file' hi_none "${RFE_TMP}/locked"
  chmod 600 "${RFE_TMP}/locked"
fi
rfe_case 'read returns only part of the file, exit 0' rfe_short_read "${RFE_TMP}/f"
rfe_case 'read errors mid-file' rfe_read_error "${RFE_TMP}/f"
rfe_case 'file contains a NUL byte' hi_none "${RFE_TMP}/nul"
rm -rf "${RFE_TMP}"

# --- stage_file_replacement --------------------------------------------------------
SFR_TMP=$(mktemp -d)
SFR_DEST="${SFR_TMP}/target.env"
sfr_reset() {
  printf 'OLD=1\n' >"${SFR_DEST}"
  chmod 640 "${SFR_DEST}"
}
sfr_reset
sfr_staged=''
sfr_content="NEW='it'\\''s \$(x)'"$'\n\n'
stage_file_replacement "${SFR_DEST}" "${sfr_content}" sfr_staged
expect_eq 'stage_file_replacement: stages next to DEST (same directory, hidden name)' \
  "$([[ $(dirname "${sfr_staged}") == "${SFR_TMP}" && $(basename "${sfr_staged}") == .target.env.?????? ]] && echo yes || echo "no: ${sfr_staged}")" 'yes'
expect_eq 'stage_file_replacement: the staged file holds exactly CONTENT (trailing newlines too)' \
  "$(od -An -tx1 "${sfr_staged}" | tr -d ' \n')" "$(printf '%s' "${sfr_content}" | od -An -tx1 | tr -d ' \n')"
expect_eq "stage_file_replacement: the staged file carries DEST's mode and owner" \
  "$(_file_mode_owner_group "${sfr_staged}")" "$(_file_mode_owner_group "${SFR_DEST}")"
expect_eq 'stage_file_replacement: DEST itself is untouched' "$(cat "${SFR_DEST}")" 'OLD=1'
rm -f "${sfr_staged}"
sfr_mktemp_fails() { mktemp() { return 1; }; }
sfr_write_fails() {
  printf() {
    [[ $# -eq 2 && $1 == '%s' ]] && return 1
    # shellcheck disable=SC2059 # pass-through shim: forwards the caller's own format
    builtin printf "$@"
  }
}
sfr_chmod_fails() { chmod() { return 1; }; }
sfr_chown_fails() { chown() { return 1; }; }
sfr_check() { # DEST — prints VAR after the call
  local VAR=untouched rc=0
  stage_file_replacement "$1" 'NEW=2' VAR || rc=$?
  builtin printf 'VAR=%s ' "${VAR}"
  return "${rc}"
}
sfr_case() { # LABEL SETUP [DEST]
  local ctx dest=${3:-${SFR_DEST}}
  for ctx in plain suppressed; do
    sfr_reset
    hi_invoke "${ctx}" "$2" sfr_check "${dest}"
    hi_expect_failed "stage_file_replacement (${1}, ${ctx})"
    [[ ${ctx} == suppressed ]] &&
      expect_eq "stage_file_replacement (${1}, ${ctx}): leaves VAR empty" "${HI_OUT}" 'VAR= returned=1'
    expect_eq "stage_file_replacement (${1}, ${ctx}): DEST is byte-identical" "$(cat "${SFR_DEST}")" 'OLD=1'
    expect_eq "stage_file_replacement (${1}, ${ctx}): no staged file is left behind" \
      "$(find "${SFR_TMP}" -maxdepth 1 -name '.target.env.*' | wc -l | tr -d ' ')" '0'
  done
}
sfr_case 'DEST missing' hi_none "${SFR_TMP}/nope.env"
sfr_case 'mktemp fails' sfr_mktemp_fails
sfr_case 'the staged write fails' sfr_write_fails
sfr_case 'chmod fails' sfr_chmod_fails
sfr_case 'chown fails' sfr_chown_fails
rm -rf "${SFR_TMP}"

# --- sh_single_unquote / sh_env_parse ------------------------------------------------
for ssu_v in '' 'plain' "it's" "a'b'c" "''" ' spaced out ' '$(x) `y` "z" \ end' $'tab\there' 'AKIA/abc+def='; do
  ssu_out='unset'
  sh_single_unquote "$(sh_single_quote "${ssu_v}")" ssu_out
  expect_eq "sh_single_unquote inverts sh_single_quote: $(printf '%q' "${ssu_v}")" "${ssu_out}" "${ssu_v}"
done
ssu_out='unset'
sh_single_unquote 'DO00ABC/def+ghi=' ssu_out
expect_eq 'sh_single_unquote: a bare shell-inert word reads as itself' "${ssu_out}" 'DO00ABC/def+ghi='
# shellcheck disable=SC2016,SC2088 # literal shell syntax the parser must refuse
for ssu_bad in '"dq"' '$HOME' "'unterminated" "bare'quoted'" 'two words' '`id`' '~/x' "'a'b"; do
  ssu_out=untouched
  ssu_rc=0
  sh_single_unquote "${ssu_bad}" ssu_out || ssu_rc=$?
  expect_eq "sh_single_unquote refuses $(printf '%q' "${ssu_bad}") (and leaves VAR alone)" "${ssu_rc}:${ssu_out}" '1:untouched'
done

sep_raw="# comment

A='first'
B=bare-word
A='it'\\''s last'
"
sep_a='' sep_b='' sep_c=''
sh_env_parse "${sep_raw}" 'test file' A:sep_a B:sep_b C:sep_c
expect_eq 'sh_env_parse: last assignment wins, quotes decoded' "${sep_a}" "it's last"
expect_eq 'sh_env_parse: bare value' "${sep_b}" 'bare-word'
expect_eq 'sh_env_parse: an absent key reads as empty' "${sep_c}" ''
sep_err=$(sh_env_parse "A='x'
SNEAKY='hunter2-value'
" 'test file' A:sep_a 2>&1) && sep_rc=0 || sep_rc=$?
expect_eq 'sh_env_parse: an unexpected key fails' "${sep_rc}" '1'
expect_match 'sh_env_parse: names the line of the unexpected key' "${sep_err}" 'test file line 2: unexpected key'
expect_not_match 'sh_env_parse: never prints the unexpected key text (it may be secret bytes)' "${sep_err}" 'SNEAKY'
# A passphrase spanning lines: its continuation looks like KEY=VALUE, and the
# "key" is part of the secret — only the line number may be printed.
sep_err=$(sh_env_parse "A='x'
PASS='first half
HUNTER2PART='second half'
" 'test file' A:sep_a PASS:sep_b 2>&1) && sep_rc=0 || sep_rc=$?
expect_eq 'sh_env_parse: a multi-line quoted value fails' "${sep_rc}" '1'
expect_not_match 'sh_env_parse: a multi-line value leaks none of its continuation' "${sep_err}" 'HUNTER2PART|second half|first half'

expect_not_match 'sh_env_parse: never prints the value' "${sep_err}" 'hunter2'
sep_err=$(sh_env_parse "A=\"hunter2-value\"" 'test file' A:sep_a 2>&1) && sep_rc=0 || sep_rc=$?
expect_eq 'sh_env_parse: a double-quoted (shell-evaluated) value fails' "${sep_rc}" '1'
expect_not_match 'sh_env_parse: a bad value is not printed' "${sep_err}" 'hunter2'
sep_err=$(sh_env_parse "export A='hunter2-value'" 'test file' A:sep_a 2>&1) && sep_rc=0 || sep_rc=$?
expect_eq 'sh_env_parse: a non-assignment line fails' "${sep_rc}" '1'
expect_not_match 'sh_env_parse: a bad line is not printed' "${sep_err}" 'hunter2'
# Non-ASCII bytes (valid UTF-8, and an invalid lone 0xff) inside single
# quotes are passed through byte-for-byte under LC_ALL=C — what
# retarget-backup.sh runs with.
sep_bytes=$'p\xc3\xa4ss \xe2\x9c\x93 \xff end'
sep_bytes_raw="PASS=$(sh_single_quote "${sep_bytes}")"
sep_b=''
# shellcheck disable=SC2030,SC2031 # the locale change is meant to stay inside the subshell
(
  export LC_ALL=C
  sh_env_parse "${sep_bytes_raw}" 'test file' PASS:sep_b &&
    printf '%s' "${sep_b}" >"${HI_OUT_FILE}.bytes"
) 2>/dev/null || true
expect_eq 'sh_env_parse under LC_ALL=C: a non-ASCII single-quoted value round-trips byte-exactly' \
  "$(od -An -tx1 "${HI_OUT_FILE}.bytes" 2>/dev/null | tr -d ' \n')" "$(printf '%s' "${sep_bytes}" | od -An -tx1 | tr -d ' \n')"
rm -f "${HI_OUT_FILE}.bytes"
# In a suppressed context it must still RETURN non-zero on its own.
if sh_env_parse "BAD LINE" 'test file' A:sep_a 2>/dev/null; then sep_rc=0; else sep_rc=$?; fi
expect_eq 'sh_env_parse: returns non-zero in an if-condition too' "${sep_rc}" '1'

# --- s3_list_probe ---------------------------------------------------------------
S3P_TMP=$(mktemp -d)
s3p_run() { # STATUS|exit:N — runs the probe against a curl function; sets S3P_RC and S3P_ERR
  S3P_RC=0
  S3P_ERR=$(
    curl() {
      local a prev=''
      builtin printf '%s\n' "$@" >"${S3P_TMP}/argv"
      for a in "$@"; do
        [[ ${prev} == --config ]] && command cat "${a}" >"${S3P_TMP}/config"
        prev=${a}
      done
      [[ ${S3P_ANSWER} == exit:* ]] && return "${S3P_ANSWER#exit:}"
      builtin printf '%s' "${S3P_ANSWER}"
    }
    s3_list_probe https://sfo3.example.com sfo3 ficus-backups tenants/a/b 'AKIA-ID' 'se"cr\et-VALUE' 2>&1
  ) || S3P_RC=$?
}
S3P_ANSWER=200 s3p_run
expect_eq 's3_list_probe: HTTP 200 passes' "${S3P_RC}" '0'
expect_eq 's3_list_probe: one ListObjectsV2 of the bucket under the prefix, max-keys=1' \
  "$(tail -n 1 "${S3P_TMP}/argv")" 'https://sfo3.example.com/ficus-backups?list-type=2&max-keys=1&prefix=tenants/a/b/'
expect_eq 's3_list_probe: SigV4 for the given region' "$(grep -cxF 'aws:amz:sfo3:s3' "${S3P_TMP}/argv")" '1'
expect_eq 's3_list_probe: the secret is not on argv' "$(grep -c 'VALUE' "${S3P_TMP}/argv" || true)" '0'
expect_eq 's3_list_probe: credentials travel in the curl config, escaped' "$(cat "${S3P_TMP}/config")" 'user = "AKIA-ID:se\"cr\\et-VALUE"'
S3P_ANSWER=403 s3p_run
expect_eq 's3_list_probe: HTTP 403 fails' "${S3P_RC}" '1'
expect_match 's3_list_probe: HTTP 403 names the status' "${S3P_ERR}" 'returned HTTP 403'
expect_not_match 's3_list_probe: never prints the secret' "${S3P_ERR}" 'VALUE'
S3P_ANSWER=exit:6 s3p_run
expect_eq 's3_list_probe: a curl failure fails' "${S3P_RC}" '1'
expect_match 's3_list_probe: a curl failure names the curl exit' "${S3P_ERR}" 'curl exit 6'
# The REAL curl must accept the argv (a typo'd option would exit 2 before
# connecting): against a closed local port it must get as far as connecting.
if have curl; then
  s3p_real=$(s3_list_probe https://127.0.0.1:9 us-east-1 b p 'AKIA' 'secret' 2>&1) && s3p_real_rc=0 || s3p_real_rc=$?
  expect_eq 's3_list_probe (real curl): a closed port fails' "${s3p_real_rc}" '1'
  expect_match 's3_list_probe (real curl): the argv is valid — it fails connecting (exit 7), not parsing (exit 2)' "${s3p_real}" 'curl exit 7'
fi
rm -rf "${S3P_TMP}"

# --- backup_file ------------------------------------------------------------------
BF_TMP=$(mktemp -d)
printf 'secret\n' >"${BF_TMP}/x.env"
chmod 600 "${BF_TMP}/x.env"
bf_one=$(backup_file "${BF_TMP}/x.env" 2>/dev/null)
bf_two=$(backup_file "${BF_TMP}/x.env" 2>/dev/null)
expect_eq 'backup_file: prints a backup path next to the file' \
  "$([[ ${bf_one} == "${BF_TMP}/x.env.bak-"* && -f ${bf_one} ]] && echo yes || echo no)" 'yes'
expect_eq 'backup_file: two backups in the same second get distinct names' "$([[ ${bf_one} != "${bf_two}" ]] && echo yes || echo no)" 'yes'
expect_eq 'backup_file: keeps the mode (a 0600 secret stays 0600)' "$(_file_mode_owner_group "${bf_one}" | cut -d' ' -f1)" '600'
expect_eq 'backup_file: a missing file is a silent no-op' "$(backup_file "${BF_TMP}/nope" 2>/dev/null; echo "rc=$?")" 'rc=0'
rm -rf "${BF_TMP}"
# --- settings naming guards ---------------------------------------------------
# envfile_foreign_key_names and the guards built on it: a host or an
# archive whose encryption key sits under the pre-Ficus prefix (PFK, from
# lib.sh) predates the Ficus naming; an app's own <P>_ENCRYPTION_KEY does not.
HM=$(mktemp -d)
chgrp "$(id -g)" "${HM}" 2>/dev/null || true
hm_mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
printf 'export %s=a\nFICUS_ENCRYPTION_KEY=b\nSES_KEY=c\n' "${PFK}" >"${HM}/names.env"
expect_eq 'envfile_foreign_key_names: the pre-Ficus key, names only' \
  "$(envfile_foreign_key_names "${HM}/names.env")" "${PFK}"
printf 'FICUS_ENCRYPTION_KEY=x\nAPP_ENCRYPTION_KEY=x\nX_ENCRYPTION_KEY=x\nMY_APP_ENCRYPTION_KEY=x\n# %s=x\n%s = x\nENCRYPTION_KEY=x\n%s=x\n' \
  "${PFK}" "${PFK}" "$(tr '[:upper:]' '[:lower:]' <<<"${PRE_FICUS_ENV_PREFIX}")_ENCRYPTION_KEY" >"${HM}/none.env"
expect_eq "envfile_foreign_key_names: FICUS_, an app's own keys, comments, spaced and lower-case lines are not listed" \
  "$(envfile_foreign_key_names "${HM}/none.env")" ''
printf '  %s=a\r\nexport   %s=b\r\nAPP_ENCRYPTION_KEY=\r\n' "${PFK}" "${PFK}" >"${HM}/crlf.env"
expect_eq 'envfile_foreign_key_names: indentation, export and CRLF; the name once' \
  "$(envfile_foreign_key_names "${HM}/crlf.env" | tr '\n' ' ')" "${PFK} "
expect_eq 'envfile_foreign_key_names: an absent file lists nothing' \
  "$(envfile_foreign_key_names "${HM}/absent.env"; echo "rc=$?")" 'rc=0'
expect_not_match 'envfile_foreign_key_names: never prints a value' "$(envfile_foreign_key_names "${HM}/names.env")" '=|a$'

# The TypeScript twin (packages/shared/src/env-naming.ts) agrees on every fixture.
HM_TS_LIB="${SCRIPT_DIR}/../../packages/shared/src/env-naming.ts"
if have bun && [[ -f ${HM_TS_LIB} ]]; then
  cat >"${HM}/names.ts" <<EOF
import { readFileSync } from 'node:fs'
import { foreignEncryptionKeyNames } from '$(cd "$(dirname "${HM_TS_LIB}")" && pwd)/env-naming.ts'
process.stdout.write(foreignEncryptionKeyNames(readFileSync(process.argv[2], 'utf8')).map((n) => n + '\n').join(''))
EOF
  hm_parity() { # LABEL CONTENT
    printf '%s' "$2" >"${HM}/parity.env"
    expect_eq "foreignEncryptionKeyNames parity: $1" \
      "$(envfile_foreign_key_names "${HM}/parity.env")" "$(bun "${HM}/names.ts" "${HM}/parity.env")"
  }
  hm_parity 'the brief fixture' "export ${PFK}"$'=a\nFICUS_ENCRYPTION_KEY=b\nSES_KEY=c\n'
  hm_parity 'FICUS only' $'FICUS_ENCRYPTION_KEY=b\n'
  hm_parity 'multi-segment prefix' $'MY_APP_ENCRYPTION_KEY=x\n'
  hm_parity "an app's own keys" $'APP_ENCRYPTION_KEY=x\nB9_ENCRYPTION_KEY=2'
  hm_parity 'comment and spaced assignment' "# ${PFK}=x"$'\n'"${PFK} = x"$'\n'
  hm_parity 'indentation, export and CRLF' "  ${PFK}=a"$'\r\n'"export   ${PFK}=b"$'\r\n'
  hm_parity 'the pre-Ficus key beside an app key, no final newline' $'A_ENCRYPTION_KEY=1\n'"${PFK}=2"
  hm_parity 'a suffix after the key name' "${PFK}_2=x"$'\n'"${PFK}S=x"$'\n'
  hm_parity 'empty file' ''
  unset -f hm_parity
else
  log_warn 'skipping the foreignEncryptionKeyNames parity cases — bun or packages/shared/src/env-naming.ts not available'
fi

# require_host_env_ready: refuses (naming the key, never the value) a host
# whose .env predates the naming; passes a FICUS_ one and a host with no .env.
HM_SAVED_SRC_DEST=${SRC_DEST:-}
SRC_DEST="${HM}/guard-dest"
mkdir -p "${SRC_DEST}"
printf '%s=old-secret\nOLD_PASSWORD=pw\n' "${PFK}" >"${SRC_DEST}/.env"
hm_err=$( (require_host_env_ready) 2>&1) && hm_rc=0 || hm_rc=$?
expect_eq 'require_host_env_ready: a pre-Ficus host dies' "${hm_rc}" '1'
expect_match 'require_host_env_ready: ...with the exact message' "${hm_err}" \
  "this host's settings predate the Ficus naming \(found ${PFK}\); upgrade it through the ficus-rename-bridge Core release first"
expect_not_match 'require_host_env_ready: ...never the value' "${hm_err}" 'old-secret'
printf 'FICUS_ENCRYPTION_KEY=k\nAPP_ENCRYPTION_KEY=app\n' >"${SRC_DEST}/.env"
expect_eq "require_host_env_ready: a FICUS_ host passes, an app's own encryption key included" "$( (require_host_env_ready) 2>&1; echo "rc=$?")" 'rc=0'
rm -f "${SRC_DEST}/.env"
expect_eq 'require_host_env_ready: a host with no .env passes' "$( (require_host_env_ready) 2>&1; echo "rc=$?")" 'rc=0'
SRC_DEST=${HM_SAVED_SRC_DEST}

# require_no_host_migrate_pending: refuses while a PENDING journal exists.
mkdir -p "${HM}/pending-root"
expect_eq 'require_no_host_migrate_pending: no journal passes' \
  "$( (HOST_MIGRATE_BACKUP_ROOT="${HM}/pending-root" require_no_host_migrate_pending) 2>&1; echo "rc=$?")" 'rc=0'
printf 'set\tname\trelease\n' >"${HM}/pending-root/PENDING"
hm_err=$( (HOST_MIGRATE_BACKUP_ROOT="${HM}/pending-root" require_no_host_migrate_pending) 2>&1) && hm_rc=0 || hm_rc=$?
expect_eq 'require_no_host_migrate_pending: a journaled migration dies' "${hm_rc}" '1'
expect_match 'require_no_host_migrate_pending: ...naming the journal and the way out' "${hm_err}" \
  "a host migration is still journaled in ${HM}/pending-root/PENDING — run the tenant upgrade \\(it reconciles\\) before retargeting"

# archived_encryption_key: a restore carries the archive's FICUS_ key forward,
# and refuses an archive from before the naming — naming the key, never a value.
printf 'FICUS_ENCRYPTION_KEY=archived-42\nDATABASE_URL=postgres://x@localhost/db\n' >"${HM}/archive.env"
hm_key=''
archived_encryption_key hm_key "${HM}/archive.env"
expect_eq 'archived_encryption_key: reads the archived FICUS_ key' "${hm_key}" 'archived-42'
printf '%s=archived-old-42\nDATABASE_URL=postgres://x@localhost/db\n' "${PFK}" >"${HM}/archive-old.env"
hm_err=$( (archived_encryption_key hm_key "${HM}/archive-old.env") 2>&1) && hm_rc=0 || hm_rc=$?
expect_eq 'archived_encryption_key: a pre-Ficus archive dies' "${hm_rc}" '1'
expect_match 'archived_encryption_key: ...naming the key and the hand-rename' "${hm_err}" \
  "this archive predates the Ficus naming \\(its \\.env holds ${PFK}\\); rename its \\.env keys to the FICUS_ prefix, then retry"
expect_not_match 'archived_encryption_key: ...never the value' "${hm_err}" 'archived-old-42'
printf 'DATABASE_URL=postgres://x@localhost/db\n' >"${HM}/archive-none.env"
expect_match 'archived_encryption_key: an archive with no key at all dies too' \
  "$( (archived_encryption_key hm_key "${HM}/archive-none.env") 2>&1)" 'carried no FICUS_ENCRYPTION_KEY'

# core_release_is_ficus / git_rev_is_ficus: only a release that reads the
# Ficus settings is installed.
if have jq; then
  mkdir -p "${HM}/rel-ficus" "${HM}/rel-noprefix" "${HM}/rel-other" "${HM}/git-ficus" "${HM}/git-old" "${HM}/empty"
  printf '{"schema":1,"envPrefix":"FICUS"}' >"${HM}/rel-ficus/artifact.json"
  printf '{"schema":1}' >"${HM}/rel-noprefix/artifact.json"
  printf '{"name":"ficus"}' >"${HM}/rel-noprefix/package.json"
  printf '{"schema":1,"envPrefix":"OLD"}' >"${HM}/rel-other/artifact.json"
  printf '{"name":"ficus"}' >"${HM}/git-ficus/package.json"
  printf '{"name":"old"}' >"${HM}/git-old/package.json"
  for hm_case in rel-ficus:yes rel-noprefix:no rel-other:no git-ficus:yes git-old:no empty:no; do
    expect_eq "core_release_is_ficus: ${hm_case%%:*}" \
      "$(core_release_is_ficus "${HM}/${hm_case%%:*}" && echo yes || echo no)" "${hm_case#*:}"
  done
  if have git; then
    hm_git=${HM}/repo
    git init -q "${hm_git}"
    printf '{"name":"old"}' >"${hm_git}/package.json"
    git -C "${hm_git}" add package.json
    git -C "${hm_git}" -c user.email=t@example.com -c user.name=t commit -qm old
    hm_old_rev=$(git -C "${hm_git}" rev-parse HEAD)
    printf '{"name":"ficus"}' >"${hm_git}/package.json"
    git -C "${hm_git}" -c user.email=t@example.com -c user.name=t commit -qam ficus
    expect_eq 'git_rev_is_ficus: a revision whose package.json is named ficus' \
      "$(git_rev_is_ficus "${hm_git}" HEAD && echo yes || echo no)" 'yes'
    expect_eq 'git_rev_is_ficus: an earlier revision under another name' \
      "$(git_rev_is_ficus "${hm_git}" "${hm_old_rev}" && echo yes || echo no)" 'no'
  fi
else
  log_warn 'jq not on PATH — skipping the core_release_is_ficus cases'
fi

# --- restart_core_services: the layout's unit names ------------------------------
# systemctl is a PATH shim that records its argv; the health probe and the
# crash-loop wait are stubbed, so this pins only which units are named.
RCS_TMP=$(mktemp -d)
cat >"${RCS_TMP}/systemctl" <<'RCSEOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${RCS_LOG}"
if [[ $1 == show ]]; then printf '0\n'; fi
exit 0
RCSEOF
chmod +x "${RCS_TMP}/systemctl"
rcs_calls=$(
  export RCS_LOG="${RCS_TMP}/calls" PATH="${RCS_TMP}:${PATH}"
  as_root() { "$@"; }
  core_api_health_ok() { return 0; }
  sleep() { :; }
  restart_core_services 3000 >/dev/null 2>&1 || printf 'restart_core_services failed\n'
  cat "${RCS_LOG}"
)
expect_contains_rcs() { # DESCRIPTION LINE
  if grep -qxF -- "$2" <<<"${rcs_calls}"; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1))
    log_error "FAIL: $1 — no call '$2' in: ${rcs_calls}"
  fi
}
expect_contains_rcs 'restart_core_services: resets the layout units' "reset-failed ${HL_UNIT_API} ${HL_UNIT_WORKER}"
expect_contains_rcs 'restart_core_services: restarts the layout units' "restart ${HL_UNIT_API} ${HL_UNIT_WORKER}"
expect_contains_rcs 'restart_core_services: waits on the layout worker' "is-active --quiet ${HL_UNIT_WORKER}"
expect_contains_rcs 'restart_core_services: reads the layout worker restart count' "show -p NRestarts --value ${HL_UNIT_WORKER}"
expect_not_match 'restart_core_services: succeeds against the shim' "${rcs_calls}" 'restart_core_services failed'
unset -f expect_contains_rcs
rm -rf "${RCS_TMP}"

# --- host migrations (journaled) ---------------------------------------------
# lib.sh's generic framework, driven by a trivial test migration: the backup
# set, the ABSENT list, the PENDING journal, settle/reconcile by the active
# release, restore verification, prune, the lock and the root-only rules.
HM_SAVED_AS_ROOT=$(declare -f as_root)
HM_SAVED_IS_ROOT=$(declare -f _hm_is_root)
HM_SAVED_SYSTEMD_UNIT_DIR=${FICUS_SYSTEMD_UNIT_DIR}
HM_SAVED_MANAGED_ENV_PATH=${FICUS_MANAGED_ENV_PATH}
HM_SAVED_BACKUP_ENV_TARGET=${BACKUP_ENV_TARGET}
HM_SAVED_BACKUP_SCRIPT_PATH=${BACKUP_SCRIPT_PATH}
HM_CALLS="${HM}/calls"
: >"${HM_CALLS}"
# Everything as the invoking user: install(1) without -o/-g, systemctl recorded.
as_root() {
  printf 'as_root %s\n' "$*" >>"${HM_CALLS}"
  if [[ ${1:-} == systemctl ]]; then return 0; fi
  if [[ ${1:-} == install ]]; then
    shift
    local args=()
    while (($#)); do
      case "$1" in
        -o | -g) shift 2 ;;
        *)
          args+=("$1")
          shift
          ;;
      esac
    done
    install "${args[@]}"
    return
  fi
  "$@"
}
_hm_is_root() { return 0; }

# The test migration: appends TESTMARK=1 to <dest>/.env for a release that
# carries NEEDS_TESTMARK, and may create managed.env.
host_migration_testmark_needed() { [[ -f $1/NEEDS_TESTMARK ]] && ! grep -qx 'TESTMARK=1' "${SRC_DEST}/.env"; }
host_migration_testmark_apply() {
  grep -qx 'TESTMARK=1' "${SRC_DEST}/.env" || printf 'TESTMARK=1\n' >>"${SRC_DEST}/.env"
  [[ -e ${FICUS_MANAGED_ENV_PATH} ]] || printf 'FICUS_MANAGED=1\n' >"${FICUS_MANAGED_ENV_PATH}"
}
host_migration_testmark_absent() { printf '%s\n' "${FICUS_MANAGED_ENV_PATH}"; }

# A fake host: <dest> with current -> releases/old (and releases/new beside
# it), the env files under a scratch /etc, the units in a scratch unit dir.
hm_host() { # NAME
  HM_H="${HM}/host-$1"
  rm -rf "${HM_H}"
  mkdir -p "${HM_H}/dest/releases/old" "${HM_H}/dest/releases/new" "${HM_H}/etc" "${HM_H}/units/${HL_UNIT_API}.service.d" "${HM_H}/bin"
  : >"${HM_H}/dest/releases/new/NEEDS_TESTMARK"
  : >"${HM_H}/dest/releases/new/NEEDS_TESTMOVE"
  mkdir -p "${HM_H}/data"
  : >"${HM_H}/data/x"
  ln -sfn "${HM_H}/dest/releases/old" "${HM_H}/dest/current"
  SRC_DEST="${HM_H}/dest"
  FICUS_MANAGED_ENV_PATH="${HM_H}/etc/managed.env"
  BACKUP_ENV_TARGET="${HM_H}/etc/backup.env"
  BACKUP_SCRIPT_PATH="${HM_H}/bin/nightly-backup.sh"
  FICUS_SYSTEMD_UNIT_DIR="${HM_H}/units"
  CFG_FILE=''
  RUN_USER=$(id -un) BUN_BIN=/usr/local/bin/bun DB_MODE=external CORE_LAYOUT=''
  export HOST_MIGRATE_BACKUP_ROOT="${HM_H}/bk"
  printf 'FICUS_ENCRYPTION_KEY=k\nFICUS_SANDBOX_RUNTIME=host\n' >"${SRC_DEST}/.env"
  printf "FICUS_BACKUP_PASSPHRASE='pp'\n" >"${BACKUP_ENV_TARGET}"
  printf '[Service]\nEnvironment=FICUS_ROOT=%s/current\n' "${SRC_DEST}" >"${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service"
  printf '[Service]\nEnvironment=FICUS_ROOT=%s/current\n' "${SRC_DEST}" >"${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_WORKER}.service"
  printf '[Service]\nMemoryHigh=1G\n' >"${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service.d/extra.conf"
  printf '[Service]\nExecStart=%s\n' "${BACKUP_SCRIPT_PATH}" >"${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_BACKUP}.service"
  printf '[Timer]\nOnCalendar=*-*-* 03:00:00\n' >"${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_BACKUP}.timer"
  chmod 0600 "${SRC_DEST}/.env" "${BACKUP_ENV_TARGET}"
  HOST_MIGRATE_PENDING=0 HOST_MIGRATE_BACKUP_SET='' HOST_MIGRATE_RELEASE='' HOST_MIGRATE_NAMES=''
}
# Compare every MANIFEST path with its backed-up copy (the #requires-reverse
# line is no entry).
hm_matches_manifest() { # SETDIR
  local idx _sha path ok=yes
  while IFS=$'\t' read -r idx _sha path; do
    [[ ${idx} == '#'* ]] && continue
    cmp -s "$1/${idx}" "${path}" || ok="no (${path})"
  done <"$1/MANIFEST"
  printf '%s' "${ok}"
}
hm_pending() { [[ -e ${HOST_MIGRATE_BACKUP_ROOT}/PENDING ]] && echo pending || echo none; }

# No migration registered (this release): nothing is backed up or journaled.
HOST_MIGRATIONS=()
hm_host none
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
expect_eq 'host_migrate: with no migration registered it changes nothing and journals nothing' \
  "${HOST_MIGRATE_PENDING}:$(hm_pending):$([[ -d ${HOST_MIGRATE_BACKUP_ROOT} ]] && echo set || echo none)" '0:none:none'
expect_eq 'host_migrate_needed: nothing is needed with no migration registered' \
  "$(host_migrate_needed "${SRC_DEST}/releases/new")" ''

HOST_MIGRATIONS=(testmark)
# A release that needs nothing: nothing happens.
hm_host not-needed
host_migrate "${SRC_DEST}/releases/old" 2>/dev/null
expect_eq 'host_migrate: a release that needs no migration changes nothing' \
  "${HOST_MIGRATE_PENDING}:$(hm_pending):$(grep -c TESTMARK "${SRC_DEST}/.env" || true)" '0:none:0'

# The migration runs with a verified, journaled set; a failure before the flip
# restores it byte for byte and removes the file the run created.
hm_host restore
hm_env_before=$(cat "${SRC_DEST}/.env")
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
expect_eq 'host_migrate: the migration ran and the run is pending' \
  "${HOST_MIGRATE_PENDING}:$(grep -c '^TESTMARK=1$' "${SRC_DEST}/.env"):$([[ -e ${FICUS_MANAGED_ENV_PATH} ]] && echo created)" '1:1:created'
expect_eq 'host_migrate: PENDING journals the set, the migrations and the release' \
  "$(cat "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")" "${HOST_MIGRATE_BACKUP_SET}"$'\t'"testmark"$'\t'"${SRC_DEST}/releases/new"
expect_eq 'host_migrate: the set is root 0700 and holds every host config file' \
  "$(hm_mode "${HOST_MIGRATE_BACKUP_SET}"):$(wc -l <"${HOST_MIGRATE_BACKUP_SET}/MANIFEST" | tr -d ' ')" '700:7'
expect_eq 'host_migrate: a file the migration may create is recorded ABSENT' \
  "$(cat "${HOST_MIGRATE_BACKUP_SET}/ABSENT")" "${FICUS_MANAGED_ENV_PATH}"
host_migrate_settle_pending 2>/dev/null
expect_eq 'settle (release not serving): the set is restored byte for byte, PENDING gone' \
  "$(hm_matches_manifest "${HOST_MIGRATE_BACKUP_SET}"):$(hm_pending):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same)" 'yes:none:same'
expect_eq 'settle (release not serving): the file the run created is removed' \
  "$([[ -e ${FICUS_MANAGED_ENV_PATH} ]] && echo present || echo removed)" 'removed'
expect_match 'settle (release not serving): systemd reloaded' "$(cat "${HM_CALLS}")" 'systemctl daemon-reload'

# ...and once the release is serving, the migration is finished and committed.
hm_host forward
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
ln -sfn "${SRC_DEST}/releases/new" "${SRC_DEST}/current"
host_migrate_settle_pending 2>/dev/null
expect_eq 'settle (release serving): the migration is kept, applied once, and committed' \
  "$(grep -c '^TESTMARK=1$' "${SRC_DEST}/.env"):$(hm_pending):${HOST_MIGRATE_PENDING}" '1:none:0'

# The rollback hook restores (artifact_activate swaps current back first).
hm_host rollback
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
host_migrate_restore_pending 2>/dev/null
expect_eq 'host_migrate_restore_pending: the rollback hook restores the set' \
  "$(grep -c TESTMARK "${SRC_DEST}/.env" || true):$(hm_pending)" '0:none'

# host_migrate_for is the pre-flip hook: it migrates and renders the units.
hm_host preflip
mkdir -p "${HM}/templates/systemd"
for hm_u in api worker; do
  printf '[Service]\nWorkingDirectory=@RUN_ROOT@/apps/core\nEnvironment=FICUS_ROOT=@RUN_ROOT@\n' >"${HM}/templates/systemd/ficus-${hm_u}.service.tmpl"
done
(SCRIPT_DIR="${HM}/templates" host_migrate_for "${SRC_DEST}/releases/new") >/dev/null 2>&1
expect_eq 'host_migrate_for: migrates, then renders both units' \
  "$(grep -c '^TESTMARK=1$' "${SRC_DEST}/.env"):$(grep -c '^WorkingDirectory=' "${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service")" '1:1'

# Reconcile: an interrupted run (killed before it could settle) is made to
# match the active release by the next run.
hm_host reconcile-restore
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
hm_set=${HOST_MIGRATE_BACKUP_SET}
HOST_MIGRATE_PENDING=0 # the run died here
host_migrate_reconcile 2>/dev/null
expect_eq 'reconcile (journaled release not serving): restored, PENDING gone' \
  "$(hm_matches_manifest "${hm_set}"):$(hm_pending)" 'yes:none'
hm_host reconcile-forward
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
HOST_MIGRATE_PENDING=0
ln -sfn "${SRC_DEST}/releases/new" "${SRC_DEST}/current"
host_migrate_reconcile 2>/dev/null
expect_eq 'reconcile (journaled release serving): finished forward and committed' \
  "$(grep -c '^TESTMARK=1$' "${SRC_DEST}/.env"):$(hm_pending)" '1:none'
# A migration this toolkit does not define is left journaled (rc 3).
hm_host reconcile-unknown
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
HOST_MIGRATE_PENDING=0
ln -sfn "${SRC_DEST}/releases/new" "${SRC_DEST}/current"
HOST_MIGRATIONS=()
hm_rc=0
host_migrate_reconcile 2>/dev/null || hm_rc=$?
expect_eq 'reconcile: an undefined journaled migration returns 3 and keeps the journal' "${hm_rc}:$(hm_pending)" '3:pending'
HOST_MIGRATIONS=(testmark)
host_migrate_reconcile 2>/dev/null
expect_eq 'reconcile: ...and a toolkit that defines it finishes it' "$(hm_pending)" 'none'
# A new migration first reconciles a journaled one.
hm_host reconcile-first
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
HOST_MIGRATE_PENDING=0
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
expect_eq 'host_migrate: a journaled run is reconciled before a new one starts' \
  "$(grep -c '^TESTMARK=1$' "${SRC_DEST}/.env"):$(hm_pending)" '1:pending'
host_migrate_commit 2>/dev/null
expect_eq 'host_migrate_commit: forgets the journal' "$(hm_pending):${HOST_MIGRATE_PENDING}" 'none:0'

# --- the optional _settle / _reverse hooks ------------------------------------
# testmove moves a scratch dir (what a byte restore cannot put back), journals
# its own commit point (TM_DONE) inside the set, and settles by it: forward
# once TM_DONE exists, restore (reverse first) before it — whatever release is
# active.
host_migration_testmove_needed() { [[ -f $1/NEEDS_TESTMOVE && -d ${HM_H}/data ]]; }
host_migration_testmove_apply() {
  local s=${HOST_MIGRATE_BACKUP_SET:?}
  if [[ -e $s/TM_DONE ]]; then printf 'resumed\n' >>"$s/TM_LOG"; return 0; fi
  mv "${HM_H}/data" "${HM_H}/data.moved" && printf 'TESTMOVE=1\n' >>"${SRC_DEST}/.env" || return 1
  [[ -z ${TM_FAIL:-} ]] || return 1
  : >"$s/TM_DONE"
}
host_migration_testmove_settle() { if [[ -e $1/TM_DONE ]]; then echo forward; else echo restore; fi; }
host_migration_testmove_reverse() {
  [[ -z ${TM_REVERSE_FAIL:-} ]] || return 1
  [[ -z ${TM_REVERSE_DIE:-} ]] || die 'testmove: the reverse died'
  if [[ -d ${HM_H}/data.moved && ! -e ${HM_H}/data ]]; then mv "${HM_H}/data.moved" "${HM_H}/data"; fi
  if [[ -n ${TM_REVERSE_RESTORE:-} ]]; then
    # The host_layout shape: the files back first, then a step that needs
    # them (there: start the legacy units).
    _HM_REVERSED=1 host_migrate_backup_restore "$1" || return 1
    if [[ -n ${TM_KILL_PID:-} ]]; then
      kill -KILL "${TM_KILL_PID}"
      kill -KILL "${BASHPID}"
    fi
    [[ -z ${TM_REVERSE_FAIL_AFTER:-} ]] || return 1
    : >"${HM_H}/units-started"
  fi
}
hm_moved() { # where the scratch dir is, and whether .env carries the move
  printf '%s:%s' "$([[ -d ${HM_H}/data ]] && echo data || echo data.moved)" "$(grep -c '^TESTMOVE=1$' "${SRC_DEST}/.env" || true)"
}
HOST_MIGRATIONS=(testmove)

# (a) a failure before the commit point: reconcile reverses, then restores.
hm_host tm-fail
hm_env_before=$(cat "${SRC_DEST}/.env")
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
hm_set=$(cut -f1 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")
expect_eq 'requires-reverse: the MANIFEST of a set whose migration defines _reverse starts with the marker' \
  "$(head -n 1 "${hm_set}/MANIFEST")" $'#requires-reverse\ttestmove'
expect_eq 'requires-reverse: (fixture) the failed run moved the dir and is journaled' "$(hm_moved):$(hm_pending)" 'data.moved:1:pending'
(host_migrate_reconcile) 2>/dev/null || true
expect_eq 'reconcile (settle=restore): the move is reversed, .env byte-identical, PENDING gone' \
  "$(hm_moved):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same):$(hm_pending)" 'data:0:same:none'

# (b) past the commit point, the rollback shape (the release is not serving):
# settled FORWARD, and the finish-forward resumes inside the set it journaled.
hm_host tm-forward
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
hm_set=${HOST_MIGRATE_BACKUP_SET}
host_migrate_restore_pending 2>/dev/null || true
expect_eq 'settle (settle=forward, release not serving): the move is kept and committed' \
  "$(hm_moved):$(hm_pending):${HOST_MIGRATE_PENDING}" 'data.moved:1:none:0'
expect_eq 'settle (settle=forward): the finish-forward resumed the migration from its set' \
  "$(cat "${hm_set}/TM_LOG" 2>/dev/null)" 'resumed'
# ...and the same through reconcile, from a fresh shell's point of view (the
# finish-forward must hand the set to the migration: HOST_MIGRATE_BACKUP_SET).
hm_host tm-forward-reconcile
(host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1
hm_set=$(cut -f1 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")
HOST_MIGRATE_BACKUP_SET=''
(host_migrate_reconcile) 2>/dev/null || true
expect_eq 'reconcile (settle=forward): finished forward in its own set, committed' \
  "$(hm_moved):$(hm_pending):$(cat "${hm_set}/TM_LOG" 2>/dev/null)" 'data.moved:1:none:resumed'

# (c) the hook decides, not the active release: a failure before the commit
# point while the release IS serving is still reversed and restored.
hm_host tm-active
hm_env_before=$(cat "${SRC_DEST}/.env")
ln -sfn "${SRC_DEST}/releases/new" "${SRC_DEST}/current"
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
(host_migrate_reconcile) 2>/dev/null || true
expect_eq 'reconcile (settle=restore, release serving): reversed and restored anyway' \
  "$(hm_moved):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same):$(hm_pending)" 'data:0:same:none'
# ...and the same through this run's own settle (the traps' path).
hm_host tm-active-settle
hm_env_before=$(cat "${SRC_DEST}/.env")
ln -sfn "${SRC_DEST}/releases/new" "${SRC_DEST}/current"
(
  TM_FAIL=1
  host_migrate "${SRC_DEST}/releases/new"
) >/dev/null 2>&1 || true
HOST_MIGRATE_PENDING=1 HOST_MIGRATE_BACKUP_SET=$(cut -f1 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")
HOST_MIGRATE_NAMES=testmove HOST_MIGRATE_RELEASE="${SRC_DEST}/releases/new"
host_migrate_settle_pending 2>/dev/null || true
expect_eq 'settle (settle=restore, release serving): reversed and restored by this run' \
  "$(hm_moved):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same):$(hm_pending)" 'data:0:same:none'

# (d) a reverse that fails keeps everything: the journal, the migrated files.
hm_host tm-reverse-fails
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
hm_out=$( (TM_REVERSE_FAIL=1 host_migrate_reconcile) 2>&1) && hm_rc=0 || hm_rc=$?
expect_match 'reconcile: a reverse that fails dies, naming it' "${hm_out}" "could not be reversed"
expect_eq 'reconcile: ...and keeps the journal and the migrated state' \
  "$([[ ${hm_rc} -ne 0 ]] && echo died):$(hm_pending):$(hm_moved)" 'died:pending:data.moved:1'

# (e) a marked set is never byte-restored on its own — not directly, not by hand.
hm_set=$(cut -f1 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")
hm_env_now=$(cat "${SRC_DEST}/.env")
hm_out=$(host_migrate_backup_restore "${hm_set}" 2>&1) && hm_rc=0 || hm_rc=$?
expect_eq 'host_migrate_backup_restore: a requires-reverse set is refused (rc 1)' "${hm_rc}" '1'
expect_match 'host_migrate_backup_restore: ...naming the migrations to reverse first' "${hm_out}" \
  'taken for host migration\(s\) testmove, which must be reversed first .* nothing was restored'
expect_eq 'host_migrate_backup_restore: ...changing nothing' \
  "$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_now}" ]] && echo same):$(hm_moved):$(hm_pending)" 'same:data.moved:1:pending'
if [[ ${EUID} -eq 0 ]]; then
  hm_out=$(bash "${SCRIPT_DIR}/upgrade-host.sh" --restore-host-backup "${hm_set}" 2>&1) && hm_rc=0 || hm_rc=$?
  expect_eq 'upgrade-host.sh --restore-host-backup: a requires-reverse set is refused (exit 1)' "${hm_rc}" '1'
  expect_match 'upgrade-host.sh --restore-host-backup: ...with the same reason' "${hm_out}" 'which must be reversed first'
  expect_eq 'upgrade-host.sh --restore-host-backup: ...changing nothing' \
    "$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_now}" ]] && echo same):$(hm_moved):$(hm_pending)" 'same:data.moved:1:pending'
fi
(host_migrate_reconcile) 2>/dev/null || true
expect_eq 'reconcile: once the reverse works, the marked set settles' "$(hm_moved):$(hm_pending)" 'data:0:none'

# (f) a toolkit that does not define the journaled migration leaves a marked
# set alone (rc 3), rather than byte-restoring around a move it cannot undo.
hm_host tm-unknown
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
hm_env_now=$(cat "${SRC_DEST}/.env")
HOST_MIGRATIONS=()
hm_rc=0
(host_migrate_reconcile) 2>/dev/null || hm_rc=$?
expect_eq 'reconcile: a marked set whose migration this toolkit does not define returns 3, untouched' \
  "${hm_rc}:$(hm_pending):$(hm_moved):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_now}" ]] && echo same)" '3:pending:data.moved:1:same'
HOST_MIGRATIONS=(testmove)
(host_migrate_reconcile) 2>/dev/null || true
expect_eq 'reconcile: ...and a toolkit that defines it reverses it' "$(hm_moved):$(hm_pending)" 'data:0:none'

# (I1) a toolkit that registers the migration but defines no _reverse for it
# must not byte-restore a marked set around the move it cannot undo.
hm_saved_reverse=$(declare -f host_migration_testmove_reverse)
hm_host tm-no-reverse
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
hm_env_now=$(cat "${SRC_DEST}/.env")
unset -f host_migration_testmove_reverse
hm_rc=0
(host_migrate_reconcile) 2>/dev/null || hm_rc=$?
expect_eq 'reconcile: a marked set whose migration defines no _reverse here returns 3, untouched' \
  "${hm_rc}:$(hm_pending):$(hm_moved):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_now}" ]] && echo same)" '3:pending:data.moved:1:same'
hm_rc=0
(
  HOST_MIGRATE_PENDING=1 HOST_MIGRATE_BACKUP_SET=$(cut -f1 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")
  HOST_MIGRATE_NAMES=testmove HOST_MIGRATE_RELEASE="${SRC_DEST}/releases/new"
  host_migrate_settle_pending
) 2>/dev/null || hm_rc=$?
expect_eq "settle: ...and this run's own settle returns 1, untouched, the journal kept" \
  "${hm_rc}:$(hm_pending):$(hm_moved):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_now}" ]] && echo same)" '1:pending:data.moved:1:same'
eval "${hm_saved_reverse}"
(host_migrate_reconcile) 2>/dev/null || true
expect_eq 'reconcile: ...and once _reverse is defined again, it settles' "$(hm_moved):$(hm_pending)" 'data:0:none'

# (I2) a _reverse that restores the files itself, then has a step of its own
# (host_layout: start the legacy units after the files are back). Its restore
# never clears the journal: a failure — or a SIGKILL — after it leaves the set
# journaled, and the next run settles it, finishing that last step.
hm_host tm-reverse-restores
hm_env_before=$(cat "${SRC_DEST}/.env")
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
(TM_REVERSE_RESTORE=1 TM_REVERSE_FAIL_AFTER=1 host_migrate_reconcile) >/dev/null 2>&1 || true
expect_eq 'reverse: a restore inside _reverse keeps the journal when the reverse then fails' \
  "$(hm_pending):$([[ -e ${HM_H}/units-started ]] && echo started || echo stopped)" 'pending:stopped'
(
  export TM_REVERSE_RESTORE=1
  host_migrate_reconcile
) >/dev/null 2>&1 || true
expect_eq 'reverse: ...the next reconcile finishes it: restored, last step run, journal cleared once' \
  "$(hm_moved):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same):$(hm_pending):$([[ -e ${HM_H}/units-started ]] && echo started)" \
  'data:0:same:none:started'
hm_host tm-reverse-killed
hm_env_before=$(cat "${SRC_DEST}/.env")
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
(
  export TM_REVERSE_RESTORE=1 TM_KILL_PID=${BASHPID}
  host_migrate_reconcile
) >/dev/null 2>&1 || true
expect_eq "reverse: SIGKILL between the reverse's own restore and its last step leaves the set journaled" \
  "$(hm_pending):$([[ -e ${HM_H}/units-started ]] && echo started || echo stopped):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo restored)" \
  'pending:stopped:restored'
(
  export TM_REVERSE_RESTORE=1
  host_migrate_reconcile
) >/dev/null 2>&1 || true
expect_eq 'reverse: ...and the host is still settleable: the next reconcile completes it' \
  "$(hm_moved):$(hm_pending):$([[ -e ${HM_H}/units-started ]] && echo started)" 'data:0:none:started'

# (M3) a _reverse that dies is a failed reverse, never the caller's exit: the
# rollback hook's settle must still return to reach the rollback restart.
hm_host tm-reverse-dies
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
hm_out=$(
  HOST_MIGRATE_PENDING=1 HOST_MIGRATE_BACKUP_SET=$(cut -f1 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")
  HOST_MIGRATE_NAMES=testmove HOST_MIGRATE_RELEASE="${SRC_DEST}/releases/new" TM_REVERSE_DIE=1
  hm_rc=0
  host_migrate_settle_pending 2>/dev/null || hm_rc=$?
  printf 'survived rc=%s' "${hm_rc}"
) || true
expect_eq 'settle: a _reverse that dies fails the settle (rc 1) and the caller survives' "${hm_out}" 'survived rc=1'
expect_eq 'settle: ...with the journal and the migrated state kept' "$(hm_pending):$(hm_moved)" 'pending:data.moved:1'
(host_migrate_reconcile) 2>/dev/null || true

# (R1) an _HM_IN_REVERSE=1 from outside the framework never turns its own
# restore — the commit point after every reverse — into one that keeps the
# journal: not through reconcile, not through this run's settle, and not
# through a lib.sh sourced with it in the environment.
hm_host tm-inherited-in-reverse
hm_env_before=$(cat "${SRC_DEST}/.env")
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
(
  export _HM_IN_REVERSE=1
  host_migrate_reconcile
) >/dev/null 2>&1 || true
expect_eq 'reconcile: an exported _HM_IN_REVERSE=1 does not keep the journal after the reverse and restore' \
  "$(hm_moved):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same):$(hm_pending)" 'data:0:same:none'
hm_host tm-inherited-in-reverse-settle
hm_env_before=$(cat "${SRC_DEST}/.env")
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
(
  export _HM_IN_REVERSE=1
  HOST_MIGRATE_PENDING=1 HOST_MIGRATE_BACKUP_SET=$(cut -f1 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")
  HOST_MIGRATE_NAMES=testmove HOST_MIGRATE_RELEASE="${SRC_DEST}/releases/new"
  host_migrate_settle_pending
) >/dev/null 2>&1 || true
expect_eq "settle: an exported _HM_IN_REVERSE=1 does not keep this run's journal either" \
  "$(hm_moved):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same):$(hm_pending)" 'data:0:same:none'
expect_eq 'lib.sh: no reverse bookkeeping survives sourcing it (none is taken from the environment)' \
  "$(_HM_IN_REVERSE=1 _HM_REVERSED=1 _HM_REVERSE_SET=/x _HM_REVERSE_DONE=,testmove, _HM_REVERSE_RUNNING=testmove \
    bash -c 'source "$1/lib.sh"; printf %s "${_HM_IN_REVERSE-u}${_HM_REVERSED-u}${_HM_REVERSE_SET-u}${_HM_REVERSE_DONE-u}${_HM_REVERSE_RUNNING-u}"' _ "${SCRIPT_DIR}")" \
  'uuuuu'

# (R2) host_migrate_backup_restore itself refuses a marked set whose reverses
# this process did not run — _HM_REVERSED=1 (set by the caller, or exported)
# is not enough, and neither is a reverse run from another set.
hm_host tm-reversed-claimed
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
hm_set=$(cut -f1 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")
hm_env_now=$(cat "${SRC_DEST}/.env")
hm_out=$(_HM_REVERSED=1 host_migrate_backup_restore "${hm_set}" 2>&1) && hm_rc=0 || hm_rc=$?
expect_match 'host_migrate_backup_restore: _HM_REVERSED=1 without the reverse having run is refused' \
  "${hm_rc}:${hm_out}" '^1:.*which must be reversed first'
hm_out=$(
  export _HM_REVERSED=1
  host_migrate_backup_restore "${hm_set}" 2>&1
) && hm_rc=0 || hm_rc=$?
expect_eq 'host_migrate_backup_restore: ...exported _HM_REVERSED=1 too (rc 1)' "${hm_rc}" '1'
hm_out=$(
  _HM_REVERSE_SET="${HM}/elsewhere" _HM_REVERSE_DONE=',testmove,'
  _HM_REVERSED=1 host_migrate_backup_restore "${hm_set}" 2>&1
) && hm_rc=0 || hm_rc=$?
expect_eq 'host_migrate_backup_restore: ...and a reverse recorded for another set does not count (rc 1)' "${hm_rc}" '1'
expect_eq 'host_migrate_backup_restore: ...each changing nothing' \
  "$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_now}" ]] && echo same):$(hm_moved):$(hm_pending)" 'same:data.moved:1:pending'
if [[ ${EUID} -eq 0 ]]; then
  hm_out=$(env _HM_REVERSED=1 _HM_REVERSE_SET="${hm_set}" _HM_REVERSE_DONE=',testmove,' \
    bash "${SCRIPT_DIR}/upgrade-host.sh" --restore-host-backup "${hm_set}" 2>&1) && hm_rc=0 || hm_rc=$?
  expect_match 'upgrade-host.sh --restore-host-backup: an exported _HM_REVERSED=1 (and a forged record) is refused' \
    "${hm_rc}:${hm_out}" '^1:.*which must be reversed first'
  expect_eq 'upgrade-host.sh --restore-host-backup: ...changing nothing' \
    "$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_now}" ]] && echo same):$(hm_moved):$(hm_pending)" 'same:data.moved:1:pending'
fi
(host_migrate_reconcile) 2>/dev/null || true
expect_eq 'reconcile: ...while the framework, which runs the reverse, still settles it' "$(hm_moved):$(hm_pending)" 'data:0:none'

# (R3) the set's #requires-reverse line, not PENDING, says what is reversed: a
# PENDING whose names were edited (here to a registered migration with no
# reverse) cannot skip the reverse and byte-restore around the move.
host_migration_testother_needed() { return 1; }
host_migration_testother_apply() { :; }
HOST_MIGRATIONS=(testmove testother)
hm_host tm-pending-edited
hm_env_before=$(cat "${SRC_DEST}/.env")
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
sed -i.bak $'s/\ttestmove\t/\ttestother\t/' "${HOST_MIGRATE_BACKUP_ROOT}/PENDING" && rm -f "${HOST_MIGRATE_BACKUP_ROOT}/PENDING.bak"
expect_eq 'requires-reverse: (fixture) PENDING names another migration than the set was taken for' \
  "$(cut -f2 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING"):$(head -n 1 "$(cut -f1 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")/MANIFEST" | cut -f2)" 'testother:testmove'
(host_migrate_reconcile) >/dev/null 2>&1 || true
expect_eq "reconcile: the migration the set's marker names is reversed even when PENDING does not list it" \
  "$(hm_moved):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same):$(hm_pending)" 'data:0:same:none'
hm_host tm-pending-edited-settle
hm_env_before=$(cat "${SRC_DEST}/.env")
(TM_FAIL=1 host_migrate "${SRC_DEST}/releases/new") >/dev/null 2>&1 || true
(
  HOST_MIGRATE_PENDING=1 HOST_MIGRATE_BACKUP_SET=$(cut -f1 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")
  HOST_MIGRATE_NAMES=testother HOST_MIGRATE_RELEASE="${SRC_DEST}/releases/new"
  host_migrate_settle_pending
) >/dev/null 2>&1 || true
expect_eq "settle: ...and so is this run's settle, whatever names it carries" \
  "$(hm_moved):$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same):$(hm_pending)" 'data:0:same:none'
HOST_MIGRATIONS=(testmove)
unset -f host_migration_testother_needed host_migration_testother_apply

# (g) two needed migrations that both decide their own settle: refused up front.
host_migration_testmove2_needed() { host_migration_testmove_needed "$@"; }
host_migration_testmove2_apply() { host_migration_testmove_apply "$@"; }
host_migration_testmove2_settle() { host_migration_testmove_settle "$@"; }
host_migration_testmove2_reverse() { host_migration_testmove_reverse "$@"; }
HOST_MIGRATIONS=(testmove testmove2)
hm_host tm-two-settlers
hm_out=$( (host_migrate "${SRC_DEST}/releases/new") 2>&1) && hm_rc=0 || hm_rc=$?
expect_match 'host_migrate: two needed migrations that both define _settle are refused' "${hm_out}" \
  'at most one migration per run may decide its own settle direction'
expect_eq 'host_migrate: ...before any backup set or journal, with nothing moved' \
  "$([[ ${hm_rc} -ne 0 ]] && echo died):$([[ -d ${HOST_MIGRATE_BACKUP_ROOT} ]] && find "${HOST_MIGRATE_BACKUP_ROOT}" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ' || echo 0):$(hm_pending):$(hm_moved)" \
  'died:0:none:data:0'
HOST_MIGRATIONS=(testmove)

# (i) a migration that renames a listed file (a drop-in) does not fail the
# flush after it ran: the flush follows the files as they are now.
host_migration_testrename_needed() { [[ -f $1/NEEDS_TESTMARK && -f ${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service.d/extra.conf ]]; }
host_migration_testrename_apply() {
  mv "${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service.d/extra.conf" "${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service.d/extra2.conf"
}
HOST_MIGRATIONS=(testrename)
hm_host tm-rename
hm_rc=0
(
  _hm_sync() { printf '%s\n' "$1" >>"${HM_H}/synced"; }
  host_migrate "${SRC_DEST}/releases/new"
) >/dev/null 2>&1 || hm_rc=$?
expect_eq 'host_migrate: a migration that renames a listed drop-in still flushes and succeeds' \
  "${hm_rc}:$([[ -f ${FICUS_SYSTEMD_UNIT_DIR}/${HL_UNIT_API}.service.d/extra2.conf ]] && echo renamed)" '0:renamed'
expect_eq 'host_migrate: the flush covers the files as listed after the migration ran (the renamed drop-in)' \
  "$(grep -c '/extra2\.conf$' "${HM_H}/synced" || true)" '1'
: >"${HM_H}/present"
expect_eq '_hm_sync_files: a path that no longer exists is skipped' \
  "$( (_hm_sync() { printf '%s\n' "$1"; }; _hm_sync_files "${HM_H}/gone/x" "${HM_H}/present") )" "${HM_H}/present"
rm -f "${HOST_MIGRATE_BACKUP_ROOT}/PENDING"
HOST_MIGRATIONS=(testmark)
unset -f host_migration_testmove_needed host_migration_testmove_apply host_migration_testmove_settle \
  host_migration_testmove_reverse host_migration_testmove2_needed host_migration_testmove2_apply \
  host_migration_testmove2_settle host_migration_testmove2_reverse host_migration_testrename_needed \
  host_migration_testrename_apply hm_moved

# Restore verification: a corrupted copy stops the restore before any change.
hm_host corrupt
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
HOST_MIGRATE_PENDING=0
printf 'tampered\n' >>"${HOST_MIGRATE_BACKUP_SET}/1"
hm_env_now=$(cat "${SRC_DEST}/.env")
hm_rc=0
host_migrate_backup_restore "${HOST_MIGRATE_BACKUP_SET}" 2>/dev/null || hm_rc=$?
expect_eq 'host_migrate_backup_restore: a copy that does not match its sha256 restores nothing' \
  "${hm_rc}:$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_now}" ]] && echo untouched):$(hm_pending)" '1:untouched:pending'
rm -f "${HOST_MIGRATE_BACKUP_ROOT}/PENDING"
# An ABSENT entry outside the host config files is refused before any change.
hm_host absent-refused
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
HOST_MIGRATE_PENDING=0
printf '%s\n' "${HM}/elsewhere" >"${HOST_MIGRATE_BACKUP_SET}/ABSENT"
hm_rc=0
host_migrate_backup_restore "${HOST_MIGRATE_BACKUP_SET}" 2>/dev/null || hm_rc=$?
expect_eq 'host_migrate_backup_restore: an ABSENT entry that is no host config file refuses the restore' \
  "${hm_rc}:$(grep -c '^TESTMARK=1$' "${SRC_DEST}/.env")" '1:1'
rm -f "${HOST_MIGRATE_BACKUP_ROOT}/PENDING"
# host_migrate_backup_create refuses an absent: entry that exists, leaving no set.
hm_host create-refuses
hm_err=$( (host_migrate_backup_create testmark "${SRC_DEST}/releases/new" "${SRC_DEST}/.env" "absent:${SRC_DEST}/.env") 2>&1) || true
expect_match 'host_migrate_backup_create: an absent: entry that exists is refused' "${hm_err}" 'listed as absent but exists'
expect_eq 'host_migrate_backup_create: ...no set and no journal are left' \
  "$(find "${HOST_MIGRATE_BACKUP_ROOT}" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' '):$(hm_pending)" '0:none'

# A set the previous release left under the legacy root is restorable too.
hm_host legacy-root
hm_legacy="${HM_H}/legacy-bk/20260901T000000Z-abcdef"
mkdir -p "${hm_legacy}"
printf 'FICUS_ENCRYPTION_KEY=legacy-k\n' >"${hm_legacy}/1"
printf '1\t%s\t%s\n' "$(_hm_sha256 "${hm_legacy}/1")" "${SRC_DEST}/.env" >"${hm_legacy}/MANIFEST"
host_migrate_backup_restore "${hm_legacy}" 2>/dev/null
expect_eq 'host_migrate_backup_restore: a legacy-root set restores byte for byte' "$(cat "${SRC_DEST}/.env")" 'FICUS_ENCRYPTION_KEY=legacy-k'

# Prune keeps the newest five sets, and never the journaled one.
hm_host prune
mkdir -p "${HOST_MIGRATE_BACKUP_ROOT}"
for hm_i in 1 2 3 4 5 6 7; do mkdir -p "${HOST_MIGRATE_BACKUP_ROOT}/2026090${hm_i}T000000Z-abc${hm_i}de"; done
printf '%s\ttestmark\t%s\n' "${HOST_MIGRATE_BACKUP_ROOT}/20260901T000000Z-abc1de" "${SRC_DEST}" >"${HOST_MIGRATE_BACKUP_ROOT}/PENDING"
host_migrate_backup_prune 2>/dev/null
expect_eq 'host_migrate_backup_prune: keeps the newest five and the journaled set' \
  "$(find "${HOST_MIGRATE_BACKUP_ROOT}" -mindepth 1 -maxdepth 1 -type d | sed 's#.*/##' | sort | tr '\n' ' ')" \
  '20260901T000000Z-abc1de 20260903T000000Z-abc3de 20260904T000000Z-abc4de 20260905T000000Z-abc5de 20260906T000000Z-abc6de 20260907T000000Z-abc7de '

# One toolkit run at a time: a root run takes the flock, a second one waits and refuses.
if have flock; then
  hm_host lock
  mkdir -p "${HOST_MIGRATE_BACKUP_ROOT}"
  mkfifo "${HM}/lock-fifo"
  (
    flock 8
    : >"${HM}/lock-held"
    read -r _ <"${HM}/lock-fifo"
  ) 8>>"${HOST_MIGRATE_BACKUP_ROOT}/.lock" &
  HM_LOCK_PID=$!
  for hm_i in $(seq 1 100); do [[ -e ${HM}/lock-held ]] && break; sleep 0.1; done
  expect_match 'host_migrate_lock (root): a second run waits, then refuses while another holds the lock' \
    "$( (HOST_MIGRATE_LOCK_WAIT=1 host_migrate_lock) 2>&1; echo "rc=$?")" 'holds .*\.lock.*rc=1'
  printf 'go\n' >"${HM}/lock-fifo"
  wait "${HM_LOCK_PID}" 2>/dev/null || true
  expect_eq 'host_migrate_lock (root): free again once the other run exits, root stays 0700' \
    "$( (HOST_MIGRATE_LOCK_WAIT=1 host_migrate_lock) 2>/dev/null; echo "rc=$?"):$(hm_mode "${HOST_MIGRATE_BACKUP_ROOT}")" 'rc=0:700'
else
  log_warn 'flock not on PATH — skipping the host_migrate_lock cases (Linux hosts have it)'
fi

# A non-root (sudo) run never locks, migrates or reconciles.
hm_host nonroot
expect_match 'host_migrate_lock (non-root): no lock, a warning instead' \
  "$( (_hm_is_root() { return 1; }; host_migrate_lock) 2>&1; echo "rc=$?")" 'the host-migration lock is not taken.*rc=0'
expect_match 'host_migrate_require_privilege (non-root): a needed migration is refused' \
  "$( (_hm_is_root() { return 1; }; host_migrate_require_privilege "${SRC_DEST}/releases/new") 2>&1; echo "rc=$?")" 'host migrations are root-only.*rc=1'
expect_eq 'host_migrate_require_privilege (non-root): nothing needed, nothing refused' \
  "$( (_hm_is_root() { return 1; }; host_migrate_require_privilege "${SRC_DEST}/releases/old") 2>&1; echo "rc=$?")" 'rc=0'
mkdir -p "${HOST_MIGRATE_BACKUP_ROOT}"
: >"${HOST_MIGRATE_BACKUP_ROOT}/PENDING"
expect_match 'host_migrate_reconcile (non-root): a journaled migration is refused' \
  "$( (_hm_is_root() { return 1; }; host_migrate_reconcile) 2>&1; echo "rc=$?")" 'reconciling it is root-only.*rc=1'
rm -f "${HOST_MIGRATE_BACKUP_ROOT}/PENDING"

# --- log_level_default: LOG_LEVEL=info for a host set up without it ----------
HOST_MIGRATIONS=(log_level_default)
hm_lld_count() { grep -c '^LOG_LEVEL=' "${SRC_DEST}/.env" || true; }

# A .env with no LOG_LEVEL line gains LOG_LEVEL=info, through a journaled set.
hm_host lld-add
hm_env_before=$(cat "${SRC_DEST}/.env")
expect_eq 'log_level_default: needed when <dest>/.env has no LOG_LEVEL line' \
  "$(host_migrate_needed "${SRC_DEST}/releases/new")" 'log_level_default'
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
expect_eq 'log_level_default: appends LOG_LEVEL=info after every existing line, unchanged' \
  "$(cat "${SRC_DEST}/.env")" "${hm_env_before}"$'\n''LOG_LEVEL=info'
expect_eq 'log_level_default: the .env keeps its 0600 mode' "$(hm_mode "${SRC_DEST}/.env")" '600'
expect_eq 'log_level_default: the run is journaled under its name' \
  "${HOST_MIGRATE_PENDING}:$(cut -f2 "${HOST_MIGRATE_BACKUP_ROOT}/PENDING")" '1:log_level_default'
ln -sfn "${SRC_DEST}/releases/new" "${SRC_DEST}/current"
host_migrate_settle_pending 2>/dev/null
expect_eq 'log_level_default: once the release serves, the line is kept and the run committed' \
  "$(hm_lld_count):$(hm_pending)" '1:none'

# Idempotent: a second upgrade needs nothing, and a repeated apply adds nothing.
hm_env_after=$(cat "${SRC_DEST}/.env")
expect_eq 'log_level_default: not needed again once the line is there' \
  "$(host_migrate_needed "${SRC_DEST}/releases/new")" ''
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
host_migration_log_level_default_apply "${SRC_DEST}/releases/new" 2>/dev/null
expect_eq 'log_level_default: a rerun leaves the .env byte for byte and journals nothing' \
  "$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_after}" ]] && echo same):$(hm_lld_count):${HOST_MIGRATE_PENDING}:$(hm_pending)" 'same:1:0:none'

# An explicit value is never touched, debug included, however it is written.
for hm_lld_line in 'LOG_LEVEL=debug' 'LOG_LEVEL=warn' 'export LOG_LEVEL=debug' '  LOG_LEVEL = error' 'LOG_LEVEL='; do
  hm_host lld-keep
  printf 'FICUS_ENCRYPTION_KEY=k\n%s\nFICUS_SANDBOX_RUNTIME=host\n' "${hm_lld_line}" >"${SRC_DEST}/.env"
  hm_env_before=$(cat "${SRC_DEST}/.env")
  host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
  expect_eq "log_level_default: an existing '${hm_lld_line}' line is left untouched, nothing journaled" \
    "$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same):${HOST_MIGRATE_PENDING}:$(hm_pending)" 'same:0:none'
done
host_migration_log_level_default_apply "${SRC_DEST}/releases/new" 2>/dev/null
expect_eq 'log_level_default: apply on a .env that has a LOG_LEVEL line changes nothing' \
  "$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same)" 'same'

# A commented-out LOG_LEVEL is no assignment: the default is still added.
hm_host lld-comment
printf '# LOG_LEVEL=debug\nFICUS_SANDBOX_RUNTIME=host\n' >"${SRC_DEST}/.env"
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
expect_eq 'log_level_default: a commented-out LOG_LEVEL does not count as a value' \
  "$(cat "${SRC_DEST}/.env")" $'# LOG_LEVEL=debug\nFICUS_SANDBOX_RUNTIME=host\nLOG_LEVEL=info'
rm -f "${HOST_MIGRATE_BACKUP_ROOT}/PENDING"

# Rollback: a run whose release never serves puts the .env back without it.
hm_host lld-rollback
hm_env_before=$(cat "${SRC_DEST}/.env")
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
host_migrate_restore_pending 2>/dev/null
expect_eq 'log_level_default: a rolled-back run restores the .env byte for byte' \
  "$([[ $(cat "${SRC_DEST}/.env") == "${hm_env_before}" ]] && echo same):$(hm_lld_count):$(hm_pending)" 'same:0:none'

# A symlinked .env stays a symlink; its target gains the line.
hm_host lld-symlink
mv "${SRC_DEST}/.env" "${HM_H}/etc/core.env"
ln -s "${HM_H}/etc/core.env" "${SRC_DEST}/.env"
host_migrate "${SRC_DEST}/releases/new" 2>/dev/null
expect_eq 'log_level_default: a symlinked .env stays a symlink and its target gains the line' \
  "$([[ -L ${SRC_DEST}/.env ]] && echo link):$(grep -c '^LOG_LEVEL=info$' "${HM_H}/etc/core.env")" 'link:1'
rm -f "${HOST_MIGRATE_BACKUP_ROOT}/PENDING"

# No .env (a fresh host, setup renders it): nothing is needed.
hm_host lld-noenv
rm -f "${SRC_DEST}/.env"
expect_eq 'log_level_default: not needed when there is no <dest>/.env' \
  "$(host_migrate_needed "${SRC_DEST}/releases/new")" ''

# A non-root run does not need it, so it is never refused for it; the .env waits for a root run.
hm_host lld-nonroot
expect_eq 'log_level_default: not needed on a non-root run, which goes on unrefused' \
  "$( (_hm_is_root() { return 1; }; host_migrate_needed "${SRC_DEST}/releases/new"; host_migrate_require_privilege "${SRC_DEST}/releases/new") 2>&1; echo "rc=$?"):$(hm_lld_count)" 'rc=0:0'
HOST_MIGRATIONS=(testmark)
unset -f hm_lld_count

# The entry points refuse a host whose settings predate the Ficus naming in
# preflight, before they write anything (upgrade-host.sh, both modes' shared
# preflight; its --restore-host-backup path is root-only).
if yq_is_mikefarah; then
  hm_host entry
  printf '%s=old-secret\nFICUS_SANDBOX_RUNTIME=host\n' "${PFK}" >"${SRC_DEST}/.env"
  printf '{"ficusHostLayout":2}\n' >"${SRC_DEST}/releases/old/package.json"
  mkdir -p "${SRC_DEST}/.git"
  cat >"${HM}/entry.yaml" <<EOF
source:
  mode: git-https
  repo: https://example.invalid/core.git
  ref: main
  dest: ${SRC_DEST}
core:
  origin: https://acme.example.com
EOF
  hm_before=$(cat "${SRC_DEST}/.env")
  hm_rc=0
  hm_out=$(HOST_MIGRATE_BACKUP_ROOT="${HM_H}/entry-bk" bash "${SCRIPT_DIR}/upgrade-host.sh" --config "${HM}/entry.yaml" 2>&1) || hm_rc=$?
  expect_eq 'upgrade-host.sh: a pre-Ficus host is refused in preflight' "${hm_rc}" '1'
  expect_match 'upgrade-host.sh: ...naming the key' "${hm_out}" "predate the Ficus naming \\(found ${PFK}\\)"
  expect_not_match 'upgrade-host.sh: ...never the value' "${hm_out}" 'old-secret'
  expect_eq 'upgrade-host.sh: ...and writes nothing' \
    "$([[ $(cat "${SRC_DEST}/.env") == "${hm_before}" ]] && echo same):$([[ -e ${HM_H}/entry-bk/PENDING ]] && echo journaled || echo none)" 'same:none'
  expect_match 'upgrade-host.sh --restore-host-backup: root-only' \
    "$(bash "${SCRIPT_DIR}/upgrade-host.sh" --restore-host-backup "${HM}" 2>&1 || true)" \
    "$([[ ${EUID} -eq 0 ]] && echo 'is not a backup set|restoring' || echo 'root-only')"
else
  log_warn "mikefarah yq not on PATH — skipping the upgrade-host.sh preflight refusal case"
fi

eval "${HM_SAVED_AS_ROOT}"
eval "${HM_SAVED_IS_ROOT}"
FICUS_SYSTEMD_UNIT_DIR=${HM_SAVED_SYSTEMD_UNIT_DIR}
FICUS_MANAGED_ENV_PATH=${HM_SAVED_MANAGED_ENV_PATH}
BACKUP_ENV_TARGET=${HM_SAVED_BACKUP_ENV_TARGET}
BACKUP_SCRIPT_PATH=${HM_SAVED_BACKUP_SCRIPT_PATH}
unset HOST_MIGRATE_BACKUP_ROOT SRC_DEST RUN_USER BUN_BIN DB_MODE CORE_LAYOUT HM_H
HOST_MIGRATIONS=()
HOST_MIGRATE_PENDING=0 HOST_MIGRATE_BACKUP_SET='' HOST_MIGRATE_RELEASE='' HOST_MIGRATE_NAMES='' CFG_FILE=''
unset -f hm_mode hm_host hm_matches_manifest hm_pending \
  host_migration_testmark_needed host_migration_testmark_apply host_migration_testmark_absent
rm -rf "${HM}"

rm -f "${HI_OUT_FILE}"

# ------------------------------------------------ apt on a fresh VM
# apt_update / wait_for_first_boot_apt against stub apt-get, cloud-init and
# timeout (functions, so as_root is stubbed to call them directly). A fresh
# tenant VM's first provision died on "Could not get lock
# /var/lib/apt/lists/lock" because DPkg::Lock::Timeout does not cover the
# lists lock `apt-get update` takes.
APT_T=$(mktemp -d)
APT_SAVED_AS_ROOT=$(declare -f as_root)
as_root() { "$@"; }
# shellcheck disable=SC2329  # invoked through as_root
apt-get() {
  local n
  n=$(($(cat "${APT_T}/calls" 2>/dev/null || echo 0) + 1))
  echo "${n}" >"${APT_T}/calls"
  if ((n <= ${APT_STUB_LOCKED_CALLS:-0})); then
    echo 'E: Could not get lock /var/lib/apt/lists/lock. It is held by process 1328 (apt-get)'
    echo 'E: Unable to lock directory /var/lib/apt/lists/'
    return 100
  fi
  if [[ -n ${APT_STUB_OTHER_ERROR:-} ]]; then
    echo "E: ${APT_STUB_OTHER_ERROR}"
    return 100
  fi
  return 0
}
apt_calls() { cat "${APT_T}/calls" 2>/dev/null || echo 0; }

rm -f "${APT_T}/calls"
APT_STUB_LOCKED_CALLS=2 FICUS_APT_LOCK_RETRY_DELAY=0 apt_update 2>"${APT_T}/err" && rc=0 || rc=$?
expect_eq "apt_update: succeeds once the lists lock is released" "${rc}" 0
expect_eq "apt_update: retried while the lists lock was held" "$(apt_calls)" 3
expect_match "apt_update: logs each lock retry" "$(cat "${APT_T}/err")" 'apt lock held by another apt process.*\(2/60\)'

rm -f "${APT_T}/calls"
APT_STUB_LOCKED_CALLS=99 FICUS_APT_LOCK_RETRY_DELAY=0 FICUS_APT_LOCK_RETRY_ATTEMPTS=4 apt_update 2>"${APT_T}/err" && rc=0 || rc=$?
expect_eq "apt_update: a lock that never frees returns apt's status" "${rc}" 100
expect_eq "apt_update: gives up after the attempt bound" "$(apt_calls)" 4
expect_match "apt_update: final lock error is shown" "$(cat "${APT_T}/err")" 'Could not get lock /var/lib/apt/lists/lock'

rm -f "${APT_T}/calls"
APT_STUB_OTHER_ERROR='Failed to fetch https://example.invalid/dists/noble/InRelease 404' FICUS_APT_LOCK_RETRY_DELAY=0 apt_update 2>"${APT_T}/err" && rc=0 || rc=$?
expect_eq "apt_update: a non-lock failure is not retried (status)" "${rc}" 100
expect_eq "apt_update: a non-lock failure is not retried (calls)" "$(apt_calls)" 1
expect_match "apt_update: a non-lock failure shows apt's error" "$(cat "${APT_T}/err")" 'Failed to fetch'

# wait_for_first_boot_apt: waits through cloud-init, and never fails setup.
# shellcheck disable=SC2329  # invoked through as_root
timeout() { echo "$1" >"${APT_T}/timeout_secs"; shift; "$@"; }
# shellcheck disable=SC2329  # invoked through as_root / timeout
cloud-init() { echo "$*" >"${APT_T}/cloud_init_args"; return "${CLOUD_INIT_STUB_STATUS:-0}"; }
wait_for_first_boot_apt 2>"${APT_T}/err" && rc=0 || rc=$?
expect_eq "wait_for_first_boot_apt: waits with cloud-init status --wait" "$(cat "${APT_T}/cloud_init_args")" 'status --wait'
expect_eq "wait_for_first_boot_apt: bounded by 300s by default" "$(cat "${APT_T}/timeout_secs")" 300
expect_eq "wait_for_first_boot_apt: success returns 0" "${rc}" 0
CLOUD_INIT_STUB_STATUS=124 wait_for_first_boot_apt 2>"${APT_T}/err" && rc=0 || rc=$?
expect_eq "wait_for_first_boot_apt: a timed-out wait does not fail setup" "${rc}" 0
expect_match "wait_for_first_boot_apt: a timed-out wait warns" "$(cat "${APT_T}/err")" 'cloud-init still running after 300s'
CLOUD_INIT_STUB_STATUS=2 wait_for_first_boot_apt 2>"${APT_T}/err" && rc=0 || rc=$?
expect_eq "wait_for_first_boot_apt: a cloud-init error does not fail setup" "${rc}" 0
expect_match "wait_for_first_boot_apt: a cloud-init error warns" "$(cat "${APT_T}/err")" 'exited 2'
unset -f cloud-init
rm -f "${APT_T}/cloud_init_args"
wait_for_first_boot_apt 2>"${APT_T}/err" && rc=0 || rc=$?
expect_eq "wait_for_first_boot_apt: no cloud-init is a no-op" "${rc}:$([[ -e ${APT_T}/cloud_init_args ]] && echo ran || echo skipped)" '0:skipped'

unset -f apt-get apt_calls timeout
eval "${APT_SAVED_AS_ROOT}"
rm -rf "${APT_T}"

# ------------------------------------------------ one apt pass per host
# host_missing_packages / install_host_packages with `have` answering from a
# list of installed commands, and every host-changing call recorded.
OAP_T=$(mktemp -d)
oap_have() { [[ " ${OAP_INSTALLED:-} " == *" $1 "* ]]; }
oap_missing() { # INSTALLED FAIL2BAN DB_MODE POOL CADDY
  (
    OAP_INSTALLED=$1
    have() { oap_have "$@"; }
    host_missing_packages "${@:2}" | tr '\n' ' '
  )
}
expect_eq 'host_missing_packages: a fresh tenant (external db, pooler, caddy, fail2ban)' \
  "$(oap_missing '' true external true true)" 'fail2ban postgresql-client pgbouncer caddy '
expect_eq 'host_missing_packages: a self-hosted default (container db, nothing else)' \
  "$(oap_missing '' false container false false)" 'docker.io '
expect_eq 'host_missing_packages: pgbouncer only with external mode and pooling on' \
  "$(oap_missing '' false container true false)$(oap_missing '' false external false false)" 'docker.io postgresql-client '
expect_eq 'host_missing_packages: everything present is nothing to install' \
  "$(oap_missing 'fail2ban-client pg_dump pgbouncer caddy' true external true true)" ''
expect_eq 'host_missing_packages: only what is missing' \
  "$(oap_missing 'fail2ban-client pg_dump' true external true true)" 'pgbouncer caddy '

oap_run() { # INSTALLED FAIL2BAN DB_MODE POOL CADDY — prints every recorded call
  : >"${OAP_T}/log"
  (
    OAP_INSTALLED=$1
    have() { oap_have "$@"; }
    as_root() { printf 'as_root %s\n' "$*" >>"${OAP_T}/log"; }
    apt_update() { echo apt_update >>"${OAP_T}/log"; }
    pgdg_apt_source_install() { echo pgdg_apt_source_install >>"${OAP_T}/log"; }
    caddy_apt_source_install() { echo caddy_apt_source_install >>"${OAP_T}/log"; }
    log_info() { :; }
    install_host_packages "${@:2}"
  )
  cat "${OAP_T}/log"
}
expect_eq 'install_host_packages: a fresh tenant gets both sources, ONE update and ONE install' \
  "$(oap_run '' true external true true)" 'pgdg_apt_source_install
caddy_apt_source_install
apt_update
as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq fail2ban postgresql-client pgbouncer caddy
as_root systemctl disable --now pgbouncer.service'
expect_eq 'install_host_packages: distro-only packages register no third-party source' \
  "$(oap_run '' true container false false)" 'apt_update
as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq fail2ban docker.io'
expect_eq 'install_host_packages: a re-run with everything present makes no apt call' \
  "$(oap_run 'fail2ban-client pg_dump pgbouncer caddy' true external true true)" ''
expect_eq 'install_host_packages: an apt failure stops setup' \
  "$(bash -c 'set -euo pipefail; source "$1"; have() { return 1; }; as_root() { return 100; }; apt_update() { :; }; pgdg_apt_source_install() { :; }; log_info() { :; }; install_host_packages false external false false; echo unreachable' _ "${SCRIPT_DIR}/lib.sh" 2>/dev/null; echo "rc=$?")" 'rc=100'

# The source registrations: fetched to temp files, refused when empty, and
# only then installed.
oap_source() { # FUNCTION CURL_MODE(ok|empty|fail) — prints recorded calls; rc last
  local rc=0
  : >"${OAP_T}/log"
  (
    OAP_CURL=$2
    curl() {
      local out='' a prev=''
      for a in "$@"; do
        [[ ${prev} == -o ]] && out=$a
        prev=$a
      done
      echo "curl ${*: -1}" >>"${OAP_T}/log"
      case ${OAP_CURL} in
        ok) echo 'key-or-list' >"${out}" ;;
        empty) : >"${out}" ;;
        fail) return 22 ;;
      esac
    }
    as_root() { printf 'as_root %s\n' "$*" >>"${OAP_T}/log"; }
    install_rendered() { printf 'install_rendered %s\n' "$*" >>"${OAP_T}/log"; }
    sleep() { printf 'sleep %s\n' "$*" >>"${OAP_T}/log"; }
    "$1"
  ) 2>"${OAP_T}/err" || rc=$?
  cat "${OAP_T}/log"
  echo "rc=${rc}"
}
oap_out=$(oap_source pgdg_apt_source_install ok)
expect_match 'pgdg_apt_source_install: fetches the PGDG key' "${oap_out}" 'curl https://www\.postgresql\.org/media/keys/ACCC4CF8\.asc'
expect_match 'pgdg_apt_source_install: installs the key it fetched' "${oap_out}" 'as_root install -m 0644 [^ ]+ /usr/share/postgresql-common/pgdg/apt\.postgresql\.org\.asc'
expect_match 'pgdg_apt_source_install: writes the signed-by source list' "${oap_out}" 'install_rendered 0644 root root /etc/apt/sources\.list\.d/pgdg\.list printf deb \[signed-by=/usr/share/postgresql-common/pgdg/apt\.postgresql\.org\.asc\]'
expect_not_match 'pgdg_apt_source_install: never runs apt itself (the caller updates once)' "${oap_out}" 'apt-get|apt_update'
oap_out=$(oap_source pgdg_apt_source_install empty)
expect_eq 'pgdg_apt_source_install: an empty key installs nothing' "${oap_out}" 'curl https://www.postgresql.org/media/keys/ACCC4CF8.asc
rc=1'
expect_match 'pgdg_apt_source_install: ...and says why' "$(cat "${OAP_T}/err")" 'PGDG: .* returned an empty file'
oap_out=$(oap_source caddy_apt_source_install ok)
expect_match 'caddy_apt_source_install: dearmors the cloudsmith key into its own keyring' "${oap_out}" 'as_root gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring\.gpg'
expect_match 'caddy_apt_source_install: installs the fetched list' "${oap_out}" 'as_root install -m 0644 [^ ]+ /etc/apt/sources\.list\.d/caddy-stable\.list'
expect_match 'caddy_apt_source_install: fetches debian.deb.txt (debian.txt 404s)' "${oap_out}" 'curl https://dl\.cloudsmith\.io/public/caddy/stable/debian\.deb\.txt'
oap_out=$(oap_source caddy_apt_source_install fail)
expect_eq 'caddy_apt_source_install: a failed fetch is retried, then installs nothing' "${oap_out}" 'curl https://dl.cloudsmith.io/public/caddy/stable/gpg.key
sleep 2
curl https://dl.cloudsmith.io/public/caddy/stable/gpg.key
sleep 4
curl https://dl.cloudsmith.io/public/caddy/stable/gpg.key
rc=1'
expect_match 'caddy_apt_source_install: ...and names the URL' "$(cat "${OAP_T}/err")" 'caddy: the cloudsmith signing key: could not fetch https://dl\.cloudsmith\.io/public/caddy/stable/gpg\.key after 3 attempts'
oap_out=$(oap_source caddy_apt_source_install empty)
expect_not_match 'caddy_apt_source_install: an empty key or list installs nothing' "${oap_out}" 'as_root'

# install_caddy (shared with the control-plane setup) keeps its own two-update
# sequence and simply skips when the one pass already installed caddy.
oap_caddy=$( (
  have() { [[ $1 == caddy ]] && [[ ${OAP_HAVE_CADDY:-0} == 1 ]]; }
  as_root() { printf 'as_root %s\n' "$*"; }
  apt_update() { echo apt_update; }
  caddy_apt_source_install() { echo caddy_apt_source_install; }
  log_info() { :; }
  install_caddy
))
expect_eq 'install_caddy: unchanged sequence on its own' "${oap_caddy}" 'apt_update
as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl
caddy_apt_source_install
apt_update
as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq caddy'
expect_eq 'install_caddy: skips when caddy is present' \
  "$( (OAP_HAVE_CADDY=1; have() { [[ $1 == caddy ]]; }; apt_update() { echo apt_update; }; install_caddy))" ''

# setup-host.sh phase_preflight: the pass runs after every config check (so a
# bad config installs nothing) and before the per-feature steps it feeds.
oap_pf=$(sed -n '/^phase_preflight() {/,/^}/p' "${SCRIPT_DIR}/setup-host.sh")
expect_eq 'phase_preflight: one install_host_packages call with the four settings' \
  "$(grep -c 'install_host_packages "\${FAIL2BAN_ON}" "\${DB_MODE}" "\${POOL_ENABLED}" "\${CADDY_ENABLE}"' <<<"${oap_pf}")" 1
expect_eq 'phase_preflight: the pass comes after the config checks and before the per-feature steps' \
  "$(awk '/CADDY_KEY_PATH\} \]\] \|\| die/{k=NR} /DB_CA_PATH\} \]\] \|\| die/{c=NR} /^  install_host_packages /{p=NR} /^    ensure_fail2ban /{f=NR} /^      pgdg_apt_source_install$/{g=NR} END{print (k && c && p > k && p > c && f > p && g > p) ? "ordered" : "misordered"}' <<<"${oap_pf}")" ordered
expect_match 'phase_preflight: pg_dump is verified even when the pass installed it' \
  "${oap_pf}" '    fi'$'\n''    require_cmd pg_dump'
rm -rf "${OAP_T}"

# ------------------------------------------ bounded apt key / source fetches
# fetch_apt_source_file with the REAL curl against a local stub server (never
# the internet): /ok answers, /flaky answers 503 once and then the file,
# /down always answers 503, and /stall accepts the request and never replies.
# The per-attempt cap is lowered to 1 s so the stall case runs in about 3 s,
# and sleep is stubbed so the backoff is recorded rather than waited out.
expect_eq 'fetch_apt_source_file: worst case stays bounded (attempts x cap + backoff <= 40 s)' \
  "$((APT_FETCH_ATTEMPTS * APT_FETCH_MAX_TIME_SECS + APT_FETCH_BACKOFF_SECS * ((1 << (APT_FETCH_ATTEMPTS - 1)) - 1)))" 36
expect_eq 'fetch_apt_source_file: a small bounded number of attempts' "${APT_FETCH_ATTEMPTS}" 3

AFS_SKIP=''
for afs_cmd in python3 curl timeout; do
  have "${afs_cmd}" || AFS_SKIP=${AFS_SKIP:-"${afs_cmd}"}
done
if [[ -n ${AFS_SKIP} ]]; then
  printf 'SKIP: the bounded apt fetch tests did not run — %s not available\n' "${AFS_SKIP}" >&2
  if [[ $(uname -s) == Linux ]]; then
    FAIL=$((FAIL + 1))
    log_error "FAIL: the bounded apt fetch tests must run on Linux — ${AFS_SKIP} not available"
  fi
else
  AFS_T=$(mktemp -d)
  cat >"${AFS_T}/server.py" <<'PY'
import http.server, os, sys, time

hits = {}

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        n = hits[self.path] = hits.get(self.path, 0) + 1
        if self.path == '/stall':
            time.sleep(60)
            return
        if self.path == '/down' or (self.path == '/flaky' and n == 1):
            self.send_response(503)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        body = b'-----BEGIN PGP PUBLIC KEY BLOCK-----\nfixture\n'
        self.send_response(200)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
server.daemon_threads = True
with open(sys.argv[1] + '.tmp', 'w') as f:
    f.write(str(server.server_address[1]))
os.rename(sys.argv[1] + '.tmp', sys.argv[1])
server.serve_forever()
PY
  # Bounded even if this runner dies before the kill below.
  timeout 120 python3 "${AFS_T}/server.py" "${AFS_T}/port" &
  AFS_PID=$!
  for _ in $(seq 50); do
    [[ -s ${AFS_T}/port ]] && break
    command sleep 0.1
  done
  AFS_PORT=$(cat "${AFS_T}/port" 2>/dev/null || true)
  afs_fetch() { # PATH — prints rc, the recorded backoff and the fetched file
    local rc=0
    rm -f "${AFS_T}/dest"
    : >"${AFS_T}/sleeps"
    (
      sleep() { printf 'sleep %s\n' "$*" >>"${AFS_T}/sleeps"; }
      APT_FETCH_MAX_TIME_SECS=1
      fetch_apt_source_file "http://127.0.0.1:${AFS_PORT}$1" "${AFS_T}/dest" 'fixture key'
    ) >/dev/null 2>"${AFS_T}/err" || rc=$?
    echo "rc=${rc}"
    tr '\n' ' ' <"${AFS_T}/sleeps"
    echo
    cat "${AFS_T}/dest" 2>/dev/null || true
  }
  expect_match 'fetch_apt_source_file: the local stub server started' "${AFS_PORT}" '^[0-9]+$'

  expect_eq 'fetch_apt_source_file: success on the first attempt, no backoff' "$(afs_fetch /ok)" 'rc=0

-----BEGIN PGP PUBLIC KEY BLOCK-----
fixture'
  expect_eq 'fetch_apt_source_file: ...and no retry warning' "$(grep -c 'retrying' "${AFS_T}/err" || true)" 0

  expect_eq 'fetch_apt_source_file: a transient failure is retried, then succeeds' "$(afs_fetch /flaky)" 'rc=0
sleep 2 
-----BEGIN PGP PUBLIC KEY BLOCK-----
fixture'
  expect_match 'fetch_apt_source_file: ...and warns about the failed attempt' "$(cat "${AFS_T}/err")" \
    "fixture key: fetching http://127\\.0\\.0\\.1:${AFS_PORT}/flaky failed \\(attempt 1/3, curl exit 22\\); retrying in 2s"

  afs_start=${SECONDS}
  afs_out=$(afs_fetch /stall)
  afs_elapsed=$((SECONDS - afs_start))
  expect_eq 'fetch_apt_source_file: a stalled server hits the timeout on every attempt' "${afs_out}" 'rc=1
sleep 2 sleep 4 '
  expect_match 'fetch_apt_source_file: ...says it timed out, naming the URL' "$(cat "${AFS_T}/err")" \
    "fixture key: could not fetch http://127\\.0\\.0\\.1:${AFS_PORT}/stall after 3 attempts \\(last: curl exit 28, timed out\\)"
  expect_eq 'fetch_apt_source_file: ...within the per-attempt cap (3 x 1 s, under 10 s)' "$((afs_elapsed < 10))" 1

  expect_eq 'fetch_apt_source_file: exhaustion fails closed with no file' "$(afs_fetch /down)" 'rc=1
sleep 2 sleep 4 '
  expect_match 'fetch_apt_source_file: ...with a clear error naming the URL' "$(cat "${AFS_T}/err")" \
    "error.*fixture key: could not fetch http://127\\.0\\.0\\.1:${AFS_PORT}/down after 3 attempts \\(last: curl exit 22\\) — nothing was installed from it"
  expect_eq 'fetch_apt_source_file: ...after warning about each retried attempt' "$(grep -c 'retrying in' "${AFS_T}/err" || true)" 2

  kill "${AFS_PID}" 2>/dev/null || true
  wait "${AFS_PID}" 2>/dev/null || true
  rm -rf "${AFS_T}"
fi

printf '\n%d passed, %d failed\n' "${PASS}" "${FAIL}"
[[ ${FAIL} -eq 0 ]]
