# AI artifacts studio: named artifacts, SVG templates, and characters with Nano Banana 3

Today `@terreno/ai` can draw one-off images in chat through `generate_image`. Those images get
lost in the history: they have no name, nobody can find them again, nobody can share them, and
nothing keeps a person looking the same from one image to the next. This plan adds a library to
`@terreno/ai`. A workspace holds named **artifacts** (images and designs), **templates** (SVG
with variables that render the same way every time) and **characters** (named people whose look
carries across every artifact). Each artifact has its own access list. Gemini creates and revises
artifacts through chat tools and Nano Banana 3 (`gemini-nano-banana-3`, released 2026-12-08).
Files live in Google Cloud Storage. Three built-in GPT skills teach the model the workflow.
`GPTChat` shows artifacts in a side panel by default, and the same viewer is exported on its own.

## The idea

- **One `Artifact` model, four kinds.** An artifact is `image`, `design`, `template` or `character`.
  Each kind has a few fields of its own. Every change adds an immutable `ArtifactVersion`, which
  holds raster bytes in GCS and/or SVG text. One model means names, access, the viewer and the
  chat tools all work the same for every kind.
- **Workspace = Organization.** An artifact made with an `X-Organization-Id` context belongs to
  that org. An artifact made without one (orgs off, or a legacy client) is personal.
- **Access list per artifact.** It has `visibility` (`workspace` | `restricted`) plus
  `access: [{userId, role: viewer | editor}]`. The owner and org admins manage it. A single
  function, `resolveArtifactRole`, computes `none | viewer | editor | owner`. It backs the
  routes, the list filter and the chat tools, so all three agree.
- **Templates are SVG with declared variables.** `{{name}}` placeholders and `data-var`
  attributes are filled by a pure function with no model call. The same template and values
  always give the same SVG. The `@terreno/blocks` SVG allow-list is widened to accept
  `<image>` with a PNG, JPEG or WebP data URL (D5), so every rendered template, including ones
  with `image` or `character` slots, also renders in an `svg` block.
- **Characters ride on references.** Naming a character (`characters: ["Maya"]`, or `@Maya` in
  a prompt) adds its reference image and appearance text to the Nano Banana call. This uses the
  `references` path `generate_image` already has.
- **Blocks get an `artifact` block** (`{type: "artifact", ref: "<artifactId>[@<version>]"}`).
  The model can place artifacts inside block replies, and the renderer shows them as viewer
  cards.
- **Rejected:** a separate `@terreno/studio` package. You chose to keep it inside
  `@terreno/ai` (D3).

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | Tracer: generate a named image artifact with Nano Banana 3 into GCS | none | ai | route test: POST generate → GET returns signed URL |
| T2 | Per-artifact access list, workspace scope, share action | T1 | ai | route tests: role matrix 401/403/405 |
| T3 | Versions list and revise action | T2 | ai | route tests: v2 uses v1 as reference |
| T4 | SVG template engine (pure) | T17 | ai | unit tests: deterministic render, allow-list |
| T5 | Character resolution service | T2 | ai | unit tests: names and @mentions → references |
| T6 | Generate from template, characters, and SVG output | T3, T4, T5 | ai | route tests |
| T7 | Chat tools and artifact content parts | T6 | ai | chat harness tests |
| T8 | Built-in skill seeding mechanism | T1 | ai | unit tests: upsert keeps admin `enabled` |
| T9 | `artifact` block type | T17 | blocks | schema + parity tests |
| T10 | Standalone `ArtifactViewer` | none | ui | component tests |
| T11 | Share dialog in the viewer | T10 | ui | component tests |
| T12 | GPTChat side panel and artifact cards | T9, T11 | ui | component tests |
| T13 | Three built-in skills: studio, svg-templates, characters | T7, T8 | ai | seeding test loads all three |
| T14 | Example backend on Nano Banana 3 with artifacts on; regenerate the SDK | T7, T13 | example-backend, example-frontend | SDK has artifact hooks |
| T15 | Example frontend: chat wiring and Studio tab | T12, T14 | example-frontend | E1–E4 |
| T16 | Docs: explanation, reference, how-to | T7, T13 | docs | docs check passes |
| T17 | Widen the blocks SVG allow-list for data-URL images | none | blocks, ui | allow-list + renderer tests |

Chain note: T1→T2→T3→T6→T7 share `ai/src/routes/artifacts.ts` and the generation service, so their writes are ordered; T13 needs T7's tool names, T14 needs the seeded skills, and T15 needs the SDK. The independent branches (T17→T4/T9, T8, T10→T11) fan out beside it.

Tracer: `POST /gpt/artifacts/generate` → Nano Banana 3 (mocked in tests) → GCS → `GET /gpt/artifacts/:id` with a signed URL
E2E: 5 browser specs in `example-frontend/e2e/` (artifact panel, share, template render, characters, workspace visibility)
Regression: AI-new-1 (character stays consistent on the real model), AI-new-2 (real Nano Banana 3 SVG output) → `docs/regression/ai.md`
User guide: 4 new pages under `docs/user-guide/ai/` (artifacts, templates, characters, sharing), 1 update (generate-images)
Design: local mockup `docs/specs/ai-artifacts-studio/design/artifact-viewer.html` (side panel, share dialog, mobile sheet)
Out of scope: admin screens, coding-agent skills, Nano Banana 3 layers/upscaling, syncdb live sync, public links (see Expansions)
Open risks: we haven't confirmed the request parameter that asks Nano Banana 3 for SVG output (D6 keeps a fallback); widening the blocks SVG allow-list (T17) changes a security boundary; the list filter for the access list needs an index (T2)
Elephant: every generate, revise and character image is a paid Nano Banana 3 call ($0.034–$0.34 per image). The plan caps each user (60 per hour by default, plus 4 per chat turn), but no cap covers a whole workspace (X6).

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | `example-frontend/e2e/ai-artifacts.spec.ts` | browser | An assistant reply with an artifact shows a card. Tapping it opens the side panel with the image and a version strip, and picking v1 swaps the image. | T15 |
| E2 | `example-frontend/e2e/ai-artifacts-share.spec.ts` | browser | The owner opens **Share**, adds an email as Editor and saves. A second user with viewer-only access sees no **Share** or **Revise**. | T15 |
| E3 | `example-frontend/e2e/ai-artifacts-template.spec.ts` | browser | In **Studio**, opening a template, filling its variables and pressing **Render** creates a new design artifact whose SVG shows the entered text | T15 |
| E5 | `example-frontend/e2e/ai-artifacts-workspace.spec.ts` | browser | Seeded org O with members A and B and outsider C. A's `workspace` artifact in O shows in B's **Studio** with O picked, and not in C's. After A restricts it, B no longer sees it. | T15 |
| E4 | `example-frontend/e2e/ai-artifacts-characters.spec.ts` | browser | **Studio** lists a seeded character by name under **Characters**, and its viewer shows the appearance text | T15 |

