---
category: Breaking
---

Request log lines no longer include the request body. They end with ` Body: <n> bytes` instead. Set `loggingOptions.logRequestBodies: true` to log the redacted JSON body as before.
