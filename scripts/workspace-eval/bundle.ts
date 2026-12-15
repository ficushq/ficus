import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs'

export const MAX_BUNDLE_BYTES = 1024 * 1024
export const TIERS = {
  fast: { model: 'claude-sonnet-5-5', effort: 'medium' },
  standard: { model: 'claude-opus-5-5', effort: 'medium' },
} as const
export type Tier = keyof typeof TIERS
export const variants = ['baseline', 'candidate'] as const
export type Variant = (typeof variants)[number]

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

const bounded = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && min <= value && value <= max
const string = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max
const label = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(value)
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
function items<T>(value: unknown, max: number, parse: (row: unknown) => T): T[] {
  check(Array.isArray(value) && value.length <= max)
  return value.map(parse)
}

function unique(values: readonly string[]) {
  check(new Set(values).size === values.length)
}

function parseTool(value: unknown) {
  check(exact(value, ['name', 'description', 'input_schema']))
  const { name, description, input_schema } = value
  check(label(name) && string(description, 4000) && record(input_schema) && input_schema.type === 'object')
  return { name, description, input_schema }
}

function parseVariant(value: unknown) {
  check(exact(value, ['system', 'user', 'tools']))
  const { system, user } = value
  check(string(system, 90000) && string(user, 18000))
  const tools = items(value.tools, 32, parseTool)
  unique(tools.map((tool) => tool.name))
  return { system, user, tools }
}

function parseFixture(value: unknown) {
  check(exact(value, ['id', 'tool', 'input', 'reply']))
  const { id, tool, input, reply } = value
  check(label(id) && label(tool) && record(input) && string(reply, 8000))
  return { id, tool, input, reply }
}

function parseCase(value: unknown) {
  check(exact(value, ['id', 'must', 'maxTurns', 'variants', 'fixtures', 'expected']))
  const { id, must, maxTurns } = value
  check(label(id) && typeof must === 'boolean' && bounded(maxTurns, 1, 8) && exact(value.variants, [...variants]))
  const prompts = { baseline: parseVariant(value.variants.baseline), candidate: parseVariant(value.variants.candidate) }
  const fixtures = items(value.fixtures, 32, parseFixture)
  unique(fixtures.map((fixture) => fixture.id))
  // Matching is insensitive to object key order. Ambiguous responder data is rejected at startup.
  const signatures = fixtures.map((fixture) => `${fixture.tool}:${canonical(fixture.input)}`)
  unique(signatures)
  check(
    fixtures.every(({ tool }) => variants.some((variant) => prompts[variant].tools.some(({ name }) => name === tool)))
  )
  const expected = items(value.expected, 16, (event) => {
    check(label(event) && fixtures.some((fixture) => fixture.id === event))
    return event
  })
  check(expected.length > 0 && expected.length <= maxTurns * 8)
  return { id, must, maxTurns, prompts, fixtures, expected }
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

export function parseBundle(value: unknown) {
  check(
    exact(value, [
      'version',
      'id',
      'baseline',
      'candidate',
      'candidateRef',
      'harness',
      'tiers',
      'repeats',
      'budget',
      'cases',
    ])
  )
  const { version, id, baseline, candidate, candidateRef, harness, repeats, budget } = value
  check(version === 1 && label(id) && sha(baseline) && sha(candidate) && baseline !== candidate && sha(harness))
  check(
    string(candidateRef, 100) &&
      /^refs\/remotes\/origin\/(?:main|work\/[a-z0-9-]+)$/.test(candidateRef) &&
      bounded(repeats, 1, 3) &&
      exact(budget, ['requests', 'outputTokensPerRequest', 'deadlineMs'])
  )
  const { requests, outputTokensPerRequest, deadlineMs } = budget
  check(bounded(requests, 1, 96) && bounded(outputTokensPerRequest, 1, 4096) && bounded(deadlineMs, 100, 600_000))
  const tiers = items(value.tiers, 2, (tier) => {
    check(typeof tier === 'string' && Object.hasOwn(TIERS, tier))
    return tier as Tier
  })
  unique(tiers)
  const cases = items(value.cases, 12, parseCase)
  unique(cases.map((scenario) => scenario.id))
  check(tiers.length > 0 && cases.length > 0 && tiers.length * cases.length * repeats * 2 <= requests)
  return {
    id,
    baseline,
    candidate,
    candidateRef,
    harness,
    repeats,
    tiers,
    cases,
    budget: { requests, outputTokensPerRequest, deadlineMs },
  }
}
export type Bundle = ReturnType<typeof parseBundle>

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

/** Locally pinned review inputs. No fetch, checkout or import from either variant at runtime. */
export function loadReviewedBundle(path: string, pin: string, repo: string): Bundle {
  const bytes = readSmallFile(path, MAX_BUNDLE_BYTES)
  check(isDigest(pin) && digest(bytes) === pin)
  const bundle = parseBundle(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  verifyGitProvenance(bundle, repo)
  return bundle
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
  bundle: Pick<Bundle, 'baseline' | 'candidate' | 'harness' | 'candidateRef'>,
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
