---
name: svg-templates
description: Use when writing, storing, or filling an SVG template, a reusable design whose text, colors, and images are variables.
version: 1.2.0
---

# SVG templates

A template is an SVG with declared variables. Rendering fills the variables with a pure
function: the same template and values always give the same SVG.

Example, a valid template with one text and one color variable:

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400">
  <metadata data-terreno-template>{"variables": [
    {"name": "title", "label": "Event title", "kind": "text", "default": "Community Picnic"},
    {"name": "background", "label": "Background color", "kind": "color", "default": "#1d4ed8"}
  ]}</metadata>
  <rect x="0" y="0" width="600" height="400" fill="#1d4ed8" data-var="background"/>
  <text x="300" y="210" font-family="sans-serif" font-size="48" text-anchor="middle" fill="#ffffff">{{title}}</text>
</svg>
```

## Use a template

1. Find it: call `list_artifacts` with `kind: "template"` and a `query`.
2. Render it: call `render_template` with `templateId`, `name` (unique among designs, ignoring
   case), and `values` keyed by variable name. Missing values use the variable's `default`.
3. To change the template itself, call `revise_artifact` on the template's `_id`.

Prefer `render_template` over drawing a new image when a template fits: it is exact and fast.

## Write a template

Store it with `create_artifact`, `kind: "template"`, a `name`, and the full document in `svg`.
Follow every rule; a template that breaks one is rejected.

1. Put `<metadata data-terreno-template>` first inside `<svg>`. Its content is JSON:
   `{"variables": [{"name": "title", "label": "Title", "kind": "text", "default": "..."}]}`.
   - `name`: letters, digits, `_` or `-`, starting with a letter or `_`. Declare each once.
   - `kind`: `text`, `color`, `image`, or `character`.
   - `default` is optional and a string.
2. **Text**: write `{{name}}` inside a text node, such as `<text>{{title}}</text>`. Never in an
   attribute. Values are escaped. Give each variable its own `<text>` and leave free space below
   it: a long value wraps inside the shape behind it, and shrinks to at most half size when the
   lines would reach the next element. Never split one value across lines or variables.
3. **Color**: add `data-var="name"` to the element. The value replaces `fill`, and also `stroke`
   when the element has one. Use hex colors only (`#1d4ed8`).
4. **Image and character**: add `data-var="name"` to an `<image>` element; the value fills its
   `href`. Image values are PNG, JPEG, or WebP data URLs. Character values are character names;
   the server puts in that character's reference image.
5. Declare every variable you use and use every variable you declare.
6. Include `xmlns="http://www.w3.org/2000/svg"` and a `viewBox`.
7. Use only shapes, paths, text, groups, and gradients. Style with attributes such as `fill`, not
   `<style>`, `class`, or filters. No `<script>`, no `on*` event handlers,
   no `<foreignObject>`, no external links, URLs, or web fonts.

## Values

- Text: plain text. Long text wraps, and a line break in the value starts a new line.
- Color: `#rgb`, `#rrggbb`, or `#rrggbbaa`. Convert color names to hex.
- Image: a data URL from the conversation; never a web URL.
- Character: the character's name, never image data.
