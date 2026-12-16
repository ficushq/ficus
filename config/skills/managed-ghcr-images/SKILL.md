---
name: managed-ghcr-images
description: Load private ghcr.io images into the squad's Docker daemon with ficus integration pull-image, and use them from Compose without registry credentials
required-permission: integrations:use
---

# Private GHCR images in the squad box

This squad can load private `ghcr.io` images through Ficus. Core holds the registry token, downloads and verifies the image, and loads it into the Docker daemon of the shared squad box (the one `squad_bash` uses). You never see the token, and there is nothing to log in to.

## Pull an image

```bash
ficus integration pull-image ghcr.io/owner/package:latest
ficus integration pull-image ghcr.io/owner/package@sha256:<64 hex characters>
```

- Pass a complete, lowercase `ghcr.io/owner/package` reference with either a tag (`:latest`, `:v1.2.3`) or an exact digest (`@sha256:…`). Other registries, a reference without a tag or digest, and `tag@digest` combinations are refused.
- A tag is resolved to a digest at pull time. When it points to a multi-platform index, Core picks the Linux image for the squad machine's architecture.
- Run it as yourself in the current squad. You cannot choose the account, squad, box or Docker host.
- **Set the bash tool timeout to 960 seconds** for this command. The default is too short for larger images; the CLI itself waits up to about 15 minutes.

A successful response is JSON:

```json
{
  "localImage": "ghcr.io/owner/package:ficus-sha256-<manifest hex>",
  "digest": "sha256:…",
  "manifestDigest": "sha256:…",
  "configDigest": "sha256:…"
}
```

- `localImage` is the tag to use. It is always named by the verified image manifest digest, never by the tag you asked for.
- `digest` is what your reference resolved to (an image manifest, or a multi-platform index). Request `ghcr.io/owner/package@<digest>` later to pin the same image.
- `manifestDigest` is the single-platform image manifest that was loaded; `configDigest` is its image config.

## Use it from Compose

Use the returned `localImage`, not the upstream tag or `@sha256:` reference, and stop Compose from contacting the registry:

```yaml
services:
  app:
    image: ghcr.io/owner/package:ficus-sha256-<manifest hex>
    pull_policy: never
```

- Never run `docker login ghcr.io`, `docker pull`, or `docker compose pull` for these images, and do not create Docker config or credential files. They would fail without credentials, and the managed pull is the only supported path.
- Run Compose and other Docker commands with `squad_bash`, because the image is in the squad box's daemon, not your private box.

## Verify the loaded image

```bash
docker image inspect --format '{{.Id}}' ghcr.io/owner/package:ficus-sha256-<manifest hex>
```

The ID must equal `manifestDigest` (containerd image store) or `configDigest` (classic image store). Like any local tag, anyone with access to the squad daemon could replace it later, so check before relying on it.

## Retrying after a failure or a lost response

A load error, a timeout or a lost response can happen after Docker already imported the image. Before retrying, inspect the `ficus-sha256-<manifest hex>` tag as above and compare its ID with the digests you know. If it matches, use it. If you never received a response, you do not know the digests yet: retry once, then compare. Do not loop on retries.

## Errors

- **400** (`A ghcr.io image reference with a tag or sha256 digest is required`): the reference is malformed. Fix the reference.
- **403** (`Managed GHCR pull not authorized for this squad, image or runtime`): this squad's GitHub account does not allow this image, pulls are off, the token is missing or expired, more than one additional account allows it, or the squad box is not ready. Do not retry and do not look for credentials. Ask a person to check **Settings → Integrations → GitHub → GHCR image pulls** for the squad's account.
- **503 busy** (`Managed GHCR pull is busy`): another pull is running on this Core. Wait a minute and try again.
- **503 unavailable** (`Managed GHCR pull is unavailable`): the squad box or its machine is temporarily unavailable, or the pull was interrupted. Check the local tag as described above, then try again later.
- **502**: the registry response could not be fetched and verified (for example a missing tag, an unsupported image or architecture, or no package access), or Docker could not load the verified image. Report it rather than working around it.

Admins configure access in Settings; agents cannot change it. If you need an image you are refused, ask the owner which account and image list should allow it.
