import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Hono } from 'hono'
import { extract, pack } from 'tar-stream'
import { requestBodyLimits } from '../../../middleware/request-body-limits'
import { authzSentinel } from '../../../middleware/authz-sentinel'
import { createGhcrPullRouter } from '../../../routes/ghcr-pull'
import { boxUnixUser } from '../../machines/box-paths'
import type { Identity } from '../../rbac'
import { createGhcrPull, type GhcrPullDependencies } from './pull'
import { loadIntoVmSquad, resolveVmSquad } from './vm-daemon'

const squadId = '3cafd538-bc0e-49c9-bf01-6ac9b70096be'
const otherSquad = '615a0088-96f7-4cc8-b054-8bc5bc78f639'
const identity: Identity = { type: 'agent', agentId: 'synthetic-agent', squadId }
const username = 'example-reader'
// Deliberately not a provider credential, even in format beyond the classic prefix.
const pat = `ghp_${'SYNTHETIC'.repeat(4)}`
const bearer = 'synthetic-registry-bearer'
const signedUrl = 'https://pkg-containers.githubusercontent.com/example?signature=synthetic-signed-state'
const repository = 'example-org/example-image'
const sha = (value: string | Buffer) => `sha256:${createHash('sha256').update(value).digest('hex')}`
const configMedia = 'application/vnd.oci.image.config.v1+json'
const manifestMedia = 'application/vnd.oci.image.manifest.v1+json'
const dockerManifestMedia = 'application/vnd.docker.distribution.manifest.v2+json'
const layerMedia = 'application/vnd.oci.image.layer.v1.tar+gzip'
const machineId = 'synthetic-machine'
const warmBoxId = `squad_${squadId}`
const unixUser = boxUnixUser(warmBoxId)

type FixtureOptions = {
  tamper?: 'manifest' | 'config' | 'layer' | 'token-redirect' | 'blob-redirect' | 'auth-error' | 'archive-error'
  boxId?: string
  runtime?: string
  migrating?: boolean
  permission?: boolean
  manifestType?: string | null
  contentType?: string | null
  /** Request a tag instead of the manifest digest. */
  tag?: string
  /** Serve the image through a multi-platform index (with an attestation entry). */
  index?: { architecture?: 'amd64' | 'arm64'; platforms?: { architecture: string; variant?: string }[] }
}

