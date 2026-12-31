---
name: characters
description: Use when the user wants a named person or mascot to look the same across images, or mentions a character by name or @Name.
version: 1.1.0
---

# Characters

A character is a named artifact holding a reference image and appearance text. Naming it in a
later image adds both to the image-model call, so the character keeps the same look.

## Create a character

Call `create_character` with:

- `name`: what the user calls them. Unique among characters, ignoring case.
- `appearance`: concrete, visible traits: hair (color, length, style), face (shape, eyes, skin
  tone, glasses, facial hair), build, clothing (items and colors), and one or two distinctive
  details. No personality or backstory; the image model cannot draw them.
- `prompt`: what the reference image shows. Use a neutral, full-body or head-and-shoulders pose
  on a plain background so later images can reuse it.
- `description` (optional): who the character is, for the library.

Before creating, call `list_artifacts` with `kind: "character"` and the name. If it exists, use
it or call `revise_artifact` to change its look.

## Use characters in an image

- Pass names in `characters` on `create_artifact` (`kind` image or design), or write them in
  the `prompt` as `@Maya` or `@"Sam Lee"` (quotes for names with spaces).
- Name at most 4 characters per call. More fails with "Too many references (max 4)". If the
  user names more, pick the 4 that matter most for the image, or ask which to keep.
- `revise_artifact` does not add characters. To put a character into an existing image, create
  a new artifact that names the character.
- In a template, fill a `character` slot through `render_template` `values` with the
  character's name.
- If a name matches no character the user can open, say so and offer to create it.

## Keep the look

- Describe the scene and action in the prompt; let the character's appearance come from the
  reference. Do not restate or contradict it.
- To change the character for good (new outfit), revise the character itself: call
  `revise_artifact` with `prompt` for the change and `appearance` set to its whole saved text (from
  `list_artifacts`) edited to match, keeping every trait that stays the same. For one image only, say the change in that image's prompt.
