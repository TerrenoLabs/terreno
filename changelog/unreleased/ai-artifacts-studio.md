---
category: Added
---

- `@terreno/ai`: named artifacts (images, designs, templates and characters) saved to Google
  Cloud Storage, opt in with `artifacts` on `AiApp`. Each artifact keeps its versions, has an
  owner plus a per-artifact access list of editors and viewers, and lives in an organization
  workspace or in personal scope (`artifacts.organizations`). Routes under `/gpt/artifacts`
  generate, revise, render, share and list versions, and five chat tools let the agent do the
  same. Templates are SVG with declared variables, so a render is reproducible; characters
  are referenced by `@Name` and kept consistent across artifacts. Image generation supports
  Nano Banana 3 (`gemini-nano-banana-3`), with `artifacts.svgModel` as the SVG fallback.
  Three built-in skills (artifact-studio, svg-templates, characters) are seeded with
  `builtInSkills`.
- `@terreno/ui`: `ArtifactViewer` (standalone or in GPTChat's side panel, a sheet below the
  desktop width), `ArtifactCard`, and `ShareArtifactModal`. GPTChat takes `resolveArtifact`,
  `onArtifactShare`, `onArtifactRevise`, `artifactViewer` and `onOpenArtifact`.
- `@terreno/blocks`: the `svg` block and `svgMarkupIssues` accept `<image>` with a base64
  PNG, JPEG or WebP data URL. Every other `href` is still refused. `blocksPromptSection`
  takes `{artifacts: true}` to describe the artifact block.
