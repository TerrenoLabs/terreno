# AI observability

Terreno ships prompt versioning, nested traces, evaluators, datasets, experiments, and a local human review queue **inside `@terreno/ai`**, with operator UI in **`admin-frontend` only**.

## Why built in

Apps must iterate prompts without a required vendor account, so the prompt registry, traces, and review queue live in the app's own Mongo. Traces and scores **fan out** to every registered sink (local Mongo plus any extra `TraceSink` / `ScoreSink` plugin an app registers). Prompts, datasets, experiments, and the review queue have **one writer** each (a primary). The review queue is **local-only**.

That split is the two planes:

| Plane | Write | Admin read |
| --- | --- | --- |
| Telemetry (traces, scores) | All sinks, best-effort | Local |
| Control (prompts, datasets, experiments, queue) | One primary per capability | That primary |

`local` is the only control primary, and the default for all four. `experiments.primary` must equal `datasets.primary`.

`ObservabilityApp` fails boot (constructor throws) when:

| Error | Cause |
| --- | --- |
| `experiments.primary must equal datasets.primary` | Mixed dataset/experiment writers |
| `reviewQueue.primary must be local` | `reviewQueue` set to anything but `local` |
| `<capability> primary "<id>" has no plugin` | No registered plugin with that `id`, capability, and store |

Telemetry sinks still fan out even when a control primary is local-only.

Admin chrome lives in `admin-frontend`. One sidebar group **AI Observability** holds Prompts,
Traces, Evaluators, Datasets, Experiments, and Review (Review is omitted when the local plugin is
off). Existing **AI Requests** stays under **Screens**. Every observability screen shows
breadcrumbs (`Admin / AI Observability / <Section>` on lists, plus `/ <leaf>` on detail
screens), a quiet status chip from `GET /ai/observability/status`, and one left-aligned page
header with the screen's single primary action. Prompt detail is a hub (Versions, Traces, Experiments).
Versions shows the description, folder, tags, and the version editor on one screen;
versions are immutable in admin (`Save as vN+1`); apps never inline the string.

## Why this shape for product work

AI features built on Terreno follow an 8-step loop: gold dataset → labels → prompt versions → evaluators → experiments with gates → `production` label → live traces and in-app feedback → weak traces back into the dataset.

In-app feedback is two kinds of score on the output's trace. `user-feedback` is what the user said: thumbs, an optional comment, or an outcome class. `user-signal` is what the user did: accepted, dismissed, copied, edited, or regenerated the output. They stay separate because signals are plentiful and ambiguous (a dismissal can mean "wrong" or "not now"), while a thumbs down is a judgement. Routes return the trace id with each output (`createTraceId()`; chat stores it on the reply), so the product can attach feedback without knowing anything about observability. A thumbs down can queue the trace for human review (`feedbackReview`), and operators find the rest with the Traces feedback filters.

Feedback flows back into the loop through datasets, never straight into experiments. Adding a trace copies its output as the expected answer, so a trace the user rejected lands unproofread and tagged: a known-bad answer must be relabeled by a human before an experiment can score against it.

That loop is the product requirement, not an optional dashboard. Operator steps: [Develop an AI feature](../how-to/ai-feature-development.md). Registration and env: [Observe LLM calls](../how-to/observe-llm-calls.md). Models and routes: [AI reference](../reference/ai.md). Design lock: [implementation plan](../implementationPlans/ai-observability.md).

## RBAC (domain-neutral)

