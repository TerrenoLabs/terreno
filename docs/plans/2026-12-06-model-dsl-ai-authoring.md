# `defineModel`: one typed model definition that agents write reliably, compiling to Mongoose

Terreno models are hand-written Mongoose schemas plus a hand-written types file that repeats
every field (the "five-type pattern"); the skill that teaches it says plainly that types are
not generated and must be kept in step by review. Adding one synced model is about eleven
touches, the model generator emits code that does not compile, and agent rules still describe
a model shape the code no longer uses. Meanwhile SQLite support is planned underneath
Mongoose (the Nov 1 driver plan), so the authoring layer and the storage layer can move
separately. This plan adds a Terreno model definition, `defineModel`, that compiles to an
ordinary Mongoose model with fully inferred types, picks its surface style with a measured
agent eval rather than taste, and moves the example app, generators, and agent guidance onto
it. Agents and new adopters feel it first: one file per model, no types file, typecheck
feedback on every mistake. Production apps on Atlas see no runtime change.

## The idea

`defineModel` is a pure compiler from a declarative definition to a `mongoose.Model`. The
model it returns is a real Mongoose model, so `modelRouter`, plugins, hooks, `populate`,
`describeModel`, OpenAPI, admin, MCP tools, and migrations keep working on it unchanged (and the
SQLite driver should too; see below). What changes is authoring:

```typescript
import {defineModel, type DocumentOf} from "@terreno/api";

export const Todo = defineModel({
  name: "Todo",
  description: "A task a user wants to get done",
  id: "string", // offline sync clients mint ids
  sync: true,
  fields: {
    title: {type: "string", required: true, trim: true, description: "The title of the todo"},
    completed: {type: "boolean", required: false, default: false, description: "Whether it is done"},
    priority: {type: "enum", values: ["low", "medium", "high"], required: false, description: "Priority"},
    ownerId: {type: "ref", model: "User", required: true, description: "The user who owns this todo"},
    tags: {type: "array", of: {type: "string"}, required: false, default: [], description: "Tags"},
  },
});

export type TodoDocument = DocumentOf<typeof Todo>; // title: string, priority?: "low" | ..., created: Date, deleted: boolean, _syncSeq: number
```

The definition object is the internal representation (the "IR"). Framework defaults are
explicit options with defaults: `timestamps` (`createdUpdatedPlugin`, default on),
`softDelete` (`isDeletedPlugin`, default on), the `findExactlyOne` / `findOneOrNone` /
`upsert` statics (always), `sync` (`syncPlugin` + `_syncSeq`, default off), `strict: "throw"`
and virtuals in `toJSON`/`toObject` (always). Their fields and statics appear in the inferred
types, which Mongoose's own inference cannot do (probed on 2026-12-06: Mongoose 9 infers
declared fields, enum literals, ObjectId, and arrays, but not plugin-added fields or statics).
`indexes`, `methods`, `statics`, `hooks`, and an `extend(schema)` escape hatch cover the rest;
raw `new mongoose.Schema` models keep working beside defined ones forever.

The surface style is decided by an eval (D2), not by this plan. Two front ends compile to the
same IR: the **verbose object** above (every field spells out `type`, `required`, and
`description`) and a **builder** (`t.string().required().describe("...")`). An eval harness
gives three coding agents (Claude Sonnet, Claude Opus, and Codex) ten model-and-query tasks
in each style, 60 cells in all. It scores typecheck, hidden tests, schema drift, turns, and tokens,
and a fixed rule picks the winner. The losing front end is deleted, so agents see one way to
write a model. The eval runs after only the field types, framework options, and builder exist
(T1–T4); the examples in T1–T4 are verbose, and everything after the lock (T8–T13) is written
in the winning style. Query code is not part of this change: it stays plain Mongoose
(`Todo.find(...)`), and a Terreno-owned query API is parked as X4.

SQLite stays on the layered path (D1): storage is the Nov 1 Mongoose-driver plan
(`docs/plans/2026-11-01-sqlite-mongoose-driver.md`, still awaiting sign-off and unbuilt).
That driver reads compiled Mongoose schemas, so defined models should need nothing extra.
This plan does not prove that. T13 adds a criterion to the Nov 1 plan that runs this plan's
parity fixture on SQLite, so the claim gets tested when the driver exists. Rejected alternatives, from the
research behind this plan: a Payload-style Terreno query API over Mongoose and Drizzle
(cleaner SQL semantics, but migrates about 475 non-test query call sites plus 38 raw
`.collection.*` calls and re-homes the soft-delete and sync hooks); MikroORM 7 (first-party
Mongo and SQLite drivers, but replaces Mongoose and every plugin); a Mongo-compatible layer
(Pongo's SQLite support is a release candidate with no Mongoose integration; FerretDB 2
dropped SQLite).

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | `defineModel` tracer: scalar fields compile to a Mongoose model with inferred document type | none | api | `bun test api/src/defineModel.test.ts` + type assertions |
| T2 | Every field type: date, dateOnly, objectId, ref, enum, array, object, map, mixed, and validators | T1 | api | `bun test api/src/defineModelFields.test.ts` |
| T3 | Framework options: `id`, `timestamps`, `softDelete`, `sync`, default statics, inferred plugin fields and statics | T1 | api | `bun test api/src/defineModelOptions.test.ts` |
| T4 | Builder front end (`t.*`) compiling to the same IR | T2, T3 | api | `bun test api/src/defineModelBuilder.test.ts` |
| T5 | Model-style eval harness: two styles × three agents × ten tasks, scorer, report | T4 | scripts | `bun test scripts/modelStyleEval` |
| T6 | Run the eval and record the style decision | T5 | docs | `results.json` has 60 scored cells; decision equals `decide(cells)` |
| T7 | Lock the chosen style: delete the losing front end | T6 | api | `bun test api/src/defineModel*.test.ts`; `bun run check:knip` |
| T8 | Indexes, methods, statics, hooks, and the `extend` escape hatch | T7 | api | `bun test api/src/defineModelExtend.test.ts` |
| T9 | Parity: defined and hand-written models produce identical metadata, OpenAPI, admin, MCP, and migration catalogs | T7 | api | `bun test api/src/defineModelParity.test.ts` |
| T10 | Convert example-backend Todo, Project, PhotoLibraryEntry | T8 | example-backend | `cd example-backend && bun test`; `bun run --cwd example-backend smoke` |
| T11 | Convert example-backend User, Configuration, OrganizationSettings, fake EHR models | T8, T10 | example-backend | `cd example-backend && bun test`; `bun run --cwd example-backend smoke` |
| T12 | Generators and template emit `defineModel` | T8 | mcp-server, cli, create-terreno-app | `bun run --cwd cli smoke`; `bun run --cwd create-terreno-app smoke` |
| T13 | Agent guidance and docs move to `defineModel` | T9, T10, T11, T12 | docs, .rulesync, mcp-server docs, api skill | `bun run check:changelog`; `bun run check:upgrade-docs`; docs-audit skill |

