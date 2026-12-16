# Integration command execution

Private container images use [managed GHCR pulls](ghcr-pull.md), not command
execution or a Docker credential in the agent environment.

Integration execution is an unrestricted, per-command credential path. GitHub, Linear, Notion and the six deployment providers use it. Legacy squad/global/per-agent key delivery is retired; see the [automatic cleanup upgrade notes](../upgrade/secret-exposure-retirement.md) for durable pending/failed runtime cleanup and retry behavior.

## Plugin contract

`IntegrationPluginV1.execution` is optional and server-only:

```ts
execution: {
  binaries: ['example'],
  environment: {
    EXAMPLE_TOKEN: ({ credential }) => credential.token,
    EXAMPLE_ACCOUNT: ({ configuration }) => configuration.accountId,
  },
}
```

- `environment` declares static, valid environment-variable names and synchronous resolvers using the plugin's parsed configuration and credential. Both secret and non-secret command configuration may be mapped. Never use this declaration as a persistent sandbox binding.
- `binaries` names globally installed executables, not paths. Names must be unique across assigned providers; conflicts fail projection clearly. Do not wrap package managers or `ficus` itself. CLI installation remains the plugin's existing sandbox projection responsibility.
- GitHub declares `gh` and `GH_TOKEN`, `GITHUB_TOKEN`, `GITHUB_USER`. Channel plugins have no execution declaration.
- Linear declares `linear` (schpet/linear-cli) and `LINEAR_API_KEY`, the connection's credential passed verbatim (the CLI sends it as the raw `Authorization` header, so a future OAuth connection can supply `Bearer <token>`). It also declares two fixed, nonsecret values: `LINEAR_IGNORE_ENV_FILE=1`, so the CLI never reads a repository `.env` that could supply another key or endpoint, and `LINEAR_GRAPHQL_ENDPOINT=https://api.linear.app/graphql`, so an inherited variable cannot send the key to another host. See [Linear integration](linear-integrations.md#agent-cli) for installation and the CLI's account-selection rules.
- Notion declares `ntn` and `NOTION_API_TOKEN`, resolved from the current OAuth access token on every invocation, including nested commands. `NOTION_WORKSPACE_ID` remains a **nonsecret configuration** binding in `.ficus/.env` for compatibility with workspace-aware CLI usage. Protected bindings accept configuration fields only; the unused OAuth-token source and projection credential reader have been removed.
- The declaration is not serialized into the public catalog. Credentials never enter public declarations or wrapper files.

Execution callbacks keep their precise configuration/credential types. OAuth-only
views and refresh services consume authorization capabilities, not command
execution callbacks. A manual-to-managed OAuth view drops the manual execution
declaration when replacing its credential codec; it must not advertise that a
manual-token resolver accepts an OAuth bundle. Execution uses the original plugin
registry, not that OAuth-flow-only view, so a plugin whose connections can be
either manual or managed OAuth parses both credential shapes with its own codec.

