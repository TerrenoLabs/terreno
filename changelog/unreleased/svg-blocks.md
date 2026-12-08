---
category: Added
---

- `@terreno/blocks` adds an `svg` block (`svg`, `alt`, optional `id`) for diagrams, icons, logos, and illustrations the agent draws itself. Validation accepts it with no host option; the prompt offers it only with `blocksPromptSection({svg: true})` / `uiBlocks.svg: true`, so hosts already on rich blocks do not start sending it to older clients. `validateBlocks` checks the markup against a case-sensitive drawing allowlist (`SVG_ALLOWED_ELEMENTS`, `SVG_ALLOWED_ATTRIBUTES`) and returns `SVG_TOO_LARGE`, `SVG_INVALID`, or `SVG_UNSAFE`. With `svg` on, the prompt also tells the model never to put SVG markup in a text block.
- `@terreno/ui` `BlocksView` draws an `svg` block as an `<img>` data URL on web and with `SvgXml` on iOS and Android.
- `@terreno/ai` sanitizes `svg` blocks to the same allowlist before storage.
