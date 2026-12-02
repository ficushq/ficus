/**
 * Core → box file sync + callback URL resolution.
 *
 * In the k8s runtime the shared PVC carries the per-box artifacts a sandbox
 * needs (materialized skills, the squad `.env`, the agent identity key, and a
 * read-only memory replica) into the pod via subPath mounts. A vm box has no
 * shared volume, so Core pushes those same artifacts over the box's own
 * sandbox-server `/write` endpoint AT ENSURE TIME. Pushing through the server
 * (rather than ssh/root) matters: the box's unix user must OWN the files, and
 * the server writes as that user. The `ficus` CLI is NOT pushed here: on vm it is
 * a MACHINE-level artifact (`/usr/local/bin/ficus` → `/opt/ficus/cli/ficus.js`,
 * delivered + drift-updated by machine-artifact delivery), shared by every box
 * on the machine.
 *
 * ## `/write` contract (read from packages/sandbox-server/src/services/filesystem.ts)
 * `POST /write { path, content /* base64 *\/, createDirs?, mode? }`. Two consequences:
 *  1. **Binary-safe.** The server base64-DECODES `content` before writing, so
 *     raw bytes round-trip losslessly — no `/bash`-decode dance needed.
 *  2. **Mode-at-creation.** `mode` (octal string, e.g. "0600") makes the server
 *     CREATE the file with those bits. This closes a security window: without it a
 *     secret would land at the umask default (0644) and be readable by sibling box
 *     users (co-tenants on a shared VM with 0755 homes) until a follow-up chmod.
 *     We pass "0600" for the secret-bearing `.env` and identity key, so no
 *     `/bash` chmod is needed. VERSION COUPLING: the `mode`
 *     param is honored only by a sandbox server from this branch — Core and the
 *     server ship together, so we rely on it unconditionally (no legacy fallback).
 *
 * ## push order (deterministic)
 *   0. prepare canonical workspace settings under `~/workspace` and `~/.private`,
 *      refusing settings symlinks before any managed asset changes
 *   1. materialized skills tree → `~/.ficus/skills/<materializer layout>`
 *   2. squad `.env` → `~/workspace/.ficus/.env`   (mode 0600; squad-scoped only)
 *   3. identity key → `~/.private/identity.pem`  (mode 0600; per-agent only)
 *   4. memory replica → `~/memory/<tree>`   (content only — read-only convention;
 *      SQUAD box only — the layout's canonical memory root on vm)
 *   5. squad ssh dir tree → `~/.ssh/<tree>` (key files mode 0600; `config`/
 *      `*.pub` mode 0644; `~/.ssh` dir 0700; squad-scoped only). `known_hosts`
 *      is merged into the box's own file as a managed block, never pushed
 *      over it (see {@link mergeKnownHostsOnBox})
 *   6. git identity → `~/.ficus/git-identity.json` (mode 0600; every box; vm
 *      only, so not in the shared manifest). The box's current git author and
 *      committer, which the sandbox server reads at every spawn over the
 *      identity its unit was started with. It replaces carrying the identity
 *      in the provisioning marker, where every author change restarted the box
 *      unit (see {@link GIT_IDENTITY_ASSET})
 * A failure once a secret push has started best-effort removes the partial
 * secret files of the FAILING asset (per-asset cleanup, see
 * {@link pushAssetFiles}) so a half-provisioned box never lingers with key
 * material — while a sibling asset that already pushed (and stamped) completely
 * is left intact. Each artifact is skipped cleanly when its reader yields
 * nothing for the role (a solo agent has no squad `.env`/memory/ssh; a shared
 * squad box has no per-agent identity key; a squad MEMBER box gets no memory
 * replica — squad memory lives only in the squad box, where the workspace
 * layout points), so the same function serves every box role.
 *
 * ## content-hash skip (per box, per asset)
 * Each asset is hashed over its resolved dest root plus the ordered
 * `(relPath, mode-as-pushed, bytes)` of every file; when the box row's
 * `syncedHashes[asset]` already matches, the whole asset's push is SKIPPED (no
 * `/write`, no `/bash`) — a multi-MB skills/memory tree is not re-pushed on
 * every ensure. Otherwise ALL the asset's files are pushed and THEN the hash is
 * stamped (all-or-nothing, mirroring machine-artifacts' `ensureArtifact`): a
 * failure mid-asset leaves no stamp, so the next ensure re-pushes that asset.
 * The stamp is a DB-side jsonb merge ({@link stampBoxSyncedHash}), independent
 * of the in-memory box snapshot's age. Canonical workspace preparation always runs
 * before the per-asset content-hash checks.
 *
 * ## squad ssh delivery (step 5) + on-demand refresh
 * The squad ssh dir (`services/squad/ssh.ts` `getSquadSshPath`) is where
 * `services/remote-hosts/materialize.ts` renders granted remote hosts as
 * `ficus_remote_<name>` key files + a managed `config` block (see the remote-hosts
 * design doc § Delivery). Step 5 re-runs `materializeSquadRemoteHosts(squadId)`
 * immediately before reading the dir — cheap (a handful of local fs read/writes)
 * and idempotent, so it's unconditional here rather than trusting that every
 * grant/revoke mutation elsewhere already re-materialized before this ensure
 * runs. The materialize runs FIRST and its OUTPUT feeds the content hash, so a
 * just-granted/-revoked host always re-pushes despite a matching prior stamp.
 * The same push logic (materialize → list → mkdir+chmod `~/.ssh` → write each
 * file with its mode) is shared with {@link pushSquadSshToBox}, the on-demand
 * refresh a running box's agent can trigger via
 * `POST /api/remote-hosts/squad/:squadId/sync` without a full re-ensure — the
 * on-demand path FORCES the push (never consults the stamp) and re-stamps.
 */

import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { readdir } from 'fs/promises'
import { join, relative } from 'path'
import { mergeManagedKnownHosts, type KnownHostsConflict } from '@ficus/shared/known-hosts'
import {
  BashOutcomeUnknownError,
  SandboxHttpError,
  type BashResponse,
  type FileIdentity,
  type SandboxClient,
} from '../client/http-client'
import { getSquadIdFromSandbox, type SandboxOptions } from '../types'
import { boxUnixUser } from '../../machines/box-manager'
import { boxDotDir } from '../../machines/box-paths'
import { machineTunnels } from '../../machines/tunnel-manager'
import {
  getMachineBox as getMachineBoxReal,
  stampBoxSyncedHash as stampBoxSyncedHashReal,
} from '../../machines/queries'
import type { Machine, MachineBox } from '../../machines/queries'
import { getSquadSshPath, RESERVED_REMOTE_HOST_KEY_PREFIXES } from '../../squad/ssh'
import { gitIdentityEnv, resolveGitIdentity } from '../git-identity'
import { materializeSquadRemoteHosts as materializeSquadRemoteHostsReal } from '../../remote-hosts/materialize'
import { createLogger } from '../../../lib/infra/logger'
import { WORKSPACE_DOT_DIR } from '../../workspace/dot-dir'
import {
  resolveSandboxAssets,
  SANDBOX_ASSETS,
  type AssetContext,
  type AssetDest,
  type AssetFile,
} from '../asset-manifest'
import { resolvePublicAppUrl } from '../../../lib/public-app-url'

const log = createLogger('vm-file-sync')

// ---------------------------------------------------------------------------
// git identity asset
// ---------------------------------------------------------------------------

