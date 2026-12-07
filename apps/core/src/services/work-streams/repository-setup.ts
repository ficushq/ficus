import { posix as path } from 'node:path'
import { remoteIsClearlyNotGitHub, type CreateWorkStreamInput, type WorktreeOwnership } from '@ficus/shared'
import type { CreatePhase, WorkStreamCreateTimer } from './create-timing'

export class RepositorySetupError extends Error {}

export type RepositorySetupInput = Pick<
  CreateWorkStreamInput,
  'repository' | 'gitRemote' | 'worktree' | 'branch' | 'baseBranch' | 'baseSource'
>
/** Runs a command in the squad runtime. `signal` stops it (see SandboxExecOptions). */
export type RepositoryExec = (
  args: string[],
  options?: { env?: Record<string, string>; signal?: AbortSignal }
) => Promise<string>
/** The squad's authorized GitHub credential, or undefined when none is assigned. */
export type ResolveGitHubToken = () => Promise<string | undefined>

/** Internal only: precondition for a repair opened from a verified GitHub base. */
export type VerifiedGitHubBase = { repository: string; connectionId: string; baseSha: string }

export type { WorktreeOwnership } from '@ficus/shared'

type RecordOwnership = (ownership: WorktreeOwnership) => unknown

/** Read only by the one-off helper below; its name, never its value, is in argv. */
export const GITHUB_FETCH_TOKEN_ENV = 'FICUS_REPOSITORY_SETUP_GITHUB_TOKEN'

/**
 * Git config for a single fetch that answers only github.com HTTPS credential
 * requests from {@link GITHUB_FETCH_TOKEN_ENV}. The empty values first clear
 * every helper inherited from system/global/repo config (and the squad shell's
 * `git` wrapper), so no other helper can `store` the credential.
 */
export const githubFetchCredentialConfig = [
  '-c',
  'credential.helper=',
  '-c',
  'credential.https://github.com.helper=',
  '-c',
  `credential.https://github.com.helper=!f() { if [ "$1" = get ]; then printf 'username=x-access-token\\npassword=%s\\n' "$${GITHUB_FETCH_TOKEN_ENV}"; fi; }; f`,
] as const

/**
 * Delete `refs/heads/<branch>` only if it is still at `base`, in one box command.
 * `git branch -D` refuses a branch checked out in any worktree; plumbing such as
 * `update-ref -d` would not. Prints one word: deleted, moved, missing or in-use.
 */
export const DELETE_CREATED_BRANCH = [
  'repo=$1; branch=$2; base=$3',
  'head=$(git -C "$repo" rev-parse --verify --quiet "refs/heads/$branch^{commit}") || { echo missing; exit 0; }',
  '[ "$head" = "$base" ] || { echo moved; exit 0; }',
  'if git -C "$repo" branch -D "$branch" >/dev/null 2>&1; then echo deleted; else echo in-use; fi',
].join('\n')

/** Recognize resource identity, never credentials or an account selection. */
export function codeHostFromRemote(remote: string): { integration: string; repository: string } | undefined {
  const match =
    /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
      remote
    )
  return match ? { integration: 'github', repository: match[1] } : undefined
}

/**
 * Fetch one remote branch into a private ref, through the squad's authorized
 * credential when the remote is GitHub over HTTPS. The token travels only in
 * the command's environment: never in argv, logs or metadata. Errors from Git
 * can carry credential-bearing URLs, so callers must not surface them.
 */
export async function fetchRemoteBranchToRef(
  exec: RepositoryExec,
  input: {
    repo: string
    remote: string
    /** The URL fetch will contact (`git remote get-url`, insteadOf applied). */
    fetchUrl: string
    branch: string
    ref: string
    resolveGitHubToken?: ResolveGitHubToken
  }
): Promise<void> {
  // Never prompt: a server-side fetch has no terminal to answer one.
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' }
  let credentialConfig: readonly string[] = []
  // Private GitHub repos need the squad's authorized credential; the
  // helper is scoped to github.com HTTPS and to this one command.
  if (codeHostFromRemote(input.fetchUrl)?.integration === 'github' && input.fetchUrl.startsWith('https://')) {
    const token = await input.resolveGitHubToken?.()
    if (token !== undefined) {
      if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('Unusable GitHub credential')
      env[GITHUB_FETCH_TOKEN_ENV] = token
      credentialConfig = githubFetchCredentialConfig
    }
  }
  await exec(
    [
      'git',
      '-C',
      input.repo,
      ...credentialConfig,
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--no-write-fetch-head',
      '--refmap=',
      input.remote,
      `+refs/heads/${input.branch}:${input.ref}`,
    ],
    { env }
  )
}

