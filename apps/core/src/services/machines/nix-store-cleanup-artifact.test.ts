import { describe, expect, it } from 'bun:test'
import { createHash } from 'crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MACHINE_ARTIFACTS } from './machine-artifacts-registry'
import { NIX_STORE_CLEANUP_REMOTE_PATH, nixStoreCleanupArtifact } from './nix-store-cleanup-artifact'

const scripts = join(import.meta.dir, '../../../../../scripts/machine')
const checkedIn = readFileSync(join(scripts, 'nix-store-cleanup.sh'), 'utf8')

describe('nixStoreCleanupArtifact', () => {
  it('delivers the checked-in script where the systemd service runs it, versioned by content', async () => {
    const { files, version } = await nixStoreCleanupArtifact.build()
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ remotePath: NIX_STORE_CLEANUP_REMOTE_PATH, mode: '0755' })
    expect(new TextDecoder().decode(files[0]!.bytes)).toBe(checkedIn)
    expect(version).toBe(createHash('sha256').update(checkedIn).digest('hex'))
    expect(readFileSync(join(scripts, 'bootstrap.sh'), 'utf8')).toContain(
      `ExecStart=/bin/bash ${NIX_STORE_CLEANUP_REMOTE_PATH}`
    )
  })

  it('delivers the release copy in an artifact deployment', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nix-store-cleanup-artifact-'))
    try {
      writeFileSync(join(root, 'artifact.json'), '{}')
      mkdirSync(join(root, 'machine'))
      writeFileSync(join(root, 'machine/nix-store-cleanup.sh'), '# release copy\n')
      const { files } = await nixStoreCleanupArtifact.build({ root })
      expect(new TextDecoder().decode(files[0]!.bytes)).toBe('# release copy\n')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('arrives after the box-provision.sh whose lock it relies on', () => {
    const names = MACHINE_ARTIFACTS.map((artifact) => artifact.name)
    expect(names.indexOf('box-provision')).toBe(0)
    expect(names.at(-1)).toBe('nix-store-cleanup')
  })
})
