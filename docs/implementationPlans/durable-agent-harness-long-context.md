# Durable agent harness, Phase 3: long context

**Status:** Complete (PR #1779)
**Parent IP:** [durable-agent-harness.md](./durable-agent-harness.md) (approved; this file details its Phase 3)
**Issue:** #1503
**Branch:** `durable-agent-harness-long-context` (one PR)

The harness runs agents durably, but every model request loads the whole transcript
(`agentLoop.ts:727`: `find({conversationId}).sort({seq: 1})`, no limit) and nothing counts
tokens. A long-running agent (a personal assistant, a coding agent, a clinical case that
lasts weeks) eventually overflows its model's context window and fails. This phase lets a
conversation run indefinitely: old history is summarized in the background, a tool can
hand off to a fresh context, a conversation can fork at any message, and agents get
typed, durable documents that commit atomically with the transcript. Nothing is ever
deleted; the original messages stay readable and searchable.

## The idea

- **A context window per conversation.** History for a request is "the latest boundary
  (a compaction summary or a reset note), then every non-boundary message with
  `seq > boundary.coversToSeq`". Boundaries are ordinary `HarnessMessage` rows with a new
  `boundary` part, inserted in the same commit transaction as the rest of the transcript.
  Older messages are never deleted.
- **Token budget.** Agents declare `context: {contextWindow, reserveTokens,
  backgroundTokens}` (Pi Durable's names). The estimate is the last LLM span's
  `inputTokens` plus `ceil(chars / 4)` for messages added since. Past
  `contextWindow - reserveTokens - backgroundTokens` a compaction starts in the
  background; past `contextWindow - reserveTokens` the request waits for one. A provider
  "context too long" error compacts and retries once.
- **Compaction is a task that never waits on a turn.** `terreno.conversation.compact`
  summarizes incrementally: it folds the previous summary and the messages after it, in
  chunks that each fit the summarizer's window, into a new summary (its task result).
  Placement is separate. When the conversation is idle the compaction task commits the
  boundary itself; otherwise the next turn's request phase commits it before building
  history. When a request must wait (over the reserve), the turn creates the compaction as
  its own child task, waits for it, and places it. `conversation.compact(instructions?)`
  runs one on demand, even while a turn is busy.
- **Reset / handoff.** A tool returns `toolControl(result, {handoff: note})` (or the host
  calls `conversation.reset({note})`). The turn ends, a `reset` boundary carrying the note
  is committed, and a queued `"Continue."` input starts the next turn in the fresh context.
- **Forks by reference.** `conversation.fork({atSeq})` creates a conversation with
  `parent: {conversationId, seq}` and the parent's owner. Its history is the parent's
  messages up to `seq` (read through the chain, never copied) followed by its own.
- **Documents.** `defineDoc<T>({kind, version, scope, history, fork, initial, schema})`
  declares a typed document. Phases write it with `rt.commit({docs})`, and tools stage
  writes with `api.doc(...)` that land in the tool's completion commit, so a document
  change and the transcript it explains commit together. `history: "rewindable"` keeps
  every version and `rewindDoc(toSeq)` restores one. A fork's copy follows
  `fork: "asOf" | "current" | "fresh"`.
- **Other backends.** Phase 6 adds a Claude Code backend that may run with no API key at
  all. The summarizer is therefore a seam: an agent backend may supply
  `summarize({prompt, signal}) => Promise<{text, usage}>`; the `api` backend uses
  `context.compactionModel ?? agent.model`. The budget reads usage from the turn's LLM
  span whatever the backend, and a backend reports its own overflow through
  `isContextOverflowError`.
- **Rejected:** deleting or rewriting old messages on compaction (breaks audit and
  search), and copying parent messages into forks (doubles storage and breaks "fork at any
  message" for long transcripts).

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | Context boundaries: history starts after the latest boundary (tracer) | none | ai harness | bun tests |
| T2 | Compaction task, incremental summary, placement, `conversation.compact` | T1 | ai harness | bun tests |
| T3 | Token budget and automatic background / blocking compaction | T2 | ai harness | bun tests (10k messages) |
| T4 | Context-too-long error compacts and retries once | T3 | ai harness | bun tests |
| T5 | `search_history` built-in tool over all original messages | T2 | ai harness | bun tests |
| T6 | Reset / handoff from a tool or the host | T4 | ai harness | bun tests |
| T7 | Conversation forks by reference | T5, T6 | ai harness | bun tests |
| T8 | `defineDoc` documents committed with the transcript | T7 | ai harness | bun tests |
| T9 | Rewindable document history and `rewindDoc` | T8 | ai harness | bun tests |
| T10 | Documents across forks and resets | T7, T9 | ai harness | bun tests |
| T11 | Docs and changelog | T10 | docs | docs-audit |

Dependency reasons: T1, T2, T3, T4, T6 and T8 each change the request phase or tool API in
`agentLoop.ts`, so they land in that order. T5 registers its extension in `harness.ts`
after T2 does. T7 extends T5's search to ancestors and edits `conversation.ts` after T6.
T8 edits `events.ts` and `types/harness.ts` after T7. T10 needs forks (T7) and versions
(T9).

Tracer: T1 cuts through history assembly in the request phase: a boundary row changes
what the model sees, with no other feature.
E2E: None — no UI or cross-process flow; every criterion is observable in bun tests at the
harness seam (in-memory replica set, mock models).
Regression: None — no hard-to-automate change.
User guide: None — developer-facing library API; no end-user screen changes.
Design: None — no UI.
Out of scope: semantic search of history, an HTTP fork route, UI for forks or documents
(see Expansions).
Open risks: the chars/4 estimate drifts on non-English or code-heavy transcripts; the
reserve absorbs it and T4 is the backstop.
Elephant: a summary is model-written and can silently drop a fact the agent needs later.
Originals are never deleted, and `search_history` (T5) is the agent's way back to them.

## E2E tests

None — every behavior is a library behavior proven by bun tests in `ai/` (in-memory
replica set from `@terreno/test`, mock models per `.claude/rules/ai/00-ai.md`).

## Regression cases

None — no hard-to-automate change.

## User guide

None — no user-visible change; the audience is developers using `@terreno/ai/harness`.

## Design

None — no UI.

## Tasks

- [x] **T1** — Context boundaries: history starts after the latest boundary
  - Depends on: none
  - Files: ai/src/types/harness.ts, ai/src/harness/models/harnessMessage.ts, ai/src/harness/history.ts, ai/src/harness/history.test.ts, ai/src/harness/agentLoop.ts
  - Build: add part `{type: "boundary", kind: "compaction" | "reset", text, coversToSeq}` (role `system`) to `HarnessMessagePart`. Add `loadContextHistory({conversationId, models})` in `history.ts` and use it in the request phase instead of the unbounded `find`: the newest boundary row, then every non-boundary message with `seq > boundary.coversToSeq`; with no boundary, all messages. `toModelMessages` renders a compaction boundary as a user-role message `"Summary of the earlier conversation:\n" + text`, and a reset boundary as `"Handoff note:\n" + text`. Index `{conversationId: 1, "parts.type": 1, seq: -1}`.
  - Seam: `loadContextHistory` and one agent turn with a mock model.
  - Interface: `loadContextHistory({conversationId: string; models: HarnessModels}): Promise<{boundary?: HarnessMessageDocument; messages: HarnessMessageDocument[]}>`.
  - Cases:
    - no boundary, messages seq 1–5 → all five, no `boundary`
    - boundary at seq 4 with `coversToSeq: 3`, messages 1–3 and 5–6 → `boundary` = seq 4, messages 5, 6
    - boundary at seq 10 with `coversToSeq: 6`, messages 7–9 inserted before it → messages 7, 8, 9 (and anything after 10) are returned
    - boundaries at 4 and 8 → the one at 8 wins
    - agent turn after a boundary: the mock model's prompt contains the boundary text and none of the text of covered messages
    - aborted messages after the boundary are still skipped
  - Blast radius: `HarnessConversationHandle.messages()` still returns every message, boundary rows included → case in `history.test.ts`.
  - Skills: terreno-backend-api, mongoose-schema-safety, backend-test-env

- [x] **T2** — Compaction task, incremental summary, placement, `conversation.compact`
  - Depends on: T1
  - Files: ai/src/harness/compaction.ts, ai/src/harness/compaction.test.ts, ai/src/harness/conversation.ts, ai/src/harness/agentTaskNames.ts, ai/src/harness/agentLoop.ts, ai/src/harness/harness.ts, ai/src/harness/events.ts, ai/src/types/harness.ts
  - Build:
    - Built-in task `terreno.conversation.compact@1`, registered automatically like the turn task, owned by the conversation (or by the turn when T3 needs to wait).
    - Phase `summarize` (`replay: "safe"`): start from the previous boundary's text, then fold the messages after its `coversToSeq` in chunks whose estimated size is ≤ `summarizerWindow - 4096` (window defaults to the agent's `context.contextWindow`, else 128,000), calling the summarizer once per chunk with a governed prompt plus optional `instructions`. Result `{summary, coversToSeq}`. A chunk that overflows is halved and retried once; a second overflow fails the task with `harness-compaction-overflow`.
    - Placement `placeCompaction({conversationId})`: commits the boundary for the newest completed, unplaced compaction (marks it placed in the same transaction) and appends event `context.compacted {boundarySeq, coversToSeq}`. Called by the compaction task's last phase when the conversation is idle (checked in the transaction), and at the start of every request phase.
    - `conversation.compact({instructions?, requestId?})` starts it, idempotent on `requestId`; at most one in flight per conversation (a second call returns that task).
    - Summarizer: the backend's `summarize` when it has one, else `context.compactionModel ?? agent.model` through `callModelWithFallback`. With no `context`, the window is 128,000 tokens.
  - Seam: `HarnessConversationHandle.compact` with a mock summarizer; a following turn.
  - Interface: `compact({instructions?: string; requestId?: string}): Promise<HarnessTaskDocument>`.
  - Cases:
    - idle conversation, 20 messages → one boundary with the mock summary, `coversToSeq: 20`, one `context.compacted` event; the next turn's prompt starts with the summary
    - `instructions: "Keep the test names"` → every summarizer prompt contains it
    - compact while a turn is busy → no boundary until the next request phase, which places it; messages the busy turn added after `coversToSeq` are still in that request's prompt
    - second `compact` while one is in flight → same task id
    - lease expiry during `summarize` → resumes; exactly one boundary
    - 3 chunks → 3 summarizer calls, each prompt estimated ≤ window − 4096; the second call's prompt contains the first call's summary
    - summarizer returns 503 twice then OK → one boundary
    - an agent whose backend supplies `summarize` (a stub returning `{text: "S", usage: {inputTokens: 5, outputTokens: 1}}`) → boundary text `"S"`, no AI SDK model call
    - a chunk that overflows twice → task fails with `harness-compaction-overflow`, no boundary
    - after the task finishes, `compact` with the same `requestId` → the same task, still one boundary
    - spans: CHAIN `terreno.conversation.compact@1` with LLM children carrying usage
  - Blast radius: the turn's request phase now calls `placeCompaction` first → covered by the busy case; existing agentLoop suite stays green.
  - Skills: terreno-backend-api, ai-prompt-governance, backend-test-env

- [x] **T3** — Token budget and automatic background / blocking compaction
  - Depends on: T2
  - Files: ai/src/harness/contextBudget.ts, ai/src/harness/contextBudget.test.ts, ai/src/harness/agentLoop.ts, ai/src/harness/defineAgent.ts, ai/src/types/harness.ts, ai/src/harness/longContext.test.ts
  - Build: `defineAgent({context: {contextWindow, reserveTokens = 16384, backgroundTokens = 32768, compactionModel?}})`; no `context` → today's behavior. `estimateContextTokens({lastInputTokens?, texts})` = `lastInputTokens` (the last LLM span's `inputTokens`) + `ceil(sum(chars) / 4)` of messages after that request. Before each request: estimate ≥ `contextWindow - reserveTokens - backgroundTokens` → start a conversation-owned compaction (no wait); ≥ `contextWindow - reserveTokens` → `rt.createTask` a turn-owned compaction, `rt.waitForTasks`, place it, reload history.
  - Seam: `estimateContextTokens`; a long-conversation agent test.
  - Interface: `estimateContextTokens({lastInputTokens?: number; texts: string[]}): number`; `HarnessAgentContextOptions {contextWindow: number; reserveTokens?: number; backgroundTokens?: number; compactionModel?: HarnessModelRef}`.
  - Cases:
    - no prior usage, texts totalling 400 chars → 100
    - `lastInputTokens: 1000` + 40 chars → 1010
    - `reserveTokens >= contextWindow` → `defineAgent` throws
    - between the background and reserve thresholds → the request proceeds; one compaction task exists
    - above the reserve while the conversation is busy → the turn completes; exactly one boundary; the request's prompt starts with it
    - 10k seeded messages of 200 chars, `contextWindow: 100000` → the turn's model request is estimated ≤ 83,616 tokens, every summarizer call ≤ 95,904, and the test finishes in under 30 s
  - Blast radius: agents without `context` → existing agentLoop suite unchanged.
  - Skills: terreno-backend-api, backend-test-env

- [x] **T4** — Context-too-long error compacts and retries once
  - Depends on: T3
  - Files: ai/src/harness/modelCall.ts, ai/src/harness/modelCall.test.ts, ai/src/harness/agentLoop.ts
  - Build: `isContextOverflowError(error)` is true for an AI SDK `APICallError` with status 400 whose `responseBody` or `message` contains `prompt is too long` (Anthropic), `context_length_exceeded` (OpenAI) or `exceeds the maximum number of tokens` (Gemini). The request phase then runs the blocking compaction path (T3) and retries once; a second overflow fails the turn with `harness-context-overflow`. `callModelWithFallback` does not retry or fall back on overflow.
  - Seam: request phase with a mock model that throws a constructed `APICallError`.
  - Interface: `isContextOverflowError(error: unknown): boolean`.
  - Cases: `new APICallError({statusCode: 400, responseBody: '{"error":{"message":"prompt is too long: 210000 tokens > 200000 maximum"}}', …})` → true; same with `"code":"context_length_exceeded"` → true; Gemini message → true; status 503 → false; overflow then success → one boundary, turn completes; overflow twice → turn fails with `harness-context-overflow`; overflow on an agent with no `context` → compaction runs with defaults and the request is retried once; overflow is not retried by `callModelWithFallback` (one model call before compaction).
  - Skills: terreno-backend-api

- [x] **T5** — `search_history` built-in tool over all original messages
  - Depends on: T2
  - Files: ai/src/harness/historySearch.ts, ai/src/harness/historySearch.test.ts, ai/src/harness/extensions.ts, ai/src/harness/harness.ts
  - Build: built-in extension `historySearch` (exported) with tool `search_history({query, limit?, beforeSeq?})`, `replay: "safe"`, `limit` 1–50 (default 20): case-insensitive escaped-regex match on text parts of the conversation's messages, newest first, returning `{matches: [{seq, role, text}], more}` where `text` is ≤ 500 chars around the hit. Also `conversation.searchHistory(query, {limit?, beforeSeq?})`.
  - Seam: the tool's `execute` and the handle method.
  - Cases: a hit in a message covered by a boundary is found; `query: "a.b("` matches the literal text only; 5 hits, `limit: 2` → 2 matches and `more: true`; `beforeSeq` pages; empty `query` → the zod error is returned to the model; 10,000 seeded messages → a search returns in under 2 s.
  - Blast radius: none (read-only).
  - Skills: terreno-backend-api

- [x] **T6** — Reset / handoff from a tool or the host
  - Depends on: T4
  - Files: ai/src/harness/agentLoop.ts, ai/src/harness/conversation.ts, ai/src/harness/reset.test.ts, ai/src/harness/defineTool.ts, ai/src/harness/events.ts, ai/src/types/harness.ts
  - Build: `toolControl(result, {handoff: note})` marks a tool result as a handoff. When any tool in a step hands off, the turn records the tool results, commits a `reset` boundary (`text` = the notes joined by blank lines, `coversToSeq` = the last seq), appends `context.reset {boundarySeq}`, ends with `finishReason: "handoff"`, and queues input `"Continue."` with `requestId: "handoff:<turnTaskId>"`. `conversation.reset({note, requestId})` does the same from the host when idle.
  - Interface: `HarnessTurnResult.finishReason: "stop" | "max-steps" | "handoff"`; `reset({note: string; requestId: string}): Promise<HarnessMessageDocument>`; busy → throws `harness-conversation-busy`.
  - Cases: a tool hands off → turn result `handoff`, a boundary with the note, a new turn whose prompt contains the note and none of the earlier messages; two tools hand off in one step → one boundary with both notes; host `reset` while idle → boundary + event; while busy → `harness-conversation-busy`; `reset` twice with the same `requestId` → one boundary, one event; crash after the boundary commit → one boundary, the queued continue runs once.
  - Blast radius: `turn.finished` payload can now carry `finishReason: "handoff"` → event case.
  - Skills: terreno-backend-api, backend-test-env

- [x] **T7** — Conversation forks by reference
  - Depends on: T5, T6
  - Files: ai/src/harness/models/harnessConversation.ts, ai/src/harness/history.ts, ai/src/harness/history.test.ts, ai/src/harness/conversation.ts, ai/src/harness/fork.test.ts, ai/src/harness/historySearch.ts, ai/src/harness/historySearch.test.ts, ai/src/harness/events.ts, ai/src/types/harness.ts
  - Build: `HarnessConversation.parent?: {conversationId, seq}` (fields with descriptions). `conversation.fork({atSeq, agent?})` creates the child with the parent's `userId` and ownership kind, the parent's agent snapshot overridden by `agent`, and `seq` starting at `atSeq`. `loadContextHistory` walks the chain: ancestor messages with `seq <= parent.seq`, then the conversation's own; the newest boundary across the chain wins. `search_history` covers ancestors up to each fork seq. Event `conversation.forked {childId, atSeq}` on the parent's stream.
  - Interface: `fork({atSeq: number; agent?: {instructions?: string; model?: HarnessModelRef; tools?: string[]}}): Promise<HarnessConversationHandle>`; `atSeq` < 1 or > the parent's `seq` → throws `harness-invalid-fork-seq`.
  - Cases: fork at 3 of a 6-message parent → the child's first prompt has parent 1–3 only; the parent continues to 10 → child unaffected; child messages never appear in the parent's `messages()`; three-level fork → correct concatenation; parent boundary at 2, fork at 5 → the child starts at that boundary; fork at 7 of a 6-message parent → throws; parent message count unchanged (nothing copied); the child's `userId` equals the parent's; search in the child finds ancestor seq 1–3 hits and not 4+.
  - Skills: terreno-backend-api, mongoose-schema-safety

- [x] **T8** — `defineDoc` documents committed with the transcript
  - Depends on: T7
  - Files: ai/src/harness/documents.ts, ai/src/harness/documents.test.ts, ai/src/harness/models/harnessDoc.ts, ai/src/harness/commit.ts, ai/src/harness/runtime.ts, ai/src/harness/agentLoop.ts, ai/src/harness/harness.ts, ai/src/harness/registry.ts, ai/src/harness/events.ts, ai/src/types/harness.ts
  - Build: `defineDoc<T>({kind, version, scope: "conversation" | "task", history: "latest" | "rewindable", fork: "asOf" | "current" | "fresh", initial: () => T, schema: z.ZodType<T>})`, listed in `Harness.open({registry})`. Model `HarnessDoc {kind, version, scopeId, value, seq, updated}`, unique `(kind, scopeId)`.
    - Phases: `rt.commit({…, docs: async (tx) => {…}})`, where `tx.doc(Def, scopeId)` returns `{get(): T; set(value: T): void; update(fn: (v: T) => T): void}`. Writes validate against `schema` and land in the commit's transaction. *Changed from plan:* phases use async `tx.load(Def, scopeId)` (which loads the committed value so `get` can stay synchronous) alongside `tx.doc` for blind `set`; tools use `api.loadDoc`. See `docs/reference/ai-harness.md` (Document updates).
    - Tools: `api.doc(Def, scopeId)` returns the same shape; writes are staged and applied in the tool task's completion commit (the commit that records the tool result).
    - Reads outside a commit: `rt.readDoc(Def, scopeId)`, `harness.docState(Def, scopeId)`, and `readDoc` on the section/hook API.
    - Event `doc.updated {kind, scopeId, seq}` in the same transaction.
  - Interface: as above. Unregistered kind → `harness-doc-not-registered`; a schema failure throws with the zod issues and nothing commits.
  - Cases: `tx.doc` or `api.doc` with an unregistered definition → throws `harness-doc-not-registered`, nothing commits; first read → `initial()`; a phase sets the doc then a later step of the same transaction throws → neither the doc nor the task update persists; schema-invalid set → commit rejected; a tool sets a doc and its tool-result message → both visible after the turn, one `doc.updated` event; a tool that throws after `set` → doc unchanged; a section reads the latest value on each request; scope `task` keyed by task id.
  - Blast radius: every phase commit passes through `commit.ts` → run the full harness suite.
  - Skills: terreno-backend-api, mongoose-schema-safety, backend-test-env

- [x] **T9** — Rewindable document history and `rewindDoc`
  - Depends on: T8
  - Files: ai/src/harness/documents.ts, ai/src/harness/documents.test.ts, ai/src/harness/models/harnessDoc.ts
  - Build: `history: "rewindable"` also inserts `HarnessDocVersion {kind, scopeId, seq, value, created}` per write, where `seq` is the conversation's message seq at commit (task scope: the task's `step`). `harness.docHistory(Def, scopeId, {limit})` and `harness.rewindDoc(Def, scopeId, {toSeq, reason, userId})`: the value becomes the latest version with `seq <= toSeq` (or `initial()`), a new version is recorded, and a CHAIN span `doc.rewind` records `{toSeq, reason, decidedBy}`.
  - Cases: writes at seq 2, 5 and 9, rewind to 6 → the seq-5 value, 4 versions; rewind before the first → `initial()`; `history: "latest"` → `rewindDoc` throws `harness-doc-not-rewindable`; span fields as listed.
  - Skills: terreno-backend-api

