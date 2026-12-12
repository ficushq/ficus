import { expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  authorizeSourceWorkStreamContract,
  verifySourceContractRelease,
  readSourceContractRuntimeUrl,
  loadSourceServingContract,
  confirmSourceServingContract,
} from './work-stream-contract-source'
import { WORK_STREAM_SCHEMA_CONTRACT } from './work-stream-contract-fence'
import {
  adoptWorkStreamContractArtifact,
  initializeForwardWorkStreamContract,
  advanceWorkStreamContract,
  type WorkStreamContractRecord,
} from './work-stream-contract-phase'
import { forwardContractPath } from './work-stream-contract-forward'

test('the source schema controller is bound to one registered parent, staged release and database', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ficus-source-controller-')))
  try {
    const label = 'ficus-test'
    const root = join(home, 'checkout')
    const cli = join(home, '.ficus', 'cli')
    const scope = join(cli, 'schema-activation', label)
    const lock = join(scope, 'operation.lock')
    const stage = join(lock, 'release')
    const entry = join(stage, 'apps/core/dist/migrate.js')
    const ownerFile = join(lock, 'owner.json')
    await mkdir(root)
    await mkdir(stage, { recursive: true, mode: 0o700 })
    await writeFile(
      join(cli, 'local-server.json'),
      JSON.stringify({ version: 3, instances: { [label]: { root, identity: 2 } } }),
      { mode: 0o600 }
    )
    const files = [
      'dist/index.js',
      'dist/worker.js',
      'dist/migrate.js',
      'drizzle/meta/_journal.json',
      'drizzle/0000_bootstrap.sql',
    ]
    const digest = createHash('sha256')
    for (const file of files) {
      const actual = join(stage, 'apps/core', file)
      await mkdir(dirname(actual), { recursive: true, mode: 0o700 })
      await writeFile(actual, file, { mode: 0o400 })
      digest.update(file).update('\0').update(createHash('sha256').update(file).digest()).update('\0')
    }
    const owner = {
      schemaVersion: 1,
      pid: process.pid,
      root,
      label,
      operationId: randomUUID(),
      commit: 'a'.repeat(40),
      digest: `sha256:${digest.digest('hex')}`,
      schemaContract: WORK_STREAM_SCHEMA_CONTRACT,
      target: {
        containerId: 'b'.repeat(64),
        imageId: `sha256:${'c'.repeat(64)}`,
        volume: 'ficus-db',
        database: 'fixture',
        oid: 19783,
        systemIdentifier: '19783000002',
      },
    }
    const env = {
      FICUS_EXPECTED_ARTIFACT_SHA: owner.commit,
      FICUS_EXPECTED_ARTIFACT_DIGEST: owner.digest,
      FICUS_EXPECTED_ARTIFACT_CONTRACT: owner.schemaContract,
      FICUS_SCHEMA_CONTRACT_OPERATION_ID: owner.operationId,
      FICUS_SCHEMA_CONTRACT_DATABASE_NAME: owner.target.database,
      FICUS_SCHEMA_CONTRACT_DATABASE_OID: String(owner.target.oid),
    }
    const caller = { home, parentPid: process.pid, script: entry, uid: process.getuid!(), env }
    const writeOwner = (change = {}) => writeFile(ownerFile, JSON.stringify({ ...owner, ...change }), { mode: 0o600 })
    await writeOwner()
    const authorized = await authorizeSourceWorkStreamContract(label, stage, caller)
    expect(authorized.recordPath).toBe(join(scope, 'core-schema-contract.json'))
    expect(authorized.database).toEqual({ name: 'fixture', oid: 19783 })
    await verifySourceContractRelease(authorized)
    await expect(authorizeSourceWorkStreamContract('../elsewhere', stage, caller)).rejects.toThrow(
      'registered instance label'
    )
    await expect(authorizeSourceWorkStreamContract(label, stage, { ...caller, parentPid: 1 })).rejects.toThrow('parent')
    await expect(
      authorizeSourceWorkStreamContract(label, stage, { ...caller, script: join(root, 'migrate.js') })
    ).rejects.toThrow('staged release')
    await expect(
      authorizeSourceWorkStreamContract(label, stage, {
        ...caller,
        env: { ...env, FICUS_SCHEMA_CONTRACT_DATABASE_OID: '233' },
      })
    ).rejects.toThrow('database identity')
    await chmod(entry, 0o600)
    await writeFile(entry, 'not the authorized bundle')
    await expect(verifySourceContractRelease(authorized)).rejects.toThrow('digest does not match')
    await chmod(lock, 0o775)
    await expect(authorizeSourceWorkStreamContract(label, stage, caller)).rejects.toThrow(
      'protected source activation directory'
    )
    await chmod(lock, 0o700)
    const runtimePath = join(lock, 'runtime.dsn')
    const migratorUrl = new URL('postgres://migrator:fixture@127.0.0.1:4000/fixture')
    await symlink(ownerFile, runtimePath)
    await expect(readSourceContractRuntimeUrl(authorized, runtimePath, migratorUrl)).rejects.toThrow('not protected')
    await rm(runtimePath)
    await writeFile(runtimePath, 'postgres://runtime:fixture@127.0.0.1:4000/fixture', { mode: 0o600 })
    expect((await readSourceContractRuntimeUrl(authorized, runtimePath, migratorUrl)).username).toBe('runtime')

    // Neither an absent phase record nor a committing claim authorizes the new processes.
    await writeFile(entry, 'dist/migrate.js')
    await cp(join(stage, 'apps'), join(root, 'apps'), { recursive: true })
    const api = {
      ...caller,
      script: join(root, 'apps/core/dist/index.js'),
      parentPid: 1,
      env: {
        DATABASE_URL: 'postgres://legacy:fixture@127.0.0.1:9999/legacy',
        FICUS_RUNTIME_INSTANCE_ID: 'ambient-old-instance',
      },
    }
    await expect(loadSourceServingContract(root, api)).rejects.toThrow('reopened or active')
    const record = {
      schemaVersion: 1,
      contract: WORK_STREAM_SCHEMA_CONTRACT,
      operationId: owner.operationId,
      artifact: { sha: owner.commit, digest: owner.digest },
      phase: 'committing',
      database: authorized.database,
      fence: { runtimeRole: 'runtime', ownerRole: 'legacy', retiredRoles: ['legacy'] },
      reservedBackend: { pid: 21, login: 'migrator', startedAt: '2026-12-12T02:59:00Z', nonce: randomUUID() },
    }
    const writePhase = () => writeFile(authorized.recordPath, JSON.stringify(record), { mode: 0o600 })
    await writePhase()
    await expect(loadSourceServingContract(root, api)).rejects.toThrow('reopened or active')
    record.phase = 'reopened'
    await writePhase()
    const runtime = await loadSourceServingContract(root, api)
    expect(new URL(runtime.databaseUrl).username).toBe('runtime')
    const connectionProbe = Bun.spawnSync(
      [
        'bun',
        '--no-env-file',
        '--eval',
        `
        import { configureSourceRuntimeConnection, getConnectionString, getDirectConnectionString, isTransactionPooled } from './connection.ts';
        const selected = process.env.FIXTURE_RUNTIME_URL;
        configureSourceRuntimeConnection(selected);
        if (getConnectionString() !== selected || getDirectConnectionString() !== selected || isTransactionPooled()) process.exit(1);
        try { configureSourceRuntimeConnection('postgres://wrong:fixture@127.0.0.1:5432/wrong'); process.exit(2); }
        catch { process.exit(0); }
      `,
      ],
      {
        cwd: import.meta.dir,
        env: {
          ...process.env,
          FIXTURE_RUNTIME_URL: runtime.databaseUrl,
          DATABASE_URL: 'postgres://legacy:fixture@127.0.0.1:9999/legacy',
          DATABASE_DIRECT_URL: 'postgres://legacy-direct:fixture@127.0.0.1:9999/legacy',
          DATABASE_POOL_MODE: 'transaction',
        },
        stdout: 'ignore',
        stderr: 'pipe',
      }
    )
    expect(connectionProbe.exitCode, connectionProbe.stderr.toString()).toBe(0)

    expect(runtime.record.operationId).toBe(owner.operationId)
    const worker = { ...api, script: join(root, 'apps/core/dist/worker.js') }
    expect((await loadSourceServingContract(root, worker)).record.operationId).toBe(owner.operationId)
    let databaseProofs = 0
    const verifyDatabase = async () => {
      databaseProofs++
    }
    await expect(confirmSourceServingContract(root, runtime, verifyDatabase, () => false, api)).resolves.toBe(false)
    expect(databaseProofs).toBe(0)
    await expect(
      confirmSourceServingContract(
        root,
        runtime,
        async () => {
          throw new Error('database fenced')
        },
        () => true,
        api
      )
    ).rejects.toThrow('database fenced')
    expect((await loadSourceServingContract(root, api)).record.phase).toBe('reopened')
    let stillReady = true
    await expect(
      confirmSourceServingContract(
        root,
        runtime,
        async () => {
          stillReady = false
        },
        () => stillReady,
        api
      )
    ).resolves.toBe(false)
    expect((await loadSourceServingContract(root, api)).record.phase).toBe('reopened')
    await expect(confirmSourceServingContract(root, runtime, verifyDatabase, () => true, worker)).rejects.toThrow(
      'API bundle'
    )
    await expect(confirmSourceServingContract(root, runtime, verifyDatabase, () => true, api)).resolves.toBe(true)
    expect(databaseProofs).toBe(1)
    const current = await loadSourceServingContract(root, api)
    expect(current.record.phase).toBe('active')
    const operationId = randomUUID()
    const forwardLock = join(scope, `forward-${operationId}.lock`)
    const laterStage = join(forwardLock, 'release')
    const laterCommit = '9'.repeat(40)
    await mkdir(laterStage, { recursive: true, mode: 0o700 })
    await cp(join(stage, 'apps'), join(laterStage, 'apps'), { recursive: true })
    await writeFile(join(forwardLock, 'owner.json'), JSON.stringify({ ...owner, operationId, commit: laterCommit }), {
      mode: 0o600,
    })
    const later = await authorizeSourceWorkStreamContract(
      label,
      laterStage,
      {
        ...caller,
        script: join(laterStage, 'apps/core/dist/migrate.js'),
        env: { ...env, FICUS_SCHEMA_CONTRACT_OPERATION_ID: operationId, FICUS_EXPECTED_ARTIFACT_SHA: laterCommit },
      },
      true
    )
    expect(later.runtimePath).toBe(runtimePath)
    const forwardPath = forwardContractPath(authorized.recordPath)
    let forwardRecord: WorkStreamContractRecord = {
      ...current.record,
      operationId,
      artifact: { ...current.record.artifact, sha: laterCommit },
      baseOperationId: current.record.operationId,
      migratorRole: 'new-scoped-migrator',
      reservedBackend: undefined,
      phase: 'reserving',
    }
    await initializeForwardWorkStreamContract(forwardPath, current.record, forwardRecord)
    await expect(loadSourceServingContract(root, worker)).rejects.toThrow('held by a forward schema migration')
    forwardRecord = await advanceWorkStreamContract(forwardPath, forwardRecord, {
      phase: 'reserved',
      reservedBackend: { ...record.reservedBackend, login: 'new-scoped-migrator' },
    })
    for (const phase of ['fenced', 'committing', 'committed', 'reopened'] as const)
      forwardRecord = await advanceWorkStreamContract(forwardPath, forwardRecord, { phase })
    await expect(loadSourceServingContract(root, worker)).rejects.toThrow('held by a forward schema migration')
    await adoptWorkStreamContractArtifact(authorized.recordPath, current.record, {
      operationId,
      artifact: forwardRecord.artifact,
    })
    expect((await loadSourceServingContract(root, worker)).record.operationId).toBe(operationId)

    await writeFile(runtimePath, 'postgres://legacy:fixture@127.0.0.1:4000/fixture')
    await expect(loadSourceServingContract(root, worker)).rejects.toThrow('recorded runtime role')
    await writeFile(runtimePath, 'postgres://runtime:fixture@127.0.0.1:4000/fixture')
    await chmod(worker.script, 0o600)
    await writeFile(worker.script, 'modified executable')
    await expect(loadSourceServingContract(root, worker)).rejects.toThrow('digest does not match')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
