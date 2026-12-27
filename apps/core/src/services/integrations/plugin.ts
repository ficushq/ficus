import type { IntegrationProvider, ProviderValidation } from './types'
import type { OAuthAuthority } from './authorization/authority'
import type { OAuthCredentialBundleV1 } from './authorization/credential-bundle'

export type IntegrationConnectionMode = 'local' | 'managed' | 'credential' | 'oauth2' | 'channel' | 'service'

export interface CredentialCodec<Credential> {
  parse(value: unknown): Credential
  serialize(value: Credential): string
}

/**
 * How a connection's material was obtained. `oauth2` connections get the OAuth lifecycle (refresh,
 * revocation, execution expiry and authority fencing) even when their plugin is manual and offers a
 * managed OAuth driver; `manual` connections never do.
 */
export type IntegrationAuthorizationKind = 'manual' | 'oauth2'

export interface AuthorizationGrant<C, Credential> {
  configuration: C
  credential: Credential
  displayName: string
}

export interface OAuth2Authorization<C, Credential> {
  readonly kind: 'oauth2'
  /** Key into the server-only @ficus/shared provider registry. */
  readonly adapter: string
  /** Stable fields identifying the account/workspace, independent of display-name changes. */
  identity?(configuration: C): Readonly<Record<string, string | number>>
  /**
   * Set when revoking one token can end the provider's whole installation or authorization, or when
   * the provider does not say that it cannot. Returns the IDs that name that installation, or `null`
   * for a configuration without them. A retired grant of an installation that a connection still uses
   * is then not revoked. Leave it out only when the provider documents that tokens are revoked one by
   * one (GitHub). `validate` must answer `workspace_identity_mismatch` for a token of another installation.
   */
  installation?(configuration: C): Readonly<Record<string, string | number>> | null
  /** Providers that invalidate the previous pair on refresh need persistence before API validation. */
  readonly refreshInvalidatesPreviousTokens?: boolean
  /**
   * Resolve identity after the raw credential is durably staged. Called when the provider grant has
   * no configuration, or when `grantNeedsIdentity` says its configuration is provider detail rather
   * than the connection's; `grantConfiguration` is what the adapter reported (for Linear, the
   * granted scopes), or `null`.
   */
  resolveGrantIdentity?(
    credential: Credential,
    grantConfiguration?: unknown
  ): Promise<{ configuration: C; displayName: string }>
  /** A non-null grant configuration that is provider detail, not the connection configuration. */
  grantNeedsIdentity?(grantConfiguration: unknown): boolean
  /** Bearer-only validation stays with Core, which owns the connection identity. */
  validate(input: { configuration: C; credential: Credential; signal?: AbortSignal }): Promise<ProviderValidation>
}

/**
 * A same-provider OAuth install offered alongside manual credential entry
 * (e.g. hosted "Add to Slack" next to bring-your-own-app). Scoped to the
 * `authorities` it is valid under so a later phase can widen it (self-hosted
 * instances borrowing a Cloud connection) without touching this shape.
 */
export interface ManagedOAuthDriver<C> extends OAuth2Authorization<C, OAuthCredentialBundleV1> {
  readonly authorities: readonly OAuthAuthority[]
}

export interface ManualCredentialDriver<C = unknown> {
  readonly kind: 'manual'
  readonly managed?: ManagedOAuthDriver<C>
}

export interface IntegrationSandboxProjection {
  readonly packages: readonly string[]
  readonly setupSteps: readonly { id: string; script: string }[]
  readonly initHooks: readonly string[]
  readonly readiness: readonly { id: string; command: string; expectedSubstring: string }[]
  readonly skills: readonly string[]
  readonly extensions: readonly string[]
  readonly protectedBindings: readonly {
    name: string
    /** Nonsecret configuration only. Credentials must use execution.environment. */
    source: { kind: 'configuration'; field: string }
    /** Omit the binding for a connection whose configuration has no such field, instead of failing projection. */
    optional?: true
  }[]
}

export interface SanitizedProviderFailure {
  readonly code: string
  readonly retryable: boolean
  readonly retryAfterMs?: number
}

export interface IntegrationAgentToolFactory<Context = unknown, Tool = unknown> {
  createTools(context: Context): readonly Tool[] | Promise<readonly Tool[]>
}