The model is mocked through `helpers/mockGpt.ts` and artifacts are seeded over the API, so no
spec calls Nano Banana. The ai package smoke is unchanged: artifact routes are covered by route
tests, and a smoke stays one happy path per package.

## Regression cases

Destination: AI → docs/regression/ai.md

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| AI-new-1 | A character stays recognizable across artifacts on the real model | Start example-backend with Vertex allowing `gemini-nano-banana-3` and a GCS bucket. Sign in as test@example.com. In **AI**, send "create a character named Maya: a woman with short red hair and round green glasses", then "make a bake sale poster with @Maya holding a pie", then "make a library flyer with @Maya reading" | Both images show the same person: short red hair and round green glasses. **Studio → Characters** lists Maya. | web | manual | ai-artifacts-studio |
| AI-new-2 | Nano Banana 3 returns a usable SVG design | Same setup. In **AI**, send "make an SVG logo for a bakery called Crumb, save it as Crumb logo" | A **Crumb logo** card appears. In the panel the logo is sharp at any zoom, the text "Crumb" can be selected on web, and **Download** saves a `.svg` file. | web | manual | ai-artifacts-studio |

## User guide

| ID | Page | Change | Audience | Written in |
| --- | --- | --- | --- | --- |
| G1 | `docs/user-guide/ai/artifacts.md` | new | user | T15 |
| G2 | `docs/user-guide/ai/share-artifacts.md` | new | user | T15 |
| G3 | `docs/user-guide/ai/templates.md` | new | user | T15 |
| G4 | `docs/user-guide/ai/characters.md` | new | user | T15 |
| G5 | `docs/user-guide/ai/generate-images.md` | update (say images can be saved as artifacts; Nano Banana 3) | user | T15 |

T15 also updates the index in `docs/user-guide/README.md`.

## Design

Canvas: none — local design files
Snapshot: docs/specs/ai-artifacts-studio/design/

| Artboard | States and flows | Tasks | Notes |
| --- | --- | --- | --- |
| artifact-viewer.html — "GPTChat with artifact side panel" | card in reply, panel open, version selected, role line, actions by role | T10, T12 | Side panel chosen in chat (D4) |
| artifact-viewer.html — "Share artifact" | visibility toggle, add by email + role, remove, save | T11 | Owner and org admin only |
| artifact-viewer.html — "Mobile: full-screen sheet" | sheet with back, viewer-only actions | T12 | Below the desktop floor (1024pt) |

The Studio tab (T15) has no artboard. It is a plain list using `@terreno/ui` list and tab
components, and its criteria are written in T15.

## Assumptions

- Routes follow the repository convention: `modelRouter` at `/gpt/artifacts` with
  `collectionActions` and `instanceActions`, registered by `AiApp` when its new `artifacts`
  option is set and `fileStorageService` + `gcsBucket` are present. Artifact files use
  `FileStorageService.storeObject` (owned objects), not `FileAttachment`.
- Model types live in `ai/src/types/artifacts.ts`, matching the package's existing `ai/src/types/skills.ts` (five-type pattern,
  `mongoose-schema-safety`). Both new collections are additive, so they need no migration.
- The image model defaults to `imageGeneration.modelId`. The example backend sets it to
  `gemini-nano-banana-3`, which `isImageOutputModel` already matches (`nano-banana`).
- Signed URLs are 1-hour v4 URLs from `getSignedUrl` and are never stored, the same as
  generated images today.
- The frontend reads artifacts through the generated `store/apiSdk.ts` hooks (request/response,
  not synced). Live sync is X4.
- `ArtifactViewer` and the share dialog go in `@terreno/ui` as lazy heavy exports (like
  `GPTChat`), each with a demo story so the demo-coverage check passes.
- Status codes follow `terreno-backend-tests`: 401 no token, 405 method permission, 403
  object permission, 404 missing id, 400 bad body; an org context the user doesn't belong to is
  403 `Not a member of this organization` from the existing org middleware.

## Tasks

