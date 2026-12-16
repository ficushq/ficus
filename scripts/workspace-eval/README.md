# Private workspace eval runner

This Bun app is for **one reviewed development comparison, once**. It is not a Core service, a general job runner, product inference, or approval to run a live eval. The endpoint accepts only the allowlisted ID in [`v11-job.json`](v11-job.json). There is no requester-supplied command, directory, ref, scenario, repeat count, model, option, URL, output path or prompt. This tooling is delivered as a private Ficus local app; no pull request or production changes are needed.

## Exact job and report

- Job: `assistant-guidance-full-comparison-v11`. Base: `08096cd6d3bb55c2e2828e2f6c2fbfa2f4f61830` (main on December 16, 2026). Candidate and harness: `e8c787251bdebfa982e81323d6eeff0331e36613`. Revision: `2026-12-16-merged-main-v11`. Do not substitute current main, or advance a moved branch pin without separate review. This replaces the earlier v10 diagnostic, which is no longer admitted; its candidate tracking ref has moved to this pin.
- Scenarios: all 22 the pinned harness lists, three repeats per ref (132 scenario runs), concurrency three, each on its agent type's configured tier exactly as `agents:eval` selects it: `fast` (Claude Sonnet 5.5, medium effort) for the two saved Assistant cases, `standard` (Claude Opus 5.5, medium) for 18, and `deep` (Claude Opus 5.5, high) for two. The broker caps the whole job at 1,332 request attempts (every run reaching its scenario step limit uses exactly that many), 16,000 output tokens per request, fixed request/response byte limits and a three-hour deadline. These are not guarantees about billable cost or an already-accepted upstream request. There is no SDK fallback or automatic retry: the first failed run stops scheduling, and an incomplete cohort produces no table.
- The adapter calls the pinned harness's `selectScenarioTiers`, `runBatch`, `runScenario` and `compareRuns`, not a replacement scorer. The harness assembles the prompts and tool schemas from each exact ref and runs its own synthetic responders, fixtures and graders. The adapter preserves the comparison, not byte-for-byte SDK requests (it sends adaptive thinking with the tier's effort). It writes no raw artifact. `GET /operator/status` exposes the validated schema-1 `comparison` object on success: exact refs, harness revision, tier models, one row per scenario (tier, model, must, base and candidate pass counts, regressed), per-model totals, the no-regression failures, the exit status the CLI would return, the identities of failed runs and a `markdown` rendering whose table is byte-for-byte the pinned `renderComparison`. The broker recounts every run and refuses a comparison that disagrees. Grader reasons are withheld because some quote model-issued commands; there are no prompts, traces, replies or provider errors. A job error returns a finite failure reason and request count, not partial results. The table alone does not clear delivery: the AGENTS.md pass rule and exact-head CI still apply.

## Offline verification before staging

From the **reviewed development worktree**, fetch the reviewed candidate branch and verify its exact pin. These commands read source only; they do not push, change the candidate branch, launch an app or contact a model provider.

```sh
git fetch --no-tags origin main:refs/remotes/origin/main \
  refs/heads/work/6dc949d2-a317-4124-85d9-2de46c860a04:refs/remotes/origin/work/6dc949d2-a317-4124-85d9-2de46c860a04
test "$(git rev-parse refs/remotes/origin/work/6dc949d2-a317-4124-85d9-2de46c860a04)" = \
  'e8c787251bdebfa982e81323d6eeff0331e36613'
bun install --frozen-lockfile --ignore-scripts
bun run typecheck:scripts
(cd scripts/workspace-eval && bun ../test-runner.ts .)
```

The v11 tests require both exact objects, the reviewed tracking refs, matching dependency inputs and the frozen dependencies. When this worktree's lockfile or tracking refs differ from the pins, set `WORKSPACE_EVAL_REPO` to a verified checkout (prepared as described for the `repo` path below) and run the suite from this tree. On a partial clone, materialize the Git blobs with `git archive <full-reviewed-sha> >/dev/null` for each pin before running the suite. This is source preparation, with no provider credential. The offline suite covers Git tampering, role separation, expected input shapes, bad/clear/expired keys, a key lifetime shorter than the deadline, real process restart, IPv4 loopback-only listening and port closure, duplicate admission, the request ceiling under concurrency, deadline, provider-failure and cancellation stops, redaction, the worker's Linux filter and alternate manifests. Over a fake transport it runs all 132 scenario runs through the actual pinned harness on both ref trees, including the worst case where every run uses its full step limit (exactly 1,332 requests), and checks that the table matches the pinned `renderComparison`.

## Stage and verify the private app after independent review

Do not stage from a branch tip or from a retired worktree. The deployment participant records the **reviewed runner source SHA**, manifest SHA-256, app file hashes and exact job pins in the local readiness evidence. Stage an archive of the app's reviewed source files at that commit into a dedicated stable directory outside the automatically retired worktree. Keep the reviewed Git/dependency checkout and the verification attempt directory there as well. Do not copy `.env`, credentials, test logs, raw traces, other repositories, or mutable worktree contents. Use a stable store with the app OS account as owner and mode `0700` for the attempt directory. The archive and launch file are not evidence of deployment; verify the managed app through Ficus.

For example, in the reviewed worktree, with `STAGE` an absolute, new app directory and `RUNNER_SHA` the independently reviewed commit:

```bash
mkdir -m 700 "$STAGE" "$STAGE/source" "$STAGE/verify-attempts"
git archive "$RUNNER_SHA" -- scripts/workspace-eval/{app.ts,bundle.ts,http.ts,isolation.ts,launch.sh,provider.ts,runner.ts,server.ts,ui.ts,v11-contract.ts,v11-job.json,v11-worker.ts,v11.ts,verification.ts,README.md} |
  tar -x -C "$STAGE/source"
app_dir="$STAGE/source/scripts/workspace-eval"
(cd "$app_dir" && sha256sum -- *) > "$STAGE/source-sha256.txt"
```

For the non-secret `repo` path below, use a clean, dedicated Ficus checkout under the stage directory. Fetch the two tracking refs as shown above, check both exact commits against the v11 manifest, then check out the **candidate SHA** detached and install with `bun install --frozen-lockfile --ignore-scripts`. Retain the installed dependencies with the checkout. The app verifies the exact local objects, origin and candidate tracking ref, base/main ancestry and dependency inputs. It makes fresh Git exports of each pinned tree **before** intake, using no-transport Git settings. The worker can use only the staged frozen dependencies; it does not install or fetch anything. If preparation fails because blobs are absent, prepare them from the verified source before launch, not while holding a key. Same-account filesystem integrity is trusted, so do not modify this checkout or the staged app while it runs.

1. Confirm a **dedicated HTTPS Ficus app origin** with private preview access for this squad. Use a fresh alias that has never served untrusted content. The server listens only on `127.0.0.1`, accepts only the configured origin hostname and refuses the shared-origin `/api/app/...` path mount. There is no bind-address setting or wildcard fallback. Do not expose the port directly. Confirm both the proxy's privacy and that it does not capture request bodies or sensitive headers. Stop if a dedicated private origin is unavailable; do not weaken role checks or the mount restriction.
2. Approve a named owner (key holder) and named operators. Each generates a separate random 32-byte base64url capability in a trusted local password manager or offline workstation; the admin receives only its lowercase SHA-256 digest. A capability is 43 unpadded base64url characters. Hash it with no newline (in a private Bash shell with tracing off: `read -rs CAP; printf '%s' "$CAP" | sha256sum; unset CAP`). Do not put a capability or provider key in chat, command arguments, screenshots or tool transcripts. The private Ficus link is an outer access gate, not an app role or a forwarded Ficus identity.
3. Create a launch JSON outside the app tree containing only these non-provider-credential settings. The approved digest is `sha256sum` of the staged **exact bytes** of `v11-job.json`, recorded with the reviewed commit. The runtime additionally compares the contents to its built-in, exact v11 allowlist; a different manifest is refused even if it has a supplied digest.

```json
{
  "origin": "https://dedicated-private-app-origin.example",
  "ownerDigest": "<owner capability SHA-256>",
  "operatorDigests": ["<operator capability SHA-256>"],
  "repo": "/absolute/stage/verified-ficus-checkout",
  "bundle": "/absolute/stage/source/scripts/workspace-eval/v11-job.json",
  "bundleDigest": "<reviewed manifest SHA-256>",
  "stateDir": "/absolute/stage/verify-attempts",
  "ttlMs": 11700000
}
```

4. For the foreground verification, use the reviewed `--verify` profile and a verified unused TCP port. This profile accepts only the literal fake key below and cannot make a real provider request. Keep it separate from a future development launch and its attempt store. An automated rehearsal must run as one bounded foreground wrapper: supervise and reap its own child, use the supported private proxy attachment, and close the owned process and attachment on every exit. For a manual rehearsal, keep an operator-owned foreground terminal open:

```sh
cd "$app_dir"
PORT="$VERIFIED_UNUSED_PORT" FICUS_APP_BASE_PATH=/ \
  sh ./launch.sh /absolute/stage/verify-launch.json --verify
```

In another authorized terminal, confirm the exact owned listener is on `127.0.0.1` only, then register it with the private proxy. The alias must match the dedicated HTTPS origin in the launch JSON. Use the returned deployment ID or the Apps UI, not a copied launch URL.

```sh
ficus deploy local attach "$SQUAD_ID" --name workspace-eval --alias "$APP_ALIAS" \
  --port "$VERIFIED_UNUSED_PORT"
```

Require private visibility for the expected squad and the exact configured HTTPS origin. If the supported proxy cannot reach loopback or does not serve that origin, stop the owned process and stop and archive the attachment. Never switch to a wildcard bind or shared-origin path. An attachment neither supervises nor terminates the foreground runner.

