import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const registry = 'https://registry.npmjs.org/'
const upstream = 'https://github.com/earendil-works/pi.git'
const scope = '@earendil-works/'
const patched = ['pi-coding-agent', 'pi-ai', 'pi-agent-core'] as const
const packages = [...patched, 'pi-tui'] as const
const releasePath = 'patches/pi-release.json'
const corePath = 'apps/core/package.json'
const extensionPath = 'config/agent/extensions/code-ast/package.json'
const extensionLock = 'config/agent/extensions/code-ast/package-lock.json'
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const refPattern = /^[a-f0-9]{40}$/
const overlay = (version: string) => `patches/pi-coding-agent-${version}-source`
const patchPath = (name: string, version: string) => `patches/@earendil-works%2F${name}@${version}.patch`

export const piRuntimeGuards = [
  'src/entities/AgentSession.retry-patch.test.ts',
  'src/entities/agent-runners/queued-input-sdk.test.ts',
  'src/lib/utils/model-spec.test.ts',
  'src/services/agent/claude-subscription.test.ts',
  'src/services/agent/session-delivery-receipts.test.ts',
  'src/services/inference-usage/catalog-prices.test.ts',
  'src/services/machines/artifact-extension-smoke.test.ts',
]

// Upstream build scripts run inside the regenerator. Give them only what Git, Bun, Node.js and curl
// need (plus proxy and CA settings), so tokens or cloud credentials in the caller's environment stay out.
export const upstreamEnvAllowlist = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
] as const

const upstreamEnv = (extra: Record<string, string>) => ({
  ...Object.fromEntries(
    upstreamEnvAllowlist.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]]))
  ),
  ...extra,
})

// Remove directories the previous overlay leaves empty. rmdir refuses non-empty directories, so
// anything still holding an ignored file stays.
function pruneEmptyDirectories(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptyDirectories(join(dir, entry.name))
  }
  if (!readdirSync(dir).length) rmdirSync(dir)
}

type Release = { version: string; ref: string; tarballSha1: Record<(typeof patched)[number], string> }
type Published = { shasum: string; integrity: string }
type Pins = Record<string, string>
type Lockfile = { patchedDependencies: Pins; packages: Record<string, [string, ...unknown[]]> }
type PackageLock = { packages: Record<string, { name?: string; version?: string; link?: boolean }> }
const readJson = <T>(root: string, path: string): T => JSON.parse(readFileSync(join(root, path), 'utf8')) as T
const writeJson = (root: string, path: string, data: object) =>
  writeFileSync(join(root, path), JSON.stringify(data, null, 2) + '\n')

async function run(
  cwd: string,
  args: string[],
  action: string,
  options: { env?: NodeJS.ProcessEnv; ok?: number[] } = {}
) {
  const child = Bun.spawn(args, { cwd, env: options.env, stdout: 'pipe', stderr: 'pipe' })
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (!(options.ok ?? [0]).includes(status)) {
    const details = [stdout, stderr]
      .map((text) => text.trim())
      .filter(Boolean)
      .join('\n')
    throw new Error(`${action} (exit ${status})${details ? `\n${details.slice(-3000)}` : ''}`)
  }
  return stdout
}

const git = (cwd: string, args: string[], action: string, ok?: number[]) => run(cwd, ['git', ...args], action, { ok })
const bun = (cwd: string, args: string[], action: string, env?: NodeJS.ProcessEnv) =>
  run(cwd, [process.execPath, ...args], action, { env })

async function requireClean(root: string, expectedHead?: string) {
  const head = (await git(root, ['rev-parse', 'HEAD'], 'find the Ficus checkout HEAD')).trim()
  const status = await git(root, ['status', '--porcelain', '--untracked-files=all'], 'check the Ficus checkout')
  if (status || (expectedHead !== undefined && head !== expectedHead)) {
    throw new Error(
      'the Ficus checkout must stay on the same clean commit; commit or set aside local changes and retry'
    )
  }
  return head
}

async function fetchPublished(url: URL, label: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: 'error' })
  if (!response.ok)
    throw new Error(`${label}: registry returned HTTP ${response.status}; check the exact published version`)
  return response
}

