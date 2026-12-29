---
name: artifact-studio
description: Use when the user wants to make, find, change, or reuse a named image, design, template, or character in their workspace library.
version: 1.1.0
---

# Artifact studio

Artifacts are named, versioned files in the user's workspace: `image` (PNG), `design` (PNG or
SVG), `template` (SVG with variables), and `character` (a reference image plus appearance text).
Use the artifact tools for anything the user wants to keep, find again, or share.
`list_artifacts` returns `{artifacts: [{_id, name, kind, description, version}]}`; every other
tool returns `{artifact: {_id, name, kind, version}}` or `{error}`.

## Pick the tool

1. **Find first.** When the user refers to something that may already exist ("the logo", "our
   poster"), call `list_artifacts` with `query` (a name fragment) and, if known, `kind`. Use the
   `_id` it returns. Never guess an `_id`.
2. **Revise** an artifact that already exists: call `revise_artifact` with `artifactId` and
   `prompt` (what to change). This adds a new version; the current version goes to the model
   with the prompt. Revise when the user says "change", "make it", "fix", "try again with", or
   points at an artifact they already have.
3. **Render** a template: call `render_template` with `templateId`, `name` (for the new design),
   and `values`. It makes a new `design` with no image-model call. Prefer it whenever a template
   fits the request.
   "Make a template" is not a render: it always creates a new template (step 4).
4. **Create** something new: call `create_artifact` with `kind`, `name`, and `prompt`. Add
   `description` (what it is for) when the user said. Options:
   - `kind: "design"` with `format: "svg"` for vector output; PNG is the default.
   - `kind: "design"` with `templateId` and `values` renders a template, same as
     `render_template`.
   - `kind: "template"` with `svg` stores a template you wrote; without `svg`, `prompt` draws
     one. Read the svg-templates skill before writing template SVG.
   - `characters` (names) keeps those characters' look. Read the characters skill.
5. **Characters** are made with `create_character`, never `create_artifact`.

Do not use a plain image tool for something the user wants to keep; create an artifact instead.

## Naming

- Names are unique per workspace (or personal library) and kind, ignoring case. "Logo" and
  "logo" collide; an image and a design may share a name.
- Use the user's name when they gave one. Otherwise pick a short, specific name ("Spring sale
  poster", not "Image 1").
- If a create fails because the name is taken, save it under a close free name ("Invoice 2") and
  tell the user which name you used.

## Show the result

- When blocks are on, show each artifact you made or changed with an artifact block:
  `{type: artifact, ref: "<_id>", alt: "<what it shows>"}`. Use `"<_id>@<version>"` to pin a
  version. Use only an `_id` a tool returned.
- When blocks are off, the artifact card appears on its own. Say what you made in one sentence
  with its name.

## Errors

- `{error}` with "can't edit": the user has view access only. Say so; offer to create a copy
  under a new name.
- "not found": call `list_artifacts` again, then ask the user which one they mean.
- A result with `nextStep`: nothing was saved yet. Do what `nextStep` says.
- Report other errors plainly and stop; do not retry the same call more than once.
