---
category: Fixed
---

`@terreno/ai`: a failed structured call (`generateJsonValue` and the other JSON helpers) no longer writes its prompt, system prompt, raw reply or provider error to the process log for a non-sensitive call either: the log names it by `errorRef`, which the `AIRequest` row also stores. A legacy chat turn's failure and stream error parts, a rating's trace score failure, a failed thumbs-down review queue and a failed score index build are logged the same way.
