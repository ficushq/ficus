import { GHCR_MAX_IMAGE_BYTES } from '@ficus/shared'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pack } from 'tar-stream'
import { z } from 'zod'
import { digestSchema, ghcrLocalImage, GHCR_ORIGIN, type GhcrReference } from './reference'

const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
const DOCKER_MANIFEST = 'application/vnd.docker.distribution.manifest.v2+json'
const OCI_INDEX = 'application/vnd.oci.image.index.v1+json'
const DOCKER_MANIFEST_LIST = 'application/vnd.docker.distribution.manifest.list.v2+json'
const INDEX_TYPES: readonly string[] = [OCI_INDEX, DOCKER_MANIFEST_LIST]
const OCI_CONFIG = 'application/vnd.oci.image.config.v1+json'
const DOCKER_CONFIG = 'application/vnd.docker.container.image.v1+json'
const LAYER_MEDIA = [
  'application/vnd.oci.image.layer.v1.tar',
  'application/vnd.oci.image.layer.v1.tar+gzip',
  'application/vnd.docker.image.rootfs.diff.tar.gzip',
] as const
const BLOB_CDN_ORIGIN = 'https://pkg-containers.githubusercontent.com'
const MiB = 1024 ** 2
const MAX_CONFIG_BYTES = 4 * MiB
const MAX_MANIFEST_BYTES = MiB

const descriptor = z.object({ digest: digestSchema, size: z.int().nonnegative(), urls: z.never().optional() })
const manifestType = z.enum([OCI_MANIFEST, DOCKER_MANIFEST])
const documentType = z.enum([OCI_MANIFEST, DOCKER_MANIFEST, OCI_INDEX, DOCKER_MANIFEST_LIST])
const declaredType = z.object({ schemaVersion: z.literal(2), mediaType: documentType.optional() })
const imageManifest = z.object({
  schemaVersion: z.literal(2),
  mediaType: manifestType.optional(),
  config: descriptor.extend({
    mediaType: z.enum([OCI_CONFIG, DOCKER_CONFIG]),
    size: z.int().positive().max(MAX_CONFIG_BYTES),
  }),
  layers: z.array(descriptor.extend({ mediaType: z.enum(LAYER_MEDIA) })).max(128),
})
const imageIndex = z.object({
  schemaVersion: z.literal(2),
  mediaType: z.enum([OCI_INDEX, DOCKER_MANIFEST_LIST]).optional(),
  manifests: z
    .array(
      descriptor.extend({
        mediaType: z.string().max(255),
        size: z.int().positive().max(MAX_MANIFEST_BYTES),
        platform: z
          .object({ os: z.string().max(64), architecture: z.string().max(64), variant: z.string().max(64).optional() })
          .optional(),
      })
    )
    .max(256),
})
const imageConfig = z.object({
  os: z.literal('linux'),
  architecture: z.enum(['amd64', 'arm64']),
  rootfs: z.object({ type: z.literal('layers'), diff_ids: z.array(digestSchema).max(128) }),
})
const tokenResponse = z.object({
  token: z
    .string()
    .min(1)
    .max(16 * 1024)
    .regex(/^[A-Za-z0-9._~+/-]+=*$/),
})

export type RegistryFetch = (url: string, init: RequestInit) => Promise<Response>
export const fetchGhcr: RegistryFetch = (url, init) => fetch(url, { ...init, decompress: false, verbose: false })

export type GhcrArchitecture = 'amd64' | 'arm64'

export type VerifiedImage = {
  archivePath: string
  archiveBytes: number
  architecture: GhcrArchitecture
  localImage: string
  /** What the requested tag or digest resolved to: the image manifest, or a multi-platform index. */
  resolvedDigest: string
  /** The single-platform image manifest that was verified and loaded. */
  manifestDigest: string
  configDigest: string
}

const blobName = (digest: string) => `blobs/sha256/${digest.slice(7)}`

function rejectRegistry(): never {
  throw new Error('GHCR response did not satisfy the image pull contract')
}