/**
 * The stamp name of the box's git identity file in `syncedHashes`.
 *
 * Git author/committer used to reach a vm box only through its unit's
 * `server.env`, part of the provisioning marker, so ANY author change (a squad
 * account switch, or a Core process that resolves the login-only fallback for
 * a moment after it starts) re-pushed server.env and restarted the box unit,
 * killing its shells, running commands and monitors. As a content-hashed file
 * the change is one `/write`, and the sandbox server picks it up at the next
 * spawn (`buildSandboxChildEnv` in packages/sandbox-server/src/services/env.ts).
 */
export const GIT_IDENTITY_ASSET = 'git-identity'
/** The file under the box dot dir; the server reads `$FICUS_BOX_HOME/.ficus/` + this. */
export const GIT_IDENTITY_FILE = 'git-identity.json'

/** The box's git identity env (the Ficus fallback when nothing resolves). */
export async function resolveBoxGitIdentityEnv(squadId: string | undefined): Promise<Record<string, string>> {
  return gitIdentityEnv(await resolveGitIdentity(squadId))
}

/** The identity file as pushed: sorted keys, so the content hash only moves with the values. */
export function gitIdentityFiles(identity: Record<string, string>): PushableFile[] {
  const keys = Object.keys(identity).sort()
  if (keys.length === 0) return []
  const sorted = Object.fromEntries(keys.map((key) => [key, identity[key]]))
  return [{ relPath: GIT_IDENTITY_FILE, bytes: new TextEncoder().encode(`${JSON.stringify(sorted)}\n`), mode: '0600' }]
}

// ---------------------------------------------------------------------------
// syncBoxFiles
// ---------------------------------------------------------------------------

/** Role of a box, mirroring `EnsureBoxOpts['role']` / pod-spec's `sandboxType`. */
type BoxRole = 'squad' | 'agent' | 'system-manager'

/** One artifact file: a path relative to its tree root plus its raw bytes. */
export interface ArtifactFile {
  relPath: string
  content: Uint8Array
}

/**
 * The box's `machine_boxes` row fields file-sync needs to skip unchanged assets:
 * the machine it lives on (the stamp's guard) and the per-asset content-hash map
 * ({@link machineBoxes.syncedHashes}). Threaded IN from the caller — the vm
 * manager already holds the row after `ensureBox` — so file-sync never does a
 * per-asset DB read. Null ⇒ nothing is skipped and nothing is stamped.
 */
export interface SyncBoxTarget {
  machineId: string
  syncedHashes: Record<string, unknown> | null
}

/** Readers for every pushed artifact, injectable for tests; each defaults to production. */
export interface SetupBashFence {
  before(invocationId: string, kind: string): Promise<void>
  after(invocationId: string): Promise<void>
}

export interface SyncBoxFilesDeps {
  bashFence?: SetupBashFence
  /** The git identity env (`gitIdentityEnv`) for the box's squad, or the
   *  instance default without one. Defaults to resolveGitIdentity. */
  resolveGitIdentityEnv?: (squadId: string | undefined) => Promise<Record<string, string>>
  /** The box row (its machine + per-asset content-hash stamps) driving the
   *  skip-unchanged-asset optimization; null/absent ⇒ push everything, stamp
   *  nothing (legacy call shape). */
  box?: SyncBoxTarget | null
  /** Persist an asset's content hash after ALL its files pushed (DB-side jsonb
   *  merge). Defaults to queries.ts's `stampBoxSyncedHash`. */
  stampBoxSyncedHash?: (
    machineId: string,
    sandboxId: string,
    name: string,
    hash: string,
    files?: string[]
  ) => Promise<void>
  /** The box user's HOME (`/home/box_<hash>`). */
  boxHome?: (sandboxId: string) => string
  /** Materialized skill files for this sandbox (paths relative to the skills root). */
  listSkillFiles?: (sandboxId: string) => Promise<ArtifactFile[]>
  /** The squad's generated `.env` content (with rendered secrets), or null. */
  readSquadEnv?: (squadId: string) => string | null
  /** The agent's identity private key PEM, or null. */
  readIdentityPem?: (sandboxId: string) => string | null
  /** The squad's memory files (paths relative to the memory root). */
  listMemoryFiles?: (squadId: string) => Promise<ArtifactFile[]>
  /**
   * Re-materialize (idempotent) a squad's granted remote hosts into its ssh
   * dir immediately before {@link listSquadSshFiles} reads it. Defaults to
   * `remote-hosts/materialize.ts`'s `materializeSquadRemoteHosts`. Shared
   * with {@link pushSquadSshToBox}.
   */
  materializeSquadRemoteHosts?: (squadId: string) => Promise<void>
  /** The squad's `~/.ssh` material (keys, `config`, `known_hosts`), paths
   *  relative to the ssh dir root; empty when the squad has no ssh dir yet. */
  listSquadSshFiles?: (squadId: string) => Promise<ArtifactFile[]>
  /** Persist the box's current known_hosts conflicts (see {@link RecordKnownHostsConflicts}). */
  recordKnownHostsConflicts?: RecordKnownHostsConflicts
  /** Wraps one selected asset-mutation branch in setup progress. */
  trackSetupWork?: <T>(operation: () => Promise<T>) => Promise<T>
}

/**
 * Derive a box role from the sandboxId prefix. The prefix is authoritative —
 * mirrors manager.ts's resolveRole: honoring a caller's `opts.k8s.sandboxType`
 * here let two callers disagree about the same box's role (the runner path
 * hardcodes 'agent' for system_manager_ boxes) and diverge the asset set the
 * sync delivers from the role the manager provisioned.
 */
function resolveRole(sandboxId: string, _opts?: SandboxOptions): BoxRole {
  if (sandboxId.startsWith('squad_')) return 'squad'
  if (sandboxId.startsWith('system_manager_')) return 'system-manager'
  return 'agent'
}

export function defaultBoxHome(sandboxId: string): string {
  return `/home/${boxUnixUser(sandboxId)}`
}

/** Walk a directory into a flat list of {relPath, bytes}; empty when it's missing. */
async function listTree(root: string): Promise<ArtifactFile[]> {
  const out: ArtifactFile[] = []
  async function walk(dir: string): Promise<void> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) await walk(abs)
      else if (entry.isFile()) out.push({ relPath: relative(root, abs), content: readFileSync(abs) })
    }
  }
  await walk(root)
  return out
}

function defaultListSquadSshFiles(squadId: string): Promise<ArtifactFile[]> {
  return listTree(getSquadSshPath(squadId))
}

/** Single-quote a path for safe interpolation into a remote `chmod` command. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function toBase64(content: string | Uint8Array): string {
  return (typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)).toString('base64')
}

/**
 * Push a file's bytes via `/write` (base64, always creating parent dirs). When
 * `mode` is given the server CREATES the file with those bits — no chmod window.
 */
async function pushFile(
  client: SandboxClient,
  path: string,
  content: string | Uint8Array,
  mode?: string
): Promise<void> {
  await client.write({ path, content: toBase64(content), createDirs: true, ...(mode ? { mode } : {}) })
}

/**
 * Run a `/bash` command to completion; reject on stream error or non-zero exit.
 *
 * A stream that ends WITHOUT ever delivering an exit code is treated as a
 * FAILURE (not success): the server sends an explicit exit code on every path
 * (including timeout/spawn-failure), so a missing code means the stream was
 * truncated or the server regressed. Defaulting the missing code to 0 could mask
 * a failure. See packages/sandbox-server/src/services/bash.ts.
 *
 * Exported for the vm manager's post-ensure box setup (git credential helper).
 */
export function stableSetupInvocationId(kind: string, command: string): string {
  return createHash('sha256').update(`vm-setup\0${kind}\0${command}`).digest('hex')
}