`IntegrationExecutionService` resolves the live squad default, or an explicitly named **attached** connection. The assigned repository reconciles squad enable/default choices and checks the effective global provider switch. Delivery additionally requires matching provider and adapter version, an enabled/authenticated/healthy connection, matching material/validated revisions, and unexpired validation. Delivery for an `oauth2` connection (see [per-connection authorization kind](integration-contracts.md#per-connection-authorization-kind-the-oauth-lifecycle-follows-the-connection)) also checks the active client authority and token expiry; `manual` connections get neither check. Invalid or absent material refuses delivery. The credential store is refreshed on each invocation; no credential is cached in a wrapper.

## HTTP and CLI contract

The existing permission-guarded endpoint remains:

```text
POST /api/squads/:squadId/integrations/:provider/execute-environment
{
  "connectionId": "optional-explicit-attached-account-uuid",
  "inheritedSelection": { "providerKey": "github", "squadId": "canonical-full-uuid", "connectionId": "attached-account-uuid" }
}
```

A successful, `Cache-Control: no-store` response is:

```ts
{
  environment: Record<string, string>, // selected provider only
  scrubVariables: string[],           // names from ALL plugin execution declarations
  selection: { providerKey: string, squadId: string, connectionId: string } | null,
}
```

The CLI copies the inherited environment, deletes every `scrubVariables` entry (including unassigned/disabled providers), then adds only `environment`. Unrelated inherited variables remain. Update Core and the CLI together: the new CLI refuses a response lacking the scrub or canonical selection contract rather than retaining cross-provider credentials or silently changing accounts.

```sh
ficus integration exec github --squad <squad-id> -- gh pr list
ficus integration exec github --squad <squad-id> --connection <connection-id> -- gh pr list
ficus integration exec <provider> --squad <squad-id> -- npm run deploy
```

### Explicit accounts and nested wrappers

`--connection` selects an attached account for the whole same-provider/squad
command subtree, including a direct `-- gh …` or a script that later finds `gh`
on PATH. The CLI carries **token-free intent**, not authorization or cached
credentials, in the transient child-only `FICUS_INTEGRATION_EXEC_SELECTION`
environment variable: JSON `{ providerKey, squadId, connectionId }`.

Every nested wrapper still enters normal exec and calls Core again with that
connection ID. A revoked, detached, unhealthy or unavailable explicit account
fails; it never silently falls back to the default. A missing/unhealthy default
does not block a healthy explicit account. An explicit inner `--connection`
overrides inherited intent. Supported short squad IDs are resolved uniquely and
authorized by Core's existing squad guard. The CLI sends inherited intent as
`inheritedSelection`; **Core**, not the CLI, compares it against that canonical
squad ID and provider, after authorization. It returns `selection` with full,
canonical IDs on successful explicit/inherited selection, or `null` for the
default. The CLI stores only this authoritative response, never the raw `--squad`
argument. Equivalent nested short/full forms therefore retain the same account.
Ambiguous/unknown squad prefixes refuse before credentials are resolved; context
itself must use a full UUID, never unchecked prefix matching. An unrelated/default
exec clears prior intent from its child environment. Malformed context fails
closed without echoing its contents.
This metadata is never written into wrappers, bashrc or persistent environments,
and does not replace all-provider credential scrubbing. Like `--connection`, it
cannot grant access to an unattached or unauthorized account.

Exec does not restrict the command or its descendants. Credentials exist only in that command's transient process environment. Never read, print, log, persist, or commit a credential. SIGINT/SIGTERM are forwarded; argv, standard streams and exit status are preserved.

## Executable wrappers and lifecycle

Squad environment regeneration reconciles token-free executable scripts in the Ficus-owned `.ficus/integration-bin` directory. It reads assignment metadata, not credentials. Declared binaries are projected for enabled assigned providers even during a temporary health/validation lapse; live exec refuses unusable access instead of silently running unauthenticated.

Each wrapper finds the executable on PATH, skips itself (including symlink/duplicate aliases) and other generated wrapper copies, then runs:

```text
ficus integration exec <provider> --squad <squad-id> -- <real-binary> <original-argv...>
```

The wrapper retains PATH, so non-shell children also find wrappers and obtain fresh credentials. Header inspection is bounded to 80 bytes; `head` is resolved from PATH or standard `/usr/bin/head` / `/bin/head` locations. Missing inspection tooling or a missing real binary fails clearly rather than recursing. Shell-local implementation names use the `__ficus_wrapper_` prefix.

With no injected `FICUS_TOKEN` identity, a wrapper never calls Ficus. It prints one stderr line explaining that integration credentials are only available to agents, then execs the real binary unchanged. A person's own CLI login remains usable. Terminals never receive an agent identity.

While the squad's managed toolchain is installing a newly declared CLI in the background (its `devbox.json` exists but its `.ready` marker does not), a wrapper that cannot find its real binary says the tool is not installed yet and exits 127, instead of the generic not-found message. Attaching an integration never takes the sandbox down; see [Installing in the background](sandbox-runtimes.md#installing-in-the-background).

Unassignment or provider disable removes projected wrappers during regeneration. VM copies are pruned by the managed asset manifest on synchronization. A stale wrapper still uses live authorization and refuses detached/disabled access immediately. Removing only a default account preserves other attached accounts and their explicit selection; it does not invent a replacement default.

## Runtime paths and entrypoints

Managed wrapper PATH is prepended **after** environment/toolchain activation, for agent `bash`, `squad_bash`, and interactive terminals:

| Runtime    | Wrapper location / projection                                                                                                                                                                                                                                                                             |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker     | `<workspace-mount>/.ficus/integration-bin`, through the existing squad workspace mount; spawn hook and terminal bashrc prepend it.                                                                                                                                                                        |
| Kubernetes | Same existing workspace mount; sandbox-server command preamble and terminal bashrc prepend it.                                                                                                                                                                                                            |
| VM         | Each box's own `<box-home>/workspace/.ficus/integration-bin`; the `integration-wrappers` asset pushes files with mode `0755` and records exact files for pruning. Member boxes use this copy even when their working root is `<box-home>/.private`. Both command and terminal preambles select this path. |
| Host       | `<HOME_DIR>/workspaces/squads/<squad-id>/.ficus/integration-bin`, in Ficus storage, **not** a workspace override repository. Command environments/preambles and the managed terminal bootstrap prepend it.                                                                                                |

Host web terminals use managed Bash (an explicit product decision): `/etc/profile`, then the first readable `~/.bash_profile`, `~/.bash_login`, or `~/.profile` are sourced before managed paths are restored. The token-free bootstrap lives under `<HOME_DIR>/host/terminals/`; it does not edit the operator's profiles, source squad credential exports, or grant an agent identity. Other runtimes retain their existing terminal startup model.

## Git and project-local commands

Git's credential helper and commit-signing configuration live in
`.ficus/integration-bin/.git-config` as **token-free instructions**, not credentials.
The helper enters exec for each credential request; commit signing calls Core per
command. This file travels with the wrapper asset and is sourced after activation
only for commands with an injected agent identity. This location matters on VM
member boxes: their command root is `~/.private`, while their squad `.env` copy is
under `~/workspace`. Keeping the instructions with wrappers avoids relying on that
separate env sourcing path or widening legacy credential delivery. Human shells do
not receive these Git overrides. Existing Git configuration precedence and signing
behavior are preserved. The old `gh` shell function is removed (and explicitly
unset by the preamble); only `git` remains a shell binding. `gh` now uses an
executable PATH wrapper, including from child processes.

Project-local CLIs are an accepted gap: npm/bun/pnpm scripts may put `node_modules/.bin` before the managed directory, and `npx`/`bunx` may bypass it. Package managers are not wrapped. Run such scripts explicitly through `ficus integration exec <provider> --squad <squad-id> -- npm run deploy` (or the bun/pnpm equivalent).

Notion refresh, revocation, credential-drift detection and projection invalidation remain active. Rotated credentials work immediately without rewriting `.env` or wrappers or reinstalling the CLI. Reconciliation may still regenerate token-free metadata and verify installation readiness; rotation does not change generated file contents. Invalid/revoked or detached connections refuse even through a stale wrapper.

No arbitrary exposed values are migrated. See the cleanup, detection and managed-guidance acceptance below.

## Detection boundaries

### Integration and operator material

Integration credential bundles register secret leaves, including manual tokens,
OAuth access/refresh tokens and channel signing material, rather than matching
serialized JSON or OAuth metadata. Each leaf must be at least **8 characters**:
shorter legacy leaves are not exact-matched and can appear without exact-value
redaction/refusal. New manual and channel secret inputs enforce the same minimum;
opaque manual tokens are trimmed before validation, delivery and matching, while
OAuth/channel leaves retain their exact values. Pattern-based detection remains independent.

Storage, refresh, rotation, reload and deletion update exact-value matching.
Old/new values coexist across conservative cache publication. Additionally,
**encrypted durable one-hour retirement** retains prior integration material on
replacement/deletion in `integration_credential_retirements`, atomically with the
credential mutation. Startup and peer refresh restore its original absolute expiry,
never restart the clock. Expired leaves leave matching at redaction/refresh
boundaries; full cache refresh prunes expired DB rows. This bounded grace protects
in-flight output after rotation/deletion, not indefinitely running commands or
provider revocation. Integration material and remaining matchable operator values
redact tool output and refuse tool input; refusal text does not name an internal
storage system. Public operator identifiers and values below the operator matcher
minimum remain excluded. Exec itself remains unrestricted.

Self-hosted OAuth app envelopes (Notion settings and immutable GitHub client
records) register **only `clientSecret` leaves**, labeled under
`__integration-credential:`. Existing at-rest keys and issuing-app bindings are
unchanged, so historical credentials need no migration. Client IDs and app metadata
are not registered as leaves. These client secrets use the same eight-character
minimum and encrypted, one-hour retirement grace as other integration material.

Explicit integration-key `set()` calls notify local listeners once even for the
same value; peer invalidation remains a no-op when the cached value is unchanged.

Channel settings accept empty (including whitespace-only) `botToken` and
`signingSecret` draft fields as **unchanged**. The web credential form can submit
these after typing then clearing a replacement. A new connection still requires
its mandatory credentials; nonempty replacements under eight characters remain
invalid, and `null` is not an implicit disconnect.

### Custom environment: trusted, output-only matching

Squad `.ficus/env.user` is an output-only source. A **one-time legacy snapshot** at
startup accepts existing files up to **256 KiB** (UTF-8 bytes), deliberately trusting
those legacy bytes once. The protected `squad_env_detections` DB table holds the
trusted content hash and parsed env entries, with **no encryption-key dependency**.
It contains only env-derived values already present in plaintext `env.user`, never
integration/operator store credentials. An independent durable per-squad bootstrap
marker prevents a missing, corrupt or unreadable record from authorizing another
disk snapshot, including after restart. No-key startup, detection and env edits
remain supported.

Trusted **first service creation** of `env.user` also registers its content: an
empty new-squad environment does not need an initial manual save, and bounded
legacy promotion from a custom `.env` registers its literal secret-like values.
This service-owned write is distinct from discovering an arbitrary disk-only file,
which cannot create trusted state after bootstrap.

There is one narrow size exception for **legacy promotion** during runtime
regeneration/rollout cleanup: preserve **full oversized legacy content** in
`env.user` and atomically record reason `oversized` with no entries. Regeneration
and cleanup must not stall on the legacy file's size; detection shows the oversized
notice, not a false unreadable or edited-outside-Settings notice. This does not
register oversized values for matching or raise the cap on ordinary input writes.

After bootstrap only Environment API/service writes update trusted state. A direct
disk edit cannot register new redaction values: the file must match the trusted
hash or that squad's env entries are ignored. A safe warning is logged **once per squad per process**,
and a one-line Environment settings notice explains how to register the values by
saving in Settings; even an unchanged save can register them. Oversized/unreadable
legacy files are skipped with a warning/notice, not silently trusted on a later
restart. DB authority refresh runs every **15 seconds**; on-disk checks are throttled
to **at most once per second**, with immediate local API/service-write refresh.
Negative signature/hash results
are cached too: unchanged mismatching/null-hash files are not repeatedly read and
hashed. The cache reevaluates changed file signatures and current trusted state,
including API/service or peer authority updates; a prior mismatch does not freeze
future registration. Bounded descriptor reads, regular-file checks and no-follow
checks prevent oversized or symlink input from bypassing these limits.

Ordinary Environment API/service writes reject content above 256 KiB before file writes.
The Settings GET also bounds reads: oversized files return 413, unreadable or unsafe
files return 409, without editable empty/truncated substitutes. The editor and Save
are unavailable on read errors; saving is also disabled while a read is pending.
For an oversized file, reduce it outside Settings first, reload, then explicitly
save to register it. Failed Settings reads and over-cap rejected writes leave the
existing file unchanged.

Literal values of keys ending in `TOKEN`, `KEY`, `SECRET`, `PASSWORD` or
`CREDENTIALS` (case-insensitive, underscore boundary) match at 12 characters.
Keys containing `PUBLIC` or `PUBLISHABLE`, and frontend prefixes `NEXT_PUBLIC_`,
`VITE_`, `REACT_APP_`, are excluded even on the secret-name path. Other keys require
at least 32 characters, two character classes and Shannon entropy of at least
4 bits per character, or **3.5 bits for hex-only values of at least 64 characters**.
Hex SHA-1 commit IDs and explicitly named commit/SHA/hash/checksum/revision values
are excluded on this fallback, as are whitespace, URLs and filesystem paths.
A generic high-entropy digest cannot be distinguished from a secret by its bytes
alone; name public digests explicitly. Env snapshots contain heuristic candidates,
not explicit per-value secret registrations. On upgrade, current heuristics are
applied to bounded file bytes **only when their hash matches the existing protected
snapshot**. Candidate/hash observations are cached together, including negative
matches. This neither rewrites trusted DB authority nor resets bootstrap; missing,
corrupt or mismatched records cannot authorize changed disk bytes. Explicit
SecretStore/integration secrets are independent and are not reclassified by env
heuristics; the explicit env secret-name rule also remains unchanged.
`production` and other short ordinary values do not match. Parsing
does not execute shell substitutions or source files; dynamic expressions cannot
be inferred. Matching is process-wide, so another squad's output may also be
redacted. The placeholder uses the neutral label `squad-env`, never the source
squad ID or variable name. These values **never refuse tool input**, including
failed-query attribution
and ordinary app environment-file writes. Human-directed workspace files are not
registered/scanned by this source.

## Managed guidance updates

Bundled guidance is in `config/agent-types`, `config/agent-types/shared`,
`config/roles/defaults.yaml` and `config/skills/*/SKILL.md` (including support
Markdown). `services/config-sync/index.ts` runs `syncAllConfig()` at API startup;
`SkillSync` and `AgentTypeSync` refresh templates and invalidate entity caches.
The worker consumes the database definitions. See [configuration sync](config-sync.md)
for authoritative override/revert semantics.

- Non-overridden fields receive the bundled rewrite. Custom records and
  overridden `content`, `supportFiles` or `systemPrompt` fields are preserved,
  not destructively replaced. Administrators should compare affected skill/type
  templates and deliberately apply credential-guidance changes to custom fields.
  A full revert also removes unrelated customizations; do not bulk-revert them.
- `services/agent/skill-materializer.ts` writes enabled database skills to managed
  materialized/per-sandbox directories; runner `resolveSkillRefs` combines agent
  type, squad and integration skill references before materialization. Changed
  content is rewritten and stale managed support files are pruned there. VM
  `file-sync.ts` transports skill assets. Existing sessions/copies are not proof
  that a new seed has been consumed; verify after the normal refresh/reconnect.
- `lib/utils/cli-help.ts` builds the agent CLI index (one line per top-level
  group) from the built CLI's `ficus --help`, omitting the operator `secret`
  group even under broad user permissions. Ship
  the matching CLI with Core; operator `ficus --help` remains unchanged. CLI
  install bundles also copy `external/skills`; those are a separate upstream
  source, not the managed `config/skills` seed.
- This rewrite changes repository seeds and documentation only, not live skills,
  runtime configuration, user overrides or existing conversations. Historical
  approved designs are immutable and excluded from the active guidance scan.

## Acceptance matrix

These focused regressions use synthetic credentials and local test resources;
passing them is evidence of shipped behavior, **not** a live fleet cleanup or
provider deployment. Paths below are relative to `apps/core/src` unless noted.
Run focused files, not the full Core suite.

| Requirement | Regression evidence |
| --- | --- |
| Generic assigned/healthy/default/alternate-account exec; expiry/authority/refusal | `services/integrations/execution.test.ts`, `deployment/execution.test.ts` under that directory |
| Inherited all-provider env scrubbing; unrestricted commands, selector defaults and nested explicit accounts | `apps/cli/src/commands/integration-exec.test.ts`, `integration-selection.process.test.ts`, `integration-squad-context.process.test.ts` (repo-relative) |
| Executable wrapper lookup without recursion, child-process PATH use, argv/status, human pass-through, assignment removal | `services/integrations/execution-wrappers.test.ts`, `execution-lifecycle.test.ts` |
| Background integration tool install: ensures not held by installs on boxes with a previous toolchain, fresh boxes still waiting and failing as before, interrupted installs reinstalled, one failure notice per declaration, still-installing wrapper message, projection lease renewal | `services/sandbox/toolchain/provision.test.ts`, `failure-notice.test.ts`, `services/sandbox/ensure.test.ts`, `services/integrations/execution-wrappers.test.ts`, `services/integrations/projection/worker.test.ts`, `db-state-repository.test.ts`, `packages/sandbox-server/src/services/health.test.ts` (repo-relative) |
| Docker agent/squad command hooks and terminal activation | `services/sandbox/docker/manager.test.ts`, `services/sandbox/bashrc.test.ts` |
| Kubernetes agent/squad preambles and terminal activation | `packages/sandbox-server/src/services/bash.test.ts` (repo-relative), `services/sandbox/bashrc.test.ts` |
| VM member/squad command and terminal paths; executable copies and pruning | Same sandbox-server/bashrc tests, `services/sandbox/vm/file-sync.test.ts` |
| Host agent/squad identity-safe shim-first PATH and managed Bash human terminal | `services/sandbox/host/env.test.ts`, `manager.test.ts`, `terminal-bootstrap.test.ts` |
| Git per-command credential helper/signing instruction remains token-free | `services/squad/github-command-bindings.test.ts` |
| Every integration assigned (GitHub, Linear, Notion, six deployment providers, nonexec/channel adversarial assignments): no credential in generated `.env`, any generated `.ficus` file, or toolchain configuration | `services/integrations/deployment/execution.test.ts` enumerates the current plugin registry and scans all generated files; `execution-lifecycle.test.ts` covers Notion rotation |
| Deploy import stored-only/env-only/stored-wins, durable per-provider marker, no overwrite after rotation, no assignments/defaults, retired lookup names | `services/integrations/deployment/migration.test.ts`; operator action notice: [deployment upgrade](../upgrade/deploy-provider-connections.md) |
| Exposure routes/tables/prompts/panels removed; custom env preserved, generated output clean immediately | `services/sandbox/exposure-retirement.test.ts`, `services/squad/env.test.ts`, `db/exposure-retirement-migration.test.ts` |
| Startup shared-mount sweep; offline VM pending/reconnect, durable restart retry, both effects acknowledged, conflicting directories/backoff/status; private/archive/restore cleanup | `services/sandbox/exposure-cleanup.test.ts`, `exposure-retirement.test.ts`, `services/machines/migration-exposure-cleanup.test.ts` |
| Integration leaf minimum 8 (including legacy), trimmed manual tokens, manual/channel input validation and independent patterns | `services/security/integration-credential-entries.test.ts`, `content-safety.test.ts`, `routes/integrations.test.ts`, `services/integrations/channels/connections.test.ts` |
| Integration storage/refresh/rotation/delete, conservative cache transition and encrypted durable one-hour retirement across restart/peer refresh with original expiry | `services/secrets/store.test.ts`, `services/integrations/authorization/refresh-service.test.ts`, `services/security/content-safety-registry.test.ts` |
| One-time legacy env bootstrap, protected DB authority/marker without encryption key, restart/missing/corrupt row behavior, ignored direct edits, notices, 256 KiB cap and throttled refresh | `services/security/squad-env-secret-source.test.ts`, `services/security/squad-env-detection-repository.test.ts`, `routes/squad-env.test.ts`, `services/squad/env.test.ts` |
| Trusted first service creation: empty new squad has no false notice, bounded legacy promotion registers values; oversized legacy promotion preserves full content/runtime cleanup and atomically records oversized/no entries | `services/squad/env.test.ts`, `services/sandbox/exposure-cleanup.test.ts`; real startup fixtures: `services/sandbox/ensure.test.ts` |
| Negative signature/hash caching avoids repeated reads of unchanged mismatches/null hashes; changed signatures and API/service/peer authority updates reevaluate | `services/security/squad-env-secret-source.test.ts` |
| Bounded GET 413/409 without editable substitutes, byte/growth limits, no file mutation; error/pending UI and smaller-file recovery | `services/squad/env-settings-read.test.ts`, `routes/squad-env.test.ts`, `apps/web/src/components/squads/SquadEnvConfig.test.tsx` (repo-relative) |
| Env output-only matching including failed-query attribution; public/ordinary-value exclusions; app env writes allowed, integration tool input refused | `services/security/squad-env-secret-source.test.ts`, `content-safety.test.ts`, `stored-secret-tool-containment.test.ts`, `tool-output-redaction.test.ts` |
| Active skill/prompt text, six deploy script examples, channel setup, honest legacy deploy option help, operator-only docs | `scripts/integration-credential-guidance.test.ts` (repo-relative), `lib/utils/cli-help.test.ts` |
| Seed/template updates preserve custom overrides; normal materialization refresh | `services/config-sync/skill-sync.test.ts`, `agent-type-sync.test.ts`, `services/agent/skill-materializer.test.ts` |
| Channel plugins never deliver exec credentials; Telegram webhook stays Core-owned | All-assigned regression above; `services/integrations/channels/plugins.test.ts`, `lifecycle.test.ts` |

Cleanup acceptance deliberately allows **pending** unreachable targets and
**failed** targets with a visible reason and delayed retry. No execution gate is
introduced. A target is not done until regenerated environment and retired-file
removal are acknowledged; existing processes are not stopped or scrubbed. Consult
[automatic cleanup](../upgrade/secret-exposure-retirement.md) instead of assuming
all copies are clean immediately after upgrading. Arbitrary old exposed values
are never migrated. No deployment, live cleanup or credential inspection is
part of this validation.