async function publication(registry: string, name: string, version: string): Promise<Published> {
  const label = `${scope}${name}@${version}`
  const response = await fetchPublished(new URL(`${scope}${name}/${version}`, registry), label)
  const data = (await response.json()) as { name?: string; version?: string; dist?: Partial<Published> }
  if (data.name !== scope + name || data.version !== version) throw new Error(`package skew: expected ${label}`)
  const { shasum, integrity } = data.dist ?? {}
  if (!shasum || !refPattern.test(shasum) || !integrity || !/^sha512-[\w+/]+={0,2}$/.test(integrity)) {
    throw new Error(`${label}: missing or unsupported registry checksums`)
  }
  return { shasum, integrity }
}

function checkLock(root: string, version: string, bindings: Pins, published?: Map<string, Published>) {
  const lock = Bun.JSONC.parse(readFileSync(join(root, 'bun.lock'), 'utf8')) as Lockfile
  for (const name of packages) {
    const pkg = scope + name
    const pin = `${pkg}@${version}`
    if (lock.packages[pkg]?.[0] !== pin) throw new Error(`package skew: bun.lock must resolve ${pin}`)
    for (const [key, entry] of Object.entries(lock.packages)) {
      if (entry[0].startsWith(`${pkg}@`) || key === pkg || key.endsWith(`/${pkg}`)) {
        if (entry[0] !== pin) throw new Error(`package skew: bun.lock resolves ${key} to ${entry[0]}, expected ${pin}`)
        const release = published?.get(name)
        if (release && entry.at(-1) !== release.integrity)
          throw new Error(`bun.lock integrity differs from the registry for ${pin}`)
      }
    }
  }
  const piBindings = (pins: Pins) =>
    Object.entries(pins)
      .filter(([key]) => packages.some((name) => key.startsWith(`${scope}${name}@`)))
      .sort(([a], [b]) => a.localeCompare(b))
  const expected = Object.fromEntries(patched.map((name) => [`${scope}${name}@${version}`, patchPath(name, version)]))
  for (const pins of [bindings, lock.patchedDependencies]) {
    if (JSON.stringify(piBindings(pins ?? {})) !== JSON.stringify(piBindings(expected))) {
      throw new Error(
        `package skew: expected all three Ficus patch bindings for Pi ${version} in package.json and bun.lock`
      )
    }
  }
}

function repin(pins: Pins, names: readonly string[], from: string, to: string, label: string) {
  for (const name of names) {
    const pkg = scope + name
    if (pins?.[pkg] !== from) throw new Error(`package skew: ${label} should pin ${pkg} to ${from}`)
    pins[pkg] = to
  }
}

