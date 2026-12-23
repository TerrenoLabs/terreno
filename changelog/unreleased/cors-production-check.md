---
category: Breaking
---

In production, `TerrenoApp` with `corsOrigin` unset, `true` or `"*"` logs a `cors-wildcard` warning at `build()`, and throws with `secureDefaults: "enforce"`. Set `corsOrigin` to an explicit origin, array or RegExp.
