# CI and releases

Ficus uses GitHub Actions to validate changes and publish distributable artifacts.
The workflows in [`.github/workflows`](../../.github/workflows) are authoritative.

## Pull-request checks

[Core CI](../../.github/workflows/ci.yml) runs typechecks, lint, builds, package
tests, subprocess and restart checks, and setup/updater verification. Native
macOS portability coverage is selected by the changed paths. Test completion
guards require every expected lane and test file to finish successfully.

`test / gates` also runs the whole `apps/cli` unit suite with `bun run test`,
one process per file. It sets `FICUS_TOOL_CALL_KEY` as an agent's bash call
does, and the CLI test preload clears it, so a CLI test gives the same result
in CI and in an agent shell. `.github/test-completion-gate.test.ts` pins the
step and the package script. The Desktop verification fixtures in
`apps/cli/src/desktop-verify.test.ts` need `/usr/bin/ditto`, so they skip on
Linux and run in the macOS portability suite, which fails if they skip there.

The same job runs `bun run test` in `packages/shared`, `packages/client-core`,
`packages/client-react`, `packages/sandbox-server` and `apps/docs`. The
[Documentation workflow](../../.github/workflows/docs.yml) also runs the
`apps/docs` tests, but only for changes to docs paths, and it is not a required
check.

It is also the only lane for `scripts/machine/nix-cache.test.sh`, which runs the
shared Nix cache functions against real Git repositories. The step fails unless
all 11 checks pass and nothing else is printed.

Every database a workflow starts keeps its PostgreSQL data in memory
(`--tmpfs /var/lib/postgresql:size=4g`), as `docker-compose.test.yml` does
locally: `test / core`, the subprocess shards and `local-setup`. With the data on
the runner's disk, every commit waits for a flush. On 26 December 2026 the disk
probably stalled for about ten seconds: the Nix cache suite, which then also ran
in `test / core`, and a database test that normally takes 5 ms both reached the
5-second limit, one after the other.

The limit is far above what the tests use. Sampled every few seconds in one run,
the data peaked at 556 MB in `test / core`, 109 MB in the subprocess shards and
122 MB in `local-setup`, and at least 11.4 GiB of the runner's 15.6 GiB stayed
available. `.github/subprocess-lane-gate.test.ts` fails when a workflow starts a
database without a size-limited `--tmpfs`.

Two checks run their own server on disk. The persistent restart test
(`apps/core/src/db/fixtures/message-enqueue-restart.compose.yml`) proves that
rows survive a container restart, and a restart empties a tmpfs. The rootless box
containment job runs PostgreSQL as a box user would, in the box's home.

`test / core` and `subprocess-tests` use the PostgreSQL major version new installs
get, from `.postgres-version`. `local-setup` uses PostgreSQL 19, which installs
first made in late December 2026 run: it sets up Ficus, migrates and starts Core on
it, and `.github/postgres-version-e2e.ts` proves with both versions that existing
data is always opened by the version that wrote it.

### What blocks a merge

The ruleset for `main` requires three checks: `lint`, `test` and `CLA Check`.
`test` runs nothing itself. It waits for the jobs in its `needs` list and fails
unless each one succeeded: `test / gates`, `test / typecheck`, `test / core`,
`test / web`, `rendered checks`, `subprocess-tests` and `local-setup`. To make
another job block a merge, add it to both `needs` and `LANE_NAMES`; the ruleset
does not change.

A failed, cancelled or skipped job in that list fails `test`. Work that a change
may skip by design therefore sits behind a job that always reports and decides
whether the skip was meant, as `rendered checks` does. `subprocess-tests` and
`local-setup` run on every event, so a skip there is always a failure.
`.github/lane-gate.test.ts` runs the real verdict steps for each of these cases.

These jobs in `ci.yml` also test something but do not block a merge:

- `macOS portability` and its suite need a macOS runner and run only when the
  change touches the paths they cover.
