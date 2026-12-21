---
category: Added
---

`TerrenoApp` takes a `secureDefaults` option (`"warn"` or `"enforce"`), also read from `TERRENO_SECURE_DEFAULTS`. In production, `build()` reports any `TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, `SESSION_SECRET` or `BETTER_AUTH_SECRET` that is under 32 characters or a known example value. `warn` logs once per variable; `enforce` throws. The default becomes `enforce` in Terreno 59.
