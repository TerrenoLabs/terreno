# AI observability sessions

`@terreno/ai` observability already stores a `sessionId` on every trace whose caller sends
one. It is indexed and can be used as an exact-match filter on the Traces list. Nothing
groups traces by it, though, and the chat UI never sends one, so an operator can't open "this
user's conversation" and replay it. Langfuse treats a session as an implicit grouping of
traces by `sessionId`. It shows a sessions table with totals per session and a detail page
that replays the traces in order. This plan builds that inside Terreno: a Sessions list, a
session timeline, chat threads that become sessions automatically, and validated session
ids. It covers only the sessions slice of the long-planned Phase 3 Task 3.1. Users, costs,
and session-level scores stay out of scope.

## The idea

A session is not a stored document. It is an aggregate over `ObsTrace` grouped by
`sessionId`, computed when it is read, as in Langfuse's data model (Session 1—n Trace). Two
new read routes sit beside the trace routes:

- `GET /ai/observability/sessions` returns paged rows: id, user ids, first/last trace time,
  duration, trace count, error count, tokens, cost, and score count.
- `GET /ai/observability/sessions/:id` returns the session totals and its trace rows in time
  order.

Neither route returns prompt or output text. The timeline loads I/O per trace through the
existing `GET /traces/:id`, so sensitive handling stays in one place. On the producer side,
chat falls back to the conversation (`GptHistory`) id when the client sends no session, and
durable harness traces carry their conversation id. Every `sessionId` is validated at
ingest: US-ASCII and under 200 characters, otherwise dropped, as Langfuse does.

Rejected alternative: an `ObsSession` collection maintained on each trace write. It would
add a second writer per trace across all sinks, and the read-time `$group` is bounded by a
time window and an index.

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | Sessions list aggregate + `GET /sessions` (tracer) | none | ai traceStore, routes | backend route tests |
| T2 | Session detail `GET /sessions/:id` | T1 | ai traceStore, routes | backend route tests |
| T3 | Validate `sessionId` at ingest | none | ai aiService | unit tests |
| T4 | Chat thread is the default session | T3 | ai chatTurn | route tests |
| T5 | Harness traces carry the conversation as session | T3 | ai harness commit | harness tests |
| T6 | Admin Sessions list screen (`ai-sessions`) | T1 | admin-frontend, ai adminScreens | widget tests |
| T7 | Admin session timeline (`ai-session-detail`) + e2e | T2, T4, T6 | admin-frontend | widget tests, E1 |
| T8 | Session link on trace detail, session deep link on Traces | T7 | admin-frontend traces | widget tests, E1 |
| T9 | Docs, user guide, and Phase 3 task split | T4, T5, T8 | docs | docs review |

Chains: T1→T2→T7→T8→T9 and T3→T4→T7→T8→T9 run five deep, for these reasons:
- T2 extends T1's store and route files.
- T7 renders T2's response, and its E1 fixture needs T4's chat sessions.
- T8 links to T7's screen and adds a step to T7's spec file.
- T9 is the docs join, which documents shipped behaviour.

Tracer: `traceStore` session aggregate → `GET /ai/observability/sessions` (HTTP route)
E2E: 1 spec (browser): `example-frontend/e2e/admin-ai-sessions.spec.ts`
Regression: None — no hard-to-automate change
User guide: new `docs/user-guide/admin/review-ai-sessions.md`; update `review-ai-feedback.md`
Design: AI Observability Prototype canvas, Sessions and Session timeline screens (canvas unreachable from this run; see `## Design`)
Out of scope: session scores, session review/annotation, users and costs analytics, public share, bookmarks (see Expansions)
Open risks: the read-time `$group` cost on large trace collections, bounded by a default 7-day window and a new `{sessionId, startedAt}` index (built by autoIndex on the production `ObsTrace` collection); conversations from before T4 ships have no session (X8 backfills them)
Elephant: `sessionId` comes from the client and is never checked, so any authenticated caller can add traces to another user's session id. The list shows `userIds` as a set so a mixed session is visible, but nothing stops it.

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | `example-frontend/e2e/admin-ai-sessions.spec.ts` | browser | Two chat turns in one conversation, with no session header, show up as one session whose id is the conversation's id (trace count 2). An admin opens it, sees both turns oldest first, and opens one trace's detail. From trace detail, the session link returns to the timeline | T7 (session link step added in T8) |

