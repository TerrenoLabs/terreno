# GPT chat: queue messages while a reply streams, and "Send now" to interrupt

Today the GPT chat locks its composer while a reply streams: the input and Send button are
disabled until the turn ends, and nothing can stop a running turn (the backend finishes and
saves it even if the browser disconnects). This change lets a user keep typing during a reply.
By default what they send waits in a visible queue and goes out as soon as the reply ends.
A "Send now" button stops the running reply, keeps what it had said marked "Stopped", and runs
the new message as the next turn. Everyone using `GPTChat` (the example app, Flourish, any
`@terreno/ui` host) gets the queue; hosts that wire the new interrupt get "Send now".

## The idea

- **Backend contract (`@terreno/ai`)**: `POST /gpt/prompt` accepts `interrupt: true`. When the
  conversation has a reply still `streaming`, the server stops that turn (its model stream is
  aborted), saves the partial reply with a new row status `interrupted`, closes any tool call
  left without a result as cancelled, ends the old SSE stream with `{interrupted: true}` then
  `{done}`, and only then saves the new user message and runs the new turn. The stop works
  across server instances: the running turn checks its row once a second (a check that runs
  even when no new text arrived, e.g. during a tool call), and an in-process registry aborts a
  same-instance turn at once. With no streaming reply, `interrupt`
  is ignored (the old reply already finished) and the turn runs as usual.
- **UI contract (`@terreno/ui` `GPTChat`)**: the composer stays enabled while `isStreaming`.
  Send (or Enter) during a reply adds the text to a queue shown above the composer; each queued
  item can be removed. When `isStreaming` turns false the queue is sent as **one** prompt
  (items joined with a blank line), unless the turn ended waiting on an ask or with an error —
  then the queue holds and says why. A new optional prop `onSendNow(prompt)` shows a "Send now"
  button during a reply; it sends the composer text plus everything queued, immediately.
  `GPTChatMessage.isInterrupted` renders a "Stopped" caption under a partial reply.
- **Example app**: `onSendNow` stops reading the current stream, marks the local partial reply
  interrupted, and posts the combined prompt with `interrupt: true`.

Rejected: injecting the message into the running turn at the next tool step (Claude Code
style). The human picked stop-then-new-turn (D1).

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | Interrupt a same-instance running turn via `interrupt: true` | none | ai chat turn + gpt route + GptHistory model | route tests in `ai/src/routes/gpt.test.ts` |
| T2 | Interrupt a turn running on another instance (DB check on persist tick) + bounded wait | T1 | ai chat turn | route tests |
| T3 | Resume stream treats `interrupted` as finished | T2 | ai gpt route (resume) | route tests |
| T4 | GPTChat queue: enabled composer, queue list, combined auto-flush, hold rules | none | ui GPTChat | component tests |
| T5 | GPTChat "Send now" + "Stopped" caption + demo story | T4 | ui GPTChat, demo | component tests |
| T6 | Example app wires Send now and interrupted replies; e2e specs; user guide | T1, T5 | example-frontend ai screen, e2e | Playwright `ai-chat.spec.ts` |

Tracer: T1 — `POST /gpt/prompt {interrupt: true}` against a turn that is mid-stream on the same server.
E2E: 3 specs (browser) in `example-frontend/e2e/ai-chat.spec.ts`, written in T6.
Regression: NATIVE-005 (planned as NATIVE-new-1) → docs/regression/ui-native.md (layout + keyboard on phones).
User guide: update `docs/user-guide/ai/chat.md` (T6).
Design: None — no canvas; small composer change, ASCII sketch in `## Design`.
Out of scope: Flourish wiring of Send now (X6), plain Stop button, persisted queue, editing queued items, mid-turn injection (see Expansions).
Open risks: aborting while a tool is executing (see Elephant); `interrupted` is a new value in a synced, published enum.
Elephant: a tool that already wrote data when the turn is aborted is recorded as "cancelled", so the model may redo it next turn (a double write) — hosts with side-effecting tools have no say today.

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | `example-frontend/e2e/ai-chat.spec.ts` (`user can queue messages while a reply streams`) | browser | While a mocked reply streams, the user sends two messages; both show in `gpt-queue`; when the reply's `{done}` arrives exactly one `/gpt/prompt` request is made whose `prompt` is both texts joined by a blank line, and the queue empties | T6 |
| E2 | `example-frontend/e2e/ai-chat.spec.ts` (`user can send now to interrupt a reply`) | browser | While a mocked reply streams, the user types and clicks `gpt-send-now`; a `/gpt/prompt` request with `interrupt: true` is made at once; the partial reply shows `gpt-message-stopped-<index>`; the new reply renders | T6 |
| E3 | `example-frontend/e2e/ai-chat.spec.ts` (`queued message waits when the reply asks a question`) | browser | A mocked reply ends on an ask; the queued message is not sent and `gpt-queue-held` is visible; answering the ask leaves the queue in place; `gpt-send-now` sends it | T6 |

