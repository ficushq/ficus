# Integration contracts and compatibility boundaries

This page preserves cross-cutting implementation decisions from older integration
plans. It was checked against source on 2026-09-08; source inspection does not
establish a successful deployment or a current passing test run. Use
[AMTP](amtp.md), [GitHub connections](github-integrations.md),
[deployments](deployments.md), and the private
control-plane operations guide for setup.
Unresolved proposals and rollout evidence belong in
integration follow-ups.

## AMTP: protocol behavior belongs to the engine

Core consumes the external `amtp-engine` and `amtp-protocol` packages; its
conformance tests also use `amtp-node`. The Ficus adapters map instance identities,
peers, TOFU pins, replay records, outbox claims, attachments, handle lookup, and
receive policy onto Ficus storage. Delivery hooks translate accepted messages and
terminal failures into local inbox behavior. Protocol logic should remain in the
engine rather than being copied into these adapters. Handle registration and
mailbox reachability remain separate: a registered handle still needs an open
mailbox or an applicable allow rule.

The compatibility modules remain intentional interfaces:

- `outbox-delivery.ts` preserves `drainOutboxOnce` and creates an engine per call
  so injected resolver, signer, fetch, and batch-size dependencies retain their
  original behavior. A signer supplies signing material through `getSigning`;
  it is not required to provide a public identity record.
- `attachment-pull.ts` and `peer-key-fetch.ts` preserve callers and route-test
  reset seams. The route re-exports of `__setPullImpl` and `__setKeyFetchImpl`
  remain part of that compatibility arrangement. Attachment pulls read Ficus's
  size/storage caps per call, preserving the wrapper's original behavior rather
  than sharing the engine's per-receive snapshot.
- `send.ts` delegates enqueueing while preserving its original invalid-address
  error. Enqueue acceptance is not delivery confirmation; terminal failures
  produce a local bounce through the delivery hooks.

These are load-bearing compatibility boundaries, not dead-code candidates. Any
future dependency-injection cleanup must migrate the callers and tests together.
Key custody, identity-loss recovery, and TOFU rules remain governed by the AMTP
operator guide.

Implementation: [adapters](../../apps/core/src/services/amtp/adapters.ts),
[engine wiring](../../apps/core/src/services/amtp/engine.ts),
[delivery hooks](../../apps/core/src/services/amtp/hooks.ts),
[outbox wrapper](../../apps/core/src/services/amtp/outbox-delivery.ts),
[attachment wrapper](../../apps/core/src/services/amtp/attachment-pull.ts),
[key-fetch wrapper](../../apps/core/src/services/amtp/peer-key-fetch.ts), and
[routes](../../apps/core/src/routes/amtp.ts).
Historical rationale: engine extraction
and portable protocol.

## Hosted apps: the host selects a route, Core validates access

A configured app apex gives each deployment a browser origin of
`<tenant>--<deploy12>.<apps-domain>`. A separate registrable domain from Ficus's UI
provides cookie separation even if the UI later gains a domain-wide cookie;
serving the app at `/` also supports root-absolute asset URLs. This separation
depends on the operator's domain configuration. The encoded tenant and first
12 UUID hex characters avoid a second deployment registry on Platform; Core
still owns deployment lookup and rejects ambiguous prefixes.

Platform validates the host before routing: exactly one app label, a valid tenant
label of at most 49 characters, a lowercase 12-hex deployment suffix, and no port
or extra subdomain. The tenant registry must return an active tenant and a valid
server IP. Request-controlled destinations, forwarding hosts, schemes, and ports
do not determine the upstream. Platform dials that IP over HTTPS on port 443,
with the registry-derived tenant hostname for SNI and certificate verification
against the configured Origin CA root. There is no HTTP or TLS-verification
fallback.

