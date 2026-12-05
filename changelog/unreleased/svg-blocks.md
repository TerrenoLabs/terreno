---
category: Added
---

- `@terreno/blocks` adds an `svg` block (`svg`, `alt`, optional `id`) for diagrams, icons, logos, and illustrations the agent draws itself. It needs no host option. `validateBlocks` checks the markup against a drawing allowlist (`SVG_ALLOWED_ELEMENTS`, `SVG_ALLOWED_ATTRIBUTES`) and returns `SVG_TOO_LARGE`, `SVG_INVALID`, or `SVG_UNSAFE`. With rich blocks on, the prompt offers it and tells the model never to put SVG markup in a text block.
- `@terreno/ui` `BlocksView` draws an `svg` block as an `<img>` data URL on web and with `SvgXml` on iOS and Android.
- `@terreno/ai` sanitizes `svg` blocks to the same allowlist before storage.
