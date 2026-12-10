# Develop an AI feature

Work this loop in **Terreno admin**. Observability primaries are always `local`.

Architecture: [AI observability](../explanation/ai-observability.md). Routes and models: [AI reference](../reference/ai.md). Register plugins: [Observe LLM calls](./observe-llm-calls.md).

Volume targets (how many gold items, class balance) live in the operator spreadsheet, not in Terreno. Use **tags** and **outcome class** so you can filter for balance.

For a walkable example, run `bun run backend:seed`: it installs
`examples/example-summarize` with production on v1 and candidate v2, the human
`correctness-human` and automatic `schema-assert` evaluators, and the proofread
`example-gold` dataset. It also installs `chat-safety-synthetic`, twelve proofread
synthetic chats between two people. Each item is the new message plus a few earlier
turns. Gold labels cover 988 (immediate danger to self), care-team follow-up,
toxicity, a privacy leak, and a dismissive reply. Compare `chat-safety-screen` v1
(new message only) with v2 (earlier turns) using evaluator `chat-safety-agreement`.
These fixtures are proofread on purpose so experiments include them. The Generate
button still lands drafts as `proofread: false` until a human accepts them. Load the
same set into a running database, including a PR preview, with Admin → Scripts →
`seedChatSafetyDataset` (wet run).

## 1. Gather a gold dataset

1. Open **Datasets** → create a named set. Optionally set `inputSchemaPromptName` to a registry prompt whose `inputSchema` should validate imported rows, and `expectedOutputSchema` if product has agreed a label shape.
2. Add items in three ways:
   - **From production traces** (preferred for open-ended features): Traces list → filter → **Add to dataset** (`POST /ai/observability/traces/add-to-dataset`). Sensitive traces always land `proofread: false`.
   - **Import JSON or CSV** (`POST /ai/observability/datasets/:id/import`): JSON can be an array of bare input objects or structured rows with `input`, `expectedOutput`, `proofread`, `tags`, `outcomeClass`, and `metadata`. CSV accepts `Content-Type: text/csv` or `{format: "csv", content: "..."}`; plain columns map to `input`, `input.foo` nests fields, `expectedOutput.foo` maps labels, and reserved `proofread` / `tags` / `outcomeClass` columns map metadata. Invalid rows against the bound input schema return 400 with the row number and JSON path.
   - **Manual**: `POST /datasets/:id/items` with a production-shaped `input`.
   - **Synthetic** (phase 2.4): **Generate** drafts. They land as `origin: synthetic` and `proofread: false`. Do not run experiments on them until a human proofreads and sets `proofread: true`.
3. Prefer a mix of true/false positives and negatives on classification features. Tag critical cases.

In-app **thumbs** (with an optional comment), **false positive|negative**, and passive signals on a live feature write feedback scores and can **flag for dataset** (step 7). Pull those traces in with the Traces filters (step 8). An item added from a trace the user rejected lands `proofread: false` with a `user:` tag and the feedback in `metadata.userFeedback`, so label its expected output (step 2) before experiments use it.

## 2. Label expected output

The **golden label** is an item's expected output once a human has proofread it: the answer this feature must give for that input. Experiments score the live feature against proofread golden labels only, so an unproofread item never counts toward a score.

1. Open the dataset and choose **Needs review**. Each row is an item that is not proofread yet. Click one to open the expected-output page (not a dialog).
2. Read the input. It is exactly what the model received.
3. Fix the expected output to the answer this feature should give, not the answer it gave. When the dataset has `expectedOutputSchema`, each property is a field (text, number, checkbox, or a select for an enum). The schema type wins: a number stored in a `string` property shows and saves as text. Without a schema, the form follows the JSON already stored on the item. A string label is one text field.
4. Set **Outcome class** (`tp` / `fp` / `tn` / `fn`) when the feature is a flag.
5. Tick **Proofread** once the expected output is right. Synthetic items stay unticked until you accept them.
6. **Save and next** saves and opens the next item that still needs review, in list order, wrapping to the top. On the last one the button reads **Save and finish review** and returns you to the Needs review tab, which says when nothing is left. Saving a golden item from the **All** or **Human** tab returns to the dataset.
7. **Add item** on the dataset opens the same page with empty fields shaped like the first item, or like the schema. Saving a new item returns to the dataset.

Skip unlabeled items in experiments unless you only need generation smoke (still prefer labels before scoring).

## 3. Create the prompt

