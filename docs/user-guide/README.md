# User guide

The end-user guide for the example app: one page per feature, in the words users see on
screen, which chat agents read to answer "how do I…" questions.

Run `bun run check:user-guide` after you edit a page. The page format, frontmatter, and
writing bar are in the planning plugin's
[user-guide contract](https://github.com/TerrenoLabs/terreno-skills/blob/master/plugins/terreno-planning/references/user-guide.md). To draft
pages for features that shipped without one, run the `backfill-user-guide` skill.

## Pages

| Area | Page | Audience | Title |
| --- | --- | --- | --- |
| account | [sign-up.md](account/sign-up.md) | user | Create an account |
| account | [sign-in.md](account/sign-in.md) | user | Sign in |
| account | [reset-password.md](account/reset-password.md) | user | Reset your password |
| account | [verify-email.md](account/verify-email.md) | user | Confirm your email address |
| account | [profile.md](account/profile.md) | user | Update your profile |
| account | [notification-preferences.md](account/notification-preferences.md) | user | Choose how you get notifications |
| account | [connect-ai-assistant.md](account/connect-ai-assistant.md) | user | Connect an AI assistant to your account |
| admin | [manage-records.md](admin/manage-records.md) | admin | Browse and edit records in the admin panel |
| admin | [mcp-gateway.md](admin/mcp-gateway.md) | admin | Control which tools assistants can use |
| admin | [ai-assistant-settings.md](admin/ai-assistant-settings.md) | admin | Set the AI assistant's default prompt and skills for everyone |
| admin | [review-ai-feedback.md](admin/review-ai-feedback.md) | admin | Find what users said about AI answers |
| admin | [review-ai-sessions.md](admin/review-ai-sessions.md) | admin | Read a user's AI conversation |
| admin | [set-user-password.md](admin/set-user-password.md) | admin | Set a user's password |
| ai | [chat.md](ai/chat.md) | user | Chat with the AI assistant |
| ai | [skills.md](ai/skills.md) | user | Teach the AI assistant a skill |
| ai | [generate-images.md](ai/generate-images.md) | user | Generate images in the AI chat |
| ai | [artifacts.md](ai/artifacts.md) | user | Find and reuse your saved images and designs |
| ai | [share-artifacts.md](ai/share-artifacts.md) | user | Share an image or design with other people |
| ai | [templates.md](ai/templates.md) | user | Fill in a template to make a design |
| ai | [characters.md](ai/characters.md) | user | Keep a character looking the same in every image |
| documents | [files.md](documents/files.md) | user | Store and organize files |
| todos | [manage-todos.md](todos/manage-todos.md) | user | Add, complete, rename, and delete todos |
| todos | [summarize-todos.md](todos/summarize-todos.md) | user | Summarize your todos and rate the summary |
