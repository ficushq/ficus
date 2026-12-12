import type postgres from 'postgres'

const ident = (value: string) => `"${value.replaceAll('"', '""')}"`

/** The reserved migrator runs this as the application's NOLOGIN owner, never as the runtime. */
export async function grantContractedRuntimeAccess(connection: postgres.ReservedSql, runtimeRole: string) {
  const [scope] = await connection<{ allowed: boolean }[]>`
    SELECT r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND NOT pg_has_role(r.oid, d.datdba, 'MEMBER')
      AND NOT has_database_privilege(r.oid, d.oid, 'CREATE, TEMPORARY')
      AND NOT EXISTS (
        SELECT FROM pg_namespace n WHERE n.nspname IN ('public', 'drizzle') AND has_schema_privilege(r.oid, n.oid, 'CREATE')
      ) AS allowed
    FROM pg_roles r CROSS JOIN pg_database d WHERE r.rolname = ${runtimeRole} AND d.datname = current_database()`
  if (!scope?.allowed) throw new Error('The schema contract runtime login has elevated or owner privileges')

  // pg_dump needs read access to the ledger and its sequence as well as data.
  // Keep migrations writable only by the owner and do not grant on provider-owned objects.
  const relations = await connection<{ schema: string; name: string; kind: string }[]>`
    SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'drizzle') AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
      AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
      AND NOT EXISTS (SELECT FROM pg_depend dep WHERE dep.classid = 'pg_class'::regclass
        AND dep.objid = c.oid AND dep.deptype = 'e')
    ORDER BY n.nspname, c.relname`
  const runtime = ident(runtimeRole)
  const commands = [`GRANT USAGE ON SCHEMA public, drizzle TO ${runtime}`]
  for (const { schema, name, kind } of relations) {
    const object = `${ident(schema)}.${ident(name)}`
    if (kind === 'S')
      commands.push(`GRANT ${schema === 'public' ? 'USAGE, SELECT' : 'SELECT'} ON SEQUENCE ${object} TO ${runtime}`)
    else
      commands.push(
        `GRANT ${schema === 'public' && (kind === 'r' || kind === 'p') ? 'SELECT, INSERT, UPDATE, DELETE' : 'SELECT'} ON TABLE ${object} TO ${runtime}`
      )
  }
  commands.push(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${runtime}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${runtime}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA drizzle GRANT SELECT ON TABLES TO ${runtime}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA drizzle GRANT SELECT ON SEQUENCES TO ${runtime}`
  )
  await connection.unsafe(commands.join(';\n'))
}
