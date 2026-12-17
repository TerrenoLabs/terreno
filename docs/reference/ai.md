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
- **Routes:** `addGptRoutes`, `addGptActionRoutes`, `addGptHistoryRoutes`, `addAiRequestsExplorerRoutes`, `addFileRoutes`, `addProjectRoutes`, `addMcpRoutes`, `addSkillRoutes`
- **Configuration:** `aiConfigurationSchema`, `configurationPromptGetter` ([Default system prompt](#default-system-prompt))
- **Skills and images:** `parseSkillPackage`, `createGenerateImageTool`, `GENERATE_IMAGE_TOOL_NAME`, types `SkillPackage`, `SkillPackageFile`, `GptSkillDocument`, `GptSkillFile`, `GptSkillModel`, `GptSkillScope`, `ImageGenerationOptions`, `ImageStylePrompt`, `DefaultSystemPrompt` ([Skills in chat](#skills-in-chat), [Image generation](#image-generation))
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
- Checks the object with `validateBlocks`. When `repair` is omitted or true, one retry appends the error list to the user prompt. `repair: false` skips that retry. In a chat turn's finalizer the follow-up model (the host's model factory, the repair and the title) is optional: a failure there is logged with an `errorRef` and leaves the reply unrepaired and the chat untitled, while the reply and the ask are still projected.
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

`GptHistory` keeps Mongoose's default ObjectId `_id`, so 57.x histories need no migration. The server makes the id for histories created by `/gpt/prompt` and REST. A syncdb client that creates histories through `useMutate("gpt/histories")` must mint ObjectIds: pass `idFormats: {"gpt/histories": "objectId"}` to `createSyncDb` (see [syncdb client-minted ObjectIds](syncdb.md#client-minted-objectids)). A non-hex id is rejected with an `invalid_id` validation nack. History ids reach clients as 24-character hex strings; `/gpt/prompt` and `/gpt/actions` answer 400 `historyId is not valid` for anything else. `/gpt/prompt` accepts an unknown well-formed id as a new chat (see its `historyId` field) only for a `prompt`: an `askResponse` for an unknown id is a 404 on both engines, and the durable engine writes no claim, key or conversation for it, with or without `createModelFn`.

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
| `/gpt/histories/:id/stream` | GET | `IsAuthenticated` (owner) | SSE resume of an in-flight reply; query: optional `streamId`, `offset`, `lastEventId`; header `Last-Event-ID` (harness engine) |
| `/gpt/tools` | GET | `IsAuthenticated` | List builtin + MCP tools (ask tools are not listed): route tools, the caller's `createRequestTools` on the legacy engine or `createConversationTools` (built for the caller) with a harness, and MCP tools |
| `/gpt/datasets/:id` | GET | owner (`IsOwner`; another user is 404) | Read a stored dataset. Mounted only when `uiBlocks` is on. Query: `grain` (`hour` \| `day` \| `week` \| `month`), `limit` (default 500, max 1000), `page`. Response `data`: `{columns, rows, rowCount, page, more}`. `grain` buckets the first date column in UTC. An offset is converted before `startOf`. A date with no zone is that UTC day. Null date cells are skipped. Number columns are summed. Without `page`, a series longer than `limit` is LTTB-downsampled and `more` is false. With `page`, rows are a page and `more` is true when another page remains. |
| `/gpt/actions` | POST | `IsAuthenticated` plus history owner (another user is 403) | Run a host callback. Mounted when `uiBlocks` is on, on the `/gpt` path. A host whose chat turns leave blocks off can mount it alone with `addGptActionRoutes(router, {...options, uiBlocks})`, so block documents already stored in a chat keep their callbacks; do not also pass `uiBlocks` to `addGptRoutes`, which would mount it twice. Body: `{historyId, messageId, blockId, elementId, name, payload?}`. Unknown `name` is 404. A payload that fails the host schema is 400 with `meta.fields`. The handler has 10 seconds (`actionTimeoutMs` can set another cap) and then 504. Response `data`: `{text?, blocks?, replace?}`. An invalid `blocks` document is 500. Logged as `AIRequest` `requestType: "ui_action"` with an ids-only prompt and the response; an action with `logResponse: false` adds a numeric `payload.value` to the prompt and logs no response. |

Generated images (image-output models such as `gemini-3-pro-image`) arrive as SSE `image` events: `{image: {mimeType, url}}` with a base64 data URL. Each image is sent once, even when the model reports it both as a stream file part and in the final step content. Draft images a model returns while it reasons (Gemini tags them `thought: true` under the `google` or `vertex` provider metadata) are not sent or saved; the last draft is kept only when the reply has no final image. The saved assistant prompt stores one `image` content part per image and `text: ""` when there is no text. On later turns, `buildMessages` sends an image-only assistant prompt to the model as the text `[Generated image]`, because providers reject empty assistant turns.

AI resolution order: `x-ai-api-key` header + `createModelFn` → `createServerModelFn(modelId)` → configured `aiService`. When none resolves, `/gpt/prompt` streams a canned demo reply and `/gpt/remix` returns it. This happens whether or not `demoMode` is set.

On the durable engine (`harness` set), a per-request `x-ai-api-key` is held in this process only, by conversation id, and forgotten 24 hours after its last use (`conversationCredentials` on the route options replaces the default store). Each request's key is also bound to the turn it starts, so a running turn keeps its own key when a later or queued request brings another. `addGptRoutes` registers the store as the harness's key source (`harness.addApiKeySource`), and the resolver receives `{conversationId, requiresApiKey, apiKey}` as its second argument. It is never written to Mongo, logs or spans: every error a request holding it raises has it redacted before it is logged, stored or returned, and an error that cannot be changed (a frozen provider error, a getter) is replaced by a redacted copy of the same class. A chat started with a key sets `requiresApiKey` on its conversation, and the harness enforces it: a turn (including one recovered on another runner) or a compaction that needs the key on a runner that does not hold it fails with `per-request-api-key-missing` before any model is resolved, so it never runs on server credentials or a demo model. Block repair and the chat title use the turn's key or are skipped. Chat code never logs a storage key, a filename or a provider's error text: a file is logged as `fileRef` (12 hex characters of an HMAC of its key under a random per-process secret, so the same file has the same reference within one process only) and an error by its name. `addGptRoutes` and the headless `POST /gpt/histories/:id/turn` action share one store per harness, so a key a turn bound on one route is the key the other route's turns read. A request that continues a chat on an instance that does not hold the key, with no header, streams `{error: "per-request-api-key-missing"}` then `{done}`; the next prompt with the header works. `uiBlocks`, `promptName` / `promptLabel` (admin only), `sessionId` / `x-ai-session-id`, `sensitive`, `surface: "compact"`, demo mode and `traceId` behave as on the legacy engine; the turn's system prompt is stored as the conversation's instructions before each turn. A prompt's `model` is stored as the conversation's model when the turn it starts begins (a queued prompt's model never changes the turn running before it), so every prompt runs on the model it names, as on the legacy engine; a prompt without `model` runs on the model the chat last used. The [default system prompt](#default-system-prompt), [skills in chat](#skills-in-chat), [image generation](#image-generation) and the image-output model rule behave the same on both engines, with the same request bodies, SSE frames and stored history; the durable differences are listed under each section.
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

A host tool (route, request, conversation, or MCP) named `load_skill` or `generate_image` is replaced by the built-in one, with a `logger.warn`.

On the durable engine the skill sections join the turn's instructions, and `load_skill` is a conversation tool resolved from the chat's owner at each step, so a turn resumed on another instance keeps it. An unknown `/name` is a 400 before any history, conversation or upload is made. The conversation's own model decides whether its turns get skills.

#### Image-output models

A chat model whose id contains `image` or `nano-banana` (`isImageOutputModel`) gets no tools from any source (host, MCP, conversation, ask, `load_skill`, `generate_image`), no ask or skill prompt sections, and provider options asking Google and Vertex for `TEXT` and `IMAGE` output (`IMAGE_OUTPUT_PROVIDER_OPTIONS`). On the durable engine the rule reads the conversation's model, and the provider options come from the chat's model-input loader (`HarnessModelInputLoader.providerOptions`). Both engines send the images such a model returns as `{image}` frames and save them as `image` content parts on the reply row, picking them the same way (each final image once; the last draft only when there is no final image). On the durable engine the chat's model-input loader keeps them (`HarnessModelInputLoader.storeOutputFiles`): with a `fileStorageService` that can upload, each image is stored under `generated/` and the harness message, the history and the event log keep only its `url` and `gcsKey` (streams sign `gcsKey`); without one, the image is kept as a `data:` URL, as the legacy engine saves it.

#### Image generation

`imageGeneration` (on `addGptRoutes` and `AiApp`) adds the built-in `generate_image` tool to tool-capable turns. Off by default.

| Option | Type | Description |
|--------|------|-------------|
| `model` | `({modelId, userId?, req?, apiKey?}) => LanguageModel \| undefined` | The image-output language model for this turn (for example Nano Banana, `gemini-3-pro-image`). Called on each tool-capable turn. `undefined` leaves the tool out of that turn. It is a `LanguageModel`, not an AI SDK `ImageModel`. The legacy engine passes the HTTP request as `req`. A durable turn can run on another instance after a crash, so it passes no `req`; it passes the chat's per-request `x-ai-api-key` as `apiKey` when this process holds it. |
| `modelId` | string | Passed to `model`. |
| `stylePrompt` | `string \| ({req?, userId?}) => string \| undefined \| Promise<…>` | Put before every image prompt with a blank line between. Trimmed; empty adds nothing. A function that throws logs `logger.warn` and the image is made from the prompt alone. Use `configurationPromptGetter(AppConfig, "ai.imageStylePrompt")` to let admins edit it. |
| `maxCallsPerTurn` | number | Default 4. Every call counts, failed ones included. |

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

On the durable engine the frames and the saved reply are the same: `{toolCall}`, `{image}`, `{toolResult}` with `{images: [{id, mimeType}]}`, then the reply. The call's result is recorded with the stored image beside it (`storedImage`: the unsigned URL or `data:` URL and `gcsKey`); the model, the `{toolResult}` frame and the history's tool-result row never see it. Streams, including resumed ones, sign `gcsKey` when they send `{image}`, so no signed URL is stored. The history projection saves the images with their result, on an image-only reply row of the turn that the turn's next answer text then fills, so the reply row carries the text and the images as on the legacy engine. `maxCallsPerTurn` counts the turn's `generate_image` call tasks, each call by its own task (never by the provider's call id, which a later step can reuse), so it holds across steps, restarts and instances. A chat started with `x-ai-api-key` offers `generate_image` only on an instance that holds the key, and a turn builds it with the key its own request brought: a request queued behind the turn with another key changes nothing for the running turn, and a turn whose request brought no key gets no `generate_image`. A later turn that no longer offers `generate_image` (no image model, no held key, or an image-output chat model) still sends an earlier image result as `{images: [{id, mimeType}]}` through the chat loader's `storedToolResult`, so the stored image never reaches the model. A turn that fails after making an image keeps it on that reply row, with empty text. Images from two steps of one turn land on two reply rows.

Pass `asks: true` (or `{kinds: ["choice"]}`) to let the model ask the user typed questions in the chat. Asks are off by default; with them off, tools, system prompt, and SSE events are unchanged. See [Agent UI Asks](agent-ui-asks.md).

Pass `uiBlocks: true` (or `{hostActions, html, imageHosts, repair, richBlocks, datasetTtlDays, datasetMaxRows}`) to require each assistant reply to be a block document. `html: true` allows `html` blocks and sanitizes them before they are stored; inline SVG inside them keeps the drawing allowlist (`SVG_ALLOWED_ELEMENTS` and `SVG_ALLOWED_ATTRIBUTES` from `@terreno/blocks`). `svg: true` offers the `svg` block in the prompt (default `false`, so a host on rich blocks does not send it to clients without `SvgFrame`); validation accepts `svg` blocks either way, and they are sanitized to the same allowlist before storage. `imageHosts` lists hostnames allowed on `https` image sources in `image`, `gallery`, and `list` blocks; Markdown images in `text` blocks and plain replies are not checked against it (see [Agent UI asks](../explanation/agent-ui-asks.md)). The client receives that document once, after missing action ids are filled, `repair: true` rewrites it, and html is sanitized, and before `{ask}`. `{replace: "text", text}` is sent only when text was already streamed and then changed. `datasetTtlDays` defaults to `0` (keep the dataset). `datasetMaxRows` defaults to 50,000. Off by default; with it off, the system prompt, SSE events, `/gpt/datasets`, and `/gpt/actions` are unchanged. When it is on, the system prompt gains `TERRENO_UI_BLOCKS_SYSTEM_PROMPT` (host callback names included when `hostActions` is set). After the final text, the route validates it and sends `{blocks: {ok, errors, warnings}}` before `{done}`. `hostActions` is the callback allowlist: a name outside it fails with `UNKNOWN_HOST_ACTION`. A stepper or checklist `callback.name` must also name an action whose `handles` is that block; a stepper that names any other registered action fails with `UNKNOWN_HOST_ACTION`. `{repair: true}` runs one repair call when validation fails and stores that reply. The repair call sends the chat's reply, so on both engines its trace carries the turn's `sensitive` flag and `sessionId`. On a `sensitive` chat the repair and title calls store `[sensitive]` as their `AIRequest` prompt and response, with `metadata.sensitive: true`, and their AI SDK telemetry spans record no inputs or outputs; this holds for any `AIService` call made with `sensitive: true`. A failed sensitive call stores `[sensitive] The model call failed` as its `AIRequest` error and trace `errorSummary` (no `metadata.errorStack`), because a provider error can quote the input it rejected, and a failed sensitive repair logs that same text instead of the provider message. On the durable engine a chat is sensitive from its first sensitive turn on (D35): a later turn sent without `sensitive: true` still treats its model call, fallback attempts, repair and title calls as sensitive, since each sends or summarizes the earlier turn's text. The legacy engine keeps the per-turn flag. On the durable engine, a sensitive chat whose turn's own model call fails stores, streams (`{error}`) and records on its error LLM span the same fixed text, and its span's `attempts` keep no provider error text (also when a fallback model answered after a failed attempt). The app log gets `A sensitive turn model call failed` with an opaque `errorRef`, the provider, model, status code and attempt count, and the span's `output.errorRef` names the same reference. A caller's own `recordGenerate` record is stored as written. A document that is still invalid is stored with a `Block validation errors:` note so the next turn sees it. On the durable engine a chat records whether its replies are block documents when it starts (`HarnessConversation.uiBlocks`, from the route's `uiBlocks`; a chat from before the field gets it at its next prompt). In a blocks chat no raw reply text reaches the history or any stream before the chat finalizer: the projection writes the reply's row with empty text, and the finalizer fills it with the validated, sanitized document (or the noted invalid one) before the turn finishes, so no sync client reads unsanitized html. A blocks chat's reply whose request fails keeps an `error` row with empty text and replays (POST stream or resume) with no text; one stopped (while streaming, or while the finalizer holds it) ends `interrupted` with empty text, and its `{interrupted}` stream sends none. A plain chat never holds text, so a reply with a bare `blocks:` line keeps it, and its POST and resume streams send deltas as they arrive even when the route has `uiBlocks` on. A conversation with no stored flag holds only a reply that parses as, or starts as, a block document. See [Validate a block document locally](../how-to/agent-ui-blocks.md).

`uiBlocks.richBlocks` defaults to `true`: the prompt offers the rich blocks, and `stepper` when a host action has `handles: "stepper"`. The `checklist` line names the `handles: "checklist"` actions as its callback, or, without one, tells the model to leave `callback` out so ticks stay local. This is a behaviour change on upgrade: every host with `uiBlocks` on gets the new blocks in its prompt. Set `richBlocks: false` while shipped clients (for example older native builds) cannot render them; the prompt is then the same as before rich blocks, even with a stepper action registered. The opt-out changes only what the model is told to write. Validation accepts the rich blocks either way.

#### Host actions

Each `uiBlocks.hostActions` entry is a `HostAction`:

| Field | Type | Description |
|-------|------|-------------|
| `handler` | `(context) => HostActionResult` | Gets `{blockId, elementId, history, messageId, payload, user}`. Returns `{text?, blocks?, replace?}`; `blocks` is a whole `{v: 1, blocks}` document |
| `payload` | Zod-like schema? | Checked with `safeParse` before the handler runs. A failure is 400 `Invalid payload` with `meta.fields` |
| `handles` | `"stepper"` \| `"checklist"`? | The interactive block this action serves. The prompt offers `stepper` only when some action has `handles: "stepper"`, and names those actions as its callbacks. Validation accepts a stepper or checklist only when its `callback.name` is such an action. |
| `logResponse` | boolean? | Default `true`. `false` keeps the returned document out of the `ui_action` log and adds a numeric `payload.value` to its ids-only prompt |

A handler that throws answers with its status and `fields`, and with a title for its status (`Forbidden`, `Not found`, `Conflict`, and so on); its own title, code, detail and any other meta are replaced, it is logged by `errorRef`, and its `ui_action` row's `error` is `Action failed (ref <errorRef>)`, never the handler's message. `@terreno/ai` decides what passes by provenance, not by the text's shape: only an error it built itself (`chatError`, whose title and code must be literal types) keeps its title and code, and only a detail it marked (`publicDetail`) keeps its detail, so a host's one-word value such as `jsmith` never passes because it looks like a code (D85). Only an error `@terreno/ai` built is handed on as it is; any other is rebuilt, so its name and stack never reach the log or error tracking, and its `meta.errorRef` (host text) is replaced by a new ref and never sent, on `/gpt/prompt` included. The same rule covers the `/gpt/prompt` error body and frames, every route and action of the package, and the own failures of every `modelRouter` in the package (the history, skill and project routes and `HarnessApp`'s conversation, task and approval routes: a malformed id's 404 keeps `Document not found` and drops the id; a write's Mongoose validation failure keeps `Validation failed` and its `fields`). Every router in `@terreno/ai` is built with `publicModelRouter`, which always sets `transformError` to `publicRouteError`, composed after any `transformError` the host passed; Biome (`ai/biome/public-model-router.grit`) refuses a bare `modelRouter` in the package, `ai/biome/error-provenance.grit` refuses a cast (`as never`, `as any`) in a title, code or detail handed to `chatError`, `publicDetail` and the other entry points, and `ai/biome/literal-cast.grit` refuses a cast to a string literal type anywhere in the package. `@terreno/api`'s fixed titles and codes (`Access denied` / `action-access-denied`, `Query parameter not allowed` / `query-param-not-allowed`, `Invalid cursor`, `Delete conflict` and the rest) are registered kinds, so they pass from any source, while their details (which can quote the caller's id) are dropped; a router error with a built title, such as the permission check's `Access to GET on GptHistory:<id> denied for <user>`, becomes the status's title. A host's own `endpoints` routes and a host's `transformError` follow the same rule, and only the authentication middleware's bare `Unauthorized` is passed through for the app's 401 handler. A timed-out handler answers 504 and its row says `Action timed out`. History hooks (`preCreate`, `preUpdate`, `responseHandler`, `queryFilter` and the rest, also run by sync pushes) follow the same rule. A history hook that throws a Mongoose `ValidationError` (or any error that is not an `APIError`) answers a fixed 500 (`detail: "prompt-failed"`, `meta.errorRef`), not the 400 with `fields` that `@terreno/api` gives a `modelRouter` without these hooks; to answer a 400, throw an `APIError` with `fields`. An error that carries `meta.fields` is sent to the client with them and `disableExternalErrorTracking: true`, so error tracking never receives field messages, which can quote what the client sent.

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

With asks on, a host tool with the AI SDK's `needsApproval: true` runs only after the user approves it: the turn pauses on a server-made `confirm` ask. `asks.approvals` sets that ask's input per tool name, as `(input) => ConfirmAskInput` (`ApprovalAskInput`); without an entry, the ask is "Allow &lt;toolName&gt;?" with the tool's description. With asks off, such a tool never runs. A `needsApproval` predicate (`(input, {messages, toolCallId}) => boolean`) is evaluated per call on both engines: a call it passes runs without an ask. With asks off, the durable engine keeps offering a predicate tool, and a call the predicate marks does not run: the model gets `{approved: false, reason: "approval_unavailable"}`. See [Approval asks](agent-ui-asks.md#approval-asks).

With `asks` on, pass the same options to `addGptHistoryRoutes` as `chat` to add the non-streaming [headless endpoints](#addgpthistoryroutesrouter-options) for clients that do not read server-sent events.

#### `/gpt/prompt` body

| Field | Type | Description |
|-------|------|-------------|
| `prompt` | string | The user's message. Required unless `askResponse` is sent. |
| `historyId` | string? | Continue this conversation; omit to start one. A well-formed 24-hex id that names no history starts a new chat under that id, owned by the caller (the client mints it, so a send cut before any frame can resume by id); two first sends with the same new id create one history. An id another user owns is 403, a soft-deleted id 404, a malformed id 400 (including a falsy value such as `""`, `0` or `false`; `null` is read as omitted). Required with `askResponse`, which never creates a history (unknown id is 404). These checks hold on both engines in demo mode too (no AI service and no `createModelFn`): a refused history never gets the demo reply, and a minted id gets it without a history being saved. |
| `askResponse` | object? | The answer to the pending ask: `{toolCallId, action, content?, reason?}`. Read only when `asks` is on. Send it instead of `prompt`, without `attachments`. See [Answer an ask](agent-ui-asks.md#answer-an-ask). |
| `surface` | `"full"` \| `"compact"`? | Where the user reads and answers. Default `"full"`. `"compact"` is a watch or another small screen: the model gets only button-sized asks and is asked for replies of at most two short sentences. Any other value returns 400. See [Compact surface](agent-ui-asks.md#compact-surface). |
| `systemPrompt` | string? | System prompt for this turn; the default system prompt, the registry `systemPromptName` prompt, and project context are prepended |
| `attachments` | array? | `{type: "image" \| "file", url, mimeType, filename?}` items added to the user message |
| `model` | string? | Model id passed to `createModelFn` or `createServerModelFn`. On the durable engine a `model` that is not a string, that `isModelAllowed` refuses, or that the harness's `models` resolver throws on answers 400 `model is not available` before anything is stored, so the chat keeps the model it last used. |
| `projectId` | string? | Project whose context and memories are prepended to the system prompt; saved on a history that has none, on both engines (on the durable engine in the transaction that starts or queues the prompt's or answer's turn, so a queued prompt's project is stored before `{queued}`), so later turns keep it |
| `interrupt` | boolean? | Stop the reply this conversation is still streaming before running this prompt. See [Interrupting a reply](#interrupting-a-reply). Ignored when no reply is streaming. |

#### SSE events

`/gpt/prompt` streams `data: <json>` lines, one event object per line. `{askResolved}` is sent when an answer is stored, before the model runs. `{started}` is sent when the model produces its first part and the reply row is saved, before any text from that part. On a prompt that is not answering an ask, `{started}` is first. `{ask}` and `{done}` come last. With `uiBlocks` on, `{text}` is the finished document and comes before `{ask}`.

| Event | Shape | When |
|-------|-------|------|
| `{started}` | `{started: true, historyId, streamId, requestId?}` | Sent when the model produces its first part and the reply row is saved. A reload can resume this `streamId`. `requestId` echoes the send's `x-request-id` (on both engines, and on a durable-engine repeat of that send), so a client confirms a send only on its own turn's `{started}`; a send without the header gets none. It comes before text from that part. A model that fails before any part sends no `{started}`. The demo reply does not send it. |
| `{askResolved}` | `{askResolved: {toolCallId, action}}` | The turn answered the pending ask, or cancelled it because a new `prompt` arrived. Asks only. |
| `{text}` | `{text: string}` | A step's text, sent when the step ends. Text from a step that calls a tool is dropped, unless that text parses as a block document and the turn has no other text. A trailing JSON `"action"` blob is stripped. With `uiBlocks` on, this is the final document: sent once, after id-fill, repair, and sanitizing, and before `{ask}`. |
| `{toolCall}` | `{toolCall: {toolCallId, toolName, args}}` | The model called a host tool (route, request, or MCP). Never sent for ask tools. |
| `{file}` | `{file: {filename, mimeType, url, toolCallId?}}` | A host tool result had a `fileData` data URL. Sent before its `{toolResult}`. `toolCallId` (durable engine only) names the call whose result sent it. `filename` defaults to `document` and `mimeType` to `application/octet-stream`. |
| `{toolResult}` | `{toolResult: {toolCallId, toolName, result}}` | A host tool returned. `fileData` is removed from `result`. For a tool whose approval was denied, `result` is `{approved: false, reason}`. Never sent for ask tools. |
| `{image}` | `{image: {mimeType, url, toolCallId?}}` | The model generated an image; `url` is a `data:` URL. Each data URL is sent once. `toolCallId` (durable engine only) names the tool call whose result sent it; an image the model returned inline in its answer has none. |
| `{ask}` | `{ask: {toolCallId, kind, input, simple, origin?, toolName?}, historyId}` | The turn paused on an ask. Sent after the turn is saved. `historyId` is the conversation that waits on the ask, so a new chat's ask can be answered before `{done}`. An [approval ask](agent-ui-asks.md#approval-asks) adds `origin: "approval"` and the host `toolName`. Asks only. |
| `{error}` | `{error: string, errorRef?, refused?}` | The model stream reported an error, or the turn failed after the stream started. `{done}` still follows. On the durable engine every `{error}` carries `refused`: `false` once the prompt was accepted, `true` when the request ended before acceptance (nothing was recorded; a `{done}` may still follow, as when a chat's key is not held in demo mode). The legacy engine sends no `refused`. |
| `{interrupted}` | `{interrupted: true}` | Another prompt with `interrupt: true` stopped this turn. `{done}` follows; no `{error}` is sent. |
| `{queued}` | `{queued: true, requestId, historyId}` | Durable engine only: the prompt was accepted and waits behind the running turn (also a Send now prompt, before the turn it stops ends). Sent once, as soon as the prompt is queued, so the client can treat the prompt as sent and a later Send now is not held behind it; the prompt's own frames follow when its turn starts. `requestId` is the request's `x-request-id` (or the one the server generated). A repeat of a request that is already queued sends it again, once, while it waits for the queued prompt's turn, since the first one may never have reached the client (D57). The legacy engine never queues and never sends it (D54). |
| `{replace}` | `{replace: "text", text}` | The assistant document after the server changed text the client already has: a missing actions `id` was filled in, `repair: true` rewrote the document, or `uiBlocks.html` sanitized it. Sent before `{blocks}`. With `uiBlocks` on, the first send is `{text}` of that finished document, so `{replace}` is not sent for it. |
| `{blocks}` | `{blocks: {ok, errors, warnings}}` | The final assistant text checked as a block document. Sent after the text and before `{done}`, only when `uiBlocks` is on and the turn produced text. |
| `{view}` | `{view: GptChatViewState}` | Durable engine only, and only when the request sends `x-terreno-chat-view: 1`: the chat as it stands (messages, streaming reply with its `media`, the `{image}` and `{file}` frames the turn's tools sent so far, queued count, pending ask, status). The pending ask is always the history's current one, so replaying an older finished turn never brings back an ask the user already answered. A file a tool returned stays in the finished transcript as a `file` content part beside its result when it is a stored key or a link (a file kept as a data URL does not, so its bytes never reach the history). Each streamed `media` item names the tool call that sent it (`toolCallId`): on the durable engine every `{image}` and `{file}` frame a tool result sends carries its call's `toolCallId` inside `image` or `file`, so parallel calls keep their own media, and a frame without one is filed under the latest call, and a kept file carries its `id` and, once its pieces expired, `expired: true` with an empty `url`, as its `{file}` frame does. The idle view a turn ends with lists the files the transcript cannot hold in `downloads` (`[{file, toolCallId, toolCallOccurrence}]`, where `toolCallOccurrence` counts from 1 which of the turn's calls with that id sent the file, for a provider that reuses a call id within a turn), also for a client that joins after the turn ended, so a reload keeps the latest turn's downloads until their pieces expire (an earlier turn's leave the view once a later turn ends). Each call's file is listed once per call occurrence, so two calls that return the same bytes, or the same bytes under two names, are two downloads; a late join's copy of a file the turn's recorded frames already hold is listed once. While a turn runs, a busy view's transcript leaves out the text of that turn's projected reply, even before its replay has streamed any text, so a resume from the turn's start shows the reply once, as it streams. Every saved row keeps its stored index: the followed turn's reply row keeps its place with its text blanked, and a text-only one is left out only when it ends the transcript, so a view that follows an earlier turn shows that reply once and never shifts a later reply a client rates by index. See [Chat on the harness](ai-harness.md#chat-on-the-harness). |
| `{done}` | `{done: true, historyId?, title?, pendingAsk?}` | Last event of every turn that started streaming, also after `{error}`. `historyId` is missing only in the demo response and when a failed new chat could not be saved. `title` is set once the conversation has one, and is the title the history holds when the turn ends: a rename that lands while a title is being generated wins, and is what `{done}` reports. `pendingAsk: {toolCallId, turnTaskId?}` when the turn waits on an ask; on the durable engine `turnTaskId` names the turn that asked it, also when a failed answer put it back. |

When a turn fails after the stream starts, before the model's first chunk or partway through, the stream sends `{error}` then `{done}` with `historyId`. The turn keeps what the client already saw: the user's message, host tool rows, and any partial assistant text, saved with `status: "error"`. An empty placeholder is removed. An ask the failed stream had started is dropped. When the turn after an answer fails before the client gets any text (the model call fails, the per-request key is missing on the instance that runs it, the context is over the window, or a step throws), tool result, or ask, the answer is undone: the stream is `{askResolved}`, `{error}`, `{done, pendingAsk}`, the ask is pending again, and the same answer can be sent again. When it fails later, the stream is `{askResolved}`, `{error}`, `{done}` and the answer is kept: the ask stays answered and sending it again returns 409. On the durable engine the undo happens in the commit that fails the turn (the conversation waits on the call again, the answer's message and result row are removed, and `pendingAsk` and the row's `ask.status` are restored), only for an answer to an ask sent without a new prompt, and the failed stream also sends `{ask}` before `{done, pendingAsk}`; both name the turn that asked the ask (`turnTaskId`), never the failed answering turn, so the restored card's answer is accepted. A resume of that failed turn ends the same way with the same ask, read from the turn itself, even after a later turn asks something else or the ask is answered. Send a new `prompt` to continue. On the durable engine the partial text also stays on the stream (no `replace` frame clears it before `{error}`), and the next turn's model request contains it. See [Agent UI Asks](agent-ui-asks.md#answer-an-ask).

Errors raised before the stream starts return JSON `{status, title, detail, fields?}` instead: 400 for an invalid body, 403 for another user's history, 404 for a soft-deleted `historyId` (or an unknown one with `askResponse`), 409 for an answer to an ask that is not pending, 404 for a `files` answer to a chat whose delete started (its bytes are checked against the closed chat before any upload or pieces write and again after the pieces land, so no file bytes are kept for it; files uploaded before the chat closed stay in storage), and 500 otherwise. A `prompt` never gets 409: when another request resolved the ask it meant to cancel, it goes ahead as a normal message. [Agent UI Asks error responses](agent-ui-asks.md#error-responses) lists the ask cases.

#### Attachments

Each `attachments` item is `{type: "image" | "file", url, mimeType, filename?}`. The `url` must be `http(s):` or `data:`. Client-only URLs (`blob:`, `file:`, `content:`, `ph:`) return `400` before streaming starts, because neither the model provider nor a later page load can read them. Upload the file with `POST /files/upload` first, or send it as a `data:` URL.

When `fileStorageService` is set, `data:` attachments are uploaded with `FileStorageService.upload`. The saved user prompt then stores the storage `url` plus `gcsKey`, not the base64 payload. The model still receives the original data for that turn. On later turns, a part whose `gcsKey` names a live `FileAttachment` owned by the conversation's owner is sent to the model as a 1-hour signed URL; any other part keeps its stored `url` and is not signed. A custom `fileStorageService` whose `upload` does not create `FileAttachment` records therefore gets no signed URLs on later turns. A failed upload returns `502 Attachment upload failed` with `detail: "upload-failed"` and an `errorRef` (in the JSON body, or on the `{error, errorRef}` frame of an open stream), on both engines; the log gets only the error's name and that ref, never the storage error's text. Every upload to storage (a prompt's attachment, an ask's files answer, a tool's file, a generated image, `/files/upload`, a skill package's files) fails this way, and a failed skill file delete is logged by file ref and `errorRef` (D43). The SDK's default stream `onError`, which prints the provider's error to `console.error`, is replaced on every `streamText` call: each caller reads the error from its stream and redacts it there (D31). Without storage, attachments are saved as sent. On the durable engine, attachments become `file` parts of the harness user message, `GptHistory` projects them as `image` or `file` content, and a prompt with `askResponse` plus `attachments` returns `400`. An uploaded attachment keeps only `url` and `gcsKey`, never its bytes: each model request, on whichever instance runs the turn, sends it as a fresh signed URL (or its downloaded bytes when the service has `download` but no `getSignedUrl`) once its `FileAttachment` is found to belong to the conversation's owner; otherwise the stored `url` is sent. Images reach the model as image parts. An image with no `mimeType` is stored as `image/*`, which is never sent as a type: the type comes from a `data:` URL, or the AI SDK reads it from the bytes.

On the durable engine, asks and `needsApproval` host tools (with `asks` on) pause the turn through the harness's client-side tools: each `ask_<kind>` is a tool without `execute`, and the turn ends with `{ask}` then `{done, pendingAsk}`. `GptHistory.pendingAsk` is projected when the turn finishes; the conversation's `pendingToolCall` is the source of truth, so an `askResponse` still works after a restart or when the history has no `pendingAsk`. `askResponse` answers it (`{askResolved}` first); a stale or already-answered ask returns `409`, another user's history `403`. An answer is bound to the call the route read and checked, by its call id and the turn that made it: a provider can reuse a call id in a later turn, so a delayed answer never consumes the later call, and the claim that starts the answering turn matches both (D55). The `{view}` frame's `pendingAsk` is `{toolCallId, turnTaskId}`, and `GptHistory.pendingAsk.turnTaskId` names the same turn; send `askResponse.turnTaskId` with it, and an answer that names an earlier turn's ask gets `409`. A `prompt` sent while an ask is pending cancels it with `user_sent_message`, settling the call pending when its turn starts, never one with the same id read earlier. An approval ask is built for the surface of the turn that asked (the conversation's `pendingToolCall.surface`), as the legacy engine builds it, also when it is rebuilt after later turns. A denied approval returns `{approved: false, reason}` to the model and the stream carries that as a `{toolResult}`. `interrupt`, queueing and `abort` are described under [Interrupting on the durable engine](#interrupting-on-the-durable-engine).

`fileUploadsEnabled` turns uploads off without removing storage. Pass `false`, or a function that returns `false`, and any prompt that includes attachments returns `403 File uploads are disabled` before streaming. A `files` ask answered inline (data URLs) on the durable engine is accepted while uploads are off, but its files never go to storage: their bytes are kept beside the answer for the turn that reads them. Omit it, or pass `true`, to leave uploads enabled. The example app wires this to the `file-uploads` feature flag.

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

A send is idempotent on its `x-request-id` header (up to 128 letters, digits, `_`, `.`, `:` or `-`). The legacy engine uses it as the reply's `streamId`; a repeat with the same id for the same history saves nothing and streams that reply as the resume stream does (`{resumed}`, its text, `{done}`), and a repeat that arrives while the first is still preparing on the same instance waits for its reply row. With a `historyId`, the send first claims its owner, history and request id (a `GptRequestClaim`), so a repeat on another instance, even before the first saved anything, waits for that reply and streams it instead of running again; it runs only when the first failed (released its claim) or went stale (D53). The request holding a claim keeps it alive every third of the two-minute stale window while it runs, on both engines, so a live request with a slow first part (a long upload, a slow model) is never taken over; a claim goes stale only when its holder stopped (it died). A repeat that takes a claim reads the request's reply (legacy) or turn and queue entry (durable) again before it runs, and joins or streams it instead when the holder finished and released between the two reads. A holder releases or keeps alive only its own claim, never one taken over since (D57). A legacy request whose claim was taken over while it stalled saves nothing when it wakes: it checks its claim before its first write, and that write appends only while no row carries its request id, so it ends with a 409 `send-superseded` `{error}` and the request that took it over answers the send (D86). A stale holder whose turn fails before it saved anything checks its claim first, so it also ends as `send-superseded`, never with the turn's own `{error}` frame or a failed-save log line. A legacy request whose turn failed with nothing saved under its request id (a turn that failed before saving its reply, a failed answer that put its ask back, a save that never landed) turns its claim into a failure marker before it frees it: for ten minutes, a repeat with the same id on any instance gets `{error: "prompt-failed"}` then `{done}` (with `historyId` and the ask's `pendingAsk` when the chat waits on one) instead of running the prompt again, and after that it runs. The failure's own text is not kept, since a provider's message can quote the conversation. A request that saved its reply leaves no marker, and a new send always has a new id. `GET /gpt/histories/:id/stream?streamId=<requestId>` on the legacy engine follows a send whose claim another instance holds before that holder saved a row: while the claim is live it waits for the row (up to `streamStaleAfterMs`, default 60 seconds) and then streams it, it answers `{error: "prompt-failed"}` then `{done}` when the claim turns into a failure marker, and with no live claim it ends at once with `{done}` as before (D86). A send without a `historyId` is not claimed. The durable engine keys the turn on it: a repeat of an id the conversation already accepted (its turn started, it is queued, or its message is saved) joins that turn on any instance, without uploading its attachments again, binding its key again or interrupting anything, so a repeated Send now never stops the turn it started.

On the harness engine (a history linked to a conversation) the route reads the conversation's event log instead of polling the history, so any instance can serve it. `Last-Event-ID` (or `lastEventId`) resumes after that frame and sends each later frame once. Frame ids address single frames: the first frame an event sends has the event seq as its id, and each further frame of the same event gets `seq.k` (a tool result then its `{image}`: `41`, `41.1`; a turn's last frames: `57`, `57.1`, `57.2`). A turn's ending (finished or stopped) always numbers its reply text slot: `57` is the reply text frame, and when the ending sends no text the id `57` is taken without a frame, so its `{error}`, `{ask}` and `{done}` are `57.1`, `57.2`, … on every stream, whatever text the client was sent before. The POST stream and a resume number frames the same way, so a client cut between two frames of one event gets exactly the frames after it; a client that already had `{done}` gets `{done}` again. Send the id back verbatim. Without it, `offset > 0` gets the whole reply so far as `{replace: true, text}`, as on the legacy engine (offset 0 gets the turn so far as plain frames), then live frames. With `uiBlocks`, whose reply is held until it is validated, `offset > 0` (or a cursor whose event expired) gets that reply as one `{replace: true, text}` when the turn finishes (also when it is empty), never appended text; a stopped turn gets `{replace: true, text: ""}` before `{interrupted}`, so no stale placeholder stays (D37). A finished turn ends at once, the way its original stream ended: the reply that stream showed (with `uiBlocks`, the validated document, not the stored text with its validation errors appended), `{ask}`, `{blocks}`, then `{done}`; the POST stream and resume share that ending. A `streamId` that is not a turn of this conversation, including a legacy UUID stream id, is ignored, and the stream follows the latest turn. `streamId` is the turn task id the stream's first frame reports. A turn whose runner died is finished by another harness once its lease expires, and the stream ends with `{done}` when that turn does. With `uiBlocks` the stored reply is sent once instead of deltas. A cursor past the conversation's last event (an id no stream sent) counts as having every frame through that event, and a cursor past the followed turn's end gets that turn's ending again, ending with `{done}`, so such a stream never stays open; an id whose numbers are past the safe integer range is ignored, as if none was sent (D86). A cursor whose event has expired still follows the turn that was running at that event (the latest turn started at or before it), never a newer turn. Because the client's text of that turn is then unknown, a stream without `x-terreno-chat-view` first sends `{replace: true, text}` with the text the log still has, so the reply is never shown twice. A cursor in a turn that started after the one `streamId` names wins over `streamId`: the stream follows the cursor's turn. A client that joins a turn without a cursor, running or finished, gets the turn so far: its text (one frame per run of text), tool calls, results and media, each with its event id, then (for a finished turn) its ending, numbered exactly as a cursor resume numbers it, so any id it sent resumes exactly; with `x-terreno-chat-view: 1` the first `{view}` carries them instead, with stored media signed as the POST stream signs it, and without a model's inline image that the view's transcript already shows; a cursor cut just before that image's event does not send it again either (its frame id is taken without a frame). The stream wakes on the process's shared change stream on the event log and re-reads the log at least every second (polling from 50 ms up to 500 ms when the change stream is unavailable). It stops reading the log as soon as its response closes (the client went away), even mid-wait; the turn goes on. A chat with no turn (an untouched migrated chat) ends at once with `{done}`, carrying `pendingAsk: {toolCallId}` when the history waits on an ask; every `{view}` takes its pending ask from the history, so such a chat's first view shows the ask as pending. The stream only reads: the turn validates its blocks reply, records its pending ask and titles the chat itself, before it finishes. A stored file whose URL fails to sign is sent with its stored URL, and the log gets `Could not sign stored attachment URL` with a file ref and an `errorRef`, never the storage error; the POST stream, every resume, every `{view}` and the history read sign this way (D43). When reading the log fails, the stream sends `{error: "resume-failed", errorRef}` then `{done}`, and the server logs only the error's name with the same `errorRef`, never the storage or database error text. The legacy engine's resume does the same. On `/gpt/prompt`, any failure that is not an `APIError` (a storage, database or provider error) is answered with `{error: "prompt-failed", errorRef}` on an open stream, or a 500 whose `detail` is `prompt-failed` with `errorRef`, and only its name and that ref are logged. On the durable engine, every `{error}` frame on a `/gpt/prompt` stream states `refused`. `refused: true` ends a stream before the server accepted the prompt (started or queued its turn): nothing of the prompt was recorded, so a client neither resumes nor waits for it. `refused: false` is a turn that was accepted, recorded and then failed, even when the `{error}` comes before `{started}`; resume it by its history. The legacy engine's `{error}` frames carry no `refused` field. A request a retry took over while it was being prepared (its process stalled past its `x-request-id` claim's heartbeat) answers 409 `A retry of this request took it over` before it binds a key or starts a turn, and deletes the files it uploaded. A resume that fails before its stream opens answers a 500 whose `detail` is `resume-failed`, with an `errorRef`.

`GET /gpt/histories/:id/stream` re-attaches after a reload or remount. Pass `offset` as the number of characters the client already shows, usually the stored placeholder `text`. The endpoint polls the stored history (`streamResumePollIntervalMs`, default 500 ms), so it works across server instances. A `streaming` reply with no update for `streamStaleAfterMs` (default 60 s) is marked `error`. Without `streamId` it follows the reply still streaming or, when the latest reply was stopped, that `interrupted` reply: it sends the stored text, then `{interrupted: true}` and `{done}`, with no `{error}`. A follower whose reply is interrupted while it watches ends the same way.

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

#### Interrupting on the durable engine

With `harness` set, the same `interrupt: true` contract runs on the harness conversation:

- `interrupt: true` first queues the prompt at the head of the conversation's queue
  (`queueFirst`), ahead of prompts queued before it, then aborts the turn that was running when
  it queued, so the prompt's turn is the next to start and a turn that started after it is
  never stopped. That turn is read by the same write that queues the prompt
  (`HarnessSubmitResult.queuedBehind`), so a turn that ended, and a queued turn that started,
  between the request's arrival and its queueing is never the one stopped or the one missed (D53). A request that fails before its prompt queues (a bad model, an invalid body)
  leaves the running turn alone. The stop is recorded with the queued prompt in that same
  write, so it survives the request: a retry with the same `x-request-id` that finds the prompt
  still queued stops that turn, and when no retry comes, the harness's recovery sweep stops it
  after 30 seconds (D64).
- The abort uses `harness.abort`, which reaches
  a turn running on another instance. The reply it was streaming is saved as an `interrupted`
  row with its partial text, and also added to the conversation so the new turn's model
  request contains it. Each tool call the turn left unanswered gets a
  `{cancelled: true, reason: "interrupted"}` result row, whose `streamId` names the stopped
  turn. A call is matched to its own result by order, never by id alone, so a call that reuses
  an id an earlier turn or step already answered still gets one; the view, the projection's ask
  rows, a restored answer, the legacy engine's stop and tool spans, and the migration's pending
  ask follow the same rule (D45). A turn stopped before it streamed any text
  or made a tool call still gets an empty `interrupted` row (history only, so a reload or another
  browser shows it as Stopped). The stopped stream ends `{interrupted: true}`,
  `{done}`. A turn whose abort does not return within `interruptWaitMs` (default 10 s), because
  its runner has not stopped yet or an abort handler is still running, is ended at that deadline:
  the stop saves the reply it streamed so far as its `interrupted` row (with no time limit; when
  that save fails, the stop fails and the old turn keeps running), then the turn task is
  committed `aborted` (`harness.forceAbort`) and the conversation is freed, so the new prompt
  starts at once instead of queueing behind the old turn. When the abort's own handler later
  reads more of the stopped reply, it updates that same row and conversation message; the reply
  is never recorded twice, and once a later turn has written, a late write only grows that row
  and never appends one after the later turn's rows. The new turn's model request contains the text saved at the deadline. "So far"
  is the text in the event log plus, when the turn runs in the process that took the stop, the
  text that process streamed and has not written yet (a stalled or slow delta write). When the
  turn runs in another process and none of its text was written by the deadline, no
  `interrupted` row is saved at the deadline; the abort's handler records it later if the runner
  writes the text, and otherwise the stopped turn leaves no reply.
- A prompt without `interrupt` while a turn runs queues on the conversation (`whenBusy: "queue"`)
  and its stream attaches to its own turn when that turn starts. The queued prompt keeps its own
  attachments, prompt-registry versions, trace fields (`sensitive`, `sessionId`, `traceId`),
  `model` and turn settings; they apply when its turn starts, so queueing never changes the turn
  running before it.
- `POST /gpt/histories/:id/abort` (owner or admin; body `{reason?, scope?: "foreground" | "all"}`,
  default `foreground`) stops the active turn. `reason` is accepted and ignored: every Stop
  records the fixed reason `interrupted`, so no free text from the request is stored in the
  task's outcome or its trace. `all` also aborts every background task the
  conversation owns. The turn's stream ends `{interrupted: true}`, `{done}`; the response is
  `{aborted: {foreground, background}}`. A conversation with nothing running answers `409`
  `harness-conversation-idle`. A resume stream on an interrupted turn ends `{interrupted: true}`,
  `{done}`. When the stop recorded more of the reply than the turn's deltas sent (a stop that
  outlasted the runner's delta writes records what the runner streamed from memory), the POST
  stream and every resume send the rest as `{text}` (or the whole reply as `{replace: "text"}`)
  before `{interrupted: true}`, with the same frame ids.
- `DELETE /gpt/histories/:id` on the harness engine first closes the conversation (it sets
  `closed`, so no turn starts or queues on it from then on, even for a prompt another request
  already admitted) and drops the chat's queued prompts (each
  waiting prompt's stream ends with no reply), then aborts the chat's running turn and
  background tasks (as `abort` with `scope: "all"`, on any instance; nothing running is not an
  error), so the turn writes nothing more, then soft-deletes the conversation. The delete reads
  the history's link again after its soft delete, so a first send that linked an empty history
  meanwhile has its conversation closed too; a first send that links an empty history, or
  migrates a non-empty one, after the soft delete is refused (404) and runs no turn. A delete
  whose read came before such a link (it bumps the history's `__v`) answers `409`
  `delete-conflict` and deletes nothing; a retry deletes the chat and closes its conversation.
  The close happens in `preDelete`, before the history's soft delete and after the host's own
  `preDelete`, and the host's `postDelete` runs last: a crash or a failing host hook at any
  point never leaves a deleted history with an open conversation. When the soft delete itself
  fails after the close (a `409` `delete-conflict` or a write error), the chat is reopened, so the
  listed chat takes prompts again, unless another delete of it is still in flight (each delete
  holds a token in the conversation's `deletesInFlight` until it finishes; the reopen is one write
  conditional on the failed delete's token being the last, D78); the prompts the close dropped
  from its queue stay dropped. A token records when its delete started: when a process exits
  between the close and the soft delete, nothing is left to give the token back, so the next
  prompt to that still-listed history reopens the chat once every token it holds is older than
  10 minutes (a delete still in flight keeps it closed). A
  failure to close the conversation answers a retryable `503` with no error text and deletes
  nothing. A delete inside a sync or bulk transaction that rolls back after its soft delete
  succeeded is not reopened at once: the chat stays closed (read-only, every send `404`) until a
  retried delete finishes it, or its first prompt 10 minutes later reopens it (D73). A delete
  writes its soft delete only while it still holds its token, renewing the token's time in the
  same write: a delete that stalled past 10 minutes while a prompt reopened the chat deletes
  nothing and answers a retryable `409` `delete-superseded`. A conversation a delete closes after
  its soft delete (a first send linked it meanwhile) is closed under the delete's token too, so a
  process lost before the cleanup ends leaves a record the sweep finishes from. An instance
  without a harness (a rollback or mixed deployment) cannot stop a turn or background task,
  and never guesses which runners the fleet has: it finishes a delete only when the chat owns no
  unfinished task anywhere in its task trees (a child a finished turn left counts), and otherwise
  leaves the conversation closed with its kept files and its token for a harness instance.
  Harness instances sweep abandoned deletes from the runner's heartbeat (the `InProcessRunner`
  owner, or every `JobsRunner` dispatcher), and each delete starts a sweep too, stopping the
  chat's active turn and background tasks and finishing the delete. No sweep renews a token, sweeps age tokens by the database's clock, and they
  take the oldest delete first; a sweep on an instance without a harness reads only the deletes it
  can finish. A prompt or sweep that reopens a chat releases a token only while it is still
  older than 10 minutes in that same write, so a delete that just passed its fence keeps the
  chat closed. After a full rollback (no harness runner of any kind left), a held delete keeps
  its chat closed and its kept file bytes until an operator runs
  `finishChatDeletesWithoutHarness()` (exported from `@terreno/ai`), which fences every
  unfinished task of each such chat (a runner that comes back never claims one, and its
  approvals leave the inbox) and finishes the delete, skipping a chat whose task still runs
  under a live lease (D85).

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
| `/gpt/histories/:id/turn` | POST | `IsOwner`; admins who do not own the history get 403 | Runs one chat turn to completion with the `chat` options and returns it as JSON. Body: one of `{prompt}`, `{askResponse}`, or `{toolCallId, buttonId}`, plus `surface`. An answer or a button press is bound to the turn that asked, as on `/gpt/prompt`: it may name `turnTaskId` (in `askResponse`, or beside `buttonId`), which `pendingAsks` and the history's `pendingAsk` carry on the durable engine; one naming another turn's ask gets 409, and one without it is bound to the turn of the ask the history shows when the request reads it (D61). The turn finishes and saves even if the client disconnects. With `harness` every headless turn runs on the durable engine; a history with no `conversationId` is migrated (or linked) first. There the request waits at most `headlessTurnTimeoutMs` (default 10 minutes) for its turn to be prepared (host hooks such as `defaultSystemPrompt` included), start and finish, or until the client leaves, and answers 504 when the turn has not finished by then; the turn keeps running and its reply is saved on the history. A prompt that waited in the chat's queue and was dropped because the chat was deleted answers 409 `prompt-dropped` (on `/gpt/prompt`, an `{error: "The prompt was dropped before it started"}` frame ends the stream). A failure that is not an `APIError` built by the chat answers a fixed 500 (`detail: "prompt-failed"`, `meta.errorRef`), and no error these routes hand to `@terreno/api` carries a cause or failure text, so its log line and error tracking hold none. |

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

`AIAdminApp` (from `@terreno/ai/admin`) contributes `GptSkill` to the admin panel as **AI → Skills** at `/gpt/skills`: `adminFilter` limits it to `scope: "global"`, and `scope`, `userId`, and `files` are hidden, so an admin create saves a global skill and admins never see users' personal skills. With RBAC `accessControl` on `AdminApp`, the model's resource is `adminGptSkill`; declare it (`adminGptSkill: ADMIN_MODEL_ACCESS`) or the model is hidden.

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
| `isModelAllowed` | `(modelId) => boolean`: the app's model allowlist. A durable-engine `/gpt/prompt` whose `model` it refuses answers 400 `model is not available`; omitted, every model the `models` resolver builds is allowed. |
| `defaultSystemPrompt` | App-wide default system prompt, put first in every chat turn. A string, or `({req}) => string \| undefined` (sync or async), such as `configurationPromptGetter(AppConfig, "ai.systemPrompt")`. See [Default system prompt](#default-system-prompt) |
| `demoMode` | Not read. The routes send a canned demo reply whenever no AI service resolves |
| `fileStorageService` + `gcsBucket` | Enable file upload routes, durable `/gpt/prompt` attachments, and `files` ask answers that name uploads by `fileId` |
| `fileUploadsEnabled` | `false` or a function returning `false` rejects uploads and chat attachments with `403`. Omit to leave uploads enabled |
| `mcpService` | Enable MCP routes and tool discovery in chat |
| `tools` | Static Vercel AI SDK tool definitions for chat |
| `toolChoice` | `"auto"` \| `"none"` \| `"required"` (default `"auto"` when tools present). On the durable engine it is written to the conversation's `agent.toolChoice` when each turn starts and sent with every model request that offers tools |
| `maxSteps` | Max tool-calling steps (default 5). On the durable engine, when set, it is written to the conversation's `agent.maxSteps` when each turn starts; when unset the registry agent's `maxSteps` applies (default 10) |
| `titleModelId` | Cheaper model for conversation title generation |
| `systemPromptName` | Observability prompt registry name used as the default system prompt. Its body is prepended to the request's system prompt, and the trace records the version. Skipped when no `ObservabilityApp` is registered, the label has no version, or an admin request selects `promptName` |
| `systemPromptLabel` | Registry label read for `systemPromptName` (default `production`) |
| `openApiOptions` | Passed to route OpenAPI builders. Defaults to the OpenAPI instance `TerrenoApp` passes to `register` |
| `projects` | Default `true`. `false` skips the `/gpt/projects` routes, so `AiApp` never registers the `Project` model |
| `skills` | `true` mounts [`/gpt/skills`](#addskillroutesrouter-options) and offers skills in chat ([Skills in chat](#skills-in-chat)). Default off |
| `imageGeneration` | `{model, modelId, stylePrompt?, maxCallsPerTurn?}` adds the built-in `generate_image` tool ([Image generation](#image-generation)). Default off |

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
| `sensitive` | inherited | Explicit value wins; otherwise the resolved prompt version's `sensitive`. A sensitive call's `AIRequest` stores `[sensitive]` for its prompt and reply, and a failure as `[sensitive] The model call failed` with `metadata.errorRef`; its `metadata` keeps only content-free keys (`finishReason`, `rawModelTextCaptured`, token counts), never the system prompt or the error stack (D63); the log line carries only that ref and the failure's shape (error name, status, model), never the provider's message, which can quote the input |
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
| POST | `/ai/observability/traces/test-multi-stage` | Admin-only smoke workflow, registered only with the local trace sink. Uses `ObservabilityApp.aiService`, or `requestAiServiceFactory({apiKey})` when the server service is absent (`apiKey` comes from `x-ai-api-key`); answers **503** with the same missing-key title as playground when neither exists. Body `{input?: string}` (defaults to a built-in sample). Runs two `AIService.generateJsonObject` calls with `skipTrace: true` and named JSON output schemas (`obs-test-multi-stage-call-1` / `call-2`), a deterministic local `text-metrics` `TOOL` stage, then a final `generateJsonObject` synthesis against `obs-test-multi-stage-final`; exports exactly one parent trace with ordered child spans `LLM`, `LLM`, `TOOL`, `LLM` under a `CHAIN` root. LLM span input includes `outputSchema`. Returns `{traceId, output, stages[]}` where `output` is the final schema object (`sentence`, `phrase`, `keywords`, `metrics`). Child LLM failures export an error trace then rethrow |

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
`addGptRoutes({harness})` / `AiApp({harness})` runs `/gpt/prompt` on the harness, with
`GptHistory.prompts` kept as a projection of the transcript (`commitWriters: [projectGptHistory]`),
steering (`interrupt`, queueing, `POST /gpt/histories/:id/abort`), and resume from any instance by
`Last-Event-ID`. `createRequestTools` is not supported there; use `createConversationTools`. `GET /gpt/tools` calls
`createConversationTools` with an empty `historyId` to list the user's tools, so a factory must
not parse `historyId` as an id or read the chat while it builds them (a factory that throws lists
none). Its tools' `fileData` results go through the chat's file adapter, like a route tool's, also
inside a `toolControl` result (the control keeps its handoff). A file a tool returns after its
chat's delete started (the chat is closed or deleted) is dropped, so no bytes come back for a
deleted chat (D86).
A durable tool call that holds the turn's per-request key never passes it on: its successful
result, model output, `output()` text, handoff note and staged documents are stored, traced and
sent with the key redacted, an older result has it redacted when it is replayed for a model
request or a compaction, a `data:` file whose bytes hold it is dropped, and it is redacted from a
file's name and type before upload (D86; [`apiKey`](ai-harness.md#definetool)).
API: [Chat on the harness](ai-harness.md#chat-on-the-harness).
The chat view reducer (`createGptChatView`, `reduceGptChatView`, `viewEventOfFrame`) and
`finalizeInterruptedTurn` (closes the reply a steered turn stopped) are exported from `@terreno/ai`
for hosts that build their own chat view or steering. `createConversationCredentials()` returns a
`ConversationCredentials` store (`set`, `get`, `bindRequest`, `getForRequest`, `remove`) that holds
per-request `x-ai-api-key` values in memory; pass one store as `conversationCredentials` to every
registrar of one app (`AiApp` does), so the headless turn action and `/gpt/prompt` see the same
keys. `toHarnessTools(tools)` converts AI SDK tools (route or MCP tools) to harness tools, passing
the model's `toolCallId` and the model messages that led to the call (`api.loadMessages()`), as
the legacy engine does, and recording a returned `fileData` beside the result. A JSON schema's
`validate`, async or not, is awaited before the tool runs, and the tool runs with the value it
returns; a failing check is the tool's `Invalid arguments` result, as on the legacy engine.
Move existing chats: [Run MongoDB migrations](../how-to/run-mongodb-migrations.md#move-gpt-histories-to-the-durable-harness).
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

The key is `<keyPrefix>/<userId>/<ms>-<name>`. `keyPrefix` defaults to `uploads`. Skill files use `skills/<skillId>` and generated images use `generated`. Every upload creates a `FileAttachment` owned by `userId`.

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

Importing `@terreno/ai` sets the AI SDK's process-wide `globalThis.AI_SDK_LOG_WARNINGS` to a handler that logs each warning's kind, provider and model, never its text, unless the global is already set. It applies to every AI SDK call the process makes, the host's own included. A host that wants its own handler (or the SDK's default output) sets `globalThis.AI_SDK_LOG_WARNINGS` before it imports `@terreno/ai`.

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
