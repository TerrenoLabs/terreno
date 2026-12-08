---
category: Added
---

`@terreno/ai`: `AiApp({harness})` / `addGptRoutes({harness})` runs `POST /gpt/prompt` on the durable harness. A reply survives a backend restart and resumes from any instance with `Last-Event-ID`. `GptHistory.prompts` becomes a projection of the transcript (`projectGptHistory`, via the new `commitWriters` option on `Harness.open`), with host tools, MCP tools, attachments, asks, `interrupt: true`, server-side queueing, `POST /gpt/histories/:id/abort`, and opt-in `{view}` frames (`x-terreno-chat-view: 1`). `GptHistory.conversationId` links a chat to its conversation; `migrateGptHistoriesToHarness` (`@terreno/ai/migrations/gptHistoryToHarness`) moves existing chats, and an unmigrated chat migrates on its first prompt. `createRequestTools` is not supported with a harness; use `createConversationTools`. The legacy engine answers 409 `history-on-durable-engine` for a migrated chat. `@terreno/syncdb/react`: new `useGptConversation` hook. The default engine is unchanged unless you pass `harness`.

`@terreno/api`: a sync update or delete now gives `preUpdate` and the other hooks `req.params.id` (the entity id) on HTTP `/sync/mutate` too, as the REST routes do; MCP requests keep their empty `params`. Needed for sync pushes to harness-backed histories.

`@terreno/ai`: skills (`skills: true`: the `## Skills` catalog, `load_skill`, leading `/name`), the built-in `generate_image` tool and the image-output model rule (no tools, `TEXT` and `IMAGE` output) now run on the durable engine too, with the same frames and stored history. `HarnessModelInputLoader` gains `providerOptions`, and `HarnessConversationToolScope` gains `modelId`.
