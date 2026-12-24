# Consent forms

`ConsentApp` gives an app versioned consent forms (terms, privacy, HIPAA, research, and
custom agreements), a record of every response, and a gate that keeps a user out of the app
until they have answered every form that applies to them.

## Forms and versions

A `ConsentForm` has a `slug`, a `version`, localized markdown `content`, and options such as
required checkboxes, a drawn signature, and whether the user may decline. Publishing
(`POST /consent-forms/:id/publish`) copies the form to `version + 1`, activates the copy, and
deactivates every other version of the same slug. Only active forms are shown to users. Publish a new version rather than editing
a form users have already answered, so each response still points at the text the user saw.

An app can narrow which active forms apply to a user with `resolveConsentForms(user, forms)`,
for example to show a research consent only to enrolled members. Every consent endpoint that
asks "which forms apply to this user" runs the same resolver.

## Responses

A `ConsentResponse` records one answer to one form version: `agreed`, `agreedAt`, the locale
shown, checkbox values, an optional signature, and `formVersionSnapshot`. With
`auditTrail: true`, it also keeps the user's IP address and user agent and a snapshot of the
exact content they saw. Responses are append-only. A user who answers again gets a new
record, so the history of what they agreed to, and when, is never rewritten.

## The gate

`GET /consents/pending` returns the forms that apply to the user and that the user has not
answered at the form's current version. The client (`ConsentNavigator` in `@terreno/ui`)
shows them one at a time until the list is empty. A decline also clears the form from the
list: the user has answered it.

When a form is republished, every user's earlier answer is for an older version, so the new
version reappears in their gate.

### Showing what changed

Each pending form carries `previousVersion` when the user has answered an earlier version of
the same slug: `{version, agreed, respondedAt, defaultLocale, content, checkboxes}`. It comes
from the user's latest own response (highest `agreedAt`, never a provisional one) whose form
has the same `slug` and a lower version than the pending form. Skipped versions and declined
answers count. The old form is loaded even when it is soft-deleted. A response whose form
document no longer exists is ignored, because a response has no slug of its own.

With `auditTrail`, the response's `contentSnapshot` is the text the user actually saw. It
replaces the old form's text under the locale it was served in: the response locale when the
old form has that locale, otherwise the old form's `defaultLocale`. Without a snapshot,
`content` is the old form's content as stored. Set `showChanges: false` on `ConsentApp` to
leave `previousVersion` out of every item.

## Announcing a new version

Every new active version (publish, admin create, `syncConsents`) records
`versionEvent: {status: "pending", notify}` on the form. `ConsentApp` dispatches pending events
in the background: it claims one atomically (`processing`), walks the users who still owe the
form in batches of `audienceBatchSize` (default 500), calls `onConsentVersionPublished` once per
batch with a stable `eventId` (`<formId>:<version>`), then marks it `done`. A version replaced by a
newer active one is marked `done` without dispatch. Forms with no `versionEvent` are never
dispatched.

When the event's `notify` is true and `notifications.sendMail` / `sendPushToUser` are set, each
user also gets a generic email and push. The default copy never names the form, because titles
can reveal treatment; `notifications.buildMessage(form)` overrides it. Hook and sender errors are
logged as a stable reason label and the user id only (never the error text) and never fail publish.

A sweep runs at register and every `dispatchIntervalMs` (default 60000, unref'd). A `processing` event whose `claimedAt` heartbeat is older than 15 minutes
is reclaimed and resumes after the last user of its last finished batch (`versionEvent.afterUserId`,
`nextBatchIndex`), so a crash repeats at most the batch in flight: dedupe on `eventId`. Each claim carries a random `claimToken`; refreshes and completion only apply for that token, so a worker that was reclaimed stops sending. A form deactivated or soft-deleted while queued is closed without announcing it. The audience and the resolver see the same inputs as `GET /consents/pending`: the ordered active forms, a hydrated user, and an exact document-and-version answer match. `versionEvent` is server-owned: client writes on create and update are dropped. On hosts with CPU only during requests, set `dispatchIntervalMs: 0`
and call the exported `dispatchPendingConsentVersions({userModel, ...})` from a cron.

## Provisional signatures

Some consent is given before the user ever opens the app. A guardian may agree on the phone
at intake, or staff may record verbal consent during a visit. For compliance the form must
count as signed from that moment, but the user should still read the form and sign it
themselves.

A provisional signature is a `ConsentResponse` with `provisional: true`. Staff create it with
`POST /consent-responses/provisional`, naming the target user, the form, and a required note
that explains how consent was obtained. The response records:

- `agreed: true` and `agreedAt` (server time)
- `provisionalSignedBy`: the staff member who recorded it
- `provisionalNote`: the note (trimmed, at most 2000 characters)
- `formVersionSnapshot`, plus `contentSnapshot`, `provisionalSignerIp`, and
  `provisionalSignerUserAgent` when `auditTrail` is on

`ipAddress`, `userAgent`, `signature`, and `signedAt` stay empty. Those fields describe the
user's own device and signature, and the user did not sign.

### Why a provisional signature does not clear the gate

Only the user's own responses remove a form from `/consents/pending`. A provisional signature
is a record that someone else vouched for the user's consent. It is not the user's consent in
their own words. Keeping the form in the gate means the user still meets it, reads it, and
agrees or declines. The gate tells them who signed on their behalf and when, but not the
signer's note: that stays in the admin audit history. The user's own answer is stored as a separate response, so both records
stay for audit.

A separate `ProvisionalConsent` model was rejected. A field on `ConsentResponse` keeps one
audit trail per user and reuses the existing admin screens, populate paths, and PDF code.

### Voiding a provisional signature

A provisional signature recorded in error (the wrong member, the wrong form) is voided with
`POST /consent-responses/:id/void` and a required reason. Voiding sets `voidedAt`,
`voidedBy`, and `voidReason`; it never deletes the record, so the audit history shows both
the signature and its void. A voided signature no longer counts as consent, and the user's
gate no longer mentions it. Only provisional signatures can be voided: the user's own
answers are theirs to change by answering again.

### What counts as signed

`getConsentStatuses` (and `GET /consent-responses/status`) is the "considered signed"
contract. For each form that applies to the user, only non-voided responses to the current
version count. The user's own latest answer always wins: agreeing makes the form `signed`, declining
makes it `declined`. Without one, a provisional signature makes it `provisional`, which
counts as consented. Otherwise it is `pending`. App code that needs to know whether a user
may proceed (for example before scheduling a visit) checks `isConsented` on these rows
instead of reading responses directly.

### Who may sign for another user

Pass `accessControl` to `ConsentApp` to use RBAC. Any authenticated user whose roles grant
`consentResponse:signOnBehalf` may then sign for others. The built-in `admin` role includes
that action, and existing unsealed admin roles gain it the next time roles are seeded. The
merge runs on every seed, so removing `signOnBehalf` from the `admin` role does not stick.
To keep admins from signing, give them a custom role instead of `admin`.
Without `accessControl`, only users with `admin: true` may sign, and `ConsentApp` logs a
warning at register.

There is no relationship check: a permitted signer may sign for any user. A signer cannot
sign for themselves, and the form must be active and must apply to the target user under
`resolveConsentForms`. The same permission covers reading another user's consent statuses.
When `AuditApp` is registered, every provisional signature, void, and status read writes an
`AuditEvent` naming the actor and the target user. Audit events gain a `read` operation and
a `viewed` verb for these reads.

Reference: [ConsentApp](../reference/api.md#consent-forms-consentapp).
