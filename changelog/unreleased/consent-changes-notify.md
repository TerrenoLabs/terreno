---
category: Added
---

Consent forms show users what changed since they last agreed, and admins can notify affected users when they publish a new version. `GET /consents/pending` items carry `previousVersion`, `ConsentFormScreen` shows a changes panel (`showChanges`), and `POST /consent-forms/:id/publish` takes `{notify}`. `ConsentApp` adds `onConsentVersionPublished`, `notifications`, `audienceBatchSize`, and `dispatchIntervalMs`. See [Notify users of consent changes](docs/how-to/notify-users-of-consent-changes.md).
