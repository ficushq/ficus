import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import type { SourceAdmissionController, SourceContractReservation } from './source-contract-protocol'

interface Target {
  database: string
  oid: number
  systemIdentifier: string
}
interface Roles {
  owner: string
  migrator: string
  runtime: string
}

/** Passwords are generated ASCII hex. Only the salted verifier goes through SQL. */
export function sourceScramVerifier(password: string) {
  if (!/^[a-f0-9]{64}$/.test(password)) throw new Error('Expected a generated source database credential')
  const salt = randomBytes(16)
  const salted = pbkdf2Sync(password, salt, 4096, 32, 'sha256')
  const client = createHmac('sha256', salted).update('Client Key').digest()
  const stored = createHash('sha256').update(client).digest('base64')
  const server = createHmac('sha256', salted).update('Server Key').digest('base64')
  return `SCRAM-SHA-256$4096:${salt.toString('base64')}$${stored}:${server}`
}

/** The query runs as a verified separate administrator via the owned container's maintenance socket. */
export function managedAdmissionController(
  target: Target,
  roles: Roles,
  query: (sql: string) => Promise<string>
): SourceAdmissionController {
  return admissionController(target, roles, query)
}

/** Forward keeps the established runtime login. The new migrator exits after durable commit. */
export function managedForwardAdmissionController(
  target: Target,
  roles: Roles,
  retiredRoles: string[],
  query: (sql: string) => Promise<string>
) {
  if (
    !retiredRoles.includes('postgres') ||
    !retiredRoles.includes(roles.owner) ||
    retiredRoles.includes(roles.migrator) ||
    retiredRoles.includes(roles.runtime) ||
    retiredRoles.some((role) => !/^[a-z_][a-z0-9_]{0,62}$/.test(role))
  )
    throw new Error('Invalid managed source forward retired role roster')
  const admission = admissionController(target, roles, query, [...new Set(retiredRoles)])
  return { closeAndDrain: admission.closeAndDrain, retireAndReopen: admission.reopen }
}