async function fixture(options: FixtureOptions = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'ghcr-test-'))
  const layerTar = pack()
  layerTar.entry({ name: 'synthetic.txt' }, 'synthetic contents')
  layerTar.finalize()
  const diff = Buffer.from(await new Response(layerTar as unknown as BodyInit).arrayBuffer())
  const layer = gzipSync(diff)
  const config = Buffer.from(
    JSON.stringify({
      architecture: 'amd64',
      os: 'linux',
      config: { Cmd: ['/does-not-run'] },
      rootfs: { type: 'layers', diff_ids: [sha(diff)] },
    })
  )
  const bodyType = options.manifestType === undefined ? manifestMedia : options.manifestType
  const contentType = options.contentType === undefined ? manifestMedia : options.contentType
  const manifest = JSON.stringify({
    schemaVersion: 2,
    ...(bodyType === null ? {} : { mediaType: bodyType }),
    config: { mediaType: configMedia, digest: sha(config), size: config.length },
    layers: [{ mediaType: layerMedia, digest: sha(layer), size: layer.length }],
  })
  const digest = sha(manifest)
  const indexMedia = 'application/vnd.oci.image.index.v1+json'
  const index = options.index
    ? JSON.stringify({
        schemaVersion: 2,
        mediaType: indexMedia,
        manifests: [
          ...(options.index.platforms ?? [{ architecture: 'arm64', variant: 'v8' }, { architecture: 'amd64' }]).map(
            (platform) => ({
              mediaType: manifestMedia,
              // Only the amd64 entry exists in the fixture registry.
              digest: platform.architecture === 'amd64' && !platform.variant ? digest : sha(JSON.stringify(platform)),
              size: manifest.length,
              platform: { os: 'linux', ...platform },
            })
          ),
          {
            mediaType: manifestMedia,
            digest: sha('attestation'),
            size: 10,
            platform: { os: 'unknown', architecture: 'unknown' },
          },
        ],
      })
    : null
  const indexDigest = index ? sha(index) : null
  const resolvedDigest = indexDigest ?? digest
  const reference = options.tag ? `ghcr.io/${repository}:${options.tag}` : `ghcr.io/${repository}@${resolvedDigest}`
  const localImage = `ghcr.io/${repository}:ficus-sha256-${digest.slice(7)}`
  const network: { url: string; auth: string | null; redirect?: RequestRedirect }[] = []
  const lookups: string[] = []
  const loads: { command: string; archive: Record<string, Buffer> }[] = []
  const fetchRegistry: GhcrPullDependencies['fetchRegistry'] = async (url, init) => {
    const path = new URL(url).pathname
    network.push({ url, auth: new Headers(init.headers).get('Authorization'), redirect: init.redirect })
    if (path === '/token') {
      if (options.tamper === 'token-redirect') return Response.redirect(signedUrl)
      if (options.tamper === 'auth-error') return new Response(`${pat}:${bearer}:${signedUrl}`, { status: 401 })
      return Response.json({ token: bearer })
    }
    if (index && (path.endsWith(`/manifests/${indexDigest}`) || path.endsWith(`/manifests/${options.tag}`)))
      return new Response(index, { headers: { 'Content-Type': indexMedia } })
    if (path.endsWith(`/manifests/${options.tag ?? digest}`) || (index && path.endsWith(`/manifests/${digest}`)))
      return new Response(Buffer.from(options.tamper === 'manifest' ? `${manifest} ` : manifest), {
        headers: contentType === null ? undefined : { 'Content-Type': contentType },
      })
    if (path.endsWith(`/blobs/${sha(config)}`)) {
      return new Response(options.tamper === 'config' ? Buffer.alloc(config.length) : config)
    }
    if (path.endsWith(`/blobs/${sha(layer)}`)) {
      if (options.tamper === 'blob-redirect') return Response.redirect('https://elsewhere.invalid/blob')
      return Response.redirect(signedUrl)
    }
    if (url === signedUrl) return new Response(options.tamper === 'layer' ? Buffer.alloc(layer.length) : layer)
    throw new Error('Unexpected registry request')
  }
  let grant: { username: string; revision: string } | null = { username, revision: 'original' }
  let secret: string | undefined = pat
  let beforeImport: (() => void) | undefined
  let targetMachineId = machineId
  const deps: GhcrPullDependencies = {
    hasUsePermission: async () => options.permission ?? true,
    resolveGrant: async (id, ref) => (id === squadId && ref === reference ? grant : null),
    resolveTarget: async (id) => {
      const target = await resolveVmSquad(options.runtime ?? 'vm', id, async (sandboxId) => {
        lookups.push(sandboxId)
        return {
          sandboxId: options.boxId ?? warmBoxId,
          unixUser,
          machineId: targetMachineId,
          status: 'ready',
          migrating: options.migrating ?? false,
        }
      })
      const architecture = options.index?.architecture
      return target && architecture ? { ...target, architecture } : target
    },
    readPat: async (id) => {
      lookups.push(`secret:${id}`)
      return secret
    },
    fetchRegistry,
    tempRoot: temp,
    load: async (target, image, _signal, stillAuthorized) => {
      if (!(await stillAuthorized())) return false
      expect(target.machineId).toBe(machineId)
      await loadIntoVmSquad(target, image, async (command, path) => {
        const archive = await extractArchive(path)
        loads.push({ command, archive })
        return { exitCode: options.tamper === 'archive-error' ? 1 : 0, stdout: pat, stderr: `${bearer} ${signedUrl}` }
      })
      return true
    },
  }
  const rawFetch = deps.fetchRegistry
  deps.fetchRegistry = async (...args) => {
    const response = await rawFetch(...args)
    if (args[0] === signedUrl) beforeImport?.()
    return response
  }
  const pull = createGhcrPull(deps)
  const request = (body: unknown = { image: reference }, caller: Identity | null = identity) => {
    const app = new Hono()
    app.use('/api/*', async (c, next) => {
      if (caller) c.set('identity', caller)
      await next()
    })
    app.use('/api/*', authzSentinel)
    app.use('/api/*', requestBodyLimits)
    app.route('/api/integrations/ghcr', createGhcrPullRouter(pull))
    return app.request('/api/integrations/ghcr/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }
  return {
    request,
    reference,
    localImage,
    digest,
    resolvedDigest,
    config,
    manifest,
    layer,
    network,
    loads,
    lookups,
    temp,
    setSecret: (value: string | undefined) => {
      secret = value
    },
    migrateBeforeImport: () => {
      beforeImport = () => {
        targetMachineId = 'different-machine'
      }
    },
    revokeBeforeImport: () => {
      beforeImport = () => {
        grant = null
      }
    },
    rotateBeforeImport: () => {
      beforeImport = () => {
        grant = { username, revision: 'rotated' }
      }
    },
    cleanup: () => rm(temp, { recursive: true, force: true }),
  }
}

async function extractArchive(path: string): Promise<Record<string, Buffer>> {
  const archive: Record<string, Buffer> = {}
  const parser = extract()
  const done = new Promise<void>((resolve, reject) => {
    parser.on('error', reject).on('finish', resolve)
    parser.on('entry', (header, stream, next) => {
      const chunks: Buffer[] = []
      stream
        .on('data', (chunk) => {
          if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk))
          else parser.destroy(new Error('Expected binary tar data'))
        })
        .on('end', () => {
          archive[header.name] = Buffer.concat(chunks)
          next()
        })
    })
  })
  parser.end(Buffer.from(await Bun.file(path).arrayBuffer()))
  await done
  return archive
}

