#!/usr/bin/env bash
# `git fetch "$@"` with the three attempts actions/checkout gives its own fetch.
#
# The workflows set GIT_HTTP_LOW_SPEED_LIMIT and GIT_HTTP_LOW_SPEED_TIME, so a
# stalled transfer fails here instead of hanging until the job limit. This
# repeats a download only; never wrap a test in it.
set -uo pipefail

attempts=3
for ((attempt = 1; ; attempt++)); do
  git fetch "$@" && exit 0
  status=$?
  ((attempt < attempts)) || exit "$status"
  echo "git fetch failed (exit ${status}, attempt ${attempt} of ${attempts}); trying again" >&2
  sleep "${FETCH_RETRY_DELAY_SECONDS:-10}"
done
