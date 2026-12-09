# Core API Authentication

Ficus authenticates people with accounts and passkeys, browser sessions, and revocable device tokens. Route permissions govern access to resources. `FICUS_PASSWORD` remains a bootstrap/legacy credential while no administrator has a passkey; it is not the normal credential for an established instance.

## Security Model

User identities resolve permissions from role assignments, including squad-scoped access. Agents and scoped system API tokens have their own identities and authorization rules. Authentication establishes the caller; each protected route also checks authorization.

`FICUS_PASSWORD` is read through the [Secret Store](secret-store.md), including deployment configuration. Setup generates it to protect first-admin registration. When configured, the first-user registration flow requires a valid bootstrap-password identity. A bare installation without it permits first-user registration without that bootstrap gate, but protected API routes still require an identity. Removing `FICUS_PASSWORD` does not turn off account authentication or open all routes.

Password login and password bearer authentication stop working once an admin has a passkey. They remain available when admin records exist but no admin has a passkey, such as a restore that removed origin-bound credentials.

### Finishing first-admin setup

The bootstrap password resolves to a `legacy` identity. It passes administrator permission checks but belongs to no person. `GET /api/auth/validate` returns the caller's `identityType`. For the bootstrap identity it also returns `firstAdmin`: whether an admin record exists, and which enabled accounts without a passkey are waiting to become the first administrator with a passkey. When an admin record exists, only admins without a passkey are listed. Otherwise every account without a passkey is listed, including the account created by a first-admin registration whose passkey step failed.

While that list is not empty, the web app shows a finish-setup screen instead of the app. The screen creates a one-time registration link for the chosen account (`POST /api/users/:id/invite?delivery=link`). It then completes the normal link ceremony (`/api/auth/register/token/*`) in the same window. If no admin exists and the verify request carries the bootstrap identity, the account gets the admin role, as it would through `/api/auth/register/verify`. A link redeemed without the bootstrap identity grants no role. A failed passkey ceremony does not spend the link, so a retry can reuse it. After the passkey is registered, the browser holds a user session and the bootstrap password stops working.

Some routes act for one person, such as connecting accounts, subscriptions, session management, linked chat accounts and external export. They answer `403` with `code: first_admin_incomplete` for the bootstrap identity while no administrator has a passkey. Other identities that are not people get `code: user_session_required`.

## Identity Middleware

`apps/core/src/middleware/identity.ts` resolves credentials through `apps/core/src/services/auth/resolve-token.ts`. Credential extraction uses this order:

1. `Authorization: Bearer <token>`
2. `X-Auth-Token: <token>`
3. The browser's `ficus_session` HttpOnly cookie

The resolver recognizes unexpired user sessions, unrevoked, unexpired agent tokens, scoped system tokens, paired-device tokens, and the bootstrap password when eligible. Each credential kind carries its own prefix (sessions `ficus_sess_`, agent tokens `ficus_agent_`, system tokens `ficus_sys_`, device tokens `ficus_dev_`), and the resolver looks a token up only in the table its prefix names: a value minted as another kind, or under an earlier product prefix, never authenticates as one of these. Missing or invalid credentials return `401`, apart from explicitly supported public or independently authenticated routes. Route permission checks can return `403` for authenticated callers without access.

## Login Flow

`apps/core/src/routes/auth.ts`