- [x] **T1** — Tracer: generate a named image artifact with Nano Banana 3 into GCS
  - Depends on: none
  - Files: ai/src/types/artifacts.ts, ai/src/models/artifact.ts, ai/src/models/artifactVersion.ts, ai/src/service/artifactGeneration.ts, ai/src/routes/artifacts.ts, ai/src/routes/artifacts.test.ts, ai/src/aiApp.ts, ai/src/types/index.ts, ai/src/index.ts
  - Criteria: with `AiApp({artifacts: {}, imageGeneration, fileStorageService, gcsBucket})`, an authenticated user can create a named image artifact from a prompt. The bytes are stored in GCS under `artifacts/<artifactId>/v1.<ext>`, and reading the artifact returns a signed `displayUrl`. Without `artifacts`, the routes are not mounted. In this task the owner is the only reader; T2 replaces that. `/gpt/artifacts` mounts `orgContextMiddleware({required: false})` from `@terreno/api`, so `X-Organization-Id` is read when sent and ignored when orgs are off. Paid model calls through these routes are capped per user by `artifacts.maxGenerationsPerHour` (default 60), counting generate, revise and model-backed SVG output.
  - Seam: `POST /gpt/artifacts/generate`, `GET /gpt/artifacts/:id`, `GET /gpt/artifacts` (HTTP)
  - Interface: `POST /gpt/artifacts/generate` body `{name: string (1–120), kind: "image", prompt: string (1–4000), description?: string}` strict → 201 `{data: {_id, name, kind, description, ownerId, organizationId: null, visibility: "restricted", currentVersion: {_id, version: 1, mimeType, displayUrl, prompt, model}}}`. `GET /:id` → same shape. `GET /gpt/artifacts?kind=image` → `{data: [...]}` of the caller's own artifacts.
  - Cases:
    - mocked image model returns a PNG → 201, version 1, `mimeType: "image/png"`, `displayUrl` starts with the mocked signed URL, GCS mock holds `artifacts/<id>/v1.png`
    - same name twice in the same scope and kind → 409 `{title: "That name is already taken"}`; names compare case-insensitively ("poster" also 409). The scope is the org when there is an org context; otherwise it is the owner's personal library (Q2)
    - same name with another kind → 201
    - empty prompt, 4001-char prompt, unknown body field → 400
    - model returns no image → 502 `{title: "The image model returned no image"}`, and no Artifact document remains
    - no token → 401; another user's id on GET → 403; unknown id → 404
    - `AiApp` without `artifacts` → `POST /gpt/artifacts/generate` 404
    - `maxGenerationsPerHour: 2`, third generate within the hour → 429 `{title: "Generation limit reached, try again later"}`, and the model mock is not called a third time
    - two deleted-then-recreated: generate "Poster", DELETE it, generate "Poster" again → 201 (the unique name index is partial on `deleted: false`, collation strength 2)
  - Blast radius: none (new collections)
  - Test skills: terreno-backend-tests, backend-test-env, mongoose-schema-safety
  - Supporting skills: model-router-actions, ai-prompt-governance

- [x] **T2** — Per-artifact access list, workspace scope, share action
  - Depends on: T1
  - Files: ai/src/service/artifactAccess.ts, ai/src/service/artifactAccess.test.ts, ai/src/models/artifact.ts, ai/src/routes/artifacts.ts, ai/src/routes/artifacts.test.ts
  - Criteria: `resolveArtifactRole({user, artifact})` returns `owner` for the owner, superadmins and org admins of the artifact's org. It returns the listed role for access entries, and `viewer` for an org member when `visibility: "workspace"`. Everyone else gets `none`. List, read, update, delete and every action use it. With an org context, a new artifact is stamped with `organizationId` and defaults to `visibility: "workspace"`. Without one it is personal and `restricted`. Only the owner or an org admin can change `visibility` and `access`, and only through `share`. Plain PATCH of those fields returns 400.
  - Seam: `resolveArtifactRole` (exported function) and `/gpt/artifacts` routes (HTTP)
  - Interface: `POST /gpt/artifacts/:id/share` body `{visibility?: "workspace" | "restricted", access: [{email: string, role: "viewer" | "editor"}]}` → 200 artifact including `access: [{userId, email, role}]`. Read needs viewer; PATCH (name, description) needs editor; DELETE needs owner. The list returns only artifacts where the role is not `none`, scoped to the org context or to `organizationId: null` without one.
  - Cases:
    - org O with admin A, members M1 and M2, outsider X. M1 creates "Poster" with header O → `organizationId` O, `visibility` workspace. M2 GET → 200, M2 PATCH name → 403, X GET → 403, A PATCH → 200.
    - M1 shares `{visibility: "restricted", access: [{email: M2, role: "editor"}]}` → M2 PATCH → 200. A third member M3 GET → 403, and M3's list omits it.
    - share with X's email on an org artifact → 400 `{title: "Couldn't share with that email"}`; an email no user has → the same 400 with the same title, so the response doesn't reveal which emails are registered (D7)
    - M3 has no access to restricted "Poster" and generates an artifact named "poster" in O → 409 `{title: "That name is already taken"}`; the body holds no id, owner or other field of the hidden artifact
    - M2 (editor) calls share → 403; M2 DELETE → 403; M1 DELETE → 200 and the artifact is soft-deleted
    - personal artifact (no header) shared with any existing user's email as viewer → that user GET → 200, PATCH → 403
    - list with header O as M3 → only workspace-visible artifacts plus ones listing M3; without the header → only personal ones
    - header with an org the user doesn't belong to → 403 `{title: "Not a member of this organization"}` (existing org middleware, `api/src/orgs/orgContext.ts`)
    - PATCH `{access: []}` → 400
  - Blast radius: T3, T5, T6 and T7 read `resolveArtifactRole`; the list filter needs an index on `{organizationId, visibility}` and `{"access.userId"}`. Cases live in artifactAccess.test.ts and artifacts.test.ts.
  - Test skills: terreno-backend-tests

- [x] **T3** — Versions list and revise action
  - Depends on: T2
  - Files: ai/src/routes/artifacts.ts, ai/src/routes/artifacts.test.ts, ai/src/service/artifactGeneration.ts
  - Criteria: an editor can revise an `image` artifact with a prompt (other kinds return 400 `{title: "Revise isn't supported for this kind yet"}` until T6). The new version sends the current version's image as a reference and becomes current, and older versions stay readable. Anyone who can read the artifact can list its versions.
  - Seam: `POST /gpt/artifacts/:id/revise`, `GET /gpt/artifacts/:id/versions` (HTTP)
  - Interface: revise body `{prompt: string (1–4000)}` → 201 artifact with `currentVersion.version` incremented. Versions → `{data: [{_id, version, mimeType, displayUrl, prompt, model, createdBy, created}]}`, newest first.
  - Cases:
    - revise v1 → v2; the mocked model receives one image part equal to v1's bytes; GCS holds `v2.png`; v1 is still listed
    - viewer revise → 403; no token → 401
    - versions as viewer → 200 with 2 entries in order v2, v1; as `none` → 403
    - model failure → 502 and `currentVersion` still v1
    - revise a `template` artifact → 400 `{title: "Revise isn't supported for this kind yet"}` (T6 replaces this case)
  - Blast radius: `currentVersion` is read by GET and the list (T1/T2 cases cover that)
  - Test skills: terreno-backend-tests

