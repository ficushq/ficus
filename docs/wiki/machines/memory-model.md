# Machine host memory model

How the boxes on one machine host share its memory: what a box may burst to,
what is protected, what gets killed when memory runs out, and how the agent
hears about it. The policy lives in `scripts/machine/box-provision.sh` (per box,
on every provision) and `scripts/machine/bootstrap.sh` (per host, on every
bootstrap). Both target Ubuntu 24.04 (systemd 255, cgroup v2).

## Why

On 2026-11-16 one box on a 16 GB host with no swap and 57 boxes ran two copies
of a Next.js dev server. They grew to 6.7 GB between them and the box's slice
reached 7.7 GB, just under its 45% soft cap. With no swap, the kernel could only
reclaim the file cache every box shares: memory pressure (PSI `full avg10`)
reached 95% and the load average 69. Nothing was OOM-killed, but systemd itself
stalled, so provisioning other boxes failed (a 20 second `daemon-reload` timed
out and was reported as a Docker containment failure) and Docker health checks
timed out for about 12 minutes.

The policy that follows: a single box should be able to burst to a sizable share
of a host whose other boxes are idle, and its neighbors are protected by memory
pressure protection (floors, swap, systemd-oomd), not only by a lower cap.

## What a box may burst to (caps)

Each box's slice (`user-<uid>.slice` in user mode, `ficus-box-<user>.slice` in
system mode) gets a root-owned drop-in, `50-ficus-box.conf`, with caps that scale
with host size: a percentage on large hosts, most of the host on small ones.

| Quantity                                                             | Formula                                                   | Constant(s)                                                                            |
| -------------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Host reserve R                                                       | max(512 MiB, 10% of MemTotal)                             | `SLICE_HOST_RESERVE_FLOOR_KB`, `SLICE_HOST_RESERVE_PCT`                                |
| `MemoryMax` (hard cap; the kernel OOM-kills inside the box above it) | min(MemTotal - R, max(40% of MemTotal, 3 GiB))            | `SLICE_MEMORY_MAX_PCT`, `SLICE_MEMORY_MAX_FLOOR_KB`                                    |
| `MemoryHigh` (soft cap; the box is throttled and reclaimed above it) | min(`MemoryMax` - 256 MiB, max(30% of MemTotal, 2.5 GiB)) | `SLICE_MEMORY_HIGH_PCT`, `SLICE_MEMORY_HIGH_FLOOR_KB`, `SLICE_MEMORY_HIGH_HEADROOM_KB` |

| Host   | `MemoryMax` | `MemoryHigh` |
| ------ | ----------- | ------------ |
| 2 GiB  | 1.5 GiB     | 1.25 GiB     |
| 4 GiB  | 3 GiB       | 2.5 GiB      |
| 8 GiB  | 3.2 GiB     | 2.5 GiB      |
| 16 GiB | 6.4 GiB     | 4.8 GiB      |
| 32 GiB | 12.8 GiB    | 9.6 GiB      |

Every box role gets the same caps. (Before this model, caps were a flat 35% /
50%, and 45% / 50% for Docker-capable squads.) On small hosts the cap is not
what protects the neighbors; the floors, swap and oomd below are.

`box-provision.sh --print-slice-limits --memtotal-kb <kB> [--swaptotal-kb <kB>]
[--box-count <n>]` prints the drop-in for any host size without touching the host.

## What is protected (floors)

`MemoryLow` is memory the kernel reclaims from a cgroup only after every
unprotected page on the host is gone, so under pressure a greedy box reclaims
from itself before it can take the working set of a quiet neighbor.

- **Each box:** min(256 MiB, its share of the floor pool), where the pool is 40%
  of the box budget (MemTotal - R) divided by the number of box accounts on the
  host (`SLICE_MEMORY_LOW_MAX_KB`, `SLICE_MEMORY_LOW_POOL_PCT`). On the 16 GB
  incident host, 57 boxes get about 101 MiB each instead of 256 MiB (57 x 256 MiB
  would have been 14.6 GB). A floor only protects memory the box actually uses,
  so idle boxes claim nothing.
- **Host-critical services:** `system.slice` (systemd, journald, sshd, every
  box's socket proxy, the browser service) gets 50% of R, and `user-0.slice` plus
  the provisioning SSH user's own `user-<uid>.slice` (Core's SSH commands and
  tunnels) get 25% of R each (`HOST_SYSTEM_MEMORY_LOW_PCT`,
  `HOST_ADMIN_MEMORY_LOW_PCT`). This keeps the control path answering under
  pressure.
