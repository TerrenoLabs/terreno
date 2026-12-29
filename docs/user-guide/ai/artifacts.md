---
title: Find and reuse your saved images and designs
area: ai
audience: user
platforms: [web, ios, android]
questions:
  - Where do the images and designs the AI assistant made for me go?
  - How do I open an earlier version of a design?
  - How do I download or change something the assistant made?
  - What is the Studio panel?
  - How do I switch between my personal work and my organization's work?
screens:
  - "example-frontend/components/StudioPanel.tsx"
  - "example-frontend/app/(tabs)/ai.tsx"
added: ai-artifacts-studio
---

# Find and reuse your saved images and designs

## What it does

When the AI assistant makes a named image, design, template, or character for you, it is
saved as an artifact you can open again. Each artifact keeps every version, so you can go
back to an earlier one. **Studio**, a panel beside the chat, lists everything saved in your workspace.

## How to use it

1. Open the **AI** tab and ask for something with a name, such as
   `Make a poster for a bake sale and save it as Bake sale poster`.
2. When it is ready, a card with the name appears in the assistant's reply. Tap the card.
3. The artifact opens beside the chat on a wide screen, or full screen on a phone (tap
   **Back** to return to the chat). It shows the picture, its name, and what it is.
4. If it has more than one version, tap **v1**, **v2**, and so on to see each one.
5. Tap **Download** to save the version on screen.
6. To change it, tap **Revise**. The message box fills with `Revise "Bake sale poster": `.
   Finish the sentence, such as `make the title red`, and tap send. The change is saved as a
   new version. On a wide screen the open artifact switches to it by itself; on a phone, tap the
   new card in the reply.

To make something you can fill in again and again, ask `Make a template for an event flyer`. The
assistant saves a new template with fields for its text and colors. Open it in **Studio**, fill
in the fields, name the result, and tap **Render**.

To browse everything you have saved:

1. In the **AI** tab, tap **Studio** above the chat. The list opens beside the chat on a wide
   screen, or full screen on a phone. You can keep chatting while it is open.
2. Under **Workspace** above the chat, pick **Personal** for your own work, or the name of an
   organization you belong to.
3. Pick **Images**, **Designs**, **Templates**, or **Characters** to narrow the list.
4. Tap a name to open it. Close it to go back to the list.
5. Tap **Studio** again to close the panel.

New items show up on their own within about 15 seconds; you do not need to reload.

If nothing is saved yet, Studio says "No artifacts yet". If the list cannot load, tap
**Retry**.

Anything the assistant saves goes to the workspace picked above the chat.

## Intended use

Use artifacts for work you want to find, share, or change later: posters, logos, flyers,
and the people who appear in them. The line under the picture says what you can do:
"You can edit" or "You can view only". Only the person who made an artifact can share it,
and only people who can edit it see **Revise**. Making and revising images uses the
organization's image allowance; a one-off picture you do not need again can stay a plain
chat image (see [Generate images in the AI chat](generate-images.md)).

## Related

- [Share an image or design with other people](share-artifacts.md)
- [Fill in a template to make a design](templates.md)
- [Keep a character looking the same in every image](characters.md)
