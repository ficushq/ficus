import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseEnvFile } from './env-file'
import { defaultRunner } from './runner'
import { verifyLegacySourceDatabase, type ManagedSourceDatabase } from './source-managed-postgres'
import { stageVerifiedSourceRelease, verifySourceReleaseReceipt } from './source-release-receipt'

interface SourceOperation {
  root: string
  home: string
  operationId: string
}

type VerifyDatabase = (input: { label: string; root: string; databaseUrl: string }) => Promise<ManagedSourceDatabase>

async function privateDirectory(path: string, uid: number) {
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stat = await lstat(path)
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
    throw new Error('The source activation directory is not protected')
}

async function protectedHome(home: string, uid: number) {
  const canonical = await realpath(home)
  for (let dir = canonical; ; dir = dirname(dir)) {
    const stat = await lstat(dir)
    const stickyRoot = dir !== canonical && stat.uid === 0 && (stat.mode & 0o1000) !== 0
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) || ((stat.mode & 0o022) !== 0 && !stickyRoot))
      throw new Error('The source activation home or an ancestor is not protected')
    if (dir === dirname(dir)) break
  }
  return canonical
}

async function configuredDatabase(root: string, uid: number) {
  const file = await open(join(root, '.env'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o077) !== 0 || info.nlink !== 1 || info.size > 1024 * 1024)
      throw new Error('Source activation requires a private checkout environment')
    const env = parseEnvFile(await file.readFile('utf8'))
    if (
      !env.DATABASE_URL ||
      (env.DATABASE_POOL_MODE && env.DATABASE_POOL_MODE !== 'direct') ||
      (env.DATABASE_DIRECT_URL && env.DATABASE_DIRECT_URL !== env.DATABASE_URL)
    )
      throw new Error('Managed source activation requires the registered direct PostgreSQL target')
    return env.DATABASE_URL
  } finally {
    await file.close()
  }
}

async function syncDirectory(path: string) {
  const file = await open(path, 'r')
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}

/**
 * Elect the parent controller and stage the exact candidate before any DB
 * probe. This only publishes proof of preparation: it does not grant roles,
 * advance the shared migration record, or serve on a partially upgraded DB.
 */
export async function recordManagedSourceActivation(
  input: SourceOperation,
  verifyDatabase: VerifyDatabase = (target) => verifyLegacySourceDatabase(target, defaultRunner)
) {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error('Source activation requires an owned local registration')
  const home = await protectedHome(input.home, uid)
  const receipt = await verifySourceReleaseReceipt(input.root, home, input.operationId)
  const cli = join(home, '.ficus', 'cli')
  const activationDir = join(cli, 'schema-activation')
  await privateDirectory(activationDir, uid)
  const scope = join(activationDir, receipt.label)
  await privateDirectory(scope, uid)
  const lock = join(scope, 'operation.lock')
  try {
    await mkdir(lock, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    throw new Error('The registered source instance already has an activation operation; inspect its recorded phase', {
      cause: error,
    })
  }

  const stage = join(lock, 'release')
  const path = join(lock, 'owner.json')
  const recordPath = join(scope, 'core-schema-contract.json')
  const prepared = await (async () => {
    try {
      await stageVerifiedSourceRelease(receipt, stage)
      const databaseUrl = await configuredDatabase(receipt.root, uid)
      const target = await verifyDatabase({ label: receipt.label, root: receipt.root, databaseUrl })
      const owner = {
        schemaVersion: 1,
        pid: process.pid,
        root: receipt.root,
        label: receipt.label,
        operationId: receipt.operationId,
        commit: receipt.commit,
        digest: receipt.digest,
        schemaContract: receipt.schemaContract,
        target,
      }
      const temp = join(lock, '.owner-new')
      const file = await open(temp, 'wx', 0o600)
      try {
        await file.writeFile(JSON.stringify(owner) + '\n')
        await file.sync()
      } finally {
        await file.close()
      }
      await rename(temp, path)
      return { owner, databaseUrl }
    } catch (error) {
      // No migration has been started here, so a confirmed preparation failure
      // can release the lock this invocation created. A crashed process never
      // takes this branch: its protected lock remains for checked recovery.
      await rm(lock, { recursive: true })
      throw error
    }
  })()
  for (const directory of [lock, scope, activationDir, cli]) await syncDirectory(directory)
  return { stage, path, recordPath, ...prepared }
}
