# Managed GHCR image pulls

A squad agent can ask Core to load a private image into the same isolated VM
Docker daemon that runs its squad's project commands. The agent supplies the
complete `ghcr.io/owner/package@sha256:…` reference. It never receives registry
credentials and cannot choose the squad, runtime, connection, or Docker host.
This integration is independent of GitHub's `gh` and Git authentication.

## Configure an existing GitHub account

GHCR is off by default. An operator with instance GitHub integration write
access can open **Settings → Integrations → GitHub → Settings**, expand **GHCR
image pulls** on the intended account, and review **Affected squads**. The
configuration belongs to this connection ID, not to the GitHub login. Squads
need a current, enabled GitHub assignment to that account. If it is the global
default, squads that inherit it, including future squads, inherit the capability
as well. A squad can disable GitHub or choose another account in its own
integration settings.

After separate authorization, grant a dedicated registry reader access to the
package on GitHub. Create a dedicated, expiring **classic PAT with only
`read:packages`**, complying with any organization SSO requirements. An existing
GitHub App installation, repository permission, or Docker login is not a
substitute. The registry reader may differ from the connected GitHub account.
Ficus checks the submitted classic token format and expiry locally; it does not
verify the PAT's GitHub scopes, actual expiry, or package access at setup time.
Enter the actual expiry, the reader login and one exact digest per line, then
select **Enable managed GHCR pulls** and save. Do not put the PAT in chat, a
squad workspace, a Docker config, an environment variable, or command arguments.

CLI operators can inspect scope before writing:

```sh
ficus integration list --provider github
ficus integration ghcr status <connection-id>
```

Pipe the PAT directly from a trusted credential source to `ficus integration
ghcr configure <connection-id> --username <reader-login> --image <exact-reference>
--pat-stdin --expires-at <UTC-ISO-timestamp> --enable`. Quote or substitute the
placeholders; do not type the PAT at the terminal. `--image` takes one or more
exact references and replaces the allowlist. A settings-only update omits
`--pat-stdin` and `--expires-at`; a token-only rotation uses both without
changing the allowlist or enablement.

API clients use `GET` and `PATCH /api/integrations/connections/:connectionId/ghcr`
with instance GitHub integration read and write permission, respectively. Send
JSON for `PATCH`: `enabled`, `username`, and `images` are optional updates;
`credential` is a write-only object with `pat` and `expiresAt` (UTC ISO 8601),
or `null` to clear the credential and turn off pulls. An optional
`expectedRevision` from `GET` prevents overwriting concurrent changes (`null`
means not yet configured). Use the normal authenticated transport and CSRF
header for browser sessions. Responses contain settings, affected assignments,
and credential presence and expiry, never the PAT. Stored material is encrypted
in Core; the application uses no part of it for GitHub App, `gh`, or Git auth.

The squad's assigned, available default account wins if it approves the exact
reference. Otherwise exactly one available additional assigned account must
approve it. Missing or ambiguous grants are refused; Core does not retry with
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
only when account assignments and digests preserve the intended boundary;
otherwise leave pulls off until an operator can authorize the new scope. After
cutover, revoke the old PAT at GitHub and have the Core operator remove the
legacy file and encrypted key using the same trusted provisioning mechanism
that created them. Never extract or copy the old token into chat or a config file.

Approve the exact **Linux image manifest digest for the runtime's architecture**,
not a multi-platform index digest. Tags, foreign layers, and other registries
are not supported. Layers must use plain or gzip-compressed tar. Core makes a
pull-only token request scoped to the approved package. It verifies the manifest,
config, and layers before sending a credential-free archive to the squad daemon.
Core stages at most one pull at a time per API process, with a four-minute
registry budget and a 4 GiB compressed image limit. The import budget grows
with the size of the verified archive. The daemon needs enough free disk to
unpack it, and the VM must match the architecture in the verified image config.

## Pull and reuse locally

Run `ficus integration pull-image <exact-reference>` as a current squad agent
with `integrations:use`. If you use the bash tool, set its timeout to **960
seconds** (16 minutes); the default is too short for larger images. The
response contains `localImage` and `configDigest`. The
local image tag is derived from the approved manifest digest. Docker's archive
load is not a registry pull and does not guarantee a registry `RepoDigest`
across image stores.
Use the returned `localImage` with Compose's `pull_policy: never` in the squad
runtime; do not substitute the upstream `@sha256:…` reference or use
`docker compose pull`. Compare `docker image inspect --format '{{.Id}}'` of the
local tag against the approved manifest digest (containerd image store) or the
returned `configDigest` (classic image store). Like other local Docker tags, a
squad user with daemon access can replace it later.

A load error or a lost response can occur after Docker has already imported
the image. Before retrying, inspect the `:ficus-sha256-<manifest-hex>` tag in
the squad daemon and check its ID against the approved image. With a classic
image store, compare with the known config digest; the local tag alone is not
proof if the first request returned no digest. Do not retry blindly.

For the first separately authorized live acceptance check, request the exact
approved reference, inspect the returned tag in the squad runtime, and verify
that Compose can create its service with `pull_policy: never` without logging in
or making an independent registry pull. Inspecting a private agent daemon is not
proof of delivery to the squad daemon.

## Revocation

Disable the capability, remove a digest from the allowlist, or detach the
account from the squad to stop new pulls through that grant. Use **Clear registry
token** in Settings or `ficus integration ghcr configure <connection-id>
--clear-pat` to remove the credential and turn off the capability. For a leaked
or retired credential, also revoke the PAT in GitHub and remove the reader's
package access. Disabling alone preserves the credential; clearing it does not
revoke the token at GitHub. A pull that has already passed the final import
authorization check can finish. Revocation does not remove any image, tag, or
layer already in the squad daemon and does not prevent local reuse of a cached
image. Image cleanup is a separate action.

[ghcr-auth]: https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry
