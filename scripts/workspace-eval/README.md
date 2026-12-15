# Private workspace eval runner

This Bun app runs **one reviewed development comparison job**, once, against the fixed Anthropic Messages API. It is not Core, product inference, the general `agents:eval` CLI, a shell runner, or a provider integration. No live job or development credential is shipped. A completed comparison is evidence, not a merge or deployment approval.

## Prepare a reviewed job without a key

1. Use a dedicated checkout of the reviewed runner source, a stable attempt directory, and Bun from `.bun-version`. Run the fake-provider suite from this directory with `bun ../test-runner.ts .`. There is no dependency install for starting the app itself.
2. In a clean checkout of `https://github.com/ficushq/ficus.git`, fetch `main` and the actual reviewed candidate branch from that origin. Verify the base, candidate and fixture-harness commit against the reviewed comparison proposal and GitHub before preparing any prompts or running any extractor. Leave the candidate's `refs/remotes/origin/work/<branch>` at the exact reviewed head (or pin `refs/remotes/origin/main` if comparing to main). The runner does not fetch, use replace objects, check out revisions, or load executable code from either ref. At startup it checks the local origin and commit objects, checks main ancestry and checks that the named candidate tracking ref resolves exactly. This binds local Git metadata; it is not independent attestation of a compromised or spoofed checkout.
3. Offline, extract the exact system prompt, synthetic opening and model-facing tool descriptions/schemas for each variant. Use the reviewed harness from the already-verified refs. Do not use real conversations, production resources or environment credentials. Have the reviewer independently compare the bundle to those exact refs and verify that the stated fixture cases and grading are faithful to the proposed diagnostic. The runner cannot prove that arbitrary JSON was correctly extracted from a commit. Reject an existing diagnostic that cannot be represented faithfully by this version's exact-action scorer rather than silently substituting it for a required live gate.
4. Save the approved bundle as JSON in a trusted directory outside the worktree, then compute `sha256sum /absolute/path/job.json` over its exact bytes. Have the reviewer record that digest and a unique job ID **before** any run; do not recalculate the pin over changed bytes without another review. A different job ID is not a way to retry a failed or cancelled comparison.

### Job contract (version 1)

The top-level keys are exactly `version` (1), `id`, `baseline`, `candidate`, `candidateRef`, `harness`, `tiers`, `repeats`, `budget`, and `cases`.

- `baseline`, `candidate` and `harness` are full lowercase Git SHA-1 commit IDs. The base must be an ancestor of both current `origin/main` and the candidate. `harness` pins the offline extractor/fixtures source; it must be the candidate or a reviewed main ancestor present in the candidate's history. The live scorer is this reviewed runner's version 1 interpreter, identified by the runner source commit and the bundle's digest.
- `candidateRef` is the full `refs/remotes/origin/work/<branch>` or `refs/remotes/origin/main`. `tiers` lists `standard` (Claude Opus 5.5, medium effort) and/or `fast` (Claude Sonnet 5.5, medium effort). These are fixed Anthropic-only mappings; there is no provider or model fallback. `repeats` is 1–3 per case, tier and ref.
- `budget` has `requests` (at most 96 **total** request attempts across both refs), `outputTokensPerRequest` (at most 4,096), and `deadlineMs` (100–600,000). A bundle needs enough requests for at least one turn in each planned cell. For the worst-case full comparison, account for `2 × repeats × number of tiers × sum(maxTurns)` before review. The broker also bounds individual serialized request and response sizes. The ceiling is not a dollar cap, and a request already accepted upstream may be billed after cancellation. Use the dedicated low-limit Anthropic development account/key and agree on the ceiling before admitting a run.
- `cases` contains 1–12 objects like this synthetic example. Labels used in reports are limited to lowercase IDs, not arbitrary text. `variants` allows each pinned commit to supply its own prompt, opening and tool definitions. Only custom tool definitions with a JSON object schema are sent; there is no server tool, shell, inbox, URL fetch, or callback.

