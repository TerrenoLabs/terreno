---
category: Added
---

`@terreno/syncdb`: `useGptConversation` takes `followVersion`, the open chat's saved version (such as its synced `gpt/histories` row's `updated`). When it changes while the hook is idle on that chat, the hook reads the chat's stream again, so a turn sent from another tab or device shows without reopening the chat. A change during a stream waits until the stream ends.
