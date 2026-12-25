# Permission catalog

Ficus uses the shared catalog in
[`packages/shared/src/permissions.ts`](../../packages/shared/src/permissions.ts).
Every named permission has a description in
[`packages/shared/src/permission-catalog.ts`](../../packages/shared/src/permission-catalog.ts).
The same searchable picker appears in **Administration → System Tokens**, role
editing, and an agent’s **Extra Scopes** panel.

Expand a resource group to see its permissions and descriptions. Search matches
both names and descriptions; **Show selected only** lets you review the grants
before saving. A write permission does not automatically include read access.
Select both when an automation needs both.

System tokens are user-less automation credentials. Their scopes apply globally,
while endpoint-specific ownership and resource checks still apply. A permission
alone does not turn a token into a user or an agent. The token value is revealed
only once, after creation.

## Decision evaluation access

`decisions:evaluate` permits bounded model evaluations and minimal enabled-provider
metadata only. It grants neither provider management nor secret access, and is
not included in default roles. See [decision evaluation access](decision-evaluations.md)
for worker invocation, temporary per-worker grants/revocation, scoping, cost
attribution, rate limits and rollout requirements.

## Public voice

Voice profiles are instance-wide prompt text, so they use the agent type permissions: `agent-types:read` lists and reads them, `agent-types:update` creates, edits, disables, reverts and deletes them. Within a squad, `squads:read` reads the squad's voice (including the names of the profiles it may choose), `squads:update` assigns a profile and edits the squad's own voice, and deriving a draft through the squad's GitHub connection also needs `integrations:use`. See [public voice](public-voice.md).

## Squad storage

`storage:read` lets a caller read one squad's storage breakdown with
`GET /api/squads/:id/storage`, `ficus squad storage [squad-id]` or the web
app's Squad settings → Storage page (hidden from users without it), without the
instance-wide `system:logs`. It is checked in the requested squad, so a manager,
consultant or squad-scoped role holder only sees squads it can access; agents
with an extra `storage:read` scope stay inside their own squad. The bundled
Squad Manager role (managers and consultants) and Operator hold it; Squad Worker
and Viewer do not. The response (`SquadStorageView` in
[`packages/shared/src/storage.ts`](../../packages/shared/src/storage.ts)) contains
only that squad's box homes, folders, agents, growth and stored files, with the
measurement age and scan state. Host disk totals, unattributed bytes, capacity
warnings, other squads, scan home counts and the instance attachment quota stay
behind `system:logs`. The endpoint is read-only: it never starts or requests a
scan. Managers and consultants also receive the `squad-storage` skill, which is
gated by this permission.

## Schedules

`schedules:*` permissions cover the schedule itself. What it does needs its own
permission, so a schedule cannot do what its author may not do directly. `POST`
and `PATCH /api/schedules` refuse a new or changed action without it:

