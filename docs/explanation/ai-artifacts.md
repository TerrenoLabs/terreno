# AI artifacts: named images, SVG templates, and characters

A one-off `generate_image` call leaves a picture in one chat and nowhere else. Nobody can find it,
share it, or keep a person looking the same in the next picture. The artifact library in
`@terreno/ai` fixes that. A workspace holds named **artifacts** that chat tools and REST routes
create, revise, render, and share. Options, routes, status codes, and tool shapes:
[AI reference](../reference/ai.md#addartifactroutesrouter-options). Setup:
[Manage artifacts and templates](../how-to/manage-artifacts-and-templates.md).

## One model, four kinds

Every artifact is one `Artifact` document with a `kind`:

| Kind | What it holds | How it is made |
| --- | --- | --- |
| `image` | A PNG | The image model draws it |
| `design` | A PNG or an SVG | The image model draws it, or a template is rendered with values |
| `template` | An SVG with declared variables | Given as SVG, or drawn as SVG by the model |
| `character` | A reference image plus `appearance` text | The image model draws the reference |

Each kind adds a few fields of its own (`appearance`, `variables`, `sourceTemplateId` and
`values`). Everything else is shared: the name, the owner, the workspace, the access list, the
viewer, and the chat tools. That is why one model beats four. Names, sharing, and access rules
are written once and behave the same for every kind.

Content never lives on the `Artifact`. Every generate, revise, or render adds an immutable
`ArtifactVersion` with the bytes in GCS (`artifacts/<artifactId>/v<n>.<ext>`), plus the SVG text
for SVG versions. The artifact points at its current version. A version is never edited, so an
old `artifact` block that pins `id@2` always shows the same picture. A failed revise stores
nothing and leaves the current version as it was. Version numbers are claimed through a unique
index, so two concurrent revisions get two numbers instead of overwriting each other.

Signed URLs are made per response and expire after an hour. They are never stored, in the
artifact, in tool results, or in chat history. A reloaded chat asks the server for a fresh one.

## Workspaces: an organization, or a personal library

A workspace is an [organization](organizations.md) (D1). An artifact made with an
`X-Organization-Id` context belongs to that org and starts `visibility: "workspace"`, so every
active member can view it. An artifact made without one is personal: it belongs to the owner's
own library and starts `restricted`.

Nothing has to be set for this. When the app has organizations on (`TerrenoApp({organizations})`
or a registered `OrgsApp`), the artifact routes, `/gpt/prompt`, and the headless turn run
`orgContextMiddleware({required: false})`, and the chat tools work in the same workspace as the
request. They ask `areOrganizationsEnabled(req.app)` on each request. In an app without
organizations the header is ignored, and every artifact is personal.

## Access: one function decides

Each artifact has `visibility` (`workspace` or `restricted`) and an `access` list of
`{userId, role: viewer | editor}`. One function, `resolveArtifactRole({artifact, user})`, turns
those into `none`, `viewer`, `editor`, or `owner` (D2):

1. No user: `none`.
2. The owner or a superadmin (`admin: true`): `owner`.
3. Personal artifact: the caller's access entry, or `none`.
4. Org artifact, caller is an active org admin: `owner`.
5. Org artifact, caller is not an active member: `none`, even with an access entry. Leaving the
   org takes access away.
6. Org artifact, active member: their access entry, else `viewer` when the artifact is
   workspace-visible, else `none`.

The routes, the list filter, and the five chat tools all call it, so a user can never list an
artifact they cannot open, or reach one through a tool that the route would refuse. A caller with
role `none` gets 403 from the routes (Q1: ids are not guessable, and 403 is the framework
default) and `Artifact not found` from the tools.

Sharing replaces the whole access list. Every email must belong to a registered user, and on an
org artifact to an active member. Any failure is one generic 400 (`Couldn't share with that
email`), so the endpoint never tells a caller which emails are registered (D7). A personal
artifact can be shared with any registered user.

## Names are unique per workspace and kind

A name is unique within its scope (the org, or the owner's personal library) and kind, ignoring
case (Q2). A second "Maya" character in one workspace is 409 `That name is already taken`. Prompts
look characters and templates up by name, so `@Maya` must mean one character for everyone in the
workspace. The cost is small: a member can learn that a hidden artifact with that name exists, but
the 409 holds nothing else about it. A partial unique index on `{kind, name, scopeKey}` backs the
check, and a soft delete frees the name.

## Templates are SVG with declared variables

A template is ordinary SVG with a metadata block that declares its variables:

```xml
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200">
  <metadata data-terreno-template="">
    {"variables": [
      {"name": "title", "label": "Title", "kind": "text", "default": "Bake sale"},
      {"name": "accent", "label": "Accent", "kind": "color", "default": "#e4572e"},
      {"name": "host", "label": "Host", "kind": "character"}
    ]}
  </metadata>
  <rect data-var="accent" width="400" height="200"/>
  <text x="20" y="40">{{title}}</text>
  <image data-var="host" x="280" y="60" width="100" height="100"/>
</svg>
```

A bare `data-terreno-template` is accepted, but the saved file always spells it
`data-terreno-template=""` and carries `xmlns`. Browsers read an SVG image file as strict XML and
show a broken image without them.

| Kind | Slot | Value |
| --- | --- | --- |
| `text` | `{{name}}` inside a text node | Any text, XML-escaped |
| `color` | `data-var="name"` on any element; fills `fill`, and `stroke` when present | Hex `#rgb`, `#rrggbb`, or `#rrggbbaa` |
| `image` | `data-var="name"` on an `<image>`; fills `href` | A PNG, JPEG, or WebP data URL |
| `character` | `data-var="name"` on an `<image>`; fills `href` | A character name, resolved on the server |

Rendering is a pure function with no model call, so the same template and values always give the
same SVG, and a render costs nothing. The output has the metadata and `data-var` markers removed.

SVG text never wraps by itself, so the render wraps it. Each `<text>` with a `{{name}}` gets the
room inside the shape it sits on (or the whole artwork), up to the text, images, and shapes beside
it. A value wider than that becomes `<tspan>` lines, and a line break in the value starts a new
line. When the lines would reach what is above or below, the type shrinks, to half size at most;
past that, the text runs over. Text that fits is not touched. Widths are estimated from Arial's
metrics because the server has no fonts, so a much wider font can still run a little over. Text
that is rotated or skewed, or that uses `textLength`, stays on one line, and paths and polygons do
not count as shapes. Fixed text is not wrapped either. A saved design does not change; render the
template again to lay its text out again.

Validation happens twice. When a template is stored, `parseSvgTemplate` rejects undeclared or
misused variables (a `color` in `{{}}`, an `image` slot on a `<rect>`) and runs the
`@terreno/blocks` SVG allow-list with stand-in values in every slot. When it is rendered, every
value is checked and the result passes the allow-list again. That allow-list accepts `<image>`
with a PNG, JPEG, or WebP data URL (D5). So every rendered template, including ones with image or
character slots, also renders as an `svg` block in chat. The boundary is raster data only: no
nested SVG, no network fetch. See [Agent UI blocks](agent-ui-blocks.md).

Templates a model draws get two more checks. `declareUsedVariables` declares any `{{name}}` or
`data-var` slot the model used but did not declare, and a template with no slots at all is refused,
because there would be nothing to fill in. In chat, a failed template comes back with its reasons
and a `nextStep`, so the chat model writes the SVG itself and saves that.

## Characters ride on reference images

A character is a reference image plus `appearance` text. Naming one, either as
`characters: ["Maya"]` or as `@Maya` / `@"Two Words"` in a prompt, adds its current reference
image to the image model call and adds a `Characters:` line with its appearance to the prompt.
This uses the same reference path `generate_image` already had, so the model sees the same face
each time. The version records the `characterIds` it used.

Revising a character replaces its picture and its `appearance` text together. Later images use both,
so an old "red hair" text would pull against a new blue-haired picture. The chat tool refuses to
draw until the model passes the rewritten text.

Names resolve only to characters the caller can read in the current workspace. In the personal
library that means the caller's own characters. An unknown name is 400 `Unknown character: <name>`
rather than being ignored, so a typo never silently draws a stranger. Characters plus explicit
references share `artifacts.maxReferences` (default 4, Q4). In a template render, a `character`
value is always a name the server resolves with the same rules. Callers never send image bytes
for it.

## SVG output

`format: "svg"` designs, model-drawn templates, and revisions of SVG artifacts ask the image model
for SVG first (D6). Nano Banana 3's own parameter for SVG output is not confirmed yet, so the
request asks for SVG in the prompt and keeps the image-output provider options. That shape lives
in one helper (`svgOutputRequest`), the one place to change once the parameter is known. When
the image model returns no SVG, `artifacts.svgModel` (a text model such as Gemini Flash) gets one
call to write it. Without `svgModel`, the request fails with 502.

Models often add harmless extras the allow-list refuses, so `normalizeModelSvg` tidies model output
first: it removes the XML prolog, comments, filters, and editor metadata, turns `style`
attributes and simple `<style>` rules into presentation attributes, and drops inert attributes such as `class`. It is not the security check.

Model SVG is untrusted. Every SVG version (native, fallback, template, render, revise) passes the
blocks allow-list before it is stored, and SVG objects are stored with
`Content-Disposition: attachment`, so the bucket never serves them inline.

## Cost controls

Every generate, revise, and character image is a paid Nano Banana 3 call. Two limits apply per
user:

- **Hourly cap**: `artifacts.maxGenerationsPerHour` (default 60) counts the caller's paid model
  calls in the last hour across routes and tools. An SVG fallback counts as a second call.
  Renders and given SVG count zero. Past the cap, 429 before the model is called.
- **Per-turn limit**: in chat, the image-producing artifact tools share
  `imageGeneration.maxCallsPerTurn` (default 4) with `generate_image`.

No cap covers a whole workspace (X6), so many members can still add up. Pair these limits with
HTTP rate limiting and a provider budget, as in
[Cost and abuse limits](../reference/ai.md#cost-and-abuse-limits).

## Skills teach the workflow

The tools alone don't teach the model when to make a template rather than a one-off design, or
to create a character before drawing a series. Three built-in GPT skills cover that
(`artifact-studio`, `svg-templates`, `characters`). An app seeds them with
`AiApp({builtInSkills: BUILT_IN_ARTIFACT_SKILL_DIRS})`. See
[Skills, the default prompt, and image generation](ai-skills.md#built-in-skills).
