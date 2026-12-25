import { GitHubIssueEventPoller, type GitHubIssueEventPollingConfig } from './issue-event-poller'
import { githubOutputAdapter } from '../outputs/github'
import type { IntegrationProvider, RuntimeConnection } from '../types'
import { GitHubPrEventPoller, type GitHubPollingFetch, type GitHubPrPollingConfig } from './event-poller'
import { pollGitHubPrChecks, type GitHubPrChecksConfig } from './pr-checks'

export type GitHubPollingConfig = GitHubPrPollingConfig | GitHubIssueEventPollingConfig | GitHubPrChecksConfig

export type GitHubPollingCredentialResolver = (
  connection: RuntimeConnection<GitHubPollingConfig>
) => Promise<string | undefined>

export class GitHubPollingProvider implements IntegrationProvider<GitHubPollingConfig> {
  readonly key = 'github'
  readonly outputs = githubOutputAdapter
  readonly adapterVersion = 1
  readonly capabilities: IntegrationProvider<GitHubPollingConfig>['capabilities']

  constructor(resolveCredential: GitHubPollingCredentialResolver, fetchImpl?: GitHubPollingFetch) {
    const pr = new GitHubPrEventPoller({ resolveCredential, fetch: fetchImpl })
    const issues = new GitHubIssueEventPoller(resolveCredential, fetchImpl)
    this.capabilities = {
      event_polling: {
        poll: async (connection, cursor, signal) => {
          // Validate at the capability boundary too, before any credential/API access.
          const configuration = this.parseConfig(connection.configuration)
          const parsed = { ...connection, configuration }
          if ('kind' in configuration && configuration.kind === 'pr-checks')
            return pollGitHubPrChecks(
              { ...connection, configuration },
              await resolveCredential(parsed),
              fetchImpl ?? fetch,
              signal,
              cursor
            )
          return 'kind' in configuration
            ? issues.poll(parsed as RuntimeConnection<GitHubIssueEventPollingConfig>, cursor, signal)
            : pr.poll(parsed as RuntimeConnection<GitHubPrPollingConfig>, cursor, signal)
        },
      },
    }
  }

  parseConfig(value: unknown): GitHubPollingConfig {
    const issueConfig = value as Partial<GitHubIssueEventPollingConfig> | null
    if (issueConfig?.kind === 'issue-events') {
      if (
        typeof issueConfig.owner !== 'string' ||
        !/^[a-zA-Z0-9_.-]+$/.test(issueConfig.owner) ||
        typeof issueConfig.repo !== 'string' ||
        !/^[a-zA-Z0-9_.-]+$/.test(issueConfig.repo)
      )
        throw new Error('Invalid GitHub polling configuration')
      return { kind: issueConfig.kind, owner: issueConfig.owner, repo: issueConfig.repo }
    }
    const checks = value as Partial<GitHubPrChecksConfig> | null
    if (checks?.kind === 'pr-checks') {
      const { owner, repo, number, connectionRevision } = checks
      if (
        typeof owner !== 'string' ||
        !/^[\w.-]+$/.test(owner) ||
        typeof repo !== 'string' ||
        !/^[\w.-]+$/.test(repo) ||
        typeof number !== 'number' ||
        !Number.isSafeInteger(number) ||
        number <= 0 ||
        typeof connectionRevision !== 'string' ||
        !connectionRevision
      )
        throw new Error('Invalid GitHub polling configuration')
      return { kind: 'pr-checks', owner, repo, number, connectionRevision }
    }
    // Retired/unknown kinds cannot fall through to a PR even if they contain a number.
    if (issueConfig && typeof issueConfig === 'object' && 'kind' in issueConfig)
      throw new Error('Invalid GitHub polling configuration')
    const config = value as Partial<GitHubPrPollingConfig> | null
    if (
      !config ||
      typeof config.owner !== 'string' ||
      !config.owner.trim() ||
      typeof config.repo !== 'string' ||
      !config.repo.trim() ||
      !Number.isInteger(config.number) ||
      Number(config.number) <= 0
    ) {
      throw new Error('Invalid GitHub polling configuration')
    }
    return {
      owner: config.owner.trim(),
      repo: config.repo.trim(),
      number: Number(config.number),
      // Synthetic delivery watches pass through this parser at the plugin boundary.
      // Preserve explicit false; ignore malformed optional values rather than coercing them.
      ...(typeof config.deliveryPresentation === 'boolean'
        ? { deliveryPresentation: config.deliveryPresentation }
        : {}),
      ...(typeof config.lastVerifiedWebhookDeliveryAt === 'string'
        ? { lastVerifiedWebhookDeliveryAt: config.lastVerifiedWebhookDeliveryAt }
        : {}),
    }
  }

  async validate(context: { credential: string }) {
    return context.credential ? { ok: true as const, grantedScopes: [] } : { ok: false as const, code: 'invalid_auth' }
  }
}