## Regression cases

Destination: NATIVE → docs/regression/ui-native.md

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| NATIVE-005 | Queue and Send now on a phone | Signed in on a phone, open AI chat, send a prompt that gives a long reply; while it streams type "shorter please" and tap Queue, then type "stop" and tap Send now | Keyboard stays open while typing during the reply; the queued line shows above the composer; Send now stops the reply with "Stopped" under it and a new reply starts; Queue and Send now sit on their own row under the input, which keeps its full width (plan edit: at 390px they left the input 0px wide beside it) | iOS, Android | E1, E2 (web logic); layout and keyboard manual | gpt-chat-steering |

## User guide

| ID | Page | Change | Audience | Written in |
| --- | --- | --- | --- | --- |
| G1 | `docs/user-guide/ai/chat.md` | update: typing during a reply, the queue, Send now, "Stopped" replies | user | T6 |

## Design

None — no canvas: a small change to the existing composer. Sketch the build follows:

```
 assistant: Here are three options for the trip: 1. Lisb…
            Stopped                                   <- gpt-message-stopped-<i> (caption)

 ┌ Queued — sends when the reply finishes ───────────┐ <- gpt-queue
 │ only look at Portugal                         [x] │ <- gpt-queue-item-<i>, gpt-queue-remove-<i>
 │ and under $800                                [x] │
 └───────────────────────────────────────────────────┘
   (held) "Waiting for your answer above — Send now to send anyway"  <- gpt-queue-held
 [ Type a message...                        ] [Send now] [Queue]
                                              ^gpt-send-now ^gpt-submit (label "Queue" while streaming)
```

## Tasks

