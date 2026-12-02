# Server compatibility and capabilities

`GET /api/auth/status` includes a `server` object before sign-in. `GET /api/auth/introspect` includes the same object alongside identity, roles, and permissions. `ficus whoami` shows the release/API versions and revision in text output, and preserves the full object at `instance.server` in JSON output.

```json
{
  "product": "ficus",
  "version": "0.2.0",
  "revision": null,
  "apiVersion": 1,
  "capabilities": {
    "workstreams.workflow-runs": 1,
    "workstreams.assigned-reviewers": 1,
    "workstreams.save-workflow": 1,
    "auth.signup-default-role": 1,
    "agents.message-edit": 1,
    "farm.web": 1
  }
}
```

`version` comes from the Core package. `revision` is the deployed artifact or checkout commit from the existing build reporter; it is null when unavailable. A source checkout's revision is diagnostic and does not prove the process was rebuilt after a checkout change. Neither field should be used as a feature gate.

`apiVersion` is the major API contract. Additive fields and endpoints do not bump it; an incompatible change to baseline behavior needs an explicit compatibility decision and client support.

## Capability meanings

| Name                             | Contract 1                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workstreams.workflow-runs`      | Workflow run state, steps/attempts, handoffs, and human approval decisions on work streams.                                                                                                                                                                                                                                                                                                                                                                                 |
| `workstreams.assigned-reviewers` | Read and update assigned human reviewers. An assigned-reviewer gate permits any reviewer with review permission when the list is empty.                                                                                                                                                                                                                                                                                                                                     |
| `workstreams.save-workflow`      | Save a work stream's workflow as a reusable preset, subject to the existing create permissions.                                                                                                                                                                                                                                                                                                                                                                             |
| `auth.signup-default-role`       | Read/update nullable `defaultSignupRoleId` in authentication settings. New email-verified self-registrations receive that role at instance scope; existing users and invites are not changed.                                                                                                                                                                                                                                                                               |
| `agents.message-edit`            | `POST /api/agents/:id/messages/:messageId/edit` edits the caller's latest message in an agent chat: it stops that message's reply, hides the original turn and answers the edited text in a new one. Servers without it answer that endpoint with a 404, so clients should hide message editing when the name is missing.                                                                                                                                                   |
| `farm.web`                       | This server's origin serves the farm page at `<server URL>/farm/` (the URL Ficus Mobile's Farm tab loads, under any base path), and the page speaks the `@ficus/shared/farm-embed` contract and signs in with a web handoff code (`POST /api/auth/web-handoff`). Unlike the other names it depends on the deployment, not just the release: see below. Clients should hide the Farm tab when the name is missing, since `/farm/` is then a bare 404 or not the farm at all. |

The names advertise implemented API contracts (and, for `farm.web`, how this server is deployed), not granted permissions, configured integration accounts, subscription entitlements, or current runtime health. An advertised workflow capability does not mean a user can approve every work stream. Continue to evaluate permissions and resource state normally.

Clients should use capability names only when they have an actual alternate experience, such as hiding an unsupported assigned-reviewer editor while still displaying the work stream, or hiding the edit control on chat messages. The web app is served by the Core it talks to, so it relies on that server's own endpoints without checking capabilities. A missing name is not advertised; an unknown name can be ignored. Only use contract versions that the client understands. Don't compare package versions or assume an unknown major API version is compatible.

The shared client's `AuthStatus.server` is optional so discovery works against servers predating this response. An absent object means compatibility information is unknown; it must not crash connection or silently imply all new features exist. Cache discovery per server origin, and refresh when connecting or reconnecting. This change exposes the contract through the shared auth client; it does not retrofit every mobile control with a compatibility fallback.

Durable chat queues are baseline behavior. Chat remains usable during maintenance, with accepted work queued for resumption. There is no durable-queue capability field or fallback that disables the composer.

## Deciding `farm.web`

Core serves the farm only when it serves the web UI and has a farm build (see [the farm](farm.md) and [reverse proxy](reverse-proxy.md)), so a release that has the farm can still run without it: `FICUS_SERVE_WEB=0`, an image built without `FICUS_INCLUDE_WEB=1`, or a web build without `dist/farm`. Core therefore advertises `farm.web` when it mounted `/farm` at startup (`apps/core/src/lib/farm-web.ts`), not on every server of this release.

In a split deployment a proxy or CDN serves `/farm/` and Core can't see it. Set `FICUS_ADVERTISE_FARM=1` there so mobile still shows the Farm tab, or `FICUS_ADVERTISE_FARM=0` to hide it on a server that mounts the farm but whose public origin doesn't route `/farm/` to it. Unset (the default) advertises exactly what Core serves. The value is read per request; a change to what Core mounts needs a restart, like the web UI itself.

Cores from before `farm.web` existed never advertise it, including ones that do serve the farm, so a client that gates its Farm tab on the name hides the tab on them until they are updated: a missing tab is safer than a page with no way back.
