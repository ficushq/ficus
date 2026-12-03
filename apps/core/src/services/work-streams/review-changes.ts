import {
  REVIEW_CHANGES_LIMITS,
  type ReviewChangesFile,
  type ReviewChangesFileStatus,
  type ReviewChangesLimits,
  type ReviewChangesUnavailableReason,
} from '@ficus/shared'
import type { RepositoryExec } from './repository-setup'

/**
 * The repository a stream's changes are read from. With an ownership receipt every field comes from
 * the receipt Ficus recorded at setup and editable metadata is never consulted; without one (a
 * stream set up by hand) from `metadata.git`, which is validated to resolve inside the squad
 * workspace before use. This is the same target the local merge proof verifies at finish.
 */
export interface StreamGitTarget {
  source: 'receipt' | 'metadata'
  repository?: string
  baseBranch?: string
  branch?: string
  worktree?: string
  /** The commit the stream's branch was created from, when setup created it. */
  baseCommit?: string
  baseSource?: 'remote' | 'local'
  /** The remote setup selected, for a base taken from a remote-tracking branch. */
  remote?: string
}

/** A target that names a repository and a base branch, so changes can be computed for it. */
export type CompleteStreamGitTarget = StreamGitTarget & { repository: string; baseBranch: string }

const SHA = /^[a-f0-9]{40}$/

export function isCompleteGitTarget(target: StreamGitTarget | undefined): target is CompleteStreamGitTarget {
  return !!target?.repository && !!target.baseBranch
}

/** The commit `git merge-base --is-ancestor` relation, or undefined when git could not tell. */
async function isAncestor(exec: RepositoryExec, repo: string, ancestor: string, of: string, signal?: AbortSignal) {
  const status = (
    await exec(
      [
        'sh',
        '-c',
        'git -C "$1" merge-base --is-ancestor "$2" "$3" >/dev/null 2>&1; printf %s "$?"',
        'ficus-review-changes',
        repo,
        ancestor,
        of,
      ],
      { signal }
    )
  ).trim()
  return status === '0' ? true : status === '1' ? false : undefined
}

