# Ficus CLI Documentation

For configurable squads, lazy participants, parallel flows, scoped waits, and delivery policies, see [Workflows, flows, and squads](../workflows.md).

The `ficus` CLI is the primary interface for interacting with the Ficus API. It covers agent management, squads, work streams, scheduling, secrets, and more.

## Installation & Usage

`ficus.js` is a self-executable script (has a shebang line) — no wrapper script needed. It is installed on `PATH` in both the **core Docker image** and **sandbox pods**, so agents can use `ficus` directly inside their sandbox to interact with the API.

## Environment Variables

| Variable           | Description                                                                                          | Default                 |
| ------------------ | ---------------------------------------------------------------------------------------------------- | ----------------------- |
| `FICUS_API_URL`    | URL of the Ficus API server                                                                          | `http://localhost:3000` |
| `FICUS_TOKEN`      | Scoped agent token or other explicitly supplied token                                                | —                       |
| `FICUS_PASSWORD`   | Explicit human credential; mounted `/etc/ficus/password` fallback applies only outside agent context | —                       |
| `FICUS_AUTH_STORE` | Override path for labeled CLI backends (default `~/.ficus/cli/auth.json`)                            | —                       |
| `FICUS_SQUAD_ID`   | Default squad context for squad-scoped commands                                                      | —                       |

Outside agent context, the CLI can use labeled backends saved by `ficus auth login`, explicit environment credentials, and legacy `.env` or mounted-password fallbacks. See `ficus auth status` and [Core authentication](../core-auth.md) for the current login model.

