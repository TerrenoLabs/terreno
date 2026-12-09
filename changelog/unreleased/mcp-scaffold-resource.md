---
category: Added
---

The local MCP server has a `scaffold_resource` tool that plans a synced, admin-visible resource (model, route, backend test, screens) and writes it only when called with `dryRun: false`. It returns the typed plan as structured content and refuses to overwrite differing files unless `force` is set.
