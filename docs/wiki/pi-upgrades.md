# Upgrading Pi

Ficus pins `@earendil-works/pi-agent-core`, `pi-ai`, `pi-coding-agent` and
`pi-tui` to the same version. A Dependabot version change alone is not enough:
the agent-core queue, coding-agent runtime and pi-ai provider patches must
travel with the new release.

## Command for a repair checkout

From a dedicated, clean checkout of the current Ficus baseline, run:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run pi:upgrade "$TARGET_VERSION"
```

Set `TARGET_VERSION` to one exact, newer published version, without a `v`
prefix or a range. Use the Bun version in `.bun-version`, Node.js 24 (minimum
22.19), Git, Bash, `curl`, `tar`, GNU checksum tools and Docker with Compose
for project-scoped test cleanup. The command downloads
packages from the public npm registry and fetches `v<TARGET_VERSION>` from
`earendil-works/pi`. The builds execute upstream build scripts, so run this in
an isolated checkout with no production credentials or deployment access.

The command works on a temporary copy. It three-way merges the reviewed source
overlays from the pinned baseline, ports the existing pi-ai patch against the
checksum-verified tarball, and migrates the upstream build lock. The existing
regenerator still checks pristine output against published packages and
requires two byte-identical overlay builds and generated patches. The candidate
also has to pass the no-drift gate and a fresh
`bun install --frozen-lockfile --ignore-scripts`. The focused Core package runner
checks the provider, catalog, model and session tests and the configured
code-ast extension in both source and bundled form. A missing test or incomplete
run stops the upgrade. The command tears down the temporary checkout's test DB
project whether the tests pass or fail; it does not use an inherited database URL.
The command checks all four resolved package versions against the registry
integrities and rejects mixed versions, including nested copies in `bun.lock`.

Exit `0` means reviewable changes are in the checkout: the Core and extension
pins, all three patch bindings and artifacts, the versioned overlays with port
notes and build lock, `patches/pi-release.json` (used by regeneration and CI),
and the workspace `bun.lock`. The command does not commit, push, publish or
install into the original checkout. Review the diff, then use normal PR review
and applicable CI before delivery. The focused checks here do not replace CI.

## When automation stops

A nonzero exit starts with `Pi upgrade stopped:` and names the failing stage.
The command does not copy candidate files back if a port, install, or guard
fails. A repair flow can retry a confirmed transient network error or correct
a setup issue, but should route these cases to engineering:

- A missing release tag, package, integrity match or exact version: confirm
  the upstream release and resolve package skew before regenerating.
- An overlay conflict, a changed overlay delta or a rejected pi-ai hunk:
  port the still-required Ficus changes against the new upstream behavior.
  A hunk that no longer applies is not evidence that it can be dropped.
- Pristine output mismatch, changed build inputs, or a failing guard:
  investigate the upstream build, API, behavior or catalog. Do not edit a test
  expectation just to get the command to pass.
- Test DB cleanup failure: retry `bun run test:db:down` from the printed
  temporary Core directory before removing the temporary checkout. No candidate
  files are copied back if cleanup fails.

If upstream really makes a Ficus change redundant, record the exact release
and replacement behavior in the new overlay README, with the upstream source
or published artifact and a focused check proving equivalence. Only remove the
redundant hunk or binding in a reviewed engineering change. Keep the remaining
patches and retain the regression check. The automated path never makes that
judgment itself. The [1.8.0 port notes](https://github.com/ficushq/ficus/blob/bcdf013f9eb3b5cb9cd408f56810c1b75dfbb777/patches/pi-coding-agent-1.8.0-source/README.md)
and [PR 1246](https://github.com/ficushq/ficus/pull/1246) are examples of the
evidence to retain (including the catalog correction already supplied by Pi).
