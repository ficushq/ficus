# Managed GHCR image pulls

A squad agent can ask Core to load a private image into the same isolated VM
Docker daemon that runs its squad's project commands. The agent supplies a
complete `ghcr.io/owner/package:tag` or `ghcr.io/owner/package@sha256:…`
reference. It never receives registry credentials and cannot choose the squad,
runtime, connection, or Docker host. This integration is independent of
GitHub's `gh` and Git authentication.

Agents in a squad with managed pulls available (an enabled, assigned GitHub
account on the VM runtime) get the bundled `managed-ghcr-images` skill and a
one-line prompt hint pointing to it. Other squads see neither.

## Configure an existing GitHub account

GHCR is off by default. An operator with instance GitHub integration write
access can open **Settings → Integrations → GitHub → Settings**, expand **GHCR
image pulls** on the intended account, and review **Affected squads**. The
configuration belongs to this connection ID, not to the GitHub login. Squads
need a current, enabled GitHub assignment to that account. If it is the global
default, squads that inherit it, including future squads, inherit the capability
as well. A squad can disable GitHub or choose another account in its own
integration settings.

After separate authorization, make sure a GitHub account (the **registry
reader**) can read the package, and create a **classic PAT with only
`read:packages`** for that account, complying with any organization SSO
requirements. An expiring token is recommended but not required. An existing
GitHub App installation, repository permission, or Docker login is not a
substitute. GHCR uses ordinary GitHub accounts: the **Registry reader login**
is the GitHub username that owns the PAT, and Core uses it as the `ghcr.io`
login. The form pre-fills it with the connected account's login; change it when
the PAT belongs to another account, such as a dedicated reader.

Ficus checks the submitted classic token format and, when given, that the
expiry is in the future; it does not verify the PAT's GitHub scopes, actual
expiry, or package access at setup time. Enter the token's actual expiry, or
leave it empty for a token without expiration (shown as **No expiration**).
Optionally list approved images, then select **Enable managed GHCR pulls** and
save. Do not put the PAT in chat, a squad workspace, a Docker config, an
environment variable, or command arguments.

### Approved images

The approved image list is optional:

- **Empty** (the default): the account allows every GHCR image its token can
  read, by tag or by digest. The settings say so explicitly.
