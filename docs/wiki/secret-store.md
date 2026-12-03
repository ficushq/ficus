# Operator encrypted storage reference

This is an operator/developer implementation reference, not agent credential
delivery guidance. Arbitrary stored keys are not delivered to squads. Agents use
[assigned integrations and per-command exec](integration-execution.md); custom
application secrets use squad Environment Variables or human-directed files.
There is no squad/global/per-agent key delivery feature.

The SecretStore manages application secrets encrypted at rest in the database, replacing direct `process.env` usage. It provides an in-memory cache for fast reads, env-var migration on startup, and change listeners for downstream consumers.

## Overview

```
process.env (seed)          DB (secrets table)           In-memory cache
┌──────────────┐       ┌─────────────────────┐       ┌──────────────────┐
│ ENV vars     │──────▶│ AES-256-GCM         │──────▶│ Map<key, value>  │
│ (initial     │ migrate│ encrypted values    │ load  │ (fast reads)     │
│  values)     │       │ + IV per row        │       │                  │
└──────────────┘       └─────────────────────┘       └──────────────────┘
                              ▲                              │
                         admin edits                    secretStore.get(key)
                         via Settings UI                (cache → env fallback)
```

## How It Works

### Initialization

On startup, the SecretStore:

1. Loads `FICUS_ENCRYPTION_KEY` from the environment (required for DB encryption)
2. Decrypts and loads all secrets from the DB into an in-memory cache
3. Migrates env vars into the DB for any known keys not already stored

If `FICUS_ENCRYPTION_KEY` is not set, the store runs in **read-only env-fallback mode** — `get()` returns `process.env[key]` directly, and `set()`/`delete()` throw errors.

### Reading Secrets

`secretStore.get(key)` checks the in-memory cache first, then falls back to `process.env`. Feature-owned retired keys are exceptions: they never fall back to old host variables. In particular, the six deployment-token names are permanently ignored after their one-time connection migration. See [deployment upgrade](../upgrade/deploy-provider-connections.md).

### Writing Secrets

`secretStore.set(key, value, updatedBy)` encrypts the value with AES-256-GCM, upserts into the DB, updates the local cache, and notifies listeners. It then publishes `secret_changed` with the key only. The peer rereads that key from the authoritative DB; secret values never travel through local-events.

### Env Migration

On every startup, the store scans `KNOWN_KEYS` against `process.env`:

- **Key in env but not in DB** → Insert with `updatedBy: 'env'`
- **Key in env and DB with `updatedBy: 'env'`**, value differs → Update (env changed)
- **Key in DB with `updatedBy: 'admin'`** → Never overwrite (admin takes precedence)

This allows env vars to seed initial values while admin-set values always win.

### Change Listeners

Consumers can register callbacks via `secretStore.onChange(listener)`. The listener receives the key and new value (or `undefined` on delete). Used by the K8s sandbox manager to sync auth credentials to pods when secrets change.

### Periodic Refresh

Both API and worker process-local caches call `startPeriodicRefresh()` to reload authoritative DB state every 60 seconds. Key-only local-events invalidation remains the fast path, while the poll self-heals a missed event.

## Encryption

`apps/core/src/services/secrets/crypto.ts`

- **Algorithm**: AES-256-GCM with 16-byte IV and 16-byte auth tag
- **Key**: `FICUS_ENCRYPTION_KEY` env var — either a 64-char hex string (used directly as 32 bytes) or any other string (SHA-256 hashed to derive 32 bytes)
- **Storage**: Each DB row stores hex-encoded `encryptedValue` (ciphertext + auth tag) and `iv`

## Known Keys

The store has a fixed list of known secret keys used across the application:

| Category      | Keys                                                                                 |
| ------------- | ------------------------------------------------------------------------------------ |
| Auth          | `FICUS_PASSWORD`                                                                     |
| AI Providers  | `OPENAI_API_KEY`, `PROVIDER_AUTH_DATA`                                               |
| Git           | `GIT_USER_NAME`, `GIT_USER_EMAIL`                                                    |
| Linear        | `LINEAR_WEBHOOK_SECRET` (legacy; one-time import into integration webhook settings)  |
| Chat (legacy) | `DISCORD_*`, `SLACK_*`, `TELEGRAM_*` — migrated into integration connections on boot |
| Push Notif    | `VAPID_SUBJECT`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`                             |
| Apple Push    | `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID`, `APNS_ENV`           |
| Google Cloud  | `GOOGLE_SERVICE_ACCOUNT_JSON`                                                        |

`PROVIDER_AUTH_DATA` is a special JSON blob managed by the [Provider Auth](provider-auth.md) system, not edited directly.

## API Endpoints

The legacy `/api/secrets` endpoints are protected by auth middleware. Integration-owned credentials are omitted and cannot be read or changed here, even when their internal storage still uses a known key listed above. Configure them through their integration cards. The exe.dev infrastructure key is hidden and inaccessible through this API on hosted instances.

| Method   | Endpoint | Description                                   |
| -------- | -------- | --------------------------------------------- |
| `GET`    | `/`      | List all known keys with metadata (no values) |
| `GET`    | `/:key`  | Get a secret's decrypted value                |
| `PUT`    | `/:key`  | Set a secret value                            |
| `DELETE` | `/:key`  | Delete a secret                               |

The list endpoint returns `{ key, isSet, updatedAt, updatedBy }` for every known key, regardless of whether it's set. Values are never included in the list response.

### Save-time validation

GitHub tokens, including the former deployment token, are no longer configured here. Connect an account in Settings → Integrations → GitHub and assign it to a squad. See [GitHub connections](github-integrations.md). Retired token keys are hidden and new writes are rejected; existing stored token values can be explicitly deleted. GitHub webhook secrets are imported into integration-owned storage on startup and are no longer accessible through this API. See the direct delivery setup in the GitHub connections guide.

## Implementation

| File                                       | Purpose                                                        |
| ------------------------------------------ | -------------------------------------------------------------- |
| `apps/core/src/services/secrets/store.ts`  | `SecretStore` class — cache, sync, migration, change listeners |
| `apps/core/src/services/secrets/crypto.ts` | AES-256-GCM encrypt/decrypt helpers                            |
| `apps/core/src/routes/secrets.ts`          | API routes                                                     |

Each process owns a process-local singleton accessed via `getSecretStore()` and initializes it before dependent services. The database remains authoritative across both caches.

## Squad GitHub Identity Overrides

Squads can opt into a different GitHub/git identity for sandbox operations by storing non-secret metadata under `metadata.githubIdentity`:

```json
{
  "githubIdentity": {
    "gitUserName": "Squad Bot",
    "gitUserEmail": "squad-bot@example.com"
  }
}
```

GitHub accounts and webhook signing are configured through **Settings → Integrations → GitHub**.
Choose accounts in the squad's integration settings. Set non-secret commit author overrides with:

```bash
ficus squad set-meta <squad-id> githubIdentity '{"gitUserName":"Squad Bot","gitUserEmail":"squad-bot@example.com"}'
```

### Commit author resolution

Every runtime gets its commit author from `resolveGitIdentity` (`apps/core/src/services/sandbox/git-identity.ts`). Each of the name and the email is resolved on its own, and the first source that sets it wins:

1. The squad's `githubIdentity` metadata.
2. The author defaults of the squad's GitHub connection.
3. The Git Author settings (the `GIT_USER_NAME` / `GIT_USER_EMAIL` secrets).
4. The Ficus fallback: `Ficus` / `ficus@noreply.ficus.sh`.

A connected GitHub account outranks the Git Author settings: they are the author for an instance with no account, not an override of one. A squad that needs a different author than its account sets its own identity (source 1). The git config of the machine running Core is not a source on any runtime.

The fallback only fills a half that nothing else set. It exists so a box on an install with no GitHub connection and no configured author can still commit.

In Docker, Kubernetes and VM boxes, a chosen half (sources 1 to 3) reaches the box as `GIT_AUTHOR_*`, `GIT_COMMITTER_*` and `GIT_USER_*`, which outrank every git config file in the box, so a stale repository `[user]` cannot reattribute it. A fallback half must not do that, because nobody chose it: a repository's own `[user]` or a `~/.gitconfig` seeded in the box should still win. It travels as `FICUS_GIT_FALLBACK_NAME` / `FICUS_GIT_FALLBACK_EMAIL` instead, and the sandbox server (`fallbackGitConfigEnv` in `packages/sandbox-server/src/services/env.ts`) points each command's `GIT_CONFIG_SYSTEM` at a generated file that sets the fallback and includes the image's real system config. That is git's lowest precedence, so system, global and repository config all win over it. If the real system config path cannot be found, the fallback goes through git's own env so commits still succeed. Boxes running a sandbox server older than this change ignore the fallback names and behave as before.

On the host runtime (Ficus Desktop) every half, the Ficus fallback included, is exported as `GIT_AUTHOR_*` / `GIT_COMMITTER_*`, so agents never commit as the operator by accident. See [Git author on the host runtime](host-runtime.md#git-author).

Repository credentials always come from an assigned [GitHub integration connection](github-integrations.md). Legacy `GH_TOKEN`, `GITHUB_TOKEN`, and token-key metadata overrides are no longer consumed.
