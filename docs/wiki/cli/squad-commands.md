# Squad CLI Commands

The `ficus squad` command manages squads: teams of agents that work together on work streams. This page covers common commands; run `ficus squad --help` for additional workspace, memory, subscription, and administration commands.

## Overview

```bash
ficus squad [command] [options]
```

## Commands

### list

List all squads.

```bash
ficus squad list [options]
```

**Options:**

| Option                    | Description                                       |
| ------------------------- | ------------------------------------------------- |
| `-s, --status <status>`   | Filter by status (`active`, `paused`, `archived`) |
| `-a, --include-anonymous` | Include anonymous squads in the listing           |

**Examples:**

```bash
# List visible squads (soft-deleted squads are excluded)
ficus squad list

# List only paused squads
ficus squad list --status paused

# Include anonymous squads
ficus squad list --include-anonymous
```

---

### create

Create a new squad.

```bash
ficus squad create|new [options] <name>
```

**Arguments:**

| Argument | Description           |
| -------- | --------------------- |
| `name`   | Name of the new squad |

**Options:**

| Option                            | Description                                                  |
| --------------------------------- | ------------------------------------------------------------ |
| `-p, --purpose <purpose>`         | Squad purpose/mission statement                              |
| `-t, --type <typeId>`             | Squad preset ID (e.g., `general`, `research`, `engineering`) |
| `-a, --default-agent <agentType>` | Default agent type to include (can be repeated)              |

**Examples:**

```bash
# Create a basic squad
ficus squad create "Frontend Team"

# Create an engineering squad with purpose
ficus squad create "API Development" --preset engineering --purpose "Build and maintain REST APIs"

# Legacy manual default staffing; workflow participants are normally created lazily
ficus squad create "Full Stack Team" -a architect -a engineer -a reviewer
```

---

### get

Get detailed information about a squad.

```bash
ficus squad get|info <id>
```

**Arguments:**

| Argument | Description |
| -------- | ----------- |
| `id`     | Squad ID    |

**Examples:**

```bash
# Get squad details
ficus squad get abc123

# Using alias
ficus squad info abc123
```

---

### update

Update an existing squad.

```bash
ficus squad update|edit [options] <id>
```

**Arguments:**

| Argument | Description        |
| -------- | ------------------ |
| `id`     | Squad ID to update |

**Options:**

| Option                               | Description                                 |
| ------------------------------------ | ------------------------------------------- |
| `-n, --name <name>`                  | New name for the squad                      |
| `-p, --purpose <purpose>`            | New purpose statement                       |
| `-s, --status <status>`              | New status (`active`, `paused`, `archived`) |
| `--add-default-agent <agentType>`    | Add a default agent type                    |
| `--remove-default-agent <agentType>` | Remove a default agent type                 |

**Examples:**

```bash
# Rename a squad
ficus squad update abc123 --name "New Team Name"

# Pause a squad
ficus squad update abc123 --status paused

# Add a reviewer agent to the squad
ficus squad update abc123 --add-default-agent reviewer

# Multiple updates at once
ficus squad update abc123 --name "Updated Team" --purpose "New mission"
```

---

### delete

Archive a squad (soft delete), preserving its agents, work streams, messages, and history. Archive hides it from normal listings, revokes its agent tokens, disables squad schedules, clears default channel routing to it, retires slot coordination, and removes its shared sandbox. It deletes indexed memory chunks while preserving memory documents and links. Archived squads reject guarded mutations with `410 Squad is archived`.

Workspace and SSH files are retained by default. `--delete-workspace` also permanently removes the managed storage workspace and squad SSH directory; a host workspace override is never deleted.

```bash
ficus squad delete|rm|archive [--delete-workspace] <id>
```

**Arguments:**

| Argument | Description         |
| -------- | ------------------- |
| `id`     | Squad ID to archive |

**Examples:**

```bash
# Archive a squad and keep workspace files
ficus squad delete abc123

# Using an alias
ficus squad archive abc123

# Archive and permanently remove managed workspace and SSH files
ficus squad delete abc123 --delete-workspace
```

---

### workspace

Show the workspace directory tree for a squad.

```bash
ficus squad workspace|ws <id>
```

**Arguments:**

| Argument | Description |
| -------- | ----------- |
| `id`     | Squad ID    |

**Examples:**

```bash
# View squad workspace structure
ficus squad workspace abc123

# Using alias
ficus squad ws abc123
```