- [x] **T10** — Documents across forks and resets
  - Depends on: T7, T9
  - Files: ai/src/harness/documents.ts, ai/src/harness/documentsFork.test.ts, ai/src/harness/conversation.ts
  - Build: on `fork`, for each registered conversation-scoped doc with a parent value: `asOf` → the parent's value at `atSeq` (requires `rewindable`; `defineDoc` with `fork: "asOf"` and `history: "latest"` throws), `current` → the parent's current value, `fresh` → nothing (the child reads `initial()`). Resets and compactions leave documents unchanged.
  - Cases: parent writes at 2 and 7, fork at 4 → `asOf` child reads the seq-2 value, `current` child the seq-7 value, `fresh` child `initial()`; later parent writes don't change the child and vice versa; a reset leaves values; the invalid combination throws at definition.
  - Skills: terreno-backend-api

- [x] **T11** — Docs and changelog
  - Depends on: T10
  - Files: docs/reference/ai-harness.md, docs/explanation/durable-agent-harness.md, docs/how-to/build-a-durable-workflow.md, changelog/unreleased/harness-long-context.md, docs/tasks/durable-agent-harness.md
  - Build: reference sections for every new export (`compact`, `context`, `historySearch`, `search_history`, `toolControl`, `reset`, `fork`, `defineDoc`, `docState`, `docHistory`, `rewindDoc`) and the four new event types; explanation "Long context" with the boundary model and placement rules; how-to "Keep a long-running agent inside its context window", including that `compactionModel` must be a provider already approved for the agent's data; mark tasks 3.1–3.4 done in the parent task list.
  - Cases: none (untestable: prose); the `docs-audit` skill reports no undocumented harness export.
  - Skills: update-docs

