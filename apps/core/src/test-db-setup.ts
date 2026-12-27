import { requireTestDbCapacity } from '@ficus/shared/testDbCapacity'
import { join } from 'path'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { ownTestDb, sweepStaleTestDbs, downTestDb } from '@ficus/shared/testDbLifecycle'
import { withTestDbLockSync } from '@ficus/shared/testDbLock'
import { isComposePostgresReady } from '@ficus/shared/testDbReady'
import { findFreeTestDbPort, testDbPortFile, testDbProjectName } from '@ficus/shared/testDbPort'
import {
  expectedCheckConstraints,
  expectedIndexNames,
  expectedTableColumns,
  findSchemaDrift,
  parseColumnRows,
} from './db/expected-schema'
import { DISABLE_JIT_SQL } from './db/jit'
import { expectedForeignKeys, foreignKeyStatements } from './db/expected-foreign-keys'
import { runnerTestSchemaCache } from './test-utils/schema-cache'
import {
  startTestDb,
  startUnavailableTestDb,
  TEST_DB_NOT_READY,
  testDbFallbackAllowed,
  unavailableTestDbBanner,
  unavailableTestDbMessage,
} from './test-utils/test-db-fallback'

/** Called once, on demand, never by the environment-only preload itself. */
export async function setupTestDatabase(ciDatabaseUrl: string | undefined): Promise<void> {
  // Before external readiness, inventory, ownership, schema work or Compose.
  requireTestDbCapacity()
  // Check if we have a working DATABASE_URL from CI (e.g., GitHub Actions service container)
  let useExternalDb = false

  if (ciDatabaseUrl) {
    // Try to connect only to an explicitly recognized test database.
    try {
      const url = new URL(ciDatabaseUrl)
      const databaseName = url.pathname.slice(1)
      if (!['ficus_test', 'ficus_secret_boundary_test'].includes(databaseName))
        throw new Error('unrecognized test database')
      const port = parseInt(url.port || '5432', 10)
      const result = Bun.spawnSync(
        ['pg_isready', '-h', url.hostname, '-p', String(port), '-U', url.username || 'postgres', '-d', databaseName],
        { stdout: 'ignore', stderr: 'ignore', timeout: 5000 }
      )
      if (result.exitCode === 0) {
        useExternalDb = true
        console.log(`Using CI-provided database: ${url.hostname}:${port}`)
      }
    } catch {
      // Failed to parse or connect, fall through to local setup
    }
  }

  // Clear DATABASE_URL if we're not using the CI-provided one
  if (!useExternalDb) {
    delete process.env.DATABASE_URL
  }

  // --- Isolation: each worktree gets its own test DB on a unique port ---

  const repoRoot = join(__dirname, '../../..')
  const composeFile = join(repoRoot, 'docker-compose.test.yml')
  const portFile = testDbPortFile(repoRoot)

  // Deterministic project name from directory path so each worktree has its own containers
  const projectName = testDbProjectName(repoRoot)

  function tearDownTestDb(): void {
    if (!downTestDb({ repoRoot, project: projectName, composeFile, token: process.env.FICUS_TEST_DB_OWNER })) {
      console.error('Cannot reset this worktree test database; refusing to continue after failed cleanup')
      process.exit(1)
    }
  }

  /**
   * Truncate every table in ficus_test's public schema (structure, extensions
   * and constraints untouched) so the DB is empty by the time `drizzle-kit
   * push` runs, regardless of whether this run tore the container down or is
   * reusing one left up by a previous run. See the call site's comment for why
   * this specifically has to happen before `push` (an interactive prompt that
   * `--force` does not suppress, hanging the whole suite on reuse otherwise).
   */
  function resetTestData(url: string): void {
    const sql =
      // One statement for all tables: with one each, CASCADE empties the same tables and their indexes
      // again and again, which takes longer than the timeout below.
      `DO $$ DECLARE tables text; BEGIN ` +
      `SELECT string_agg('public.' || quote_ident(tablename), ', ') INTO tables FROM pg_tables WHERE schemaname = 'public'; ` +
      `IF tables IS NOT NULL THEN EXECUTE 'TRUNCATE TABLE ' || tables || ' CASCADE'; END IF; END $$;`
    // Fatal, not a warning: this function's entire reason to exist is to stop
    // `drizzle-kit push --force` below from hitting its unsuppressable
    // interactive "truncate this table? y/n" prompt, which hangs the whole
    // suite for the full 60s timeout with no useful message (see the call
    // site's comment). Swallowing a psql failure here as a warning would let
    // execution fall through into `push` and let that exact hang recur —
    // except now it's buried behind a warning a developer has to correlate
    // with a confusing timeout a full minute later, instead of failing fast
    // with the real cause.
    try {
      const result = Bun.spawnSync(['psql', url, '-c', sql], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10000,
      })
      if (result.exitCode !== 0) {
        console.error('Failed to reset test data before schema push:', result.stderr.toString())
        process.exit(1)
      }
    } catch (err) {
      console.error('Failed to reset test data before schema push:', err)
      process.exit(1)
    }
  }

  const quoteIdentifier = (name: string) => '"' + name.replaceAll('"', '""') + '"'
  const sqlLiteral = (value: string) => "'" + value.replaceAll("'", "''") + "'"

  /**
   * Run `statements` as one psql invocation, or halt the run.
   *
   * Fatal for the same reason resetTestData and dropCheckConstraints
   * are: a half-applied constraint set is exactly the silent divergence these
   * exist to remove, and it would resurface later as an unrelated-looking
   * constraint violation a long way from its cause.
   */
  function runDdlOrExit(url: string, statements: string[], what: string): void {
    const fail = (detail: string) => {
      console.error(`Failed to ${what}:\n${detail}\nRecover with: bun run test:db:down && bun run test`)
      process.exit(1)
    }
    try {
      const result = Bun.spawnSync(['psql', url, '-v', 'ON_ERROR_STOP=1', '-c', statements.join('; ')], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10000,
      })
      if (result.exitCode !== 0) fail(result.stderr.toString())
    } catch (err) {
      fail(String(err))
    }
  }

  const ownedTables = () => [...expectedTableColumns().keys()].map(sqlLiteral).join(', ')

  /**
   * Drop every index on the tables `schema.ts` declares, so that the push builds all of them again.
   *
   * `push` starts by reading the current schema, and it reads an expression index with an operator
   * class, such as `idx_messages_agent_stream_group_pattern`, back as null: it then dies with a
   * `_ZodError`, still exits 0 and has applied nothing. It also cannot see that an expression or a
   * predicate changed under the same name, so a warm database would keep the old index. The tables
   * are empty here, so building the indexes is cheap.
   *
   * Indexes that belong to a constraint stay. CASCADE only reaches foreign keys that reference a
   * unique index; those are declared in schema.ts and rebuilt after the push.
   */
  function dropIndexes(url: string): void {
    runDdlOrExit(
      url,
      [
        `DO $ficus$ DECLARE r RECORD; BEGIN ` +
          `FOR r IN (SELECT i.oid::regclass AS name FROM pg_index x ` +
          `JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid ` +
          `WHERE t.relnamespace = 'public'::regnamespace AND t.relname IN (${ownedTables()}) ` +
          `AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid AND c.contype IN ('p', 'u', 'x'))) LOOP ` +
          `EXECUTE 'DROP INDEX ' || r.name || ' CASCADE'; ` +
          `END LOOP; END $ficus$`,
      ],
      'drop indexes before the schema push'
    )
  }

  /**
   * CHECK constraints a warm test database would otherwise keep forever.
   *
   * `drizzle-kit push` emits a table's CHECK constraints inline when it CREATEs
   * the table and then never touches them again — it does not add, drop or ALTER
   * a constraint on a table that already exists (verified: with all of them
   * dropped, a push reports success and recreates none). So widening
   * `squad_activity_lane_check` to admit a newly added lane changed nothing on
   * any database built before that lane: every insert using the new lane failed
   * with a constraint violation until the developer happened to run
   * `bun run test:db:down`, and the symptom — a value schema.ts plainly allows
   * being rejected — points nowhere near the cause.
   *
   * Dropping and re-adding from schema.ts is simpler and more correct than
   * diffing definitions: Postgres normalizes what it stores (`IN (...)` comes
   * back as `= ANY (ARRAY[...])`), so schema.ts is the only comparable source of
   * truth, and re-applying it unconditionally cannot leave a stale definition
   * behind.
   *
   * Restricted to the tables `schema.ts` declares, which is exactly the set this
   * preload owns and can rebuild. `public` also holds tables we did not create:
   * the paradedb image installs PostGIS, whose `spatial_ref_sys` carries a CHECK
   * of its own that nothing here could ever put back. Auditing the CONSTRAINT's
   * extension membership does not catch that — the TABLE is the extension member,
   * not the constraint — so the table list, not `pg_depend`, is the safe filter.
   */
  function dropCheckConstraints(url: string): void {
    runDdlOrExit(
      url,
      [
        `DO $ficus$ DECLARE r RECORD; BEGIN ` +
          `FOR r IN (SELECT c.conname, c.conrelid::regclass AS relation FROM pg_constraint c ` +
          `JOIN pg_class t ON t.oid = c.conrelid AND t.relnamespace = 'public'::regnamespace ` +
          `WHERE c.contype = 'c' AND c.connamespace = 'public'::regnamespace ` +
          `AND t.relname IN (${ownedTables()})) LOOP ` +
          `EXECUTE 'ALTER TABLE ' || r.relation || ' DROP CONSTRAINT IF EXISTS ' || quote_ident(r.conname); ` +
          `END LOOP; END $ficus$`,
      ],
      'drop stale CHECK constraints before the schema push'
    )
  }

  /**
   * Re-add what dropCheckConstraints removed, from schema.ts.
   *
   * After the push, not before it, so a CHECK introduced together with the column
   * it constrains can be applied on a warm database in the same run.
   *
   * The NOT EXISTS guard covers the table the push just CREATEd with its CHECKs
   * already inline; the `to_regclass` guard keeps a table the push failed to
   * create from turning into a raw psql error here, so verifySchemaApplied gets
   * to name the real problem instead.
   */
  function applyCheckConstraints(url: string): void {
    runDdlOrExit(
      url,
      [...expectedCheckConstraints()].map(([name, { table, expression }]) => {
        const relation = `public.${quoteIdentifier(table)}`
        return (
          `DO $ficus$ BEGIN IF to_regclass(${sqlLiteral(relation)}) IS NOT NULL AND NOT EXISTS ` +
          `(SELECT 1 FROM pg_constraint WHERE conname = ${sqlLiteral(name)} ` +
          `AND conrelid = ${sqlLiteral(relation)}::regclass) ` +
          `THEN ALTER TABLE ${relation} ADD CONSTRAINT ${quoteIdentifier(name)} CHECK (${expression}); END IF; END $ficus$`
        )
      }),
      'reapply the CHECK constraints schema.ts declares'
    )
  }

  /**
   * Fail the run unless the live database actually contains every table and
   * column `schema.ts` declares.
   *
   * This is the load-bearing guarantee, and it is deliberately positive: the bug
   * it exists to prevent is a schema push that reports success having done
   * nothing, so the push's own exit code cannot be the safety net, and neither
   * can grepping its output — that only ever covers failure modes someone already
   * knew about. Comparing what we asked for against what the database actually
   * has catches any future silent no-op by construction, because the evidence is
   * the database itself rather than something drizzle-kit chose to print.
   *
   * It must halt the process, not throw: this runs in a bun preload, where a
   * thrown error is merely reported as "Unhandled error between tests" and the
   * run CONTINUES into every test file against the broken schema.
   */
  function verifySchemaApplied(url: string): void {
    const query = `SELECT table_name || '|' || column_name FROM information_schema.columns WHERE table_schema = 'public'`
    const result = Bun.spawnSync(['psql', url, '-tAc', query], { stdout: 'pipe', stderr: 'pipe', timeout: 10000 })
    if (result.exitCode !== 0) {
      console.error('Could not verify the test DB schema after the push:', result.stderr.toString())
      process.exit(1)
    }

    // CHECK constraints too, because dropCheckConstraints above removes every one
    // of them first: if applyCheckConstraints (or, for a table the push created,
    // the push itself) failed, the database would be LESS correct than before, so
    // this positive check is what makes that drop safe.
    const constraintQuery = `SELECT conname FROM pg_constraint WHERE contype = 'c' AND connamespace = 'public'::regnamespace AND conrelid <> 0`
    const constraints = Bun.spawnSync(['psql', url, '-tAc', constraintQuery], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10000,
    })
    if (constraints.exitCode !== 0) {
      console.error('Could not verify the test DB CHECK constraints after the push:', constraints.stderr.toString())
      process.exit(1)
    }
    const liveConstraints = new Set(
      constraints.stdout
        .toString()
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    )
    const missingConstraints = [...expectedCheckConstraints().keys()]
      .filter((name) => !liveConstraints.has(name))
      .sort()

    const indexQuery = `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`
    const indexes = Bun.spawnSync(['psql', url, '-tAc', indexQuery], { stdout: 'pipe', stderr: 'pipe', timeout: 10000 })
    if (indexes.exitCode !== 0) {
      console.error('Could not verify the test DB indexes after the push:', indexes.stderr.toString())
      process.exit(1)
    }
    const liveIndexes = new Set(indexes.stdout.toString().split('\n'))
    const missingIndexes = expectedIndexNames().filter((name) => !liveIndexes.has(name))

    const fkQuery = `SELECT t.relname || '|' || c.conname || '|' || c.confdeltype::text || '|' || c.confupdtype::text FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`
    const fkResult = Bun.spawnSync(['psql', url, '-tAc', fkQuery], { stdout: 'pipe', stderr: 'pipe', timeout: 10000 })
    if (fkResult.exitCode !== 0 || fkResult.signalCode) {
      console.error('Could not verify test foreign keys:', fkResult.stderr.toString())
      process.exit(1)
    }
    const liveForeignKeys = new Set(
      fkResult.stdout
        .toString()
        .split('\n')
        .map((line) => line.trim())
    )
    const missingForeignKeys = [...expectedForeignKeys()]
      .filter(([key, value]) => !liveForeignKeys.has(`${key}|${value.deleteAction}|${value.updateAction}`))
      .map(([key]) => key)
      .sort()

    const drift = findSchemaDrift(expectedTableColumns(), parseColumnRows(result.stdout.toString()))
    if (
      drift.missingTables.length === 0 &&
      drift.missingColumns.length === 0 &&
      missingConstraints.length === 0 &&
      missingIndexes.length === 0 &&
      missingForeignKeys.length === 0
    )
      return

    const detail = [
      drift.missingTables.length > 0 ? `missing tables: ${drift.missingTables.join(', ')}` : '',
      drift.missingColumns.length > 0 ? `missing columns: ${drift.missingColumns.join(', ')}` : '',
      missingConstraints.length > 0 ? `missing CHECK constraints: ${missingConstraints.join(', ')}` : '',
      missingIndexes.length > 0 ? `missing indexes: ${missingIndexes.join(', ')}` : '',
      missingForeignKeys.length > 0 ? `missing or stale FOREIGN KEY constraints: ${missingForeignKeys.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n  ')
    // A missing table or column means the push silently did nothing; a missing
    // CHECK means the drop/reapply pair around it did not finish. Naming only the
    // cause that actually applies keeps the hint from pointing at the wrong step.
    const cause =
      drift.missingTables.length > 0 || drift.missingColumns.length > 0
        ? 'The push applied nothing (drizzle-kit exits 0 on failures it prints but does not raise).\n'
        : 'The push succeeded; declared constraints or indexes were not all synchronized.\n'
    console.error(
      `The schema push reported success but the test DB does not match src/db/schema.ts:\n  ${detail}\n` +
        cause +
        'Recover with: bun run test:db:down && bun run test'
    )
    process.exit(1)
  }

  // cwd for canExecuteQuery's spawned verification script — must resolve the
  // `postgres` package via node_modules; apps/core's own root works.
  const appCwd = join(__dirname, '..')

  const POSTGRES_READY_TIMEOUT_MS = 5000

  function composeReady(port: number): boolean {
    return isComposePostgresReady(port, { projectName, composeFile, cwd: appCwd, timeoutMs: POSTGRES_READY_TIMEOUT_MS })
  }

  function resolveTestPort(): number {
    // Try reusing port from a previous run, but only if it belongs to this
    // worktree's compose project. A different worktree can have its own test DB
    // bound to the cached port; using it would leak rows across isolated tests.
    if (existsSync(portFile)) {
      const cached = parseInt(readFileSync(portFile, 'utf-8').trim(), 10)
      // NEVER use production postgres port for tests
      if (cached === 5432) {
        console.warn('Cached test port is 5432 (production) - allocating new port')
      } else if (cached && !isNaN(cached) && composeReady(cached)) {
        return cached
      }
      // Cached port failed readiness (down, stale, owned by another worktree, or overloaded)
      // - tear down before allocating new.
      tearDownTestDb()
    }
    // Allocate a new free port
    return findFreeTestDbPort()
  }

  function isPostgresReady(port: number): boolean {
    // A healthy service on localhost alone is not proof that we own it.
    return composeReady(port)
  }

  // --- Main setup ---

  let TEST_DATABASE_URL: string
  // Set only when a local direct run continues without a database.
  let testDbUnavailableReason: string | undefined
  const allowTestDbFallback = testDbFallbackAllowed()

  if (useExternalDb) {
    // Use CI-provided database (already validated above)
    TEST_DATABASE_URL = ciDatabaseUrl!
    process.env.DATABASE_URL = TEST_DATABASE_URL
    console.log('Using external database from CI')
  } else if (!Bun.which('docker') && allowTestDbFallback) {
    // No Docker executable means this run cannot have created any containers.
    // Preserve the database-free diagnostic path without claiming a DB lifetime.
    TEST_DATABASE_URL = ''
    testDbUnavailableReason = 'Docker executable not found'
  } else {
    // Acquire ownership before the first readiness probe or partial Compose up.
    // EXIT handles schema/setup failures too; independent live runs fail closed.
    try {
      sweepStaleTestDbs(repoRoot)
      ownTestDb(repoRoot)
    } catch (error) {
      console.error(`Cannot acquire test database ownership: ${String(error)}`)
      process.exit(1)
    }

    // Setup is also serialized for preloads borrowing a runner's lifetime token.
    TEST_DATABASE_URL = withTestDbLockSync(repoRoot, () => {
      const port = resolveTestPort()
      const url = `postgres://postgres:postgres@localhost:${port}/ficus_test`
      process.env.DATABASE_URL = url

      const startup = startTestDb({
        isReady: () => isPostgresReady(port),
        // Start a new container on the allocated port
        composeUp: () => {
          const up = Bun.spawnSync(
            ['docker', 'compose', '-p', projectName, '-f', composeFile, 'up', '-d', 'postgres'],
            {
              stdout: 'ignore',
              stderr: 'pipe',
              env: { ...process.env, TEST_DB_PORT: String(port), TEST_REPO_ROOT: repoRoot },
              timeout: 30000,
              killSignal: 'SIGKILL',
            }
          )
          return { exitCode: up.exitCode, stderr: up.stderr.toString() }
        },
        sleep: (ms) => Bun.sleepSync(ms),
        allowFallback: allowTestDbFallback,
      })
      if (!startup.ready) {
        if (!allowTestDbFallback) {
          // This process.exit() skips withTestDbLockSync's `finally` above,
          // so the lockfile is NOT released here via normal cleanup — it is
          // deliberately left held. The next process to contend for the lock
          // recovers via isAbandoned()'s stale-PID check (testDbLock.ts),
          // which sees this PID is gone and reclaims the lockfile itself.
          // Do not "fix" this by wrapping the wait loop in try/finally: a
          // `finally` never runs across process.exit() either, so it
          // wouldn't help — the stale-PID path is the actual safety net.
          console.error(`${TEST_DB_NOT_READY}: ${startup.reason}`)
          process.exit(1)
        }
        // Local direct `bun test` only (see test-utils/test-db-fallback.ts):
        // let database-free files run; DATABASE_URL is replaced below by a
        // stand-in that fails every database use. No port file is written, and
        // the schema setup below is skipped because there is nothing to push to.
        testDbUnavailableReason = startup.reason
        delete process.env.DATABASE_URL
        return ''
      }

      // A preload borrowing the runner's live container can still see rows
      // from a previous isolated batch in ficus_test —
      // unlike the old unconditional-teardown behavior, which always started
      // every run from a genuinely empty container. Leftover rows are not just
      // a cross-run isolation smell: `drizzle-kit push` below inspects row
      // counts, and when it finds a table with existing data that a schema
      // change *might* conflict with, it opens an interactive "truncate this
      // table? y/n" prompt — even with `--force` — and Bun.spawnSync's piped
      // stdin never satisfies it, so the push hangs for the full timeout and
      // the whole suite fails. Truncating every table up front (cheap, schema
      // and extensions untouched) restores the "tests always start from an
      // empty DB" contract the rest of the suite already assumes, without
      // paying for a full container teardown/recreate.
      resetTestData(url)

      // Persist port for reuse and for test:db:down
      writeFileSync(portFile, String(port))
      console.log(`Test postgres ready on port ${port} (project: ${projectName})`)

      // The transaction-mode PgBouncer in front of that database (the pooled
      // path a host with database.pool.enabled takes). Best-effort: when it
      // cannot start, the pooled-path tests skip with a notice rather than the
      // whole suite failing on an optional service.
      const pooled = startTestPooler({ projectName, composeFile, repoRoot, port })
      if (pooled) {
        process.env.TEST_POOLED_DATABASE_URL = pooled
        console.log(`Test pgbouncer ready (${pooled.replace(/:[^:@/]+@/, ':***@')})`)
      }
      return url
    })
  }

  /**
   * `docker compose up -d pgbouncer` for the current test project and the
   * pooled DSN on its Docker-assigned host port, or undefined when the service
   * could not be started or its port read. Never throws.
   */
  function startTestPooler(opts: {
    projectName: string
    composeFile: string
    repoRoot: string
    port: number
  }): string | undefined {
    try {
      // A STABLE host port, cached per worktree like .test-db-port: a
      // Docker-assigned (`0:`) port changes on every `docker compose start`,
      // which is exactly what connection-pooler.test.ts does to the service.
      const poolerPortFile = join(opts.repoRoot, '.test-pgbouncer-port')
      let poolerPort = existsSync(poolerPortFile) ? parseInt(readFileSync(poolerPortFile, 'utf-8').trim(), 10) : NaN
      if (!Number.isInteger(poolerPort) || poolerPort <= 0) poolerPort = findFreeTestDbPort()
      const env = {
        ...process.env,
        TEST_DB_PORT: String(opts.port),
        TEST_PGBOUNCER_PORT: String(poolerPort),
        TEST_REPO_ROOT: opts.repoRoot,
      }
      const up = Bun.spawnSync(
        ['docker', 'compose', '-p', opts.projectName, '-f', opts.composeFile, 'up', '-d', 'pgbouncer'],
        { stdout: 'ignore', stderr: 'pipe', env, timeout: 30000, killSignal: 'SIGKILL' }
      )
      if (up.exitCode !== 0) {
        console.log(
          `[core] pgbouncer test service did not start (pooled-path tests will skip): ${up.stderr.toString().trim().split('\n').pop()}`
        )
        return undefined
      }
      writeFileSync(poolerPortFile, String(poolerPort))
      return `postgres://postgres:postgres@localhost:${poolerPort}/ficus_test`
    } catch {
      return undefined
    }
  }

  if (testDbUnavailableReason !== undefined) {
    const reason = testDbUnavailableReason
    try {
      TEST_DATABASE_URL = (await startUnavailableTestDb(unavailableTestDbMessage(reason))).url
    } catch (error) {
      console.error(`Core test database unavailable (${reason}) and its stand-in failed:`, error)
      process.exit(1)
    }
    process.env.DATABASE_URL = TEST_DATABASE_URL
    console.warn(unavailableTestDbBanner(reason))
  } else {
    // Migrations store this for Core's role on a real instance; this database is push-built.
    runDdlOrExit(TEST_DATABASE_URL, [DISABLE_JIT_SQL], 'turn JIT compilation off')

    // Must happen before the push, in BOTH the local-container and the CI path: on
    // CI the index does not exist yet so this is a no-op, but locally the previous
    // run left it behind and the push would otherwise silently do nothing.
    const schemaCache = runnerTestSchemaCache(TEST_DATABASE_URL)
    if (schemaCache?.matches()) {
      verifySchemaApplied(TEST_DATABASE_URL)
      console.log('Reused verified test schema (identical source and live DDL)')
    } else {
      // An externally provided database keeps the rows of earlier test files, and with rows present
      // push stops at the prompt that resetTestData describes, with exit code 0 and nothing applied.
      if (useExternalDb) resetTestData(TEST_DATABASE_URL)
      // The paradedb image installs this in `public`. push wants to drop the extension's views, because
      // schema.ts does not declare them, cannot, and stops there: after the tables, before every index
      // and foreign key, and still exits 0. Tests do not use the extension.
      runDdlOrExit(TEST_DATABASE_URL, ['DROP EXTENSION IF EXISTS pg_stat_statements'], 'drop pg_stat_statements')
      dropIndexes(TEST_DATABASE_URL)
      dropCheckConstraints(TEST_DATABASE_URL)

      // Push schema to test DB before any tests run (timeout prevents hang on stale DB)
      let result: { exitCode: number; stderr: Buffer; stdout: Buffer }
      try {
        const pushArgs =
          process.env.FICUS_TEST_SCHEMA_PUSH_NO_FORCE === '1'
            ? ['bunx', 'drizzle-kit', 'push']
            : ['bunx', 'drizzle-kit', 'push', '--force']
        result = Bun.spawnSync(pushArgs, {
          env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
          cwd: join(__dirname, '..'),
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 60000,
        })
      } catch {
        console.error('Schema push timed out or failed. Try: bun run test:db:down && bun test')
        process.exit(1)
      }

      {
        const stderr = result.stderr.toString()
        const stdout = result.stdout.toString()

        if (result.exitCode !== 0) {
          if (!stderr.includes('No changes detected') && !stdout.includes('No changes detected')) {
            console.error('Failed to push schema to test DB:', stderr || stdout || '(no output)')
            process.exit(1)
          }
        }

        // Belt and braces to verifySchemaApplied below. drizzle-kit's schema pull is
        // all-or-nothing, so a zod failure parsing it means nothing was applied even
        // though the process exited 0. The column check would only notice once the
        // schema had actually diverged; catching the signature names the real cause
        // on the run that introduces it, rather than several schema changes later.
        //
        // A PostgresError means that push stopped halfway: it runs its statements one
        // by one, prints the first that fails and leaves out the rest, also with exit
        // code 0. The positive check below stays the load-bearing one.
        if (stderr.includes('PostgresError') || stdout.includes('PostgresError')) {
          console.error(
            'drizzle-kit push stopped at a failing statement and left out the rest of the schema, with exit code 0.\n' +
              'Recover with: bun run test:db:down && bun run test\n' +
              (stderr || stdout)
          )
          process.exit(1)
        }
        if (stderr.includes('ZodError') || stdout.includes('ZodError')) {
          console.error(
            'drizzle-kit push could not parse the existing test DB schema (ZodError) and exited 0 having applied nothing.\n' +
              'Something in the database is not introspectable by drizzle-kit. Indexes are dropped before the push\n' +
              '(dropIndexes in apps/core/src/test-db-setup.ts), so look for another kind of object.\n' +
              'Recover with: bun run test:db:down && bun run test\n' +
              (stderr || stdout)
          )
          process.exit(1)
        }
      }

      // Push never maintains CHECK constraints on a table it did not just create,
      // so the set dropped above has to be put back from schema.ts by hand.
      applyCheckConstraints(TEST_DATABASE_URL)

      // Preserve the generated integration-output constraints even when push stops
      // after table creation. Derive this fixture DDL from the actual schema.
      {
        const { getTableConfig } = await import('drizzle-orm/pg-core')
        const {
          integrationOutputEvents,
          integrationOutputDeliveries,
          integrationOutputTriggerRuns,
          channelDirectChats,
          channelDirectAgents,
          machineBoxes,
          remoteHostGrants,
        } = await import('./db/schema')
        const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"'
        const statements: string[] = []
        for (const table of [
          integrationOutputEvents,
          integrationOutputDeliveries,
          integrationOutputTriggerRuns,
          channelDirectChats,
          channelDirectAgents,
          machineBoxes,
          remoteHostGrants,
        ]) {
          const config = getTableConfig(table)
          const add = (name: string, clause: string) => {
            const literal = name.slice(0, 63).replaceAll("'", "''")
            statements.push(
              `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${literal}' AND conrelid = '${config.name}'::regclass) THEN ALTER TABLE ${quote(config.name)} ADD CONSTRAINT ${quote(name)} ${clause}; END IF; END $$`
            )
          }
          for (const constraint of config.uniqueConstraints)
            add(constraint.getName()!, `UNIQUE (${constraint.columns.map((column) => quote(column.name)).join(', ')})`)
        }
        const result = Bun.spawnSync(
          ['psql', TEST_DATABASE_URL, '-v', 'ON_ERROR_STOP=1', '-c', statements.join('; ')],
          {
            stdout: 'pipe',
            stderr: 'pipe',
            timeout: 10000,
          }
        )
        if (result.exitCode !== 0)
          throw new Error(`Failed to enforce output schema constraints: ${result.stderr.toString()}`)
      }

      // A reused Docker database must enforce the same FKs as a fresh native DB.
      // Repair all declared keys atomically instead of maintaining a partial list.
      const foreignKeys = Bun.spawnSync(['psql', TEST_DATABASE_URL, '-v', 'ON_ERROR_STOP=1'], {
        stdin: Buffer.from('BEGIN;\n' + foreignKeyStatements().join(';\n') + ';\nCOMMIT;'),
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10000,
      })
      if (foreignKeys.exitCode !== 0 || foreignKeys.signalCode) {
        console.error('Failed to synchronize test foreign keys:', foreignKeys.stderr.toString())
        process.exit(1)
      }

      verifySchemaApplied(TEST_DATABASE_URL)
      schemaCache?.record()
    }
  }
}
