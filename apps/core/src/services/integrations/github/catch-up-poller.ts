import type { EventPollingCapability, EventPollingSignal, RuntimeConnection, VerifiedIngressEvent } from '../types'
import { synthetic, webhookComment, webhookIssue, type GitHubPollingFetch } from './event-poller'

/** Reads back what happened in a repository while its webhook deliveries may have been lost. */
export interface GitHubCatchUpConfig {
  kind: 'webhook-catch-up'
  owner: string
  repo: string
  since: string
}

type Native = Record<string, any>
const API_BASE = 'https://api.github.com'
const MAX_PAGES = 3
const MAX_ISSUES = 10

const after = (value: unknown, since: string) => typeof value === 'string' && Date.parse(value) > Date.parse(since)

/**
 * The part of a gap that no watched pull request shows: pull requests that were opened (which is how a
 * work stream learns of its own), requested reviews (which start work) and comments on issues.
 * At most 20 requests, and usually 4. Everything already received is dropped later (webhook-catch-up.ts).
 */
export class GitHubCatchUpPoller implements EventPollingCapability<GitHubCatchUpConfig> {
  constructor(
    private readonly credential: (connection: RuntimeConnection<GitHubCatchUpConfig>) => Promise<string | undefined>,
    private readonly request: GitHubPollingFetch = fetch
  ) {}

  async poll(
    connection: RuntimeConnection<GitHubCatchUpConfig>,
    _cursor: Readonly<Record<string, unknown>> | null,
    signal?: EventPollingSignal
  ) {
    const token = await this.credential(connection)
    if (!token) throw new Error(`GitHub credential unavailable for squad ${connection.squadId}`)
    const { owner, repo, since } = connection.configuration
    const root = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
    let budgetUnitsConsumed = 0
    const get = async (path: string) => {
      signal?.reserveRequest()
      budgetUnitsConsumed++
      const response = await this.request(`${API_BASE}${path}`, {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'x-github-api-version': '2022-11-28',
        },
        signal,
      })
      if (!response.ok) throw new Error(`GitHub catch-up request failed (${response.status}) for ${path}`)
      return {
        body: (await response.json()) as unknown,
        hasNext: /<[^>]+>;\s*rel="next"/.test(response.headers.get('link') ?? ''),
      }
    }
    /** Newest first, until a page reaches the start of the gap. */
    const list = async (path: string, clock: string) => {
      const items: Native[] = []
      for (let page = 1; page <= MAX_PAGES; page++) {
        const { body, hasNext } = await get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
        if (!Array.isArray(body)) throw new Error(`Invalid GitHub catch-up page for ${path}`)
        items.push(...body.filter((item) => after(item?.[clock], since)))
        if (!hasNext || body.some((item) => !after(item?.[clock], since))) break
      }
      return items
    }

    const repository = (await get(root)).body as Native
    const events: VerifiedIngressEvent[] = []
    const pulls = await list(`${root}/pulls?state=open&sort=updated&direction=desc`, 'updated_at')
    for (const pull of pulls.filter((item) => after(item.created_at, since)))
      events.push(
        synthetic(
          'pull_request',
          { action: 'opened', number: pull.number, pull_request: pull, repository, sender: pull.user },
          { id: pull.id }
        )
      )

    const open = new Map(pulls.map((pull) => [pull.number, pull]))
    const activity = await list(`${root}/issues/events`, 'created_at')
    for (const item of activity.reverse()) {
      const pull = item.event === 'review_requested' ? open.get(item.issue?.number) : undefined
      if (!pull) continue
      const reviewer = item.requested_reviewer
      const team = item.requested_team
      // A request that was withdrawn or answered since then asks for nothing any more.
      const pending = reviewer
        ? pull.requested_reviewers?.some((candidate: Native) => candidate?.id === reviewer.id)
        : team && pull.requested_teams?.some((candidate: Native) => candidate?.id === team.id)
      if (!pending) continue
      events.push(
        synthetic(
          'pull_request',
          {
            action: 'review_requested',
            number: pull.number,
            // The pull request is today's; its clock is the request's, as in the webhook.
            pull_request: { ...pull, updated_at: item.created_at },
            repository,
            sender: item.actor,
            ...(reviewer ? { requested_reviewer: reviewer } : { requested_team: team }),
          },
          { id: item.id }
        )
      )
    }

    const comments = (
      await list(`${root}/issues/comments?sort=updated&direction=desc&since=${encodeURIComponent(since)}`, 'updated_at')
    )
      // Conversation comments on pull requests are read with their pull request.
      .filter((comment) => /\/issues\/\d+#/.test(String(comment.html_url)))
      .reverse()
    const issues = new Map<number, Native>()
    for (const raw of comments) {
      const number = Number(/\/issues\/(\d+)#/.exec(raw.html_url)?.[1])
      if (!issues.has(number)) {
        if (issues.size >= MAX_ISSUES) continue
        issues.set(number, webhookIssue((await get(`${root}/issues/${number}`)).body as Native))
      }
      const comment = webhookComment(raw)
      events.push(
        synthetic(
          'issue_comment',
          {
            action: after(raw.created_at, since) ? 'created' : 'edited',
            issue: issues.get(number),
            comment,
            repository,
            sender: comment.user,
          },
          { id: raw.id, updatedAt: raw.updated_at }
        )
      )
    }
    return { events, nextCursor: { since }, suggestedIntervalMs: 60_000, budgetUnitsConsumed }
  }
}
