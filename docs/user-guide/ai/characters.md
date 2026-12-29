---
title: Keep a character looking the same in every image
area: ai
audience: user
platforms: [web, ios, android]
questions:
  - How do I make the same person appear in several images?
  - How do I create a character?
  - How do I use a character in a prompt?
  - Where can I see my characters?
screens:
  - "example-frontend/components/StudioPanel.tsx"
  - "example-frontend/app/(tabs)/ai.tsx"
added: ai-artifacts-studio
---

# Keep a character looking the same in every image

## What it does

A character is a named person or mascot with a saved look. When you name the character in
a request, the assistant draws them the same way every time.

## How to use it

1. Open the **AI** tab and describe the character, with a name, such as
   `Create a character named Maya: a woman with short red hair and round green glasses`.
2. The assistant saves Maya with a reference picture.
3. In later requests, write `@` and the name, such as
   `Make a bake sale poster with @Maya holding a pie`. Maya looks the same in the new image.

To see your characters, tap **Studio** above the AI chat and pick **Characters**. Tap a name to see
the reference picture and, under **Appearance**, the description the assistant uses.

To change how a character looks, open it, tap **Revise**, and say what to change, such as
`make her hair blue`. The picture and the **Appearance** text both update.

## Intended use

Use characters for mascots and made-up people who appear across many images. Do not create
characters of real people, and do not put anyone's private or health details in a
description: it is sent to the image service with every request that names the character.
Characters belong to a workspace, so pick the same **Workspace** in the **AI** tab that the
character was saved in.

## Related

- [Find and reuse your saved images and designs](artifacts.md)
- [Fill in a template to make a design](templates.md)
