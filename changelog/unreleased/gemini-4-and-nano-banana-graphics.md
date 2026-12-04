---
category: Added
---

- The example app's fallback chat model list now includes Gemini 4 Neon (`gemini-4-neon`), Gemini 4 Argon (`gemini-4-argon`) and Nano Banana 2.1 (`gemini-nano-banana-2.1`). With a Gemini API key, the chat's `generate_image` tool now uses Nano Banana 2.1. Google deprecated Argon: from 2026-12-15 it routes to `gemini-4-carbon`.
- `example-backend` adds `bun run graphic`, which draws a graphic with Nano Banana 2.1, has Gemini 4 Neon critique it against the brief, and edits it round by round (`--from`, `--feedback`). The new `generate-graphic` agent skill runs that loop. See `docs/how-to/generate-graphics.md`.
