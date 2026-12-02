/**
 * Build the environment for processes spawned by the sandbox executor
 * (bash command runs and the interactive PTY shell).
 *
 * The sandbox is an isolated runtime with its own image, pod env, and
 * per-command preamble that re-derives PATH/LD_LIBRARY_PATH/etc. Child
 * processes therefore do NOT need to inherit the executor's full
 * process.env. We allowlist a minimal set of variables that downstream
 * tooling (bash, git, gh, devbox/Nix, locale-aware programs) actually
 * needs, and fall back to safe sandbox defaults for anything missing.
 *
 * Caller-supplied overrides are applied last, with safety exclusions still
 * enforced for SSH agent and Kubernetes service variables.
 *
 * Excluded by design:
 *   - SSH_AUTH_SOCK / SSH_AGENT_PID / SSH_CLIENT / SSH_TTY / SSH_CONNECTION
 *     The sandbox uses mounted keys at /root/.ssh, never a host agent.
 *   - KUBERNETES_* and pod service env (<SVC>_PORT*, <SVC>_SERVICE_*)
 *   - Executor-internal vars (EXECUTOR_PORT, WORKSPACE_PATH)
 *   - DOCKER_HOST (mutated by docker.ts on purpose), except a vm box's own
 *     rootless socket
 *   - TMPDIR / LD_LIBRARY_PATH / PLAYWRIGHT_* (re-set by runtime-env.sh)
 *
 * Git identity on a vm box: Core syncs the box's current git author/committer
 * into `$FICUS_BOX_HOME/.ficus/git-identity.json` (a content-hashed asset,
 * services/sandbox/vm/file-sync.ts in core) and it is read here at every
 * spawn, over the values this process was started with. The executor's own
 * environment comes from the unit's `server.env`, which systemd reads only at
 * start, so carrying identity there alone meant every author change restarted
 * the box unit and killed its shells and monitors.
 */

import { chmodSync, lstatSync, mkdtempSync, readFileSync } from 'fs'
import { createHash } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  GIT_FALLBACK_EMAIL_ENV,
  GIT_FALLBACK_NAME_ENV,
  defaultRunGit,
  gitSystemConfigPath,
  renderFallbackGitConfig,
  writeFileIfChanged,
  type GitRun,
} from '@ficus/shared/git-fallback-identity'

const EXACT_ALLOW = new Set<string>([
  // Build-parallelism knobs: box-provision.sh derives defaults from FICUS_BOX_CPUS
  // (applyParallelismDefaults); an operator may pin them explicitly in host.env.
  'CARGO_BUILD_JOBS',
  'MAKEFLAGS',
  'GOMAXPROCS',
  'CMAKE_BUILD_PARALLEL_LEVEL',
  // POSIX/shell basics
  'HOME',
  'USER',
  'LOGNAME',
  'HOSTNAME',
  'PATH',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'TZ',
  // Ficus-injected, agent-facing
  'APP_URL',
  // Git/GitHub auth (pod-injected)
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GIT_USER_NAME',
  'GIT_USER_EMAIL',
  // git's OWN identity variables. Distinct from GIT_USER_* above, which are
  // Ficus's names and which git ignores — those work only because the image
  // translates them into `git config --global`, and global config LOSES to a
  // repo-local [user] section. Agents clone repos themselves, so Ficus has no
  // per-repo hook to clean a stale one up; these four outrank every config
  // file and are the only thing that cannot be shadowed. Omitting them here
  // silently strips them before `git` ever runs (this allowlist gates every
  // agent bash/PTY child), which made the identity fix a no-op on k8s and VM.
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  // TLS bundles (Nix sets these)
  'SSL_CERT_FILE',
  'CURL_CA_BUNDLE',
  'NODE_EXTRA_CA_CERTS',
])

const PREFIX_ALLOW = ['FICUS_', 'LC_', 'NIX_', 'DEVBOX_', 'XDG_']

const DEFAULTS: Record<string, string> = {
  HOME: '/root',
  PATH: '/root/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  SHELL: '/bin/bash',
  TERM: 'xterm-256color',
}

function isAllowed(key: string): boolean {
  if (isBlocked(key)) return false
  if (EXACT_ALLOW.has(key)) return true
  return PREFIX_ALLOW.some((p) => key.startsWith(p))
}