The `ai` route tests in T4 cover the explicit-id precedence cases (body, then header), so E1 doesn't repeat them.

## Regression cases

None — no hard-to-automate change. Every behaviour is driven and asserted by route, widget,
or browser tests.

## User guide

| ID | Page | Change | Audience | Written in |
| --- | --- | --- | --- | --- |
| G1 | docs/user-guide/admin/review-ai-sessions.md | new: find a user's conversation, read its timeline, open a trace | admin | T9 |
| G2 | docs/user-guide/admin/review-ai-feedback.md | update: trace detail's session link and the Traces → Sessions switch | admin | T9 |

## Design

Canvas: [AI Observability Prototype](https://claude.ai/design/p/36eec001-f2f0-4161-b60d-20dace4d0a9c?file=AI+Observability+Prototype.dc.html). The artifact tools could not reach it from this run ("not found"), so it has no version and no snapshot.
Snapshot: None — canvas unreachable. The screens follow the canvas's Phase 3 requirements, which `docs/implementationPlans/ai-observability.md` (UI → Phase 3) records as normative.

| Artboard | States and flows | Tasks | Notes |
| --- | --- | --- | --- |
| Sessions (`ai-sessions`) | Traces/Sessions toggle; table (session, user, started, traces, duration, total cost); loading, empty, error | T6 | Langfuse additions: tokens column, error count, score count; `tokens only` when unpriced |
| Session timeline (`ai-session-detail`) | Header totals; vertical timeline (time, name, cost, latency); idle-gap marker; trace I/O on expand; not found | T7 | The design's "human note" is a trace's latest user-feedback comment, when one exists |

No new artboards are drawn. If the human wants the Langfuse-style chat replay (turn sidebar,
in-session search) instead of the design's timeline, that is X4.

## Assumptions

- A1: Sessions reuse the `aiTrace` RBAC resource: `list` for the list, `read` for the
  detail. A new resource would force a role re-seed, and a session is a view of traces.
- A2: The time window and the `userId` filter choose which sessions appear: a session is
  listed when any of its traces has `startedAt` in the window, and when `userId` is given,
  when any trace in it is that user's. Totals are always computed over all of the session's
  traces, so a list row and its detail agree. The window defaults to the last 7 days
  (`from`/`to` override, max range 90 days → 400), which bounds the first `$match`.
- A3: Add the index `{sessionId: 1, startedAt: -1}`. The existing `{sessionId:1, created:-1}`
  doesn't serve `startedAt` filters. It is built by Mongoose autoIndex, like every other
  `ObsTrace` index. The old index stays: dropping it in production is a manual step for X9.
  Run `mongo-index-review` in T1.
- A8: Durations use `endedAt ?? startedAt` for a trace that is still running. Under
  `-costUsd`, rows with `costUsd: null` sort last.
- A9: The session routes follow the same audit posture as `GET /traces` and
  `GET /traces/:id`, which write no per-read audit event today (`routes/traces.ts`). See Q5.
- A10: Chat traces written before T4 ships have no `sessionId`, so older conversations
  don't appear under Sessions. The docs say so, and a backfill is X8.
- A4: Cost is summed only from traces with a priced cost. If any trace in a session is
  unpriced, the row shows tokens and `costUsd: null`, never `$0` (existing "no $0 lie" rule).
- A5: Idle gap = next trace `startedAt` minus previous trace `endedAt`. Show a marker when
  it is above 5 minutes (Langfuse's `IDLE_GAP_THRESHOLD_SECONDS`).
- A6: An invalid `sessionId` is dropped with `logger.warn`, not rejected. The AI call
  still succeeds, as in Langfuse.
- A7: Session detail returns at most 500 traces, oldest first, with `truncated: true`
  beyond that.

## Tasks

- [x] **T1** — Sessions list aggregate and `GET /ai/observability/sessions`
  - Depends on: none
  - Files: ai/src/observability/local/traceStore.ts, ai/src/observability/local/traceStore.test.ts, ai/src/observability/local/models/obsTrace.ts, ai/src/observability/routes/sessions.ts, ai/src/observability/routes/sessions.test.ts, ai/src/observability/observabilityApp.ts, ai/src/types/observability.ts
  - Criteria: an `aiTrace:list` caller gets paged session rows aggregated from local traces; no prompt/output text in the response; OpenAPI declares every query param.
  - Seam: `GET /ai/observability/sessions` (HTTP route)
  - Interface: `GET /ai/observability/sessions?from=<iso>&to=<iso>&userId=<id>&q=<id prefix>&sort=<-lastTraceAt|lastTraceAt|-traceCount|-durationMs|-costUsd|-totalTokens>&page=<n>&limit=<n>` → `{data: SessionListItem[], page, limit, total, more}`. `SessionListItem` has exactly `id`, `userIds: string[]`, `firstTraceAt`, `lastTraceAt`, `durationMs`, `traceCount`, `errorCount`, `scoreCount`, `usage: {inputTokens, outputTokens, totalTokens, costUsd: number | null}`. Defaults: last 7 days, `-lastTraceAt`, limit 20 (max 100). Traces without `sessionId` are excluded.
  - Cases:
    - traces s1×3 (users u1, u1, u2; one status error; scores 2), s2×1 (newer), and one with no session → rows [s2, s1] by default; s1 `traceCount` 3, `errorCount` 1, `scoreCount` 2, `userIds` [u1, u2] (deduped), `durationMs` = last trace's `endedAt` − first trace's `startedAt`
    - last trace still running (no `endedAt`) → `durationMs` uses its `startedAt`
    - token sums add up across traces; every trace priced → `costUsd` is the sum; one unpriced trace → `costUsd: null`, tokens still summed; `sort=-costUsd` puts the null row last
    - session s3 with one trace 10 days old and one 1 day old → listed by default with `traceCount` 2 (totals span the whole session); a session whose only trace is 10 days old is excluded by default and included with `from` 11 days ago
    - `userId=u2` → [s1] only, with `traceCount` 3 and `userIds` [u1, u2] (the filter selects sessions; totals stay whole)
    - `q=s1` prefix match; regex characters in `q` are escaped (`q=.*` matches nothing)
    - `limit=2&page=2` paging, `more` correct; `limit=0` or `101` → 400; `from` after `to` → 400; range over 90 days → 400; `sort=bogus` → 400
    - no token → 401; user without `aiTrace:list` → 403 (same statuses as `GET /traces`)
    - response JSON contains no `input` or `output` keys
  - Blast radius: the index change in `obsTrace.ts` → `obsModels.test.ts` index assertion; `GET /traces?sessionId=` filter still passes (traceStore.test.ts)
  - Test skills: terreno-backend-tests, mongo-index-review
  - Docs: docs/reference/ai.md (routes) in T9

- [x] **T2** — Session detail `GET /ai/observability/sessions/:id`
  - Depends on: T1
  - Files: ai/src/observability/local/traceStore.ts, ai/src/observability/local/traceStore.test.ts, ai/src/observability/routes/sessions.ts, ai/src/observability/routes/sessions.test.ts, ai/src/types/observability.ts
  - Criteria: an `aiTrace:read` caller gets the session's totals and trace rows, oldest first, with no I/O text.
  - Seam: `GET /ai/observability/sessions/:id` (HTTP route)
  - Interface: `→ {data: {session: SessionListItem, traces: SessionTraceRow[], truncated: boolean}}`. `SessionTraceRow` has exactly `id`, `name`, `startedAt`, `endedAt`, `latencyMs`, `status`, `errorSummary`, `sensitive`, `userId`, `usage`, `scoreCount`, `prompts`, `hasFeedbackComment: boolean`, `feedbackComment: string | null`. No time window applies. The id is URL-decoded. `feedbackComment` is always null on a `sensitive` trace, because the comment is user-typed text.
  - Cases:
    - s1 with 3 traces → traces ordered by `startedAt` ascending, totals equal the T1 row for s1, including for s3, which spans the default window
    - session id containing `/` or spaces (URL-encoded) resolves
    - a non-sensitive trace with a `user-feedback` score comment "too long" → `feedbackComment` "too long", `hasFeedbackComment` true; none → null, false
    - a sensitive trace with a comment → `feedbackComment` null, `hasFeedbackComment` true
    - unknown id → 404; 501 traces → 500 returned, `truncated: true`
    - no token → 401; no `aiTrace:read` → 403
    - response has no `input`/`output` keys, even for non-sensitive traces
  - Blast radius: none (read-only)
  - Test skills: terreno-backend-tests

- [x] **T3** — Validate `sessionId` at ingest
  - Depends on: none
  - Files: ai/src/service/aiService.ts, ai/src/service/aiService.test.ts, ai/src/observability/sessionId.ts, ai/src/observability/sessionId.test.ts
  - Criteria: every trace built through `AIService` carries a valid `sessionId` or none.
  - Seam: exported `normalizeSessionId(value: unknown): string | undefined` and `AIService.resolveGenerateObservability`
  - Interface: trims; returns undefined for non-strings, empty, length ≥ 200, or any char outside printable US-ASCII (0x20–0x7E). Logs `logger.warn` once per dropped value, without echoing the value.
  - Cases: `" abc "` → `"abc"`; `""` → undefined; 199 chars kept, 200 dropped; `"café"` dropped; `"a\nb"` dropped; `42` → undefined; `generateText({sessionId: "x".repeat(250)})` → trace has no `sessionId`, call succeeds
  - Blast radius: `routes.test.ts` header → trace case still passes; example-summarize and joke tool tests unchanged
  - Test skills: terreno-backend-tests

- [x] **T4** — Chat thread is the default session
  - Depends on: T3
  - Files: ai/src/service/chatTurn.ts, ai/src/routes/routes.test.ts
  - Criteria: chat traces carry a session without any client change, and an explicit id still wins.
  - Seam: `POST /gpt/prompt`, `POST /gpt/histories/:id/turn` (HTTP routes, memory sink)
  - Interface: session precedence is `body.sessionId` → `x-ai-session-id` header → the turn's `GptHistory` `_id` (hex string)
  - Cases:
    - new chat with no header → trace `sessionId` = the created history id; a second turn on the same history has the same `sessionId`
    - header `abc` → `sessionId` `abc`; body `sessionId` `b` and header `abc` → `b`
    - header of 250 chars → falls back to the history id (T3 drops the invalid value first)
    - headless turn on history H → `H`
  - Blast radius: GPTChat (ui) is untouched; `ai-chat.spec.ts` must still pass
  - Test skills: terreno-backend-tests

- [x] **T5** — Harness traces carry the conversation as session
  - Depends on: T3
  - Files: ai/src/harness/commit.ts, ai/src/harness/harness.test.ts
  - Criteria: every trace the durable harness writes for a conversation has `sessionId` = that `conversationId` (normalized).
  - Seam: harness task commit (`createTaskRecords`), asserted on persisted `ObsTrace`
  - Interface: `ObsTrace.sessionId` = `String(conversationId)` when the task runs in a conversation; unset otherwise
  - Cases: two tasks in conversation C → both persisted `ObsTrace` rows have `sessionId` `String(C)`; a task outside any conversation → `sessionId` unset
  - Blast radius: harness intake e2e (`harness-intake.spec.ts`) unchanged
  - Test skills: terreno-backend-tests

- [x] **T6** — Admin Sessions list screen
  - Depends on: T1
  - Files: ai/src/observability/adminScreens.ts, ai/src/observability/adminScreens.test.ts, admin-frontend/src/widgets/aiObservability/sessions/AiSessionsListScreen.tsx, admin-frontend/src/widgets/aiObservability/sessions/AiSessionsListView.tsx, admin-frontend/src/widgets/aiObservability/sessions/useAiObservabilitySessionsApi.ts, admin-frontend/src/widgets/aiObservability/sessions/useAiObservabilitySessionsApi.test.ts, admin-frontend/src/widgets/aiObservability/sessions/AiSessionsListScreen.test.tsx, admin-frontend/src/widgets/aiObservability/sessions/AiSessionsListView.test.tsx, admin-frontend/src/widgets/aiObservability/shell/AiObservabilityScreenWidgets.tsx, admin-frontend/src/widgets/aiObservability/shell/aiObservabilityNav.ts, admin-frontend/src/widgets/aiObservability/traces/AiTracesListView.tsx
  - Criteria: AI Observability shows a Sessions entry (aiTrace list access) with the design's table, a Traces/Sessions toggle on both lists, and filters (time range, user, session id). Rows open `ai-session-detail`.
  - Design: Sessions (`ai-sessions`)
  - Seam: rendered `AiSessionsListView` / screen widget (`@testing-library/react-native`), mocked request
  - Interface: testIDs `ai-sessions-screen`, `ai-sessions-row-{id}`, `ai-sessions-filter-user`, `ai-sessions-filter-session`, `ai-sessions-toggle-traces`, `ai-traces-toggle-sessions`, `ai-sessions-empty`, `ai-sessions-error`
  - Cases: rows show session, users, started, traces, duration, tokens, cost; `costUsd: null` renders `tokens only`, never `$0`; loading spinner; empty state text; error state; typing a user filter requests `userId=`; pressing a row navigates to `ai-session-detail?id=<encoded id>`; the toggle switches screens; breadcrumbs `Admin / AI Observability / Sessions`; nav hides Sessions without `aiTrace:list`
  - Blast radius: `adminScreens.test.ts` screen list; admin home sidebar order
  - Test skills: terreno-frontend-tests

- [x] **T7** — Admin session timeline and the sessions e2e spec
  - Depends on: T2, T4, T6
  - Files: admin-frontend/src/widgets/aiObservability/sessions/AiSessionDetailScreen.tsx, admin-frontend/src/widgets/aiObservability/sessions/AiSessionDetailView.tsx, admin-frontend/src/widgets/aiObservability/sessions/sessionTimeline.ts, admin-frontend/src/widgets/aiObservability/sessions/sessionTimeline.test.ts, admin-frontend/src/widgets/aiObservability/sessions/AiSessionDetailScreen.test.tsx, admin-frontend/src/widgets/aiObservability/sessions/AiSessionDetailView.test.tsx, admin-frontend/src/widgets/aiObservability/shell/AiObservabilityScreenWidgets.tsx, admin-frontend/src/widgets/aiObservability/shell/aiObservabilityNav.ts, example-frontend/e2e/admin-ai-sessions.spec.ts, example-frontend/e2e/helpers/aiObservabilityFixtures.ts, scripts/ci/e2eAffected/shards.ts, scripts/ci/circleci-concurrency.test.ts, .circleci/continue-config.yml
  - Criteria: `ai-session-detail` shows header totals and a vertical timeline of traces. Each entry expands to I/O fetched from `GET /traces/:id` (sensitive collapsed, as on trace detail) and links to `ai-trace-detail`. Idle gaps over 5 minutes are marked.
  - Design: Session timeline (`ai-session-detail`)
  - Seam: rendered `AiSessionDetailView`; pure `sessionTimeline.ts` (idle-gap computation); browser spec E1
  - Interface: testIDs `ai-session-detail-screen`, `ai-session-detail-header`, `ai-session-trace-{traceId}`, `ai-session-trace-open-{traceId}`, `ai-session-idle-gap-{index}`, `ai-session-not-found`, `ai-session-truncated`
  - Cases: 3 traces render oldest first; a 6-minute gap renders `6 min` and a 4-minute gap renders nothing; error trace shows status and `errorSummary`; `feedbackComment` "too long" shows as the note; a sensitive trace with `hasFeedbackComment` true shows "Feedback comment hidden (sensitive)" and no text; expanding a sensitive trace keeps I/O collapsed behind the existing disclosure; 404 → not-found state; `truncated` → banner; breadcrumbs `Admin / AI Observability / Sessions / <id>`
  - E2E (E1): the fixture runs 2 chat turns on one new conversation through `/gpt/prompt` with Playwright's `request` context against the real backend. With no AI credentials, the backend answers with its scripted demo agent (`example-backend/src/api/demoAgent.ts`), and `AIService` exports traces through the global observability registry. The fixture sends no session header. Do not use `helpers/mockGpt.ts`: it stubs the stream in the browser, so the backend never writes a trace. The admin opens Sessions and finds the row whose id is that history's id, with trace count 2. They open it, see 2 entries oldest first, and open one into trace detail.
  - Blast radius: none (read-only)
  - Test skills: terreno-frontend-tests

- [x] **T8** — Session link on trace detail and session deep link on Traces
  - Depends on: T7
  - Files: admin-frontend/src/widgets/aiObservability/traces/AiTraceDetailView.tsx, admin-frontend/src/widgets/aiObservability/traces/AiTracesListScreen.tsx, admin-frontend/src/widgets/aiObservability/traces/AiTracesListView.tsx, admin-frontend/src/widgets/aiObservability/traces/*.test.tsx, example-frontend/e2e/admin-ai-sessions.spec.ts
  - Criteria: the session id on trace detail is a link to `ai-session-detail`. The Traces list accepts a `sessionId` screen param that pre-fills the filter, and list rows show the session id.
  - Seam: rendered trace widgets; E1 extension
  - Interface: testIDs `ai-trace-detail-session-link`, `ai-traces-row-session-{traceId}`; `ai-traces?sessionId=<id>`
  - Cases: trace with a session → link navigates to `ai-session-detail?id=`; trace without one → no link and no `session` label; opening `ai-traces?sessionId=s1` requests `sessionId=s1` and shows it in the filter; E1 step: from trace detail, the session link returns to the timeline
  - Blast radius: `aiTracesTable.isolated.tsx` column assertions
  - Test skills: terreno-frontend-tests

- [x] **T9** — Docs, user guide, and the Phase 3 task split
  - Depends on: T4, T5, T8
  - Files: docs/explanation/ai-observability.md, docs/reference/ai.md, docs/how-to/observe-llm-calls.md, docs/user-guide/admin/review-ai-sessions.md, docs/user-guide/admin/review-ai-feedback.md, docs/tasks/ai-observability.md, docs/implementationPlans/ai-observability.md
  - Criteria: docs describe what a session is, its precedence (body → header → chat history → harness conversation), validation, and the routes and screens. User guide pages G1 and G2 exist. Task 3.1 is split, with sessions marked done and users/costs left open.
  - Cases: none (untestable: prose). Roast checks route shapes against T1/T2 and that `bun run check:docs-code` passes. The docs state A10 (older chats have no session).
  - Test skills: none

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q1 | Should the Sessions screen be visible to roles with `aiTrace:list` (including `auditor`), or need its own resource? | Reuse `aiTrace` | A session is a view of traces the role can already list; a new resource forces re-seeds | Add `aiSession` resource + seeds + status flags | T1, T2, T6 |
| Q2 | Default list window: 7 days? | 7 days, overridable up to 90 | Bounds the `$group`; matches Langfuse's time-scoped table | Change constants and the over-range case | T1, T6 |
| Q3 | Should example-frontend keep its per-app-run session for Summarize? | Keep it | It is the example of an app-defined session; chat gets per-thread sessions server-side | Persist it per user/day or drop it | none (docs only) |
| Q4 | Should the timeline load I/O inline on expand, or only link to trace detail? | Inline on expand via `GET /traces/:id` | Langfuse's value is replaying the conversation in one place; sensitive I/O stays behind the same disclosure | Drop expansion; rows only link out | T7 |
| Q5 | Should reading Sessions write an audit event (HIPAA access log), given it lists user ids and conversation ids across owners? | Match `GET /traces`, which has no per-read audit today | A session view shows no more than the trace list already does; auditing traces and sessions together is a separate decision | Add an `AuditEvent` per list and detail read for traces too | T1, T2 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Session-level scores (`ScoreRecord.traceId` optional + `sessionId`), session review queue items, LLM judge over a whole session | Langfuse scores sessions directly; annotation queues and comments accept `SESSION` | L | T2 |
| X2 | Users and Costs analytics screens (rest of Phase 3 Task 3.1) | Same planned task | L | T1 |
| X3 | Bookmark a session; session comments | Langfuse features | M | T7 |
| X4 | Chat-style replay (turn sidebar, in-session search) instead of the timeline | Langfuse's detail view | M | T7 |
| X5 | Server-side ownership check on client `sessionId` (bind a session to its first user) | Elephant: any caller can join another user's session id | M | T3 |
| X6 | Remove the stale Langfuse line from `docs/testing/e2e/ai.md` and declare the other missing trace-list params in OpenAPI | Found during research | S | none |
| X7 | Add `sessionId` to `AIRequest` | AIRequest log has no session field | S | T3 |
| X8 | Backfill `ObsTrace.sessionId` for older chats from `GptHistory.prompts[].traceId` | Traces written before T4 have no session | S | T4 |
| X9 | Drop the superseded `{sessionId, created}` index in production | A3 keeps it | S | T1 |
| X10 | Forward `x-ai-session-id` on `/gpt/remix` | Remix ignores the header today; not a conversation | S | T3 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 | What counts as a chat session? | One per conversation: server falls back to the GptHistory id when the client sends none; explicit ids win | T4 exists; ui GPTChat needs no change |
| D2 | Session-level scores in v1? | No. Roll up trace scores; session scores are X1 | `ScoreRecord` unchanged; plan stays ~9 tasks |

## Sign-off

Status: complete — delivered in #1825; approved 2026-12-18
Cut: 1 round, 12 findings: 11 fixed, 1 moved to expansions (F11 remix → X10), 0 rebutted; no blocking findings, so no second round
