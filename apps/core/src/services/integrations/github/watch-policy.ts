import {
  effectiveSquadEventRules,
  deliveryPullRequests,
  resolveCodeHostReference,
  resolveTrackedResources,
  integrationValueAt,
  type IntegrationSubscription,
} from '@ficus/shared'
import type { EventPollingWatch } from '../event-polling-runner'
import type { GitHubPrPollingConfig } from './event-poller'
import { prChecksResourceKey, type GitHubPrChecksConfig } from './pr-checks'
import type { GitHubCatchUpConfig } from './catch-up-poller'
import { CHECKS_OUTPUT } from './feedback-status'
import { isRepositoryPattern } from './repository-enumeration'
import type { GitHubWebhookGap } from './webhook-gap'

/**
 * Alternate two kinds of watches. A tick polls only the first few that are due, so with either kind
 * listed last a busy squad would starve it: both now carry events that agents wait for.
 */
function interleave(first: EventPollingWatch[], second: EventPollingWatch[]): EventPollingWatch[] {
  return Array.from({ length: Math.max(first.length, second.length) }, (_, index) => [
    first[index],
    second[index],
  ]).flatMap((pair) => pair.filter((watch): watch is EventPollingWatch => !!watch))
}

export interface GitHubPrReference {
  owner: string
  repo: string
  number: number
}

const PR_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/([1-9][0-9]*)\/?$/i

export function findGitHubPrUrl(value: unknown): GitHubPrReference | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const metadata = value as Record<string, unknown>
    if (metadata.codeHost !== undefined) {
      const reference = resolveCodeHostReference(metadata)
      if (
        reference?.integration !== 'github' ||
        !reference.changeRequest ||
        !/^[\w.-]+\/[\w.-]+$/.test(reference.repository)
      )
        return null
      const [owner, repo] = reference.repository.split('/')
      return { owner, repo, number: reference.changeRequest.number }
    }
    const github =
      metadata.github && typeof metadata.github === 'object' ? (metadata.github as Record<string, unknown>) : null
    const pr = github?.pr && typeof github.pr === 'object' ? (github.pr as Record<string, unknown>) : null
    if (
      typeof github?.repo === 'string' &&
      typeof pr?.number === 'number' &&
      Number.isSafeInteger(pr.number) &&
      pr.number > 0
    ) {
      const [owner, repo, extra] = github.repo.trim().split('/')
      if (owner && repo && !extra) return { owner, repo, number: pr.number }
    }
  }

  // Watch discovery retains the pre-existing recursive URL contract for legacy
  // work streams. Activity attribution deliberately does not use this fallback.
  const pending: unknown[] = [value]
  const seen = new Set<object>()
  for (let visited = 0; pending.length > 0 && visited < 1_000; visited++) {
    const candidate = pending.shift()
    if (typeof candidate === 'string') {
      const match = PR_URL.exec(candidate.trim())
      if (match) return { owner: match[1], repo: match[2], number: Number(match[3]) }
      continue
    }
    if (!candidate || typeof candidate !== 'object' || seen.has(candidate)) continue
    seen.add(candidate)
    pending.push(...(Array.isArray(candidate) ? candidate : Object.values(candidate as Record<string, unknown>)))
  }
  return null
}

export interface WorkStreamCandidate {
  deliveryPresentation?: boolean
  /** Observe the checks on every pull request this stream follows, for its CI notices. */
  watchChecks?: boolean
  squadId: string
  status: 'active' | 'queued' | 'done' | 'canceled' | string
  metadata: unknown
  subscriptions?: readonly IntegrationSubscription[]
}

export interface GitHubPrWatchPolicyOptions {
  resolveConnection: (
    squadId: string,
    connectionId?: string
  ) => Promise<{ id: string; materialRevision?: string } | undefined>
  listWorkStreams: () => Promise<readonly WorkStreamCandidate[]>
  listSquads?: () => Promise<readonly { id: string; metadata: unknown }[]>
  lastRealDeliveries: (provider: string, repos: readonly string[]) => Promise<Map<string, Date>>
  /**
   * Latest hosted-relay delivery per `connectionId:owner/repo` (lowercase). A relay delivery is live
   * webhook evidence for the connection that received it, exactly like a direct webhook row.
   */
  lastRelayDeliveries?: (pairs: readonly { connectionId: string; repository: string }[]) => Promise<Map<string, Date>>
  /**
   * Resolves wildcard repository selectors (`owner/*`) to the exact repositories
   * the connection can see — see GitHubRepositoryExpander. Without it, wildcard
   * selectors establish no watches (they still match events that arrive).
   */
  expandRepositories?: (connectionId: string, selectors: readonly string[]) => Promise<string[]>
  /** A period whose direct webhook deliveries may have been lost, read back once per resource. */
  gap?: Pick<GitHubWebhookGap, 'current' | 'isDone' | 'settle'>
  /** Repositories the squads follow in any way, for the part of a gap no known pull request shows. */
  listRepositoryInterests?: () => Promise<readonly { squadId: string; connectionId: string; repository: string }[]>
  realDeliveryLookbackDays?: number
  now?: () => Date
}

