import type postgres from 'postgres'
import { createLogger } from '../lib/infra/logger'
import { getPostgresError } from './errors'

const log = createLogger('db')

/**
 * Turn Postgres's JIT compilation off for every session of Core's own login role in this database.
 *
 * Postgres compiles a statement when its ESTIMATED cost is over `jit_above_cost` (100,000), again on
 * every run. Core's long statements can pass that on a larger database and then spend several times
 * longer compiling than reading; none measured got clearly faster (docs/wiki/database.md, "Long
 * statements and JIT").
 *
 * The setting is stored in the database server, so it also reaches the sessions a transaction pooler
 * opens, where a startup parameter or a plain `SET` would be refused, dropped or land on another
 * client's session. A role may always change its own defaults, so no operator step is needed. A choice
 * an operator already made for this role and database (`jit = on` included) is kept.
 */
export const DISABLE_JIT_SQL = `DO $ficus$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_db_role_setting AS stored, unnest(stored.setconfig) AS setting
    WHERE stored.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND stored.setrole = (SELECT oid FROM pg_roles WHERE rolname = session_user)
      AND setting LIKE 'jit=%'
  ) THEN
    EXECUTE format('ALTER ROLE SESSION_USER IN DATABASE %I SET jit = off', current_database());
  END IF;
END $ficus$`

/** Applies to sessions opened afterwards. Core works without it, only slower, so a refusal is no error. */
export async function disableJitForCore(connection: postgres.ReservedSql): Promise<void> {
  try {
    await connection.unsafe(DISABLE_JIT_SQL)
  } catch (error) {
    log.warn(
      `Could not turn JIT compilation off for this database role (${getPostgresError(error)?.code ?? 'no SQLSTATE'}); long statements may be slow`
    )
  }
}
