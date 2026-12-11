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

/**
 * The repository's refs, config and attributes belong to the agent that works in it. Anything that
 * could change what git reports for a commit without changing the commit is switched off here:
 * replace refs and grafts never apply, on every git call in this module (env reaches the `sh -c`
 * scripts too).
 *
 * Reading the empty graft file makes git print a "grafts is deprecated" hint on stderr, and the
 * squad runtimes (vm, k8s) return stderr in the same output as stdout, so the hint would follow
 * every SHA and diff read here. It is switched off at command-line scope, which the repository's
 * config cannot override.
 */
const PINNED_ENV = {
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_GRAFT_FILE: '/dev/null',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'advice.graftFileDeprecated',
  GIT_CONFIG_VALUE_0: 'false',
}
/** `exec` with the pinned environment added to every call. */
export function pinnedGitExec(exec: RepositoryExec): RepositoryExec {
  return (args, options) => exec(args, { ...options, env: { ...options?.env, ...PINNED_ENV } })
}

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

/**
 * The one commit a git command printed. The squad runtimes return stderr with stdout, so a hint or
 * warning git prints may come with it: only a whole line that is a full SHA counts, and only when
 * there is exactly one.
 */
function printedCommit(out: string): string | undefined {
  const commits = out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => SHA.test(line))
  return commits.length === 1 ? commits[0] : undefined
}