// `bun pm migrate` can hoist a version to the root that upstream's npm lock gives only to app
// workspaces outside `packages/`, which the Pi build never compiles. In Pi 1.10.0 that put the p4
// app's marked@18.3.0 at the root, so root-resolved types (marked-cjk-friendly) no longer matched the
// marked@18.0.11 the published packages build against. Put npm's root version back from a nested copy
// Bun already resolved, drop the nested copies the root now covers, and nest the displaced version
// under the apps npm gives it to. Other long-standing hoisting differences (for example retry and
// agent-base, present since before 1.9.1) are left alone, and an app-only version with no nested copy
// of npm's root version stops the upgrade for review.
export function alignBuildLockWithNpm(bunLock: string, npmLock: PackageLock) {
  const entry = /^ {4}"([^"]+)": (\["([^"]+)".*\]),$/
  const lines = bunLock.split('\n')
  const parsed = lines.map((line) => {
    const match = entry.exec(line)
    return match ? { key: match[1]!, value: match[2]!, spec: match[3]! } : undefined
  })
  const specName = (spec: string) => spec.slice(0, spec.lastIndexOf('@'))
  const specVersion = (spec: string) => spec.slice(spec.lastIndexOf('@') + 1)
  const corrections: string[] = []
  const drop = new Set<number>()
  const insert = new Map<number, string[]>()
  for (const [index, item] of parsed.entries()) {
    if (!item || item.key !== specName(item.spec)) continue
    const name = item.key
    const npmRoot = npmLock.packages[`node_modules/${name}`]
    if (!npmRoot?.version || npmRoot.link) continue
    const hoisted = specVersion(item.spec)
    const wanted = `${name}@${npmRoot.version}`
    if (item.spec === wanted) continue
    const locations = Object.entries(npmLock.packages).flatMap(([path, info]) =>
      info.version === hoisted && path.endsWith(`/node_modules/${name}`)
        ? [path.slice(0, -`/node_modules/${name}`.length)]
        : []
    )
    const appOnly =
      locations.length > 0 &&
      locations.every(
        (workspace) =>
          !workspace.includes('node_modules') &&
          !workspace.startsWith('packages/') &&
          npmLock.packages[workspace]?.name !== undefined
      )
    if (!appOnly) continue
    // Bun keys a workspace's nested packages by the workspace folder (`p4/marked` for apps/p4), as
    // `bun pm migrate` itself wrote for Pi 1.9.1; a package-name key is hoisted to the root instead.
    const owners = locations.map((workspace) => `${workspace.split('/').at(-1)}/${name}`)
    const nested = parsed.flatMap((other, at) =>
      other && other.key.endsWith(`/${name}`) && other.spec === wanted ? [at] : []
    )
    if (!nested.length) {
      throw new Error(
        `build lock hoists the app-only ${item.spec} but has no copy of ${wanted}, which upstream's npm lock puts at the root; review the build lock migration`
      )
    }
    lines[index] = `    "${name}": ${parsed[nested[0]!]!.value},`
    // Entries are separated by blank lines; drop each removed entry's separator too.
    for (const at of nested) {
      drop.add(at)
      if (lines[at + 1] === '') drop.add(at + 1)
      else if (lines[at - 1] === '') drop.add(at - 1)
    }
    for (const owner of owners) {
      if (parsed.some((other) => other?.key === owner)) continue
      // Bun lists root packages first, then nested ones in key order. Keep that order.
      const isNested = (other: (typeof parsed)[number]) => other !== undefined && other.key !== specName(other.spec)
      const smaller = parsed.findLastIndex((other, at) => !drop.has(at) && isNested(other) && other!.key < owner)
      const after = smaller >= 0 ? smaller : parsed.findIndex(isNested) - 1
      insert.set(after, [...(insert.get(after) ?? []), `    "${owner}": ${item.value},`])
    }
    corrections.push(`${name}: root ${hoisted} -> ${npmRoot.version}, nested ${owners.join(', ')}`)
  }
  const text = lines
    .flatMap((line, index) => [
      ...(drop.has(index) ? [] : [line]),
      ...(insert.get(index) ?? []).sort().flatMap((added) => (line === '' ? [added, ''] : ['', added])),
    ])
    .join('\n')
  return { text, corrections }
}

// Compare the actual signed lines rather than context or offsets. If upstream absorbed even
// part of the Ficus delta, require an engineer to record why instead of silently accepting it.
function changedLines(diff: string) {
  return diff
    .split(/^diff --git /m)
    .slice(1)
    .map((file) =>
      file
        .slice(file.indexOf('\n@@'))
        .split('\n')
        .filter((line) => /^[+-]|^\\ No newline/.test(line))
    )
    .flat()
}

async function mergeOverlays(stage: string, source: string, scratch: string, from: Release, to: Release) {
  const root = join(stage, overlay(to.version))
  const files = readdirSync(join(root, 'packages'), { recursive: true, withFileTypes: true }).filter(
    (entry) => !entry.isDirectory()
  )
  if (!files.length) throw new Error('no Ficus source overlays found')
  const old = join(scratch, 'old-source')
  const pristine = join(scratch, 'new-source')
  const candidate = join(scratch, 'merged-source')
  const delta = async (before: string, after: string) =>
    changedLines(
      await git(
        scratch,
        [
          'diff',
          '--no-index',
          '--no-color',
          '--no-ext-diff',
          '--no-textconv',
          '--no-indent-heuristic',
          '--unified=0',
          '--',
          before,
          after,
        ],
        'compare Ficus overlay delta',
        [0, 1]
      )
    )
  for (const entry of files) {
    const path = join(entry.parentPath, entry.name).slice(root.length + 1)
    if (!entry.isFile()) throw new Error(`incompatible overlay file type: ${path}`)
    const file = join(root, path)
    writeFileSync(old, await git(source, ['show', `${from.ref}:${path}`], `missing baseline source: ${path}`))
    writeFileSync(pristine, await git(source, ['show', `${to.ref}:${path}`], `incompatible upstream source: ${path}`))
    const merged = await git(
      scratch,
      ['merge-file', '-p', file, old, pristine],
      `overlay conflict in ${path}; port the Ficus changes by hand against v${to.version}`
    )
    writeFileSync(candidate, merged)
    const before = await delta(old, file)
    const after = await delta(pristine, candidate)
    if (!before.length || JSON.stringify(before) !== JSON.stringify(after)) {
      throw new Error(
        `overlay delta changed in ${path}; review upstream changes and record any absorbed Ficus behavior`
      )
    }
    writeFileSync(file, merged)
  }
  return files.length
}