- **The pool as a hard bound:** `user.slice` carries the user-mode boxes' floors
  plus the admin floors, and `ficus.slice` / `ficus-box.slice` carry the
  system-mode boxes' floors. A child's protection is only effective up to its
  parent's, so the total stays bounded even while a box provisioned earlier,
  with fewer neighbors, still carries a larger share.

These host drop-ins (`/etc/systemd/system/<slice>.d/50-ficus-memory-floor.conf`)
are recomputed on every provision and rewritten only when a value changes.
`--print-host-floors` prints them.

## Swap

`bootstrap.sh` creates a swapfile at `/swapfile` of 25% of RAM, at least 1 GiB
and at most 4 GiB (`MACHINE_SWAP_*`), only when the disk keeps 5 GiB free after
it. It follows the same state machine as `ensure_swapfile` in
`scripts/setup/lib.sh`: an active managed swapfile is kept, another active swap
device is left alone, an existing file is re-activated, and a new file is
allocated through a temporary file. Each box may use at most 25% of the host's
swap (`MemorySwapMax`, `SLICE_SWAP_MAX_PCT`), so one box cannot fill it.

`box-provision.sh` computes that share from the host's `SwapTotal` when it
provisions a box, so a box provisioned before the host had swap starts with a
share of 0. Right after it ensures the swapfile, `bootstrap.sh`
(`refresh_box_swap_shares`) sets `MemorySwapMax` in every existing box's
`50-ficus-box.conf` to the current share: it rewrites only that line where it
differs, adds it to drop-ins that predate it, and reloads systemd once for the
whole host. A converged host changes nothing and does not reload. This is done
in bootstrap rather than on every ensure so that a host with many boxes never
reloads systemd once per box, and because bootstrap can run before the newest
`box-provision.sh` reaches the host. `BOX_SWAP_SHARE_PCT` in `bootstrap.sh` must
equal `SLICE_SWAP_MAX_PCT`; a test checks it.

A swapfile rather than zram: zram needs a kernel module that some provider
kernels lack, and its compressed pages still live in RAM and cost CPU exactly
when the host has neither to spare. With swap, cold pages (idle sandbox
servers, the unused heap of a dev server) can leave RAM, so reclaim is no longer
limited to the shared file cache.

## What gets killed (systemd-oomd)

