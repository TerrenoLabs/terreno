---
category: Fixed
---

`@terreno/ai`: the harness recovery sweep stops the turn a Send now recorded within 10 seconds, as the HTTP stop does: an abort handler that does not return no longer blocks the sweep, and the turn is force-committed `aborted` so the Send now's prompt and other conversations' queued prompts start.
