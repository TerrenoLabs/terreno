---
category: Added
---

`AuthOptions.profileWritableFields` and `signupWritableFields` allowlist the user fields `PATCH /auth/me` and `POST /auth/signup` may write. Unset, `secureDefaults: "warn"` keeps today's behaviour and warns once per field outside `name` and `email`; `"enforce"` applies that list.
