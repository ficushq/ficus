# When open connections end

A connection is authorized when it opens and can stay open for hours. This page says what ends it, how fast, and what the person sees. HTTP requests are authorized one by one, so a request with an ended credential gets `401` from the next one on.

## What ends when

| What happened                                                                     | What ends                                                                    | How fast                                           |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------- |
| Account disabled or deleted                                                       | Every connection of the account, on every device, and of its agents' tokens  | At once, before the request that did it answers    |
| Signed out, or a session ended by its owner, an administrator or passkey recovery | The connections of that session. Other sessions and paired devices stay open | At once                                            |
| Session or agent token expired                                                    | The connections it opened                                                    | At the expiry time (a timer per connection)        |
| Paired device removed                                                             | The connections of the device and of the web view session it handed over     | At once                                            |
| System or agent token revoked                                                     | The connections it opened                                                    | At once, except the two maintenance commands below |
| Role, assignment or agent scope changed                                           | See below: the event socket stays open, the others close if access is gone   | At once                                            |
| First administrator registers a passkey, or `FICUS_PASSWORD` changes              | Connections opened with the instance password                                | Within 30 seconds                                  |
| Any of the above that Core was not told about                                     | The same                                                                     | Within 30 seconds                                  |

"At once" covers both Core processes: the one that made the change acts before it returns, and tells the other over the `access_changed` channel (see [event-emitter.md](event-emitter.md)). That message is best effort, so every 30 seconds (`CONNECTION_RECHECK_INTERVAL_MS`) the API checks every open connection against the database, whatever happened. The check finds a lost message, a direct database edit, and changes made by commands that run outside Core: re-issuing the platform's token (`system-token-control`) and replacing the webhook token. If the database cannot be read, open connections stay until the next check, and new ones are refused. The farm is the exception: when its presence or chat is checked and the read fails, that event socket closes with `1013`, so nobody hears what they may no longer hear.

## Which connections

| Connection                                                                                              | Credential ends                            | Role removed                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Event socket (`/ws`), also used by the farm and its chat                                                | Closes with `4401`                         | Stays open. Access is checked for each event, so what the role allowed is no longer delivered; the farm's presence and chat are unsubscribed |
| Terminal, sandbox logs, system logs                                                                     | Closes with `4401`                         | Closes with `4403` when the permission that opened it is gone                                                                                |
| Streamed responses: chat, agent and execution streams, deployment logs, voice derivation, box migration | The response ends; asking again gets `401` | The response ends when a permission its route checked is gone; asking again gets `403`                                                       |
| Voice call (OpenAI Realtime)                                                                            | Core asks OpenAI to hang up                | The same, when `ai:voice` is gone                                                                                                            |

A shell keeps running after its terminal closes, as after any disconnect: it ends after an hour without activity, and only someone allowed to open that sandbox's terminal can attach to it again.

A connection that opens while its credential is ending is not missed: Core registers it, checks the credential and permission once more, and only then handles its messages. Messages that arrive before that are kept in order, not dropped.

Limits:

- **Voice.** The audio goes directly between the browser and OpenAI. Core remembers a call's id in memory only, so a call that was open across a Core restart is not ended by a later change. OpenAI ends every call after 60 minutes, and the tools a call uses are ordinary HTTP requests, which are refused.
- **Apps opened by link.** A deployed app's sockets are authorized by the app's own link token, not by an account, so they follow the link: see [deployments.md](deployments.md). Signed image links work until they expire.
- **Finite downloads** already being sent finish.
- **Several API replicas** are not supported. Each would act within its own 30-second check.

## What the person sees

| Close code | Meaning                                            | Client                                                                                                                                                                                          |
| ---------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `4401`     | The credential ended. The close reason says which  | Does not retry with it. The web app confirms with `GET /api/auth/validate`, then shows the reason on the sign-in screen; the farm shows its sign-in screen; `ficus watch` exits with the reason |
| `4403`     | The credential works, but not for this             | Terminals and logs show the reason                                                                                                                                                              |
| `1012`     | Core is restarting                                 | Reconnects                                                                                                                                                                                      |
| `1013`     | The check could not be made (database unreachable) | Reconnects                                                                                                                                                                                      |

A voice call has no close code. When Core hangs up, the page tries once to start it again, and the answer decides:

| Answer from `POST /api/voice-session` | Meaning                                                        | Voice on the page                                     |
| ------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------- |
| `401`                                 | The credential ended                                           | Stops; the web app shows the sign-in screen           |
| `403`                                 | `ai:voice` is gone                                             | Stops and shows "You no longer have access to voice." |
| `503`, `502`, no answer               | Core is restarting, a check failed, or OpenAI refused the call | Retries as for any lost connection                    |

`401` and `403` are only ever Core's own: when OpenAI refuses the instance's key, Core answers `502`.

If the web app's session is still good (someone signed in again in another tab), it reconnects instead of signing out. The codes are in `packages/shared/src/access-close.ts`.

## In the code

- `services/auth/connection-registry.ts` holds every open connection with row ids only, never a token or its hash. `connection-checks.ts` has the database check and the reasons.
- `services/ws/connection-access.ts` and `services/streaming/connection-access.ts` tie a socket and a streamed response to it.
- A change that ends a credential calls `announceEnded` (`services/auth/access-events.ts`), and one that changes roles or scopes calls `wsManager.invalidateAccessCache()`. Call them directly after the commit, before anything that can wait on the network. End browser sessions with `endSessions` (`services/auth/sessions.ts`), which announces them.
- A new WebSocket route needs `withConnectionAccess`, with `authorize` unless it checks access per message. A new streamed response needs `withStreamAccess`; the route guards record which permissions to ask again (`middleware/access-checks.ts`), and a handler that authorizes by itself calls `rememberAccessCheck`.