Tracer: `defineModel({name, fields: {title: {type: "string", required: true, description}}})`
returns a Mongoose model; `create` then `findById` round-trips under `bun test`, and
`DocumentOf<typeof Model>` types `title` as `string` (a wrong assignment fails `tsc`).
E2E: 3 rows (2 process, 1 http), all extending existing smoke scripts; see `## E2E tests`.
Regression: None — no hard-to-automate change.
User guide: None — developer API; the example app's screens do not change.
Design: None — no screens.
Out of scope: SQLite storage itself (the Nov 1 plan), a Terreno query API, converting framework-package models (api, ai, jobs, comms, announcements, feature-flags), the resource generator; see Expansions.
Open risks: this plan and the Nov 1 plan both edit `mcp-server/src/tools.ts` and the create-terreno-app template; whichever lands second rebases, and T13 records the overlap in the Nov 1 plan. Inferred types through a generic compiler can get slow or produce unreadable errors (T1 tests that a wrong field's error names the field, and ships a non-CI budget script that counts type instantiations for a 30-field model); the eval covers three agents and one task set, so its result is evidence, not proof (D2's tie rule falls back to the verbose default); the losing front end ships briefly between T4 and T7 and is marked experimental in its export docs.
Elephant: T6 spends real model budget and needs credentials for two vendors. It runs 60 unattended agent sessions (2 styles × 3 agents × 10 tasks), roughly $100–250 at current prices, Opus cells being the costliest. A `barrel` run without Claude credentials (`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`) and Codex credentials (`OPENAI_API_KEY` or a Codex login) must stop at T6 and ask, not skip it.

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | `example-backend/e2e/smoke.ts` | http | The example backend boots and serves todos CRUD and sync with Todo, Project, and PhotoLibraryEntry defined by `defineModel` (existing smoke, extended with a create-then-list assertion on `/todos`) | T10 |
| E2 | `cli/e2e/smoke.ts` | process | `terreno generate model` writes a `defineModel` file that exports the model and typechecks against the real `@terreno/api` (replaces today's "required String title" assertion) | T12 |
| E3 | `create-terreno-app/e2e/smoke.ts` | process | A freshly scaffolded app's template models are `defineModel` files with no `types/models` directory, and the app's typecheck and backend tests pass | T12 |

T11's conversions are covered by E1 (the same smoke boots every registered model, User
included, through login) and by the example-backend suite; it adds no new row.

## Regression cases

None — no hard-to-automate change. Everything here is driven by `bun test` and the smoke
scripts.

## User guide

None — no user-visible change. `defineModel` is a developer API; the example app's screens,
copy, and behaviour are unchanged. Developer docs are T13.

## Design

None — backend and tooling only, no screens.

## Contracts

### Public API (`@terreno/api`)

- `defineModel(definition)` → a Mongoose model typed `DefinedModel<D>`, registered under
  `definition.name` (calling it twice with one name throws, as `mongoose.model` does with a
  different schema).
- `DocumentOf<M>`, `PlainOf<M>` (lean shape), `ModelOf<M>` type helpers.
- `getModelDefinition(model)` → the IR the model was compiled from, or `undefined` for a
  hand-written model.
- Builder front end (T4, experimental until T7): `t` from `@terreno/api`; `defineModel` also
  accepts builder-produced fields. T7 removes whichever style loses.

### Definition (verbose object, the IR)

| Key | Type | Default | Compiles to |
| --- | --- | --- | --- |
| `name` | string | required | `mongoose.model(name, schema)` |
| `description` | string | required | schema-level description in `describeModel` and OpenAPI |
| `id` | `"objectId"` \| `"string"` | `"objectId"` | String `_id` with hex default (synced-model precedent) |
| `fields` | record of field specs | required | schema paths |
| `timestamps` | boolean | `true` | `createdUpdatedPlugin` (`created`, `updated`) |
| `softDelete` | boolean | `true` | `isDeletedPlugin` (`deleted`) |
| `sync` | boolean | `false` | `syncPlugin` (`_syncSeq`) |
| `indexes` | `{fields, unique?, sparse?, partialFilter?, expireAfterSeconds?}[]` | `[]` | `schema.index` |
| `methods`, `statics` | record of functions | `{}` | `schema.methods`, `schema.statics` (direct assignment) |
| `hooks` | `{pre?: {...}, post?: {...}}` keyed by Mongoose hook name | `{}` | `schema.pre` / `schema.post` |
| `extend` | `(schema) => void` | none | runs last; custom SchemaTypes, extra plugins (`passport-local-mongoose`) |

