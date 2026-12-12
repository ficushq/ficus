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

  function verify(reservation: SourceContractReservation, open: boolean) {
    const backend = exactBackend(reservation)
    return `DO $ficus_admission$ BEGIN
      IF current_database() <> 'postgres' OR NOT EXISTS
        (SELECT 1 FROM pg_control_system() WHERE system_identifier::text = '${systemIdentifier}')
        OR NOT EXISTS (SELECT 1 FROM pg_database WHERE oid = ${oid} AND datname = '${database}'
          AND pg_get_userbyid(datdba) = '${roles.owner}' AND datallowconn = ${open})
        OR NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${backend})
        OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roles.migrator}' AND rolcanlogin)
        OR EXISTS (SELECT 1 FROM pg_prepared_xacts WHERE database = '${database}')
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

  return {
    async closeAndDrain(reservation) {
      await query(`BEGIN; ${verify(reservation, true)}
        ALTER DATABASE "${database}" ALLOW_CONNECTIONS false;
        ALTER ROLE postgres NOLOGIN PASSWORD NULL;
        COMMIT;`)
      await query(`SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE ${otherClients(reservation)}`)
      await query(verify(reservation, false))
    },
    async reopen(reservation) {
      // The source protocol driver calls this only on the shared migrator's
      // exact committed phase; the maintenance socket rechecks the live PID.
      await query(`BEGIN; ${verify(reservation, false)}
        ALTER ROLE "${roles.migrator}" NOLOGIN PASSWORD NULL;
        ALTER DATABASE "${database}" ALLOW_CONNECTIONS true;
        COMMIT;`)
    },
  }
}