/** Runs Git in the squad runtime, not on the API host's potentially unrelated filesystem. */
export async function prepareRepository(
  exec: RepositoryExec,
  workspace: string,
  input: RepositorySetupInput,
  key: string,
  metadata: Record<string, unknown>,
  recordOwnership?: RecordOwnership,
  validateTarget?: (target: string, repository: string) => unknown,
  resolveGitHubToken?: ResolveGitHubToken,
  verifiedGitHubBase?: VerifiedGitHubBase
): Promise<Record<string, unknown>> {
  const physical = (dir: string) => exec(['sh', '-c', 'cd -- "$1" && pwd -P', 'ficus-worktree', dir])
  const root = (await physical(workspace)).trim()
  const inside = (value: string) => value === root || value.startsWith(`${root}/`)
  const requestedRepo = path.resolve(root, input.repository!)
  if (!inside(requestedRepo)) throw new Error('Repository must be inside the squad workspace')
  const repo = (await physical(requestedRepo)).trim()
  if (!inside(repo)) throw new Error('Repository resolves outside the squad workspace')
  const git = (...args: string[]) => exec(['git', '-C', repo, ...args]).then((out) => out.trim())
  if ((await git('rev-parse', '--show-toplevel')) !== repo)
    throw new Error('Repository must point to a Git checkout root')
  const common = (await physical(await git('rev-parse', '--path-format=absolute', '--git-common-dir'))).trim()
  if (!inside(common)) throw new Error('Repository Git storage resolves outside the squad workspace')
  const remote = input.gitRemote ?? 'origin'
  if (!/^[\w][\w.-]*$/.test(remote)) throw new Error('Invalid Git remote name')
  // A repository with no remote, or without the selected one, has nothing to fetch a base from:
  // it uses a local base automatically. An explicit request for a remote base is still refused.
  const remoteExists = (await git('remote')).split('\n').includes(remote)
  if (!remoteExists && input.baseSource === 'remote')
    throw new Error(`Git remote '${remote}' does not exist; omit baseSource to use a local base`)
  let detected: { integration: string; repository: string } | undefined
  let fetchUrl = ''
  let remotes0 = ''
  if (remoteExists) {
    const remotes = (await git('remote', 'get-url', '--push', '--all', remote)).split('\n')
    if (remotes.length !== 1) throw new Error('Choose a Git remote with exactly one push URL')
    remotes0 = remotes[0]!
    detected = codeHostFromRemote(remotes0)
    // get-url applies insteadOf rewrites, so this is the URL fetch will contact.
    fetchUrl = await git('remote', 'get-url', remote)
    const fetchIdentity = codeHostFromRemote(fetchUrl)
    if (detected && fetchIdentity && detected.repository.toLowerCase() !== fetchIdentity.repository.toLowerCase())
      throw new Error('Remote fetch and push repositories differ; select a remote targeting one repository')
  }
  if (verifiedGitHubBase) {
    const fetchUrls = (await git('remote', 'get-url', '--all', remote)).split('\n')
    if (
      input.baseSource !== 'remote' ||
      fetchUrls.length !== 1 ||
      fetchUrls[0] !== fetchUrl ||
      !fetchUrl.startsWith('https://github.com/') ||
      codeHostFromRemote(fetchUrl)?.repository.toLowerCase() !== verifiedGitHubBase.repository ||
      detected?.repository.toLowerCase() !== verifiedGitHubBase.repository
    )
      throw new Error('The repair checkout must fetch and push only the verified GitHub repository')
  }
  const explicit = metadata.codeHost as { integration?: string; repository?: string } | undefined
  if (
    explicit &&
    detected &&
    (explicit.integration !== detected.integration ||
      explicit.repository?.toLowerCase() !== detected.repository.toLowerCase())
  ) {
    throw new Error('Code-host metadata does not match the selected Git remote')
  }
  const baseSource = input.baseSource ?? (remoteExists ? 'remote' : 'local')
  if (baseSource === 'local' && !input.baseBranch && remoteExists)
    throw new Error('Local base requires an explicit baseBranch')
  let base = input.baseBranch
  if (!base && !remoteExists) base = await localDefaultBase(git)
  if (!base) {
    try {
      const head = await git('symbolic-ref', `refs/remotes/${remote}/HEAD`)
      base = head.slice(`refs/remotes/${remote}/`.length)
    } catch {
      throw new Error('Remote default branch is unknown; provide baseBranch / --base-branch')
    }
  }
  await git('check-ref-format', `refs/heads/${base}`)
  const branch = input.branch ?? `work/${key}`
  await git('check-ref-format', '--branch', branch)
  if (branch === base || branch.startsWith('-')) throw new Error('Worktree branch must differ from the base branch')
  // When the workspace root is itself the repository (often the user's own working copy), Ficus's
  // .ficus directory sits inside it. Keep it out of commits and status through the repository's
  // local exclude file, never the tracked .gitignore, and put default worktrees there.
  const workspaceIsRepository = repo === root
  if (workspaceIsRepository) await excludeFromRepository(exec, repo, FICUS_DIRECTORY)
  const requestedTarget = path.resolve(
    root,
    input.worktree ?? (workspaceIsRepository ? `${FICUS_DIRECTORY}/worktrees/${key}` : `worktrees/${key}`)
  )
  if (!inside(requestedTarget) || requestedTarget === root)
    throw new Error('Worktree must be inside the squad workspace')
  const pathExists = async (value: string) =>
    (await exec(['sh', '-c', 'if [ -e "$1" ] || [ -L "$1" ]; then printf yes; fi', 'ficus-worktree', value])) === 'yes'
  // Canonicalize the closest existing ancestor before creating any parent dirs.
  let ancestor = path.dirname(requestedTarget)
  const missing: string[] = []
  while (!(await pathExists(ancestor))) {
    if (!inside(ancestor) || ancestor === root) throw new Error('Worktree parent is unavailable')
    missing.unshift(path.basename(ancestor))
    ancestor = path.dirname(ancestor)
  }
  const physicalAncestor = (await physical(ancestor)).trim()
  if (!inside(physicalAncestor)) throw new Error('Worktree parent resolves outside the squad workspace')
  const parent = path.join(physicalAncestor, ...missing)
  const target = path.join(parent, path.basename(requestedTarget))
  await validateTarget?.(target, repo)
  if (target === repo || target === common || target.startsWith(`${common}/`))
    throw new Error('Worktree must be separate from the source checkout and its Git storage')
  if (target.startsWith(`${repo}/`)) {
    try {
      await git('check-ignore', '-q', '--', target)
    } catch {
      throw new Error(
        'A worktree inside the repository must be Git-ignored; choose an ignored directory or a sibling path'
      )
    }
  }
  let provisionedBase: { baseCommit: string; baseSource: 'remote' | 'local' } | undefined
  if (missing.length) await exec(['mkdir', '-p', parent])
  // Test existence without treating an invalid checkout as permission to replace it.
  const exists = await pathExists(target)
  if (exists) {
    if (verifiedGitHubBase) throw new Error('A verified repair needs a new worktree')
    if ((await physical(target)).trim() !== target) throw new Error('Worktree path must not be a symlink')
    const at = (...args: string[]) => exec(['git', '-C', target, ...args]).then((out) => out.trim())
    if (
      (await at('rev-parse', '--show-toplevel')) !== target ||
      (await at('rev-parse', '--path-format=absolute', '--git-common-dir')) !== common ||
      (await at('symbolic-ref', '--short', 'HEAD')) !== branch
    ) {
      throw new Error('Existing worktree must belong to this repository and requested branch')
    }
  } else {
    // Never reset a pre-existing branch or overwrite another checkout.
    let branchExists = false
    try {
      await git('show-ref', '--verify', `refs/heads/${branch}`)
      branchExists = true
    } catch {
      /* New branch. */
    }
    if (verifiedGitHubBase && branchExists) throw new Error('A verified repair needs a new branch')
    // A private ref isolates this fetch from concurrent fetches (including FETCH_HEAD).
    // Keep it alive until add finishes, and pass the resolved OID, never a mutable ref.
    const fetchedRef = `refs/ficus/provisioning/${crypto.randomUUID()}`
    try {
      if (!branchExists) {
        let baseCommit: string
        if (baseSource === 'local') {
          baseCommit = await git('rev-parse', '--verify', `refs/heads/${base}^{commit}`)
        } else {
          try {
            await fetchRemoteBranchToRef(exec, {
              repo,
              remote: verifiedGitHubBase ? fetchUrl : remote,
              fetchUrl,
              branch: base,
              ref: fetchedRef,
              resolveGitHubToken: verifiedGitHubBase
                ? async () => {
                    const token = await resolveGitHubToken?.()
                    if (!token) throw new Error('The verified GitHub connection is no longer available')
                    return token
                  }
                : resolveGitHubToken,
            })
            baseCommit = await git('rev-parse', '--verify', `${fetchedRef}^{commit}`)
          } catch {
            // Git/transport errors can contain credential-bearing URLs. Do not expose
            // those diagnostics or substitute a cached/local ref on any failure.
            throw new Error(
              'Could not refresh Git base from the selected remote. Check squad-authorized Git access and baseBranch; use baseSource=local only for a deliberate local base.'
            )
          }
        }
        if (verifiedGitHubBase && baseCommit !== verifiedGitHubBase.baseSha)
          throw new Error('The remote base moved since review; a fresh batch review is required')
        provisionedBase = { baseCommit, baseSource }
      }
      await git(
        'worktree',
        'add',
        ...(branchExists ? [] : ['-b', branch]),
        '--',
        target,
        branchExists ? branch : provisionedBase!.baseCommit
      )
    } finally {
      if (!branchExists && baseSource === 'remote') await git('update-ref', '-d', fetchedRef)
    }
    try {
      if (recordOwnership) {
        const gitDirectory = (
          await physical((await exec(['git', '-C', target, 'rev-parse', '--path-format=absolute', '--git-dir'])).trim())
        ).trim()
        if (gitDirectory === common || !gitDirectory.startsWith(`${common}/worktrees/`))
          throw new Error('Created worktree has unexpected Git storage; ownership not recorded')
        const directoryIdentity = (
          await exec([
            'bun',
            '-e',
            'const s = require("node:fs").lstatSync(process.argv[1], {bigint:true}); if (!s.isDirectory() || s.isSymbolicLink()) process.exit(1); console.log(`${s.dev}:${s.ino}`)',
            target,
          ])
        ).trim()
        if (!/^\d+:\d+$/.test(directoryIdentity)) throw new Error('Could not identify created worktree')
        await recordOwnership({
          workspace: root,
          repository: repo,
          commonDirectory: common,
          gitDirectory,
          worktree: target,
          directoryIdentity,
          branch,
          // The base the worktree was set up against: local merge verifies against this, not editable metadata.
          baseBranch: base,
          ...provisionedBase,
        })
      }
    } catch (error) {
      // No receipt was recorded, so nothing would ever clean up what this call just made. Like
      // create-rollback.ts, only the stream-unique default path is removed: a caller-chosen path
      // may have been adopted by a repeat of the same create. Best effort, and never instead of
      // the setup's own error.
      if (!input.worktree) {
        try {
          // Without --force: a tree that somehow gained changes is kept.
          await git('worktree', 'remove', '--', target)
          if (!branchExists && provisionedBase)
            await exec([
              'sh',
              '-c',
              DELETE_CREATED_BRANCH,
              'ficus-setup-undo',
              repo,
              branch,
              provisionedBase.baseCommit,
            ])
        } catch {
          /* Left in place; the setup error below says what failed. */
        }
      }
      throw error
    }
  }
  const priorGit = (metadata.git as Record<string, unknown> | undefined) ?? {}
  const { baseCommit: _baseCommit, baseSource: _baseSource, ...priorBindings } = priorGit
  // Only retain provenance when reattaching the same binding, never attribute an
  // existing branch to a fresh base it was not created from.
  const sameBinding = priorGit.repository === repo && priorGit.worktree === target && priorGit.branch === branch
  const {
    remote: _priorRemote,
    remoteCodeHost: _priorRemoteCodeHost,
    ...withoutRemote
  } = sameBinding ? priorGit : priorBindings
  return {
    ...metadata,
    ...(!explicit && detected ? { codeHost: detected } : {}),
    git: {
      // A repository without the remote records none: nothing may push or verify against it.
      ...withoutRemote,
      repository: repo,
      ...(remoteExists ? { remote } : {}),
      // Recorded only for a remote that is clearly not a code host, so GitHub metadata is unchanged.
      ...(remoteExists && !detected && remoteIsClearlyNotGitHub(remotes0) ? { remoteCodeHost: 'none' } : {}),
      worktree: target,
      branch,
      baseBranch: base,
      ...provisionedBase,
    },
  }
}

