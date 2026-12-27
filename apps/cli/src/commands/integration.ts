import { GHCR_BASH_TIMEOUT_S, GHCR_CLI_TIMEOUT_MS } from '@ficus/shared'
import {
  inheritedExecutionSelection,
  runIntegrationCommand,
  type IntegrationExecutionEnvironment,
} from './integration-exec'
import type {
  GitHubCommitSigningSummary,
  GitHubGhcrSettings,
  GitHubGhcrUpdate,
  IntegrationAuthorizationStart,
  IntegrationDeviceAuthorizationStatus,
} from '@ficus/shared'
import { Command, Option } from 'commander'
import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from '../client'
import { isJsonMode, output, outputError } from '../output'
import { registerBigbrainVaultCommands, type BigbrainVaultCommandDependencies } from './integration-bigbrain'

const MAX_CREDENTIAL_BYTES = 16 * 1024

interface IntegrationCommandDependencies {
  readCredential: () => Promise<string>
  bigbrain?: BigbrainVaultCommandDependencies
}

export function registerIntegrationCommands(
  program: Command,
  dependencies: IntegrationCommandDependencies = { readCredential: readCredentialFromStdin }
): void {
  const integration = program.command('integration').description('Manage external integrations')
  registerBigbrainVaultCommands(integration, dependencies.bigbrain)
  const ghcr = integration.command('ghcr').description('Manage pull-only GHCR on an existing GitHub connection')
  const ghcrPath = (connection: string) => `/api/integrations/connections/${encodeURIComponent(connection)}/ghcr`
  ghcr
    .command('status <connection>')
    .description('Show GHCR settings, assignments and token status (never the token)')
    .action(run(async (connection) => output(await apiGet<GitHubGhcrSettings>(ghcrPath(connection)))))
  ghcr
    .command('configure <connection>')
    .description('Update GHCR settings for that account and its assigned squads')
    .addOption(new Option('--enable', 'Allow managed GHCR pulls').conflicts(['disable', 'clearPat']))
    .option('--disable', 'Stop new managed pulls without deleting settings')
    .option(
      '--username <login>',
      "GitHub login that owns the PAT, used as the ghcr.io login (a new token defaults to the connected account's login)"
    )
    .addOption(
      new Option(
        '--image <reference...>',
        'Replace the approved list with ghcr.io tag or digest references (matched exactly)'
      ).conflicts('clearImages')
    )
    .option('--clear-images', 'Empty the approved list, allowing every image the token can read')
    .addOption(new Option('--pat-stdin', 'Set or replace the classic PAT from piped stdin').conflicts('clearPat'))
    .option(
      '--expires-at <utc>',
      'PAT expiry in UTC, such as YYYY-MM-DDTHH:MM:SSZ (with --pat-stdin; omit for a token without expiry)'
    )
    .option('--clear-pat', 'Remove the stored token and disable pulls')
    .configureOutput({ outputError: (text, write) => write(text.replace(/ghp_[A-Za-z0-9]+/g, '[redacted]')) })
    .action(
      run(async (connection, options) => {
        if (options.expiresAt && !options.patStdin) throw new Error('--expires-at requires --pat-stdin')
        const body: GitHubGhcrUpdate = {
          ...(options.enable || options.disable ? { enabled: !!options.enable } : {}),
          ...(options.username !== undefined ? { username: options.username } : {}),
          ...(options.image ? { images: options.image } : options.clearImages ? { images: [] } : {}),
          ...(options.clearPat ? { credential: null } : {}),
        }
        if (options.patStdin) {
          if (process.stdin.isTTY)
            throw new Error('Pipe the PAT from a trusted credential source; do not type it into the terminal')
          const pat = await dependencies.readCredential()
          body.credential = options.expiresAt ? { pat, expiresAt: options.expiresAt } : { pat }
        }
        if (!Object.keys(body).length) throw new Error('Specify at least one GHCR setting to change')
        // Refuse the write if another operator changed the settings since this read.
        body.expectedRevision = (await apiGet<GitHubGhcrSettings>(ghcrPath(connection))).revision ?? null
        const result = await apiPatch<GitHubGhcrSettings>(ghcrPath(connection), body).catch((error: unknown) => {
          // The Core route never reflects the PAT. Guard output even if an intermediary does.
          const pat = body.credential?.pat
          if (pat && error instanceof Error) throw new Error(error.message.replaceAll(pat, '[redacted]'))
          throw error
        })
        output(result)
      })
    )

  integration
    .command('connect <provider>')
    .description('Connect a provider account through its browser or device sign-in')
    .option('--connection <uuid>', 'Reconnect an existing account')
    .action(
      run(async (provider, options) => {
        const start = await apiPost<IntegrationAuthorizationStart>(
          `/api/integrations/providers/${provider}/authorization/start`,
          {
            returnTo: '/settings',
            ...(options.connection ? { connectionId: options.connection } : {}),
          }
        )
        if ('authorizationUrl' in start) {
          output(start)
          return
        }
        output({ verificationUri: start.verificationUri, userCode: start.userCode, expiresAt: start.expiresAt })
        let complete = false
        try {
          let interval = start.intervalSeconds
          for (;;) {
            await Bun.sleep(interval * 1000)
            const result = await apiPost<IntegrationDeviceAuthorizationStatus>(
              `/api/integrations/providers/github/authorization/device/${start.id}/poll`,
              {}
            )
            if (result.status === 'pending') {
              interval = Math.max(1, result.retryAfterSeconds)
              continue
            }
            if (result.status === 'failed') throw new Error(result.code)
            complete = true
            output({ connected: true })
            break
          }
        } finally {
          if (!complete)
            await apiPost(`/api/integrations/providers/github/authorization/device/${start.id}/cancel`, {}).catch(
              () => {}
            )
        }
      })
    )
  integration
    .command('exec <provider> <command...>')
    .description('Run a command with the current credential from an assigned connection')
    .addOption(new Option('--squad <uuid>', 'Squad to use').env('FICUS_SQUAD_ID').makeOptionMandatory())
    .option('--connection <uuid>', 'Use a specific attached account instead of the squad default')
    .allowUnknownOption(false)
    .action(
      run(async (provider, command: string[], options) => {
        const inheritedSelection = inheritedExecutionSelection(options.connection)
        const result = await apiPost<IntegrationExecutionEnvironment>(
          `/api/squads/${options.squad}/integrations/${provider}/execute-environment`,
          {
            ...(options.connection !== undefined
              ? { connectionId: options.connection }
              : inheritedSelection
                ? { inheritedSelection }
                : {}),
          }
        )
        if (result.selection === undefined)
          throw new Error('Unsupported integration execution selection contract; update Core and CLI together')
        process.exitCode = await runIntegrationCommand(command, result, process.env, result.selection ?? undefined)
      })
    )

  integration
    .command('pull-image <image>')
    .description('Load a private ghcr.io image by tag or digest into the current squad Docker daemon')
    .addHelpText(
      'after',
      [
        '',
        'Pass ghcr.io/owner/package:tag or ghcr.io/owner/package@sha256:<digest>. The output names the',
        'loaded localImage (use it with Compose pull_policy: never) and the resolved digest.',
        `When using the bash tool, set its timeout to ${GHCR_BASH_TIMEOUT_S} seconds.`,
      ].join('\n')
    )
    .action(
      run(async (image) =>
        output(await apiPost('/api/integrations/ghcr/pull', { image }, { timeoutMs: GHCR_CLI_TIMEOUT_MS }))
      )
    )

  integration
    .command('outputs')
    .description('List typed integration outputs for flow subscriptions')
    .action(run(async () => output(await apiGet('/api/integrations/outputs'))))
  integration
    .command('list')
    .description(
      'List connections of a provider. GitHub connections include commitSigning: state, account login and the committer emails signed. With --squad, list the accounts attached to that squad instead, with which of them sign its commits'
    )
    .requiredOption('--provider <key>')
    .option('--squad <uuid>', 'Show the accounts attached to this squad and its commit signing')
    .action(
      run(async ({ provider, squad }) =>
        showConnections(
          await apiGet(
            squad
              ? `/api/squads/${encodeURIComponent(squad)}/integrations/${encodeURIComponent(provider)}`
              : `/api/integrations/connections?provider=${encodeURIComponent(provider)}`
          )
        )
      )
    )
  integration
    .command('get <connection>')
    .description('Show one connection. GitHub connections include commitSigning, checked against GitHub')
    .action(run(async (connection) => showConnections(await apiGet(`/api/integrations/connections/${connection}`))))
  integration
    .command('local-bindings <provider>')
    .description('List BigBrain vaults set up on the Core host (use Connect BigBrain in Settings to add one)')
    .action(
      run(async (provider) => {
        if (provider !== 'bigbrain') throw new Error('Local bindings are supported only for BigBrain')
        output(await apiGet('/api/integrations/providers/bigbrain/local-bindings'))
      })
    )
  integration
    .command('create <provider>')
    .description(
      'Select a local vault already declared by the Core host operator; paths belong to Core, not this CLI device'
    )
    .requiredOption('--local-binding <id>', 'BigBrain binding ID from local-bindings')
    .option('--display-name <name>', 'Display name')
    .action(
      run(async (provider, options) => {
        if (provider !== 'bigbrain') throw new Error('Use the provider authorization flow for this integration')
        output(
          await apiPost('/api/integrations/providers/bigbrain/local-connections', {
            bindingId: options.localBinding,
            displayName: options.displayName ?? 'BigBrain',
          })
        )
      })
    )
  integration
    .command('credential <connection>')
    .description("Replace a connection's credential, read from stdin")
    .requiredOption('--credential-stdin')
    .option('--confirm-assigned', 'Confirm disabling this connection for assigned squads')
    .action(
      run(async (connection, options) =>
        output(
          await apiPut(`/api/integrations/connections/${connection}/credential`, {
            credential: await dependencies.readCredential(),
            ...(options.confirmAssigned ? { confirmAssigned: true } : {}),
          })
        )
      )
    )
  for (const action of ['validate', 'enable'] as const) {
    integration
      .command(`${action} <connection>`)
      .description(
        action === 'validate' ? "Re-check a connection's credential with the provider" : 'Enable a disabled connection'
      )
      .action(
        run(async (connection) => output(await apiPost(`/api/integrations/connections/${connection}/${action}`, {})))
      )
  }
  integration
    .command('disable <connection>')
    .description('Disable a connection without removing it')
    .option('--confirm-assigned', 'Confirm impact to assigned squads')
    .action(
      run(async (connection, options) =>
        output(
          await apiPost(`/api/integrations/connections/${connection}/disable`, {
            ...(options.confirmAssigned ? { confirmAssigned: true } : {}),
          })
        )
      )
    )
  integration
    .command('remove <connection>')
    .description('Remove a connection')
    .alias('rm')
    .option('--confirm-assigned', 'Confirm unassigning every squad using this connection')
    .action(
      run(async (connection, options) => {
        const removal = await apiDelete<{ accessKeptFor?: string } | undefined>(
          `/api/integrations/connections/${connection}${options.confirmAssigned ? '?confirmAssigned=true' : ''}`
        )
        output({ removed: true, ...removal })
      })
    )
  integration
    .command('assign <provider>')
    .description('Attach a connection to a squad, as its default account unless --additional')
    .requiredOption('--squad <uuid>')
    .requiredOption('--connection <uuid>')
    .option('--additional', 'Attach this account without changing the default')
    .action(
      run(async (provider, options) =>
        output(
          await apiPut(`/api/squads/${options.squad}/integrations/${provider}/assignment`, {
            connectionId: options.connection,
            ...(options.additional ? { makeDefault: false } : {}),
          })
        )
      )
    )
  integration
    .command('unassign <provider>')
    .description("Detach the provider's accounts from a squad, or one account with --connection")
    .requiredOption('--squad <uuid>')
    .option('--connection <uuid>', 'Detach a specific attached account')
    .action(
      run(async (provider, options) => {
        await apiDelete(
          `/api/squads/${options.squad}/integrations/${provider}/assignment${options.connection ? `?connectionId=${encodeURIComponent(options.connection)}` : ''}`
        )
        output({ assigned: false })
      })
    )
}

