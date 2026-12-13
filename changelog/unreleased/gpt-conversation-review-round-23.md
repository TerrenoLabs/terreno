---
category: Fixed
---

`@terreno/syncdb`: `useGptConversation` never posts a send again after the durable engine refused it (`refused: true`), even when the connection fails after the `{error}`; the send rejects. A chat's first send that the server accepted (`{queued}`, or `refused: false`) before its turn was named, and whose response then drops, goes out again under its request id like a send on a saved chat, instead of resuming the chat's latest turn, which may be another one. Unmount now closes every response the hook still reads, including a let-go send's, and a send not yet confirmed is delivered again under its request id, off screen.