function isBlocked(key: string): boolean {
  return key.startsWith('SSH_') || key.startsWith('KUBERNETES_') || isKubernetesServiceEnv(key)
}

function isKubernetesServiceEnv(key: string): boolean {
  return /(^|_)PORT(_|$)/.test(key) || /(^|_)SERVICE_(HOST|PORT)$/.test(key)
}

/** The git author/committer keys the synced identity file may set. Nothing else is read from it. */
export const GIT_IDENTITY_KEYS = [
  'GIT_USER_NAME',
  'GIT_USER_EMAIL',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  GIT_FALLBACK_NAME_ENV,
  GIT_FALLBACK_EMAIL_ENV,
] as const

/** Where Core syncs a vm box's git identity (relative to the box HOME). */
export const GIT_IDENTITY_FILE = '.ficus/git-identity.json'

export interface ChildEnvOptions {
  /** Reads the synced identity file; undefined when absent. Injectable for tests. */
  readGitIdentityFile?: (path: string) => string | undefined
  /** Turns FICUS_GIT_FALLBACK_* into git config env. Injectable for tests. */
  fallbackGitConfig?: (env: Record<string, string>) => Record<string, string>
}

export interface FallbackGitConfigDeps {
  runGit?: GitRun
  /** Directory for the generated config (default: one private temp dir per process). */
  dir?: () => string
}

let fallbackDir: string | null = null

/**
 * A directory the COMMAND user can read. The server and the commands it runs
 * are not always the same user (the Docker sandbox runs commands through
 * `su-exec`), and git does not skip an unreadable system config: it dies on
 * every command. mkdtemp gives an unpredictable name owned by this process but
 * mode 0700, so it is opened up to 0755. If tmp cleanup removed it, or the path
 * is no longer a directory this process owns, a fresh one is made.
 */
function defaultFallbackDir(): string {
  const uid = process.getuid?.()
  let usable = false
  if (fallbackDir) {
    try {
      const stat = lstatSync(fallbackDir)
      usable = stat.isDirectory() && (uid === undefined || stat.uid === uid)
    } catch {
      usable = false
    }
  }
  if (!usable) fallbackDir = mkdtempSync(join(tmpdir(), 'ficus-git-'))
  chmodSync(fallbackDir!, 0o755)
  return fallbackDir!
}

const systemPathCache = new Map<string, string | null>()

/**
 * Apply the Ficus fallback author that Core sends as `FICUS_GIT_FALLBACK_*`
 * when nobody chose one. It must never outrank an identity configured in git
 * inside the box (a cloned repository's own `[user]`, a seeded `~/.gitconfig`),
 * so it is NOT turned into git's own `GIT_AUTHOR_*`. Instead `GIT_CONFIG_SYSTEM`
 * points at a generated file that sets the fallback `[user]` and includes the
 * real system config, the lowest precedence git has: system, global and
 * repository config all still win.
 *
 * If the real system config path cannot be found, the fallback goes through
 * git's own env after all, so commits still succeed rather than dropping the
 * image's system settings; that is logged. A login env with
 * `GIT_CONFIG_NOSYSTEM` gets nothing, as git would read no system scope.
 */
export function fallbackGitConfigEnv(
  env: Record<string, string>,
  deps: FallbackGitConfigDeps = {}
): Record<string, string> {
  const name = env[GIT_FALLBACK_NAME_ENV]
  const email = env[GIT_FALLBACK_EMAIL_ENV]
  if (!name && !email) return {}
  if (env.GIT_CONFIG_NOSYSTEM) return {}
  // Only the (spawning) system config probe is cached. The file is re-checked
  // on every call, a no-op read when it is intact: if tmp cleanup removed it,
  // GIT_CONFIG_SYSTEM would name a missing file and git would silently drop the
  // fallback AND the image's real system config it includes.
  const key = JSON.stringify([env.PATH, env.GIT_CONFIG_SYSTEM ?? null])
  let systemPath = systemPathCache.get(key)
  if (systemPath === undefined) {
    systemPath = gitSystemConfigPath(deps.runGit ?? defaultRunGit, env)
    systemPathCache.set(key, systemPath)
  }

  if (systemPath) {
    const content = renderFallbackGitConfig({ name, email }, systemPath)
    // Named by content, so commands needing different halves never race on one file.
    const digest = createHash('sha256').update(content).digest('hex').slice(0, 12)
    const file = join((deps.dir ?? defaultFallbackDir)(), `fallback-identity-${digest}.gitconfig`)
    writeFileIfChanged(file, content)
    return { GIT_CONFIG_SYSTEM: file }
  }

  if (!warnedNoSystemPath) {
    warnedNoSystemPath = true
    console.warn('[sandbox] git system config path unknown; applying the fallback git author through env')
  }
  const result: Record<string, string> = {}
  if (name) Object.assign(result, { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name })
  if (email) Object.assign(result, { GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email })
  return result
}

