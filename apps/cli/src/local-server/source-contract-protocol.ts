import { open } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const contract = 'work-stream-assignees-v1'
const timeouts = { control: 30_000, reservation: 90_000, migration: 900_000, shutdown: 30_000 }

export interface SourceContractPin {
  stage: string
  label: string
  operationId: string
  commit: string
  digest: string
  database: { name: string; oid: number }
}

export interface SourceContractInput extends SourceContractPin {
  ownerRole: string
  retiredRoles: string[]
  administrativeRoles: string[]
  runtimeUrl: string
  migratorUrl: string
}
export interface SourceContractReservation {
  pid: number
  login: string
  nonce: string
  startedAt: string
}
export interface SourceAdmissionController {
  closeAndDrain(reservation: SourceContractReservation): Promise<void>
  reopen(reservation: SourceContractReservation): Promise<void>
}
interface Snapshot {
  schemaVersion?: number
  contract?: string
  operationId?: string
  phase?: string
  artifact?: { sha?: string; digest?: string }
  database?: { name?: string; oid?: number }
  reservedBackend?: SourceContractReservation
}

function assertClaim(state: Snapshot | null, input: SourceContractInput): asserts state is Snapshot {
  if (
    state?.schemaVersion !== 1 ||
    state.contract !== contract ||
    state.operationId !== input.operationId ||
    state.artifact?.sha !== input.commit ||
    state.artifact?.digest !== input.digest ||
    state.database?.name !== input.database.name ||
    state.database?.oid !== input.database.oid
  )
    throw new Error('The schema contract reservation identifies a different release or database')
}

function reservation(state: Snapshot, login: string): SourceContractReservation {
  const backend = state.reservedBackend
  if (
    !backend ||
    !Number.isInteger(backend.pid) ||
    backend.pid <= 0 ||
    backend.pid > 0x7fffffff ||
    backend.login !== login ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(backend.nonce) ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(backend.startedAt)
  )
    throw new Error('The source schema reservation does not identify the scoped migration backend')
  return backend
}

async function cleanExit(proc: { exited: Promise<number>; kill(): void }, timeout: number) {
  const timer = setTimeout(() => proc.kill(), timeout)
  try {
    return (await proc.exited) === 0
  } finally {
    clearTimeout(timer)
  }
}

function sourceCommand(pin: SourceContractPin) {
  const entry = join(pin.stage, 'apps/core/dist/migrate.js')
  return [process.execPath, '--no-env-file', '--no-install', entry, '--schema-contract-source', pin.label]
}

function sourcePinEnv(pin: SourceContractPin) {
  return {
    FICUS_ROOT: pin.stage,
    FICUS_EXPECTED_ARTIFACT_SHA: pin.commit,
    FICUS_EXPECTED_ARTIFACT_DIGEST: pin.digest,
    FICUS_EXPECTED_ARTIFACT_CONTRACT: contract,
    FICUS_SCHEMA_CONTRACT_OPERATION_ID: pin.operationId,
    FICUS_SCHEMA_CONTRACT_DATABASE_NAME: pin.database.name,
    FICUS_SCHEMA_CONTRACT_DATABASE_OID: String(pin.database.oid),
  }
}

async function control(pin: SourceContractPin, env: Record<string, string>, args: string[]) {
  const proc = Bun.spawn([...sourceCommand(pin), ...args], {
    cwd: pin.stage,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const [success, out] = await Promise.all([cleanExit(proc, timeouts.control), new Response(proc.stdout).text()])
  if (!success) throw new Error('The staged Core schema contract command failed')
  return out
}

/** Prove the staged source controller and absent first-activation phase before creating roles or credentials. */
export async function verifyInitialSourceContractCli(pin: SourceContractPin): Promise<void> {
  const status = JSON.parse(await control(pin, sourcePinEnv(pin), ['--schema-contract-status'])) as Snapshot | null
  if (status !== null) throw new Error('An existing source schema contract requires verified recovery')
}

/**
 * Drive the shared migrator only after the source-specific adapter has prepared
 * a protected owner and scoped credentials. This function deliberately stops at
 * reopened verification. Starting and confirming both runtime services is a
 * separate step. A lost or ambiguous reservation is never reopened here.
 */
export async function reopenManagedSourceContract(
  input: SourceContractInput,
  admission: SourceAdmissionController
): Promise<string> {
  const lock = dirname(input.stage)
  const runtimePath = join(lock, 'runtime.dsn')
  const migrationRole = decodeURIComponent(new URL(input.migratorUrl).username)
  const env = {
    ...sourcePinEnv(input),
    FICUS_SCHEMA_CONTRACT_OWNER_ROLE: input.ownerRole,
    FICUS_SCHEMA_CONTRACT_RETIRED_ROLES_JSON: JSON.stringify(input.retiredRoles),
    FICUS_SCHEMA_CONTRACT_ADMINISTRATIVE_ROLES_JSON: JSON.stringify(input.administrativeRoles),
    FICUS_SCHEMA_CONTRACT_RUNTIME_DSN_FILE: runtimePath,
  }
  const status = async (): Promise<Snapshot | null> =>
    JSON.parse(await control(input, env, ['--schema-contract-status']))

  await verifyInitialSourceContractCli(input)
  const runtimeFile = await open(runtimePath, 'wx', 0o600)
  try {
    await runtimeFile.writeFile(input.runtimeUrl + '\n')
    await runtimeFile.sync()
  } finally {
    await runtimeFile.close()
  }
  const lockDirectory = await open(lock, 'r')
  try {
    await lockDirectory.sync()
  } finally {
    await lockDirectory.close()
  }

  const child = Bun.spawn([...sourceCommand(input), '--schema-contract-migrate'], {
    cwd: input.stage,
    env: { ...env, DATABASE_URL: input.migratorUrl },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const waitForPhase = async (expected: string, inFlight: string[], timeout: number) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error('The staged Core migrator exited before completing the contract')
      const current = await status()
      if (current !== null) {
        assertClaim(current, input)
        if (current.phase === expected) return reservation(current, migrationRole)
        if (!current.phase || !inFlight.includes(current.phase))
          throw new Error('The source schema contract moved to an unexpected phase')
      } else if (expected !== 'reserved') {
        throw new Error('The source schema contract lost its phase record')
      }
      await Bun.sleep(100)
    }
    throw new Error(`The staged Core migrator did not reach the ${expected} phase`)
  }
  const acknowledge = (backend: SourceContractReservation, phase: 'fenced' | 'reopened') =>
    control(input, env, ['--schema-contract-ack', input.operationId, backend.nonce, phase])
  try {
    const backend = await waitForPhase('reserved', ['reserving'], timeouts.reservation)
    await admission.closeAndDrain(backend)
    await acknowledge(backend, 'fenced')
    const committed = await waitForPhase('committed', ['fenced', 'committing'], timeouts.migration)
    if (backend.pid !== committed.pid || backend.nonce !== committed.nonce || backend.startedAt !== committed.startedAt)
      throw new Error('The source schema contract changed its reserved backend')
    await admission.reopen(backend)
    await acknowledge(backend, 'reopened')
    if (!(await cleanExit(child, timeouts.shutdown)))
      throw new Error('The staged Core migrator could not verify the database reopening')
    await control(input, { ...env, DATABASE_URL: input.runtimeUrl }, ['--schema-contract-verify-reopened'])
    return runtimePath
  } finally {
    if (child.exitCode === null) child.kill()
    await child.exited
  }
}
