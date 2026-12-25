# System log providers

`ficus system logs -c api -t 100 --no-follow` requires `system:logs`. The initial control frame reports only the selected provider and target kinds; deployment targets remain server-side.

| Provider  | Required configuration                                                                      | Access / behavior                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pm2`     | `FICUS_PM2_API_NAME`, `FICUS_PM2_WORKER_NAME` (default `ficus-api`, `ficus-worker`)         | Requires `pm2`; it is the only verified fallback when no provider is configured.                                                                           |
| `systemd` | `FICUS_SYSTEMD_API_UNIT`, `FICUS_SYSTEMD_WORKER_UNIT` (default `ficus-api`, `ficus-worker`) | Requires `journalctl`; the Core user needs journal access to both units. Setup-generated installs select this provider.                                    |
| `docker`  | `FICUS_DOCKER_API_CONTAINER`, `FICUS_DOCKER_WORKER_CONTAINER`                               | Requires Docker CLI/daemon access. `docker-compose.core.yml` uses deterministic names. Socket access is effectively host-root, including read-only mounts. |
| `k8s`     | `FICUS_SYSTEM_LOG_K8S_NAMESPACE`; optional selector/container mappings                      | Requires the dedicated core-namespace `pods:list` and `pods/log:get` role. Matching replicas are snapshotted; reconnect to include later replicas.         |
| `file`    | Absolute `FICUS_LOG_FILE_API`, `FICUS_LOG_FILE_WORKER`                                      | Requires readable files; `tail -F` follows rotation. Missing paths fail rather than falling back.                                                          |

`ficus system logs` without a search option returns the newest `--tail` lines per component, at most 5,000. On a busy instance that is only minutes; search a time range to look further back.

Native local launchd and systemd-user installs intentionally set `FICUS_SYSTEM_LOG_PROVIDER=file` and point both component targets at `~/.ficus/logs/ficus[-<label>]-api.log` and `~/.ficus/logs/ficus[-<label>]-worker.log`; each supervisor sends stdout and stderr to the same private component file. Hosted systemd installs remain journal-backed.

There is no auto-detection beyond the pm2 fallback: a systemd install shows "unavailable" until `FICUS_SYSTEM_LOG_PROVIDER=systemd` is present in the service environment. The setup toolkit writes it into the generated `.env`; installs created before that line existed add it to `<dest>/.env` manually and restart `ficus-api`/`ficus-worker`.

For a fresh Compose deployment, run `docker compose -f docker-compose.core.yml up -d`. It supports one deterministic API and worker container; use the file provider where Docker socket access is not acceptable.

To upgrade, switch to the same or a compatible newer Core checkout and use the
same Compose project name and environment as the existing install. Rebuild and
start the project explicitly:

```bash
docker compose -f docker-compose.core.yml up -d --build
```

Compose rebuilds the API and worker images from that checkout and recreates
containers whose images changed. Plain `up -d` can reuse both older images.
Keep the existing `postgres-data` and `core-data` volumes. Check the published
API `/ready` and the worker's health status before calling the upgrade ready.

The database image builds pgvector for PostgreSQL 16 Alpine. First boot builds
the image and Core creates the extension through its normal migration. An
existing PostgreSQL 16 Alpine install keeps its `postgres-data` volume and data
when Compose replaces the database container; no major or distribution change
is involved. Do not delete the existing volume to add the extension.

The published API port exposes `/health` for liveness and `/ready` for completed
startup. The worker checks its own `/ready` endpoint inside the container; its
port is not published on the host.

The current Compose file names those containers `ficus-api` and `ficus-worker`.
If an existing Compose project still runs `tau-api` and `tau-worker`, stop and
remove only that project's old API and worker containers before starting the
new definitions; otherwise the old API may retain port 3000. Keep the
PostgreSQL and Core data volumes. Do not use `down --volumes` for this change.

## Searching a time range

```bash
ficus system logs -c api --since 24h --grep 'pool.*(freeze|stall)'
ficus system logs --since 2026-12-25T08:00Z --until 2026-12-25T09:00Z -t 5000
```

`--since`, `--until` and `--grep` are query parameters (`since`, `until`, `grep`) of the same `GET /ws/system/logs` request, with the same `system:logs` permission. They need `follow=false`; the CLI sets it. The server reads the whole range, filters it, and only then applies the line limit, so the newest `--tail` matching lines are returned together with the number of all lines that matched. The code is in `apps/core/src/services/system-logs/search.ts`.

- **Times** are a duration before now (`90s`, `30m`, `24h`, `7d`) or an ISO time. An ISO time without a zone is UTC, like the timestamps in the logs. The server resolves them against its own clock. Without `--since`, the 24 hours before the end are searched.
- **The pattern** is an extended regular expression (`grep -E`), case-sensitive and matched per line. A separate `grep` process receives it as one argument; no shell is involved, and a slow pattern cannot block the API. Back-references and repeat counts such as `{3}` are refused, because they can take very long or use a lot of memory.
- **The summary** goes to stderr and is the part to read first. It gives the number of matching lines per component, says `OUTPUT CUT OFF` when not all of them are shown and `SEARCH INCOMPLETE` when the time limit ended the search, and names the first and last timestamps that were read. When the first one is later than `--since`, either nothing was logged before it or the log does not go back that far.

| Limit              | Value                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------ |
| Time range         | 7 days wide, at any age                                                                    |
| Duration           | 45 seconds. The range is read oldest first, so the newest part is missing when it runs out |
| Output             | `--tail` lines per component (at most 5,000), and 4 MB in total                            |
| Line length        | 64 KB; longer lines end with `[line cut]`                                                  |
| Searches at a time | One per caller and API process; a second one is refused, not queued                        |
| Pattern length     | 256 characters                                                                             |

A search does not use the database. It ends, with every process it started, when the caller disconnects. The lines are the ones a tail shows: Core's logger redacts secrets before it writes them. The pattern is never written to the log, where it could expose a secret and would match the next search for it.

| Provider  | How the range is read                                                                                                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `systemd` | `journalctl --since --until`. Retention is the journal's.                                                                                                                                           |
| `file`    | By the timestamp at the start of each line; lines without one (stack traces) belong to the line above. It needs `LOG_TIMESTAMPS` left on, and does not read rotated files, only the configured one. |
| `docker`  | `docker logs --since --until`, with the container's stdout and stderr. The order between the two is approximate.                                                                                    |
| `k8s`     | The pod log API from the start time; the end is applied by Core. It returns only what the kubelet still holds for the current container, not earlier restarts.                                      |
| `pm2`     | Not supported; the command says so. PM2 can only show the newest lines.                                                                                                                             |

An older server ignores the search parameters. The CLI notices that the server did not confirm the search and fails, instead of printing the newest lines as if they were the result.

## CLI connection failures

The CLI streams over `GET /ws/system/logs`. Bun's WebSocket client only reports a rejected handshake as "Expected 101 status code", so when the socket fails before it opens, `ficus system logs` repeats the request once as a plain GET with the same URL and credentials (no upgrade, no redirects followed, 10-second limit) and reports what it learns:

| Answer to the plain GET             | Reported reason                                                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| HTTP 401                            | The server did not accept the credentials; sign in again or check `FICUS_TOKEN`.                                     |
| HTTP 403                            | The identity lacks `system:logs`; an admin grants it to an agent with `ficus agent scope grant <agent> system:logs`. |
| HTTP 5xx                            | The API or a proxy in front of it failed; the status, and any reason the body adds, are shown.                       |
| HTTP 3xx                            | The API URL redirects; set `FICUS_API_URL` to the final address.                                                     |
| Any other status (Core answers 404) | Credentials and `system:logs` passed, so something between the CLI and Core does not forward WebSocket upgrades.     |
| No answer or no connection          | The API at `FICUS_API_URL` is unreachable (with the error code) or did not answer in time.                           |

A stream that opens and then closes with a code other than 1000 is reported with its close code, reason, and the server's last error frame. The credential never appears in these messages.

Agent shells reach Core through the box's reverse tunnel at `http://127.0.0.1:50080`, which is a TCP forward and carries the upgrade unchanged. Default manager and worker roles do not include `system:logs`, so an agent sees the 403 reason until an admin grants the scope.

