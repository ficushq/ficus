import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs'

type Dict = Record<string, unknown>
export const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
export const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const record = (value: unknown): value is Dict =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
export const exact = (value: unknown, keys: string[]): value is Dict =>
  record(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))

function check(test: unknown): asserts test {
  if (!test) throw new Error('Invalid reviewed bundle')
}

// Canonicalize JSON values for exact, structural matches; this is not an evaluator of tool arguments.
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (!record(value)) return JSON.stringify(value)
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(',')}}`
}

export function readSmallFile(path: string, max: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    check(stat.isFile() && stat.size <= max)
    const bytes = Buffer.alloc(max + 1)
    let length = 0
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null)
      if (count === 0) break
      length += count
    }
    check(length <= max)
    return bytes.subarray(0, length)
  } finally {
    closeSync(fd)
  }
}

export function offlineGit(repo: string) {
  return (...args: string[]) =>
    execFileSync('git', ['--no-replace-objects', '-C', repo, ...args], {
      // No inherited Ficus credentials, Git overrides, credential helpers or network commands.
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
      maxBuffer: 4096,
    }).trim()
}

export function verifyGitProvenance(
  bundle: { baseline: string; candidate: string; harness: string; candidateRef: string },
  repo: string
) {
  const git = offlineGit(repo)
  try {
    check(git('config', '--local', '--get-all', 'remote.origin.url') === 'https://github.com/ficushq/ficus.git')
    for (const commit of [bundle.baseline, bundle.candidate, bundle.harness])
      check(git('cat-file', '-t', commit) === 'commit')
    git('merge-base', '--is-ancestor', bundle.baseline, 'refs/remotes/origin/main')
    check(git('rev-parse', '--verify', `${bundle.candidateRef}^{commit}`) === bundle.candidate)
    git('merge-base', '--is-ancestor', bundle.baseline, bundle.candidate)
    // The adapter must come from reviewed main or the exact reviewed candidate, never a third feature ref.
    git('merge-base', '--is-ancestor', bundle.harness, bundle.candidate)
    if (bundle.harness !== bundle.candidate)
      git('merge-base', '--is-ancestor', bundle.harness, 'refs/remotes/origin/main')
  } catch {
    throw new Error('Reviewed Git provenance check failed')
  }
}
