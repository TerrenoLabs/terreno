---
title: Generate images in the AI chat
area: ai
audience: user
platforms: [web, ios, android]
questions:
  - How do I ask the AI assistant to make an image?
  - What does "Generating image…" mean?
  - Why did I get "Image limit reached for this turn"?
  - Will my generated images still be there later?
  - How do I save a generated image so I can find it again?
screens:
  - "example-frontend/app/(tabs)/ai.tsx"
added: gpt-skills-and-default-prompt
updated: ai-artifacts-studio
---

# Generate images in the AI chat

## What it does

The AI assistant can make an image from your description and show it in the chat. It can
also follow a skill, such as your team's poster style, while it makes the image.

## How to use it

1. Open the **AI** tab.
2. Describe the image you want, such as `Make a poster for a bake sale`. To use a skill,
   start with a slash and the skill's name, such as `/house-style a poster for a bake sale`.
3. Tap send.
4. When the assistant loads a skill, the chat shows a row that reads **Used skill** and the
   skill's name.
5. While the image is being made, a row reads **Generating image…**. When it is ready, the
   row reads **Generated image** and the image appears in the assistant's reply.

Tap a row to see the details the assistant sent. Generated images stay in the conversation:
open it again from your chat history and the image is still there.

To keep an image where you can find, share, and change it later, give it a name in your
request, such as `Make a poster for a bake sale and save it as Bake sale poster`. The
assistant saves it as an artifact: a card with the name appears in the reply, and the image
is listed in **Studio**, which opens from the button above the chat. See
[Find and reuse your saved images and designs](artifacts.md).

If an image cannot be made, the row reads **Image not generated** and the reason shows in
red under it, such as "Image limit reached for this turn". Send a new message to try again.

## Intended use

Each reply can make a limited number of images, 4 unless your organization changed it. Ask
for more in a new message. Image generation is only available when your organization has
turned it on and you pick a model that can use tools.
Images are drawn by the Nano Banana 3 image model.
If you pick a **Nano Banana** model in the chat's model list, it answers with images directly,
but that chat can't use skills or save artifacts. Pick a Gemini text model for those.
Do not describe real people's health information in image requests: your description is
sent to the image service.

## Related

- [Find and reuse your saved images and designs](artifacts.md)
- [Keep a character looking the same in every image](characters.md)