/** The commit `ref` names in `dir`, or why none was read: the exec's error, when it failed. */
async function readCommit(
  exec: RepositoryExec,
  dir: string,
  ref: string,
  signal?: AbortSignal
): Promise<{ commit?: string; error?: unknown }> {
  try {
    return {
      commit: printedCommit(
        await exec(['git', '-C', dir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { signal })
      ),
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return { error }
  }
}

async function revParse(exec: RepositoryExec, dir: string, ref: string, signal?: AbortSignal) {
  return (await readCommit(exec, dir, ref, signal)).commit
}

/** One place {@link readReviewHead} looked that gave no commit, with the exec's error if it failed. */
export interface ReviewHeadMiss {
  place: 'branch' | 'worktree'
  error?: unknown
}

/**
 * {@link resolveReviewHead}, also saying why no head was read: for each place it looked, whether
 * the command failed (a missing ref, or a runtime that dropped it) and with what error.
 */
export async function readReviewHead(
  exec: RepositoryExec,
  target: Pick<StreamGitTarget, 'repository' | 'branch' | 'worktree'>,
  signal?: AbortSignal
): Promise<{ head?: string; misses: ReviewHeadMiss[] }> {
  exec = pinnedGitExec(exec)
  const misses: ReviewHeadMiss[] = []
  if (target.repository && target.branch) {
    const read = await readCommit(exec, target.repository, `refs/heads/${target.branch}`, signal)
    if (read.commit) return { head: read.commit, misses }
    misses.push({ place: 'branch', ...(read.error !== undefined ? { error: read.error } : {}) })
  }
  if (target.worktree) {
    const read = await readCommit(exec, target.worktree, 'HEAD', signal)
    if (read.commit) return { head: read.commit, misses }
    misses.push({ place: 'worktree', ...(read.error !== undefined ? { error: read.error } : {}) })
  }
  return { misses }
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
  return (await readReviewHead(exec, target, signal)).head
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
  exec = pinnedGitExec(exec)
  let baseRef = `refs/heads/${target.baseBranch}`
  if (target.baseSource === 'remote') {
    const remoteRef = `refs/remotes/${target.remote ?? 'origin'}/${target.baseBranch}`
    if (await revParse(exec, repo, remoteRef, signal)) baseRef = remoteRef
  }
  let mergeBase: string | undefined
  try {
    mergeBase = printedCommit(await exec(['git', '-C', repo, 'merge-base', head, baseRef], { signal }))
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
const GIT = [
  '--no-pager',
  '--no-replace-objects',
  '--literal-pathspecs',
  '-c',
  'core.quotepath=off',
  '-c',
  'core.bigFileThreshold=2g',
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.mnemonicPrefix=false',
  '-c',
  'diff.relative=false',
  '-c',
  'diff.ignoreSubmodules=none',
]
// Pinned on the command line too, because repository config could otherwise hide a gitlink, limit
// the diff to a subdirectory or rename the prefixes the parser and the screen rely on.
const DIFF = [
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-relative',
  '--ignore-submodules=none',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '-M',
]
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
  /** The old and new blob, all zeros when the side does not exist. */
  blobs: [string, string]
}

/** Parse `git diff --raw -z`, dropping a trailing record cut by the listing cap. */
function parseRaw(output: string): RawEntry[] {
  const parts = output.split('\0')
  const entries: RawEntry[] = []
  let i = 0
  while (i < parts.length) {
    const header = parts[i]
    if (!header?.startsWith(':')) break
    const [oldMode, newMode, oldBlob, newBlob, code] = header.slice(1).split(' ')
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
      blobs: [oldBlob ?? '', newBlob ?? ''],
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
    // The path is everything after the second tab: a path may itself start with a tab.
    const record = parts[i]!
    const first = record.indexOf('\t')
    const second = first < 0 ? -1 : record.indexOf('\t', first + 1)
    if (second < 0) break
    const added = record.slice(0, first)
    const deleted = record.slice(first + 1, second)
    const path = record.slice(second + 1)
    // A rename or copy has nothing after the second tab; the old and new path follow.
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

/** Added and removed lines of a unified patch, ignoring its file headers. */
function countPatchLines(patch: string) {
  let additions = 0
  let deletions = 0
  let inHunk = false
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) inHunk = true
    else if (!inHunk) continue
    else if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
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
  const pinned = pinnedGitExec(exec)
  const run: RepositoryExec = (args, execOptions) => Promise.race([pinned(args, { ...execOptions, signal }), aborted])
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
    // git's stderr is dropped in every read that is parsed: the vm and k8s runtimes return it in the
    // same output, and a warning such as "exhaustive rename detection was skipped" (a low
    // diff.renameLimit in the repository's config, or a large diff) would otherwise break the parse.
    const capped = (args: string[], cap: number) =>
      run(['sh', '-c', `${shellArgs(args)} 2>/dev/null | head -c ${cap}`, 'ficus-review-changes'])
    const quiet = (args: string[]) => run(['sh', '-c', `${shellArgs(args)} 2>/dev/null`, 'ficus-review-changes'])
    const range = [base.commit, head]
    const [raw, numstat, shortstat] = await Promise.all([
      capped([...git, 'diff', ...DIFF, '--raw', '-z', '--abbrev=40', ...range], LISTING_CAP_BYTES),
      capped([...git, 'diff', ...DIFF, '--numstat', '-z', ...range], LISTING_CAP_BYTES),
      quiet([...git, 'diff', ...DIFF, '--shortstat', ...range]),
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
          : // A path git printed in an encoding other than UTF-8 cannot be passed back to git intact.
            entry.path.includes('\uFFFD') || entry.previousPath?.includes('\uFFFD')
            ? 'unreadable'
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
    const forceText = await textMarkedBinary(repo, files, entries)
    const patches = await readPatches(git, range, files, forceText)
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
  /**
   * Files git reported as binary although neither side has a NUL byte in its first 8000 bytes, git's
   * own test: repository attributes (`-diff`) or `core.bigFileThreshold` made git skip their text.
   * Their patch is read with `--text`, so the reviewer sees what the commit contains.
   */
  async function textMarkedBinary(repo: string, files: ReviewChangesFile[], entries: RawEntry[]): Promise<Set<number>> {
    const candidates = files.flatMap((file, index) => (file.patch === 'binary' ? [index] : []))
    const forced = new Set<number>()
    if (!candidates.length) return forced
    const blobs = candidates.flatMap((index) => entries[index]!.blobs)
    const script =
      'repo=$1; shift\n' +
      'for blob in "$@"; do\n' +
      '  case "$blob" in *[!0]*) n=$(git -C "$repo" --no-replace-objects cat-file blob "$blob" 2>/dev/null | head -c 8000 | tr -dc \'\\000\' | wc -c);;\n' +
      '    *) n=0;; esac\n' +
      '  [ "$n" -gt 0 ] && printf 1 || printf 0\n' +
      'done'
    const flags = (await run(['sh', '-c', script, 'ficus-review-changes', repo, ...blobs])).trim()
    if (flags.length !== blobs.length) return forced
    candidates.forEach((index, position) => {
      if (flags[position * 2] === '0' && flags[position * 2 + 1] === '0') {
        forced.add(index)
        files[index]!.patch = 'included'
      }
    })
    return forced
  }

  async function readPatches(git: string[], range: string[], files: ReviewChangesFile[], forceText: Set<number>) {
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
      // Each file's patch is base64 on its own line. A patch may contain any byte, a NUL included (git
      // decides "binary" from the first 8000 bytes only), so no byte inside it can be a separator.
      const script =
        'repo=$1; base=$2; head=$3; cap=$4; shift 4\n' +
        'while [ "$#" -gt 2 ]; do text=$1; old=$2; new=$3; shift 3\n' +
        `  if [ -n "$old" ]; then git -C "$repo" ${GIT.join(' ')} diff ${DIFF.join(' ')} $text -U3 "$base" "$head" -- "$old" "$new" 2>/dev/null | head -c "$cap" | base64 | tr -d '\\n'\n` +
        `  else git -C "$repo" ${GIT.join(' ')} diff ${DIFF.join(' ')} $text -U3 "$base" "$head" -- "$new" 2>/dev/null | head -c "$cap" | base64 | tr -d '\\n'; fi\n` +
        "  printf '\\n'\n" +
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
        ...batch.flatMap(({ file, index }) => [
          forceText.has(index) ? '--text' : '',
          file.previousPath ?? '',
          file.path,
        ]),
      ])
      const lines = output.split('\n')
      // One line per file and a final newline: anything else means the output cannot be matched to
      // the files with certainty, so nothing from this batch is shown.
      if (
        lines.length !== batch.length + 1 ||
        lines.at(-1) !== '' ||
        lines.some((line) => /[^A-Za-z0-9+/=]/.test(line))
      )
        throw new Unavailable('git-error')
      batch.forEach(({ file, index }, position) => {
        const raw = Buffer.from(lines[position]!, 'base64')
        const patch = raw.toString('utf8')
        const bytes = raw.byteLength
        if (forceText.has(index) && bytes && bytes <= limits.maxFilePatchBytes) {
          // Counted here: numstat reported this file as binary.
          const counted = countPatchLines(patch)
          file.additions = counted.additions
          file.deletions = counted.deletions
          if (counted.additions + counted.deletions > limits.maxFileChangedLines) {
            file.patch = 'too-large'
            return
          }
        }
        // Counted lines but no patch text: git could not show this file, which is not "no change".
        if (!bytes) file.patch = 'unreadable'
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
