---
category: Changed
---

`@terreno/ui`: `GPTChat` hides the copy and rating actions under the assistant reply still streaming, with or without `uiBlocks` (before, only `uiBlocks` chats treated the reply as live). They appear once the reply finishes, so a rating always names a saved reply. With `uiBlocks`, a streaming reply that cannot become a block document (it does not start with `v:`, a code fence or `---`) shows as markdown while it arrives, as it does once finished, instead of a spinner. Pass `isReplyStreaming={false}` while `isStreaming` also covers a prompt the host is still preparing, so the last saved reply keeps its actions.
