---
category: Added
---

`@terreno/ai/harness` keeps long conversations inside the model's window: background and manual `compact`, `reset` and `toolControl` handoffs, `historySearch` (`search_history`) over the original messages, conversation `fork` at any message, and `defineDoc` typed documents with `docState`, `docHistory`, and `rewindDoc`. New events: `context.compacted`, `context.reset`, `conversation.forked`, `doc.updated`.
