---
category: Changed
---

The local MCP `database_query` tool now refuses a Mongo URI with a non-loopback host or a `mongodb+srv://` URI unless `TERRENO_MCP_ALLOW_REMOTE_DB=1`. It refuses collections named like sessions, accounts, tokens, verifications or API keys (including through `$lookup`, `$graphLookup` and `$unionWith`) and redacts string values of credential-like keys as `<REDACTED>`, unless `TERRENO_MCP_ALLOW_SENSITIVE_DATA=1`. `$where`, `$function`, `$accumulator`, `$out` and `$merge` are refused in filters and pipelines at any depth.
