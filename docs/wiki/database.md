# Database

## Overview

Ficus uses **PostgreSQL** with the **pgvector** extension for vector similarity search. The ORM layer is [Drizzle ORM](https://orm.drizzle.team/), which provides type-safe schema definitions, query building, and migration management.

## Connection

All database connections are centralized in `apps/core/src/db/connection.ts`.

The API and worker each default to a four-connection query pool. Runtime operations
that need dedicated connections share a two-connection gate per process: transactions
that hold locks across pool work, memory writes, VM setup, toolchain reconciliation,
and integration authorization. They queue before opening a connection and release
the slot only after closing it. A fresh `max: 1` pool per request does not bound the
number of connections across concurrent requests.

The worker also owns one long-lived admission-liveness connection. The default runtime
budget is therefore 13 connections across API and worker, leaving three under the
hosted role limit of 16 for builds, updates, and operator work. Custom pool sizes,
extra API/worker processes, and rolling process overlap need a corresponding database
connection budget. Migrations, the update run-lock and the CLI build lock also take
a gate slot while they run. A pooled host (next section) changes the budget to ~11
peak and ~1–2 steady.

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
`machines/cli-bundle.ts`, sandbox `toolchain/state.ts` and `vm/setup-state.ts`.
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

The disposable test database is push-built, not migration-built. Kit can omit
indexes (including `uq_agent_scope` on both Kit 0.30.6 and 0.31.10). Tests of a
migration-defined uniqueness fence must establish that exact index explicitly;
a passing application-side duplicate precheck is not a database race regression.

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

Always generate migration SQL with `bun db:generate`; never hand-edit generated SQL.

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
3. **Schema push** — runs `drizzle-kit push` against the test database before the requesting DB-backed module executes.
4. **CI support** — if a `DATABASE_URL` pointing to a `ficus_test` database is already set (e.g., GitHub Actions service container), it uses that instead of spinning up Docker.
5. **No-Docker fallback** — for a direct local `bun test`, if the container cannot be started (Docker stopped or broken), lazy setup prints why and continues: database-free test files run normally, and every database use fails immediately with `Core test database unavailable (...)`. CI and the package runner (`bun run --filter core test`, or `bun run test <file...>` from `apps/core` for a focused run; both set `FICUS_TEST_REQUIRE_DB=1`) still exit on an unavailable database.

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

## Guarded work stream schema contract

A signed artifact carrying the `work-stream-assignees-v1` schema floor cannot
use the ordinary startup migrator to remove assignment storage. The same check
applies to direct migration commands: a live-migration flag is not a fence.
The guarded artifact updater uses one deployment and a bounded service
interruption, not a second release or a separate operator-run migration.

The updater pins the signed commit, full digest, and schema floor separately.
It stops old services and any local transaction pooler, installs a persistent
startup guard, and reserves a PostgreSQL session with a database-scoped
migration login. Cluster administration stays with the deployment controller.
Before contraction, the migrator checks that admission is closed, no other
client backend or prepared transaction remains, old logins are retired, and
only the declared administrative and new runtime identities can reconnect.
The migrator runs DDL as the retired database owner to preserve object
ownership and keeps its reservation open through the controller's reopen
acknowledgement. Names in the acknowledgement are checked against PostgreSQL;
receiving an acknowledgement alone does not permit DDL.

A launch controller can inspect the packaged migration floor with
`bun apps/core/dist/migrate.js --schema-contract-build-info`. The command checks
that the bundle matches the migration journal and reports either
`{"schemaContract":"work-stream-assignees-v1"}` or `{"schemaContract":null}`.
It does not load database settings or connect. This is not artifact
verification: the controller must independently verify and pin the release
before trusting the result or retiring any login.

A provider session pooler can carry the reservation only if it preserves the
same backend identity and the controller proves that old and proxy lookup
backends have drained from the target. A setting named `DATABASE_DIRECT_URL` is
not proof of either fact. The updater must fail closed on any path that cannot
prove the fence. Fresh marked artifacts require enrollment by a provisioner
that can establish the same identities and fence on the new database. PostgreSQL
must already have `vector` installed in `public` on the fresh target, including when the
host is enrolling from a backup. Installing the extension belongs to the
provider or provisioning administrator, not the runtime or migration login.
A guarded restore accepts a new target with provider extensions but refuses
one containing application objects; it imports the archive without the old
owners or grants. An import error rolls the database transaction back. If the
archive already contains the contraction, enrollment verifies the restored
journal through that boundary before applying any forward migrations. While the
same database fence remains closed, it grants the new runtime normal access
against the exact applied journal without replaying the contraction. A restored
journal that is not a prefix of the pinned candidate is refused.

For a registered, dedicated source installation, the local coordinator uses
`--schema-contract-source LABEL COMMAND` from its staged `migrate.js`. Core
requires the registered checkout, direct parent PID, pinned stage bytes,
operation and target database to agree with the protected owner receipt under
`~/.ficus/cli/schema-activation/LABEL/operation.lock`. It verifies the actual
scoped session's database name and OID before reserving the migration. The
receipt does not grant database authority or allow the use of a serving or
administrator credential for migration. The controller still has to enforce
and acknowledge the same database fence. The marked source API and worker
resolve the protected runtime connection before creating their pools. They check
both the staged and live bundle bytes and the `reopened` or `active` phase, then
verify the runtime login and applied journal before reporting readiness. They do
not fall back to the checkout's database URL. Their readiness identity is the
verified activation operation, not an instance ID inherited from the launcher.

The packaged Desktop supervisor uses the same initial reservation phases via
`--schema-contract-desktop CANONICAL_HOME COMMAND`. Core requires the calling
supervisor to hold both the canonical home and embedded database locks. It
uses `desktop-database/core-schema-contract.json` under that home and does not
read Desktop's administrator credential. The supervisor supplies an explicit
scoped loopback URL and, for `--schema-contract-migrate`, a temporary mode-0600
runtime DSN file directly inside the embedded database directory. Status and
acknowledgements do not contact the database. The signed Desktop release
verifier, not a path passed to Core, establishes artifact trust.

On a guarded Linux artifact host, the persistent phase record is
`/etc/ficus/core-schema-contract.json`. It carries release and backend identity,
not credentials. Only the eligible release gets the protected runtime
credential. A failed health check after contraction cannot trigger automatic
binary-only rollback. An interrupted `committing` phase must be resolved
against the schema and migration ledger by the controller; it is not proof of
either commit or rollback, and it must not reopen the database on its own.
Proceed with the verified compatible release, or restore a verified matching
database backup and binary together under a separately authorized recovery
procedure. A later artifact at the same signed floor uses a separate, durable forward
hold and never gives the serving credential migration authority. Keep the
previous runtime stopped while the hold is open. On the hosted launcher,
`--schema-contract-forward-protocol` reports support for this handshake. For
Core's portable CLI, use the existing host, Desktop, or source controller scope:

Before creating an upgrade intent or arming the hold, run
`--schema-contract-forward-check` with the candidate pins and the existing
scoped runtime URL. It verifies the active database and journal read-only. An
exact journal (including compatible binary rollback) or a candidate with a
forward suffix is eligible; a shorter or divergent journal is refused before
changing the activation record. The scoped migrator repeats this check before
arming the hold and again after admission closes.

1. Invoke `--schema-contract-adopt-artifact` with the pinned operation, exact
   marked release, and the scoped direct migrator URL. Set
   `FICUS_SCHEMA_CONTRACT_FORWARD_MIGRATOR_ROLE` to the expected one-connection
   migration login. The protected sibling `core-schema-contract-forward.json`
   blocks restarts and records its reservation. `--schema-contract-forward-status`
   reads that record without database access.
2. Stop the old API and worker, close database admission and drain competing
   connections. Acknowledge the exact reservation with
   `--schema-contract-forward-ack OPERATION NONCE fenced`. Core verifies the
   PostgreSQL fence and the exact applied journal prefix through contraction.
   The migration session exits after recording `committed` durably.
3. Using the exact committed record, retire and drain the scoped migrator, then
   reopen database admission. Use the existing restricted runtime URL with
   `--schema-contract-forward-finalize OPERATION NONCE`. Core verifies the
   runtime identity, retired migration role and absence of its connections,
   plus the complete candidate journal before adopting that release. Until the
   adopted primary record matches the forward hold, no prior runtime may start.

For a source install, stage the next candidate under the registered instance's
`forward-OPERATION.lock`; preserve the existing `operation.lock/runtime.dsn`.
An interrupted `committing` or missing reservation is not permission to retry
or reopen. After a verified `committed` record, retirement and finalization can
resume for that exact operation. They do not replay the migration.
For a marked build, API and worker startup compare the complete physical shape
and applied migration journal with the packaged build. They do not prepare or
write the migration ledger. The guarded migrator grants the new login
application data access, sequence usage, and read access for migration journal
verification and backups. The replacement login cannot be a member of the
schema owner. Defaults cover future objects created by that owner; no extension
ownership is transferred. A binary-only downgrade with a different journal
is not compatible, even if it carries the same schema floor.
