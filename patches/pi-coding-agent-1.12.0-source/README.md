# Ficus's Pi 1.12.0 patch sources

Upstream release: `earendil-works/pi` at `145f6b3a1f9239e82e587ad60a17290227ae1b55` (`v1.12.0`).

The upgrade from 1.11.0 (`968e93846beaa5c881d32ed95dd8b7be072e323f`) preserved the signed lines of all 11 source overlay deltas and the published pi-ai patch. No upstream replacement or patch removal was accepted by the command.

## Previous port evidence

### Ficus's Pi 1.11.0 patch sources

Upstream release: `earendil-works/pi` at `968e93846beaa5c881d32ed95dd8b7be072e323f` (`v1.11.0`).

The upgrade from 1.10.0 (`23b38e60d3506a7fefc2b31db65e680f4d7a8350`) preserved the signed lines of all 11 source overlay deltas and the published pi-ai patch. No upstream replacement or patch removal was accepted by the command.

`tools/read.ts` needed a manual port. Upstream 1.11.0 replaced the `access` doc comment in `ReadOperations` with one that asks custom operations to reject a missing path with an `ENOENT` error, so the tool can try other spellings of the path. That line sits directly below the Ficus `readFile` signature change, and `git merge-file` reports adjacent changes as a conflict. The Ficus delta (the `ReadRangeHint` interface, the advisory `range` argument on `readFile`, and passing the hint from the whole-file path) is unchanged, and its signed lines match the 1.10.0 overlay exactly. The coding-agent patch was then regenerated from this overlay with `bun run patch:pi-coding-agent --write`.

Pi-ai 1.11.0 catalog changes that touched Core's guards: Z.ai no longer lists `glm-5.2` (Core's model-spec tests now use `glm-5.3`, which is also text-only), and OpenRouter's Gemini 4 Carbon and Argon entries list no cache-write rate (0, matching Google direct; it was 0.375 in 1.10.0). Neither change is patched.

Added on 1.11.0 (not an upstream port): the pi-ai patch labels a refusal or `sensitive` stop from the Anthropic adapter with the fixed prefix `Provider stopped the reply (<reason>): `, and `utils/retry.js` and `utils/overflow.js` treat that prefix as final, so the provider's free-text explanation can never start a retry or a compact-and-resend. `apps/core/src/services/agent/provider-stop.ts` holds the same text; `AgentSession.retry-patch.test.ts` checks both sides against each other.

## Previous port evidence

### Ficus's Pi 1.10.0 patch sources

Upstream release: `earendil-works/pi` at `23b38e60d3506a7fefc2b31db65e680f4d7a8350` (`v1.10.0`).

The upgrade from 1.9.1 (`85d8aa1104042064da11f68c1f77cbd931dbb769`) preserved the signed lines of all 11 source overlay deltas and the published pi-ai patch. No upstream replacement or patch removal was accepted by the command.

The build-only `bun.lock` keeps the root versions from upstream's `package-lock.json` where `bun pm migrate` hoisted another one:

- marked: root 18.3.0 -> 18.0.11, nested p4/marked

## Previous port evidence

### Ficus's Pi 1.9.1 patch sources

Upstream release: `earendil-works/pi` at `85d8aa1104042064da11f68c1f77cbd931dbb769` (`v1.9.1`).

All ten prior source overlays were three-way merged, and their signed lines match the 1.8.0 deltas. The agent-core artifact is byte-identical. All six prior pi-ai file deltas also match when reapplied to the checksum-verified 1.9.1 tarball. No previous patch behavior was dropped. Core still uses only configured extension entrypoints and its existing tool restrictions.

Pi 1.9.1 adds Google AI Ultra to the static catalog and registers it in the coding-agent SDK with Pi's OAuth client. Ficus has not adopted that provider. The `model-runtime.ts` overlay omits the SDK registration, and the separate pi-ai patch omits the provider from the static catalog values and declarations. Normal Google and all previously supported providers keep their existing setup. The port does not change Radius registration, credentials, or login handling, and keeps Ficus's Anthropic OAuth exclusion.