export async function runBash(
  client: SandboxClient,
  command: string,
  kind = 'file_sync',
  invocationId = stableSetupInvocationId(kind, command),
  fence?: SetupBashFence,
  timeoutSeconds?: number
): Promise<void> {
  await fence?.before(invocationId, kind)
  try {
    await new Promise<void>((resolve, reject) => {
      let exitCode: number | undefined
      let errText = ''
      const stream = client.bash({ command, invocationId, ...(timeoutSeconds ? { timeoutSeconds } : {}) })
      stream.on('data', (r: BashResponse) => {
        if (r.error) errText = r.error
        if (r.stderr) errText += Buffer.from(r.stderr, 'base64').toString()
        if (r.exitCode !== undefined) exitCode = r.exitCode
      })
      stream.on('error', reject)
      stream.on('end', () => {
        if (exitCode === undefined)
          reject(new Error(`Command ended without an exit code${errText ? `: ${errText.trim()}` : ''}`))
        else if (exitCode !== 0)
          reject(new Error(`Command failed (exit ${exitCode})${errText ? `: ${errText.trim()}` : ''}`))
        else resolve()
      })
    })
    await fence?.after(invocationId)
  } catch (error) {
    if (!(error instanceof BashOutcomeUnknownError)) await fence?.after(invocationId)
    throw error
  }
}

/** Best-effort remove a file on the box (used to purge a partial secret after a
 *  failed sync); swallows errors — the box may already be gone. */
async function bestEffortRemove(client: SandboxClient, path: string, fence?: SetupBashFence): Promise<void> {
  try {
    await runBash(client, `rm -f ${shellQuote(path)}`, 'file_sync', undefined, fence)
  } catch (error) {
    // An ambiguous Bash outcome carries a durable fence and must stop all later
    // effects; known failures remain best-effort.
    if (error instanceof BashOutcomeUnknownError) throw error
  }
}

/** Refuse non-directory canonical workspaces before pushing managed assets. */
export function boxWorkspaceDotDirCommand(roots: string[]): string {
  return [
    'set -eu',
    'dot_dir() {',
    '  [ ! -L "$1" ] || { echo "workspace root is a symlink" >&2; return 1; }',
    '  [ -d "$1" ] || return 0',
    `  n="$1/${WORKSPACE_DOT_DIR}"`,
    '  [ ! -L "$n" ] && { [ ! -e "$n" ] || [ -d "$n" ]; } || { echo "workspace settings must be a real directory" >&2; return 1; }',
    '  mkdir -p -- "$n"',
    '}',
    ...roots.map((root) => `dot_dir ${shellQuote(root)}`),
  ].join('\n')
}

async function prepareBoxWorkspaceDotDirs(
  client: SandboxClient,
  home: string,
  fence?: SetupBashFence,
  timeoutSeconds?: number
): Promise<void> {
  // No files or manifests may change when canonical workspace preparation fails or its outcome is unknown.
  await runBash(
    client,
    boxWorkspaceDotDirCommand([`${home}/workspace`, `${home}/.private`]),
    'file_sync',
    undefined,
    fence,
    timeoutSeconds
  )
}

/** A recorded workspace path follows the directory move even when its source was revoked. */
function canonicalManagedPath(assetName: string, relPath: string): string {
  const dest = SANDBOX_ASSETS.find((asset) => asset.name === assetName)?.dest
  // Refusal/revocation-only compatibility: do not leave a revoked secret at its moved destination.
  const legacyPrefix = '.tau/' // ficus-p5-bridge: retained manifest revocation safety
  if (
    dest?.base === 'workspace' &&
    dest.relPath.startsWith(`${WORKSPACE_DOT_DIR}/`) &&
    relPath.startsWith(legacyPrefix)
  ) {
    return `${WORKSPACE_DOT_DIR}/${relPath.slice(legacyPrefix.length)}`
  }
  return relPath
}

/** Deterministic order regardless of readdir/reader ordering. */
function sortByRelPath<T extends { relPath: string }>(files: T[]): T[] {
  return [...files].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
}

/** Mode for one squad-ssh artifact (`known_hosts` is merged, not pushed): `config`/`*.pub` are
 *  non-secret ssh metadata (0644); everything else is a private key (0600). */
function sshArtifactMode(relPath: string): string {
  if (relPath === 'config' || relPath.endsWith('.pub')) return '0644'
  return '0600'
}

// ---------------------------------------------------------------------------
// Content-hash skip (mirrors the machine-artifacts drift pattern, per asset)
// ---------------------------------------------------------------------------

/** One file about to be pushed under an asset's dest root, with the octal mode
 *  it will be CREATED with (undefined ⇒ server umask default; tree assets like
 *  skills/memory push no mode). `relPath` is the full path suffix under the
 *  resolved dest root (for single-file assets it includes the dest's own
 *  relPath, e.g. `.ficus/.env`). */
interface PushableFile {
  relPath: string
  bytes: Uint8Array
  mode?: string
}

/**
 * Content hash of one asset: sha256 over the resolved dest root plus the ordered
 * `(relPath, mode, bytes)` of every file AS PUSHED. `files` MUST already be
 * sorted ({@link sortByRelPath}) so the hash is independent of readdir/reader
 * ordering, and `mode` is the mode-as-pushed (undefined for tree assets) folded
 * in so a permission-only change still re-pushes. Every field is
 * length-delimited so no `(relPath, mode, content)` triple can alias another (a
 * NUL-in-content ambiguity a bare separator would allow). The dest root is
 * included so the SAME bytes landing at a different HOME re-push.
 */
function computeAssetHash(destRoot: string, files: PushableFile[]): string {
  const h = createHash('sha256')
  h.update(`root:${destRoot.length}:${destRoot}`)
  for (const f of files) {
    h.update(`\nf:${f.relPath.length}:${f.relPath}:${f.mode ?? ''}:${f.bytes.length}:`)
    h.update(Buffer.from(f.bytes))
  }
  return h.digest('hex')
}

/**
 * Push a flat list of files under `root` (`${root}/${relPath}`, each created
 * with its own `mode`). Self-contained secret cleanup SCOPED to this one asset:
 * on failure, best-effort remove whichever private-key files (mode 0600) it had
 * already started writing before rethrowing, so a half-pushed asset leaves no
 * readable key material — and a SIBLING asset that already pushed+stamped is
 * untouched (it is complete, not partial; removing a complete stamped secret
 * would skip-starve the next ensure). `config`/`known_hosts`/`*.pub` and
 * mode-less files are not secret and are not tracked for cleanup.
 */
async function pushAssetFiles(
  client: SandboxClient,
  root: string,
  files: PushableFile[],
  fence?: SetupBashFence
): Promise<void> {
  const writtenKeys: string[] = []
  try {
    for (const file of files) {
      const path = `${root}/${file.relPath}`
      if (file.mode === '0600') writtenKeys.push(path)
      await pushFile(client, path, file.bytes, file.mode)
    }
  } catch (err) {
    for (const path of writtenKeys) await bestEffortRemove(client, path, fence)
    throw err
  }
}

/**
 * Re-materialize (idempotent) a squad's granted remote hosts, then list its
 * `~/.ssh` material sorted, each tagged with its push mode. The materialize runs
 * FIRST and unconditionally so the returned files (and therefore the asset hash)
 * reflect a just-granted/-revoked host — the whole reason the ssh asset is
 * hashed on its post-materialize OUTPUT. Empty when the squad has no ssh dir yet.
 * The list phase of the historical `pushSquadSshFiles` helper; its push phase is
 * {@link writeSshFiles}. Split so {@link syncBoxFiles} can hash the listed
 * output BEFORE deciding to push (and so materialize+list runs exactly once).
 * Shared with {@link pushSquadSshToBox}.
 */
