# Squad People

Each squad has a **People** tab (`/squads/<slug>/people`) with one card per person who was active in the squad in the selected window: their initials, name, last active time, a short summary of what they are working on, count chips (chats, answers, reviews, started) and an expandable timeline of what they did. The window toggle offers **24h**, **7 days** and **30 days**, defaulting to 7 days; the timeline, chips and summary all follow it.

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

A day's messages in one chat are one timeline row ("12 messages with a consultant"), linked to the chat. Other rows link to their work stream. The by-user reads use partial indexes added for this (`idx_agent_questions_squad_decided`, `idx_work_stream_waits_resolved_by_user`, `idx_work_stream_review_changes_approved_by_user`, `idx_recovery_decisions_user_created`) and the existing `idx_messages_agent_chat_sender`; `query-scan-cost.test.ts` checks the plan.

## Summaries

One to three plain sentences about **what the person is working on and thinking about**: the features, ideas and problems, never the actions they took. Counts and action lists ("approved 2 reviews") belong in the timeline. Chats are characterized by what actually happened in them: a chat that explored an idea reads as exploring it, while one where the person directed or did concrete work reads as that work.

The code is in `apps/core/src/services/squad-people/`: `service.ts` (pure: the refresh decision, the sweep, the scheduler), `prompt.ts`, `parse.ts`, `runtime.ts` (database, events, model), `project.ts` (the API response) and `visibility.ts`.

**Storage.** `squad_person_summaries`, one row per (squad, user, window) with the text, `generated_at` and `through` (the newest action it covered).

**Input.** Only the person's own message text in the squad's shared chats (the newest 24, each cut to 300 characters, grouped by chat with the chat's agent type and topic), the questions they decided with their answers (newest 6), the titles and one-line summaries of the streams they started, reviewed, unblocked or answered on (newest 8), and the previous summary. The prompt carries no counts or action verbs, so the model has none to repeat.

**Output.** Untrusted. Only one paragraph of one to three sentences and at most 360 characters (`SQUAD_PERSON_SUMMARY_MAX_CHARS`) survives; line breaks, Markdown, links, control characters, action counts ("3 reviews") and action reports ("approved a review") are discarded whole and the previous summary stays.

**When it refreshes.** The API process (`registerSquadPeople`) listens for events that may be a person's action in a squad: chat message rows (`squadActivity.projected`, lane 10), `agent-question.answered`/`dismissed`, `workStream.created`/`updated`/`done` and `githubFeedback.updated`. Each names only a squad. A debounced sweep (one minute after the first hint, at least two minutes apart per squad, one sweep at a time) reads the squad's action times for the last 30 days from the database, pushes `squad.peopleUpdated` when they changed, and, while the switch is on, regenerates each (person, window) summary that is due:

- it has new actions since its `through`: three or more, or the oldest one is 30 minutes old;
- at most once every 15 minutes per (squad, person, window), and every 3 hours for the 30-day window;
- at most six model calls per sweep.

Something pending but not yet due sets one timer for when it will be. Squads without hints, and people without new actions, cost nothing. A page load only reads the database and never asks a model.

**Model and cost.** One Lite-tier call through `completeWithTier` with `purpose: 'person-summary'` and the squad and person as the source, recorded as `lite:person-summary` in Settings → Spend.

**Switch.** `PERSON_SUMMARIES_ENABLED` (Settings → Features → People summaries, on by default) stops generation and hides saved summaries; the timeline is unaffected.

## API and access

`GET /api/squads/:id/people?window=24h|7d|30d` returns `SquadPeopleResponse` (`packages/shared/src/squad-people.ts`), including each person's farm `look` for the farm to draw them. It needs only `squads:read` in that squad, through the same viewer check as Activity (disabled users, revoked tokens and archived squads are refused). Names are display names only, never emails. `squad.peopleUpdated` is delivered on the `squads:<id>` topic and is content-free: clients refetch.
