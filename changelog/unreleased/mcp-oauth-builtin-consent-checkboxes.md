---
category: Added
---

**The built-in MCP OAuth consent page lets the approver choose each permission.** With `mcpOAuth.consent.mode: "builtin"` (or while Claude identity routes approvals there), `/oauth/consent/:request` shows a checkbox per requested grant, all checked to start. The token carries only the grants left checked, the same narrowing the app-hosted consent screens already offer. An MCP gateway's consent screen already shows one checkbox per tool.
