---
category: Added
---

- **`@terreno/ai` — AI Artifacts Studio (opt-in, off by default):** named artifacts (images,
  designs, templates and characters) saved to Google Cloud Storage. **Existing apps are
  unaffected unless you opt in** by passing `artifacts` (alongside `fileStorageService`,
  `gcsBucket`, and `imageGeneration`) to `AiApp`; without `artifacts`, no `/gpt/artifacts`
  routes, artifact chat tools, or artifact system-prompt instructions are mounted. When enabled,
  each artifact keeps its versions, has an owner plus a per-artifact access list of editors and
  viewers, and lives in an organization workspace (when the app has organizations on) or in
  personal scope. Routes under `/gpt/artifacts` generate, revise,
  render, share and list versions, and five chat tools let the agent do the same. Templates are
  SVG with declared variables, so a render is reproducible, and long text wraps; characters are referenced by `@Name`
  and kept consistent across artifacts. Image generation supports Nano Banana 3
  (`gemini-nano-banana-3`), with `artifacts.svgModel` as the SVG fallback. Three built-in skills
  (`artifact-studio`, `svg-templates`, `characters`) are also opt-in via `builtInSkills`.
- **`@terreno/ui` (opt-in):** `ArtifactViewer` (standalone or in `GPTChat`'s side panel, a sheet
  below the desktop width), `ArtifactCard`, and `ShareArtifactModal`. `GPTChat` takes optional
  `resolveArtifact`, `onArtifactShare`, `onArtifactRevise`, `artifactViewer` and
  `onOpenArtifact` props; omitting them leaves `GPTChat` unchanged. `renderSidePanel`,
  `onCloseSidePanel` and `renderArtifactDetails` put your own list and details in that panel.
- **`@terreno/blocks` (opt-in):** the `svg` block and `svgMarkupIssues` accept `<image>` with a
  base64 PNG, JPEG or WebP data URL (every other `href` is still refused). `blocksPromptSection`
  takes `{artifacts: true}` (default `false`) to describe the artifact block.
- **`@terreno/api`:** `GET /orgs/joined` lists the enabled organizations the caller belongs to in any
  role (`[{_id, name}]`), for workspace pickers. `areOrganizationsEnabled(app)` tells a plugin
  whether the host app has organizations on.