The bundled catalog no longer lists Gemini 4 Argon for [GitHub Copilot](https://blog.github.com/changelog/2026-11-13-upcoming-deprecation-of-selected-github-copilot-models-in-december/) or [Radius](https://radius.earendil.com/docs/model-catalog). Both list Gemini 4 Carbon at the same post-promotion rates. The offline checks verify Carbon for those providers, Argon where it is still listed, and an unknown list price rather than a substituted price for a missing model. No prices are overridden.

The coordinated upgrade command stopped at the upstream TUI build. `bun pm migrate` put the P4 app's `marked@18.3.0` at the root, even though upstream's npm lock hoists `18.0.11` there for the coding agent and TUI. Their `marked-cjk-friendly` peer then resolved against the newer, incompatible type. The build-only Bun lock restores the upstream placement: one shared `18.0.11` for the coding agent and TUI, P4's `18.3.0` under `p4/marked`, and the P2 app's `18.0.14` unchanged. Package versions and integrity hashes are unchanged from the migration. This does not affect the Ficus workspace lock. The corrected layout reproduces the published outputs and both independent patch builds.

## Previous port evidence

### Pi 1.8.0

Upstream release: `earendil-works/pi` at `867444aa64f64a5dd69efe74a620530fa5fd37ea` (`v1.8.0`).

The ten overlays were three-way merged against v1.8.0. The agent-core queue patch is byte-identical to the previous patch. In `agent-session.ts`, the host delivery ID is threaded both into `_startRun()` and into the shared `_queuePrompt()` path so that Pi's new post-auth race check can queue an input without losing its identity. The updated SDK still exports `loadExtensions`, which Ficus uses to load only configured paths, not to discover extensions in the host's home or current directory.

The bash overlay retains Pi's Windows environment command transport. Its opt-out changes only full output persistence, not process spawning. The session manager retains Pi's lazy directory creation and default directory for a file opened without a directory override; Core explicitly passes its agent-owned directory when opening or continuing persistent sessions.

The separate pi-ai patch was refreshed against the hash-verified v1.8.0 package. The six auth and retry files still need their Ficus changes; the upstream retry additions remain intact. All 16 Gemini 4 Carbon and Argon corrections now match the published catalog (including OpenRouter batch), so the model catalog is no longer patched. Cache-write prices were never overridden and follow the upstream catalog.

For the next release, use the [coordinated Pi upgrade command](../../docs/wiki/pi-upgrades.md).

## Earlier ports

Pi 1.6.1 port: the ten overlays were three-way merged from the 1.6.0 overlays against upstream v1.6.1. No Ficus change was absorbed upstream, so every patch is retained. `agent.ts`, `loader.ts`, `index.ts`, `sdk.ts`, `read.ts` and `src/index.ts` are unchanged upstream. `agent-session.ts` (bash results now carry `fullOutputError`) and `session-manager.ts` (`loadEntriesFromFile` scans only newly read text, and `buildContextEntries` pushes entries in a loop) merged cleanly; Ficus's unterminated-`deliveryId` discard in `loadEntriesFromFile` sits after the scan loop and is unchanged. Two files needed manual resolution:

- `tools/output-accumulator.ts`: upstream replaced the temp file path and stream with an `OutputFileStream` whose `result` is `saved` (with its path) or `failed` (with the error), and snapshots now report `fullOutputFile` instead of `fullOutputPath`. With `persistFullOutput: false`, `ensureTempFile()` returns `undefined` and creates nothing, so no file result exists; the in-memory head and tail path in `readFullOutput()` runs before upstream's file and failed-file paths.
- `tools/bash.ts`: upstream adds `full_output_error` / `details.fullOutputError` and a "Could not save the full output" note when the file fails, and fixes the partial-line note to name the start line. The result note keeps Ficus's rule of naming no file at all when there is no file result, so Core's bash tools (which turn persistence off) still show neither a path nor a save error.

The agent-core and pi-ai patches keep every hunk. The agent-core patch is byte-identical to the 1.6.0 one. The pi-ai patch applied to the published 1.6.1 package with line offsets only and was regenerated from it; upstream 1.6.1 adds more retryable transient patterns (for example Anthropic `api_error`, Cloudflare 525 and gateway mid-stream failures), but `isRetryableAssistantError` still checks Ficus's tool-search rejection and the non-retryable limit patterns first, so hard plan limits still fail over at once. The build-only `bun.lock` was migrated again from upstream v1.6.1's `package-lock.json`.

The 1.6.0 port notes follow. Pi 1.6.0 port (upstream `faac585884ae2c013a6b1400f3e9e77f10b34bac`): the ten overlays were three-way merged from the 1.5.2 overlays against upstream v1.6.0, and every merge was clean. No Ficus change was absorbed upstream, so every patch is retained. `agent.ts`, `index.ts`, `sdk.ts`, `bash.ts` and `src/index.ts` are unchanged upstream. The five files upstream changed:

- `agent-session.ts`: upstream tracks the restored tool loadout (`_restoredToolNames`), makes `reload()` emit `session_start` only after `bindExtensions()` (`_extensionsBound`), and narrows `getLastAssistantText()`. None of these touch the sanitizer, delivery-ID or persistence paths, which merged unchanged.
- `session-manager.ts`: upstream reads session-info files without passing the abort signal to the stream (it checks the signal per line). Ficus's `deliveryId` append and `getPersistedEntries()` receipt view are untouched.
- `extensions/loader.ts`: upstream reports throwing `pi.events` handlers through the new `runtime.reportError`. Ficus's host-module fallback and static jiti entry are kept.
- `tools/output-accumulator.ts`: upstream fixes the display snapshot of output ending in one line longer than the byte limit (`getSnapshotText() || this.tailText`). That is the display tail, separate from Ficus's in-memory full output (`persistFullOutput: false`), so both are kept.
- `tools/read.ts`: upstream drops the stored "model does not support images" note (now `details.imageUnsupportedByModel`) and no longer passes the abort signal to the local read stream. Ficus's advisory range hint on `readFile` is kept.

The agent-core overlay is unchanged: upstream 1.6.0's "Operation aborted" result for unstarted tool calls after Esc is in `agent-loop.ts`, which Ficus does not patch. The build-only `bun.lock` was migrated again from upstream v1.6.0's `package-lock.json`.

The 1.5.2 port notes follow. Pi 1.5.2 port: the ten overlays were three-way merged from the 1.5.0 overlays against upstream v1.5.2. No Ficus change was absorbed upstream, so every patch is retained. `agent.ts`, `session-manager.ts`, `index.ts`, `sdk.ts` and `output-accumulator.ts` are unchanged upstream; `loader.ts`, `bash.ts` and `src/index.ts` merged cleanly. Two files needed manual resolution:

- `agent-session.ts`: upstream split `prompt()` into a preflight reservation around a new `_preparePrompt()` that returns the run trigger. The host `deliveryId` now flows from `prompt()` into `_startRun()`; `_preparePrompt()` still passes it to the steer and follow-up queues. Queued messages keep both the delivery-ID WeakMap entry and upstream's new queued-image marker (`_queuedMessagesWithImages`), and upstream's `_normalizeQueuedMessageImages()` resizes queued images in place at delivery, so the message object (and its delivery identity) is unchanged.
- `tools/read.ts`: upstream reads text through the new optional `ReadOperations.createReadStream` and keeps only the shown lines. Operations without it, such as Core's sandbox operations, use the whole-buffer path, which still passes Ficus's advisory range hint (`offset`, `limit`, `maxBytes`) to `readFile`.

The agent-core patch is byte-identical to the 1.5.0 one. The 1.5.0 port notes follow: summaries skip pre-resolved credentials for runtime-resolving stream functions (`markRuntimeStreamFunction`), tool loadouts keep active-tool order, extensions import pi-ai through `pi-ai-extension-view` (reached through the virtual modules this loader overlay uses), session paths compare with `pathsEqual`, forks write through one descriptor, and `_appendEntry` rolls the in-memory entry back when the disk append throws. That rollback does not make `getEntries()` a durable receipt (see below), so `getPersistedEntries()` stays.

The nine coding-agent TypeScript overlays preserve Ficus's session event sanitization and persistence ordering, SDK exports, read-tool behavior, bash full-output handling, and host-provided extension module resolution. They were three-way merged from the 0.99.1 overlays against the new upstream source. Pi 1.4 moves initial message construction into `_prepareRun`; the host delivery identity follows that path without exposing it to extension hooks or model content. Its new run-start abort handling is retained after sanitization. Upstream 0.99 added nested tool-call recording (`ctx.executeTool()`) at the top of `_handleAgentEvent`; the merge runs Ficus's sanitizer first, so the nested-call bookkeeping, extension emission, listener emission, and persistence all see the sanitized event. Ficus's `session_message_persisted` emission stays on top of upstream's entry-ID bookkeeping. The extension-loader merge keeps upstream's new MCP server and virtual-model registration APIs while retaining Ficus's host-module fallback for unbundled artifacts. It also always loads jiti's static entry: upstream switched non-embedded runtimes to jiti's lazy entry, which loads Babel from a path relative to jiti's own file (`../dist/babel.cjs`) that does not exist once Core's `bun build` bundles the SDK, so TypeScript extensions failed to load in Ficus artifacts.

The delivery-correlation overlay adds optional `deliveryId` host options to `prompt`, `steer`, and `followUp`. A private WeakMap follows the exact user-message object (including sanitizer replacements); identity is neither extracted from content nor placed on the model message. `SessionManager.appendMessage` atomically includes the optional ID on the same JSONL message entry, and `session_message_persisted` reports it with `entryId`. Existing signatures remain compatible and public barrels are preserved. The additional `session-manager.ts` overlay and its four generated outputs are included in the regeneration allowlist. Upstream already writes a session file starting with the first user message, before a model response.

The bash-tool overlays (`tools/bash.ts`, `tools/output-accumulator.ts`) add an opt-in `persistFullOutput: false` bash tool option. Upstream writes output beyond the display limit, raw, to `os.tmpdir()/pi-bash-<id>.log` (created exclusively with `wx` and owner-only `0o600` permissions, never deleted) and points to it in the result. With the option off, nothing is written to disk: the accumulator keeps the complete output up to the 1 MiB `structuredContent.output` limit and, past it, only the first and last 512 KiB in memory (the same head, omission marker and tail upstream reads back from the file), and results name no full output path. The default stays upstream's. Core's bash tools turn it off, because the file holds stored secrets unredacted on the Core host, where sandboxed agents cannot reach it anyway. pi's interactive/RPC `executeBash` (`bash-executor.ts`) writes the same files but Core never calls it.

`getPersistedEntries()` is the read-only recovery receipt view: it re-reads complete JSONL records from disk rather than trusting `getEntries()` (which upstream mutates before a filesystem append can throw). Missing files and failed directory targets have no receipts; other read failures propagate. The verifier never repairs a partial tail. On ordinary SDK reopen, an unterminated host `deliveryId` entry is discarded at its exact byte boundary, not promoted into a receipt by upstream's newline repair; legacy EOF repair remains unchanged. In-memory sessions intentionally have no durable receipts.

Regenerate from a clean checkout of that upstream commit:

```sh
PI_MONO_DIR=/path/to/pristine/pi bun run patch:pi-coding-agent --write
```

Omit `--write` to verify the committed patch without changing it. Node.js 22.19 or newer and Bun are required. CI uses Node 24. Run `bun install` in this repository first: the sanitizer dataflow gate needs the TypeScript compiler API from the root `node_modules`.

The script installs with the build-only `bun.lock` here and lifecycle scripts disabled. This lock was migrated by Bun (`bun pm migrate`, with `configVersion` kept at 0 as before) from upstream's v1.10.0 `package-lock.json` and pins the isolated build dependencies explicitly, including upstream's compiler pin (TypeScript 7.0.2; 0.99 replaced the TypeScript native preview and `tsx`). Disposable-clone package scripts use Bun in place of upstream's recursive npm calls; application manifests are not changed by regeneration.

The checks require pristine source outputs to match the verified published package, both independent overlay builds and patches to be byte-identical, sanitizer dataflow to pass, and all files outside the output allowlist to remain unchanged. The patch applies to the unbundled SDK used by Ficus, not pi's standalone CLI bundles.

The separate pi-ai patch is checked with `git apply --check` against the same hash-verified published tarball used for the offline model data. When updating it, apply the still-required hunks to a pristine unpacked tarball and regenerate the diff from that tarball. Keep upstream retry additions and catalog data intact.

The queue-control overlay in `packages/agent/src/agent.ts` adds a public `updateQueuedMessage` operation. It serializes edits, pauses consumption while the host transaction commits, leaves the queue intact on failure, and refuses already-drained messages. Moves retain an out-of-band FIFO key and the original message object, including images. `AgentSession.updateQueuedMessage` resolves host delivery IDs and refreshes its queue display; these IDs and ordering keys never enter model content. The additional agent-core patch is built twice and checked against its published package with an exact four-file output allowlist. Clear-all refuses an in-flight queue edit before changing either SDK queue or display state.
