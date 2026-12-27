# Machine host Nix store cleanup

All boxes on a machine share one `/nix/store`. This page explains what puts
packages there, what keeps them, and how a machine removes the ones nothing
needs any more. The program is `scripts/machine/nix-store-cleanup.sh`; the
machine runs it by itself from a systemd timer.

**By default a machine only reports.** It gives every owner GC roots and logs what
it would delete, but deletes nothing until `FICUS_NIX_CLEANUP_MODE=auto` is set on
that machine ([Settings](#settings)). A later release changes the default, once
the reports of real machines have been looked at.

Deleting too much breaks every box on the machine, so every rule below keeps a
package when in doubt.

## How packages arrive, and what keeps them

`scripts/machine/bootstrap.sh` installs Nix 2.24 with a root-owned daemon.
Packages arrive in three ways: the machine's own Nix profile, the Devbox
prewarm that runs when a machine becomes ready, and everything a box installs
(its tools in `~/.ficus/devbox`, the integration tools in `~/.ficus/toolchain`,
and any project with its own Devbox or Nix files).

Nix deletes only what no garbage collector (GC) root reaches. What was found on
2026-12-26:

| Needs packages                    | What Nix itself protects                                                                         | What was missing                                                                                                                                                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The machine                       | `/nix/var/nix/profiles/default`                                                                  | Links or configuration elsewhere on the machine that name a package                                                                                                                                                                                           |
| A live or parked box              | Its current Devbox profile, through a link in `/nix/var/nix/gcroots/auto` that names a home path | Packages that appear only as text or in a program: the saved Devbox environment (`.nix-print-dev-env-cache`) names a compiler and build tools that the profile does not contain, and programs or Python environments made with an older profile name that one |
| A removed box, kept as an archive | Nothing: its home is a `.tar.gz`, so the links in `gcroots/auto` point nowhere                   | Everything                                                                                                                                                                                                                                                    |
| The prewarmed tools               | Nothing after the temporary prewarm box is removed                                               | Everything, until another box uses the same tools                                                                                                                                                                                                             |
| `/opt/ficus/cache/nix`            | Not affected: it holds Git objects of downloaded sources, not store packages                     | Nothing                                                                                                                                                                                                                                                       |

Nothing removed packages: Ficus never ran a collection, and `/etc/nix/nix.conf`
sets neither `min-free` nor a schedule. Devbox deletes its older profile
generations by itself, so their packages stay without a root. A plain
`nix-collect-garbage` is **not safe** on a machine, because of the middle column
of missing roots above.

The Docker runtime is separate: each sandbox has its own store there, and
`ficus` cleans those with the sandbox.

## What a run does

1. **Box archives.** A step of its own with its own log line: deletes files in
   `/opt/ficus/archive` past their retention. A dry run only counts them.
2. **References.** Reads every box home (and the box's private `/tmp`), every
   other home, `/root`, `/etc`, `/usr/local`, `/opt` and `/srv`, and every
   remaining box archive, and collects the store packages they name:
   - every symbolic link into `/nix/store`;
   - the contents of programs, libraries, build files, environment files, and
     everything in `.devbox`, `.ficus` and `.config`. The first run reads all of
     them, later runs only what changed, and every 30 days all again;
   - for an archive, its whole unpacked content, once.

   A directory of the machine that is itself a link is read where it leads. So is
   what links inside machine directories and other homes lead to elsewhere, such as
   `/srv/app` on a data disk. Links out of a box home are not followed.

3. **GC roots.** Gives each owner real roots in
   `/nix/var/nix/gcroots/ficus/<box|home|machine|archive>/<name>/`. New roots are
   added before outdated ones are removed. Nix then also keeps everything those
   packages depend on, and whatever a running process uses.
4. **Dry run.** Asks Nix which packages are unused, logs how much that is and the
   largest packages, and records when each was first seen unused. For each of the
   20 largest it also says whether a home mentions it in a file that does not keep
   it (see [Known limits](#known-limits)).
5. **Deletion**, only if all of the conditions below hold.

### When it deletes

- The mode is `auto`, and the run is not a manual `--dry-run`.
- Every reference in step 2 could be read in this run. One home or recent archive
  that cannot be read stops the deletion for the whole machine. So does a file
  system mounted inside anything that is read, because it is not read itself. The report and the log name
  the box or path, so that one box does not stop a machine unnoticed. Such a run still
  makes the report, marked as incomplete, but nothing it finds counts towards the
  days below.
- The disk of `/nix` is at least 80% full, and at least 1 GiB can go.
- A package was unused in every run for at least 3 days. The first run can
  therefore never delete: the first deletion follows a logged dry run by at least
  3 days.
- No bootstrap, provision, restore or removal is running, and no package
  installation (a connection to the Nix daemon, or a `devbox` command that
  changes packages).

It uses `nix-store --delete` with the exact packages, never
`--ignore-liveness`. Nix checks the roots again for every group and refuses a
package that came into use. Before each group (at most 1 GiB or 200 packages)
the Devbox state of every box is read once more.

### Limits and interruption

- Only one systemd service (`ficus-nix-store-cleanup.service`) deletes, so there
  are never two at once and whoever needs the machine can stop it. A lock keeps a
  manual `--dry-run` apart from it.
- Idle CPU and I/O priority, a memory limit, at most 90 minutes of reading
  (30 for each step of one home) and 20 minutes of deleting per run. The timer fires every 6 hours; a run with
  nothing left to do is skipped until about a day after the last one.
- Bootstrap, provision, restore and removal hold
  `/run/ficus-nix-store.lock` shared. When the cleanup has it, they stop the
  service and continue, normally within seconds.
- A stop between or during groups is safe: Nix forgets a package before it
  deletes the files, and a later run removes what is left of it.

## Restored boxes

An archive on the machine keeps its packages for as long as the archive exists.
What happens after that depends on what is restored:

- **Core's restore and a migration to another machine** carry only `workspace`
  and `.private`. The new box has a new `~/.ficus`, so Core installs its own
  Devbox set there from scratch. Nothing in the archive is needed for that.
- **A project in `workspace` with its own Devbox or Nix files** is not installed by
  provisioning. The next `devbox` command in that project downloads what is
  missing; programs and Python environments built with a package that is gone have
  to be built again.
- **A whole home unpacked by hand** from `/opt/ficus/archive` brings the old
  `~/.ficus/devbox/.seeded`. Core takes that as "already installed" and skips the
  installation. If the packages are gone, run `devbox install` in `~/.ficus/devbox`
  as the box user.

## Box archives

Removing a box writes `/opt/ficus/archive/<box>-<epoch>.tar.gz`. They are kept
for 14 days, one per box. Until now only the next removal on the same machine
applied that, so a machine without removals kept them. In mode `auto` the cleanup
now applies the age on every run as well; a dry run leaves them to the next
removal. The files of December 14 to 26, 2026 were still
inside the retention.

## Settings

Defaults apply without any file. To change them on a machine, write
`/etc/ficus/nix-store-cleanup.env` as root:

| Setting                          | Default   | Meaning                                                              |
| -------------------------------- | --------- | -------------------------------------------------------------------- |
| `FICUS_NIX_CLEANUP_MODE`         | `dry-run` | `dry-run` deletes nothing; `auto` deletes; `off` does nothing at all |
| `FICUS_NIX_CLEANUP_DISK_PERCENT` | `80`      | Delete only when the disk is at least this full                      |
| `FICUS_NIX_CLEANUP_MIN_MB`       | `1024`    | Delete only when at least this much can go                           |
| `FICUS_NIX_CLEANUP_UNUSED_DAYS`  | `3`       | How long a package must have been unused (at least 1)                |
| `FICUS_ARCHIVE_RETENTION_DAYS`   | `14`      | Age after which the cleanup deletes a box archive                    |

An invalid value means the default. A manual `--dry-run` uses the same file, but
never deletes.

## Checking a machine

`ficus system storage` has a `nixStore` entry per machine: size of the store,
how much is unused, the last check and its result, what made it incomplete, the
largest unused packages and who mentions them, the last deletion, and the box
archives. It is read with the disk usage during a storage scan. Only root can read
the file on the machine, because it can name paths inside homes. As root on
the machine:

```bash
systemctl list-timers ficus-nix-store-cleanup.timer
journalctl -u ficus-nix-store-cleanup.service          # sizes, reasons, largest packages
bash /opt/ficus/bin/nix-store-cleanup.sh --dry-run     # check now, delete nothing
systemctl start ficus-nix-store-cleanup.service        # run now, under the usual conditions
nix-store -q --roots /nix/store/<package>              # who keeps a package
```

| Result            | Meaning                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| `dry-run`         | Checked; nothing has been unused long enough, the mode is `dry-run`, or it was a manual dry run |
| `below-threshold` | Checked; the disk is not full enough                                                            |
| `too-little`      | Checked; less than the minimum can go                                                           |
| `incomplete`      | Something could not be read or time ran out; nothing was deleted                                |
| `busy`            | A provision or installation was running; tried again at the next timer                          |
| `cleaned`         | Deleted everything that qualified                                                               |
| `partial`         | Deleted some; stopped by the time limit, an installation or a refusal                           |
| `interrupted`     | Stopped from outside, for example by a provision                                                |
| `failed`          | Nix reported an error; see the journal                                                          |

## Known limits

- The data directory of a box's rootless Docker (`~/.local/share/docker`: images,
  containers and volumes) is not read. Images bring their own packages, and what a
  running container uses from the machine's store is kept as an open file. A
  package that only a file in a volume names is not kept. Docker's overlay and
  volume mounts live in a mount namespace of its own, so they do not make a run
  incomplete.
- A file that names a package but is of none of the kinds in step 2 (for example
  a project's JSON or TOML configuration, or a note) does not keep it. The report
  shows how much this matters: `MENTIONED in` marks a large unused package that
  such a file names (text and configuration files up to 1 MB, outside
  `node_modules` and `.git`). This needs an answer before deleting becomes the
  default. Packages fetched with `nix shell` or `nix run`
  have no root either, which is how Nix itself treats them; they are downloaded
  again on the next use.
- A file in `/etc` that is a link to a file elsewhere is judged by the name of its
  target: `/etc/app.conf` linked to `/data/conf/app.conf` does not keep a package
  it names, while a real file in `/etc` does. This too needs an answer before
  deleting becomes the default.
- A home that keeps the only copy of a package it built itself keeps it only
  through such a reference or a Nix result link.

## Tests

`scripts/machine/nix-store-cleanup.test.sh` runs in CI with a stand-in for
`nix-store`. `scripts/machine/nix-store-cleanup.integration.sh` runs real Nix in
a disposable container with its own store; run it when the script or the pinned
Nix version changes. Never test on a live machine's store.
