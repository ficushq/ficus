# GitHub account connections

GitHub accounts live in the integration connection pool. Open **Settings → Integrations → GitHub → Settings → Connect account**. Authorize the account, and install the GitHub App on the repositories that Ficus should access. Account authorization alone does not give the app repository access.

For Ficus's app, choose **Grant repository access** in the same settings card, or open the [public installation page](https://github.com/apps/ficus-integration/installations/new). Select your personal account or organization and the repositories to grant access to. You do not need access to the app's developer settings. If GitHub offers **Request** instead of **Install**, an organization owner must approve the request before private repository access works. Existing installations can be changed through **Manage GitHub App installations**. If using a custom GitHub App, install that app instead.

Standalone instances use device login with Ficus's public app client ID. Enter the displayed code at GitHub; Ficus stores the resulting credential locally, in encrypted feature-owned storage. No private app credential or manual personal access token is needed. Hosted instances use the Platform OAuth broker and return to the tenant after authorization.

## Squad accounts and operation selection

In a squad's **Integrations** settings, attach the accounts it can use and choose a default. Changing the default retains the other attached accounts. Detaching the default does not silently select another identity.

```sh
ficus integration connect github
ficus integration list --provider github
ficus integration assign github --squad <squad-id> --connection <connection-id>
# Substitute the additional account’s connection ID for <connection-id>.
ficus integration assign github --squad <squad-id> --connection <connection-id> --additional
ficus integration exec github --squad <squad-id> --connection <connection-id> -- gh pr list
ficus integration unassign github --squad <squad-id> --connection <connection-id>
```

Squad shells resolve the default account when `gh` runs or Git requests HTTPS credentials for github.com. Credentials are fetched for each operation, so refresh, disable, and detach take effect without restarting an agent. Local Git operations such as status, diff, and commit do not require a connection. `gh` uses a PATH wrapper even from nested processes. Scripts using project-local CLIs should run through `ficus integration exec github -- <command>` explicitly. Never read, print, log, commit or persist a token.

The execution endpoint requires squad-scoped `integrations:use` permission. Connection IDs do not grant access: the requested account must be attached to that squad, enabled, and currently authenticated. Ordinary list/settings responses never contain credentials.

For completion checks, set `github.connectionId` in work-stream metadata to select an attached account, or omit it for the squad default. Flow subscriptions and squad event triggers can set `source.connectionId`. Repository and PR metadata establish polling interest; they do not grant repository access. Polling cursors include the connection identity, and normalized outputs retain it through delivery. Signed webhook ingress verifies repository access before attributing an event to a connection.

Deriving a [public voice](public-voice.md) draft reads a GitHub user's pull requests, comments, reviews and commit messages through the squad's default account with two to eight GraphQL requests. It needs `squads:update` and `integrations:use` in the squad and saves nothing.

## Refresh and disconnect

Ficus refreshes expiring user tokens centrally. GitHub refresh invalidates the previous pair, so Ficus saves the replacement before validating account identity. A failed identity check disables access; a transient provider failure preserves the replacement refresh token for recovery. Each connection remains bound to its issuing app configuration even after an operator changes the default app.

Disconnect removes access in Ficus. GitHub requires a client secret for remote revocation; public-client device logins cannot perform that step automatically. To revoke the authorization on GitHub, open **GitHub Settings → Applications → Authorized GitHub Apps**. Removing an installation affects its repository access separately.

Legacy `GH_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN_*`, `GITHUB_TOKEN_*`, `GITHUB_USER`, and squad `githubTokenSecretKey` configuration are retired. Reconnect accounts through Integrations. Stored historical values are not automatically deleted. Git commit author overrides remain separate from the account used to authenticate.

## Commit signing

Agents' commits and annotated tags are signed with an SSH key Ficus registers on the connected GitHub account, so GitHub shows them as **Verified**. The GitHub card shows the state per account and turns it on or off; connecting an account turns it on automatically unless it was turned off for that account before.