The first tokenized request redirects to the validated HTTPS host, removes
`_ficus_token` from the browser URL, and sets `__Host-ficus_app` as a host-only,
Secure, HttpOnly, SameSite=Lax cookie. Platform forwards its credential to Core;
setting that cookie is not token validation. Core validates the deployment token
and deployment state. Platform removes authorization headers, client-supplied
`x-ficus-*` headers, and hop-by-hop headers before forwarding. Core now
forwards the app's own `Authorization` on the app origin (see Core below), so
the target contract is for the bridge to pass the browser's `Authorization` to
Core unchanged while still removing `X-Auth-Token`. That Platform change is
pending: until it ships, a hosted app receives no `Authorization` and must use
a header of its own (for example `X-App-Auth`). Its HTTP
transport is streaming and strips `Upgrade`; WebSockets follow the separate
contract below.

### Cookies and host on the app origin

The app origin belongs to the app, so its cookies make the round trip and it
sees its own host. The apps domain is not a public suffix, so the browser
would let one app set a cookie with `Domain=<apps domain>` that every other
app, of every tenant, then receives. Both proxies therefore make app cookies
host-only. Ficus cookie names are:

- `ficus_session` and `tau_session`
- `ficus_app` and `ficus_app_<uuid>` (plus `tau_app_<uuid>`)
- `__Host-ficus_app` and `__Host-tau_app`

None of them exists legitimately on the apps domain. Each hop has a job:

- **Platform bridge**, request: forward the browser's `Cookie` header minus
  every Ficus cookie name, removed by exact name (the `_<uuid>` forms match a
  lowercase UUID exactly), never by a looser pattern. The credential goes to
  Core only as the `_ficus_token` (or legacy `_tau_token`) query parameter it
  already sets, never as a cookie. If no cookie is left, send no `Cookie`
  header. Set `X-Forwarded-Host` to the validated app host
  (`<tenant>--<deploy12>.<apps-domain>`, lowercase, no port), never a
  client-supplied value. Keep `Host` as the tenant hostname (the tenant Caddy
  routes on it) and `X-Forwarded-Proto: https`.
- **Platform bridge**, response: for every app `Set-Cookie`, drop it if its
  name is a Ficus cookie name. Otherwise remove every `Domain` attribute
  (case-insensitive name, any spacing) and pass the rest through unchanged.
  The bridge is the one chokepoint for every tenant, including tenants on an
  older Core, so it must do this itself.
- **Tenant Caddy** (`render_caddyfile` in `scripts/setup/lib.sh`): keeps an
  incoming `X-Forwarded-Host` only on `/api/app/*` and only when the
  immediate peer is one of the extra `ingress.trusted_proxies` (the bridge).
  Everywhere else, including traffic through Cloudflare, it is pinned to the
  tenant host.
- **Core** (`middleware/identity.ts`, `services/deploy/local-deployment-proxy.ts`):
  `/api/app/*` authenticates only by the deployment's browser credential. A
  Ficus session cookie or bearer token there is neither required nor
  consulted, so a stray `ficus_session` on the app origin cannot turn the app
  into a 401. A request counts as coming from the app origin only when the
  socket peer is a trusted proxy (loopback or `FICUS_TRUSTED_PROXY_ADDRESSES`,
  the chain used for `X-Forwarded-For`) and `X-Forwarded-Host` is exactly this
  deployment's app host. Core then forwards the cookies minus the Ficus names,
  sets `Host` and `X-Forwarded-Host` to the app host and `X-Forwarded-Proto`
  to `https`, and returns the app's `Set-Cookie` host-only (Ficus names
  dropped, `Domain` removed), the same as the bridge. It also forwards the
  browser's `Authorization`, only after the deployment credential checked out
  and only when the value is not a Ficus credential
  (`services/deploy/local-deployment-app-authorization.ts`). Any other
  forwarded host is ignored.

The path mount (`<tenant host>/api/app/<id>/`) shares the Ficus origin with
Ficus and every other app. No cookie reaches the app there, because it would
carry the Ficus session and other apps' cookies; neither does
`Authorization`. None of the app's
`Set-Cookie` reaches the browser either, because it could overwrite Ficus's or
another app's cookies. Core sets only its path-scoped `ficus_app_<id>` access
cookie. The app sees the Ficus host in `Host` and `X-Forwarded-Host`. Apps
that need sessions must use the app origin.

