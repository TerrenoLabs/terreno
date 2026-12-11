---
category: Added
---

`@terreno/ai`: `addGptActionRoutes` is exported, so a host whose chat turns leave `uiBlocks` off can still mount `POST /gpt/actions` and run the callbacks of block documents already stored in a chat. The example backend does this when `CHAT_DEMO_MODEL=true`, and CircleCI's e2e backend now sets `CHAT_DEMO_MODEL=true` like `playwright.config.ts`.
