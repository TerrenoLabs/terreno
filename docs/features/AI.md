# AI assistant

## Overview

The AI assistant is a streaming chat built on `@terreno/ai`. It works with any model
provider. Three groups shape how it behaves:

- **The app operator** sets a default system prompt and an image style.
- **Admins** install skills for every user.
- **Each user** adds skills of their own.

The assistant can also generate images with the built-in `generate_image` tool. Skills can
steer those images.

## Admin workflow

Admins work in the admin panel:

- **Admin → Configuration → AI**: set the default system prompt for every chat and the style
  added to every generated image. Changes apply on the next chat turn, with no restart. The
  card title currently reads "Ai".
- **AI → Skills**: create, edit, turn off, or delete global skills. Admins see only global
  skills, never users' personal ones.
- **AI feedback**: read what users said about answers. See
  [Find what users said about AI answers](../user-guide/admin/review-ai-feedback.md).

Steps: [Set the AI assistant's default prompt and skills for everyone](../user-guide/admin/ai-assistant-settings.md).

## User workflow

- **Chat**: on the **AI** tab, ask questions and attach files when the attach button shows. See
  [Chat with the AI assistant](../user-guide/ai/chat.md).
- **Skills**: open **Skills** from the top of the **AI** tab or from **Profile**, then write a skill or upload a `SKILL.md` file or a `.zip`
  package. Type `/skill-name` at the start of a message to apply it, or let the assistant
  load it when the skill fits the request. See [Teach the AI assistant a skill](../user-guide/ai/skills.md).
- **Images**: ask for an image in chat. A skill's images or an earlier attachment can serve
  as references. See [Generate images in the AI chat](../user-guide/ai/generate-images.md).
- **Connect an outside assistant** to the account over MCP. See
  [Connect an AI assistant to your account](../user-guide/account/connect-ai-assistant.md).

## Technical notes

- **Wiring.** `AiApp` takes `defaultSystemPrompt`, `skills: true`, and `imageGeneration`.
  Each is off by default. The example backend turns all three on in
  `example-backend/src/api/ai.ts`.
- **Admin-editable prompts.** Mount `aiConfigurationSchema` on the app's
  `configurationPlugin` model. Then read the prompts on each turn with
  `configurationPromptGetter`.
- **System prompt order.** The layers are:
  1. the default prompt
  2. the registry prompt
  3. project context
  4. the request's `systemPrompt`
  5. the skill catalog and active skills

  An admin `promptName` override replaces layers 1–5. The full rules are in
  [Default system prompt](../reference/ai.md#default-system-prompt).
- **Skills.** Skills use the `GptSkill` model and are served at `/gpt/skills` by
  `addSkillRoutes`. Skill files are stored with `FileStorageService.storeObject` and have no
  `FileAttachment`, so `/files` can't reach them. Deleting the skill removes them. Nothing in
  a package is ever run.
- **Images.** The image model is an image-output `LanguageModel`, such as a Gemini image
  model. The tool asks Google and Vertex for both text and image output. It reads references
  only from server-side storage and never fetches a URL.

## Related

- Reference: [@terreno/ai](../reference/ai.md), in particular
  [Skills in chat](../reference/ai.md#skills-in-chat),
  [Image generation](../reference/ai.md#image-generation), and
  [addSkillRoutes](../reference/ai.md#addskillroutesrouter-options)
- Explanation: [Skills, the default prompt, and image generation](../explanation/ai-skills.md),
  [AI observability](../explanation/ai-observability.md)
- How-to: [Configure GPT skills and image generation](../how-to/configure-gpt-skills-and-images.md)
- User guide: [ai/](../user-guide/ai/), [admin/ai-assistant-settings.md](../user-guide/admin/ai-assistant-settings.md)