function admissionController(
  target: Target,
  roles: Roles,
  query: (sql: string) => Promise<string>,
  forward?: string[]
): SourceAdmissionController {
  const { database, oid, systemIdentifier } = target
  if (
    !/^[a-z_][a-z0-9_]{0,62}$/.test(database) ||
    !Number.isInteger(oid) ||
    oid <= 0 ||
    oid > 0xffffffff ||
    !/^\d{1,20}$/.test(systemIdentifier) ||
    !/^ficus_owner_[a-f0-9]{4,24}$/.test(roles.owner) ||
    !/^ficus_migrator_[a-f0-9]{4,24}$/.test(roles.migrator) ||
    !/^ficus_runtime_[a-f0-9]{4,24}$/.test(roles.runtime)
  )
    throw new Error('Invalid managed source admission scope')

  function exactBackend(reservation: SourceContractReservation) {
    const { pid, login, nonce, startedAt } = reservation
    if (
      !Number.isInteger(pid) ||
      pid <= 0 ||
      pid > 0x7fffffff ||
      login !== roles.migrator ||
      !/^[a-f0-9]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(nonce) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(startedAt)
    )
      throw new Error('The source migration reservation is invalid')
    return `pid = ${pid} AND datid = ${oid} AND usename = '${roles.migrator}'
      AND application_name = 'ficus-schema-contract:${nonce}' AND backend_start = '${startedAt}'::timestamptz
      AND backend_type = 'client backend'`
  }

  const otherClients = (reservation: SourceContractReservation) =>
    `datid = ${oid} AND pid <> ${reservation.pid} AND backend_type IN ('client backend', 'walsender')`

  const unexpectedTarget = (open: boolean) => `current_database() <> 'postgres' OR NOT EXISTS
        (SELECT 1 FROM pg_control_system() WHERE system_identifier::text = '${systemIdentifier}')
        OR NOT EXISTS (SELECT 1 FROM pg_database WHERE oid = ${oid} AND datname = '${database}'
          AND pg_get_userbyid(datdba) = '${roles.owner}' AND datallowconn = ${open})
        OR EXISTS (SELECT 1 FROM pg_prepared_xacts WHERE database = '${database}')`
  const oldRosterChanged = forward
    ? `OR (SELECT count(*) FROM pg_roles WHERE NOT rolcanlogin AND rolname IN (${forward.map((role) => `'${role}'`).join(', ')})) <> ${forward.length}
        OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roles.runtime}'
          AND rolcanlogin AND has_database_privilege(oid, '${database}', 'CONNECT'))`
    : ''

  function verify(reservation: SourceContractReservation, open: boolean) {
    const backend = exactBackend(reservation)
    return `DO $ficus_admission$ BEGIN
      IF ${unexpectedTarget(open)}
        ${oldRosterChanged}
        OR NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${backend})
        OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roles.migrator}' AND rolcanlogin)
        OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roles.owner}' AND rolcanlogin)
      THEN RAISE EXCEPTION 'The managed source reservation changed'; END IF;
      ${
        open
          ? `IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename = 'postgres' AND
        backend_type IN ('client backend', 'walsender') AND datname IS DISTINCT FROM '${database}')
        THEN RAISE EXCEPTION 'Legacy login is active outside the managed application database'; END IF;`
          : `IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${otherClients(reservation)})
          OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres' AND rolcanlogin)
          THEN RAISE EXCEPTION 'The managed source database is not exclusively fenced'; END IF;`
      }
    END $ficus_admission$;`
  }

  function verifyForwardRetirement(retired: boolean) {
    return `DO $ficus_forward$ BEGIN
      IF ${unexpectedTarget(false)}
        ${oldRosterChanged}
        OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roles.migrator}' AND ${retired ? 'NOT rolcanlogin' : 'rolcanlogin'}
          AND rolconnlimit = 1 AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
        OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE datid = ${oid} AND backend_type IN ('client backend', 'walsender')
          ${retired ? '' : `AND usename IS DISTINCT FROM '${roles.migrator}'`})
        OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename = '${roles.migrator}' AND datid IS DISTINCT FROM ${oid})
      THEN RAISE EXCEPTION 'The managed source forward retirement is not verified'; END IF;
    END $ficus_forward$;`
  }

  return {
    async closeAndDrain(reservation) {
      await query(`BEGIN; ${verify(reservation, true)}
        ALTER DATABASE "${database}" ALLOW_CONNECTIONS false;
        ${forward ? '' : 'ALTER ROLE postgres NOLOGIN PASSWORD NULL;'}
        COMMIT;`)
      await query(`SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE ${otherClients(reservation)}`)
      await query(verify(reservation, false))
    },
    async reopen(reservation) {
      if (forward) {
        exactBackend(reservation)
        // The durable committed record was checked by the protocol driver. The
        // forward child can already have disconnected, unlike first activation.
        await query(`BEGIN; ${verifyForwardRetirement(false)}
          ALTER ROLE "${roles.migrator}" NOLOGIN PASSWORD NULL;
          COMMIT;`)
        await query(
          `SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datid = ${oid} AND usename = '${roles.migrator}'`
        )
        await query(`BEGIN; ${verifyForwardRetirement(true)}
          ALTER DATABASE "${database}" ALLOW_CONNECTIONS true;
          COMMIT;`)
        return
      }
      // The source protocol driver calls this only on the shared migrator's
      // exact committed phase; the maintenance socket rechecks the live PID.
      await query(`BEGIN; ${verify(reservation, false)}
        ALTER ROLE "${roles.migrator}" NOLOGIN PASSWORD NULL;
        ALTER DATABASE "${database}" ALLOW_CONNECTIONS true;
        COMMIT;`)
    },
  }
}
