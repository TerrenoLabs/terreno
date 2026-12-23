---
trigger: always_on
---
# @terreno/ai

AI service layer for Terreno apps providing GPT chat, request logging, and admin tools. Provider-agnostic via the Vercel AI SDK (a model library, unrelated to Vercel hosting). This is a **backend-only** package — no React, no UI components, no frontend code.

## Commands

```bash
bun run compile          # Compile TypeScript
bun run dev              # Watch mode
bun run test             # Run tests
bun run lint             # Lint code
bun run lint:fix         # Fix lint issues
```

## Architecture

### File Structure

```
src/
  index.ts               # All package exports
  models/
    aiRequest.ts         # AI request logging model
    gptHistory.ts        # Conversation history model
    index.ts             # Model exports
  routes/
    gpt.ts               # GPT chat streaming and remix endpoints
    gptHistories.ts      # GPT history CRUD via modelRouter
    aiRequestsExplorer.ts # Admin-only AI request explorer
    index.ts             # Route exports
  service/
    aiService.ts         # Provider-agnostic AI service class
    asks.ts              # Ask tools, ask pause/answer bookkeeping, approval asks
    askFiles.ts          # Load and check files named by a `files` ask answer
    chatTurn.ts          # One chat turn, shared by /gpt/prompt (SSE) and the headless turn action
    prompts.ts           # System prompt constants
    index.ts             # Service exports
  types/
    index.ts             # All type definitions
  tests/
    bunSetup.ts          # Test environment setup
```

## AIService

Provider-agnostic AI service using the Vercel AI SDK's `LanguageModel` interface. Consuming apps provide their own model instance.

### Usage

```typescript
import {AIService} from "@terreno/ai";
import {google} from "@ai-sdk/google";

const aiService = new AIService({
  model: google("gemini-3.8-flash"),
  defaultTemperature: 1.0,  // optional
});
```

### Methods

| Method | Description |
|--------|-------------|
| `generateText(options)` | Generate text (non-streaming) |
| `generateJsonValue(options)` | Parse any JSON value via AI SDK `Output.json()` (logged as `json_value`) |
| `generateJsonObject(options)` | Typed object from `jsonSchema` / Zod / `FlexibleSchema` via `Output.object()` (`json_object`) |
| `generateJsonArray(options)` | Typed array via `Output.array()`; model emits `{"elements":[...]}` (`json_array`) |
| `generateTextStream(options)` | Stream text chunks (AsyncGenerator) |
| `generateRemix({text, userId?})` | Reword text naturally |
| `generateSummary({text, userId?})` | Summarize text |
| `translateText({text, targetLanguage, sourceLanguage?, userId?})` | Translate text |
| `generateChatStream({messages, systemPrompt?, userId?})` | Stream chat response |

Structured helpers default to `TemperaturePresets.DETERMINISTIC` and use `JSON_VALUE_SYSTEM_PROMPT` when `systemPrompt` is omitted. They run `doGenerate` text through `normalizeLlmJsonTextForStructuredOutput` (see `parseAiJson`: fences, preamble, first balanced `{`/`[` slice, trailing commas, smart-quote fallback) before the Vercel AI SDK's `Output.*` parsing. On failure, `logger.error` records prompt, system, raw model text, and error details; `AIRequest` rows store `response` (raw text or a sentinel), `error`, and `metadata` (`system`, `finishReason`, `errorStack`, `rawModelTextCaptured`).

Re-exported from `@terreno/ai`: `parseAiJson`, `normalizeLlmJsonTextForStructuredOutput`, `ParseResult` types, plus `Output`, `jsonSchema`, and types `JSONValue`, `FlexibleSchema` (from the `ai` package) for building schemas in app code.

All methods automatically log requests to the AIRequest model.

### Temperature Presets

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

Logs all AI requests with metrics for monitoring and debugging.

```typescript
// Fields
aiModel: string          // Model identifier (e.g., "gemini-2.5-flash")
prompt: string           // Input prompt
requestType: string       // e.g. "general" | "remix" | "summarization" | "translation" | "json_value" | "json_object" | "json_array"
response?: string        // AI response text
responseTime?: number    // Response time in ms
tokensUsed?: number      // Total tokens consumed
userId?: ObjectId        // User who made the request
error?: string           // Error message if failed
metadata?: Mixed         // Additional data

// Static method
await AIRequest.logRequest({aiModel, prompt, requestType, ...});
```

Plugins: `createdUpdatedPlugin`, `isDeletedPlugin`, `findOneOrNone`, `findExactlyOne`

### GptHistory

Persists conversation history with auto-generated titles. A synced collection (`syncPlugin` +
`isDeletedPlugin`) that keeps the default ObjectId `_id`.

```typescript
// Fields
_id: ObjectId                     // Server-made, or client-minted by syncdb idFormats "objectId"
title?: string                    // Auto-generated from first assistant response
userId: ObjectId                  // Owner (required)
prompts: Array<{                  // Conversation messages
  text: string,
  type: "user" | "assistant" | "system",
  model?: string
}>

// Virtual
ownerId                           // Alias for userId (Permissions.IsOwner compatibility)
```

