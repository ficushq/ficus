# Settings Page

The Settings page (`/settings`) is the central place to configure user preferences, AI providers, feature-owned credentials, and all config entities (agent types, squad presets, channels, notification rules).

## Layout

Settings has searchable, permission-aware navigation split between Personal and Administration. Administration is grouped into Work, Access, Configuration, Infrastructure, and Operations. Account is the default personal page, followed by Appearance, App, Notifications, Paired Devices, Sessions, and Help & feedback. AI Providers and Integrations use searchable card directories. Workflows, Agents, Voices, Skills, Integrations, and Features are under Work, in that order; AI Providers is under Infrastructure. Enabled integrations appear before disabled ones.

Assistant & Memory is under Infrastructure. Agent Execution is inside Operations → System. The former Features page (`?section=features`) is retired: its links still resolve to Assistant & Memory, or System when targeting the concurrency limit. The current Features page at the bottom of Work uses `?section=work-features` and holds instance-wide work features such as [work stream summaries](work-stream-summaries.md) and [People summaries](squad-people.md). Old Agent Execution links also resolve to System. The Channels link resolves to Integrations, where Discord, Slack, and Telegram now have their own cards.

The active page is stored in the URL query string (`?section=integrations`). Mobile uses a section picker; desktop uses a scrollable sidebar. Search links include setting targets, so moving a setting does not require hunting through the page.

System Updates reads the current deployment mode and run history from the backend. It does not cache update runs in browser storage or infer runtime mode from a previous run.

Inside Ficus Desktop, System Updates shows the app's native updater instead of the git updater: installed app version, bundled Core commit, check/download progress, and **Restart to update** once an update is ready. When a desktop-managed instance (`flavor.supervisor` is `desktop`) is opened in an ordinary browser, the page only explains that updates come from the desktop app's **Check for Updates…** menu item and stops polling the git updater.

## User Sections

### Notifications

**Push Notifications** — Enable/disable browser push notifications for the current device. Shows a list of all registered devices with the ability to remove individual subscriptions. The current device is labeled.

**Notification Sounds** — Toggle the in-app ping sound that plays when an agent or chat finishes responding.

### Appearance

**Theme** — A grid of preview dots: the built-in themes (Ficus, the default, then Iris, Harbor, Ember, the six BigBrain palettes and High contrast last), the user's own saved theme presets, and the active shared preset if it isn't already one of theirs. Each dot is that theme's color-wheel swatch with its name underneath; the active one is ringed. Picking a built-in deactivates any active preset (kept in the library, not deleted); picking a preset applies it. Below the grid, a **Light/Dark/System** segmented control sets appearance — disabled with an explanatory hint for unified themes (High contrast), which have one appearance. The setup page (**Set up Ficus**) has its own equivalent **Appearance** control. The choice is stored per browser. With no stored choice, browsers use light and Ficus Desktop uses **System**. The **My themes** library below manages presets (new/edit/rename/share/duplicate/export/delete); see [custom themes](theme/custom-themes.md).

### App

**App Installation** — PWA install prompt. Shows platform-appropriate instructions (iOS share sheet, Chrome install button). Displays an "Update Available" banner when a new service worker is ready.

**Offline Cache** — Shows cached API response count, cache size, and last update time. Button to clear the offline cache.

### Account

In passkey mode, Account shows the user profile and controls to add, rename, or remove passkeys; the final passkey cannot be removed. **Add a passkey for another address** asks for a passkey confirmation, then shows a one-time link and code (15 minutes, single use) that adds a passkey for this account at another allowed address of the server through the `/add-passkey` page; it removes nothing (see core-auth). Sign out clears the browser session. Bootstrap/password mode has a limited account view. If authentication is not configured, the page directs the operator to deployment configuration rather than a secret editor.

### Paired Devices and Sessions

**Paired Devices** lists paired clients (mobile, CLI, Ficus Desktop, Ficus Paper and Pi Roam) and supports individual revocation. **Sessions** lists active browser sessions and can revoke one or all sessions.

### Help & feedback

