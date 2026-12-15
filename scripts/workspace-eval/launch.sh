#!/bin/sh
# Only non-secret launch settings are passed to Bun. Never add an API key here.
set -eu
[ "$#" -eq 1 ] || { [ "$#" -eq 2 ] && [ "$2" = "--verify" ]; } || exit 2
ulimit -c 0
exec env -i PATH="$PATH" PORT="${PORT:?A verified local port is required}" \
  FICUS_APP_BASE_PATH="${FICUS_APP_BASE_PATH:?A dedicated private Ficus app origin is required}" \
  bun --no-env-file --no-install "$(dirname "$0")/server.ts" "$@"