async function materializeAndListSshFiles(
  squadId: string,
  deps: Pick<SyncBoxFilesDeps, 'materializeSquadRemoteHosts' | 'listSquadSshFiles'>
): Promise<SquadSshMaterial> {
  await (deps.materializeSquadRemoteHosts ?? materializeSquadRemoteHostsReal)(squadId)
  const listed = sortByRelPath(await (deps.listSquadSshFiles ?? defaultListSquadSshFiles)(squadId))
  const managedKnownHosts = listed.find((f) => f.relPath === KNOWN_HOSTS)?.content ?? null
  const files = listed
    .filter((f) => f.relPath !== KNOWN_HOSTS)
    .map((f) => ({ relPath: f.relPath, bytes: f.content, mode: sshArtifactMode(f.relPath) }))
  // The managed known_hosts source still feeds the content hash (a changed
  // managed entry must re-sync), tagged with a merge marker instead of a mode.
  const hashFiles = managedKnownHosts
    ? sortByRelPath([...files, { relPath: KNOWN_HOSTS, bytes: managedKnownHosts, mode: KNOWN_HOSTS_HASH_TAG }])
    : files
  return { files, managedKnownHosts, hashFiles }
}

/**
 * The squad ssh asset as delivered to a vm box. `known_hosts` is never pushed
 * verbatim: the box's own `~/.ssh/known_hosts` also holds entries agents and
 * operators trusted there, so Core's entries are MERGED into a delimited managed
 * block ({@link mergeKnownHostsOnBox}).
 */
interface SquadSshMaterial {
  /** Files pushed verbatim (keys, `*.pub`, `config`), sorted and mode-tagged. */
  files: PushableFile[]
  /** Core's managed known_hosts entries; null when the squad has none. */
  managedKnownHosts: Uint8Array | null
  /** What the asset's content hash covers: `files` plus the managed known_hosts source. */
  hashFiles: PushableFile[]
}

const KNOWN_HOSTS = 'known_hosts'
/** Hash tag for the merged (not pushed) known_hosts source. Differs from the
 *  pre-merge `0644` so every box re-syncs once and gets the merged layout. */
const KNOWN_HOSTS_HASH_TAG = 'merge'
/** Largest box known_hosts Core will merge. A larger file is left untouched
 *  (the sync fails loudly) rather than rewritten from a truncated read. */
const KNOWN_HOSTS_MAX_BYTES = 4 * 1024 * 1024
const KNOWN_HOSTS_MERGE_ATTEMPTS = 3

function fileIdentity(bytes: Uint8Array): FileIdentity {
  return { bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }
}

export async function readBoxFile(client: SandboxClient, path: string): Promise<Buffer | null> {
  try {
    const response = await client.read({ path, limit: KNOWN_HOSTS_MAX_BYTES + 1 })
    if (response.totalSize > KNOWN_HOSTS_MAX_BYTES) {
      throw new Error(`refusing to merge ${path}: ${response.totalSize} bytes exceeds ${KNOWN_HOSTS_MAX_BYTES}`)
    }
    const bytes = Buffer.from(response.content, 'base64')
    if (bytes.byteLength !== response.totalSize) throw new Error(`short read of ${path}; not merging`)
    return bytes
  } catch (err) {
    if (err instanceof SandboxHttpError && err.status === 404) return null
    throw err
  }
}

/**
 * Merge Core's managed known_hosts entries into the box's `~/.ssh/known_hosts`
 * (see `@ficus/shared/known-hosts`): entries outside the managed block are kept
 * byte-for-byte, a managed entry that conflicts with a user entry is reported
 * and skipped, and an unchanged result is not rewritten.
 *
 * The write is atomic (the sandbox server stages and renames) and is a
 * compare-and-swap against the bytes read: if something appends to the file
 * between the read and the rename (an agent's `ssh-keyscan >>`, OpenSSH itself)
 * the write is refused and the merge retried, so a concurrent addition is never
 * lost. A new file is created 0600; a rewritten one is set to 0600. Ownership is
 * the box user's (the server writes as that user).
 */
async function mergeKnownHostsOnBox(
  client: SandboxClient,
  sshDir: string,
  managed: Uint8Array | null,
  fence?: SetupBashFence,
  preEdit?: (existing: string) => string
): Promise<KnownHostsConflict[]> {
  const path = `${sshDir}/${KNOWN_HOSTS}`
  const managedText = managed ? Buffer.from(managed).toString('utf8') : ''
  for (let attempt = 1; attempt <= KNOWN_HOSTS_MERGE_ATTEMPTS; attempt++) {
    const existing = await readBoxFile(client, path)
    const existingText = existing ? existing.toString('utf8') : ''
    const merged = mergeManagedKnownHosts(preEdit ? preEdit(existingText) : existingText, managedText)
    if (merged.conflicts.length) {
      log.warn(
        `known_hosts conflict at ${path}: a user entry pins a different key; managed entry not written: ${merged.conflicts
          .map((c) => `${c.host} ${c.keyType} (line ${c.line})`)
          .join(', ')}`
      )
    }
    if (!merged.changed) return merged.conflicts

    const bytes = Buffer.from(merged.content, 'utf8')
    if (existing === null) {
      await pushFile(client, path, bytes, '0600')
      return merged.conflicts
    }
    try {
      await client.writeVerified({
        path,
        content: toBase64(bytes),
        expectedOriginal: fileIdentity(existing),
        expectedResult: fileIdentity(bytes),
      })
    } catch (err) {
      if (err instanceof SandboxHttpError && err.code === 'edit-conflict') continue
      throw err
    }
    await runBash(client, `chmod 600 ${shellQuote(path)}`, 'file_sync', undefined, fence)
    return merged.conflicts
  }
  throw new Error(`${path} kept changing during the managed known_hosts merge; left untouched`)
}

/**
 * Persist a box's current known_hosts conflicts (`remote-hosts/known-hosts-conflicts.ts`):
 * called after every merge with the full current list, so conflicts that are
 * gone are cleared. `squadId` is null when the box no longer gets squad ssh material.
 */
export type RecordKnownHostsConflicts = (
  sandboxId: string,
  squadId: string | null,
  conflicts: KnownHostsConflict[]
) => Promise<void>

async function defaultRecordKnownHostsConflicts(
  sandboxId: string,
  squadId: string | null,
  conflicts: KnownHostsConflict[]
): Promise<void> {
  // Best-effort: persisting the report must never fail a box sync.
  try {
    const { recordBoxKnownHostsConflicts } = await import('../../remote-hosts/known-hosts-conflicts')
    await recordBoxKnownHostsConflicts(sandboxId, squadId, conflicts)
  } catch (err) {
    log.warn(`could not record known_hosts conflicts for ${sandboxId}:`, err)
  }
}

/**
 * Apply a person's "use Core key" decision on a vm box: `edit` removes the
 * conflicting box line(s) (it may throw to refuse), then the managed entries
 * are merged in, through the same compare-and-swap, 0600 write as every sync
 * ({@link mergeKnownHostsOnBox}). Returns the conflicts that remain.
 */
export async function editAndMergeKnownHostsOnBox(
  client: SandboxClient,
  home: string,
  managedKnownHosts: string,
  edit: (existing: string) => string
): Promise<KnownHostsConflict[]> {
  return mergeKnownHostsOnBox(client, `${home}/.ssh`, Buffer.from(managedKnownHosts, 'utf8'), undefined, edit)
}

