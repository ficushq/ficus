# Ficus Squad System Overview

The Ficus Squad System provides a way to organize agents into teams (squads) and manage their work through work streams. This enables coordinated multi-agent workflows where agents can collaborate, hand off work, and request human input when needed.

See [Workflows, flows, and squads](../workflows.md) for the current flexible flow model. The quick start uses an explicit workflow; manual assignment is a separate legacy path for streams without a flow.

## Core Concepts

### Squads

A **squad** is a team of agents that work together. Squads have:

- **Name**: Human-readable identifier for the team
- **Purpose**: Mission statement describing what the squad does
- **Type**: Domain template; Engineering provides identity without mandatory worker roles
- **Workflows**: Default and alternative per-stream processes, from Solo to custom specialist flows
- **Default Agents**: Agents that are always part of the squad (typically `persist=true`)
- **Flex Agents**: Agents spawned for specific work streams (typically `persist=false`)
- **Status**: `active`, `paused`, or `archived`

### Work Streams

A **work stream** is a unit of work that can be assigned to an agent. Work streams:

- Belong to a squad
- Can be associated with a task
- Can have dependencies on other work streams
- Track status through their lifecycle
- Support blocking for human input
- Enable handoffs between agents

### Squad Relationships

Squads can have relationships with each other:

- **reports_to**: Hierarchical relationship
- **collaborates**: Peer relationship for coordination
- **depends_on**: Dependency relationship

## Quick Start

### 1. Create a Squad

```bash
# Create an engineering squad
ficus squad create "Backend Team" \
  --type engineering \
  --purpose "Develop and maintain backend services"
```

### 2. Create a Work Stream

```bash
# Create work for the squad
ficus workstream create "Build user authentication API" \
  --squad <squad-id> \
  --description "Implement JWT-based auth endpoints" \
  --workflow engineering
```

### 3. Let the workflow route the work

The selected flow creates participants as their steps become active. Do not spawn and assign a separate engineer for a flow-enabled work stream. Use `ficus workstream flow <workstream-id>` to inspect the run and its current steps.

### 4. Monitor Progress

```bash
# List open work streams and their status (--all adds done and canceled ones)
ficus workstream list --squad <squad-id>

# Get details about a specific work stream
ficus workstream get <workstream-id>
```

## CLI Commands Reference

| Command              | Description                             |
| -------------------- | --------------------------------------- |
| `ficus squad`        | Manage squads (teams of agents)         |
| `ficus squad-preset` | View available squad preset definitions |
| `ficus workstream`   | Manage work streams (units of work)     |

### Aliases

- `ficus ws` → `ficus workstream`
- `ficus st` → `ficus squad-preset`

## Detailed Documentation

- [Squad Commands](squad-commands.md) - Complete reference for `ficus squad`
- [Work Stream Commands](workstream-commands.md) - Complete reference for `ficus workstream`

## Example legacy staffing

The following diagram illustrates a manually staffed legacy squad, not mandatory roles for every workflow.

```
┌─────────────────────────────────────────────────────────────┐
│                          Squad                               │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐          │
│  │   Manager   │  │  Engineer   │  │  Reviewer   │          │
│  │ (default)   │  │   (flex)    │  │ (default)   │          │
│  └─────────────┘  └─────────────┘  └─────────────┘          │
│         │                │                │                  │
│         └────────────────┼────────────────┘                  │
│                          │                                   │
│  ┌───────────────────────┼───────────────────────┐          │
│  │              Work Streams                      │          │
│  │  ┌─────────┐  ┌─────────┐  ┌─────────┐       │          │
│  │  │  WS-1   │  │  WS-2   │  │  WS-3   │       │          │
│  │  │(done)   │  │(active) │  │(blocked)│       │          │
│  │  └─────────┘  └─────────┘  └─────────┘       │          │
│  └───────────────────────────────────────────────┘          │
└─────────────────────────────────────────────────────────────┘
```

