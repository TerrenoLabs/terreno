---
category: Fixed
---

`@terreno/syncdb`: `useGptConversation` keeps a file a legacy tool streamed downloadable after the reply ends and after the saved chat is read. A reply with only the tool's file stores no reply row (as the server stores none), so the file goes on the tool result that followed it; the saved read keeps it on the same row. `@terreno/ui`: `GPTChat` shows a `tool-result` message's file `contentParts` under its tool row (`gpt-message-file-{index}-{part}`).