/** Write a squad's `~/.ssh` material to a box: create the dir 0700, push each
 *  (already sorted, mode-tagged) file with self-contained key cleanup, then
 *  merge the managed known_hosts entries. Returns any known_hosts conflicts.
 *  Shared by {@link syncBoxFiles}'s squad-ssh step and {@link pushSquadSshToBox}. */
async function writeSshFiles(
  client: SandboxClient,
  home: string,
  material: SquadSshMaterial,
  fence?: SetupBashFence
): Promise<KnownHostsConflict[]> {
  const sshDir = `${home}/.ssh`
  // Nothing to write (every host revoked): only a stale managed block may need dropping.
  if (material.files.length || material.managedKnownHosts) {
    await runBash(
      client,
      `mkdir -p ${shellQuote(sshDir)} && chmod 700 ${shellQuote(sshDir)}`,
      'file_sync',
      undefined,
      fence
    )
  }
  await pushAssetFiles(client, sshDir, material.files, fence)
  return mergeKnownHostsOnBox(client, sshDir, material.managedKnownHosts, fence)
}

/** Stamped manifest paths that may be deleted from a box. `known_hosts` never
 *  is: older stamps listed it, but the box file also holds user entries. */
function removableSshPaths(paths: string[]): string[] {
  return paths.filter((path) => path !== KNOWN_HOSTS)
}

/**
 * Resolve an {@link AssetDest} anchor to its box-native absolute directory.
 * These are the box's literal layout paths the push list has always used — the
 * manifest keeps them logical so k8s/docker can anchor them differently. `ssh`
 * and `home` are here for completeness; the vm transport reaches ssh through
 * {@link materializeAndListSshFiles}/{@link writeSshFiles} (which own the
 * `~/.ssh` mkdir/chmod + key cleanup) and never anchors a `home` asset today.
 */
function resolveBoxDest(home: string, base: AssetDest['base']): string {
  switch (base) {
    case 'skills':
      return `${boxDotDir(home)}/skills`
    case 'workspace':
      return `${home}/workspace`
    case 'private':
      return `${home}/.private`
    case 'memory':
      return `${home}/memory`
    case 'ssh':
      return `${home}/.ssh`
    case 'home':
      return home
  }
}

/**
 * Bridge the test-injectable {@link SyncBoxFilesDeps} readers onto a manifest
 * asset's `files()`. Returns an override reader when a matching dep is provided
 * (tests), or `undefined` to keep the manifest's own materializer-backed source
 * (production). The bytes/paths/modes an override yields are byte-identical to
 * what the manifest source would have produced. `squad-ssh` is intentionally
 * absent — its push runs through {@link materializeAndListSshFiles}, so its
 * manifest `files()` is never read here (avoiding a double re-materialize).
 *
 * `ctx.squadId` is the resolved squad id; it is defined whenever a squad-scoped
 * asset's source returned non-null (the manifest dropped it otherwise).
 */
function bridgeAssetFiles(
  assetName: string,
  ctx: AssetContext,
  deps: SyncBoxFilesDeps
): (() => Promise<AssetFile[]>) | undefined {
  switch (assetName) {
    case 'skills': {
      const read = deps.listSkillFiles
      if (!read) return undefined
      return async () =>
        (await read(ctx.sandboxId)).map((f) => ({ relPath: f.relPath, bytes: f.content, mode: '0644' }))
    }
    case 'squad-env': {
      const read = deps.readSquadEnv
      if (!read) return undefined
      return async () => {
        const content = read(ctx.squadId!)
        return content === null ? [] : [{ relPath: '', bytes: Buffer.from(content, 'utf8'), mode: '0600' }]
      }
    }
    case 'identity': {
      const read = deps.readIdentityPem
      if (!read) return undefined
      return async () => {
        const pem = read(ctx.sandboxId)
        return pem === null ? [] : [{ relPath: '', bytes: Buffer.from(pem, 'utf8'), mode: '0600' }]
      }
    }
    case 'memory': {
      const read = deps.listMemoryFiles
      if (!read) return undefined
      return async () => (await read(ctx.squadId!)).map((f) => ({ relPath: f.relPath, bytes: f.content, mode: '0644' }))
    }
    default:
      return undefined
  }
}

/**
 * Push the k8s-PVC-equivalent artifacts into a box over its `/write` endpoint.
 * Called at ensure time once the box's {@link SandboxClient} is reachable.
 *
 * Driven by the shared per-sandbox {@link SANDBOX_ASSETS} manifest: the push
 * ORDER, the per-role SCOPE (which assets apply), and each asset's DEST are the
 * manifest's, so adding a per-sandbox asset is a one-line manifest change this
 * transport picks up. The manifest order is secrets-last, and each asset owns
 * its all-or-nothing push + partial-secret cleanup ({@link pushAssetFiles}), so
 * a mid-push failure best-effort removes the failing asset's own secret files
 * (a half-provisioned box never lingers with readable key material) while
 * complete sibling assets stay intact. First-push order/paths/modes are
 * byte-for-byte identical to the previous hardcoded push list — see the
 * golden-master test.
 *
 * Each asset is skipped entirely when the box row's stamped content hash
 * matches (see the module header's content-hash-skip section); an ABSENT asset
 * (its `files()` yields nothing) is skipped cleanly and NEVER stamped, so its
 * later appearance always pushes. With no `deps.box` threaded (legacy call
 * shape) everything pushes and nothing stamps.
 */
interface SyncedAssetState {
  hash: string
  files?: string[]
}

function parseSyncedAssetState(value: unknown): SyncedAssetState | null {
  if (typeof value === 'string') return { hash: value }
  if (!value || typeof value !== 'object') return null
  const candidate = value as { hash?: unknown; files?: unknown }
  if (typeof candidate.hash !== 'string' || !Array.isArray(candidate.files)) return null
  const files = candidate.files.filter((path): path is string => typeof path === 'string')
  return files.length === candidate.files.length ? { hash: candidate.hash, files } : null
}

function validatedManagedPath(root: string, relPath: string): string {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\')) throw new Error('invalid managed asset path')
  const segments = relPath.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..'))
    throw new Error('invalid managed asset path')
  return `${root}/${relPath}`
}

/**
 * Clears a box's squad ssh dir that was stamped before per-file manifests: every
 * materialized remote-host key file, plus the managed `config`. Uploaded keys and `known_hosts` are untouched.
 */
function legacySquadSshCleanupCommand(root: string): string {
  const names = RESERVED_REMOTE_HOST_KEY_PREFIXES.map((prefix) => `-name ${shellQuote(`${prefix}*`)}`).join(' -o ')
  return `if [ -d ${shellQuote(root)} ]; then find ${shellQuote(root)} -maxdepth 1 -type f \\( ${names} \\) -delete && rm -f -- ${shellQuote(`${root}/config`)}; fi`
}

async function removeManagedFiles(
  client: SandboxClient,
  root: string,
  relPaths: string[],
  fence?: SetupBashFence
): Promise<void> {
  if (!relPaths.length) return
  const paths = [...new Set(relPaths)].sort().map((relPath) => shellQuote(validatedManagedPath(root, relPath)))
  await runBash(client, `rm -f -- ${paths.join(' ')}`, 'asset_prune', undefined, fence)
}

const ASSET_SYNC_REQUIRED = Symbol('asset sync required')

/** Reuse the exact content/revocation plan without opening Bash, writing files,
 * or stamping rows. A match makes health-only reconnect safe across processes. */