- [x] **T4** — SVG template engine (pure)
  - Depends on: T17
  - Files: ai/src/service/svgTemplates.ts, ai/src/service/svgTemplates.test.ts
  - Criteria: `parseSvgTemplate(svg)` returns the declared variables or the issues found. `renderSvgTemplate({svg, variables, values})` returns the same SVG for the same input, every time. Validation is the `@terreno/blocks` allow-list (`svgMarkupIssues`), as widened by T17; there is no template-only allowance.
  - Seam: exported functions
  - Interface: variables are declared in a root `<metadata data-terreno-template>` JSON `{variables: [{name, label, kind: "text" | "color" | "image" | "character", default?}]}`. A `text` variable fills `{{name}}` inside text nodes, with XML escaping. A `color` variable fills `fill`/`stroke` attributes marked `data-var="name"`. An `image` or `character` variable fills `href` on a `data-var` `<image>` with a data URL the caller resolves. `parseSvgTemplate` → `{variables, issues: string[]}`; render → `{svg}` or throws `TemplateError {issues}`.
  - Cases:
    - `{{title}}` with value `Bake & Sale <2026>` → text node `Bake &amp; Sale &lt;2026&gt;`
    - same input rendered twice → identical strings
    - missing value with a default → uses the default; missing with no default → TemplateError `["Missing value for title"]`
    - color `red` (not hex) → TemplateError; `#ff0000` → `fill="#ff0000"`
    - template containing `<script>` or `onload=` → parse issues are not empty
    - undeclared `{{foo}}` → parse issue `"Undeclared variable foo"`
    - text/color-only template output → `svgMarkupIssues` returns `[]`
    - template with an `image` variable filled with `data:image/png;base64,...` → render succeeds and `svgMarkupIssues` returns `[]`; an `href` of `https://x/y.png` or `data:text/html,...` → TemplateError `["Image values must be PNG, JPEG or WebP data URLs"]`
  - Blast radius: none
  - Test skills: terreno-backend-tests

- [x] **T5** — Character resolution service
  - Depends on: T2
  - Files: ai/src/service/artifactCharacters.ts, ai/src/service/artifactCharacters.test.ts
  - Criteria: character names and `@Name` / `@"Two Words"` mentions resolve to character artifacts the user can read, in the same scope. Each one gives its current reference image and appearance text.
  - Seam: exported `resolveCharacters({user, organizationId, names, prompt})`
  - Interface: → `{characters: [{artifactId, name, appearance, reference: {bytes, mimeType}}], promptAddendum: string, unknown: string[]}`. The addendum is `Characters:\n- Maya: <appearance>` per character, in mention order and deduplicated.
  - Cases:
    - prompt "poster with @Maya and @\"Sam Lee\"" with both seeded → 2 characters in that order
    - `@maya` matches "Maya" case-insensitively
    - character in another org, or restricted without access → reported in `unknown`, not resolved
    - more characters than the reference limit (default 4, shared with explicit references) → throws `{status: 400, title: "Too many references (max 4)"}`
    - prompt "email me @ noon" → no characters, no unknown
  - Blast radius: none
  - Test skills: terreno-backend-tests

- [x] **T6** — Generate from template, characters, and SVG output
  - Depends on: T3, T4, T5
  - Files: ai/src/service/artifactGeneration.ts, ai/src/routes/artifacts.ts, ai/src/routes/artifacts.test.ts
  - Criteria: `generate` accepts all four kinds. `kind: "template"` stores validated SVG (given, or drawn as SVG by the model). `kind: "design"` with `templateId` + `values` renders deterministically with no model call. `kind: "character"` stores `appearance` plus a reference image. Image and design generation add the named characters. Every SVG version (native, fallback, template, render, revise) passes the T4 validator before it is stored, and SVG objects are stored with `Content-Disposition: attachment`. Character values in a template render are resolved on the server by name through T5, with the same scope and access rules; callers never send image data for them. `revise` (from T3) extends to every kind: `design` and `template` send the current SVG to the SVG path and store the edited SVG; `character` makes a new reference image with the previous one as a reference. `format: "svg"` asks Nano Banana 3 for SVG output and falls back to `artifacts.svgModel` (a `LanguageModel`, such as Gemini Flash) when the image model returns no SVG (D6). Without `svgModel`, there is no fallback.
  - Seam: `POST /gpt/artifacts/generate`, `POST /gpt/artifacts/:id/render` (HTTP)
  - Interface: generate body adds `kind: "image" | "design" | "template" | "character"`, `format?: "png" | "svg"`, `characters?: string[]`, `svg?: string` (template only), `appearance?: string` (character only). `render` on a template body `{name: string, values: Record<string, string>}` → 201 new `design` artifact with `sourceTemplateId` and `values`. Each version records `characterIds` and `sourceTemplateId`.
  - Cases:
    - template with `svg` given → 201; `currentVersion.svg` equals the input; variables returned
    - template with `<script>` → 400 `{title: "Template SVG is not allowed", detail: [...issues]}`
    - render as a template viewer → 201 design; the model mock is not called; the SVG contains the value
    - render with a missing required value → 400; render on a template the user can't read → 403
    - image with `characters: ["Maya"]` → the model receives Maya's reference image and the prompt contains her appearance; the version stores Maya's id
    - unknown character → 400 `{title: "Unknown character: Zed"}`
    - `format: "svg"` and the image model returns SVG text → `mimeType: "image/svg+xml"`; image model returns none → `svgModel` is called once
    - the image model returns native SVG containing `onload=` → 502 `{title: "The model returned SVG that isn't allowed"}`, no version saved
    - stored SVG object metadata has `contentDisposition: "attachment"` (GCS mock)
    - render with `values: {hero: "Maya"}` where `hero` is a `character` variable and Maya is readable → the output `href` holds Maya's reference bytes as a data URL; Maya restricted without access → 400 `{title: "Unknown character: Maya"}`; `values.hero` is a `data:` URL → 400 `{title: "Unknown character: data:..."}` (values for character slots are names only)
    - revise a `design` → v2 `mimeType: "image/svg+xml"` and the model received v1's SVG text; revise a `template` whose new SVG has an undeclared `{{foo}}` → 400 with the parse issues, still v1; revise a `character` → v2 is an image and the model received v1's image as a reference
    - fallback returns SVG with `<script>` → 502 `{title: "The model returned SVG that isn't allowed"}`, and no version is saved
    - no SVG from the image model and no `svgModel` → 502 `{title: "The image model returned no SVG"}`
    - character with `appearance` and a prompt → 201 with a reference image version
  - Blast radius: T7 tools call the same service; covered by T7 cases
  - Test skills: terreno-backend-tests