| Action               | Needs, in the squad where it takes effect                                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_work_stream` | `workstreams:create`, and access to a named workflow preset                                                                                                                       |
| `spawn_agent`        | `agents:create`                                                                                                                                                                   |
| `inbox_message`      | `inbox:write` (`inbox:system` for a system token). A squad agent may only target an agent it could message directly, so another squad's only between managers of connected squads |

An agent may always send itself a reminder. With the bundled roles, squad workers
can schedule messages to themselves, teammates and their manager; managers,
consultants and operators can schedule all three actions.

Making a stored action run (trigger, enable, or change its timing) needs the
action's permission too when the caller is a squad agent, because its role holds
`schedules:*` for its reminders; the rules on whom it may message are not
repeated. Otherwise a worker could start work by triggering or retiming its
manager's schedule. People, agents acting for a person, and system tokens need
only `schedules:trigger` or `schedules:update`: somebody chose to grant it to
them, and they cannot change what runs. Renaming, pausing and deleting never
need more than the `schedules:*` permission.

Enabling a schedule's webhook or regenerating its token counts as writing the
action, for everyone, because the token's holder can add text to it. The webhook
call itself has no caller identity: a valid token is enough.

Permissions are checked on these requests, never when a schedule fires. Schedules
do not record who created them, so existing ones keep running if their creator
loses the permission, becomes dormant or is removed; disable or delete the
schedule to stop it. (Schedules aimed at an agent are still disabled when that
agent goes dormant.)

## Human-only squad controls

Some squad settings check `squads:update` **and** require a literal, enabled human
user. Agent tokens are refused even when the agent is acting for a user or has
`squads:update` through its role or extra scopes. These settings are GitHub
trusted authors, GitHub feedback moderation (allow, deny, allow and trust) and the
GitHub author filter. Role and user changes that would change who is dynamically
trusted need the same human authority. See
[Author trust and held feedback](github-integrations.md#author-trust-and-held-feedback).

Three user-management actions now also require a literal human, because each
hands out or redirects a way to sign in as a person. A person's session could
then moderate GitHub feedback or change trust, which agents must not do.
Agents and system tokens are refused even with `users:create` or `users:update`:

- Re-sending an invite or creating an invite link (`POST /users/:id/invite`), for
  any user.
- Changing a user's email address (`PATCH /users/:id` with a new `email`), for any
  user. Display-name changes are unaffected.
- Receiving the invite code or link when creating a user (`POST /users`) on an
  instance with no mail configured. Automation can still create the user; the
  response reports the invite as undelivered and a person sends it later.

A human making these changes for a user who is dynamically trusted in a squad
also needs `squads:update` in that squad. Each attempt is recorded in the
integration audit log.

A role that carries `squads:update` makes a person's linked GitHub account
trusted, so three more actions are refused to agents and system tokens, even
with `users:create`, `users:update` or `settings:write`:

- Creating a user (`POST /users`) whose assigned roles carry `squads:update`.
  Automation can still create users with other roles.
- Granting a role that carries `squads:update` (`POST /users/:id/roles`) to
  someone who does not already hold `squads:update` at that scope. A redundant
  grant to someone who already holds it stays available to automation.
- Changing the sign-up policy (`PUT /auth/settings`), which decides who can
  become a person on the instance and in which role.

## Exact grants and wildcards

Selecting permissions saves their exact names. Selecting every permission in a
group does **not** create a wildcard. This avoids automatically granting newly
introduced actions when Ficus is updated.

Existing wildcard grants remain visible and unchanged until removed. A resource
wildcard such as `workstreams:*` includes all current and future permissions for
that resource. The global `*` grants all permissions and is not offered by the
normal picker. System tokens retain an advanced custom-scope input for explicit
wildcards and dynamically qualified grants.

Some permissions can be narrowed with a qualifier:

- `integrations:read:github` or `integrations:write:github` limits the corresponding
  integration settings/account access to GitHub. Squad connection management and
  execution have their own `integrations:read`, `integrations:write`, and
  `integrations:use` checks.
- `secrets:read:integration` limits secret access to the configured integration
  group. Secret group membership is defined in `config/secrets/groups.yaml`.

A bare grant such as `secrets:read` also includes its qualified variants. The
picker marks those rows as included by the broader grant. Remove the broader
grant before choosing narrower access. Protected platform credentials remain
protected even with secret permissions.

## Retired names

Unused `squads:write`, `schedules:write`, `ai:read`, `ai:write`, `actions:write`,
`channels:respond`, and `system:worker-status` entries have been removed from the
active catalog and bundled configuration. These names did not gate current API
operations. They are not aliases for the current permissions.

Existing custom grants are preserved and shown separately so an administrator
can review and remove them. They are never automatically translated into broader
permissions. Use the current catalog descriptions to choose the actions needed.
For example, squad editing uses `squads:update`; worker status uses `squads:read`.
Historical design documents may still mention the retired names.

## Keeping the catalog current

Add new named permissions to `Permissions` and describe the actual backend action
in `PERMISSION_DESCRIPTIONS`. Typechecking requires a description for every
catalog entry. The shared package tests inspect literal backend authorization
calls and bundled role grants to catch missing catalog entries. Dynamic
integration and secret qualifiers are checked against their cataloged base
permission.