---

### file

Show file contents from a squad's workspace.

```bash
ficus squad file|cat <id> <path>
```

**Arguments:**

| Argument | Description                           |
| -------- | ------------------------------------- |
| `id`     | Squad ID                              |
| `path`   | Path to the file within the workspace |

**Examples:**

```bash
# View a file from squad workspace
ficus squad file abc123 src/index.js

# Using alias
ficus squad cat abc123 README.md
```

---

### download

Download a file from a squad's workspace to disk, or a directory as a `tar.gz` archive. The response is streamed straight to the file, so any size works with flat memory on the CLI, Core and the sandbox.

```bash
ficus squad download <squadId> <path> [-o <file|dir>] [--archive] [--resume]
```

**Arguments:**

| Argument  | Description                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------ |
| `squadId` | Squad ID                                                                                               |
| `path`    | File or directory path within the workspace (workspace-relative, or under the sandbox workspace mount) |

**Options:**

| Option                     | Description                                                                                                                                                             |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-o, --output <file\|dir>` | Local file to write, or an existing directory to write into. Default: the remote basename in the current directory (`<name>.tar.gz` with `--archive`)                   |
| `--archive`                | Download a directory as a gzip-compressed tar rooted at the directory name. Required for directories                                                                    |
| `--resume`                 | Continue a partial local file: sends `Range: bytes=<local size>-` and appends. A file that is already complete is reported as such. Cannot be combined with `--archive` |

A progress line is drawn on stderr when it is a TTY; nothing is printed to a pipe. `--json` prints `{ "path", "bytes", "status" }` (`bytes` is the local file size afterwards, `status` the HTTP status: `200`, `206` for a resumed transfer, `416` when a resume found nothing left).

The CLI checks the received byte count against the announced length. On a mismatch or a broken connection it exits non-zero and deletes the partial file, unless `--resume` was given, in which case the partial file is kept so the same command can continue it.

Squads whose sandbox still runs a server bundle older than streaming downloads can serve files up to 64 MiB. Larger files and directories fail with HTTP 503 (`SANDBOX_BUNDLE_OUTDATED`) until the sandbox is restarted (restart the agent's sandbox from the agent page, or recreate the squad sandbox). See [Sandbox: GET /download](../k8s/sandbox.md#get-download).

**Examples:**

```bash
# Download a large file into the current directory
ficus squad download abc123 exports/dataset.tar

# Continue an interrupted transfer
ficus squad download abc123 exports/dataset.tar --resume

# Download a directory as reports.tar.gz into ./backups/
ficus squad download abc123 reports --archive -o backups/
```

---

### link

Create a relationship between two squads.

```bash
ficus squad link [options] <source> <target>
```

**Arguments:**

| Argument | Description     |
| -------- | --------------- |
| `source` | Source squad ID |
| `target` | Target squad ID |

**Options:**

| Option              | Description                                                   |
| ------------------- | ------------------------------------------------------------- |
| `-t, --type <type>` | Relationship type: `reports_to`, `collaborates`, `depends_on` |

**Examples:**

```bash
# Create a reporting relationship
ficus squad link team-a team-b --type reports_to

# Create a collaboration relationship
ficus squad link frontend backend --type collaborates

# Create a dependency relationship
ficus squad link api database --type depends_on
```

---

### unlink

Remove a relationship between squads.

```bash
ficus squad unlink <relationshipId>
```

**Arguments:**

| Argument         | Description                      |
| ---------------- | -------------------------------- |
| `relationshipId` | ID of the relationship to remove |

**Examples:**

```bash
# Remove a relationship
ficus squad unlink rel-123
```

---

### relationships

List all relationships for a squad.

```bash
ficus squad relationships|rels <id>
```

**Arguments:**

| Argument | Description |
| -------- | ----------- |
| `id`     | Squad ID    |

**Examples:**

```bash
# List squad relationships
ficus squad relationships abc123

# Using alias
ficus squad rels abc123
```

---

### can-communicate

Check if two squads can communicate with each other.

```bash
ficus squad can-communicate|can-comm <squadA> <squadB>
```

**Arguments:**

| Argument | Description     |
| -------- | --------------- |
| `squadA` | First squad ID  |
| `squadB` | Second squad ID |

**Examples:**

```bash
# Check communication capability
ficus squad can-communicate team-a team-b

