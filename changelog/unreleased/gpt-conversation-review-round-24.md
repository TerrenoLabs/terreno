---
category: Fixed
---

`@terreno/syncdb`: `useGptConversation` confirms a send only by a frame of that send's own response. A new chat's first send whose first try lost every frame (the request failed, a 5xx, or a body that closed or failed before any frame) now goes out again under its request id, like a send on a saved chat, instead of resuming the minted chat's stream, which could show another tab's turn as this send's reply. A legacy send whose `{error}` came before its turn was named now ends there with the error shown (an answered ask stays pending), instead of resuming the chat's stream with no turn named. After a legacy turn ends, a send takes the saved chat as its final rows only while its own prompt is still the chat's latest, so another tab's later turn never shows as its reply.