- `Rootless box cgroup containment` and `Managed BigBrain Linux containment` run
  integration scripts against real system services on a disposable runner, not
  `*.test.*` files. They have not been added to the required check.
- `core-typecheck-diagnostics` is a manual memory measurement.

Outside `ci.yml`, the Documentation, Drizzle migration number and Cloudflare
range workflows run only for the paths they cover. A required check that does
not report blocks a pull request for good, so they cannot be required as they are.

`subprocess-tests` and `local-setup` joined the required check in December 2026.
In the 483 CI runs from 8 to 25 December, 331 passed on the first attempt, and
`test` would have finished no later in any of them: `test / core` or
`rendered checks` was always the last to finish. On pull requests the median time
from the start of the run was 1.7 minutes for `local-setup`, 5.9 for
`subprocess-tests` and 15.4 for `test`.

Failures not caused by the change were rare in the same runs. The subprocess
shards had 6 in 478 attempts: five network failures (GitHub, Docker Hub or the npm
registry) and one test whose time limit was too short, since corrected.
`local-setup` had 7 in 501, all on 15 December and all from one fault in the job
(it built a change against the dependencies of `main`), fixed that day. After a
network failure, rerun the failed jobs; `test` reruns with them.

### Every test file has a lane

`.github/test-lanes.test.ts` fails when a test file in the repository
(`*.test.*`, `*.spec.*`, `*_test.*` or `*_spec.*` for Bun, plus `*.test.sh` and
`*.test.py`) is run by no job in `ci.yml`. It reads the workflow's commands and
works out the files each one runs, so there is no list to maintain. A step
counts only when its failure fails the job: not with `if`, `continue-on-error`
or `|| true`, and not with a test name pattern. The job must be one the required
`test` check needs, or one named in `LANES_OUTSIDE_REQUIRED_CHECK` with a reason
(only the macOS suite).

When it fails, add the file to a step in a job `test` needs. A new file inside a
package suite, `apps/web/src`, `apps/web/scripts` or `apps/core/src` is picked
up on its own; one in `.github` or `scripts` has to be named in a step. To see what
each step covers:

```sh
bun .github/test-lanes.ts
```

The [CLA workflow](../../.github/workflows/cla.yml) checks contributor agreements.
See [CONTRIBUTING.md](../../CONTRIBUTING.md) for the signing process.

Build, test, lint and documentation jobs run on `pull_request` with read-only
repository permissions and no stored secrets. The setup/update fixture uses the
automatically issued, read-only `github.token`; contributors do not configure a
personal token or production credentials. First-time contributors may need a
maintainer to approve the workflow run in GitHub.

CLA automation runs separately on trusted base-branch code, with a pinned bot
implementation. It never checks out the contributor's code with its registry
credential. Release jobs run on main pushes, version tags or manual dispatch,
and use GitHub's automatic token to publish; PR jobs do not publish releases or
container images. The unsigned Core build is retained as a workflow artifact.

Linux jobs run on GitHub-hosted Ubuntu 24.04 runners; native portability
tests remain on macOS. Runner selection does not change required checks, tests
or completion guards.

Run `bun typecheck` and the relevant package test entrypoints before opening a
pull request. See [development](development.md) for local commands and isolated
test databases.

## Rendered web checks

The browser checks in `apps/web/scripts/check-*.ts` render real web and farm
components with the real stylesheet and made-up data in headless Chromium, with
no database or backend. They catch what unit tests in jsdom cannot: layout,
wording on the rendered page, motion and theme contrast. CI runs them in three
jobs:

- `Plan rendered web checks` (`bun .github/rendered-checks-gate.ts plan`) diffs
  the event's range the same way the macOS gate does and picks the checks the
  change touches. Each check is listed in
  [`apps/web/scripts/rendered-checks.ts`](../../apps/web/scripts/rendered-checks.ts)
  with its fixture page or production entrypoints. What it covers is computed
  rather than listed by hand: every file the check and its entrypoints import,
  followed through `apps/web`, `apps/farm` and workspace packages, stylesheets included (Bun's
  bundler reads the graph in about five seconds for all checks). A changed
  component, CSS file or piece of wording therefore selects every check that
  renders it, and a new import is covered as soon as it is added. A few paths no
  import graph shows run every check: the runner, the mapping, the shared
  fixture server, `ci.yml`, the lockfile and package manifests (including the
  `playwright-core` pin in `apps/core/package.json`) and the web build
  configuration. The nightly schedule runs every check. When the range or the
  graph cannot be read, the plan fails closed and runs every check.
- `rendered checks (shard N of M)` installs the headless Chromium that matches
  the locked `playwright-core` (`--with-deps`, so its fonts and libraries come
  with it) and runs its share with `bun scripts/run-rendered-checks.ts`. The
  plan balances the checks into at most five shards of about five minutes each,
  using each check's measured `seconds` in the mapping. Within a shard the checks run one at
  a time, because they share Vite's dependency cache and measure layout and
  motion that a busy machine would skew. Each check runs in its own process
  group and is killed with its browser after ten minutes; a failure, a timeout
  or a crash fails the shard, and the other shards still finish
  (`fail-fast: false`).
- `rendered checks` is the verdict. It passes when the plan succeeded and
  selected nothing, or when every shard succeeded. A selected shard that was
  skipped or cancelled fails it. The required `test` check depends on it, like
  the other test lanes, so a broken rendered check blocks the merge.

Before it became required, every check ran four times on CI runners (140 runs,
no failure; the slowest check took 136 seconds against its 600-second cap). A
check that turns out flaky should be fixed, not retried in a loop: the runner
deliberately has no retry.

Every check together takes about 16 minutes on a runner, which the plan splits
into four shards of about four minutes, plus under a minute of installs each:
about 21 job-minutes, and about five minutes of wall clock in parallel with the
other lanes. A pull request runs only what it touches. Replayed over the 150
merges to `main` before this was added, a third selected no check, and the
average was about 9 check-minutes (about 12 job-minutes with installs), mostly
because a change to `packages/shared` or a shared stylesheet reaches nearly
every page.

`test / gates` runs `apps/web/scripts/rendered-checks.test.ts`, which fails
when a `check-*.ts` file is missing from the mapping, a mapped script no longer
exists, or an entry names a fixture its script does not load. The paths a check
covers follow from its imports and those of the fixture or production entrypoints.

Run them locally from `apps/web` (set `CHROMIUM_PATH` when Playwright's own
Chromium is not installed):

```bash
bun scripts/run-rendered-checks.ts --changed origin/main --list   # what CI would select
bun scripts/run-rendered-checks.ts --changed origin/main          # run those
bun scripts/run-rendered-checks.ts check-squad-cards.ts           # named checks
bun scripts/run-rendered-checks.ts                                # every check
```

Each check also runs on its own (`bun scripts/check-<name>.ts`); `SCREENSHOT_DIR`
saves its screenshots when a CI failure needs a closer look.

`check-pwa-offline-navigation.ts` builds the production web app and runs its
service worker in Chromium at `/` and `/ficus/`. It waits for the worker to take
control before shutting down the fixture server. Fresh tabs must still boot the
entry page and render in-scope deep links, while API, sibling app, health
(`/health`, `/health/db`, `/health/address-check/:token`, `/ready`) and
out-of-base navigations must not get the Ficus shell. This checks a previously installed
precache, not first-run offline setup. The shell does not make uncached API data
or live Voice sessions available offline.

`check-pwa-update-auto-apply.ts` builds the production web app twice from the
same source with different build ids, the second standing in for a new deploy
(chunk hashes follow the build id, so nearly every precached URL changes, and
Workbox fetches only the changed ones). While the second build is served, every
`assets/` response is delayed so the new worker's precache install takes about
5 seconds. At `/` and `/ficus/` it checks that, after a resume with no
interaction, the late update applies itself with exactly one reload, and that
after a tap (at `/`) or a scroll (at `/ficus/`) the update waits behind the
"A new version is available" banner and the page does not reload. The rules it
checks live in `apps/web/src/lib/pwaUpdater.ts`: an update may apply itself up
to 15 seconds after an open or resume, until the user taps, clicks, presses a
key, types or scrolls.

