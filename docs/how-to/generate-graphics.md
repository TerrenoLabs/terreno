# Generate and iterate on a graphic

The example backend has a command that draws a graphic and improves it over several rounds.
Gemini 4 Neon writes the image prompt and critiques each result. Nano Banana 2.1 draws the
first image and then edits it. Agents follow the same loop through the `generate-graphic`
skill.

## Before you start

Set `GEMINI_API_KEY` to a Gemini Developer API key.

## Draw a first version

From `example-backend/`:

```bash
bun run graphic --brief "Square app icon: a teal mountain on cream, flat, no text" --rounds 2
```

The run writes `round-1.png`, `round-2.png` (or `.jpg` / `.webp`, whichever the model returns) and `graphic.json` to
`.graphics/<brief>-<timestamp>/`, which git ignores. After each round, Neon scores the image
against the brief (1 to 10) and lists what is wrong. If it is not done and rounds remain,
Nano Banana applies Neon's next edit to the image.

## Edit an image you like

```bash
bun run graphic --brief "<same brief>" --from .graphics/<dir>/round-2.png \
  --feedback "Make the mountain peak sharper" --rounds 1
```

Leave out `--feedback` to let Neon choose the edit. Make one change per edit, so the parts
that already work stay the same.

## Options

| Flag | Default | Meaning |
|------|---------|---------|
| `--brief <text>` | required | What the graphic is for and what it must show |
| `--from <path>` | none | Start from an existing image |
| `--feedback <text>` | Neon's edit | First edit for `--from` (needs `--from`) |
| `--rounds <n>` | `2` | Most images to produce, 1 to 6 |
| `--aspect <w:h>` | `1:1` for a new draw; the starting image's ratio for `--from` | Aspect ratio, such as `16:9`. Leave it off when editing so the image keeps its shape |
| `--out <dir>` | `.graphics/<brief>-<timestamp>` | Output directory |

| Variable | Default | Meaning |
|----------|---------|---------|
| `GEMINI_API_KEY` | required | Gemini Developer API key |
| `GRAPHIC_IMAGE_MODEL` | `gemini-nano-banana-2.1` | Image model. `gemini-3-pro-image` is Nano Banana Pro |
| `GRAPHIC_DIRECTOR_MODEL` | `gemini-4-neon` | Model that writes the prompt and critiques. `gemini-4-argon` is the alternative |

Google has deprecated Argon. From 2026-12-15, requests to `gemini-4-argon` are routed to
`gemini-4-carbon`.

The command exits with code 1 and logs the reason when a flag is wrong, the key is missing,
or a model call fails.

## Models in the example chat

The example's chat model picker lists Gemini 4 Neon, Gemini 4 Argon, Nano Banana 3 and Nano
Banana 2.1 in its fallback set; that set is used when the backend cannot reach Google's live model
list. The chat's `generate_image` tool and the artifact library draw with `gemini-nano-banana-3`
(Nano Banana 3) whichever text model is picked. Pick a Nano Banana model only for direct image
replies: an image-output chat model gets no tools, so that chat has no skills or artifact tools.
This script keeps Nano Banana 2.1 as its default.