| Method | Endpoint                  | Description                                                                                        |
| ------ | ------------------------- | -------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/auth/status`        | Login mode, admin/user presence, and whether self-registration is available                        |
| `POST` | `/api/auth/login`         | Validate the bootstrap/legacy password and set the session cookie while password login is eligible |
| `POST` | `/api/auth/login/options` | Begin a passkey authentication ceremony                                                            |
| `POST` | `/api/auth/login/verify`  | Verify the passkey response and create a user session                                              |
| `POST` | `/api/auth/logout`        | Revoke the matching browser session and clear its cookie                                           |

WebAuthn ceremonies choose their relying-party origin per request (`rpOriginForRequest` in `services/auth/web-origins.ts`): the request's `Origin` when it is in the allowlist (pinned `FICUS_WEB_ORIGIN` entries, the effective public address and `FICUS_LOCAL_APP_URL`), else the primary origin. The RP ID is that origin's host, or `WEBAUTHN_RP_ID` when it equals or is a parent of that host. A passkey therefore keeps working on the hostname it was registered on after an administrator changes the public address; nothing is migrated. A spoofed `Origin` cannot widen verification, because the chosen origin is always allowlisted and must equal the browser-signed `clientDataJSON.origin`. To use a passkey at a second hostname, a signed-in person adds one with a single-use enrollment code (see [Adding a passkey for another address](#adding-a-passkey-for-another-address)); nothing is removed. **Lost your passkey?** recovery is the destructive last resort: it needs email delivery and replaces every other passkey and session (`replaceCredentialsAfterRecovery`). The local address (`FICUS_LOCAL_APP_URL`) stays allowed with existing passkeys, and an operator can restore a previous address by setting `APP_URL` in the environment and restarting. Password login stays available while no admin has a passkey.

Passkey sessions store only the token hash in the database and expire after 30 days by default. The browser authenticates with an HttpOnly cookie rather than saving the password in JavaScript-readable storage. Cookie security attributes follow the deployment's origin and HTTPS configuration; CSRF middleware protects cookie-authenticated browser mutations. Explicit bearer clients remain supported.

**Settings → Account** manages profile information and passkeys. **Sessions** lists browser sessions for revocation, and **Paired Devices** manages mobile and CLI credentials. Registration after initial bootstrap follows the instance's invitation and allowed-domain policy.

### Passkey attestation

Ficus requests attestation `none` and never uses attestation results (the authenticator's make and model). Every passkey registration (first-admin registration, registration and recovery links, **Settings → Account** and enrollment codes) goes through `verifyRegResponse` in `services/auth/webauthn.ts`. It accepts only two attestation statements:

- `none` with an empty statement. Browsers normally return this when attestation `none` is requested: Chromium, Safari and Firefox replace an authenticator's certificate-based attestation with it. Platform passkeys and password managers such as iCloud Keychain and Google Password Manager send it themselves.
- `packed` self-attestation (`alg` and `sig`, no `x5c`). The credential key signs its own registration, and Chromium passes it through because it identifies nothing.

A statement with an `x5c` certificate chain, or any other format (`fido-u2f`, `android-key`, `android-safetynet`, `tpm`, `apple`), is refused before the WebAuthn library processes the response. Ficus does not request or use those certificates, so refusing them removes certificate-chain processing from registration. The refusal is an ordinary failed ceremony: the route answers `401 Verification failed`, nothing is stored, the challenge is spent, and Core logs the reason under `webauthn`. Full signature, challenge, origin and RP ID verification still runs for accepted statements.

## Device pairing & device tokens

The mobile app authenticates with a **per-device bearer token** (prefix `ficus_dev_`) rather than the shared password. Tokens are minted via a short-lived pairing handshake, stored hashed, resolve to the pairing user's identity, and are individually revocable — so losing a phone never means rotating the shared password.

| Method   | Endpoint                | Auth          | Purpose                                         |
| -------- | ----------------------- | ------------- | ----------------------------------------------- |
| `POST`   | `/api/auth/pair/start`  | authenticated | Mint a single-use, short-lived pairing code     |
| `POST`   | `/api/auth/pair/claim`  | public        | Claim a scanned/linked code → device token + id |
| `GET`    | `/api/auth/devices`     | authenticated | List my paired devices (self-service)           |
| `DELETE` | `/api/auth/devices/:id` | authenticated | Revoke one of my devices                        |

These live under `/api/auth` (mounted before the global auth middleware — see [Route Ordering](#route-ordering)); `pair/start` and the device routes do their own identity check, while `pair/claim` is intentionally public so an unpaired device can redeem a code. The claim is single-use (an atomic conditional update flips `claimedAt` from NULL, closing the concurrent-claim race). The issued token is then sent as a normal `Authorization: Bearer <token>` and accepted by the auth middleware like any other bearer credential.

The mobile-side UX — QR scan, the `ficus://pair` deep link, web auto-detection, and sign-out revoke — is documented in [Mobile App → Pairing & authentication](mobile-app.md#pairing--authentication).