## Work Stream Lifecycle

Stored status is `queued | active | done | canceled`; richer states are typed
OPEN WAITS on an `active`/`queued` stream plus a derived display.

```
        create                    admission (cap slot free, deps done,
   ┌────────────┐                 and no open wait or an arrival asks
   │   queued   │◄─────────────┐   for capacity)
   └─────┬──────┘              │
         │ admit               │ auto-park (idle for the squad grace:
   ┌─────▼──────┐              │ a wait holds it, or it only waits for
   │   active   ├──────────────┘ its pull request; no crew turn live)
   └─────┬──────┘
         │  waits open/close while active or queued:
         │    block    -> open manual wait   (display: blocked)
         │    handoff  -> open review wait   (display: in_review)
         │    ask --blocking -> question wait (display: waiting_on_answer)
         │    dependsOn unsatisfied -> dependency wait
         │  unblock / answer / send-back / dep-done close them
         │
         │ approve (closes review wait + completes) or `ws done`
   ┌─────▼──────┐          ┌──────────┐
   │    done    │          │ canceled │◄─ cancel (any non-done)
   └────────────┘          └──────────┘
```

A parked (`queued`, unpaused) stream is either **waiting for capacity**
(admission would admit it when a slot frees; it has a place in line) or
**waiting on someone** (a wait or an unfinished dependency holds it, or it is
completion-ready and only waits for its pull request to merge). Something
that arrives for a parked stream which no open wait would hold on an admitted
one, such as a failed CI run while its merge review is open, makes it wait for
capacity, and its agent receives it on admission in one turn. Nothing
automatic runs a parked stream's agent: answers, unblocks, mail and events
wait for admission; only a person chatting with the agent directly gets a
turn at once, and the agent may record its step result in that turn. An active
stream is either **working** or **resting** (holding a slot with nothing to do
until someone acts). A completion-ready stream that only waits for its pull
request rests too, so after the grace it is parked and frees its slot; a failed
CI run, a review or a person's message admits it again, and the merge finishes
it on the server without one. The server derives this as the `capacity` field from the
same rule admission uses, and records everything that arrives for a stream (answers, decisions,
mail, code-host events) in its arrivals ledger; see
[arrivals and capacity](../workflows.md#arrivals-and-capacity).

## Common Patterns

### Human-in-the-Loop

When an agent needs human input:

```bash
# Agent requests a human action (opens a manual wait; decisions use ask_human)
ficus ws request-input ws-123 -m "Need the API key for X"

# Human resolves it (the note is delivered to the agent)
ficus ws unblock ws-123 -m "Added as X_API_KEY"

# A hold only the stream's owner agent clears (not shown as Needs you)
ficus ws request-input ws-123 --actor owner -m "Hold until #353 passes review"
```

### Agent Collaboration

```bash
# Complete an attempt whose workflow sends the outcome to review
ficus workstream advance ws-123 --content '{"action":"complete","expectedVersion":0,"attemptId":1,"outcome":"completed","evidence":"Implementation complete and ready for review."}'

# Reviewer requests final review (approval completes the stream)
ficus ws request-review ws-123 -m "Code review complete"

# Manager approves (optionally with a note delivered to the owner)
ficus ws approve ws-123 -m "Approved. Follow-ups for a future stream: none"
```

### Squad Coordination

```bash
# Link related squads
ficus squad link frontend-squad backend-squad --type collaborates

# Check communication capability
ficus squad can-communicate frontend-squad backend-squad
```

## Best Practices

1. **Use meaningful names**: Give squads and work streams descriptive names
2. **Set clear purposes**: Squad purposes help agents understand their role
3. **Use dependencies**: Declare work stream dependencies to ensure proper ordering
4. **Provide context**: When blocking or handing off, include relevant context
5. **Clean up**: Unspawn flex agents when their work is complete
6. **Use squad presets**: Leverage predefined squad presets for consistent structure