- [x] **T1** — Interrupt a same-instance running turn via `interrupt: true`
  - Depends on: none
  - Files: ai/src/models/gptHistory.ts, ai/src/types (GptHistoryPrompt status type), ai/src/service/chatTurn.ts, ai/src/routes/gpt.ts, ai/src/routes/gpt.test.ts, docs/reference/ai.md
  - Criteria:
    - `interrupted` is a valid prompt-row `status` (model enum + TS type).
    - A turn registers an `AbortController` keyed by conversation id in an in-process registry while it runs, passes its signal to `streamText` (`abortSignal`), and unregisters in `finally`.
    - A second `POST /gpt/prompt {historyId, prompt, interrupt: true}` while the first is streaming: marks the streaming row interrupt-requested in Mongo (`interruptRequested: true` set with filter `status: "streaming"`; the stopped turn sets `status: "interrupted"` once saved, so the interrupter can tell requested from saved), aborts the registry controller (keyed by conversation, registered as soon as the turn starts, so an interrupt before the first model part also lands), waits until the running turn has finalized, then appends the new user row and runs the new turn.
    - The interrupted turn finalizes as: reply row `status: "interrupted"`, `text` = partial text streamed so far; every saved tool-call row with no tool-result row gets a tool-result row `{cancelled: true, reason: "interrupted"}`; old SSE emits `{interrupted: true}` then `{done: true, historyId}`; no `{error}`; AIRequest logged with `metadata.interrupted: true`; no title generation if the reply is empty.
    - An abort is told apart from a real failure: it must not go through `endFailedTurn`'s `{error}` emit or its `status: "error"` write, and must not run the normal completion write. Every final status write on the reply row (complete, error, interrupted) filters on `status: "streaming"`, so a late write cannot overwrite `interrupted`.
    - The next turn's model messages include the partial reply as an assistant message, so the model sees what it had said.
    - `interrupt: true` with no streaming row is a no-op flag: the turn runs normally (race where the reply finished first).
    - `interrupt` is documented in the `/gpt/prompt` OpenAPI body and in `docs/reference/ai.md` (`/gpt/prompt` body, SSE events `{interrupted}`, row status list), with an upgrade note: clients that predate `interrupted` treat it like a finished reply (they only special-case `streaming`), so the server can ship before clients.
  - Seam: `POST /gpt/prompt` (HTTP route, SSE), with the AI SDK mock model whose `doStream` the test controls (existing pattern in `gpt.test.ts`)
  - Interface: body `{historyId?: string, prompt: string, interrupt?: boolean, …existing}`; SSE events of the interrupted stream end `{interrupted: true}`, `{done: true, historyId}`; stored reply row `{type: "assistant", status: "interrupted", text: <partial>, streamId}`; owner-only as today (another user's historyId → 403 as existing route behavior)
  - Cases:
    - Turn A streams "Hello wor" then blocks; B posts `interrupt: true, prompt: "stop"` → A's SSE ends `{interrupted:true}`,`{done}`; history rows: user "first", assistant `interrupted` "Hello wor", user "stop", assistant (B's reply) `complete`, in that order
    - A is mid tool step (tool-call row saved, tool executing on a promise the test holds) → after interrupt a tool-result row `{cancelled: true, reason: "interrupted"}` follows the call; B's model messages validate (every tool call has a result)
    - A emitted no text yet → reply row is `interrupted` with `text: ""` (not removed), B proceeds
    - After the interrupt, A's reply row is never `error` or `complete` (assert after A's request ends), and A's SSE contains no `{error}` event
    - `interrupt: true` on a history whose last reply is `complete` → normal turn, no `{interrupted}` anywhere
    - `interrupt: true` with no `historyId` (new chat) → normal turn
    - B's model call receives an assistant message "Hello wor" before user "stop"
    - Another user's history with `interrupt: true` → 403, A keeps streaming
    - A started via headless `POST /gpt/histories/:id/turn` (asks on); `/gpt/prompt {interrupt: true}` → the headless response is 200 `{historyId, text: <partial>}` with no `error`; rows as in the first case
  - Blast radius: the headless `POST /gpt/histories/:id/turn` action runs the same turn code — it does not accept `interrupt`, but a turn it started can be interrupted from `/gpt/prompt` (case below; its JSON result returns the partial `text` and no `error`); reply rows are read by the resume route (T3), the synced `gpt/histories` collection (example app maps rows → messages, T6), `buildMessages` (covered here), admin AI request explorer (reads AIRequest metadata — no change needed, case: none)
  - Test skills: terreno-backend-tests