Pre-save hook auto-generates title from first assistant response (first 50 chars).

- History ids are ObjectIds; `AIDataset.historyId` is an ObjectId too. Validate a client-sent
  id as 24-character hex before `findById` (400 `historyId is not valid`). Sync clients that
  create histories set `idFormats: {"gpt/histories": "objectId"}` on `createSyncDb`.
- `syncPlugin` throws on `GptHistory.deleteMany` / `updateMany` / hard deletes / upserts and on
  query writes without `_id` in the filter. Write by `_id`; tests clean up with
  `GptHistory.collection.deleteMany({})`.

## Routes

### addGptRoutes(router, options)

```typescript
import {addGptRoutes} from "@terreno/ai";

addGptRoutes(router, {aiService, openApiOptions: options});
```

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/gpt/prompt` | POST | SSE streaming chat with history persistence |
| `/gpt/remix` | POST | Non-streaming text remix |
| `/gpt/histories/:id/stream` | GET | SSE resume of an in-flight `/gpt/prompt` reply |

All require authentication. `/gpt/prompt` accepts `{prompt, historyId?, systemPrompt?, attachments?}` and streams via Server-Sent Events. Attachment URLs must be `http(s):` or `data:` (client-only `blob:`/`file:` URLs get 400); with `fileStorageService`, `data:` attachments are uploaded and history stores `url` + `gcsKey`. `fileUploadsEnabled: false` (or a function that returns false) rejects uploads and attachments with 403. The reply is persisted as a `status: "streaming"` assistant prompt with throttled partial text, so clients can resume after a reload. See `docs/reference/ai.md`.

### addGptHistoryRoutes(router, options)

Standard modelRouter CRUD at `/gpt/histories`, registered with the three-argument form and
`sync: {scope: {type: "owner", field: "userId"}}` (sync collection `gpt/histories`):
- **Create/List**: `IsAuthenticated`
- **Read/Update/Delete**: `IsOwner`
- Query filtered by `userId`
- Sorted by `-updated`

## Agent UI Asks

Opt-in typed questions from the agent to the user. Human docs: `docs/how-to/agent-ui-asks.md`,
`docs/reference/agent-ui-asks.md`, `docs/explanation/agent-ui-asks.md`. Contracts (schemas,
validators, error codes, limits, simple cards) live in `@terreno/blocks` — import them from there,
never redefine them here.

```typescript
new AiApp({aiService, asks: true}).register(app);   // also adds the headless actions