let warnedNoSystemPath = false

export function resetFallbackGitConfigCache(): void {
  systemPathCache.clear()
}

function readFileOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * The identity keys from the synced file, or null when there is no usable
 * file (no box HOME, missing, unreadable or malformed): the caller then keeps
 * the identity this process was started with.
 */
function syncedGitIdentity(
  boxHome: string | undefined,
  read: (path: string) => string | undefined
): Partial<Record<(typeof GIT_IDENTITY_KEYS)[number], string>> | null {
  if (!boxHome) return null
  const raw = read(`${boxHome}/${GIT_IDENTITY_FILE}`)
  if (raw === undefined) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const out: Partial<Record<(typeof GIT_IDENTITY_KEYS)[number], string>> = {}
  for (const key of GIT_IDENTITY_KEYS) {
    const value = (parsed as Record<string, unknown>)[key]
    if (typeof value === 'string' && value !== '' && !value.includes('\n') && !value.includes('\0')) out[key] = value
  }
  return out
}

export function buildSandboxChildEnv(
  source: NodeJS.ProcessEnv | Record<string, string | undefined>,
  overrides?: Record<string, string | undefined>,
  options: ChildEnvOptions = {}
): Record<string, string> {
  const out: Record<string, string> = {}

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (!isAllowed(key)) continue
    out[key] = value
  }

  // A vm box's own rootless docker socket. Commands reached it only because the
  // cached devbox shellenv used to re-export the executor's whole environment
  // (see shellenvProcessEnv), so pass it on explicitly. k8s never sets
  // FICUS_BOX_HOME, and docker.ts clears DOCKER_HOST there.
  if (source.FICUS_BOX_HOME && source.DOCKER_HOST) out.DOCKER_HOST = source.DOCKER_HOST

  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (out[key] === undefined) out[key] = value
  }

  // A synced identity file REPLACES the started-with identity as a whole (a key
  // it omits is removed, so a cleared email cannot linger from server.env).
  const identity = syncedGitIdentity(source.FICUS_BOX_HOME, options.readGitIdentityFile ?? readFileOrUndefined)
  if (identity) {
    for (const key of GIT_IDENTITY_KEYS) delete out[key]
    Object.assign(out, identity)
  }

  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) continue
      if (isBlocked(key)) continue
      out[key] = value
    }
  }

  try {
    Object.assign(out, (options.fallbackGitConfig ?? fallbackGitConfigEnv)(out))
  } catch (err) {
    console.warn('[sandbox] could not apply the fallback git author:', err)
  }

  applyParallelismDefaults(out)
  return out
}

/**
 * Build-parallelism defaults derived from FICUS_BOX_CPUS (written by
 * box-provision.sh into ~/.ficus/host.env as half the host's cores, matching the
 * slice's CPUQuota). Without these, one box's `cargo test` spawns a rustc per
 * core and pins the whole machine host. Applied last and only where nothing
 * (source env or caller overrides) already set a value, so explicit choices
 * always win. Ignored when FICUS_BOX_CPUS is absent or not a positive integer.
 */
function applyParallelismDefaults(out: Record<string, string>): void {
  const raw = out.FICUS_BOX_CPUS
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) return
  const defaults: Record<string, string> = {
    CARGO_BUILD_JOBS: raw,
    MAKEFLAGS: `-j${raw}`,
    GOMAXPROCS: raw,
    CMAKE_BUILD_PARALLEL_LEVEL: raw,
  }
  for (const [key, value] of Object.entries(defaults)) {
    if (out[key] === undefined) out[key] = value
  }
}
