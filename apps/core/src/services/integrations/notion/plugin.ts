import type { IntegrationPluginV1, OAuth2Authorization } from '../plugin'
import type { ProviderValidation } from '../types'
import { npmGlobalInstallLines } from '../npm-global-install'
import { builtNotionCliRelease } from './built-cli-release' with { type: 'macro' }
import {
  parseOAuthCredential,
  serializeOAuthCredential,
  type OAuthCredentialBundleV1,
} from '../authorization/credential-bundle'
import { NotionClient } from '@ficus/shared/oauth-providers/notion/client'
import { classifyNotionError } from '@ficus/shared/oauth-providers'
import {
  parseNotionConfiguration,
  safeNotionConfiguration,
  type NotionConnectionConfiguration,
} from '@ficus/shared/oauth-providers/notion/config'

const { version: NOTION_CLI_VERSION, integrity } = builtNotionCliRelease()
export { NOTION_CLI_VERSION }

/**
 * Download, verify and install `ntn` in a strict subshell inside a temporary directory, so a digest
 * mismatch (or any failed command) stops the step before `npm install` and the subshell's non-zero
 * status reaches the joined setup.sh. Fetch the tarball directly without an npm metadata lookup.
 */
export function notionCliSetupScript(version: string, integrity: string): string {
  return [
    '(',
    'set -eu',
    'tmp=$(mktemp -d)',
    'trap \'rm -rf -- "$tmp"\' EXIT',
    'cd "$tmp"',
    'archive=ntn.tgz',
    `curl --fail --silent --show-error --location --retry 2 --max-time 120 --proto '=https' --proto-redir '=https' --output "$archive" 'https://registry.npmjs.org/ntn/-/ntn-${version}.tgz'`,
    `actual=$(node -e "const fs=require('fs'),c=require('crypto');process.stdout.write(c.createHash('sha512').update(fs.readFileSync(process.argv[1])).digest('base64'))" "$archive")`,
    `test "$actual" = "${integrity}" || { echo "Notion CLI archive digest mismatch" >&2; exit 1; }`,
    'export npm_config_offline=true npm_config_update_notifier=false',
    ...npmGlobalInstallLines('ntn'),
    ')',
  ].join('\n')
}
const CLI_SETUP_SCRIPT = notionCliSetupScript(NOTION_CLI_VERSION, integrity)

type NotionPlugin = Omit<
  IntegrationPluginV1<NotionConnectionConfiguration, OAuthCredentialBundleV1>,
  'authorization'
> & {
  authorization: OAuth2Authorization<NotionConnectionConfiguration, OAuthCredentialBundleV1>
}

interface NotionClientContract {
  currentBot(input: { accessToken: string; signal?: AbortSignal }): Promise<{ botId: string }>
}

export function createNotionPlugin(client: NotionClientContract): NotionPlugin {
  const validate = async (input: {
    configuration: NotionConnectionConfiguration
    credential: OAuthCredentialBundleV1
    signal?: AbortSignal
  }): Promise<ProviderValidation> => {
    try {
      const identity = await client.currentBot({ accessToken: input.credential.accessToken, signal: input.signal })
      return identity.botId === input.configuration.botId
        ? { ok: true, grantedScopes: [] }
        : { ok: false, code: 'workspace_identity_mismatch' }
    } catch (error) {
      const failure = classifyNotionError(error)
      return { ok: false, code: failure.code }
    }
  }

  return {
    manifestVersion: 1,
    key: 'notion',
    adapterVersion: 1,
    presentation: {
      label: 'Notion',
      description: 'Connect a Notion workspace for the Notion CLI.',
      icon: 'notion',
      connectionMode: 'oauth2',
      assignable: true,
      requiredCapabilities: ['Read content', 'Insert content', 'Update content'],
    },
    connection: {
      parseConfiguration: parseNotionConfiguration,
      safeConfiguration: safeNotionConfiguration,
      credential: { parse: parseOAuthCredential, serialize: serializeOAuthCredential },
    },
    authorization: {
      kind: 'oauth2',
      adapter: 'notion',
      identity: (configuration) => ({ workspaceId: configuration.workspaceId }),
      installation: (configuration) => ({ botId: configuration.botId }),
      validate,
    },
    runtime: {
      provider: {
        key: 'notion',
        adapterVersion: 1,
        parseConfig: parseNotionConfiguration,
        async validate(context) {
          try {
            return await validate({
              configuration: context.connection.configuration,
              credential: parseOAuthCredential(context.credential),
              signal: context.signal,
            })
          } catch {
            return { ok: false, code: 'invalid_auth', retryable: false }
          }
        },
        capabilities: {},
      },
    },
    execution: {
      binaries: ['ntn'],
      environment: { NOTION_API_TOKEN: ({ credential }) => credential.accessToken },
    },
    sandbox: {
      packages: ['nodejs@24.12.0'],
      setupSteps: [{ id: `notion-cli@${NOTION_CLI_VERSION}`, script: CLI_SETUP_SCRIPT }],
      initHooks: ['export PATH="$DEVBOX_PROJECT_ROOT/npm/bin:$PATH"'],
      readiness: [{ id: 'notion-cli', command: 'ntn --version', expectedSubstring: NOTION_CLI_VERSION }],
      skills: ['notion'],
      extensions: [],
      protectedBindings: [{ name: 'NOTION_WORKSPACE_ID', source: { kind: 'configuration', field: 'workspaceId' } }],
    },
    lifecycle: { refresh: true, revoke: true },
    classifyError: classifyNotionError,
  }
}

export const notionPlugin = createNotionPlugin(new NotionClient())