/** The workspace directory Ficus owns (squad environment, scripts, and default worktrees). */
export const FICUS_DIRECTORY = '.ficus'

/**
 * The base for a repository without a remote: the source checkout's current branch, or else its
 * default branch (init.defaultBranch, then main, then master), whichever has a commit.
 */
async function localDefaultBase(git: (...args: string[]) => Promise<string>): Promise<string> {
  const hasCommit = async (branch: string) => {
    try {
      await git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`)
      return true
    } catch {
      return false
    }
  }
  let current: string | undefined
  try {
    current = (await git('symbolic-ref', '--quiet', '--short', 'HEAD')) || undefined
  } catch {
    current = undefined // Detached HEAD: fall back to the default branch.
  }
  if (current && (await hasCommit(current))) return current
  let configured: string | undefined
  try {
    configured = (await git('config', '--get', 'init.defaultBranch')) || undefined
  } catch {
    configured = undefined
  }
  for (const candidate of [configured, 'main', 'master'])
    if (candidate && (await hasCommit(candidate))) return candidate
  throw new Error(
    current
      ? `The repository has no remote and its current branch '${current}' has no commits yet; commit first or provide baseBranch / --base-branch`
      : 'The repository has no remote and no local default branch with commits; provide baseBranch / --base-branch'
  )
}

/**
 * Add `/<entry>/` to the repository's local exclude file (.git/info/exclude), once. Local to this
 * clone, never committed, and never the tracked .gitignore.
 */
export async function excludeFromRepository(exec: RepositoryExec, repo: string, entry: string): Promise<void> {
  const file = (
    await exec(['git', '-C', repo, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'])
  ).trim()
  await exec([
    'sh',
    '-c',
    'f=$1; line=$2; mkdir -p -- "$(dirname -- "$f")" && touch -- "$f" && { grep -qxF -- "$line" "$f" || { if [ -s "$f" ] && [ "$(tail -c 1 -- "$f")" != "" ]; then printf "\\n" >> "$f"; fi; printf "%s\\n" "$line" >> "$f"; }; }',
    'ficus-exclude',
    file,
    `/${entry}/`,
  ])
}

/** Which create phase a repository-setup command belongs to (see create-timing.ts). */
export function repositoryCommandPhase(args: string[]): CreatePhase {
  if (args[0] !== 'git') return 'repository-exec'
  // Skip `-C <dir>` and `-c <config>` pairs to find the subcommand.
  let index = 1
  while (args[index] === '-C' || args[index] === '-c') index += 2
  if (args[index] === 'fetch') return 'repository-fetch'
  if (args[index] === 'worktree' && args[index + 1] === 'add') return 'repository-worktree-add'
  return 'repository-exec'
}

export async function setupWorkStreamRepository(
  squadId: string,
  input: RepositorySetupInput,
  key: string,
  metadata: Record<string, unknown>,
  recordOwnership?: RecordOwnership,
  options: { timing?: WorkStreamCreateTimer; verifiedGitHubBase?: VerifiedGitHubBase } = {}
) {
  const { ensureSquadSandboxForCommands } = await import('../sandbox/squad-sandbox-fast-path')
  const { getSandboxManager } = await import('../sandbox/factory')
  const { Squad } = await import('../../entities/Squad')
  const timing = options.timing
  // A tracked, healthy squad box skips the full ensure; anything else still runs it.
  const check = timing
    ? await timing.time('sandbox-ensure', () => ensureSquadSandboxForCommands(squadId))
    : await ensureSquadSandboxForCommands(squadId)
  timing?.note('sandbox', check.reason ? `${check.path}:${check.reason}` : check.path)
  const workspace = check.workspacePath
  const manager = getSandboxManager()
  const sandboxId = Squad.getSandboxId(squadId)
  const exec: RepositoryExec = async (args, execOptions) =>
    (await manager.exec(sandboxId, args, execOptions)).toString()
  try {
    return await prepareRepository(
      timing ? (args, execOptions) => timing.time(repositoryCommandPhase(args), () => exec(args, execOptions)) : exec,
      workspace,
      input,
      key,
      metadata,
      recordOwnership,
      async (target, repository) => {
        const { assertRepositoryTargetAvailable } = await import('./worktree-cleanup-store')
        await assertRepositoryTargetAvailable(squadId, key, target, repository)
      },
      // Same authority as agent shells' `ficus integration exec github --squad`:
      // the squad's default live, validated GitHub assignment, nothing wider.
      async () => {
        const { resolveGitHubConnection } = await import('../integrations/github/resolve-connection')
        return (await resolveGitHubConnection(squadId, options.verifiedGitHubBase?.connectionId))?.credential
          .accessToken
      },
      options.verifiedGitHubBase
    )
  } catch (error) {
    throw new RepositorySetupError(`Repository setup failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
