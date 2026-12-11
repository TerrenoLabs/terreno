---
category: Changed
---

`@terreno/ai`: `aiLog` and `logFailureRef` contexts take only literal keys and counts, flags, string literals or `logToken(...)` values (an id-shaped token; other text logs as `[not-a-token]`); a plain `string`, a computed-key object and the `errorName`/`errorRef` keys no longer type-check. A sensitive model call's failure logs the allowlisted error kind instead of a provider's custom error name, a sync write to a harness-backed history logs how many transcript paths it dropped instead of their names, and debug logs no longer carry attachment MIME types. `@terreno/api`: the sync path logs an error's kind (`errorKind`) instead of its text, and an id-shaped mutation id only.
