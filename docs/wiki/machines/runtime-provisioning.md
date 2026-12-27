# VM runtime provisioning

## Machine prerequisites

A machine must be:

- **Ubuntu 24.04 LTS.** `bootstrap.sh` and `box-provision.sh` target systemd
  255 / bash 5.2 only. Other distros are out of scope and untested.
- **Reachable over SSH as root, or as a passwordless sudoer.** Bootstrap and
  per-box provisioning install system packages, write `/opt/ficus`, and manage
  other users' systemd `--user` managers, all of which need root.
- **Box user managers are reached without a logind session.** Host scripts and
  Core start `user@<uid>.service` through PID1 (a no-op when it runs, a wait
  while it starts), then run `systemctl --user` as the box user with
  `runuser -u <user> -- env XDG_RUNTIME_DIR=/run/user/<uid>`, which connects
  to the manager's own `$XDG_RUNTIME_DIR/systemd/private` socket. They never
  use `systemctl --machine=<user>@.host --user`: systemd implements it with
  `systemd-run -pPAMName=login`, so every call opened a login-class session
  for the box user, and sessions still closing when an account was deleted
  wedged logind on 2026-12-15. On Ubuntu 24.04 neither the `runuser` nor the
  `sudo` PAM stack loads `pam_systemd` (libpam-systemd is
  `Session-Interactive-Only`, so it is in `common-session` but not
  `common-session-noninteractive`); `runuser -l`, `su -l`, `sudo -i`, `login`
  and `sshd` do load it and are not used for box users. The call sites are
  `sysu` in `scripts/machine/box-provision.sh`, `boxUserSystemctl` (the
  user-mode `boxUnitControl().systemctl`) in
  `apps/core/src/services/machines/box-paths.ts`, `userctl` in
  `box-reprovision-runtime.ts`, and the CI fixture
  `scripts/machine/box-cgroup.integration.sh`.
- **A host key a person has trusted.** Core checks every machine connection
  strictly against person-confirmed keys. A new machine's key is fetched on the
  first connection (bootstrap) and that connection is refused until someone
  trusts the fingerprint in Settings > Machines > SSH host keys. See
  [SSH host keys](../ssh-host-keys.md).
- **sshd with `AllowTcpForwarding yes`** (or `all`/`local`/`remote`). Forwarding
  is the entire transport: a machine with `AllowTcpForwarding no` **cannot** host
  a tunnel-reached box and is rejected loudly at ensure (see Troubleshooting).
  `bootstrap.sh` probes this **definitively** and records it in the machine's
  `capabilities.forwarding`. The probe is a decision ladder: (1) `sshd -T`
  effective config (via sudo) when available → its explicit `yes`/`no`; (2) when
  `sshd -T` is unavailable — observed live on exe's exeuntu sshd — an **empirical**
  loopback self-test (`ssh -o ExitOnForwardFailure -L` back into the local sshd,
  reporting `yes` if the forward carries data, `no` if the channel is refused);
  (3) if even that can't run, grep the config files for an explicit
  `AllowTcpForwarding no` → `no`, else OpenSSH's compiled-in default `yes`. A
  reachable host therefore **never** reports `unknown` (the old blanket fallback
  that let a forwarding-disabled host slip through as usable).

**Docker** (optional, per box): a machine that will host squad / system-manager
boxes needs the Docker engine + rootless launcher installed. `bootstrap.sh`
installs `docker-ce` + `docker-ce-rootless-extras` from Docker's apt repo and
**masks** the shared rootful `docker.service`/`docker.socket` — no shared daemon
ever runs. Each box then gets its OWN rootless dockerd (see § Per-box rootless
docker). The machine's `capabilities.docker` probes to `"rootless"` when the
rootless launcher is present and the kernel permits unprivileged user namespaces
(Ubuntu 24.04 default), else `"none"`.

**Egress** (optional, opt-in per machine): when a machine's `egressPolicy` is
set, `bootstrap.sh --egress-lockdown --core-cidr <cidr>` installs nftables rules
that lock the machine's outbound traffic down (see § Egress model). Off unless
the machine opts in.

