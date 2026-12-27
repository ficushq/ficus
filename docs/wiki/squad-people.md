# Squad People

Each squad has a **People** tab (`/squads/<slug>/people`) with one card per person who was active in the squad in the selected window: their initials, name, last active time, a short summary of what they are working on (with "Generated summary · updated …" from the summary's own generation time, the same age line as [work stream summaries](work-stream-summaries.md)), count chips (chats, answers, reviews, started) and an expandable timeline of what they did. The window toggle offers **24h**, **7 days** and **30 days**, defaulting to 7 days; the timeline, chips and summary all follow it.

Everything is per (squad, person). A person active in three squads has three separate views, and a squad's view never contains anything from another squad.

## Sources

The timeline is built from records that already name the acting user and belong to one squad (`apps/core/src/services/squad-people/actions.ts`):

| Action                          | Record                                                                                                                                          |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat messages                   | human `messages` with `metadata.source = 'user_chat'` and the server-stamped `metadata.sender.userId`, sent to one of the squad's shared agents |
| Questions answered or dismissed | `agent_questions.answered_by_user_id` / `dismissed_by_user_id`                                                                                  |
| Input provided                  | `work_stream_waits.resolved_by_user_id` on non-review waits                                                                                     |
| Reviews approved                | `work_stream_review_changes.approved_by_user_id` (a merge review also stamps its wait; it is counted once, as a review)                         |
| Work started                    | `work_streams.requesting_user_id`                                                                                                               |
| Recovery decisions              | `recovery_decisions.user_id`, through the episode's agent                                                                                       |
| GitHub feedback decisions       | `github_feedback_decisions.user_id` (the action only, never the content)                                                                        |

Left out by design, because a squad reader may not see them: private Assistant conversations (agents with an `owner_user_id`, and consultants an Assistant conversation owns, marked by `assistant_conversation_agents` or `context.origin = 'assistant'`), farm chat (not in any squad), inbox message content, Assistant routing notes, and anything from another squad.

A day's messages in one chat are one timeline row ("12 messages with a consultant"), linked to the chat. Other rows link to their work stream. The by-user reads use partial indexes added for this (`idx_agent_questions_squad_decided`, `idx_work_stream_waits_resolved_by_user`, `idx_work_stream_review_changes_approved_by_user`, `idx_recovery_decisions_user_created`) and the existing `idx_messages_agent_chat_sender`; `query-scan-cost.test.ts` checks that missing, stale and fresh table statistics all give a plan that skips the message and question history.

## Summaries

One to three plain sentences about **what the person is working on and thinking about**: the features, ideas and problems, never the actions they took. Counts and action lists ("approved 2 reviews") belong in the timeline. Chats are characterized by what actually happened in them: a chat that explored an idea reads as exploring it, while one where the person directed or did concrete work reads as that work.

The code is in `apps/core/src/services/squad-people/`: `service.ts` (pure: the refresh decision, the sweep, the scheduler), `prompt.ts`, `parse.ts`, `runtime.ts` (database, events, model), `project.ts` (the API response) and `visibility.ts`.

**Storage.** `squad_person_summaries`, one row per (squad, user, window) with the text, `generated_at` and `through` (the newest action it covered).

**Input.** Only the person's own message text in the squad's shared chats (the newest 24, each cut to 300 characters, grouped by chat with the chat's agent type, topic and a coarse age of its newest message such as "today" or "about 2 weeks ago"), the questions they decided with their answers (newest 6), the titles, states (active, queued, done or canceled) and one-line summaries of the streams they started, reviewed, unblocked or answered on (newest 8), and the previous summary when there is one. With no previous summary the prompt leaves out both the block and the instruction to update it. The prompt carries no counts, action verbs or timestamps, so the model has none to repeat.

**Format.** A recap that starts each sentence with its verb and names no subject ("Looked into ...", "Fixed ..."). It uses the past tense for what happened in the window and the present tense only for work still visibly in progress ("Still working out ..."); the chat ages and stream states tell the two apart. The model is told never to comment on the task, the input, an earlier summary or the period.

**Output.** Untrusted. Only one paragraph of one to three sentences and at most 360 characters (`SQUAD_PERSON_SUMMARY_MAX_CHARS`) survives; line breaks, Markdown, links, control characters, action counts ("3 reviews"), action reports ("approved a review") and commentary about the prompt ("Previous summary was empty, so this is the first pass", "Based on the activity, ...", "Here is the summary", "Nothing happened in this period") are discarded whole and the previous summary stays. The commentary check needs that context, never the words "summary" or "window" alone, because people work on features with those names ("Replaced the old summary card", "Fixed the floating chat so this window keeps its size").

**When it refreshes.** The API process (`registerSquadPeople`) wakes only on a person's own actions, never on agent activity: the Core-internal `squadPeople.personActed` event (emitted when a person sends a squad chat message, decides a task input, approves a merge review, decides a recovery or moderates GitHub feedback), `agent-question.answered`/`dismissed` and `workStream.created`. Each names only a squad. A debounced sweep follows (one minute after the first hint, at least two minutes apart per squad, one sweep at a time, `runSquadPeopleSweep`):

- With the switch off it reads nothing and calls nothing; it only tells open People tabs to refetch.
- With it on, it reads the squad's action times for the last 30 days once, regenerates each (person, window) summary that is due, deletes summaries older than 31 days, and sends `squad.peopleUpdated` at most once per sweep: when the activity changed or a summary was saved.

A summary is due when it has new actions since its `through`: three or more, or the oldest one is 30 minutes old. Each (squad, person, window) is looked at most once every 15 minutes (every 3 hours for the 30-day window), counting failed calls (no answer, a rejected answer, an error) and looks with nothing to read: the last look is kept in memory in the API process. A person whose windows have the same input (someone active only today) gets one call, and its answer is saved for every such window. A sweep makes at most six model calls; looks without a call do not count. Something pending but not yet due sets one timer for when it will be. Squads where nobody acts cost nothing. A page load only reads the database and never asks a model.

**Expiry.** A summary whose newest covered action (`through`) has left the window, or whose text fails the current validator (one saved before a rule it breaks), is neither shown nor passed to the model as the previous summary; the next refresh replaces it, so no migration is needed. Disabled accounts are left out of the cards and the summaries.

**Model and cost.** One Lite-tier call through `completeWithTier` with `purpose: 'person-summary'` and the squad and person as the source, recorded as `lite:person-summary` in Settings → Spend.

**Switch.** `PERSON_SUMMARIES_ENABLED` (Settings → Features → People summaries, on by default) stops generation and hides saved summaries; the timeline is unaffected.

## API and access

`GET /api/squads/:id/people?window=24h|7d|30d` returns `SquadPeopleResponse` (`packages/shared/src/squad-people.ts`), including each person's farm `look` for the farm to draw them. It needs only `squads:read` in that squad, through the same viewer check as Activity (disabled users, revoked tokens and archived squads are refused). Names are display names only, never emails. The farm shows the same data on each yard's bulletin board ([farm](farm.md#bulletin-boards)). `squad.peopleUpdated` has its own `squadPeople` topic (collection `squadPeople`, instance `squadPeople:<id>`, scoped to readers of the squad) and is content-free. The web `QueryInvalidator` invalidates only that squad's People queries; clients that predate the topic never subscribe, so it never refetches other squad views.

## Asking about one person

The same data answers "what has this person been working on?" from the API and the CLI. Every read below takes `window=24h|7d|30d` (default `7d`), only reads stored summaries and actions, and never calls a model.

- `GET /api/squads/:id/people?user=<userId>` returns the squad's response with just that person, or an empty `people` list when they did nothing there in the window. The access rule is unchanged.
- `GET /api/activity/people/:userId` returns `PersonActivityResponse`: that person's card in each squad the caller can read where they were active, grouped by squad, most recently active first. Each entry is that squad's own projection, so it holds only that squad's timeline and summary.
- `GET /api/activity/people` returns `ActivePeopleResponse`: who was active in the squads the caller can read, with display names and squad ids only. Clients match a name against it without the user directory.

Both `/api/activity/people` routes cover exactly the squads `resolveGlobalActivityAccess` resolves, the same per-squad check (`resolveSquadActivityAccess`) as the People tab and the global Activity feed. A squad the caller cannot read is never read, counted or named; an unknown or inactive user returns an empty list rather than a 404. An owner-bound agent (an Assistant worker) sees its owner's squads; a squad-bound agent sees only its own squad. They live under `/api/activity`, not `/api/users`, so they need no `users:read`, and they return names only, never emails.

The CLI wraps them:

- `ficus squad people <squad> [--user <person>] [--window 24h|7d|30d] [--json]`
- `ficus user activity <person> [--window 24h|7d|30d] [--json]`

`<person>` is a user id or a name. A name is matched among the people the caller already sees (the squad's people, or `GET /api/activity/people`): an exact name first, then a unique id prefix, then a unique part of a name; an ambiguous match lists the candidates with their ids. The readable output leads with each squad's summary, then the counts and the newest ten timeline rows; `--json` prints the API response. The `user` group's directory commands (`list`, `get`, `permissions`) still need `users:read`, but `user activity` does not, so the CLI index keeps the group listed for squad readers. The Assistant has no tool for this: it hands the question to its background worker, which runs `ficus user activity`.
