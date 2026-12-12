import { describe, expect, test } from 'bun:test'
import {
  managedAdmissionController,
  managedForwardAdmissionController,
  sourceScramVerifier,
} from './source-managed-admission'

const identity = { database: 'ficus', oid: 42, systemIdentifier: '7718239576926081072' }
const roles = { owner: 'ficus_owner_1946', migrator: 'ficus_migrator_1946', runtime: 'ficus_runtime_1946' }
const reservation = {
  pid: 935,
  login: roles.migrator,
  nonce: '8b218e54-9552-428a-8462-4d33d6001672',
  startedAt: '2026-12-12T00:00:00.123456Z',
}

describe('managed PostgreSQL source admission', () => {
  test('verifies the live scoped reservation and only drains clients of the exact target', async () => {
    const statements: string[] = []
    const admission = managedAdmissionController(identity, roles, async (sql) => {
      statements.push(sql)
      return ''
    })
    await admission.closeAndDrain(reservation)
    expect(statements).toHaveLength(3)
    expect(statements[0]).toContain('oid = 42')
    expect(statements[0]).toContain("datname = 'ficus'")
    expect(statements[0]).toContain("system_identifier::text = '7718239576926081072'")
    expect(statements[0]).toContain('pid = 935')
    expect(statements[0]).toContain(reservation.nonce)
    expect(statements[0]).toContain(reservation.startedAt)
    expect(statements[0]).toContain('ALTER DATABASE "ficus" ALLOW_CONNECTIONS false')
    expect(statements[0]).toContain('ALTER ROLE postgres NOLOGIN PASSWORD NULL')
    expect(statements[1]).toContain('datid = 42 AND pid <> 935')
    expect(statements[2]).toContain('datallowconn = false')
    await admission.reopen(reservation)
    expect(statements[3]).toContain('datallowconn = false')
    expect(statements[3]).toContain('ALTER ROLE "ficus_migrator_1946" NOLOGIN PASSWORD NULL')
    expect(statements[3]).toContain('ALTER DATABASE "ficus" ALLOW_CONNECTIONS true')
  })

  test('refuses an unrelated or malformed reservation before changing admission', async () => {
    const statements: string[] = []
    const admission = managedAdmissionController(identity, roles, async (sql) => {
      statements.push(sql)
      return ''
    })
    await expect(admission.closeAndDrain({ ...reservation, login: 'other' })).rejects.toThrow('reservation is invalid')
    await expect(admission.reopen({ ...reservation, startedAt: 'now' })).rejects.toThrow('reservation is invalid')
    expect(statements).toEqual([])
  })

  test('forward closes for the live reservation, then retires and drains the new login without touching the serving credential', async () => {
    const statements: string[] = []
    const admission = managedForwardAdmissionController(
      identity,
      roles,
      ['postgres', roles.owner, 'earlier_migrator'],
      async (sql) => {
        statements.push(sql)
        return ''
      }
    )
    await admission.closeAndDrain(reservation)
    expect(statements[0]).toContain('ALTER DATABASE "ficus" ALLOW_CONNECTIONS false')
    expect(statements[0]).toContain(`application_name = 'ficus-schema-contract:${reservation.nonce}'`)
    expect(statements[0]).not.toContain('ALTER ROLE')
    await admission.retireAndReopen(reservation)
    expect(statements[3]).toContain('datallowconn = false')
    expect(statements[3]).toContain('earlier_migrator')
    expect(statements[3]).toContain('ALTER ROLE "ficus_migrator_1946" NOLOGIN PASSWORD NULL')
    expect(statements[3]).not.toContain('ALLOW_CONNECTIONS true')
    expect(statements[4]).toContain("datid = 42 AND usename = 'ficus_migrator_1946'")
    expect(statements[5]).toContain('NOT rolcanlogin')
    expect(statements[5]).toContain('ALTER DATABASE "ficus" ALLOW_CONNECTIONS true')
    expect(statements.join('\n')).not.toContain('ALTER ROLE "ficus_runtime_1946"')
  })

  test('forward does not publish open admission if retiring the scoped login fails', async () => {
    const statements: string[] = []
    const admission = managedForwardAdmissionController(identity, roles, ['postgres', roles.owner], async (sql) => {
      statements.push(sql)
      if (sql.includes('ALTER ROLE')) throw new Error('fixture retirement refusal')
      return ''
    })
    await expect(admission.retireAndReopen(reservation)).rejects.toThrow('fixture retirement refusal')
    expect(statements).toHaveLength(1)
    expect(statements[0]).not.toContain('ALLOW_CONNECTIONS true')
  })

  test('uses salted SCRAM verifiers rather than putting serving passwords in control SQL', () => {
    const password = '0123456789abcdef'.repeat(4)
    const a = sourceScramVerifier(password)
    const b = sourceScramVerifier(password)
    expect(a).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/)
    expect(a).not.toContain(password)
    expect(a).not.toBe(b)
  })
})