`bootstrap.sh` installs and starts `systemd-oomd` and sets
`DefaultMemoryPressureDurationSec=20s` (oomd's default is 30s). The box units
set `ManagedOOMMemoryPressure=kill` with `ManagedOOMMemoryPressureLimit=50%`:
when the monitored cgroup's tasks are all stalled on memory for more than half
of the time for 20 seconds, it is thrashing rather than busy, and oomd SIGKILLs
the leaf cgroup below it that is reclaiming the most.

What can be killed, and what never is:

- **The box's commands.** The sandbox server unit is delegated (`Delegate=yes`)
  and systemd starts the server in the `supervisor` subgroup
  (`DelegateSubgroup=supervisor`). The server moves every bash invocation into
  its own `workload/inv-<invocation id>` leaf while it is still stopped in
  admission, so a dev server, build or test run is a separate kill candidate,
  together with everything it started.
- **Managed apps and monitors, one at a time.** They run under the box's single
  tmux server. `ficus_tmux_new` moves the tmux server and each new session's
  launcher into `workload/tmux-server`, which the server creates marked
  `user.oomd_omit` (it holds only tmux and the small launchers, and killing it
  would end every session). Each launcher moves its command, not itself, into
  `app-<id>` or `monitor-<id>`
  (`apps/core/src/services/sandbox/workload-leaf.ts`), so a kill stops only
  that app or monitor, and the launcher records why it ended.
  The tmux on these boxes is built with systemd support: it moves every new
  pane into a transient `app.slice/tmux-spawn-<uuid>.scope` of the box user's
  manager, outside the server's unit, on every box with a user bus (all squad
  boxes). A launcher therefore cannot find `workload/` from its own cgroup, so
  `ficus_tmux_new` resolves it in the creating command (still in its
  `inv-<id>` leaf), passes it to the session as `FICUS_WORKLOAD_DIR`, and
  moves the pane back. Helpers the launcher started before that stay in the
  scope (a monitor's log writer and watchdog); see
  [tmux scopes](runtime-provisioning.md#private-tmp-per-box). Before this, every
  squad box ran its apps' launchers and commands together in tmux's scope with
  no leaf, so one memory kill took both and nothing was recorded. A managed app reports whether its leaf was
  created (`memoryGroup` on the app: `isolated`, or `unavailable` with the
  reason) instead of skipping it silently.
- **A user-mode box's rootless Docker:** `ficus-docker.slice` (dockerd and
  every container scope) is monitored the same way through
  `/etc/systemd/user/ficus-docker.slice.d/50-ficus-oomd.conf`. When the kill
  picks `docker.service` itself, its containers can outlive it. The restarted
  daemon clears those orphans and their stale runtime state before it starts
  (see [Recovery after a killed daemon](runtime-services.md#per-box-rootless-docker)).
- **Never the sandbox server.** The server marks `supervisor` with the
  `user.oomd_omit` xattr, which oomd honors because the candidate and the
  monitored unit are owned by the same (box) user. The server keeps answering,
  so the agent hears what happened.

Ubuntu's `systemd-oomd` package also ships two default policies, and
`bootstrap.sh` replaces both with same-named files in `/etc/systemd/system`
before the package is installed: `ManagedOOMSwap=kill` on `-.slice` (kill
whichever cgroup on the host swaps the most once swap is 90% full) and
`ManagedOOMMemoryPressure=kill` on every `user@.service` (which could pick a
box's own user manager or an admin session). Neither can be steered away from a
sandbox server, because oomd honors `user.oomd_omit` only below a cgroup the
box user owns. Swap is bounded per box by `MemorySwapMax` instead.

The kernel OOM killer still acts inside a box that reaches its `MemoryMax`.

Units provisioned before this model, servers that are not delegated, and the
k8s and Docker runtimes run commands in the server's own cgroup exactly as
before (the server logs `Workload cgroups: off`).

## How the agent hears about it

- **A command that was running:** its result is the error `Killed by
systemd-oomd: this box was under sustained memory pressure ...` (or `Killed by
the kernel OOM killer: this box reached its memory limit ...`) with exit status
  137, instead of a bare signal. The server reads the kill counters on the
  command's own leaf: oomd's `user.oomd_ooms` xattr and the kernel's `oom_kill`
  count in `memory.events`
  (`packages/sandbox-server/src/services/workload-cgroup.ts`).
- **A background process started by an earlier command** (a dev server, a test
  database started with `&`): the next command run in that box by the SAME agent
  starts its output with a `[ficus] systemd-oomd killed the processes started by
an earlier command of yours in this box (...)` notice naming the command that
  started it. Core sends each agent's id with its bash and squad bash commands
  (the request's `owner`); other agents sharing a squad box, and Core's own
  housekeeping commands, never receive another agent's notices.
- **A managed app or monitor:** its launcher survives the kill, records exit
  status 137 as usual, and appends `[ficus] Killed by systemd-oomd: ...` (or the
  kernel OOM killer line) to the app's or monitor's log, judged from the killed
  leaf's `memory.events` and `user.oomd_ooms` counters since launch. The sandbox
  server reads the xattr on demand through a box-local socket. An unchanged count
  rules out an oomd kill even under high pressure. If the count is unavailable,
  the launcher labels a pressure-based inference as a possible kill instead.

## Background processes after the work ends

A background process an agent's command leaves running stays in that command's
leaf, and is stopped when the agent's flow attempt ends, when the agent goes
dormant, or when its work stream is done or canceled, unless it was started with
`FICUS_KEEP_RUNNING=1`. See [leftover processes](leftover-processes.md).

## Taking turns at heavy work

Everything above limits the damage once a box uses too much. The
[host slot budget](host-slot-budget.md) keeps squads from all starting heavy
work at the same time: slot pools marked host-shared share one budget per
machine, derived from its size, and a squad with no pool is given a default
one.

## Starting a dev server twice

Before spawning, the server checks a command that starts a known dev server on
an explicit port (`next dev --port 3000`, `vite --port`, `PORT=3000 npm run dev`,
`python -m http.server 8000`, and similar). If a process of the same box already
listens on that port, the command fails at once with exit status 98 and a
message naming that process, its command line and its working directory,
instead of starting a second copy (`dev-server-guard.ts`). A command that also
stops processes (`kill`, `pkill`, `fuser`, `lsof`) is replacing the server and is
not checked.

## Provisioning under host memory pressure

When the `daemon-reload` that installs a box's limits times out and
`/proc/pressure/memory` shows `full avg10` of at least 10%, `box-provision.sh`
exits 69 with `FICUS_HOST_MEMORY_PRESSURE` and the PSI reading. Core turns that
into `BoxHostMemoryPressureError`, a startup retry (`box_host_memory_pressure`,
30 seconds doubling to 8 minutes) whose stream notice names the host's memory
pressure. It is not reported as a Docker containment failure, and Docker is left
as it was: the limits loaded by the last successful provision still apply. The
same timeout on a calm host, and any reload that fails rather than times out,
remain terminal containment failures.

## One PID1 reload per provision and per removal

`systemctl daemon-reload` re-reads every unit on the host, and while PID1
reloads, logind cannot start a session scope, so every new SSH login on the
host waits for it. On the host of the December 15, 2026 incident one reload
took 8 to 10 seconds with about 2,900 loaded units. A system-mode provision
used to trigger four (an explicit reload for the limits, another for the
units, and the implicit ones inside `systemctl disable` and `reenable`), and
Core's post-provision `systemctl enable --now` added a fifth. A burst of new
boxes queued 52 reloads in 10 minutes, and provisioning steps missed the 30
second SSH limit.

Now `box-provision.sh` writes every system unit file first (limits, port
guard, host floors, the box's units and their enablement links, removed boxes'
leftovers), and reloads PID1 once (`reload_system_manager`). The enablement
links of system units are written client-side by `system_links`, which runs
`systemctl --root=/ <verb> --no-reload`: with `--root`, systemctl edits the
links on disk itself and sends PID1 no D-Bus request at all, where a plain
call, even with `--no-reload`, is a request PID1 answers only after any reload
in progress. A user-mode box reloads PID1 once for its root-owned limits
(`install_slice_limits`), before linger can start its manager, and its own
manager once for its units. Removal deletes everything first and reloads PID1
once at the end. For a system-mode box, Core enables the socket only when
`systemctl is-enabled` says it is not (a parked box), so a fresh provision adds
no reload there; a user-mode box keeps one `enable --now`, which reloads only
its own manager.

Parking makes no reload at all. Core's `stopBox` runs `disable --no-reload` on
the box's socket, stops the socket, proxy and server, and checks the result
with `systemctl is-enabled`, which reads the links on disk. `show -p
UnitFileState` would still report the manager's cached `enabled` until some
later reload.

Concurrent provisions coalesce. Each run takes a ticket in
`/run/ficus-box-reload` once its writes are on disk; a reload that started
after a ticket was taken covers it, and a run whose ticket is covered skips
its own reload. Reloads are serialized under a host-wide lock held for at most
one bounded reload (20 seconds plus `timeout`'s grace); a run that cannot get
it within 25 seconds reloads without coalescing rather than wait longer.

The rule that makes this work: **a provision asks PID1 nothing before its
reload ticket.** PID1 answers no D-Bus call while it reloads, so a run that
asked it anything first (even `disable --no-reload`, `list-units` or
`reset-failed`) took its ticket only after the reload in progress had started
and could no longer cover it. That is why enablement links go through
`system_links`, and why the PID1 housekeeping (`reset_failed_user_managers`,
`reset_removed_box_units`) runs after the reload in `provision_box`. The one
exception is the rare conversion of a box from one unit mode to the other
(`reconcile_unit_mode`), which stops the outgoing units through PID1 first.
Measured on a real systemd 255 host on December 15, 2026, six concurrent
provisions made six reloads before this rule and two with it: provisions that
arrive during one reload now all ticket during it, so they cost one more
reload, not one each.

Two more concurrency failures surfaced in the same test. `useradd` and
`usermod` fail at once when another account change holds the host account
files (`cannot lock /etc/passwd`). `account_tool` now retries that error after
0.5, 1, 2 and 4 seconds, then fails with `FICUS_ACCOUNT_FILES_LOCKED`.
Concurrent writers of a drop-in every box shares, such as the host memory
floors, failed with "File exists" from `install`. `install_shared_root_file`
now writes each to a temporary file and renames it into place, so the rename
is atomic and the last writer wins.

## Reaching a box user's manager without a session

Host scripts and Core never open a logind session for a box user. The
`systemctl --machine=<user>@.host --user` form is not used: systemd runs it
through `systemd-run -pPAMName=login`, so every call opened a login-class
session, and sessions still closing when an account was deleted wedged logind
on 2026-12-15. Instead every call into a box user's manager first runs
`systemctl start user@<uid>.service` through PID1 (a no-op while the manager
runs, a wait while it starts), then `runuser -u <user> -- env
XDG_RUNTIME_DIR=/run/user/<uid> systemctl --user …`, which talks to the
manager's own `systemd/private` socket. Neither the `runuser` nor the `sudo`
PAM stack loads `pam_systemd` on Ubuntu 24.04. The calls are `sysu` in
`box-provision.sh`, `boxUserSystemctl` (the user-mode `boxUnitControl`
prefix) in Core, and `userctl` in the reprovision runtime. In a user-mode
provision every such call comes after the PID1 reload ticket, so the start of
the manager does not break coalescing. Removal never calls into the user
manager: stopping `user@<uid>.service` stops every unit in it. See
[runtime-provisioning](runtime-provisioning.md) for the PAM details.

## Leftovers of removed boxes

Removal deletes the box's lock file, unit files, every enablement link to
them, its slice drop-ins, and resets its failed units so PID1 can unload them.
Older removals left the lock file and the failed units behind, and a box user
deleted any other way left everything. Every provision clears up to 200 removed
boxes' leftovers, for at most 15 seconds, (lock files, system units and links, `ficus-box-<user>.slice.d`,
`user-<uid>.slice.d` box drop-ins of deleted uids not rewritten in 10 minutes,
and not-found `ficus-box-box_*` units). It takes each removed box's own lock
without waiting, so a box that is being created or removed right now keeps
everything, and it does nothing when the account list cannot be read. The
deletions ride the provision's single reload. The `reset-failed` of removed
boxes' not-found units (`reset_removed_box_units`) asks PID1, so it runs after
that reload, as does the `reset-failed` at the end of a removal.

A system-mode box's units run in `ficus-box-<user>.slice`, which systemd
creates from their `Slice=` and keeps active after the last of them stops. An
active unit is never garbage-collected and `reset-failed` does not touch it,
so until December 16, 2026 every system-mode removal left its slice loaded
and active, with no unit file and an empty cgroup, until the next reboot
(2,201 on one host). User-mode boxes have no such slice. Removal now stops the
slice after the session drain, before `userdel` and its reload; a retried
removal of an already-deleted account stops it only while its cgroup is
unpopulated. After the reload, every provision also stops up to 100
(`FICUS_BOX_LEFTOVER_SLICE_LIMIT`) active `ficus-box-box_*.slice` units of
removed boxes in one `systemctl stop`, each only while that box's lock is free,
its account is absent and its cgroup's `cgroup.events` reports `populated 0`.
Stopping a slice needs no reload: the stopped slice is unloaded once nothing
references it.

What a provision cleared is reported as one line, on stderr (which Core's
worker logs) and in the host journal under the `ficus-box-provision` tag:
`FICUS_BOX_LEFTOVER_CLEANUP box=<user> removed_boxes=N slices_stopped=N
units_reset=N unit_files_removed=N dropins_removed=N locks_removed=N`.

## Failed-unit hygiene

A per-user manager that is SIGKILLed stays loaded as a failed
`user@<uid>.service` until reset, and every loaded unit slows `daemon-reload`
(one host carried 1,107). Box removal now stops the box's manager through
systemd before killing what is left, and resets its `user@<uid>.service` and
`user-runtime-dir@<uid>.service` after the removal's reload. Every provision
and every bootstrap also runs
`systemctl reset-failed 'user@*.service' 'user-runtime-dir@*.service'`
(`reset_failed_user_managers`), which clears a failed state and never stops
anything. In a provision it runs after the reload, because it asks PID1.

## Rollout: how existing hosts converge

No manual host step is needed for hosts that re-bootstrap automatically.

1. **Host level (swap, every existing box's swap share, systemd-oomd, oomd
   duration, failed-unit sweep).** These
   live in `bootstrap.sh`, and the bootstrap version hashes both machine
   scripts. After a Core upgrade that contains this change, the worker's
   boot-time bootstrap-drift reconcile re-runs `bootstrap.sh` on every ready
   machine whose version differs. A host deferred for an explicit layout
   migration converges at its explicit bootstrap. On a prebaked image,
   `systemd-oomd` is installed by `ensure_oomd` if the image predates it.
2. **Box level (caps, floors, swap share, unit delegation and oomd policy, the
   Docker oomd drop-in, host floors).** `box-provision.sh` reaches every host as
   a machine artifact. Each box's spec hash includes the box-provision version
   and the server bundle version, so each box is re-provisioned on its next
   ensure after the upgrade: new slice drop-ins, the delegated unit and the new
   server arrive together. To converge every box at once, use the offline
   reprovision tool (see [runtime recovery](runtime-recovery.md)).
3. **Until a box is re-provisioned** it keeps its old caps and unit, so oomd
   does not watch its commands; its swap share is already converged by step 1.
   The host floors appear with the first provision on that host after the
   upgrade, whichever box it is.

Note that the oomd policy only acts once both halves have landed: oomd running
on the host (bootstrap) and the box's delegated unit (provision).