async function portAiPatch(stage: string, scratch: string, registry: string, from: Release, to: Release) {
  const path = patchPath('pi-ai', from.version)
  const unpack = join(scratch, 'ai')
  mkdirSync(unpack)
  const url = new URL(`${scope}pi-ai/-/pi-ai-${to.version}.tgz`, registry)
  const tarball = Buffer.from(await (await fetchPublished(url, 'download pi-ai tarball')).arrayBuffer())
  if (createHash('sha1').update(tarball).digest('hex') !== to.tarballSha1['pi-ai']) {
    throw new Error(`pi-ai@${to.version} tarball checksum mismatch; check the registry before applying patches`)
  }
  const archive = join(unpack, 'pi-ai.tgz')
  writeFileSync(archive, tarball)
  await run(unpack, ['tar', '-xzf', archive], 'unpack verified pi-ai tarball')
  const cwd = join(unpack, 'package')
  await git(cwd, ['init', '-q'], 'initialize pristine pi-ai snapshot')
  await git(cwd, ['add', '-f', '.'], 'index pristine pi-ai files')
  const original = readFileSync(join(stage, path), 'utf8')
  await git(
    cwd,
    ['apply', '--whitespace=nowarn', join(stage, path)],
    `pi-ai patch conflict against v${to.version}; port each required hunk and review upstream behavior`
  )
  const updated = await git(
    cwd,
    ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'],
    'regenerate pi-ai patch'
  )
  const before = changedLines(original)
  if (!before.length || JSON.stringify(before) !== JSON.stringify(changedLines(updated))) {
    throw new Error('pi-ai patch delta changed; review every hunk and record any upstream replacement')
  }
  writeFileSync(join(stage, patchPath('pi-ai', to.version)), updated)
}