# Using alias
ficus squad can-comm frontend backend
```

---

### agents

List all agents in a squad.

```bash
ficus squad agents <id>
```

**Arguments:**

| Argument | Description |
| -------- | ----------- |
| `id`     | Squad ID    |

**Examples:**

```bash
# List squad agents
ficus squad agents abc123
```

---

### Listing squad work streams

Use the work-stream command group:

```bash
ficus workstream list --squad abc123
```

`ficus squad tasks` is not a command. `--squad <squadId>` filters the work-stream list by squad.

---

### spawn

Spawn a new agent in a squad.

```bash
ficus squad spawn [options] <agentType> <squadId>
```

**Arguments:**

| Argument    | Description                                                        |
| ----------- | ------------------------------------------------------------------ |
| `agentType` | Type of agent to spawn (e.g., `engineer`, `architect`, `reviewer`) |
| `squadId`   | Squad ID to spawn the agent in                                     |

**Options:**

| Option            | Description                           |
| ----------------- | ------------------------------------- |
| `--model <model>` | Override the standalone agent’s model |

**Examples:**

```bash
# Spawn an engineer in a squad
ficus squad spawn engineer abc123

```

---

### unspawn

Terminate a flex agent: it becomes dormant, its compute stops, and its history and box are kept until the dormant-retention period removes them. An agent that is already dormant is refused with `AGENT_ALREADY_DORMANT`; to remove it and its box now, use `ficus agent remove-dormant <agentId> --dry-run` to preview and then run it without `--dry-run` (`system:cleanup`).

```bash
ficus squad unspawn <agentId>
```

**Arguments:**

| Argument  | Description           |
| --------- | --------------------- |
| `agentId` | Agent ID to terminate |

**Examples:**

```bash
# Terminate a flex agent
ficus squad unspawn agent-789
```

---

### idle-consultants

Preview a squad's idle consultants, or make them dormant. Requires the `agents:terminate` permission in that squad; without it the command reports `Forbidden` and names the permission.

```bash
ficus squad idle-consultants [squad-id] [options]
```

**Arguments:**

| Argument   | Description                                                                                          |
| ---------- | ---------------------------------------------------------------------------------------------------- |
| `squad-id` | Squad ID, or an ID prefix of at least 8 characters. Defaults to the current squad (`FICUS_SQUAD_ID`) |

**Options:**

| Option           | Description                                                                                              |
| ---------------- | -------------------------------------------------------------------------------------------------------- |
| `--days <n>`     | Idle for at least this many days, from 1 to 3650 (default: the server default, 30)                       |
| `--agent <id>`   | Only this consultant from the preview: a full ID or a unique prefix of at least 8 characters. Repeatable |
| `--make-dormant` | Make the previewed (or selected) consultants dormant after a confirmation prompt                         |
| `-y, --yes`      | With `--make-dormant`, skip the prompt. Required when there is no terminal to ask on                     |

Without `--make-dormant` the command is a preview and changes nothing. A consultant is idle when it has had no message in that many days, or was never messaged and was created that long ago. Only plain idle, top-level consultants are listed: never other agent types, and never consultants with an active execution, a waiting message or inbox item, or an open work stream. An `--agent` that is not in the preview is refused before anything changes.

`--make-dormant` sends the previewed IDs to `POST /api/squads/:id/idle-consultants/dormant` in chunks of 25. The server recomputes the idle set, treats the IDs only as a filter, and re-checks each consultant under its queue lock, so one that became active in the meantime is left alone and reported as unchanged with the reason. Dormancy keeps history and archives; a new message wakes the consultant again, and its files are removed only after the dormant-retention period. If a later chunk fails, the consultants already made dormant are reported along with the error, and the command exits non-zero.

**Examples:**

```bash
# Preview consultants in the current squad idle for 30 days or more
ficus squad idle-consultants

# Preview a 90-day cutoff in another squad
ficus squad idle-consultants abc12345 --days 90

# Make two of the previewed consultants dormant, after confirming at the prompt
ficus squad idle-consultants --days 90 --agent 1a2b3c4d --agent 5e6f7a8b --make-dormant

