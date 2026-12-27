# Database

## Overview

Ficus uses **PostgreSQL** with the **pgvector** extension for vector similarity search. The ORM layer is [Drizzle ORM](https://orm.drizzle.team/), which provides type-safe schema definitions, query building, and migration management.

## Connection

All database connections are centralized in `apps/core/src/db/connection.ts`.

The API and worker each default to a four-connection query pool. Runtime operations
that need dedicated connections share a two-connection gate per process: transactions
that hold locks across pool work, memory writes, VM setup, toolchain reconciliation,
and integration authorization. VM setups and toolchain reconciles last minutes, so all
of them in a process share **one** connection (`db/advisory-session.ts`): a session can
hold any number of advisory locks, and slow boxes never use up the gate. The others queue before opening a connection and release
the slot only after closing it. A fresh `max: 1` pool per request does not bound the
number of connections across concurrent requests.

The worker also owns one long-lived admission-liveness connection. The default runtime
budget is therefore 13 connections across API and worker, leaving three under the
hosted role limit of 16 for builds, updates, and operator work. Custom pool sizes,
extra API/worker processes, and rolling process overlap need a corresponding database
connection budget. Migrations, the update run-lock and the CLI build lock also take
a gate slot while they run. A pooled host (next section) changes the budget to ~11
peak and ~1–2 steady.

### One connection per transaction

Work inside a `db.transaction` must use that transaction. If it asks the pool for a second
connection (an entity static such as `Agent.find`, `hasPermission` without its executor, a nested
`db.transaction`), it holds one connection while it waits for another. A few of those at once, or one
that holds a lock the others wait for, freeze the pool, and Postgres does not see a deadlock.

- Pass the transaction down. Callbacks that run inside a transaction must take it as an argument.
- Or do the work before the transaction opens or after it commits.
- Use `withDedicatedDbTransaction` when a lock must be held across work that needs the pool.

`db/pool-activity.ts` checks this through the async context. In tests such a query is refused, and the
test fails even when the code swallowed the error. In a running instance the query still runs, and the
place is logged once. Work a transaction starts without awaiting it counts too while the
transaction is open: start it after the commit.

### When the pool stops answering

A watchdog sends `select 1` through the main pool every 10 seconds. After three failures in a row it
decides by what the pool answered meanwhile:

| State                                                | What happens                                                                  |
| ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| Nothing answered for 20 s                            | The pool is dead or deadlocked: it is destroyed and rebuilt at once           |
| Answers keep arriving                                | The pool is only full: it is kept, and reported at most once a minute         |
| Answers arrive, but one connection has none for 30 s | New work goes to a new pool; the old one gets 60 s to finish what it is doing |

While the old pool finishes, its connections exist beside the new ones. When one process does this on a host
without a pooler, the peak can reach 17 for up to 60 seconds (three pools of 4, 4 dedicated, 1 liveness), one over the
hosted role limit of 16. It takes every connection in use at once; the one too many is refused and
tried again. Behind a pooler the server connections stay within the pooler's limits.

Transactions that a lock lets run only one at a time, such as those under the GitHub authority lock,
wait their turn in the process without a connection (`transactionInTurn`). A hang of the one in front
would never fill the pool, so the watchdog also looks at the queue: when that transaction has had no
answer for 25 s while others wait, its connection is closed, it fails, and the next one runs. That is
at most 35 s after the last answer. The rest of the pool is not touched, unless even its `begin` got no
answer: then the current pool is rebuilt. A transaction that still waits for a connection of a pool
that is being replaced gradually is left alone. It runs when that pool frees a connection, or fails when
the 60 s are over, and the queue waits for it until then. Keep such transactions free of provider
calls and long statements.

Each of these logs what every connection is doing: the query's keyword and table, or the functions that
opened the transaction, its age, and how many callers wait. It never logs parameters or results. Behind
a pooler, a caller that waits for one of the pooler's server connections counts as waiting when it
opens a transaction, and as a query on a connection otherwise.

### Long statements and JIT

Core runs with Postgres's JIT compilation off. Postgres compiles a statement to machine code when its
estimated cost is over 100,000, and does so again on every run. A long statement with many subqueries
can pass that limit while it reads few rows, and the pool connection is taken while it compiles.
Postgres 19 turned JIT off by default for this reason; up to Postgres 18 it is on.

`disableJitForCore` (`db/jit.ts`) stores `jit = off` for Core's login role in Core's database. It runs
before the migrations on every API and worker start and in `bun db:migrate`; the test database setup
runs the same SQL.

- **Behind a pooler:** Postgres applies the setting to each session it opens, so it needs nothing from
  PgBouncer. A startup parameter would be ignored or refused, and a plain `SET` would stay on a server
  connection that other clients share.
- **No operator step:** a role may change its own defaults. If the database refuses, Core logs a warning
  and starts with JIT as it was.
- **Sessions already open keep their old setting.** On the first start with this change, connections
  another process or the pooler already holds change only when they are replaced, by default within an hour.
- **To use JIT anyway:** `ALTER ROLE <role> IN DATABASE <db> SET jit = on`. Core keeps an existing choice
  for its role and database.

Measured on Postgres 18.6 with synthetic data, default JIT limits, JIT on and off in turn. No live
instance was measured. The small set has 300,000 messages, 5,000 agents and 3,000 streams; the large set
has four times as much. "Not compiled" means the estimate stayed under the limit.

| Statement                                | Small, JIT on | Small, off | Large, JIT on | Large, off   |
| ---------------------------------------- | ------------- | ---------- | ------------- | ------------ |
| Squad demand snapshot                    | not compiled  | 21 ms      | 464 ms        | 90 ms        |
| Its stream clocks, 200 routes            | not compiled  | 13 ms      | 143 ms        | 15 ms        |
| The same without attempts                | not compiled  | 20 ms      | 215 ms        | 44 ms        |
| Overdue tool calls                       | not compiled  | 0.6 ms     | not compiled  | 3 ms         |
| Eight scans of all messages              | not compiled  | 63–148 ms  | 371–1,973 ms  | 362–2,057 ms |
| Snapshot before it was rewritten         | 8,029 ms      | 2,614 ms   | 47.9 s        | 42.9 s       |
| Stream clocks before they were rewritten | 405 ms        | 341 ms     | 1,709 ms      | 1,742 ms     |

The first four rows are medians of 5 runs. The others are medians of 5 on the small set and of 2 on the
large one. The snapshot's estimate was 63,000 on the small set and 248,000 on the large one, the clocks'
87,000 and 258,000.

The statements came from the main page-load requests, eight worker jobs and part of the focused tests,
so this is not every Core statement. The message scans came from the tests. No statement got clearly
faster with JIT: on the large set, five of the eight scans and the old clocks were up to 15% faster with
it and the other scans slower, which two runs cannot tell from noise.

To check a statement, look for a `JIT:` section at the end of `EXPLAIN (ANALYZE)`, in a session with
`SET jit = on`.

To give a statement a time limit, set `statement_timeout` for its transaction, as `SnapshotTimeLimit`
(`services/fleet-alerts/snapshot-time-limit.ts`) does for the stall check. Postgres then ends the statement
itself, which frees the pool connection.

### Work under the GitHub authority lock

Closing a connection does not end a statement that Postgres is still waiting on: the session keeps its
locks until the row it waits for is free. So whoever takes the authority lock also gets a `lock_timeout`
of 20 s (`AUTHORITY_ROW_LOCK_TIMEOUT_MS`), shorter than the watchdog's 25 s. A holder stuck behind a
busy row fails by itself, rolls back and frees the lock at once. The limit holds for each later lock wait
of that transaction, on a row or on another advisory lock.

Any of these transactions can therefore be ended, and nothing may be lost when it is:

| Transaction                                                       | When it is ended                                                                           |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Preparing, binding and routing an event, rules, notices to agents | The stored event stays unmatched; the worker's 15 s tick runs it again                     |
| Feedback already captured as releasable                           | The release pass picks the revision up, after its 60 s lease when it held one              |
| Handing a delivery to its recipients                              | The delivery stays `pending` or `queued`; the same tick runs it again                      |
| Settling a feedback screen                                        | Its lease expires and it is asked again; after the last attempt it stays held for a person |
| Withholding feedback whose author lost trust                      | Every delivery checks trust again, so nothing gets out; the next pass withholds it         |
| A person's change to trust, users or roles                        | Rolled back, and the request answers with an error                                         |

Repeating is safe because every effect has its own key: one delivery per event, stream and subscription,
one trigger run per rule and resource, one inbox row per idempotency key, one chat receipt per message.

When you add a step after one of these transactions commits, ask what a retry sees. A step that only runs
because the commit just happened needs a record of what is still owed, written in that transaction.
Routing a pull request's earlier events to a newly bound stream is the example: the binding writes one
row per event to `integration_output_earlier_events`. The first eight are routed at once and the worker's
tick does the rest, a few per pass and in turns between streams. Each is checked like a new event, so the
author filter holds what it would hold otherwise, and the stream gets them in combined messages.

A row goes away when its event was routed, was refused for good, or waits for a person or for the release
of its reviewed copy. An event that cannot be decided yet is tried again with a growing delay, up to an
hour. After about five hours a notice about state is given up, with a log line. What a person wrote is
not: with the author filter on it is held for review, with the filter off it is tried once an hour until
the stream ends, and the stream's owner is told once.

Work whose own change has committed uses `reconcileOutputDeliveriesSafely`, so a failed delivery pass is not
reported as a failed change.
`test-utils/end-stalled-turn.ts` ends a transaction the way the watchdog does.

### `createPostgresConnection(url, options)`

Every postgres connection in the codebase goes through this function. It wraps the `postgres` (postgres.js) driver and automatically configures SSL for AWS RDS:

- **RDS detection** — if the connection string contains `rds.amazonaws.com`, SSL is enabled automatically.
- **CA bundle** — looks for the AWS RDS global CA bundle at `/usr/local/share/ca-certificates/aws-rds-global-bundle.crt`. If found, it's used for full certificate verification.
- **Fallback** — if the CA bundle isn't present, connects with `rejectUnauthorized: false` and logs a warning.
- **Non-RDS** — SSL is not configured (local/dev connections).

### `getConnectionString()`

Reads the `DATABASE_URL` environment variable. Throws if not set.

### `getDirectConnectionString()`

`DATABASE_DIRECT_URL` when set, else `DATABASE_URL`. Every session-scoped
connection uses it (see below); on an unpooled host the two are the same.

## Per-host transaction pooling

A host whose database is external (`database.mode: external`) can run a
PgBouncer in transaction mode on loopback, installed by `setup-host.sh` when
`database.pool.enabled: true` (`scripts/setup/ficus-setup.example.yaml`). The
point: a transaction pooler attaches a server backend only while a transaction
runs, so the host's idle connections stop costing the database a backend each.
On a shared cluster that takes a host from ~5 idle backends to ~1 and from a
peak of 16 to 11.

The rendered `.env` then carries three variables:

| Variable              | Value                                                       | Who uses it                                                              |
| --------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| `DATABASE_URL`        | `postgresql://<role>:<pw>@127.0.0.1:6432/<db>` (the pooler) | the API and worker query pools (drizzle `db`)                            |
| `DATABASE_DIRECT_URL` | the cluster DSN, `sslmode=verify-full`                      | everything session-scoped                                                |
| `DATABASE_POOL_MODE`  | `transaction`                                               | `getPoolMax()` (client pool default 10 instead of 4), the usage reporter |

**Session-scoped work cannot go through a transaction pooler** — a session
advisory lock taken through it is released (or lands on another backend) the
moment the statement ends. So these open against `getDirectConnectionString()`,
under the two-per-process dedicated-connection gate: `db/execute-migrations.ts`
and `waitForDbAndMigrate` (lock 42), `withDedicatedDbTransaction`, memory
`WriteService`, `updates/run-lock.ts` (which holds its slot for the life of the
lock via `acquireDedicatedConnectionSlot`), integration `connection-lease.ts`,
`machines/cli-bundle.ts`, and `db/advisory-session.ts` for sandbox
`toolchain/state.ts` and `vm/setup-state.ts`.
The worker's process-liveness session is the one permanent direct connection
and stays outside the gate. `db/direct-connection-sites.test.ts` guards the
list. Transaction-scoped locks (`pg_try_advisory_xact_lock`) stay on the pool.

Core keeps prepared statements on behind the pooler: `setup-host` renders
`max_prepared_statements = 200`, which PgBouncer ≥ 1.21 needs to track named
statements across server connections (`db/pooled-queries.test.ts` pins this
against a real pooler).

Pooler settings rendered by `setup-host` (`lib.sh`'s `render_pgbouncer_ini`):
`default_pool_size` 4 and `reserve_pool_size` 2 / `reserve_pool_timeout` 1 s
(`database.pool.size` / `.reserve`), `server_idle_timeout` 60 s,
`max_client_conn` 100, upstream `server_tls_sslmode = verify-full` against the
installed database CA. The unit is `<prefix>-pgbouncer`; the API and worker
units order `After=` it.

Pool pressure is reported with the usage sample: `SHOW POOLS` over the admin
console (`postgresql://<role>:<pw>@127.0.0.1:6432/pgbouncer`) gives
`pgbouncerWaitingClients`, `pgbouncerMaxWaitMs` and `pgbouncerActiveServers`
on the core-host metrics block. A climbing wait is the signal to raise
`database.pool.size` for that host. To look by hand:

```bash
psql "$(sed -n 's/^DATABASE_URL=//p' /opt/ficus-core/.env | sed 's#/[^/]*$#/pgbouncer#')" -c 'SHOW POOLS'
```

Budget on a pooled host: pool 4 + reserve 2 + liveness 1 + up to 4 gated direct
connections = 11 peak, ~1–2 steady, under the hosted role limit of 16.

## Query errors

Drizzle wraps postgres-js failures in `DrizzleQueryError`. Its message, stack,
`query` and `params` include SQL and application data; do not expose them to
clients, logs or durable failure summaries. Use `publicErrorMessage` for existing
catch-to-response paths (including nested result fields and stringified failures)
and the ContentSafety boundary for logging. The helper accepts unknown caught
values and an optional fallback for non-Error values. Copied query messages also
receive the fixed summary; known domain validation messages retain their existing
behavior.

Use `getPostgresError` from `apps/core/src/db/errors.ts` instead of top-level
`error.code` to recognize SQLSTATEs (for example, `23505` unique conflicts).
It inspects a bounded, cycle-safe cause chain and returns only the code and
optional constraint name. `hasErrorCode` supports allowlisted transport codes.

The disposable test database is push-built, not migration-built, but it has the
indexes and constraints of a migrated one (see [Testing](#testing)). So a test can
rely on a uniqueness fence or an index without creating it. A passing
application-side duplicate precheck is not a database race regression.

## Schema

The schema is defined in `apps/core/src/db/schema.ts` using Drizzle's `pgTable` definitions.

### Enums

| Enum                        | Values                                                            |
| --------------------------- | ----------------------------------------------------------------- |
| `message_role`              | `human`, `assistant`                                              |
| `image_status`              | `pending`, `used`, `failed`                                       |
| `agent_status`              | `idle`, `active`, `waiting-input`, `compacting`, `resetting`      |
| `execution_status`          | `queued`, `running`, `stopping`, `stopped`, `completed`, `failed` |
| `squad_status`              | `active`, `paused`, `archived`                                    |
| `sandbox_status`            | `none`, `initializing`, `ready`, `failed`                         |
| `squad_relationship_type`   | `reports_to`, `collaborates`, `depends_on`                        |
| `work_stream_status`        | `queued`, `active`, `done`, `canceled`                            |
| `inbox_message_sender_type` | `system`, `agent`, `human`                                        |
| `inbox_recipient_type`      | `agent`, `human`                                                  |
| `schedule_scope_type`       | `squad`, `agent`                                                  |

### Tables

| Table                 | Purpose                                                           |
| --------------------- | ----------------------------------------------------------------- |
| `agent_types`         | Agent type definitions (model, system prompt, skills, extensions) |
| `agents`              | Agent instances tied to an agent type                             |
| `executions`          | Execution runs for agents                                         |
| `messages`            | Conversation messages within executions                           |
| `squads`              | Groups of agents working together                                 |
| `squad_presets`       | Squad preset definitions                                          |
| `work_streams`        | Tracked work items within squads                                  |
| `schedules`           | Scheduled triggers for agents or squads                           |
| `inbox`               | Inter-agent and human-agent messaging                             |
| `memory_documents`    | Source documents for agent memory                                 |
| `memory_chunks`       | Chunked embeddings with `vector` column for similarity search     |
| `memory_links`        | Links between memory documents                                    |
| `secrets`             | Encrypted secrets storage                                         |
| `channel_instances`   | Communication channel instances (Slack, etc.)                     |
| `notification_config` | Notification routing configuration                                |

## Migrations

### Generating migrations

Migrations are generated from schema diffs by drizzle-kit:

```bash
bun db:generate
```

This reads `apps/core/src/db/schema.ts`, compares it to the current migration state, and produces a new timestamped SQL migration file in `apps/core/drizzle/`.

> **Never write migration SQL files by hand.** Always use `bun db:generate`.

### Migration number check

drizzle-kit numbers a new migration after the latest one on the branch, so two branches cut from the same `main` both generate the same number. The migrator also applies only journal entries whose `when` is newer than the last applied migration, so a duplicate or out-of-order entry can be skipped silently.

The `Migration numbers` workflow (`.github/workflows/migration-numbers.yml`, logic in `.github/migration-number-gate.ts`) checks pull requests that target `main`. It fails when:

- a new migration's number is already used on `main` (a journal idx or SQL file), whatever other PRs exist;
- a new migration is incomplete: its SQL file, journal entry or `meta/NNNN_snapshot.json` is missing, or its tag number does not match its journal idx;
- the journal does not chain from `main`'s latest entry: entries from `main` are missing or changed, the new idx values do not continue from `main`'s latest, or a new `when` is not later than the previous entry;
- the first new snapshot's `prevId` is not `main`'s latest snapshot `id` (or later new snapshots do not chain to each other);
- another open, non-draft PR to `main` with a lower PR number adds a different SQL file with the same number. The older PR keeps the number and passes with a warning naming the newer PR. Draft PRs never claim a number, and a draft PR yields to any non-draft PR. A PR that adds the identical file (a stacked branch) is not a collision.

To fix a failure, wait for the older PR to merge (for a `main` collision there is nothing to wait for), merge `main` into the branch, remove the branch's generated migration (SQL file, snapshot and journal entry), run `bun db:generate` again, and check that the new snapshot's `prevId` is `main`'s latest snapshot `id`. To swap the merge order instead, coordinate on the older PR: converting it to draft releases its number, and re-running the newer PR's failed job then passes.

The check is read-only. It uses the workflow's `GITHUB_TOKEN` with `contents: read` and `pull-requests: read`, needs no stored secrets, and never writes labels, comments or statuses. Fork PRs receive the same read-only token. A missing token, a git read failure or a GitHub API error fails the job with the reason; a PR that changes `apps/core/drizzle/` without adding a migration prints an explicit skip.

Trigger and limits:

- It runs on `pull_request` events (`opened`, `synchronize`, `reopened`, `ready_for_review`) for PRs to `main` that change `apps/core/drizzle/**` or the check itself. PRs to other bases are not checked.
- It does not re-run when another migration merges into `main`, another PR opens, or another PR changes its draft state. Each run reads the current `main` and the live open-PR list, so re-running the failed job gives a fresh answer. Because only the newer PR fails, the PR that must yield is the one whose own push or open event sees the collision; an older PR that is already green stays green.
- If `main` gains a migration after a PR was checked, the PR's journal normally conflicts with `main`, and GitHub does not run `pull_request` workflows while a PR has merge conflicts. The conflict is the signal; resolve it by regenerating as above.
- Other PRs' migration numbers come from the SQL file names they add (GitHub lists at most 3,000 files per PR); their journals are not read.
- The workflow is path-filtered, so it should not be made a required status check: a PR that does not touch migrations never reports it.

### Configuration

Migration config lives in `apps/core/drizzle.config.ts`:

- **Schema source:** `./src/db/schema.ts`
- **Output directory:** `./drizzle`
- **Dialect:** `postgresql`
- **Extension filters:** PostGIS tables (`spatial_ref_sys`, `geometry_columns`, `geography_columns`) are excluded from schema operations.

### Consolidated workflow rollout

`0169_workflow_integration_rollout.sql` consolidates the unreleased PR #1448 migrations formerly numbered 0169–0181. Its snapshot was regenerated from the schema; its SQL preserves the original generated statements in order, including temporary columns and renames needed by the data backfills. The runner flushes preceding SQL and runs each backfill immediately before its associated DDL, all within the same transaction.

The journal retains the former final migration timestamp, `1788986460108`. Databases on the preceding released schema apply the consolidated migration once. Databases that already applied all thirteen original migrations skip it without changing their ledger or replaying DDL. Partially migrated versions of that unreleased branch are not supported by this consolidation. Future migrations should be generated normally after this snapshot.

### Data-only migrations

Some migrations rewrite stored JSON with TypeScript instead of SQL. Their SQL file holds a comment block and one marker statement, and the migrator (`apps/core/src/db/migrator.ts`) runs the backfill just before that statement, inside the migration's transaction. `0196_ficus_stored_text` (`stored-text-backfill.ts`) and `0280_delivery_mode_names` (`delivery-mode-rename-backfill.ts`, which renames `pr-merge`/`pr-auto-merge`/`local-merge` to `reviewed-merge`/`auto-merge` in stored flows and moves a stream's local merge record to `metadata.completion.merge`) work this way. Their transforms are frozen copies that import no runtime helpers.

### Running migrations

Migrations run **automatically on API startup**. For manual control:

```bash
FICUS_MIGRATE_LIVE=1 bun db:migrate  # Deliberately migrate the root .env database
DATABASE_URL=postgres://... bun db:migrate  # Migrate an explicit test/scratch database
bun db:push                         # Push schema directly (dev only, no migration files)
```

The migration runner fails closed without an explicit non-root `DATABASE_URL` or the deliberate live-migration confirmation shown above.

From the root of a built Core tree, `bun --no-env-file apps/core/dist/migrate.js --schema-contract-build-info`
reports the migration floor without loading database settings or running migrations. It checks that the migration
journal and its SQL match the bundle, and prints one JSON object: `{"schemaContract":null}` for unmarked builds, or
`{"schemaContract":"work-stream-assignees-v1"}` for a build with the canonical assignment contract. It exits nonzero
for missing or mismatched files or malformed markers. Use `FICUS_ROOT` when invoking it outside the artifact root.
This is not signature verification or permission to migrate; the caller must verify and pin the release separately.

New indexes on existing hot tables must use Drizzle's `.concurrently()` option. The generated migration must contain only that single `CREATE INDEX CONCURRENTLY` statement. Both startup migration and `bun db:migrate` apply this isolated shape outside a transaction while ordinary migrations remain transactional. Interrupted builds are recovered: invalid indexes are dropped concurrently and retried, while unexpected same-name indexes fail closed.

Generate migration SQL with `bun db:generate`; keep the generated DDL and its snapshot together. The work stream assignment contraction adds a dedicated marker statement after the generated DDL so the ordinary runner knows to import legacy records in the same transaction.

## pgvector

The `vector` extension is created in the initial migration (`0000_rapid_wendigo.sql`):

```sql
CREATE EXTENSION IF NOT EXISTS vector;
```

It's used by the `memory_chunks` table to store embeddings for vector similarity search, enabling semantic retrieval across agent memory.

## Testing

Tests use an **isolated Postgres instance** running in Docker, completely separate from the dev/production database.

The environment-only preload (`apps/core/src/test-setup.ts`) registers lazy
readiness. Loading Core's `db/index` (or explicitly importing
`test-utils/require-test-db` in a raw SQL/migration/pooler suite) awaits
`test-db-setup.ts` exactly once before consuming a database URL. Pure tests
never probe Docker or require a test database. Setup handles:

1. **Port allocation** — finds a free port (never uses `5432` to avoid hitting a production database).
2. **Container management** — starts a uniquely-named Docker container per worktree (name derived from directory hash).
3. **Schema push** — runs `drizzle-kit push` against the test database before the requesting DB-backed module executes. It first drops `pg_stat_statements`, which the image installs: push cannot drop that extension's views and would stop there, before it creates any index or foreign key, with exit code 0. A push that stops at a failing statement fails the run, and so does a missing table, column, index or constraint.
4. **CI support** — if a `DATABASE_URL` pointing to a `ficus_test` database is already set (e.g., GitHub Actions service container), it uses that instead of spinning up Docker.
5. **No-Docker fallback** — for a direct local `bun test`, if the container cannot be started (Docker stopped or broken), lazy setup prints why and continues: database-free test files run normally, and every database use fails immediately with `Core test database unavailable (...)`. CI and the package runner (`bun run --filter core test`, or `bun run test <file...>` from `apps/core` for a focused run; both set `FICUS_TEST_REQUIRE_DB=1`) still exit on an unavailable database.

`db/test-schema-parity.test.ts` migrates an empty database and fails when its indexes or constraints
differ from those of the test database. If it fails, make `schema.ts` and the migrations agree, or
restore an index that an earlier test file dropped. The file lists the accepted differences with their
reasons: the name prefix of constraints on four tables that a migration renamed, and one foreign key
that a fixture helper adds.

Multiple worktrees can run tests in parallel — each gets its own isolated container and port.

```bash
bun test             # Run tests (auto-starts test DB if needed)
```

If tests hang on DB connection or schema push, reset the test database:

```bash
bun run test:db:down && bun test
```

Test databases are owned foreground resources, not persistent developer
services. Normal exit, failed setup/tests, INT and TERM tear down only the
owned Compose project and its volumes; externally supplied CI databases stay
CI-owned. Full-suite runners reuse one lifetime across sequential child
batches, while focused children acquire ownership only when needed. See
[ownership and native capacity admission](development.md#native-capacity-admission-in-ficus-runtimes).

For raw-client tests, request readiness **before** capturing `DATABASE_URL`,
`TEST_POOLED_DATABASE_URL`, or declaring a conditional pooler suite. Do not
infer DB need from filenames, skip tests because lazy setup has not run yet,
or depend on an earlier test file having initialized the database.

## Production

Production uses **AWS RDS PostgreSQL** with SSL. The connection string is provided via the `DATABASE_URL` environment variable. SSL certificate verification is handled automatically by the connection layer (see [Connection](#connection) above).

## Work stream assignment migration: roll forward only

The ordinary Core migration imports legacy assignment and continuation state
before removing the old work stream assignee column and continuation ledger.
The import and removal are one PostgreSQL transaction. API and worker startup
use the existing migration lock and the normal database credentials. No
separate enrollment, role changes, or special deployment procedure is needed. On
concurrent startup, Core polls the session lock in short autocommit statements.
A waiting startup does not hold a virtual transaction open while another
process builds a concurrent index.

The contraction takes transaction-local locks before copying legacy data so an
older transaction cannot commit a new legacy claim between the copy and the
schema removal. The migration waits up to three seconds for a conflicting
lock request. Short transactions can finish during that wait; if contention
persists, PostgreSQL rolls back the cutoff without committing any changes.
Let the old transaction finish (or stop the old services normally), then
retry with compatible Core.

Before removing the old stores, Core also adopts in-flight delivery openings
whose old completion-ready records omitted a delivery version. The current
pass needs a dated workflow transition and matching accepted wait-resolution
or continuation evidence. Each independently accepted delivery control is
checked at its own acceptance time, including notices attached after the
opening turn. A separately accepted direct chat or receipted provider notice
is not part of the continuation's proof. Direct chat without an idempotency
key still has a server-owned person mark and the original execution link;
there is no receipt to recreate. When a wait holds the continuation,
pickup can answer its independent, uninjected text in an ordinary turn without
claiming the continuation or altering either acceptance receipt. Parked streams
still admit only personal chat. This keeps the existing execution, receipts, and
continuation counters. A receipt from an earlier pass or a mixed
opening without one provable scope is held for the owner, not replayed.

Once the migration commits, older Core builds can fail when they query the
removed fields or table. Do not use an earlier binary to recover that database.
Restart with the same or a compatible newer Core build and let ordinary startup
finish. If a BYO artifact upgrade fails its health check after changing the
migration floor, `current` stays on the migrated release and the upgrade exits
nonzero rather than restarting an incompatible binary. A verified previous
artifact with the same migration journal and SQL can still roll back. If the migration fails before commit,
PostgreSQL rolls back the import and DDL together. Verify the migration result
and retry with the compatible build. A database restored from an ordinary backup should likewise
be started with a Core version compatible with its recorded migration journal.