/** Runner policy: discover PR-linked work streams and suppress repos with live webhooks. */
export class GitHubPrWatchPolicy {
  readonly #options: GitHubPrWatchPolicyOptions
  constructor(options: GitHubPrWatchPolicyOptions) {
    this.#options = options
  }

  async listWatches(): Promise<EventPollingWatch[]> {
    const candidates = await this.#options.listWorkStreams()
    const now = this.#options.now?.() ?? new Date()
    const cutoff = new Date(now.getTime() - (this.#options.realDeliveryLookbackDays ?? 7) * 86_400_000)
    const drafts = new Map<string, EventPollingWatch>()

    const connections = new Map<string, Promise<{ id: string; materialRevision?: string } | undefined>>()
    const resolve = (squadId: string, connectionId?: string) => {
      const key = JSON.stringify([squadId, connectionId ?? null])
      let pending = connections.get(key)
      if (!pending) {
        pending = this.#options.resolveConnection(squadId, connectionId)
        connections.set(key, pending)
      }
      return pending
    }
    const checksWatches = new Map<string, EventPollingWatch>()
    const repositoryWatches = new Map<string, EventPollingWatch>()
    const watchRepositoryEvents = (squadId: string, connectionId: string, repository: string) => {
      const [owner, repo] = repository.toLowerCase().split('/')
      const key = `${squadId}:${connectionId}:${owner}/${repo}:issue-events`
      repositoryWatches.set(key, {
        providerKey: 'github',
        resourceKey: key,
        active: true,
        connection: {
          id: connectionId,
          squadId,
          providerKey: 'github',
          adapterVersion: 1,
          configuration: { kind: 'issue-events', owner, repo },
        },
      })
    }
    const watchRepositoryInterest = async (squadId: string, repository: unknown, connectionId?: string) => {
      if (typeof repository !== 'string') return
      if (isRepositoryPattern(repository)) {
        // A pattern is only as wide as the connection's own visibility, and the
        // expander fails closed (see GitHubRepositoryExpander) — so this never
        // guesses a scope the credential cannot see.
        if (!this.#options.expandRepositories) return
        const connection = await resolve(squadId, connectionId)
        if (!connection) return
        for (const expanded of await this.#options.expandRepositories(connection.id, [repository]))
          watchRepositoryEvents(squadId, connection.id, expanded)
        return
      }
      if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) return
      const connection = await resolve(squadId, connectionId)
      if (!connection) return
      watchRepositoryEvents(squadId, connection.id, repository)
    }

    for (const stream of candidates) {
      if (stream.status === 'done' || stream.status === 'canceled') continue
      /** The stream is completion-ready and waits for this pull request. */
      const waitsFor = (repository: string, number: number) =>
        stream.deliveryPresentation === true &&
        deliveryPullRequests(stream.metadata).some(
          (resource) =>
            resource.integration === 'github' &&
            resource.repository.toLowerCase() === repository.toLowerCase() &&
            resource.number === number
        )
      // Webhooks name one workflow run at a time, so checks are observed even where webhooks are live.
      const watchChecks = async (repository: string, number: number, connectionId?: string) => {
        if (!stream.watchChecks) return
        const connection = await resolve(stream.squadId, connectionId)
        if (!connection?.materialRevision) return
        const [owner, repo] = repository.toLowerCase().split('/')
        const key = prChecksResourceKey(stream.squadId, connection.id, `${owner}/${repo}`, number)
        const configuration: GitHubPrChecksConfig = {
          kind: 'pr-checks',
          owner: owner!,
          repo: repo!,
          number,
          connectionRevision: connection.materialRevision,
          // Several streams can follow one pull request; one that waits for it is enough.
          ...(waitsFor(repository, number) ||
          (checksWatches.get(key)?.connection.configuration as GitHubPrChecksConfig | undefined)?.delivery
            ? { delivery: true as const }
            : {}),
        }
        checksWatches.set(key, {
          providerKey: 'github',
          resourceKey: key,
          active: true,
          connection: {
            id: connection.id,
            squadId: stream.squadId,
            providerKey: 'github',
            adapterVersion: 1,
            configuration,
          },
        })
      }
      const refs: (GitHubPrReference & { connectionId?: string })[] = []
      const legacy = findGitHubPrUrl(stream.metadata)
      if (legacy) {
        const metadata = stream.metadata as { codeHost?: unknown; github?: { connectionId?: unknown } } | null
        const github = metadata?.codeHost !== undefined ? resolveCodeHostReference(metadata) : metadata?.github
        refs.push({
          ...legacy,
          connectionId: typeof github?.connectionId === 'string' ? github.connectionId : undefined,
        })
      }
      for (const resource of resolveTrackedResources(stream.metadata)) {
        if (resource.integration !== 'github' || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(resource.repository))
          continue
        if (resource.kind === 'pull_request') {
          const [owner, repo] = resource.repository.split('/')
          refs.push({ owner: owner!, repo: repo!, number: resource.number, connectionId: resource.connectionId })
          await watchChecks(resource.repository, resource.number, resource.connectionId)
        } else if (resource.kind === 'issue')
          await watchRepositoryInterest(stream.squadId, resource.repository, resource.connectionId)
      }
      for (const subscription of stream.subscriptions ?? []) {
        if (subscription.source.integration !== 'github') continue
        const binding = (field: string) => {
          const match = subscription.match[field]
          return match && ('value' in match ? match.value : integrationValueAt(stream.metadata, match.streamMetadata))
        }
        const repository = binding('repository')
        // Security alerts are webhook-only; never reinterpret their bindings as PR/issue interest.
        if (subscription.source.output === 'dependabot_alert.updated') continue
        if (['issue.assigned', 'issue.unassigned', 'issue.updated'].includes(subscription.source.output)) {
          await watchRepositoryInterest(stream.squadId, repository, subscription.source.connectionId)
          continue
        }
        const number = binding('pullRequest.number')
        if (
          typeof repository !== 'string' ||
          !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository) ||
          typeof number !== 'number' ||
          !Number.isSafeInteger(number) ||
          number <= 0
        )
          continue
        const [owner, repo] = repository.split('/')
        refs.push({ owner, repo, number, connectionId: subscription.source.connectionId })
        if (subscription.source.output === CHECKS_OUTPUT)
          await watchChecks(repository, number, subscription.source.connectionId)
      }
      for (const pr of refs) {
        const connection = await resolve(stream.squadId, pr.connectionId)
        if (!connection) continue
        const repoFullName = `${pr.owner}/${pr.repo}`.toLowerCase()
        const key = `${stream.squadId}:${connection.id}:${repoFullName}#${pr.number}`
        const presentation = waitsFor(repoFullName, pr.number)
        const existing = drafts.get(key)
        if (existing) {
          if (stream.status === 'active' || presentation) existing.active = true
          if (presentation) (existing.connection.configuration as GitHubPrPollingConfig).deliveryPresentation = true
          continue
        }
        const [owner, repo] = repoFullName.split('/')
        const configuration: GitHubPrPollingConfig = {
          owner,
          repo,
          number: pr.number,
          ...(presentation ? { deliveryPresentation: true } : {}),
        }
        drafts.set(key, {
          providerKey: 'github',
          resourceKey: `${stream.squadId}:${connection.id}:${repoFullName}#${pr.number}`,
          active: stream.status === 'active' || presentation,
          connection: {
            id: connection.id,
            squadId: stream.squadId,
            providerKey: 'github',
            adapterVersion: 1,
            configuration,
          },
        })
      }
    }

    // Trigger bindings declare repository interest before any stream exists.
    // Exact bindings need no lookup; wildcard bindings are expanded against the
    // selected connection's own visible repositories, never guessed.
    for (const squad of (await this.#options.listSquads?.()) ?? []) {
      const metadata = squad.metadata as {
        integrationTriggers?: IntegrationSubscription[]
        github?: { repo?: unknown }[]
      } | null
      if (Array.isArray(metadata?.github))
        for (const binding of metadata.github) await watchRepositoryInterest(squad.id, binding?.repo)
      for (const rule of effectiveSquadEventRules(metadata, 'github')) {
        if (
          !rule.enabled ||
          rule.action.type === 'ignore' ||
          !['issue.assigned', 'issue.unassigned', 'issue.updated'].includes(rule.source.output)
        )
          continue
        const repository = rule.filters.repository || rule.match?.repository?.value
        if (repository) await watchRepositoryInterest(squad.id, repository, rule.source.connectionId)
        else if (rule.filters.squadRouting && Array.isArray(metadata?.github))
          for (const binding of metadata.github)
            await watchRepositoryInterest(squad.id, binding?.repo, rule.source.connectionId)
      }
    }

    const repositories = [
      ...new Set(
        [...drafts.values()].map((watch) => {
          const config = watch.connection.configuration as GitHubPrPollingConfig
          return `${config.owner}/${config.repo}`
        })
      ),
    ]
    const gap = await this.#options.gap?.current()
    const interests = gap ? ((await this.#options.listRepositoryInterests?.()) ?? []) : []
    if (repositories.length === 0 && interests.length === 0) {
      if (gap) this.#options.gap!.settle(gap.round, 0)
      return interleave([...repositoryWatches.values()], [...checksWatches.values()])
    }
    const deliveries = await this.#options.lastRealDeliveries('github', [
      ...new Set([...repositories, ...interests.map((interest) => interest.repository.toLowerCase())]),
    ])
    // Only repositories whose webhooks reached this instance directly when the gap began. The hosted
    // relay keeps its deliveries until they are acknowledged, and polled repositories have cursors.
    const lostDeliveries = (repository: string) => {
      const direct = deliveries.get(repository)
      return !!gap && !!direct && direct.getTime() > Date.parse(gap.since) - (now.getTime() - cutoff.getTime())
    }
    const catchUpWatches = new Map<string, EventPollingWatch>()
    for (const { squadId, connectionId, repository } of interests) {
      const [owner, repo] = repository.toLowerCase().split('/')
      const key = `${squadId}:${connectionId}:${owner}/${repo}:webhook-catch-up`
      if (!lostDeliveries(`${owner}/${repo}`) || this.#options.gap!.isDone(key)) continue
      const configuration: GitHubCatchUpConfig = {
        kind: 'webhook-catch-up',
        owner: owner!,
        repo: repo!,
        since: gap!.since,
      }
      catchUpWatches.set(key, {
        providerKey: 'github',
        resourceKey: key,
        active: true,
        catchUpRound: gap!.round,
        connection: { id: connectionId, squadId, providerKey: 'github', adapterVersion: 1, configuration },
      })
    }
    const relayed =
      (await this.#options.lastRelayDeliveries?.(
        [...drafts.values()].map((watch) => {
          const config = watch.connection.configuration as GitHubPrPollingConfig
          return { connectionId: watch.connection.id, repository: `${config.owner}/${config.repo}` }
        })
      )) ?? new Map<string, Date>()
    const pullRequestWatches = [...drafts.values()].filter((watch) => {
      const config = watch.connection.configuration as GitHubPrPollingConfig
      if (lostDeliveries(`${config.owner}/${config.repo}`) && !this.#options.gap!.isDone(watch.resourceKey)) {
        config.catchUpSince = gap!.since
        watch.catchUpRound = gap!.round
        return true
      }
      const direct = deliveries.get(`${config.owner}/${config.repo}`)
      const relay = relayed.get(`${watch.connection.id}:${config.owner}/${config.repo}`)
      // Either transport proves events arrive live; the newer one is the replay baseline.
      const deliveredAt = direct && relay ? (direct > relay ? direct : relay) : (direct ?? relay)
      if (deliveredAt) config.lastVerifiedWebhookDeliveryAt = deliveredAt.toISOString()
      return config.deliveryPresentation === true || !deliveredAt || deliveredAt < cutoff
    })
    if (gap)
      this.#options.gap!.settle(
        gap.round,
        catchUpWatches.size + pullRequestWatches.filter((watch) => watch.catchUpRound !== undefined).length
      )
    const events = [...catchUpWatches.values(), ...repositoryWatches.values(), ...pullRequestWatches]
    return interleave(events, [...checksWatches.values()])
  }
}