// Alternate upstream and registry are for local fixtures only. The CLI always uses the public release sources.
export async function upgradePi(root: string, version: string, inputs = { upstream, registry }) {
  root = resolve(root)
  if (!versionPattern.test(version)) throw new Error('usage: bun run pi:upgrade <exact-version> (for example 1.9.0)')
  const head = await requireClean(root)
  const from = readJson<Release>(root, releasePath)
  if (!versionPattern.test(from.version) || !refPattern.test(from.ref)) throw new Error(`invalid ${releasePath}`)
  if (Bun.semver.order(version, from.version) !== 1)
    throw new Error(`requested Pi version must be newer than ${from.version}`)
  const pinnedBun = readFileSync(join(root, '.bun-version'), 'utf8').trim()
  if (pinnedBun !== Bun.version) throw new Error(`use the repository's Bun ${pinnedBun} to regenerate the lockfiles`)
  const typescript = join(root, 'node_modules/typescript')
  if (!existsSync(join(typescript, 'package.json')))
    throw new Error('first install this checkout with bun install --frozen-lockfile')

  const scratch = mkdtempSync(join(tmpdir(), 'ficus-pi-upgrade-'))
  let retainScratchForCleanup = false
  try {
    const stage = join(scratch, 'ficus')
    const source = join(scratch, 'upstream')
    mkdirSync(stage)
    mkdirSync(source)
    await git(root, ['checkout-index', '--all', `--prefix=${stage}/`], 'copy the clean Ficus checkout')
    const core = readJson<{ dependencies: Pins }>(stage, corePath)
    const extension = readJson<{ peerDependencies: Pins }>(stage, extensionPath)
    const extensionPackageLock = readJson<{ packages: Record<string, { peerDependencies: Pins }> }>(
      stage,
      extensionLock
    )
    const manifest = readJson<{ patchedDependencies: Pins }>(stage, 'package.json')
    checkLock(stage, from.version, manifest.patchedDependencies)
    repin(core.dependencies, packages, from.version, version, corePath)
    repin(extension.peerDependencies, ['pi-coding-agent', 'pi-tui'], from.version, version, extensionPath)
    repin(
      extensionPackageLock.packages['']!.peerDependencies,
      ['pi-coding-agent', 'pi-tui'],
      from.version,
      version,
      extensionLock
    )

    const published = new Map(
      await Promise.all(
        packages.map(async (name) => [name, await publication(inputs.registry, name, version)] as const)
      )
    )
    await git(source, ['init', '-q'], 'initialize isolated upstream checkout')
    const tag = `refs/tags/v${version}`
    await git(
      source,
      ['fetch', '--quiet', '--depth=1', '--no-tags', inputs.upstream, from.ref, `${tag}:${tag}`],
      `fetch pinned baseline ${from.ref} and upstream v${version}; check that the release tag exists`
    )
    await git(source, ['checkout', '--quiet', '--detach', tag], `checkout upstream v${version}`)
    const ref = (await git(source, ['rev-parse', 'HEAD'], 'read pinned upstream commit')).trim()
    const to: Release = {
      version,
      ref,
      tarballSha1: {
        'pi-coding-agent': published.get('pi-coding-agent')!.shasum,
        'pi-ai': published.get('pi-ai')!.shasum,
        'pi-agent-core': published.get('pi-agent-core')!.shasum,
      },
    }

    renameSync(join(stage, overlay(from.version)), join(stage, overlay(version)))
    const overlayCount = await mergeOverlays(stage, source, scratch, from, to)
    await portAiPatch(stage, scratch, inputs.registry, from, to)
    const cache = { BUN_INSTALL_CACHE_DIR: join(scratch, 'bun-cache') }
    const env = { ...process.env, ...cache }
    const lock = join(source, 'bun.lock')
    if (existsSync(lock) || existsSync(join(source, 'bun.lockb'))) {
      throw new Error('upstream build-lock format changed; review the build-only lock migration before upgrading')
    }
    await bun(
      source,
      ['pm', 'migrate'],
      'migrate upstream package-lock.json to the build-only Bun lock',
      upstreamEnv(cache)
    )
    const aligned = alignBuildLockWithNpm(
      readFileSync(lock, 'utf8'),
      JSON.parse(readFileSync(join(source, 'package-lock.json'), 'utf8')) as PackageLock
    )
    for (const correction of aligned.corrections) console.log(`Pi ${version}: build lock ${correction}`)
    // The reviewed regeneration build uses Bun's legacy layout (configVersion 0).
    const buildLock = aligned.text.replace(/^ {2}"configVersion": \d+,/m, '  "configVersion": 0,')
    if ((Bun.JSONC.parse(buildLock) as { configVersion?: number }).configVersion !== 0)
      throw new Error('upstream build lock could not preserve configVersion 0; review the build setup')
    writeFileSync(join(stage, overlay(version), 'bun.lock'), buildLock)
    rmSync(lock)
    const notes = join(stage, overlay(version), 'README.md')
    writeFileSync(
      notes,
      `# Ficus's Pi ${version} patch sources\n\n` +
        `Upstream release: \`earendil-works/pi\` at \`${ref}\` (\`v${version}\`).\n\n` +
        `The upgrade from ${from.version} (\`${from.ref}\`) preserved the signed lines of all ${overlayCount} source overlay deltas and the published pi-ai patch. No upstream replacement or patch removal was accepted by the command.\n\n` +
        (aligned.corrections.length
          ? "The build-only `bun.lock` keeps the root versions from upstream's `package-lock.json` where `bun pm migrate` hoisted another one:\n\n" +
            aligned.corrections.map((correction) => `- ${correction}\n`).join('') +
            '\n'
          : '') +
        '## Previous port evidence\n\n' +
        readFileSync(notes, 'utf8').replace(/^# /, '### ')
    )

    for (const name of patched) {
      delete manifest.patchedDependencies[`${scope}${name}@${from.version}`]
      manifest.patchedDependencies[`${scope}${name}@${version}`] = patchPath(name, version)
    }
    writeJson(stage, 'package.json', manifest)
    writeJson(stage, corePath, core)
    writeJson(stage, extensionPath, extension)
    writeJson(stage, extensionLock, extensionPackageLock)
    writeJson(stage, releasePath, to)
    mkdirSync(join(stage, 'node_modules'))
    symlinkSync(typescript, join(stage, 'node_modules/typescript'), 'dir')
    console.log(`Pi ${version}: regenerating required patches against ${ref}`)
    await run(
      stage,
      ['bash', 'scripts/regenerate-pi-coding-agent-patch.sh', '--write'],
      'patch regeneration or source guard failed; review the upstream build, overlays and guard output',
      { env: upstreamEnv({ ...cache, PI_MONO_DIR: source }) }
    )
    rmSync(join(stage, 'node_modules'), { recursive: true })

    const install = ['install', '--ignore-scripts', '--registry', inputs.registry]
    await bun(stage, [...install, '--lockfile-only'], 'resolve coordinated Pi lockfile', env)
    checkLock(stage, version, manifest.patchedDependencies, published)
    const before = readFileSync(join(stage, 'bun.lock'), 'utf8')
    for (const name of patched) {
      if (!readFileSync(join(stage, patchPath(name, version)), 'utf8').startsWith('diff --git ')) {
        throw new Error(`missing or empty required ${name} patch for ${version}`)
      }
    }
    await bun(
      stage,
      [...install, '--frozen-lockfile'],
      'fresh frozen install failed; check the patch bindings and registry',
      env
    )
    if (readFileSync(join(stage, 'bun.lock'), 'utf8') !== before) throw new Error('frozen install changed bun.lock')
    for (const name of packages) {
      const path = `node_modules/${scope}${name}/package.json`
      const base = existsSync(join(stage, 'apps/core', path)) ? join(stage, 'apps/core') : stage
      const installed = readJson<{ name: string; version: string }>(base, path)
      if (installed.version !== version || installed.name !== scope + name) {
        throw new Error(`package skew: frozen install did not install ${scope}${name}@${version} for Core`)
      }
    }
    await bun(
      join(stage, '.github'),
      ['test', './ci-pi-patch-gate.test.ts'],
      'guard regression: ci-pi-patch-gate.test.ts',
      env
    )
    const coreDir = join(stage, 'apps/core')
    // Never borrow an ambient database or another checkout's test DB ownership.
    const guardEnv = { ...env, DATABASE_URL: undefined, FICUS_TEST_DB_OWNER: undefined }
    // Use the same strict selection, subprocess isolation, and final-summary checks as Core CI.
    const guard = await bun(
      coreDir,
      ['run', 'test', ...piRuntimeGuards],
      'guard regression: focused Pi runtime tests; inspect the behavior before changing expectations',
      guardEnv
    ).catch((error: unknown) => ({ error }))
    try {
      await bun(coreDir, ['run', 'test:db:down'], 'staged Core test database cleanup failed', guardEnv)
    } catch (error) {
      // Keep the Compose project path available for the documented cleanup command.
      retainScratchForCleanup = true
      throw new Error(
        [
          ...(typeof guard === 'string' ? [] : [guard.error]),
          error,
          `Retry bun run test:db:down from ${coreDir} before removing the temporary checkout.`,
        ].join('\n'),
        { cause: error }
      )
    }
    if (typeof guard !== 'string') throw guard.error

    await requireClean(root, head)
    const added = [overlay(version), ...patched.map((name) => patchPath(name, version))]
    for (const path of added) {
      if (readdirSync(join(root, dirname(path))).includes(path.split('/').at(-1)!)) {
        throw new Error(`refusing to overwrite existing path: ${path}`)
      }
    }
    const previousFiles = (
      await git(root, ['ls-files', '-z', '--', overlay(from.version)], 'list tracked overlay files')
    )
      .split('\0')
      .filter(Boolean)
    // Publish only verified outputs. Never remove ignored files from the previous overlay directory.
    cpSync(join(stage, overlay(version)), join(root, overlay(version)), {
      recursive: true,
      force: false,
      errorOnExist: true,
    })
    for (const path of [
      ...added.slice(1),
      'package.json',
      corePath,
      extensionPath,
      extensionLock,
      'bun.lock',
      releasePath,
    ]) {
      copyFileSync(join(stage, path), join(root, path))
    }
    for (const path of [...previousFiles, ...patched.map((name) => patchPath(name, from.version))]) {
      rmSync(join(root, path))
    }
    pruneEmptyDirectories(join(root, overlay(from.version)))
    console.log(
      `Pi ${from.version} → ${version}: all three patches, frozen install and guards verified. Review git diff before committing.`
    )
  } finally {
    if (!retainScratchForCleanup) rmSync(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2)
    const [version] = args[0] === '--' ? args.slice(1) : args
    if (args.length !== (args[0] === '--' ? 2 : 1) || !version)
      throw new Error('usage: bun run pi:upgrade <exact-version>')
    await upgradePi(resolve(import.meta.dir, '..'), version)
  } catch (error) {
    console.error(`Pi upgrade stopped: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