- [x] **T2** — Interrupt a turn running on another instance, with a bounded wait
  - Depends on: T1
  - Files: ai/src/service/chatTurn.ts, ai/src/routes/gpt.test.ts, docs/reference/ai.md
  - Criteria:
    - Every persist interval (default 1s) the running turn checks whether its row has `interruptRequested: true` or is no longer `streaming`, **whether or not new text arrived** (today the tick returns early when text is unchanged and only heartbeats every 10s — `chatTurn.ts` `STREAM_HEARTBEAT_MS`). The text write itself filters on `status: "streaming"`. When the row is no longer `streaming` it aborts itself and finalizes as in T1 (keeping `interrupted`, not overwriting it).
    - The interrupting request waits for finalization by polling the history (interval = resume poll interval) up to `interruptWaitMs` (option, default 10 000). On timeout it finalizes the row itself (status `interrupted`, cancelled tool-result rows) and proceeds, logging a warning.
  - Seam: `POST /gpt/prompt` (HTTP route)
  - Interface: new `GptRouteOptions.interruptWaitMs?: number`; behavior as T1. An interrupt from another instance is observable only as the stored flag: set `prompts.$.interruptRequested: true` on A's streaming row directly in Mongo (no registry access needed). A "dead" turn is a seeded history whose last reply row is `streaming` with no running request.
  - Note (T1 build): T1 signals an interrupt with a new `interruptRequested` flag on the streaming row instead of flipping `status`, so the interrupting request can tell "requested" from "saved"; the running turn sets `status: "interrupted"` when it has saved.
  - Cases:
    - Another instance sets A's `interruptRequested` (direct Mongo update, no `/gpt/prompt` call) → A stops within one persist tick (`streamPersistIntervalMs: 20` in test) and rows match T1's first case
    - Same, but A is inside a tool `execute` that emits no text (test holds the tool promise) → A still stops within ~2 ticks (no wait for the 10s heartbeat); tool-call row gets the cancelled tool-result row
    - A's process is "dead" (row `streaming`, no running turn) with `interruptWaitMs: 50` → B proceeds after the wait; reply row `interrupted`; warning logged
    - A finishes normally between the flag check and the abort → A's row stays `complete`, B runs normally
  - Blast radius: same rows as T1; no new readers
  - Test skills: terreno-backend-tests
- [x] **T3** — Resume stream treats `interrupted` as finished
  - Depends on: T2 (shares `ai/src/routes/gpt.test.ts`)
  - Files: ai/src/routes/gpt.ts, ai/src/routes/routes.test.ts (where the resume-route tests live), docs/reference/ai.md
  - Criteria: `GET /gpt/histories/:id/stream` on an `interrupted` reply sends the final text, `{interrupted: true}`, then `{done}`, with no `{error}`; a follower attached while the reply is streaming sees the same when it gets interrupted.
  - Seam: `GET /gpt/histories/:id/stream` (HTTP route, SSE)
  - Interface: SSE events `{resumed}`, text/replace events, `{interrupted: true}`, `{done: true, historyId}`
  - Cases:
    - Stored reply `interrupted` "Hello wor", offset 0 → `{resumed}`, `{text: "Hello wor"}`, `{interrupted: true}`, `{done}`; no `{error}`
    - Reply `streaming`, then test sets it `interrupted` → follower ends with `{interrupted: true}`, `{done}`
    - Existing `error` status still sends `{error}` (unchanged)
  - Blast radius: none (read-only route)
  - Test skills: terreno-backend-tests
- [x] **T4** — GPTChat queue: enabled composer, queue list, combined auto-flush, hold rules
  - Depends on: none
  - Design: `## Design` sketch (queue box, held line, Queue label)
  - Files: ui/src/GPTChat.tsx, ui/src/GPTChat.test.tsx
  - Criteria:
    - While `isStreaming`, `gpt-input` is enabled and `gpt-submit` reads "Queue"; pressing it (or Enter) with non-blank text appends the trimmed text to the queue and clears the input. Suggested prompts and block `reply` actions during a reply also queue instead of being dropped.
    - `gpt-queue` renders when the queue is non-empty, one `gpt-queue-item-<i>` per item with `gpt-queue-remove-<i>`.
    - When `isStreaming` goes true→false and the queue is non-empty, `onSubmit` is called once with the items joined by `"\n\n"` and the queue empties — unless the last message is an unanswered ask, or the reply ended in an error (host passes the new `lastTurnFailed?: boolean`), in which case `gpt-queue-held` shows the reason and nothing is sent.
    - A held queue stays held until the user presses Send (combined with any input text) or `gpt-send-now` (T5). The hold is sticky: answering the ask starts a turn, and when that turn ends the queue is still held and not sent.
    - The queue is cleared when `currentHistoryId`/selected conversation changes or "New chat" is pressed.
  - Seam: `GPTChat` rendered component (`@testing-library/react-native`)
  - Interface: existing `GPTChatProps` plus `lastTurnFailed?: boolean`; behavior through `onSubmit(prompt: string)`
  - Cases:
    - isStreaming true, type "a", press submit, type "b", press submit → `gpt-queue-item-0` "a", `-1` "b"; `onSubmit` not called
    - rerender isStreaming false → `onSubmit` called once with "a\n\nb"; `gpt-queue` gone
    - remove item 0 before the reply ends → flush sends "b"
    - whitespace-only input while streaming → nothing queued
    - reply ends with last message an ask tool-call without answer → no `onSubmit`, `gpt-queue-held` visible; then press submit with input "c" → `onSubmit("a\n\nc")`
    - `lastTurnFailed` true when streaming ends → held, no `onSubmit`
    - held on an ask; answer it (rerender isStreaming true, then false with the ask answered) → still no `onSubmit`, `gpt-queue-held` still visible
    - isStreaming false and empty queue → Send works exactly as today ("Send" label, immediate `onSubmit`)
    - conversation switch while queued → queue cleared, no `onSubmit`
  - Blast radius: every `GPTChat` host: demo story (T5), example app (T6); Flourish uses the published package (Assumption A3)
  - Test skills: terreno-frontend-tests
