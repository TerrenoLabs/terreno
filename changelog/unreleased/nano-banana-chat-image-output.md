---
category: Fixed
---

- `@terreno/ai` chat turns now treat Nano Banana model ids (such as `gemini-nano-banana-2.1`) as image-output models, like ids containing `image`: the turn offers no tools and asks the model for image output. Before, a Nano Banana turn was sent tools and returned text only.
