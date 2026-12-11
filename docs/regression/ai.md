# AI regression suite

Area: AI
Owner: unassigned
Last full run: never

Manual and automated regression cases for `@terreno/ai` features. Each row names the
automated test that covers it, or `manual` when only a person can check it.

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| AI-001 | A global style skill with a reference image steers a real Nano Banana image | Start example-backend with a Vertex project that allows `gemini-nano-banana-3` and with file storage configured. As admin, upload `example-frontend/e2e/fixtures/team-poster.zip` (SKILL.md + a flat pastel reference PNG) with **Install for everyone** on. Sign in as test@example.com, open **AI**, and send "/team-poster a poster for a bake sale". | The chat shows "Used skill team-poster", then one generated image whose palette and style match the reference PNG. Reloading the page still shows the image. | web | manual | gpt-skills-and-default-prompt |
| AI-002 | A character stays recognizable across artifacts on the real model | Start example-backend with a Vertex project that allows `gemini-nano-banana-3` and with a GCS bucket configured. Sign in as test@example.com. In **AI**, send "create a character named Maya: a woman with short red hair and round green glasses", then "make a bake sale poster with @Maya holding a pie", then "make a library flyer with @Maya reading". | Both images show the same person: short red hair and round green glasses. **Studio → Characters** lists Maya. | web | manual | ai-artifacts-studio |
| AI-003 | Nano Banana 3 returns a usable SVG design | Same setup as AI-002. In **AI**, send "make an SVG logo for a bakery called Crumb, save it as Crumb logo". | A **Crumb logo** card appears. In the panel the logo is sharp at any zoom, the text "Crumb" can be selected on web, and **Download** saves a `.svg` file. | web | manual | ai-artifacts-studio |
