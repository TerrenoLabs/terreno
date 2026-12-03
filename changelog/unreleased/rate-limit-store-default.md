---
category: Changed
---

In production with `rateLimit.store` unset, `TerrenoApp` reports `rate-limit-memory-store` under `secureDefaults: "warn"` and uses the Mongo store under `"enforce"`. An explicit `store` is used as given. A `WebhooksApp` with `idempotency.store` unset now logs one warning at `register()` in production, in both modes; its store does not change.
