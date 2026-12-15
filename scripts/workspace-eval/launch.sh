#!/bin/sh
# Only non-secret launch settings are passed to Bun. Never add an API key here.
set -eu
[ "$#" -eq 1 ] || { [ "$#" -eq 2 ] && [ "$2" = "--verify" ]; } || exit 2
ulimit -c 0
exec env -i PATH="$PATH" PORT="${PORT:?Ficus must assign a port}" \
  FICUS_APP_BASE_PATH="${FICUS_APP_BASE_PATH:?Ficus must assign the app mount}" \
  bun --no-env-file --no-install "$(dirname "$0")/server.ts" "$@"
