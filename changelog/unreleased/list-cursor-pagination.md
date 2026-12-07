---
category: Added
---

List routes support cursor pagination. `?pagination=cursor` (or a non-empty `after`) pages by position instead of `skip`: the response adds `nextCursor`, which the next request sends as `after`. The sort must be one field, with `_id` as the tie-break. The cursor holds only a row id; the server reads that row under the caller's own filter, so a cursor never leaks a hidden sort value and another user's cursor is rejected. Cursor mode omits `total` unless the request sends `totalMode`. Requests without the new parameters are unchanged; `pagination` and `after` are now reserved and can no longer be used as field filters. See `docs/how-to/paginate-large-lists.md`.