describe('managed GHCR pull', () => {
  test('verifies an assigned digest and imports only verified image bytes into the warm squad daemon', async () => {
    const f = await fixture()
    try {
      const response = await f.request()
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        localImage: f.localImage,
        digest: f.digest,
        manifestDigest: f.digest,
        configDigest: sha(f.config),
      })
      expect(f.lookups).toContain(warmBoxId)
      expect(f.lookups).toContain(`secret:${squadId}`)
      expect(f.network).toEqual([
        {
          url: `https://ghcr.io/token?service=ghcr.io&scope=repository%3Aexample-org%2Fexample-image%3Apull`,
          auth: `Basic ${Buffer.from(`${username}:${pat}`).toString('base64')}`,
          redirect: 'manual',
        },
        { url: `https://ghcr.io/v2/${repository}/manifests/${f.digest}`, auth: `Bearer ${bearer}`, redirect: 'manual' },
        {
          url: `https://ghcr.io/v2/${repository}/blobs/${sha(f.config)}`,
          auth: `Bearer ${bearer}`,
          redirect: 'manual',
        },
        { url: `https://ghcr.io/v2/${repository}/blobs/${sha(f.layer)}`, auth: `Bearer ${bearer}`, redirect: 'manual' },
        { url: signedUrl, auth: null, redirect: 'manual' },
      ])
      expect(f.loads).toHaveLength(1)
      const { command, archive } = f.loads[0]!
      expect(command).toContain(unixUser)
      expect(command).toContain('/run/user/')
      expect(command).toContain('docker.sock')
      expect(command).toContain('env -i')
      expect(command).toContain('--config /nonexistent')
      expect(command).toContain('load')
      expect(command).toContain(f.digest)
      expect(command).toContain(sha(f.config))
      expect(Object.values(archive)).toContainEqual(f.config)
      expect(Object.values(archive)).toContainEqual(f.layer)
      expect(archive['manifest.json']?.toString()).toContain(f.localImage)
      expect(sha(archive[`blobs/sha256/${f.digest.slice(7)}`]!)).toBe(f.digest)
      expect(JSON.parse(archive['index.json']!.toString()).manifests[0].digest).toBe(f.digest)
      const observed =
        command +
        Object.values(archive)
          .map((v) => v.toString())
          .join('')
      for (const material of [pat, bearer, signedUrl]) expect(observed).not.toContain(material)
      expect(await readdir(f.temp)).toEqual([])
    } finally {
      await f.cleanup()
    }
  })

  test('uses the OCI Content-Type when the verified manifest omits mediaType, without changing its bytes', async () => {
    const f = await fixture({ manifestType: null, contentType: `${manifestMedia.toUpperCase()}; charset=utf-8` })
    try {
      expect((await f.request()).status).toBe(200)
      expect(f.loads).toHaveLength(1)
      const archive = f.loads[0]!.archive
      expect(archive[`blobs/sha256/${f.digest.slice(7)}`]).toEqual(Buffer.from(f.manifest))
      expect(JSON.parse(archive['index.json']!.toString()).manifests[0]).toMatchObject({
        mediaType: manifestMedia,
        digest: f.digest,
      })
    } finally {
      await f.cleanup()
    }
  })

  test.each([
    { contentType: dockerManifestMedia },
    { contentType: `${manifestMedia}; charset=utf-8, ${dockerManifestMedia}` },
    { contentType: 'application/vnd.oci.image.index.v1+json' },
    { manifestType: 'application/vnd.oci.image.index.v1+json' },
    { manifestType: null, contentType: null },
  ])('rejects contradictory, unsupported, or unidentified manifest types: %j', async (options) => {
    const f = await fixture(options)
    try {
      expect((await f.request()).status).toBe(502)
      expect(f.network).toHaveLength(2)
      expect(f.loads).toEqual([])
    } finally {
      await f.cleanup()
    }
  })

  test('denies other callers, scopes, endpoints, packages, registries, tags and digests before secret lookup or registry access', async () => {
    const f = await fixture()
    try {
      for (const caller of [
        null,
        { type: 'user', userId: 'example' },
        { type: 'legacy' },
        { type: 'system', systemTokenId: 'example', name: 'example', scopes: ['*'] },
        { ...identity, monitorId: 'synthetic-monitor' },
        { ...identity, squadId: null },
        { ...identity, squadId: otherSquad },
      ] satisfies (Identity | null)[])
        expect((await f.request(undefined, caller)).status).toBe(caller ? 403 : 401)
      for (const body of [
        { image: f.reference, squadId: otherSquad },
        { image: f.reference, runtime: 'private' },
        { image: f.reference, endpoint: 'https://elsewhere.invalid' },
        { image: `ghcr.io/${repository}:latest` },
        { image: `ghcr.io/${repository}` },
        { image: `ghcr.io/${repository}:latest@${f.digest}` },
        { image: `${f.reference}\n` },
        { image: f.reference.replace('ghcr.io', 'example.invalid') },
        { image: f.reference.replace(repository, 'example-org/different-package') },
        { image: f.reference.replace(f.digest, sha('different')) },
      ])
        expect([400, 403]).toContain((await f.request(body)).status)
      expect((await f.request({ image: 'a'.repeat(1024) })).status).toBe(413)
      expect(f.lookups).toEqual([])
      expect(f.network).toEqual([])
    } finally {
      await f.cleanup()
    }
  })

  test.each([{ runtime: 'host' }, { boxId: 'agent_synthetic' }, { migrating: true }, { permission: false }])(
    'denies an unauthorized runtime or stale agent permission: %j',
    async (options) => {
      const f = await fixture(options)
      try {
        expect((await f.request()).status).toBe(403)
        expect(f.network).toEqual([])
        expect(f.lookups).not.toContain(`secret:${squadId}`)
      } finally {
        await f.cleanup()
      }
    }
  )

  test('refuses a missing credential and rechecks revocation and rotation before import', async () => {
    const f = await fixture()
    try {
      f.setSecret(undefined)
      expect((await f.request()).status).toBe(403)
      f.setSecret('synthetic-installation-token')
      expect((await f.request()).status).toBe(403)
      expect(f.network).toEqual([])
      f.setSecret(pat)
      f.rotateBeforeImport()
      expect((await f.request()).status).toBe(403)
      expect(f.loads).toEqual([])
      f.revokeBeforeImport()
      expect((await f.request()).status).toBe(403)
      expect(f.loads).toEqual([])
      expect(await readdir(f.temp)).toEqual([])
    } finally {
      await f.cleanup()
    }
  })

  test('does not deliver to the old or new daemon if the squad runtime moves during staging', async () => {
    const f = await fixture()
    try {
      f.migrateBeforeImport()
      expect((await f.request()).status).toBe(403)
      expect(f.loads).toEqual([])
      expect(await readdir(f.temp)).toEqual([])
    } finally {
      await f.cleanup()
    }
  })

  test.each(['manifest', 'config', 'layer', 'token-redirect', 'blob-redirect', 'auth-error', 'archive-error'] as const)(
    'fails closed and redacts transport state on %s failure',
    async (tamper) => {
      const f = await fixture({ tamper })
      try {
        const response = await f.request()
        expect(response.status).toBe(502)
        const output = await response.text()
        for (const material of [pat, bearer, signedUrl]) expect(output).not.toContain(material)
        if (tamper !== 'archive-error') expect(f.loads).toEqual([])
        if (tamper === 'token-redirect') expect(f.network).toHaveLength(1)
        expect(f.network.some(({ url }) => url.includes('elsewhere.invalid'))).toBe(false)
        expect(await readdir(f.temp)).toEqual([])
      } finally {
        await f.cleanup()
      }
    }
  )

  test('resolves a tag to its manifest digest and loads it under the digest-named local tag', async () => {
    const f = await fixture({ tag: 'latest' })
    try {
      const response = await f.request()
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        localImage: f.localImage,
        digest: f.digest,
        manifestDigest: f.digest,
        configDigest: sha(f.config),
      })
      expect(f.network[1]).toEqual({
        url: `https://ghcr.io/v2/${repository}/manifests/latest`,
        auth: `Bearer ${bearer}`,
        redirect: 'manual',
      })
      const { command, archive } = f.loads[0]!
      expect(command).toContain(f.localImage)
      expect(command).not.toContain(':latest')
      expect(sha(archive[`blobs/sha256/${f.digest.slice(7)}`]!)).toBe(f.digest)
      expect(JSON.parse(archive['index.json']!.toString()).manifests[0].digest).toBe(f.digest)
    } finally {
      await f.cleanup()
    }
  })

  test.each([{ tag: 'latest' }, {}])(
    'selects the squad architecture from a multi-platform index and verifies it by digest: %j',
    async (options) => {
      const f = await fixture({ ...options, index: { architecture: 'amd64' } })
      try {
        const response = await f.request()
        expect(response.status).toBe(200)
        expect(f.resolvedDigest).not.toBe(f.digest)
        expect(await response.json()).toEqual({
          localImage: f.localImage,
          digest: f.resolvedDigest,
          manifestDigest: f.digest,
          configDigest: sha(f.config),
        })
        expect(f.network.map(({ url }) => new URL(url).pathname).slice(1, 3)).toEqual([
          `/v2/${repository}/manifests/${options.tag ?? f.resolvedDigest}`,
          `/v2/${repository}/manifests/${f.digest}`,
        ])
        expect(JSON.parse(f.loads[0]!.archive['index.json']!.toString()).manifests[0].digest).toBe(f.digest)
      } finally {
        await f.cleanup()
      }
    }
  )

  test.each<NonNullable<FixtureOptions['index']>>([
    { architecture: 'arm64', platforms: [{ architecture: 'amd64' }] },
    { platforms: [{ architecture: 'amd64' }, { architecture: 'arm64', variant: 'v8' }] },
    { architecture: 'amd64', platforms: [{ architecture: 'amd64' }, { architecture: 'amd64' }] },
    { architecture: 'amd64', platforms: [{ architecture: 'amd64', variant: 'v3' }] },
  ])('refuses an index without exactly one image for the squad architecture: %j', async (index) => {
    const f = await fixture({ tag: 'latest', index })
    try {
      expect((await f.request()).status).toBe(502)
      expect(f.network).toHaveLength(2)
      expect(f.loads).toEqual([])
    } finally {
      await f.cleanup()
    }
  })

  test('takes the only supported image from an index when the machine architecture is unknown', async () => {
    const f = await fixture({ tag: 'latest', index: { platforms: [{ architecture: 'amd64' }] } })
    try {
      expect((await f.request()).status).toBe(200)
      expect(f.loads).toHaveLength(1)
    } finally {
      await f.cleanup()
    }
  })
})