- [x] **T7** — Chat tools and artifact content parts
  - Depends on: T6
  - Files: ai/src/service/artifactTools.ts, ai/src/service/artifactTools.test.ts, ai/src/service/chatTurn.ts, ai/src/models/gptHistory.ts, ai/src/types/index.ts, ai/src/service/prompts.ts, ai/src/routes/gpt.ts, ai/src/routes/gptHistories.ts
  - Criteria: when `artifacts` is on, chat gets `list_artifacts`, `create_artifact`, `revise_artifact`, `render_template` and `create_character`. They use the user's org context and the same role checks. `/gpt/prompt` and `POST /gpt/histories/:id/turn` mount `orgContextMiddleware({required: false})` when `artifacts` is on, and the turn passes the org to the tools. The `GptHistory` content subschema (`strict: "throw"`) gains `artifact` in its `type` enum plus `artifactId`, `versionId`, `name` and `kind`, each with a `description`. A tool that makes or changes an artifact emits an SSE `{artifact: {...}}` event and saves an `artifact` content part (`{type: "artifact", artifactId, versionId, name, kind}`) on the reply. History reload returns the part. The tools also count toward the turn's image limit.
  - Seam: `/gpt/prompt` SSE (chat harness `ai/src/tests/chatHarness.ts`)
  - Interface: each tool's zod input mirrors its route body; output `{artifact: {_id, name, kind, version}}` or `{error: string}`
  - Cases:
    - `/gpt/prompt` with header O, scripted `create_artifact` → the new artifact has `organizationId` O; without the header → `organizationId: null`
    - scripted model calls `create_artifact` → stream has one `artifact` event; the saved history's assistant message has an artifact part with the new id
    - `revise_artifact` on an artifact where the user is a viewer → tool result `{error: "You can't edit Bake sale poster"}`; no new version
    - `list_artifacts {kind: "character"}` → only readable characters in the current org
    - fifth image-producing call in a turn with `maxCallsPerTurn: 4` → `{error: "Image limit reached for this turn"}`
    - `artifacts` off → none of the five tools are offered
    - stored part holds `{type: "artifact", artifactId, versionId, name, kind}` and no signed URL; the SSE event adds a 1-hour `displayUrl`
  - Blast radius: `GptHistory.prompts[].content[].type` is an enum (`text`, `image`, `file`) on the synced `gpt/histories` collection, so adding `artifact` reaches shipped syncdb clients. This is additive under `mongoose-schema-safety`. Cases: the history routes return the part (backend); GPTChat renders an unknown part type as nothing, without crashing (an existing-behavior test added in T12); the regenerated `syncDbSdk.ts` (T14) includes the new type.
  - Test skills: terreno-backend-tests, ai-prompt-governance, mongoose-schema-safety

- [x] **T8** — Built-in skill seeding mechanism
  - Depends on: T1
  - Files: ai/src/service/builtInSkills.ts, ai/src/service/builtInSkills.test.ts, ai/src/aiApp.ts, ai/src/models/gptSkill.ts, ai/src/types/skills.ts
  - Criteria: `AiApp({builtInSkills: [dir...]})` upserts each `SKILL.md` folder as a global `GptSkill` on register. A version bump updates instructions and files. A skill an admin disabled stays disabled. A skill whose folder is removed is left alone.
  - Seam: exported `seedBuiltInSkills({dirs, fileStorageService})`
  - Interface: → `{created: string[], updated: string[], unchanged: string[], skipped: string[]}`. A skill's version comes from SKILL.md frontmatter `version`. `GptSkill` gains `source: "builtIn" | "admin" | "user"` (default by scope, so existing rows need no backfill) and `builtInVersion?: string`.
  - Cases:
    - empty DB, 2 dirs → created both, `scope: "global"`, files stored via `storeObject`
    - second run, same versions → unchanged both
    - admin sets `enabled: false`, then version bumps → updated, `enabled` still false
    - malformed SKILL.md → throws naming the folder; no partial writes for that skill
    - an admin-made global skill named `characters` already exists → `skipped: ["characters"]`, its instructions are unchanged, and a warning is logged
  - Blast radius: global skills appear in every user's catalog (existing skills tests cover the catalog)
  - Test skills: terreno-backend-tests

