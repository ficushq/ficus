import { GHCR_DOWNLOAD_TIMEOUT_MS, GHCR_SERVER_TIMEOUT_S } from '@ficus/shared'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { createLogger } from '../../../lib/infra/logger'
import type { AgentIdentity, Identity } from '../../rbac'
import { classicPatSchema, parseGhcrReference } from './reference'
import { stageGhcrArchive, type RegistryFetch, type VerifiedImage } from './registry'
import type { VmSquadTarget } from './vm-daemon'

const request = z.strictObject({ image: z.string().max(320) })
const log = createLogger('ghcr-pull')

export function isGhcrAgent(identity: Identity | undefined | null): identity is AgentIdentity & { squadId: string } {
  return (
    identity?.type === 'agent' &&
    !identity.monitorId &&
    typeof identity.squadId === 'string' &&
    z.uuid().safeParse(identity.squadId).success
  )
}

export interface GhcrPullDependencies {
  hasUsePermission(identity: AgentIdentity, squadId: string): Promise<boolean>
  resolveGrant(squadId: string, ref: string): Promise<{ username: string; revision: string } | null>
  resolveTarget(squadId: string): Promise<VmSquadTarget | null>
  readPat(squadId: string, ref: string, revision: string): Promise<string | undefined>
  fetchRegistry: RegistryFetch
  /** Check the grant again immediately before import, after acquiring the placement fence. */
  load(
    target: VmSquadTarget,
    image: VerifiedImage,
    signal: AbortSignal,
    stillAuthorized: () => Promise<boolean>
  ): Promise<boolean>
  tempRoot?: string
}

const errors = {
  invalid: { status: 400, error: 'A ghcr.io image reference with a tag or sha256 digest is required' },
  denied: { status: 403, error: 'Managed GHCR pull not authorized for this squad, image or runtime' },
  busy: { status: 503, error: 'Managed GHCR pull is busy' },
  unavailable: { status: 503, error: 'Managed GHCR pull is unavailable' },
  download: { status: 502, error: 'Managed GHCR image could not be fetched and verified' },
  load: { status: 502, error: 'Verified image could not be loaded into the squad Docker daemon' },
} as const

export function createGhcrPull(deps: GhcrPullDependencies) {
  // Bound disk use and concurrent credential-bearing transfers per Core API.
  let pulling = false
  return async (identity: Identity, body: unknown, requestSignal: AbortSignal) => {
    if (!isGhcrAgent(identity)) return errors.denied
    const caller = identity
    const { squadId } = caller
    const parsed = request.safeParse(body)
    const image = parsed.success ? parseGhcrReference(parsed.data.image) : null
    if (!image) return errors.invalid
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(GHCR_SERVER_TIMEOUT_S * 1000)])
    const { ref } = image

    async function resolveGrant() {
      if (signal.aborted || !(await deps.hasUsePermission(caller, squadId))) return null
      return deps.resolveGrant(squadId, ref)
    }

    let dir: string | undefined
    let ownsSlot = false
    let failure: (typeof errors)[keyof typeof errors] = errors.unavailable
    try {
      const allowed = await resolveGrant()
      const target = allowed && (await deps.resolveTarget(squadId))
      if (!allowed || !target) return errors.denied
      if (pulling) return errors.busy
      pulling = ownsSlot = true
      signal.throwIfAborted()
      dir = await mkdtemp(join(deps.tempRoot ?? tmpdir(), 'ficus-ghcr-'))
      if (!(await deps.hasUsePermission(caller, squadId))) return errors.denied
      const pat = await deps.readPat(squadId, ref, allowed.revision)
      if (!classicPatSchema.safeParse(pat).success || !pat) return errors.denied
      signal.throwIfAborted()
      failure = errors.download
      const verified = await stageGhcrArchive({
        image,
        architecture: target.architecture,
        pat,
        username: allowed.username,
        archivePath: join(dir, 'image.tar'),
        fetchRegistry: deps.fetchRegistry,
        signal: AbortSignal.any([signal, AbortSignal.timeout(GHCR_DOWNLOAD_TIMEOUT_MS)]),
      })
      failure = errors.unavailable
      const current = await deps.resolveTarget(squadId)
      if (
        !current ||
        current.machineId !== target.machineId ||
        current.sandboxId !== target.sandboxId ||
        current.unixUser !== target.unixUser
      )
        return errors.denied
      failure = errors.load
      signal.throwIfAborted()
      const loaded = await deps.load(
        current,
        verified,
        signal,
        async () => (await resolveGrant())?.revision === allowed.revision
      )
      if (!loaded) return errors.denied
      return {
        status: 200 as const,
        localImage: verified.localImage,
        // What the requested tag or digest resolved to (an image manifest or a multi-platform index).
        digest: verified.resolvedDigest,
        manifestDigest: verified.manifestDigest,
        configDigest: verified.configDigest,
      }
    } catch {
      // Never log or return external errors, URLs, headers, command output, or causes.
      return failure
    } finally {
      try {
        if (dir) await rm(dir, { recursive: true, force: true })
      } catch {
        log.warn('Could not remove temporary GHCR image archive')
      } finally {
        if (ownsSlot) pulling = false
      }
    }
  }
}

export type GhcrPull = ReturnType<typeof createGhcrPull>