- [x] **T5** — GPTChat "Send now", "Stopped" caption, demo story
  - Depends on: T4
  - Design: `## Design` sketch (Send now button, Stopped caption)
  - Files: ui/src/GPTChat.tsx, ui/src/GPTChat.test.tsx, demo/story-config/GPTChat.config.tsx, demo/stories/GPTChat.stories.tsx
  - Criteria:
    - New optional prop `onSendNow?: (prompt: string) => void`. When set and `isStreaming`, `gpt-send-now` ("Send now") renders, enabled when the input or queue is non-empty; it calls `onSendNow` once with queue items then input text joined by `"\n\n"`, and clears both. When the queue is held (T4) and not streaming, `gpt-send-now` also shows and calls `onSendNow`. Without `onSendNow` the button never renders.
    - `GPTChatMessage.isInterrupted?: boolean` renders caption "Stopped" (`gpt-message-stopped-<index>`) under that assistant message.
    - Demo story shows a streaming chat with a queued item and a stopped reply.
  - Seam: `GPTChat` rendered component
  - Interface: `onSendNow?: (prompt: string) => void`; `GPTChatMessage.isInterrupted?: boolean`
  - Cases:
    - streaming, queue ["a"], input "b", press `gpt-send-now` → `onSendNow("a\n\nb")`, `onSubmit` not called, queue and input empty
    - streaming, empty input and queue → `gpt-send-now` disabled
    - no `onSendNow` prop → no `gpt-send-now` while streaming
    - message with `isInterrupted` → `gpt-message-stopped-<i>` with text "Stopped"
    - after send now, rerender isStreaming false → no extra `onSubmit` (queue already emptied)
  - Blast radius: demo coverage check (`scripts/check-demo-coverage.test.ts`) reads story config → keep it passing
  - Test skills: terreno-frontend-tests
- [x] **T6** — Example app wires Send now and interrupted replies; e2e; user guide
  - Depends on: T1, T5
  - Files: example-frontend/app/(tabs)/ai.tsx, example-frontend/types/gptHistory.ts, example-frontend/store/syncDbSdk.ts (regenerated with `bun run sync-sdk`, never hand-edited; plan edit: store/apiSdk.ts needs no change, because `/gpt/prompt` is an SSE route the request codegen does not cover), example-frontend/e2e/ai-chat.spec.ts, example-frontend/e2e/helpers/mockGpt.ts, docs/user-guide/ai/chat.md
  - Criteria:
    - `onSendNow` aborts the current `/gpt/prompt` reader (new `AbortController` for the prompt fetch), marks the local streaming reply `isInterrupted`, and posts the prompt with `interrupt: true` through the same submit path (attachments included as today).
    - A stream `{interrupted: true}` event (from the prompt or resume stream) marks the reply `isInterrupted`; synced history rows with `status: "interrupted"` map to `isInterrupted`.
    - `lastTurnFailed` is passed true when the last turn ended with `{error}`.
    - E1–E3 pass; `docs/user-guide/ai/chat.md` describes typing during a reply, the queue and when it waits, Send now, and "Stopped".
  - Seam: example app AI screen in a browser with `/gpt/prompt` mocked by `page.route`. Today's helpers fulfill the whole SSE body at once (`mockGpt.ts` `fulfillSse`), so the reply ends immediately. Add `holdGptStream(page): {requests: unknown[] /* parsed bodies */, release: (events) => Promise<void>}` — a route handler that records the request body and awaits a promise before fulfilling, so the app stays in its streaming state until the test releases it. A held request aborted by Send now is simply never fulfilled. Partial-text-before-stop is proven at the backend (T1); in the browser the stopped reply may be empty.
  - Interface: request body to `/gpt/prompt` gains `interrupt: true` on Send now
  - Cases: E1, E2, E3 as in `## E2E tests`; plus mapping case: seeded history with an `interrupted` reply shows `gpt-message-stopped-<i>` on load
  - Blast radius: synced history mapping (`mapHistoryToChat`) — covered by the seeded case
  - Test skills: terreno-frontend-tests

