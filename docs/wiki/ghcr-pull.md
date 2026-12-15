# Managed GHCR image pulls

A squad agent can ask Core to load a private image into the same isolated VM
Docker daemon that runs its squad's project commands. The agent supplies the
complete `ghcr.io/owner/package@sha256:…` reference. It never receives registry
credentials and cannot choose the squad, runtime, connection, or Docker host.
This integration is independent of GitHub's `gh` and Git authentication.

## Operator prerequisites

The integration is off until an operator configures an explicit assignment. It
supports a ready, trusted, VM-backed squad box only. It neither starts a box
nor falls back to the consultant's private box, to another runtime, or to a
shared host daemon. A squad box whose removal is still unconfirmed cannot
receive a managed pull.

After separate approval, the package owner must grant the dedicated account
read access to the package. The operator must arrange a **dedicated, expiring
classic PAT** with `read:packages` only, complying with any organization SSO
requirements. GitHub's [registry authentication documentation][ghcr-auth]
covers PAT and package permissions. An existing GitHub App installation,
repository permission, or Docker login is not a substitute.

A trusted Core-side provisioning action must store the PAT using the encrypted
`SecretStore` under `__integration-credential:ghcr-pull:<full-squad-uuid>`.
This internal key is not writable or readable through the generic Secrets API.
There is no provisioning endpoint or CLI command for it. Do not pass the PAT
as a process argument, environment variable, Docker configuration, or through
chat or a squad workspace. Provisioning and the first live pull require separate
operator authorization.

For the nonsecret assignment, atomically replace `ghcr-pull-assignments.json`
under Core's `HOME_DIR` (not a workspace). Use a Core-owned, private directory
and a regular file readable only by Core or its operator (mode `0600`, owned
by Core's account or root). The file maps exact squad UUIDs to an account and
allowed references, for example:

```json
{
  "3cafd538-bc0e-49c9-bf01-6ac9b70096be": {
    "username": "example-reader",
    "images": [
      "ghcr.io/example-org/example-image@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    ]
  }
}
```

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

Remove the squad entry or the image from the Core assignment file to stop
future authorization without restarting Core. Revoke the PAT in GitHub, remove
the internal secret, and remove package access according to the approved
operator process. A pull already in progress may finish if it has passed its
final authorization check. Revocation does not remove an existing image, tag,
or layer from the squad daemon, and it does not prevent local reuse of a cached
image. Image cleanup is a separate action.

[ghcr-auth]: https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry
