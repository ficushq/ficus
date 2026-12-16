import { afterEach, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MANAGED_BIGBRAIN_DEFAULT_LIMITS, MANAGED_BIGBRAIN_UPSTREAM_COMMIT } from '@ficus/shared/managed-bigbrain'
import { installedHostSchema } from './control-input'
import { reservedVaultFixture } from './host-test-fixtures'
import { CADDY_RELOAD, CADDY_RELOAD_UNIT, caddySitesDirectory, publishIngress, renderVaultSite } from './ingress'
import { managedPaths } from './paths'
import { controlReceiptSchema } from './receipts'
import { ensureOwnedDirectory, readPrivateJson, writePrivateJson } from './secure-files'
import { initializeStorageNamespace } from './volume-image'
import type { PrivateCommandRunner } from './process'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
const uid = process.getuid!()
const A = '22222222-2222-4222-8222-222222222222'
const B = '44444444-4444-4444-8444-444444444444'
const hex = (id: string) => id.replaceAll('-', '')

async function fixture(options: { caddyValid?: boolean } = {}) {
  const outer = await mkdtemp(join(tmpdir(), 'bigbrain-ingress-'))
  roots.push(outer)
  // Like /etc/ficus: searchable by the unprivileged Caddy user.
  await chmod(outer, 0o755)
  const root = join(outer, 'state')
  const etc = join(outer, 'etc')
  const sites = caddySitesDirectory(etc)
  await initializeStorageNamespace({ root, uid })
  // Like /etc/ficus/bigbrain: root-only, so Caddy can never read anything inside it.
  await mkdir(etc, { mode: 0o700 })
  await mkdir(join(etc, 'public'), { mode: 0o755 })
  await mkdir(sites, { mode: 0o755 })
  const base = reservedVaultFixture(root)
  await writePrivateJson(
    etc,
    'host.json',
    {
      contractVersion: 1,
      tenantId: base.receipt.tenantId,
      physicalHostBinding: base.receipt.physicalHostBinding,
      hostEpoch: 4,
      hostState: 'active',
      upstreamCommit: MANAGED_BIGBRAIN_UPSTREAM_COMMIT,
      artifactDigest: base.receipt.artifactDigest,
      zone: 'example.com',
      limits: MANAGED_BIGBRAIN_DEFAULT_LIMITS,
      effect: null,
    },
    installedHostSchema,
    { uid }
  )
  for (const [vaultId, phase, port] of [
    [A, 'ready', 30000],
    [B, 'reader_ready', 30001],
  ] as const) {
    const paths = managedPaths({ root, vaultId })
    await ensureOwnedDirectory(paths.control, 0o700, { uid })
    await writePrivateJson(
      paths.control,
      'receipt.json',
      controlReceiptSchema.parse({
        ...base,
        phase,
        receipt: {
          ...base.receipt,
          vaultId,
          localPort: port,
          upstreamVaultId: '66666666-6666-4666-8666-666666666666',
          state: phase === 'ready' ? 'ready' : 'provisioning',
          origin: `https://bb-${hex(vaultId)}.example.com`,
        },
        storage: {
          ...base.storage,
          vaultId,
          port,
          mount: paths.mount,
          image: paths.image,
          username: `bbv_${hex(vaultId).slice(0, 24)}`,
        },
        os: { uid: 1200, gid: 1201, imageDevice: 1, imageInode: 2, mountDevice: '7:4' },
      }),
      controlReceiptSchema,
      { uid }
    )
  }
  const calls: string[] = []
  const run: PrivateCommandRunner = async (argv) => {
    calls.push(argv[0] === '/usr/bin/systemd-run' ? 'systemd-run caddy reload' : argv.slice(0, 2).join(' '))
    return { code: argv[1] === 'validate' && options.caddyValid === false ? 1 : 0, stdout: '' }
  }
  return { outer, root, etc, sites, uid, run, calls, opts: { root, etc, uid, run } }
}

test('publishes only ready vaults as credential-free routes and exact-host Caddy sites, then validates and reloads', async () => {
  const f = await fixture()
  const manifest = await publishIngress(f.opts)
  expect(manifest).toMatchObject({
    hostEpoch: 4,
    hostState: 'active',
    routes: [{ vaultId: A, state: 'ready' }],
  })
  expect(JSON.parse(await readFile(join(f.etc, 'public', 'routes.json'), 'utf8')).routes).toHaveLength(1)
  expect(f.sites).toBe(join(f.outer, 'bigbrain-caddy'))
  expect(await readdir(f.sites)).toEqual([`${A}.caddy`])
  const site = await readFile(join(f.sites, `${A}.caddy`), 'utf8')
  expect(site).toStartWith(`bb-${hex(A)}.example.com {`)
  expect(site).toContain('reverse_proxy unix//run/ficus-bigbrain/gateway/http.sock')
  expect(site).not.toMatch(/token|sv_|30000/)
  expect(f.calls).toEqual(['/usr/bin/caddy validate', 'systemd-run caddy reload'])
  f.calls.length = 0
  await publishIngress(f.opts)
  expect(f.calls).toEqual([])
})

test('a suspended host keeps disabled routes for the gateway and removes every public site', async () => {
  const f = await fixture()
  await publishIngress(f.opts)
  const host = await readPrivateJson(f.etc, 'host.json', installedHostSchema, { uid })
  await writePrivateJson(f.etc, 'host.json', { ...host, hostState: 'suspended' }, installedHostSchema, { uid })
  const manifest = await publishIngress(f.opts)
  expect(manifest.routes.map((r) => r.state)).toEqual(['disabled'])
  expect(await readdir(f.sites)).toEqual([])
})

test('a Caddy rejection restores the previous sites; foreign files in the include directory are refused', async () => {
  const bad = await fixture({ caddyValid: false })
  await expect(publishIngress(bad.opts)).rejects.toThrow('tls_unavailable')
  expect(await readdir(bad.sites)).toEqual([])
  const foreign = await fixture()
  await writeFile(join(foreign.sites, 'evil.caddy'), 'x', { mode: 0o644 })
  await expect(publishIngress(foreign.opts)).rejects.toThrow('identity_mismatch')
})

// Caddy before 2.11.3 sends RELOADING=1 for every load and no READY=1 after one it rejects, so
// systemd keeps caddy.service "reloading" for 90 seconds and a `systemctl reload` in that window
// outlasts the publish bound (caddyserver/caddy issue 7385). This runner models exactly that: a
// rejected `caddy reload` leaves the unit reloading, an accepted one ends it, and a `systemctl
// reload` against a reloading unit times out.
function caddyServiceModel(f: Awaited<ReturnType<typeof fixture>>) {
  const model = { state: 'active' as 'active' | 'reloading', reject: false, reloads: [] as string[][], blocked: 0 }
  const run: PrivateCommandRunner = async (argv, options) => {
    if (argv[0] === '/usr/bin/caddy' && argv[1] === 'validate') return { code: 0, stdout: '' }
    if (argv.join(' ') === '/usr/bin/systemctl reload caddy') {
      if (model.state === 'reloading') {
        model.blocked++
        throw new Error('operation_failed')
      }
    } else if (argv[0] !== '/usr/bin/systemd-run') throw new Error(`unexpected command ${argv[0]}`)
    expect(options?.timeoutMs).toBe(30000)
    model.reloads.push(argv)
    model.state = model.reject ? 'reloading' : 'active'
    return { code: model.reject ? 1 : 0, stdout: '' }
  }
  return { model, opts: { ...f.opts, run } }
}

test('a rejected reload restores the previous sites, and the next publish reloads without waiting on systemd', async () => {
  const f = await fixture()
  const { model, opts } = caddyServiceModel(f)
  model.reject = true
  await expect(publishIngress(opts)).rejects.toThrow('tls_unavailable')
  expect(await readdir(f.sites)).toEqual([])
  expect(model.state).toBe('reloading')
  model.reject = false
  await publishIngress(opts)
  expect(await readdir(f.sites)).toEqual([`${A}.caddy`])
  expect(model).toMatchObject({ state: 'active', blocked: 0 })
  expect(model.reloads).toEqual([[...CADDY_RELOAD], [...CADDY_RELOAD]])
})

test('a reload that never answers puts the previous sites back and keeps its retryable error', async () => {
  const f = await fixture()
  const run: PrivateCommandRunner = async (argv) => {
    if (argv[0] === '/usr/bin/systemd-run') throw new Error('operation_failed')
    return { code: 0, stdout: '' }
  }
  await expect(publishIngress({ ...f.opts, run })).rejects.toThrow('operation_failed')
  expect(await readdir(f.sites)).toEqual([])
})

// The control worker's own sandbox allows only AF_UNIX and AF_NETLINK (units.test.ts pins that), so
// the one command that needs loopback TCP to Caddy's admin API runs in its own transient unit.
test('the reload is the fixed ExecReload command in a narrowly scoped transient unit', () => {
  expect(CADDY_RELOAD.slice(0, 6)).toEqual([
    '/usr/bin/systemd-run',
    '--quiet',
    '--wait',
    '--collect',
    '--service-type=exec',
    `--unit=${CADDY_RELOAD_UNIT}`,
  ])
  expect(CADDY_RELOAD_UNIT).toBe('ficus-bigbrain-caddy-reload.service')
  const properties = CADDY_RELOAD.filter((a) => a.startsWith('--property=')).map((a) => a.slice('--property='.length))
  expect(properties).toEqual([
    'Slice=ficus-bigbrain.slice',
    'User=caddy',
    'Group=caddy',
    'RuntimeMaxSec=20',
    'TimeoutStopSec=5',
    'KillMode=control-group',
    'MemoryMax=134217728',
    'MemorySwapMax=0',
    'CPUQuota=50%',
    'TasksMax=32',
    'LimitNOFILE=128',
    'UMask=0077',
    'NoNewPrivileges=yes',
    'CapabilityBoundingSet=',
    'RestrictAddressFamilies=AF_INET AF_INET6',
    'IPAddressDeny=any',
    'IPAddressAllow=localhost',
    'SocketBindDeny=any',
    'PrivateTmp=yes',
    'PrivateDevices=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes',
    'ProtectKernelLogs=yes',
    'ProtectControlGroups=yes',
    'ProtectClock=yes',
    'ProtectHostname=yes',
    'ProtectProc=invisible',
    'ProcSubset=pid',
    'RestrictNamespaces=yes',
    'RestrictRealtime=yes',
    'RestrictSUIDSGID=yes',
    'LockPersonality=yes',
    'MemoryDenyWriteExecute=yes',
    'SystemCallArchitectures=native',
    'SystemCallFilter=@system-service',
  ])
  // Every argument is one of the above or the fixed command: nothing passes the caller's
  // environment, stdin or a writable path into the unit, and the bound fits the publish timeout.
  expect(CADDY_RELOAD.slice(6 + properties.length)).toEqual([
    '/usr/bin/caddy',
    'reload',
    '--config',
    '/etc/caddy/Caddyfile',
    '--adapter',
    'caddyfile',
    '--force',
  ])
  expect(CADDY_RELOAD).toHaveLength(6 + properties.length + 7)
  expect(CADDY_RELOAD.some((a) => /^(--pipe|--pty|-E|--setenv|--working-directory|-p$)/.test(a))).toBe(false)
})

// Regression (owner device link "null is not an object (evaluating 'result.vault')"): the sites
// were published inside the root-only etc directory. `caddy validate` (root) accepted them, but
// Caddy reloads as the caddy user, whose import glob matched nothing, so every vault host got
// Caddy's empty 200 and the native client parsed the body as null.
test('vault sites are published outside the root-only etc directory, where Caddy can read them', async () => {
  const f = await fixture()
  await publishIngress(f.opts)
  expect(f.sites.startsWith(`${f.etc}/`)).toBe(false)
  expect(await readdir(join(f.etc))).not.toContain('caddy')
})

test('publishing fails closed when Caddy could not read the sites, and keeps re-checking', async () => {
  const hidden = await fixture()
  // The production failure: a site directory under a parent the caddy user cannot search.
  await chmod(hidden.outer, 0o700)
  await expect(publishIngress(hidden.opts)).rejects.toThrow('tls_unavailable')
  expect(await readdir(hidden.sites)).toEqual([])
  expect(hidden.calls).toEqual([])
  // Unchanged site files are re-checked too: a later permission change is still caught.
  const later = await fixture()
  await publishIngress(later.opts)
  later.calls.length = 0
  await chmod(later.sites, 0o700)
  await expect(publishIngress(later.opts)).rejects.toThrow('tls_unavailable')
  await chmod(later.sites, 0o755)
  await chmod(later.outer, 0o700)
  await expect(publishIngress(later.opts)).rejects.toThrow('tls_unavailable')
  expect(later.calls).toEqual([])
})

test('site rendering accepts only managed vault hosts and plain certificate paths', () => {
  expect(() => renderVaultSite('https://example.com', A, '/c', '/k')).toThrow('invalid_request')
  expect(() => renderVaultSite(`https://bb-${hex(A)}.example.com`, A, '/c {\n}', '/k')).toThrow('invalid_request')
  // Either recorded form of THIS vault renders; another vault's origin never does.
  const prefixed = `https://noah-bb-${hex(A).slice(0, 12)}.example.com`
  expect(renderVaultSite(prefixed, A, '/c', '/k')).toStartWith(`noah-bb-${hex(A).slice(0, 12)}.example.com {`)
  expect(renderVaultSite(`https://bb-${hex(A)}.example.com`, A, '/c', '/k')).toStartWith(`bb-${hex(A)}.example.com {`)
  expect(() => renderVaultSite(prefixed, B, '/c', '/k')).toThrow('invalid_request')
  expect(() => renderVaultSite(`https://bb-${hex(B)}.example.com`, A, '/c', '/k')).toThrow('invalid_request')
})
