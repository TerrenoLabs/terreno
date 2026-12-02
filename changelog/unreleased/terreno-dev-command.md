---
category: Added
---

`terreno dev` runs the backend and the web app in one terminal, waits for the backend `/health`, and stops both on Ctrl+C.

`terreno dev` also starts a persistent replica-set `mongod` (data in `.terreno/dev`, `--data-dir` to change) when `MONGO_URI` does not reach a replica set on a loopback host, and exits with a clear message for a standalone server, a wrong set name, or an unreachable remote host.