Observability HTTP routes use Terreno RBAC resources (`aiPrompt`, `aiTrace`, `aiReview`,
`aiDataset`, `aiExperiment`, `aiEvaluator`) instead of domain-specific approval vocabulary.
Pass the same `accessControl` instance on `ObservabilityApp` and `AdminApp` so
`GET /ai/observability/status` permissions match `/admin/config` screen filtering. Admin widgets
hide write controls from status flags (fail closed while status is loading or errored). Seeded
`admin` receives every observability action; `auditor` receives `list` and
`read` on each observability resource through the read-only sentinel (but not `admin:access` —
pair auditor with a shell grant in a composed consumer role); `superadmin` receives `*`. Existing
customized `admin` and `auditor` roles gain only missing observability actions on re-seed. Legacy
`user.admin` remains a full-access fallback when RBAC is enabled. See
[API reference](../reference/api.md#ai-observability-rbac). The example backend registers
`accessControl: access` on `ObservabilityApp` and seeds optional `aiObservabilityViewer` and
`aiObservabilityOperator` roles (not auto-assigned) in `example-backend/src/rbacRoles.ts`.

`AIRequest` remains the cheap per-call log. Observability traces are the nested, scored, user/session/cost record used in the SOP.

## Prompt hub relationships (phase 4)

Prompts may carry an optional domain-neutral `description` (folder semantics stay consumer-defined). A `/` in `folder` or in `name` is a nested folder in the admin list: `appointmentAI/intake/_preamble` lives in `intake` inside `appointmentAI`, and the last name segment is the prompt. The list shows one folder level at a time: each folder is a row you open, and **Up** returns to the parent. Tag and search are the filters; while either is active they match prompts in every folder, and the folder rows are hidden until both are cleared. The prompt list includes each prompt's `tags`, and the admin list filters by one of those tags in the browser. `GET /ai/observability/prompts/:name` composes bounded recent **traces** and **experiments** for that prompt name so the admin hub does not scan full trace or experiment lists on the client. Trace evidence is version-aware: list filters accept `prompt` plus optional `promptVersion`, and relationship trace rows include the matching `promptVersion` from `ObsTrace.prompts[]`. The same optional positive integer `promptVersion` on prompt detail filters hub traces with `$elemMatch` on `prompts` (name and version). Omit it to keep the unfiltered prompt-name match. Invalid or non-positive versions return **400**. Experiment relationships filter server-side by `promptName` on `GET /ai/observability/experiments?promptName=…` (omit or pass an empty value for no filter). The experiment list endpoint returns summary rows without per-item hydration; use experiment detail for full item results. Reading relationships uses the same `aiPrompt:read` grant as prompt detail. Detail also returns `usedBy` (`items`, `limit`, `total`): other prompts whose saved text contains `{{> this name}}`, capped at 20 like the other relationships. The editor inserts that tag from the **Insert prompt reference** modal.

## Phase 1 reference loop

The example backend always registers the local plugin. Its idempotent seed creates
`examples/example-summarize` with production on v1 and an experimental v2, the human
`correctness-human` evaluator, the automatic `schema-assert` evaluator, and a two-item
`example-gold` dataset. It also creates `chat-safety-synthetic`, a proofread set of
two-person chats for routing, toxicity, privacy, and dismissive-reply experiments.
This makes the review and experiment loops walkable with no external service:
resolve the production prompt → emit a trace → inspect spans and sensitive I/O → send the
trace to Review → record a human score.

The example frontend supplies that first step from real product usage: **Todos → Summarize**
calls `/ai/example-summarize`, which resolves `example-summarize` by name and `production`
label server-side. Prompt selection stays on the server, while the client only contributes
identity (`x-ai-session-id`) and, when the backend has no provider credentials, the user's own
key.

`AI_OBS_PRICE_MAP_JSON` belongs to deployment configuration because prices change
independently of prompt versions. A missing model price preserves token counts and omits
USD cost; it never invents `$0`.

## Sessions

A session groups the traces of one conversation so an admin can read it in order. The id is
`body.sessionId`, then the `x-ai-session-id` header, then the chat thread's history id, so chat
needs no client change; a harness conversation uses its own id. Ids are validated at ingest (1 to
199 printable ASCII characters) and an invalid one is dropped, never rejected. Sessions are
computed at read time with a `$group` over traces, bounded by a 7-day default window and the
`{sessionId, startedAt}` index, and they reuse the `aiTrace` permissions. A session view shows
no prompt or output text. Chats from before sessions shipped have none.

## Phase 2 backend (evaluators, datasets, experiments)

With the local plugin registered and primaries set to `local`, the control plane now includes:

- **`llm-judge` and `json-assert` evaluators** — judges call `AIService.generateJsonObject` through a named registry prompt (`judgePromptName`); create/update rejects a judge when the prompt `outputSchema` omits a required dimension (the error names that key). `json-assert` supports path/constraint checks and a built-in mode that validates output against the prompt version `outputSchema`. Parse or generation failures record an error outcome instead of throwing to the caller. Custom creates score a full trace; generation span and dataset item targets are reserved. Seeded templates install `correctness` / `hallucination` / `helpfulness` / `toxicity` as `llm-judge`, `schema-assert` as `json-assert`, and `*-human` variants for the review queue.
- **Human review evaluators** — sending traces to review requires a `human` evaluator. Its dimensions become the review item's score fields and its instructions tell the reviewer how to apply them. `llm-judge` and `json-assert` evaluators run automatically and are rejected from the human queue.
- **Review batches and judge agreement** — a human evaluator with several yes/no dimensions (each with a reviewer `question`) acts as a question set. A batch fixes the traces people answer, so an operator can run any number of LLM judges over the same traces and see, per judge and per question, how often the judge gives the human answer. That number is what tells you a new judge can replace or extend human review; disagreements point at the prompt rule to fix.
- **Datasets** — CRUD plus item provenance (`origin`, `proofread`, `sourceTraceId`, tags, outcome class). Import accepts **JSON** (bare objects or structured rows) and **CSV** (quoted fields; `input.*` / `expectedOutput.*` column prefixes). Rows validate against the bound prompt input schema when configured. Adding from a trace copies I/O; sensitive traces always land `proofread: false`. The trace's live user feedback rides along as `metadata.userFeedback` (`{thumbs?, outcome?, comment?, signals}`). Adding a trace copies its output as `expectedOutput`, so a trace the user rejected (thumbs down, outcome `fp`/`fn`, or `dismissed`) would otherwise become a gold label for a known-bad answer: those items land `proofread: false` with `user:thumbs-down`, `user:false-positive`, `user:false-negative`, or `user:dismissed` tags, and experiments skip them until a human relabels the expected output. Deleting an item never mutates the trace. In the admin UI, clicking an item opens a page that edits expected output as fields from `expectedOutputSchema`, or from the stored JSON when no schema is set. The expected output is the golden label; only proofread items count toward experiments. Opening an item from the Needs review queue shows review steps, and **Save and next** moves to the next unproofread item in list order (`ai-dataset-item`, `replace`), returning to the Needs review tab (`ai-dataset-detail?id=…&tab=needsReview`) when none are left.
- **Experiments** — compare 2–3 prompt versions on a dataset with optional `modelOverride` (requires `aiServiceFactory` on `ObservabilityApp`), evaluator thresholds (defaulting to the SOP gates), **per-version gate tiles** (`gates[].version`; the results screen groups them in one card per version and shows operators as ≥ ≤ > < =, never `gte`/`lte`), outlier/low-confidence item ids, and version-scoped promote (**409** when the selected version's gates fail). Unproofread items are excluded unless `includeUnproofread` is true. Local runs compile exact prompt versions and call `AIService.generateText` with compiled `prompt` + `systemPrompt` (no `promptName`/`promptLabel`). `ObservabilityApp` wires the local experiment runner from `aiService` at register time.

Operator UI for datasets and experiments ships in tasks 2.7–2.9; routes and stores are live for API clients and tests today.

## The eval pipeline: humans first, then calibrated judges

Terreno's evaluation flow has four steps, and each step reuses the one before it:

1. **Build a dataset** of traces (or hand-written items).
2. **Humans answer a question set** — a `human` evaluator whose dimensions are usually yes/no
   `question`s — for every dataset item, through review batches built from the dataset. Each
   submitted answer is written back onto the dataset item (`humanAnswers`).
3. **Calibrate the judge.** A judge calibration experiment (`kind: "judge"`) runs 2–3 versions of
   an LLM judge's prompt over the human-answered items and ranks the versions by agreement with
   the humans. Iterate on the judge prompt until a version clears the target (default 90%), then
   promote it.
4. **Compare product prompts** with ordinary prompt experiments, scored by a judge whose
   calibration (latest agreement, and whether it is stale) shows on the evaluator.

Human answers are expensive, so they are reused: a dataset judged once feeds any number of judge
experiments. The rule that keeps reuse honest is the **question fingerprint** — a hash of each
question's key, type, wording, and range. Answers stay *current* while the fingerprint matches;
rewording a question makes them *stale*, the dataset shows them as stale, new review batches
re-queue those items, and judge calibrations based on the old wording are flagged stale.
Judges always see what reviewers saw (the source trace, else the item's input and expected
output), so agreement measures the judge, not a difference in evidence.

## GPT tool spans and nested traces

`/gpt/prompt` streams tool rounds to the client **and** records them in observability traces. Each provider `tool-call` / `tool-result` pair becomes a `TOOL` span (input args, cleaned output, timing, `parentSpanId` on the chain root). When tools run, the exported trace uses a `CHAIN` root wrapping those `TOOL` children instead of a lone `LLM` span. Plain `AIService.generate*` calls without tool children still log a single `LLM` root.

## Admin multi-stage trace smoke test

`POST /ai/observability/traces/test-multi-stage` (admin-only) exercises a real multi-stage workflow through the configured `ObservabilityApp.aiService`: two `generateJsonObject` LLM passes (`skipTrace: true`) with named output schemas, a deterministic local `text-metrics` tool stage, then a final synthesis `generateJsonObject` call against a combining schema. System prompts live in `OBS_TEST_MULTI_STAGE_*` constants in `ai/src/service/prompts.ts` (never inline). Each LLM span records `{prompt, schemaName, outputSchema}` as input and the parsed object as output. The handler exports one parent `TraceRecord` via `ObservabilityApp.exportTrace` with child span order `LLM`, `LLM`, `TOOL`, `LLM` and returns `{traceId, output, stages}` so operators can open the persisted trace in admin. Missing `aiService` → **503**; child failure exports an error trace then propagates the error.
