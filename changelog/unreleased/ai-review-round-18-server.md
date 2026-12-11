---
category: Fixed
---

`@terreno/ai`: a checked tool's `needsApproval` rule is asked about the exact arguments the tool will run, so a transforming argument schema can no longer turn a `beforeTool` rewrite into an unchecked call. A custom `context.summarize` compactor, every extension hook (`HarnessHookApi.apiKey`) and each tool call (`HarnessToolApi.apiKey`) receive the originating turn's per-request key on a keyed chat, so none has to fall back to server credentials. A migrated legacy approval is matched to its occurrence of the call id within the paused turn. Racing stop finalizers can no longer shrink a saved partial reply, and the last of two overlapping failed history deletes reopens the chat whatever order they fail in. Without file storage, a durable tool's inline download is kept in bounded pieces and streamed as the legacy engine's `data:` URL, so a file past Mongo's document limit still downloads.
