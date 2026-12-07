---
category: Fixed
---

- `@terreno/ai` no longer strips inline SVG out of `html` blocks. The sanitizer used to drop every SVG element and keep only the text inside, so a drawing showed up as stray words. It now keeps the drawing allowlist and still removes scripts, event handlers, and outside references.