/** Server-owned declaration: only binary names are projected; environment resolvers run per command. */
export interface IntegrationExecutionDeclaration<C, Credential> {
  /** Globally installed CLIs to wrap. Package managers/project-local CLIs are not wrapped. */
  readonly binaries: readonly string[]
  /** Static names let exec scrub ALL providers before adding only the selected one's values. */
  readonly environment: Readonly<Record<string, (input: { configuration: C; credential: Credential }) => string>>
}

export interface IntegrationPluginV1<
  C,
  Credential,
  AgentTools extends IntegrationAgentToolFactory = IntegrationAgentToolFactory,
> {
  availability?(): { available: boolean; reason?: string }
  readonly manifestVersion: 1
  readonly key: string
  readonly adapterVersion: number
  readonly presentation: {
    readonly label: string
    readonly description: string
    readonly icon:
      | 'bigbrain'
      | 'notion'
      | 'github'
      | 'linear'
      | 'discord'
      | 'slack'
      | 'telegram'
      | 'cloudflare'
      | 'digitalocean'
      | 'netlify'
      | 'railway'
      | 'supabase'
      | 'vercel'
      | 'google-cloud'
      | 'apple-push'
      | 'web-push'
      | 'openai-services'
    readonly connectionMode: IntegrationConnectionMode
    /** Deployment-dependent mode (e.g. managed on Ficus Cloud); defaults to `connectionMode`. */
    resolveConnectionMode?(): IntegrationConnectionMode
    /** Deployment-dependent description (matching `resolveConnectionMode`); defaults to `description`. */
    resolveDescription?(): string
    readonly assignable: boolean
    readonly requiredCapabilities: readonly string[]
  }
  readonly connection: {
    parseConfiguration(input: unknown): C
    safeConfiguration(configuration: C): unknown
    readonly credential: CredentialCodec<Credential>
  }
  readonly authorization: ManualCredentialDriver<C> | OAuth2Authorization<C, Credential>
  readonly runtime: {
    readonly provider: IntegrationProvider<C>
    readonly agentTools?: AgentTools
  }
  readonly execution?: IntegrationExecutionDeclaration<C, Credential>
  readonly sandbox: IntegrationSandboxProjection
  readonly lifecycle: { readonly refresh: boolean; readonly revoke: boolean }
  classifyError(error: unknown): SanitizedProviderFailure
}

export interface IntegrationSetupStatus {
  state: 'configured' | 'needs_setup' | 'needs_attention'
  issues: string[]
}

export interface SafeIntegrationCatalogEntry {
  availability?: { available: boolean; reason?: string }
  setup?: IntegrationSetupStatus
  manifestVersion: 1
  key: string
  adapterVersion: number
  label: string
  description: string
  icon:
    | 'bigbrain'
    | 'notion'
    | 'github'
    | 'linear'
    | 'discord'
    | 'slack'
    | 'telegram'
    | 'cloudflare'
    | 'digitalocean'
    | 'netlify'
    | 'railway'
    | 'supabase'
    | 'vercel'
    | 'google-cloud'
    | 'apple-push'
    | 'web-push'
    | 'openai-services'
  connectionMode: IntegrationConnectionMode
  assignable: boolean
  requiredCapabilities: readonly string[]
  sandbox: {
    packages: readonly string[]
    skills: readonly string[]
    extensions: readonly string[]
    protectedBindingNames: readonly string[]
  }
}

/** Build the catalog DTO field-by-field so executable and private manifest fields cannot escape. */
export function toSafeCatalogEntry(plugin: IntegrationPluginV1<unknown, unknown>): SafeIntegrationCatalogEntry {
  return {
    ...(plugin.availability ? { availability: plugin.availability() } : {}),
    manifestVersion: plugin.manifestVersion,
    key: plugin.key,
    adapterVersion: plugin.adapterVersion,
    label: plugin.presentation.label,
    description: plugin.presentation.resolveDescription?.() ?? plugin.presentation.description,
    icon: plugin.presentation.icon,
    connectionMode: plugin.presentation.resolveConnectionMode?.() ?? plugin.presentation.connectionMode,
    assignable: plugin.presentation.assignable,
    requiredCapabilities: [...plugin.presentation.requiredCapabilities],
    sandbox: {
      packages: [...plugin.sandbox.packages],
      skills: [...plugin.sandbox.skills],
      extensions: [...plugin.sandbox.extensions],
      protectedBindingNames: plugin.sandbox.protectedBindings.map((binding) => binding.name),
    },
  }
}