If the entry chunk is left out of the service worker precache, the installed app
opens offline with no JavaScript. vite-plugin-pwa fails the build only for a file
over `maximumFileSizeToCacheInBytes` (5 MiB), and a too-broad `globIgnores`
pattern drops files without any message, so after `bun run --filter web build`
the `test / typecheck` job runs `bun scripts/check-web-precache.ts`. It reads the precache
manifest in `apps/web/dist/sw.js` and fails when the entry chunk or anything else
`index.html` loads at startup is missing, or when any other built `.js` or `.css`
file is missing without matching a deliberate exclusion. The size limit and the
exclusions live in `apps/web/pwaPrecache.ts`, which `vite.config.ts` also reads,
so a new exclusion goes there. On success it prints the headroom each entry
asset has under the limit.

## Checkouts

Jobs check out one commit, the `actions/checkout` default. Only `local-setup`
uses `fetch-depth: 0`, because it updates a real clone. A job that needs more
fetches just that, through `.github/fetch-with-retry.sh`:

- The macOS and rendered-check planners fetch the commits and directory listings
  behind the event's two ends, without file contents (`changedPaths` in
  `.github/macos-ci-gate.ts`). The merge base and the changed paths are the ones
  a full clone gives. When the fetch fails, the planners fail closed and select
  everything.
- `test / core` and `Managed BigBrain Linux containment` each fetch one older
  commit by its hash (`test / core` also needs its parent).

On 25 December 2026 a full checkout downloaded 162 MiB, over half of it from other
branches. One commit is 30 MiB, and the planners' history adds 6 MiB.

Two full checkouts hung that day until the job limit cancelled them. Every
workflow that checks out now sets `GIT_HTTP_LOW_SPEED_LIMIT` and
`GIT_HTTP_LOW_SPEED_TIME`, so git gives up on a transfer that stays under 1,000
bytes a second for 30 seconds. `actions/checkout` and the script make three
attempts each. Only downloads are repeated, never tests. The limits do not cover
opening the connection, which curl gives up on after 5 minutes.

Do not add `filter` or `sparse-checkout` to `actions/checkout`: git then
downloads the files while it writes the working tree, which the action does not
retry. `.github/checkout.test.ts` checks these rules.

## Dependency installation

Jobs run `bun install --frozen-lockfile` with no dependency cache. Do not add
`actions/cache` for `~/.bun/install/cache` or `node_modules` without measuring
both paths on the runner first.

The workflows used to cache `~/.bun/install/cache` with a `bun-<os>-` prefix
fallback. Each lockfile change restored the previous cache and saved a
superset, so packages that left the lockfile stayed in the cache. Bun stores
packages unpacked, and every `@anthropic-ai/claude-agent-sdk` bump alone adds
about 700 MB (its glibc and musl Linux binaries). By November 2026 the
compressed entry was about 2.4 GB. A cold cache for the same lockfile is about
2.3 GB on disk and about 510 MB compressed.

Measured over 40 main and pull-request runs before the change, restoring that
cache took 38 to 50 seconds at the median per job (p90 up to 61 seconds), plus
up to 26 seconds to save it after a lockfile change. The 1-minute step limit
in `subprocess-shards` timed out on 6 of 72 shard runs, and those shards never
ran their tests. The uncached `Managed BigBrain Linux containment` job ran the
same full install in 6 seconds at the median (15 seconds at most), and the
cached jobs still spent 1 to 5 seconds in `bun install` after the restore.
Without a cache step, there is no restore that can time out, the repository's
Actions cache quota is not filled by dependency trees, and a real install
failure still fails the job.

## Real-subprocess lane