async function* verifiedBody(response: Response, maxBytes: number, digest?: string, size?: number) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel()
    rejectRegistry()
  }
  const hash = digest === undefined ? null : createHash('sha256')
  let bytes = 0
  // The iterator cancels the body on early exit; never read beyond the budget or
  // incorporate registry headers or response metadata into the imported archive.
  for await (const chunk of response.body) {
    bytes += chunk.byteLength
    if (bytes > maxBytes) rejectRegistry()
    hash?.update(chunk)
    yield chunk
  }
  if (size !== undefined && bytes !== size) rejectRegistry()
  if (hash && `sha256:${hash.digest('hex')}` !== digest) rejectRegistry()
}

async function bufferBody(response: Response, maxBytes: number, digest?: string, size?: number) {
  const chunks = []
  for await (const chunk of verifiedBody(response, maxBytes, digest, size)) chunks.push(chunk)
  return Buffer.concat(chunks)
}

type IndexEntry = z.infer<typeof imageIndex>['manifests'][number]

/**
 * Pick the one Linux image manifest for the squad machine's architecture. Attestation
 * manifests (platform unknown/unknown) and other platforms are ignored. Without a known
 * machine architecture, the index must contain exactly one supported Linux image.
 */
function selectPlatform(entries: IndexEntry[], architecture: GhcrArchitecture | undefined) {
  const candidates = entries.filter(
    ({ mediaType, platform }) =>
      (mediaType === OCI_MANIFEST || mediaType === DOCKER_MANIFEST) &&
      platform?.os === 'linux' &&
      (architecture ? platform.architecture === architecture : ['amd64', 'arm64'].includes(platform.architecture)) &&
      (platform.variant === undefined || (platform.architecture === 'arm64' && platform.variant === 'v8'))
  )
  if (candidates.length !== 1) rejectRegistry()
  return candidates[0]!
}

function appendBytes(tar: ReturnType<typeof pack>, name: string, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    tar.entry({ name }, bytes, (error) => (error ? reject(error) : resolve()))
  })
}

