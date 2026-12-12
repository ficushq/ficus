import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  adoptManagedSourceContract,
  verifyManagedSourceForwardCandidate,
  type SourceForwardContractInput,
} from './source-contract-protocol'

const operationId = 'b578af45-dacb-4ba2-b48a-08c1893069f5'
const baseOperationId = '1d44ddaf-bc88-4698-88c6-d5f64480cd6d'
const nonce = 'a3485d7f-30bc-4410-8f1c-72aa4c29489d'
let root: string
let input: SourceForwardContractInput
let eventsPath: string
let statusPath: string
let activeDsn: string

function fixture(stopAfterCommit = false) {
  writeFileSync(
    join(input.stage, 'apps/core/dist/migrate.js'),
    `
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
const [source, label, command, operation, nonce, phase] = process.argv.slice(2);
const statusPath = ${JSON.stringify(statusPath)};
const eventsPath = ${JSON.stringify(eventsPath)};
const read = () => existsSync(statusPath) ? JSON.parse(readFileSync(statusPath, 'utf8')) : null;
const write = (state) => {
  const file = statusPath + '.' + process.pid;
  writeFileSync(file, JSON.stringify(state));
  renameSync(file, statusPath);
};
if (source !== '--schema-contract-source' || label !== 'ficus' || process.env.FICUS_ROOT !== ${JSON.stringify(input.stage)} ||
    process.env.FICUS_SCHEMA_CONTRACT_OPERATION_ID !== '${operationId}') process.exit(2);
if (command === '--schema-contract-forward-check') {
  if (process.env.DATABASE_URL !== '${input.runtimeUrl}' || process.env.FICUS_SCHEMA_CONTRACT_FORWARD_MIGRATOR_ROLE || read() !== null) process.exit(10);
  appendFileSync(eventsPath, 'runtime checked candidate journal\\n');
  process.exit(0);
}
if (process.env.FICUS_SCHEMA_CONTRACT_FORWARD_MIGRATOR_ROLE !== 'forward_migrator') process.exit(2);
if (command === '--schema-contract-forward-status') {
  if (process.env.DATABASE_URL) process.exit(3);
  console.log(JSON.stringify(read()));
} else if (command === '--schema-contract-adopt-artifact') {
  if (process.env.DATABASE_URL !== '${input.migratorUrl}') process.exit(4);
  write({ schemaVersion: 1, contract: 'work-stream-assignees-v1', operationId: '${operationId}', baseOperationId: '${baseOperationId}',
    artifact: { sha: '${input.commit}', digest: '${input.digest}' }, database: { name: 'ficus', oid: 42 },
    phase: 'reserved', migratorRole: 'forward_migrator', reservedBackend: { pid: 7,
    login: 'forward_migrator', nonce: '${nonce}', startedAt: '2026-12-12T00:00:00.123456Z' } });
  const until = Date.now() + 5000;
  while (Date.now() < until && read()?.phase !== 'fenced') await Bun.sleep(5);
  if (read()?.phase !== 'fenced') process.exit(5);
  write({ ...read(), phase: 'committed' });
  appendFileSync(eventsPath, 'migrator exit\\n');
  process.exit(${stopAfterCommit ? 6 : 0});
} else if (command === '--schema-contract-forward-ack') {
  if (process.env.DATABASE_URL || operation !== '${operationId}' || nonce !== '${nonce}' || phase !== 'fenced' || read()?.phase !== 'reserved') process.exit(7);
  appendFileSync(eventsPath, 'ack fenced\\n');
  write({ ...read(), phase });
} else if (command === '--schema-contract-forward-finalize') {
  if (process.env.DATABASE_URL !== '${input.runtimeUrl}' || operation !== '${operationId}' || nonce !== '${nonce}' || read()?.phase !== 'committed') process.exit(8);
  appendFileSync(eventsPath, 'verified original runtime\\n');
  write({ ...read(), phase: 'reopened' });
} else process.exit(9);
`
  )
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ficus-source-forward-'))
  const stage = join(root, `forward-${operationId}.lock/release`)
  mkdirSync(join(stage, 'apps/core/dist'), { recursive: true })
  mkdirSync(join(root, 'operation.lock'))
  eventsPath = join(root, 'events')
  statusPath = join(root, 'forward-state')
  activeDsn = join(root, 'operation.lock/runtime.dsn')
  input = {
    stage,
    label: 'ficus',
    operationId,
    baseOperationId,
    commit: 'a'.repeat(40),
    digest: `sha256:${'b'.repeat(64)}`,
    database: { name: 'ficus', oid: 42 },
    migratorUrl: 'postgres://forward_migrator:fixture@127.0.0.1:5432/ficus',
    runtimeUrl: 'postgres://original_runtime:fixture@127.0.0.1:5432/ficus',
  }
  writeFileSync(activeDsn, input.runtimeUrl + '\n', { mode: 0o600 })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('managed source forward command', () => {
  test('checks compatibility as the original runtime without creating a hold or needing a new migration credential', async () => {
    fixture()
    await verifyManagedSourceForwardCandidate(input)
    expect(readFileSync(eventsPath, 'utf8')).toBe('runtime checked candidate journal\n')
    writeFileSync(statusPath, JSON.stringify({ phase: 'committing', operationId: baseOperationId }))
    await expect(verifyManagedSourceForwardCandidate(input)).rejects.toThrow(
      'staged Core schema contract command failed'
    )
    expect(JSON.parse(readFileSync(statusPath, 'utf8')).phase).toBe('committing')
  })

  test('holds the running pair before closing and finalizes with only the original runtime credential', async () => {
    fixture()
    const order: string[] = []
    await adoptManagedSourceContract(input, {
      holdRuntime: async (verify) => {
        await verify()
        order.push('hold')
        await verify()
      },
      closeAndDrain: async (reservation) => {
        expect(reservation.login).toBe('forward_migrator')
        order.push('close')
      },
      retireAndReopen: async (reservation) => {
        expect(reservation.nonce).toBe(nonce)
        expect(readFileSync(eventsPath, 'utf8')).toBe('ack fenced\nmigrator exit\n')
        order.push('retire then reopen')
      },
    })
    expect(order).toEqual(['hold', 'close', 'retire then reopen'])
    expect(readFileSync(eventsPath, 'utf8')).toBe('ack fenced\nmigrator exit\nverified original runtime\n')
    expect(readFileSync(activeDsn, 'utf8')).toBe(input.runtimeUrl + '\n')
  })

  test('does not reopen when the exact child fails, even if it published committed', async () => {
    fixture(true)
    let reopened = false
    await expect(
      adoptManagedSourceContract(input, {
        holdRuntime: async () => {},
        closeAndDrain: async () => {},
        retireAndReopen: async () => {
          reopened = true
        },
      })
    ).rejects.toThrow('forward migrator did not finish cleanly')
    expect(reopened).toBe(false)
    expect(JSON.parse(readFileSync(statusPath, 'utf8')).phase).toBe('committed')
  })

  test('does not close admission if the protected reservation changes while the native services stop', async () => {
    fixture()
    let changedAdmission = false
    await expect(
      adoptManagedSourceContract(input, {
        holdRuntime: async () => {
          const record = JSON.parse(readFileSync(statusPath, 'utf8'))
          record.reservedBackend.pid += 1
          writeFileSync(statusPath, JSON.stringify(record))
        },
        closeAndDrain: async () => {
          changedAdmission = true
        },
        retireAndReopen: async () => {
          changedAdmission = true
        },
      })
    ).rejects.toThrow('forward hold changed before fencing')
    expect(changedAdmission).toBe(false)
  })

  test('does not start a new reservation over an unresolved prior operation', async () => {
    fixture()
    writeFileSync(statusPath, JSON.stringify({ phase: 'committing', operationId: baseOperationId }))
    const unexpected = async () => {
      throw new Error('unexpected mutation')
    }
    await expect(
      adoptManagedSourceContract(input, {
        holdRuntime: unexpected,
        closeAndDrain: unexpected,
        retireAndReopen: unexpected,
      })
    ).rejects.toThrow('existing source forward operation requires checked recovery')
    expect(JSON.parse(readFileSync(statusPath, 'utf8')).phase).toBe('committing')
  })
})
