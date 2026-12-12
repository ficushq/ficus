import { expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  authorizeSourceWorkStreamContract,
  verifySourceContractRelease,
  readSourceContractRuntimeUrl,
} from './work-stream-contract-source'
import { WORK_STREAM_SCHEMA_CONTRACT } from './work-stream-contract-fence'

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
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
