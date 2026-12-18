---
category: Added
---

`@terreno/ai` can run text prompts on a registered harness agent with
`durableChat: {agent, harness}` and `projections: [gptHistoryProjection]` on each worker. Workers recover unfinished turns after a restart.
Clients can retry with the same request id and resume streamed text with
`Last-Event-ID`. The default chat engine remains available.
