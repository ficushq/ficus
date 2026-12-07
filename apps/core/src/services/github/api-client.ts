import { resolveGitHubConnection, resolveInstanceGitHubConnection } from '../integrations/github/resolve-connection'

export type GitHubActivitySource = { source: GitHubTokenSource; squadId?: never } | { squadId: string; source?: never }

export type GitHubTokenSource = { kind: 'squad'; squadId: string } | { kind: 'connection'; connectionId: string }

const GITHUB_API_BASE = 'https://api.github.com'

export interface GitHubIssueApiLabel {
  name?: string | null
}

/** Provider-native identity: the numeric `id` (not the editable login) is what trust binds to. */
export interface GitHubIssueApiUser {
  id?: number
  login?: string | null
  type?: string
}

export interface GitHubIssueApiItem {
  id?: number
  number: number
  title: string
  body?: string | null
  html_url: string
  state: string
  labels?: GitHubIssueApiLabel[]
  user?: GitHubIssueApiUser | null
  updated_at: string
  created_at?: string
  pull_request?: unknown
}

export interface GitHubIssueApiComment {
  id?: number
  body?: string | null
  html_url?: string
  user?: GitHubIssueApiUser | null
  created_at: string
  updated_at: string
}

const MAX_REDIRECTS = 3

/**
 * Thrown by `githubApiGet(..., { distinguishUnavailable: true })` when GitHub could not answer:
 * no usable token, a network error or timeout, 401, 429, a rate-limited 403, 5xx, or any other
 * response that is not an explicit denial. Callers that settle on a denial must retry on this.
 */
export class GitHubApiUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`github_api_unavailable:${reason}`)
    this.name = 'GitHubApiUnavailableError'
  }
}

/** GitHub signals both primary and secondary rate limits on 403 through these headers. */
function isRateLimited(res: Response) {
  return res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')
}

/**
 * One read-only GraphQL query through the squad's assigned GitHub connection.
 *
 * Returns `data`, or null for an explicit denial (404, a 403 that is not a rate limit) or a response
 * carrying GraphQL errors (for example a node the token cannot see). Every other failure (no usable
 * token, network, 401, 429, a rate-limited 403, 5xx, an unreadable body) throws
 * {@link GitHubApiUnavailableError} so the caller can retry later instead of deciding.
 *
 * With `allowPartial`, a response that carries GraphQL errors alongside `data` returns that partial
 * `data` (for example one aliased repository that does not exist comes back null while the others
 * are kept). Rate limiting still throws. Off by default: other callers decide on all-or-nothing reads.
 */
export async function githubApiGraphql<T>(
  query: string,
  variables: Record<string, unknown>,
  source: string | GitHubTokenSource,
  connectionId?: string,
  options: { allowPartial?: boolean; signal?: AbortSignal } = {}
): Promise<T | null> {
  options.signal?.throwIfAborted()
  const resolved =
    typeof source === 'string'
      ? await resolveGitHubConnection(source, connectionId)
      : source.kind === 'squad'
        ? await resolveGitHubConnection(source.squadId, connectionId)
        : await resolveInstanceGitHubConnection(source.connectionId)
  const token = resolved?.credential.accessToken
  options.signal?.throwIfAborted()
  if (!token) throw new GitHubApiUnavailableError('no_token')
  let res: Response
  try {
    res = await fetch(`${GITHUB_API_BASE}/graphql`, {
      method: 'POST',
      redirect: 'error',
      signal: options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
    })
  } catch {
    options.signal?.throwIfAborted()
    throw new GitHubApiUnavailableError('network')
  }
  if (res.status === 404 || (res.status === 403 && !isRateLimited(res))) return null
  if (!res.ok) throw new GitHubApiUnavailableError(`http_${res.status}`)
  let body: { data?: T | null; errors?: Array<{ type?: string }> }
  try {
    body = (await res.json()) as typeof body
  } catch {
    options.signal?.throwIfAborted()
    throw new GitHubApiUnavailableError('invalid_body')
  }
  options.signal?.throwIfAborted()
  if (body.errors?.some((error) => error?.type === 'RATE_LIMITED')) throw new GitHubApiUnavailableError('rate_limited')
  if (!body.data) return null
  if (body.errors?.length && !options.allowPartial) return null
  return body.data
}

/**
 * GET an assigned GitHub API path. Returns null when the read fails.
 *
 * With `distinguishUnavailable`, null means only an explicit denial from GitHub under a usable
 * token (404, 410, a 403 that is not a rate limit, or a redirect it will not follow); every other
 * failure throws {@link GitHubApiUnavailableError} instead.
 * With `confirmedMissingOnly`, null is reserved for HTTP 404/410; authorization denials,
 * refused redirects and null success bodies throw rather than authorizing local deletion.
 */
export async function githubApiGet<T>(
  path: string,
  squadId: string,
  connectionId?: string,
  options: {
    distinguishUnavailable?: boolean
    confirmedMissingOnly?: boolean
    signal?: AbortSignal
    reconcileConnection?: boolean
  } = {}
): Promise<T | null> {
  const unavailable = (reason: string) => {
    if (options.distinguishUnavailable || options.confirmedMissingOnly) throw new GitHubApiUnavailableError(reason)
    return null
  }
  if (options.signal?.aborted) return unavailable('aborted')
  const connection =
    options.reconcileConnection === false
      ? await resolveGitHubConnection(squadId, connectionId, { reconcile: false })
      : await resolveGitHubConnection(squadId, connectionId)
  const token = connection?.credential.accessToken
  if (!token) return unavailable('no_token')
  let url = new URL(path, GITHUB_API_BASE)
  if (url.origin !== GITHUB_API_BASE) throw new Error('invalid_github_api_path')
  const timeout = AbortSignal.timeout(15_000)
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
  for (let redirects = 0; ; redirects++) {
    let res: Response
    try {
      res = await fetch(url, {
        redirect: 'manual',
        signal,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'x-github-api-version': '2022-11-28',
        },
      })
    } catch (error) {
      if (options.distinguishUnavailable) throw new GitHubApiUnavailableError('network')
      throw error
    }
    // A renamed or transferred repository answers its old path with a redirect to
    // /repositories/<id>/…. Follow it only within the API origin, so the token never leaves it.
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
    if (location) {
      const next = new URL(location, url)
      if (next.origin !== GITHUB_API_BASE || redirects >= MAX_REDIRECTS)
        return options.confirmedMissingOnly ? unavailable('redirect_unavailable') : null
      url = next
      continue
    }
    if (res.status === 404 || res.status === 410) return null
    if (res.status === 403 && !isRateLimited(res) && !options.confirmedMissingOnly) return null
    if (!res.ok) return unavailable(`http_${res.status}`)
    try {
      const body = (await res.json()) as T
      if (body === null && options.confirmedMissingOnly) return unavailable('invalid_body')
      return body
    } catch (error) {
      if (options.distinguishUnavailable) throw new GitHubApiUnavailableError('invalid_body')
      throw error
    }
  }
}