export async function boxFilesCurrent(
  sandboxId: string,
  opts: SandboxOptions,
  deps: SyncBoxFilesDeps = {}
): Promise<boolean> {
  try {
    await syncBoxFilesImpl(null, sandboxId, opts, deps, true)
    return true
  } catch (error) {
    if (error === ASSET_SYNC_REQUIRED) return false
    throw error
  }
}

export async function syncBoxFiles(
  client: SandboxClient,
  sandboxId: string,
  opts: SandboxOptions,
  deps: SyncBoxFilesDeps = {}
): Promise<void> {
  await syncBoxFilesImpl(client, sandboxId, opts, deps)
}

async function syncBoxFilesImpl(
  client: SandboxClient | null,
  sandboxId: string,
  opts: SandboxOptions,
  deps: SyncBoxFilesDeps = {},
  checkOnly = false
): Promise<void> {
  const requireClient = () => {
    if (!client) throw new Error('Read-only asset check attempted a remote operation')
    return client
  }
  const home = (deps.boxHome ?? defaultBoxHome)(sandboxId)
  const role = resolveRole(sandboxId, opts)
  const squadId = opts.squadId ?? getSquadIdFromSandbox(sandboxId) ?? undefined
  const box = deps.box ?? null
  const stamp = deps.stampBoxSyncedHash ?? stampBoxSyncedHashReal
  const recordConflicts = deps.recordKnownHostsConflicts ?? defaultRecordKnownHostsConflicts

  const clearLegacyTree = async (name: string, root: string): Promise<void> => {
    if (name === 'squad-ssh') {
      await runBash(requireClient(), legacySquadSshCleanupCommand(root), 'asset_prune', undefined, deps.bashFence)
    } else if (name === 'skills' || name === 'memory') {
      await runBash(
        requireClient(),
        `find ${shellQuote(root)} -mindepth 1 -delete`,
        'asset_prune',
        undefined,
        deps.bashFence
      )
    }
  }

  // Sync ONE asset: skip when its hash already matches the box's stamp, else
  // push every file (via `push`) and stamp the new hash. `push` owns any
  // per-asset secret cleanup on its own failure (so a mid-asset throw never
  // stamps, and the next ensure re-pushes just that asset). Assets with no
  // files are handled by the caller (skipped entirely, never stamped).
  const syncAsset = async (
    name: string,
    destRoot: string,
    files: PushableFile[],
    push: () => Promise<void>,
    legacyFilesWhenEmpty: string[] = [],
    clearLegacy?: () => Promise<void>,
    // `hashFiles`: what the content hash covers when it differs from the pushed
    // files (squad-ssh's merged known_hosts). `pushWhenEmpty`: run `push` even
    // with no files (squad-ssh must still drop its managed known_hosts block).
    { hashFiles = files, pushWhenEmpty = false }: { hashFiles?: PushableFile[]; pushWhenEmpty?: boolean } = {}
  ) => {
    const hash = computeAssetHash(destRoot, hashFiles)
    const previous = parseSyncedAssetState(box?.syncedHashes?.[name])
    const currentFiles = files.map((file) => file.relPath).sort()
    if (previous?.hash === hash) {
      // Upgrade legacy hash-only stamps while the source is still present, so
      // a later revoke has an exact bounded deletion manifest.
      if (box && !previous.files && !checkOnly) await stamp(box.machineId, sandboxId, name, hash, currentFiles)
      return
    }
    if (hashFiles.length === 0 && !previous) return
    // Validate source paths before any write/delete so a malformed materializer
    // cannot escape the declared managed destination.
    currentFiles.forEach((relPath) => validatedManagedPath(destRoot, relPath))
    if (checkOnly) throw ASSET_SYNC_REQUIRED
    const mutate = async () => {
      if (previous && !previous.files && clearLegacy) await clearLegacy()
      if (files.length || pushWhenEmpty) await push()
      const current = new Set(currentFiles)
      const stale = (previous?.files ?? (previous ? legacyFilesWhenEmpty : []))
        .map((path) => canonicalManagedPath(name, path))
        .filter((path) => !current.has(path))
      await removeManagedFiles(
        requireClient(),
        destRoot,
        name === 'squad-ssh' ? removableSshPaths(stale) : stale,
        deps.bashFence
      )
      if (box) await stamp(box.machineId, sandboxId, name, hash, currentFiles)
    }
    await (deps.trackSetupWork ? deps.trackSetupWork(mutate) : mutate())
  }

  // Verify canonical work roots before any managed asset changes.
  if (!checkOnly) await prepareBoxWorkspaceDotDirs(requireClient(), home, deps.bashFence)

  // Resolve the applicable assets for this box (manifest order, scope-filtered).
  // `squadId` matches the manifest's own derivation, so passing opts.squadId
  // through yields the same resolved id inside each source.
  const ctx: AssetContext = { sandboxId, squadId, role }
  const assets = SANDBOX_ASSETS.map((asset) => ({
    ...asset,
    source: async (assetCtx: AssetContext) => {
      const source = await asset.source(assetCtx)
      if (!source) return null
      const override = bridgeAssetFiles(asset.name, assetCtx, deps)
      return override ? { ...source, files: override } : source
    },
  }))
  const resolved = await resolveSandboxAssets(ctx, assets)
  const resolvedNames = new Set(resolved.map(({ asset }) => asset.name))

  for (const { asset, source } of resolved) {
    // The squad ssh dir is delivered by {@link materializeAndListSshFiles} +
    // {@link writeSshFiles} (shared with the on-demand refresh): they own the
    // re-materialize, the `~/.ssh` mkdir/chmod 0700, the per-file mode split,
    // and the private-key cleanup. The materialize+list runs exactly ONCE, its
    // output feeds the hash, and only a stamp miss runs the write phase. Route
    // it there rather than through the generic file loop (also avoiding a
    // double re-materialize via the manifest source's own files()).
    if (asset.name === 'squad-ssh') {
      const material = await materializeAndListSshFiles(squadId!, deps)
      const root = `${home}/.ssh`
      await syncAsset(
        asset.name,
        root,
        material.files,
        async () => {
          const conflicts = await writeSshFiles(requireClient(), home, material, deps.bashFence)
          await recordConflicts(sandboxId, squadId!, conflicts)
        },
        [],
        () => clearLegacyTree(asset.name, root),
        { hashFiles: material.hashFiles, pushWhenEmpty: true }
      )
      continue
    }

    const baseDir = resolveBoxDest(home, asset.dest.base)
    // Single-file assets (dest.relPath names the file, e.g. `.ficus/.env`) carry
    // an explicit creation mode — the secrets. Directory-tree assets
    // (dest.relPath === '') are content-only and push at the umask default; the
    // mode-as-pushed is also what the hash folds in. Executable wrapper trees
    // explicitly retain mode 0755 rather than relying on the box umask.
    const isSingleFile = asset.dest.relPath !== ''
    const files: PushableFile[] = sortByRelPath(await source.files()).map((f) => ({
      relPath: [asset.dest.relPath, f.relPath].filter((seg) => seg.length > 0).join('/'),
      bytes: f.bytes,
      mode: isSingleFile || asset.mode === '0755' ? f.mode : undefined,
    }))
    await syncAsset(
      asset.name,
      baseDir,
      files,
      () => pushAssetFiles(requireClient(), baseDir, files, deps.bashFence),
      isSingleFile ? [asset.dest.relPath] : [],
      !isSingleFile ? () => clearLegacyTree(asset.name, baseDir) : undefined
    )
  }

  // The box's git author (vm only; see GIT_IDENTITY_ASSET). Every role gets it:
  // the identity resolves to the squad's account or the instance default. An
  // empty identity pushes nothing and removes a previously pushed file, so the
  // server falls back to the identity its unit was started with.
  {
    const identity = await (deps.resolveGitIdentityEnv ?? resolveBoxGitIdentityEnv)(squadId)
    const root = boxDotDir(home)
    const files = gitIdentityFiles(identity)
    await syncAsset(
      GIT_IDENTITY_ASSET,
      root,
      files,
      () => pushAssetFiles(requireClient(), root, files, deps.bashFence),
      [GIT_IDENTITY_FILE]
    )
  }

  if (box) {
    for (const asset of SANDBOX_ASSETS) {
      if (resolvedNames.has(asset.name) || box.syncedHashes?.[asset.name] === undefined) continue
      const isSsh = asset.name === 'squad-ssh'
      const root = isSsh ? `${home}/.ssh` : resolveBoxDest(home, asset.dest.base)
      await syncAsset(
        asset.name,
        root,
        [],
        // A box that no longer gets the squad ssh asset drops the managed
        // known_hosts block too; user entries stay.
        isSsh
          ? async () => {
              await mergeKnownHostsOnBox(requireClient(), root, null, deps.bashFence)
              await recordConflicts(sandboxId, null, [])
            }
          : async () => {},
        asset.dest.relPath ? [asset.dest.relPath] : [],
        () => clearLegacyTree(asset.name, root),
        { pushWhenEmpty: isSsh }
      )
    }
  }
}

