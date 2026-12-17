---
category: Added
---

`terreno generate resource <Name> --field title:String:required` writes a model, types, synced route, registration, and a backend test in one command, then regenerates both SDKs when the backend is running. `--dry-run` prints the plan, `--skip sdk` skips regeneration, and `--json` reports `{ok, applied, plan, sdk}`.