`subprocess-tests` is the fail-closed verdict for the three `subprocess-shards`
matrix jobs (`1`, `2` and `3`): a failed, cancelled or skipped shard fails it.
The ruleset does not name it. It blocks a merge because the required `test` check
waits for it (see [What blocks a merge](#what-blocks-a-merge)). Matrix fail-fast is
disabled so one shard cannot hide another's diagnostics. Anything that lists the
individual shard jobs by name must include `subprocess-shards (3)`.

The file list in the workflow's **Run real-subprocess tests** step remains the
canonical subprocess inventory. `scripts/run-core-tests.ts` adds every Core
`mock.module` test to the isolated inventory, then partitions that entire list
into three disjoint file lists balanced by measured time. Each file's weight is
its p90 seconds on recent main runs, kept in
`scripts/subprocess-shard-seconds.ts`. Files go, slowest first, to the shard
with the least weight so far (ties broken by path), so every shard job computes
the same split. A file without a measurement still runs, with a default weight
of 10 seconds. The weights only balance the shards; they never decide whether a
file runs and are not timeouts. Membership, completion and plan gates prove that
no file is omitted or duplicated. Every file still runs in a fresh Bun process,
sequentially within its shard, with the existing schema cache and completion
assertions.

`.github/core-test-plan.test.ts` fails when a weighted shard exceeds 320
seconds (the 540-second deadline minus 110 seconds for the slowest setup seen
and 110 seconds of headroom), or when the table names a file that is no longer
in the inventory. When the inventory outgrows that, add a shard; do not raise
the deadline. To refresh the weights, take the `Per-file timing` block from the
logs of recent passing `subprocess-shards` jobs on main, and record each file's
p90 seconds, rounded up.

The weight gate only sees the table, so each shard also compares every passing
file's measured time with its weight. When the two are at least 15 seconds apart
and one is at least twice the other, the `Per-file timing` block in the log and
job summary ends with a `WARNING` line naming the file, its weight (or the
10-second default when it is not in the table) and its measured time, and the
job shows a matching warning annotation. A new file left at the default warns
once it takes 25 seconds. The rule is in `scripts/subprocess-weight-drift.ts`;
replaying 1,617 passing per-file samples from 25 main runs (2026-12-01), it
flagged none, while a factor of 1.5 already flagged routine variance in the
slowest file.

The ratio alone lets a heavy file get much slower before it warns: the
103-second `feedback-routing.test.ts` would need 206 seconds, nearly all of the
110 seconds of headroom. So a passing file also warns, whatever the ratio, when
it runs at least 30 seconds over its weight. This rule only looks at the slower
direction, because an overweighted file wastes headroom but cannot push a shard
past the deadline. The weights are p90s, so across 5,408 passing per-file
samples from 80 main runs (2026-11-27 to 2026-12-01) no file ran more than 10
seconds over its weight (`feedback-routing.test.ts` at 113 seconds); 30 seconds
keeps three times that margin and still warns with about 80 seconds of headroom
left. The warning never fails the lane. If a file keeps warning on main,
refresh its weight as above; the 320-second headroom gate then checks the new split.

The third shard was added in December 2026. Replaying 77 complete main runs
(2026-11-27 to 2026-12-01) against both splits, the slowest shard ran 356
seconds of tests at the median and 443 at p90 with two shards, and 245 and 265
with three. Setup (checkout, image pull, install and fixtures) took 49 seconds
at the median and up to 109. Both deadline failures in that window paired about
440 seconds of tests with a slow setup: a stalled image pull in one run and a
62-second `bun install` in the other.

The target is **under 10 minutes per shard**, measured from job start through
setup, checkout, dependency installation, tests and reporting/post actions, not
summed test-body durations. Provider queue time is excluded. The first step
starts a lane clock; an absolute **540-second** deadline stops test execution,
allows the existing **20-second** TERM-to-KILL cleanup grace, and leaves time
for reports before the target. The 21-minute job timeout is only a hang
backstop, not a performance allowance: the final wall-time check still fails at
600 seconds. Setup steps are individually bounded (at most 18 minutes combined),
with 3 minutes for checkout and 4 minutes for dependency installation
to tolerate a slow package registry. The outer backstop leaves room for diagnostics even
if setup consumes all those hang limits; an already-expired deadline starts no
tests and fails with inventory diagnostics rather than waiting for cancellation.

The `Build pinned shared BigBrain fixture` step runs
`scripts/bigbrain/build-artifact.ts` and `prepare-native-smoke.ts`, which fetch
the pinned BigBrain repository and install its dependencies. Across 553
successful shard runs (27 November to 2 December 2026) it took 3 seconds at the
median, 10 at p99 and 49 at most, but slow network periods produced a 69-second
build and one 300-second command timeout. The step exports
`FICUS_BIGBRAIN_BUILD_DEADLINE_MS`, 150 seconds after it starts: the scripts kill
a command still running at that deadline and start none after it, so their
redacted failure report prints before the step's own 3-minute limit, which is
only a backstop. Each command runs in its own process group, so a kill also
reaches helpers such as `git-remote-https`; for the same reason both scripts
forward SIGINT (Ctrl-C) and SIGTERM by killing the running command's group and
exiting with 130 or 143. Both scripts log each stage on stderr as it starts and
with its elapsed time when it ends, so even a log cut off by the step timeout
shows the stage it was in. `.github/subprocess-lane-gate.test.ts` checks that the deadline
stays below the 300-second per-command timeout and at least 20 seconds inside the
step limit. The step is not retried.

On success and failure, logs and the Actions job summary contain all selected
files sorted by measured wall duration, with `PASSED`, `FAILED`, `INCOMPLETE`
(interrupted), or `UNSTARTED` status. Deadline expiry is always a failure, even
if a child handles TERM and exits cleanly. A setup failure reports unstarted
inventory when checkout and Bun are available. The final reporting step checks
the 600-second target; use the Actions job start/completion timestamps for the
full duration including post actions. A passing test runner alone is not proof
that the end-to-end target was met.

For inventory inspection without starting a database:

```sh
bun scripts/run-core-tests.ts --subprocess --subprocess-shard 1/3 --list
bun scripts/run-core-tests.ts --subprocess --subprocess-shard 2/3 --list
bun scripts/run-core-tests.ts --subprocess --subprocess-shard 3/3 --list
```

Omitting `--subprocess-shard` keeps the full local isolated lane. Sharding is
accepted only with `--subprocess`, and explicit paths must still match the
entire canonical subprocess inventory before partitioning.

## CLI binaries

[CLI Binaries](../../.github/workflows/cli-binaries.yml) builds archives for Linux
and macOS on x64 and arm64, plus Windows x64. It publishes the archives, manifest,
and installer scripts to GitHub Releases. Main builds update `nightly`; version
tags identify versioned releases.

The workflow publishes release assets without requiring SSH access to a host.
Each manifest records the source commit so installed binaries can be identified.

## Machine image

[Publish Images](../../.github/workflows/publish-images.yml) publishes
`ghcr.io/ficushq/ficus-machine` for exe.dev machine provisioning. Main builds are
selected by image-source changes; version tags and manual dispatch build the
image explicitly.

See [the machine image README](../../packages/machine-image/README.md) for local
build commands and [machine upgrades](machines/upgrading.md) for running hosts.
DigitalOcean and other Ubuntu hosts use the setup/bootstrap scripts.

## Self-hosted builds and updates

Use [the setup toolkit](setup.md) to provision a host, or [local mode](../../apps/cli/README.md)
to run Ficus on your own computer. The root [Dockerfile](../../Dockerfile) builds
an image containing Core, the CLI, web assets and embedded documentation.

For existing installations, use the updater appropriate to the installation
method. Deployment credentials belong to the operator's environment; they are
not needed to run the normal source validation checks.
