# Sandbar Stream Ring

Use Stream by itself, or choose one paired Ficus Paper display to give the Assistant context. Stream on iPhone handles the microphone and native voice. Ficus receives text and writes replies to a Ficus folder in Stream. There is no Bluetooth connection between Paper and the ring. No Ficus Mobile installation or Ficus speech service is needed.

## Connect

1. Run the matching Core and web builds with the generated database migration applied, a persistent `FICUS_ENCRYPTION_KEY`, and a public HTTPS address configured in Ficus. Sign in to Ficus in a browser at that address. Make sure your Assistant works there.
2. With an active Upstream subscription and Stream on iPhone, open **Settings → Paired Devices → Sandbar Stream Ring** in Ficus. Choose **Connect Stream** and approve [Stream MCP access](https://support.sandbar.com/hc/en-us/articles/55221918505492-Set-up-Stream-MCP). Use the same Stream account on the phone. Ficus creates a folder named **Ficus** with a handoff instruction. If a different folder already uses that name, rename it or set the instruction displayed in Ficus and reconnect.
3. Copy the webhook URL from Paired Devices. In Stream, go to **Settings → Other Tools → Developer (Webhook)**, paste the URL and enable **Sign requests**. Copy the full signing secret, including `swh_`, into Ficus. Treat both values as private. Stream sends all saved interactions to this endpoint. Review [Sandbar’s webhook guide](https://support.sandbar.com/hc/en-us/articles/55372315664404-Set-up-Stream-Webhook) before enabling it.
4. Choose **Ring only** or one of your paired Paper devices and save. Turn on **Send interactions** in Stream. If you already use its webhook, replacing the URL changes where those interactions go.

## Try it

- Say “Ficus, what needs my attention?” Use the ring for a new interaction each time, starting each request with “Ficus” or “Hey Ficus”. The initial acknowledgment indicates a handoff. Once the note appears, ask Stream “What did Ficus say?” to hear it in your Stream voice. Speech is on demand. The Stream app handles recall and indexing, which can take time.
- On an awake, unlocked, online X4 Classic or PaperMono running the matching firmware, open a Ficus review and say “Ficus, what changed since the last review?” An active flow review uses your private Assistant conversation for that review. Other requests share your Stream Ring conversation. The display shows progress and the answer while you stay on that view. Back returns to the item. If you move away, check Stream for the answer.
- To dictate a response on an item that takes feedback, select its text action on Paper. Wait for the draft prompt. Say “Ficus, draft please add a benchmark for writes.” Select **Review**, check the action and words, and confirm on Paper or cancel. Drafts stay out of Assistant chat and Stream reply notes. The word “draft” directly after the invocation is reserved for this mode. For ordinary writing help, say “Ficus, help me draft …”.

## Boundaries and recovery

The phone posts signed interactions once. Core checks the raw-body signature and timestamp, ignores unrelated text, deduplicates interaction IDs, and queues addressed requests under the linked user's Assistant permissions. Asking the Assistant is separate from the physical confirmation path for Paper drafts. Only send commands you would give your Assistant. A ring acknowledgment is not proof of execution.

Paper checks for opt-in without sending screen details. Selection is discovered at the next Home refresh. Reopen Ficus on the display to check immediately. Active views refresh about every eight seconds, more often during a request or dictation. A view includes a short description and relevant item identifiers. A lost connection leaves up to 25 seconds of stale context. A draft requires an active selection and is never rerouted to standalone chat. If a request arrives just as the view changes, check the result before acting.

Core encrypts the webhook secret and OAuth credentials. Queue records, including addressed text, captured view, draft or answer, are cleared after roughly 24 hours. The Assistant conversation and Stream notes have their own lifetimes. An uncertain note write is not automatically repeated. Check **Last request**, **Last note**, and any error in Paired Devices, the Ficus conversation, and the Ficus folder in Stream before repeating a command. A 401 means to check the signature, clock and secret. A 409 means the spoken request did not match the mode on Paper. While a feedback action is selected, only “Ficus, draft …” is accepted. Back out of that action before asking a regular question. Outside feedback mode, “Ficus, draft …” is rejected to prevent late dictation from becoming a command. Neither rejection creates a note. Check the Developer screen in Stream for the error.

To stop sharing the display, save **Ring only**. To remove the integration, turn off Send interactions, remove the webhook URL in Stream, and disconnect in Paired Devices. Core requests revocation of both tokens at Sandbar. If it cannot confirm that step, open Settings → MCP in Stream and revoke Ficus manually. Disconnecting removes queued turns and credentials from Core. It does not undo work already started or remove existing notes or chats. A successful reconnect resets the queue and requires re-entering the signing secret.

## Verification

Run `bun run test src/routes/stream-ring.test.ts src/services/stream-ring/sandbar.test.ts` in `apps/core` with the isolated test database. For the settings UI, run `CHROMIUM_PATH=/path/to/chromium bun scripts/check-stream-ring.ts` in `apps/web`. Both use synthetic Sandbar data. To check a live installation, try the three examples above and cancel the draft. Verify that unrelated speech creates no Assistant message and leaving a review before a reply arrives does not interrupt the next screen.
