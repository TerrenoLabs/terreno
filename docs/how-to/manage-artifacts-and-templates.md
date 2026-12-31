# Manage artifacts and templates

Turn on the `@terreno/ai` artifact library with Nano Banana 3, then create a template, render
it, create a character, and share the result. Why it works this way:
[AI artifacts](../explanation/ai-artifacts.md). Every option, route, and status code:
[AI reference](../reference/ai.md#addartifactroutesrouter-options).

Before you start, you need:

- An `AiApp` with chat working ([Configure GPT skills and image generation](configure-gpt-skills-and-images.md)).
- A Vertex project that allows `gemini-nano-banana-3` and a chat model such as `gemini-3.8-flash`.
- A GCS bucket the server can write to.

## 1. Enable artifacts

```typescript
import {
  AiApp,
  BUILT_IN_ARTIFACT_SKILL_DIRS,
  createVertexProvider,
  FileStorageService,
} from "@terreno/ai";

const vertex = createVertexProvider(); // reads GOOGLE_VERTEX_PROJECT
const IMAGE_MODEL_ID = "gemini-nano-banana-3";
const SVG_MODEL_ID = "gemini-3.8-flash";
const gcsBucket = "my-artifacts-bucket";

new AiApp({
  aiService,
  artifacts: {
    maxGenerationsPerHour: 60, // default; paid model calls per user per rolling hour
    maxReferences: 4, // default; characters plus explicit reference images per call
    svgModel: vertex?.languageModel(SVG_MODEL_ID), // SVG fallback when the image model returns none
  },
  builtInSkills: BUILT_IN_ARTIFACT_SKILL_DIRS, // artifact-studio, svg-templates, characters
  fileStorageService: new FileStorageService({bucketName: gcsBucket}),
  gcsBucket,
  imageGeneration: {
    maxCallsPerTurn: 4, // default; shared by generate_image and the artifact tools
    model: ({modelId}) =>
      vertex?.isModelAllowed(modelId) ? vertex.languageModel(modelId) : undefined,
    modelId: IMAGE_MODEL_ID,
  },
  skills: true,
}).register(app);
```

- `artifacts` mounts `/gpt/artifacts` only when `fileStorageService` and `gcsBucket` are both
  set. Otherwise the server logs a warning and the routes are 404.
  To keep the routes in OpenAPI when storage is configured at runtime, call `addArtifactRoutes`
  with a getter for `fileStorageService`; the routes answer 503 `File storage is not configured`
  until it returns a service (the example backend does this).
- Without `imageGeneration`, generate and revise return 503 `Image generation is not configured`.
  Renders and given template SVG still work.
- When `TerrenoApp` has `organizations` on ([Add organizations](add-organizations.md)), artifacts
  follow `X-Organization-Id` with no extra setting. Otherwise the header is ignored and every
  artifact is personal.
- Without `svgModel`, an SVG request the image model can't answer is 502 `The image model
  returned no SVG`.
- Artifact tools need a text model as the chat model. `gemini-nano-banana-3` can be in the chat model
  picker for direct image replies, as in the example app, but an image-output model gets no tools,
  so chat can't save or revise artifacts while it is picked.
- Built-in skills are seeded in the background on register. Check the log line
  `Built-in skills seeded`.

Regenerate the frontend SDK after you change the backend: `cd example-frontend && bun run sdk`.

## 2. Create a template

Send SVG with a `<metadata data-terreno-template>` block. Use `{{name}}` for text and
`data-var="name"` for colors, images, and characters:

```bash
curl -X POST localhost:4000/gpt/artifacts/generate \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "X-Organization-Id: $ORG_ID" \
  -d @- <<'EOF'
{
  "kind": "template",
  "name": "Event poster",
  "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 400 200\"><metadata data-terreno-template>{\"variables\":[{\"name\":\"title\",\"label\":\"Title\",\"kind\":\"text\"},{\"name\":\"accent\",\"label\":\"Accent\",\"kind\":\"color\",\"default\":\"#e4572e\"},{\"name\":\"host\",\"label\":\"Host\",\"kind\":\"character\"}]}</metadata><rect data-var=\"accent\" width=\"400\" height=\"200\"/><text x=\"20\" y=\"40\">{{title}}</text><image data-var=\"host\" x=\"280\" y=\"60\" width=\"100\" height=\"100\"/></svg>"
}
EOF
```

- 201 returns the template with its `variables`.
- 400 `Template SVG is not allowed` lists every issue in `detail`, such as an undeclared
  variable or a `<script>`. Nothing is saved.
- 409 `That name is already taken`: pick another name. Names are unique per workspace and kind,
  ignoring case.
- Leave out `X-Organization-Id` to save it in your personal library.

You can also ask in chat: "make an SVG template for an event poster with a title and an accent
color". The model calls `create_artifact` with `kind: "template"`.

## 3. Create a character

```bash
curl -X POST localhost:4000/gpt/artifacts/generate \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "X-Organization-Id: $ORG_ID" \
  -d '{"kind": "character", "name": "Maya", "appearance": "A woman with short red hair and round green glasses", "prompt": "Head and shoulders, facing the camera, plain background"}'
```

From now on, `@Maya` in any image or design prompt in that workspace adds her reference image and
appearance. In chat: "create a character named Maya: a woman with short red hair and round green
glasses", then "make a bake sale poster with @Maya holding a pie".

## 4. Render the template

```bash
curl -X POST localhost:4000/gpt/artifacts/$TEMPLATE_ID/render \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "X-Organization-Id: $ORG_ID" \
  -d '{"name": "Spring bake sale", "values": {"title": "Spring bake sale", "host": "Maya"}}'
```

- 201 returns a new `design` with `sourceTemplateId` and `values`. No model is called, so this
  never counts toward the hourly cap.
- A `character` value is a character name. The server fills the slot with her reference image.
- 400 `The template could not be rendered` lists bad or missing values in `detail` (for
  example a color that isn't hex). 400 `Unknown character: <name>` means no readable character
  has that name in this workspace.

## 5. Share it

```bash
curl -X POST localhost:4000/gpt/artifacts/$DESIGN_ID/share \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "X-Organization-Id: $ORG_ID" \
  -d '{"visibility": "restricted", "access": [{"email": "sam@example.com", "role": "editor"}]}'
```

- Only the owner or an org admin can share (403 otherwise).
- The list replaces the current one; `[]` clears it.
- Any unknown email, or a non-member on an org artifact, is the same 400
  `Couldn't share with that email`.

In an app, `ArtifactViewer` and `ShareArtifactModal` from `@terreno/ui` do the same from
**Share** ([UI reference](../reference/ui.md#shareartifactmodal)). `GPTChat` shows each artifact
the tools make as a card that opens the viewer ([GPTChat artifacts](../reference/ui.md#artifacts)).

## 6. Check it

1. `GET /gpt/artifacts?kind=character` lists Maya.
2. `GET /gpt/artifacts/$DESIGN_ID/versions` returns one version with a `displayUrl`.
3. Signed in as sam@example.com, `GET /gpt/artifacts/$DESIGN_ID` returns 200; as another member,
   403.
4. Run the manual cases AI-002 and AI-003 in the [AI regression suite](../regression/ai.md).
   Only the real model proves that a character stays recognizable and that SVG output works.