- [x] **T9** — `artifact` block type
  - Depends on: T17 (shared docs/reference/blocks.md)
  - Files: blocks/src/schema.ts, blocks/src/index.ts, blocks/src/blocksDocParity.test.ts, blocks/schemas/, docs/reference/blocks.md, docs/explanation/agent-ui-blocks.md
  - Criteria: `{type: "artifact", ref: string, alt: string, id?: string}` is a valid leaf block. `ref` is `<24-hex id>` or `<id>@<version>`. `blocksPromptSection` teaches it, and `blockPlainText` returns `alt`.
  - Seam: `parseBlocks`, `validateBlocks`, `blocksPromptSection`
  - Interface: as above; an invalid `ref` gives the existing invalid-block error code
  - Cases: valid ref → ok; `@v0`, `@x`, a 23-char id, or empty `alt` → error; inside `columns` and `card` → ok; plain text → alt; doc parity test lists the new type
  - Blast radius: renderers switch on `type` (T12 adds the case; until then the existing `default` case renders nothing, and a renderer test in T12 covers it)
  - Test skills: terreno-backend-tests

- [x] **T10** — Standalone `ArtifactViewer`
  - Depends on: none
  - Files: ui/src/ArtifactViewer.tsx, ui/src/ArtifactViewer.test.tsx, ui/src/lazyBoundaries/heavyOptionalExports.tsx, ui/src/index.tsx, demo/stories/ArtifactViewer.stories.tsx, demo/story-config/ArtifactViewer.config.tsx, demo/demoConfig.tsx, docs/reference/ui.md
  - Design: artifact-viewer.html "GPTChat with artifact side panel" (panel contents) and "Mobile: full-screen sheet" (contents)
  - Criteria: `<ArtifactViewer artifact versions role onSelectVersion onDownload onRevise? onShare? onClose? />` shows the name, kind badge, current image (raster via `Image`, SVG via `SvgFrame`), a version strip, the characters and template line, and a role line ("You can edit", "You can view only"). **Revise** appears only for editor and owner, and **Share** only for owner. It shows loading and error states. It works on web and native.
  - Seam: rendered component (`@testing-library/react-native`)
  - Interface: props as above; `artifact: {_id, name, kind, visibility, workspaceName?, currentVersion, characters?: string[], templateName?}`; `role: "viewer" | "editor" | "owner"`; testIDs `artifact-viewer`, `artifact-viewer-version-<n>`, `artifact-viewer-share`, `artifact-viewer-revise`, `artifact-viewer-download`
  - Cases: pressing **Download** → `onDownload(currentVersion)` once, for every role; viewer → no share or revise; editor → revise only; owner → both; pressing version 1 → `onSelectVersion(v1)`; SVG mime → SvgFrame rendered; `currentVersion` missing → error text "This artifact has no versions"; `loading` → spinner
  - Blast radius: none
  - Test skills: terreno-frontend-tests

- [x] **T11** — Share dialog in the viewer
  - Depends on: T10 (also orders the shared registry files)
  - Files: ui/src/ShareArtifactModal.tsx, ui/src/ShareArtifactModal.test.tsx, ui/src/ArtifactViewer.tsx, ui/src/lazyBoundaries/heavyOptionalExports.tsx, ui/src/index.tsx, demo/stories/ArtifactViewer.stories.tsx, docs/reference/ui.md
  - Design: artifact-viewer.html "Share artifact"
  - Criteria: **Share** opens a modal with a visibility choice (hidden for personal artifacts), add-by-email with an Editor/Viewer role, and a remove button per person. **Save** calls `onShare({visibility, access})` and shows the server error text inline when it rejects.
  - Seam: rendered component
  - Interface: `<ShareArtifactModal visible artifact onSave onDismiss />`; testIDs `share-email`, `share-role`, `share-add`, `share-save`, `share-remove-<email>`
  - Cases: add a valid email as editor then save → `onSave` gets the access list including `{email, role: "editor"}`; invalid email → **Add** disabled; removing a person drops them; `onSave` rejects with "Couldn't share with that email" → the text shows and the modal stays open; personal artifact → no visibility choice
  - Blast radius: none
  - Test skills: terreno-frontend-tests

