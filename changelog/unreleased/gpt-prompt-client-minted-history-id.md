---
category: Breaking
---

`@terreno/ai`: `POST /gpt/prompt` on both engines now accepts a well-formed 24-hex `historyId` that names no history and starts a new chat under that id, owned by the caller, instead of answering 404. `useGptConversation` mints this id before a new chat's first send, so a send cut before any response resumes or repeats by id. An id another user owns is still 403, a soft-deleted id 404 and a malformed id 400; `askResponse` never creates a history. A client that relied on a 404 for an unknown id should check the id before sending. **Upgrade note:** steps in [Upgrade Terreno: `POST /gpt/prompt` creates a chat for an unknown `historyId`](docs/how-to/upgrade-terreno.md#6-post-gptprompt-creates-a-chat-for-an-unknown-historyid-terrenoai).
