---
category: Fixed
---

`@terreno/syncdb`: `useGptConversation` confirms a send only by a frame of that send's own response. A new chat's first send whose first try lost every frame (the request failed, a 5xx, or a body that closed or failed before any frame) now goes out again under its request id, like a send on a saved chat, instead of resuming the minted chat's stream, which could show another tab's turn as this send's reply.
