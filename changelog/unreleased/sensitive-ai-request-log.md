---
category: Changed
---

`@terreno/ai`: an `AIService` call made with `sensitive: true` (or on a sensitive registry prompt) stores `[sensitive]` as its `AIRequest` prompt and response, with `metadata.sensitive: true`, and its AI SDK telemetry records no inputs or outputs. A sensitive chat's block repair and title calls run this way on both engines. Rows written with `recordGenerate` are stored as the caller passes them. A failed sensitive call stores `[sensitive] The model call failed` as its error, in the request log and the trace, and no error stack, since a provider error can quote the input it rejected; a failed sensitive repair logs the same text.
