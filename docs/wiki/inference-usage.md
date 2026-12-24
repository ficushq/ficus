# Inference usage and spend

Every model call Ficus makes on the server is recorded in one ledger, written through one helper. Settings → Spend reads it.

- Code: `apps/core/src/services/inference-usage/` (ledger, pricing, billing, subscriptions, queries, retention, backfill), `apps/core/src/routes/spend.ts`, `apps/web/src/components/settings/spend/`.
- Shared types, the feature registry and the price tables: `packages/shared/src/inference-usage.ts`.

## Recording a feature's cost

One call, after the provider answers:

```ts
import { recordInferenceUsage } from '../services/inference-usage'

recordInferenceUsage({
  feature: 'my-feature', // an id from INFERENCE_FEATURES
  provider: 'openai',
  model: 'gpt-x',
  accountId: 'openai-services', // the provider account, when known
  tokens: { input, output, cacheRead, cacheWrite, cacheWrite1h },
  attribution: { squadId, agentId, workStreamId, userId },
})
```

- It is synchronous and never throws: billing, pricing and the insert happen in the background, and a failed write is logged.
- Add the feature id to `INFERENCE_FEATURES` in `packages/shared/src/inference-usage.ts` so the viewer can name it. Use `<prefix>:<purpose>` for families (`decision:<purpose>`, `lite:<purpose>`).
- Pass `listCostUsd` when you already know the list price (pi's `usage.cost.total`). Otherwise the ledger looks it up: pi's model registry, then `SERVICE_PRICES` for transcription, embeddings and TTS.
- Pass `units: { audioSeconds | characters | images }` for services billed by something other than tokens.
- `cacheWrite1h` is the part of `cacheWrite` written with one-hour retention. Leave it out when the provider does not report it; 0 means none was. See [One-hour cache writes](#one-hour-cache-writes).
- Set `tokensEstimated: true` when the provider did not report usage. The row is then marked as an estimate.
- Tests: `setInferenceUsageSinkForTest(sink)` captures events without a database, and `await flushInferenceUsage()` waits for pending writes.

Features built on an agent session need nothing extra. `AgentSession.create` records every assistant message and every compaction summary. Name the feature and attribution with the `usage` option:

```ts
AgentSession.create({ ..., usage: { feature: 'my-feature', attribution: () => ({ userId }) } })
```

Without it, a session's calls count as `agent-turn` for its `storage.agentId`.

## What is recorded where

| Path                                                   | Feature                               | Where                                                                                                                    |
| ------------------------------------------------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Agent turns (every runner)                             | `agent-turn`                          | Session hook: one row per assistant message, so failover counts against the model that answered                          |
| pi compaction (threshold, overflow, manual `/compact`) | `compaction`                          | Session hook, on `compaction_end`                                                                                        |
| Pre-compaction bakes, fit-fallback summaries           | `precompaction`, `compaction`         | `onSummarized` in `precompaction/baker.ts`. A bake pi later uses is not counted again (its `usage` object is remembered) |
| Decision models                                        | `decision:<purpose>`                  | `decide()` and `recordProviderAnswer` (answered calls). `decision_log` still keeps answers                               |
| Lite tier (`completeWithTier`)                         | `lite:<purpose>`                      | `light-completion-runtime.ts`: one row per candidate that reached a provider                                             |
| AI extract, TTS speech rewrite                         | `ai-extract`, `tts-reformat`          | Session hook                                                                                                             |
| TTS synthesis (Google)                                 | `tts`                                 | `routes/tts.ts`, by characters                                                                                           |
| Transcription (Whisper)                                | `transcription`                       | `routes/transcribe.ts`, by audio seconds (`verbose_json` duration)                                                       |
| Memory embeddings                                      | `embedding:index`, `embedding:search` | `EmbeddingService`                                                                                                       |

Realtime voice is not recorded yet: its usage happens in the browser.

Attribution: agent turns carry the agent, its execution, squad, workflow step (work stream, attempt, step), the dispatching agent and execution for subagents, and the person whose message the agent is working on. Rows have no foreign keys, so spend survives deleting agents, squads and work streams. The viewer shows deleted ones as "Deleted (id)".

Rows for model replies keep pi's `source.stopReason` and, when the provider sent one, its own `source.rawStopReason` (such as `refusal`), never any text.

## One-hour cache writes

Anthropic charges 2x the input price for a prompt-cache write kept for one hour, and 1.25x for the usual five minutes. The ledger keeps the one-hour part, so the two can be priced apart. It is a subset of the cache-write tokens and is never added to a total.

- **Per call**: `inference_usage.cache_write_1h_tokens`. Null means the split is not known: the provider did not report it, or the row predates the column (migration 0304). 0 means it is known that nothing was written for an hour.
- **Per day**: `inference_usage_daily.cache_write_1h_tokens` sums the known parts, and `cache_write_split_tokens` sums the cache writes of the calls whose split is known. The rest, `cache_write_tokens - cache_write_split_tokens`, is unknown, so days rolled up before the split was recorded read as entirely unknown.
- **Reads**: `totals.cacheWrite1hTokens` and `totals.cacheWriteUnsplitTokens` (the unknown part). When the second is above 0, the first is a lower bound and anything priced from it is approximate.
- **Pricing**: when the ledger looks a price up, pi's `calculateCost` prices the one-hour part. An unknown split is priced at the ordinary cache-write rate. Older rows keep the price they were recorded with.

Where the split comes from:

- **pi**: `usage.cacheWrite1h`, from Anthropic-style APIs and Bedrock. Unpatched, pi reports 0 when an Anthropic-style provider sends no split; the pi-ai patch leaves it undefined (`pi-cache-write-split.test.ts`).
- **Claude Code**: `usage.cache_creation` on `message_start` and on the result message. The result message fills a missing split with zeros, so a split that does not add up to the call's cache writes is stored as unknown (`cacheWrite1hFrom` in `claude-code/convert.ts`). Unless told otherwise, Claude Code writes the main conversation's cache for one hour on a Claude subscription within its limits, and for five minutes on an API key.

## Billing and pricing

`billing` says how a call was paid for. It comes from the account that served the call (`billing.ts`):

| Account                                                       | Billing                           | Billed per call | List price kept |
| ------------------------------------------------------------- | --------------------------------- | --------------- | --------------- |
| API key                                                       | `api`                             | list price      | yes             |
| OAuth sign-in (ChatGPT/Codex, Copilot, ...) and Claude Code   | `subscription`                    | $0              | yes             |
| OpenAI-compatible endpoint, a free self-hosted decision model | `self-hosted`                     | $0              | no              |
| No stored account (environment key)                           | `api` when priced, else `unknown` | list price      | yes             |
| Imported from before the ledger (agent turns)                 | `unknown`                         | $0              | yes             |

Agent sessions record the account their requests authenticate with: the account the session's account-scoped credential store has selected for the message's provider. Account rotation and provider failover change that selection, so each turn is billed to the account that answered it.

`cost_nanodollars` is what was billed and `list_cost_nanodollars` is the same call at list price. Claude Code is priced as Anthropic's model of the same name, so its list price is real even though the bridge reports $0.

Model list prices come from Pi's bundled model catalog, which both Pi's `usage.cost.total` and Core's fallback model lookup read. Ficus uses the bundled Gemini 4 Carbon and Gemini 4 Argon post-promotion list prices (4 USD input, 20 USD output, and 0.20 USD cached input per million tokens), with half those rates for OpenRouter batch. OpenRouter's bundled cache-write rate is separate: 0.375 USD per million tokens for both models and their batch entries. Pi 1.9.1 lists Carbon, not Argon, for GitHub Copilot and Radius. If a call has neither a reported cost nor a price in the catalog, the ledger leaves its list price unknown rather than borrowing a price from another model or provider. `catalog-prices.test.ts` guards these behaviors. Vertex prices are for the global endpoint; regional endpoints cost 10% more, which the ledger does not account for. Catalog changes apply to new calls only; recorded rows retain their original prices.

## Subscriptions

A subscription account's calls bill $0. Its monthly fee shows as its own line item in the period's total, so a month's total is what was actually paid.

- **Prices**: `SUBSCRIPTION_PLANS` holds the default monthly prices of well-known Claude and ChatGPT plans. An admin can override the price per account in Settings → Spend. A plan without a list price (Enterprise) needs a price before its fee counts.
- **ChatGPT Pro tiers**: ChatGPT Pro comes in three tiers, named as on OpenAI's Pro tiers help page. Their plan ids are the values of the token's plan claim, so a detected tier needs no mapping:

  | Plan id   | Label           | Default price |
  | --------- | --------------- | ------------- |
  | `prolite` | ChatGPT Pro 100 | $100 a month  |
  | `pro`     | ChatGPT Pro 200 | $200 a month  |
  | `promax`  | ChatGPT Pro 500 | $500 a month  |

  `pro` was the only Pro plan before the tiers existed, and it has always been the $200 one, so accounts stored as `pro` keep their price with no migration. The `prolite` and `promax` mappings follow the Codex CLI's own status labels; OpenAI does not document the claim values.

- **ChatGPT Go and Business seats**: Go and the two ChatGPT Business seat types are priced the same way. Team plans are priced per seat at the monthly-billed rate; an annual Business seat is cheaper ($20 Standard, $100 Premium), so an admin on annual billing sets the price.

  | Claim value                   | Plan id                       | Label                    | Default price |
  | ----------------------------- | ----------------------------- | ------------------------ | ------------- |
  | `go`                          | `go`                          | ChatGPT Go               | $8 a month    |
  | `team`                        | `business`                    | ChatGPT Business         | $25 a seat    |
  | `self_serve_business_prolite` | `self_serve_business_prolite` | ChatGPT Business Premium | $125 a seat   |
  | `business`                    | `enterprise`                  | ChatGPT Enterprise       | none          |

  `team` is a Standard Business seat (the plan was called Team before OpenAI renamed it). A raw `business` claim is not a Business seat: the Codex CLI labels it "Enterprise" and groups it with `ent26` and `enterprise_cbp_*` (`PlanType::is_business_like`), so it maps to `enterprise`, which has no list price and asks an admin for the negotiated one. The Premium seat's id is its claim value, so accounts that signed in with it before it was priced are priced now with no migration. Prices were checked on 2026-11-20 against OpenAI's ChatGPT Go launch post and the ChatGPT Business overview help article; the claim values and names follow the Codex CLI's plan types and status labels.

- **Claim values without a price**: the Codex CLI also knows these `chatgpt_plan_type` values, which the table leaves out. An account on one shows the value as its plan and asks for a price; no fee counts until an admin sets one.
  - `self_serve_business_usage_based`: a legacy Business Codex seat, which has no seat fee and spends workspace credits instead.
  - `ent26`, `enterprise_cbp_automation`, `enterprise_cbp_usage_based` and `hc`: Enterprise workspaces, which have negotiated prices. (A raw `business` claim is also an Enterprise workspace; it maps to `enterprise`, above.)
  - `edu_plus`, `edu_pro`, `sci` and `sci_plus`: Edu and academic research plans, which are sold through institutions. `education` is also an Edu value; it is kept as `education`, so it shows by id too.

- **Detection**: the plan is detected where the provider says. The account shows "Detected" or "Set by you".
  - ChatGPT/Codex: the access token's `https://api.openai.com/auth.chatgpt_plan_type` claim, read when the account signs in and whenever the token refreshes (`team`, a Standard Business seat, maps to `business`, and `business`, an Enterprise workspace, maps to `enterprise`). The claim names the Pro tier (`prolite`, `pro` or `promax`), so the detected tier is used as is. A tier an admin picked is never replaced by a detected one. pi keeps no id_token, but the access token carries the same claim.
  - Accounts stored as `business` before a raw `business` claim meant Enterprise: `team` and `business` were both stored as `business`, so the stored plan cannot tell them apart, but the stored access token can. Every read of the account store re-reads the claim of a Codex account whose detected plan is `business` (`redetectStoredCodexBusinessPlan`). One whose claim is `business` reads as Enterprise and asks for a price at once, without waiting for a token refresh, and the next write of the store saves it. A `team` seat stays `business`. A plan an admin chose and a price an admin set are kept; only the detected plan changes. Past fees follow, because fees are always computed from the account's current price.
  - Claude Code: `subscriptionType` from `claude auth status`. `max` does not say whether it is 5x or 20x, so the admin picks one. Until then no fee is counted.
  - Anthropic OAuth through pi is not stored at all: Claude subscriptions only reach Ficus through Claude Code.
  - Anything else shows "plan unknown". No fee is counted until a plan or price is chosen; nothing is guessed.
- **Fee rule**: for a range `[from, to)` and a monthly price `P`, the fee is the sum over every UTC calendar month the range touches of `P × days(month ∩ range ∩ active) / daysInMonth(month)`. A whole calendar month therefore counts the full fee, and any other range is prorated by day. A partial day counts as a whole day. The active window starts when the account was added (or, for accounts added before that was recorded, at its first subscription call) and ends now, so future days are never charged.
- **Projection**: this month's billed spend so far divided by the share of the month elapsed, plus every priced subscription's full monthly fee.
- **Preview without subscriptions**: the sum of every call's list price, with no fees. It is approximate when some calls have no known price.
- Fees are left out when the view is filtered to a slice of calls that fees cannot be split by (a squad, agent, feature, model or person).
- Deleting a subscription account drops its fee from past totals. Disable the account instead to keep its history.

## Storage, rollups and retention

- `inference_usage` has one row per call.
- `inference_usage_daily` holds daily totals per (feature, provider, model, account, billing, squad, work stream, agent, person). It is kept indefinitely.
- Retention: per-call rows are kept `INFERENCE_USAGE_RETENTION_DAYS` days (180 by default, 1–365; Settings → Spend, needs `settings:write`).
- The worker's hourly job (`services/inference-usage/maintenance.ts`) brings yesterday's and today's rollups up to date, plus any day in the last week that got rows late. It then rolls up and deletes the per-call rows of every day older than the retention window, one day per transaction.
- **Prune watermark** (`INFERENCE_USAGE_PRUNED_BEFORE` in the settings table): the UTC day before which per-call rows have been rolled up and deleted. It moves in the same transaction that seals a day, and only forwards. A day at or after it is rebuilt whole (delete its rollup, insert its totals). Rows that arrive for a day before it (a very long turn, the first backfill) are flushed instead: added to the rollup and deleted together, so they are counted once. Each day is processed under an advisory lock, so concurrent jobs cannot double it.
- **Reading rule**: every spend query reads rollups for days before the watermark and per-call rows from it on, in one snapshot. One day is never read from both. The read boundary follows what pruning actually did, not the retention setting, so raising or lowering retention never hides or double counts history: after a raise, already pruned days stay in their rollups and later days are kept longer.

## Backfill

Usage recorded before the ledger existed is imported once by the worker (`backfill.ts`; progress is kept in the `INFERENCE_USAGE_BACKFILL_STATE` setting, so it resumes after a restart):

- Execution usage deltas. Legacy rows with only cumulative snapshots get their deltas reconstructed in memory, the same way as `bun usage:backfill`; `executions.usage` itself is not changed.
- An agent's session total beyond its executions (for example a manual compaction), for agents with no live ledger rows.
- Every answered `decision_log` row with tokens or a cost.

Backfilled rows have `source.backfilled = true`. Their provider and model are empty when not known.

- Agent turns (from executions and session gaps) have billing `unknown` and bill $0. Which account ran them is not recorded, and their cost is pi's list-price estimate even when a ChatGPT/Codex or Claude Code subscription paid for them, so billing it would charge subscription usage at API prices. The estimate is kept as their list cost, so they still count in the preview without subscriptions and in call and token totals. The viewer labels this billing "Before tracking: billing unknown". Migration `0217_backfilled_agent_turns_unbilled` applied the same rule to rows imported before it, in both the per-call rows and the daily rollups; no row is deleted.
- Decision calls keep the billing their provider gives them (`api`, or `self-hosted` for a free self-hosted model) and bill their recorded cost. Only usage from before the cutoff is imported: the first live ledger row's time, worked out once and saved in the backfill state, so live calls are never imported again. Rows inside the read window have a dedupe key (`exec:<id>`, `agent-gap:<agentId>`, `decision_log:<id>`). Rows for days already pruned are left out on every run after the worker's first (their dedupe keys are gone with the per-call rows, and their days' rollups already count them). Running it again therefore writes nothing new.

To check or re-run by hand: `bun run --filter core usage:ledger-backfill [--squad <uuid> | --agent <uuid>...] [--apply]`. Without `--apply` it is a dry run.

## Token counts and cache hit rate

Settings → Spend has three tabs over the same calls, sharing the period and filters. **Spend** is about cost. [**Compare models**](#compare-models) prices the same usage on other models. **Tokens** shows the token counts by how providers price them, so a different model's or provider's prices can be applied to them. `?section=spend&tab=tokens` links to it.

- **The four counts** never overlap: uncached input (`inputTokens`), cache reads, cache writes and output. Prompt tokens are input + cache read + cache write. The summary's totals, each day of its `series` and every breakdown row carry all four, and `tokens` is their sum.
- **Cache hit rate** = cache read / (input + cache read + cache write). It shows a dash when there are no prompt tokens.
- **Effective list price per million tokens** = list cost / all four counts. It uses the list cost because subscription calls bill $0. It is marked "≈" under the same rule as every other amount (`approximate`: a call had an estimated cost or no known list price), and shows a dash when there are no tokens or no call has a known price. Calls priced by something other than tokens (transcription, TTS) add their list cost but no tokens, so filter to a model or feature for its own price.
- The tab's breakdown asks for `sort=tokens`; the Spend tab keeps the default order by cost.

## Compare models

The third tab (`?section=spend&tab=compare`) reprices the period's recorded calls as if other models had served them. It only reads the ledger: recorded costs never change. The ledger read is `compare.ts`, the arithmetic is `compare-pricing.ts`.

- **Two modes.** "Move everything to one model" (the default) prices every compared call on each chosen target, side by side. It starts with saved custom prices and then the most used models, three in all. "Swap individual models" maps each model in use to its own target or keeps it; kept models count at their recorded list price.
- **What is compared**: language-model calls billed by token, calls with an unknown model included (they are their own row in swaps). Features marked `notLanguageModel` in `INFERENCE_FEATURES` (transcription, text to speech, embeddings) are left out of every row, and the tab lists them with what they cost. Mark a new feature like that when a language model could not serve it.
- **Beside the targets**: what was actually paid for the compared calls, plus the period's subscription fees when the view includes them, and the same usage at its recorded list price.
- **Tokens** stay the same: prompt and output counts never change. At the actual cache hit rate the recorded counts are used as they are. Another rate moves prompt tokens between cache reads and the rest, and the rest keeps the proportion of uncached input to cache writes (and one-hour writes) of all the repriced calls together. The server returns the cost at the actual rate, at 0% and at 100%; the cost is a straight line between them, so the slider needs no request (`spendCompareCostAt`). The low and high figures are 10 points either side of the chosen rate.
- **Catalog prices** are pi's, computed by its `calculateCost`. A cache-write price of 0 means there is no separate charge, so those tokens cost the input price. A cache-read price of 0 on a paid model is read the same way, and the tab says so. A model with no price at all shows "—" until prices are typed in.
- **Long-prompt tiers** depend on each call's prompt, so SQL sorts per-call rows between the targets' thresholds before adding them up, and each group is priced at its own tier. Daily rollups and imported executions (`exec:` and `agent-gap:` rows) are several calls in one row: they get base prices, and the result is approximate if their total passes a threshold (below it, no call in them can have).
- **One-hour cache writes** cost twice the input price on Claude models, whichever provider serves them, and nothing extra elsewhere. Cache writes with an unknown split make a Claude result approximate.
- **Custom prices**: a name and USD per million tokens for uncached input, cache read, cache write and output, for a model the catalog does not have or instead of a catalog model's prices. A blank cache price costs the input price; a typed 0 is free. They are flat: no tiers and no one-hour rate. They are kept per browser and backend in localStorage (`ficus.spendCustomPrices.v1`), and only sent with a comparison.
- **Per month** is the daily average over the days with records in the period, times 365/12. The days run from the period's start, or the ledger's first record if later, to its end, or now if earlier, so today counts only up to now. Less than a day is not projected. Subscriptions add their full monthly price.
- **Limits**: another model would not use the same tokens or turns, and subscription usage limits cannot be worked out from token counts, so the tab compares API prices with current subscription fees.

## API and permission

- `GET /api/spend/summary`: totals (with the [one-hour cache writes](#one-hour-cache-writes)), daily series, subscription line items, projection and retention metadata.
- `GET /api/spend/breakdown?by=<dimension>[&by2=<dimension>][&limit=][&sort=cost|tokens]`: grouped spend, largest first. `sort` is `cost` (billed cost) by default; `tokens` orders by all four token counts together. The order applies before `limit`, so a short list by tokens holds the rows with the most tokens, not the costliest rows re-sorted.
- `GET /api/spend/catalog-prices`: every catalog model with its token prices (null when it has none) and lowest long-prompt threshold.
- `POST /api/spend/compare`: the range's [comparison](#compare-models). The body holds the range and filters below as JSON, plus `scenarios` (at most 12): `{ id, all: target }` or `{ id, swaps: [{ provider, model, target }] }`, where a target is `{ kind: 'catalog', provider, model }` or `{ kind: 'custom', prices }`. It is a read; it is a POST because typed-in prices do not fit a query string.

The summary, breakdown and comparison take `from`/`to` (ISO; the last 30 days by default, at most 400 days) and filters: `squadId`, `workStreamId`, `agentId`, `userId`, `feature`, `provider`, `model`, `accountId` (`provider/id`) and `billing`. An empty filter value matches calls with no value.

All of them need `usage:read`. No default role has it, so only admins (`*`) see spend until it is granted. Existing per-agent and per-work-stream usage displays keep their own permissions and still read `executions.usage`. `GET /api/decisions/spend` (Decision Providers → Features, `provider-auth:read`) now reads the ledger too, including Lite-tier rows.