# Make every previewed consultant dormant from a script
ficus --json squad idle-consultants --days 90 --make-dormant --yes
```

---

## Attention (watch)

Watching a squad sets two independent attention levels for it: `decisions` (questions, reviews, blockers) and `progress` (active work and completions). Each is `mute` (hidden from your Action Center and feed), `show` (listed, never interrupts), or `notify` (listed, plus an inbox message and push).

```bash
ficus squad subscription SQUAD_ID          # your levels + watcher count
ficus squad watch SQUAD_ID                 # both kinds at notify (alias of subscribe)
ficus squad watch SQUAD_ID --progress mute # keep decisions as-is, stop completion notices
ficus squad watch SQUAD_ID --decisions mute --progress mute
ficus squad unwatch SQUAD_ID               # remove the row; back to show/show
```

An omitted flag keeps the kind at its current EFFECTIVE level — the level stored on your row if you have one, otherwise the default `show`. Changing one kind never turns the other one up. A per-work-stream row overrides these levels for that one stream.

## Workflow configuration

Configure the default source in squad `metadata.workflow`. Store selection guidance and alternatives in `metadata.workflowSetup`. The `setup-workflows` manager skill helps choose these without creating agents. A squad preset describes its domain; worker combinations and orchestration belong to workflows. See [the workflow guide](../workflows.md).

## Squad Presets

Use `ficus squad-preset` to view available squad presets:

```bash
# List all squad presets
ficus squad-preset list

# Get details about a specific type
ficus squad-preset get engineering
```

Available squad presets:

- `engineering` — Software development, starting with Solo Coding and a selection of engineering workflows.
- `engineering` - Software development team for building and maintaining code

## Common Workflows

### Creating a Development Team

```bash
# Create an engineering squad
ficus squad create "Backend API Team" \
  --preset engineering \
  --purpose "Develop and maintain the REST API"

# Link it to the platform team
ficus squad link backend-team platform-team --type collaborates
```

### Managing metadata

```bash
ficus squad set-meta <id> ledger.current.sequence 7
ficus squad get-meta <id> ledger.current.sequence
ficus squad get-meta <id>                          # all metadata
ficus squad unset-meta <id> ledger.current.sequence
```

`set-meta` and `unset-meta` send only the requested dot-path delta. The server recursively merges objects, deletes keys set to `null`, and serializes concurrent updates so unrelated keys are preserved. Arrays replace the whole array; changing one element requires `get-meta`, local modification, and `set-meta` of the entire array key. Concurrent writers to the same key are last-serialized-writer-wins. Empty path segments and `__proto__`, `prototype`, or `constructor` segments are rejected. `get-meta` uses one entity GET, extracts the value client-side, and reports missing paths as errors.

### Managing Squad Lifecycle

```bash
# Pause a squad (e.g., during reorganization)
ficus squad update abc123 --status paused

# Archive a completed squad with the full archive lifecycle
ficus squad archive abc123

# Reactivate a paused squad
ficus squad update abc123 --status active
```

Use `archive` (or `delete`) for the full archive lifecycle. The legacy `update --status archived` option remains accepted but only changes status; it does not perform the soft-delete cleanup above. `--status active` reactivates a paused squad, not a soft-deleted squad.

### Scaling a Squad

A workflow starts its own participants. `squad spawn --workstream` is retired and does not create an agent. Use `ficus workstream advance` for workflow transitions or authorized revisions.

```bash
# Spawn additional standalone engineers
ficus squad spawn engineer abc123
ficus squad spawn engineer abc123

# Clean up after sprint
ficus squad unspawn agent-1
ficus squad unspawn agent-2
```

### voice

Show or change how the squad's agents write public text (commits, pull requests, review replies, issue comments, channel messages). Reading needs `squads:read`; every change needs `squads:update`. See [public voice](../public-voice.md).

```bash
ficus squad voice show <squadId>
ficus squad voice use <squadId> <voiceId>            # assign a profile; --instance-default clears the assignment
ficus squad voice set <squadId> --text "<voice>"     # the squad's own voice (clears the assignment); --file reads a file or a derived draft
ficus squad voice set <squadId> --surface pull-requests --add --text "<note>"   # or --override
ficus squad voice clear <squadId> [--surface <name> | --all]
ficus squad voice preview <squadId> [--surface <name>] [--sample <text>] [--voice <voiceId>]
ficus squad voice derive <squadId> --github <login> [--before <date>] [--after <date>] [--repo <owner/name>] [--exclude-repo <owner/name>] [--surfaces <list>] [--include-tool-authored] [--out <draft.json>]
```

Surface names: `commits`, `pull-requests`, `review-replies`, `issue-comments`, `channels`. `derive` prints a draft and saves nothing.