Resource bounds are 100 MiB in each direction, a 15-second connect timeout,
30-second idle timeout, and 64 concurrent requests per tenant per Platform
process, without a queue. A concurrency lease lasts through response-stream
completion or cancellation. Unknown and inactive tenants share the stopped-app
404 response. Core-marked proxy errors receive fixed messages; unmarked app-owned
responses retain their status. Logs use routing identifiers and failure causes,
not tokens or full request URLs.

Implementation: hostname parser,
tenant resolution,
router,
TLS configuration,
stream transport,
concurrency, and
[Core URL generation](../../apps/core/src/services/deploy/local-deployment-service.ts).
Historical rationale: app subdomain design.
The historical status and error-response checklist do not override current code.

### App aliases: `<tenant>--<alias>.<apps-domain>`

An app may take an alias. Its host is then `<tenant>--<alias>.<apps-domain>`,
and every link Core issues (`urlPathOrHost`) uses that host. Core enforces the
rules that keep the host-to-app mapping unambiguous
(`services/deploy/local-deployment-alias.ts`):

- Lowercase `a-z`, `0-9` and single hyphens only. No `--`: the bridge splits
  the label at the last `--`, and `xn--` is the punycode marker. No leading or
  trailing hyphen, and no non-ASCII input (it is refused, never case-mapped).
- Never the 12-hex id form. A label of exactly 12 lowercase hex characters is
  always a deployment id, never an alias.
- Not a reserved name (`api`, `admin`, `www`, `app`, `apps`, `mail`, `status`
  and the rest of the list in code).
- `<tenant>--<alias>` fits in 63 characters.
- Unique per instance (unique index `local_deployments_alias_uniq`). The
  tenant label is unique across Ficus Cloud, so the host is globally unique.
- A freed alias (renamed, cleared or archived) is held for 24 hours
  (`local_deployment_alias_releases`). Only the app that freed it may take it
  back sooner, so a browser's cookies for the old app never reach a new one.

Without an apps domain an alias cannot be set, and one that already exists has
no routing effect: the path mount is unchanged.

Routing, by hop:

- **Platform bridge** (pending, ficus-platform): an app label whose part after
  the last `--` is not 12 lowercase hex characters is an alias. Validate it
  like the rules above (the same pattern and length; Core repeats every
  check). Forward it exactly like an id host, to
  `/api/app/~<alias>/<path>` with the browser query plus `_ficus_token`, with
  `X-Forwarded-Host` set to the validated alias host. Credential cookies and
  the token-link redirect work per host as they already do. Until this ships,
  the bridge answers an alias host with its invalid-host 400. The id host
  keeps working, but it redirects to the alias host, so an aliased app is
  unreachable on Ficus Cloud until then.
- **Core**: `~` marks an alias in the route parameter. It is never part of a
  uuid prefix or a DNS label, so an all-hex alias such as `cafe` is never
  read as an id prefix. Core resolves `~<alias>` only when the socket peer is a
  trusted proxy and `X-Forwarded-Host` is exactly that alias host. Anywhere
  else, including the Ficus host, the alias route does not exist (401). Both
  hosts get the same access checks, cookies, `Authorization` and host
  handling.
