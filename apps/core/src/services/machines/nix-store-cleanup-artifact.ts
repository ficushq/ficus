import { createHash } from 'crypto'
import type { MachineArtifact } from './machine-artifacts'
import { effectiveNixStoreCleanupScript, type PrebuiltReadOpts } from './machine-prebuilt'

/** What bootstrap.sh's ficus-nix-store-cleanup.service runs (docs/wiki/machines/nix-store-cleanup.md). */
export const NIX_STORE_CLEANUP_REMOTE_PATH = '/opt/ficus/bin/nix-store-cleanup.sh'

/** `nix-store-cleanup.sh` as a machine artifact, built like box-provision.sh (see box-provision-artifact.ts). */
export const nixStoreCleanupArtifact = {
  name: 'nix-store-cleanup',
  async build(opts: PrebuiltReadOpts = {}) {
    const script = effectiveNixStoreCleanupScript(opts)
    return {
      files: [{ remotePath: NIX_STORE_CLEANUP_REMOTE_PATH, bytes: new TextEncoder().encode(script), mode: '0755' }],
      version: createHash('sha256').update(script).digest('hex'),
    }
  },
} satisfies MachineArtifact
