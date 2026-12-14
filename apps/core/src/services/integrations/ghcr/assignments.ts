import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

const MAX_BYTES = 128 * 1024
export const GHCR_ASSIGNMENTS_FILE = 'ghcr-pull-assignments.json'

/** Read the operator's current snapshot. No fallback to a previous authorization. */
export async function readGhcrAssignments(path: string): Promise<unknown> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const meta = await file.stat()
      if (
        !meta.isFile() ||
        ![0, process.getuid?.()].includes(meta.uid) ||
        (meta.mode & 0o077) !== 0 ||
        meta.size > MAX_BYTES
      )
        return null
      const data = Buffer.alloc(MAX_BYTES + 1)
      let used = 0
      while (used < data.length) {
        const { bytesRead } = await file.read(data, used, data.length - used, used)
        if (!bytesRead) return JSON.parse(data.subarray(0, used).toString('utf8'))
        used += bytesRead
      }
      return null
    } finally {
      await file.close()
    }
  } catch {
    return null
  }
}