## Assumptions

- A1: `ai/` (`@terreno/ai`) owns the chat backend; `docs/reference/ai.md` is its reference page.
- A2: Attachments are read by the host at send time, so a flushed queue sends with whatever attachments are selected then (today's behavior for Send).
- A3: Flourish and other hosts pick this up on upgrade; queueing is on for every host, Send now only for hosts that pass `onSendNow`. No opt-out prop.
- A4: A 1s interrupt check (T2, added to the persist interval and run even when text is unchanged) is fast enough for cross-instance interrupts; same-instance interrupts are immediate via the registry.
- A5: Tools receive the abort signal through the AI SDK (checked: `ai` 6 tool execute options carry `abortSignal`); a tool that ignores it keeps running in the background, and its late result is discarded.

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q1 | Several queued messages: one combined turn, or one turn each in order? | One combined turn (joined by a blank line) | One model call, model sees all corrections at once; matches Claude Code | Flush sends item 0, then the next when that reply ends | T4, T6 (E1) |
| Q2 | Reply ends waiting on an ask: auto-send the queue (which cancels the ask) or hold it? | Hold, show why, Send/Send now sends it | The queued text was written before the question appeared; auto-cancelling loses the ask | Flush as normal; drop the held state for asks | T4, T6 (E3) |
| Q3 | Reply ends in an error: send the queue anyway or hold? | Hold | Errors like a bad API key would fail again immediately | Flush as normal; drop `lastTurnFailed` | T4, T6 |
| Q4 | Switching conversations with a queue: drop it, or keep a queue per conversation? | Drop it | Simple; the queue is short-lived and visible | Store queue per history id in GPTChat state | T4 |
| Q5 | Tool running when interrupted: abort it, or let the current tool finish then stop? | Abort (signal to tool), record as cancelled | "Send now" should feel immediate; see Elephant | Wait for in-flight tool results before stopping; T1 cases change | T1, T2 |
| Q6 | Want a Claude Design canvas for the queue UI before build? | No — ASCII sketch is enough | Small change to an existing composer | Add a design step and `Design:` lines to T4/T5 | T4, T5 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Plain "Stop" button (interrupt with no new message) | Same backend path; natural next control | S | T1 |
| X2 | Persist the queue across reloads/devices (store queued items on the history) | Queue is in memory only | M | T4 |
| X3 | Edit a queued item in place | Only remove is planned | S | T4 |
| X4 | Mid-turn injection at tool-step boundaries | Rejected option of D1 | L | T1 |
| X5 | Per-tool "not interruptible" flag for side-effecting tools | Elephant | M | T1 |
| X6 | Wire `onSendNow` (and `interrupt: true`) in Flourish's chat screen | Flourish gets the queue on upgrade but no Send now until it passes `onSendNow` | S | T5 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 | What does "Send now" do during a reply? | Stop the reply, keep the partial as "Stopped", run the new message as a new turn | Backend aborts and finalizes the running turn; no injection into the running turn |

## Sign-off

Status: Complete — shipped in #1781 (T1–T6); approved 2026-12-03
Cut: 1 round, 10 findings: 10 fixed (F1–F10), 0 moved, 0 rebutted. Second round skipped: fixes were local edits to criteria, cases, and files, not structural.