### CLI and Ficus Desktop browser authorization

`ficus auth login` and Ficus Desktop pairing both bootstrap a revocable device token without requiring an existing credential, using the same device-authorization flow. It creates two independent 256-bit capabilities: a verification secret carried only in the browser URL fragment and a polling secret sent only in JSON request bodies. Core stores only SHA-256 hashes. Grants expire after five minutes, enforce a durable five-second polling interval, and are consumed once.

| Method | Endpoint                   | Auth                      | Purpose                                              |
| ------ | -------------------------- | ------------------------- | ---------------------------------------------------- |
| `POST` | `/api/auth/device/start`   | public, rate limited      | Create a pending CLI or Ficus Desktop grant          |
| `POST` | `/api/auth/device/inspect` | authenticated user        | Preview the requesting CLI or Ficus Desktop instance |
| `POST` | `/api/auth/device/approve` | authenticated user + CSRF | Explicitly approve the request                       |
| `POST` | `/api/auth/device/token`   | polling capability        | Atomically mint and return one `ficus_dev_` token    |

`/device/start` accepts an optional `platform: 'cli' | 'desktop' | 'paper'` in its JSON body (default `cli`); any other value answers `400 invalid_platform`. The response echoes `platform` back, and it is a desktop-pairing support signal only when it comes back exactly `'desktop'` — an older server ignores `platform` in the request and always issues a CLI grant, so a caller must check the echoed value and discard the grant when it isn't `'desktop'` rather than treating its mere presence as support. A desktop-initiated grant defaults its device name to "Ficus Desktop" when the caller sends none, the same way a CLI grant defaults to "Ficus CLI".

The raw token is returned exactly once, stored in the CLI auth store with mode `0600`, and listed with mobile tokens under Paired Devices. Platforms are `ios`, `android`, `cli`, `desktop`, or `paper`; unknown historical values render generically. `paper` is the Ficus Paper e-paper device, which has no camera and so pairs through this flow rather than the mobile QR flow: Paired Devices labels it "Ficus Paper", the approval screen reads "Approve Ficus Paper pairing", and a grant started without a name defaults to "Ficus Paper". As with `desktop`, a caller must check that `platform` comes back exactly `'paper'`: an older server answers `400 invalid_platform`, or ignores the field and issues a CLI grant. Paired Devices labels a `desktop` token "Ficus Desktop", and the approval screen reads "Approve Ficus Desktop sign-in" for a desktop-originated request instead of the CLI wording. Web revocation and default CLI logout both revoke the token. Existing mobile QR payloads and `/pair/start` plus `/pair/claim` contracts are unchanged.

The verification URI a user is told to open is built from `FICUS_WEB_ORIGIN` (via `primaryWebOrigin()`), never from the request. Core never terminates TLS — every HTTPS deployment fronts it with caddy/nginx on plain `127.0.0.1` — so deriving the origin from the request would see `http:` and reject its own CLI; and a caller-supplied `Origin` must never be echoed into a URL a human is asked to trust. If `FICUS_WEB_ORIGIN` is missing or is not a secure origin, `/device/start` answers `400`.

Device-start rate limiting keys direct connections by Bun's socket peer address. A **loopback** peer is trusted as a proxy hop implicitly, because a same-host reverse proxy is the standard deployment and without it every caller on the instance shares one bucket. `FICUS_TRUSTED_PROXY_ADDRESSES` (comma-separated exact IPs; a CIDR range such as `0.0.0.0/0` is ignored and trusts nobody) additionally trusts non-loopback proxies. `X-Forwarded-For` is honored **only** when the peer itself is trusted, so a remote caller cannot forge its way into the chain.