const SIGNING_STATE = { on: 'on', off: 'off', needs_attention: 'needs attention' } as const

function commitSigningLine(
  signing: GitHubCommitSigningSummary,
  connectionId: unknown,
  isDefault?: boolean
): string | undefined {
  if (!signing || typeof signing !== 'object' || !(signing.state in SIGNING_STATE)) return undefined
  const signsFor = Array.isArray(signing.signsFor) && signing.signsFor.length ? signing.signsFor.join(', ') : undefined
  return (
    `  @${signing.login}${isDefault ? ' (squad default)' : ''}: ${SIGNING_STATE[signing.state]}` +
    (signsFor ? `, signs commits committed as ${signsFor}` : '') +
    ` [connection ${String(connectionId)}]`
  )
}

/**
 * Plain-text commit-signing summary of what `list`/`get` returned: one line per
 * GitHub account with its state and the committer emails it signs for. Empty
 * for other providers.
 */
export function commitSigningLines(data: unknown): string[] {
  const lines: (string | undefined)[] = []
  const squad = (data as { commitSigning?: { accounts?: unknown } } | null)?.commitSigning
  if (squad && Array.isArray(squad.accounts)) {
    for (const account of squad.accounts as (GitHubCommitSigningSummary & {
      connectionId: string
      isDefault: boolean
    })[])
      lines.push(commitSigningLine(account, account?.connectionId, account?.isDefault))
    if (lines.length === 0) return ['Commit signing: no GitHub account is attached to this squad.']
    return [
      'Commit signing (the committer email chooses the account; an account that is off leaves its commits unsigned; emails of no attached account are refused):',
      ...lines.filter((line): line is string => !!line),
    ]
  }
  for (const row of Array.isArray(data) ? data : [data]) {
    const connection = row as { id?: unknown; commitSigning?: GitHubCommitSigningSummary } | null
    if (connection?.commitSigning) lines.push(commitSigningLine(connection.commitSigning, connection.id))
  }
  const found = lines.filter((line): line is string => !!line)
  return found.length ? ['Commit signing:', ...found] : []
}

function showConnections(data: unknown): void {
  output(data)
  const lines = isJsonMode() ? [] : commitSigningLines(data)
  if (lines.length) output(lines, lines.join('\n'))
}

export async function readCredentialFromStdin(stream: AsyncIterable<Uint8Array> = Bun.stdin.stream()): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    if (size > MAX_CREDENTIAL_BYTES) throw new Error('Credential exceeds maximum length')
    chunks.push(chunk)
  }
  const combined = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  const credential = new TextDecoder().decode(combined).replace(/[\r\n]+$/, '')
  if (!credential) throw new Error('Credential is required on stdin')
  return credential
}

function run<T extends unknown[]>(handler: (...args: T) => Promise<void>): (...args: T) => Promise<void> {
  return async (...args) => {
    try {
      await handler(...args)
    } catch (error) {
      outputError(error as Error)
    }
  }
}
