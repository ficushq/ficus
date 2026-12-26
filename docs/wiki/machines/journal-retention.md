# Machine host journal retention

How long a machine host keeps its systemd journal: the system journal and the
per-box user journals that agents and managers read with `journalctl --user`
inside a box. The policy is one journald drop-in that
`scripts/machine/bootstrap.sh` writes on every bootstrap
(`ensure_journal_retention`). It targets Ubuntu 24.04 (systemd 255).

## Why

On 2026-11-30 a box on a crowded host was overloaded from 02:14 to 02:33 UTC.
Its user journal, read after the incident, began at 02:14:09, so the start of
the incident and the reason an earlier preview process exited were gone. A box
on another machine host showed the same shape later that hour: its user journal
held a single entry, and the host's journal directory held 121 active files (the
system journal plus one `user-UID.journal` per box) and no archived files at all.

Two journald behaviours combine to cause this:

- `SystemMaxFiles=` (default 100) counts active files, but vacuuming only ever
  deletes archived files (`journal_directory_vacuum` in systemd's
  `journal-vacuum.c`, where the files left are `n_active_files + archives`).
  With more than about 100 boxes the host is always over the cap, so every
  vacuum deletes every archive.
- When any one journal needs rotation (its hash table or size limit is reached,
  which a noisy box causes quickly), journald rotates every open journal on the
  host and then vacuums (`server_write_to_journal` in `journald-server.c` calls
  `server_rotate`, which rotates the system journal and all user journals).

So every box's history, and the system journal's, only reached back to the
last rotation anywhere on the host. Busy boxes trigger that rotation, which is
why the history was shortest exactly when an incident needed it.

## The policy

`/etc/systemd/journald.conf.d/50-ficus-retention.conf`:

| Setting           | Value | Why                                                                                                                                                                                                                                             |
| ----------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SystemMaxFiles`  | 10000 | Far above the active file count (one per box plus the system journal), so the file count is no longer what limits retention.                                                                                                                    |
| `RuntimeMaxFiles` | 10000 | The same for a host whose journal is volatile (`/run/log/journal`).                                                                                                                                                                             |
| `SystemMaxUse`    | 4G    | The bound on archived journal size. It equals journald's own upper default, written out so the bound does not depend on the disk size. `SystemKeepFree` stays at its default (15% of the disk, capped at 4G), so a nearly full disk still wins. |
| `MaxRetentionSec` | 7day  | An age bound, so log lines a box wrote are not kept indefinitely.                                                                                                                                                                               |

Archived journals of idle boxes are always deleted because they are empty,
and journald punches out the unused tail of an archive, so the 10000-file cap
only counts archives that hold entries. On the host measured on 2026-11-30 no
rotation happened for at least six minutes, so the cap covers many hours of
rotations even with a hundred busy boxes. Size and age are the effective
bounds. Active journals are never deleted and are bounded separately by
journald's default `SystemMaxFileSize` (128M each).

## What does not change

Only retention limits appear in the drop-in, and a test keeps it that way:

- `SplitMode` stays at its default (`uid`), so each box's entries go to its own
  user journal and a box can read only that journal. Nothing moves into the
  system journal.
- Storage, sealing, forwarding (`ForwardToSyslog` from Ubuntu's own drop-in)
  and level filters are untouched.
- Secret redaction happens before or after the journal, not in it. Core's
  logger redacts stored secrets before its output reaches journald, and an
  agent's `journalctl` output passes the same tool-output redaction as any
  other command output. Older lines are read through the same boundary.

## Rollout

The drop-in is part of `bootstrap.sh`, so changing it changes the bootstrap
version and Core re-bootstraps stale machines automatically
([VM runtime provisioning](runtime-provisioning.md)). journald 255 has no
configuration reload, so a changed drop-in is applied with
`systemctl restart systemd-journald.service`; journald keeps its clients'
stream connections across the restart. A converged host is not restarted. A
failed write or restart only warns: bootstrap still succeeds.

## Checking a host

As root on the machine:

```bash
systemd-analyze cat-config systemd/journald.conf | grep -v '^#'
journalctl --disk-usage
ls /var/log/journal/*/ | grep -c @    # archived files, should be non-zero after the first rotation
```

Inside a box, `journalctl --user --no-pager -o short-iso | head -1` shows how
far back that box's own journal reaches.

## Other diagnostic history

These bounds are separate from the journal and were not the limit in this
incident:

- `ficus system logs` (Settings → Logs) reads the Core API and worker logs from
  their provider, returning at most 5000 lines per component
  (`MAX_TAIL_LINES` in `apps/core/src/services/system-logs/types.ts`), or the
  newest matches of a [search over a time range](../system-logs.md#searching-a-time-range). On a
  systemd install those lines come from the journal of the host Core runs on.
- A local app's own output is appended to
  `.ficus/local-deployments/<id>/logs/current.log` in the squad workspace and is
  kept across restarts of the app.
- Toolchain results stay in the database for 30 days
  (`DEFAULT_TOOLCHAIN_TERMINAL_RETENTION_MS`).