### Live-connection revocation

Authentication retains the paired-device row UUID beside the RBAC identity; raw device bearers and their hashes never enter connection registries or events. Device-derived single-use WebSocket tickets retain that UUID and fail consumption after the source device is revoked or its owner is disabled.

A committed device revoke closes matching local WebSockets immediately with code `4401` and the generic reason `Authentication revoked`; matching public SSE responses are aborted and closed. Reconnects authenticate normally and fail with the existing generic unauthorized response. Work already admitted before the revoke boundary may finish, but no later WebSocket message is delegated after the local registry marks the credential revoked.

Enforcement combines synchronous local dispatch, a best-effort authenticated `local-events` API↔worker fast path, and a one-second batched database recheck. `local-events` is point-to-point, not an API-replica broadcast; the authoritative database recheck bounds missed-event and horizontal-replica exposure and makes restarts fail closed. Present device tokens have no expiry column, so active checks cover revocation and disabled owners.

Immediate live socket termination is process-local; an already-open socket on another API replica is not immediately terminated today. The durable revoke remains authoritative and blocks every reconnect regardless of process. Multi-replica API deployment is not currently supported or planned, and broadcast/ack must not be implemented here. If multi-replica deployment becomes real, distributed revocation broadcast and acknowledgement is a prerequisite before claiming immediate replica-wide live-connection termination.

A device token still authenticates as its owning user and may approve a second, independently revocable device when that user has the required permission. Revoking one device does not revoke credentials it previously authorized; audit the Paired Devices list.

### Web handoff (Ficus Mobile's Farm tab)

