---
category: Fixed
---

Generated MCP `*_list` tools now work from claude.ai and the Claude API. Their input schemas named the logical combinators `$and` / `$or`, which the Claude API rejects as property keys, so every list tool was dropped. They are now `and` / `or` (also accepted inside nested branches) and are translated to Mongo `$and` / `$or`; `$and` / `$or` are still accepted from older clients. A model with a filterable field literally named `and` or `or` keeps that field, and combines filters with `$and` / `$or`.
