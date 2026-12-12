import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  verifyInitialSourceContractCli,
  reopenManagedSourceContract,
  type SourceContractInput,
} from './source-contract-protocol'

let root: string
let input: SourceContractInput
let events: string[]
const instanceId = 'b578af45-dacb-4ba2-b48a-08c1893069f5'

function coreFixture({ wrongTarget = false, stopAfterFence = false } = {}) {
  const entry = join(input.stage, 'apps/core/dist/migrate.js')
  const phasePath = join(root, 'test-phase.json')
  const eventPath = join(root, 'test-events')
  writeFileSync(
    entry,
    `
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
const phasePath = ${JSON.stringify(phasePath)};
const eventPath = ${JSON.stringify(eventPath)};
const [prefix, label, command, operation, nonce, phase] = process.argv.slice(2);
if (prefix !== '--schema-contract-source' || label !== 'ficus') process.exit(2);
const read = () => existsSync(phasePath) ? JSON.parse(readFileSync(phasePath, 'utf8')) : null;
const write = (state) => {
  const pending = phasePath + '.' + process.pid;
  writeFileSync(pending, JSON.stringify(state));
  renameSync(pending, phasePath);
};
const wait = async (phase) => {
  const until = Date.now() + 5000;
  while (Date.now() < until) { if (read()?.phase === phase) return; await Bun.sleep(5); }
  process.exit(3);
};
if (command === '--schema-contract-status') console.log(JSON.stringify(read()));
else if (command === '--schema-contract-migrate') {
  if (process.env.DATABASE_URL !== '${input.migratorUrl}') process.exit(4);
  if (!existsSync(process.env.FICUS_SCHEMA_CONTRACT_RUNTIME_DSN_FILE)) process.exit(5);
  write({ schemaVersion: 1, contract: 'work-stream-assignees-v1', operationId: '${instanceId}',
    artifact: { sha: '${input.commit}', digest: '${input.digest}' }, database: { name: 'ficus', oid: ${wrongTarget ? 99 : 42} },
    phase: 'reserved', reservedBackend: { pid: 7, login: 'migrator', nonce: '1d44ddaf-bc88-4698-88c6-d5f64480cd6d', startedAt: '2026-12-12T00:00:00.123456Z' } });
  await wait('fenced');
  if (${stopAfterFence}) process.exit(6);
  write({ ...read(), phase: 'committed' });
  await wait('reopened');
} else if (command === '--schema-contract-ack') {
  const current = read();
  if (operation !== '${instanceId}' || nonce !== current.reservedBackend.nonce) process.exit(7);
  if (phase === 'fenced' && current.phase !== 'reserved' || phase === 'reopened' && current.phase !== 'committed') process.exit(8);
  appendFileSync(eventPath, 'ack:' + phase + '\\n');
  write({ ...current, phase });
} else if (command === '--schema-contract-verify-reopened') {
  if (read()?.phase !== 'reopened' || process.env.DATABASE_URL !== '${input.runtimeUrl}') process.exit(9);
  appendFileSync(eventPath, 'verify-runtime\\n');
} else process.exit(10);
`
  )
  return { eventPath, phasePath }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ficus-source-protocol-'))
  const lock = join(root, 'operation.lock')
  const stage = join(lock, 'release')
  mkdirSync(join(stage, 'apps/core/dist'), { recursive: true, mode: 0o700 })
  events = []
  input = {
    stage,
    label: 'ficus',
    operationId: instanceId,
    commit: 'a'.repeat(40),
    digest: `sha256:${'b'.repeat(64)}`,
    database: { name: 'ficus', oid: 42 },
    ownerRole: 'owner',
    retiredRoles: ['owner', 'legacy'],
    administrativeRoles: ['control'],
    runtimeUrl: 'postgres://runtime:fixture@127.0.0.1:5432/ficus',
    migratorUrl: 'postgres://migrator:fixture@127.0.0.1:5432/ficus',
  }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('managed source phase coordination', () => {
  test('can prove the exact staged controller before a runtime credential has been allocated', async () => {
    const { phasePath } = coreFixture()
    await verifyInitialSourceContractCli(input)
    expect(existsSync(join(root, 'operation.lock/runtime.dsn'))).toBe(false)
    writeFileSync(phasePath, JSON.stringify({ phase: 'committing' }))
    await expect(verifyInitialSourceContractCli(input)).rejects.toThrow(
      'existing source schema contract requires verified recovery'
    )
  })

  test('uses the exact scoped staged CLI and fences only its reserved backend before reenabling admission', async () => {
    const { eventPath } = coreFixture()
    const runtimePath = await reopenManagedSourceContract(input, {
      closeAndDrain: async (reservation) => {
        expect(reservation.pid).toBe(7)
        expect(existsSync(eventPath)).toBe(false)
        events.push('drain')
      },
      reopen: async (reservation) => {
        expect(reservation.login).toBe('migrator')
        expect(readFileSync(eventPath, 'utf8')).toBe('ack:fenced\n')
        events.push('reopen')
      },
    })
    expect(events).toEqual(['drain', 'reopen'])
    expect(readFileSync(eventPath, 'utf8')).toBe('ack:fenced\nack:reopened\nverify-runtime\n')
    expect(lstatSync(runtimePath).mode & 0o777).toBe(0o600)
  })

  test('does not touch admission for a reservation on a different database OID', async () => {
    const { eventPath } = coreFixture({ wrongTarget: true })
    await expect(
      reopenManagedSourceContract(input, {
        closeAndDrain: async () => {
          events.push('drain')
        },
        reopen: async () => {
          events.push('reopen')
        },
      })
    ).rejects.toThrow('different release or database')
    expect(events).toEqual([])
    expect(existsSync(eventPath)).toBe(false)
  })

  test('leaves an interrupted committing record alone instead of resuming an unknown migration', async () => {
    const { eventPath, phasePath } = coreFixture()
    writeFileSync(phasePath, JSON.stringify({ phase: 'committing' }))
    await expect(
      reopenManagedSourceContract(input, {
        closeAndDrain: async () => {
          events.push('drain')
        },
        reopen: async () => {
          events.push('reopen')
        },
      })
    ).rejects.toThrow('existing source schema contract requires verified recovery')
    expect(JSON.parse(readFileSync(phasePath, 'utf8'))).toEqual({ phase: 'committing' })
    expect(events).toEqual([])
    expect(existsSync(eventPath)).toBe(false)
    expect(existsSync(join(root, 'operation.lock/runtime.dsn'))).toBe(false)
  })

  test('does not reopen after the shared migrator is lost in the fenced phase', async () => {
    const { eventPath } = coreFixture({ stopAfterFence: true })
    await expect(
      reopenManagedSourceContract(input, {
        closeAndDrain: async () => {
          events.push('drain')
        },
        reopen: async () => {
          events.push('reopen')
        },
      })
    ).rejects.toThrow('exited before completing the contract')
    expect(events).toEqual(['drain'])
    expect(readFileSync(eventPath, 'utf8')).toBe('ack:fenced\n')
  })
})
