import { expect, test } from 'bun:test'
import { chmod, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GHCR_ASSIGNMENTS_FILE, readGhcrAssignments } from './assignments'

test('reads only the current private, regular assignment file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ghcr-assignments-test-'))
  const path = join(dir, GHCR_ASSIGNMENTS_FILE)
  const backup = join(dir, 'backup.json')
  const configuration = {
    '3cafd538-bc0e-49c9-bf01-6ac9b70096be': {
      username: 'example-reader',
      images: [`ghcr.io/example-org/example-image@sha256:${'a'.repeat(64)}`],
    },
  }
  try {
    expect(await readGhcrAssignments(path)).toBeNull()
    await writeFile(path, JSON.stringify(configuration), { mode: 0o600 })
    expect(await readGhcrAssignments(path)).toEqual(configuration)
    await writeFile(path, '{')
    expect(await readGhcrAssignments(path)).toBeNull()
    await writeFile(path, JSON.stringify(configuration))
    await chmod(path, 0o644)
    expect(await readGhcrAssignments(path)).toBeNull()
    await chmod(path, 0o600)
    await rename(path, backup)
    await symlink(backup, path)
    expect(await readGhcrAssignments(path)).toBeNull()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
