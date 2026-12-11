# Durable agent harness, Phase 4: durable chat behind the `/gpt` facade

**Status:** approved 2026-12-02
**Parent IP:** [durable-agent-harness.md](./durable-agent-harness.md) (approved; this file details its Phase 4)
**Issue:** #1503
**Branch:** `durable-agent-harness-durable-chat` (one PR)

Chat in `@terreno/ai` runs inside one HTTP request (`ai/src/service/chatTurn.ts`). The reply
is saved as a `status: "streaming"` row and resumed by polling Mongo every 500 ms
(`GET /gpt/histories/:id/stream`), so a backend restart mid-reply loses the rest of the
turn, and two browsers on the same chat each see only their own stream. This phase runs
chat turns as durable harness conversation turns while keeping the public `/gpt/*`
contract: the same request bodies, the same SSE frames, the same `gpt/histories` sync
collection. An app that gives its AI routes a harness changes no client code; a turn
survives a crash, a reconnect resumes from any instance, and every open client can show
the same view.

## The idea

- **Facade, not a swap (D1).** `/gpt/prompt`, `/gpt/histories/:id/stream`, ratings, asks,
  uiBlocks, attachments, MCP tools and the headless `turn` action keep their contracts.
  Behind them, a chat is a `HarnessConversation` and a turn is `terreno.agent.turn`. The
  SSE writer translates harness events into today's `{text}`, `{toolCall}`,
  `{toolResult}`, `{ask}`, `{done}` … frames.
- **Which engine runs.** The harness engine runs whenever `AiApp` / `addGptRoutes` is
  given a `harness`. A Harness needs a replica set, so it cannot be turned on implicitly;
  without one, the current in-request engine runs unchanged. The example backend passes
  its harness.
- **`GptHistory` becomes a projection.** The harness transcript (`HarnessMessage`) is the
  source of truth. `GptHistory` gains `conversationId`, and a projector registered as a
  harness commit writer rewrites the changed tail of `prompts[]` inside each turn commit
  transaction. The sync collection, ratings (keyed by prompt index), `AIDataset.historyId`
  and admin screens keep reading `GptHistory`. Client transcript writes to a
  harness-backed history are dropped (metadata like `title` and ratings still apply), so
  no client gets a new error.
- **Migration, one-shot and on demand (D2).** A `@terreno/api` migration copies every
  `GptHistory` into a conversation and messages and sets `conversationId`. The same
  per-history function also runs the first time the harness engine meets an unmigrated
  history, so it does not matter whether the migration or the engine goes first. The
  legacy engine refuses a harness-backed history with 409, so switching the engine off
  never corrupts one.
- **Queue and Send now, from #1781 (D6).** PR #1781 already gives `/gpt/prompt` its
  steering contract on the legacy engine: GPTChat queues messages typed during a reply
  and sends them as one prompt when it ends, and **Send now** sends `interrupt: true`,
  which stops the running reply (saved `interrupted` with its partial text, open tool
  calls cancelled), sends `{interrupted: true}` before `{done}`, and starts the new turn.
  The harness engine keeps that contract exactly: `interrupt: true` aborts the active
  turn task through the harness (which already reaches other instances) and the
  projection marks the reply `interrupted`. A prompt that arrives while a turn is busy
  without `interrupt` (another client) is queued on the conversation and answered after
  it. `POST /gpt/histories/:id/abort` (API only, no new control) stops the foreground
  turn, or with `scope: "all"` also every background task the conversation owns, as the
  parent task 4.2 asks. A client disconnect stops nothing.
- **One view for everyone, opt-in.** With header `x-terreno-chat-view: 1` the stream also
  carries `{view}` frames: a server-built `GptChatViewState` (messages, in-progress text,
  status, queued count, pending ask), so a second browser joining mid-turn renders the same
  screen. Without the header the frame types are exactly today's.