Inside a shell Ficus built for an agent — one it gave a scoped token — the runtime sets `FICUS_AGENT_CONTEXT=1`
(plus `FICUS_AGENT_ID`, `FICUS_TOKEN`, `FICUS_API_URL` and a per-agent
`FICUS_AUTH_STORE`). There, resolution is env-only: the auth store, the `.env`
fallback and `/etc/ficus/password` are never consulted and `--backend` is refused,
so no ambient operator login can be picked up by accident. On the host runtime
that closes the accident, not the deliberate case — see
[agent identity and its standing limits](../host-runtime.md#agent-identity). Run `ficus whoami` to see
which instance a shell talks to and as whom.

## Global Options

```bash
ficus --json     # Output in JSON format
ficus --quiet    # Minimal output
ficus --backend <label>  # Select a saved backend for this command (outside agent context)
```

## Inbox JSON participant contract

Inbox read, list and local-send responses use nullable `senderAgent` and
`recipientAgent` summaries, not agent-detail objects. The same contract applies
when exporting with `ficus --json inbox list` or `ficus --json inbox send`.

Each loaded summary has exactly `id`, `name`, `agentTypeId`, `squadId` and
`ownerUserId`. These are the agent's stable identifiers; `name` is its string
`metadata.name`, or `null` when absent or not a string. `squadId` and `ownerUserId`
are nullable identifiers, not expanded squad/user records. Consumers should read
`senderAgent.name` instead of `senderAgent.metadata.name`; agent details require
a separate authorized agent request. Inbox events remain compact identifier
notifications, with full messages fetched through the inbox API.

Message content and message-level metadata, including sender attribution, are
preserved. JSON export does not redact authored text or make it safe to publish.
Array and paginated list envelopes remain unchanged.

## Command Groups

| Command                     | Alias   | Description                           |
| --------------------------- | ------- | ------------------------------------- |
| `ficus agent-type`          | `at`    | Manage agent types                    |
| `ficus agent`               |         | Manage agents                         |
| `ficus worker`              |         | Manage workers                        |
| `ficus chat`                |         | Chat with your User Assistant         |
| `ficus image`               |         | Manage images                         |
| `ficus action`              |         | Manage actions                        |
| `ficus webhook`             |         | Manage webhooks                       |
| `ficus squad`               |         | Manage squads                         |
| `ficus slot`                |         | Coordinate squad capacity slots       |
| `ficus squad-preset`        | `st`    | Manage squad presets                  |
| `ficus workstream`          | `ws`    | Manage work streams                   |
| `ficus schedule`            |         | Manage schedules                      |
| `ficus inbox`               |         | Manage inbox                          |
| `ficus memory`              |         | Manage agent memory                   |
| `ficus discord`             |         | Discord integration                   |
| `ficus secret`              |         | Manage secrets                        |
| `ficus squad-env`           |         | Manage squad environment variables    |
| `ficus channel`             | `ch`    | Manage channel instances              |
| `ficus notification-config` | `notif` | Manage notification config            |
| `ficus provider-auth`       | `pa`    | Manage AI provider credentials        |
| `ficus system`              |         | System management                     |
| `ficus whoami`              |         | Show this shell's instance + identity |

Other current command groups include:

| Command                                  | Description                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `ficus auth`                             | Log in, switch backends, inspect identity, and log out                                            |
| `ficus search <query>`                   | Search squads, work streams, consultant chats, and saved Assistant conversations                  |
| `ficus integration`                      | Connect, inspect, and assign external integrations                                                |
| `ficus workflow`                         | Manage presets, preview flows, and advance or finish flow runs                                    |
| `ficus agent-question` (`aq`)            | Manage asynchronous agent questions                                                               |
| `ficus deploy`                           | Manage local app runs and external deployment records                                             |
| `ficus skill` (`skills`)                 | Manage bundled and dynamic agent skills                                                           |
| `ficus shared-prompt` (`shared-prompts`) | Manage shared prompts included by agent types                                                     |
| `ficus voice`                            | Manage public voice profiles and choose the instance default ([public voice](../public-voice.md)) |
| `ficus remote-hosts`                     | Manage team-owned SSH hosts                                                                       |
| `ficus amtp` / `ficus remote`            | Manage federation and agent federation identity                                                   |
| `ficus machines`                         | Manage VM sandbox machines                                                                        |
| `ficus monitor`                          | Read or cancel agent-owned monitors                                                               |
| `ficus user` / `ficus role`              | Read users, role assignments, effective permissions, and role definitions                         |
| `ficus server`                           | Manage the instance installed on this machine                                                     |
| `ficus install` / `ficus update`         | Install the CLI or update an instance                                                             |
| `ficus admin`                            | Operator maintenance actions                                                                      |

Run `ficus --help` and `ficus <command> --help` for the complete current options.

## Detailed Documentation

| Document                                          | Description                                          |
| ------------------------------------------------- | ---------------------------------------------------- |
| [Squad System Overview](squad-system-overview.md) | High-level overview of the squad system architecture |
| [Squad Commands](squad-commands.md)               | Reference for common `ficus squad` commands          |
| [Work Stream Commands](workstream-commands.md)    | Complete reference for `ficus workstream` commands   |

## Quick Reference

### Squad Commands

```bash
ficus squad list              # List all squads
ficus squad create <name>     # Create a new squad
ficus squad get <id>          # Get squad details
ficus squad update <id>       # Update a squad
ficus squad delete <id>       # Archive a squad, preserving history
ficus squad agents <id>       # List agents in squad
ficus workstream list --squad <id>  # List a squad's open work streams (--all for history)
ficus squad spawn <type> <id> # Spawn agent in squad
ficus squad link <a> <b>      # Link two squads
ficus squad storage [squad-id] # One squad's storage breakdown (storage:read; defaults to FICUS_SQUAD_ID)
ficus squad voice show <id>   # Public voice: assignment, squad layer, resolved text (see ../public-voice.md)
ficus squad voice use|set|clear|preview|derive <id> # Change or preview it (squads:update)
ficus squad idle-consultants [squad-id] [--days <n>] [--agent <id>] [--make-dormant [--yes]] # Preview idle consultants; make them dormant (agents:terminate)
ficus agent remove-dormant <agent-id...> [--dry-run] [--yes] # Remove dormant agents and their boxes now (system:cleanup)
```

### Slot Coordination Commands

Pool-scoped commands accept `--squad <id>` and otherwise use `FICUS_SQUAD_ID`.
Claim and waiter ids are globally unique, so the commands that address one take
the id alone: the server resolves its pool and squad, and checks your authority
against that squad.

```bash
ficus slot list [key] [--squad <id>]
ficus slot history <key> [--limit <1..100>] [--cursor <opaque>] [--squad <id>]
ficus slot register <key> [--capacity <n|host>] [--timeout <duration>] [--usage <text>] [--no-host-shared] [--squad <id>]
ficus slot update <key> [--capacity <n|host>] [--rename <key>] [--timeout <duration>] [--usage <text> | --clear-usage] [--host-shared | --no-host-shared] [--squad <id>]
ficus slot disable <key> [--squad <id>]
ficus slot enable <key> [--squad <id>]
ficus slot unregister <key> [--squad <id>]
ficus slot claim <key> [--no-subscribe] [--squad <id>]
ficus slot run <key> [--squad <id>] -- <command> [args...]
ficus slot subscribe <key> [--squad <id>]
ficus slot renew <claim-id>
ficus slot release <claim-id>
ficus slot unsubscribe <waiter-id>
```

Each pool can carry up to 1000 characters of **usage guidance**: what it
protects and when to claim it. `update` changes only the settings you pass, so
guidance can be set (`--usage`), replaced, or cleared (`--clear-usage` or
`--usage ""`) without resending capacity or timeout. Every agent prompt in the
squad receives a generated **Slot Pools** section, built at prompt assembly,
listing each enabled pool's key, capacity, claim timeout and guidance. Put
per-pool rules in guidance rather than squad context. Live usage is not in the
prompt; use `ficus slot list`.

A **host-shared** pool also draws on the slot budget of the machine host its
squad's box is on, which every host-shared pool of every squad on that machine
shares. A claim then needs a free unit in both, so squads cannot overload one
host together, and an agent can be queued while its own pool has room. New
pools are host-shared; register with `--no-host-shared` (or `update
--no-host-shared`) for a pool that protects something other than box memory or
CPU, such as a deployment lock. Pools registered before host sharing existed
stay as they were until `update --host-shared`. A squad with no pool at all on
such a machine is given a host-shared `heavy-work` pool. `--capacity host`
drops a host-shared pool's own cap, so its capacity is the machine's budget and
follows it; a number sets a cap again. See
[host slot budget](../machines/host-slot-budget.md) for the budget, the order
across squads and the default pool.

`ficus slot update <key> --rename <new-key>` gives a pool a new key. Its
configuration, live claims, queued waiters and history stay with it, claim and
waiter ids do not change, and agent prompts list the new key on their next
turn; the old key answers not found.

`ficus slot disable` stops enforcing a pool without unregistering it: its key,
capacity, timeout, guidance and history are kept, it disappears from agent
prompts, and every queued waiter is canceled and sent a steering notice. Claim
and subscribe on a disabled pool return `disabled` (exit code 0) without
claiming or queueing; protected work is not slot-gated while it stays disabled.
Existing holders keep their claims until they release or expire, and renew and
release keep working. `ficus slot enable` restores normal admission with the
same configuration; canceled waiters do not return. A disabled pool can still be
edited, and unregistered once empty. Disable, enable and guidance changes need
`slots:write`.

When a claim is released or expires, Ficus stops the background processes the
holder's commands started while holding it (in the squad box and the holder's
own box), once the holder holds none of the claims a command was started under.
Commands started before the claim was granted, still-running commands, and
processes started with `FICUS_KEEP_RUNNING=1` are left alone, and containers are
never stopped. The holder is told what was stopped. See
[leftover processes](../machines/leftover-processes.md#slot-claims).

`ficus slot claim` joins the slot queue when no capacity is free, returning
`queued` with a waiter id, so a contended claim no longer needs a second
`subscribe` call. Pass `--no-subscribe` to get the immediate-only answer
(`unavailable`, queueing nobody). `queued` is not ownership: wait for the grant
before starting protected work.

`claim` and `subscribe` exit 0 only when the protected work may start, so
`ficus slot claim heavy-work && bun run build` stops at a queued claim:

| Exit code | Outcome               | Meaning                                                                                                                      |
| --------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 0         | `granted`, `disabled` | The work may start: you hold the slot, or the pool is not enforced.                                                          |
| 75        | `queued`              | Not an error. Nothing may start yet; a message wakes you at the grant. Do not claim again: you keep your place in the queue. |
| 76        | `unavailable`         | `--no-subscribe` found no free capacity. You hold nothing and are not queued.                                                |
| 1         | none                  | An error, including an outcome this CLI does not know.                                                                       |

The codes are in `packages/shared/src/slot-exit-codes.ts`. They come from the
CLI, by the `outcome` the server has always sent, so a new CLI behaves this way
with an older server. A CLI from before December 2026 exits 0 for every outcome.
The shell looks only at the last command of a pipe, so `ficus slot claim
heavy-work | tail -1 && build` still runs the build.

Core does not treat a queued claim as a failed tool call: the result keeps exit
code 75 but is no error, so it does not count toward the recovery budget, failed
tool call statistics or the "stuck" mood (`apps/core/src/tools/queued-slot-claim.ts`).

`ficus slot run <key> -- <command>` claims, runs the command and releases in one
step. It passes on the command's exit code.

- **Queued:** the command is not started and the exit code is 75. Run the same
  command again after the grant wake; it uses the claim you were granted. A
  claim you already hold is used, and released at the end like any other.
- **Disabled pool:** the command runs without a claim.
- **While it runs** the claim is renewed at least once a minute. A server that
  does not answer is not a loss: the command goes on and renewal is retried.
- **Claim lost** (it expired, or something released it): the message `CLAIM LOST`
  goes to stderr, the command and every process below it get SIGTERM, then
  SIGKILL after 10 seconds, and the exit code is 76.
- **Release:** when the command ends, when it could not start (exit code 126 or
  127), and on SIGINT, SIGTERM or SIGHUP, which are passed to the command first.
- **SIGKILL cannot be caught.** An agent's tool timeout kills everything this
  way, so the claim then stays held until it is released by hand or expires. The
  opening message gives the release command. Set the tool timeout longer than the
  command needs, or stop it in time with
  `timeout 50m ficus slot run heavy-work -- bun run build`.
- **One command:** put several in `-- bash -c '...'`; what follows an unquoted
  `&&` runs without the slot. You hold one claim per pool, so the first of two
  parallel runs to finish releases it for both.
- **Foreground only:** a process the command leaves in the background is not
  covered once the claim is released.

Its own messages go to stderr, starting with `[ficus slot run]`; stdout belongs
to the command.

Queued subscriptions are granted by the highest current priority among the
agent's active work streams in the pool's squad (critical, high, normal, low),
then FIFO within equal priorities. Both assigned agents and crew members count;
being only a stream's owner or creator does not. Agents without active work
streams use normal priority. Membership and priority changes affect the next
grant without preempting existing holders or resetting FIFO position. This uses
stored work-stream priorities, not dependency-based boosts or execution timing.

A waiter gains one priority level for each 30 minutes it has been queued, up to
critical, so low-priority work cannot wait forever behind a pool that
higher-priority work keeps busy. For a host-shared pool the machine's next unit
goes to the best-placed waiter of any squad on it: priority first, then the
squad holding fewer of the machine's units, then first come.

A live queued subscription suppresses automatic work-stream continuation nudges
and idle escalation until no queued waits remain. It does not block human
steering, actual grant notifications, or other inbox work. Waiters do not expire
by age; cancellation, unsubscription, promotion, and owner/pool lifecycle end the
wait. An owned claim (including an expired claim) is not a queued subscription.

The web agent conversation shows **Queued for slots** with the current pool keys
when the viewer can read the agent and use or manage slots in its squad. Multiple
waits appear together; this is additional context, not the only possible reason
for inactivity. Status refreshes on lifecycle events and reconnect without
polling, and does not imply queue position or an estimated grant time.

Pool capacity is bounded from 1 through 1000 units. Claims expire automatically but expiry does not stop external work. Shortly before a claim expires (10 minutes before, or a quarter of the pool's claim timeout when that is shorter, but never less than 45 seconds so the 30-second sweep cannot miss it), Ficus sends its owning agent one wake-eligible inbox warning per expiry window naming the pool, the claim ID and the exact `ficus slot renew <claim-id>` and `ficus slot release <claim-id>` commands; renewing starts a new window that is warned again, and released or expired claims are never warned. When a claim times out without being released or renewed, Ficus sends its owning agent one steering inbox reminder to stop the heavy processes, containers and test databases it started under the claim and to claim again before resuming heavy work. Release claims immediately when protected work finishes. `claim`, `subscribe` and `run` use the exit codes above. The other slot commands exit 0 for every authoritative outcome, including `expired` and `already_released`, so automation that renews or releases must read the JSON `outcome`. Invalid input, authorization failures, and API failures exit 1.

`ficus slot list` prints each pool's live counts, usage guidance and disabled state with the caller's own recovery state — a held claim with its expiry and release/renew commands, or a queued waiter with its queue time and unsubscribe command — so the identifiers needed for release, renew, and unsubscribe are directly copyable. Foreign holders stay redacted to short IDs; pass `--json` for the untouched server projection. Slot pools of an archived squad answer `410 Squad is archived`.

Ordinary slot list/detail responses omit terminal history, and acquisition JSON contains only the outcome, message, relevant claim or waiter identity, and a bounded five-field pool snapshot (`key`, `capacity`, `activeCount`, `availableCount`, and `queuedCount`). Use `ficus slot history` to read terminal claims and waiters explicitly. History is paginated by the server (50 records by default, 100 maximum); use the returned opaque cursor to continue. Ordinary agents see only their own terminal records, while callers with `slots:write` see pool-wide diagnostics.

### Work Stream Commands

Prefer a saved workflow or explicit flow for new work:

```bash
ficus workflow list
ficus workstream create "Implement account search" --squad <id> --workflow engineering
ficus workstream create "Summarize meeting notes" --squad <id> --workflow solo
```

The selected style defines participation and delivery. Participants are created lazily as their steps are reached. Every new stream uses a flow. Omit the source to use the squad default; manual staffing and completion flags are no longer accepted at creation. See [Workflows](../workflows.md) before combining creation options.

```bash
ficus ws list                 # List work streams
ficus ws create <title>       # Create work stream
ficus ws get <id>             # Get work stream details
ficus ws update <id>          # Update work stream
ficus ws request-input <id> -m "<msg>"   # Open a manual wait (--actor human|owner)
ficus ws unblock <id> -m "<note>"        # Resolve the input request
ficus ws request-review <id> -m "<msg>"  # Open the review wait (--no-complete = checkpoint gate)
ficus ws approve <id> [-m "<note>"]      # Approve review (completes the stream by default)
ficus ws send-back <id> --note "<msg>"   # Send review back with feedback
ficus ws advance <id> --content <json>  # Advance or revise a workflow
ficus ws done <id>            # Mark as complete (rejected while waits are open)
ficus ws reopen <id>          # Reopen a done/canceled stream
```

### Schedule Commands

```bash
ficus schedule list           # List schedules
ficus schedule create         # Create a schedule (inbox_message, spawn_agent or create_work_stream)
ficus schedule update <id>    # Update a schedule
ficus schedule delete <id>    # Delete a schedule
ficus schedule trigger <id>   # Run a schedule now, in place of its next run
ficus schedule enable <id>    # Enable a schedule
ficus schedule disable <id>   # Disable a schedule
ficus schedule show <id>      # Show schedule details
```

Choose the action by who should do the work each time:

| Action               | Use for                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| `inbox_message`      | A follow-up that needs an existing agent's context. It wakes that agent with its whole history. |
| `spawn_agent`        | A small self-contained check or chore. The fresh agent knows only its prompt.                   |
| `create_work_stream` | A recurring deliverable that needs a flow, review or delivery.                                  |

Scheduling an action needs the permission to do it directly: `inbox:write`, `agents:create` or `workstreams:create`. Squad workers can therefore schedule messages but not agents or work streams, and cannot trigger, enable or retime a schedule that starts them. The refusal names the missing permission. See [who can schedule what](../permissions.md#schedules).

Two chores that suit `spawn_agent`: checking a couple of public web pages for a mention, and pruning stopped Docker containers. Each is a fixed set of steps that needs nobody's history, so a message that wakes the manager every week would only cost a turn. `ficus schedule create --help` lists the options each action needs.

A schedule aimed at an agent is disabled permanently when that agent goes dormant, which flow workers do when their work stream ends. One sent with `--target-manager` resolves the squad's manager each time it fires, so it does not depend on the agent that created it. Consultants use that form because they may be short-lived.

A manual `trigger` replaces the next run: a `--run-at` schedule is finished afterwards, and a repeating one skips its next occurrence.

Schedule a flow using a preset or ephemeral definition. Omit the source to inherit the squad default at each run:

```bash
ficus schedule create --squad <id> --name "Daily health" --interval 24h \
  --action create_work_stream --title "Check system health" --workflow solo

ficus schedule create --squad <id> --name "Daily audit" --interval 24h \
  --action create_work_stream --title "Daily audit" --flow-content '{"kind":"preset","id":"solo"}'

ficus schedule update <id> --workflow with-review
```

The flow owns participation and delivery policy, including `reviewed-merge`, `auto-merge`, `review-approval`, or policy-gated `direct-merge`. `spawn_agent` schedules are only for standalone agents. To migrate a stored schedule with an agent list or completion flag, select a workflow; old `spawn_agent.workStream` schedules must change to `create_work_stream`.

Schedule list/show output separates configured Enabled state from execution Health. `show` includes attempts, failure counters, recovery timestamps, and the bounded safe error/automatic-disable reason. Temporary schedules can use `--expires-at <ISO-datetime>`; update with `--clear-expires-at` to restore indefinite operation.

### Operator credential automation

`ficus secret` is operator-only, for people automating supported instance
settings under their own permissions. Integration-owned credentials use the
owning Settings → Integrations cards or webhook panels. Arbitrary keys are not delivered to squads.
Agent references omit this command; `/api/secrets` remains an operator API.

```bash
ficus secret list             # List all secrets (names only, no values)
ficus secret get <key>        # Get a secret value
ficus secret set <key> <val>  # Set a secret value
ficus secret delete <key>     # Delete a secret
```

### Identity

```bash
ficus whoami                  # Which instance this CLI talks to, as whom, and where that came from
ficus whoami --json           # Same, as JSON
```

### Users and Roles

Read-only; `ficus user` needs `users:read` and `ficus role` needs `roles:read`. A user is named by id, short id, or email.

```bash
ficus user list                                   # Users with state: active, invited, disabled
ficus user get <user>                             # One user and each role assignment with where it applies
ficus user permissions <user> --squad <squadId>   # Effective permissions in that squad, resolved by the server
ficus user permissions <user> --squad <squadId> --check deployments:read   # Does this user hold one permission?
ficus role list [--user-assignable]               # Roles and how many permissions each grants
ficus role get <slug>                             # Every permission one role grants
```

Instance-wide roles always apply. In a squad, the user's roles assigned on that squad replace their default-for-squads roles, so check a squad question with `ficus user permissions --squad` rather than reading assignments by hand.

### Squad Environment Commands

Squad env content may not assign the keys ficus injects to give an agent its
identity (`FICUS_TOKEN`, `FICUS_API_URL`, `FICUS_PASSWORD`, `FICUS_AUTH_STORE`,
`FICUS_AGENT_CONTEXT`, `FICUS_AGENT_ID`, `FICUS_IDENTITY_*`) — such a write is
rejected with a 400 naming the key and why. `PATH` may be extended as usual; on
the host runtime ficus re-prepends its own shim directory afterwards, so squad
PATH additions apply but cannot displace `ficus`.

```bash
ficus squad-env get <squadId>                # Get custom env.user content for a squad
ficus squad-env set <squadId> <content>      # Set custom env.user content (use quotes for multi-line)
ficus squad-env set-file <squadId> <path>    # Set custom env.user content from a file
```

### Integration command execution

Assigned global provider CLIs use per-command PATH wrappers, including nested
processes. If unauthenticated, ask a person to connect, validate, enable or assign
the account. Project-local CLIs and package-manager scripts can bypass wrappers:

```bash
ficus integration exec <provider> -- npm run deploy
ficus integration exec <provider> -- bun run deploy
ficus integration exec <provider> -- pnpm run deploy
ficus integration exec <provider> --connection <connection-id> -- <command>
```

The squad runtime supplies `FICUS_SQUAD_ID`; outside it, add `--squad <squad-id>`
before `--`. Exec is unrestricted, not a credential inspection tool. Never read,
print, log, commit or persist a token. Human terminals use their own login;
wrappers pass through with a stderr note and no Ficus integration credentials.
Custom secrets go in squad Environment Variables (visible to agents and terminals)
or human-directed squad/agent workspace files, not copied integration tokens.
See [execution contracts](../integration-execution.md).

### Channel Instance Commands

```bash
ficus channel list            # List all channel instances
ficus channel get <id>        # Get channel instance details
ficus channel create          # Create a channel instance
ficus channel update <id>     # Update a channel instance
ficus channel delete <id>     # Delete a channel instance
ficus channel template-diff <id>  # Show diff between config and YAML template
ficus channel revert <id>     # Revert to YAML template
ficus channel disable <id>    # Disable a channel instance
ficus channel enable <id>     # Enable a channel instance
ficus channel export <id>     # Export channel instance as YAML
```

### Notification Config Commands

```bash
ficus notif get               # Get current notification config
ficus notif set               # Update config from JSON file
ficus notif template-diff     # Show diff between config and YAML template
ficus notif revert            # Revert to YAML template
ficus notif disable           # Disable notification config
ficus notif enable            # Enable notification config
ficus notif export            # Export config as YAML
```

### Provider Auth Commands

```bash
ficus pa list                 # List all configured providers
ficus pa get <provider>       # Check auth status for a provider
ficus pa set <provider> <key> # Set an API key for a provider
ficus pa delete <provider>    # Remove auth for a provider
ficus pa oauth-providers      # List available OAuth providers
```

### System Commands

```bash
ficus system restart          # Restart the server process (K8s auto-restarts the pod)
ficus system logs             # Stream Ficus system logs (API and worker)
ficus system logs -c api -t 50 --no-follow
ficus system logs -c api --since 24h --grep 'pool.*(freeze|stall)'   # search a time range on the server, then exit
```

With `--since`, `--until` or `--grep`, `ficus system logs` searches up to 7 days of logs on the server and prints the newest `--tail` matching lines; how many matched, and whether the output was cut off, goes to stderr. See [searching a time range](../system-logs.md#searching-a-time-range) for the limits and the providers that support it.

`ficus system logs` requires `system:logs`. A failed connection names its reason (401 credentials, 403 missing `system:logs`, a server or proxy error, a proxy that drops WebSocket upgrades, or an unreachable API) instead of a bare connection error; see [system logs](../system-logs.md#cli-connection-failures).

## Sandbox Usage

Ficus injects a scoped `FICUS_TOKEN`, the instance `FICUS_API_URL`, and `FICUS_AGENT_CONTEXT=1` into agent shells. The CLI authenticates as that agent and resolves credentials only from the injected environment. It does not read the operator’s saved backend, `.env` password, or `/etc/ficus/password` in agent context. The mounted-password fallback remains a legacy option for non-agent CLI use.

## See Also

- `ficus squad-preset list` — View available squad presets
- `ficus agent-type list` — View available agent types
- `ficus agent-type get <id> --resolved` — Print an agent type's composed system prompt (its own prompt plus enabled includes, in order)
- `ficus shared-prompt list` / `ficus shared-prompt get <id>` — List or inspect shared prompts
- `ficus shared-prompt update <id> --file <path>` — Replace a shared prompt's content from a file
- `ficus shared-prompt disable <id>` / `ficus shared-prompt enable <id>` — Toggle a shared prompt's availability