// With the route registrars, pass the same chat options to both:
const chat = {aiService, asks: {kinds: ["choice", "confirm"], approvals: {deleteCompletedTodos: () => ({prompt: "Delete every completed todo?"})}}};
addGptHistoryRoutes(router, {chat});
addGptRoutes(router, chat);
```

- `asks` unset or `false`: tools, system prompt, SSE events, and endpoints are unchanged.
  `true`/`{}` offers every kind in `ASK_KINDS` (`choice`, `confirm`, `markdown`, `form`, `files`);
  `{kinds}` limits them; `{maxFileSizeBytes}` caps `files` answers (and `/files/upload` in `AiApp`).
- Each offered kind becomes a client-side tool `ask_<kind>` with no `execute`. The turn pauses on
  the first ask call; later ask calls in the same step are cancelled with `one_ask_at_a_time`.
  Host tool names must not start with `ask_` (registration throws).
- Approval: with asks on, a host tool with the AI SDK's `needsApproval: true` runs only after a
  server-made `confirm` ask (`origin: "approval"`, `toolName`). `asks.approvals[toolName]` is
  `(input) => ConfirmAskInput`. With asks off, such a tool never runs. A denied tool returns
  `{approved: false, reason}` as its result.
- `/gpt/prompt` body adds `askResponse: {toolCallId, action, content?, reason?}` (sent instead of
  `prompt`, requires `historyId`) and `surface: "full" | "compact"`. A `prompt` sent while an ask
  is pending cancels it with `user_sent_message`.
- SSE events added: `{askResolved: {toolCallId, action}}` first, `{ask: {toolCallId, kind, input,
  simple, origin?, toolName?}, historyId}` last before `{done}`, and `pendingAsk: {toolCallId}` on
  `{done}`. Ask tools never emit `{toolCall}` / `{toolResult}`.
- `GptHistory.pendingAsk` holds the ask the conversation waits on. Only a chat turn writes it:
  history create/update bodies drop `pendingAsk`. Answering a non-pending ask returns 409.
- Headless actions (only when `chat` turns asks on): `GET /gpt/histories/pendingAsks` (the caller's
  pending asks with simple cards) and `POST /gpt/histories/:id/turn` (body `{prompt}`,
  `{askResponse}`, or `{toolCallId, buttonId}`, plus `surface`; runs the turn to completion and
  returns `{historyId, text, title?, pendingAsk?, error?}`). Owners only; admins get 403.
- Validate answers with `validateAskResponse` from `@terreno/blocks`; return 400 `Invalid
  askResponse` with `meta.fields`. Every number in prompts and errors comes from `ASK_LIMITS`.
- Ask prompt text (`TERRENO_ASKS_SYSTEM_PROMPT`, `COMPACT_SURFACE_SYSTEM_PROMPT`,
  `askPromptSection`) follows the `ai-prompt-governance` skill.

## Agent UI Blocks

Opt-in whole-reply YAML documents. Human docs: `docs/how-to/agent-ui-blocks.md`,
`docs/reference/blocks.md`, `docs/reference/ai.md` (Host actions),
`docs/explanation/agent-ui-blocks.md`. Block schemas, limits, the prompt section, and error codes
live in `@terreno/blocks` — never redefine them here.

```typescript
addGptRoutes(router, {
  aiService,
  uiBlocks: {
    hostActions: {
      exportDataset: {payload: z.object({dataset: z.string()}).strict(), handler},
      scaleStepper: scaleStepperHostAction,         // handles: "stepper"
      toggleChecklist: toggleChecklistHostAction,   // handles: "checklist"
    },
    // richBlocks: false,  // keep the pre-rich-blocks prompt for shipped native builds
  },
});
```

- `uiBlocks.richBlocks` defaults to `true`: the prompt offers checklist, gallery, list, card
  eyebrow, and copy, and offers stepper only when some host action has `handles: "stepper"`.
  `false` restores the old prompt; validation accepts the rich blocks either way.
- `HostAction` is `{handler, payload?, handles?, logResponse?}`. `handles` (`"stepper"` |
  `"checklist"`) puts the action in that block's callback allowlist; a stepper or checklist naming
  any other action fails `UNKNOWN_HOST_ACTION`. `logResponse: false` keeps the returned document
  out of the `ui_action` `AIRequest` row.
- Built-in host actions: `scaleStepperHostAction` (scales items from the agent's stored stepper)
  and `toggleChecklistHostAction` (returns the stored checklist with `state` applied; saves
  nothing). Both read the block with `findAgentBlock`, never from the request.
- Stored history prompts are owner-writable (`PATCH /gpt/histories/:id`). A handler whose numbers
  matter (prices, stock) computes them from the app's own data, not the stored block.
- Block prompt text (`blocksPromptSection`, `TERRENO_UI_BLOCKS_SYSTEM_PROMPT`) follows the
  `ai-prompt-governance` skill.

### addAiRequestsExplorerRoutes(router, options)

Admin-only endpoint at `GET /aiRequestsExplorer`:
- Paginated with `?page=1&limit=20`
- Filters: `requestType`, `model`, `startDate`, `endDate`
- Aggregation pipeline with user lookup
- Returns `{data, total, page, limit, more}`

## Integration

Consuming apps register `AiApp` (a `TerrenoPlugin`) on `TerrenoApp`. It mounts the GPT chat,
history, AI request explorer, and project routes, plus file and MCP routes when configured:

```typescript
import {AiApp, AIService} from "@terreno/ai";
import {TerrenoApp} from "@terreno/api";
import {google} from "@ai-sdk/google";

const aiService = new AIService({model: google("gemini-3.8-flash")});

new TerrenoApp({userModel: User})
  .register(new AiApp({aiService}))
  .start();
```

To mount only some routes, call the registrars (`addGptHistoryRoutes`, `addGptRoutes`,
`addAiRequestsExplorerRoutes`) from your own plugin's `register(app, openApi)` and pass
`openApiOptions: {openApi}`.

## Conventions

- Uses `aiModel` field name (not `model`) to avoid Mongoose internal property conflicts
- GptHistory uses `userId` field with `ownerId` virtual for `Permissions.IsOwner` compatibility
- Custom query filter `(user) => ({userId: user?.id})` instead of `OwnerQueryFilter`
- All AI calls are logged via private `logRequest()` — logging failures never break the main flow
- Express user accessed via `(req as any).user` casting pattern
- Error handling: `throw new APIError({status: 400, title: "..."})` — check conditions early

## Testing

- Framework: bun test with expect
- HTTP testing: supertest
- Mock AI model: Create mock with `doGenerate`/`doStream` methods returning `ReadableStream`
- Test DB: `mongodb://127.0.0.1/terreno-ai-test`
- Preload: `./src/tests/bunSetup.ts` (MongoDB connection, log silencing, Sentry mock)
- **Never mock @terreno/api or models** — test against real functionality

### Mock Model Pattern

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
        controller.enqueue({type: "finish" as const, finishReason: "stop" as const, usage: {completionTokens: 10, promptTokens: 5}});
        controller.close();
      },
    }),
  })),
  modelId: "mock-model",
  provider: "mock-provider",
  specificationVersion: "v1" as const,
});
```