- **Frontend.** `GPTChat` already has Queue and Send now (#1781); no UI change here.
  `@terreno/syncdb/react` gets `useGptConversation({historyId})`: send (with `interrupt`), abort,
  resume with `Last-Event-ID`, and `view`, which it builds from `text` / `done` frames
  when the server sends none. example-frontend's chat screen replaces its hand-written
  parser and resume code with it.
- **Backend-neutral.** The facade maps harness events, not AI SDK streams, so a chat agent
  on the Phase 6 Claude Code backend streams the same frames.
- **Per-user tools and keys keep working.** Tools an app builds per user
  (`createRequestTools(req)`) move to `createConversationTools({userId, historyId})`, which
  any instance can rebuild from the conversation's owner after a crash. A per-request API
  key (`x-ai-api-key`) is kept in the serving process's memory only (D4); a turn resumed on
  another instance without it fails asking the client to resend the key.
- **Rejected:** removing `/gpt/*` in a breaking release (D1), and dual-writing from both
  engines (the projection is written only inside the harness's own transaction).

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | Harness engine behind `/gpt/prompt` for a text turn, GptHistory projection (tracer) | none | ai, harness | supertest + smoke |
| T2 | Migration: per-history on demand, bulk migration, legacy-engine refusal | T1 | ai, example-backend | bun tests |
| T3 | Host tools, MCP tools, images and files | T2 | ai | supertest |
| T4 | Attachments and file uploads | T3 | ai, harness | supertest |
| T5 | Asks and host-tool approvals pause and resume a harness turn | T4 | ai, harness | supertest |
| T6 | uiBlocks, prompt registry, sessions, sensitive, demo mode, trace parity | T5 | ai | supertest |
| T7 | Durable resume from harness events, any instance | T6 | ai | supertest (two apps) |
| T8 | `interrupt: true`, server-side queueing and foreground/background abort | T6, T7 | ai | supertest |
| T9 | Opt-in `{view}` frames | T8 | ai | supertest |
| T10 | History routes on the projection: ratings, title, delete, writes, headless turn | T9 | ai | supertest |
| T12 | `useGptConversation` hook in `@terreno/syncdb/react` | T9 | syncdb | bun tests |
| T13 | example-backend chat on the harness + example-frontend on the hook | T10, T12 | example-backend, example-frontend | Playwright |
| T14 | Crash, reconnect and multi-client proof | T13 | ai, e2e, CI | process test + Playwright |
| T15 | Docs, user guide, changelog | T14 | docs | docs-audit |

Dependency reasons: T1 → T2 → T3 → T4 → T5 → T6 each extend
`ai/src/service/harnessChat.ts` (the turn runner), so they land in order. T6 → T7 → T8 → T9
→ T10 each edit `ai/src/routes/gpt.ts`. This phase builds on Phase 3 being merged (both
edit `agentLoop.ts`, `conversation.ts` and the `finishReason` union).

Tracer: T1 cuts from `POST /gpt/prompt` through a harness turn to the SSE frames and the
`GptHistory` projection, for plain text only.
E2E: 4 rows: a process-level crash test, 2 browser specs against the real backend
(harness chat flows; reconnect and two clients), and the existing `ai-chat.spec.ts`, which
still mocks `/gpt/prompt` and proves only the frontend.
Regression: None — no hard-to-automate change.
User guide: G1 updates `docs/user-guide/ai/chat.md`.
Design: one small `GPTChat` change, needed by T13's hook rendering: the reply still streaming
shows no copy or rating controls in every chat (not only `uiBlocks` chats), and with `uiBlocks` a
streaming plain-text reply shows as markdown instead of a spinner. The Queue and Send now
controls come from #1781.
Out of scope: removing the legacy engine, chats shared by several users, a harness-native
chat client API (see Expansions).
Open risks: parity gaps in rarely used paths; T6 lists each with a test comparing frames
to the legacy engine.
Elephant: the projection rewrites part of `prompts[]` on every commit of a long chat;
chats with thousands of prompts approach MongoDB's 16 MB document cap no matter which
engine runs. T1 writes only the changed tail (`$push` / `$set` on `prompts.N`).

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | `example-backend/src/ai/harnessChat.crash.test.ts` | process | A reply survives a backend restart: the real API process is SIGKILLed mid-reply (slow demo chat model), restarted, and `GET /gpt/histories/:id/stream` returns the rest of the reply and `done`; GptHistory has exactly one assistant prompt | T14 |
| E2 | `example-frontend/e2e/ai-chat-harness.spec.ts` "user chats on the durable engine" | browser | Against the real example-backend (demo chat model, no mocks): send, streamed reply, a tool call, a choice ask answered, a rating, a queued message sent after the reply, and Send now stopping a reply (shown "Stopped") and starting the new turn, each visible on screen | T13 |
| E3 | `example-frontend/e2e/ai-chat-harness.spec.ts` "reply continues after a dropped connection" and "two browsers see the same chat" | browser | With the live stream cut mid-reply (the page's `/gpt/prompt` response fails with a network error while `context.setOffline` is on, since going offline alone does not end a response Chromium is already reading) and the network restored, the client resumes over `GET /gpt/histories/:id/stream` and the same reply finishes with no duplicate; the demo's slow reply streams in chunks about 1 s apart, and a second browser context opened mid-reply shows the same part-written reply text as the first (a prefix of the final reply, with Queue still showing), then the same final reply | T14 |
| E4 | `example-frontend/e2e/ai-chat.spec.ts` (existing, mocked) | browser | The chat screen still renders every frame type it did before, now through the hook | T13 |
| E5 | `ai/e2e/smoke.ts` | http | The compiled `AiApp` with a harness streams a reply over real HTTP with today's `text` / `done` frames | T1 |

## Regression cases

None — no hard-to-automate change; the new user-visible behaviors are automated (E2, E3).

## User guide

| ID | Page | Change | Audience | Written in |
| --- | --- | --- | --- | --- |
| G1 | docs/user-guide/ai/chat.md | update: replies continue after a refresh or reconnect, and the same chat shows on several devices (Queue and Send now are already documented by #1781) | user | T15 |

## Design

One small `GPTChat` change, part of T13: when the hook streams a reply, `GPTChat` treats it as
live in every chat. The live reply shows no copy or rating controls until it finishes (so a
rating always names a saved reply), with or without `uiBlocks`; earlier replies keep theirs.
With `uiBlocks`, a live reply that cannot become a block document (it does not start with `v:`,
a code fence or `---`) shows as markdown while it streams instead of a spinner. Documented in
`docs/reference/ui.md` (GPTChat) and the `gptchat-live-reply-actions` changelog fragment;
before/after screenshots are in `/opt/cursor/artifacts/durable-agent-harness-durable-chat/`.
The chat screen keeps #1781's Queue and Send now controls.

## Tasks

- [x] **T1** — Harness engine behind `/gpt/prompt` for a text turn, GptHistory projection
  - Depends on: none
  - Files: ai/src/service/harnessChat.ts, ai/src/service/harnessChat.test.ts, ai/src/service/gptProjection.ts, ai/src/service/gptProjection.test.ts, ai/src/routes/gpt.ts, ai/src/models/gptHistory.ts, ai/src/types/index.ts, ai/src/aiApp.ts, ai/src/harness/commit.ts, ai/src/harness/harness.ts, ai/src/types/harness.ts, ai/e2e/smoke.ts, ai/src/tests/chatHarness.ts
  - Build:
    - Harness seam: `Harness.open({commitWriters})` where a writer is `({session, conversationId, messages}) => Promise<void>`, called inside every commit that inserts conversation messages; a throw aborts the whole commit.
    - `addGptRoutes(router, {harness, …})` / `AiApp({harness})`. With `harness`, `/gpt/prompt` finds the history's conversation (or creates one for a new chat with agent `terreno.gpt.chat`, model from the body or the AIService default), submits the prompt (`requestId` from header `x-request-id` or generated), and streams `{started, historyId, streamId}`, `{text}` per `delta`, `{done, historyId, title}` on `turn.finished`, each frame with an `id: <event seq>` line.
    - `GptHistory.conversationId` (ObjectId, description, sparse index). A history with `prompts` and no `conversationId` → 409 `history-not-migrated` (T2 replaces this with on-demand migration).
    - `projectGptHistory` (registered as a commit writer) maps messages to `prompts[]` rows `{type, text, status, model, traceId}`, writing only appended or changed indexes. Phase 3 boundary rows and recorded system prompts are never projected, so prompt indexes (and ratings) stay stable.
  - Seam: `POST /gpt/prompt` via supertest with a mock streaming model; `projectGptHistory`.
  - Interface: request body unchanged; frames for the text subset exactly as `chatTurn.ts:78-146` emits them, plus `id:` lines.
  - Cases:
    - new chat `"hi"` → frames `started`, `text` frames joining to the mock reply, `done` with `historyId` and a title; GptHistory has 2 prompts (user; assistant `complete`) and a `conversationId`
    - second prompt on that `historyId` → same conversation, 4 prompts, the model saw the first exchange
    - unknown well-formed `historyId` → a new chat under that id, owned by the caller (D7); soft-deleted `historyId` → 404 JSON; malformed `historyId` (including `""`, `0`, `false`) → 400; another user's history → 403; no token → 401
    - a 3-step turn performs only `$push`/`$set prompts.N` updates (spy), never a full `prompts` replace
    - commit writer throws → the turn's commit rolls back (no message, no projection) and the stream ends with `{error}`
    - unmigrated history (has `prompts`, no `conversationId`) → 409 `history-not-migrated`
    - a compaction boundary committed between two turns → not projected; rating index 1 still targets the same prompt
    - without `harness` → the legacy engine answers; existing `gpt.test.ts` unchanged
    - E5 smoke over real HTTP
  - Blast radius: the `gpt/histories` sync collection receives projected writes → case: a sync delta for the history arrives.
  - Skills: terreno-backend-api, terreno-backend-tests, mongoose-schema-safety, ai-prompt-governance

- [x] **T2** — Migration: per-history on demand, bulk migration, legacy-engine refusal
  - Depends on: T1
  - Files: ai/src/migrations/gptHistoryToHarness.ts, ai/src/migrations/gptHistoryToHarness.test.ts, ai/src/service/harnessChat.ts, ai/src/service/chatTurn.ts, ai/src/index.ts, example-backend/migrations/20261210120000-gpt-history-to-harness.ts, docs/how-to/run-mongodb-migrations.md, ai/src/harness/models/harnessConversation.ts
  - Build: `migrateGptHistory({historyId, session})` creates the conversation (owner `userId`, agent snapshot from the last model used, `migratedFrom: historyId`) and messages in order (user, assistant, tool-call, tool-result; attachments → file parts; `streaming` rows → `aborted: true`), then sets `conversationId`, in one transaction. Idempotent. `migrateGptHistoriesToHarness({db, dryRun, batchSize})` runs it for every unmigrated history. The harness engine calls `migrateGptHistory` on demand instead of T1's 409. The legacy engine refuses a history with `conversationId` → 409 `history-on-durable-engine`. The example-backend migration wraps the bulk function; its `down` deletes conversations with `migratedFrom` and unsets `conversationId` only for histories with no turns after migration, and reports the rest (irreversible once the harness has written to them).
  - Cases: 3 histories (text, tools, attachment) → 3 conversations, message counts and order match, and projecting each conversation reproduces the original `prompts` (round trip); rerun → no new rows; dry run → counts, no writes; a `streaming` row → an aborted message; on-demand: an unmigrated history sent to `/gpt/prompt` on the harness engine → migrated, then answered with prior context; legacy engine on a migrated history → 409; `down` on an untouched migrated history → restored; on one with a later turn → left and reported.
  - Blast radius: `AIDataset.historyId` still points at the same `GptHistory` → case; sync clients receive the `conversationId` field → case.
  - Skills: mongoose-schema-safety, terreno-backend-tests

- [x] **T3** — Host tools, MCP tools, images and files
  - Depends on: T2
  - Files: ai/src/service/harnessChatTools.ts, ai/src/service/harnessChatTools.test.ts, ai/src/service/harnessChat.ts, ai/src/service/generateImageTool.ts (the AI SDK tool conversion, `toHarnessTools`, is covered in ai/src/service/harnessChatTools.test.ts)
  - Build: route tools and MCP tools (`chatTurn.ts:1248-1270`) are registered as harness tools when the routes are built (`replay: "never"` unless the tool declares otherwise). Frames: `{toolCall}` on `tool.started`, `{toolResult}` on `tool.finished`, `{image}` / `{file}` for tool outputs that carry them. Projected rows `tool-call` / `tool-result` with `args` / `result`. New option `createConversationTools({userId, historyId}) => Tool[]`, called whenever a turn step resolves tools, on any instance. `createRequestTools` (built from the HTTP request) cannot be rebuilt after a crash, so with `harness` it is ignored with a startup warning when `createConversationTools` is also set, and throws `harness-request-tools-unsupported` at startup when it is not.
  - Cases: the model calls a host tool → frames toolCall, toolResult, text, done in that order, and 4 projected rows; a tool throws → `toolResult` with the error, the turn continues; a fake MCP tool is callable; an image tool output → `{image}` frame with its url; lease expiry during a `never` tool → the model receives the interruption error and so does the client; `harness` + only `createRequestTools` → startup throws `harness-request-tools-unsupported`; user-scoped tool from `createConversationTools` (returns the owner's id) → after a lease expiry and a new harness instance, the resumed turn's tool sees the same `userId`.
  - Skills: terreno-backend-api

- [x] **T4** — Attachments and file uploads
  - Depends on: T3
  - Files: ai/src/service/harnessChat.ts, ai/src/service/harnessChatAttachments.test.ts, ai/src/types/harness.ts, ai/src/harness/agentLoop.ts
  - Build: `file` and `image` message part types in `HarnessMessagePart` (rendered to the model as AI SDK file/image parts). `attachments[]` become user-message parts; `data:` URLs go through `fileStorageService` as today.
  - Cases: an image attachment reaches the mock model as an image part and is projected with `url` and `gcsKey`; `blob:` → 400; `fileUploadsEnabled: false` → 403; `askResponse` with attachments → 400.
  - Skills: terreno-backend-api

- [x] **T5** — Asks and host-tool approvals pause and resume a harness turn
  - Depends on: T4
  - Files: ai/src/harness/agentLoop.ts, ai/src/harness/conversation.ts, ai/src/harness/clientTools.test.ts, ai/src/types/harness.ts, ai/src/service/harnessChatAsks.ts, ai/src/service/harnessChatAsks.test.ts, ai/src/service/harnessChat.ts, ai/src/harness/models/harnessConversation.ts
  - Build: harness client-side tools: a tool with no `execute` ends the turn with `finishReason: "client-tool"` and records the pending call on the conversation; `conversation.answerClientTool({toolCallId, result, requestId})` appends the tool result and starts the next turn. The facade maps `ask_<kind>` tools and `needsApproval` host tools onto it: `{ask}` last before `{done, pendingAsk}`, `GptHistory.pendingAsk` projected, `askResponse` answers, `{askResolved}` first. One ask at a time and `user_sent_message` cancellation as today.
  - Cases: each kind in `ASK_KINDS` round-trips; answering a non-pending ask → 409; a prompt while an ask is pending cancels it with `user_sent_message`; approval denied → tool result `{approved: false, reason}`; lease expiry while waiting → the answer after restart resumes the turn; another user's `askResponse` → 403; no token → 401.
  - Blast radius: harness agents without client tools → agentLoop suite unchanged.
  - Skills: terreno-backend-api, backend-test-env

- [x] **T6** — uiBlocks, prompt registry, sessions, sensitive, demo mode, trace parity
  - Depends on: T5
  - Files: ai/src/service/harnessChat.ts, ai/src/service/harnessChatParity.test.ts, ai/src/routes/gpt.ts, ai/src/service/conversationCredentials.ts, ai/src/configuration.ts, ai/src/service/keyedModel.ts, ai/src/service/keyedModel.test.ts, ai/src/service/harnessChatCredentials.test.ts
  - Build: port `uiBlocks` (prompt section, `{blocks}` validation frame, `{replace: "text"}`), `promptName` / `promptLabel` (admin only), `sessionId` / `x-ai-session-id`, `sensitive`, `surface: "compact"`, demo mode (`{text: DEMO_RESPONSE}`), and the trace (`traceId` on prompts; harness spans nest under the observability trace). `x-ai-api-key`: held in an in-process map keyed by conversation id, expiring 24 h after its last use, never written to Mongo, logs or spans; a newer header replaces it. A turn that needs the key on an instance that does not hold it (crash resume elsewhere) ends with frame `{error: "per-request-api-key-missing"}` and `done`, and the next prompt with the header works (D4).
  - Cases: one table-driven supertest per behavior comparing the harness engine's frame types and projected fields with the legacy engine's for the same input; `x-ai-api-key: k1` → the model resolver receives `k1`; no Mongo document contains `k1`; a resumed turn on a new harness instance without the key → `{error: "per-request-api-key-missing"}` then `done`, and the next prompt with `k1` answers; 24 h after the last use (fake clock) → the in-memory entry is gone; log and span spies never contain `k1`.
  - Skills: terreno-backend-api, ai-prompt-governance

- [x] **T7** — Durable resume from harness events, any instance
  - Depends on: T6
  - Files: ai/src/routes/gpt.ts, ai/src/service/gptResume.ts, ai/src/service/gptResume.test.ts, ai/src/service/harnessTurnFrames.ts, ai/src/service/harnessTurnFrames.test.ts
  - Build: on a harness-backed history, `GET /gpt/histories/:id/stream` replays and tails the conversation's events. `Last-Event-ID` resumes after that event seq. `offset > 0` keeps its legacy meaning (D8): the route sends `{replace: true, text}` with the whole reply so far, then live frames. A finished turn returns the remaining text and `done` at once.
  - Cases: disconnect after 2 of 5 deltas, resume on a second `TerrenoApp` on the same replica set with `Last-Event-ID` → the remaining text exactly once, then `done`; `?offset=12` → `{replace: true, text}` with the whole reply so far, then the rest exactly once (D8); after the turn finished → text + `done` immediately; runner abandoned mid-turn (expired lease), new harness started → the turn completes and the stream ends with `done`, one assistant prompt; another user → 403; no token → 401.
  - Skills: terreno-backend-api, backend-test-env

- [x] **T8** — `interrupt: true`, server-side queueing and foreground/background abort
  - Depends on: T6, T7
  - Files: ai/src/routes/gpt.ts, ai/src/routes/gptHistories.ts, ai/src/service/harnessChat.ts, ai/src/service/harnessChatControl.test.ts, ai/src/service/harnessChatControl.ts, ai/src/harness/ownership.ts, ai/src/harness/ownership.test.ts
  - Build: on the harness engine, `/gpt/prompt` with `interrupt: true` aborts the history's active turn task (`harness.abort`, which reaches a turn running on another instance), the projection saves that reply with status `interrupted`, its partial text and cancelled results for unanswered tool calls, the interrupted stream ends `{interrupted: true}` then `{done}`, and the new prompt starts a turn that sees the partial reply. A turn that has not stopped within `interruptWaitMs` (default 10 s, as in #1781) is marked interrupted anyway. A prompt without `interrupt` while a turn is busy is queued on the conversation (harness `whenBusy: "queue"`) and its stream attaches to its own turn when it starts. `abort` instanceAction on `gpt/histories` (`Permissions.IsOwner`: the owner or an admin; body `{reason?, scope?: "foreground" | "all"}`): `foreground` aborts the active turn task; `all` also aborts every background task the conversation owns; the stream ends `{interrupted: true}`, `{done}`.
  - Cases: `interrupt: true` mid-reply → the first stream ends `{interrupted: true}`, `{done}`; the reply is projected `interrupted` with the text so far; an open tool call gets a cancelled result; the new turn's model request contains the partial reply; the same on a second `TerrenoApp` instance on the same replica set; a turn that ignores the abort for 10 s (fake clock) → marked interrupted; resume stream on an interrupted reply → treated as finished; a second prompt without `interrupt` while busy → answered after the first, two assistant prompts in order; abort foreground → `{interrupted: true}`, `{done}`, the next prompt works; abort `all` with a background child task running → both aborted; abort while idle → 409 `harness-conversation-idle`; a user who is neither the owner nor an admin → 403; an admin who is not the owner may abort (Terreno's `IsOwner` admits admins, as on every owner route); no token → 401; the frame sequence for `interrupt: true` equals the legacy engine's for the same input (#1781 tests as the reference).
  - Skills: terreno-backend-api, model-router-actions

- [x] **T9** — Opt-in `{view}` frames
  - Depends on: T8
  - Files: ai/src/service/gptViewState.ts, ai/src/service/gptViewState.test.ts, ai/src/routes/gpt.ts, ai/src/types/index.ts
  - Build: `GptChatViewState {historyId, status: "idle" | "busy", messages: GptHistoryPrompt[], streaming?: {text, toolCalls}, queued: number, pendingAsk?}` reduced from the projection plus live deltas. Sent as `{view}` on connect and after each turn boundary, only when the request has header `x-terreno-chat-view: 1`.
  - Cases: reducer units (deltas, tool start/finish, turn end, queue counts); two streams with the header on one history → identical `view` frames at each boundary; joining mid-turn → the first frame is `view` with `streaming.text` equal to the text so far; a request without the header gets exactly the frame types the legacy engine sends (set comparison).
  - Skills: terreno-backend-api

- [x] **T10** — History routes on the projection: ratings, title, delete, writes, headless turn
  - Depends on: T9
  - Files: ai/src/routes/gptHistories.ts, ai/src/routes/gpt.ts, ai/src/service/harnessChatHistory.test.ts, api/src/sync/executors.ts
  - Build: on harness-backed histories: ratings (`PATCH /gpt/histories/:id/rating`) and title work as today; delete soft-deletes the history and marks the conversation deleted; transcript fields in `PATCH /gpt/histories/:id` and sync pushes (`prompts` except `prompts.N.rating`) are dropped with a debug log, not rejected; `POST /gpt/histories` with `prompts` creates the history and migrates it at once (T2); `POST /gpt/histories/:id/turn` and `GET /gpt/histories/pendingAsks` run on the harness, buffered.
  - Cases: rate index 1 → stored and trace feedback recorded; rename; delete, then `/gpt/prompt` with that id → 404; PATCH with `prompts` → 200, prompts unchanged; sync push with a changed prompt text → unchanged on the server, and the pushing syncdb client (fake transport) receives a delta that restores its local `prompts` with no conflict left in its outbox; POST with 2 prompts → conversation with 2 messages; headless turn → `{historyId, text, title?, pendingAsk?}`; non-owner on each route → 403; no token → 401.
  - Skills: terreno-backend-api, model-router-actions

- [x] **T12** — `useGptConversation` hook in `@terreno/syncdb/react`
  - Depends on: T9
  - Files: syncdb/src/react/useGptConversation.ts, syncdb/src/react/useGptConversation.test.tsx, syncdb/src/react/sseReader.ts, syncdb/src/react/sseReader.test.ts, syncdb/src/react/index.ts, docs/reference/syncdb.md
  - Build: `useGptConversation({historyId?, baseUrl?, authProvider?})` → `{view, isStreaming, error, send({prompt, attachments?, interrupt?}), abort({scope?}), answerAsk(response), reconnect()}`. Sends `x-terreno-chat-view: 1`. Parses `id:` / `data:` frames (`sseReader`). With no `{view}` frames (legacy engine), builds `view` from `text`, tool and `done` frames. Reconnects with `Last-Event-ID` (backoff 1, 2, 4 s; at most 5 tries). Uses the session token from the shared `authProvider`.
  - Cases: fake fetch stream view/text/done → `view` updates and `isStreaming` false at `done`; drop after id 7 → reconnects to the resume URL with `Last-Event-ID: 7`; a stream with only `text` + `done` frames → `view.messages` ends with the reply; 401 → `error` set, no reconnect; `send({interrupt: true})` puts `interrupt: true` in the body; a `{interrupted: true}` frame marks the reply interrupted in `view`; unmount closes the reader.
  - Skills: terreno-frontend-tests, terreno-data-fetching

- [x] **T13** — example-backend chat on the harness + example-frontend on the hook
  - Depends on: T10, T12
  - Files: example-backend/src/server.ts, example-backend/src/api/ai.ts, example-backend/src/ai/chatDemoModel.ts, example-frontend/app/(tabs)/ai.tsx, example-frontend/e2e/helpers/mockGpt.ts, example-frontend/e2e/ai-chat.spec.ts, example-frontend/e2e/ai-chat-harness.spec.ts, example-frontend/playwright.config.ts, scripts/ci/e2eAffected/shards.ts, scripts/ci/circleci-concurrency.test.ts, .circleci/continue-config.yml, example-backend/src/harness/clinicModels.ts
  - Build: example-backend passes its harness to the AI routes (it already disables the harness without a replica set, and chat then stays on the legacy engine), moves `createPerRequestTools` (`example-backend/src/api/ai.ts:842`, the per-user todo tools) to `createConversationTools`; the chat screen's pasted Gemini key keeps working through the in-memory store (one backend process in e2e). `CHAT_DEMO_MODEL=true` selects a deterministic chat model (scripted text, one tool call, one choice ask), set in the Playwright backend env like `CLINIC_DEMO_MODEL`. ai.tsx drops `readSseEvents`, `resumeStream` and `findStreamingReply`, renders from `useGptConversation().view`, and keeps #1781's Queue and Send now wiring (Send now → `send({interrupt: true})`). `mockGpt.ts` frames gain `id:` lines. New spec added to all three shard lists.
  - Cases: E2 (including a todo tool call that lists only the signed-in user's todos) and E4.
  - Skills: terreno-frontend-tests, verify-ui-changes

- [x] **T14** — Crash, reconnect and multi-client proof
  - Depends on: T13
  - Files: example-backend/src/ai/harnessChat.crash.test.ts, example-frontend/e2e/ai-chat-harness.spec.ts
  - Build: E1 follows `clinicalIntake.crash.test.ts`: spawn the real API with a slow demo chat model, start a prompt, SIGKILL mid-reply, restart, resume over HTTP. E3 adds the dropped-connection and two-context tests to the harness spec.
  - Cases: E1 and E3 as described in E2E tests.
  - Skills: backend-test-env, verify-ui-changes

- [x] **T15** — Docs, user guide, changelog
  - Depends on: T14
  - Files: docs/user-guide/ai/chat.md, docs/reference/ai.md, docs/explanation/durable-agent-harness.md, docs/how-to/run-mongodb-migrations.md, changelog/unreleased/durable-gpt-chat.md, docs/tasks/durable-agent-harness.md
  - Build: reference for the harness engine (options, `commitWriters`, facade rules, projection rules, `interrupt` and queueing on the harness, `abort`, the view header, unsupported request tools and per-request keys), migration how-to with the order and `down` limits; user guide G1 in on-screen words; mark 4.1–4.3 done in the parent task list (4.3 now names `useGptConversation` in `@terreno/syncdb`).
  - Cases: none (untestable: prose); the `docs-audit` skill reports no undocumented export.
  - Skills: update-docs

## Assumptions

- `chatAgent` defaults to an agent named `terreno.gpt.chat` whose model comes from the
  request body's `model` or the AIService default, snapshotted per conversation.
- The hook lives in `@terreno/syncdb/react` because it owns the request client and
  session (rtk was removed in Terreno 58).
- The SSE `id:` line is ignored by clients that read only `data:` lines (as
  example-frontend's current parser does), so adding it does not change the contract.

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q2 | Remove the legacy in-request engine later? | Keep it, no deprecation warning yet | Apps without a replica set cannot run a Harness | Add a deprecation log now and plan removal | T1 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Harness-native chat client API for new apps | D1 kept the facade | M | T12 |
| X2 | Chats shared by several users | "multiplayer" read as multi-user | L | T9 |
| X3 | Remove the legacy engine | Q2 | M | T13 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 (durable) | What does Phase 4 do to the public `/gpt` chat API? | Keep `/gpt/*` as a facade over the harness (2026-12-02) | No breaking change; GptHistory becomes a projection |
| D2 | GptHistory migration strategy | One-shot migration at deploy (2026-10-02): `migrate:up` is a step of the deploy that turns the harness on; on-demand migration is only a safety net | T2 |
| D3 | One PR per phase | Yes (2026-12-01) | This IP ships alone |
| D4 | How does a per-request API key work on the durable engine? | Memory only (2026-12-02) | T6: no secret at rest; a crash resume elsewhere asks the client to resend |
| D5 | Build order | 3 → 4 → 5 → 6 (2026-12-02) | This phase is built second, after Phase 3 merges |
| D6 | PR #1781 (GPT chat Queue / Send now) overlaps this phase | "Adopt #1781, replan" (2026-12-04) | The facade keeps #1781's `interrupt: true` contract; T8 rewritten; the planned GPTChat Stop task removed; this phase builds after #1781 merges, branched off Phase 3 |
| D7 | How does a new chat recover when its first send is cut before any response? | "Client mints the chat id first" (2026-12-07) | The client mints the GptHistory ObjectId before the first `/gpt/prompt` and sends it as `historyId`; `/gpt/prompt` (both engines) accepts an unknown, well-formed `historyId` as a new chat owned by the caller, so any dropped send can resume by id. An id owned by another user stays 403; a soft-deleted id stays 404 |
| D8 | `?offset=N` on the durable engine: text from character N, or the legacy whole-text replace? | The legacy contract (2026-12-09): `offset > 0` sends `{replace: true, text}` with the whole reply so far | D1 requires the legacy frames, and the legacy route has always replaced the whole text (a client's placeholder can be stale, so a suffix from N could duplicate or lose text). T7's earlier "text from character N" wording contradicted D1 and is amended |
| D9 | Shipped beyond the plan: `GptRequestClaim` | A retried `x-request-id` takes a claim and joins the turn it started (2026-12-09) | A client retry after a cut connection must not repeat uploads, the key or an interrupt |
| D10 | Shipped beyond the plan: `isModelAllowed` / `isExampleChatModelAllowed` | The route refuses a model the app cannot use with 400 before storing anything (2026-12-09) | A model snapshotted per conversation would otherwise break every later turn of the chat |
| D11 | Shipped beyond the plan: `[sensitive]` redaction | A sensitive chat's follow-up calls store and log `[sensitive]` placeholders, errors included (2026-12-09) | Turn-level sensitivity must hold for every call the turn makes, or PHI leaks into AIRequest, traces and logs |
| D12 | Shipped beyond the plan: `headlessTurnTimeoutMs` | `POST /gpt/histories/:id/turn` answers 504 when the turn has not finished in time (2026-12-09) | A durable turn can outlive the request; the action must not hang |
| D13 | Shipped beyond the plan: skills and `generate_image` on the harness | Both run on the durable engine with the legacy frames (2026-12-09) | D1 requires feature parity for chats moved to the harness |
| D14 | Shipped beyond the plan: `onOutcomeCommit`, `addTurnAbortHandler` | Harness hooks to write inside the outcome commit and before an aborted turn frees its conversation (2026-12-09) | A pending ask and an interrupted reply must land atomically with the turn's end |
| D15 | Review round 6: failure writes on task definitions | A turn's final failure commit puts the answered ask back (`withFailureWrites`) on every no-output failure (2026-12-09) | A failed answer must not lose the question the user answered |
| D16 | Review round 6: `HarnessConversation.closed` | Deleting a chat closes its conversation before aborting, and every claim and enqueue is fenced on it (2026-12-09) | A prompt admitted while delete waits must not start a turn |
| D17 | Review round 6: files-answer bytes in `HarnessAttachmentPiece` | Bytes nothing can store are kept in 4 MiB pieces, deleted with the turn's end (2026-12-09) | Valid files together can exceed Mongo's 16 MiB document limit |
| D18 | Review round 6: turn-bound tool scope | `HarnessConversationToolScope.turnTaskId`; tools read the running turn's key, and `sessionIdOf` its session (2026-12-09) | A queued request must not change the running turn's tools |
| D19 | Review round 6: conversation-tool filtering | `/gpt` drops a conversation tool with no `execute`, an `ask_` name, or approval while asks are off (2026-12-09) | Such a call would pause the turn with nothing for a client to answer |
| D20 | Review round 6: tool context and media | `HarnessToolApi.loadMessages()` feeds adapted tools' `messages`; the `{view}` carries tool media and the transcript keeps a stored or linked tool file (2026-12-09) | Parity with the legacy engine's tool contract, and late-joining views |
| D21 | Review round 7: a sensitive chat's failed model call | The turn stores, streams and spans `[sensitive] The model call failed`, its attempts keep no provider text, and the log gets an opaque `errorRef` the span also carries (2026-12-10) | A provider error can quote the request; D11 covered only follow-up calls |
| D22 | Review round 7: host tool `toModelOutput` | The durable engine sends the model what a host or MCP tool's own `toModelOutput` returns, without the facade's stored-file fields; an async serializer gets a fixed error text, never the raw result (2026-12-10) | T3 tool parity: a serializer that hides fields must hide them on both engines |
| D23 | Review round 7: `needsApproval` predicates | Harness tools take `needsApproval` as a per-call predicate; with asks off `/gpt` keeps a predicate host tool and answers a marked call `{approved: false, reason: "approval_unavailable"}` (2026-12-10) | Matches the legacy engine, which evaluates the predicate per call and never drops the tool |
| D24 | Review round 7: an answer for an unknown history | 404 before any claim, key or conversation is written, whether or not `createModelFn` is set; D7's minted-id creation applies to a prompt only (2026-12-10) | Legacy passes `createIfMissing: !askAnswer`; an answer must not create an empty chat |
| D25 | Review round 7: `?offset` with `uiBlocks` | D8 holds for held block replies too: the finished reply is sent once as `{replace: true, text}`, even when empty (2026-12-10) | A stale partial placeholder must be replaced, never appended to |
| D26 | Review round 7: block drafts in the projection | The projection writes a block reply's row with empty text; only the finalizer stores the validated, sanitized document; a failed request's block reply keeps an `error` row with empty text. A draft is a reply that parses or has a bare `blocks:` (or `blocks: [`) line, so a plain chat's prose keeps its text (2026-12-10) | The reference promises html is sanitized before storage, and the history is a sync collection |
| D27 | Review round 7: a turn stopped before its first delta | Send now or Stop before the model sent any text or tool call saves one empty `interrupted` row for that turn; a block reply stopped while the finalizer holds it ends `interrupted` with empty text (2026-12-10) | A reload or a second browser must show how the turn ended, and a held draft must never become a blank complete reply |
| D28 | Review round 7: `useGptConversation` after an error frame | The hook marks the reply failed but keeps applying frames until `done`, and resumes by GET if the stream drops after the error, so a restored ask or final view after the error reaches the client (2026-12-10) | A failed answer sends its restored ask and view after the error frame |
| D29 | Review round 8: where a tool's `toModelOutput` applies | It runs once when the result is recorded, awaited when async; its output is stored on the result (`modelOutput`) and every later request and compaction's summarizer read it, even when the tool is no longer offered. A serializer that throws or rejects gives the fixed error text (2026-12-10) | D22 held only while the tool was offered and never for compaction; an async serializer now works instead of always giving the fixed text |
| D30 | Review round 8: `createConversationTools` predicates with asks off | D23 applies to harness-native conversation tools too: a predicate tool is kept, and a marked call (or a throwing predicate) answers `approval_unavailable`; only `needsApproval: true` is dropped (2026-12-10) | One rule for every kind of tool |
| D31 | Review round 8: which model calls a sensitive chat redacts | Every one, through one helper (`redactModelFailure`): turn request and fallback, block repair, title (its `AIRequest`), compaction and the legacy engine's stream. Each stores, streams, spans and logs only `[sensitive] The model call failed` plus an opaque `errorRef`. A compaction is sensitive when any turn that wrote the conversation ran under a sensitive trace (2026-12-10) | D11 and D21 left compaction, the legacy stream and the `AIRequest` failure row without a ref, and compaction never knew the conversation was sensitive |
| D32 | Review round 8: which chats hold block drafts | `HarnessConversation.uiBlocks` is set from the route when the chat starts (and on its next prompt when unset). A blocks chat holds every raw reply until the finalizer stores it, on the projection, a Stop (streaming or finalizing), failure replay and resume, through one rule (`isHeldReplyText`); a plain chat holds none. An unset flag keeps D26's draft test (2026-12-10) | Supersedes D26's text test for flagged chats: a plain chat's `blocks:` line was lost, and a blocks chat's prose draft could reach the history on Stop or failure |
| D33 | Review round 8: fence the chat finalizer and Stop on the turn's outcome | The finalizer saves the reply, the title and the ask only inside the outcome commit (`onOutcomeCommit`); Stop writes in one transaction that does nothing when the turn already completed. Every stopped turn ends with one `interrupted` assistant row, a tool-only turn included, and a committed `complete` reply of a stopped turn becomes `interrupted` (2026-12-10) | A Stop during titling or repair left a title and a `complete` reply on an aborted turn, and a tool-only turn ended with no Stopped reply |
| D34 | Review round 8: migration database, transcript corrections, id spelling | `migrateGptHistoriesToHarness` throws for a `db` other than the one the models use. A transcript write a harness-backed history drops is corrected (its `updated` bumped) only in `postUpdate`, after the update is accepted. `/gpt/prompt` lowercases `historyId` at ingress and the request claim keys on the normalized id (2026-12-10) | The scan could read another database than it migrated; a refused or stale push still moved the history's order and sync seq; two spellings of one id could both claim a request |
| D35 | Review round 9: sensitivity is per conversation | Once any turn that wrote a conversation ran under a sensitive trace, every model call on it redacts as a sensitive turn does, through one check (`isSensitiveModelCall`): turn request and fallback attempts, block repair, title and compaction. The legacy engine keeps the per-turn flag (its traces may live in an external backend it cannot read back). Every error a turn, tool call or compaction throws or records has the turn's key redacted at one choke point in the agent loop (compaction's summarize phase with the key it uses), and `/gpt`'s conversation tool factory has every key it was handed redacted from what it throws (2026-12-10) | A later unflagged turn's provider error could quote an earlier sensitive turn's text, and a tool factory, source or tool error could store the caller's key |
| D36 | Review round 9: one tool-call gate | Every tool call passes one ordered gate in the turn's fan-out and again in its call task (a recovered call included): the turn's key (`per-request-api-key-missing` before any effect, an approved resume included), tool resolution (an error fails the turn rather than running the call without its approval rule), one decision per call stored on the turn before any call runs and reused on every replay (a call task runs only what its decision allows, and fails when its tool gained an approval rule since), and the transcript the model request saw before hooks, selected by the call's own turn (2026-12-10) | A resolver failure ran an approval tool unapproved, a replay re-asked a changed predicate, a resumed call ran without the caller's key, and a reused call id or a loaded attachment gave the predicate a different transcript |
| D37 | Review round 9: one replace rule for a held reply's resume | A non-view resume whose client may show a placeholder of unknown text over a held (blocks) reply, `offset > 0` or a cursor whose event expired, ends with one `{replace: true, text}` whether the turn finished or was stopped (`{replace: true, text: ""}` before `{interrupted}`). A cursor that names a live event keeps the exact frame stream, and a view client gets the server's view (2026-12-10) | A positive-offset resume of a stopped held reply ended with `{interrupted}` only, leaving the client's stale placeholder |
| D38 | Review round 9: compaction of a result recorded before `modelOutput` | Compaction describes a successful tool result as replay does, through one helper (`toolModelOutputOf`): the stored `modelOutput`, else the tool's `toModelOutput` applied lazily (the tools are resolved only when such a result is in range), else a loader's `storedToolResult`, else the raw output of a known tool with no serializer. A result whose tool cannot be resolved gets a fixed placeholder, never its raw output. Replay still sends an unknown tool's raw output, unchanged (2026-12-10) | Older and migrated rows sent fields their serializer hid to the summarizer |
| D39 | Review round 9: the title a finished turn reports | The finalizer no longer carries the generated title in its result; every stream's `{done}` reports the title the history holds once the outcome commit lands, so a rename made while the title was generated wins, as the legacy engine's read-back does (2026-12-10) | The frame reported the generated title though the conditional write kept the user's |
| D40 | Review round 10: what a tool-call decision is bound to | Every decision is bound to the call's exact identity: turn, step, place in the step, id, tool and a hash of its input. A resumed approval covers only the seeded call with the approved tool and input; a step whose calls repeat an id fails before any runs; a `beforeTool` rewrite of an approved call fails, and of a predicate-cleared call asks the predicate again; a call stored `unknown` fails `Unknown tool`; `approvalGate` memoizes per call task and arguments; replay, compaction and the unpaired-part filter pair each result with the call it answers by order and turn (2026-12-10) | A provider can reuse a call id, so an id-only binding let one call's approval, decision or input apply to another |
| D41 | Review round 10: sensitive coverage of forks, structured output and immutable errors | A fork is sensitive when any turn that wrote a message it inherits (each ancestor up to its fork seq) ran under a sensitive trace. A structured-output failure (SDK schema check, JSON parse, agent schema) on a sensitive conversation stores the placeholder and an `errorRef`, and `rt.runAgent`'s schema diagnostic for a sensitive subagent does too. `redactCredential` returns a redacted copy, with the original's prototype and symbol markers, of an error it cannot change, and every caller uses the value it returns (2026-12-10) | A fork's provider error, a schema diagnostic or a frozen provider error could carry sensitive text or the caller's key |
| D42 | Review round 10: D7's access rules in demo mode | Both engines check a named history before the demo reply: another user's is 403, a soft-deleted one (or an unknown one an answer names) 404, and on the legacy engine a durable chat is 409, with no AI service and no model factory as with one (2026-12-10) | Demo mode answered any id, so it skipped the contract every other path keeps |
| D43 | Review round 11: one safe-failure rule for storage and provider errors | `redactCredential` returns the same redacted value every time it reaches an object (repeats, cycles, frozen errors). A stored file that fails to sign keeps its stored URL on every stream, view and history read, logged by file ref and `errorRef`. A `/gpt/prompt` failure that is not an `APIError` sends `prompt-failed` with an `errorRef`, and the legacy resume `resume-failed`; neither logs the error text. A failed structured output writes a failed LLM span (`status: "error"`), and on a sensitive conversation stores `[sensitive] The model's answer did not match the requested structure` with the `errorRef` on the span; a sensitive subagent's schema failure names its ref in the message and on `errorRef` (2026-12-11) | A frozen error reached twice kept the key, a signing error ended the POST stream with the storage text, and a sensitive schema failure wrote an `ok` span with the raw answer |
| D44 | Review round 11: approvals bound to what they approved | A call task whose call a `needsApproval` predicate cleared fails when its tool now has `needsApproval: true`. A stored approval keeps a hash of its key and payload, and a replay that asks again with other data gets `approved: false`. In `beforeTool`, once a hook that bears an approval (it called `api.approval`, or its extension's `approvals` names the tool) lets a call through, no later hook may change its arguments, and that hook may not change the ones it was handed (2026-12-11) | A recovered call ran on a stale "no approval needed" decision, an approval for one payload applied to another, and an `approvalGate` approval let a later hook run arguments nobody approved |
| D45 | Review round 11: one pairing rule for reused provider ids | Every place that matches a tool result to its call pairs them by order and turn (`pairToolParts`), never by id alone: Stop's cancelled results (read inside its transaction, and marked with the stopped turn's `streamId` so a retry adds none twice), the aborted-call marking, the projection's ask rows and their settling (only the latest row with the id), the restored answer (only its own result and ask row), the `{view}` reducer (a frame for a call still waiting on its result replaces it; any other is a new call), the legacy paused-step completion, the legacy engine's interrupted results and tool spans, the migrated approval's row, and the migration's pending ask (the latest call with the id, answered only by its own result) (2026-12-11) | A provider can reuse a call id across turns and steps, so an id-keyed set or filter skipped a cancel, settled or reopened the wrong ask, or merged two calls |
| D46 | Review round 11: the ask and the reply land even when the follow-ups fail, and the view's ask is the history's | A chat turn's finalizer runs the follow-up model factory, the block repair and the title as optional steps: a failure is logged by `errorRef` and falls back (no repair, no title), and the ask and reply projection still register. `{view}`'s pending ask is read from the history at every turn end; a turn's own ask no longer overrides it (2026-12-11) | A throwing host factory dropped the ask projection and blanked a held reply, and replaying an older finished turn put back an ask the user had answered |
| D47 | Review round 11: one fence between the engines at cutover | Every legacy-engine `GptHistory` write filters on `conversationId: null` (`onLegacyEngine`); an append that the fence refuses answers 409 `history-on-durable-engine`. The migration marks rows still `streaming` as `interrupted` with `interruptRequested`, in its transaction. The repeated-send shortcut and the legacy `GET …/stream` answer the same 409 for a migrated chat, and the legacy stop does nothing for one (2026-12-11) | A legacy turn that loaded the history before the migration linked it went on writing its reply and rows to the history, where the durable transcript never saw them |
| D48 | Review round 11: uploads off means no answer file in storage, and the headless deadline covers preparation | A `files` answer's data URL files are uploaded only when `fileUploadsEnabled` allows it for the request; otherwise their bytes stay in attachment pieces. The durable headless turn races the whole request, preparation included, against `headlessTurnTimeoutMs` and answers 504 at the deadline; a run that ends later is logged by ref (2026-12-11) | An inline files answer wrote to storage on a host that had turned uploads off, and a host hook that hung before the turn started held the headless request open past its timeout |
| D49 | Review round 12: what an approval's hash compares | The hash covers the key and the caller's `bind` (canonical JSON after a JSON round trip), never `payload`: `payload` is display data stored once at the first request, so a replay whose payload holds a new timestamp or random id still matches. Without `bind` the decision covers the key alone; `approvalGate` binds `{toolName, args}`. An approval stored on master with no hash is accepted: its first read stores the hash of the request it answers with a conditional write, and later replays compare with it (2026-12-11) | Hashing the whole payload refused an approved request whose payload carried a timestamp, and refused every approval still pending at deploy |
| D50 | Review round 12: no provider or storage text in logs or answers, and a migrated chat stays sensitive | Every `streamText` call passes `streamErrorReadByCaller` as `onError`, so the SDK never prints the provider's error; each caller reads it from its stream and redacts it there. Every upload to storage runs through `uploadToStorage`: a failure is logged by `errorRef` and answers fixed text (`upload-failed`) with that ref and no `cause`, on both engines and on every upload path; skill file deletes and a failed migration log by ref. The GptHistory migration sets `migratedSensitive` when a copied reply's local trace is sensitive, and `isSensitiveModelCall` reads it on the conversation and every ancestor of a fork (2026-12-11) | The SDK's default `onError` wrote a sensitive legacy failure to the process log, an upload failure sent the storage error to the client, and a migrated chat lost its sensitive history |
| D51 | Review round 12: an answer settles only the ask it consumed, and a call counts as itself | `answerClientTool` takes `startWrites`, run in the transaction that claims the pending call and starts the turn; `/gpt` settles the history's ask there (approval answers and prompt cancels), so the started turn cannot have asked again with the reused id yet. A stop clears an unanswerable ask only when its `created` time is the one it read. `generate_image` numbers a call by its call task among the turn's `generate_image` call tasks, and finds the call's turn from that task. The legacy engine's model input pairs each ask call with its own answer by order and turn (`pairToolParts`) (2026-12-11) | An old answer or cancel cleared the next ask after the new turn wrote it, a reused id counted twice as call 1, and a legacy chat replayed a later answer for an earlier ask |
| D52 | Review round 12: every route chat option reaches the durable turn | `toolChoice` and `maxSteps` travel as turn settings (`settings.toolChoice`, `settings.maxSteps`), written onto the conversation's agent snapshot when the turn starts, and `toolChoice` is sent with both model calls (stream and structured) whenever tools are offered. A prompt or answer whose turn is accepted saves its `projectId` on a history that has none, with a conditional write. Checked: every other `GptRouteOptions` field already reaches the durable engine, except the legacy stream-row timings (`streamPersistIntervalMs`, `streamResumeFirstTurnWaitMs`, `streamStaleAfterMs`), which the event log replaces (2026-12-11) | Durable chat dropped the route's tool policy and step cap, and a project first named on a later prompt or answer applied to one turn only |
| D53 | Review round 12: cutover and Send now races are fenced at the write | The write that links a history to its conversation (the migration and the first durable send to an empty history) bumps the history's `__v`, so a transcript save the legacy check admitted before the link fails its versioned save. `send` returns `queuedBehind`, the turn running when its entry was queued, read by that same write, and Send now stops exactly that turn instead of one read before queueing. A legacy `/gpt/prompt` with `x-request-id` and `historyId` takes a `GptRequestClaim` (`legacy:` key space) before it saves anything; a request that finds it taken waits for the holder's reply row and streams it, and runs itself only when the holder released the claim (failed) or went stale (2026-12-11) | A PATCH could land on a migrated history; Send now could stop nothing (or a turn it was not sent against) when the running turn ended before the prompt queued; two instances retrying one legacy send both ran it |
| D54 | Durable `/gpt/prompt` acknowledges a queued prompt (parity pre-approval) | When the prompt is queued behind a running turn (also Send now), the stream sends `{queued: true, requestId, historyId}` at once, before the prompt's own turn starts. Durable engine only; the legacy engine never queues (2026-12-11) | The client had no signal its prompt was accepted until the queued turn started, so a later Send now was held behind it (D6) |
| D55 | Review round 13: an answer is bound to its turn | The conversation's claim that consumes a pending call, and the claim that settles one for a new prompt, match the call id and the turn that made the call (`pendingToolCall.turnTaskId`). The facade passes the turn of the call it read and checked; the `{view}` pending ask carries `turnTaskId`, and an `askResponse` may name it (409 when it names an earlier turn's ask) (2026-12-11) | A provider can reuse a call id in a later turn: a delayed answer, or one checked against an earlier read, could consume the newer call |
| D56 | Review round 13: a migrated chat whose sensitivity is unknown counts as sensitive | A legacy `GptHistory` keeps no sensitive flag; only a reply's local trace knows. The migration sets `migratedSensitive` when any reply's local trace is sensitive, and also when any reply has no `traceId` or its trace is not in the local store (an external observability backend, observability off, an expired trace) (2026-12-11) | Reading sensitivity only from local traces migrated a sensitive chat as unsensitive on hosts without local observability |
| D57 | Review round 13: a request claim is kept alive, rechecked after it is taken, and a queued retry is acknowledged | A `GptRequestClaim` has a `holder` id; the holder refreshes `claimedAt` every third of the stale window until it releases (failed) or stops (accepted or finished), and releases only its own claim. Both claim loops (legacy and durable) share one step: read the request's reply, turn or queue entry, else take the claim, then read again and release when the holder finished in between. A durable retry that finds its request queued sends `{queued}` once (2026-12-11) | A live holder with a slow first part was taken over after two minutes; a retry that read before the holder's release ran the request again; a retry whose `{queued}` was lost held a later Send now behind its turn |
| D58 | Review round 13: chat lifecycle races keep the transcript and the chat consistent | A first send links an empty history only while it is not deleted (`linkableHistoryFilter`), and a delete reads the link again after its soft delete, so a link from either side of the delete is closed with it. A fork marks its parent `hasForks` in the fork's transaction; a migration rollback keeps a forked conversation and its delete filters on the flag. A project a prompt or an answer names is written by `acceptWrites`, in the transaction that starts its turn or queues it, so a queued prompt's project is stored before `{queued}` (2026-12-11) | A delete racing a link left a live conversation for a deleted chat; a rollback deleted messages a fork still read; a queued prompt's project was lost if the process stopped before its turn |
| D59 | Review round 13: the client answers the ask it shows, by its turn | `useGptConversation.answerAsk` sends `askResponse.turnTaskId` from the pending ask it answers (the `{view}` frame's, or the one `reset` seeded from the saved history) when the call ids match. A pending ask named again takes its turn only from the new source, never from an earlier ask with the same call id. The example app pairs each answered ask with the first result row after it with its call id, stopping at the next call that reuses the id (2026-12-11) | The client never named the turn, so a delayed answer could still reach a later ask; a reused call id showed the first answer on every ask that reused it |
| D60 | Review round 13: a delete that loses a race to a link answers 409 | A soft delete through `modelRouter` saves on the `__v` it loaded (synced models use optimistic concurrency); a write after the load now answers `409 delete-conflict` and deletes nothing, instead of a 500 `VersionError`. On `/gpt/histories` that write is the link of a migration or of a first send (both bump `__v`, D53); the client retries and the retry closes the linked conversation. A send whose migration or link lands after the delete stays a 404 (2026-12-11) | A delete racing the migration of a non-empty history returned 500 |
| D61 | Review round 13: the headless turn is bound to the turn that asked | `GptHistory.pendingAsk.turnTaskId` records the turn that made the pending call (written by the finalizer and by the restore of a failed answer's ask), and `GET /gpt/histories/pendingAsks` lists it. `POST /gpt/histories/:id/turn` takes an optional `turnTaskId` in `askResponse`, or beside `toolCallId` and `buttonId` (`@terreno/blocks` `turnRequestSchema`). A press naming another turn's ask than the history's gets 409; an answer or press without one is bound to the turn of the history's pending ask when it has that call id, and the facade's turn-bound claim (D55) does the rest (2026-12-11) | The headless endpoints carried no turn, so a reused call id could still answer the wrong ask there |
| D62 | Review round 14: the client knows an ask by its turn, scopes state to its chat and account, and follows an idle chat | `useGptConversation` matches asks with one predicate (call id, and turn when both sides name one) when it merges a view's pending ask, marks a row, takes an `{ask}` frame or a `{done}` pending ask, and answers. `GPTChat` pairs each tool call with the first result after it with its id, never past the next call that reuses the id, and the live reply ends only at a result paired with a resolved ask. The example AI screen is keyed by the signed-in account; votes go through the rating mutation with `unwrap` and, like comments and refreshes, apply only while their chat and account are still open (`applyToOpenChat`), keyed by chat and index. `GPTChat` keeps a first send's queue when its id lands, even if sync already listed the chat, and drops it when the host's `chatSession` changes (a switch from the host's own picker). `useGptConversation` takes `followVersion` (the synced row's `updated`): a change while idle re-reads the chat's stream (2026-12-11) | A replayed older ask supplied the card of a newer ask with the same call id; a reused id hid a live reply's boundary; another account saw the last one's notices and files, and a refused vote showed as saved; an idle chat on a second browser never showed a turn sent from the first |
| D63 | Review round 14: failure logs never carry an error's text | Every `logger` call in `@terreno/ai` that reports a failure goes through `logFailureRef` (fixed text, the error's name, an opaque `errorRef` and non-content ids): the harness runner, recovery, phase retries and commits, abort handlers, delta writes and event streams, a late Send now or Stop abort failure, chat turn saves, sink exports and model listing. A sensitive call's `AIRequest.metadata` keeps an allowlist of content-free keys (`finishReason`, `rawModelTextCaptured`, token counts), so a failed structured call no longer stores its system prompt. `logSafety.test.ts` fails on any new log call that prints an error's text (2026-12-11) | A failed sensitive structured call stored its system prompt, and a late abort failure logged database text |
| D64 | Review round 14: a Send now's stop is durable | `conversation.send({stopRunning: true})` records the turn running when the entry queued as `queued[].stopTurnTaskId`, in the transaction that queues it; Send now sets it with `queueFirst`. The sender still stops that turn at once. A retry with the same `x-request-id` that finds the entry queued (`claimChatRequest`'s acknowledgement) stops the recorded turn, and the harness queue sweep (on every recovery pass) stops it once the entry is `QUEUED_STOP_GRACE` (30 s) old, unless the turn ended or a live aborter holds its abort claim. Stopping is idempotent: a turn that ended is left alone, and the entry's own turn is never the target. A request claim whose follow-up read fails is released, and an abort's wait timer is cleared when the abort fails at once (2026-12-11) | Send now was acknowledged durably but its stop lived only in the sender's memory, so a sender that died left the prompt waiting like Queue |
| D65 | Review round 15: no log line carries content | D63's rule covers every `logger` call in `@terreno/ai`, sensitive or not: a failed structured call (any sensitivity), a legacy chat turn's failure and stream error part, a rating's trace score, a thumbs-down review queue and the score index build log by `logFailureRef`; the access-controlled `AIRequest` row keeps a non-sensitive call's detail and its `errorRef`. A legacy stream part's debug line no longer prints the error. `logSafety.test.ts` also fails on a caught error logged as a value, a name bound to an error's text (`const errorMessage = error.message`) and a content key (`prompt`, `response`, `system`, `messages`, `content`, `text`, `input`, `output`) (2026-12-11) | A failed non-sensitive structured call logged its prompt, system prompt and raw reply, and a failed legacy turn logged the provider's error text |
| D66 | Review round 15: the client follows an idle chat by its saved content | A `reconnect()` whose first read is lost before any response, stalls, or gets a 5xx is retried within the stream's retry budget (a 401 or other 4xx still stops it, and a 404 after a lost try still means nothing is in flight). `useGptConversation` tracks the followed version with its chat: a `historyId` change or `reset()` seeds the next chat from the version named then, so two idle chats at the same version no longer swallow the second's first update. The new `followSaved` option (`{messageCount, pendingAsk?}` of the synced row) re-reads only when the row holds more messages than the view or a pending ask the view does not show, so the saves of the hook's own turn, during its stream or after `{done}`, in one sync delta or several, never cause a second read; the example AI screen passes it (2026-12-11) | An initial reconnect failure never retried; an equal-version chat switch swallowed the new chat's first update; every own turn caused an extra stream read after it ended |
| D67 | Review round 15: the client pairs tool rows and asks by occurrence | `useGptConversation` pairs and dedupes tool rows by occurrence within a turn, as the server's view reducer does (D40): a frame whose event id is at or before the latest one the run applied (a `{view}`'s included) is a replay; otherwise a call is a replay only while its id's latest call waits on its result, a result answers that open call, and a result with no row of its id in the turn shows alone once. Streamed rows drop the k-th of an id only when the turn's saved rows hold k, and a stopped reply or Send now cancels every open call, whatever ids they share. `answerAsk` takes the ask's `historyId` and refuses, before sending or setting `error`, an answer for another chat or another ask than the pending one (call id, or turn when both name one); `{askResolved}` shows a submitted answer only on the same ask. `GPTChat` keys an ask card by chat, asking turn, call and row, stamps `historyId` and `turnTaskId` on every `AskSubmission`, and hides an unpaired result row only for an ask with no answer row of its own (an approved tool's own result still shows); the example screen stamps the pending ask's chat and turn (`mapViewToChat`, `mapHistoryToChat`) and forwards them (2026-12-11) | A later step reusing a call id vanished while live and escaped Send now's cancel; an async `files` answer could land on another chat's ask with the same call id at the same row; an unpaired ask result showed as a raw tool row |
| D68 | Review round 15: a turn's identity comes from the turn, not the conversation's latest state | A turn task records whether it runs on the caller's key as its submission was accepted (`input.requiresApiKey`: its own key, or the chat's default then); a queued entry records it in the commit that queues it. `turnRequiresApiKey` reads it for the turn, its tool calls, subagents and compactions, and the finalizer gets it; the conversation's sticky `requiresApiKey` stays the default for later requests and for tasks no turn started. The pending call keeps the asking turn's `surface`, so an approval ask is rebuilt for that screen (legacy `approvals.surface`). An ask built from a pending call carries that call's `turnTaskId`: a failed answer's restored `{ask}`, `{done}` pending ask and the headless turn's `pendingAsk` name the turn that asked (none for a migrated call), never the failed answering turn. Settings written on claim (model, toolChoice, maxSteps, instructions) are read only while that turn holds the conversation, so they stay as they are (2026-12-11) | A keyed Send now made an earlier unkeyed queued prompt fail with `per-request-api-key-missing`; a restored ask's card named the failed turn and its answer was refused as stale; the headless response dropped the asking turn; durable approvals were always built for the full surface |
| D69 | Review round 15: recovery's Send now stop is bounded | Recovery stops the turn a Send now recorded through `boundedAbort`, the HTTP stop's wait (10 s; `testHooks.queuedStopWait` in tests): past it the turn is force-committed `aborted` (`forceAbortTask`, which marks its unanswered tool calls first), so a host or descendant abort handler that never returns cannot hold up the queue sweep, stale-conversation release or other conversations' queued turns. The HTTP stop uses the same helper. The other recovery passes (lease expiry, waits, stale conversations, queued starts) run no host handlers (2026-12-11) | A recovered Send now whose turn's abort handler never settled blocked `sweepQueuedConversations` for every conversation |
| D70 | Review round 15: the migration finds the paused occurrence of a call | `pendingToolCallFor` looks for the paused call only in the paused turn's own rows (from `pendingAsk.promptIndex`), so an earlier turn's finished call that reused the provider id neither answers nor stands in for it; an approval's host call missing there is added as its own occurrence. `approvalCallOf` takes the call the approval request follows (2026-12-11) | A pending legacy approval whose host call existed only in the paused turn's messages was dropped when an earlier finished call had the same id |
| D71 | Review round 15: `GET /gpt/tools` lists a durable chat's conversation tools | With a harness, the listing calls `createConversationTools` for the signed-in user (`userId` from `req.user`, `historyId` empty, `apiKeyOf` and `sessionIdOf` give undefined), drops what `/gpt` would drop, and ignores `createRequestTools` as the chat does; a failing factory lists none, logged by ref. Without a harness it lists `createRequestTools` as before (2026-12-11) | The example app's per-user tools vanished from the listing on the durable engine though chat still offered them |

## Sign-off

Status: approved 2026-12-02 (chat)
Scope additions D9–D20: approved 2026-12-10 (chat)
Scope additions D21–D28: approved 2026-12-10 (chat)
Scope additions D29 and later: pre-approved 2026-12-10 (chat) when a review fix only restores legacy-engine parity or closes a security or PHI gap; any other addition needs its own approval
Cut: 2 rounds, 19 findings: 19 fixed, 0 moved, 0 rebutted
