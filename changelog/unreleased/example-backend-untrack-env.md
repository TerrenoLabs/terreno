---
category: Changed
---

The example backend no longer tracks `.env`. `bun run dev` and `bun run seed` create it from `.env.example` on first run and never overwrite an existing one.
