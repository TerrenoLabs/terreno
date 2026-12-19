---
category: Added
---

AI observability groups traces into sessions. `@terreno/ai` adds `GET /ai/observability/sessions` and `GET /ai/observability/sessions/:id`, and chat threads now become sessions by default (harness tasks owned by a conversation set `sessionId` too). A `sessionId` that fails validation is dropped with a warning. `@terreno/admin-frontend` adds the Sessions list and Session timeline admin screens, a session link on trace detail, and a session filter on Traces.