**Help & feedback** (and the **Send feedback** link in the desktop footer) opens the "Send feedback to Ficus" form for any signed-in person. Core forwards the report to the Ficus platform (`POST /api/product-feedback`, which calls the platform's `/api/instance-feedback`) with the instance credential it already holds: the tenant credential on Ficus Cloud, or the **Connect Ficus account** credential on a self-hosted server. That credential never reaches the browser. The report is always linked to the instance owner's Ficus account. **Include my name and email** (on by default) adds the person's Core display name and email; when it is off, no submitter details are sent. Besides the category and message, only the Core version and the current page path are sent. A self-hosted server that is not connected shows the form disabled with a link to Mobile & Pro. This is unrelated to GitHub feedback moderation.

### Access

Users, Roles, System Tokens, and Sign-up appear according to the caller's permissions. They manage accounts and role assignments, scoped automation tokens, and registration policy. Navigation visibility is not a substitute for the backend's permission checks.

## Workspace, Infrastructure, and Operations

### AI Providers

Connect agent-model accounts via API key or supported subscription OAuth. Provider cards show accounts, enable state, and connection status; model-provider enable states control selection and fallback. OpenAI API services for voice and embeddings are configured separately in Integrations.

> **Requires `FICUS_ENCRYPTION_KEY`.** Credentials are written to the encrypted
> feature-owned storage, so without the key credential mutations fail with
> `Cannot mutate secrets: FICUS_ENCRYPTION_KEY not configured`. Generate one with
> `echo "FICUS_ENCRYPTION_KEY=$(openssl rand -hex 32)" >> .env` and restart the
> api + worker. There is no file-based alternative.

Built-in subscription providers include (Anthropic is API key only; Anthropic
does not permit third-party products to use Claude Pro/Max logins. Google is
also API key only for Gemini models; Google's terms do not permit third-party
products to use Antigravity logins):

| Provider       | OAuth Login      | Description                        |
| -------------- | ---------------- | ---------------------------------- |
| OpenAI         | ChatGPT Plus/Pro | GPT and o-series models            |
| GitHub Copilot | GitHub Copilot   | GitHub Copilot subscription models |

Credentials stored under a provider that is no longer built in (for example the
retired `google-antigravity` and `gemini-cli` logins) still appear as custom
provider cards, where they can be removed.

**Actions per provider:**

- **Login with [Provider]** — Follow the provider-specific flow. Device login displays a code to enter on the provider site and detects completion automatically. Browser/code flows request the returned authorization code or redirect URL when needed. OpenAI Codex offers device login as the primary option and browser login as an alternative.
- **Set API Key** — Enter an API key directly (password field).
- **Change Key / Re-login** — Update existing credentials.
- **Remove** — Delete stored credentials.

Cards distinguish API-key and OAuth accounts and show whether usable credentials are configured. Available login methods depend on the provider.

### Assistant & Memory

Controls Voice assistant (`ASSISTANT_REALTIME_ENABLED`), Voice dictation (`TRANSCRIPTION_ENABLED`), and Semantic memory search (`EMBEDDINGS_ENABLED`). All three require an enabled, configured **OpenAI API services** integration. This page exposes that same integration connection; feature switches do not change agent-model accounts. Voice dictation defaults on and controls transcription independently of realtime voice. Turning it off hides dictation microphones and shortcuts in chats and question replies, and the transcription endpoint rejects uploads. ChatGPT subscription login under AI Providers does not supply these API credentials.

Message read-aloud uses **Integrations → Google Cloud**, with its own enable switch and service-account JSON or server Application Default Credentials. It is separate from the Realtime Assistant conversation.

### Git and infrastructure credentials

Secrets & Keys has been removed. **Git** shows global author overrides alongside the connected GitHub account's defaults. **Machines** contains the exe.dev account key on self-hosted installations only; hosted tenants cannot view or change it. The bootstrap admin password stays in deployment configuration, while personal authentication is managed under **Account**.

Third-party credentials belong to **Integrations**, including **Apple Push** (APNs) and **Web Push** (VAPID contact address). Saved secrets are never revealed. Existing push credentials and browser signing keys are preserved, and global switches control delivery. New push integrations start disabled; configured installations retain delivery on upgrade.

Initial setup at **/onboarding** includes AI provider selection and authentication, GitHub connection, and first squad creation inline. GitHub connection enables its integration and makes the first account the global default. Browser authorization returns to onboarding; device authorization shows its code inline. Advanced connection settings remain in Settings. Only these three steps count toward setup progress; GitHub can be skipped when repository access is not needed. Decision models, Public voice from GitHub (with `agent-types:update`), Voice & memory, team invitations, and chat channels are optional tools, with no checklist completion state or skip actions. Public voice account selection requires `agent-types:update` plus instance `integrations:use`, not integration-administration read access. The Voices section accepts read or update access, but profile-body queries still require `agent-types:read`; the existing page-entry policies remain unchanged. Public voice setup waits for a connected GitHub account, creates a new named profile and assigns it to the squad created in this session (otherwise the newest squad), unless that squad has its own custom voice, in which case it saves the profile only and explains why; it never clears a custom voice. It never changes the default profile. Without a squad it saves only, with later assignment from Settings → Voices; assignment failures offer an assignment-only retry. See [Public voice](public-voice.md#web).

Team invitations stay inline with a list of members and pending invitees. Links created in the current session can be copied individually. Older invitation links cannot be recovered; **Create invite link** replaces the previous link without emailing it. Discord, Slack, and Telegram are all shown as integration cards inline, including independent global enablement, credentials, and channel routing settings. Remote hosts are configured only in Administration settings.

### Workflows

**Administration → Workflows** is the shared preset catalog. Search styles, preview their flows, and create, duplicate, edit, enable, disable, or delete presets. Flow diagrams scroll within their containers. Editing uses the catalog revision to reject stale saves; existing work streams keep their snapshotted definitions.

The page requires `workflows:read`. Create/duplicate, edit/enable/disable, and delete actions require `workflows:create`, `workflows:update`, and `workflows:delete` respectively, respecting each preset's scope. New presets created here are available instance-wide; existing squad and personal presets retain their scope.

Squad settings select a default and alternative presets and record guidance on when to use them. **Manage workflows** links to the catalog when the user has global read access. **Solo** is selected for new squads in the create modal and onboarding. Squad settings require a default when saving; older squads with no saved default are prompted to choose one, with Solo preselected. Previously saved inline flows are preserved and previewable.

### Agents

The Agents page keeps the Types, Model tiers, and Shared prompts views. Its existing `/settings?section=agent-types` URL remains valid.

CRUD management for agent type definitions. Each agent type defines a model, system prompt, skills, extensions, and tool allow/deny lists.

**List view** — Sorted alphabetically. Each row shows:

- Name and ID
- Status badges: `Disabled` (gray), `Modified` (yellow, has template drift), `Custom` (blue, admin-created without drift)

**Expand a row** to see the edit form with fields:

- Name, Model, Description
- System Prompt (monospace textarea)
- Skills, Extensions, Tools Allow, Tools Deny (comma-separated lists)

**Actions:**

- **Compare to Template** — Opens the template diff dialog (only shown for template-based items that have been edited by admin).
- **Export YAML** — Copies the YAML representation to clipboard.
- **Enable / Disable** — Toggle availability. Protected agent types (`manager`, `system-manager`, `consultant`) cannot be disabled or deleted.
- **Delete** — Only available for custom (non-template) agent types that aren't protected.
- **+ Add New** — Form to create a new agent type with all fields.

### Voices

Voices is a standalone page immediately below Agents in Work, at `/settings?section=voices`. It manages the named public voice profiles assigned to squads: size, assigned squads, an editor with five surface rows and a byte meter, revert for the shipped `default`, disable, delete for admin-created profiles, and a Derive card that drafts a profile through a chosen squad's GitHub connection. `agent-types:read` sees it read-only; `agent-types:update` manages it. See [public voice](public-voice.md).

### Squad Presets

CRUD management for squad preset definitions. Similar pattern to Agents.

**Fields:**

- Name, Description, Purpose
- Default Agents (comma-separated agent type IDs)
- Manager Instructions (textarea)
- Schedule Templates (JSON array)

**Actions:** Same as Agents — Compare to Template, Export YAML, Enable/Disable, Delete (non-template only), + Add New.

### Channel integrations

Discord, Slack, and Telegram each have a card in Integrations. Enable a card, paste the bot token (and Slack signing secret); Ficus validates it, shows the discovered identity, the webhook URL to give the provider, and a **Default squad** picker that creates the routing entry. Saved secret values are never returned to the browser. Disabling an integration stops its transport access without deleting credentials or routes. Existing configured bots retain their enabled state on upgrade.

Channel routing (per-channel overrides) stays in the existing channel system, with CRUD management embedded inside each provider’s card.

**Fields:**

- Name, Provider (discord/slack/telegram — read-only after creation)
- Provider-specific config:
  - Discord: Guild ID
  - Slack: Team ID
  - Telegram: Bot ID
- **Linked Squads** — Either "All squads" (wildcard `*`) or a specific set. Uses pill-style tags with × remove buttons and a dropdown to add more.
- **Default Squad** — Dropdown filtered to linked squads.
- **Channel → Squad Map** — JSON object mapping channel IDs to squad IDs for routing.

**Actions:** Same CRUD pattern — Compare to Template, Export YAML, Enable/Disable, Delete (non-template only), + Add New.

### Notification Rules

Configure which notification channels receive which events.

**Desktop notifications** — Inside a Ficus Desktop build that supports it, a personal switch turns the app's OS alerts for inbox updates on or off. It is stored by the desktop app, not in notification rules, so it does not need `settings:write`.

**Channels section** — Checkboxes to globally enable/disable each channel: `push`, `console`, `discord`, `slack`, `telegram`.

**Rules section** — One card per event type. Each card shows the event name (e.g. `workStream.blocked`) and pill-style channel buttons. Click a pill to toggle that channel for the event. Disabled channels appear dimmed.

Known events:

- `workStream.blocked`, `workStream.review`, `workStream.done`, `workStream.created`, `workStream.updated`
- `inbox.messageReceived`
- `execution.completed`, `execution.failed`

Use the "Add rule for event…" dropdown to create rules for events that don't have one yet. Rules can be removed individually.

**Actions:** Compare to Template, Export YAML, Save (applies all changes at once).

### System

Agent Execution settings, including the instance concurrency override, live here. **Machine host slot budget** sets how many claims on host-shared slot pools one machine host allows at once across all squads: unset follows each machine's size, a number fixes it, and 0 turns host budgets off ([host slot budget](machines/host-slot-budget.md)). Maintenance pause safely pauses agent execution and requeues active turns. Read, write, pause, and restart controls follow their respective permissions.

Restart button for the API and worker processes. Shows a warning that active agent executions will be interrupted. Displays restart progress with a spinner: "Sending restart signal…" → "Waiting for server to shut down…" → "Waiting for server to come back online…" → auto-clears.

### Spend

Settings → Spend (Operations; needs `usage:read`, which only admins have by default) shows what model calls cost, from the inference cost ledger ([`inference-usage.md`](inference-usage.md)):

- Three tabs, **Spend**, **Tokens** (`?section=spend&tab=tokens`) and **Compare models** (`&tab=compare`). The period and filters are shared, so switching tabs keeps them, as it does the grouping of the first two and what is being compared. Everything below except the period picker, Tokens and Compare models themselves is on the Spend tab.
- A period picker (7, 30 or 90 days, this or last month, or a custom range of UTC days).
- The total, made of what calls billed plus one line per subscription account (its monthly fee, counted by day for part of a month), and a projection for this month. A low-key "Preview without subscriptions" shows every call at list price with no fees instead; with it on, the chart and breakdown show list prices too.
- A daily chart, the top work streams and agents, and a breakdown by any dimension (feature, provider, model, account, billing, squad, work stream, agent, person), optionally split by a second. Clicking a value narrows the whole view to it; filters show as removable chips.
- Subscriptions: each account's plan ("Detected" or "Set by you"), a plan picker and a monthly price override (`provider-auth:write`). An unknown plan counts no fee until one is chosen.
- Tokens: totals for uncached input, cache reads, cache writes and output, the cache hit rate, the effective list price per million tokens, a daily chart of the four, and the same breakdown with the split and hit rate, ordered by tokens. See [token counts and cache hit rate](inference-usage.md#token-counts-and-cache-hit-rate).
- Compare models: the period's usage priced on other models, all of it on each of several models or model by model, from catalog prices or prices typed in by hand (saved in the browser), with a cache hit rate slider and a monthly projection beside what was paid. See [compare models](inference-usage.md#compare-models).
- How long per-call rows are kept (`INFERENCE_USAGE_RETENTION_DAYS`, 180 days by default, at most 365; `settings:write`). Daily totals are kept indefinitely.

AI Providers shows a subscription account's plan under its status and links here.

## Cross-Cutting Features

### Template Diff Dialog

Available on Agents, Squad Presets, Channels, and Notification Rules. Opens a modal showing a line-level diff between the current admin-edited config and the original YAML template.

- Red lines = template (removed/changed from)
- Green lines = current (added/changed to)
- Long unchanged sections are collapsed with "⋯ N unchanged lines"
- **Revert to Template** button overwrites all customizations (with confirmation)

The "Compare to Template" link only appears when:

1. The item has a backing YAML template (`hasTemplate` is true)
2. The item was last updated by an admin (`updatedBy === 'admin'`)

### Protected Items

- **Agent types** `manager`, `system-manager`, and `consultant` cannot be disabled or deleted.
- **Template-based items** (any entity with `hasTemplate`) cannot be deleted — only disabled. This prevents losing config that would be recreated from templates on restart anyway.

### YAML Export

Every config entity (agent types, squad presets, channels, notification rules) can be exported as YAML. The "Export YAML" button copies the formatted YAML to the clipboard.

### Workspace Indexing

Workspace indexing settings (include/exclude patterns, reindex button, scan results) are **not** in global settings. They live in the per-squad settings tab at `/squads/:id` in the `WorkspaceIndexingSettings` component.

## Component Locations

| Component                              | Path                                                              |
| -------------------------------------- | ----------------------------------------------------------------- |
| Settings page                          | `apps/web/src/components/SettingsPage.tsx`                        |
| Git settings (internal SecretsSection) | `apps/web/src/components/settings/SecretsSection.tsx`             |
| AI Providers section                   | `apps/web/src/components/settings/ProviderAuthSection.tsx`        |
| Assistant & Memory                     | `apps/web/src/components/settings/AssistantMemorySection.tsx`     |
| Settings navigation registry           | `apps/web/src/components/settings/settingsSections.ts`            |
| Integrations section                   | `apps/web/src/components/settings/IntegrationsSection.tsx`        |
| Agents section                         | `apps/web/src/components/settings/AgentTypesSection.tsx`          |
| Voices section                         | `apps/web/src/components/settings/VoicesSection.tsx`              |
| Squad Presets section                  | `apps/web/src/components/settings/SquadPresetsSection.tsx`        |
| Channels section                       | `apps/web/src/components/settings/ChannelsSection.tsx`            |
| Notification Rules section             | `apps/web/src/components/settings/NotificationsConfigSection.tsx` |
| Template Diff dialog                   | `apps/web/src/components/settings/TemplateDiffDialog.tsx`         |
| System Updates section                 | `apps/web/src/components/settings/SystemUpdateSection.tsx`        |
| Ficus Desktop updates panel            | `apps/web/src/components/settings/DesktopUpdatePanel.tsx`         |
| Workspace Indexing (squad-level)       | `apps/web/src/components/squads/WorkspaceIndexingSettings.tsx`    |
| Query options                          | `apps/web/src/queryOptions.ts`                                    |
| Query keys                             | `apps/web/src/queryKeys.ts`                                       |
| Secrets API                            | `apps/web/src/api/secrets.ts`                                     |
| Provider Auth API                      | `apps/web/src/api/providerAuth.ts`                                |
| Config API (channels, squads, etc.)    | `apps/web/src/api/config.ts`                                      |

## Squad settings

The squad tab and settings registry is `apps/web/src/lib/squadNavigation.ts`.
Squad settings use ten pages grouped by purpose:

- **General:** avatar, name, description, and discovery by other squads. A **Danger zone** at the bottom holds **Archive squad**; it appears only with `squads:delete`, independent of `squads:update`, and opens the typed confirmation.
- **Instructions:** shared squad context, instructions for individual agent types, and **Slot Pools**. The Slot Pools card lists each pool's capacity, claim timeout, usage guidance and live usage (in use, queued, oldest wait, holders). `slots:write` can add pools, edit capacity, timeout and guidance inline, enable or disable a pool, and unregister it after a confirmation (a busy pool shows the server's refusal). `slots:use` sees it read-only; without either permission the card says so. Guidance reaches every agent prompt through a generated Slot Pools section, so it does not belong in the squad context.
- **Voice:** how this squad's agents write public text: Instance default, an assigned profile, or a custom voice; per-surface entries that add to or replace it; a byte meter against the 2,000-byte cap; a preview that rewrites a sample comment; and a draft derived from a GitHub user's writing. Editing needs `squads:update`; others see the resolved voice. See [public voice](public-voice.md).
- **Work:** default and alternate flows, selection guidance, concurrency limits, auto-parking, and merge policies.
- **Integrations:** enabled apps, account selection, routing, and Git author overrides.
- **Notifications:** where this squad's notifications are delivered; credentials remain in global integration cards.
- **Workspace:** host directory or sandbox lifecycle and logs, plus environment settings. The backend's runtime determines which controls appear.
- **Storage:** this squad's storage breakdown: box homes on each machine, their workspace and memory folders, agents, growth, measurement age and scan state, plus the squad's files stored by Ficus. The page and its navigation item appear only to users holding `storage:read` in that squad; a `?section=storage` deep link waits for permissions, then falls back to General without it. It is read-only like the endpoint, with no Refresh; the rows' **Make dormant** and **Remove now** actions keep their own `agents:terminate` and `system:cleanup` checks. See [Squad storage](permissions.md#squad-storage).
- **Memory:** embedding configuration, workspace indexing, and memory synchronization.
- **Remote access:** SSH keys, known hosts, SSH configuration, and remote hosts.

Old Workflows, Policies, Sandbox, Environment, SSH, and Remote hosts links still resolve to the corresponding new page. Search targets for capacity and host directories follow their new owners. Saving a page updates only its fields, so unrelated settings are not overwritten.

### Squad application secrets and integration accounts

Squad **Workspace → Environment Variables** is for custom application values,
including custom secrets. They are visible to agents and terminals. Human-directed
files in squad/agent workspaces are another custom-secret path. Do not put
integration tokens in either place: connect accounts in **Settings → Integrations**,
then assign them in the squad’s **Integrations** tab. There is no key allowlist or
per-agent credential panel. Assigned CLIs use per-command wrappers; human terminals
use their own logins. Channel tokens belong only in their owning integration cards.

Environment content is limited to **256 KiB** (UTF-8 bytes). Existing content is
snapshotted once for output-only redaction, then only saves through Settings or
the Environment API/service register trusted values. Later direct disk edits are
ignored for detection and produce an Environment notice; Save can register even
unchanged content. This is not input refusal or a workspace-file scanner. Public
and short ordinary values are excluded; see [detection boundaries](integration-execution.md#detection-boundaries).
Oversized files cannot be edited here: reduce the file outside Settings, reload,
then save to register it. Failed/unsafe reads show an error without editable partial
or empty content; saving is disabled during reads. Failed reads and over-cap
rejected writes leave the existing file unchanged.

The cap still applies to ordinary API/service writes. Only service-owned legacy promotion
during runtime regeneration/cleanup preserves a larger existing custom `.env`
intact in `env.user`, atomically recording `oversized` with no entries for detection.
Runtime cleanup does not stall on this size; the oversized notice remains until
smaller content is explicitly saved. Trusted first creation of an empty new-squad
file or bounded legacy file registers it without an initial manual save. A raw
on-disk edit is not this service-owned promotion and grants no detection authority.
