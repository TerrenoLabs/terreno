# GPT chat: the assistant schedules tasks for itself

Today the GPT chat only acts when the user sends a message: a turn lives inside one request
and nothing can wake the conversation later. This change lets the assistant schedule its own
follow-ups inside a chat: a one-off ("in 5 minutes, check again") or a recurring task ("every
15 minutes, check the deploy"). When a task comes due, the server runs a turn in that chat as
the chat's owner, and the reply appears in the chat over sync, whether or not the app is open.
It is an opt-in `@terreno/ai` feature built on `@terreno/jobs`; the example app turns it on.

## The idea

- **Model (`@terreno/ai`)**: `GptHistory` gains `schedules[]`, a subdocument array that syncs
  with the history (no new collection, no new codegen target). Each schedule:
  `{_id, task, kind: "once" | "recurring", everyMinutes?, nextRunAt, status: "active" |
  "completed" | "cancelled", cancelReason?, runCount, maxRuns?, expiresAt?, lastRunAt?, created}`.
  The schedule row is the source of truth. A job firing re-reads it, so cancelling is a status
  flip and needs no job lookup.
- **Agent tools (built-in, only when `schedules` is set)**:
  - `schedule_followup({task, inMinutes})`: a one-off. No approval (D1).
  - `schedule_recurring_task({task, everyMinutes})`: recurring. Needs the user's approval
    through the existing approval ask (`needsApproval`, Allow / Deny card) before the schedule
    exists (D1).
  - `list_scheduled_tasks()` and `cancel_scheduled_task({scheduleId})`, scoped to the current
    chat.
- **Firing (`@terreno/jobs`)**: one job per firing, `terreno.gpt.schedule`, payload
  `{historyId, scheduleId, runAt}`, idempotency key `gpt-schedule:<scheduleId>:<runAtIso>`.
  The host registers it with `defineGptScheduleJob(jobsApp, {chat})` in every process that runs
  jobs (API and standalone worker). The handler reloads the schedule, the history, and the
  owner (via the host's `schedules.loadUser`). If any is gone, it cancels the schedule. If the
  chat is busy (last reply `streaming` or a `pendingAsk`), it defers. Otherwise it runs
  `runBufferedChatTurn` on the server model with a request built from the owner. Clients cannot
  write `schedules` (stripped from history bodies, like `pendingAsk`). The fired prompt is a `user` row
  marked `scheduleId`, so older clients still render it. A recurring schedule enqueues its next
  run until `maxRuns` or `expiresAt`.
- **UI (`@terreno/ui` `GPTChat`)**: new props `schedules` and `onCancelSchedule` show a
  "Scheduled" strip above the composer. Each row shows the task, "in 4 min" or "every 15 min ·
  next 3:45 PM", and a Cancel button (D2). A message with `isScheduled` gets a "Scheduled task"
  caption.
- **Owner cancel**: instance action `POST /gpt/histories/:id/cancelSchedule {scheduleId}`
  (owner only), used by the strip.
- **Run now (`@terreno/jobs` admin)**: `POST /jobs/:id/run-now` sets a `pending` job's `runAt`
  to now. It lets an operator fire a job early, and it is the e2e seam: Playwright cannot wait 5
  real minutes.

Rejected: running scheduled turns on the durable harness (`rt.sleep`). The harness keeps its
own conversations and never touches `GptHistory`, so the reply would not show in the chat.
Rejected: static `jobs` cron schedules. Jobs allows one cron per handler with an empty payload,
not one per chat.

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | Tracer: `schedule_followup` saves a schedule; firing its job runs a marked turn in the chat | none | ai model, tools, job, chatTurn | `ai/src/service/gptSchedules.test.ts` |
| T2 | Firing guards: stale or cancelled schedule, owner or chat gone, busy chat defers | T1 | ai schedule runner | `gptScheduleRunner.test.ts` |
| T3 | Recurring tool behind approval, list/cancel tools, caps and bounds | T1 | ai schedule tools | `gptScheduleTools.test.ts`, route test through `/gpt/prompt` |
| T4 | Recurring runs advance, skip missed runs, stop at `maxRuns` / `expiresAt` | T2, T3 | ai schedule runner | `gptScheduleRunner.test.ts` |
| T5 | Owner cancel action `POST /gpt/histories/:id/cancelSchedule` | T2, T10, T11 | ai gptHistories routes | `gptHistories.test.ts` |
| T6 | Jobs admin `POST /jobs/:id/run-now` | none | jobs admin | `jobsAdmin` route test |
| T7 | GPTChat "Scheduled" strip and "Scheduled task" caption + demo story | none | ui GPTChat, demo | `GPTChat.test.tsx` |
| T8 | Example backend turns schedules on in API and worker; demo agent schedules | T3, T5, T11 | example-backend | backend tests |
| T9 | Example frontend wires the strip and cancel; e2e specs; user guide | T4, T6, T7, T8 | example-frontend, docs | Playwright `ai-schedules.spec.ts` |
| T10 | Clients cannot write `schedules` (PATCH, sync, array routes) | T3 | ai gptHistories routes | `gptHistories.test.ts` |
| T11 | Fired turns use the server model and only allowed host tools | T3 | ai chatTurn | `gptScheduledTurn.test.ts` |

Tracer: T1. The assistant calls `schedule_followup` in a real turn, and running the queued job's handler appends a marked user row and a reply to the same history.
E2E: 3 specs (browser) in `example-frontend/e2e/ai-schedules.spec.ts`, written in T9.
Regression: NATIVE-new-1 → docs/regression/ui-native.md (strip layout and Cancel on phones).
User guide: new `docs/user-guide/ai/scheduled-tasks.md`, update `docs/user-guide/ai/chat.md` link (T9).
Design: None — no canvas; a small strip above the existing composer, ASCII sketch in `## Design`.
Out of scope: a cross-chat "all schedules" screen, cron expressions, notifying the user when a scheduled reply lands, per-user cost caps, Flourish wiring (see Expansions).
Open risks: a scheduled turn runs the owner's host tools unattended: approval-gated tools pause on an ask until the user returns, and other host tools run unattended unless the host narrows them with `scheduledTurnTools` (D4). Fired turns always use the server model, so scheduling is refused for chats on a personal API key (Q6). `schedules` is a new synced field on a published model.
Elephant: cost. `ai/` has no spend cap, so the only brakes on a recurring task calling a paid model all week are the caps in T3 (min interval, max active, `maxRuns`, 7-day expiry). A host with an expensive model gets roughly 670 turns per recurring task at the defaults.

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | `example-frontend/e2e/ai-schedules.spec.ts` (`user sees and cancels a follow-up the assistant scheduled`) | browser | Against the demo agent, the user sends "check on this again in 5 minutes"; `gpt-schedules` shows one row with the task and "in 5 min"; clicking `gpt-schedule-cancel-0` removes the row, and reloading the page still shows no row | T9 |
| E2 | `example-frontend/e2e/ai-schedules.spec.ts` (`a recurring task waits for the user's approval`) | browser | The user sends "every 15 minutes check my todos"; an approval card shows; Deny leaves `gpt-schedules` absent; sending again and choosing Allow shows a row reading "every 15 min" | T9 |
| E3 | `example-frontend/e2e/ai-schedules.spec.ts` (`a scheduled task runs and its reply appears in the chat`) | browser | After E1's setup (without cancelling), the spec signs in as admin over HTTP, finds the pending `terreno.gpt.schedule` job via `GET /jobs?name=terreno.gpt.schedule&status=pending`, and calls `POST /jobs/:id/run-now`; with the chat open, a user message with `gpt-message-scheduled-<i>` and an assistant reply after it appear without a reload, and the strip row is gone | T9 |

## Regression cases

Destination: NATIVE → docs/regression/ui-native.md

Firing times and recurrence are unit-tested with an injected clock, and the strip's logic is
browser-tested (E1–E3). Only the phone layout and touch target need a person.

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| NATIVE-new-1 | Scheduled strip on a phone | Signed in as test@example.com on a phone with the example backend running the demo agent, open **AI**, send "check on this again in 5 minutes", then "every 15 minutes check my todos" and tap **Allow** | Two rows under **Scheduled** sit above the message box, each with its text, "in 5 min" or "every 15 min · next …", and **Cancel** on one line or cleanly wrapped; the message box keeps its full width with the keyboard open; tapping **Cancel** on the first row removes it | iOS, Android | E1, E2 (web logic); layout and touch manual | gpt-chat-schedules |

## User guide

| ID | Page | Change | Audience | Written in |
| --- | --- | --- | --- | --- |
| G1 | `docs/user-guide/ai/scheduled-tasks.md` | new: asking the assistant to check back or repeat a task, approving recurring tasks, the **Scheduled** list, **Cancel**, the "Scheduled task" caption, limits | user | T9 |
| G2 | `docs/user-guide/ai/chat.md` | update: one line and a `## Related` link to G1 | user | T9 |

## Design

None — no canvas: a small strip above the existing composer. Sketch the build follows:

```
 you:       Can you check the deploy again in 5 minutes?
 assistant: [tool] Scheduled follow-up                <- existing tool-call row
            Okay, I'll check again at 3:41 PM.

 ┌ Scheduled ───────────────────────────────────────┐ <- gpt-schedules
 │ Check the deploy status        in 5 min  [Cancel] │ <- gpt-schedule-0, gpt-schedule-cancel-0
 │ Check my todos   every 15 min · next 3:45 PM [Cancel] │ <- gpt-schedule-1
 └───────────────────────────────────────────────────┘
 [ Type a message...                              ] [Send]

 later, in the same chat:
 you:       Check the deploy status
            Scheduled task                           <- gpt-message-scheduled-<i> (caption)
 assistant: The deploy finished at 3:40 PM …
```

The strip is hidden when `schedules` is empty or not passed. It sits on its own row above the
queue from `gpt-chat-steering` (queue below the strip, composer last).

## Tasks

- [ ] **T1** — Let the assistant schedule a follow-up and run it when due
  - Depends on: none
  - Files: ai/src/models/gptHistory.ts, ai/src/types/index.ts, ai/src/service/gptScheduleTools.ts (new), ai/src/service/gptScheduleRunner.ts (new), ai/src/service/gptScheduleEnqueuer.ts (new), ai/src/service/chatTurn.ts, ai/src/schedules.ts (new subpath entry), ai/package.json (`exports["./schedules"]`), ai/src/service/gptSchedules.test.ts (new), docs/reference/ai-schedules.md (new), docs/reference/ai.md (link)
  - Criteria:
    - `GptRouteOptions.schedules?: GptSchedulesOptions` with `loadUser: (userId: string) => Promise<UserDocument | null>` (required) and optional limits added in T3. Without `schedules`, no schedule tool is offered and nothing else changes.
    - `GptHistory.schedules[]` stores the fields in "The idea" plus `firingRunAt?` (the firing in progress). `status` defaults to `active`, `runCount` to 0.
    - With `schedules` set, the turn's built-in tools include `schedule_followup({task: string (1–500 chars), inMinutes: number})`. It pushes a `once` schedule with `nextRunAt = now + inMinutes` (Luxon) and enqueues `terreno.gpt.schedule` with `{historyId, scheduleId, runAt: nextRunAt, defer: 0}` and idempotency key `gpt-schedule:<scheduleId>:<runAtIso>`. It returns `{scheduleId, runAt}` to the model.
    - The main `@terreno/ai` entry never imports `@terreno/jobs`. It enqueues through a module-level enqueuer (`gptScheduleEnqueuer.ts`) that `defineGptScheduleJob` sets. With no enqueuer set, the tool returns `{error: "Scheduling is not available"}`, logs `logger.error`, and saves no schedule.
    - `defineGptScheduleJob(jobsApp, {chat: GptRouteOptions | (() => GptRouteOptions)})`, exported from `@terreno/ai/schedules`, defines the job and sets the enqueuer. Its handler claims the firing atomically (`findOneAndUpdate` on `{_id: historyId, schedules: {$elemMatch: {_id: scheduleId, status: "active", nextRunAt: runAt, firingRunAt: {$exists: false}}}}` that sets `firingRunAt`); a handler that loses the claim does nothing. The winner runs `runBufferedChatTurn` with `{historyId, prompt: task}`, a request built from `loadUser(history.userId)` (`{body: {historyId, prompt}, header: () => undefined, headers: {}, user}`), and a new internal argument `scheduleId`. The schedule is then `completed`, with `runCount` 1, `lastRunAt` set, `firingRunAt` cleared.
    - The turn saves the fired prompt as a `user` row with `scheduleId` set. `/gpt/prompt` ignores a `scheduleId` in its body.
    - In model messages, a row with `scheduleId` reads `Scheduled task you set earlier is due now: <task>`. This and the tool descriptions follow the `ai-prompt-governance` skill; the strings are listed in `docs/reference/ai-schedules.md`.
    - `docs/reference/ai-schedules.md` documents the options, the tool, `defineGptScheduleJob`, the row marker, and the job name.
  - Seam: `POST /gpt/prompt` with the AI SDK mock model (existing `gpt.test.ts` pattern) to make the tool call. Then the exported job handler is called directly with the enqueued payload.
  - Interface: `schedule_followup` input `{task, inMinutes}` → result `{scheduleId: string, runAt: string /* ISO */}`. Job payload `{historyId: string, scheduleId: string, runAt: string, defer: number}`. History row `{type: "user", text: <task>, scheduleId}`.
  - Cases:
    - The mock model calls `schedule_followup({task: "Check the deploy", inMinutes: 5})` at a fixed now of 2026-12-11T15:00Z → the history has one schedule `{kind: "once", status: "active", nextRunAt: 15:05Z}`, and one `Job` `{name: "terreno.gpt.schedule", runAt: 15:05Z, idempotencyKey: "gpt-schedule:<id>:2026-12-11T15:05:00.000Z"}`.
    - Running the handler with that payload → the history ends with a user row `{text: "Check the deploy", scheduleId}` and an assistant row `complete`. The schedule is `completed`, `runCount: 1`.
    - The model call for the fired turn receives a user message starting `Scheduled task you set earlier is due now:`.
    - Running the handler twice in a row with the same payload → one fired turn. Two concurrent handler calls (`Promise.all`) with the same payload → one fired turn, one user row.
    - `POST /gpt/prompt {prompt: "hi", scheduleId: "<any>"}` → the saved user row has no `scheduleId`.
    - Chat options without `schedules` → the tools passed to the model have no `schedule_*` names.
    - `schedules` set but `defineGptScheduleJob` never called → `{error: "Scheduling is not available"}`, no schedule saved.
    - Importing `@terreno/ai` (main entry) pulls in no `@terreno/jobs` module (assert on the import graph, e.g. a `packageExports`-style test that grep-checks built `dist/index` imports).
    - `inMinutes` 0 or 10081, or `task` "" → the tool returns a validation error and saves nothing (bounds from T3 defaults: 1 min to 7 days).
  - Blast radius: `GptHistory` syncs to clients (`gpt/histories` collection). The new field is additive, so the syncdb codegen gains `schedules` (regenerated in T9). Client writes to `schedules` are closed in T10. The admin AI request explorer reads `AIRequest` and needs no change (case: none). `buildMessages` is covered above.
  - Test skills: terreno-backend-tests, ai-prompt-governance

- [ ] **T2** — Skip, cancel, or defer a scheduled run when the chat or its owner changed
  - Depends on: T1
  - Files: ai/src/service/gptScheduleRunner.ts, ai/src/service/gptScheduleRunner.test.ts (new), docs/explanation/ai-schedules.md (new)
  - Criteria:
    - The handler does nothing when the schedule is missing, not `active`, or its `nextRunAt` is not the payload `runAt` (a stale job from before a reschedule). A deferral never writes the history: `nextRunAt` stays put and only the job payload's `defer` count grows.
    - The history is deleted (`isDeleted`) or missing → the schedule is `cancelled` with `cancelReason: "chat-deleted"`, and no turn runs.
    - `loadUser` returns null → `cancelled` with `cancelReason: "owner-unavailable"`, and no turn runs. `loadUser` throws → the handler rethrows before any turn runs, so jobs retries; the schedule stays `active`.
    - The chat is busy (its last assistant row is `streaming` and the history is not stale by the resume route's rule, `history.updated` within `streamStaleAfterMs`, default 60 s, `ai/src/routes/gpt.ts`; or `pendingAsk` is set) → the claim is released, a new job is enqueued at now + 30 s with the same `runAt`, `defer: n+1`, and key `gpt-schedule:<id>:<runAtIso>:defer<n+1>`, and no turn runs. Because deferrals do not write the history, a stuck `streaming` row goes stale and the next firing runs. After 10 deferrals of one firing, a `once` schedule is `cancelled` with `cancelReason: "chat-busy"`.
    - A turn that returns `error` still counts as a run (`runCount` +1, `lastRunAt` set). The handler does not throw, so jobs does not retry and run the prompt twice.
    - `docs/explanation/ai-schedules.md` explains these rules and why the schedule row is the source of truth.
  - Seam: the exported job handler, called directly, with an injected clock
  - Interface: as T1. Schedule `cancelReason`: `"chat-deleted" | "owner-unavailable" | "chat-busy" | "user" | "assistant"`.
  - Cases: the schedule is already `cancelled` → no rows added. Payload `runAt` ≠ `nextRunAt` → no rows. History soft-deleted → `cancelled/chat-deleted`. `loadUser` → null → `cancelled/owner-unavailable`. `loadUser` throws → handler rejects, schedule `active`, no rows. Last assistant row `streaming`, history updated 10 s ago → one new pending job at +30 s with `defer: 1`, no rows, history `updated` unchanged. Stuck `streaming` row, history updated 10 min ago → the turn runs. Stuck row updated 20 s ago, then 3 deferrals 30 s apart with no other writes → the 3rd handler call runs the turn. The 11th busy firing → `cancelled/chat-busy`. The mock model throws → the schedule has `runCount: 1`, and the handler resolves.
  - Blast radius: none beyond the schedule row (the job model is written only through `enqueue`).
  - Test skills: terreno-backend-tests

- [ ] **T3** — Recurring tasks behind the user's approval, plus list, cancel, and limits
  - Depends on: T1
  - Files: ai/src/service/gptScheduleTools.ts, ai/src/types/index.ts, ai/src/models/gptHistory.ts (index), ai/src/service/gptScheduleTools.test.ts (new), ai/src/routes/gptApprovals.test.ts, docs/reference/ai-schedules.md
  - Criteria:
    - `schedule_recurring_task` is offered only when `asks` is on too (approval needs asks); with `schedules` set and asks off, it is left out and `logger.warn` says why.
    - `schedule_recurring_task({task, everyMinutes})` has `needsApproval: true`. The approval ask reads "Run “<task>” every <n> minutes?", with Allow / Deny. Allow creates `{kind: "recurring", everyMinutes, nextRunAt: now + everyMinutes, maxRuns, expiresAt: now + recurringExpiresAfterDays}` and enqueues its first job. Deny creates nothing.
    - `list_scheduled_tasks()` returns this chat's `active` schedules: `[{scheduleId, task, kind, everyMinutes?, nextRunAt}]`.
    - `cancel_scheduled_task({scheduleId})` marks an active schedule in this chat `cancelled/assistant`. An unknown id or another chat's id → `{error: "No such scheduled task"}`.
    - Limits from `GptSchedulesOptions`, with defaults: `minDelayMinutes` 1, `maxDelayMinutes` 10080, `minEveryMinutes` 5, `maxActivePerChat` 5, `maxActivePerUser` 20, `recurringMaxRuns` 672, `recurringExpiresAfterDays` 7. An out-of-range or over-cap call returns `{error: <which limit>}` and saves nothing. The per-chat cap is enforced atomically: the push filters on fewer than `maxActivePerChat` active schedules (`$expr` + `$size` of `$filter` on `schedules`), so parallel calls in one step cannot both pass. The per-user cap is an aggregation (`$match {userId}` → `$unwind schedules` → `$match status active` → `$count`) checked before the push, backed by an index on `{userId, "schedules.status"}`; it is best-effort under races across chats (documented).
  - Seam: `POST /gpt/prompt` with the mock model. The approval is answered via the existing ask-answer route (pattern in `gptApprovals.test.ts`).
  - Interface: the tool inputs and outputs above. Errors are tool results, not HTTP errors.
  - Cases: chat options with `schedules` but without `asks` → `schedule_recurring_task` is not offered, `schedule_followup` is, and one `logger.warn` names the missing `asks`. `everyMinutes: 15` → the ask is pending, and the history has no schedule. Allow → one recurring schedule and one job at +15 min. Deny → none. `everyMinutes: 4` → `{error}` naming `minEveryMinutes`. Six follow-ups in one chat → the 6th returns `{error}` naming `maxActivePerChat`. Four active in a chat, then two `schedule_followup` calls in one model step → exactly one saved, the other `{error}`. 20 active across 4 chats → the 21st errors. List after one cancel → only active ones. Cancelling another chat's id → error, and that schedule stays active.
  - Blast radius: approval asks also run for host tools. The existing `gptApprovals.test.ts` cases must still pass (re-run).
  - Test skills: terreno-backend-tests, ai-prompt-governance

- [ ] **T4** — Run recurring tasks on their interval until they end
  - Depends on: T2, T3
  - Files: ai/src/service/gptScheduleRunner.ts, ai/src/service/gptScheduleRunner.test.ts, docs/explanation/ai-schedules.md
  - Criteria:
    - After a recurring run: `runCount` +1. `nextRunAt` = the first `nextRunAt + k·everyMinutes` that is after now (missed runs are skipped, not caught up). The next job is enqueued.
    - When `runCount` reaches `maxRuns`, or the next run would fall after `expiresAt`, the status becomes `completed` and no job is enqueued.
    - A deferral (T2) on a recurring schedule moves only this firing. After 10 deferrals, that firing is skipped and the next interval is scheduled (the schedule is not cancelled).
    - A schedule cancelled while its turn runs stays `cancelled` (the status write filters on `status: "active"`).
  - Seam: the job handler with an injected clock
  - Interface: as T1–T3
  - Cases: every 15 min, the run at 15:00 → next 15:15. The handler runs late at 15:47 for the 15:00 run → next 16:00. `maxRuns: 2`, second run → `completed`, no new job. `expiresAt` 15:20, the run at 15:15 → `completed`. Cancelled mid-turn → stays `cancelled`, no new job. 10 busy deferrals → next interval scheduled, still `active`.
  - Blast radius: none beyond schedule rows and jobs
  - Test skills: terreno-backend-tests

- [ ] **T5** — Let the chat's owner cancel a scheduled task
  - Depends on: T2, T10, T11
  - Files: ai/src/routes/gptHistories.ts, ai/src/routes/gptHistories.test.ts, docs/reference/ai-schedules.md
  - Criteria: `POST /gpt/histories/:id/cancelSchedule {scheduleId}` (a modelRouter instance action, `IsOwner`, mounted only when `chat.schedules` is set) marks the schedule `cancelled/user` and returns the history. The route is in OpenAPI.
  - Seam: HTTP route
  - Interface: body `{scheduleId: string}` (zod strict) → 200 `{data: <history>}`
  - Cases: owner cancels an active schedule → 200, `cancelled/user`. Unknown `scheduleId` → 404. An already cancelled schedule → 200, no change. Another user → 403. No token → 401. Chat options without `schedules` → 404 (not mounted).
  - Blast radius: a pending job for it fires later and no-ops (T2 case "already cancelled").
  - Test skills: terreno-backend-tests

- [ ] **T6** — Let an admin run a pending job now
  - Depends on: none
  - Files: jobs/src/jobsService.ts, jobs/src/routes/jobsAdmin.ts, jobs/src/tests/jobsAdmin.test.ts, docs/reference/jobs.md
  - Criteria: `POST /jobs/:id/run-now`, behind the same access as the other admin routes, sets a `pending` job's `runAt` to now, dispatches it to an external runner when one is set, and returns the job. Any other status → 400 "Job cannot be run now". Unknown id → 404.
  - Seam: HTTP route
  - Interface: → 200 `{data: <job>}` with `runAt` ≈ now
  - Cases: a pending job at +5 min → `runAt` ≤ now, and the next worker drain runs it. A `running` job → 400. A missing id → 404. A non-admin → 403 (per the existing jobs admin access tests). With a custom runner set (pattern in `jobsCustomRunner.test.ts`) → run-now calls the runner's dispatch once with the job.
  - Blast radius: the jobs admin frontend lists jobs (no change, case: none)
  - Test skills: terreno-backend-tests

- [ ] **T7** — Show scheduled tasks above the GPTChat composer
  - Depends on: none
  - Files: ui/src/GPTChat.tsx, ui/src/GPTChat.test.tsx, demo/story-config/GPTChat.config.tsx, demo/stories/GPTChat.stories.tsx
  - Criteria:
    - New props: `schedules?: GPTChatSchedule[]`, where `GPTChatSchedule = {id, task, kind: "once" | "recurring", everyMinutes?, nextRunAt: string}`, and `onCancelSchedule?: (id: string) => void`.
    - A non-empty `schedules` renders `gpt-schedules` with one `gpt-schedule-<i>` row per item. A row shows the task, then "in <n> min" (once, rounded up, "in <1 min" under a minute) or "every <n> min · next <h:mm a>" (recurring, Luxon local time). It has a Cancel button `gpt-schedule-cancel-<i>` when `onCancelSchedule` is set.
    - `GPTChatMessage.isScheduled` renders the caption "Scheduled task" (`gpt-message-scheduled-<i>`) under a user message.
    - A demo story shows both row kinds.
  - Seam: rendered component (RNTL)
  - Interface: the props above
  - Cases: empty or undefined `schedules` → no `gpt-schedules`. Once at now+5 min → "in 5 min". Once at now+30 s → "in <1 min". Recurring every 15 → "every 15 min · next 3:45 PM" (TZ pinned). Pressing cancel on row 1 → `onCancelSchedule` with that id. No `onCancelSchedule` → no cancel buttons. A message with `isScheduled` → caption. A message without it → no caption.
  - Blast radius: none (new optional props)
  - Test skills: terreno-frontend-tests

- [ ] **T8** — Turn schedules on in the example backend, including the standalone worker
  - Depends on: T3, T5, T11
  - Files: example-backend/src/api/ai.ts, example-backend/src/api/chatOptions.ts (new), example-backend/src/jobs/createExampleJobsApp.ts, example-backend/src/api/demoAgent.ts, example-backend/src/api/demoAgent.test.ts, example-backend/src/jobs/bootstrapJobsWorker.test.ts (or the existing worker test)
  - Criteria:
    - Build the chat `GptRouteOptions` in one factory, `createExampleChatOptions()`, used by `ai.ts` and by `createExampleJobsApp`, which calls `defineGptScheduleJob` with the factory as a getter. The factory starts the services it needs itself (`getAiService()`, `getMcpService()`, `initFileStorageService()` move out of `addAiRoutes`), so the standalone `bun run jobs:worker` has them too. The API process and the worker both define `terreno.gpt.schedule`.
    - `schedules: {loadUser: (id) => User.findOneOrNone({_id: id, disabled: {$ne: true}})}` (or the example's disabled field).
    - Demo agent: "check (on this|again|back) in <n> minute(s)" → calls `schedule_followup` with `inMinutes: n` and a task taken from the chat. "every <n> minutes <task>" → calls `schedule_recurring_task`. A prompt from a row with the scheduled-task prefix → replies "Checked: <task>." After a schedule tool result, it replies with the confirmation text.
  - Seam: the demo model's `doStream` given prompts (existing `demoAgent.test.ts` pattern), and the job definitions list of `createExampleJobsApp`
  - Interface: as above
  - Cases: "check on this again in 5 minutes" → a tool call `schedule_followup {inMinutes: 5}`. "every 15 minutes check my todos" → `schedule_recurring_task {everyMinutes: 15, task: "check my todos"}`. A scheduled-prefix prompt → text "Checked: …". `createExampleJobsApp()` defines `terreno.gpt.schedule`. Running the handler with options built by `createExampleChatOptions()` in a process that never called `addAiRoutes` (worker path) → the history gains an assistant reply from the demo agent. `createPerRequestTools` on the built request sees `req.body.historyId`.
  - Blast radius: the existing demo scenarios (asks, cleanup) must still match. Re-run `demoAgent.test.ts`.
  - Test skills: terreno-backend-tests

- [ ] **T9** — Show and cancel scheduled tasks in the example app; e2e and user guide
  - Depends on: T4, T6, T7, T8
  - Files: example-frontend/app/(tabs)/ai.tsx, example-frontend/store/apiSdk.ts and store/syncDbSdk.ts (regenerated only), example-frontend/e2e/ai-schedules.spec.ts (new), .circleci/continue-config.yml (`ai-schedules` in the `app-ai` shard), docs/regression/ui-native.md (NATIVE-new-1), docs/user-guide/ai/scheduled-tasks.md (new), docs/user-guide/ai/chat.md, docs/user-guide/README.md
  - Criteria:
    - The AI screen maps the open history's `active` `schedules` to `GPTChat.schedules`, and rows with `scheduleId` to `isScheduled`.
    - `onCancelSchedule` calls the generated `cancelSchedule` action hook.
    - A scheduled turn's rows appear in an open chat over sync with no reload.
    - Specs E1–E3, and pages G1 and G2 with the index entry.
  - Seam: browser (Playwright) against the running backend with the demo agent
  - Interface: as T5 and T7
  - Cases: E1–E3 as in `## E2E tests`
  - Blast radius: the other `ai-chat.spec.ts` cases still pass (re-run)
  - Test skills: terreno-frontend-tests

- [ ] **T10** — Keep schedules server-written only
  - Depends on: T3
  - Files: ai/src/routes/gptHistories.ts, ai/src/routes/gptHistories.test.ts, ai/src/models/gptHistory.ts (OpenAPI `readOnly`)
  - Criteria: history create, update, sync writes, and the array routes (`POST /gpt/histories/:id/schedules`, `PATCH`/`DELETE /gpt/histories/:id/schedules/:itemId`) cannot add, change, or remove `schedules`, the same way `pendingAsk` is dropped today (`gptHistories.ts` body cleaning). Client-written `prompts` lose `scheduleId`. OpenAPI marks `schedules` `readOnly`.
  - Seam: HTTP routes and the sync write path
  - Interface: unchanged routes; `schedules` is ignored in bodies (200, field untouched) and the array routes for `schedules` answer 403 or 405 per modelRouter's disabled-field rule (pick the one `pendingAsk` gets; if none, 405)
  - Cases: owner `PATCH {schedules: [{task: "x", kind: "recurring", everyMinutes: 1, status: "active", nextRunAt: <now>}]}` on a history with no schedules → 200, `schedules` still empty. A sync update carrying `schedules` → stored `schedules` unchanged. `POST /gpt/histories/:id/schedules {task: "x"}` → no schedule stored. `DELETE /gpt/histories/:id/schedules/<id>` on an active schedule → it stays active. `PATCH` with a prompt row carrying `scheduleId` → stored row has no `scheduleId`. `POST /gpt/histories {schedules: [...]}` → created with empty `schedules`.
  - Blast radius: the example app writes histories over sync (titles, ratings) → re-run `gptHistoriesSync.test.ts`.
  - Test skills: terreno-backend-tests

- [ ] **T11** — Fire turns on the server model with the host's allowed tools
  - Depends on: T3
  - Files: ai/src/service/chatTurn.ts, ai/src/service/gptScheduleTools.ts, ai/src/types/index.ts, ai/src/service/gptScheduledTurn.test.ts (new), docs/reference/ai-schedules.md
  - Criteria:
    - A fired turn always runs on the server model (`aiService` / `createServerModelFn`), never a per-request key. When the turn that calls a schedule tool runs on a per-request key (`x-ai-api-key` set), the tool returns `{error: "Scheduling needs the server model"}` and saves nothing (Q6).
    - `schedules.scheduledTurnTools?: string[]` lists the host tools a fired turn is offered (built-in and ask tools stay). Unset → the same host tools as an attended turn (D4).
  - Seam: `POST /gpt/prompt` and the job handler with the mock model
  - Interface: as above
  - Cases: scheduling turn sends `x-ai-api-key` → `{error: "Scheduling needs the server model"}`, no schedule. Fired turn on a history whose earlier turns used a per-request key → mock `createModelFn` is not called, server model is. `scheduledTurnTools: ["listTodos"]` with host tools `listTodos` and `deleteTodo` → the fired turn's model call offers `listTodos` and not `deleteTodo`; an attended turn still offers both. `scheduledTurnTools` unset → the fired turn offers the same host tools as an attended turn (`listTodos` and `deleteTodo`), and `deleteTodo` still pauses on its approval ask.
  - Blast radius: attended turns use the same `collectTools` → the attended-turn case above, and re-run `gpt.test.ts`.
  - Test skills: terreno-backend-tests

## Assumptions

- The AI SDK's `needsApproval` approval path works for a built-in tool the same way it does for host tools. T3 tests this through `/gpt/prompt`.
- The example backend runs the jobs worker in the API process by default (`JOBS_START_WORKER` unset), so e2e needs no separate worker.
- The e2e backend has no model key, so chat uses the scripted demo agent. The specs need no stream mocks.
- A server-side write to `GptHistory` reaches an open chat over the sync socket (the research read the code but did not run it). E3 proves it.
- Times are stored in UTC and shown in the device's local time.

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q1 | What limits should apply by default? | Min delay 1 min, max 7 days; recurring at most every 5 min; 5 active per chat, 20 per user; recurring tasks end after 7 days or 672 runs | There is no cost cap in `ai/`. 7 days × every 15 min = 672 | Only defaults and test literals change | T3, T4 |
| Q2 | Should recurring intervals accept cron expressions ("weekdays at 9am")? | No, minutes only | Keeps the tool simple for the model; jobs' cron parser exists if needed later | A `cron` input on the recurring tool, plus timezone handling | T3, T4, T7 |
| Q3 | What happens when a scheduled task comes due while the user is mid-conversation? | Defer 30 s, up to 10 times, then skip that firing | Two turns writing one history at once would interleave rows | Run immediately with interrupt semantics, or queue behind the user | T2, T4 |
| Q4 | How do e2e tests fire a job without waiting 5 real minutes? | Add admin `POST /jobs/:id/run-now` to `@terreno/jobs` (T6) | Useful to operators too; requeue only accepts finished jobs | A test-only env clock in the example backend instead; T6 dropped | T6, T9 |
| Q5 | Should a scheduled turn that runs approval-gated host tools wait for the user? | Yes, it pauses on the ask like any turn, and later firings defer while the ask is pending | Unattended turns must not bypass approvals | Skip approval-gated tools in scheduled turns (new turn flag) | T2 |
| Q6 | Which model runs a scheduled turn, and what if the user chats on their own API key? | Always the server model; scheduling is refused in a turn running on a per-request key | The key lives only in request headers and is never stored; storing it would be a secret at rest | Store an encrypted per-schedule key, or fall back silently to the server model | T11 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Push or email notice when a scheduled reply lands while the app is closed | Replies land silently otherwise | M | T9, `@terreno/comms` |
| X2 | A "Scheduled tasks" screen across all chats | The strip only shows the open chat | M | T5 |
| X3 | Per-user AI spend cap | The Elephant: there is no cost brake beyond the schedule caps | L | none |
| X4 | Wire schedules into Flourish | Opt-in host work | S | all |
| X5 | "Run now" button on a strip row for users | Shares the T6 seam | S | T6, T7 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 | Can the agent create schedules on its own, or must the user approve them? | One-off follow-ups need no approval; recurring tasks need the user's approval (approval ask) first | Two tools; only `schedule_recurring_task` has `needsApproval` |
| D2 | How does a user see and stop schedules? | Agent tools plus a "Scheduled" strip in GPTChat with Cancel | T5, T7, T9 |
| D4 | Which host tools may a scheduled turn use while the user is away? (was Q7) | Same tools as an attended turn; hosts may narrow with `scheduledTurnTools`; approval-gated tools still pause | T11 default and its case; T8 sets no allowlist |
| D3 (durable) | Where does this live? | A framework feature in `@terreno/ai`, opt-in and off by default, built on `@terreno/jobs`; the example app enables it | `schedules` option, `@terreno/ai/schedules` subpath |

## Sign-off

Status: approved 2026-12-11
Cut: 2 rounds, 21 findings: 20 fixed, 1 moved to questions (Q7 consent default), 0 rebutted
