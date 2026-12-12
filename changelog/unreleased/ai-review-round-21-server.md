---
category: Fixed
---

`@terreno/ai`: every route and `modelRouter` action handler the package registers hands `@terreno/api` only a cause-free error (`safeHandler`, `safeAction`), so a database read that fails before a resumed chat stream opens answers a fixed 500 `resume-failed` with an `errorRef` instead of the raw failure in the framework's log and error tracking. A tool call id is logged only as a keyed hash (the model picks it, so an id-shaped one can spell content), and harness errors carry no cause.
