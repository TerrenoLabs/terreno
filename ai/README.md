# @terreno/ai

AI service layer for Terreno apps - GPT chat, request logging, and admin tools.

AI service layer for Terreno backends — provider-agnostic chat, request logging, GPT history, projects, file uploads, MCP tools, and built-in observability (prompt registry, traces, evaluators).

## Install

```bash
bun add @terreno/ai @terreno/api mongoose
```

Also install a Vercel AI SDK provider in your app (e.g. `bun add @ai-sdk/google`).

`@terreno/ai` is provider-agnostic through the Vercel AI SDK. That is a model library and is unrelated to Vercel hosting; to host a Terreno app on Vercel, see [Deploy to Vercel](https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/deploy-to-vercel.md).

## Quick start

```typescript
import {TerrenoApp} from "@terreno/api";
import {AiApp, AIService} from "@terreno/ai";
import {google} from "@ai-sdk/google";
import {User} from "./models/user";

const aiService = new AIService({model: google("gemini-3.8-flash")});

new TerrenoApp({userModel: User})
  .register(new AiApp({aiService}))
  .start();
```

This mounts GPT chat (`POST /gpt/prompt`), history CRUD (`/gpt/histories`), projects, and the admin AI request explorer. Add `ObservabilityApp`, `FileStorageService`, and `MCPService` when you need those features.

## What's included

- `AIService` — text, streaming, structured JSON, remix, summary, and translation helpers
- `AiApp` — TerrenoPlugin that registers all AI routes in one call
- Mongoose models: `AIRequest`, `GptHistory`, `Project`, `FileAttachment`, `Artifact`, `ArtifactVersion`
- Route registrars: `addGptRoutes`, `addGptHistoryRoutes`, `addProjectRoutes`, `addFileRoutes`, `addArtifactRoutes`, `addMcpRoutes`, `addAiRequestsExplorerRoutes`
- Agent UI Asks (opt-in `asks` option on `AiApp` / `addGptRoutes`) — the agent pauses a turn to ask a typed question (`choice`, `confirm`, `markdown`, `form`, `files`), server-enforced approval for tools with `needsApproval`, and headless `pendingAsks` / `turn` endpoints for watches and other small clients. See [Agent UI Asks](https://github.com/TerrenoLabs/terreno/blob/master/docs/reference/agent-ui-asks.md)
- Artifact library (opt-in `artifacts` option on `AiApp`, needs `fileStorageService` and `gcsBucket`) — versioned images, designs, characters, and fill-in SVG templates that chat can create and revise. See [Manage artifacts and templates](https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/manage-artifacts-and-templates.md)
- Built-in chat skills — pass `SKILL.md` folders as `builtInSkills` on `AiApp` to seed them as global skills
- `ObservabilityApp` — prompt registry, traces, evaluators, datasets, experiments, and review queue
- `FileStorageService` — GCS uploads with signed URLs
- `MCPService` — SSE MCP client for tool calling
- `getMCPTools` — wrap registered `modelRouter` MCP tools as Vercel AI SDK tools for in-process `streamText` / `generateText`
- Gemini and Vertex helpers: `listGeminiApiModels`, `createVertexProvider`

## Documentation

Full API reference: [docs/reference/ai.md](https://github.com/TerrenoLabs/terreno/blob/master/docs/reference/ai.md)

## License and Contributing

Licensed under the [MIT License](https://github.com/TerrenoLabs/terreno/blob/master/LICENSE). See [CONTRIBUTING.md](https://github.com/TerrenoLabs/terreno/blob/master/CONTRIBUTING.md) for contribution guidelines.
