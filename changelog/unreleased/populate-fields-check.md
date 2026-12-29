---
category: Breaking
---

`TerrenoApp.build()` flags a `populatePaths` entry with no `fields`, or with only `-` blocklist fields, because a populated document skips the referenced model's permissions. It warns under `secureDefaults: "warn"` and throws under `"enforce"`. Add a `fields` allowlist such as `fields: ["name"]`.