- **Core, id host of an aliased app**: after the same access checks, an HTTP
  request gets a `307` to `https://<alias host>/<same path>?<same query>`, with
  `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. The redirect
  is temporary, so clearing the alias ends it at once. A GET or HEAD carries
  the request's `_ficus_token` on to the alias host, where the bridge sets that
  host's cookie and strips the token, so the visitor lands signed in. Other
  methods drop it, because the bridge's credential redirect would turn the
  request into a GET and lose the body. Such a request needs the alias host's
  cookie already, which any page loaded from the alias host has. The redirect
  is never sent before the credential checks out, so it does not reveal the
  alias. A WebSocket handshake cannot follow a redirect, so it is served on
  the id host.

### WebSockets on either mount

A WebSocket handshake (a GET with `Upgrade: websocket` that `Connection`
names) to `/api/app/<id>/*` is an ordinary app request that becomes a socket.
Dev servers use it for hot reload (Next.js `/_next/webpack-hmr`, Vite).

- **Core** authorizes the handshake exactly like HTTP: the same credential,
  the same 404/401 before anything reaches the app, and the same cookie,
  host and client-address headers for each mount. It also checks the
  handshake's `Origin`, because a socket is not gated by CORS and the Lax
  credential cookie is sent from any same-site page (other apps and tenants
  share the site). On the per-app origin, `Origin` must be exactly
  `https://<app host>` for one of the app's own hosts: its id host, or its
  alias host while it has one (on either host). On the path mount, it must be a Ficus web origin. A
  missing `Origin` means a non-browser client, which is allowed. Anything
  else gets a marked 403. Core opens the app's socket first. If the app
  refuses or does not answer within 15 seconds, Core returns a marked 502 and
  no socket opens. The app's chosen subprotocol goes back in the 101. Frames
  are relayed unchanged in both directions, and so are close codes and
  reasons (a code that cannot be sent becomes 1000 toward the app and 1011
  toward the browser). Each hop negotiates its own extensions. A `Set-Cookie`
  on the app's 101 is not relayed, so set cookies on HTTP responses.
- **Tenant Caddy** needs no change: `reverse_proxy` passes upgrades, and the
  `@app_bridge` rule treats a handshake like any other `/api/app/*` request.
  A Caddy config reload closes open sockets, and HMR clients reconnect.
- **Platform Caddy**: on the apps-domain site, the `@app_socket`
  matcher (a `GET` whose `Upgrade` is `websocket` and whose `Connection`
  names `upgrade`) sends handshakes to the app socket listener. Everything
  else goes to the HTTP port as before. Both routes set the same
  `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`. Caddy only
  routes; the listener checks the handshake itself.
- **Platform bridge** (per-app origin): `Bun.serve` cannot hand over a raw
  socket, so handshakes have their own loopback `node:http` listener in the
  Platform process. It listens on
  `PLATFORM_APP_SOCKET_PORT` (default `4101`, from `platform.app_socket_port`,
  which must differ from `platform.port`) and starts only when the apps
  domain is configured. If it cannot bind, Platform logs the error and keeps
  serving HTTP. A request on this listener that is not a handshake gets a
  fixed 400.
  1. A handshake is authorized exactly like HTTP, by the same code: host,
     tenant and `__Host-ficus_app` credential checks, with the same fixed
     refusals before anything is dialed.
  2. The bridge dials the tenant exactly as for HTTP (registry IP, port 443,
     tenant SNI, Origin CA verification) and sends an HTTP/1.1 GET for the
     same rewritten target, `/api/app/<deploy12>/<path>` with the browser
     query plus `_ficus_token`. The HTTP request-header rules apply
     unchanged: `Cookie` minus Ficus names, `Host` set to the tenant host,
     `X-Forwarded-Host` set to the validated app host,
     `X-Forwarded-Proto: https`, the same single client address, and
     authorization and `x-ficus-*` stripped (target, pending the same
     Platform change: pass `Authorization` to Core, which applies the HTTP
     rule). `Upgrade: websocket`,
     `Connection: Upgrade` and the browser's `Sec-WebSocket-Key`,
     `Sec-WebSocket-Version`, `Sec-WebSocket-Protocol` and
     `Sec-WebSocket-Extensions` are added. `Origin` stays as the browser sent
     it, because Core checks it against the app host. If Core refuses the
     credential (its marked 401), the bridge retries once under the other
     credential name, as for a bodiless HTTP request.
  3. On `101`, the browser gets a 101 with only Core's `Upgrade`,
     `Connection`, `Sec-WebSocket-Accept`, `Sec-WebSocket-Protocol` and
     `Sec-WebSocket-Extensions`, plus any `Set-Cookie` under the response
     rule above. The two streams are then spliced byte for byte; frames are
     never parsed. When either side closes or errors, the other is closed.
     Any other status is an ordinary HTTP response (read whole, up to 1 MiB)
     and goes through the HTTP error normalization, so a marked
     401/403/404/502 gets its fixed message. A failed dial gets the generic 502.
  4. The handshake keeps the HTTP timeouts (15 seconds to connect, 30
     seconds for Core's answer). An open socket never holds one of the 64
     HTTP request leases, and the 100 MiB and 30-second HTTP bounds do not
     apply to it. Each tenant may have 64
     open sockets per Platform process; the next handshake gets the busy 503.
     A socket closes after 10 minutes without traffic in either direction,
     well above Core's 120-second ping timeout. Logs follow the HTTP rule: no
     tokens or full URLs.

  Rollout: the control plane must configure `PLATFORM_APP_SOCKET_PORT` and the
  `@app_socket` route on the apps-domain Caddy site. Until both are active,
  handshakes reach the HTTP port and are not upgraded. The tenant also needs a
  Core release with the matching WebSocket bridge support.

- **Cloudflare**: WebSockets must be enabled (the default) on both the Ficus
  zone and the apps-domain zone.

## Per-connection authorization kind: the OAuth lifecycle follows the connection

Every row in `integration_connections` records how its material was obtained in
`authorization_kind`: `oauth2` for an OAuth grant, `manual` for entered
material. A plugin's `authorization.kind` alone no longer decides the OAuth
lifecycle, because a manual plugin can also offer a same-provider managed OAuth
driver (`ManualCredentialDriver.managed`, used by Slack's "Add to Slack" and
by the Linear agent app). Such a plugin has both kinds of connections
under one provider key. Its own credential codec must therefore parse both
shapes (Linear's codec reads an OAuth bundle or a raw API key), and a
`sandbox.protectedBindings` entry that only one mode's configuration carries
is marked `optional: true`, so the projector omits it for the other mode
instead of failing.

- **Writes.** Installing an OAuth grant writes `oauth2`: a new connection from the
  connection authorizer, and `installAuthorizedMaterial` on reconnect. Every
  manual credential write (create without a grant, and every credential
  replacement through `rotateMaterial`) writes `manual`. `ConnectionService.create`
  refuses an authorization grant (`authorizationGrant: true`) without an
  explicit `authorizationKind` when the provider's plugin offers OAuth (an OAuth2
  plugin, or a manual plugin with a managed driver; see `pluginOffersOAuth`),
  throwing `IntegrationAuthorizationKindRequiredError` before any material is
  stored. A service built without the `offersOAuth` predicate fails closed and
  refuses every grant that has no kind; the runtime service and the channel
  connections service wire it. The kind is not derived: for dual-driver plugins (Slack, Linear) the
  plugin alone cannot tell a managed grant from manual material. A grant for a
  manual-only plugin (BigBrain's grant-created rows) still defaults to `manual`,
  so it is never sent to a revocation endpoint. Because rotation always records
  `manual`, `replaceCredential` refuses an authorization grant
  (`IntegrationGrantRotationNotAllowedError`, before any material is written)
  unless `offersOAuth` is wired and reports the provider as manual-only; OAuth
  material is reinstalled only through `installAuthorizedMaterial`. When a grant replaces
  manual material, the old credential is only deleted, never sent to a
  provider's revocation endpoint.
- **Reads.** `connectionOAuthView(plugin, connection)` in
  `services/integrations/oauth-plugin-view.ts` returns the OAuth view (the
  plugin itself, or the managed driver with the OAuth bundle codec) only for an
  `oauth2` connection whose plugin offers OAuth under the connection's client
  authority. Proactive refresh, refresh on authentication failure, remote
  revocation on delete, execution-time access-token expiry, client-authority
  fencing (execution, projections, agent refs, the runtime gate and validation's
  authority reconciliation) and projection credential revisions all key off it
  or off the kind. `manual` connections get none of them.
- **Plugin-wide settings stay plugin-wide.** `lifecycle.refresh` and
  `lifecycle.revoke` still belong to the plugin. The refresh worker sweeps OAuth2
  plugins and manual plugins whose managed driver opts into `lifecycle.refresh`,
  and its candidate query selects only `oauth2` connections.
- **Flows before a connection exists.** Authorization start, callback, complete
  and grant installation still use `oauthPluginView(plugin, authority)`, because
  there is no connection to read a kind from yet; what they install is `oauth2`.
- **Migration.** `0252_integration_connection_authorization_kind` adds the
  column (default `manual`, checked to `manual` or `oauth2`) and backfills
  `oauth2` for every `github` and `notion` row and for `slack` rows whose
  `client_authority` is `platform_broker`. Rows inserted directly (fixtures,
  seed scripts) must set `oauth2` for OAuth material, or they are treated as
  manual.

Slack keeps its behavior: brokered rows are revoked on delete and fenced to the
broker authority as before, manually entered apps are never revoked, fenced or
refreshed, and Slack stays out of the refresh sweep because its
`lifecycle.refresh` is false. Tests:
[managed-driver lifecycle](../../apps/core/src/services/integrations/managed-driver-lifecycle.test.ts),
[repository writes](../../apps/core/src/services/integrations/db-connection-repository.concurrent.test.ts),
[migration backfill](../../apps/core/src/db/integration-authorization-kind-migration.test.ts).

## Revoking a retired grant never ends one in use

A grant is retired when a reconnect replaces it, when an install fails after the code exchange, or when
its connection is removed. The [revocation worker](../../apps/core/src/services/integrations/authorization/revocation-worker.ts)
then ends it at the provider, unless a live connection depends on it. Every stored connection counts as
live, also a disabled one. Right before the call the worker checks, in this order:

| Finding                                                                                                                          | What happens                                                                     | Recorded reason             |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------- |
| A connection holds the same access or refresh token, manual credentials included                                                 | No remote call. The copy is deleted; the connection's own removal ends the token | `token_in_use`              |
| A connection still points at this very credential                                                                                | The grant is kept and looked at again                                            | `credential_in_use`         |
| The provider says the token belongs to the installation of a connection                                                          | The same                                                                         | `installation_in_use`       |
| The provider cannot say whose token it is: only the access token expired, or the answer is an error that a retry does not change | The same                                                                         | `installation_unknown`      |
| A hosted authorization of the provider is open, and the grant belongs to the hosted app                                          | The grant is kept and looked at again after a minute                             | `authorization_in_progress` |
| The provider refuses the token already                                                                                           | No remote call, the copy is deleted                                              | `invalid_auth`              |
| The check fails                                                                                                                  | Retry with backoff, no remote call                                               | the failure's code          |
| None of these                                                                                                                    | The grant is revoked                                                             |                             |

Except for an open authorization, a kept grant is looked at once a day and as soon as an OAuth connection of its provider is removed. The
reason is in the job's `last_error_code`, and in an `oauth_revoke_skipped` audit event that names the
connection the grant depends on, if there is one. Tokens are compared in memory and never logged.

**A connect or reconnect during a revocation.** The worker holds the lease `revocation:<provider>` from
the check until the call has finished. An install of a provider with installations takes the same lease and
keeps it until the connection is stored. What that covers depends on who exchanges the code:

- **Self-hosted:** Core exchanges the code while it holds the lease. An install either stores its token
  before the check, or exchanges its code after the revocation and gets a token that works.
- **Hosted** (the only way for the Ficus Slack app): the Platform exchanges the code, and Core redeems the
  token later, so the token exists before the install takes the lease. The worker therefore also waits while
  a hosted authorization of the provider is open in `integration_oauth_states`. One that nobody completes
  stops counting after 10 minutes. One that Core has started to redeem can be retried, and counts until it
  is installed, has failed for good, or its 24-hour recovery period ends. One gap remains: an authorization
  that is started and approved while a revocation call is already on its way can receive the token that the
  call ends. That connect fails, and connecting again works.

**Removing a connection** answers `204`, or `200` with `accessKeptFor`, the name of another connection
that uses the same token or installation. The settings page and the CLI show it. The answer is for
information; the worker decides on its own.

### What the providers say

`authorization.installation` tells the worker that a provider's revocation may reach beyond one token.
Checked in the providers' documentation on December 27, 2026, not against live accounts:

| Provider | Does authorizing again return the same token?                                                                                                                                                                                                                                                                    | Does revoking one token end others?                                                                                                                                                                                                                                                                | Ficus                       |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Slack    | Documented only indirectly: a new install [adds scopes to the existing token](https://docs.slack.dev/authentication/installing-with-oauth). Observed by others: [a Slack maintainer](https://github.com/slackapi/bolt-python/issues/969) says the string stays the same "in most cases", without a guarantee     | Documented: revoking the bot token [deactivates the bot user](https://docs.slack.dev/reference/methods/auth.revoke) and removes it from its channels. With [token rotation](https://docs.slack.dev/authentication/using-token-rotation) only that token ends; the hosted Ficus app does not use it | Same workspace and bot user |
| Notion   | Documented: connections created before June 8, 2026 return the active token, [newer ones a new pair each time](https://developers.notion.com/page/changelog)                                                                                                                                                     | [Not documented](https://developers.notion.com/reference/revoke-token). Assumed possible within one `bot_id`, which Notion calls the identifier of the authorization                                                                                                                               | Same `bot_id`               |
| Linear   | Documented for a scope update, which Ficus uses to reconnect: it [replaces the installation's tokens](https://linear.app/developers/oauth-actor-authorization). Not documented for a plain install                                                                                                               | Not stated directly. The docs speak of [revoking the authorization](https://linear.app/developers/oauth-2-0-authentication#when-credentials-become-invalid) through its current credentials, so Ficus assumes that it can                                                                          | Same workspace and app user |
| GitHub   | Documented: [each authorization creates another token](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#creating-multiple-tokens-for-oauth-apps), up to ten for each user, app and scope. The page is about OAuth apps; assumed to hold for the user tokens of a GitHub App | Documented: the endpoint Ficus calls [revokes a single token](https://docs.github.com/en/rest/apps/oauth-applications#delete-an-app-token). Ending all of them is a different endpoint                                                                                                             | Same token only             |

Tests: [worker](../../apps/core/src/services/integrations/authorization/revocation-worker.test.ts),
[reconnects with the real database and lease](../../apps/core/src/services/integrations/authorization/revocation-in-use.test.ts).

## Hosted GitHub: subscription interest does not grant authority

Platform accepts the shared App's signed webhook and durably fans it out to
exact repository subscriptions. Instance authentication selects the tenant;
request bodies cannot select a different tenant or callback address. A
subscription proves current App/account identity and repository access. Before
releasing a queued payload, Platform checks the current token again, including
access to the specific event resource. It stores encrypted payloads and account
and repository identifiers, not the supplied access token.

Core discovers interests from work streams, flow subscriptions, and squad
triggers. It rechecks the connection's material revision, squad assignment, and
current interests before publication. Reconnecting changes delivery authority;
refreshing a token preserves its material revision. Neither a repository name nor
an installation ID grants a connection access. Relay events publish typed,
connection-and-squad-scoped integration outputs; they do not invoke instance-wide
legacy webhook shell rules. Direct tenant webhook delivery retains its separate
behavior.

Delivery leases and acknowledgment ownership support retry after a lost
acknowledgment. Fact keys deduplicate flow consumption. Subscriptions expire after
24 hours offline; payloads and receipts expire after 72 hours, with acknowledged
payloads cleared earlier. Provider polling remains the reconciliation fallback.
The managed consumer is gated on Platform management; self-hosted instances use
polling or their own signed ingress.

Implementation: relay routes,
provider checks,
durable store,
[Core runner](../../apps/core/src/services/integrations/relay/runner.ts), and
[publication boundary](../../apps/core/src/services/integrations/relay/runtime.ts).
Historical rationale: hosted delivery design.