A paired device can sign its embedded web view in without the device token leaving the app. The app, authenticated by its device token, calls `POST /api/auth/web-handoff` (device tokens only; browser sessions get 403) and receives a single-use code that lasts a minute, stored only as a hash (`web_handoffs`). It hands the code to the page by postMessage or injected script, never in a URL. The page posts it to `POST /api/auth/web-handoff/exchange`, which always requires the CSRF header (even with no cookie yet, so a cross-site page cannot sign a browser into someone else's account), is rate-limited per client, and sets an ordinary HttpOnly `ficus_session` cookie without returning the token. That session records the device (`sessions.device_token_id`), so it stops resolving when the device is unpaired, and it carries the device's id, so revocation also cuts its live connections. Only the device token itself can mint: the web view's handoff session also resolves with the device's id, but a request authenticated by it gets 403, so script on the page cannot export a portable session. Each exchange replaces the device's previous web session (one per device), and minting is rate-limited per device. The app must hand codes only to its own farm page and keep the web view on that origin; see [the farm](farm.md#in-ficus-mobile). See `services/auth/web-handoff.ts`.

### Adding a passkey for another address

Passkeys are bound to the hostname they were created on, so after the public address changes an account's passkeys only work at the old hostname and the local address. A signed-in person adds one for another allowed address of the same server without recovery (`services/auth/passkey-enrollment.ts`, routes in `routes/auth.ts`, UI in Account → Passkeys → **Add a passkey for another address** and the `/add-passkey` page):

1. `POST /api/auth/me/passkey-codes/options` and `POST /api/auth/me/passkey-codes` (user session; cookie requests need the CSRF header). The second call must carry a fresh passkey assertion that resolves to the caller (step-up). It then retires the caller's earlier live code and returns a new one with one link per allowed origin (`<origin><that address's base path>/add-passkey#code=…`). Limited to 5 calls per user per 15 minutes, failed step-ups included.
2. `POST /api/auth/add-passkey/options` and `POST /api/auth/add-passkey/verify` (public). Both require the CSRF header even without a cookie (login CSRF), and a request `Origin` in the live allowlist (`corsAllowOrigins`). The `Origin` header is only used to reject; the ceremony's expected origin and RP ID still come from `rpOriginForRequest`. Limited to 20 calls per client address per minute. `verify` runs the registration ceremony first, so a failed or cancelled prompt leaves the code usable. It then spends the code atomically, adds one credential for the code's user and mints a session at that origin.

The code is 16 Crockford base32 characters (80 bits), shown as `XXXX-XXXX-XXXX-XXXX`, case- and separator-insensitive. Only its sha256 is stored (`passkey_enrollment_codes`). It expires after 15 minutes, works once, and only the newest code per user is live. It is bound to the user who issued it: redemption accepts no email or user id. It is not an API credential, and no middleware reads it. Links carry it in the URL fragment, which browsers never send to a server, and the page removes it from the address bar on load. Redemption never removes passkeys, revokes sessions, sets the display name or assigns roles.

**Step-up origin.** The step-up assertion is verified against `rpOriginForStepUp`: the request `Origin` when allowlisted, otherwise the origin recorded on the caller's session when it was minted (`sessions.sign_in_origin`, written from `rpOriginForRequest` by every session mint), otherwise the primary origin. This keeps the flow usable from a tab still signed in at a hostname that has just left the allowlist, which is when the feature is needed. It cannot widen anything: the fallback is server state, not a header, the browser-signed `clientDataJSON.origin` must equal it, and it is never used for login or registration. Sessions minted before the column existed have no recorded origin, so from a hostname that is no longer allowed their step-up fails; create the code before changing the address, or from the local address.

**Audit.** The `passkey_enrollment_codes` row is the record: `created_at` and `issued_origin` (issue), `used_at`, `redeemed_origin` and `redeemed_credential_id` (redemption), `revoked_at` (replaced by a newer code), and `attempts` (failed ceremonies). Refusals are logged under `passkey-enrollment` without the code. Rows are deleted 30 days after expiry.

## WebSocket Authentication

Browser WebSockets use a short-lived, single-use `?ticket=` minted by `/api/auth/ws-ticket`; non-browser clients may use `?token=`. Ticket precedence, Origin checks, and RBAC permission checks are applied before upgrade. Device provenance is preserved through tickets so ticket minting cannot launder a device credential past later revocation.

## Route Ordering

`apps/core/src/index.ts`

CSRF protection is mounted for `/api/*` before the auth and webhook routers. Those routers precede the global identity middleware because login, registration, pairing claims, and provider webhook ingress need their own access rules. This does **not** make every `/api/auth` endpoint public: account, device, settings, and approval operations apply their own identity and permission checks.

Bearer/header-authenticated mutations skip the cookie-CSRF check only when they carry no `Origin` header at all (the normal CLI/agent shape); a bearer request that _does_ carry an `Origin` — including the opaque `Origin: null` a sandboxed iframe sends — must match the same web-origin allowlist CORS uses (`apps/core/src/services/auth/web-origins.ts`), or it's rejected with 403. This closes the gap where a native shell that injects a device bearer into its web view makes that bearer ambient to any cross-origin, no-preflight request a hostile page can fire from inside it.

The remaining API routers run through `identityMiddleware` and the `authzSentinel` authorization backstop. Protected endpoints require identity and route-specific permissions. Explicit exceptions, such as signed image URLs, deployed-app access links, and federation requests, use their documented public or signature-authenticated paths. Webhook ingress verifies provider signatures; webhook status/management routes require normal authorization.

## Secrets Access

`apps/core/src/routes/secrets.ts` and `apps/core/src/middleware/require-secret-permission.ts`

The secret list returns status metadata without values, filtered to the caller's read permissions. Reading a permitted individual key can return its decrypted value; writing and deleting require the corresponding secret-key/group permission. Authentication alone does not grant universal secret access.

Integration-owned credentials use their integration APIs and settings cards. Retired keys, including GitHub tokens and OpenAI API-service credentials, cannot be read or changed through the generic secret endpoints. Internal keys and platform-managed credentials have additional restrictions. Integration settings responses do not reveal saved secret values.

See [Secret Store](secret-store.md) for storage details and [Settings](settings-ui.md) for the owning configuration pages.

## Agent identities

Some API requests originate from agents rather than human users. Agent tokens (prefix `ficus_agent_`) resolve an agent identity. Squad-bound agents use their type role and squad scope. The personal User Assistant retains the internal type ID `system-manager`; its permissions resolve through its owning user. Do not assume every agent token is user-less.

A background monitor's command authenticates with a monitor token: an agent token bound to the monitor (`agent_tokens.monitor_id`) that expires with it and is revoked when it ends. It is read-only. Its permissions are the agent's read permissions plus `integrations:use`, the identity middleware allows it only `GET`/`HEAD` requests and the integration `execute-environment` exchange, and WebSocket, terminal and log-stream authentication refuse it. See `services/auth/monitor-tokens.ts` and [Agent Background Monitors](agent-background-monitors.md#credentials).

**Role mapping** (in `apps/core/src/services/rbac/permissions.ts`):

| Agent type              | Resolved role                                                             |
| ----------------------- | ------------------------------------------------------------------------- |
| `manager`               | `default-manager`                                                         |
| `consultant`            | `default-manager` (full manager-equivalent permissions; no `ownerUserId`) |
| other squad-bound types | `default-worker`                                                          |

The Consultant is a squad-bound agent (`squadId` set, `ownerUserId` null) that is granted manager-level permissions through this mapping. See [Consultant](consultant.md) for the full design.

A delegated or user-associated agent token is still an agent identity. Routes that
need a person, such as GitHub trust and moderation, check the identity type
rather than the permissions, so these tokens are refused. See
[Author trust and held feedback](github-integrations.md#author-trust-and-held-feedback).

### Personal GitHub identity

**Settings → Account → GitHub account** links a person's own GitHub account
(`/api/github-identity`). It uses the GitHub OAuth or device transport with a
separate `github_identity` purpose and stores only the verified numeric account
ID and login. It is not an integration connection: it grants no repository
access, assigns no squad connection or signing key, and Core disposes of the
token locally without remote revocation. An account ID can be linked to only one
active Ficus user. Unlinking removes future dynamic trust.

## Related Docs

- [Secret Store](secret-store.md) — How secrets are encrypted and stored
- [Mobile App](mobile-app.md) — Device pairing UX + per-device tokens
- [Provider Auth](provider-auth.md) — AI provider credential management
- [K8s Security](k8s/security.md) — Sandbox-to-Core auth, network isolation
- [Webhooks](webhooks.md) — Webhook signature verification (separate from user auth)
- [Consultant](consultant.md) — Per-squad human-facing agent; resolves to `default-manager` role

## Default access for self-registration

Sign-up settings can specify `defaultSignupRoleId` as a user-assignable role UUID or `null` for **No role**. The default is null. The selector appears for open sign-up and allowed-domain sign-up; invite-only accounts keep the roles selected in their invitations.

A new account created after email verification receives the configured role at **system (instance-wide) scope**, in the same transaction as user creation. It also receives the default roles every member gets (the **Farmer** role, for the farm; see [Farm](farm.md)). Under **No role** it receives nothing, the default roles included: an administrator grants access later. Existing accounts, passkey recovery, and additional passkey registration do not receive new grants. Changing the default does not update existing users. Deleting the role resets the setting to null. First-administrator bootstrap remains separate.

Updating admission settings with a non-null role requires the settings editor to hold every permission granted by that role, as with manual user-role assignments. Agent-only roles are rejected. The selected default is not exposed in anonymous auth status; it is part of the protected auth settings resource.

For client feature discovery, see [server compatibility](server-compatibility.md).
