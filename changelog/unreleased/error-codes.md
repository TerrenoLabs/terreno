---
category: Changed
---

Framework throw sites now carry catalog error codes with hints: `unauthenticated`, `method-disabled`, `method-not-permitted`, `permission-denied-owner`, `permission-denied`, `validation-failed` (Mongoose validation and cast errors), `query-param-not-allowed` (list queries; spelling unchanged), `stale-write-conflict` (409 from a stale `If-Unmodified-Since` or sync `baseSeq`), and `update-many-on-synced-model` (`updateMany` on a model with `syncPlugin` now throws an `APIError` instead of a plain `Error`). Status and title are unchanged, and codes that already existed are unchanged. Responses gain `code` and `links.about`; Sentry grouping changes only for errors that had no code before.
