---
category: Changed
---

`@terreno/syncdb` `apiFetch` sends an `x-request-id` header on every request, and `ApiError` gains `requestId`, `hint`, `aboutUrl` and `code` fields read from the server's error body.