Field spec: `type` (`string`, `number`, `boolean`, `date`, `dateOnly`, `objectId`, `ref`,
`enum`, `array`, `object`, `map`, `mixed`), `required` (boolean, mandatory in the verbose
style), `description` (mandatory), and per type: `default`, `trim`, `lowercase`,
`uppercase`, `minlength`, `maxlength`, `match`, `min`, `max`, `values` (enum), `model`
(ref), `of` (array, map), `fields` (object), `unique`, `index`, `readOnly`. Unknown keys are
a type error and a runtime error.

## Task list

- [ ] **T1** — `defineModel` tracer: scalar fields compile to a Mongoose model with inferred document type
  - Depends on: none
  - Files: api/src/defineModel.ts, api/src/defineModelFields.ts, api/src/defineModelTypes.ts, api/src/defineModel.test.ts, api/src/defineModel.typetest.ts, api/src/defineModelTypecheck.test.ts, scripts/defineModelTypeBudget.ts, api/src/index.ts, api/tsconfig.json (exclude `**/*.typetest.ts` from the build), api/tsconfig.typecheck.json (include them), knip.jsonc (if knip flags typetest files)
  - Criteria: field-type-to-TS inference (`InferField`) lives in `defineModelFields.ts` beside the field compilers, and `defineModelTypes.ts` only composes it, so T2 can add field types without touching `defineModelTypes.ts`. `string`, `number`, `boolean` fields with `required`, `default`, `description`, `trim` compile to the equivalent Mongoose paths; `strict: "throw"` and virtuals in `toJSON`/`toObject` are set; `DocumentOf` infers required fields as `T` and optional as `T | undefined`; a wrong-typed assignment's `tsc` error names the field. The typecheck-cost budget is a script outside CI, not a unit test.
  - Seam: exported `defineModel` and `DocumentOf` from `@terreno/api`
  - Interface: `defineModel({name: string, description: string, fields: Record<string, FieldSpec>}) => mongoose.Model`; `getModelDefinition(model) => Definition | undefined`
  - Cases:
    - `{title: {type: "string", required: true, trim: true, description: "T"}}` → `Model.create({title: "  a "})` then `findById` returns `title: "a"`
    - missing required `title` → `ValidationError` with path `title`
    - unknown document key on create → strict error (`strict: "throw"`)
    - `{completed: {type: "boolean", required: false, default: false, description}}` → created doc has `completed: false`
    - `schema.path("title").options.description === "T"`
    - typetest: `const t: string = doc.title` compiles; `const n: number = doc.title` is a `@ts-expect-error`; `doc.nope` is a `@ts-expect-error`
    - field spec with unknown key `{type: "string", required: true, description: "x", bogus: 1}` → `@ts-expect-error` and runtime throws `Unknown field option "bogus" on Todo.title`
    - `getModelDefinition(handWrittenModel)` → `undefined`
    - `defineModelTypecheck.test.ts`: runs `tsc --noEmit` on a fixture file that assigns `const n: number = doc.title` and asserts stderr contains `title` and exit code 2
    - `bun scripts/defineModelTypeBudget.ts` (not in CI) prints the `Instantiations` count from `tsc --extendedDiagnostics` for a 30-field fixture and an empty one, and exits 1 when the 30-field count exceeds the empty one by more than 50,000
    - `bun run --cwd api compile` leaves no `*.typetest.js` in `dist`
  - Blast radius: none (new API; nothing reads it yet)
  - Test skills: terreno-backend-tests, terreno-test-setup (typetest files run through `bun run typecheck`)
  - Docs: none here (T13)

- [ ] **T2** — Every field type: date, dateOnly, objectId, ref, enum, array, object, map, mixed, and validators
  - Depends on: T1
  - Files: api/src/defineModelFields.ts, api/src/defineModelFields.test.ts, api/src/defineModelFields.typetest.ts
  - Criteria: each field type's compiler and its `InferField` branch live in `defineModelFields.ts` (T1 set that up); each field type compiles to the Mongoose path the hand-written models use today (`dateOnly` uses the existing `DateOnly` SchemaType from `api/src/plugins.ts`), infers the matching TS type, and carries validators.
  - Seam: `defineModel` (exported)
  - Interface: field types in `## Contracts`; inferred types: `date` → `Date`, `dateOnly` → `Date`, `objectId`/`ref` → `mongoose.Types.ObjectId`, `enum` → union of `values` literals, `array` → `T[]` of `of`, `object` → nested inferred object, `map` → `Map<string, T>`, `mixed` → `unknown`
  - Cases:
    - `priority: {type: "enum", values: ["low","medium","high"], required: false, description}` → create with `"urgent"` fails validation on `priority`; typetest: `doc.priority` is `"low" | "medium" | "high" | undefined`
    - `ownerId: {type: "ref", model: "User", required: true, description}` → `schema.path("ownerId").options.ref === "User"`; `populate("ownerId")` resolves a User
    - `tags: {type: "array", of: {type: "string"}, required: false, default: [], description}` → new doc has `tags: []`
    - `address: {type: "object", required: false, description, fields: {city: {type: "string", required: true, description}}}` → `address.city` required when `address` is set
    - `meta: {type: "map", of: {type: "number"}, ...}` → stored as Map; typetest `Map<string, number>`
    - `{type: "number", min: 0, max: 5}` with 6 → `ValidationError`; `{type: "string", match: /^a/}` with `"b"` → `ValidationError`
    - `{type: "string", unique: true}` → `schema.indexes()` includes `{field: 1}` unique
    - `dueOn: {type: "dateOnly", ...}` → `schema.path("dueOn").instance` equals the `DateOnly` instance name the hand-written models produce
  - Blast radius: none
  - Test skills: terreno-backend-tests