// ---------------------------------------------------------------------------
// pushSquadSshToBox — on-demand refresh (no re-ensure)
// ---------------------------------------------------------------------------

/** Injectable seams for {@link pushSquadSshToBox}; each defaults to production. */
export interface PushSquadSshToBoxDeps {
  /** The box's `machine_boxes` row, or null when this sandboxId has none (the
   *  docker/k8s runtimes never write one — that table is vm-only — and a vm
   *  box that was never ensured has none either). */
  getMachineBox?: (sandboxId: string) => Promise<MachineBox | null>
  /** A live {@link SandboxClient} for an already-ensured box, or null if this
   *  Core process isn't currently tracking one (e.g. it restarted since the
   *  box was last ensured). Defaults to the vm sandbox manager's tracked
   *  client (`getClientForSandbox`). */
  getClient?: (sandboxId: string) => Promise<SandboxClient | null>
  /** The box user's HOME (`/home/box_<hash>`). */
  boxHome?: (sandboxId: string) => string
  bashFence?: SetupBashFence
  materializeSquadRemoteHosts?: (squadId: string) => Promise<void>
  listSquadSshFiles?: (squadId: string) => Promise<ArtifactFile[]>
  /** Persist the box's current known_hosts conflicts. */
  recordKnownHostsConflicts?: RecordKnownHostsConflicts
  /** Re-stamp the squad-ssh content hash after a forced push. Defaults to
   *  queries.ts's `stampBoxSyncedHash`. */
  stampBoxSyncedHash?: (
    machineId: string,
    sandboxId: string,
    name: string,
    hash: string,
    files?: string[]
  ) => Promise<void>
}

/**
 * Lazily resolve a client for `sandboxId`, preferring the vm manager's
 * `getOrAttachClient`: the api and worker processes each hold their own
 * in-memory client map, so the tracked-only lookup misses (and this module
 * would report a healthy box "unreachable") for any box the OTHER process
 * ensured — attach-on-miss reads the ready `machine_boxes` row and tunnels in
 * instead. Dynamic import avoids a hard cycle: `factory.ts` → `vm/manager.ts` →
 * `file-sync.ts` (this module) already runs at module-load time, so a static
 * import back to `factory.ts` here would loop. Reached only in production —
 * tests inject `getClient` directly.
 */
export async function defaultGetClient(sandboxId: string): Promise<SandboxClient | null> {
  const { getSandboxManager } = await import('../factory')
  const manager = getSandboxManager() as unknown as {
    getOrAttachClient?: (id: string) => Promise<SandboxClient | null>
    getClientForSandbox?: (id: string) => SandboxClient | null
  }
  if (manager.getOrAttachClient) return manager.getOrAttachClient(sandboxId)
  return manager.getClientForSandbox?.(sandboxId) ?? null
}

/**
 * On-demand refresh: re-push a squad's `~/.ssh` material to ONE already-
 * ensured box — the calling agent's own — without a full re-ensure. Backs
 * `POST /api/remote-hosts/squad/:squadId/sync` (design doc § Delivery), so a
 * long-lived vm box picks up a newly granted host or a newly uploaded key
 * right away.
 *
 * The `machine_boxes` row IS the vm-runtime check: docker/k8s sandboxes are
 * reached over a live mount (materialized changes just appear), so they have
 * no row and nothing to push here — reported as `live-mount`, not an error. The
 * client lookup attaches on-miss (see {@link defaultGetClient}), so a box the
 * WORKER ensured is still reachable from the api serving this sync; only a box
 * with no ready row/machine (parked, mid-provision, machine down) resolves no
 * client. That is a normal, recoverable state — the next warmup/ensure
 * re-establishes it — so it is reported as `box-unreachable` rather than thrown.
 */