- **Non-empty**: up to 64 references, one per line, each either
  `ghcr.io/owner/package:tag` or `ghcr.io/owner/package@sha256:…`. A pull
  request must match a line **exactly**. A tag line allows only that tag, and
  a digest line allows only that digest. A tag request is not matched against
  digest lines (the tag's current digest is not known until the pull), so list
  the tag itself, or request the approved digest. Pin by digest when the image
  must not change.

CLI operators can inspect scope before writing:

```sh
ficus integration list --provider github
ficus integration ghcr status <connection-id>
```

Pipe the PAT directly from a trusted credential source to `ficus integration
ghcr configure <connection-id> --pat-stdin --enable`, optionally with
`--username <reader-login>`, `--image <reference>…` and `--expires-at
<UTC-ISO-timestamp>`. Quote or substitute the placeholders; do not type the PAT
at the terminal. Without `--username`, a new token uses the stored reader login,
or the connected account's GitHub login when none is stored. `--image` takes one
or more tag or digest references and replaces the approved list;
`--clear-images` empties it, allowing every image the token can read. Omit
`--expires-at` for a token without expiration; it is only accepted with
`--pat-stdin`. A settings-only update omits `--pat-stdin`; a token-only rotation
uses it without changing the approved list or enablement.

API clients use `GET` and `PATCH /api/integrations/connections/:connectionId/ghcr`
with instance GitHub integration read and write permission, respectively. Send
JSON for `PATCH`: `enabled`, `username`, and `images` are optional updates;
`credential` is a write-only object with `pat` and an optional `expiresAt` (UTC
ISO 8601; omit it or send `null` for a token without expiration), or `null` to
clear the credential and turn off pulls. When a credential is set and no reader
login is stored or sent, Core uses the connected account's GitHub login.
Enabling requires a reader login and a present, unexpired token; `images` may be
empty. An optional
`expectedRevision` from `GET` prevents overwriting concurrent changes (`null`
means not yet configured). Use the normal authenticated transport and CSRF
header for browser sessions. Responses contain settings, affected assignments,
the connected account's login (`accountLogin`), and credential presence and
expiry (`expiresAt` is `null` for a token without expiration), never the PAT. Stored material is encrypted
in Core; the application uses no part of it for GitHub App, `gh`, or Git auth.

The squad's assigned, available default account wins if it allows the
reference (an empty list or an exact match). Otherwise exactly one available
additional assigned account must allow it; two additional accounts that both
allow it, including two with empty lists, are ambiguous. Missing or ambiguous
grants are refused; Core does not retry with
another account if the selected registry credential fails. You cannot specify an
account, daemon, or registry in the pull request. The feature supports a ready,
trusted, VM-backed squad box only, and does not start or fall back to another box
or runtime. A box whose removal is unconfirmed cannot receive a managed pull.

### Moving from the legacy operator file

The account-based release no longer reads `ghcr-pull-assignments.json` or the
old per-squad `__integration-credential:ghcr-pull:<squad-uuid>` keys. It does
not import or silently fall back to them. Plan a short interruption of managed
pulls and record only the old **nonsecret** allowlists and squad IDs before
upgrading. Choose an existing GitHub connection whose assigned squads match
the intended scope, check for inherited access, and configure a fresh dedicated
credential through Settings or stdin. If old squads had different allowlists,
do not combine them on a shared account or activate a broader default. Enable
only when account assignments and approved images preserve the intended boundary
(an empty list allows everything the token can read);
otherwise leave pulls off until an operator can authorize the new scope. After
cutover, revoke the old PAT at GitHub and have the Core operator remove the
legacy file and encrypted key using the same trusted provisioning mechanism
that created them. Never extract or copy the old token into chat or a config file.

A tag is resolved to a digest at pull time: Core fetches the tag's manifest and
names it by the SHA-256 of the bytes it received. A digest reference must match
its bytes exactly. When a reference resolves to a multi-platform index, Core
selects the single Linux image manifest for the squad machine's architecture
(`amd64`, or `arm64` with no variant or `v8`), ignoring attestation entries, and
fetches it by digest. If the machine architecture is unknown, the index must
hold exactly one supported Linux image. Foreign layers and other registries are
not supported. Layers must use plain or gzip-compressed tar. Core makes a
pull-only token request scoped to the requested package. It verifies the
manifest, config, and layers before sending a credential-free archive to the
squad daemon.
Core stages at most one pull at a time per API process, with a four-minute
registry budget and a 4 GiB compressed image limit. The import budget grows
with the size of the verified archive. The daemon needs enough free disk to
unpack it, and the VM must match the architecture in the verified image config.

## Pull and reuse locally

Run `ficus integration pull-image <reference>` as a current squad agent with
`integrations:use`. If you use the bash tool, set its timeout to **960
seconds** (16 minutes); the default is too short for larger images. The
response contains `localImage`, `digest` (what the tag or digest resolved to,
which is an index digest for a multi-platform image), `manifestDigest` (the
single-platform image manifest that was loaded) and `configDigest`. The local
image tag is always derived from `manifestDigest`, never from the requested
tag. Docker's archive
load is not a registry pull and does not guarantee a registry `RepoDigest`
across image stores.
Use the returned `localImage` with Compose's `pull_policy: never` in the squad
runtime; do not substitute the upstream tag or `@sha256:…` reference, run
`docker login`, or use `docker compose pull`. Compare `docker image inspect
--format '{{.Id}}'` of the local tag against the returned `manifestDigest`
(containerd image store) or `configDigest` (classic image store). Like other local Docker tags, a
squad user with daemon access can replace it later.

A load error or a lost response can occur after Docker has already imported
the image. Before retrying, inspect the `:ficus-sha256-<manifest-hex>` tag in
the squad daemon and check its ID against the known digests. With a classic
image store, compare with the known config digest; the local tag alone is not
proof if the first request returned no digest. Do not retry blindly.

For the first separately authorized live acceptance check, request an allowed
tag and digest reference, inspect the returned tag in the squad runtime, and verify
that Compose can create its service with `pull_policy: never` without logging in
or making an independent registry pull. Inspecting a private agent daemon is not
proof of delivery to the squad daemon.

## Revocation

Disable the capability, narrow the approved list (an empty list allows every
image the token can read), or detach the account from the squad to stop new
pulls through that grant. Use **Clear registry
token** in Settings or `ficus integration ghcr configure <connection-id>
--clear-pat` to remove the credential and turn off the capability. For a leaked
or retired credential, also revoke the PAT in GitHub and remove the reader's
package access. Disabling alone preserves the credential; clearing it does not
revoke the token at GitHub. A pull that has already passed the final import
authorization check can finish. Revocation does not remove any image, tag, or
layer already in the squad daemon and does not prevent local reuse of a cached
image. Image cleanup is a separate action.

[ghcr-auth]: https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry
