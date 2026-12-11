---
category: Fixed
---

`@terreno/ui`: `GPTChat` pairs each tool call, ask or host tool, with the first result after it that has its call id, never past the next call that reuses the id. An answered ask, a later ask and a later host tool that share a provider call id each show their own result, and only the result of a resolved ask ends the reply still streaming, so a live reply no longer shows its copy and rating actions early.