- [x] **T12** — GPTChat side panel and artifact cards
  - Depends on: T9, T11
  - Files: ui/src/GPTChat.tsx, ui/src/GPTChat.test.tsx, ui/src/blocks/blockRenderers.tsx, ui/src/blocks/BlocksView.test.tsx, demo/stories/GPTChat.stories.tsx, docs/reference/ui.md
  - Design: artifact-viewer.html "GPTChat with artifact side panel" (card, panel open) and "Mobile: full-screen sheet"
  - Criteria: an `artifact` content part or an `artifact` block renders an artifact card (thumbnail, name, kind, version). Pressing it opens `ArtifactViewer` in a right side panel at the desktop floor (`isSupportedDesktopWidth`, 1024pt) and above, or in a full-screen sheet below it (changed in build: `md` is 375pt, which the responsive rules treat as mobile). New props: `resolveArtifact(ref) => Promise<{artifact, versions, role}>`, `onArtifactShare`, `onArtifactRevise`, and `artifactViewer?: "panel" | "none"` (default `"panel"`; `"none"` calls `onOpenArtifact` instead). **Revise** puts `Revise "<name>": ` in the composer. Without `resolveArtifact`, the viewer is still on by default: the card and panel are built from the content part alone (name, kind, and the live turn's `displayUrl`). They show no version strip, **Share** or **Revise**, and show "Preview unavailable" when there is no `displayUrl`, such as after a reload.
  - Seam: rendered component
  - Interface: testIDs `gpt-artifact-card-<artifactId>`, `gpt-artifact-panel`, `gpt-artifact-sheet`
  - Cases: no `resolveArtifact`, part with `displayUrl` → press → panel shows the image and name, with no `artifact-viewer-share`, `artifact-viewer-revise` or version strip; same without `displayUrl` → panel text "Preview unavailable"; a message part with an unknown `type: "widget"` → renders nothing and does not throw; message with an artifact part → card visible; press at width 1280 → panel; at width 375 → sheet; `artifactViewer="none"` → `onOpenArtifact` called, no panel; `resolveArtifact` rejects → panel shows "Couldn't load this artifact"; an artifact block inside a blocks reply → card; Revise → composer text set
  - Blast radius: existing GPTChat image rendering is unchanged (existing tests)
  - Test skills: terreno-frontend-tests

- [x] **T13** — Three built-in skills: studio, svg-templates, characters
  - Depends on: T7, T8
  - Files: ai/skills/artifact-studio/SKILL.md, ai/skills/svg-templates/SKILL.md, ai/skills/svg-templates/example-template.svg, ai/skills/characters/SKILL.md, ai/package.json (files), ai/src/service/builtInSkills.test.ts, ai/src/index.ts
  - Criteria: `@terreno/ai` exports `BUILT_IN_ARTIFACT_SKILL_DIRS`. Each skill names the T7 tools it uses. The svg-templates skill ships an example template that passes `parseSvgTemplate`. The published package includes `skills/`.
  - Seam: `seedBuiltInSkills` with the exported dirs
  - Interface: skill names `artifact-studio`, `svg-templates`, `characters`
  - Cases: seeding the exported dirs creates exactly those 3; every tool name mentioned in SKILL.md exists in the T7 tool set; the example template parses with no issues
  - Blast radius: none
  - Test skills: terreno-backend-tests

- [x] **T14** — Example backend on Nano Banana 3 with artifacts on; regenerate the SDK
  - Depends on: T7, T13
  - Files: example-backend/src/api/ai.ts, example-backend/src/server.ts, example-backend/src/api/ai.test.ts, example-frontend/store/apiSdk.ts, example-frontend/store/syncDbSdk.ts
  - Criteria: the example uses `gemini-nano-banana-3` as `imageGeneration.modelId` and the artifacts image model, and sets `artifacts.svgModel` to the chat Gemini model. It is **not** added to the chat model picker, because an image-output model turns off chat tools (`chatTurn.ts` `supportsTools`), which would hide the artifact tools (**superseded in review, D9:** it is in the picker). It enables `artifacts` and seeds the built-in skills. `bun run sdk` and `bun run sync-sdk` are both rerun.
  - Seam: example-backend HTTP (existing ai tests)
  - Cases: model picker list includes `gemini-nano-banana-3` (D9); `imageGeneration.modelId` is `gemini-nano-banana-3`; `POST /gpt/artifacts/generate` is mounted (no longer 404); the generated SDK exports `usePostGptArtifactsGenerateMutation` (or the generator's name for it) and the share/revise/render/versions hooks
  - Blast radius: none beyond the example; the `generate-graphic` dev script and skill keep Nano Banana 2.1 (X8)
  - Test skills: terreno-backend-tests, generate-sdk

- [x] **T15** — Example frontend: chat wiring and Studio tab
  - Depends on: T12, T14
  - Files: example-frontend/app/(tabs)/ai.tsx, example-frontend/app/(tabs)/studio.tsx, example-frontend/app/(tabs)/_layout.tsx, example-frontend/e2e/ai-artifacts.spec.ts, example-frontend/e2e/ai-artifacts-share.spec.ts, example-frontend/e2e/ai-artifacts-template.spec.ts, example-frontend/e2e/ai-artifacts-characters.spec.ts, example-frontend/e2e/ai-artifacts-workspace.spec.ts, example-frontend/store/apiClient.ts, example-frontend/e2e/helpers/mockGpt.ts, example-frontend/e2e/helpers/seedArtifacts.ts, docs/user-guide/ai/artifacts.md, docs/user-guide/ai/share-artifacts.md, docs/user-guide/ai/templates.md, docs/user-guide/ai/characters.md, docs/user-guide/ai/generate-images.md, docs/user-guide/README.md
  - Design: artifact-viewer.html (all three)
  - Criteria: the app gets a workspace picker in **Studio** and **AI** (**Personal** plus each org the user is an active member of, read through the existing organizations routes; see `docs/how-to/add-organizations.md`). The choice is kept with `useStoredState` and sent as `X-Organization-Id` on api client requests and the `/gpt/prompt` SSE `fetch`. The AI tab passes `resolveArtifact` and the share/revise handlers to GPTChat through the SDK hooks. A new **Studio** tab lists artifacts with **Images**, **Designs**, **Templates** and **Characters** filters, and opens each in `ArtifactViewer`. A template's viewer adds a **Render** form with one field per variable. It handles loading, empty ("No artifacts yet") and error states. E1–E4 pass. G1–G5 are written to the guide-entry bar.
  - Seam: browser (Playwright) plus `terreno-frontend-tests` for the screen
  - Cases: E1–E5 as in `## E2E tests`; picking **Personal** sends no `X-Organization-Id`; empty list → "No artifacts yet"; list request fails → error text with a **Retry** button
  - Blast radius: tab layout change → existing tab e2e (`ai-chat.spec.ts` navigation) must still pass
  - Test skills: terreno-frontend-tests, verify-ui-changes, accessibility-testing

- [x] **T16** — Docs: explanation, reference, how-to
  - Depends on: T7, T13
  - Files: docs/explanation/ai-artifacts.md, docs/reference/ai.md, docs/how-to/manage-artifacts-and-templates.md, docs/how-to/configure-gpt-skills-and-images.md, docs/explanation/ai-skills.md, docs/regression/ai.md
  - Criteria: the explanation covers the model, access roles, workspace and personal scope, the template format and character resolution. The reference lists the `artifacts` and `builtInSkills` options, every route with its status codes, the tool names and the content part. The how-to enables artifacts with Nano Banana 3 end to end. AI-new-1 and AI-new-2 are added to the regression suite with real IDs.
  - Cases: none (untestable: prose). The repo docs checks (`bun run lint`, docs link check) pass.
  - Test skills: none

- [x] **T17** — Widen the blocks SVG allow-list for data-URL images
  - Depends on: none
  - Files: blocks/src/svg.ts, blocks/src/svg.test.ts, ui/src/SvgFrame.tsx, ui/src/SvgFrame.test.tsx, ui/src/blocks/BlocksView.test.tsx, blocks/src/cli.test.ts, docs/reference/blocks.md, docs/explanation/agent-ui-blocks.md
  - Criteria: `svgMarkupIssues` accepts `<image>` whose `href` (or `xlink:href`) is a `data:image/png`, `data:image/jpeg` or `data:image/webp` base64 URL, within the existing SVG size limit. Every other `<image>` href (http(s), `data:image/svg+xml`, `data:text/html`, `javascript:`, relative paths) is still refused. `SvgFrame` draws such an SVG on web and native, and the `svg` block renders it. Docs explain the boundary: raster data only, never nested SVG, never a network fetch.
  - Seam: `svgMarkupIssues` (exported function); `svg` block in `BlocksView` (rendered component)
  - Interface: `svgMarkupIssues(svg: string): string[]` (unchanged signature; `[]` means allowed)
  - Cases:
    - `<svg><image href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10"/></svg>` → `[]`; same with `image/jpeg` and `image/webp` → `[]`; with `xlink:href` → `[]`
    - `href="https://example.com/a.png"` → one issue naming the href; `data:image/svg+xml;base64,...` → issue; `data:text/html,...` → issue; `javascript:alert(1)` → issue; `href="a.png"` → issue
    - `<image href="data:image/png;base64,..." onload="x()">` → issue for `onload`
    - SVG over the existing size limit because of a large data URL → the existing size issue
    - `BlocksView` with an `svg` block holding the PNG-data-URL SVG → renders the SvgFrame, no error placeholder
  - Blast radius: every surface that renders or validates `svg` blocks (GPTChat, BlocksView, the `terreno-blocks` CLI and MCP `terreno_validate_ui_blocks`, which share the validator) → the CLI validate test gets one allowed and one refused case
  - Test skills: terreno-frontend-tests, terreno-backend-tests

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q1 | Should a user with no access get 403 or 404 for a hidden artifact? | 403, the framework default | modelRouter returns 403 on object denial; ids are not guessable | 404 needs a custom read filter | T2 |
| Q2 | Are names unique per workspace (or per personal library) and kind, case-insensitively? | Yes; 409 `That name is already taken` | Characters and templates are looked up by name in prompts | Per-owner uniqueness makes `@Maya` ambiguous across members. The cost: a member can learn that a hidden artifact's name exists, but nothing else about it | T1, T2, T5 |
| Q4 | Max references per call (characters plus images)? | Keep 4, add a `maxReferences` option | Matches `generate_image` today | Raising it changes T5's limit cases | T5, T6 |
| Q5 | Does "pre-built skills" mean in-app GPT skills? | Yes: 3 seeded global GPT skills | The chat is the surface; coding-agent skills live in the terreno-skills repo | Coding-agent skills move to X2 as the deliverable | T8, T13 |
| Q7 | Default visibility for new org artifacts? | `workspace` (all members can view) | Matches "artifacts in a workspace" | `restricted` default hides new work until it's shared | T2 |
| Q8 | Where does the library UI go in the example app? | A new **Studio** tab | Templates and characters need a browse surface outside chat | Putting it inside the AI tab changes T15 only | T15 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Admin screens for artifacts (browse, reassign owner, purge) | Operators will need them | M | T2 |
| X2 | Coding-agent skills (terreno-skills repo) for driving artifacts via the `terreno` CLI or MCP | "pre-built skills" could also mean these | M | T7 |
| X3 | Nano Banana 3 layers, transparent PNG, 8K upscaling | New model features | M | T6 |
| X4 | Sync artifacts through syncdb for live updates and offline use | Other members' edits show up only on refetch | M | T2 |
| X5 | Public share links and hard-delete with GCS purge | Sharing outside the workspace | S | T2 |
| X8 | Move the `generate-graphic` dev script and skill to Nano Banana 3 | Found while switching the example | S | T14 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 (durable) | What is a workspace? | Organization by default; no-org (legacy) projects are allowed | Artifacts carry an optional `organizationId`; no-org artifacts are personal |
| D2 (durable) | Who can see and edit an artifact? | Full per-artifact access list | `visibility` + `access[{userId, role}]`; one `resolveArtifactRole` |
| D3 | Where should this live? | Inside `@terreno/ai` | No new package; `AiApp({artifacts})` option |
| D4 | How does the viewer sit in GPTChat? | Side panel (desktop), full-screen sheet (mobile) | T12 layout; `ArtifactViewer` also exported standalone |
| D5 (durable) | Templates with image or character slots can't pass the blocks SVG allow-list. Viewer-only, or widen the allow-list? | Widen the blocks allow-list | New T17: blocks accept PNG/JPEG/WebP data-URL `<image>`; T4 has no template-only allowance; every template works as an `svg` block |
| D6 | SVG output: native Nano Banana 3 with a text-model fallback, or text model only? | Native, text-model fallback | T6 as written (`artifacts.svgModel`) |
| D7 | Who can a personal (no-org) artifact be shared with? | Any registered user by email, one generic error | T2, T11 as written |
| D8 (build) | How does `AiApp` know orgs are on? | `artifacts.organizations: true` (default `false`) mounts the org middleware; off, the header is dropped. Found in T1: the middleware 404s any header when orgs are off, and `AiApp` can't read `TerrenoApp`'s setting | T2, T7 and T14 set the flag; an org app that forgets it files artifacts as personal. **Superseded in review (PR #1815):** the flag is gone; `areOrganizationsEnabled(req.app)` from `@terreno/api` says whether orgs are on |
| D9 (review) | Should Nano Banana 3 be in the example's chat model picker? | Yes, for direct image replies; the default stays a text model | T14's "not in the picker" criterion is dropped. Skills and artifact tools are off while an image-output model is picked; the docs say so |

## Sign-off

Status: Complete (PR #1815), approved 2026-12-10
Cut: 2 rounds, 23 findings: 23 fixed (round 1 F1 added a question, answered at sign-off as D5 and built as T17; round 2 F8 added X8), 0 moved, 0 rebutted