/** All provider credentials and signed redirect URLs remain in this Core process. */
export async function stageGhcrArchive(input: {
  image: GhcrReference
  /** The squad machine's architecture, used to choose from a multi-platform index. */
  architecture?: GhcrArchitecture
  username: string
  pat: string
  archivePath: string
  fetchRegistry: RegistryFetch
  signal: AbortSignal
}): Promise<VerifiedImage> {
  const { image, username, pat, archivePath, fetchRegistry, signal } = input
  const get = (url: string, headers: Record<string, string> = {}) =>
    fetchRegistry(url, { headers: { 'Accept-Encoding': 'identity', ...headers }, redirect: 'manual', signal })

  // Do not send the PAT to a challenge-selected realm, or widen the token's scope.
  const tokenUrl = new URL('/token', GHCR_ORIGIN)
  tokenUrl.search = new URLSearchParams({ service: 'ghcr.io', scope: `repository:${image.repository}:pull` }).toString()
  const tokenBytes = await bufferBody(
    await get(tokenUrl.href, { Authorization: `Basic ${Buffer.from(`${username}:${pat}`).toString('base64')}` }),
    32 * 1024
  )
  const { token } = tokenResponse.parse(JSON.parse(tokenBytes.toString('utf8')))
  const auth = { Authorization: `Bearer ${token}` }
  const packageUrl = `${GHCR_ORIGIN}/v2/${image.repository}`

  /** Fetch a manifest or index by tag or digest; only a digest request is verified against the request. */
  async function getManifest(reference: string, digest?: string, size?: number) {
    const response = await get(`${packageUrl}/manifests/${reference}`, {
      ...auth,
      Accept: [OCI_MANIFEST, DOCKER_MANIFEST, OCI_INDEX, DOCKER_MANIFEST_LIST].join(', '),
    })
    const bytes = await bufferBody(response, MAX_MANIFEST_BYTES, digest, size)
    const document: unknown = JSON.parse(bytes.toString('utf8'))
    // OCI makes the in-document mediaType optional. Only use Content-Type to
    // identify those already-received bytes; do not rewrite the manifest blob.
    const contentType = response.headers.get('content-type')
    if (contentType?.includes(',')) rejectRegistry()
    const headerType =
      contentType === null ? undefined : documentType.parse(contentType.split(';', 1)[0]?.trim().toLowerCase())
    const mediaType = declaredType.parse(document).mediaType ?? headerType
    if (!mediaType || (headerType !== undefined && headerType !== mediaType)) rejectRegistry()
    // A tag is mutable: name the bytes actually received by their own digest.
    return {
      bytes,
      document,
      mediaType,
      digest: digest ?? `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    }
  }

  const requested = image.digest === null ? await getManifest(image.tag) : await getManifest(image.digest, image.digest)
  let selected = requested
  let platform: GhcrArchitecture | undefined
  if (INDEX_TYPES.includes(requested.mediaType)) {
    const entry = selectPlatform(imageIndex.parse(requested.document).manifests, input.architecture)
    platform = entry.platform!.architecture as GhcrArchitecture
    selected = await getManifest(entry.digest, entry.digest, entry.size)
    if (selected.mediaType !== entry.mediaType) rejectRegistry()
  }
  const manifestDigest = selected.digest
  const manifestBytes = selected.bytes
  const mediaType = manifestType.parse(selected.mediaType)
  const manifest = imageManifest.parse(selected.document)
  if (manifest.layers.reduce((bytes, layer) => bytes + layer.size, manifest.config.size) > GHCR_MAX_IMAGE_BYTES)
    rejectRegistry()
  const localImage = ghcrLocalImage(image.repository, manifestDigest)

  async function getBlob(digest: string) {
    const response = await get(`${packageUrl}/blobs/${digest}`, auth)
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    await response.body?.cancel()
    const location = new URL(response.headers.get('location') ?? '')
    if (location.origin !== BLOB_CDN_ORIGIN || location.username || location.password || location.hash) rejectRegistry()
    // The CDN URL is signed. Send neither the PAT nor the registry bearer, and
    // do not follow a second hop even if it claims to be a blob endpoint.
    return get(location.href)
  }

  const config = await bufferBody(
    await getBlob(manifest.config.digest),
    manifest.config.size,
    manifest.config.digest,
    manifest.config.size
  )
  const { architecture, rootfs } = imageConfig.parse(JSON.parse(config.toString('utf8')))
  if (rootfs.diff_ids.length !== manifest.layers.length) rejectRegistry()
  if (platform && architecture !== platform) rejectRegistry()

  const tar = pack()
  const written = pipeline(tar, createWriteStream(archivePath, { flags: 'wx', mode: 0o600 }), { signal })
  // The archive sink can fail while a registry stream is still awaiting data.
  void written.catch(() => tar.destroy())
  try {
    const configName = blobName(manifest.config.digest)
    const manifestName = blobName(manifestDigest)
    await appendBytes(tar, configName, config)
    await appendBytes(tar, manifestName, manifestBytes)
    const stagedSizes = new Map([
      [configName, config.length],
      [manifestName, manifestBytes.length],
    ])
    const layers: string[] = []
    for (const layer of manifest.layers) {
      const name = blobName(layer.digest)
      const existingSize = stagedSizes.get(name)
      if (existingSize === undefined) {
        const response = await getBlob(layer.digest)
        const payload = Readable.from(verifiedBody(response, layer.size, layer.digest, layer.size))
        await pipeline(payload, tar.entry({ name, size: layer.size }), { signal })
        stagedSizes.set(name, layer.size)
      } else if (existingSize !== layer.size) {
        rejectRegistry()
      }
      layers.push(name)
    }
    // Preserve the exact registry manifest for Docker's containerd store. The
    // Docker manifest.json below lets the classic store use the same bytes.
    await appendBytes(tar, 'oci-layout', Buffer.from('{"imageLayoutVersion":"1.0.0"}'))
    await appendBytes(
      tar,
      'index.json',
      Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          manifests: [
            {
              mediaType,
              digest: manifestDigest,
              size: manifestBytes.length,
              annotations: {
                'io.containerd.image.name': localImage,
                'org.opencontainers.image.ref.name': localImage.split(':').at(-1),
              },
            },
          ],
        })
      )
    )
    await appendBytes(
      tar,
      'manifest.json',
      Buffer.from(JSON.stringify([{ Config: configName, RepoTags: [localImage], Layers: layers }]))
    )
    tar.finalize()
    await written
    return {
      archivePath,
      archiveBytes: (await stat(archivePath)).size,
      architecture,
      localImage,
      resolvedDigest: requested.digest,
      manifestDigest,
      configDigest: manifest.config.digest,
    }
  } catch (error) {
    tar.destroy()
    await written.catch(() => undefined)
    throw error
  }
}