async function revParse(exec: RepositoryExec, dir: string, ref: string, signal?: AbortSignal) {
  try {
    const out = (
      await exec(['git', '-C', dir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { signal })
    ).trim()
    return SHA.test(out) ? out : undefined
  } catch (error) {
    if (signal?.aborted) throw error
    return undefined
  }
}

/**
 * The stream's head: its branch in the repository, or the worktree's HEAD when the branch ref is
 * gone. Undefined when neither can be read. The cheap call used for staleness and approval checks.
 */
export async function resolveReviewHead(
  exec: RepositoryExec,
  target: Pick<StreamGitTarget, 'repository' | 'branch' | 'worktree'>,
  signal?: AbortSignal
): Promise<string | undefined> {
  if (target.repository && target.branch) {
    const head = await revParse(exec, target.repository, `refs/heads/${target.branch}`, signal)
    if (head) return head
  }
  return target.worktree ? revParse(exec, target.worktree, 'HEAD', signal) : undefined
}

/**
 * Which commit the changes are compared with. The commit recorded at setup, moved forward to the
 * merge base only when the stream's branch has itself merged a newer base: comparing with the setup
 * commit would then show other people's merged work as this stream's changes.
 */
export async function chooseReviewBase(
  exec: RepositoryExec,
  repo: string,
  target: Pick<StreamGitTarget, 'baseBranch' | 'baseCommit' | 'baseSource' | 'remote'>,
  head: string,
  signal?: AbortSignal
): Promise<
  | { commit: string; source: 'setup' | 'merge-base'; headContainedInBase: boolean }
  | { commit?: undefined; headContainedInBase: boolean }
> {
  let baseRef = `refs/heads/${target.baseBranch}`
  if (target.baseSource === 'remote') {
    const remoteRef = `refs/remotes/${target.remote ?? 'origin'}/${target.baseBranch}`
    if (await revParse(exec, repo, remoteRef, signal)) baseRef = remoteRef
  }
  let mergeBase: string | undefined
  try {
    const out = (await exec(['git', '-C', repo, 'merge-base', head, baseRef], { signal })).trim()
    mergeBase = SHA.test(out) ? out : undefined
  } catch (error) {
    if (signal?.aborted) throw error
  }
  const recorded =
    target.baseCommit && (await isAncestor(exec, repo, target.baseCommit, head, signal)) === true
      ? target.baseCommit
      : undefined
  if (mergeBase === head)
    return recorded ? { commit: recorded, source: 'setup', headContainedInBase: true } : { headContainedInBase: true }
  if (recorded && mergeBase && mergeBase !== recorded && (await isAncestor(exec, repo, recorded, mergeBase, signal)))
    return { commit: mergeBase, source: 'merge-base', headContainedInBase: false }
  if (recorded) return { commit: recorded, source: 'setup', headContainedInBase: false }
  if (mergeBase) return { commit: mergeBase, source: 'merge-base', headContainedInBase: false }
  return { headContainedInBase: false }
}

export interface ComputedReviewChanges {
  status: 'ready' | 'unavailable'
  reason?: ReviewChangesUnavailableReason
  headCommit?: string
  baseCommit?: string
  baseSource?: 'setup' | 'merge-base'
  summary?: ReviewChangesSummary
  /** Patch text by index into `summary.files`. */
  patches?: Record<string, string>
}

export interface ReviewChangesSummary {
  totals: { files: number; additions: number; deletions: number }
  filesOmitted: number
  truncated: boolean
  headContainedInBase: boolean
  uncommittedPaths?: number
  files: ReviewChangesFile[]
}

/** Cap on each file listing read from the box; the rest is counted by shortstat. */
const LISTING_CAP_BYTES = 2 * 1024 * 1024
/** Path bytes passed to one patch exec, far below any argument-list limit. */
const PATH_ARGS_PER_EXEC = 128 * 1024
/** Files whose patches one exec reads, so a batch never buffers much more than the total cap. */
const FILES_PER_EXEC = 24
export const REVIEW_CHANGES_BUDGET_MS = 30_000

/**
 * Every git call disables external diff drivers and textconv filters: both come from repository
 * configuration and would run arbitrary programs or change what the reviewer is shown. Literal
 * pathspecs keep a path such as `:(glob)*` from being read as magic.
 */
const GIT = ['--no-pager', '--literal-pathspecs', '-c', 'core.quotepath=off', '-c', 'diff.noprefix=false']
const DIFF = ['--no-ext-diff', '--no-textconv', '--no-color', '-M']
const shellArgs = (args: string[]) => args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(' ')

const STATUS: Record<string, ReviewChangesFileStatus> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'type-changed',
}

interface RawEntry {
  status: ReviewChangesFileStatus
  path: string
  previousPath?: string
  submodule: boolean
}

/** Parse `git diff --raw -z`, dropping a trailing record cut by the listing cap. */
function parseRaw(output: string): RawEntry[] {
  const parts = output.split('\0')
  const entries: RawEntry[] = []
  let i = 0
  while (i < parts.length) {
    const header = parts[i]
    if (!header?.startsWith(':')) break
    const [oldMode, newMode, , , code] = header.slice(1).split(' ')
    const letter = code?.[0] ?? ''
    const pair = letter === 'R' || letter === 'C'
    const first = parts[i + 1]
    const second = pair ? parts[i + 2] : undefined
    // A record is complete only when the separator after its last path was read too.
    if (first === undefined || (pair && second === undefined) || i + (pair ? 3 : 2) >= parts.length) break
    entries.push({
      status: STATUS[letter] ?? 'modified',
      path: pair ? second! : first,
      ...(pair ? { previousPath: first } : {}),
      submodule: oldMode === '160000' || newMode === '160000',
    })
    i += pair ? 3 : 2
  }
  return entries
}

/** Parse `git diff --numstat -z`: one count pair per file, null for binary, in the --raw order. */
function parseNumstat(output: string): Array<{ additions: number | null; deletions: number | null }> {
  const parts = output.split('\0')
  const counts: Array<{ additions: number | null; deletions: number | null }> = []
  let i = 0
  while (i < parts.length - 1) {
    const [added, deleted, path] = parts[i]!.split('\t')
    if (added === undefined || deleted === undefined || path === undefined) break
    // A rename has an empty path field followed by the old and new path.
    const step = path === '' ? 3 : 1
    if (i + step >= parts.length) break
    counts.push({
      additions: added === '-' ? null : Number(added),
      deletions: deleted === '-' ? null : Number(deleted),
    })
    i += step
  }
  return counts
}