- [ ] **T3** — Framework options: `id`, `timestamps`, `softDelete`, `sync`, default statics, inferred plugin fields and statics
  - Depends on: T1
  - Files: api/src/defineModelOptions.ts, api/src/defineModel.ts, api/src/defineModelTypes.ts, api/src/defineModelOptions.test.ts, api/src/defineModelOptions.typetest.ts
  - Criteria: defaults apply `createdUpdatedPlugin`, `isDeletedPlugin`, `findOneOrNone`, `findExactlyOne`, `upsertPlugin`; `sync: true` applies `syncPlugin` and passes `modelRouter`'s sync registration checks (`api/src/sync/registrationSideEffects.ts`); `id: "string"` gives a String `_id` with a hex default; `checkModelsStrict` (`api/src/utils.ts`) passes on every defined model; inferred types include `created`, `updated`, `deleted`, `_syncSeq` (when `sync`), and the statics.
  - Seam: `defineModel` + `modelRouter` registration
  - Interface: options in `## Contracts`
  - Cases:
    - defaults → doc has `created`, `updated` Dates and `deleted: false`; `Model.findExactlyOne({title: "missing"})` rejects with the same error as a hand-written model; typetest: `Model.findOneOrNone` exists and returns `Promise<DocumentOf<M> | null>`
    - `softDelete: false` → no `deleted` path; typetest `doc.deleted` is `@ts-expect-error`
    - `timestamps: false` → no `created`
    - `sync: true, id: "string"` → `modelRouter("/todos", Todo, {sync: {...}})` registers without throwing; a write stamps `_syncSeq`
    - `sync: true` with `softDelete: false` → `defineModel` throws `Synced models need softDelete` (sync registration requires `deleted`)
    - `id: "string"` → new doc `_id` is a 24-char hex string
  - Blast radius: sync registration and realtime read `_syncSeq`/`deleted` → covered by the `modelRouter` sync case above at the api layer
  - Test skills: terreno-backend-tests

- [ ] **T4** — Builder front end (`t.*`) compiling to the same IR
  - Depends on: T2, T3
  - Files: api/src/defineModel.ts, api/src/defineModelFields.ts, api/src/defineModelBuilder.ts, api/src/defineModelBuilder.test.ts, api/src/defineModelBuilder.typetest.ts, api/src/index.ts
  - Criteria: `t.string()`, `t.number()`, `t.boolean()`, `t.date()`, `t.dateOnly()`, `t.objectId()`, `t.ref(model)`, `t.enum(values)`, `t.array(of)`, `t.object(fields)`, `t.map(of)`, `t.mixed()` with chainable `.required()`, `.default(v)`, `.describe(s)`, and the type's validators produce field specs deep-equal to the verbose equivalents; inferred types are identical; a builder field without `.describe()` is a type error; `defineModel` normalizes each field through `toFieldSpec` (in `defineModelFields.ts`), which turns a builder into its plain IR object, so the unknown-key check never sees builder methods; export doc comment says "experimental: removed if the model-style eval does not pick it".
  - Seam: exported `t` + `defineModel`
  - Interface: `t.<type>(...)` → `FieldBuilder<T>`; `defineModel({..., fields: {title: t.string().required().describe("T")}})`
  - Cases:
    - `t.string().required().trim().describe("T")` → IR deep-equals `{type: "string", required: true, trim: true, description: "T"}`
    - `t.enum(["a","b"]).describe("x")` → typetest `"a" | "b" | undefined`
    - `t.array(t.string()).default([]).describe("x")` → IR has `of: {type: "string", ...}`
    - `t.string()` with no `.describe()` in `fields` → `@ts-expect-error`
    - a model mixing `t.string()...` and verbose literal fields → `getModelDefinition(model).fields` holds only plain objects, deep-equal to the all-verbose model's
    - every T2 field type written with `t.*` → same `describeModel` output as its verbose twin
  - Blast radius: none
  - Test skills: terreno-backend-tests