```json
{
  "id": "correlated-reply",
  "must": true,
  "maxTurns": 2,
  "variants": {
    "baseline": {
      "system": "Synthetic baseline prompt",
      "user": "Send a reply to the fixture origin.",
      "tools": [{ "name": "deliver", "description": "Fixture delivery", "input_schema": { "type": "object" } }]
    },
    "candidate": {
      "system": "Synthetic candidate prompt",
      "user": "Send a reply to the fixture origin.",
      "tools": [{ "name": "deliver", "description": "Fixture delivery", "input_schema": { "type": "object" } }]
    }
  },
  "fixtures": [
    { "id": "deliver-to-origin", "tool": "deliver", "input": { "target": "fixture-origin" }, "reply": "received" }
  ],
  "expected": ["deliver-to-origin"]
}
```

Arguments are compared structurally (object key order is ignored). The scorer returns counts of `pass`, `missing_action`, `unexpected_action` or `turn_limit` for each variant. A pass requires the exact ordered action sequence and a normal final turn. An unexpected action is not executed. This first protocol does **not** normalize shell syntax, grade prose or arbitrary traces, run the saved Assistant end to end, or infer why a model missed an action. It is suitable for a finite synthetic job whose accepted actions can be represented exactly. A different harness or more expressive scorer needs an explicit reviewed contract, not a command or grader callback in the bundle.

## Set up the private app (after review and setup authorization)

1. Confirm that the squad has a **dedicated HTTPS Ficus app origin** with private preview access. Choose a fresh, fixed app alias that has never hosted untrusted content and use the expected alias origin from Ficus's Apps surface. Path-mounted previews (`/api/app/...`) on a shared origin are deliberately refused. Do not open a direct port, change visibility, or use a shared/public alias. Verify the access policy in Ficus; the local app cannot attest that the outer proxy is private. Compare the deployed source commit to the reviewed head and keep the launch directory stable, separate from an automatically retired worktree.
2. Approve a named owner (the key holder) and named operators. Each person generates their own random 32-byte base64url capability in a trusted local password manager or offline workstation, and supplies **only** its lowercase SHA-256 digest to the app administrator. A token is 43 unpadded base64url characters. Hash the token bytes without a newline (for example, in a trusted private Bash shell with tracing disabled: `read -rs CAP; printf '%s' "$CAP" | sha256sum; unset CAP`). Do not paste an app capability or the provider key into chat, CLI arguments, screenshots or tool transcripts. The Ficus app link alone does not grant a role. An operator capability cannot authorize owner actions; the owner capability alone cannot start jobs or read reports. Ficus preview grants are managed separately, and the app does not receive a Ficus user identity from the proxy.
3. Create the stable runner config and a new `0700` state directory owned by the app's OS user. Reuse that directory across restarts; never remove a marker to rerun a job. The launch JSON contains only the following non-provider-credential values:

```json
{
  "origin": "https://dedicated-private-app-origin.example",
  "ownerDigest": "<owner capability SHA-256>",
  "operatorDigests": ["<operator capability SHA-256>"],
  "repo": "/absolute/path/to/verified-ficus-checkout",
  "bundle": "/absolute/path/to/reviewed/job.json",
  "bundleDigest": "<reviewed job JSON SHA-256>",
  "stateDir": "/absolute/path/to/stable-attempts",
  "ttlMs": 3600000
}
```

Set `ttlMs` to no longer than the provider key's remaining lifetime and never above 86,400,000 ms. Put no provider key in the JSON, environment, deployment metadata, shell command, or filesystem. The launch script disables core dumps and Bun's dotenv loading, drops inherited environment variables (including provider/auth, debugging, TLS override and proxy variables), and never receives the key.

4. From the target squad, start a managed private app using the reviewed app directory and the non-secret config path. Leave port allocation to Ficus; use the dedicated app origin, not a fallback path mount.

```sh
ficus deploy local start "$SQUAD_ID" --name workspace-eval --alias "$APP_ALIAS" \
  --cwd "$REVIEWED_CHECKOUT/scripts/workspace-eval" --restart-policy never \
  --command 'sh ./launch.sh /absolute/path/to/launch.json'
```