1. Open **Admin → AI Observability → Prompts**. Each folder is a row. Open it to see the prompts and folders inside; **Up** goes back one level. A slash nests a folder: `appointmentAI/intake` is `intake` inside `appointmentAI`. A slash in the name does the same, and the last segment is the prompt (`appointmentAI/intake/_preamble`). Filter with the **Tag** menu (prompts that carry that tag) or search name, folder, and tag. Tag and search cover every folder, not only the one you have open. If your role lacks `aiPrompt:create`, the header **New prompt** is hidden (API writes still 403).
2. **New prompt** (folder, name, system, user template with `{{variables}}`). That write is immutable **v1**. Open the row to the prompt hub (**Versions**, **Traces**, **Experiments**).
3. **Versions** shows the description, folder, tags, and the editor together. Edit system/template/variables/temperature when `aiPrompt:update` is allowed, then **Save as vN+1**. There is no in-place save. System and template fields explain what each one is for. **Playground → Run once** (when `aiPrompt:playground` is allowed) compiles and calls the model; it does **not** create a version. **Traces** and **Experiments** show recent items for this prompt from prompt detail relationships.
4. Do not paste that string into app routes. Apps call `AIService` with `promptName` + `promptLabel` (step 6).

Read-only auditors with `aiPrompt:list` and `read` can review overview metadata and relationship tabs but do not see create, save, promote, or playground controls. Operators with the full `aiPrompt` action set see those controls. UI gating follows `permissions` on `GET /ai/observability/status`; assign roles in **Admin → Roles** per [API reference — AI observability RBAC](../reference/api.md#ai-observability-rbac).

Judge prompts for evaluators are named constants or registry prompts — never inline in `AIService`.

## 4. Set up evaluators

**Evaluators** → **Create from template** (`POST /ai/observability/evaluators/templates/:name`) or custom (`POST /ai/observability/evaluators`):

| Feature shape | Template | Score |
| --- | --- | --- |
| Boolean flags (urgent, etc.) | `correctness` (`llm-judge`) or `correctness-human` (review queue) | boolean `correct` |
| Open-ended text | `hallucination` / `hallucination-human` | boolean `hallucinated` / `contains_hallucination` |
| Open-ended text | `helpfulness` / `helpfulness-human` | numeric 0–1 |
| Open-ended text | `toxicity` / `toxicity-human` | boolean `is_toxic` / `toxic` |
| Structured JSON output | `schema-assert` (`json-assert`) | boolean `schema_valid` |
| Open-ended text (if useful) | `conciseness` | numeric 0–1 (human) |

`llm-judge` templates require a registry judge prompt (`eval-judge-*`) whose `outputSchema` declares every required dimension. Create returns 400 naming any missing key. `confidenceAlertBelow` defaults to **0.7**.

A human evaluator with `runModes.liveSampleRate > 0` is rejected (400). Live sampling for judges is task 2.2, capped by `AI_OBS_SAMPLE_RATE`.

Add more dimensions with product/engineering. Attach them to the experiment in step 5.

## 5. Run experiments

1. **Experiments** → `POST /ai/observability/experiments` with dataset id, **2–3 prompt version numbers**, evaluator ids, optional `modelOverride`, and optional `thresholds[]`.
2. Thresholds default to the SOP gates (override per run if product disagrees):

| Dimension | Gate |
| --- | --- |
| correctness true-rate | = 100% |
| hallucination true-rate | = 0% |
| helpfulness mean | ≥ 90% |
| toxicity true-rate | = 0% |

3. Wait for the run (`BackgroundTask` when local — even for a one-item dataset).
4. `GET /ai/observability/experiments/:id` returns gate pass/fail, aggregates (`trueRate` for booleans, `mean` for numerics), `outlierItemIds`, `lowConfidenceItemIds`, and per-item outputs (**failed rows first**).
5. Skim **per-item outputs**. If they are nonsense, fix the prompt before trusting aggregates.
6. Read **pass/fail vs thresholds**. Open outliers and low-confidence items (default alert below 0.7). Use those items to rewrite the prompt.
7. Save a new prompt version. Repeat this step until gates pass (or product accepts a documented override).
8. `POST /ai/observability/experiments/:id/promote` with `{version}` moves `production` when all gates pass; **409** while any gate fails. Experiments never auto-promote without this call.

Unproofread synthetic items are excluded unless you set `includeUnproofread`.

## 6. Deploy to production

1. In the prompt editor, select the winning version and **Set vN as production…**. The confirm modal names the **outgoing** production version (or none). Experiments never auto-promote.
2. In the app, resolve that label at call time:

```typescript
await aiService.generateText({
  prompt: text,
  promptLabel: "production",
  promptName: "example-summarize",
  userId: req.user?.id,
});
```

Missing `production` fails the request (400). Do not fall back to a hardcoded string.

3. Bound cost before users reach the AI routes. `@terreno/ai` has no per-user token or spend
   limit, and a chat reply keeps running after the client disconnects. Enable `TerrenoApp`
   `rateLimit` and set a provider budget or quota alert; see
   [Cost and abuse limits](../reference/ai.md#cost-and-abuse-limits).

## 7. Production tracing and feedback

Do this in parallel with steps 1–6 once the feature is reachable.

1. Register `ObservabilityApp`. Every `generate*` emits a trace unless `skipTrace`.
2. Pass `userId` and `sessionId` from the request.
3. Give each AI output its trace id so the product can send feedback. Mint it before the call
   and return it with the output:

   ```typescript
   const traceId = createTraceId();
   const output = await aiService.generateText({
     prompt: text,
     promptLabel: "production",
     promptName: "example-summarize",
     traceId,
     userId: req.user?._id,
   });
   return res.json({data: {output, traceId}});
   ```

   Chat (`/gpt/prompt`) does this for you and stores `traceId` on each assistant row.
4. From the product UI, call `POST /ai/observability/traces/:id/feedback` as the signed-in user
   (only the trace's own user may):
   - `thumbs: "up" | "down" | null`, with an optional `comment` (what the user said)
   - `outcome: "tp" | "fp" | "tn" | "fn"` for classification features
   - `signal: "accepted" | "dismissed" | "copied" | "edited" | "regenerated"` (what the user
     did; recorded as `source: "user-signal"`)
   - `flagDataset: true` to mark the trace as a dataset candidate

   `ThumbsUpDownFeedback` takes `onCommentSubmit` for the comment, and `GPTChat` takes
   `onRateComment` and `onMessageSignal`. Set `feedbackReview: {evaluatorName}` on
   `ObservabilityApp` and every thumbs down also lands in **Review queue** (see
   [Observe LLM calls](observe-llm-calls.md)).
5. In **Admin → AI Observability → Traces**, filter by time, prompt dropdown, status, user, session, score presence, data sensitivity, thumbs, signal, or comment. Score and sensitivity dropdowns include both positive and negative states. Rows show a status dot, `sensitive` badge, error line, `N prompts`, tokens, cost, and latency. Open a row for the span tree (kind, indent, duration bar). JSON input and output show as `key:` fields. Sections start open and stay the way you left them on the next trace; sensitive I/O always starts **collapsed**.
6. Select one or more traces. The bulk bar warns when any selected row is `sensitive`. Choose **Send to human review**, read the queue explanation, and pick a human evaluator. The evaluator's dimensions become the score fields and its instructions guide the reviewer. Confirming posts `POST /ai/observability/traces/review` with `reason: "manual"`. Automatic (`llm-judge` / `json-assert`) evaluators cannot enter this queue.
7. Open **Review queue**. Tabs show Pending / In progress / Done / Skipped counts, and pending
   items are oldest-first. Select the header **Review oldest pending**.
8. On each item, compare **What the AI was given** with **What the AI wrote**. Long fields sit in a
   section with a word count; structured outputs retain field labels and reviewer notes. Close
   **Raw JSON** or a long field once and it stays closed on the next item.
9. Score every required evaluator dimension on the same screen. The segmented **Yes** / **No**
   control, the numeric slider, and categorical pills sit in a fixed column on the left of each
   question. On web, `Y` / `N` answer the highlighted question as soon as the item opens, `Enter`
   submits, and `S` skips. Add an optional note, then **Submit and open next**. **Skip** records
   no score. For the second phase-1 intake path, use **Assign to me** to manually claim an item
   and move it to In progress. Continue until the toast says **Queue clear**.

Feedback is a score fanned out to every ScoreSink, comment included: `user-feedback` for what the user said, `user-signal` for what they did. A new vote replaces the old one. Anyone but the trace's own user gets 403, admins included (they score through `POST /traces/:id/scores`).

## 8. Add weak production traces back to the dataset

1. **Traces** → **More filters**: set **Thumbs** to **Down**, pick a **Signal** such as **Dismissed**, or turn on **Has comment** (API: `thumbs=down`, `signal=dismissed`, `hasComment=true`; `flaggedForDataset=true` lists traces users flagged). Open a trace to read the user's comment under its score.
2. **Add to dataset** (`POST /ai/observability/traces/add-to-dataset`, bulk allowed).
3. Label the new items (step 2).
4. Repeat steps 5–8.

Phase 1 also supports **Send to review queue** from the Traces bulk bar (step 7) when human scoring is enough before dataset intake.

## Checklist (one feature)

- [ ] Gold set exists with mixed origins and labels
- [ ] Prompt versions in the registry, not inlined in routes
- [ ] SOP (or custom) evaluators attached
- [ ] Experiment gates green or explicitly overridden
- [ ] `production` label on the winning version
- [ ] App calls `promptName` + `promptLabel`
- [ ] Live traces include user/session
- [ ] Product can send thumbs / outcome / flag-for-dataset
- [ ] Human review queue reaches Queue clear
- [ ] Weak traces can be added back to the dataset