export async function pushSquadSshToBox(
  squadId: string,
  sandboxId: string,
  deps: PushSquadSshToBoxDeps = {}
): Promise<{ pushed: boolean; reason?: string; knownHostsConflicts?: KnownHostsConflict[] }> {
  const box = await (deps.getMachineBox ?? getMachineBoxReal)(sandboxId)
  if (!box) return { pushed: false, reason: 'live-mount' }

  const client = await (deps.getClient ?? defaultGetClient)(sandboxId)
  if (!client) return { pushed: false, reason: 'box-unreachable' }

  const home = (deps.boxHome ?? defaultBoxHome)(sandboxId)
  const material = await materializeAndListSshFiles(squadId, deps)
  const root = `${home}/.ssh`
  const previous = parseSyncedAssetState(box.syncedHashes?.['squad-ssh'])
  const currentFiles = material.files.map((file) => file.relPath).sort()
  // Reject malformed materializer paths before mkdir or any /write effect.
  currentFiles.forEach((relPath) => validatedManagedPath(root, relPath))
  if (previous && !previous.files) {
    await runBash(client, legacySquadSshCleanupCommand(root), 'asset_prune', undefined, deps.bashFence)
  }
  const syncs = material.hashFiles.length > 0 || previous !== null
  const knownHostsConflicts = syncs ? await writeSshFiles(client, home, material, deps.bashFence) : []
  if (syncs)
    await (deps.recordKnownHostsConflicts ?? defaultRecordKnownHostsConflicts)(sandboxId, squadId, knownHostsConflicts)
  const current = new Set(currentFiles)
  await removeManagedFiles(
    client,
    root,
    removableSshPaths((previous?.files ?? []).filter((path) => !current.has(path)))
  )
  if (syncs) {
    const stamp = deps.stampBoxSyncedHash ?? stampBoxSyncedHashReal
    await stamp(box.machineId, sandboxId, 'squad-ssh', computeAssetHash(root, material.hashFiles), currentFiles)
  }
  return knownHostsConflicts.length ? { pushed: true, knownHostsConflicts } : { pushed: true }
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// resolveBoxApiUrl — the box's callback URL (BoxEnv.FICUS_API_URL)
// ---------------------------------------------------------------------------

/** Injectable seams for {@link resolveBoxApiUrl}; each defaults to production. */
export interface ResolveBoxApiUrlDeps {
  getAppUrl?: () => string | undefined
  /** Core's HTTP port (the reverse tunnel's local target). */
  getCorePort?: () => number
  tunnels?: {
    addReverse: (machine: Machine, localPort: number) => Promise<number>
    ensureReverseDetailed?: (
      machine: Machine,
      localPort: number
    ) => Promise<{ remotePort: number; binding: 'reused' | 'bound'; allocation: 'pinned' | 'dynamic' }>
  }
  /** Pause before the single addReverse retry (default: real setTimeout); injected so tests don't sleep. */
  sleep?: (ms: number) => Promise<void>
  /** Sink for the degraded-fallback warning (default: this module's logger). */
  warn?: (message: string) => void
}

/**
 * Whether `url` is a syntactically valid `http:`/`https:` URL — the sanity
 * check on {@link resolveBoxApiUrl}'s degraded direct-`APP_URL` fallback.
 *
 * Deliberately NOT a reachability guess. A predecessor (`isPubliclyReachable`)
 * inferred box-side reachability from the hostname shape (non-loopback ⇒
 * reachable) and used it to PREFER a direct APP_URL over the reverse tunnel —
 * a footgun: a public-LOOKING but gated/unreachable host (e.g. a login-gated
 * proxy) made boxes fail their callbacks silently. Reachability cannot be
 * derived from URL text, so no such judgment is attempted here.
 */
export function isValidHttpUrl(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:'
}

function defaultCorePort(): number {
  const p = Number(process.env.PORT)
  return Number.isInteger(p) && p > 0 ? p : 3000
}

/**
 * The URL a box should call Core back on (baked into `BoxEnv.FICUS_API_URL`).
 *
 * The SSH **reverse tunnel is the DEFAULT** path: allocate one
 * (`machineTunnels.addReverse(machine, corePort)` → the box's sshd picks a
 * remote port that forwards back to Core) and return
 * `http://127.0.0.1:<remotePort>`, which the box resolves to that listener.
 * The tunnel rides the SAME SSH connection Core already uses to reach the box,
 * so it works whenever the box is reachable at all — immune to the box's
 * egress/firewall/NAT and to hosts that merely LOOK public (a gated proxy in
 * front of APP_URL 401s box callbacks silently). And a machine that disallows
 * TCP forwarding can't host tunnel-reached boxes at all (Core's `-L` forward to
 * the box's server needs forwarding too), so a functioning VM box's machine
 * always supports the reverse tunnel.
 *
 * A direct `APP_URL` is only the DEGRADED FALLBACK when establishing the
 * reverse tunnel fails; {@link isValidHttpUrl} is a mere validity check on it,
 * never a reachability guess. No usable fallback either ⇒ throw, naming both
 * failures.
 *
 * ## why retry once before degrading
 * `addReverse` throws not only for "forwarding administratively disabled" but
 * also for TRANSIENT conditions (nonzero `ssh -O forward` exit under
 * MaxSessions/port pressure, remote-port parse hiccup) under which the rest of
 * the ensure can still succeed. On a gated-proxy deployment a single transient
 * hiccup would otherwise silently bake the gated `APP_URL` — every box
 * callback 401s and the healthy fast-path never re-bakes it. So: one retry
 * (addReverse is idempotent, so retrying after a partial success is safe), and
 * if the fallback IS taken, warn loudly so an operator sees the degradation.
 */
const ADD_REVERSE_RETRY_DELAY_MS = 250

export type BoxApiTransportResult =
  | { url: string; reverse: 'reused' | 'bound'; allocation: 'pinned' | 'dynamic' }
  | { url: string; reverse: 'lost'; allocation: 'direct_fallback' }

export async function resolveBoxApiTransport(
  machine: Machine,
  deps: ResolveBoxApiUrlDeps = {}
): Promise<BoxApiTransportResult> {
  const getAppUrl = deps.getAppUrl ?? (() => resolvePublicAppUrl())
  const getCorePort = deps.getCorePort ?? defaultCorePort
  const tunnels = deps.tunnels ?? machineTunnels
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const warn = deps.warn ?? ((message: string) => log.warn(message))
  const bind = async (): Promise<BoxApiTransportResult> => {
    if (tunnels.ensureReverseDetailed) {
      const result = await tunnels.ensureReverseDetailed(machine, getCorePort())
      return { url: `http://127.0.0.1:${result.remotePort}`, reverse: result.binding, allocation: result.allocation }
    }
    const remotePort = await tunnels.addReverse(machine, getCorePort())
    return { url: `http://127.0.0.1:${remotePort}`, reverse: 'bound', allocation: 'pinned' }
  }
  try {
    return await bind()
  } catch {
    /* one bounded retry below */
  }
  try {
    await sleep(ADD_REVERSE_RETRY_DELAY_MS)
    return await bind()
  } catch {
    /* safe degraded fallback below */
  }
  const appUrl = getAppUrl()
  if (appUrl && isValidHttpUrl(appUrl)) {
    warn('reverse tunnel failed twice; using degraded direct callback fallback')
    return { url: appUrl, reverse: 'lost', allocation: 'direct_fallback' }
  }
  throw new Error('cannot resolve a core callback URL after bounded reverse-tunnel recovery')
}

export async function resolveBoxApiUrl(machine: Machine, deps: ResolveBoxApiUrlDeps = {}): Promise<string> {
  return (await resolveBoxApiTransport(machine, deps)).url
}

/** Rollout-only forced refresh: deliberately independent of ensure and old asset hashes. */
export async function cleanExposureFilesOnBox(
  sandboxId: string,
  squadId: string | null,
  deps: {
    boxHome?: (id: string) => string
    getClient?: (id: string) => Promise<SandboxClient | null>
    readEnv?: (squadId: string) => Promise<Uint8Array>
  } = {}
): Promise<boolean> {
  let client: SandboxClient | null
  try {
    client = await (deps.getClient ?? defaultGetClient)(sandboxId)
  } catch {
    return false
  }
  if (!client) return false
  const home = (deps.boxHome ?? defaultBoxHome)(sandboxId)
  await prepareBoxWorkspaceDotDirs(client, home, undefined, 30)
  if (squadId) {
    const content = await (
      deps.readEnv ??
      (async (id) => {
        const { getSquadWorkspacePath } = await import('../../squad/workspace')
        return readFileSync(join(getSquadWorkspacePath(id), '.ficus', '.env'))
      })
    )(squadId)
    await pushFile(client, `${home}/workspace/.ficus/.env`, content, '0600')
  }
  // With no resolvable squad, workspace/.ficus/.env may be a solo agent's own
  // file. Normal asset-manifest revocation handles known former squad copies.
  // Exact managed legacy filename only. find does not follow symlink directories;
  // staging from a previously interrupted restore must not reintroduce this file.
  await runBash(
    client,
    [
      'set -eu',
      `rm -f -- ${shellQuote(`${home}/.private/.ficus/agent-secrets.env`)}`,
      `staging=${shellQuote(`${home}/.ficus-migrate`)}`,
      '[ ! -L "$staging" ] || { echo "restore staging must not be a symlink" >&2; exit 1; }',
      // Old interrupted staging is not authoritative. Ignore inaccessible
      // staging subtrees; never recursively traverse the user's private tree.
      '[ ! -d "$staging" ] || find "$staging" \\( -path "*/.ficus/agent-secrets.env" -o -path "*/workspace/.ficus/.env" \\) -delete 2>/dev/null || true',
    ].join('\n'),
    'exposure_cleanup',
    undefined,
    undefined,
    30
  )
  return true
}