## Assumptions

- Boundaries are messages, not a separate collection, so they commit, replay, stream
  (`message.created`) and search like everything else.
- The chars/4 estimate is good enough with the 16k reserve; no tokenizer dependency.
- The summarizer prompt is a governed constant in `compaction.ts` (`ai-prompt-governance`),
  not a registry prompt.
- `search_history` uses escaped `$regex`, like `admin-backend/src/adminTextSearch.ts`;
  there is no Mongo text index in the repo.
- A document's `seq` for conversation scope is the conversation's message seq at commit
  time, so `asOf` and rewind share one timeline with the transcript.

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q1 | Which model writes summaries by default? | The agent's own model; `context.compactionModel` overrides it, and the docs require an override to be a provider already approved for the agent's data | Same provider and credentials; PHI never goes to a new vendor by default | A cheaper default model needs a harness-level option and a vendor review | T2, T3, T11 |
| Q2 | Should `search_history` be on for every agent? | Off; agents opt in by listing the `historySearch` extension | Tools cost prompt tokens and some agents must not browse history | Default-on adds it in `resolveTools` | T5 |
| Q3 | May a fork belong to a different user than its parent? | No; a fork always takes the parent's owner | A fork reads the parent's messages, which can hold PHI | Allow it with an explicit, audited grant (a new task) | T7 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Vector/semantic search over history | "originals stay searchable" could mean semantic | M | T5 |
| X2 | HTTP fork route (`POST /harness/conversations/:id/fork`) | Not in task 3.3; no current client needs it | S | T7 |
| X3 | Admin UI for forks and document history | Rewind is audited but has no screen | M | T9, T10 |
| X4 | Per-tool-output summarization | Coding agents produce huge tool outputs | S | T3 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 | One PR per phase | Yes (2026-12-01) | This IP ships alone as the Phase 3 PR |
| D2 | Build order | 3 → 4 → 5 → 6 (2026-12-02) | This phase is built first |

## Sign-off

Status: approved 2026-12-02 (chat)
Cut: 2 rounds, 18 findings: 17 fixed, 1 moved to Expansions (round 1 P3-11 → X2), 0 rebutted