- **Key custody.** Core generates an ed25519 key per connection, registers the public half with `POST /user/ssh_signing_keys` (the App's **SSH signing keys** account permission) and keeps the private half in encrypted feature-owned storage. The private key never enters a sandbox. Turning signing off or disconnecting the account deletes the key from GitHub and from Ficus; an explicit off is remembered so connect-time setup does not re-enable it.
- **How git signs.** When signing is on for at least one GitHub connection attached to a squad, the token-free `.ficus/integration-bin/.git-config` shell binding adds `-c gpg.format=ssh -c commit.gpgsign=true -c tag.gpgsign=true -c user.signingkey=key::<public key> -c gpg.ssh.program=ficus`. Command-line settings outrank repository config. Git runs `ficus -Y sign …`, which sends the object git is signing to `POST /api/squads/:squadId/integrations/github/sign` with the agent's own token and writes the returned signature. The `user.signingkey` value only switches signing on; it does not choose the key. Other `-Y` operations (`git verify-commit`, `git log --show-signature`) pass through to the real `ssh-keygen`.
- **Which account signs.** Core chooses the key from the commit's committer email (the tagger email for a tag) and nothing else. Among the connections attached to the squad that have signing on, it signs with the one whose GitHub account that email belongs to. An account's emails are its `<id>+<login>@users.noreply.github.com` address and, if it publishes one, its public profile email (GitHub only lets an account publish an address it has verified, and Ficus reads it from the profile it already loads for the author defaults). Other verified addresses are not recognised: listing them needs an email permission the App does not request. The request cannot name a connection or a key, so an agent cannot get one account's signature over a commit committed as another.
- **When the account's signing is off.** If the committer email belongs to an attached account whose signing is off (or was never set up), the commit or tag is created **unsigned** and `git` succeeds, exactly as it would in a squad where nothing signs. Nothing is signed with any other account's key. So in a squad whose default account has signing off and another attached account has it on, default-account commits keep going through unsigned. Core answers the sign request with an empty signature and the reason; `ficus` writes the empty signature file and git, which adds a signature header only for a non-empty signature, writes a normal unsigned object (tested with git 2.43, the version in the Ubuntu 24.04 sandbox images, and git 2.54, the version the Alpine-based Docker sandbox image got from Alpine 3.24, and read in git's source at 2.56). This is not documented git behavior, so `apps/core/docker-sandbox/check-git-unsigned-signing.sh` pins it down: it makes an unsigned commit, an unsigned `-S` commit and unsigned annotated and `-s` tags with an empty-signature stub, then runs `git fsck --strict`. The Docker sandbox image runs it at build time, because its git follows whatever Alpine release `docker:dind` is on, and a Core test runs it against the host git in CI. The empty-signature answer also works with a `ficus` CLI that predates it, because the older CLI writes the returned signature as is. `ficus` writes the reason to stderr, but git shows a signing program's stderr only when it fails, so `git commit` stays quiet: use `ficus integration list --provider github --squad <squad>` to see which accounts sign.
- **When nothing matches.** If the committer email belongs to no account attached to the squad, Core refuses with `identity_mismatch` and never falls back to another account's key. `ficus` exits non-zero, so `git commit` fails (`fatal: failed to write commit object`, nothing is committed) and prints the reason: the committer email and the accounts and emails the squad can sign as. The same refusal, with its own explanation, covers an email that two different attached accounts both list (whatever their signing state), and an email of an attached account that has signing on but cannot be used until it is reconnected or enabled. The squad's git author override (`githubIdentity` metadata or the `GIT_USER_EMAIL` secret) is not a reason to sign: an override that is not one of the attached accounts' emails makes agents' commits fail until it is changed to one of them, the owning account is attached, or signing is turned off for every attached account.
- **Committing as a non-default account.** The squad's default account is used unless the commit says otherwise, and default-account commits need nothing. To commit as another attached account, set that account's email as the committer for the command, for example `GIT_COMMITTER_EMAIL=<id>+<login>@users.noreply.github.com GIT_AUTHOR_EMAIL=<same> git commit …` (the sandbox sets these variables, so they outrank `git config user.email`). `ficus integration list --provider github --squad <squad>` lists the emails. No key or token is handled. Pushing still uses the default account's credential unless the push runs under `ficus integration exec github --squad <squad> --connection <connection-id> -- git push …`.
- **What Core signs.** Only for agent identities with `integrations:use` on the squad, only git commit or tag objects, and only with connections assigned to that squad that are enabled (account and provider), authenticated (or mid-refresh, see below) and issued under the instance's current client authority. Unassigned, disabled, reauthorization-required and other-authority connections never sign, and neither does a connection whose token GitHub rejected or another squad's connection. Using a non-default attached account has no per-agent restriction for tokens (`--connection` needs only `integrations:use` and the assignment), and signing follows the same rule. Unlike token use, signing does not require a fresh validation window: the signature uses the stored signing key and makes no call to GitHub. For the same reason a connection keeps signing during the seconds its token is being refreshed (`invalid` with `refresh_validation_pending`), so commits do not fail in that window; if the refresh fails, signing stops.
- **Seeing the state.** `ficus integration list --provider github` and `ficus integration get <connection>` include `commitSigning` for each connection: `state` (`on`, `off` or `needs_attention`), the account `login`, `signsFor` (the committer emails it signs) and the public key `fingerprint`. `needs_attention` means signing is on but nothing is signed until the account is fixed: it is disabled or needs reconnecting, or (`get` only, which asks GitHub) its key was removed on GitHub. `ficus integration list --provider github --squad <squad>` and `GET /api/squads/:squadId/integrations/github` add a squad view: `commitSigning.defaultConnectionId` and one entry per attached account with `isDefault`. The squad's GitHub settings show the same per attached account. Private keys are never returned. To fill `signsFor`, listing may read each signing account's public profile from GitHub (one request per account, cached for five minutes, three-second timeout).
- **Where it applies.** Everywhere Ficus already provides GitHub credentials: agent commands in squad shells on every sandbox runtime. Shells without an agent token (human terminals) keep committing unsigned rather than failing.

## App configuration

The default public client ID is `Iv23liN16iuEh5lT1PYV`. In a standalone instance, expand **Use your own GitHub App** (in onboarding, **Use your own GitHub App instead**) to configure another public client ID. A client ID alone uses device login and needs no public URL. An optional client secret switches to browser authorization; use the callback URL displayed in settings. Webhook delivery is configured only in Settings. Existing connections retain their issuing app reference.

Failed authorization requests return a stable `code` and a user-safe `error` message, and Core logs each rejection at warn with its code (never provider bodies, tokens, or secrets). GitHub failures map as follows: `provider_unavailable` 502 and `provider_timeout` 504 (GitHub unreachable from the instance), `rate_limited` 429 with `Retry-After`, `device_flow_disabled` 400, `incorrect_client_credentials` and `invalid_auth` 400, `capability_or_resource_denied` 502 (GitHub refused the app, for example an unknown client ID), and `invalid_response` or other provider errors 502. Authorization flow rejections keep their code in `error`, for example `oauth_app_unconfigured`.

Enable device flow and expiring user authorization tokens. Leave “Request user authorization during installation” unchecked so Ficus initiates authorization with bound state. Configure repository permissions: Contents, Pull requests, Issues, Actions, and Workflows read/write; Checks, Commit statuses, and Metadata read-only. Configure the account permission **SSH signing keys** read/write for commit signing. Users choose which repositories to install the app on.

Ficus uses user access tokens. GitHub App ownership still permits the owner to generate a private key and obtain installation tokens independently; this design does not remove that GitHub capability. Operators who want to control the app themselves can use the custom-app option.

App-level webhooks are optional: Ficus continues polling repositories referenced by flow bindings and work-stream metadata. Existing tenant-specific signed webhooks remain supported.

### Automatic delivery for managed cloud instances

Managed instances automatically register exact repositories found in unfinished work-stream metadata, GitHub flow subscriptions, squad GitHub Routing repositories, and squad integration triggers. Repository matches can use literals or work-stream metadata bindings; triggers without a repository match use the squad's declared GitHub repositories. This does not enumerate every repository a connected account can see. Install the App on the relevant repositories and assign a GitHub connection to the squad. No tenant webhook URL or signing secret is needed.

Core consumes Platform's durable queue every five seconds (up to four connections per tick), using its instance credential. Platform checks that the supplied user token belongs to the shared App and still has repository and access to the specific event resource before releasing any payload. Events whose underlying resource is no longer readable are discarded; this does not remove the subscription to other events from that repository. Core then rechecks the connection revision, squad assignment, and declared interest. Events enter the same typed integration outputs used by polling; existing flow subscriptions select recipients, triggers can create work, and native squad routing handles assignments, mentions, and review requests. Relay events do not run legacy instance-wide webhook shell rules. Direct tenant webhooks still run them for non-feedback events such as `push`; GitHub feedback events (comments, reviews, issues, pull requests, workflow runs) no longer run shell or batch rules (see [Author trust and held feedback](#author-trust-and-held-feedback)).

Subscriptions renew every five minutes and expire after 24 hours offline. Encrypted payloads and delivery receipts expire after 72 hours; acknowledged payloads are cleared earlier. A lost acknowledgment retries after a two-minute lease, and output fact keys deduplicate flow consumption. Each connection supports up to 100 exact repositories, with 100 connections per tenant and a tenant budget of 3,600 relay GitHub API requests per hour. Empty queue polls make no GitHub API calls.

Relay deliveries count as live webhook evidence. After Core accepts a pull request, review, review comment, issue comment or issue delivery (live connection at the delivered revision), it records the delivery time for that connection and repository (`github_relay_deliveries`). PR polling then stops for that repository and connection, as it does for a repository with recent verified direct webhooks. Polling resumes automatically from the last relayed delivery once relay deliveries are older than the same seven-day lookback. Issue-event repository watches, completion-ready delivery presentation and Dependabot policy are unchanged.

GitHub does not automatically retry a failed webhook request to Platform. Operators can redeliver from the App's delivery log; provider polling remains the fallback for missed events and Platform downtime. Payloads over 1 MiB are rejected. Self-hosted instances do not consume the managed queue: they use polling or their own signed webhook endpoint.

## Instance updates and GitHub Pages

GitHub Pages uses the same squad connection; the old `DEPLOY_GITHUB_PAGES_TOKEN` is retired. Pages API configuration requires Pages write permission on the app, or a human can configure Pages directly in GitHub. Actions workflows can deploy with their own repository-scoped workflow token.

For privileged local Ficus updates, the updater uses the sole usable GitHub connection. With multiple accounts, set `githubConnectionId` in the update settings API to select one explicitly. It never falls back to the host's `gh auth login` credentials.

## Direct webhook delivery

In **Settings → Integrations → GitHub → Webhook delivery**, copy the webhook
URL and generate or enter a signing secret. Copy the new secret into your own
GitHub App's webhook settings (or a repository webhook), then save it in Ficus.
Use JSON delivery and subscribe to the events your flows consume. Your public
`APP_URL` must point to this instance; path prefixes are included in the displayed
URL. The receiver is `/api/webhooks/github` beneath that public base path.

Signing secrets are encrypted under integration-owned storage, never returned
by the settings API or exposed to squads. You can replace the secret or disable
direct webhooks here without restarting Ficus. Disabled direct delivery does not
disable polling or a managed platform relay.

Existing `GITHUB_WEBHOOK_SECRET` database/environment values are imported on
startup. Once imported, use integration settings for changes and remove the old
environment entry. Rotation and explicit disable survive restarts even if that
old variable remains. Legacy secret APIs no longer expose or modify this setting.
An encryption key must be configured for the import and integration settings.
The Platform's shared-App `GITHUB_APP_WEBHOOK_SECRET` remains a Platform setting,
independent of each instance's optional direct webhook receiver.

## Squad event routing

Under **Squad settings → Integrations → GitHub → Event rules**, choose an event, account, repository/label filters, and action:

- **Notify manager:** send the event to the squad’s manager.
- **Notify new consultant:** start a fresh consultant chat for the event, with the same squad context as a manager chat. Retrying delivery reuses that chat.
- **Create work stream:** save a selected workflow, or the squad default, paused for owner preparation. The event’s repository and issue/PR references are attached automatically; a Git checkout is prepared separately before resume. Existing bound work is reused.
- **Ignore:** take no squad action.

Rules run from top to bottom and the first matching enabled rule applies, so
**Add event rule** inserts the new rule at the top, ahead of the broader
defaults; use **Up**/**Down** to reorder. **Reset to default rules** (click
again to confirm) replaces the list with the built-in defaults in the form;
nothing changes until you save.

A repository filter is an exact `owner/repository`, or a pattern with `*`
(`owner/*`, `owner/svc-*`). Patterns match incoming events directly, and they
also establish polling watches and hosted-relay subscriptions: the pattern is
expanded against the repositories the selected account can see (`GET /user/repos`
under that account, listed once per connection and refreshed every ten minutes
or when the account reconnects), and each match is watched exactly once even
when several rules or squads overlap. Expansion fails closed — a pattern that
matches more than 100 repositories, or whose account is revoked or has no
usable credential and no cached listing, establishes no watches and is
recorded as a `repository_pattern_expansion` integration audit event and a
worker log warning; exact filters on the same account are unaffected.
Repositories that stop being visible or stop matching drop out on the next
discovery cycle.

The **Shared repository scope** is a reusable filter, not an action. A rule with **Use shared repository scope** enabled must match one of those repository entries **and** its own filters. Shared labels apply only to non-comment issue events (assignment, unassignment, and updates) and match any listed label; comments and PR events use only the shared repository restriction. When the checkbox is off, the shared scope is ignored. Blank rule filters add no restriction; rule labels match any listed label on the issue or PR. Shared and per-rule label filters ignore case, as GitHub does: `Bug` matches `bug`. All access still comes from the assigned integration account.

**Account involvement** selects how the event relates to the selected connection:

- **Assigned account or requested reviewer**: for issue assignment/unassignment, the affected person must be that account; for review requests, the account must be requested (team review requests delivered to the connection also match). For other events, use the same assignee/mention check below.
- **Account is assigned or @mentioned**: the account is an assignee on the issue/PR or appears as an @mention in the event text. Events authored by that account or a bot are ignored.
- **Any matching event**: no assignment or mention check. Bot events can match, but comments and reviews authored by the connected account are always ignored. The other filters still apply.

With any account selected, one attached account matching is enough. **Notify manager**, **Notify new consultant**, and **Create work stream** accept optional **Instructions**, included as instructions from the squad’s event rule alongside the external event details. For example, tell the manager to create an engineering workflow for the issue, prepare an isolated worktree, and then start it. Updating instructions affects future events, not previously delivered messages or existing work streams.

**Create work stream** saves the chosen workflow in a queued, paused stream and notifies its owner (the squad manager). No worker agents are spawned and no admission slot is consumed during preparation. The owner reviews the event, attaches a workspace if needed using `ficus workstream update <id> --repository <checkout-path>`, and runs `ficus workstream resume <id>` to start it under the normal concurrency limits. Tasks without a Git workspace can be resumed after review. If the squad has no manager, an operator must prepare and resume the stream. Repository replacement after workflow agents have started remains prohibited.

The first matching enabled rule wins. Move rules up or down to set priority. Deleting every rule disables squad actions for that provider. Events already bound to a work stream still follow its own subscriptions, including pause and wait behavior; squad rules do not override them. Changing rules does not replay already handled events.

If a previously started work stream is parked, subscribed events such as a PR merge are retained for its workers and also sent once to its current owner. The owner can review the event and explicitly resolve any wait whose condition is satisfied. This notice does not approve, finish, resume, or clear waits automatically, and does not start parked workers. Ownership determines the recipient, even when the owner is not the squad manager. Explicit pauses and never-started streams continue holding events. If no owner is available, or the owner is itself part of the parked crew, the delivery history explains the hold rather than substituting the manager.

Ficus's own comments and reviews never start another turn. Ficus writes as the connected GitHub account, so the person who owns that account may also comment as themselves. On issue and pull request comments, GitHub names the app that wrote the comment (`performed_via_github_app`). A comment with no app (the account owner typing on GitHub) is delivered like anyone else's. A comment written through Ficus's app (the default Ficus Integration app, or the instance's own configured app) is suppressed. A comment the connected account wrote through any other GitHub App is also suppressed, because it may be Ficus writing through an app the instance no longer has configured. GitHub gives no app attribution for pull request reviews and review comments, so those are suppressed whenever the connected account wrote them: if your own account is the squad's connection and a work stream must hear your review, leave a conversation comment on the pull request as well. A suppressed event that matches a work stream's subscription is recorded in the stream's delivery history as skipped (`superseded`) with its reason, for example `Skipped: written by Ficus through its GitHub App`; it is never sent. While the author filter has not admitted the content, the history shows only the event kind and resource, not its text.

Existing repository/team routing and saved event triggers appear as editable rules on upgrade. No notification shell scripts are needed. Squad update permission is required to save rules. The CLI/API can also update `metadata.integrationRules.github` or `metadata.integrationRules.linear` on a squad. Each ordered rule has an `id`, `enabled`, `source` (`integration`, `output`, `version`, optional `connectionId`), `filters`, and one of the four `action.type` values: `notify-manager`, `notify-consultant`, `start-workstream`, `ignore`. The start action’s optional `workflow` uses the same preset/inline reference as work-stream creation.

### Agent notification content

GitHub notifications describe the event rather than replaying the parent issue or
PR description on every update. Lifecycle and branch updates include the action,
state, resource link, current head when available, and merge-conflict warning.
An `edited` event explicitly points to the current title and description at that
link, including when a description was cleared; it does not claim to know which
field changed or provide a historical diff. Agents can retrieve full details with
`gh pr view <url>` or `gh issue view <url>` using their squad connection.

Opening, assignment, and review-request events retain their description context
in squads with the author filter OFF. With it ON, assignment and review-request
deliveries are fixed action projections that add the parent's current title and
description only when its author is trusted and provably wrote that text (see
[Author trust and held feedback](#author-trust-and-held-feedback)). Issue
assignments and review requests present that message in full. Pull request
assignments, labels, unassignments and close/reopen use the compact
presentation below in both modes, so they show neither the projection's text
nor the parent's.
Comments (including edits), submitted reviews, review-thread file/line links, and
CI results retain their existing event text and identifiers. Unchanged parent
descriptions are not added to feedback. Existing provider text-size limits still
apply; this policy is not a new blanket truncation limit.

A submitted review whose state is `changes_requested` keeps its review text and
then gets one Ficus-authored sentence, labeled as Ficus guidance rather than
review content. Because this notification is what reaches the agent that owns the
rework (the active flow attempt, or the `changeEventsTo` step at
completion-ready), the reminder lives here once instead of in every delivery
prompt: once the fixes are pushed and ready for re-review, re-request review from
the reviewer, named by their validated GitHub login
(`gh api -X POST repos/<owner>/<repo>/pulls/<number>/requested_reviewers -f 'reviewers[]=<login>'`;
the REST form is used because older gh releases fail `gh pr edit --add-reviewer`
on GitHub's Projects (classic) deprecation without requesting anyone). Requesting
reviewers needs the GitHub App's `Pull requests: write` permission and a user
with write or triage access to the repository. Other review states are shown
unchanged.

Presentation is stateless and shared by worker delivery, parked-owner notices,
manager/consultant and legacy fallback notices, and event-created work. It does
not depend on a recipient having seen an earlier event. The original normalized
fact and provider evidence remain unchanged, as do rule matching (including
mentions), Event reference blocks, subscriptions, delivery receipts, and waits.
Retained facts use the compact presentation when an inbox message is first
created; already-created inbox messages and existing work descriptions are not
rewritten.

This policy does not expand event coverage: PR polling currently detects
lifecycle/head transitions and feedback, not description-only edits. The output
adapter admits submitted reviews, not edited or dismissed review events. Webhook
and polling presentation is identical for the same admitted fact. Operator-defined
webhook shell commands no longer run for GitHub feedback events.

### Typed conditions and match preview

**Typed conditions** add an optional `predicates` array to each rule. Conditions are ANDed with one another, the existing per-rule filters and saved legacy equality matches. Shared scope is an additional AND only when enabled. Rules run in their stored array order, not ID order; the first enabled match wins, including `ignore`. Later rules are shown as **shadowed**, not as additional actions.

```json
{
  "id": "review-changes",
  "enabled": true,
  "source": { "integration": "github", "output": "pull_request.reviewed", "version": 1 },
  "filters": { "squadRouting": true, "audience": "any" },
  "predicates": [{ "field": "state", "op": "in", "value": ["changes_requested"] }],
  "action": { "type": "notify-manager" }
}
```

Fields are allowlisted per provider, event and version in the authenticated output catalog (`GET /api/integrations/outputs`, `predicateFields`). GitHub examples include review `state`, CI `workflow`/`state`, numeric issue/PR numbers, label/assignee collections, review-comment `path`/`line`, and `mergeConflict` on PR updates. Linear issue assignment supports `issue.id`, `issue.title`, `teamId` and `assignee`. Only fields actually present in the normalized event can match. Existing subscription `fields` and legacy `match` behavior are unchanged.

To route Dependabot-authored review requests to the manager instead of creating a work stream, place this rule **before** the general review-request rule:

```json
{
  "id": "dependabot-review",
  "enabled": true,
  "source": { "integration": "github", "output": "pull_request.review_requested", "version": 1 },
  "filters": { "squadRouting": true, "audience": "connected-account" },
  "predicates": [{ "field": "pullRequest.author", "op": "eq", "value": "dependabot[bot]" }],
  "action": { "type": "notify-manager" }
}
```

`pullRequest.author` is the PR author's GitHub login, compared case-insensitively, not the event's `actor`. A human requesting review of a Dependabot PR still matches. `pullRequest.authorType` is `User` or `Bot` when GitHub supplies it. These fields appear in the condition selector and match preview. Missing authors remain absent: senders, reviewers, comments, titles, labels and branches never substitute for authorship. CI summaries commonly omit the author; no extra content is fetched to fill it in.

Authorship is routing evidence only; authorization, moderation and content-admission checks still apply. This example sends matching admitted events to the manager. It does **not** batch PRs or enable multi-PR review completion, and adding this capability does not change saved squad rules.

| Field type              | Operators                                                          |
| ----------------------- | ------------------------------------------------------------------ |
| String, number, boolean | `eq`, `neq`, `in`, `exists`                                        |
| Number                  | Also `gt`, `gte`, `lt`, `lte`                                      |
| String array            | `contains`, `not-contains` (shown as "does not contain"), `exists` |

- `in` takes a nonempty array of the field's scalar type; `contains` and `not-contains` take one string and check for an **exact member**, not a substring: `contains` matches when some member equals it, `not-contains` when none does. No regular expressions, expression trees, coercion or arbitrary payload traversal.
- All comparisons, **including `neq` and `not-contains`**, fail for absent/null values. `exists: true` checks non-null presence; `exists: false` checks missing or null. Empty strings, false, zero and empty arrays are present; an empty array never satisfies `contains` and always satisfies `not-contains`. GitHub issue and pull request events without labels carry an empty `labels` array, so `{ "field": "labels", "op": "not-contains", "value": "blocked" }` skips events labeled `blocked` in any casing, such as `Blocked`. A missing or null collection fails `not-contains`, so the rule does not fire when an output omits the field.
- GitHub repository/login fields, assignee collection members, and GitHub and Linear labels compare case-insensitively, on both the event and the saved condition, so existing rules match without changes. GitHub treats label names as unique regardless of case. Review states, workflow names, paths and Linear identifiers are case-sensitive. Only the existing repository-pattern filter interprets `*` as a wildcard; typed equality does not.
- At most 16 conditions per rule, 100 operands per `in`, and 2,000 characters per string. Unsupported fields/operators, wrong operand types, null operands and extra properties are rejected on squad configuration writes. Changing the event in the editor clears incompatible conditions. An omitted or empty conditions list adds no restriction.

#### Decision conditions

A **decision condition** (`"kind": "decision"` in `predicates`) asks a decision model a typed question about the event and matches on its answer — for example, start a work stream only if an issue is a bug report, or notify the manager only if a comment looks urgent. Providers are configured under the **Event rule conditions** decision purpose; Ficus never asks the agent model.

```json
{
  "id": "urgent-comments",
  "source": { "integration": "github", "output": "issue.comment", "version": 1 },
  "filters": { "squadRouting": true, "audience": "any" },
  "predicates": [
    { "field": "actorType", "op": "eq", "value": "User" },
    {
      "kind": "decision",
      "question": { "type": "yesno", "instructions": "The comment reports something urgent, such as an outage." },
      "when": { "type": "yesno", "op": "at-least", "probability": 0.7 },
      "onUnavailable": "no-match"
    }
  ],
  "action": { "type": "notify-manager" }
}
```

- `question` is a decision question: `yesno`, `choice` (with `options`, name → description) or `score` (with ordered `levels`).
- `when` is the answer that matches, in the same condition format as [workflow decision routes](workflows.md) but without `question` (the condition asks only one): `{ "type": "yesno", "op": "at-least" | "at-most", "probability": 0.7 }`, `{ "type": "choice", "equals": "bug", "minConfidence"?: 0.6 }`, or `{ "type": "score", "op": "at-least" | "at-most", "level": "high" }` with a level label. Bounds are inclusive. Omitted, a yes/no condition matches at least 0.5; choice and score questions require it. A refusal never matches.
- `input` (optional) chooses what is sent: by default the event's subject, text (body or comment) and its `issue.title`, `actor`, `actorType` and `labels` where present. `{ "fields": [...] }` replaces those fields (from the same predicate allowlist, at most 8) and `{ "body": false }` drops the text. Text is capped at 6,000 characters, strings at 500 and lists at 50 items. Event content is sent only as the decision's data, never in the question.
- `onUnavailable` (`no-match` by default, or `match`) applies when no provider is configured or none answers within the routing timeout.
- At most 4 decision conditions per rule. They run last: only when every other check of the rule passes, and never for a rule after the first match. A rule's questions about the same input are asked in one call, and the answer is reused for the rest of that event's routing (for 15 minutes, per Core process), so each event normally costs at most one call per rule. Calls are recorded in the decision log with source `event-rule`, the squad and the rule.
- Rules are evaluated after the webhook is acknowledged and before any database lock is taken, so a slow provider delays only that event's routing, by at most the routing timeout.

**Match preview** runs locally against unsaved rules and shared scope using the same evaluator as live rule selection. Enter a synthetic JSON object with flat field-name keys (for example `{"repository":"owner/repo","issue.number":15,"labels":["bug"]}`). The supported-fields disclosure lists types. Omit absent fields or use null. Select an attached connection if testing an account-specific rule; enter a hypothetical GitHub login and mention checkbox for account-involvement checks. The login is not read from the connection.

The trace explains failed filters, empty/ignored shared scope, disabled rules, self-comment suppression, the selected action, and first-match shadowing. It contains no event values, configured operands or additional instructions. The preview asks no decision model: when a rule has decision conditions, choose whether to assume they match or not. The preview reads no stored events, accepts no raw bodies/credentials, saves nothing and sends nothing. Legacy matches on fields outside the sample allowlist cannot be populated in a synthetic sample.

This is a **rule-selection preview, not a delivery guarantee**. It assumes an authorized normalized event; connection access, provider suppression, existing work-stream subscriptions, paused/waiting work, resource bindings, and deduplication still govern actual dispatch. Changing rules or previewing an event never replays previously handled events.

A squad must have an assigned, usable connection with access to the event resource. Exact repositories in routing or rules declare relay and issue-polling interests. Wildcard patterns filter received webhooks but do not enumerate an account’s repositories. New PR review requests need webhook/relay delivery; polling follows already tracked PRs and issue assignments. Linear currently supplies issue-assignment events. Additional providers can supply their own event adapters while using the same actions.

### Follow an attached issue or pull request

With **Code hosting** enabled, a work stream automatically subscribes to updates for
every resource in its canonical tracked set: the primary delivery PR (`codeHost.changeRequest`),
plus anything recorded in `metadata.tracked[]`. Event-created streams already have the
triggering issue or PR attached. Attach more resources explicitly instead of
hand-writing metadata:

```bash
# Attach the resource an integration event observed (idempotent; the squad
# must own the connection that observed it)
ficus workstream track <ws-id> --event <event-id>

# Attach by explicit reference
ficus workstream track <ws-id> --issue owner/repo#12
ficus workstream track <ws-id> --pr owner/repo#34

# Attach a PR and flag it as an additional delivery pull request — it must
# also be merged before the stream can complete
ficus workstream track <ws-id> --pr owner/repo#35 --delivery

# Attach by resource URL
ficus workstream track <ws-id> --url https://github.com/owner/repo/issues/12
```

`--delivery` is rejected together with `--issue` or `--event` — only a pull
request can be a delivery change request.

A URL merely mentioned in the description, or attached with `create --from-url`,
is reference material only — it is not tracked and receives no updates. Use
`ficus workstream tracked <ws-id>` (alias `links`) to see what a stream tracks, its
source (delivery PR or tracked), whether a tracked PR is flagged for delivery,
its observed merge state, and whether each has an active subscription.
`ficus workstream untrack <ws-id>` removes one (the delivery PR itself
cannot be untracked this way — change `codeHost.changeRequest` instead).

A stale `metadata.github.repo` + `metadata.github.issue` pair — the old way of
following a single issue — is converted automatically at startup into a
`tracked` issue entry and the `github.issue` key is removed; it is never read
afterward, so new work should always use `track`.

Issue events use the same recipient setting and retained-delivery rules as PR events. Active workflows deliver to their configured recipient; parked started workflows can notify their owner while retaining worker delivery; explicit pauses and never-started workflows stay held. Tracked resources may coexist with the delivery PR binding in the same or a different repository; tracking or untracking one never changes another.

An issue closing, or any non-delivery tracked resource's activity, is
information only — it never completes the work stream, clears an open wait, or
bypasses admission and pauses. Only the delivery PR(s)' own merge/completion
evidence, verified live at `ficus workstream finish`, does that — the primary
delivery PR plus any tracked PR flagged `delivery: true` must all be merged.

Comments, review line comments, and submitted reviews authored by the connected GitHub account are recorded but do not notify agents or start work streams. This echo protection applies to Code hosting, explicit workflow subscriptions, and squad rules (including **Any matching event**), and is rechecked before queued delivery. Other accounts' comments still reach linked work streams, including review bots. Assignment, merge, and CI events are unaffected. Legacy instance-level ingress without a connected account cannot identify self-authored events.

Set `github.connectionId` to choose an attached account explicitly. Otherwise the code-host connection, or the original event's connection when it refers to this issue, pins routing; without a pinned connection, normal squad authorization applies. Removing or rebinding the issue invalidates pending delivery. Disabling **Code hosting** disables inferred PR and issue subscriptions; explicit workflow subscriptions remain available. Squad manager rules remain fallbacks and do not override a linked stream's subscription settings.

## Author trust and held feedback

Public GitHub authors can write prose that reaches fully privileged agents. Each
squad therefore has an **author filter** (`squads.github_author_filter`, a column
rather than metadata so generic squad updates cannot change it). Migrations
`0208_github_author_filter` (added OFF, for squads that existed at rollout) and
`0209_github_author_filter_default_on` (ON for new squads) set it. User documentation: `apps/docs/src/content/docs/connect/github.mdx`.

- **OFF** keeps raw routing without author-trust checks, history reads, screening
  or human holds. Freshness is independent of that switch: normalized native
  snapshots are recorded locally before routing and rechecked at final acceptance.
  Unbound undelivered legacy raw prose is withheld even with filtering OFF (see the
  rollout fence below). Known-older raw text is dropped with its audit snapshot retained; newer raw facts
  and their notification formatting stay unchanged. Exact connection authority
  still applies, pre-flow streams still skip bot comments, and GitHub notices are
  delivered one at a time against ordinary acceptance receipts, not batched.
- **ON** gates otherwise-matching feedback (issue and PR comments, reviews,
  inline review comments, issue and PR text) before any agent effect: inbox
  delivery, wake, consultant creation, work creation and trigger runs. This
  covers squad rules, tracked issue/PR subscriptions, workflow subscriptions,
  parked-owner notices, webhook, relay and polling paths, and retries.

**Trust** (`feedback-trust.ts`) is evaluated fresh for each event and never cached as
a derived allowlist. An author is trusted when either:

- **Dynamic:** a Ficus human with a verified personal GitHub link
  (`github_personal_identities`) has effective `squads:update` in THAT squad.
- **Manual:** `github_trusted_authors` holds an entry for the squad. Entries are
  keyed by numeric GitHub account ID and record the login and `User`/`Bot` type
  for display.

Usernames, `author_association` labels and the webhook sender are never
authority. The content author is attributed per item (`feedback-envelope.ts`).
Unknown or unresolvable authors are held, not allowed.

**Editors** (`feedback-edit-history.ts`). A webhook or poll names a comment's,
review's, issue's or PR's author but not everyone who edited it since. When the
observation does not prove the author wrote the current text (a polled review,
a polled comment changed since creation, any `edited` event) and the author is
trusted, capture reads GitHub's edit history (GraphQL `userContentEdits`,
`editor`, and title renames) with one bounded query through the squad's
authorized connection, before any lock. The answer must match the captured
object, repository and author. For a signed webhook or Ficus poll read, the
current text may differ: the complete **current** editor history conservatively
covers the captured older text too. Other sources still require exact text.
History verification establishes authorship, never freshness or permission to
deliver an obsolete revision:

| Edit history                                                                                                                                                           | Result                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Never edited, with matching captured/current text                                                                                                                      | `creation` by the author; delivered if the author is trusted |
| Edited; the author and every editor (plus the signed sender of an `edited` webhook) trusted                                                                            | `verified_edit`; delivered automatically                     |
| Any editor not trusted                                                                                                                                                 | held (`untrusted_editor`)                                    |
| Contradictory different text with empty history, deleted/unidentifiable editor, history over 50 entries, different object, unauthenticated stale text, a refused query | held (`unknown_editor`)                                      |
| GitHub unavailable or the pass's provider budget spent                                                                                                                 | capture retried later, nothing written                       |

The editors are bound into the reviewed hash (`data.editors`), so a decision
applies to exactly that text and that set of editors; a later edit is a new
revision verified again. Final acceptance rechecks every editor's trust.
Trusting an author never vouches for anyone else who edited their text.
Content from untrusted authors is held without any history read.

A later observation of text already captured (same object, author, text and
review state), such as a poll racing a webhook, replays that revision. It never
creates a new held copy of feedback already delivered or held. A newer provider
timestamp on identical text advances the object's freshness watermark without
changing the immutable revision or upgrading its decision. Delayed intermediate
text cannot outrank that watermark.

Capturing a newer version of the same squad/repository/kind/native object closes
older pending versions as `obsolete`, regardless of hold reason, including an
untrusted author or unknown editor. Undelivered older releases are also fenced;
uncompleted canonical flow deliveries become `superseded`. Provider timestamps
order versions when both exist and differ; equal or missing timestamps use capture
sequence. Existing ambiguity holds still apply to the new capture. Out-of-order
captures behind a known newer version are immediately obsolete, even if that newer
version was already delivered. Obsolete rows retain their snapshots and decisions
for audit, leave Pending, and cannot be revived by moderation, screening, replay,
or turning the author filter off. Capture and final acceptance share the authority
lock; removed leases prevent stale release workers from undoing obsolescence.
Previously accepted delivery receipts and `delivered` settlement remain intact,
but are not freshness authority: known-older snapshots cannot materialize again,
pass final acceptance (even with the author filter OFF), or authorize a later
parent quotation. Unfinished canonical work is superseded even for those rows.

OFF observations use the same object/revision ordering and identical-text watermark.
New observations have `decision: historical`, `releaseState: retained`, and
`reason: filter_disabled`: freshness bookkeeping, **not** approval, a delivered
claim, a human hold or an entry in Pending/Releasing. Existing immutable decisions
are preserved on replay. `github_feedback_sources.unfiltered` is server-owned
provenance for the raw path (migration `0234_github_raw_feedback_freshness`, default
false for existing sources), never a transported trust flag. Former filtered
sources and projected status events cannot replay raw, and human denies remain
final. Raw action parent snapshots are normalized independently of actor trust,
including polls; old action facts without that native parent provenance fail
closed. Issue polls retain the authenticated API snapshot `updated_at` separately
from the payload clock restated for the lifecycle occurrence. The snapshot clock
orders its embedded parent text; lifecycle timing and event deduplication stay
unchanged. Sequence fallback applies only to equal or genuinely unknown version
clocks. Partial raw bookkeeping remains eligible for unmatched recovery.
A mode change never turns historical OFF bookkeeping into canonical approval.
Both unfinished raw and canonical flow deliveries become `superseded` when their
tracked version is older; accepted effects and source facts are not rewritten.
Raw OFF capture never invokes the filtered current-text provider witness, including
when provider clocks are equal or absent; a provider outage cannot prevent the
local sequence observation and supersession.

Unaccepted inbox list, page, search, count, single-message and attachment reads
apply the same local freshness fence, not merely a native-binding shape check.
Every raw own/parent observation must still be current; canonical revisions and
their quoted parent text are checked too, even after ON/OFF transitions. These are
pure SQL reads without provider or author-trust I/O or mutations to inbox/audit
snapshots. Already accepted messages and receipts remain readable history.

An agent that posts to GitHub with a squad connection posts as the person who
connected that account. If that person is trusted (linked, or added manually),
the agent's comments are trusted as theirs, including anything the agent quoted
from an untrusted source it read itself. That is the connected person's
accountability, the same as agent-to-agent mail inside Ficus; the filter does
not try to tell a person's comment from their agent's.

**Actions** (`objectKind: 'action'`): issue `assigned`, `unassigned`, `labeled`,
`unlabeled`, `closed`, `reopened`, `locked`, `unlocked`, `milestoned`,
`demilestoned`, `pinned`, `unpinned` and pull request `assigned`, `unassigned`,
`labeled`, `unlabeled`, `review_requested`, `review_request_removed`,
`auto_merge_enabled`, `auto_merge_disabled`, `locked`, `unlocked`,
`milestoned`, `demilestoned`, `enqueued`, `dequeued`
(`GITHUB_ACTION_EVENTS`). Auto-merge actions add only the merge method enum. The authority is the signed webhook sender, attributed
as the creator, so a trusted actor's assignment or review request is delivered
automatically and an untrusted actor's is held. The delivered fact is a fixed
projection: repository, number, action, actor, assignee, requested reviewer or
team, label names, assignee logins and the canonical URL. Each action is its own
object (parent ID plus a digest of action, target and time), so out-of-order
actions are not stale versions of each other.

**Parent text on actions** (`feedback-parent.ts`). A trusted actor's action
does not vouch for the parent's title and body, so by default the projection
omits them. A signed webhook also offers a `parentText` variant: the same
factual message followed by the parent's current title and description, with
the full text in `data.parentContent` next to the author's identity. Capture
selects it, under the trust authority lock and only for a new revision, when
both hold:

- the parent's content author (`issue.user` / `pull_request.user`, by numeric
  account ID; a missing, malformed or login-only identity offers nothing) is
  trusted in the squad now, through `resolveGitHubAuthorTrust`, the same live
  check as comment authors;
- the text is provably theirs. Issue and PR payloads name the creator but not
  who last edited the title or description, and `updated_at` moves on any
  activity. For event delivery, the latest captured revision of the
  parent (`issue`/`pull_request` object, same squad and repository) with exactly
  this title and body decides: an automatic or human-allowed revision attributed
  to its creation by the same account proves it, a pending or denied one refuses
  it. A revision attributed by a verified edit history in which only that
  author edited also proves it. A matching snapshot cannot prove current text
  if a newer parent version is known, even if the snapshot was delivered before.
  Without such a revision, an unchanged payload
  (`created_at` equals `updated_at`) proves it, or an edit history read at
  capture showing only the author's own edits. Otherwise the factual message is
  captured.

The variant is a different reviewed object: its hash covers the parent text,
author, native parent identity and provider clock, so a moderator's approval and
the canonical event's admission bind to the version with the text. Final
acceptance rechecks local parent freshness under the same authority lock as
capture, for automatic, approved and filter-OFF delivery alike. An action queued
before a newer parent capture cannot deliver the old quotation. Equal/missing
clocks use captured revision sequence when the exact quoted text has a known
current revision; otherwise conflicting text at an equal/unknown clock fails
closed. The current revision's identical-text watermark also applies. Legacy
quotations lacking native parent provenance fail closed. Its preview uses the comment caps (24,000 characters,
`notificationTruncated`) and a variant over the 256 KiB review cap is not
offered. A replay matches either candidate hash and never upgrades history.
Final acceptance (`isTrustedGitHubFeedbackContent`) rechecks the parent author's
trust along with the actor's. When only the parent author lost trust and no
agent has received the action (no delivered notice or flow delivery, no trigger
run), release settlement or renewal supersedes it: a new automatic revision
carries exactly the factual message, takes over the original source
associations, and the old one becomes `obsolete` (`parent_trust_revoked`).
A stale or legacy-unbound quotation follows the same automatic-only factual
fallback when its factual actor remains trusted and **no** target has accepted an
effect, including durable queue acceptance before inbox acknowledgement. Its
old immutable envelope becomes obsolete (`parent_content_stale`). A human-approved
or model-screened stale quotation instead returns to Held/Pending with that
reason, **deny-only**: Allow once/Allow and trust are refused, including bulk
approvals and filter-OFF release. Denial resolves it without another approval/release
loop. Its approval is never transferred to a factual-only hash, and the original
decision audit is retained. An already-accepted effect is
never repeated as a replacement. Other trust revocations follow the normal hold
(`trust_revoked`). Polled actions offer no trusted parent-text variant and stay held.

**Raw OFF actions have a separate factual-only recovery path** (`feedback-raw-facts.ts`).
If a bound raw action's parent becomes obsolete while its own action remains current,
Ficus persists an immutable `github-raw-facts:` event with only the normalized action
facts. It does not substitute new parent prose, check author trust, or transfer a
human/model decision. Existing queued effect scopes are retained; trigger receipts
prevent recreating an existing work stream, and its owner setup notice is preserved.
Only still-unaccepted recipients receive the factual variant. Original and replacement
receipts (including acceptance before inbox acknowledgement and native aliases) dedupe
per recipient under the same final authority lock. Accepted messages/receipts and raw
source snapshots are unchanged; retries cannot send the fact twice. The original audit
reason is `github_feedback_obsolete`; the factual variant records
`github_factual_parent_obsolete`. It is OFF-only, not canonical approval after a toggle.
The shared 25-image pass budget still applies: a candidate reserves its source and
factual variant together. If that budget defers replacement, the original flow
intent stays retryable with `github_factual_parent_obsolete_pending`; the old prose
remains fenced until a later bounded pass persists the factual intent. Notification
fanout persists identities rather than loading every original inbox body.

Rule matching and
work-stream bindings still read the source fact, so predicates such as
`requestedReviewer`, `assignee` and `issue.title` keep working. Polled actions
have no signed actor and are held (`unknown_editor`). Issue and PR `edited`
events stay content and follow the edit-history rule above. PR `closed`,
`reopened`, `synchronize` and draft changes are content-free status facts from
webhooks and polls alike.

Personal linking (`routes/github-identity.ts`, `personal-identity.ts`) reuses the
GitHub OAuth/device transport with a separate `github_identity` purpose. It
stores only the verified account ID and login, never assigns a connection or
signing key, and disposes of the token locally without remote revocation. The
provider token may be shared with other consumers of the same OAuth app, so
local disposal is the conservative choice.

**Held events** are captured as immutable revisions (`github_feedback_objects`,
`github_feedback_revisions`, `github_feedback_sources`) bound to a content hash.
They produce no agent effect and no prose in inbox subjects, summaries, history
or alerts. Moderation (`feedback-moderation.ts`, `routes/github-feedback.ts`) is
`allow_once`, `deny` or `allow_trust` on selected revision versions. Bulk
requests of up to 50 are compare-and-set on the decision version and idempotent
per request ID. A stale version returns 409. `allow_trust` adds manual trust
and releases only the selected revisions; other held events stay held. A later
edit creates a new revision that is evaluated again.

**Release** (`feedback-release*.ts`) runs normal output routing when the decision
is made. The approved event reaches the current recipients, which may differ from
the recipients at hold time; hold-time routing is kept for display only. Delivery
is receipt-based and exactly once. It respects pauses, parking and waits, never
approves workflow gates, and ends `obsolete` when nobody should receive it. The
**Releasing** queue shows `retry` and `retained` states. A release that is not
settled backs off exponentially (30 s doubling to one hour), fresh approvals are
claimed before retries, and a release retained ten or more times counts as
failing in the summary so it surfaces on Home and Work. A human may `deny` an
allowed revision that is still releasing; that is the way out of a release that
can no longer reach anyone. Allowing (and allow-and-trust) is refused when no
squad connection can still read the source, because the review window withholds
the body in that state.

Raw GitHub source events that will never route (unauthorized connection,
irrelevant to every stream and rule, or not routable in the squad's mode) are
settled: marked matched with a reason code, exactly as pre-filter routing marked
every considered event, so the durable unmatched queue never re-plans them.
Canonical and status effects keep their own routing record.

Turning the filter OFF (`author-filter-setting.ts`) records a one-time allow by
that human for each held revision with readable content, released the same way.
Held revisions with unavailable content stay pending. Permanently stale parent
quotations (`parent_content_stale`) remain deny-only and are not released by this toggle. Turning it back ON never
re-holds released events.

**Decision-model screening** (`feedback-screen-policy.ts`, `feedback-screening.ts`)
is opt-in per squad: `squads.github_untrusted_handling` is `hold` (default for new
and existing squads) or `screen`, set by `PUT .../github-feedback/untrusted-handling`
with the same human-only authority as the filter. With the filter ON and `screen`,
a new revision held only for `untrusted_author` gets a `github_feedback_screenings`
row in the capture transaction. The screen runs off the webhook path (an
immediate kick plus the worker's `github-feedback-screening` sweep) and calls
`decide('github-firewall', …)` with fixed questions; the feedback (title, body,
path, line, review state, author login) goes only in `state`. It passes only when
`instructs_agent` is below 0.2 and `intent` is `benign` with confidence of at least
0.8; state over 24,000 characters is held without asking. A pass is one
compare-and-set from `pending` at the queued decision version and content hash to
decision `screened` (`releaseState: ready`, reason `decision_model_allowed`, no
`decided_by_user_id`), which the release worker delivers exactly like
`allow_once`; no trust is added. Every other outcome (unsafe, uncertain,
`unavailable`, `unconfigured`, `too_long`, or `skipped` because a human decided
first, the content changed or the squad switched back to `hold`) leaves the
revision pending and records the verdict for the review window. Like a human allow,
a screen needs current source access (`hasCurrentSourceAccess`): without it the
feedback is neither sent to a model nor released (`source_unavailable`, rechecked
under the lock at release). A lease makes
retries safe. A screen whose model did not answer (`unavailable`, including a thrown
error or a crash) is asked again after a backoff (30 s, then 60 s) within three
attempts in total, then left held as `unavailable`; `unconfigured` is held at once.
A person can deny a `screened` revision while it is still releasing, exactly as
for a human allow. Kicks run at most four screens at once per process; the rest
wait for the sweep. Audit rows use actor `decision-model` and action
`github.feedback.screen`.
`POST .../github-feedback/screen-pending` (`feedback-screen-pending.ts`, human-only,
409 `author_filter_off`/`screening_not_enabled` otherwise) queues screens for
already-held `untrusted_author` revisions, 200 per call (`more` when others
remain). It re-queues a previous screen only when it ended without a verdict
(`unavailable`, `unconfigured`, `skipped`, `source_unavailable`); verdicts (`unsafe`, `uncertain`,
`too_long`) are final for that version, and queued or running screens are left
alone, so repeating the call is a no-op. The summary's `screenable` counts what it
would queue (0 unless the squad screens).

**Human-only authority.** Trust edits, moderation and the filter setting require a
literal enabled human identity with effective `squads:update` in the squad.
Agents are rejected and audited, including delegated user-associated tokens.
`trust-mutation-guard.ts` also serializes the user and role routes (profile,
enable, disable, delete, roles and role assignments). Any change that would
alter a linked user's effective dynamic trust needs that human authority. The
guard compares effective trust before and after, so agents' unrelated role
tools keep working. Generic squad updates reject the filter column, and trust
lives in its own tables, not in squad metadata. Decision and audit rows record
the actual human.

**Status facts** (`feedback-status.ts`) keep flowing while feedback is held:
PR updated, closed and merged, CI completed and Dependabot alert updates. They
are rendered from an allowlist of numeric and state fields with no titles,
descriptions, workflow names or log text. Dependabot stays webhook-only.

**Managed reads** honor the same decisions. Memory indexing projects GitHub
threads with held or denied items replaced by placeholders (`managed-content.ts`).
Search, outline and backlinks withhold documents without provenance in ON
squads. `resolveEventTrackedResource` refuses held events. Activity drops issue
titles. Legacy YAML shell and batch handlers for feedback events are retired.

**Native issue-poll identity** (`issue-event-poller.ts`): only a poll with new
eligible issue events obtains repository metadata using the same assigned credential.
The returned positive native ID and case-insensitive `full_name` must match before
any event is emitted. Verified IDs (including an in-flight lookup) are cached per
repository for the poller's lifetime, not used as authorization: every event feed
still uses its assigned credential. The initial identity request consumes a poll
reservation/budget unit; cached use adds no request. Baselines, unchanged reads and
pages without new eligible events do not fetch identity. Lookup/validation/budget
failures log a content-free reason, emit nothing and leave the cursor unchanged.
This enriches newly polled events only, never rebinds or replays legacy messages.

**Rollout fence** (`feedback-upgrade.ts`): undelivered legacy GitHub prose without
native object/version provenance is hidden from list, search, count, single and
attachment reads, and final acceptance refuses it **in every mode, including OFF**.
This ends the old OFF rollout expectation for unbound undelivered messages; turning
filtering off cannot restore them. This also includes **pre-upgrade queued OFF
`review_requested`, `assigned`, and `labeled` raw notifications with native provenance
for the action itself but no `rawParent` binding for their embedded issue/PR title or
body**. Those in-flight notices will not be delivered after upgrade, and cannot use
the new factual recovery path without that original parent provenance. Native-bound raw OFF routing remains unchanged
and never adds author-trust checks. No identity/version is guessed, no source is
backfilled and nothing is replayed. The immutable event/inbox rows remain available
for audit; preparation/renewal records `github_freshness_unbound` on the source event
so an operator can distinguish missing freshness provenance from an author hold.
Already delivered messages and accepted receipts (including queue acceptance before
inbox acknowledgement) remain intact and readable as history, never re-sent. Other
providers and server-owned content-free status projections are unaffected. ON also
keeps otherwise-bound unaccepted GitHub prose behind its normal final admission gate.

**Limits and residual risk.** Revisions and decisions are kept with no retention
sweep yet, like the raw output events they reference. Agents keep their
unrestricted tools: direct `gh` or API fetches and repository content can still
carry untrusted text. The filter governs what Ficus delivers and indexes; it is
not prompt-injection immunity.

## Dependabot dependency-security webhooks

**Squad settings → Integrations → GitHub → Event rules → Dependabot alert**
uses the existing actions, account selector, enabled checkbox, repository scope
and typed conditions. The inherited default is enabled and notifies the manager
for **high or critical, open** alerts. It never starts a consultant by default. Low/medium
webhook events are still accepted; change the severity condition to route them.
Explicit saved rule arrays are preserved: add the Dependabot rule yourself if
that squad already has saved rules. An explicit empty array disables defaults.

Conditions include `severity`, `state`, `action`, `repositoryId`, alert number,
GHSA advisory, package, ecosystem, manifest, affected range and first patched
version. Native actions are `created`, `reopened`, `reintroduced`,
`auto_reopened`, `fixed`, `dismissed`, `auto_dismissed`, and
`assignees_changed`. Shared issue label filters do not apply to security alerts.

Webhook intake requires a GitHub App's **Dependabot alerts: read-only** repository
permission, an installation on the selected repositories, and a connected
user who can read their security alerts. For direct delivery, subscribe the
App/repository webhook to **`dependabot_alert`** and configure the existing
signed webhook receiver. Account repository visibility alone is insufficient.
Ficus checks the exact alert under the squad's connection before accepting
private security details. It does not route every installation alert to every
squad: declare a shared repository scope or per-rule repository filter.

Dependabot intake is **webhook-only**. Enabling a rule, assigning an account,
subscribing to an alert, or tracking an alert does not list existing alerts or
schedule polling. There is no automatic backfill, daily reconciliation, or
missed-delivery recovery: existing alerts and missed webhooks are intentionally
not discovered. Retired polling cursors and dispatch records remain inert;
pending API observations cannot route new work or notifications. A later real
webhook can refine historical evidence under the same identity without repeating
already handled notifications. Existing inbox history is not changed.

Permission failures, unavailable accounts, rate limits, and other intake errors
do not create manager health/housekeeping messages or wakeups. Failed exact-alert
authorization remains fail-closed; it never reports zero vulnerabilities or
releases private alert details. Actual authorized webhook events continue to
follow the configured rules (manager notification by default).

Webhook replays use immutable repository ID + alert number +
snapshot timestamp/state, within connection/squad authority. Renames/transfers
retain alert identity; update repository routing names when needed. A later
reopen remains distinct from an earlier open snapshot. Notices include a
stable same-package/advisory grouping key across manifests for consolidated
triage. Workflow-created streams and event references track a typed
`dependabot_alert` resource, never a delivery PR. Use the notification's
`--from-event` / `workstream track --event` commands, or an alert URL with
`workstream track --url`; do not hand-write GitHub metadata.

**Create work stream** uses normal workflow selection and owner preparation /
admission. It creates remediation work only for open alerts, not fixed,
dismissed or assignment-only events, and reuses existing resource receipts.
Fixed/dismissed updates can inform tracked work but never complete it, approve
a merge, or prove acceptance criteria. Webhook intake does not dismiss alerts,
upgrade dependencies, change security settings, merge, or deploy anything.

Managed shared-App delivery additionally requires Platform support for
`dependabot_alert` ingress and exact alert-resource authorization, plus the
operator's App permission/subscription setup. Do not assume managed relay
coverage until both are verified. Direct signed webhooks operate independently
of managed relay support.

References: [GitHub Dependabot webhook](https://docs.github.com/en/webhooks/webhook-events-and-payloads#dependabot_alert)
and [REST exact-alert authorization](https://docs.github.com/en/rest/dependabot/alerts#get-a-dependabot-alert).

## Reviewed Dependabot version-bump repairs

Automatic repair work is **off by default**. This is separate from Dependabot
security alerts. A webhook or CI event cannot create a repair on its own. The
active reviewer in the `dependabot-batch-review` preset can report one confirmed
repository-change blocker after publishing a factual GitHub review on that PR's
exact head. The report grants no GitHub approval, rerun, merge, close, branch
push, or release authority.

### Set up an opted-in repository

1. Deploy Core and the CLI with this feature and the database migration. Keep
   the policy unset until the repository owner has authorized the exact scope.
2. Confirm the squad's current default GitHub connection under **Integrations**
   or with `ficus integration list --squad SQUAD_ID --provider github`. The
   account must be authorized for the repository and must be the account that
   posts the batch's reviews. Core verifies its numeric GitHub user ID.
3. Confirm the checkout is at the configured workspace-relative path. `origin`
   must resolve to exactly one GitHub HTTPS fetch URL and one GitHub push URL,
   both for that repository. Fetch must use the selected connection. The repair
   branches from the freshly fetched, reviewed remote base SHA, never a local
   fallback. Reconcile prior manual adoptions before enabling: track the
   original bot PR on each adoption (without `--delivery`), or add its canonical
   PR URL as a source. Leave the separate delivery PR binding intact.
4. Inspect `ficus --json workflow get dependabot-batch-review` and
   `ficus --json workflow get reviewed-coding`. Use their `revision` values.
   Both presets must be enabled and match their shipped definition; custom
   copies and inline lookalikes do not qualify. An updated preset needs a
   deliberate policy revision and a fresh batch.
5. Set [`FICUS_DEPENDABOT_REPAIR_POLICIES`](configuration.md#integration-credentials-and-optional-services) in Core's
   environment. For initial Ficus setup, map **only** the authorized Ficus squad
   and its verified GitHub connection to `ficushq/ficus` (repository ID
   `1365257444`), `main`, and checkout `ficus-main`. Other repositories listed
   in GitHub routing are not opted in. This example enables the two Ficus static
   proofs and leaves CI evidence off until a workflow is audited:

   ```json
   [
     {
       "squadId": "<Ficus squad UUID>",
       "connectionId": "<default Ficus GitHub connection UUID>",
       "repositoryId": 1365257444,
       "repository": "ficushq/ficus",
       "base": "main",
       "checkout": "ficus-main",
       "batchRevision": "<dependabot-batch-review revision>",
       "repairRevision": "<reviewed-coding revision>",
       "ci": [],
       "ficusPins": true
     }
   ]
   ```

   To accept CI evidence, add explicitly audited entries under `ci`. Each entry
   has the numeric GitHub workflow `id`, workflow file `path`, its Git blob OID
   `blobSha`, `checkout` (`head` or `merge`), exact job `job` and exact failing
   repository validation `step`. Use the Actions workflow API for the ID and
   `git rev-parse MAIN_SHA:.github/workflows/ci.yml` for the reviewed workflow
   blob. Audit that the job checks out the specified basis and that the named
   step actually validates the repository. Do not select startup, checkout,
   cache, registry/network, billing, permission or cleanup steps. A workflow
   change needs a new audit and pin. `merge` only accepts a synthetic merge
   whose parents are the reviewed base and head and whose tree equals the
   reviewed head's tree. Missing run-to-PR association, newer run or attempt,
   unknown checkout basis, and incomplete or infrastructure-only results
   are ordinary review cases, not automatic repairs.

6. Keep the existing `pull_request.review_requested` **Notify manager** rule.
   For the opted-in repository the manager creates a single non-coding batch
   with `ficus workstream create "Review Dependabot updates for ficushq/ficus" --squad SQUAD_ID --workflow dependabot-batch-review --from-event EVENT_ID`.
   Attach each subsequent admitted Dependabot review request to the same batch
   using `ficus workstream track BATCH_ID --event EVENT_ID`. The manager still
   handles other review requests normally and decides any standing green-PR
   authority separately. There is no backfill or change to the author filter.
7. Have the active reviewer start with the
   [dry-run command](cli/workstream-commands.md#report-a-dependabot-blocker).
   The dry run checks the same reporter, origin, provider evidence, workflow and
   existing associations. It makes no repair, worktree, GitHub write, or inbox
   notice. It does not fetch Git or guarantee later provisioning or admission.
   The [recorded fixture](dependabot-repair-dry-run.md) exercises this route
   without GitHub or live work streams.

### What happens after a report

| Evidence or state                                                                                       | Result                                                                                                         |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Fresh, corroborated deterministic blocker; no linked repair/adoption                                    | `created` (`would-create` in a dry run). A full squad queues it normally.                                      |
| Current head already bound, or a manual adoption/prerequisite is already in flight                      | `existing`; no additional work or notice.                                                                      |
| Same source, distinct freshly reviewed head on an eligible live repair                                  | `refreshed` (`would-refresh` in a dry run). At most two updates; no branch, base, attempt or review reset.     |
| A reverted head, same head with a new base, paused repair, exhausted refresh limit, or checkout refusal | `skipped` / `needs-owner`. Leave the ordinary batch verdict intact.                                            |
| Completed, canceled or deleted managed repair                                                           | `skipped` / `terminal`; no automatic reopen or replacement.                                                    |
| Ambiguous related work                                                                                  | `skipped` / `ambiguous-adoption`; reconcile the linked candidate.                                              |
| Closed, merged, moved, untracked, uncorroborated or unverified source                                   | `skipped`; review again only if the source remains relevant. `provider-unavailable` means defer, not rerun CI. |

The optional Ficus proofs compare immutable base and head blobs: `ficus-ntn-pin`
checks the resolved Core `ntn` development dependency and integrity against the
shipped Notion setup pin. `ficus-pi-patch` checks a bumped Pi version against a
retained manifest patch binding and unchanged patch bytes, even when Bun has
removed the now-unused old patch entry from the head lock. Neither runs a repository command or depends on which
updater has already landed. If the invariant cannot be demonstrated in the
supported format, defer to ordinary review or a configured CI job.

The original PR is stored as an evidence-only link. The latest source facts
appear in new assignments and as `dependabotRepair` in
`ficus --json workstream get REPAIR_ID`. A refresh does not start queued work or
change the managed base. Repairs use their own managed branch and independently
reviewed delivery PR, with fresh exact-head full applicable CI and normal GitHub
protection. Finish verifies both PR repositories against the pinned repository
on the verified GitHub connection; matching branch names on a fork do not count. Recheck the original before work and
delivery; a changed source is not authority to work on the new version. Report a
**prerequisite** separately from **equivalent adoption**. Only the latter claims
the entire intended bump and its guards are included, and the owner still
reconciles the original PR. Remove the mapping (or unset the setting) to disable
new reports. Existing records, ordinary batch reviews, and already-created repair
work remain intact.