function parseShortstat(output: string) {
  const number = (pattern: RegExp) => Number(pattern.exec(output)?.[1] ?? 0)
  return {
    files: number(/(\d+) files? changed/),
    additions: number(/(\d+) insertions?\(\+\)/),
    deletions: number(/(\d+) deletions?\(-\)/),
  }
}

class Unavailable extends Error {
  constructor(
    readonly reason: ReviewChangesUnavailableReason,
    readonly headCommit?: string
  ) {
    super(reason)
  }
}

/**
 * Compute a stream's changes with git in the squad runtime, between the chosen base (see
 * {@link chooseReviewBase}) and the head. Pure of the database. Output is bounded inside the box,
 * large and binary files are summarized by their counts, and every omission is a typed value.
 * Never throws: a failure is an `unavailable` result with a reason, keeping the head when it was read.
 */
export async function computeReviewChanges(
  exec: RepositoryExec,
  target: CompleteStreamGitTarget,
  options: {
    /** The squad workspace root; the repository must resolve inside it. */
    workspace: string
    limits?: ReviewChangesLimits
    budgetMs?: number
    signal?: AbortSignal
  }
): Promise<ComputedReviewChanges> {
  const limits = options.limits ?? REVIEW_CHANGES_LIMITS
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error('Review changes budget exceeded')),
    options.budgetMs ?? REVIEW_CHANGES_BUDGET_MS
  )
  const onAbort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const signal = controller.signal
  // A command still running when the budget ends must not keep the computation waiting for it.
  const aborted = new Promise<never>((_, reject) =>
    signal.addEventListener('abort', () => reject(new Unavailable('timed-out')), { once: true })
  )
  aborted.catch(() => undefined)
  const run: RepositoryExec = (args, execOptions) => Promise.race([exec(args, { ...execOptions, signal }), aborted])
  let head: string | undefined
  try {
    return await compute()
  } catch (error) {
    if (signal.aborted) return { status: 'unavailable', reason: 'timed-out', ...(head ? { headCommit: head } : {}) }
    if (error instanceof Unavailable)
      return {
        status: 'unavailable',
        reason: error.reason,
        ...((error.headCommit ?? head) ? { headCommit: error.headCommit ?? head } : {}),
      }
    return { status: 'unavailable', reason: 'git-error', ...(head ? { headCommit: head } : {}) }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }

  async function compute(): Promise<ComputedReviewChanges> {
    const physical = async (dir: string) =>
      (await run(['sh', '-c', 'cd -- "$1" && pwd -P', 'ficus-review-changes', dir])).trim()
    const root = await physical(options.workspace)
    let repo: string
    try {
      repo = await physical(target.repository)
    } catch (error) {
      if (signal.aborted) throw error
      throw new Unavailable('repository-missing')
    }
    if (repo !== root && !repo.startsWith(`${root}/`)) throw new Unavailable('repository-missing')
    head = await resolveReviewHead(run, { ...target, repository: repo }, signal)
    if (!head) throw new Unavailable('branch-missing')
    const base = await chooseReviewBase(run, repo, target, head, signal)
    if (!base.commit) throw new Unavailable('base-missing', head)
    const git = ['git', '-C', repo, ...GIT]
    const capped = (args: string[], cap: number) =>
      run(['sh', '-c', `${shellArgs(args)} | head -c ${cap}`, 'ficus-review-changes'])
    const range = [base.commit, head]
    const [raw, numstat, shortstat] = await Promise.all([
      capped([...git, 'diff', ...DIFF, '--raw', '-z', '--abbrev=40', ...range], LISTING_CAP_BYTES),
      capped([...git, 'diff', ...DIFF, '--numstat', '-z', ...range], LISTING_CAP_BYTES),
      run([...git, 'diff', ...DIFF, '--shortstat', ...range]),
    ])
    const entries = parseRaw(raw)
    const counts = parseNumstat(numstat)
    const totals = parseShortstat(shortstat)
    const listed = Math.min(entries.length, counts.length, limits.maxFiles)
    const files: ReviewChangesFile[] = []
    for (let i = 0; i < listed; i++) {
      const entry = entries[i]!
      const { additions, deletions } = counts[i]!
      const changed = (additions ?? 0) + (deletions ?? 0)
      files.push({
        path: entry.path,
        ...(entry.previousPath !== undefined ? { previousPath: entry.previousPath } : {}),
        status: entry.status,
        additions,
        deletions,
        patch: entry.submodule
          ? 'submodule'
          : additions === null
            ? 'binary'
            : changed > limits.maxFileChangedLines
              ? 'too-large'
              : changed === 0
                ? 'no-content-change'
                : 'included',
      })
    }
    const filesOmitted = Math.max(0, totals.files - listed)
    const patches = await readPatches(git, range, files)
    let uncommittedPaths: number | undefined
    if (target.worktree) {
      try {
        const out = await run([
          'sh',
          '-c',
          'git -C "$1" -c core.fsmonitor=false status --porcelain 2>/dev/null | head -n 1000 | wc -l',
          'ficus-review-changes',
          target.worktree,
        ])
        const count = Number(out.trim())
        if (Number.isFinite(count)) uncommittedPaths = count
      } catch (error) {
        if (signal.aborted) throw error
      }
    }
    return {
      status: 'ready',
      headCommit: head,
      baseCommit: base.commit,
      baseSource: base.source,
      summary: {
        totals,
        filesOmitted,
        truncated: filesOmitted > 0 || files.some((file) => file.patch === 'over-limit'),
        headContainedInBase: base.headContainedInBase,
        ...(uncommittedPaths !== undefined ? { uncommittedPaths } : {}),
        files,
      },
      patches,
    }
  }

  /**
   * Patch text for the files still marked `included`, in list order. Each exec prints every file's
   * patch, cut one byte past the per-file cap, followed by a NUL: a text patch never contains one
   * (git treats such content as binary), so splitting on NUL matches outputs to files by position.
   */
  async function readPatches(git: string[], range: string[], files: ReviewChangesFile[]) {
    const patches: Record<string, string> = {}
    let total = 0
    const pending = files.map((file, index) => ({ file, index })).filter(({ file }) => file.patch === 'included')
    let cursor = 0
    while (cursor < pending.length) {
      if (total >= limits.maxTotalPatchBytes) break
      const batch: typeof pending = []
      let pathBytes = 0
      while (cursor < pending.length && batch.length < FILES_PER_EXEC) {
        const next = pending[cursor]!
        const bytes = Buffer.byteLength(next.file.path) + Buffer.byteLength(next.file.previousPath ?? '') + 2
        if (batch.length > 0 && pathBytes + bytes > PATH_ARGS_PER_EXEC) break
        batch.push(next)
        pathBytes += bytes
        cursor++
      }
      const script =
        'repo=$1; base=$2; head=$3; cap=$4; shift 4\n' +
        'while [ "$#" -gt 1 ]; do old=$1; new=$2; shift 2\n' +
        `  if [ -n "$old" ]; then git -C "$repo" ${GIT.join(' ')} diff ${DIFF.join(' ')} -U3 "$base" "$head" -- "$old" "$new" | head -c "$cap"\n` +
        `  else git -C "$repo" ${GIT.join(' ')} diff ${DIFF.join(' ')} -U3 "$base" "$head" -- "$new" | head -c "$cap"; fi\n` +
        "  printf '\\0'\n" +
        'done'
      const output = await run([
        'sh',
        '-c',
        script,
        'ficus-review-changes',
        git[2]!,
        range[0]!,
        range[1]!,
        String(limits.maxFilePatchBytes + 1),
        ...batch.flatMap(({ file }) => [file.previousPath ?? '', file.path]),
      ])
      const texts = output.split('\0')
      batch.forEach(({ file, index }, position) => {
        const patch = texts[position] ?? ''
        const bytes = Buffer.byteLength(patch)
        if (!patch) file.patch = 'no-content-change'
        else if (bytes > limits.maxFilePatchBytes) file.patch = 'too-large'
        else if (total + bytes > limits.maxTotalPatchBytes) {
          file.patch = 'over-limit'
          total = limits.maxTotalPatchBytes
        } else {
          patches[String(index)] = patch
          total += bytes
        }
      })
    }
    for (const { file } of pending.slice(cursor)) file.patch = 'over-limit'
    return patches
  }
}
