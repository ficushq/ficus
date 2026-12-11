#!/usr/bin/env bash
# Installed outside release trees. A stale unit or a rollback is not allowed
# to read an incompatible schema just because the services were restarted.
set -euo pipefail
record=$1
run_root=$2
refuse() { printf '%s\n' 'Core start refused: the release does not match the durable work stream schema contract.' >&2; exit 1; }

[[ -f ${record} && ! -L ${record} && -f ${run_root}/artifact.json ]] || refuse
mode=$(stat -c '%a' -- "${record}") || refuse
owner=$(stat -c '%u' -- "${record}") || refuse
[[ ${mode} =~ ^[0-7]{3,4}$ && ${owner} -eq 0 && $(( 8#${mode} & 022 )) -eq 0 ]] || refuse
jq -e --slurpfile candidate "${run_root}/artifact.json" '
  .schemaVersion == 1 and
  .contract == "work-stream-assignees-v1" and
  (.phase == "reopened" or .phase == "active") and
  ($candidate[0].schemaContract == .contract) and
  (.artifact.sha | test("^[a-f0-9]{40}$")) and
  (.artifact.digest | test("^sha256:[a-f0-9]{64}$")) and
  .artifact.sha == $candidate[0].commit and .artifact.digest == $candidate[0].digest' <"${record}" >/dev/null || refuse
