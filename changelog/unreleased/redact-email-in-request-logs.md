---
category: Changed
---

The `share` audit source and `recordRequiredAuditEvent`, an audit write that waits for the insert and fails with 503 `Audit log unavailable` when it cannot be made. Request logs now redact any `email` or `recipientEmail` body and query value.