**Toolchain (nix + devbox)**: `bootstrap.sh` installs a pinned `bun`, plus **nix**
(MULTI-USER daemon mode) and **devbox** (the pinned release binary at
`/usr/local/bin/devbox`). Multi-user nix is required because one machine hosts many
unprivileged box users and only the root-owned, socket-mediated store lets any of
them realize store paths — a single-user store serves only its one owner. `nix` is
also symlinked onto `/usr/local/bin` so it is reachable from the sandbox-server's
**non-login** box shell (which never sources nix's login-only profile entry). This
is what makes the per-box devbox comfort-set seeding (§ Devbox comfort-set seeding)
work with no operator setup.

## Prebaked box image + fast bootstrap

`bootstrap.sh` on a bare Ubuntu host installs the whole toolchain (apt base +
rootless-docker prereqs, Docker engine, bun, multi-user nix, devbox) — a
multi-minute cost dominated by the nix install and the release downloads. The
**`ficus-machine` image** (`packages/machine-image/Dockerfile`) bakes exactly that
toolchain — same pinned versions, same paths — on top of exe.dev's base image, so
a VM booted from it needs to install nothing. See § exe.dev in
`docs/wiki/machines/exe-provider.md` for how the exe provider boots box VMs from it.

**How bootstrap fast-paths it.** The image writes a marker file
`/opt/ficus/prebaked` — JSON recording the pins it baked
(`{"bunVersion","nixVersion","devboxVersion"}`). Near the top of a run,
`bootstrap.sh` reads it (via `jq`, baked into the image; grep/sed fallback):

- **Marker present** (a VM booted from the ficus-machine image) → skip apt,
  Docker, nix, devbox and browser INSTALLS, even if their baked versions drift.
  Never reinstall nix over the baked `/nix`; changes to that toolchain require
  an image rebake. The marker is immutable image provenance, not live adoption.
- **Bun only**, on either branch → compare the actual executable version to the
  script's exact repository pin, stage/verify and atomically replace on drift.
  The old executable remains available for rollback; existing processes retain
  their old inode until normal idle provisioning reconciliation adopts the new
  binary. Bootstrap does not restart box servers itself.
- **Marker absent** (BYO-SSH Ubuntu host) → full idempotent install path, with
  the same atomic Bun installer; other tool behavior is unchanged.

See [host Bun convergence](host-bun-convergence.md) for the offline-only preview,
validation, remaining adoption prerequisite and separately authorized rollout.

**What still runs on the fast path** — the skip covers baked toolchain installs, not the Bun version check. The
genuinely per-machine / per-boot work always runs, prebaked or not:

- `make_dirs` (harmless when the dirs are already baked),
- the **manifest write** (`/opt/ficus/manifest.json`, stamped with the caller's
  `--version` bootstrap hash — deliberately NOT baked into the image),
- the **egress lockdown** (`--egress-lockdown` nftables rules) when the machine
  opts in,
- the **capabilities probe** (`print_capabilities` — arch/cpus/mem/disk/kernel +
  the docker + forwarding probes above), which reflects THIS VM.

So a fast bootstrap produces the identical `machines` row (manifest, caps,
egress) a full bootstrap would — it just skips the redundant installs. The
manager still re-pushes the current `box-provision.sh` regardless (the image
bakes a copy, but the manager overwrites it with the running version).

`box-provision.sh` is ALSO a registered machine artifact (content-hashed, first
in `MACHINE_ARTIFACTS`), so bootstrap is only its first delivery. Every later
`ensureMachineArtifacts` re-pushes it when the checked-in script changes, which
is what lets a new script MODE reach machines already in the fleet without a
re-bootstrap — `--restore-stream` is exactly that case, and a migration ensures
the destination's artifacts before it streams.

At worker startup, automatic re-bootstrap first checks the host layout over
SSH without changing it. A host that needs an identity migration, or has an
interrupted migration journal, waits for an explicit operator or API bootstrap.
An inconclusive probe also defers the work. Deferral preserves the machine's
ready status and old bootstrap version so existing boxes remain usable and the
operator's stale-machine selection still includes it. Fresh and already
migrated hosts retain automatic re-bootstrap.

Complete the tenant Core upgrade successfully before explicitly migrating its
machines. Recycle their boxes only after that migration succeeds. This ordering
keeps the activation health check's automatic Core rollback from crossing a
machine identity change. Once machines migrate, do not roll Core back to a
release predating that layout.

An operator re-bootstraps machines from the tenant Core VM, without an admin
token, with the bundled entrypoint. Run it as root through the operator wrapper
from the setup toolkit, which loads Core's `.env` and runs the entrypoint as the
account Core runs as (the entrypoint refuses any other account, so nothing it
writes under Core's HOME is ever root-owned on a service-user host):

```bash
FICUS_MB_MACHINE=<machineId>|all-stale bash run-core-operator.sh machine-bootstrap
```

It claims and bootstraps each machine exactly as `POST /api/machines/:id/bootstrap`
does — `all-stale` takes every `ready` or `unreachable` machine whose stored
`bootstrapVersion` differs from the running Core's — and prints one
`MACHINE_BOOTSTRAP <id> ok` or `MACHINE_BOOTSTRAP <id> failed <reason>` line per
machine. It exits 1 if any failed and 2 for an unknown machine id.

## The ensure flow

`VmSandboxManager.ensureSandbox(sandboxId, opts)` →
`box-manager.ensureBox(...)`. The order is load-bearing:

1. **Resolve the machine once.** Honor an explicit `machineId` pin (agent/squad
   row) or a live box's recorded machine; otherwise apply placement (below). The
   SAME machine is used to build the box's callback URL, so the box and its
   reverse tunnel never land on different machines.
2. **Guard forwarding.** If `machine.capabilities.forwarding === 'no'`, throw
   `MachineUnusableError` BEFORE any mutation.
3. **Validate the caller env.** Reject bad keys or newline-bearing values (this
   is a systemd `EnvironmentFile`) before touching the machine.
4. **Fast path.** A box already `ready` on this machine that still answers
   `/healthz` — and whose row carries an executor auth token — is returned
   as-is, no re-provision. Health is checked every time. A legacy row with no
   token (pre-hardening) deliberately misses the fast path ONCE so the full
   path below mints + delivers its token (and the current server bundle).
   The box's stamped **provisioning marker** must also still match what the
   caller wants. The marker is `<specHash>.<criticalEnvHash>.<identityEnvHash>`
   (hashes only, never env values):
   - **Critical env** is everything in the box env except the git author keys:
     the callback secret, `FICUS_API_URL`, `APP_URL`, role and executor settings.
     A change here, or to the spec hash, takes the full path at once — the env
     is re-pushed and the unit restarted, which ends whatever the box is running.
   - **Identity env** is exactly `GIT_USER_NAME`, `GIT_USER_EMAIL`,
     `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`,
     `GIT_COMMITTER_EMAIL`, `FICUS_GIT_FALLBACK_NAME` and
     `FICUS_GIT_FALLBACK_EMAIL`. These are **not hashed**: the marker's identity part
     is constant, so an author change never restarts the unit. The current
     identity is delivered as the content-hashed `git-identity` asset,
     `~/.ficus/git-identity.json` (mode 0600, every vm box), which the sandbox
     server reads at every command spawn over the identity in its `server.env`
     (`buildSandboxChildEnv`). `server.env` still carries the identity as a
     baseline for a server that starts before the asset is synced; the file
     wins whenever it exists. The ready-box fast path compares asset hashes, so
     a changed identity is one `/write` on the next ensure (the keep-warm sweep
     re-ensures live boxes every minute). Commands already running, and
     sessions inside a tmux server started earlier, keep the identity they
     started with.
   - A box stamped while the identity was still hashed drifts on identity only,
     once. That drift is deferred while the box has work (an active execution
     or a live monitor, see `sandboxActivity`); the first ensure that finds it
     idle restamps it through the full path. If activity cannot be determined
     the change is deferred. A parked box always takes the full path.
   - A stamp in the older `<specHash>.<envHash>` format that matches the same
     spec and env is rewritten in place (also on the parked-box resume path), so
     a Core upgrade that changes the marker format does not restart the fleet.

   The git author identity itself comes from the squad's assigned, enabled
   GitHub connection and does not depend on that connection's momentary health.
   It stays the same while a token refresh is being validated, while a periodic
   validation has failed, and after the validation window lapses; it is removed
   when the connection is disabled, unassigned, needs reauthorization, or is
   rejected by GitHub. The public profile (name, email) is cached per Core
   process and a failed profile request keeps the last loaded one. Before this,
   each GitHub token refresh (every 7h55m) dropped the author keys for a few
   seconds and every box of the squad was fully reprovisioned twice. A process
   that has not loaded the profile yet (right after a Core restart) can still
   resolve the login-only fallback for a moment; with the identity delivered as
   an asset that is two file writes, not two unit restarts.

5. **Provision.** `ensureServerBundle` (push the bundle if the machine's
   recorded version is stale) → `bindMachineBox` (allocate the box's port +
   mint its auth token atomically) → `box-provision.sh` (create the user, dirs,
   and the lingering systemd unit — enabled but deliberately NOT started: the
   unit fails closed until `server.env` lands, see the hardening section) →
   send `server.env` on stdin to `box-provision.sh --write-server-env` (**mode
   0600**, see [Files in a box's home](#files-in-a-boxs-home)) → restart
   the unit (its first real activation, with token + bind already in place) →
   establish the ControlMaster + `-L` forward → poll `/healthz` (bounded: 240s default, `FICUS_BOX_HEALTH_BUDGET_MS`; a "still waiting" progress line every ~20s)
   → mark the box row `ready`.
6. **Sync files.** Push the k8s-PVC-equivalent artifacts over the box's own
   `/write` endpoint (so the box user OWNS them): the `ficus` CLI → `~/bin/ficus`
   (0755), materialized skills → `~/.ficus/skills`, squad `.env` →
   `~/workspace/.ficus/.env` (0600), `identity.pem` → `~/.private/identity.pem`
   (0600), and a read-only memory replica → `~/memory`. A failure after a secret
   write best-effort removes the partial secret, so a half-provisioned box never
   lingers with readable key material.

`ensureSandbox` is idempotent and deduped in-flight; re-ensuring a healthy box
is a no-op past step 4 (plus the file re-sync in step 6).

### Provision serialization and cross-process single flight

Provisioning has two independent fences:

- **On the machine**, `box-provision.sh` takes an exclusive `flock` on
  `/run/ficus-box-locks/ficus-box-<unix_user>.lock` before dispatching any
  provisioning, removal, restore or cache-publication effects. The directory
  is root-owned under `/run` (not the shared writable `/run/lock` directory).
  Root invocations and passwordless-sudo invocations use the same inode; the
  latter re-exec as root after validation. Different box users have different
  locks. The descriptor stays open through the whole run, including failure
  containment, rather than only around restore extraction. Existing extraction
  and shared-cache locks remain separate. Removal deletes its own lock file as
  its last step, while still holding it, so removed boxes leave nothing in the
  directory. Every acquirer (`box-provision.sh` and Core's `boxHostLockScript`)
  therefore re-checks after locking that the path still names the inode it
  locked, and reopens it within the same overall wait when it does not.
- **In Core**, API and worker VM managers share complete provisioning/setup results through
  `vm_box_provision_attempts` (migration `0236_vm_box_provision_attempts`). Each
  caller snapshots the current generation **before** waiting for the existing
  `vm-box-setup:<sandboxId>` advisory lease. A waiter consumes that generation's
  immutable result instead of executing a second `ensureBox`. A delayed failed
  follower follows latest state if its cooldown expired or a newer generation
  succeeded; a live failure cooldown is still shared. Completed generations
  are retained for at least one hour, beyond the 15-minute acquisition budget;
  indexed opportunistic cleanup prunes only the currently leased box's old results.
  Success is published only after required assets and post-provision setup have
  finished and durable readiness is `ready` or `ready_degraded`. A later
  independent ensure still performs health/spec reconciliation.

The advisory lease is held on a reserved **direct** PostgreSQL session, never a
transaction-pooled connection. All leases of a process, for box setup and toolchain
reconciles, share that one session (`db/advisory-session.ts`) and its one dedicated
permit, so any number of slow boxes leaves the other permit free. PostgreSQL grants a
lock twice to the same session, so the process refuses a key it already holds. When the
session is lost, every setup on it loses ownership and is retried. Result queries are short main-pool operations;
no database transaction stays open across SSH, and no second dedicated slot is
acquired inside the lease. Permit acquisition is non-queueing: both dedicated
permit saturation and advisory contention use bounded, signal-checked polling,
without entering the global unbounded permit FIFO. An acquisition
abort/deadline settles even if both unrelated permit owners remain held. An
already-acquired callback still keeps its lock until it settles, and the session closes
with its last lease.
Idle/session-lifetime client retirement is disabled for the owned session, queries
retain the dedicated statement budget, and a detected session loss fences late
result publication.
Recursive provisioning is rejected before taking another lease/slot.

A successful follower reads the authoritative ready box/machine and creates its
**own local SSH forward**; no process-local endpoint, environment, executor token
or remote stderr is persisted in the flight-result table. It does not repeat the
owner's setup Bash commands. The follower also checks the desired fingerprint
against its own setup spec; a mixed-version mismatch requeues startup rather than
attaching to incompatible setup. Execution startup awaits `ensureSandbox`, whose
ready-generation joins wait up to 30 seconds for pending/reconciling readiness
(also fencing a pending setup invocation), then requeue within the bounded startup
budget rather than admitting a command early. Generic VM `exec` is not an
admission gate: monitors, cleanup and deployment commands must not stall merely
because a background repair has set setup to pending or reconciling.
The exact server refusal `Failed to start bash invocation: bash
invocation is already active` is likewise startup-retryable; other exit-127
failures are not. This never retries an already-started model turn.

A preempt-stop racing resume is also startup-retryable (`box_stop_unverified`).
Both plain ensure and recreate run normal stop reconciliation before provisioning:
only successful socket
`UnitFileState`, all-unit `ActiveState`, and forward-removal proof permits
recreation. The durable `stop_unverified` row is never cleared to force progress.
In particular, `not_found` with `boxProvisioned=true` is a display projection
also used for unverified stops, **not** authoritative stop proof. Known transient
machine statuses keep their longer machine retry schedule; other unverified
stops use three startup delays of 30, 60 and 120 seconds. Their generation cooldown
is capped at 30 seconds, without inheriting an older physical failure streak, so
each retry can actually attempt verification instead of exhausting the budget
while waiting for the lifecycle sweep.

An unchanged ready box reconnects **without** the setup lease or a dedicated
permit. The fast path checks its physical provisioning marker, desired setup
fingerprint, readiness, absence of pending setup invocations, and whether a
scheduled degraded repair is due. It also computes the ordinary asset
content/revocation comparisons without remote writes or Bash; changed or removed
skills, secrets, identity or SSH material fall back to fenced setup. Only then
are a local forward and health check sufficient. Unhealthy or changed boxes take
one lease covering physical ensure and all post-provision setup. No nested
setup lease is acquired.

First-contact exposure retirement during setup/attach uses
that already-established client, not another ensure, and retains its durable
all-or-nothing cleanup acknowledgement. Read-only cleanup sweeps attach to an
existing ready box and do not provision one.

Physical provisioning failures back off for 30 seconds, doubling to a maximum of
15 minutes;
success resets the failure count. Followers/backoff callers receive a sanitized
error identifying the failed attempt and retry time, while the original caller
retains its diagnostic error. Post-physical setup failures carry a
`VmPostProvisionSetupError` with the original diagnostic cause: allowlisted causes
keep their startup code; other setup errors become `sandbox_readiness_pending`.
The first one resets the physical failure count and has no cooldown. Setup failures in
a row are counted, whatever caused each of them (they are stored as `setup:<code>`), and
back off like physical ones, from 30 seconds. A waiting turn is retried after that
cooldown, not inside it. Recovery
still passes through durable invocation reconciliation; an unknown remote Bash
outcome is never permission to blindly repeat it. Shared failures preserve the allowlisted
startup
classification for transient `machine_*`, port-busy (75), host-lock timeout (73),
Bash contention, stop-verification and readiness-pending errors. Each uses the same execution retry
schedule as the owner; budget exhaustion still terminates the execution, and
execution recovery then takes it as described in
[Exhausted startup retries](../agents-and-executions.md#exhausted-startup-retries).

Any other shared failure replayed while the backoff is still active (a
`VmProvisionFailedError` with a future `retryAt`, and no more specific
allowlisted cause) is a wait, not a new failure: no physical attempt ran. Its
startup code is `sandbox_provision_backoff`, and execution startup requeues the
same execution until `retryAt` plus one second (at least one second, at most the
15-minute backoff cap) without spending the unexplained-failure recovery budget.
Each execution gets at most three such waits; if they run out, the failure is
counted as an ordinary unexplained startup failure. The genuine physical attempt
that runs after the window fails, and counts, normally. Before this, executions
woken by recovery one, two and four seconds after the first failure all landed
inside the 30-second window and exhausted the three-attempt budget in seconds.

An agent box with no recorded spec hash (typically its first provision) still
goes through the drift self-heal path, but its admission phase is reported as
`sandbox-ensure`; only a recorded hash that differs from the desired spec is
reported as `sandbox-drift-recreate`.

Clean API and worker shutdown mark **only their own** running generations failed
with `failureClass=interrupted`, `retryAt=completedAt=now` and failure count zero.
Ownership registration includes inserts crossing shutdown, and late callbacks
cannot publish success. A replacement can provision immediately after acquiring
the released lease. An unclean lost owner leaves a `running` generation: the next
lease owner marks it abandoned with failure count zero and an immediately expired
retry time, then recovers in that same call. Holding the authoritative lease makes
a separate cooldown unnecessary and avoids spending the startup budget before a
real attempt. Both abandoned and interrupted results remain startup-retryable if
a follower observes them before expiry. The idempotent remote script remains
protected by the host lock if its original process is still unwinding. An old owner
cannot overwrite that terminal result. The existing
bind/reaper race remains a safe immediate re-placement exception: it happens
before host provisioning begins.

The manual host-lock wait defaults to **180 seconds**. The validated
`--lock-wait-seconds <nonnegative seconds>` argument survives root re-exec and
sudo `env_reset`; `FICUS_BOX_LOCK_WAIT_SECONDS` is a manual fallback.
For manual non-root runs, re-entry passes the effective wait and the test-only
`FICUS_HOST_ROOT` through `sudo env` argv (not inherited environment); explicit
`--lock-wait-seconds` still wins. No other environment is forwarded this way.
Manual non-root re-entry requires sudo permission for that `env ... bash`
command; a sudoers rule permitting only `bash` will refuse it. In that case,
run manually as root using existing authorized access rather than changing policy.
**Core always passes the argument**, paired with its explicit, unchanged
SSH/stream budget: one quarter of that budget rounded down to seconds, capped
at 180 seconds. This leaves connection, execution and cleanup headroom:

| Caller                                                                   | SSH/stream bound | Maximum lock wait |
| ------------------------------------------------------------------------ | ---------------- | ----------------- |
| Default remove/remnant sweep, restart/park, non-migration restore/stream | 30s              | 7s                |
| Offline runtime capture/restore, operator unit control                   | 120s             | 30s               |
| Nix cache publication                                                    | 180s             | 45s               |
| Physical install                                                         | 300s             | 75s               |
| Migration restore/remove with a 30-minute override                       | 1800s            | 180s              |

Machine-health removals use the same budget-paired removal entrypoint. A waiter
exits on the machine before its caller's deadline; it cannot remain queued and
later remove/restart a box after reporting a lock failure.

Start, stop, restart, Bun adoption and operator unit control run through
`withBoxHostLock`, which gives the whole command **one** time limit: five seconds less
than its caller waits (25 of 30, 115 of 120). The lock wait and every `systemctl` call
come out of it. A call to a box's own manager that is interrupted, or does not answer in
half of what is left, is repeated once in the rest. A repeated stop or start joins the
job systemd already runs; a restart that systemd already took up is repeated as a start,
so a slow restart is neither begun again nor broken off. At the limit root ends the command
on the machine, also after SSH transport loss, and the lock is free: what the command
started does not inherit the lock's descriptor. Core reports the box, the unit and the
reason, and retries the start like an SSH timeout. A job that systemd already accepted
can still finish afterwards. Box processes are not paused during setup: the limit, the
repeat and the error are enough, and nothing can be left paused. The provisioning script
itself keeps the lock until it ends or its own steps time out.

Standalone Core restart/park, migration quiesce/rollback, operator unit
start/stop/restart and offline runtime restore/capture also hold **the same inode and FD 200** across their systemctl
mutations and readbacks. A manual provision's daemon-reload therefore cannot
interleave with their enable/restart/show sequence. Every production writer of
`vm_box_provision_attempts`, including per-box retention cleanup, holds that
box's lifecycle lease; detected session loss fences further publication.

Timeout exits **73** with
`FICUS_BOX_LOCK_TIMEOUT`, the box user, `holder_pid`, wait and lock path. The PID
is published only by the lock owner; at the timeout boundary it may identify a
just-exited owner. A waiting/timed-out invocation has not entered provisioning and
**must not stop or disable the holder's Docker**. Do not unlink a lock file to
"fix" contention: only a holder may unlink its own lock file, and an operator
removing one someone else holds can create two independently locked inodes. Investigate
the named holder instead. Locks release with the last owning descriptor, including
on process death. Side-effect-free print modes and unprivileged
`--prepare-nix-cache` do not acquire this lock: service startup can invoke cache
preparation while provisioning owns it. Cache publication remains root-only.

During execution startup, an install exiting 73 becomes `BoxLockTimeoutError`
and startup code `box_lock_timeout`, retaining the holder diagnostic. The
execution and its admission reservation return to `queued`, not terminal failure,
with the existing port-busy retry schedule (10, 20, 40, 80, 160 seconds).
After five retries, persistent contention fails with the original diagnostic.
This does not replay a model turn or a settled operation. Other provisioning
failures remain terminal; exit 75 keeps its existing busy-port behavior.
The shell harness covers non-root `env_reset` re-entry, lock-holder isolation,
and both environment and explicit-argument wait values; the Core startup test
feeds exit 73 through installation into durable execution requeue and exhaustion.

Cancellation/deadlines while acquiring the Core lease never cancel the holder.
After acquisition, work and cleanup must settle before releasing ownership;
there is no timeout race that leaves a mutating callback running after unlock.
Existing bounded SSH provisioning (five minutes) and health polling (four minutes
by default) remain in effect. If a Core DB session dies while remote work is still
unwinding, the host lock remains the final script-level fence.

Regression coverage is synthetic: `scripts/machine/box-provision.test.sh` records
fake-systemctl interleavings, timeout/holder PID and Docker ownership;
`provision-flight*.test.ts` exercises real PostgreSQL/PgBouncer, separate API/worker
VM-manager processes, shared success/failure/backoff, different-box progress,
cancellation, lost sessions and generation fencing. These checks do not provision
or repair a live host or establish that a deployed incident is resolved.

#### Restart/readiness regression evidence (2026-10-28)

Focused regressions cover shared failure execution requeue/exhaustion, owned
shutdown (including an insert/shutdown race), unclean abandonment, pending and
reconciling admission, and two independent VM-manager processes ensuring a fresh
box. The fresh-box test uses real PostgreSQL/PgBouncer leases and setup rows:
the generation stays running while the owner is held in setup; the follower's
first Bash occurs only after owner setup completes and readiness is published.
Two-process preempt-stop/immediate-resume tests cover both recreate and plain
ensure, using the real stop
orchestration and durable rows with synthetic SSH readbacks: failed verification
keeps `stop_unverified`, queues startup rather than provisioning, and only a
subsequent successful authoritative stop allows recreation. The plain-ensure test
waits its actual first 30-second startup delay without clearing either the stop
marker or cooldown. Separate processes also verify that a non-allowlisted owner
setup error remains retryable five seconds later, and an abandoned generation
recovers on its first call without consuming startup retries.
A separate owner-shutdown/replacement-process test provisions within five seconds,
which excludes the former 30-second cooldown. Physical installs, tunnels, assets
and Bash are synthetic; these tests do not launch real VMs or restart services.

The `manager.test.ts` 20-ready-agent reconnect measurement used 40 ms synthetic
health latency and the real setup-lease/dedicated-permit implementation on the
before path:

| Version                              |   N | Measured resume wall time | Peak concurrent health checks | Setup lease calls |
| ------------------------------------ | --: | ------------------------: | ----------------------------: | ----------------: |
| Before                               |  20 |                7,976.5 ms |                             2 |                40 |
| After                                |  20 |                   50.1 ms |                            20 |                 0 |
| After + actual freshness comparisons |  20 |                   47.6 ms |                            20 |                 0 |

The final variant uses the actual asset sync and read-only comparison functions
with synthetic skill contents, transport and stored hashes. Each of the 20 fast-path
reconnects must read current assets; freshness is no longer stubbed to `true`.
An ensure-path Bash-refusal test also exercises a real `runBash` response rather
than relying only on a regex classifier test.

These are synthetic measurements, **not** a production speedup estimate. The
before run included database acquisition/polling; the after path takes no
setup lease. Shared-host pressure also changed between samples, so wall times
are not a controlled host benchmark. The concurrency and lease-count assertions
are the decisive regression proof. No live 20-VM experiment, deployment,
restart, failed-turn replay, or new infrastructure was performed. The reported
historical incident is consistent with the reproduced code defects; without
retained incident records, its exact deployed timeline/root cause remains
unverified.

### Executor auth + loopback bind (cross-box hardening)

Boxes are co-located unix users on a shared machine, so the sandbox-server
itself is a security boundary. Two per-box env vars in `server.env` harden it.
The auth token is the **sole** cross-box boundary: every process on the machine
shares the loopback interface regardless of uid, so a loopback bind cannot stop
box_A from connecting to box_B's `127.0.0.1:<port>` — the bind only removes
off-machine exposure (defense-in-depth).

- **`EXECUTOR_AUTH_TOKEN`** — a 32-byte random token, persisted on the
  `machine_boxes` row (`auth_token`; both core processes must present it, and
  the API routes strip it), and pushed only into the box's **0600**
  `server.env` — siblings cannot read it. It is minted **atomically inside
  `bindMachineBox`**: each bind generates a candidate but the upsert keeps an
  existing token (`COALESCE(auth_token, excluded.auth_token)` — first writer
  wins, never overwritten), so two concurrent full ensures of the same
  brand-new box (api + worker) observe the SAME token and cannot wedge the box
  on a token the running server does not enforce. The server 401s every route
  except `GET /healthz` unless the request carries
  `Authorization: Bearer <token>`; `SandboxClient` sends it on every HTTP
  request and on the `/shell` WS upgrade. Enforcement is **conditional on the
  env var being set**, so k8s pods (which never set it) and legacy vm boxes
  (server.env pre-dating the token) are unaffected until their next full
  provision delivers it. The token is stable across ensures (reused from the
  row), so a re-provision never invalidates the other process's live client.
- **`EXECUTOR_BIND=127.0.0.1`** — the box is only ever reached via the SSH
  `-L` forward, which connects to loopback ON the machine, so the server does
  not listen on non-loopback interfaces at all. This is off-machine hardening
  only; co-located boxes still share loopback (isolation there is entirely the
  token's, above). k8s pods keep the `0.0.0.0` default (they are reached over
  pod networking).

**Fresh provisions fail closed.** `box-provision.sh` enables the unit but never
starts it — the first real activation is box-manager's post-`server.env`
restart, so the server only ever boots with token + bind already in place. And
the server itself refuses to start (exit 1) when it detects a VM boot without a
token: `FICUS_BOX_PORT` (baked into the unit itself, present even before
`server.env` lands) or `EXECUTOR_BIND` set while `EXECUTOR_AUTH_TOKEN` is not.
A prematurely-activated unit therefore crash-loops harmlessly instead of
serving an unauthenticated executor on `0.0.0.0` for the provision window —
previously that window stayed shut only by accident (the bun-pty `dlopen` of
`BUN_PTY_LIB`, also server.env-only, crashed the import first). Neither marker
is set on k8s/docker, which keep the legacy no-enforcement path.

`box-provision.sh` additionally `chmod 700`s the box HOME on every provision
(Ubuntu `useradd` leaves 0755), closing sibling reads of `~/memory`,
`~/.ficus/skills`, `~/bin`; re-provisioning an existing box tightens it too.

### Files in a box's home

The box user controls every name below its home, so root does not act there by
path. In `box-provision.sh`, everything below a home (`server.env`, `host.env`,
the user units, the Docker drop-in, restores) is written, deleted and unpacked
**as the box user**, through `box_home` or `run_as_box`. Commands Core sends use
`boxUserShell` (`box-paths.ts`). Root itself changes only the home directory
entry, whose parent `/home` it owns, and a state directory left to another
account, which it enters and locates first. Migration scans, storage scans and
archives read as root without following links. `box-home-paths.test.ts` fails on
a new root command that names a path in a home, and `box-home.root.test.sh` runs
the script with real accounts.

- **A path that is in the way** (a file where a directory belongs, a link out of
  the home, …) is renamed to `<name>.replaced-<random>` and reported on stderr.
  Nothing is deleted, and the box needs no operator. `~/workspace`, `~/.private`
  and `~/.config` may be links to a directory inside the same home.
- **System-mode units** are read by PID1, which is root. Their
  `EnvironmentFile=` lines name root-only copies,
  `/var/lib/ficus/box-tmp/<user>/{host,server}.env`, written in the same run as
  the files in `~/.ficus`. The first provision after an older Core copies the
  existing `server.env`, so the box keeps its environment until the new one
  arrives. An older Core installs its own unit, which reads `~/.ficus` again.
- **Time limits.** The box user can stop any process that runs as it, so each of
  these commands has a limit that root enforces, and none inherits the box lock.
  A box that stops its own setup makes only its own provision fail.
- **Mounts in the way.** A FUSE mount the box made in its home outlives the
  process that served it, and then refuses root too. When a step fails and such
  a mount covers a path the script needs, the mount is detached and the step
  repeated once. A removal detaches all of them before it archives the home. Mounts made by an administrator are never touched.
- **Failures name the cause.** Every failed call to a box's user manager ends with
  one line: the box, the call with its unit, and the reason, also when it ran out
  of time.
- **The machine does not depend on a box.** Each provision records the layout in
  the root-only `/var/lib/ficus/box-tmp/<user>/layout`, before it asks the box's
  own manager anything. The layout check before a machine bootstrap accepts a box
  with that record. A removal deletes it. Only root-owned state refuses a machine:
  its old root, browser or units, an unfinished migration journal, or the limits
  file (`50-tau-box.conf`) from before the rename for a box without a record. The
  release that migrated boxes deleted that file; a provision today leaves it, but
  writes the record, which settles it. A box without a record whose home looks unexpected is set aside by
  itself: the bootstrap continues, changes nothing in that home, and logs a
  warning with the machine and the box (`box <user> set aside`). To settle it,
  check the home for a `.tau` directory with files that are still needed, then
  provision the box again, which writes the record.
- **Not covered:** what a user-mode box configures in its own systemd user manager
  or Docker daemon (drop-ins, `daemon.json`) can still keep its own services from
  starting.

### Private /tmp per box

Boxes share one machine, so its world-writable directories would otherwise be
shared between squads. Each box has its own `/tmp`, `/var/tmp`, `/dev/shm`,
`/run/lock` and IPC namespace. Programs keep using the literal paths, and no
`TMPDIR` is needed.

**How.** `box-provision.sh` sets the mounts on the unit that starts every
process of the box: the box's own `ficus-box-<user>.service` in system mode,
and a root-owned drop-in, `user@<uid>.service.d/50-ficus-box-tmp.conf`, in user
mode. Commands, monitors, tmux, local apps and rootless Docker all descend from
that unit, so they share one `/tmp`, and a Docker bind mount of a `/tmp` path
resolves to the box's own files. `/tmp` and `/var/tmp` are bind mounts of
`/var/lib/ficus/box-tmp/<user>/{tmp,var-tmp}`, whose parents only root can
enter. `/dev/shm` and `/run/lock` are fresh tmpfs mounts.

- `PrivateTmp=` is not used because systemd deletes that directory when the
  unit stops, and an agent box's server stops whenever it is idle.
- `pam_namespace` is not used because system-mode units open no PAM session,
  and box users must not get logind sessions (see Machine prerequisites).
- The directories are not in the box's home. systemd follows symlinks in a bind
  source, so a source the box can change could point at another box's files.
- If a source directory is missing, the box does not start, rather than falling
  back to the shared `/tmp`. Each unit requires `ficus-box-tmp@<user>.service`,
  which checks the directories before every start and logs the missing path. The
  next provision, or a reboot, recreates them.

**When the settings do not work.** Every provision first tries the settings on a
throwaway unit and checks that the mounts and the IPC namespace are really
private (systemd only warns about a directive it does not know). There are three
answers:

- **They work.** The settings are kept as the box's proven ones, in
  `/var/lib/ficus/box-tmp/<user>/proven`.
- **This machine refuses them:** systemd could not apply them, or the unit ran
  without some of them. Provisioning takes them out of the box's unit, so the
  box always starts, on the shared `/tmp`. It does not try again until the
  settings, systemd or the boot change. A user-mode box whose manager is already
  running with them keeps its private `/tmp` until that manager restarts, and is
  on the shared one afterwards.
- **It is unclear:** the trial timed out, was killed, or could not be read, as
  on a host under memory pressure. The box keeps its proven settings, or stays
  shared if it has none, and the next provision tries again.

An existing box's manager that does not come up with the settings in time is
started again without them, and the next provision tries again. After three such
provisions in a row it counts as refused.

**Cleanup.** `/etc/tmpfiles.d/ficus-box-<user>.conf` applies Ubuntu's rules:
`/tmp` is emptied at boot and loses entries older than 30 days, `/var/tmp` is
kept. Removing a box deletes its directories. They are not archived or
migrated, and storage reports, which measure box homes, do not include them.

**Existing boxes.** A running unit keeps the mounts it started with. A
system-mode box changes when its server restarts, which a reprovision does
anyway. A user-mode box needs its user manager restarted once. Provisioning does
that only when it would stop nothing a reprovision leaves running today:

- It waits for running containers, for any other service or scope the box user
  started in that manager, and for transient timers, paths and sockets.
- It does not wait for commands, monitors or local apps. A reprovision restarts
  the server's unit and ends them anyway. Docker without containers, D-Bus and
  the GnuPG services start again on demand.
- It asks about tmux scopes. See below.

**tmux scopes.** The tmux on these boxes moves every new pane into a
`tmux-spawn-<uuid>.scope`, outside the server's unit. What each feature leaves
there, and what a reprovision's restart of the server does to it:

| Started by                    | In a tmux scope                                                                                                  | At a reprovision                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Monitors                      | The log writer and the deadline watchdog, as long as the monitor runs. Its launcher and command are in the unit. | All end. An `on-loss` monitor is relaunched, a `never` monitor fails with its usual loss reason.    |
| Local apps                    | Nothing lasting. The launcher and the app are in the unit.                                                       | They end, and Core handles them as after any restart of the box server.                             |
| Agent commands, terminals     | Nothing. They do not use tmux, and what they leave in the background stays in the unit.                          | They end. For a planned reprovision Core first refuses new commands and drains running ones.        |
| A person's or an agent's tmux | The whole pane.                                                                                                  | A pane ends with its tmux server if that runs in the unit. A process that detached from it runs on. |

A monitor's helpers are in the scope only if tmux moved the pane before the
launcher started them. On a quiet machine they can start first, and then they
stay in the server's unit and end with it.

The scope's name does not tell whose it is, so provisioning looks at what really
happens. When tmux scopes are all that is left to wait for, it stops the
server's unit and its socket first, as the restart after every provision would,
and gives the scopes 12 seconds to empty. If they do, the box switches. If one
still holds a process, a reprovision would have left that running, so the box
waits, and the socket is opened again. When a container or another unit makes the
box wait in any case, the server is not stopped early.

Stopping the unit before the user manager also keeps a monitor's end a loss. If
systemd ended the scope first, the launcher could still record an exit code, and
a monitor that should restart would count as finished.

Ficus's own tmux could instead be kept from making scopes, by hiding the user bus
from the tmux server and giving it back to each pane. That was not done: it would
change nothing for scopes that already exist or that a person's tmux makes, and
would depend on how each tmux version talks to systemd.

Until then the box stays on the shared `/tmp`. The next provision tries again,
and a machine reboot also converts it.

**Finding boxes still on the shared `/tmp`.** Each provision prints one
`FICUS_BOX_TMP box=<user> state=<state>` line with the reason. Core records the
state on the box's row as `tmpIsolation`, which `GET /api/machines/:id` returns
for each box, and logs a warning unless it is `private`:

| `tmpIsolation`          | Meaning                                                                                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `private`               | The box has its own directories.                                                                                                                                 |
| `waiting`               | Still shared. The next provision tries again; the log line says what it waits for.                                                                               |
| `failed`                | Still shared, because this machine refused the settings.                                                                                                         |
| `private_until_restart` | Private now, but shared once the box's user manager restarts: this machine refused the settings, or has not confirmed them again since. The log line says which. |
| `null`                  | No provision has reported it since this was added, or the box has just moved.                                                                                    |

The value is from the last provision, so a box that a reboot converted keeps
showing `waiting` until its next one.

**Moving Core back to an older version.** Older provisioning does not know these
settings, and boxes keep starting. A system-mode box returns to the shared
`/tmp` at its next provision, because its unit is rewritten. A user-mode box
stays private, because its drop-in and directories remain. An older Core also
leaves them behind when it removes a box: a new box that is given the same uid
then uses the removed box's `/tmp`, including files left there, until a newer
Core provisions it. Cleanup keeps a directory while a manager still names it.

Files a box left in the machine's shared directories stay there until the
machine's own cleanup. The box no longer sees them, and provisioning removes
group and other access from the top-level entries that box user owns.

**Not covered.** Cron starts a box user's jobs outside these units, so they use
the machine's shared `/tmp`. `/var/crash`, `/run/screen` and
`/run/cloud-init/tmp` also stay shared.

The other sandbox runtimes are unaffected: this runtime requires Ubuntu 24.04
and root, so there is no weaker fallback.

### Files used while provisioning

Root and the SSH admin user keep their temporary files in
`/var/lib/ficus/provision`, never in `/tmp`, `/var/tmp` or another directory
every user on the machine can write to. A user other than root gets a directory
next to it, named after the user's primary group
(`/var/lib/ficus/provision.1000`): the admin user, and Core's service user for
the setup toolkit's check that it can run Node. Each is owned by root with mode
0710 and the group of its callers, so box users cannot enter it, and runs of
different users cannot close it to each other. Each run gets its own randomly
named 0700 directory in it, owned by the user that runs it.

`/var/lib/ficus` is created with mode 0755. If it already exists with a mode the
admin user cannot pass, a run of that user adds only the search permission
(`a+x`), and first removes the permissions for other users from the entries in
it, because they were unreachable until then. What an entry grants to its own
group stays.

- **Files Core sends** (`bootstrap.sh`, a private archive to restore) go through
  `buildScratchFileCommand` in `services/machines/provision-scratch.ts`. One SSH
  command stores the file, checks its sha256, uses it, and removes the directory
  on every exit. It needs nothing on the machine beforehand, so it works on
  machines an older Core set up, and `box-provision.sh --restore` still accepts
  any path an older Core passes.
- **`bootstrap.sh`** uses `ensure_scratch_dir`, and an EXIT trap removes it.
- **The setup toolkit** uses `toolkit_mktemp` in `scripts/setup/lib.sh`, and the
  nightly backup stages in the same place.
- **After a kill or power loss** a directory can stay behind. The next run
  of any of these, the nightly backup included, removes anything older than a
  day.
- **Old files.** Older Cores used fixed names in `/tmp`. Each `bootstrap.sh` run
  removes what is at those names without following links, except restore
  archives newer than an hour, which an older Core may still be using.

`world-writable-paths.test.ts` fails when a privileged script or Core's machine
code uses a world-writable directory again. Third-party installers (apt, Nix,
Bun, Playwright) still choose their own temporary names.

### Box ports: reservation, guard, and busy-port retry

Every box socket and Core's reverse-tunnel callback share the machine's one
loopback. Linux's default ephemeral range (32768-60999) used to contain all of
them, so an outgoing loopback connection could take a box port as its local
port and that box's socket could not bind. Three layers handle this
(`services/machines/box-ports.ts` holds the numbers):

- **Allocation.** `bindMachineBox` hands out the lowest free port in
  `50100-59999` and reuses ports freed by removed boxes. It throws
  `BoxPortRangeExhaustedError` when the range is full. A box row whose port is
  outside the range (allocated before the bound) keeps that port. A stale
  client pointed at a reused port gets a 401, because each box has its own
  token.
- **Kernel reservation.** `bootstrap.sh` and `box-provision.sh` share one
  `ensure_box_port_reservation` block (kept byte-identical, checked by
  `box-ports.test.ts`). It merges `50080,50100-59999` into
  `net.ipv4.ip_local_reserved_ports`, live and in
  `/etc/sysctl.d/90-ficus-box-ports.conf`, and keeps any reservation that was
  already there. Bootstrap runs it on new hosts and on the boot-time drift
  re-bootstrap. Every box provision re-checks it, so existing hosts converge
  without a manual step. `capabilities.boxPorts` reports the result. Local
  deployments on a VM machine reject explicit ports in this set.
- **Port guard.** Each box slice gets `60-ficus-box-ports.conf` with
  `SocketBindDeny=` for the set (IPv4 + IPv6 TCP), which also covers rootless
  docker publishing. A user-mode slice also has `SocketBindAllow=` for the
  box's own port, because its `systemd --user` manager binds the box socket
  from inside that slice. It needs systemd built with `BPF_FRAMEWORK`. Stock
  Ubuntu 24.04 lacks it and ignores the directive, which
  `capabilities.socketBind = unsupported` reports.
- **Busy port.** When the socket cannot start, `box-provision.sh` prints
  systemd's status and journal for the socket plus the port's holders
  (`ss -tanp 'sport = :<port>'`). If the port is held, it exits 75. The
  resume path's socket start does the same. Core raises `BoxPortBusyError`,
  and the execution startup retry requeues the run on its own schedule (10s
  to 160s, five retries) with a stream notice naming the holder. The final
  failure keeps the full reason and opens a visible recovery hold at once,
  because a port still held after the retries has a squatter that will not
  leave by itself. Other provisioning failures stay terminal.
  Failed keep-warm ensures back off per agent (2 min, doubling to 15 min).
- **SSH timeout during setup.** A one-shot SSH command to the machine that hits
  its wall-clock bound raises `SshTimeoutError` (a loaded or nearly full host).
  At execution startup it is retried by type, never by message: the run is
  requeued three times (30s, 60s, 120s, or later when the failed provision
  attempt recorded a longer backoff) with a stream notice. If the host is still
  unresponsive, the run fails as `platform_pre_tool_refusal`
  (`phase_<phase>`), and execution recovery counts it, so it wakes a bounded
  retry of the retained request or opens a visible recovery hold. Permanent
  SSH failures (untrusted host key, refused authentication) are not retried.
  A failure inside a setup phase is stored as
  `Sandbox setup failed in phase <phase>: <cause chain>`, with registered
  secrets and internal paths redacted, so the record says where setup stopped
  and why.

## Devbox comfort-set seeding

The k8s sandbox image baked a "comfort set" of ergonomic CLIs (ripgrep, fd, tree,
gh, tmux, …) into each box. A vm box runs on bare Ubuntu with no such image, so
`seedBoxDevbox` (called at ensure, after file-sync) materializes a per-user
`devbox` at `~/.ficus/devbox` and runs `devbox install` **as the box user** (via the
box's own `/write` + `/bash`, never root):

- **Role split.** Agent (light) boxes get the LIGHT set (node/python + ripgrep/fd/
  tree/less/gh/tmux/procps, mirroring the Dockerfile `agent` stage's global nix
  profile); squad + system-manager boxes get the HEAVIER set (adds bun/jq/gnumake/
  gcc/diffutils/patch/perl, mirroring `packages/sandbox-server/sandbox/devbox.json`).
- **Hash marker (no per-ensure tax).** The intended `devbox.json` content is
  hashed; after a successful install the hash is recorded in `~/.ficus/devbox/.seeded`.
  A later ensure whose content hashes to the same marker SKIPS the slow install
  entirely; a changed comfort set (different hash) forces a fresh install. The
  marker is written ONLY after success, so a failed install retries next ensure —
  the same sync-on-every-ensure lesson applied to a minutes-long step.
- **Both devbox shapes are the user's config.** devbox rewrites `packages` from
  the seeded list form into its map form (`{"zlib": {"version": "latest",
"outputs": ["dev"]}}`) as soon as an agent runs `devbox add … --outputs`. The
  seeder merges missing comfort packages into whichever shape it finds (a map
  stays a map — flattening would drop the options) and the box server's
  `devboxHasPackages` / `prepareDevboxShellEnv` count either shape, so a
  customized box still reports `devboxReady`. Before this, a map-form file left
  the box permanently `ready_degraded (devbox_unavailable)` with the marker
  suppressing every reseed. Each failed setup component now logs one bounded
  `vm-setup` WARN naming the step and error class — the durable row only keeps
  the reason code.
- **Non-fatal.** Unlike file-sync (FATAL — a box missing its CLI/skills/identity is
  broken), seeding is NON-FATAL: a box without the comfort set still works with a
  degraded shell, so a failure logs WARN and the ensure proceeds. `bootstrap.sh`
  installs the pinned nix + devbox toolchain onto the machine (§ Machine
  prerequisites), so `devbox` is on every box user's PATH — no operator step needed.
- **Reaching box shells (belt-and-suspenders).** Realizing the devbox is not
  enough — the tools reach a shell's PATH only through the box server's _cached
  devbox shellenv_, inlined into every `/bash` preamble. On k8s an entrypoint POSTs
  `/devbox-ready` to trigger that cache; a vm box has no entrypoint (its systemd
  unit execs the server directly), so it is delivered two ways: (1) the manager
  POSTs `/devbox-ready` right after a successful seed, and (2) the server
  **self-caches at boot** when `FICUS_BOX_HOME` is set and `~/.ficus/devbox/devbox.json`
  declares packages (surviving unit restarts; an empty/un-realized devbox is never
  shellenv'd — it would hang). Interactive terminals get the same env from a
  `~/workspace/.ficus/.bashrc` (or `~/.private/.ficus/.bashrc` for agent boxes) the
  manager writes after seeding, which activates the box devbox from its fixed
  `~/.ficus/devbox` dir. Both the boot self-cache and the bashrc `devboxDir` mode are
  gated so k8s/docker behavior is byte-identical.


[VM runtime overview](runtime.md)
