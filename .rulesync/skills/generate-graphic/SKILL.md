---
name: generate-graphic
description: >-
  Generate a graphic for the example app and iterate on it until it is right:
  Gemini 4 Neon (or Argon) writes the image prompt and critiques each result,
  Nano Banana 2.1 draws and edits it, and you look at every round yourself
  before applying the next edit. Use when asked to make, draw, redesign,
  or refine an icon, splash screen, logo, illustration, mascot, empty-state
  art, store screenshot background, or any other image for example-frontend
  or the docs, or to "use nano banana", "use neon", or "use argon" for an
  image. Not for charts (use dataviz) or for the chat app's generate_image tool.
targets: ['*']
---

# Generate and iterate on a graphic

The command is `bun run graphic` in `example-backend/`
(`src/scripts/generateGraphic.ts`). Each run writes `round-N.png` (`.jpg` or `.webp` if the model returns one) and a
`graphic.json` log (prompt, edits, critiques with scores) to its output directory.
That directory defaults to `.graphics/<brief>-<timestamp>/`, which git ignores.

## Defaults

| Role | Model | Override |
|------|-------|----------|
| Draws and edits | Nano Banana 2.1, `gemini-nano-banana-2.1` | `GRAPHIC_IMAGE_MODEL` (`gemini-3-pro-image` for 4K / Pro) |
| Writes the prompt and critiques | Gemini 4 Neon, `gemini-4-neon` | `GRAPHIC_DIRECTOR_MODEL=gemini-4-argon` |

Use these defaults unless the user names other models. Google has deprecated Argon:
from 2026-12-15, requests to `gemini-4-argon` route to `gemini-4-carbon`. Tell the user
if they ask for Argon after that date.

## Rules

- `GEMINI_API_KEY` must be set. If it is missing, stop and ask the user for it. Never
  paste the key into a command line, a file, or a commit.
- **Look at every image yourself** with the Read tool before you accept or edit it.
  The director's score is a hint, not a verdict. Check rendered text letter by letter.
- Make one change per edit. "Make the background navy" works; a list of five fixes
  drifts the whole image.
- Use edits (`--from`) to keep what already works. Redraw from scratch (a new
  `--brief` without `--from`) only when the composition itself is wrong.
- Do not overwrite a committed asset until the user approves the image.

## Loop

1. **Write the brief.** Include where the graphic goes (for example
   `example-frontend/assets/images/icon.png`), its size and aspect ratio, the style,
   the palette (read the app theme in `ui/src/` if it has to match), and any exact text.
2. **First draw.** From `example-backend/`:

   ```bash
   bun run graphic --brief "<brief>" --aspect 1:1 --rounds 2
   ```

   The log names each round's file and score, and the director's next edit when it
   is not done.
3. **Look.** Read the latest `round-N.png`, and `graphic.json` for the director's
   issues. Decide what is still wrong.
4. **Edit.** Apply your own (or the user's) feedback to the image you want to keep:

   ```bash
   bun run graphic --brief "<same brief>" --from <dir>/round-2.png \
     --feedback "<one change>" --rounds 1
   ```

   Without `--feedback`, the director critiques the `--from` image and picks the edit.
5. **Repeat steps 3 and 4** until the image meets the brief. Stop after about five
   edits with no improvement, and show the user the best two rounds.
6. **Show the user** the chosen file path (send it with SendUserFile when available)
   and ask for approval.
7. **Place it.** Once approved, copy it to its destination, resize it if the
   destination needs exact pixels (`sips` or `magick`), and verify the app still
   renders it. For Expo icons and splash images, check `example-frontend/app.json`
   for the size each one needs.

## Options

| Flag | Default | Meaning |
|------|---------|---------|
| `--brief <text>` | required | What the graphic is for and what it must show |
| `--from <path>` | none | Start from an existing image |
| `--feedback <text>` | director's edit | First edit for `--from` |
| `--rounds <n>` | `2` | Most images to produce in this run, 1 to 6 |
| `--aspect <w:h>` | `1:1` for a new draw; the starting image's ratio for `--from` | Aspect ratio, for example `16:9` or `9:16`. Leave it off on edits: passing it redraws at that ratio |
| `--out <dir>` | `.graphics/<brief>-<timestamp>` | Output directory |

The run exits 1 and logs the reason on a bad flag, a missing key, or a model error.
