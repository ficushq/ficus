---
name: view-system-logs
description: 'View Ficus server system logs (API and worker) via the CLI. Requires the system:logs permission scope. Use when diagnosing server-side errors, worker failures, or runtime behavior.'
required-permission: system:logs
---

# View System Logs

## When to Use

Use this skill to inspect Ficus's own server logs — the API (core) process and
the worker process — when diagnosing server-side errors, failed background
jobs, webhook delivery issues, or unexpected runtime behavior. This skill only
appears for agents that hold the `system:logs` permission scope.

## CLI Usage

Stream system logs with `ficus system logs`:

```bash
ficus system logs                              # all components, follow live, last 500 lines
ficus system logs -c api                       # API/core logs only
ficus system logs -c worker                    # worker logs only
ficus system logs -c all -t 1000               # last 1000 lines, all components
ficus system logs --no-follow                  # one-shot tail, then exit
ficus system logs -c api -t 200 --no-follow    # snapshot of last 200 API lines
```

Search a time range when the newest lines do not reach back far enough, for
example to count how often something happened today:

```bash
ficus system logs -c api --since 24h --grep 'pool.*(freeze|stall)'
ficus system logs --since 2026-12-25T08:00Z --until 2026-12-25T09:00Z -t 5000
```

## Options

- `-c, --component <component>` — `api`, `worker`, or `all` (default: `all`).
- `-t, --tail <n>` — number of recent lines to load first (default: `500`,
  clamped server-side to a maximum of `5000`).
- `-f, --follow` — follow live logs (default: on).
- `--no-follow` — disable following; print the tail and exit.
- `--since <time>`, `--until <time>` — search this range and exit. A duration
  ago (`30m`, `24h`, `7d`) or an ISO time, UTC unless it names a zone. Without
  `--since`, the last 24 hours are searched.
- `--grep <pattern>` — only lines that match this extended regular expression
  (`grep -E`, case-sensitive). No back-references or `{3}` repeat counts.

## Reading a Search Result

The range is filtered on the server before `--tail` applies. The summary on
stderr gives the number of matching lines, so take counts from it, not from
the printed lines, and do not discard stderr.

- `OUTPUT CUT OFF`: not all matches are shown; the count is still complete.
- `SEARCH INCOMPLETE`: the time limit ended the search and the count is too
  low. Search a shorter range.
- "The log lines read run from … to …": if this starts well after `--since`,
  the log may not go back that far. Do not report the count as covering the
  whole range.

Limits: 7 days per search, 45 seconds, 4 MB of output, and one search at a
time; wait for a running one instead of retrying. The pm2 log provider cannot
search and says so.

## Output

Binary frames carry raw log chunks written straight to stdout; JSON control
frames report `{ type: 'info' | 'error', message }`. On a non-follow tail the
stream closes with an `info: Tail complete` message.

## When It Fails

The CLI explains a failed connection instead of printing a bare connection
error: `HTTP 401` means the credentials were rejected, `HTTP 403` means this
identity lacks `system:logs`, a 5xx is a server or proxy failure, "may not
forward WebSocket upgrades" means a proxy is dropping the upgrade, and
"unreachable" names the API address it tried. Report the reason as given; do
not retry a 401 or 403.

`ficus system logs` does not work in a background monitor, whose token is
read-only: it fails there with `HTTP 401`. Run it from your own shell, and use
`--since` to cover the time you were not watching.

## How Access Is Granted

This skill is gated by `system:logs`. An admin grants it to a specific agent
with:

```bash
ficus agent scope grant <agent-id-or-name> system:logs
```

Once granted, the skill appears in that agent's available skills automatically
on its next session after the normal skill cache refresh.

## Reference

- Endpoint: `GET /ws/system/logs` (WebSocket; query params: `component`,
  `tailLines`, `follow`, `since`, `until`, `grep`).
- Server-side handler: `apps/core/src/services/ws/system-logs.ts`.
- Only the logical components `api`, `worker`, and `all` are accepted; concrete
  log file paths are resolved server-side and never exposed.
