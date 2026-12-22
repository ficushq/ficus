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
The regenerator and the upstream build lock migration get an allowlisted
environment (`upstreamEnvAllowlist` in `scripts/upgrade-pi.ts`: `PATH`, `HOME`,
`TMPDIR`, locale, terminal, time zone, proxy and CA settings), so tokens in the
calling shell do not reach upstream scripts. The allowlist does not sandbox the
filesystem, which is why the checkout still needs to be isolated.

The command works on a temporary copy. It three-way merges the reviewed source
overlays from the pinned baseline, ports the existing pi-ai patch against the
checksum-verified tarball, and migrates the upstream build lock. `bun pm migrate`
can hoist a version to the root that upstream's npm lock gives only to an app
workspace outside `packages/` (Pi 1.10.0 hoisted the p4 app's `marked`). The
command puts npm's root version back, nests the app's version under that app,
and lists each correction in the overlay README. Other long-standing root
differences (such as `retry` and `agent-base`) are left as Bun migrated them.
The upgrade stops only when an app-only hoisted version has no Bun-resolved
copy of npm's root version to put back. The existing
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
and the workspace `bun.lock`. When the copy-back finishes, the old overlay
directory is gone, apart from any directory that still holds ignored files.
The command does not commit, push, publish or install into the original
checkout. Review the diff, then use normal PR review and applicable CI before
delivery. The focused checks here do not replace CI.

### Reviewing an upgrade PR

The pins in `patches/pi-release.json` decide what regeneration and CI trust, so
check them independently on every upgrade PR instead of trusting the command's
output:

- `tarballSha1` for `pi-ai`, `pi-coding-agent` and `pi-agent-core` should
  match `npm view @earendil-works/<package>@<version> dist.shasum` for the
  target version.
- `ref` should be the commit the upstream `v<version>` tag points to, as shown
  by `git ls-remote https://github.com/earendil-works/pi.git 'refs/tags/v<version>*'`
  (for an annotated tag, compare with the peeled `^{}` line).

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
  When only a pi-ai hunk's context moved, apply the patch with fuzz or by hand
  to the new tarball and regenerate it with the same `git diff` flags as
  `portAiPatch` in `scripts/upgrade-pi.ts`. Check that its signed lines match
  the old patch exactly. Then put it in place of the old version's patch in a
  local commit and rerun the command. Leave that commit out of the pushed
  history; the copied-back result replaces the old patch anyway. Pi 1.10.0
  needed this for `dist/api/anthropic-messages.js` and
  `dist/providers/anthropic.js`.
- An overlay conflict where the Ficus change only sits next to an upstream
  change: `git merge-file` reports adjacent hunks as a conflict even when they
  touch different lines. In a local commit, rewrite the old overlay so its
  delta no longer touches the line next to upstream's change, rerun the
  command, then restore the real delta in the new overlay, check that its
  signed lines match the old overlay's, and regenerate with
  `PI_MONO_DIR=<clean checkout at the new ref> bun run patch:pi-coding-agent --write`.
  Leave the temporary commit out of the pushed history. Pi 1.11.0 needed this
  for `tools/read.ts`.
- Pristine output mismatch, changed build inputs, or a failing guard:
  investigate the upstream build, API, behavior or catalog. Do not edit a test
  expectation just to get the command to pass.
- Test DB cleanup failure: retry `bun run test:db:down` from the printed
  temporary Core directory before removing the temporary checkout. No candidate
  files are copied back if cleanup fails.

The final copy-back into the checkout runs only after every check passes, but
it is not atomic. If it stops partway (for example, the disk fills or the
process is killed), the checkout can hold a mix of old and new files. The
command only starts from a clean commit, so run this from the checkout root to
get back to that commit, then retry:

```sh
git restore .
git clean -fd patches
```

`git restore .` brings back the edited and removed tracked files, and
`git clean -fd patches` removes the new overlay and patch files. Ignored files
are left alone.

If upstream really makes a Ficus change redundant, record the exact release
and replacement behavior in the new overlay README, with the upstream source
or published artifact and a focused check proving equivalence. Only remove the
redundant hunk or binding in a reviewed engineering change. Keep the remaining
patches and retain the regression check. The automated path never makes that
judgment itself. The [1.8.0 port notes](https://github.com/ficushq/ficus/blob/bcdf013f9eb3b5cb9cd408f56810c1b75dfbb777/patches/pi-coding-agent-1.8.0-source/README.md)
and [PR 1246](https://github.com/ficushq/ficus/pull/1246) are examples of the
evidence to retain (including the catalog correction already supplied by Pi).