- [ ] **T5** — Model-style eval harness: two styles × three agents × ten tasks, scorer, report
  - Depends on: T4
  - Why: the eval needs both styles and the framework options (T2, T3 through T4); methods, statics, indexes, and parity come after the eval, in the winning style
  - Files: scripts/modelStyleEval/cli.ts, scripts/modelStyleEval/agents.ts, scripts/modelStyleEval/styles.ts, scripts/modelStyleEval/tasks/*.md, scripts/modelStyleEval/hidden/*.test.ts, scripts/modelStyleEval/hidden/*.expected.json, scripts/modelStyleEval/fixtures/verbose/, scripts/modelStyleEval/fixtures/builder/, scripts/modelStyleEval/score.ts, scripts/modelStyleEval/report.ts, scripts/modelStyleEval/*.test.ts, scripts/bootstrapLoop/agent.ts (return stdout separately from stderr), scripts/bootstrapLoop/agentStages.test.ts, package.json (script `eval:model-style`)
  - Criteria: `bun run eval:model-style --styles verbose,builder --agents sonnet,opus,codex` copies a fresh fixture backend per cell from `fixtures/<style>/`: a trimmed backend linked to the workspace packages, with two existing models (Note, Tag) written in that cell's style, for the tasks that change an existing model. Each cell gets a one-page `defineModel` guide in that style (the two pages match in length within 10%) and a task prompt. It calls `runBuilder` from `scripts/bootstrapLoop/agent.ts` with an explicit `command` per agent: `claude -p --output-format json --permission-mode bypassPermissions --model <id>` for sonnet and opus (the same mode the bootstrap loop uses), and `codex exec --json --sandbox workspace-write` for codex. Each can be overridden by `MODEL_STYLE_EVAL_CMD_<AGENT>`. `runBuilder` gains a separate `stdout` field so the JSON envelope is parsed from stdout alone; the existing `output` field is unchanged, and the bootstrap loop's tests still pass. The eval builds each cell's env itself and passes it to `runBuilder`: `PATH`, `HOME` (so a Codex login under `~/.codex` works), and only that agent's credentials (`ANTHROPIC_API_KEY`/`CLAUDE_CODE_OAUTH_TOKEN` or `OPENAI_API_KEY`). It scores each cell, writes `results.json` and a Markdown table, and implements the decision rule (D2) in `report.ts`.
  - Tasks (ten): add a model with scalars; with enum and defaults; with a ref and populate in a router; synced model with String id; embedded object array; add a field to an existing model; rename a field; add a list filter through `queryFields` on a router; model with string length and pattern validators. Every task uses only field types and framework options (T2, T3).
  - Seam: `scripts/modelStyleEval/cli.ts` (process) and the pure `score`/`report` functions
  - Interface: `score({cellDir, agentStdout}) => CellScore` where `CellScore = {style: "verbose" | "builder", agent: "sonnet" | "opus" | "codex", task: string, filesWritten: number, tsc: boolean, hiddenPassed: number, hiddenTotal: number, drift: boolean, turns: number | null, tokens: number | null}`. `drift` is true when the `describeModel` output of the task's model differs from the task's `*.expected.json` field list (a missing, extra, or wrong-typed field, or a wrong `required`). A cell **passes** when `tsc && hiddenPassed === hiddenTotal && !drift`. `decide(cells: CellScore[]) => {winner, reason, passes: {verbose, builder}, perAgent: Record<agent, "verbose" | "builder" | "tie">, split: boolean}`. Rule: the style with more passing cells (out of 30) wins. On equal passes, compare total turns over only the agents that report turns in both styles; fewer wins. Still equal, or no agent reports turns: verbose wins (D2 default). `split` is true when two or more agents' per-agent winner is the overall loser. `decide` throws `Invalid eval: <n> cells wrote no files` when any cell has `filesWritten === 0`, so a broken run can never read as a tie. Tokens are reported, not scored.
  - Cases:
    - fake agent command that writes a known-good solution → `{tsc: true, hiddenPassed: n, hiddenTotal: n}`, cell passes
    - fake agent writing a type error → `tsc: false`, cell fails even if hidden tests pass
    - fake agent passing 2 of 3 hidden tests → cell fails
    - fake agent whose model lacks a field the task's expected JSON lists → `drift: true`, cell fails although `tsc` and hidden tests pass
    - Claude envelope `{"num_turns": 7, "usage": {...}}` on stdout with noise on stderr → `turns: 7`; Codex JSONL fixture recorded in T5 (`fixtures/codex-exec.jsonl`) → turns = number of turn-completed events in it; unparseable stdout → `turns: null`
    - `decide`: verbose 27 passes, builder 24 → verbose; builder 28, verbose 25 → builder; 25 vs 25, turns from sonnet and opus only (codex null), verbose 140, builder 120 → builder; 25 vs 25 with every turn null → verbose, reason mentions "tie"
    - `decide`: overall verbose 26, builder 24, with sonnet and codex each preferring builder → `winner: verbose`, `split: true`
    - one cell with `filesWritten: 0` → `decide` throws `Invalid eval: 1 cells wrote no files`
    - the two fixtures typecheck and their Note and Tag models give identical `describeModel` output
    - an agent whose credentials are missing and has no override → exits 2 with `Missing credentials for codex: set OPENAI_API_KEY or MODEL_STYLE_EVAL_CMD_CODEX`
    - `runBuilder` with a command that prints `A` to stdout and `B` to stderr → `stdout === "A\n"`, `output` contains both
  - Blast radius: none (script only)
  - Test skills: terreno-backend-tests

- [ ] **T6** — Run the eval and record the style decision
  - Depends on: T5
  - Files: docs/specs/2026-12-06-model-dsl-ai-authoring/eval-results.md, docs/specs/2026-12-06-model-dsl-ai-authoring/results.json
  - Criteria: all 60 cells (2 styles × 3 agents × 10 tasks) are scored. The results file shows the table per agent and overall, the decision, each agent's model id, and the date. The IP's Decisions gains the outcome. If `decide` returns `split: true`, record it and stop to ask the human (Q2) before T7. If credentials for any agent are missing, stop and ask; never skip or drop an agent.
  - Cases: none (untestable: a measurement run; Roast checks that `results.json` has 60 cells and the decision, including `split`, matches `decide(cells)`)
  - Test skills: none

- [ ] **T7** — Lock the chosen style: delete the losing front end
  - Depends on: T6
  - Files: api/src/defineModelBuilder.ts, api/src/defineModelBuilder.test.ts, api/src/defineModelBuilder.typetest.ts, api/src/defineModel.ts, api/src/defineModelFields.ts, api/src/defineModelTypes.ts, api/src/index.ts; if builder wins also api/src/defineModel.test.ts, api/src/defineModel.typetest.ts, api/src/defineModelFields.test.ts, api/src/defineModelFields.typetest.ts, api/src/defineModelOptions.test.ts, api/src/defineModelOptions.typetest.ts, api/src/defineModelTypecheck.test.ts
  - Criteria: if verbose wins, `t` and its files are removed; if builder wins, `defineModel` accepts only builder fields in `fields` and the verbose literal form becomes an internal IR type (not exported); the experimental note is removed; knip and typecheck pass.
  - Seam: `@terreno/api` exports
  - Cases:
    - verbose won → `import {t} from "@terreno/api"` is a type error (typetest)
    - builder won → a verbose literal in `fields` is a `@ts-expect-error`; every T1–T3 test is rewritten to builder form and passes
  - Blast radius: T8–T12 write in the chosen style
  - Test skills: terreno-backend-tests

- [ ] **T8** — Indexes, methods, statics, hooks, and the `extend` escape hatch
  - Depends on: T7
  - Files: api/src/defineModel.ts, api/src/defineModelTypes.ts, api/src/defineModelExtend.test.ts, api/src/defineModelExtend.typetest.ts
  - Criteria: written in the style T7 locked (examples below are verbose; translate them if builder won). If Mongoose's generics cannot type `this` in a method or static without help, a hand-written interface is allowed for that method only, with a comment saying why. `indexes` compile to `schema.index` with options; `methods` and `statics` are assigned directly and typed on the document and model (`this` typed as the document / model); `hooks` register pre/post for any Mongoose hook name; `extend(schema)` runs after everything else, so a plugin like `passport-local-mongoose` or a custom SchemaType path can be added.
  - Seam: `defineModel`
  - Interface: `indexes`, `methods`, `statics`, `hooks`, `extend` per `## Contracts`
  - Cases:
    - `indexes: [{fields: {ownerId: 1, created: -1}}]` → `schema.indexes()` contains it; `{fields: {expiresAt: 1}, expireAfterSeconds: 0}` → TTL option present
    - `methods: {label(this) { return this.title.toUpperCase(); }}` → `doc.label()` returns `"A"`; typetest `doc.label(): string`
    - `statics: {byOwner(this, ownerId) {...}}` → `Model.byOwner(id)` returns docs; typed
    - `hooks: {pre: {save(this) { this.title = this.title.trim(); }}}` → save trims
    - `extend: (schema) => schema.plugin(passportLocalMongoose, {usernameField: "email"})` → `Model.register` exists at runtime
    - `extend` that adds a path also declared in `fields` → throws `Todo.title is declared in fields and in extend`
  - Blast radius: none
  - Test skills: terreno-backend-tests

- [ ] **T9** — Parity: defined and hand-written models produce identical metadata, OpenAPI, admin, MCP, and migration catalogs
  - Depends on: T7
  - Files: api/src/defineModelParity.test.ts, api/src/schemaMetadata.ts
  - Criteria: written in the style T7 locked. For a fixture model covering every field type, `defineModel` and the equivalent hand-written schema yield deep-equal `describeModel`, `getOpenApiSpecForModel`, MCP tool Zod schema (`api/src/mcp/schemaGenerator.ts`), and migration `schemaCatalog` entries; `describeModel` adds the model-level `description` from `getModelDefinition` when present.
  - Seam: exported `describeModel`, `getOpenApiSpecForModel`, migration catalog function
  - Interface: unchanged signatures; output equality
  - Cases:
    - fixture with string/number/boolean/date/dateOnly/ref/enum/array/object/map/mixed fields → each consumer's output deep-equals the hand-written twin's (excluding the model name)
    - defined model → `describeModel(...).description === definition.description`
    - hand-written model → `describeModel` output unchanged from before this task (snapshot of today's fixture)
  - Blast radius: admin `/admin/config` and `/openapi.json` read `describeModel` → asserted through the function outputs above at the api layer
  - Test skills: terreno-backend-tests

- [ ] **T10** — Convert example-backend Todo, Project, PhotoLibraryEntry
  - Depends on: T8
  - Why: the models use indexes, which T8 adds
  - Files: example-backend/src/models/todo.ts, example-backend/src/models/project.ts, example-backend/src/models/photoLibraryEntry.ts, example-backend/src/types/models/todoTypes.ts (deleted), example-backend/src/types/models/projectTypes.ts (deleted), example-backend/src/types/models/photoLibraryEntryTypes.ts (deleted), example-backend/src/api/todos.ts, example-backend/src/api/loadtest.ts, example-backend/src/api/projects.ts, example-backend/src/api/photoLibrary.ts, example-backend/e2e/smoke.ts
  - Criteria: each model is a `defineModel` file; its types file is deleted and importers use `DocumentOf`; the stored documents are byte-identical in shape (same collection name, paths, indexes); example-backend suite and smoke pass; `cd example-frontend && bun run sdk && bun run sync-sdk` produces no diff in `store/apiSdk.ts` / `store/syncDbSdk.ts`.
  - Seam: example-backend HTTP API (`/todos`, `/projects`, photo library routes)
  - Cases:
    - existing `example-backend/src/api/todos.test.ts` passes unchanged
    - `schema.indexes()` and `Object.keys(schema.paths)` for each model equal a snapshot taken before conversion
    - regenerated SDKs show no diff
    - E1 smoke: create a todo, list `/todos`, see it
  - Blast radius: OpenAPI → SDK codegen (no-diff case above); sync/realtime read Todo (existing sync tests)
  - Test skills: terreno-backend-tests

- [ ] **T11** — Convert example-backend User, Configuration, OrganizationSettings, fake EHR models
  - Depends on: T8, T10
  - Why: User needs T8's `extend` and statics; T10 moves the other models off `modelPlugins.ts`, which this task deletes
  - Files: example-backend/src/models/user.ts, example-backend/src/models/configuration.ts, example-backend/src/models/appConfiguration.ts, example-backend/src/models/organizationSettings.ts, example-backend/src/models/fakeClinicalNote.ts, example-backend/src/models/fakePatientChart.ts, example-backend/src/models/modelPlugins.ts (deleted once no model imports it), example-backend/src/types/models/userTypes.ts (kept as a thin file: `export type UserDocument = DocumentOf<typeof User>`, plus `UserModel`, so its 25 importers do not change), example-backend/src/types/models/configurationTypes.ts (deleted), example-backend/src/types/models/organizationSettingsTypes.ts (kept thin: re-exports `DocumentOf<typeof OrganizationSettings>` for `server.ts`), example-backend/src/types/models/fakeEhrTypes.ts (deleted), example-backend/src/types/modelPlugins.ts (deleted when nothing imports it; its plugin types become inferred), example-backend/src/server.ts, example-backend/src/harness/clinicalIntake.ts, example-backend/src/harness/fakeEhr.ts, example-backend/src/types/terrenoRegister.d.ts
  - Criteria: same as T10; User keeps `passport-local-mongoose`, rbac, email verification, and isDisabled plugins through `extend`, and its `TerrenoRegister` declaration uses `DocumentOf<typeof User>`; `noUserCasts.test.ts` still passes; where a plugin's statics cannot be inferred, the remaining hand-written interface is the plugin's only, documented in the file.
  - Seam: example-backend HTTP API and auth (login, register)
  - Cases:
    - existing `user.test.ts`, `configuration.test.ts`, `organizationSettings.test.ts` pass unchanged
    - paths and indexes snapshot equality per model
    - login with `test@example.com` / `testpassword123` succeeds (smoke E1)
  - Blast radius: auth reads User statics → existing auth tests; admin reads every model → existing admin tests
  - Test skills: terreno-backend-tests

- [ ] **T12** — Generators and template emit `defineModel`
  - Depends on: T8
  - Why: generated models can include indexes
  - Files: mcp-server/src/tools.ts, mcp-server/src/tools.test.ts, cli/src/commands/generate.ts, cli/e2e/smoke.ts, create-terreno-app/template/backend/src/models/*, create-terreno-app/template/backend/src/types/models/* (deleted), create-terreno-app/src/template.generated.json, create-terreno-app/e2e/smoke.ts
  - Interface: `--field <name>:<type>[:required]`, where `<type>` is case-insensitive and accepts both today's Mongoose spellings (`String`, `Number`, `Boolean`, `Date`, `ObjectId`) and the DSL names (`string`, `number`, ...), plus `ref:<Model>` and `enum:a|b|c`
  - Criteria: `terreno_generate_model` / `generateModel` emit a `defineModel` file in the chosen style that compiles (fixes today's import of the unexported `addDefaultPlugins`); `terreno_validate_model_schema` accepts a `defineModel` file without the `addDefaultPlugins` suggestion and still flags a raw schema with no plugins; `terreno generate model --name Note --field title:string:required` writes it; the template's models are converted and its types directory is gone; E2 and E3 pass.
  - Seam: `generateModel` (exported function) and the CLI/scaffold processes
  - Cases:
    - `generateModel({name: "Note", fields: [{name: "title", type: "string", required: true}]})` → source contains `defineModel(` and `name: "Note"`; virtual typecheck against `@terreno/api` passes
    - field type `ref:User` → emits a ref field with `model: "User"`
    - `title:String:required` and `title:string:required` → identical output
    - `validateModelSchema` on generated `defineModel` source → no suggestion containing `addDefaultPlugins`; on `new mongoose.Schema({title: String})` → still suggests adding plugins
    - E2: CLI smoke checks export and typecheck
    - E3: scaffold smoke checks no `types/models` and backend tests pass
  - Blast radius: `terreno_validate_model_schema` reads model source → case above; hosted MCP docs mirror the generator → T13
  - Test skills: terreno-backend-tests

- [ ] **T13** — Agent guidance and docs move to `defineModel`
  - Depends on: T9, T10, T11, T12
  - Files: docs/explanation/defining-models.md (new), docs/reference/api.md, docs/explanation/schema-metadata.md, docs/how-to/ (model how-tos that show schemas), api/.ai/skills/mongoose-schema-safety/SKILL.md, mcp-server/src/docs/guidelines/api/skills/mongoose-schema-safety/SKILL.md, .rulesync/rules/api/00-api.md, .rulesync/rules/example-backend/00-example-backend.md (fix stale Todo and `models/index.ts`), CLAUDE.md and CLAUDE-consumer.md model sections, changelog/unreleased/define-model.md, mcp-server/src/docs/upgrades/<next-version>.md, docs/plans/2026-11-01-sqlite-mongoose-driver.md (note that the storage layer sits under `defineModel`; add to its T20 a criterion that this plan's T9 parity fixture, as defined models, round-trips on SQLite; note that both plans edit `mcp-server/src/tools.ts` and the template)
  - Criteria: the five-type pattern is described as the legacy path for hand-written schemas; new models are taught as `defineModel`; the upgrade note says existing models need no change and shows a one-model conversion; rulesync output regenerated.
  - Cases: none (untestable: prose; Roast checks every listed page against the shipped API, and `check:changelog` / `check:upgrade-docs` pass)
  - Test skills: none
  - Supporting skills: update-docs, update-agent-docs, mongoose-schema-safety

Chain: T1 → T2 → T4 → T5 → T6 → T7 → T8 → T10 → T11 → T13 is longer than three. The eval
runs as early as it can (the chosen option asked for prototype-then-eval): T4's builder
normalizes through T2's field compilers; T5 needs both styles; T6 runs T5; T7 depends on T6's
decision by definition. After the lock: T8 edits the `defineModel.ts` T7 last touched; T10 and
T12 need T8's indexes; T11 needs T8's `extend` and deletes `modelPlugins.ts` once T10 has moved
its models off it; T13 documents what shipped. T2/T3, T8/T9, and T10/T12 fan out.

## Assumptions

- Raw `new mongoose.Schema` models keep working forever beside defined ones; framework
  packages (api, ai, jobs, comms, announcements, feature-flags) are not converted here (X2).
- `defineModel` lives in `@terreno/api` (no new package), exported from the package root,
  with implementation in concrete module files (no barrels).
- Production apps see no runtime change: a defined model is a Mongoose model with the same
  paths, indexes, and collection name as its hand-written equivalent (T9, T10, T11 assert it).
- `DateOnly` and other custom SchemaTypes reach `defineModel` as the `dateOnly` field type or
  through `extend`.
- The eval uses the repository's existing headless-agent runner (`runBuilder`) and runs
  locally, not in CI. "3 agents" in the chosen eval means three agent configurations:
  Claude Sonnet, Claude Opus, and Codex, one run per cell. Each style gets one guidance
  page of similar length, so the cells differ only in model style.
- The Nov 1 driver handles defined models with no change because they are ordinary Mongoose
  models. This is an assumption, not a proven fact; T13 adds the check to that plan.
- The verbose object is the default style every task assumes until T6; the IR is the
  verbose object in both outcomes.
- Plan files live in `docs/plans/`, eval artifacts in `docs/specs/<slug>/`, matching recent
  distilled plans.

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q1 | Should the Nov 1 SQLite driver plan be signed off with one added criterion (T13 adds to its T20: this plan's parity fixture round-trips on SQLite) and a note on the files both plans edit? | Yes; that is the only edit this plan makes to it | The driver reads compiled Mongoose schemas, so defined models need nothing extra; D1 chose the layered runtime | If the driver should read `getModelDefinition` for exact column types instead of `schema.paths`, add one task to that plan's T5 | none here |
| Q2 | If the agents split (`decide` returns `split: true`: two or more agents prefer the style that loses on total passes), which wins? | Stop at T6 and ask; recommend the overall winner | The overall count weights every agent equally, but a split means the styles are close | T7 keeps the other style; T10–T13 are written in it | T7–T13 |
| Q3 | Is `required` mandatory on every field in the verbose style? | Yes | The verbose style's point is that nothing is implied; it makes optional fields explicit in diffs | Make it optional (default false); T1 typetests and T4 parity change | T1, T2, T4 |
| Q5 | Is model-level `description` required? | Yes | Agents and MCP tools read it; the example models already describe every field | Optional; T1 interface and T9 parity case change | T1, T9 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Resource generator (`docs/plans/2026-11-13-resource-generator.md`) emits `defineModel` and drops the types file from its plan | Its T1 plans a model and a types file | S | T12, that plan's T1 |
| X2 | Convert framework-package models (about 60 in api, ai, jobs, comms, announcements, feature-flags) | Consistency and fewer hand-written types | L | T7 |
| X3 | Let `defineModel` carry `permissions`/router defaults so one file yields model plus `modelRouter` | Payload collections co-locate access; the eval tasks touch both | M | T7 |
| X4 | Terreno-owned typed query API (Payload-style `Where`) as a second runtime over Drizzle | Rejected for now (D1); revisit if the driver's Mongo-semantics long tail bites | L | Nov 1 plan |
| X5 | SQLite driver reads `getModelDefinition` for column types | Exact types instead of inference from `schema.paths` | S | T9, Nov 1 T5 |
| X6 | Rerun the model-style eval on each major model release | Results age with models | S | T5 |
| X8 | Add today's five-type pattern as a control arm to the eval | Would show whether either DSL beats plain Mongoose, not only which DSL is better; not part of the chosen "top two styles" eval | S (+50% eval cost) | T5 |
| X7 | App-facing `SchemaForm` generated from `getModelDefinition` | Audit opportunity 7 | M | T9 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 (durable) | How should SQLite run underneath a model DSL? | Layered: `defineModel` compiles to Mongoose; Mongoose stays the runtime; SQLite comes from the Nov 1 Mongoose-driver plan | No query-call migration; this plan has no storage tasks; Payload-style API and MikroORM rejected (X4) |
| D2 | Which model style should agents write? | Decided by an agent eval (T5, T6): verbose object vs builder, written by three agents; verbose is the default until it reports; tie → verbose | T4 builds the builder as a prototype; T7 deletes the loser |
| D3 | What should this IP deliver? | Authoring and eval first: DSL compiling to Mongoose with inferred types, example backend, generators, and guidance on Mongo; SQLite storage stays in the Nov 1 plan | Scope and Out of scope lines |
| D4 | Q4 Eval matrix and budget | 2 styles × 3 agents (Claude Sonnet, Claude Opus, Codex) × 10 tasks, one run per cell, about $100–250; control arm stays parked (X8) | T5 agents and credentials, T6 run size |

## Sign-off

Status: approved 2026-12-07 (chat; Q4 answered as recommended, D4; Q1, Q2, Q3, Q5 stand on their recommendations)
Cut: 2 rounds, 23 findings (5 blocking): 22 fixed, 1 moved to Expansions (X8, control arm), 0 rebutted. Round 1: 11 (2 blocking: "3 agents" read as 3 runs; undefined decision rule). Round 2: 12 (3 blocking: drift metric dropped; eval ran after the full build instead of after a prototype, so tasks were reordered to put the eval before extend and parity; agent commands lacked unattended permissions). Couldn't assess (both rounds): whether Mongoose generics can type `this` in methods and statics and passport-local-mongoose statics without hand-written interfaces; T8 and T11 allow a documented plugin-only interface as the fallback.
