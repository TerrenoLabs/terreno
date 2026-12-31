# @terreno/ai

AI service layer for Terreno backends: provider-agnostic chat via the Vercel AI SDK, request logging, GPT history, projects, file uploads, MCP tools, and built-in observability (prompt registry, traces, evaluators).

> `@terreno/ai` is provider-agnostic via the Vercel AI SDK (the `ai` package and its `@ai-sdk/*` providers). That is a model library, unrelated to Vercel hosting; on this page "Vercel" means the AI SDK unless it says hosting. To host on Vercel, see [Deploy to Vercel](../how-to/deploy-to-vercel.md).

## Table of Contents

- [Install](#install)
- [Commands](#commands)
- [Architecture](#architecture)
- [Key exports](#key-exports)
- [AIService](#aiservice)
- [Structured JSON output](#structured-json-output)
- [TemperaturePresets](#temperaturepresets)
- [Models](#models)
- [Route registrars](#route-registrars)
- [AiApp plugin](#aiapp-plugin)
- [Cost and abuse limits](#cost-and-abuse-limits)
- [Observability](#observability)
- [Durable agent harness](#durable-agent-harness)
- [FileStorageService](#filestorageservice)
- [MCPService](#mcpservice)
- [Gemini and Vertex helpers](#gemini-and-vertex-helpers)
- [Web search types](#web-search-types)
- [Integration example](#integration-example)
- [Environment variables](#environment-variables)
- [Conventions](#conventions)
- [Testing](#testing)

## Install

```bash
bun add @terreno/ai @terreno/api mongoose
```

Peer dependencies: `@terreno/api`, `mongoose` (^8.0.0). Consuming apps also install a Vercel AI SDK provider (e.g. `@ai-sdk/google`) for their chosen model.

## Commands

From the `@terreno/ai` package directory:

```bash
bun run compile    # Compile TypeScript
bun run dev        # Watch mode (tsc -w)
bun run test       # Run tests (with bunSetup preload)
bun run lint       # Lint code
bun run lint:fix   # Fix lint issues
```

## Architecture

```
src/
  index.ts                 # Public exports
  aiApp.ts                 # AiApp TerrenoPlugin
  aiAdminApp.ts            # AIAdminApp: AI Requests screen + global Skills admin model
  configuration.ts         # aiConfigurationSchema, configurationPromptGetter
  models/
    aiRequest.ts           # AI request logging model
    gptHistory.ts          # Conversation history model
    fileAttachment.ts      # Uploaded file metadata
    project.ts             # GPT project + memories
    gptSkill.ts            # Skills (SKILL.md format) with user and global scopes
  routes/
    gpt.ts                 # Streaming chat, remix, tools, ratings
    gptHistories.ts        # History CRUD, headless pendingAsks and turn actions
    aiRequestsExplorer.ts  # Admin request explorer
    files.ts               # File upload/signed URL/delete
    projects.ts            # Project CRUD + memories
    mcp.ts                 # MCP server status and tools
    skills.ts              # /gpt/skills CRUD + upload
  service/
    aiService.ts           # Provider-agnostic AI service
    asks.ts                # Ask tools, reserved ask_ names, paused-turn replay
    chatTurn.ts            # Chat turn runner behind /gpt/prompt (SSE sink) and turn (buffered JSON)
    fileStorage.ts         # GCS upload helper
    generateImageTool.ts   # Built-in generate_image chat tool
    skillPackage.ts        # Parse an uploaded SKILL.md or .zip skill package
    skills.ts              # Skill catalog, load_skill tool, /name activation
    getMCPTools.ts         # modelRouter MCP tools as Vercel AI SDK tools
    mcpService.ts          # MCP client connections
    parseAiJson.ts         # LLM JSON normalization/parsing
    prompts.ts             # System prompt constants
    gemini.ts              # Gemini Developer API model listing
    vertex.ts              # Vertex AI provider helpers
    webSearchTool.ts       # WebSearchProvider interface
  types/                   # Shared TypeScript types
```

## Key exports

- **Plugins:** `AiApp`, `ObservabilityApp`
- **Service:** `AIService`, `TemperaturePresets`, `FileStorageService`, `MCPService`,
  `getMCPTools`, `runBufferedChatTurn` (one chat turn to completion without HTTP: the same system
  prompt, tools, and block checks as `/gpt/histories/:id/turn`; takes `{body: {historyId, prompt},
  options, req}` where `req` carries `user` and `headers`)
- **Models:** `AIRequest`, `AIDataset`, `GptHistory`, `FileAttachment`, `GptSkill` (plus `setSkillFileStorage`), `Project` (lazy; prefer `getProjectModel()`)
- **Routes:** `addGptRoutes`, `addGptHistoryRoutes`, `addAiRequestsExplorerRoutes`, `addFileRoutes`, `addProjectRoutes`, `addMcpRoutes`, `addSkillRoutes`
- **Configuration:** `aiConfigurationSchema`, `configurationPromptGetter` ([Default system prompt](#default-system-prompt))
- **Skills and images:** `parseSkillPackage`, `parseSkillDirectory`, `seedBuiltInSkills`, `createGenerateImageTool`, `GENERATE_IMAGE_TOOL_NAME`, types `SkillPackage`, `SkillPackageFile`, `GptSkillDocument`, `GptSkillFile`, `GptSkillModel`, `GptSkillScope`, `GptSkillSource`, `ImageGenerationOptions`, `ImageStylePrompt`, `DefaultSystemPrompt` ([Skills in chat](#skills-in-chat), [Image generation](#image-generation))
- **Structured output:** `parseAiJson`, `normalizeLlmJsonTextForStructuredOutput`, re-exported `Output`, `jsonSchema`, `JSONValue`, `FlexibleSchema` from `ai`
- **Gemini / Vertex:** `listGeminiApiModels`, `normalizeGeminiModelId`, `GEMINI_API_BASE_URL`, `createVertexProvider`, `listEnabledVertexModels`, `verifyVertexModelsEnabled`, `assertVertexModelsEnabled`, `isVertexModelAllowed`, `normalizeVertexModelId`, `DEFAULT_VERTEX_LOCATION`
- **Prompts:** `COMPACT_SURFACE_SYSTEM_PROMPT`, `CONTENT_SUMMARY_PROMPT`, `DEFAULT_GPT_MEMORY`, `JSON_VALUE_SYSTEM_PROMPT`, `REMIX_PROMPT`, `TERRENO_ASKS_SYSTEM_PROMPT`, `TITLE_GENERATION_PROMPT`, `TRANSLATION_PROMPT`
- **Block host actions:** `scaleStepperHostAction`, `toggleChecklistHostAction`, `findAgentBlock`, types `HostAction`, `HostActionContext`, `HostActionResult` ([Host actions](#host-actions))
- **Asks:** `createAskTools({kinds, surface?})`, `TERRENO_ASKS_SYSTEM_PROMPT`, `COMPACT_SURFACE_SYSTEM_PROMPT`, types `AsksOptions`, `ApprovalAskInput`, `AskOrigin`, `GptHistoryPendingAsk`, `GptHistoryPromptAsk`, `GptHistoryAskStatus`, and `Ask`, `AskKind`, `AskResponse`, `AskValidationError`, `SimpleCard`, `SimpleCardButton` re-exported from `@terreno/blocks` ([Agent UI Asks](agent-ui-asks.md))
- **Web search:** `WebSearchProvider`, `WebSearchResult` types
- **Harness (subpath `@terreno/ai/harness`):** `Harness`, `defineTask`, `defineAgent`, `defineTool`, `defineExtension`, `section`, `hook`, `wrapTool`, `HarnessExtensionError`, `HARNESS_HOOK_KINDS`, `HarnessConversationHandle`, `HarnessConversationBusyError`, `HarnessConversationOwnedError`, `HARNESS_EVENT_TYPES`, `HARNESS_SUBMIT_DISPOSITIONS`, `HARNESS_WHEN_BUSY`, `HarnessModelCallError`, `HarnessSubagentError`, `isRetryableModelError`, `AGENT_TURN_TASK_NAME`, `AGENT_TOOL_TASK_NAME`, `HARNESS_AGENT_DEFAULT_MAX_STEPS`, `HARNESS_CONVERSATION_STATUSES`, `HARNESS_INTERRUPT_ACTIONS`, `HARNESS_MESSAGE_ROLES`, `HARNESS_MODEL_RETRY_DEFAULTS`, `InProcessRunner`, `HarnessCommitConflictError`, `HARNESS_RESOLVE_ACTIONS`, `HARNESS_RETRY_DEFAULTS`, `HARNESS_TASK_STATUSES`, `HARNESS_WAIT_KINDS`, `HARNESS_WAIT_POLICIES`, `HARNESS_WAIT_RESOLUTIONS`, `IN_PROCESS_RUNNER_ROLES`, `approvalGate`, `approvalTaskInput`, `HarnessApp`, `HarnessApprovalConflictError`, `HARNESS_APPROVAL_STATUSES`, `HARNESS_DEFAULT_APPROVERS` — see [AI harness reference](ai-harness.md)

## AIService

Provider-agnostic wrapper around a Vercel AI SDK `LanguageModel`. The consuming app supplies the model instance.

```typescript
import {AIService} from "@terreno/ai";
import {google} from "@ai-sdk/google";

const aiService = new AIService({
  model: google("gemini-3.8-flash"),
  defaultTemperature: 1.0,
});
```

### Constructor options

| Option | Description |
|--------|-------------|
| `model` | Vercel AI SDK `LanguageModel` instance (required) |
| `defaultTemperature` | Default temperature for text/stream calls (default: `TemperaturePresets.DEFAULT`) |

### Properties

| Property | Description |
|----------|-------------|
| `model` | Configured `LanguageModel` |
| `defaultTemperature` | Default temperature |
| `modelId` | Resolved model identifier string |

### Methods

| Method | Description |
|--------|-------------|
| `generateText(options)` | Non-streaming text generation; logs as `requestType: "general"` |
| `generateJsonValue(options)` | Any JSON value via `Output.json()`; logs as `"json_value"` |
| `generateJsonObject(options)` | Typed object from schema/Zod via `Output.object()`; logs as `"json_object"` |
| `generateBlocks(options)` | One block document via `Output.object(blocksJsonSchema)`, then `validateBlocks`. Temperature is always `TemperaturePresets.DETERMINISTIC` (0). Logs as `"ui_blocks"`. |
| `generateJsonArray(options)` | Typed array via `Output.array()`; logs as `"json_array"` |
| `generateTextStream(options)` | Async generator of text chunks; logs full response after stream completes |
| `generateRemix(options)` | Reword text using `REMIX_PROMPT` at `TemperaturePresets.BALANCED` |
| `generateSummary(options)` | Summarize text using `CONTENT_SUMMARY_PROMPT` at `TemperaturePresets.LOW` |
| `translateText(options)` | Translate text using `TRANSLATION_PROMPT` at `TemperaturePresets.LOW` |
| `buildMessages(prompts)` | Convert `GptHistoryPrompt[]` to Vercel AI SDK `ModelMessage[]`. Skips host tool-call/result rows and approval ask rows (`ask.origin: "approval"`). Keeps each answered or cancelled ask as an assistant tool call plus its tool result; consecutive ask calls share one assistant message. Skips asks still waiting for an answer. |
| `generateChatStream(options)` | Stream multi-turn chat with optional tools; logs prompt as joined message text |

All generation methods log to `AIRequest` via private `logRequest()`. Logging failures never throw.

## Structured JSON output

`generateBlocks({prompt, systemPrompt?, userId?, repair?})` asks for one block document:

- Uses `TERRENO_UI_BLOCKS_SYSTEM_PROMPT` when `systemPrompt` is omitted.
- Temperature is `TemperaturePresets.DETERMINISTIC` (0).
- Checks the object with `validateBlocks`. When `repair` is omitted or true, one retry appends the error list to the user prompt. `repair: false` skips that retry.
- A second validation failure throws `APIError` 422 (`title: "Block document failed validation"`, `meta.fields` keyed by error code) and stores `metadata.errorCodes` on the `AIRequest`. A model or network error throws 502 (`title: "Block generation failed"`) and is not repaired.

`generateJsonValue`, `generateJsonObject`, and `generateJsonArray`:

- Default to `TemperaturePresets.DETERMINISTIC` when `temperature` is omitted.
- Use `JSON_VALUE_SYSTEM_PROMPT` when `systemPrompt` is omitted.
- Run model text through `normalizeLlmJsonTextForStructuredOutput` before the Vercel AI SDK's `Output.*` parsing (strips fences, preamble, balanced JSON slice, trailing commas, smart-quote repair).
- On failure: `logger.error` records prompt, system prompt, raw model text, and error details; `AIRequest` stores `response` (raw text or sentinel), `error`, and `metadata` (`system`, `finishReason`, `errorStack`, `rawModelTextCaptured`).

Standalone helpers:

```typescript
import {parseAiJson, normalizeLlmJsonTextForStructuredOutput} from "@terreno/ai";

const result = parseAiJson<MyType>(rawLlmText);
if (result.success) {
  console.info(result.data);
}
```

Re-exported from `ai` for schema building: `Output`, `jsonSchema`, types `JSONValue`, `FlexibleSchema`.

## TemperaturePresets

```typescript
import {TemperaturePresets} from "@terreno/ai";

TemperaturePresets.DETERMINISTIC  // 0
TemperaturePresets.LOW            // 0.3
TemperaturePresets.BALANCED       // 0.7
TemperaturePresets.DEFAULT        // 1.0
TemperaturePresets.HIGH           // 1.5
TemperaturePresets.MAXIMUM        // 2.0
```

## Models

### AIRequest

Logs all AI calls for monitoring and admin explorer.

| Field | Type | Description |
|-------|------|-------------|
| `aiModel` | string | Model identifier (field name avoids Mongoose `model` conflict) |
| `prompt` | string | Input prompt |
| `requestType` | string | e.g. `general`, `remix`, `summarization`, `translation`, `json_value`, `json_object`, `json_array`, `ui_action`, `ui_blocks` |
| `response` | string? | Response text |
| `responseTime` | number? | Milliseconds |
| `tokensUsed` | number? | Total tokens |
| `userId` | ObjectId? | Requesting user |
| `error` | string? | Error message |
| `metadata` | Mixed? | Extra data (e.g. structured-output debug; `ask` and `nextAsk` for [asks](agent-ui-asks.md#stored-state)) |
| `parentRequestId` | ObjectId? | Parent in multi-agent workflow |
| `subRequestIds` | ObjectId[]? | Child request refs |
| `totalResponseTime` | number? | Combined sub-request time |
| `totalTokensUsed` | number? | Combined sub-request tokens |

**Statics:** `AIRequest.logRequest(params)`, `AIRequest.logMultiAgentRequest(params)`

**Plugins:** `createdUpdatedPlugin`, `isDeletedPlugin`, `findOneOrNone`, `findExactlyOne`

### GptHistory

Conversation history with multi-modal prompts. A synced collection: `/gpt/histories` streams each
user's histories to `@terreno/syncdb` clients (see [addGptHistoryRoutes](#addgpthistoryroutesrouter-options)).

| Field | Type | Description |
|-------|------|-------------|
| `_id` | ObjectId | Server-generated, or client-minted by a syncdb client using `idFormats: {"gpt/histories": "objectId"}` ([ids](#gpthistory-ids)) |
| `userId` | ObjectId | Owner (required) |
| `title` | string? | Auto-generated on the first chat turn's reply (`/gpt/prompt` or `turn`) when empty |
| `projectId` | ObjectId? | Optional project association |
| `prompts` | array | Messages: `text`, `type` (`user` \| `assistant` \| `system` \| `tool-call` \| `tool-result`), optional `content` parts, `model`, `rating`, tool fields (`toolCallId`, `toolName`, `args`, `result`), `ask: {kind, status}` on ask `tool-call` rows (`status`: `pending` \| `answered` \| `cancelled`), and on assistant replies `status` (`streaming` \| `complete` \| `error` \| `interrupted`) plus `streamId` and, on a reply the user asked to stop, `interruptRequested: true`. `text` is required unless `content` has parts or `status` is set; an image-only assistant response saves `text: ""` |
| `pendingAsk` | object? | The ask the conversation waits on: `toolCallId`, `kind`, `input`, `simple`, `promptIndex`, `responseMessages`, `created`, and for an approval ask `origin`, `approvalId`, `toolName`. `/gpt/histories` responses leave out `promptIndex` and `responseMessages`. Only a chat turn (`/gpt/prompt` or the `turn` action) sets and clears it; see [Agent UI Asks](agent-ui-asks.md#stored-state). |

Assistant replies from `/gpt/prompt` carry `streamId` and `status`: `streaming` while partial text is persisted, then `complete`, `error`, or `interrupted` (the user stopped it with [`interrupt`](#interrupting-a-reply); its partial `text` is kept). A paused ask's reply is `complete`, and `pendingAsk` is set beside it. `buildMessages` skips `streaming` replies and `error` or `interrupted` replies with no output, so the next turn's model sees an interrupted reply's partial text. Attachment `content` parts carry an optional `gcsKey` when the file was uploaded to durable storage.

**Virtual:** `ownerId` aliases `userId` for `Permissions.IsOwner`.

**Plugins:** `createdUpdatedPlugin`, `isDeletedPlugin`, `findOneOrNone`, `findExactlyOne`, `syncPlugin`. `syncPlugin` refuses `GptHistory.deleteMany`, `updateMany`, hard deletes, upserts, and query writes whose filter has no `_id`. Write one history at a time by `_id`; in tests, clear the collection with `GptHistory.collection.deleteMany({})`.

`AIDataset.historyId` is the history's ObjectId `_id`.

#### GptHistory ids

`GptHistory` keeps Mongoose's default ObjectId `_id`, so 57.x histories need no migration. The server makes the id for histories created by `/gpt/prompt` and REST. A syncdb client that creates histories through `useMutate("gpt/histories")` must mint ObjectIds: pass `idFormats: {"gpt/histories": "objectId"}` to `createSyncDb` (see [syncdb client-minted ObjectIds](syncdb.md#client-minted-objectids)). A non-hex id is rejected with an `invalid_id` validation nack. History ids reach clients as 24-character hex strings; `/gpt/prompt` and `/gpt/actions` answer 400 `historyId is not valid` for anything else.

### FileAttachment

Metadata for files stored in GCS.

| Field | Type | Description |
|-------|------|-------------|
| `userId` | ObjectId | Uploader |
| `filename` | string | Original filename |
| `gcsKey` | string | Unique GCS object key |
| `mimeType` | string | MIME type |
| `size` | number | Bytes |
| `url` | string | Public GCS URL |

**Virtual:** `ownerId` aliases `userId`.

### GptSkill

A skill in Anthropic's `SKILL.md` shape: a name, a one-line description, markdown instructions, and optional reference files. Collection `gptskills`. Registered on import of `@terreno/ai`.

| Field | Type | Description |
|-------|------|-------------|
| `name` | string | Required. `^[a-z0-9-]{1,64}$` |
| `description` | string | Required, 1–1024 characters. Listed in the chat's skill catalog |
| `instructions` | string | Required markdown, at most 50,000 characters. Returned by `load_skill` and `/name` |
| `files` | array | `{filename, mimeType, size, gcsKey}`. At most 20 files and 10 MB total. MIME types: `image/jpeg`, `image/png`, `image/gif`, `image/webp`, `application/pdf`, `text/plain`, `text/csv`, `application/json`, `text/markdown`. `gcsKey` never leaves the server |
| `scope` | `"user"` \| `"global"` | Required. `user` skills are visible to their owner; `global` skills to every user |
| `userId` | ObjectId? | Owner of a `user` skill (required then); unset on a `global` skill |
| `enabled` | boolean | Default `true`. A disabled skill is left out of the catalog, `load_skill`, and `/name` |
| `source` | `"builtIn"` \| `"admin"` \| `"user"` | Who made the skill. Defaults by scope (`global` → `admin`, `user` → `user`), also when reading rows saved before the field existed, so no backfill is needed. Only the [built-in seeder](#built-in-skills) writes `builtIn` |
| `builtInVersion` | string? | Frontmatter `version` of the built-in skill last seeded; unset for other skills |

**Plugins:** `createdUpdatedPlugin`, `isDeletedPlugin`. **Virtual:** `ownerId` aliases `userId`.

Rules enforced on the model, so `/gpt/skills` and the admin routes both get them:

- A skill saved with neither `scope` nor `userId` becomes `global` (the admin create path). A `global` skill never keeps a `userId`.
- A name is unique per (`scope`, `userId`) among non-deleted skills: 409 `Skill <name> already exists`. A `user` skill may not take a global skill's name: 409 `A global skill named <name> already exists`. A unique partial index on (`name`, `scope`, `userId`) backs the same-scope check against concurrent creates; the user-versus-global check has no index.
- A soft delete (through `doc.save()` or an `updateOne` / `updateMany` / `findOneAndUpdate` that sets `deleted: true`) removes the skill's files from storage. The model reads the storage service from `setSkillFileStorage(source)`, which `addSkillRoutes` calls at registration. A function source is called on each delete.

### Project

GPT project with persistent context and memories. Registered lazily: `getProjectModel()`
(or any use of the deprecated `Project` export) registers it.

| Field | Type | Description |
|-------|------|-------------|
| `userId` | ObjectId | Owner |
| `name` | string | Project name |
| `systemContext` | string | Prepended to every chat in this project |
| `memories` | array | `{text, category?, source: "user" \| "auto"}` entries |

**Virtual:** `ownerId` aliases `userId`.

## Route registrars

### addGptRoutes(router, options)

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/gpt/prompt` | POST | `IsAuthenticated` | SSE streaming chat turn; [body](#gptprompt-body) and [events](#sse-events) below |
| `/gpt/remix` | POST | `IsAuthenticated` | Non-streaming text remix; body: `{text}` |
| `/gpt/histories/:id/rating` | PATCH | `IsAuthenticated` | Rate a prompt; body: `{promptIndex, rating: "up" \| "down" \| null, comment?}`. Owner only (**403** otherwise). When the rated row has a `traceId` whose trace exists, also records the rating (and trimmed `comment`, ≤ 2000 chars) as `thumbs_up` feedback on that trace, so a `down` can queue review (`feedbackReview`). A missing trace never fails the rating |
| `/gpt/histories/:id/stream` | GET | `IsAuthenticated` (owner) | SSE resume of an in-flight reply; query: optional `streamId`, `offset` |
| `/gpt/tools` | GET | `IsAuthenticated` | List builtin + MCP tools (ask tools are not listed) |
| `/gpt/datasets/:id` | GET | owner (`IsOwner`; another user is 404) | Read a stored dataset. Mounted only when `uiBlocks` is on. Query: `grain` (`hour` \| `day` \| `week` \| `month`), `limit` (default 500, max 1000), `page`. Response `data`: `{columns, rows, rowCount, page, more}`. `grain` buckets the first date column in UTC. An offset is converted before `startOf`. A date with no zone is that UTC day. Null date cells are skipped. Number columns are summed. Without `page`, a series longer than `limit` is LTTB-downsampled and `more` is false. With `page`, rows are a page and `more` is true when another page remains. |
| `/gpt/actions` | POST | `IsAuthenticated` plus history owner (another user is 403) | Run a host callback. Mounted only when `uiBlocks` is on, on the `/gpt` path. Body: `{historyId, messageId, blockId, elementId, name, payload?}`. Unknown `name` is 404. A payload that fails the host schema is 400 with `meta.fields`. The handler has 10 seconds (`actionTimeoutMs` can set another cap) and then 504. Response `data`: `{text?, blocks?, replace?}`. An invalid `blocks` document is 500. Logged as `AIRequest` `requestType: "ui_action"` with an ids-only prompt and the response; an action with `logResponse: false` adds a numeric `payload.value` to the prompt and logs no response. |

Generated images (image-output models such as `gemini-3-pro-image`) arrive as SSE `image` events: `{image: {mimeType, url}}` with a base64 data URL. Each image is sent once, even when the model reports it both as a stream file part and in the final step content. Draft images a model returns while it reasons (Gemini tags them `thought: true` under the `google` or `vertex` provider metadata) are not sent or saved; the last draft is kept only when the reply has no final image. The saved assistant prompt stores one `image` content part per image and `text: ""` when there is no text. On later turns, `buildMessages` sends an image-only assistant prompt to the model as the text `[Generated image]`, because providers reject empty assistant turns.

AI resolution order: `x-ai-api-key` header + `createModelFn` → `createServerModelFn(modelId)` → configured `aiService`. When none resolves, `/gpt/prompt` streams a canned demo reply and `/gpt/remix` returns it. This happens whether or not `demoMode` is set.

#### Default system prompt

`defaultSystemPrompt` (on `addGptRoutes` and `AiApp`) is an app-wide system prompt for every chat turn, on `/gpt/prompt` and the headless `turn` action. It is a string, or a function `({req}) => string | undefined | Promise<string | undefined>` called once per turn with the signed-in `req.user`. The system prompt order is:

1. the default system prompt
2. the observability registry prompt (`systemPromptName`)
3. project context and memories
4. the request's `systemPrompt`
5. the `## Skills` catalog, when `skills` is on ([Skills in chat](#skills-in-chat))
6. one `## Active skill: <name>` section per leading `/name` in the prompt
7. the asks, blocks, and compact sections, when those options are on

The value is trimmed. An empty or whitespace-only value, or `undefined`, adds nothing. A function that throws is logged with `logger.warn` and the turn continues without it. An admin `promptName` override replaces layers 1–6, the default included. Image-output models receive the default too, but never the skill sections.

To let admins edit it, mount `aiConfigurationSchema` on the app's `configurationPlugin` model and read it per turn with `configurationPromptGetter`:

```typescript
import {AiApp, aiConfigurationSchema, configurationPromptGetter} from "@terreno/ai";
import {configurationPlugin} from "@terreno/api";
import mongoose, {Schema} from "mongoose";

const appConfigSchema = new Schema({ai: aiConfigurationSchema /* , ...other sections */});
appConfigSchema.plugin(configurationPlugin);
const AppConfig = mongoose.model("AppConfig", appConfigSchema);

new AiApp({aiService, defaultSystemPrompt: configurationPromptGetter(AppConfig, "ai.systemPrompt")});
```

`aiConfigurationSchema` (`_id: false`) has `systemPrompt` ("Default system prompt for every GPT chat") and `imageStylePrompt` ("Style guidance added to every generated image prompt"), both strings defaulting to `""`. `configurationPromptGetter(model, path)` returns a function that reads `model.getConfig(path)` on each turn and returns `undefined` for an empty value.

#### Skills in chat

`skills: true` (on `addGptRoutes` and `AiApp`) offers the caller's skills in every chat turn whose model can call tools (`/gpt/prompt` and the headless `turn` action). Off by default; with it off, the system prompt and tools are unchanged. An image-output model (an id containing `image` or `nano-banana`) gets no catalog and no tool. Why the design looks this way: [Skills and image generation](../explanation/ai-skills.md).

| Piece | Behavior |
|-------|----------|
| `## Skills` catalog | Appended after the request's `systemPrompt`. One line per skill: `- <name>: <description>`. Enabled, non-deleted skills only. Global skills first by name, then the caller's skills by `updated` descending, at most 50 lines. A user skill whose name a global skill uses is left out. With no visible skill there is no heading and no `load_skill` tool. |
| `load_skill` tool | Input `{name}`. Returns `{name, description, instructions, files: [{ref, filename, mimeType}]}` where `ref` is `skill:<name>/<filename>`, or `{error: "Unknown skill: <name>"}`. Resolves any visible skill, including one beyond the 50-line catalog. A global skill wins over the caller's skill of the same name. |
| `/name` | Up to 3 leading `/name` tokens in `prompt` (`/brand-voice /poster make…`) each add a `## Active skill: <name>` section with the instructions and a `Files:` line of refs. Resolved before the turn starts: an unknown name returns 400 `Unknown skill: <name>` and saves nothing. The stored prompt text is unchanged. |

A host tool (route, request, or MCP) named `load_skill` or `generate_image` is replaced by the built-in one, with a `logger.warn`.

#### Image generation

`imageGeneration` (on `addGptRoutes` and `AiApp`) adds the built-in `generate_image` tool to tool-capable turns. Off by default.

| Option | Type | Description |
|--------|------|-------------|
| `model` | `({req, modelId}) => LanguageModel \| undefined` | The image-output language model for this request (for example Nano Banana, `gemini-3-pro-image`). Called once per turn. `undefined` leaves the tool out of that turn. It is a `LanguageModel`, not an AI SDK `ImageModel`. |
| `modelId` | string | Passed to `model`. |
| `stylePrompt` | `string \| ({req}) => string \| undefined \| Promise<…>` | Put before every image prompt with a blank line between. Trimmed; empty adds nothing. A function that throws logs `logger.warn` and the image is made from the prompt alone. Use `configurationPromptGetter(AppConfig, "ai.imageStylePrompt")` to let admins edit it. |
| `maxCallsPerTurn` | number | Default 4. Every call counts, failed ones included. The limit is shared with the image-producing [artifact chat tools](#artifact-chat-tools). |

`generate_image` input is `{prompt: string (1–4000), references?: string[] (≤ 4)}`, validated at runtime with no extra keys allowed. An input outside that shape fails as an invalid tool call before any reference is downloaded or the image model is called. Each reference is one of:

- `skill:<name>/<filename>`: an image file of a skill the caller can see (own or global).
- `attachment:<gcsKey>`: an image `FileAttachment` the caller uploaded (or one this tool generated for them).

Both are read server-side with `fileStorageService.download`. The tool never fetches a URL; any other string, or a reference without storage configured, is `Unknown reference`.

The tool calls `generateText` on the model with one user message: the style prompt, a blank line, the prompt, then each reference as an image part. It keeps the first image in `result.files`.

| Result | When |
|--------|------|
| `{images: [{id, mimeType}]}` | An image was made. The model gets ids, never bytes. |
| `{error: "Unknown reference: <ref>"}` | A reference did not resolve. |
| `{error: "The image model returned no image"}` | `result.files` held no image. The turn continues. |
| `{error: "Image limit reached for this turn"}` | The call is over `maxCallsPerTurn`. |

Each image is sent as an SSE `{image: {mimeType, url}}` event and saved on the assistant reply as an `image` content part. With a `fileStorageService` that can upload, the image is stored under `generated/<userId>/…` with a `FileAttachment` owned by the chat user; the saved part carries `gcsKey`, the event `url` is a 1-hour signed URL, and the owner's history reads re-sign it (when `addGptHistoryRoutes` gets `chat` with that storage, as `AiApp` does). Without storage, `url` is a `data:` URL saved as is.

Pass `asks: true` (or `{kinds: ["choice"]}`) to let the model ask the user typed questions in the chat. Asks are off by default; with them off, tools, system prompt, and SSE events are unchanged. See [Agent UI Asks](agent-ui-asks.md).

Pass `uiBlocks: true` (or `{hostActions, html, imageHosts, repair, richBlocks, datasetTtlDays, datasetMaxRows}`) to require each assistant reply to be a block document. `html: true` allows `html` blocks and sanitizes them before they are stored; inline SVG inside them keeps the drawing allowlist (`SVG_ALLOWED_ELEMENTS` and `SVG_ALLOWED_ATTRIBUTES` from `@terreno/blocks`). `svg: true` offers the `svg` block in the prompt (default `false`, so a host on rich blocks does not send it to clients without `SvgFrame`); validation accepts `svg` blocks either way, and they are sanitized to the same allowlist before storage. `imageHosts` lists hostnames allowed on `https` image sources in `image`, `gallery`, and `list` blocks; Markdown images in `text` blocks and plain replies are not checked against it (see [Agent UI asks](../explanation/agent-ui-asks.md)). The client receives that document once, after missing action ids are filled, `repair: true` rewrites it, and html is sanitized, and before `{ask}`. `{replace: "text", text}` is sent only when text was already streamed and then changed. `datasetTtlDays` defaults to `0` (keep the dataset). `datasetMaxRows` defaults to 50,000. Off by default; with it off, the system prompt, SSE events, `/gpt/datasets`, and `/gpt/actions` are unchanged. When it is on, the system prompt gains `TERRENO_UI_BLOCKS_SYSTEM_PROMPT` (host callback names included when `hostActions` is set). After the final text, the route validates it and sends `{blocks: {ok, errors, warnings}}` before `{done}`. `hostActions` is the callback allowlist: a name outside it fails with `UNKNOWN_HOST_ACTION`. A stepper or checklist `callback.name` must also name an action whose `handles` is that block; a stepper that names any other registered action fails with `UNKNOWN_HOST_ACTION`. `{repair: true}` runs one repair call when validation fails and stores that reply. A document that is still invalid is stored with a `Block validation errors:` note so the next turn sees it. See [Validate a block document locally](../how-to/agent-ui-blocks.md).

`uiBlocks.richBlocks` defaults to `true`: the prompt offers the rich blocks, and `stepper` when a host action has `handles: "stepper"`. The `checklist` line names the `handles: "checklist"` actions as its callback, or, without one, tells the model to leave `callback` out so ticks stay local. This is a behaviour change on upgrade: every host with `uiBlocks` on gets the new blocks in its prompt. Set `richBlocks: false` while shipped clients (for example older native builds) cannot render them; the prompt is then the same as before rich blocks, even with a stepper action registered. The opt-out changes only what the model is told to write. Validation accepts the rich blocks either way.

#### Host actions

Each `uiBlocks.hostActions` entry is a `HostAction`:

| Field | Type | Description |
|-------|------|-------------|
| `handler` | `(context) => HostActionResult` | Gets `{blockId, elementId, history, messageId, payload, user}`. Returns `{text?, blocks?, replace?}`; `blocks` is a whole `{v: 1, blocks}` document |
| `payload` | Zod-like schema? | Checked with `safeParse` before the handler runs. A failure is 400 `Invalid payload` with `meta.fields` |
| `handles` | `"stepper"` \| `"checklist"`? | The interactive block this action serves. The prompt offers `stepper` only when some action has `handles: "stepper"`, and names those actions as its callbacks. Validation accepts a stepper or checklist only when its `callback.name` is such an action. |
| `logResponse` | boolean? | Default `true`. `false` keeps the returned document out of the `ui_action` log and adds a numeric `payload.value` to its ids-only prompt |

`scaleStepperHostAction` is an opt-in `stepper` action: `{handler, payload, handles: "stepper", logResponse: false}`. Register it under the name the agent writes in `callback.name`:

```typescript
addGptRoutes(router, {
  aiService,
  uiBlocks: {hostActions: {scaleStepper: scaleStepperHostAction}},
});
```

Its payload schema is `z.object({value: z.number()}).passthrough()`, so extra keys from the agent's `callback.payload` pass. The handler:

1. Loads the agent's stepper with `findAgentBlock` (below), not from the request.
2. Checks that `value` is within `min` and `max` and on the `step` grid from the agent's `value`. Otherwise 400 `Invalid stepper value`.
3. Returns `{replace: "block", blocks: {v: 1, blocks: [stepper]}}`. The stepper has the new `value`, and each item's `amount` is `amount × value / agent value`, rounded to its `decimals` (`round: up` rounds up). A stepper the agent wrote with `value: 0` keeps its amounts.

Steps 2 and 3 are `isStepperValueAllowed` and `scaleStepperBlock` from `@terreno/blocks`, so a client without a server (the demo playground) scales the same way. Scaling always starts from the stored original, so rounding does not drift tap after tap. The owner of a history can edit its stored prompts with `PATCH /gpt/histories/:id`, so an app whose numbers matter (prices, stock) registers its own `handles: "stepper"` action over its own data.

`toggleChecklistHostAction` is an opt-in `checklist` action: `{handler, payload, handles: "checklist", logResponse: false}`. Register it under the name the agent writes in `callback.name`; the prompt then tells the model to set a checklist's `callback` to that name:

```typescript
addGptRoutes(router, {
  aiService,
  uiBlocks: {hostActions: {toggleChecklist: toggleChecklistHostAction}},
});
```

Its payload schema is `z.object({itemId: z.string(), checked: z.boolean(), state: z.record(z.string(), z.boolean())}).passthrough()`, so extra keys from the agent's `callback.payload` pass. The handler:

1. Loads the agent's checklist with `findAgentBlock` (below), not from the request.
2. Checks that `itemId` and every `state` key are item ids of that checklist. Otherwise 400 `Unknown checklist item`.
3. Returns `{replace: "block", blocks: {v: 1, blocks: [checklist]}}`. Each item's `checked` is its `state` value; an item missing from `state` is unchecked (the client always sends every item). The ticked `itemId` always takes `checked`.

Steps 2 and 3 are `unknownChecklistItemIds` and `applyChecklistState` from `@terreno/blocks`. It saves nothing, and its `ui_action` log row holds only the ids (no `itemId`, `checked`, or `state`). An app that records progress registers its own `handles: "checklist"` action.

`findAgentBlock({history, messageId, blockId, type})` returns the block of `type` with id `blockId` that an assistant prompt holds, including inside `card` and `columns`. When `messageId` is `msg-<n>` it reads `history.prompts[n]` first (stored prompts have no ids). Otherwise, or when that prompt does not hold the block, it uses the only assistant prompt that does. Several matches throw 409 `Block is ambiguous`; none throws 404 `Block not found`.

With asks on, a host tool with the AI SDK's `needsApproval: true` runs only after the user approves it: the turn pauses on a server-made `confirm` ask. `asks.approvals` sets that ask's input per tool name, as `(input) => ConfirmAskInput` (`ApprovalAskInput`); without an entry, the ask is "Allow &lt;toolName&gt;?" with the tool's description. With asks off, such a tool never runs. See [Approval asks](agent-ui-asks.md#approval-asks).

With `asks` on, pass the same options to `addGptHistoryRoutes` as `chat` to add the non-streaming [headless endpoints](#addgpthistoryroutesrouter-options) for clients that do not read server-sent events.

#### `/gpt/prompt` body

| Field | Type | Description |
|-------|------|-------------|
| `prompt` | string | The user's message. Required unless `askResponse` is sent. |
| `historyId` | string? | Continue this conversation; omit to start one. Required with `askResponse`. |
| `askResponse` | object? | The answer to the pending ask: `{toolCallId, action, content?, reason?}`. Read only when `asks` is on. Send it instead of `prompt`, without `attachments`. See [Answer an ask](agent-ui-asks.md#answer-an-ask). |
| `surface` | `"full"` \| `"compact"`? | Where the user reads and answers. Default `"full"`. `"compact"` is a watch or another small screen: the model gets only button-sized asks and is asked for replies of at most two short sentences. Any other value returns 400. See [Compact surface](agent-ui-asks.md#compact-surface). |
| `systemPrompt` | string? | System prompt for this turn; the default system prompt, the registry `systemPromptName` prompt, and project context are prepended |
| `attachments` | array? | `{type: "image" \| "file", url, mimeType, filename?}` items added to the user message |
| `model` | string? | Model id passed to `createModelFn` or `createServerModelFn` |
| `projectId` | string? | Project whose context and memories are prepended to the system prompt; saved on a history that has none |
| `interrupt` | boolean? | Stop the reply this conversation is still streaming before running this prompt. See [Interrupting a reply](#interrupting-a-reply). Ignored when no reply is streaming. |

#### SSE events

`/gpt/prompt` streams `data: <json>` lines, one event object per line. `{askResolved}` is sent when an answer is stored, before the model runs. `{started}` is sent when the model produces its first part and the reply row is saved, before any text from that part. On a prompt that is not answering an ask, `{started}` is first. `{ask}` and `{done}` come last. With `uiBlocks` on, `{text}` is the finished document and comes before `{ask}`.

| Event | Shape | When |
|-------|-------|------|
| `{started}` | `{started: true, historyId, streamId}` | Sent when the model produces its first part and the reply row is saved. A reload can resume this `streamId`. It comes before text from that part. A model that fails before any part sends no `{started}`. The demo reply does not send it. |
| `{askResolved}` | `{askResolved: {toolCallId, action}}` | The turn answered the pending ask, or cancelled it because a new `prompt` arrived. Asks only. |
| `{text}` | `{text: string}` | A step's text, sent when the step ends. Text from a step that calls a tool is dropped, unless that text parses as a block document and the turn has no other text. A trailing JSON `"action"` blob is stripped. With `uiBlocks` on, this is the final document: sent once, after id-fill, repair, and sanitizing, and before `{ask}`. |
| `{toolCall}` | `{toolCall: {toolCallId, toolName, args}}` | The model called a host tool (route, request, or MCP). Never sent for ask tools. |
| `{file}` | `{file: {filename, mimeType, url}}` | A host tool result had a `fileData` data URL. Sent before its `{toolResult}`. `filename` defaults to `document` and `mimeType` to `application/octet-stream`. |
| `{toolResult}` | `{toolResult: {toolCallId, toolName, result}}` | A host tool returned. `fileData` is removed from `result`. For a tool whose approval was denied, `result` is `{approved: false, reason}`. Never sent for ask tools. |
| `{image}` | `{image: {mimeType, url}}` | The model generated an image; `url` is a `data:` URL. Each data URL is sent once. |
| `{artifact}` | `{artifact: {artifactId, versionId, name, kind, displayUrl?}}` | An [artifact chat tool](#artifact-chat-tools) made or changed an artifact. `displayUrl` is a one-hour signed URL, never stored. Artifacts only. |
| `{ask}` | `{ask: {toolCallId, kind, input, simple, origin?, toolName?}, historyId}` | The turn paused on an ask. Sent after the turn is saved. `historyId` is the conversation that waits on the ask, so a new chat's ask can be answered before `{done}`. An [approval ask](agent-ui-asks.md#approval-asks) adds `origin: "approval"` and the host `toolName`. Asks only. |
| `{error}` | `{error: string}` | The model stream reported an error, or the turn failed after the stream started. `{done}` still follows. |
| `{interrupted}` | `{interrupted: true}` | Another prompt with `interrupt: true` stopped this turn. `{done}` follows; no `{error}` is sent. |
| `{replace}` | `{replace: "text", text}` | The assistant document after the server changed text the client already has: a missing actions `id` was filled in, `repair: true` rewrote the document, or `uiBlocks.html` sanitized it. Sent before `{blocks}`. With `uiBlocks` on, the first send is `{text}` of that finished document, so `{replace}` is not sent for it. |
| `{blocks}` | `{blocks: {ok, errors, warnings}}` | The final assistant text checked as a block document. Sent after the text and before `{done}`, only when `uiBlocks` is on and the turn produced text. |
| `{done}` | `{done: true, historyId?, title?, pendingAsk?}` | Last event of every turn that started streaming, also after `{error}`. `historyId` is missing only in the demo response and when a failed new chat could not be saved. `title` is set once the conversation has one. `pendingAsk: {toolCallId}` when the turn waits on an ask. |

When a turn fails after the stream starts, before the model's first chunk or partway through, the stream sends `{error}` then `{done}` with `historyId`. The turn keeps what the client already saw: the user's message, host tool rows, and any partial assistant text, saved with `status: "error"`. An empty placeholder is removed. An ask the failed stream had started is dropped. When the model call after an answer fails before the client gets any text, tool result, or ask, the answer is undone: the stream is `{askResolved}`, `{error}`, `{done, pendingAsk}`, the ask is pending again, and the same answer can be sent again. When it fails later, the stream is `{askResolved}`, `{error}`, `{done}` and the answer is kept: the ask stays answered and sending it again returns 409. Send a new `prompt` to continue. See [Agent UI Asks](agent-ui-asks.md#answer-an-ask).

Errors raised before the stream starts return JSON `{status, title, detail, fields?}` instead: 400 for an invalid body, 403 for another user's history, 404 for an unknown `historyId`, 409 for an answer to an ask that is not pending, and 500 otherwise. A `prompt` never gets 409: when another request resolved the ask it meant to cancel, it goes ahead as a normal message. [Agent UI Asks error responses](agent-ui-asks.md#error-responses) lists the ask cases.

#### Attachments

Each `attachments` item is `{type: "image" | "file", url, mimeType, filename?}`. The `url` must be `http(s):` or `data:`. Client-only URLs (`blob:`, `file:`, `content:`, `ph:`) return `400` before streaming starts, because neither the model provider nor a later page load can read them. Upload the file with `POST /files/upload` first, or send it as a `data:` URL.

When `fileStorageService` is set, `data:` attachments are uploaded with `FileStorageService.upload`. The saved user prompt then stores the storage `url` plus `gcsKey`, not the base64 payload. The model still receives the original data for that turn. On later turns, a part whose `gcsKey` names a live `FileAttachment` owned by the conversation's owner is sent to the model as a 1-hour signed URL; any other part keeps its stored `url` and is not signed. A custom `fileStorageService` whose `upload` does not create `FileAttachment` records therefore gets no signed URLs on later turns. A failed upload returns `502 Attachment upload failed`. Without storage, attachments are saved as sent.

`fileUploadsEnabled` turns uploads off without removing storage. Pass `false`, or a function that returns `false`, and any prompt that includes attachments returns `403 File uploads are disabled` before streaming. Omit it, or pass `true`, to leave uploads enabled. The example app wires this to the `file-uploads` feature flag.

#### Stream events and resume

`/gpt/prompt` saves the user turn and a `status: "streaming"` assistant placeholder when the model produces its first part. Waiting until then lets two turns on one history both load it before either writes. While the reply streams, partial text is persisted about every second (`streamPersistIntervalMs`), plus a heartbeat every 10 seconds; each tick also checks whether the reply was [interrupted](#interrupting-a-reply). A text reply replaces that placeholder in place with `status: "complete"`. On failure, partial text is kept with `status: "error"`; an empty placeholder is removed.

| Event | Sent by | Meaning |
|-------|---------|---------|
| `{historyId, started: true, streamId}` | prompt | The reply row is saved and resumable; before any text from the model's first part |
| `{historyId, resumed: true, streamId?}` | resume | First event; `streamId` is absent when nothing is streaming |
| `{text}` | both | Text delta |
| `{replace: true, text}` | resume | Authoritative whole reply: sent first when the client provides `offset`, and whenever persisted text was rewritten (for example, a step became a tool call) |
| `{image: {mimeType, url}}` | both | Generated image |
| `{file}`, `{toolCall}`, `{toolResult}` | prompt | File and tool events |
| `{error}` | both | Error; resume sends it when the reply ended as `error` or went stale |
| `{interrupted: true}` | both | The user stopped the reply; `{done}` follows |
| `{done: true, historyId, title?}` | both | Reply finished |

`GET /gpt/histories/:id/stream` re-attaches after a reload or remount. Pass `offset` as the number of characters the client already shows, usually the stored placeholder `text`. The endpoint polls the stored history (`streamResumePollIntervalMs`, default 500 ms), so it works across server instances. A `streaming` reply with no update for `streamStaleAfterMs` (default 60 s) is marked `error`. Without `streamId` it follows the reply still streaming or, when the latest reply was stopped, that `interrupted` reply: it sends the stored text, then `{interrupted: true}` and `{done}`, with no `{error}`. A follower whose reply is interrupted while it watches ends the same way. Once the reply is saved, its generated images and artifacts are sent as `{image}` and `{artifact}` events before `{done}`; a resumed `{artifact}` has no `displayUrl`.

#### Interrupting a reply

A client lets the user send a message while a reply streams ("Send now") by posting it with
`interrupt: true`. Before the new turn loads the history, the server stops the reply the
conversation is still streaming:

1. It sets `interruptRequested: true` on the streaming reply row (403 for another user's
   history, like any prompt).
2. A turn running on the same server instance is aborted at once, even before its reply row is
   saved, and even while it is still loading the history or uploading attachments: its
   `AbortSignal` reaches the model call and each host tool's `execute` options. A turn on an
   existing conversation counts as running from the moment its own interrupt (if any) is done; a
   new conversation's first turn counts once it has an id. A turn
   on another instance checks its reply row on every persist tick (`streamPersistIntervalMs`,
   default 1 second), also while a tool runs and no text arrives, and aborts itself when the
   row has `interruptRequested` or is no longer `streaming`. Its partial-text writes only touch a
   reply that is still open, so they never overwrite an interrupted reply. The same holds for the
   write that finishes the reply: a stop requested after the model finished but before the reply
   was saved still saves it as `interrupted`, not `complete`.
3. The stopped turn saves the text it had streamed with `status: "interrupted"`, gives every
   host tool call it left without a result a tool-result row
   `{cancelled: true, reason: "interrupted"}`, logs its `AIRequest` with
   `metadata.interrupted: true`, and ends its stream `{interrupted: true}`, `{done}`.
4. The new prompt waits until the reply is no longer `streaming`, up to `interruptWaitMs`
   (default 10 seconds). After that it saves the reply as `interrupted` itself, logs a warning,
   and goes on. A turn stopped during setup that outlasts this wait (a slow upload) saves nothing
   once the new turn has written, so its rows never land after the new turn's. Its user message and reply land after the interrupted rows, and its model sees
   the partial reply.

`interrupt` with no streaming reply (it already finished) is ignored, so a client can send it
without checking first. A host tool that already changed data when it was aborted is still
recorded as cancelled: the model may repeat it on the next turn.

Upgrade note: `interrupted` is a new `status` value on synced `gpt/histories` rows. Clients
built before it treat any status other than `streaming` as a finished reply, so the server can
ship first.

### addGptHistoryRoutes(router, options?)

CRUD at `/gpt/histories` via `modelRouter`:

| Operation | Permission |
|-----------|------------|
| Create, List | `IsAuthenticated` |
| Read, Update, Delete | `IsOwner` |

Registered with the three-argument `modelRouter("/gpt/histories", GptHistory, {sync: {scope: {type: "owner", field: "userId"}}})`, so `SyncApp` serves the histories as the sync collection `gpt/histories` on each user's stream `gpt/histories|owner:{userId}`. A client reads them with `useQuery("gpt/histories")` and renames or deletes them with `useMutate("gpt/histories")`; sync payloads go through the same response handler as REST, so they also leave out `pendingAsk.promptIndex` and `pendingAsk.responseMessages`. Register `SyncApp` (and `RealtimeApp` for live deltas) in the app. REST CRUD stays for clients that do not sync. Every history route takes the String `_id`.

Query filtered by `userId`; sort `-updated`; query fields `userId`, `projectId`. Create sets `userId` to the caller, so `{}` is a valid create body even when the app validates request bodies. Create and update bodies drop `pendingAsk` (including dotted `pendingAsk.*` paths), so only a chat turn writes it; the OpenAPI spec marks it `readOnly` on create and update. Create and update bodies also drop any `gcsKey` on `prompts[].content[]` parts (including dotted `prompts.N.content.M.gcsKey` paths) that the history does not already store, so a client can send stored prompts back but cannot add an attachment key.

Pass `chat`, the options given to `addGptRoutes`, to add two headless actions for clients that do not read server-sent events, such as a watch app. Both exist only when `chat` turns `asks` on: without `chat`, or with `asks` off, neither action exists, so a host that never turned asks on gets no new endpoints. `AiApp` adds them when its `asks` option is set.

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/gpt/histories/pendingAsks` | GET | `IsAuthenticated` | The caller's pending asks with their simple cards, newest first |
| `/gpt/histories/:id/turn` | POST | `IsOwner`; admins who do not own the history get 403 | Runs one chat turn to completion with the `chat` options and returns it as JSON. Body: one of `{prompt}`, `{askResponse}`, or `{toolCallId, buttonId}`, plus `surface`. The turn finishes and saves even if the client disconnects. |

Bodies, results, and errors: [Headless endpoints](agent-ui-asks.md#headless-endpoints).

### addProjectRoutes(router, options?)

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/gpt/projects/:id/memories` | POST | `IsAuthenticated` (owner) | Add memory; body: `{text, category?}` |
| `/gpt/projects/:id/memories/:memoryId` | DELETE | `IsAuthenticated` (owner) | Remove memory |
| `/gpt/projects` | CRUD | Create/List: `IsAuthenticated`; Read/Update/Delete: `IsOwner` | Standard modelRouter |

### addFileRoutes(router, options)

Requires `fileStorageService` and `gcsBucket` (registered by `AiApp` when both are set).
`fileStorageService` may also be a function that returns the current service or `undefined`.
Use it when storage is configured at runtime: the routes stay mounted and documented in
`/openapi.json`, and answer `503 File storage is not configured` while it returns `undefined`.

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/files/upload` | POST | `IsAuthenticated` | Multipart upload (`file` field); allowed MIME: images, PDF, plain text, CSV, JSON. Capped at `maxFileSize` (default 10 MB). Returns `403` when `fileUploadsEnabled` is off. Returns `{data: {id, filename, gcsKey, mimeType, size, url}}`; send `id` as the `fileId` of a [`files` ask](agent-ui-asks.md#files) answer. |
| `/files/*gcsKey` | GET | `IsAuthenticated` (owner) | Returns `{data: {url}}`, a signed read URL (1 hour), for the caller's own upload. Another user's file returns 404, the same as a missing one, so keys cannot be probed; admins get no exception. |
| `/files/*gcsKey` | DELETE | `IsAuthenticated` (owner) | Soft-delete attachment and remove from GCS. 404 for a missing file, 403 for another user's. |

`*gcsKey` is the full key with its slashes, such as `uploads/<userId>/<ms>-<name>`.

### addSkillRoutes(router, options?)

`modelRouter` over [`GptSkill`](#gptskill) at `/gpt/skills`, with `audit: true` (rows land when `AuditApp` is registered). Options: `fileStorageService` (needed for packages with files and for file cleanup on delete; a service, or a function returning the current one so GCS configured at runtime applies, as with `addFileRoutes`) and `openApiOptions`. `AiApp` calls it when `skills` is on, passing its storage only when both `fileStorageService` and `gcsBucket` are set.

| Endpoint | Method | Who | Result |
|----------|--------|-----|--------|
| `/gpt/skills` | GET | authenticated | The caller's user skills plus every global skill, sorted by name. Fields: `_id, name, description, scope, enabled, files[{filename, mimeType, size}], created, updated`. Never `instructions`. Query fields: `name`, `scope`, `enabled`. |
| `/gpt/skills/:id` | GET | owner, or anyone for a global skill | Adds `instructions`. Another user's skill is 403. |
| `/gpt/skills` | POST | authenticated | `{name, description, instructions, scope?}`. Saved as the caller's `user` skill. `scope: "global"` needs an admin: otherwise 403 `Only admins can create global skills`. |
| `/gpt/skills/:id` | PATCH | owner, or admin for a global skill | Only `name`, `description`, `instructions`, `enabled` are applied. |
| `/gpt/skills/:id` | DELETE | owner, or admin for a global skill | Soft delete; the skill's files are removed from storage. |
| `/gpt/skills/upload` | POST | authenticated | Multipart `file` (`.md` or `.zip`, at most 10 MB, else 413 `A skill package may be at most 10 MB`) and optional `scope`. No file is 400 `No file provided`. 201 with the skill (list fields plus `instructions`, and `userId` for a user skill); the OpenAPI spec documents that shape. |

Upload rules (`parseSkillPackage({buffer, filename})`, exported):

- The file must end in `.md` or `.zip`, else 400 `Upload a SKILL.md file or a .zip skill package`.
- `SKILL.md` needs YAML frontmatter with `name` and `description`; the body is `instructions`. Otherwise 400 `SKILL.md frontmatter needs name and description`. In a zip it may be at most 1 MB (`SKILL.md may be at most 1 MB`). The body may be at most 50,000 characters (`SKILL_MAX_INSTRUCTIONS_LENGTH`), else 400 `SKILL.md instructions may be at most 50000 characters`.
- A `.zip` holds `SKILL.md` at its root or inside one top-level folder, plus up to 20 files beside it (subfolders allowed) totaling at most 10 MB. Allowed extensions: `png`, `jpg`, `jpeg`, `gif`, `webp`, `pdf`, `txt`, `csv`, `json`, `md`. Hidden files and `__MACOSX/` are skipped. 400s: `The skill package is not a valid zip file`, `No SKILL.md found in the package`, `Files must sit in the SKILL.md folder: <path>`, `Unsupported file type: <name>`, `Invalid file path: <path>` (`..`, absolute, or backslash), `A skill can hold at most 20 files`, `A skill's files may total at most 10 MB`.
- A package with files and no storage is 400 `File storage is not configured`.
- Files are stored with `FileStorageService.storeObject` under `skills/<skillId>/<uploaderId>/`. They get no `FileAttachment`, so `/files` cannot list, read, or delete them: only deleting the skill removes them. The create is atomic: if any upload or the save fails, uploaded keys are deleted and nothing is saved (500 `Could not store the skill's files` for a storage failure).
- Any other file type, scripts included, is rejected with 400 `Unsupported file type: <name>`. Nothing in a package is ever run.

#### Built-in skills

`AiApp({builtInSkills: [dir, ...]})` seeds skill folders shipped with the app as global skills when the plugin registers. Seeding runs in the background (`register` is synchronous); a failure is logged with `logger.error` and the app keeps running. Files are stored only when `AiApp` has both `fileStorageService` and `gcsBucket`.

`BUILT_IN_ARTIFACT_SKILL_DIRS` (exported from `@terreno/ai`) lists the folders of the three artifact skills, `artifact-studio`, `svg-templates`, and `characters`: `AiApp({builtInSkills: BUILT_IN_ARTIFACT_SKILL_DIRS})`. Spread it into your own list to add app skills.

Call the seeder yourself with `seedBuiltInSkills({dirs, fileStorageService?})` → `{created, updated, unchanged, skipped}` (skill names in `dirs` order). Each folder holds a `SKILL.md` whose frontmatter has `name`, `description`, and `version`, plus reference files under the same rules as a `.zip` upload (read with the exported `parseSkillDirectory({dir})`).

- Every folder is parsed and checked first. A bad folder (no frontmatter, no `name`, no `version`, a disallowed file, two folders with one name, files without storage) throws an error naming the folder, and nothing is written.
- No global skill with that name: created with `scope: "global"`, `source: "builtIn"`, `builtInVersion`.
- A built-in skill with the same `builtInVersion`: unchanged.
- A built-in skill with another version: description, instructions, and files are replaced (old files deleted from storage). `enabled` is kept, so an admin-disabled skill stays disabled. An admin edit to a built-in skill is allowed and lasts until the next version bump.
- A global skill with that name that is not built-in (an admin made it): skipped, left unchanged, and a warning is logged.
- A built-in skill an admin deleted (soft delete) is never recreated, whatever its version: skipped. Deleting is the strongest way to turn a built-in skill off.
- A built-in skill whose folder is no longer listed is left alone.

`AIAdminApp` (from `@terreno/ai/admin`) contributes `GptSkill` to the admin panel as **AI → Skills** at `/gpt/skills`: `adminFilter` limits it to `scope: "global"`, and `scope`, `userId`, and `files` are hidden, so an admin create saves a global skill and admins never see users' personal skills. With RBAC `accessControl` on `AdminApp`, the model's resource is `adminGptSkill`; declare it (`adminGptSkill: ADMIN_MODEL_ACCESS`) or the model is hidden.

### addArtifactRoutes(router, options)

The artifact library at `/gpt/artifacts`: named artifacts of four kinds, kept as immutable versions in GCS. Why it is built this way: [AI artifacts](../explanation/ai-artifacts.md). Setup with Nano Banana 3: [Manage artifacts and templates](../how-to/manage-artifacts-and-templates.md). `AiApp` calls it when `artifacts` is set and both `fileStorageService` and `gcsBucket` are present; without `artifacts` the routes are not mounted (404). Options: `artifacts` (`{maxGenerationsPerHour?, maxReferences?, svgModel?}`), `fileStorageService` (a `FileStorageService` or a getter, like `addFileRoutes`: with a getter the routes stay mounted and in OpenAPI, and every route answers 503 `File storage is not configured` while it returns `undefined`; a body that fails validation is still 400, and PATCH, DELETE, and share check storage before changing anything), `imageGeneration` (the image model; `generate` is 503 `Image generation is not configured` without it), and `openApiOptions`. Every route needs a signed-in user (401). The path runs `orgContextMiddleware({required: false})`: when the app has organizations on (`areOrganizationsEnabled(req.app)` from `@terreno/api`), an `X-Organization-Id` header puts the artifact in that org; otherwise the header is ignored and the artifact is personal.

#### Roles

`resolveArtifactRole({user, artifact})` (exported from `ai/src/service/artifactAccess.ts`) gives every caller one role. Every artifact route and the list filter use it.

| Role | Who gets it | Can |
|------|-------------|-----|
| `owner` | The creator; a superadmin (`admin: true`); an active org admin of the artifact's org | Everything, including share and delete |
| `editor` | An `access` entry with `role: "editor"` | Read, rename, edit the description |
| `viewer` | An `access` entry with `role: "viewer"`; an active member of the artifact's org when `visibility: "workspace"` | Read |
| `none` | Everyone else (an org admin has no special role on a personal artifact) | Nothing: 403 |

An access entry wins over workspace visibility, so a listed editor stays an editor. With an org context, a new artifact gets that `organizationId` and `visibility: "workspace"`. Without one it is personal and `restricted`.

| Endpoint | Method | Who | Result |
|----------|--------|-----|--------|
| `/gpt/artifacts/generate` | POST | authenticated | Strict body `{name (1-120), kind, prompt? (1-4000), description?, format?, characters?, svg?, appearance?, templateId?, values?}`. See [Artifact kinds](#artifact-kinds). 201 `{_id, name, kind, description?, ownerId, organizationId, visibility, access: [], appearance?, variables?, sourceTemplateId?, values?, currentVersion: {_id, version: 1, mimeType, displayUrl, prompt, model, svg?, characterIds?, sourceTemplateId?}}`. Errors: 400 (body or kind rules, `Unknown character`, `Too many references`, `Template SVG is not allowed`, `The template could not be rendered`); 403 `Not allowed to use this template`; 404 `Template not found`; 409 `That name is already taken`; 429 `Generation limit reached, try again later`; 502 (`Image generation failed`, `The image model returned no image`, `The image model returned no SVG`, `The model returned SVG that isn't allowed`); 503 `Image generation is not configured`; 500 `Could not store the artifact`. |
| `/gpt/artifacts` | GET | authenticated | Artifacts whose role is not `none`, same shape, newest first. With an org context, only that org's artifacts that are workspace-visible, owned by the caller, or list the caller (an org admin sees all of them). Without one, only personal artifacts the caller owns or is listed on. Query field: `kind`. |
| `/gpt/artifacts/:id` | GET | viewer | Same shape. `access` is `[{userId, email, role}]`. Role `none` is 403; unknown or deleted is 404. |
| `/gpt/artifacts/:id` | PATCH | editor | `name` and `description` only. Any other field (including `access` and `visibility`) is 400 `Field can't be updated`. |
| `/gpt/artifacts/:id` | DELETE | owner | Soft delete; frees the name. |
| `/gpt/artifacts/:id/share` | POST | owner | Strict body `{visibility?: "workspace" \| "restricted", access: [{email, role: "viewer" \| "editor"}]}`. Replaces the whole access list (`[]` clears it). 200 with the artifact, including `access: [{userId, email, role}]`. 400 `Couldn't share with that email`; 403 for anyone but the owner or an org admin. |
| `/gpt/artifacts/:id/render` | POST | viewer of the template | Strict body `{name (1-120), values?: Record<string, string>, description?}`. Templates only (400 `Only templates can be rendered`). Renders with no model call into a new `design` in the caller's current scope (name uniqueness applies), with `sourceTemplateId` and `values`. A bad or missing value is 400 `The template could not be rendered` with the issues in `detail`; an unreadable character name is 400 `Unknown character: <value>`; a template with no SVG is 409 `The template has no SVG`; 409 `That name is already taken`; role `none` is 403. 201 with the design. |
| `/gpt/artifacts/:id/revise` | POST | editor | Strict body `{prompt (1-4000), appearance? (1-2000)}`. `appearance` is for characters only (400 `appearance is only for characters`): it guides the new picture and replaces the saved text when the version goes live; omitted, the saved text stays. Every kind: `image` and PNG `design` send the current image as a reference; `character` makes a new reference image with the previous one as a reference and its `appearance`; SVG `design` and `template` send the current SVG text to the [SVG path](#svg-output) and store the edited SVG. A revised template whose SVG has template issues (such as an undeclared variable) is 400 `Template SVG is not allowed`, and the current version stays. Counts toward `maxGenerationsPerHour` (429 before the model call). 201 with the artifact, `currentVersion.version` incremented. The new version becomes current only after its bytes are stored under `artifacts/<id>/v<n>.<ext>`; 502 `The image model returned no image` (or `Image generation failed`) stores nothing and leaves the current version unchanged. Version numbers are claimed through the unique `{artifactId, version}` index, so concurrent revisions get distinct numbers (409 `Another revision is in progress, try again` after repeated collisions). An artifact with nothing to revise is 409 (`The artifact has no version to revise`, `... no image to revise`, `... no SVG to revise`). A viewer is 403. |
| `/gpt/artifacts/:id/versions` | GET | viewer | `{data: [{_id, version, mimeType, displayUrl, prompt, model, createdBy, created}]}`, newest first, each with its own one-hour signed `displayUrl`. Role `none` is 403; unknown is 404. |

Status codes: 401 no token; 403 role too low (object-level); 404 unknown id; 400 bad body; 403 `Not a member of this organization` for an `X-Organization-Id` the caller doesn't belong to (org middleware).

Sharing looks up each email, ignoring case. Every email must belong to a registered user, and on an org artifact to an active member of that org. Any failure is the same 400 `Couldn't share with that email`, so the response never reveals which emails are registered. A personal artifact can be shared with any registered user.

- Names are unique per scope (the org, or the owner's personal library) and kind, ignoring case: 409 `That name is already taken`. This applies to artifacts the caller cannot see too; the 409 body holds only the title, never the other artifact's id or owner. A partial unique index on `{kind, name, scopeKey}` (collation strength 2, `deleted: false`) backs the check.
- Bytes are stored with `FileStorageService.storeObject` under `artifacts/<artifactId>/v<n>.<ext>`. SVG is stored as `.svg` with `contentDisposition: "attachment"` (so the bucket never serves it inline) and also on the version as `svg` text. `displayUrl` is a one-hour signed URL made per response, never stored. When signing fails (for example, credentials that cannot sign), raster files are inlined as `data:` URLs, newest first in a version list, up to 8 MB of files per response; the rest have no `displayUrl`. SVG versions carry `svg` instead.
- `artifacts.maxGenerationsPerHour` (default 60) caps each user's paid model calls in the last hour: generate, revise, and each `svgModel` fallback call (versions record `modelCalls`; renders and provided SVG record 0). Past it, 429 `Generation limit reached, try again later` before the model is called.
- A model reply with no image is 502 `The image model returned no image`, and the artifact is removed.
- Models: `Artifact` (collection `artifacts`; `access: [{userId, role}]`, indexes `{organizationId, visibility}` and `{"access.userId"}` back the list filter; `appearance` for characters, `variables` for templates, `sourceTemplateId` and `values` for rendered designs) and `ArtifactVersion` (collection `artifactversions`; the model id is stored as `aiModel`; `svg`, `characterIds`, `sourceTemplateId`, and `modelCalls`).

#### Artifact kinds

| Kind | `generate` | Output |
| --- | --- | --- |
| `image` | `prompt`, optional `characters` | PNG from the image model |
| `design` | `prompt` with optional `format: "png" \| "svg"` and `characters`; or `templateId` + `values` (rendered like `render`, no model call) | PNG, or SVG with `format: "svg"` |
| `template` | `svg` (stored as given, no model call), or `prompt` (drawn as SVG by the model) | SVG with declared variables; the response carries `variables` |
| `character` | `prompt` + `appearance` (required) | A PNG reference image; `appearance` is stored |

Fields that don't fit the kind are 400 (`svg is only for templates`, `appearance is only for characters`, `format is only for designs`, `templateId is only for designs`, `Characters can only be added to images and designs`); a model kind without `prompt` is 400 `A prompt is required`; a character without `appearance` is 400 `A character needs an appearance`.

**Characters.** Image and design generation add each named character (`characters: ["Maya"]` and `@Maya` / `@"Two Words"` in the prompt) through `resolveCharacters`: its current reference image goes to the model, its appearance is added to the prompt, and the version records `characterIds`. Only characters the caller can read in the current scope resolve; any other name is 400 `Unknown character: <name>`. Characters plus explicit references are capped by `artifacts.maxReferences` (default 4): 400 `Too many references (max 4)`. In `render`, a `character` variable's value is a character name resolved on the server the same way, and its reference bytes fill the `<image>` as a data URL. A value that isn't a readable character name, including a `data:` URL, is 400 `Unknown character: <value>`. `image` variables take PNG, JPEG, or WebP data URLs.

**Templates.** Rendering wraps text values too long for their place into `<tspan>` lines and shrinks them to half size at most ([how](../explanation/ai-artifacts.md#templates-are-svg-with-declared-variables)). A model-drawn template has its undeclared `{{name}}` and `data-var` slots declared for it; one with no slots is 502 `The template has nothing to fill in`. Given `svg` must pass `parseSvgTemplate` (declared variables plus the `@terreno/blocks` allow-list); otherwise 400 `Template SVG is not allowed` with the issues in `detail` and nothing saved.

#### Artifact chat tools

When `AiApp` mounts the artifact routes (`artifacts` with `fileStorageService` and `gcsBucket`), it passes `artifacts` to the chat too (`GptRouteOptions.artifacts`), and tool-capable turns get five built-in tools. They call the same service functions and `resolveArtifactRole` checks as the routes, so tools and routes agree. When the app has organizations on, `/gpt/prompt` and `POST /gpt/histories/:id/turn` run `orgContextMiddleware({required: false})`, so `X-Organization-Id` puts the turn, and every tool call in it, in that workspace (D8); otherwise the header is ignored and the tools work on personal artifacts.

| Tool | Input | Result |
|------|-------|--------|
| `list_artifacts` | `{kind?, query?}` | `{artifacts: [{_id, name, kind, description, appearance?, version}]}`: artifacts the caller can read in the current workspace (the list filter of `GET /gpt/artifacts`), newest first, at most 50. `query` matches names, ignoring case. |
| `create_artifact` | The `generate` body without `appearance`; `kind` is `image`, `design`, or `template` | `{artifact: {_id, name, kind, version}}` |
| `revise_artifact` | `{artifactId, prompt, appearance?}` | Same. A character needs `appearance`, the whole text after the change; without it nothing is drawn and the result is `{error, appearance, nextStep}` with the saved text to edit. Other kinds ignore it. A viewer gets `{error: "You can't edit <name>"}`; no role is `{error: "Artifact not found"}`. |
| `render_template` | `{templateId, name, values?, description?}` | Same. No image model call. The caller must be a viewer of the template (`{error: "Template not found"}` otherwise). |
| `create_character` | `{name, prompt, appearance, description?}` | Same, with `kind: "character"`. |

- A failed call returns `{error: string}` (the route's error title, such as `That name is already taken`), plus `detail` when the route gives reasons, and never fails the turn. A template that could not be drawn, or has no variables, also returns `nextStep`, which tells the model to write the SVG and call `create_artifact` again. Template SVG the chat model writes is tidied and gets its undeclared slots declared before it is stored.
- `create_artifact` (unless it stores given `svg` or renders `templateId`), `revise_artifact`, and `create_character` count toward `imageGeneration.maxCallsPerTurn` together with `generate_image`. Past it: `{error: "Image limit reached for this turn"}`. `artifacts.maxGenerationsPerHour` applies as on the routes.
- Each artifact made or changed sends one SSE `{artifact: {artifactId, versionId, name, kind, displayUrl?}}` event and adds an `artifact` content part `{type: "artifact", artifactId, versionId, name, kind}` to the assistant reply. The part holds no URL; clients sign one through `GET /gpt/artifacts/:id`. History reads return the part. Tool results hold no URL either.
- The system prompt gains `ARTIFACT_TOOLS_SYSTEM_PROMPT`. With `uiBlocks` on, it also gains `ARTIFACT_BLOCKS_SYSTEM_PROMPT`, and the blocks prompt is built with `blocksPromptSection({artifacts: true})`, so the model can show an artifact with an `artifact` block.

#### SVG output

`format: "svg"`, model-drawn templates, and SVG revisions ask the image model for SVG (an `image/svg+xml` file, or SVG in its text). The request shape lives in one helper (`svgOutputRequest`), because the Nano Banana 3 parameter for SVG output is not confirmed (D6). When the image model returns no SVG, `artifacts.svgModel` (a text `LanguageModel`, such as Gemini Flash) is called once and the first `<svg>...</svg>` in its reply is used. Without `svgModel`, that is 502 `The image model returned no SVG`. Every SVG version (native, fallback, template, render, revise) passes the `@terreno/blocks` allow-list before storage: model SVG is first tidied (XML prolog, comments, filters, and editor metadata are removed; `style` attributes and simple `tag` and `.class` rules in `<style>` become presentation attributes; other CSS, `class`, and inert attributes are dropped). Model SVG that still fails, such as a `<script>`, event handler, or outside link, is 502 `The model returned SVG that isn't allowed` with the reasons in `detail` and `meta.issues`, and no version is saved.

### addMcpRoutes(router, options)

Requires `mcpService` (registered by `AiApp` when set).

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/mcp/servers` | GET | `IsAuthenticated` + admin | Server connection status |
| `/mcp/tools` | GET | `IsAuthenticated` | Available MCP tools |
| `/mcp/servers/:name/reconnect` | POST | `IsAuthenticated` + admin | Reconnect one server |

### addAiRequestsExplorerRoutes(router, options?)

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/aiRequestsExplorer` | GET | `IsAuthenticated` + `user.admin` | Paginated AI request log; filters: `requestType`, `model`, `startDate`, `endDate` |

## AiApp plugin

`AiApp` registers all AI routes in one `TerrenoPlugin`:

```typescript
import {AiApp, AIService, FileStorageService, MCPService} from "@terreno/ai";
import {google} from "@ai-sdk/google";

const aiService = new AIService({model: google("gemini-3.8-flash")});

new AiApp({
  aiService,
  fileStorageService: new FileStorageService({bucketName: "my-bucket"}),
  gcsBucket: "my-bucket",
  mcpService: new MCPService([{name: "tools", transport: {type: "sse", url: "..."}}]),
  tools: myToolDefinitions,
  demoMode: false,
  createModelFn: (apiKey, modelId) => google(modelId ?? "gemini-3.8-flash", {apiKey}),
  openApiOptions: options,
}).register(app);
```

| Option | Description |
|--------|-------------|
| `aiService` | Pre-configured server-wide AI service |
| `asks` | Let the model ask the user typed questions in chat: `true` or `{approvals, kinds, maxFileSizeBytes}`. `approvals` sets the [approval ask](agent-ui-asks.md#approval-asks) for host tools with `needsApproval`. Passed to `addGptRoutes`, and adds the headless `pendingAsks` and `turn` actions to `/gpt/histories`; see [Agent UI Asks](agent-ui-asks.md). `maxFileSizeBytes` also caps `/files/upload`. |
| `createModelFn` | Build model from per-request `x-ai-api-key` |
| `createServerModelFn` | Server-side model factory (e.g. Vertex ADC) without per-request key |
| `defaultSystemPrompt` | App-wide default system prompt, put first in every chat turn. A string, or `({req}) => string \| undefined` (sync or async), such as `configurationPromptGetter(AppConfig, "ai.systemPrompt")`. See [Default system prompt](#default-system-prompt) |
| `demoMode` | Not read. The routes send a canned demo reply whenever no AI service resolves |
| `fileStorageService` + `gcsBucket` | Enable file upload routes, durable `/gpt/prompt` attachments, and `files` ask answers that name uploads by `fileId` |
| `fileUploadsEnabled` | `false` or a function returning `false` rejects uploads and chat attachments with `403`. Omit to leave uploads enabled |
| `mcpService` | Enable MCP routes and tool discovery in chat |
| `tools` | Static Vercel AI SDK tool definitions for chat |
| `toolChoice` | `"auto"` \| `"none"` \| `"required"` (default `"auto"` when tools present) |
| `maxSteps` | Max tool-calling steps (default 5) |
| `titleModelId` | Cheaper model for conversation title generation |
| `systemPromptName` | Observability prompt registry name used as the default system prompt. Its body is prepended to the request's system prompt, and the trace records the version. Skipped when no `ObservabilityApp` is registered, the label has no version, or an admin request selects `promptName` |
| `systemPromptLabel` | Registry label read for `systemPromptName` (default `production`) |
| `openApiOptions` | Passed to route OpenAPI builders. Defaults to the OpenAPI instance `TerrenoApp` passes to `register` |
| `projects` | Default `true`. `false` skips the `/gpt/projects` routes, so `AiApp` never registers the `Project` model |
| `builtInSkills` | Skill folder paths seeded as global built-in skills on register ([Built-in skills](#built-in-skills)). Runs in the background; failures are logged |
| `skills` | `true` mounts [`/gpt/skills`](#addskillroutesrouter-options) and offers skills in chat ([Skills in chat](#skills-in-chat)). Default off |
| `imageGeneration` | `{model, modelId, stylePrompt?, maxCallsPerTurn?}` adds the built-in `generate_image` tool ([Image generation](#image-generation)). Default off |
| `artifacts` | `{maxGenerationsPerHour?, maxReferences?, svgModel?}` mounts the [`/gpt/artifacts`](#addartifactroutesrouter-options) library. Needs `fileStorageService`, `gcsBucket`, and `imageGeneration`. Default off |

## Cost and abuse limits

`@terreno/ai` sets no per-user limit on concurrent turns, tokens, or spend for `/gpt/prompt`
or the headless turn action (`POST /gpt/histories/:id/turn`). Any signed-in user can start as
many turns as the host lets through, and each one calls the model with the app's server-side
key unless the request brings its own `x-ai-api-key`.

A reply keeps running after the client disconnects. This is by design: `/gpt/prompt` saves the
reply as a `streaming` prompt so a reload can resume it through `GET /gpt/histories/:id/stream`,
and the turn action finishes and saves the turn whether or not the client waits. Closing the tab
does not stop the model call or its cost.

Before exposing AI routes to users, do both:

1. Enable HTTP rate limiting on `TerrenoApp`. It is off unless you pass `rateLimit`. AI routes
   fall in the `api` bucket, which counts requests, not tokens:

   ```typescript
   new TerrenoApp({
     userModel: User,
     rateLimit: {
       store: "redis", // "memory" (default) | "redis" | "mongo"; use a shared store with more than one instance
       trustProxy: 1, // behind a load balancer such as Cloud Run
       limits: {
         windowMs: 15 * 60 * 1000, // default 15 minutes
         apiMax: 600, // default; lower it to bound chat turns per user or IP
         authMax: 20, // default
       },
     },
   });
   ```

   For a tighter limit on chat alone, add `createRouteRateLimitMiddleware({name, max, windowMs,
   store, keyBy})` from `@terreno/api` in front of the AI routes. See
   [Rate limiting](../how-to/rate-limiting.md).
2. Set a budget, quota, or spend alert with the model provider (for example a Google Cloud
   budget alert and Vertex AI or Gemini API quotas), so a runaway caller or bug is caught by the
   provider even when the app's own limits are loose.

Image calls are the expensive ones. `imageGeneration.maxCallsPerTurn` (default 4) caps
`generate_image` and the image-producing artifact tools together in one turn, and
`artifacts.maxGenerationsPerHour` (default 60) caps each user's paid artifact model calls per
rolling hour (429). No limit covers a whole organization: many members can still add up, so the
provider budget in step 2 matters most for artifacts.

## Observability

In-app prompt versions, nested traces, evaluators, datasets, experiments, review queue, and in-app feedback. Operator loop: [Develop an AI feature](../how-to/ai-feature-development.md). Register plugins: [Observe LLM calls](../how-to/observe-llm-calls.md). Why two planes: [AI observability](../explanation/ai-observability.md). Locked design: [implementation plan](../implementationPlans/ai-observability.md).

Register `ObservabilityApp` with at least a local plugin. Construction throws if `experiments.primary !== datasets.primary`, if `reviewQueue` is not `local`, or if a control primary has no matching plugin. Defaults for all four primaries are `local`. Construction also registers the app as the process singleton (`getObservabilityApp()`) through the dependency-free observability registry, so routes do not import the plugin class that registers them. Call `resetObservabilityApp()` in tests. `createLocalObservabilityPlugin()` registers the local Mongo models (`ObsPrompt`, `ObsPromptVersion`, `ObsPromptLabel`, `ObsTrace`, `ObsSpan`, `ObsScore`) on the default connection.

The example backend always registers `createLocalObservabilityPlugin()` and passes the
validated `AI_OBS_PRICE_MAP_JSON` object as `priceMap`. `bun run backend:seed` idempotently
creates `examples/example-summarize` with production on v1 and an experimental v2, installs
`correctness-human` and `schema-assert`, and creates a two-item proofread `example-gold`
dataset bound to the prompt input schema. The same seed creates `examples/chat-safety-screen`
(production v1 scores the new message alone; v2 reads earlier turns), `examples/chat-safety-judge`,
the `chat-safety-agreement` llm-judge, and the 12-item proofread synthetic dataset
`chat-safety-synthetic`. Each row is one new message plus earlier turns from a two-person chat,
labeled for 988 vs care-team routing, toxicity, a privacy leak, and a dismissive reply.
Admin → Scripts → `seedChatSafetyDataset`, or `bun run script seedChatSafetyDataset --wet` from
`example-backend`, loads that set into an already-running database. `SEED_DEFAULTS=true` loads
it on boot outside deployed (`NODE_ENV=production`) processes, which ignore the flag. Invalid price JSON or negative/non-numeric prices
fail startup with `AI_OBS_PRICE_MAP_JSON` in the error.

`POST /ai/example-summarize` (example backend) runs that seeded prompt with
`promptLabel: "production"`, `userId`, and `sessionId` from `x-ai-session-id`. It uses the
server `AIService` when configured, otherwise a request-scoped service built from
`x-ai-api-key`, otherwise the scripted demo model (`createDemoAgentService`), so the loop runs
with no provider key. It mints a trace id with `createTraceId()` and responds
`{data: {output, traceId}}`; the client sends feedback for that `traceId`. The example frontend
calls it from **Todos → Summarize**.

### Local observability models

| Model | Role |
| --- | --- |
| `ObsPrompt` | Named prompt (`name` unique) with `folder` and `tags[]`. A `/` in `folder` or `name` is a nested folder in the admin list; the last name segment is the prompt |
| `ObsPromptVersion` | Immutable `vN` body, `variables[]`, schemas, `sensitive` (default false), `config` |
| `ObsPromptLabel` | Movable labels; unique `(promptId, label)` |
| `ObsTrace` | Root trace: user, session, status, `errorSummary`, `sensitive`, `prompts[]`, `scope`, `tags[]`, usage, `environment`, `metadata` |
| `ObsSpan` | Nested span with `kind`, `status`, optional `error`, offsets, usage, `environment`, `metadata`, `modelParameters` |
| `ObsScore` | Scores on a trace/span; many per trace, **no unique index** |
| `ObsEvaluator` | Evaluator: `type` (`human` \| `llm-judge` \| `json-assert`), `target`, `dimensions[]`, `runModes`, `instructions`, `judgePromptName` (judge), `assertion` (json-assert), `confidenceAlertBelow` (default 0.7) |
| `ObsReviewItem` | Review queue item: status, evaluator, reason, scores, comment, optional `batchId` and `datasetItemId`. `traceId` is optional: unset when reviewers judge a dataset item that has no source trace |
| `ObsReviewBatch` | Review batch: `name`, human question-set `evaluatorId`, `traceIds[]`, optional `promptName` and `description`; dataset batches add `datasetId` and `questionsFingerprint` |
| `ObsJudgeRun` | One LLM judge's answers for every item in a batch: `batchId`, `evaluatorId`, `modelId`, `results[]` (`traceId?`, `datasetItemId?`, `scores`, `confidence`, `error`) |
| `ObsDataset` | Named dataset with optional `inputSchemaPromptName` and `expectedOutputSchema` |
| `ObsDatasetItem` | Item with `input`, `expectedOutput`, `origin`, `proofread`, `tags`, `outcomeClass`, `sourceTraceId`, `metadata`, and `humanAnswers` (keyed by question-set evaluator id: `{fingerprint, scores, reviewItemId, userId?, answeredAt}`) |
| `ObsExperiment` | `kind: "prompt"` (default) compares 2–3 prompt versions with thresholds; `kind: "judge"` compares 2–3 judge prompt versions by agreement with human answers (`questionSetId`, `judgeEvaluatorId`, `targetAgreement`, `questionsFingerprint`) |
| `ObsExperimentItem` | Per dataset row: outputs per version, evaluator score maps, gate failure flags; judge experiments add `humanScores` |

`POST /ai/observability/traces/review` requires a `human` `ObsEvaluator`. Its
`dimensions[]` render as reviewer score fields and `instructions` render above the review form.
Each dimension may set `question`, which the review screen shows instead of the key. Yes/no
questions render as a segmented **Yes** / **No** control in a fixed left column, with the
question on the right. On web, `Y` / `N` answer the highlighted question as soon as the item
opens, `Enter` submits, and `S` skips.
Automatic evaluator types return **400** instead of entering the human queue. Submitting a review
requires every dimension marked `required`; omitted optional dimensions do not create empty score
rows. The local score store remains the fallback when no external score sink is configured.

`AIService` generate methods:

| Option | Default | Behavior |
| --- | --- | --- |
| `promptName` | unset | Resolve `PromptRegistry.get({name, label})` **before** the model call, even when `skipTrace` is true |
| `promptLabel` | `"production"` | Label used with `promptName` |
| `skipTrace` | `false` | Skip `TraceSink.export` only; prompt resolve and `AIRequest` still run |
| `sensitive` | inherited | Explicit value wins; otherwise the resolved prompt version's `sensitive` |
| `sessionId` / `userId` | unset | Copied onto the exported trace |
| `traceId` | generated | Id the trace is stored under. Mint it with `createTraceId()` (24-hex ObjectId string) before the call so the route can return it to the client for feedback. Anything else is **400** `traceId must be an object id`, before the model is called. A second trace with the same id is dropped and logged as a sink failure |
| `priceMap` | app `priceMap` | Per-call override; `costUsd` is omitted when the model is unpriced |

Missing registry, missing prompt, or missing label throws `APIError` 400 and does not call the model. Sink `export` failures are logged and never fail generate.

**GPT tool spans:** `/gpt/prompt` collects streamed `tool-call` / `tool-result` events into `TOOL` child spans (name = tool name, input = args, output = cleaned result with large `fileData` stripped). When any tool span is present, `AIService.recordGenerate` exports one trace with a `CHAIN` root plus `TOOL` children linked by `parentSpanId`. Ordinary `generateText` / JSON helpers without `childSpans` still emit a single `LLM` root span.

`ObservabilityApp.exportTrace(trace)` fans out to every `TraceSink` (best-effort) and returns the first persisted `{id}` from sinks that support it (for example `LocalTraceSink`). `TraceSink.export` may return `TraceExportResult` (`{id?: string}`) or `void`; `MemoryTraceSink` remains in-memory only.

When `prompts.primary` is `local`, `ObservabilityApp.register` mounts admin-only prompt routes at `/ai/observability`. Pass `aiService` on `ObservabilityApp` for playground runs and the multi-stage trace smoke endpoint. Apps that let an admin supply a per-request provider key may instead set `requestAiServiceFactory`; both the playground and the multi-stage smoke endpoint read the key from `x-ai-api-key`, while a configured server `aiService` remains preferred. `GET /ai/observability/status` is always mounted so admin chrome can read plugin ids, capabilities, primaries, `localOn`, and `playgroundAi.source` (`server` \| `request-key` \| `unavailable`). Admin UIs use that field to distinguish “save a provider key” from true backend misconfiguration.

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/ai/observability/status` | Admin chrome. `{plugins, primaries, localOn, playgroundAi}` — drives the status chip (**Local observability on** / **off**), hides Review when `localOn` is false, and tells the prompt playground whether AI comes from `ObservabilityApp.aiService` (`server`), per-request `x-ai-api-key` via `requestAiServiceFactory` (`request-key`), or is not configured (`unavailable`) |

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/ai/observability/prompts` | List. Query `folder` (exact string; the admin list nests `/` itself), `search`, `include=usage7d` (7-day calls/cost). Each row includes `tags`. `production` is `"—"` until a production label exists. The admin list filters those tags in the browser |
| POST | `/ai/observability/prompts` | Create prompt in a folder as immutable v1 (`latest` label) |
| GET | `/ai/observability/prompts/:name` | Prompt + versions + labels. Each version includes `inputSchema`, `outputSchema`, and `outputFieldNotes` when set, so judge schema checks can see required dimensions such as `helpfulness` |
| POST | `/ai/observability/prompts/:name/versions` | Create `vN+1`; never mutates an existing version |
| POST | `/ai/observability/prompts/:name/labels` | Move `production` or `staging`; `outgoingVersion` is the previous pointer |
| POST | `/ai/observability/prompts/:name/playground` | Compile `{{var}}` + one `AIService` call; returns compiled messages, output, latency, tokens, cost; creates no version. Uses `ObservabilityApp.aiService`, or `requestAiServiceFactory({apiKey, modelId})` when the server service is absent (`apiKey` comes from `x-ai-api-key`) |

`PromptRegistry.get({name, label})` (default label `production`) reads the labelled local version. `createLocalObservabilityPlugin()` wires `LocalPromptStore` as that registry and local `TraceSink` / `ScoreSink`.

Prompt references: a `system` or `template` may contain `{{> <name>}}`, with an optional `label=<label>` (default `production`) or `version=<n>`, not both: `{{> base-rules}}`, `{{> base-rules label=staging}}`, `{{> base-rules version=3}}`. `PromptRegistry.get` returns `body` with every reference resolved (nested up to 5 levels) and `includes`: one `{includedBy, label?, name, version}` per referenced version. The trace records `prompts: [<called prompt>, ...includes]`; harness prompt refs record `includes` the same way. Every reference must resolve when it is saved: create, version, and label routes return 400 `Invalid prompt reference` for a malformed tag, an unknown prompt or version, or a label the referenced prompt does not have yet, 400 `Prompt reference cycle` when the save or label move would close a cycle (a new version counts as `latest`), and 400 `Prompt references nested too deeply` when it would nest any prompt that includes it past 5 levels. Prompt detail returns the stored, unresolved text, plus `usedBy`: `{items, limit, total}` for other prompts whose saved `system` or `template` contains `{{> this name}}`. Each item has `folder`, `name`, and the `versions` that include the tag. `items` is capped at 20, the same bound as trace and experiment relationships. The prompt editor's **Insert prompt reference** button opens a modal that lists other prompts and appends `{{> name}}` (the production label) to the template, or to the system prompt on a chat prompt. See [Share instructions across prompts](../how-to/observe-llm-calls.md#share-instructions-across-prompts).

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/ai/observability/traces` | Admin list. Query `from`, `to`, `prompt` (one name, or a list such as `prompt[0]=a&prompt[1]=b` to match any; `promptVersion` needs exactly one), `status`, `userId`, `sessionId`, `scope`, `tag` (one tag the trace carries, e.g. `model:glm-5.3`), `hasScore`, `sensitive`, `flaggedForDataset`, `thumbs` (`up`/`down`: a live end-user `thumbs_up` score in that direction), `signal` (one of `FEEDBACK_SIGNALS`: a live `user-signal` score of that name), `hasComment` (`true`/`false`: a live `user-feedback` score with a non-empty comment), `sort`, `page`, `limit`. Score filters ignore soft-deleted (cleared) scores and combine with each other and every other filter; an invalid `thumbs`, `signal`, or `hasComment` is **400**. `sort` is one of `startedAt`, `name`, `status`, `tokens`, `cost`, `latency`, `spans`, `scores`, with a leading `-` for descending; default `-startedAt` (newest first). Sorting runs in a Mongo aggregation before skip/limit, so it holds across pages: latency is `endedAt - startedAt`, tokens is `usage.inputTokens + usage.outputTokens`, cost is `usage.costUsd`, and traces missing those values list last in both directions; spans and scores sort by row counts. An unknown key is **400**. Body is `{data, page, limit, more, total}` so pagination survives RTK `{data}` unwrap. Each row includes `spanCount`, `scoreCount`, and `tags`. `prompts.length` is the `N prompts` count. Numeric range params `costMin`/`costMax` (USD, `usage.costUsd`), `latencyMsMin`/`latencyMsMax` (`endedAt - startedAt`, so unfinished traces never match), and `inputTokensMin`/`inputTokensMax`/`outputTokensMin`/`outputTokensMax` (`usage.inputTokens` / `usage.outputTokens`) each take a min, a max, or both, inclusive; a trace without the value never matches its range. A non-numeric or negative bound is **400**. |
| GET | `/ai/observability/traces/:id` | Span tree (kind, offsets, durations, I/O, cost) plus scores. `errorSummary` is the first span with `status: "error"` |
| POST | `/ai/observability/traces/:id/scores` | Persist a score and fan out to every `ScoreSink` |
| GET | `/ai/observability/sessions` | Sessions list, gated by `aiTrace:list`. Groups traces by `sessionId`. Query `from`, `to` (ISO datetimes; a date-only `to` such as `2026-09-02` covers that whole UTC day; default window is the last 7 days, a range over 90 days or `from` after `to` is **400**), `userId` (sessions where any trace is that user's), `q` (session id), `sort` (one of `lastTraceAt`, `traceCount`, `durationMs`, `costUsd`, `totalTokens`, `-` prefix for descending; default `-lastTraceAt`; an unknown key is **400**), `page`, `limit` (default 20, max 100). A session is listed when any trace falls in the window, but its totals always cover every trace in it. Body is `{data, page, limit, more, total}`. Each row is `{id, firstTraceAt, lastTraceAt, durationMs, traceCount, errorCount, scoreCount, userIds[], usage: {inputTokens, outputTokens, totalTokens, costUsd}}`. `userIds` is a set, so a session that mixes users shows all of them; traces without a user add nothing to it. `usage.costUsd` is `null` when any trace is unpriced, never `0`. Never returns prompt or output text |
| GET | `/ai/observability/sessions/:id` | Session detail, gated by `aiTrace:read`. The id is URL-decoded. No time window applies. Returns `{data: {session, traces, truncated}}`: `session` is the list row, `traces` are the oldest 500 first (`truncated: true` when there are more). Each trace has `id`, `name`, `startedAt`, `endedAt`, `latencyMs`, `status`, `errorSummary`, `sensitive`, `userId`, `usage`, `scoreCount`, `prompts`, `hasFeedbackComment`, `feedbackComment`. `feedbackComment` is always `null` on a `sensitive` trace. No `input` or `output` keys. Unknown id is **404** |
| POST | `/ai/observability/traces/test-multi-stage` | Admin-only smoke workflow, registered only with the local trace sink. Uses `ObservabilityApp.aiService`, or `requestAiServiceFactory({apiKey})` when the server service is absent (`apiKey` comes from `x-ai-api-key`); answers **503** with the same missing-key title as playground when neither exists. Body `{input?: string}` (defaults to a built-in sample). Runs two `AIService.generateJsonObject` calls with `skipTrace: true` and named JSON output schemas (`obs-test-multi-stage-call-1` / `call-2`), a deterministic local `text-metrics` `TOOL` stage, then a final `generateJsonObject` synthesis against `obs-test-multi-stage-final`; exports exactly one parent trace with ordered child spans `LLM`, `LLM`, `TOOL`, `LLM` under a `CHAIN` root. LLM span input includes `outputSchema`. Returns `{traceId, output, stages[]}` where `output` is the final schema object (`sentence`, `phrase`, `keywords`, `metrics`). Child LLM failures export an error trace then rethrow |

### Sessions

A session is every trace that shares a `sessionId`. `AIService` sets it from the generate options; `normalizeSessionId` validates it at ingest. A value is trimmed, then kept only when it is 1 to 199 printable ASCII characters (0x20 to 0x7E). Anything else is dropped with a `logger.warn` that does not echo the value, the trace is written with no session, and the AI call still succeeds.

Precedence for chat turns (`POST /gpt/prompt`, `POST /gpt/histories/:id/turn`), first valid value wins:

1. `sessionId` in the request body.
2. The `x-ai-session-id` header.
3. The chat thread: the turn's `GptHistory` `_id` as a hex string, so every turn of a conversation shares one session with no client change.

Harness turns on a conversation use the conversation's id as the session. Chat traces written before this shipped have no `sessionId`, so older conversations do not appear under Sessions; backfilling them is not done. `sessionId` is supplied by the client and is not checked for ownership, which is why `userIds` is a set.

`createLocalObservabilityPlugin()` registers `ObsEvaluator` with the other local models.

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/ai/observability/evaluators/templates` | Seeded templates: `llm-judge` (`correctness`, `hallucination`, `helpfulness`, `toxicity`), `json-assert` (`schema-assert`), and human queue variants (`correctness-human`, …) |
| POST | `/ai/observability/evaluators/templates/:name` | Install a template by name as an immutable-named evaluator |
| GET/POST | `/ai/observability/evaluators` | List / create. Create accepts `target: "full trace"` only (`generation span` and `dataset item` → 400). Seeded template install can still store other targets. `llm-judge` requires `judgePromptName`; create rejects when the judge prompt `outputSchema` omits a required dimension (400 names the key). `json-assert` supports `assertion` (`path` + `constraint`) or built-in output-schema mode. Human + `liveSampleRate > 0` → 400. Numeric dimension `range` is `min-max` (for example `0-1`); categorical `range` is `label|label` |
| GET/PATCH/DELETE | `/ai/observability/evaluators/:id` | Read / update / soft-delete |
| POST | `/ai/observability/traces/review` | Enqueue one or many traces against a human evaluator (`reason: "manual"`) |
| GET | `/ai/observability/review` | Queue by `status` with counts; oldest-first. Response includes `more: false` so request clients keep the count envelope instead of unwrapping `data`. Rows include `traceName`, `promptName`, assignee, reason, and enqueue time |
| GET | `/ai/observability/review/:id` | Item + evaluator dimensions + `given` / `wrote` panels and `rawInput` / `rawOutput` for the Raw JSON disclosure |
| POST | `/ai/observability/review/:id` | `submit` (scores via ScoreSinks when the item has a trace, status `done`), `skip`, or `assign`. Submitting an item with `datasetItemId` writes `humanAnswers[evaluatorId]` on the dataset item (replacing an earlier answer) with the question set's current fingerprint and the reviewer's id. `skip` writes nothing |
| GET | `/ai/observability/review/batches` | Batches with `counts` (`done`, `pending`, `skipped`, `total`), `judgeCount`, `bestJudge`, and for dataset batches `datasetId`, `datasetName`, `questionsFingerprint`, `questionsStale` (`aiReview:list`) |
| POST | `/ai/observability/review/batches` | Create a batch for a human evaluator from `traceIds`, or from the newest `limit` (default 10, max 50) successful traces with output not already batched for that evaluator, optionally filtered by `promptName`. Enqueues one review item per trace. 404 `Unknown trace ids` when any id is missing; a failed enqueue removes the batch so its traces stay available. **From a dataset:** `{evaluatorId, datasetId, name?, description?}` (400 with `traceIds` or `limit`) enqueues one item per dataset item without a current answer from that question set and not already pending in another batch, with `datasetItemId` and `traceId = sourceTraceId`. 400 `Every item already has current answers`, or `Every unanswered item is already waiting in an open review batch` (`aiReview:assign`) |
| GET | `/ai/observability/review/batches/:id` | Batch detail: question `dimensions`, `items[]` (input, output, status, human `scores`, `judgeAnswers` by judge id, `datasetItemId?`, `traceId?`), and `judges[]` with `agreement` (`rate`, `matches`, `compared`, `itemsCompared`, `errors`, per-question `questions[]`, `disagreements[]`) sorted best first (`aiReview:read`) |
| POST | `/ai/observability/review/batches/:id/judgeRuns` | Run an `llm-judge` evaluator over every batch item (five at a time) and store an `ObsJudgeRun`. 400 when the judge shares no dimension keys with the question set; 503 without an AI client (`aiReview:assign`) |

Reviewers and judges see the same thing for a dataset item: its source trace's input and output
when the trace still exists, otherwise the item's `input` and `expectedOutput` (shown as
"Dataset item"; `traceId` is unset and no `ObsScore` rows are written).

Judge agreement compares only items with `done` human answers and only dimension keys the judge
also returns. Booleans and categories must match exactly (case-insensitive for categories);
numbers match within 10% of the dimension's range (default 0–1). A judge error or missing answer
counts as a disagreement. Answers pair by `datasetItemId` when set, otherwise by `traceId`;
`disagreements[]` carry both. `computeJudgeAgreement` and `answersAgree` are exported for custom
reports.

**Question fingerprint.** `questionSetFingerprint(dimensions)` (exported) is a sha256 over each
dimension's `key`, `dataType`, `question`, and `range`, sorted by key (`required` and order do not
count). A human answer is *current* while its fingerprint matches the question set now and
*stale* after any of those fields change. `loadCurrentHumanAnswers({datasetId, questionSetId})`
returns the dataset items with current answers. `GET /ai/observability/review` also accepts `batchId` to scope the queue to one batch.

`createLocalObservabilityPlugin()` wires `LocalDatasetStore` and `LocalExperimentRunner` when datasets/experiments primaries are `local`.

| Method | Path | Behavior |
| --- | --- | --- |
| GET/POST | `/ai/observability/datasets` | List (includes `humanCount` for proofread items, `autoCount` for unreviewed trace or synthetic items, `needsReviewCount`) / create |
| GET/PATCH/DELETE | `/ai/observability/datasets/:id` | Detail (with counts) / update / soft-delete. PATCH `null` clears optional dataset fields; omitted fields stay unchanged |
| GET/POST | `/ai/observability/datasets/:id/items` | List / create items. Items include `humanAnswers` keyed by question-set id (`answeredAt` as ISO) |

Dataset list and detail include `judgments[]`: one row per question set that answered any item or
has a review batch built from the dataset, `{evaluatorId, evaluatorName, answered, current,
stale, total}`. `current` answers match the question set's fingerprint now; `stale` answers were
given to an older version of the questions; `total` is the dataset's item count.
| PATCH/DELETE | `/ai/observability/datasets/:id/items/:itemId` | Update labels (`expectedOutput`, `proofread`, `tags`, `outcomeClass`) / delete (does not touch the source trace). PATCH `null` clears optional item fields. The admin item page (`/admin/ai-dataset-item`) writes this PATCH from a form: schema properties when `expectedOutputSchema` is set, otherwise one field per key in the stored JSON |
| POST | `/ai/observability/datasets/:id/import` | **JSON:** body is an array of bare input objects, or structured rows with `input` / `expectedOutput` / `proofread` / `tags` / `outcomeClass` / `metadata`. **CSV:** `Content-Type: text/csv` with raw CSV body, or JSON `{format: "csv", content: "..."}`. Plain columns map to `input`; plain `input` / `expectedOutput` cells accept JSON values; `input.foo` and `expectedOutput.foo` nest fields; reserved `proofread`, `tags`, `outcomeClass` map metadata. Nested paths reject `__proto__`, `constructor`, and `prototype` segments. Rows validate against the dataset's bound prompt `inputSchema` when `inputSchemaPromptName` is set; 400 reports row number and JSON path |
| POST | `/ai/observability/traces/add-to-dataset` | `{datasetId, traceId \| traceIds[]}`. Copies span I/O; `origin: "trace"`; `sourceTraceId` set; **sensitive traces always `proofread: false`** |

| Method | Path | Behavior |
| --- | --- | --- |
| POST | `/ai/observability/experiments/estimate` | `{datasetId, promptName, versions[], evaluatorIds[], modelOverride?}` → generation count, USD, wall-clock estimate. Judge experiments: `{kind: "judge", datasetId, questionSetId, versions[]}` counts items with current human answers |
| GET/POST | `/ai/observability/experiments` | List (query `promptName`, `kind` = `prompt` \| `judge`, `page`, `limit`) / create. Prompt body: dataset, 2–3 version numbers, evaluator ids, optional `thresholds[]` (defaults to `SOP_DEFAULT_THRESHOLDS`; `aggregate: "agreement"` → 400), `modelOverride`, `includeUnproofread` (default false). Evaluator ids must be `llm-judge` or `json-assert` (human → 400). Judge body: see below. Local primary always enqueues `BackgroundTask` (even one item) |
| GET | `/ai/observability/experiments/:id` | Status, progress, per-version aggregates, gate pass/fail (`gates[].version`), `outlierItemIds`, `lowConfidenceItemIds`, per-item side-by-side (**failed rows first**). Every view has `kind`, `datasetName`; judge views add `questionSetId`, `questionSetName`, `judgeEvaluatorId`, `judgeName`, `targetAgreement`, `questionsFingerprint`, `questionsStale`, `results.agreement`, and per-item `humanScores` |
| POST | `/ai/observability/experiments/:id/promote` | `{version}` moves the `production` label of the experiment's `promptName` (the judge prompt for judge experiments) when **that version's** gates pass; **409** while any gate for the selected version fails |

**Judge calibration experiments.** `POST /ai/observability/experiments` with
`{kind: "judge", name, datasetId, questionSetId, judgeEvaluatorId, versions, targetAgreement?, modelOverride?}`
runs 2–3 versions of the judge evaluator's `judgePromptName` (stored as `promptName`) over every
dataset item with a current human answer from `questionSetId`. Each version runs with its own
resolved `system` (or `template` when `system` is empty) as the system prompt, its own
`outputSchema`, and the judge's usual user prompt, on what reviewers saw (source trace, else
item input / expected output). 400 titles: `questionSetId must be a human question set`,
`judgeEvaluatorId must be an llm-judge evaluator with a judge prompt`, `Judge answers none of the
question set's questions`, `Dataset has no current human answers for this question set`,
`Unknown judge prompt version`, `Judge prompt version has no output schema`, and
`judge experiments must compare 2–3 judge prompt versions`. Results:

- `items[].versionResults[v].evaluatorScores[judgeEvaluatorId]` holds each version's answers;
  `items[].humanScores` the reviewers' answers. A row is `failed` when any version errors or
  disagrees on a compared question.
- `results.agreement[v]` is a `JudgeAgreement` (overall `rate`, per-question `questions[]`,
  `disagreements[]` with `datasetItemId`).
- `results.gates` has one gate per version:
  `{evaluatorName: <judge>, dimension: "agreement", aggregate: "agreement", op: "gte", value: targetAgreement (default 0.9), actual, passed, version}`.

**Judge calibration on evaluators.** `GET /ai/observability/evaluators` and `/:id` add
`calibration` to `llm-judge` evaluators that have a completed judge experiment:
`{experimentId, experimentName, datasetName, questionSetName, version, rate, passed, stale, targetAgreement}`
from the latest one. `version` is the judge prompt's production version when the experiment
compared it, otherwise the best-agreeing version. `stale` is true when the question set's
fingerprint changed since the run.

### End-user feedback

Chat replies carry their trace: when an `ObservabilityApp` is registered, each `/gpt/prompt`
turn mints a trace id, records the trace under it, and writes it as `traceId` on the
assistant rows (it syncs to clients with the history). Only the chat turn sets it: a history
create or update keeps a row's `traceId` only when the server already stored that id, and drops
dotted `prompts.N.traceId` writes. Send feedback for a reply with its row's `traceId`. Every
assistant row one turn writes (tool steps and the final reply) shares that turn's trace, so a
rating or copy on any of them is feedback on the whole turn; the latest rating wins.

`POST /ai/observability/traces/:id/feedback` records the trace owner's own feedback. It uses
plain authentication, not the admin observability middleware: only the user whose id is on the
trace may call it (**403** for anyone else, admins included; admins score through
`POST /traces/:id/scores`). A trace with no `userId` is **403**, an unknown trace **404**, a
malformed id **400**, no token **401**. `recordTraceFeedback({input, traceId, user})` is the
same logic for server code.

| Body field | Values | Effect |
| --- | --- | --- |
| `thumbs` | `"up"`, `"down"`, `null` | Writes `{name: "thumbs_up", dataType: "boolean", source: "user-feedback", value: thumbs === "up"}` to every ScoreSink. `null` soft-deletes the live `thumbs_up` score and sends nothing to other sinks |
| `comment` | string, trimmed, 1–2000 chars | Stored as the `comment` of the thumbs and/or outcome score in the same request and sent to every sink with it. Needs `thumbs` or `outcome` (**400** `comment needs thumbs or outcome`) |
| `outcome` | `"tp"`, `"fp"`, `"tn"`, `"fn"` | Writes `{name: "outcome", dataType: "categorical", source: "user-feedback", value}` |
| `signal` | `"accepted"`, `"dismissed"`, `"copied"`, `"edited"`, `"regenerated"` (`FEEDBACK_SIGNALS`) | Passive signal: writes `{name: signal, dataType: "boolean", source: "user-signal", value: true}`. Any other name is **400** listing the allowed ones |
| `flagDataset` | boolean | Sets or clears `ObsTrace.flaggedForDataset`; operators filter on it in Traces. Moves no data |

The body needs at least one field, and fields combine in one request. Response:
`{data: {traceId, scores, flaggedForDataset, reviewItemId?}}`, where `scores` are the scores this call wrote and `reviewItemId` is the review item a thumbs down queued or reused when `ObservabilityApp` has `feedbackReview` set (see [Observe LLM calls](../how-to/observe-llm-calls.md)).

Score sources: `user-feedback` is what the user said (thumbs, outcome, comment); `user-signal`
is what the user did (passive signals). `ScoreRecord.source` and `ObsScore.source` accept both,
including on the admin `POST /traces/:id/scores` route.

The local store keeps one live `user-feedback` or `user-signal` score per (trace, source,
name): a new vote replaces the old one in a single upsert backed by a partial unique index.
Soft-deleted scores do not count toward `hasScore`, `scoreCount`, or the `scores` sort.

Upgrading: the unique index needs at most one live `user-feedback` / `user-signal` score per
(trace, name). A database where the admin scores route wrote duplicates of those sources cannot
build it; feedback then keeps working without the guarantee and logs `ObsScore indexes failed
to build` once per process. Soft-delete the older duplicates (`deleted: true`) and restart to
build the index.

## Durable agent harness

`@terreno/ai/harness` runs multi-phase tasks that survive restarts. Each phase commits a
checkpoint and its `ObsSpan` audit record in one Mongo transaction, so it needs a replica
set and `createLocalObservabilityPlugin()`. Owner and task leases resume crashed work on a
fresh process; phases that are not replay-safe park as `interrupted` until an operator calls
`resolveInterrupted`. A thrown phase retries with exponential backoff before it fails.
Phases can start child tasks (`rt.createTask`), wait on them (`rt.waitForTasks`), and
`harness.abort` stops a whole ownership tree bottom-up, running compensation handlers.
`defineAgent` / `defineTool` run durable agent conversations: each turn is a task whose
model requests retry 429/5xx and fall back to other models, and whose tool calls run as
child tasks with per-tool replay rules. `rt.runAgent` runs an agent as a subagent from a
phase (a task-owned conversation) and returns its text or schema-checked output.
`defineExtension` bundles prompt sections, tools, tool wraps, and hooks
(`beforeModelRequest`, `beforeTool` with block or rewrite, `afterTool`); `rt.memo` stores
first-write-wins decisions that survive restarts. `rt.waitFor(event, {timeout})` and
`rt.sleep(duration)` park a task without a lease; `harness.sendEvent` stores the event
durably and wakes the task, even when no runner is up. `rt.approval(key, {...})` waits for
a human decision; `approvalGate` requires one before named tool calls; `HarnessApp` serves
`GET /harness/approvals` (only what the caller may approve) and `approve` / `reject`
instance actions, each decision audited in an `approval:<key>` span. Clients watch runs
over SSE (`GET /harness/conversations/:id/events`, `GET /harness/tasks/:id/events`),
resumable from any instance with `Last-Event-ID`; turns stream coalesced text deltas, and
`POST /harness/conversations/:id/submit` queues or steers a message while a turn runs.
API: [AI harness reference](ai-harness.md).
Why: [Durable agent harness](../explanation/durable-agent-harness.md).
How-to: [Build a durable workflow](../how-to/build-a-durable-workflow.md),
[Ship a new task version](../how-to/ship-a-new-task-version.md).

## Subpath exports

Import these instead of `dist/` paths. Deep `dist/` imports break when a bundler (such as
Vercel hosting's build) inlines them and their bare `@terreno/api` imports no longer resolve. Each
subpath shares module instances with `@terreno/ai/harness`.

| Subpath | Exports |
| --- | --- |
| `@terreno/ai/harness` | Harness public API; see [AI harness reference](ai-harness.md) |
| `@terreno/ai/harness/jobsRunner` | `JobsRunner` |
| `@terreno/ai/harness/agentLoop` | `createAgentTasks` and the agent turn internals |
| `@terreno/ai/harness/commit` | `createTaskRecords`, `HarnessModels`, and other commit helpers, for custom commits that write domain records inside a task's fenced commit |
| `@terreno/ai/harness/events` | `insertMessages`, `resolveStreamingOptions` |
| `@terreno/ai/harness/internalRuntime` | `internalRuntime` |
| `@terreno/ai/admin` | `AIAdminApp` |
| `@terreno/ai/observability/observabilityApp` | `ObservabilityApp` |
| `@terreno/ai/observability/localPlugin` | `createLocalObservabilityPlugin`, `createLocalObservabilityBundle` |
| `@terreno/ai/observability/promptStore` | `LocalPromptStore` |

The internals subpaths follow the harness's own changes; they carry no compatibility
promise beyond the release they ship in.

The root `@terreno/ai` entry registers the `Project` model on first use
(`getProjectModel()` or the `Project` export), not on import. `AiApp` uses it for
`/gpt/projects` by default; an app that owns a model named `Project` passes
`new AiApp({projects: false})` and does not call `addProjectRoutes`.

## FileStorageService

Google Cloud Storage helper for uploads referenced by `addFileRoutes`.

```typescript
const storage = new FileStorageService({
  bucketName: "my-bucket",
  storageOptions: {}, // optional @google-cloud/storage options
});

await storage.upload({buffer, filename, mimeType, userId, keyPrefix}); // {id, filename, gcsKey, mimeType, size, url}
await storage.download(gcsKey);      // the upload's bytes, as a Buffer
await storage.getSignedUrl(gcsKey);  // 1-hour v4 signed URL
await storage.delete(gcsKey);        // GCS delete + soft-delete FileAttachment
```

The key is `<keyPrefix>/<userId>/<ms>-<name>`. `keyPrefix` defaults to `uploads`. `storeObject` (no `FileAttachment`) takes the same params with `userId` optional: without one the key is `<keyPrefix>/<ms>-<name>` and no owner metadata is set, as for built-in skill files. Skill files use `skills/<skillId>` and generated images use `generated`. Every upload creates a `FileAttachment` owned by `userId`.

## getMCPTools

Wraps registered `modelRouter` MCP tools as Vercel AI SDK `Tool` objects for
in-process `streamText` / `generateText`. HTTP MCP clients still use `POST /mcp`
from `@terreno/api`; this helper is the chat-route path.

```typescript
import {getMCPTools} from "@terreno/ai";

const tools = getMCPTools(req.user);
```

## MCPService

Manages SSE MCP client connections for tool calling.

```typescript
const mcp = new MCPService([
  {name: "my-server", transport: {type: "sse", url: "https://...", headers: {...}}},
]);
await mcp.connect();
const tools = await mcp.getTools();
const status = mcp.getServerStatus();
await mcp.reconnectServer("my-server");
await mcp.disconnect();
```

`getTools()` merges every connected server's tools by name. When two servers offer the same name, the first server in the config keeps it and the later one is dropped with a warning. In a chat turn, MCP tools never replace a route tool or a `createRequestTools` tool of the same name: the MCP tool is dropped with a warning, so a host tool keeps its `execute` and its `needsApproval` policy.

## Gemini and Vertex helpers

**Gemini Developer API** (API-key based):

```typescript
import {listGeminiApiModels, normalizeGeminiModelId, GEMINI_API_BASE_URL} from "@terreno/ai";

const models = await listGeminiApiModels({apiKey: "..."});
```

**Vertex AI / Gemini Enterprise:**

```typescript
import {
  createVertexProvider,
  listEnabledVertexModels,
  assertVertexModelsEnabled,
  DEFAULT_VERTEX_LOCATION,
} from "@terreno/ai";

const vertex = await createVertexProvider({project: "my-gcp-project"});
const model = vertex.languageModel("gemini-3.8-flash");
```

Env fallbacks: `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION` (default `global`).

`languageModel`, `imageModel`, and `isModelAllowed` accept only a plain model id: letters, digits, `.`, `_`, and `-`, with an optional `publishers/google/models/` or `models/` prefix and an optional `@version`. Any other id (one with another `/`, `:`, `?`, or `#`) is refused with `400 Model not permitted`, with or without `allowedModels`. With `allowedModels` set, the id without its prefix and `@version` must match an entry. The provider is given the checked id without its prefix, so a model id sent in a request body cannot name a different model than the one the allow-list checked.

## Web search types

`WebSearchProvider` and `WebSearchResult` define a pluggable search interface for custom Vercel AI SDK tools. The package does not ship a default provider — implement `search(query)` and wire it into a `tool()` passed to `AiApp` `tools`.

## Integration example

```typescript
import {TerrenoApp} from "@terreno/api";
import {AiApp, AIService} from "@terreno/ai";
import {google} from "@ai-sdk/google";

const aiService = new AIService({model: google("gemini-3.8-flash")});

new TerrenoApp({userModel: User})
  .register(new AiApp({aiService, openApiOptions: {}}))
  .start();
```

Without `AiApp`: call `addGptHistoryRoutes`, `addGptRoutes`, etc. on the Express router yourself. With `asks` on, pass the chat options to `addGptHistoryRoutes` as `chat` to keep the headless endpoints.

## Environment variables

| Variable | Used by | Description |
|----------|---------|-------------|
| `GOOGLE_VERTEX_PROJECT` | `createVertexProvider` | GCP project for Vertex models |
| `GOOGLE_VERTEX_LOCATION` | `createVertexProvider` | Vertex region (default `global`) |
| `AI_OBS_PRICE_MAP_JSON` | `ObservabilityApp` | JSON model map with non-negative `inputPerMTok` / `outputPerMTok`; omitted models have tokens but no USD cost |

GCS credentials use standard Google Cloud Application Default Credentials for `FileStorageService`.

## Conventions

- Use `aiModel` on `AIRequest`, not `model` (Mongoose reserved name).
- `GptHistory`, `FileAttachment`, and `Project` use `userId` with `ownerId` virtual for `Permissions.IsOwner`.
- Gpt history list uses `queryFilter: (user) => ({userId: user?.id})`, not `OwnerQueryFilter`.
- Express user in routes: `(req.user as {_id?: ObjectId})` casting pattern.
- Throw `APIError` with appropriate status; check conditions early.
- Uses `Model.findOneOrNone` / `findExactlyOne` — never raw `findOne`.

## Testing

- Framework: `bun test` with preload `./src/tests/bunSetup.ts`
- HTTP: supertest against real routes
- DB: in-memory single-node replica set via `@terreno/test` (transactions work); `TERRENO_TEST_MONGODB_URI` overrides it and must point at a replica set
- Mock AI model: implement `doGenerate` and `doStream` on a fake `LanguageModel`

```typescript
const createMockModel = () => ({
  doGenerate: mock(async () => ({
    finishReason: "stop" as const,
    rawCall: {rawPrompt: "", rawSettings: {}},
    text: "response text",
    usage: {completionTokens: 10, promptTokens: 5},
  })),
  doStream: mock(async () => ({
    rawCall: {rawPrompt: "", rawSettings: {}},
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({type: "text-delta" as const, textDelta: "chunk "});
        controller.enqueue({
          type: "finish" as const,
          finishReason: "stop" as const,
          usage: {completionTokens: 10, promptTokens: 5},
        });
        controller.close();
      },
    }),
  })),
  modelId: "mock-model",
  provider: "mock-provider",
  specificationVersion: "v1" as const,
});
```

Never mock `@terreno/api` or Mongoose models — test against real functionality.
