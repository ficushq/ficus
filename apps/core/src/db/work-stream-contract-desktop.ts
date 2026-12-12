import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  isProtectedDirectory,
  readPrivateContractFile,
  scopedLoopbackContractDatabaseUrl,
} from './work-stream-contract-local'

export interface DesktopWorkStreamContract {
  uid: number
  databaseDirectory: string
  recordPath: string
}

/** This is the packaged supervisor's same-user lock boundary, not authorization by an arbitrary path. */
export async function authorizeDesktopWorkStreamContract(home: string): Promise<DesktopWorkStreamContract> {
  const uid = process.getuid?.()
  if (uid === undefined || !isAbsolute(home) || resolve(home) !== home || dirname(home) === home)
    throw new Error('Desktop schema contract requires a canonical home path')
  const databaseDirectory = join(home, 'desktop-database')
  try {
    if (
      (await realpath(home)) !== home ||
      !(await isProtectedDirectory(home, uid, 0o022)) ||
      !(await isProtectedDirectory(databaseDirectory, uid))
    )
      throw new Error('Unprotected home or database directory')
    for (let ancestor = dirname(home); ; ancestor = dirname(ancestor)) {
      const info = await lstat(ancestor)
      // A root-owned sticky temporary directory protects children from other users' replacement.
      const stickyRoot = info.uid === 0 && (info.mode & 0o1000) !== 0
      if (!info.isDirectory() || (info.uid !== 0 && info.uid !== uid) || ((info.mode & 0o022) !== 0 && !stickyRoot))
        throw new Error('Unprotected home ancestor')
      if (ancestor === dirname(ancestor)) break
    }
  } catch {
    throw new Error('Desktop schema contract requires a protected canonical home and database directory')
  }
  try {
    for (const root of [home, databaseDirectory]) {
      const lock = `${root}.lock`
      if (!(await isProtectedDirectory(lock, uid))) throw new Error('Unprotected supervisor lock')
      const owner: unknown = JSON.parse(await readPrivateContractFile(join(lock, 'owner.json'), uid, 4096))
      if (
        !owner ||
        typeof owner !== 'object' ||
        !('pid' in owner) ||
        !('root' in owner) ||
        owner.pid !== process.ppid ||
        owner.root !== root
      )
        throw new Error('Supervisor lock does not identify the parent process')
    }
  } catch {
    throw new Error('Desktop schema contract requires both supervisor locks held by the parent process')
  }
  const recordPath = join(databaseDirectory, 'core-schema-contract.json')
  try {
    // Check against the same owner and no-follow policy before using the shared phase reader.
    await readPrivateContractFile(recordPath, uid, 16_384)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error('Desktop schema contract record is not protected', { cause: error })
  }
  return { uid, databaseDirectory, recordPath }
}

export async function readDesktopContractRuntimeUrl(
  scope: DesktopWorkStreamContract,
  path: string,
  migrator: URL
): Promise<URL> {
  if (
    resolve(path) !== path ||
    dirname(path) !== scope.databaseDirectory ||
    ['database.json', 'core-schema-contract.json'].includes(basename(path))
  )
    throw new Error('Desktop runtime credential must be a private file in the embedded database directory')
  let raw: string
  try {
    raw = await readPrivateContractFile(path, scope.uid, 4096)
  } catch {
    throw new Error('The Desktop runtime credential is not protected')
  }
  const runtime = scopedLoopbackContractDatabaseUrl(raw.trim())
  if (
    runtime.host !== migrator.host ||
    runtime.pathname !== migrator.pathname ||
    runtime.username === migrator.username
  )
    throw new Error('Desktop migrator and runtime credentials must use distinct logins on the same database')
  return runtime
}