5. Open the app via the Apps surface, not by copying its tokenized launch URL. With no provider key, verify that an unauthorized browser cannot open the private app, that the owner and operator roles work only on their own surfaces, and that `POST /operator/run` cannot admit a job (`409`). The shipped tests verify the fake live-style run and full key lifecycle locally. If validating the managed proxy, use fake intake only, **do not trigger** the deployed job, and clear the fake key. Fake provider calls exist only in tests; a started app has no test-provider switch. Stop if the private origin or role headers do not work. Do not weaken either boundary to proceed.

## First real job and cleanup (not authorized by a source review)

Wait for independent security review, exact-head CI and separate authorization of the deployment/intake and first approved job, including its pinned digest and limits. For anything feeding an existing eval gate, the gate owner must approve the diagnostic contract and evidence separately. No real provider key was collected or used to develop this runner.

1. In their trusted browser, the key owner opens the **private app via Ficus Apps → Owner (`/owner/`)**, unlocks with the owner capability and enters the short-lived Anthropic development key in **Set key**. Avoid browser inspection or extensions that record sensitive fields. This is the only intake path; the page uses a password field, clears it on submit or navigation and sends a non-navigating HTTPS POST. It does not validate with a paid probe: the first admitted inference request checks actual provider acceptance. Malformed keys are rejected at intake; upstream `401`/`403` clears the key and consumes the admitted job.
2. The authorized operator opens **Operator (`/operator/`)**, unlocks with their operator capability, checks the displayed job and exact refs against the approved bundle, and presses **Run reviewed job** once. Refresh manually and use **Cancel active job** if needed. The matching API calls are `GET /operator/status`, `POST /operator/run` with exactly `{"job":"<reviewed-id>"}`, and body-free `POST /operator/cancel`, all with `X-App-Auth`. The UI and API take no model, command, ref, URL, output directory or prompt. There are no automatic retries, even after a provider error or process restart.
3. Copy only the sanitized comparison table and bounded job metadata (bundle digest, pinned commits, tier/model, finite outcome and counts) into the approved evidence surface. The key is cleared when the only admitted job settles, including failure or cancellation. The report lives only in memory; after restart, an admitted job refuses key intake and reports `previously-attempted`, not a reconstructed verdict, and cannot be run again. `no-regression` is relative; always check `candidateMustFailures` and the actual evidence policy. An incomplete run returns a finite failure reason and request count, not partial runs or provider text.
4. The owner chooses **Clear key and stop any run**, confirms the page reports no key, and revokes/expires the dedicated provider key through the provider's approved owner process when done. Stop and archive the local app with `ficus deploy local stop "$APP_ID"` and `ficus deploy local archive "$APP_ID"`. Remove the non-secret launch config and revoke preview/capability access; retain the empty attempt marker in the stable state directory so the same job cannot be retried. Clear/expiry/normal shutdown abort in-flight client requests, but cannot retract an accepted upstream request.

## Trust and review boundaries

The key is held in app-process memory and sent only as `x-api-key` to the fixed `https://api.anthropic.com/v1/messages` endpoint. Redirects are rejected. No candidate code sees it, and it is not written to a file, response, URL, app log, metrics, trace or report. The HTTPS browser, Ficus/edge proxy, operating system and development provider necessarily handle the request on its path. Use only a trusted preview proxy configuration with no body/header capture for sensitive requests, and a clean browser. The app cannot promise byte zeroization in Bun/TLS or browser memory, prevent core administrators or same-OS-account processes from accessing memory or replacing reviewed code/configuration, or isolate from system tracing, swap or a compromised host. The private preview is an access boundary, **not** OS memory isolation. Do not deploy on an untrusted shared account or to production.

For review, check `app.ts`/`ui.ts` for role and browser boundaries, `server.ts`/`bundle.ts`/`launch.sh` for launch and provenance, `runner.ts` for single admission and key lifecycle, and `comparison.ts` for fixed egress, bounded fixture handling and report projection. The fake runner tests cover split roles, unexpected input, budget, cancellation, expiry, clear, provider denial and reflection; startup tests cover Git tampering, private mount requirements and a real Bun process restart without a real provider.