5. Open the app via Apps (never copy its tokenized launch URL). Confirm an unauthorized browser cannot open the private app. A wrong or missing app capability cannot unlock a role. The operator cannot call the owner key endpoint, and the owner alone cannot admit jobs or see the report. Before intake, the reviewed job must not admit. Unlock **Owner (`/owner/`)** and set `sk-ant-fake-workspace-eval-verification-only`; the page should identify verification mode. Unlock **Operator (`/operator/`)**, verify that status says `fake-only` and displays the expected digest and refs, then run once. The scripted provider answers each run with one harmless tool call and a final reply. Refresh the report: expect 264 scripted provider requests, a 22-row comparison table for 132 runs with the pinned refs, revision and tier models, and the `markdown` rendering. Attempting to run again must fail. Confirm the key is cleared when the job settles, and that the empty attempt file and app logs contain no fake key or raw trace. If proxy validation uses tools, do not expose real role capabilities in their arguments; use the authorized operator's trusted browser or separately approved disposable verification credentials. Stop the owned foreground process, wait for it to exit and confirm the port no longer accepts connections. Stop and archive the temporary attachment, then confirm it is no longer available in Apps. Record the private attachment ID, the sanitized results and cleanup before closing. Do not enter a real key in this work.

## First real job (requires a separate decision)

Source review and fake-ready status do not approve real key intake or a model run. Obtain explicit authority for the exact job, key holder, operators, provider account and budget from the responsible owner. Verify the current v11 pins and the evidence contract with the comparison owner (if the candidate head has moved, the job must be repinned and reviewed again). Use a provider key limited to the dedicated development account and workload; the runner cannot distinguish a production key by its syntax.

- After that authorization, prepare a non-verification launch of the same reviewed source with a **separate, stable development attempt directory** and approved capability digests. Use the same operator-owned foreground and private attachment procedure, with no `--verify` flag. Do not remove the live attempt marker or change the job identity to rerun it. Set `ttlMs` no longer than the key's remaining lifetime and never above 24 hours. It must exceed the three-hour job deadline (startup refuses less), with enough margin for the operator to admit the job: admission is refused once the loaded key has less than three hours left, so the key never expires mid-run. The example above allows 15 minutes. The launch script strips inherited credentials, dotenv, debug, TLS override and proxy settings and disables core dumps. Never place the provider key in config, a shell, CLI arguments, instance settings, a source file, or the deployment command.
- The exact intake path is **Ficus Apps → the dedicated private runner → Owner (`/owner/`) → unlock → Set key** in the owner's trusted browser. This uses a password field and non-navigating HTTPS POST, with no URL, form history, storage or readback. The first admitted model request checks actual provider acceptance; the app does not spend on an intake probe. A provider 401/403 consumes the job and the key is cleared.
- The operator uses **Operator (`/operator/`) → unlock → verify pins and approved digest → Run reviewed job** once. The corresponding API is `GET /operator/status`, `POST /operator/run` with exactly `{"job":"assistant-guidance-full-comparison-v11"}`, or body-free `POST /operator/cancel`, all via the authorized private proxy with the operator's `X-App-Auth`. Share only the sanitized completed report. No result is reconstructed after restart: `previously-attempted` refuses both intake and reruns. The app loses the key on clear, expiry, job completion, shutdown and restart.
- On cleanup the owner can choose **Clear key and stop any run**, confirm no key is loaded, and revoke the dedicated provider key via the approved owner process. For a foreground app, stop the owned process in its terminal, wait for it to exit and confirm the port is closed. Use `ficus deploy local stop "$APP_ID"` and `ficus deploy local archive "$APP_ID"` to remove its proxy attachment. A stopped Apps row alone is not sufficient evidence that the app exited. Remove obsolete non-secret config, revoke unnecessary preview/capability access, and retain the empty real attempt marker. Cancellation aborts the client request, not any work the provider already accepted.

## Trust and review boundary

The credential is held in the broker process and sent only to `https://api.anthropic.com/v1/messages` over TLS, with redirects rejected. No candidate code, child shell, tool fixture, output record, error or report receives it. The separate credential-free Bun worker imports only the pinned harness from the verified snapshots. It runs on Linux x64 with `libseccomp.so.2`; startup fails closed when the thread-synchronized filter is unavailable. The worker cannot start a shell or connect to sockets, create network sockets, use Unix datagrams or access other process memory through the blocked interfaces. A pinned Core initialization does bind a Unix stream socket inside the disposable worker home; it does not connect to a real service. The only IPC with the broker is inherited; stdout/stderr are discarded. Tool actions are the harness's fixtures, not operating-system commands. Only the broker can send model requests, and it independently validates the envelope, provider, limits and report. Linux filter and launch assumptions must be checked in the actual delivery environment.

The browser, Ficus/edge proxy, operating system and provider necessarily handle credential bytes on the request path. The same OS account and host/proxy administrators are trusted. This is not filesystem or OS memory isolation against a malicious same-account process or administrator: they can replace monitored code/config, instrument processes, or read memory through other means. There is no hard zeroization promise for JS, TLS, browser, OS swap or ancillary buffers and no promise against browser extensions or a proxy that records requests. No credential is persisted by the app, and fake-key testing does not prove that an untrusted proxy or host is safe. Use a clean browser and verify the actual private preview boundary before any real intake.