## Credentials

Query bearer tokens remain compatibility-only. First-party CLI connections send an Authorization header; browsers use a single-use ticket or HttpOnly session cookie. Use TLS and ensure proxy logs redact `token` and `ticket`.

## Web viewer

Settings → Logs (`system:logs`) shows the same stream in the browser. Connection stays manual: nothing streams until Connect. The pane fills the rest of the page and **Full screen** opens it in a window-sized dialog; Escape or **Exit full screen** returns to the page without reconnecting.

- **Wrap lines** (remembered per browser) wraps long lines with a hanging indent; turned off, each entry stays on one row and the pane scrolls sideways.
- The `[api]` and `[worker]` prefixes have their own colors and timestamps are dimmed. Errors and warnings get a red or amber bar: the dominant ANSI color when the log is colored, otherwise a guess from the text (an `error:`/`Error:`/`Failed` style start, an upper-case `ERROR`/`WARN`, a `level=` field, a stack frame or an HTTP 5xx). Production logs usually carry no level, so treat the bars as a reading aid, not a filter.
- New lines keep the pane at the bottom. Scrolling up pauses that; **Jump to latest** shows how many lines arrived meanwhile and resumes.
- Search highlights every case-insensitive match. Enter starts from the newest match and walks back, Shift+Enter and **Next** walk forward, **Previous** walks back; the active match is scrolled into view and pauses following.
- The browser keeps the newest 10,000 lines.
