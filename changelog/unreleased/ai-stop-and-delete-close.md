---
category: Fixed
---

`@terreno/ai`: `harness.forceAbort` of an agent turn runs the host's turn abort handlers (at most 2 seconds), so a Send now stop that recovery forces past a stuck descendant keeps the stopped reply. A `/gpt` stop that times out still saves the stopped reply itself before it frees the chat (a failed save fails the stop), and a stopped turn's reply written after the next turn started only grows its existing row, never appending after that turn. A `/gpt` abort with `scope: "all"` force-ends a background task whose abort outlasts the wait instead of counting it aborted while it runs. Deleting a chat closes its conversation before the history's soft delete and runs the host's `postDelete` last. A sensitive conversation's spans keep no text, tool arguments or results on success, and a conversation tool's `fileData` result goes through the chat's file adapter.
