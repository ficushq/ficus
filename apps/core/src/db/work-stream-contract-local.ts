import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'

export async function isProtectedDirectory(path: string, uid: number, forbiddenMode = 0o077) {
  const info = await lstat(path)
  return info.isDirectory() && info.uid === uid && (info.mode & forbiddenMode) === 0
}

export async function readPrivateContractFile(path: string, uid: number, limit: number): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o777) !== 0o600 || info.nlink !== 1 || info.size > limit)
      throw new Error('Expected a private file owned by the local controller')
    return await file.readFile('utf8')
  } finally {
    await file.close()
  }
}

export function scopedLoopbackContractDatabaseUrl(raw: string | undefined, controller = 'Desktop'): URL {
  try {
    const url = new URL(raw ?? '')
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      !url.port ||
      !url.username ||
      !url.password ||
      url.pathname.length < 2 ||
      url.search ||
      url.hash
    )
      throw new Error('Expected an explicit loopback connection')
    return url
  } catch {
    throw new Error(`${controller} schema contract requires an explicit scoped loopback database URL`)
  }
}
