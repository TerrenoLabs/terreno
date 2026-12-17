# Secure document sharing and document requests in Documents

Terreno's Documents feature (`DocumentStorageApp` in `@terreno/admin-backend`, the
`DocumentStorageBrowser` in `@terreno/admin-frontend`) lets a signed-in user keep files in a
per-user folder on Google Cloud Storage. No one else can get at those files: there are no share
links, no way to ask an outside person for a file, and no record of who opened what. This
change adds both directions. A user can share one file with an outside email address, and the
recipient proves they own that inbox with a one-time code before they can download it. A user
can also send an upload link that asks an outside person for files, and the files land in the
user's Documents. Every step is written to the framework audit log, and links expire, can be
single-download, and can be revoked. Underneath, Documents moves onto the pluggable
`StorageAdapter` contract (approved in `2026-11-13-storage-and-email-adapters.md`, never built),
so sharing works on GCS, S3, a local disk, or memory in tests. Flourish (care teams sending
or collecting documents from families) is the first expected adopter.

## The idea

- **Storage contract (`@terreno/api`)**: `StorageAdapter` with memory, local disk, GCS and
  S3-compatible adapters, exactly as specified in tasks T1–T7 of
  `docs/plans/2026-11-13-storage-and-email-adapters.md` (now moved here). `DocumentStorageApp`
  and `FileStorageService` take `adapter`; their GCS constructors keep working.
- **Document links (`@terreno/admin-backend`)**: a new `DocumentLink` model, one row per link,
  with `kind: "share" | "request"`. `DocumentStorageApp` gains an opt-in `sharing` option.
  When set, it mounts a `modelRouter` at `/document-links`:
  - Owner actions (signed in): `POST /document-links/share`, `POST /document-links/request`,
    list and read (own links only), `POST /document-links/:id/revoke`,
    `GET /document-links/:id/activity`. Plain create, update and delete answer 405.
  - Recipient actions (anonymous, `allowAnonymous`, IP rate-limited):
    `POST /document-links/access/status`, `/access/start` (email the code),
    `/access/verify` (check the code, return a 30-minute access session).
  - Byte routes on the plugin (the same raw-route exception `DocumentStorageApp` already uses
    for file bytes): `POST {basePath}/links/download` streams the shared file to a holder of
    an access session; `POST {basePath}/links/upload` takes a multipart file for a request link.
  - The raw link token (32 random bytes) is returned once, at create, and stored only as a
    SHA-256 digest. Codes are 6 digits, HMAC-digested, 10 minutes, 5 tries. Every token and code
    travels in a POST body or header, never in an API URL, and recipient emails are redacted from
    logged bodies, so request logs hold neither.
- **Audit (`@terreno/api`)**: `AUDIT_EVENT_SOURCES` gains `"share"`. Every link action writes an
  `AuditEvent` with `modelName: "DocumentLink"`, `recordId` = link id, and
  `after.shareAction` (`created`, `opened`, `codeSent`, `codeRejected`, `locked`, `verified`,
  `downloaded`, `refused`, `fileReceived`, `revoked`, `emailed`) plus recipient email, IP and
  user agent. The owner reads their link's events through `/activity`; admins see all of them
  in the existing read-only Audit Log screen.
- **UI (`@terreno/admin-frontend` + example app)**: a **Share** action per file and a
  **Request files** button in `DocumentStorageBrowser`; a **Links** view listing every link with
  its status, activity and a **Revoke** button; public recipient screens at `/share/<token>` and
  `/upload/<token>` that ask for the email, then the code, then download or upload.

What the code protects against, stated plainly: a forwarded or leaked link, and mail scanners
(Outlook Safe Links and similar) that open links before the person does. It is not a second
factor against a compromised inbox, because the link and the code go to the same address.
Nothing a GET does changes a link: only a POST after a verified code counts as a download.

Rejected: handing the recipient a signed storage URL. A signed URL can be reused until it
expires, so it breaks single-download and lets a download happen with no audit row.
Rejected: a separate `@terreno/secure-share` package; the owner chose to build on Documents (D1).

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | Storage contract, memory adapter, conformance cases | none | api/src/storage | unit |
| T2 | Local disk adapter with signed URLs | T1 | api/src/storage | unit + supertest |
| T3 | GCS adapter | T1 | api/src/storage | unit (GCS mock) |
| T4 | S3-compatible adapter | T1 | api/src/storage | unit (client double) |
| T5 | Export storage from `@terreno/api`, reference docs | T2, T3, T4 | api entry, docs | api smoke |
| T6 | `FileStorageService` takes any adapter | T5 | ai | ai suites |
| T7 | `DocumentStorageApp` takes any adapter | T5 | admin-backend | supertest |
| T8 | `share` audit source + fail-closed audit write | T5 | api/src/audit | unit |
| T9 | Tracer: share a file, recipient verifies code, downloads | T7, T8 | admin-backend documentLinks | supertest |
| T10 | Expiry and download limits, prefetch-safe | T9 | admin-backend documentLinks | supertest |
| T11 | Revoke, and deleting a file revokes its links | T10 | admin-backend | supertest |
| T12 | Verification hardening: no enumeration, lockout, resend cap, IP limit | T10, T11 | admin-backend documentLinks | supertest |
| T13 | Link email on create, overridable templates | T10 | admin-backend documentLinks | supertest |
| T14 | Owner activity endpoint | T11 | admin-backend documentLinks | supertest |
| T15 | Request links: recipient uploads into the owner's Documents | T12, T13 | admin-backend documentLinks | supertest |
| T16 | Content checks on every upload (type sniffing, office formats) | T15, T11 | admin-backend | supertest |
| T17 | Example backend wiring: adapter from env, sharing on, dev outbox, spec shards | T6, T14, T16 | example-backend, CI config | backend tests |
| T18 | Share and Request modals in the Documents browser | T17 | admin-frontend, example-frontend | component + Playwright |
| T19 | Links view: status, activity, revoke | T18 | admin-frontend, example-frontend | component + Playwright |
| T20 | Recipient download screen `/share/<token>` | T19 | admin-frontend, example-frontend | component + Playwright |
| T21 | Recipient upload screen `/upload/<token>` | T20 | admin-frontend, example-frontend | component + Playwright |
| T22 | Developer docs: explanation, how-to, references, changelog | T19, T21 | docs | docs checks |

Tracer: T9 — `POST /document-links/share` → `/access/start` → `/access/verify` →
`POST /documents/links/download` returns the file's bytes, on the memory adapter.
E2E: 5 specs (browser) in `example-frontend/e2e/`, written in T18–T21; plus the api smoke from T5.
Regression: DOCSHARE-new-1 and DOCSHARE-new-2 (real email delivery; a real mail scanner) → new
`docs/regression/documents.md`.
User guide: 4 new pages under `docs/user-guide/documents/`, 1 updated (`files.md`).
Design: None — no canvas; screens reuse `Modal`, `TextField`, `SelectField`, `DataTable`; ASCII
sketches in `## Design`.
Out of scope: access notifications, view-only preview, passphrase/SMS second factor, auto-purge,
virus scanning, recipient domain allowlist, bulk/multi-file shares, the signed-upload router and
mail adapters from the 2026-11-13 plan (see Expansions).
Open risks: sharing refuses to work (503) whenever the audit log cannot be written — deliberate, so no disclosure goes unrecorded; streaming downloads through the API holds a connection per download (fine at
the current 10 MB cap; large files need X12); the recipient screens are web-first (native
download is not supported by `DocumentStorageBrowser` today).
Elephant: a user can share someone's information with a mistyped email address. The code step
cannot stop that, because the code goes to the address typed, not the one meant, so a share
sent to the wrong real inbox is still a disclosure. Revoke and the audit trail make it
recoverable and reportable, not preventable (X5's domain allowlist helps).

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | `api/e2e/smoke.ts` (one added check) | http | From the built `@terreno/api`, `LocalDiskStorageAdapter` writes and reads back bytes, and importing the package with no vendor SDK installed does not throw | T5 |
| E2 | `example-frontend/e2e/document-sharing-owner.spec.ts` (`user can share a file and copy the link`) | browser | A signed-in user uploads `note.txt`, presses **Share**, enters `recipient@example.com`, turns **Email the link** off, presses **Create link**, sees a link starting with `http://localhost:8082/share/`; the Links view lists the link as **Active** | T18 |
| E3 | `example-frontend/e2e/document-sharing-owner.spec.ts` (`user can revoke a link and see its activity`) | browser | After the recipient flow ran once through the API, the link's activity lists **Code sent**, **Verified**, **Downloaded**; pressing **Revoke** shows **Revoked**; the recipient page then shows `share-status-revoked` | T19 |
| E4 | `example-frontend/e2e/document-sharing-recipient.spec.ts` (`recipient verifies their email and downloads once`) | browser | Signed out, the recipient opens a single-download link, enters the email, reads the code with `GET /comms/dev/outbox?to=` using an admin token from `e2e/helpers/adminAuth.ts` (a new helper `e2e/helpers/devOutbox.ts`), enters it, presses **Download**, and the browser saves `note.txt` with the uploaded bytes; reopening the link shows `share-status-used` | T20 |
| E5 | `example-frontend/e2e/document-sharing-recipient.spec.ts` (`wrong email gets no code and five wrong codes lock the link`) | browser | A different email sees the same "check your inbox" message and the outbox holds no mail for it; five wrong codes show `share-status-locked` | T20 |
| E6 | `example-frontend/e2e/document-requests.spec.ts` (`recipient uploads requested files into the owner's Documents`) | browser | The owner creates a request link for `family@example.com`; signed out, the recipient verifies and uploads `form.pdf`; the owner sees `form.pdf` under **requests/** in Documents and **File received** in the link's activity | T21 |

Backend tasks T1–T4, T6–T16 are proven by unit and supertest suites, which the e2e guide ranks
below smoke and e2e. Specs E2–E6 are registered in `scripts/ci/e2eAffected/shards.ts`,
`.circleci/continue-config.yml` and `.github/workflows/e2e-ci.yml` by T17 so CI runs them from the first task that writes one.

## Regression cases

Destination: DOCSHARE → docs/regression/documents.md

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| DOCSHARE-new-1 | Share email and code reach a real inbox | Start example-backend with SendGrid configured; sign in as `test@example.com`; in **Documents** upload any PDF, press **Share**, enter an inbox you can read, leave **Email the link** on, press **Create link**; open the email, follow the link in a private window, enter the same address, then the code from the second email | Two emails arrive from the configured sender; neither names the file or holds the note; the link opens the **Shared document** screen; after the code, **Download** saves the PDF | web | E4 (automated part) | secure-document-sharing |
| DOCSHARE-new-2 | A mail scanner does not use up a single-download link | As DOCSHARE-new-1, with **Single download** on, sending to an Outlook.com or Microsoft 365 inbox with Safe Links on; wait one minute, then follow the link and finish the code step | The download works once; in **Documents → Links** the link's activity may show **Opened** from a scanner, but only one **Downloaded** row, from your browser | web | manual | secure-document-sharing |

## User guide

| ID | Page | Change | Audience | Written in |
| --- | --- | --- | --- | --- |
| G1 | `docs/user-guide/documents/share-a-file.md` | new | user | T18 |
| G2 | `docs/user-guide/documents/request-files.md` | new | user | T18 |
| G3 | `docs/user-guide/documents/manage-links.md` | new | user | T19 |
| G4 | `docs/user-guide/documents/open-a-shared-file.md` | new | user | T20 |
| G5 | `docs/user-guide/documents/files.md` (mention **Share**, **Request files**, the **requests** folder) | update | user | T21 |

G4 is written for the recipient, who has no account; it also covers uploading to a request link.

## Design

None — no canvas; UI criteria come from the request and the sketches below. The new pieces reuse existing
`@terreno/ui` parts (`Modal`, `TextField`, `SelectField`, `CheckBox`, `Badge`, `DataTable`,
`Button`). Sketches the tasks build to:

```text
Share "note.txt"                         Shared document (public, /share/<token>)
  Recipient email [_______________]        Step 1  Your email  [__________] [Send code]
  Link expires    [7 days      v]          Step 2  Code        [______]     [Verify]
  [x] Single download                      Step 3  note.txt · 12 KB · from Pat
  [x] Email the link                               Note: "Here is the form"
  Note (shown after the code) [____]               Expires Dec 24 · 1 download left
              [Cancel] [Create link]               [Download]
  -> Link: http://…/share/abc…  [Copy]     States: checking, expired, revoked, used, locked

Request files                            Documents   [Files | Links]
  From (email)    [_______________]        File/Request  Recipient        Status   Expires  Used
  Link expires    [7 days      v]          note.txt      r@example.com    Active   Dec 24   0/1
  Most files      [10]                     Request       family@ex…       Used     Dec 30   2/2
  [x] Email the link                       (row) -> Link detail: status, expiry, Revoke
  Note (shown after the code) [____]                 Activity: Downloaded · Dec 18 10:02 · 1.2.3.4
              [Cancel] [Create link]                           Verified   · Dec 18 10:01 · 1.2.3.4

Send files (public, /upload/<token>)
  Steps 1–2 as Shared document
  Step 3  From Pat: "Please send your insurance card"   You can send 2 more files
          [Choose file]   form.pdf  Sent   ·   big.pdf  This file is too large
```

## Tasks

- [x] **T1** — Add the storage adapter contract, a memory adapter and conformance cases
  - Depends on: none
  - Files: api/src/storage/types.ts, api/src/storage/memoryAdapter.ts, api/src/storage/memoryAdapter.test.ts, api/src/storage/adapterContract.ts, api/src/storage/keys.ts, api/src/storage/keys.test.ts
  - Spec: `docs/plans/2026-11-13-storage-and-email-adapters.md` T1 — Criteria, Seam, Interface, Cases, Blast radius and Docs apply unchanged.
  - Test skills: terreno-backend-tests

- [x] **T2** — Add a local disk storage adapter with signed read and write URLs
  - Depends on: T1
  - Files: api/src/storage/localDiskAdapter.ts, api/src/storage/localDiskAdapter.test.ts, api/src/storage/localStorageApp.ts, api/src/storage/localStorageApp.test.ts
  - Spec: 2026-11-13 plan T2, unchanged.
  - Test skills: terreno-backend-tests

- [x] **T3** — Add a Google Cloud Storage adapter
  - Depends on: T1
  - Files: api/src/storage/gcsAdapter.ts, api/src/storage/gcsAdapter.test.ts
  - Spec: 2026-11-13 plan T3, unchanged.
  - Test skills: terreno-backend-tests

- [x] **T4** — Add an S3-compatible storage adapter
  - Depends on: T1
  - Files: api/src/storage/s3Adapter.ts, api/src/storage/s3Adapter.test.ts
  - Spec: 2026-11-13 plan T4, unchanged.
  - Test skills: terreno-backend-tests

- [x] **T5** — Export the storage adapters from `@terreno/api` and document them
  - Depends on: T2, T3, T4
  - Files: api/src/index.ts, api/src/tests.ts, api/package.json, knip.jsonc, bun.lock, api/e2e/smoke.ts, docs/reference/storage.md, docs/reference/api.md, docs/reference/README.md, changelog/unreleased/storage-adapters.md, docs/plans/2026-11-13-storage-and-email-adapters.md
  - Spec: 2026-11-13 plan T5, with two changes: it does not wait for that plan's T16 (the mail adapters stay there; whichever of the two lands second rebases its `knip.jsonc` and `bun.lock` edits), and it annotates the 2026-11-13 plan: its T1–T7 each gain "Moved to 2026-12-17-secure-document-sharing", and its T8 depends on this plan's T5.
  - Test skills: terreno-backend-tests

- [x] **T6** — Let `FileStorageService` use any storage adapter
  - Depends on: T5
  - Files: ai/src/service/fileStorage.ts, ai/src/service/fileStorage.test.ts, ai/src/service/fileStorageAdapter.test.ts, docs/reference/ai.md
  - Spec: 2026-11-13 plan T6, unchanged.
  - Test skills: terreno-backend-tests

- [x] **T7** — Let `DocumentStorageApp` use any storage adapter
  - Depends on: T5
  - Files: admin-backend/src/documentStorageApp.ts, admin-backend/src/documentStorageApp.test.ts, admin-backend/src/documentStorageAdapter.test.ts, docs/reference/admin-backend.md
  - Spec: 2026-11-13 plan T7, unchanged. `@google-cloud/storage` stays a regular dependency of `@terreno/admin-backend`, so apps that pass only `bucketName` keep working without installing anything (no breaking change).
  - Test skills: terreno-backend-tests

- [x] **T8** — Add the `share` audit source and a required (fail-closed) audit write
  - Depends on: T5
  - Why: both edit `api/src/index.ts`
  - Files: api/src/audit/auditEventModel.ts, api/src/audit/auditEventModel.test.ts, api/src/audit/record.ts, api/src/audit/record.test.ts, api/src/index.ts, api/src/expressServer.ts, api/src/expressServer.test.ts, docs/how-to/audit-log.md, changelog/unreleased/redact-email-in-request-logs.md
  - Criteria: `AUDIT_EVENT_SOURCES` includes `"share"`; a new `recordRequiredAuditEvent` lets a caller wait for the write and fail when it cannot be made; the Audit Log admin filter offers `share`. Verified by `bun test api/src/audit`.
  - Seam: exported `recordAuditEvent`, new exported `recordRequiredAuditEvent`, and the `AuditEvent` model
  - Interface: `recordAuditEvent(write)` is unchanged (best-effort). `recordRequiredAuditEvent(write): Promise<void>` awaits the Mongo insert and rejects with `APIError({status: 503, title: "Audit log unavailable"})` when no recorder is installed or the insert fails (it never uses the Cloud Tasks `enqueue` path). Both accept `{source: "share", modelName: "DocumentLink", operation: "read" | "create" | "update", verb: "viewed" | "created" | "updated", recordId, organizationId?, after: {shareAction, recipientEmail, ip, userAgent, detail?}}`.
  - Cases:
    - `recordRequiredAuditEvent` with `source: "share"`, `after: {shareAction: "downloaded", recipientEmail: "r@example.com", ip: "1.2.3.4", userAgent: "ua"}` → resolves after one row exists with `after` stored exactly
    - `recordRequiredAuditEvent` with no recorder installed (`resetAuditRecorderForTests`) → rejects 503 `Audit log unavailable`
    - `recordRequiredAuditEvent` when the insert throws (model `create` stubbed to throw in the test) → rejects 503
    - `source: "bogus"` → still rejected as today
    - `GET /audit-events?source=share` as admin → only share rows
    - request logging: a POST body `{email: "r@example.com", recipientEmail: "r@example.com", code: "123456"}` is logged with all three values redacted (`email` and `recipientEmail` join the body redaction list in `expressServer.ts`)
  - Blast radius: AuditApp admin list filters read the enum → the admin filter case above; existing `recordAuditEvent` callers unchanged → `bun test api/src/audit` passes as before; every app's request log now redacts `email` and `recipientEmail` body fields (login and signup included) → existing request-logging tests in `api/src/expressServer.test.ts` pass, and a `Changed` changelog fragment says so
  - Docs: `docs/how-to/audit-log.md` source table gains the `share` row, its `shareAction` values, and `recordRequiredAuditEvent`
  - Test skills: terreno-backend-tests

- [x] **T9** — Tracer: share a file, the recipient verifies a code and downloads it
  - Depends on: T7, T8
  - Files: admin-backend/src/documentLinks/documentLinkModel.ts, admin-backend/src/documentLinks/documentLinkTypes.ts, admin-backend/src/documentLinks/documentLinkRouter.ts, admin-backend/src/documentLinks/linkCreateActions.ts, admin-backend/src/documentLinks/linkAccessActions.ts, admin-backend/src/documentLinks/linkSecrets.ts, admin-backend/src/documentLinks/linkEmails.ts, admin-backend/src/documentLinks/linkAudit.ts, admin-backend/src/documentLinks/linkBytes.ts, admin-backend/src/documentLinks/documentLinks.test.ts, admin-backend/src/documentStorageApp.ts, admin-backend/src/index.ts
  - Criteria: with `sharing` configured, an owner creates a share link for one of their files and a recipient who enters the right email and code downloads the exact bytes; without `sharing`, none of the routes exist. Verified by `bun test admin-backend/src/documentLinks`.
  - Seam: HTTP routes (supertest against a `TerrenoApp` with `DocumentStorageApp({adapter: new MemoryStorageAdapter(), access: "authenticated", sharing: {...}})` and `AuditApp`)
  - Interface:
    - `DocumentStorageOptions.sharing?: {appBaseUrl: string; sendMail: (m: {to: string; subject: string; text: string; html?: string}) => Promise<void>; codeSecret: string; canShare?: (req) => boolean | Promise<boolean>}`. `canShare` false → share and request create answer 403 `{title: "Sharing is not enabled"}` (recipient routes are unaffected). Missing `appBaseUrl` or `codeSecret` → constructor throws `Error("DocumentStorageApp sharing requires appBaseUrl and codeSecret")`.
    - `POST /document-links/share` (signed in) body `{key: string, recipientEmail: string, note?: string}` → 201 `{data: {link: DocumentLinkView, url: string}}`; `url` is `${appBaseUrl}/share/<token>` and is returned only here. `key` is relative to the caller's **own** folder `<folderPrefix>users/<callerId>/` for every caller, admins included (D5), even though admins browse the whole prefix; a key outside it or missing in storage → 404 `{title: "File not found"}`.
    - `DocumentLinkView` fields exactly: `_id, kind, fileName, recipientEmail, note, status, expiresAt, maxDownloads, downloadCount, maxFiles, filesReceived, created, revokedAt`. Never `tokenDigest`, `codeDigest`, `sessionDigest`, or the storage key's user prefix.
    - `POST /document-links/access/status` (anonymous) `{token}` → 200 `{data: {kind, status}}` with `status` one of `active | expired | revoked | used | locked`; unknown token → 404 `{title: "Link not found"}`. Changes nothing on the link.
    - `POST /document-links/access/start` `{token, email}` → 202 `{data: {sent: true}}`; when `email` (trimmed, case-insensitive) equals `recipientEmail`, a 6-digit code is emailed to it with `sendMail`.
    - `POST /document-links/access/verify` `{token, email, code}` → 200 `{data: {session: string, sessionExpiresAt, link: {fileName, size, contentType, senderName, note, expiresAt, downloadsLeft}}}`; wrong code → 400 `{title: "Invalid code"}`.
    - `POST {basePath}/links/download` with header `Authorization: DocumentLink <session>` → 200, the file's bytes, `Content-Type` from storage, `Content-Disposition: attachment; filename*=UTF-8''<encoded name>`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`; missing or wrong session → 401.
    - Token: 32 random bytes, base64url; stored as SHA-256 `tokenDigest` (unique index). Code: `crypto.randomInt`, 6 digits, stored as HMAC-SHA256 with `codeSecret`, 10-minute expiry. Session: 32 random bytes, SHA-256 digest, 30-minute expiry, bound to the link.
    - Each step writes an audit row via T8: `created` (owner), `opened` (status), `codeSent` (start, only when the email matched), `verified`, `downloaded`. `linkAudit.ts` builds `after` only from an allowlist (`shareAction, recipientEmail, ip, userAgent, detail`) and sets `organizationId` from `getOrgContext()` when present. `created`, `downloaded` and (T15) `fileReceived` use `recordRequiredAuditEvent`. Order for `created`: audit write, then save the link. Order for a download: claim the use (T10's atomic update), then the required `downloaded` write, then stream; if the write fails, the claim is undone (`$inc: {downloadCount: -1}`), the request answers 503 `Audit log unavailable`, and no bytes are sent. Upload (T15): store the object, then the required `fileReceived` write; if it fails, the object is deleted and `filesReceived` is undone. The other actions use best-effort `recordAuditEvent`.
    - The link stores the full storage key (`<folderPrefix>users/<ownerId>/note.txt`), never a caller-relative one. Admins may share only files in their own folder (D5).
  - Cases:
    - owner uploads `note.txt` (`hello`), shares it with `R@Example.com ` → 201; stored `recipientEmail` is `r@example.com`; response has no digest fields
    - status → `active`; start with `r@example.com` → `sendMail` called once with `to: "r@example.com"` and a body holding a 6-digit code; verify with that code → session; download with it → body `hello`, headers as above
    - file name `résumé "final".pdf` → `Content-Disposition` is RFC 5987-encoded and contains no raw quote
    - verify with `000000` when the code differs → 400 `Invalid code`
    - download with no header, or a made-up session → 401
    - user B sharing user A's key (`users/<A>/note.txt` or `../<A>/note.txt`) → 404
    - share without auth → 401; `DocumentStorageApp` without `sharing` → `/document-links/share` 404
    - `canShare: () => false` → share 403 `Sharing is not enabled`, nothing saved
    - list `/document-links` as A → A's links only; as B → empty; read A's link as B → 404 (per terreno-backend-tests status table)
    - after the full flow, `AuditEvent` rows for the link, in order: `created`, `opened`, `codeSent`, `verified`, `downloaded`; each `after` has `recipientEmail`, `ip`, `userAgent`; none holds the token, code or session
    - no API request URL in the flow contains the token, code or session (they are all in bodies or headers)
    - audit rows' `after` keys are exactly the allowlist; none holds a digest
    - AuditApp not registered → share 503 `Audit log unavailable` and no `DocumentLink` saved; download with a valid session when the audit insert fails → 503, no bytes sent, `downloadCount` unchanged
    - admin shares `users/<A>/note.txt` (another user's file) → 404 `File not found`, no link, no audit row; admin shares a file in their own folder → 201 with the full key stored
  - Blast radius: `DocumentStorageApp` browse/upload/download routes share `documentStorageApp.ts` → the existing `documentStorageApp.test.ts` must pass unchanged
  - Docs: none here; T22 writes the admin-backend "Document links" reference (T7 is the other task editing that file)
  - Test skills: terreno-backend-tests, mongoose-schema-safety

- [x] **T10** — Expire links and limit downloads, without counting link prefetches
  - Depends on: T9
  - Files: admin-backend/src/documentLinks/linkCreateActions.ts, admin-backend/src/documentLinks/linkAccessActions.ts, admin-backend/src/documentLinks/linkBytes.ts, admin-backend/src/documentLinks/linkLimits.test.ts
  - Criteria: an owner picks an expiry and a download limit; past either, the recipient is refused with a reason. Verified by `bun test admin-backend/src/documentLinks/linkLimits.test.ts`.
  - Seam: HTTP routes
  - Interface: share body gains `expiresInHours?: number` (1–720, default 168) and `maxDownloads?: number | null` (1–100, `null` = unlimited, default `null`; the UI's **Single download** sends 1). The download claims a use with one atomic `findOneAndUpdate` (`downloadCount < maxDownloads`, not expired, not revoked) before streaming. Refusals: 410 `{title: "Link expired" | "Link already used" | "Link revoked", detail: {status}}`; status reports `expired` / `used`.
  - Cases:
    - `expiresInHours: 0`, `721`, `1.5` → 400; omitted → `expiresAt` is 168 h after now (clock frozen)
    - `maxDownloads: 1`: first download 200, second with the same session 410 `Link already used`; status → `used`
    - two downloads started at once on a `maxDownloads: 1` link → exactly one 200, one 410, and the link's audit rows hold exactly one `downloaded` and one `refused`
    - `maxDownloads: null`: three downloads → three 200s, `downloadCount` 3
    - clock moved past `expiresAt` → status `expired`; start, verify and download → 410 `Link expired`, and start sends no mail
    - ten `access/status` calls and ten `access/start` calls on a `maxDownloads: 1` link → `downloadCount` stays 0 (a mail scanner opening the link uses nothing)
    - each refusal writes one `refused` audit row with `detail.status`
  - Blast radius: owner list reads `downloadCount`/`status` → case: after one download, `GET /document-links/:id` shows `downloadCount: 1`, `status: "used"`
  - Docs: none here; T22 writes the admin-backend reference for every link route
  - Test skills: terreno-backend-tests

- [x] **T11** — Revoke a link, and revoke a file's links when the file is deleted
  - Depends on: T10
  - Files: admin-backend/src/documentLinks/documentLinkRouter.ts, admin-backend/src/documentLinks/linkRevoke.ts, admin-backend/src/documentLinks/linkRevoke.test.ts, admin-backend/src/documentStorageApp.ts
  - Criteria: an owner stops a link at once; deleting a file or folder stops every link to it. Verified by `bun test admin-backend/src/documentLinks/linkRevoke.test.ts`.
  - Seam: HTTP routes
  - Interface: `POST /document-links/:id/revoke` (owner) → 200 `{data: DocumentLinkView}` with `status: "revoked"`, `revokedAt` set; already revoked → 200 unchanged. Existing sessions stop working.
  - Cases:
    - revoke, then download with a session issued before → 410 `Link revoked`; status → `revoked`
    - user B revoking A's link → 404; no token → 401
    - `DELETE {basePath}/note.txt` → every link with that key is revoked, one `revoked` audit row each with `after.reason: "fileDeleted"`
    - deleting folder `reports` (sent with or without a trailing slash) deletes and revokes only keys under `reports/`; `reports2/x.txt` and its link survive (this task fixes today's prefix match at `documentStorageApp.ts:401-403`, which also deletes `reports2/`)
    - revoke writes one `revoked` audit row with `actorId` = owner
  - Blast radius: Documents delete routes now touch `DocumentLink`, and folder delete gains a trailing slash → existing `documentStorageApp.test.ts` delete cases pass unchanged
  - Docs: none here; T22 writes the admin-backend reference for every link route
  - Test skills: terreno-backend-tests

- [x] **T12** — Harden the code step: no email enumeration, lockout, resend cap, IP limit
  - Depends on: T10, T11
  - Why: edits `linkAccessActions.ts` with T10 and `documentLinkRouter.ts` with T11
  - Files: admin-backend/src/documentLinks/linkVerification.ts, admin-backend/src/documentLinks/linkVerification.test.ts, admin-backend/src/documentLinks/linkAccessActions.ts, admin-backend/src/documentLinks/documentLinkRouter.ts
  - Criteria: guessing the email or the code gets nowhere. Verified by `bun test admin-backend/src/documentLinks/linkVerification.test.ts`.
  - Seam: HTTP routes
  - Interface: `access/start` answers 202 `{data: {sent: true}}` for a wrong email too, and sends nothing. A new code replaces the old one. At most 5 codes per link per hour → further starts 202 with no mail and a `refused` audit row (`detail.status: "codeLimit"`). 5 wrong codes on a link → status `locked`, every access route 410 `{title: "Link locked"}`; the owner must create a new link. The three `access/*` routes sit behind a limiter mounted with `router.use` on the `/document-links/access` path before the router (modelRouter actions have no per-action middleware hook): `createRouteRateLimitMiddleware({name: "document-link-access", max: 30, windowMs: 15 min, keyBy: "ip"})`, configurable through `sharing.accessRateLimit`.
  - Cases:
    - start with `other@example.com` → 202 identical body, `sendMail` not called, no `codeSent` row
    - start twice → only the second code verifies
    - code older than 10 minutes (clock frozen, moved) → 400 `Invalid code`
    - 4 wrong codes then the right one → 200; 5 wrong codes → 6th call (even with the right code) 410 `Link locked`, one `locked` audit row, status `locked`
    - 6th start within an hour → no mail, `refused` row
    - 31st `access/*` call from one IP in 15 minutes → 429
    - verify with the right code but a different email → 400 `Invalid code`, and it does **not** count toward the 5-failure lockout (the code is bound to the recipient email, so a wrong-email verify can never succeed; not counting it stops a holder of a forwarded link from locking out the real recipient)
    - start with a wrong email does **not** use up the 5-codes-per-hour cap (no code is issued): 10 wrong-email starts, then a right-email start → mail sent
    - only a wrong code entered with the recipient's email counts toward lockout: 4 such failures, plus 3 wrong-email verifies → status still `active`
  - Blast radius: none beyond these routes
  - Docs: none here; T22 writes the admin-backend reference for every link route
  - Test skills: terreno-backend-tests

- [x] **T13** — Email the link when the owner asks, with overridable templates
  - Depends on: T10
  - Files: admin-backend/src/documentLinks/linkEmails.ts, admin-backend/src/documentLinks/linkCreateActions.ts, admin-backend/src/documentLinks/linkEmails.test.ts
  - Criteria: an owner can have the link emailed; emails never name the file or carry the note. Verified by `bun test admin-backend/src/documentLinks/linkEmails.test.ts`.
  - Seam: HTTP routes with a capturing `sendMail`
  - Interface: share and request bodies gain `sendEmail?: boolean` (default `false`). `sharing.templates?: {shareLink?, requestLink?, code?}`, each `(data: {senderName, url?, code?, expiresAt, appName}) => {subject, text, html?}`; defaults are plain text. `sharing.appName` (default `"Terreno"`). The example app's `sendMail` sets comms `sensitive: true` (T17).
  - Cases:
    - `sendEmail: true` → one mail to the recipient whose text contains the `url` and the sender's name, and not the file name or the note; one `emailed` audit row
    - `sendEmail` omitted → no mail, response still has `url`
    - `sendMail` rejects → 201 still returned with `url`, `link.emailError: "Email could not be sent"`, one `emailed` row with `after.failed: true`
    - custom `templates.code` → its subject is used for the code mail
  - Blast radius: none
  - Docs: none here; T22 writes the admin-backend reference for every link route
  - Test skills: terreno-backend-tests

- [x] **T14** — Let an owner read a link's activity
  - Depends on: T11
  - Files: admin-backend/src/documentLinks/documentLinkRouter.ts, admin-backend/src/documentLinks/linkActivity.ts, admin-backend/src/documentLinks/linkActivity.test.ts
  - Criteria: the owner sees what happened to their link, newest first. Verified by `bun test admin-backend/src/documentLinks/linkActivity.test.ts`.
  - Seam: HTTP route
  - Interface: `GET /document-links/:id/activity` (owner) → 200 `{data: Array<{created, shareAction, recipientEmail, ip, userAgent, detail}>}` newest first, at most 200 rows, from `AuditEvent` (`source: "share"`, `recordId` = link id).
  - Cases:
    - after the full T9 flow → five rows, newest `downloaded`
    - another link's rows never appear
    - user B → 404; admin → 404 too (owner-only; admins use the Audit Log)
    - `AuditApp` not registered → 503 `Audit log unavailable` (sharing refuses to run without the audit log; see T9)
  - Blast radius: none (read only)
  - Docs: none here; T22 writes the admin-backend reference for every link route
  - Test skills: terreno-backend-tests

- [x] **T15** — Request links: an outside person uploads files into the owner's Documents
  - Depends on: T12, T13
  - Files: admin-backend/src/documentLinks/linkCreateActions.ts, admin-backend/src/documentLinks/linkAccessActions.ts, admin-backend/src/documentLinks/linkBytes.ts, admin-backend/src/documentLinks/linkRequests.test.ts
  - Criteria: an owner asks an email address for files; after the code, that person uploads up to the limit and each file appears in the owner's Documents. Verified by `bun test admin-backend/src/documentLinks/linkRequests.test.ts`.
  - Seam: HTTP routes
  - Interface: `POST /document-links/request` `{recipientEmail, note?, expiresInHours?, maxFiles?: number (1–20, default 10), sendEmail?}` → 201 `{data: {link, url}}`, `url` = `${appBaseUrl}/upload/<token>`. Verify on a request link returns `link: {senderName, note, expiresAt, filesLeft}`. `POST {basePath}/links/upload` multipart field `file` with the session header → 201 `{data: {name, size}}`; the file is stored under the link owner's own folder (`<folderPrefix>users/<ownerId>/`, also for an admin owner, never the bucket root) at `requests/<YYYY-MM-DD>-<link id last 6>/<sanitized name>` (no email in the path, because keys appear in logged URL paths); a name already there gets ` (2)` before the extension. Same size limit and type list as owner uploads. Download on a request link, or upload on a share link → 400 `{title: "Wrong link type"}`.
  - Cases:
    - request for `family@example.com`, verify, upload `form.pdf` → owner's list of `requests/` shows one folder holding `form.pdf` with the same bytes; `filesReceived` 1; one `fileReceived` audit row with `after.fileName`
    - `maxFiles: 2`: third upload → 410 `Link already used`; status `used`
    - same name twice → `form.pdf`, `form (2).pdf`
    - file over the size limit → 413, nothing stored, `filesReceived` unchanged
    - expired, revoked or locked request link → 410 as for shares
    - upload with no session → 401
    - an admin's request link → the file lands under `users/<adminId>/requests/…`, not the prefix root
    - `fileUploadsEnabled: false` → link upload 403 `File uploads are disabled`, nothing stored
    - `folderPrefix: "pr-12"` → the file lands under `pr-12/users/<ownerId>/requests/…`
  - Blast radius: the owner's Documents listing shows the new folder → case above through `GET {basePath}/`
  - Docs: none here; T22 writes the admin-backend reference for every link route
  - Test skills: terreno-backend-tests

- [ ] **T16** — Check every upload's bytes against its declared type
  - Depends on: T15, T11
  - Files: admin-backend/src/fileSniff.ts, admin-backend/src/fileSniff.test.ts, admin-backend/src/documentStorageApp.ts, admin-backend/src/documentStorageApp.test.ts, admin-backend/src/documentLinks/linkBytes.ts, admin-backend/package.json, changelog/unreleased/document-upload-content-checks.md
  - Criteria: owner uploads and request-link uploads are refused when the bytes do not match the type; SVG and HTML are never accepted from a request link. Verified by `bun test admin-backend/src/fileSniff.test.ts admin-backend/src/documentLinks`.
  - Seam: exported `checkUploadBytes({buffer, mimeType}): {ok: true} | {ok: false, reason}` and the two upload routes
  - Interface: reuses `sniffFileBytes` from `@terreno/blocks`, adds ZIP and OLE signatures. Mismatch → 400 `{title: "File content does not match its type"}`. What each default type accepts:

    | Declared type | Bytes must be | Owner upload | Request-link upload |
    | --- | --- | --- | --- |
    | image/jpeg, png, gif, webp | that image signature | yes | yes |
    | application/pdf | `%PDF-` | yes | yes |
    | text/plain, text/csv | valid UTF-8 | yes | yes |
    | application/json | valid UTF-8 that `JSON.parse` accepts | yes | yes |
    | docx, xlsx | ZIP `PK\x03\x04` with a `[Content_Types].xml` entry name in the first 2 KB | yes | yes |
    | doc, xls | OLE `D0 CF 11 E0 A1 B1 1A E1` | yes | yes |
    | image/svg+xml | valid UTF-8 containing `<svg` | yes (as today) | no: 400 |
    | text/html, anything else | — | per `allowedMimeTypes` | no: 400 |
  - Cases:
    - a real PNG declared `image/png` → ok; the same bytes declared `application/pdf` → 400
    - a PDF header declared `application/pdf` → ok; plain text declared `application/pdf` → 400
    - a ZIP header declared docx → ok; text declared docx → 400
    - request-link upload of `image/svg+xml` or `text/html` → 400 even if `allowedMimeTypes` lists them
    - owner upload of a real SVG declared `image/svg+xml` → 201 (unchanged behaviour)
    - `{"a":1}` declared `application/json` → ok; `{"a":` declared `application/json` → 400
    - a ZIP without `[Content_Types].xml` declared docx → 400
    - owner upload route rejects a mismatch with nothing stored
  - Blast radius: owner uploads in every app now reject mismatched bytes → `documentStorageApp.test.ts` fixtures that send fake bytes (e.g. `Buffer.from("hello")` declared `application/pdf` at line 186) change to real headers in this task, with their assertions unchanged; a `Changed` changelog fragment tells adopters
  - Docs: none here; T22 writes the admin-backend reference for every link route
  - Test skills: terreno-backend-tests

- [ ] **T17** — Wire sharing into the example backend, with a dev outbox for tests
  - Depends on: T6, T14, T16
  - Files: example-backend/src/server.ts, example-backend/src/utils/storageAdapter.ts, example-backend/src/utils/storageAdapter.test.ts, example-backend/src/api/commsDev.ts, example-backend/src/api/commsDev.test.ts, example-backend/src/utils/devOutbox.ts, example-backend/.env.example, scripts/ci/e2eAffected/shards.ts, .circleci/continue-config.yml, .github/workflows/e2e-ci.yml, example-frontend/playwright.config.ts, example-frontend/store/apiSdk.ts, docs/reference/environment-variables.md
  - Criteria: the example backend shares documents out of the box in development; e2e can read a sent code; production never exposes the outbox. Verified by `bun test example-backend/src/utils/storageAdapter.test.ts example-backend/src/api/commsDev.test.ts`, `bun run check:e2e-affected`, and `bun run check:circleci-parity`.
  - Seam: exported `storageAdapterFromEnv()`; HTTP route `GET /comms/dev/outbox`
  - Interface: `storageAdapterFromEnv(env)` → `LocalDiskStorageAdapter` at `.devdata/storage` only when `NODE_ENV !== "production"` and `GCS_BUCKET` is unset; otherwise `undefined`, so `DocumentStorageApp` keeps today's lazy per-request `bucketName`/`GCS_BUCKET` rule and `GCS_FOLDER_PREFIX` (PR previews) unchanged. `sharing` is passed only when `DOCUMENT_LINK_SECRET` is set (dev sets a fixed value in `.env.example`; e2e sets `DOCUMENT_LINK_SECRET: process.env.DOCUMENT_LINK_SECRET ?? "e2e-document-link-secret"` in the backend `webServer.env` block of `example-frontend/playwright.config.ts`, which runs without `NODE_ENV=production`, so the outbox is mounted and the flag defaults on); without it the backend boots, logs one warning, and Documents works without sharing. `sharing = {appBaseUrl: APP_BASE_URL ?? "http://localhost:8082", codeSecret: DOCUMENT_LINK_SECRET, canShare: feature flag "document-sharing" (missing flag → enabled outside production, disabled in production), sendMail: async (m) => { const result = await getCommsService().sendMail(m, {sensitive: true}); if (!result.accepted) throw new Error("Email not accepted"); }}`. Outside production, `sendMail` also copies each message into an in-memory ring of 50 (`devOutbox`). `GET /comms/dev/outbox?to=<email>` (admin only, not mounted when `NODE_ENV === "production"`) → `{data: Array<{to, subject, text, created}>}` newest first. Registers E2–E6's spec files in the shard list and CircleCI job; regenerates `store/apiSdk.ts`.
  - Cases:
    - `{GCS_BUCKET: "b"}` → `undefined` (lazy GCS rule); `{}` → `local`; `{NODE_ENV: "production"}` → `undefined`
    - boot without `DOCUMENT_LINK_SECRET` → succeeds, one warning naming it, `/document-links/share` 404
    - `NODE_ENV=production`, `GCS_BUCKET` unset → adapter `undefined`; Documents list 503 as today; `GCS_FOLDER_PREFIX=pr-12` still prefixes keys
    - `sendMail` wrapper when comms returns `{accepted: false}` → rejects, so T13's `emailError` appears
    - production with no `document-sharing` flag → share 403
    - outbox: after a share with `sendEmail: true`, admin GET with `to` → that mail; non-admin → 403 (per status table); `NODE_ENV=production` app → 404
    - ring keeps 50: 51 sends → oldest gone
    - `playwright.config.ts` backend `webServer.env` contains `DOCUMENT_LINK_SECRET` and no `NODE_ENV` (asserted by a small config test, or by E2 passing)
  - Blast radius: every example-backend route boots through `server.ts` → `bun run --cwd example-backend test:ci` passes; frontend `documents.test.tsx` passes
  - Docs: `docs/reference/environment-variables.md` gains `APP_BASE_URL`, `DOCUMENT_LINK_SECRET`, the `document-sharing` flag, and the local-disk fallback
  - Rollout: provision `DOCUMENT_LINK_SECRET` (32+ random bytes) in each environment's secret store before turning the `document-sharing` flag on there; until then sharing stays off and nothing breaks
  - Test skills: terreno-backend-tests

- [ ] **T18** — Share and Request files from the Documents browser
  - Depends on: T17
  - Files: admin-frontend/src/useDocumentLinksApi.ts, admin-frontend/src/ShareDocumentModal.tsx, admin-frontend/src/RequestFilesModal.tsx, admin-frontend/src/ShareDocumentModal.test.tsx, admin-frontend/src/RequestFilesModal.test.tsx, admin-frontend/src/DocumentStorageBrowser.tsx, admin-frontend/src/index.tsx, example-frontend/e2e/document-sharing-owner.spec.ts, docs/user-guide/documents/share-a-file.md, docs/user-guide/documents/request-files.md, docs/user-guide/README.md, docs/reference/admin-frontend.md
  - Criteria: each file row has **Share**; the browser header has **Request files**; each opens a form that creates the link and shows it with **Copy**. Verified by `bun test admin-frontend/src/ShareDocumentModal.test.tsx admin-frontend/src/RequestFilesModal.test.tsx` and E2.
  - Design: Share sketch in `## Design` (form, created-link state, error state)
  - Design: Request files sketch in `## Design`
  - Seam: rendered components (React Native Testing Library) with the API mocked at the hook
  - Interface: `<ShareDocumentModal basePath fileKey fileName visible onDismiss />`, `<RequestFilesModal basePath visible onDismiss />`. Fields: **Recipient email** (required, email-shaped), **Link expires** (1 day, 7 days, 30 days; default 7), **Single download** (share only, default on), **Most files** (request only, default 10), **Email the link** (default on), **Note**. testIDs `share-modal`, `share-email-input`, `share-expiry-select`, `share-single-download-checkbox`, `share-send-email-checkbox`, `share-note-input`, `share-create-button`, `share-link-text`, `share-copy-button`, `share-error-text`; `request-modal`, `request-*` likewise.
  - Cases:
    - empty or malformed email → `share-error-text` "Enter a valid email", no request
    - valid submit → one call with `{key, recipientEmail, expiresInHours: 168, maxDownloads: 1, sendEmail: true}`; then `share-link-text` shows the url and the form hides
    - API 404 → `share-error-text` "That file is no longer available"
    - loading → button shows a spinner and is disabled
    - request modal sends `{recipientEmail, maxFiles: 10, expiresInHours: 168, sendEmail: true}`
  - Blast radius: `DocumentStorageBrowser` file rows change → existing browser tests and `example-frontend/app/(tabs)/documents.test.tsx` pass
  - Docs: G1, G2; admin-frontend reference
  - Test skills: terreno-frontend-tests

- [ ] **T19** — Show every link with its status and activity, and revoke it
  - Depends on: T18
  - Files: admin-frontend/src/DocumentLinksList.tsx, admin-frontend/src/DocumentLinkDetail.tsx, admin-frontend/src/DocumentLinksList.test.tsx, admin-frontend/src/useDocumentLinksApi.ts, admin-frontend/src/index.tsx, example-frontend/app/(tabs)/documents.tsx, example-frontend/e2e/document-sharing-owner.spec.ts, docs/user-guide/documents/manage-links.md, docs/user-guide/README.md
  - Criteria: Documents has **Files** and **Links** views; **Links** lists every link (file or "Request", recipient, status badge, expiry, downloads or files received); a row opens the detail with activity and **Revoke** (with a confirm). Verified by `bun test admin-frontend/src/DocumentLinksList.test.tsx` and E3.
  - Design: Links view and Link detail sketch in `## Design` (empty, loading, error, list, detail)
  - Seam: rendered components with the API mocked
  - Interface: `<DocumentLinksList basePath />`; testIDs `links-list`, `links-row-<id>`, `links-status-<id>`, `link-detail`, `link-activity-row-<n>`, `link-revoke-button`, `link-revoke-confirm`, `links-empty`.
  - Cases:
    - no links → `links-empty` "No links yet"
    - statuses `active`, `expired`, `revoked`, `used`, `locked` render as badges **Active**, **Expired**, **Revoked**, **Used**, **Locked**
    - activity rows render `shareAction` labels (**Opened**, **Code sent**, **Verified**, **Downloaded**, **File received**, **Revoked**, **Refused**, **Locked**) with time and IP
    - revoke → confirm → one revoke call → badge **Revoked**, button gone
    - loading spinner and API error text
  - Blast radius: documents tab layout → `documents.test.tsx` updated for the Files/Links switch
  - Docs: G3
  - Test skills: terreno-frontend-tests

- [ ] **T20** — Recipient screen: verify the email and download
  - Depends on: T19
  - Why: shares `admin-frontend/src/index.tsx` and `docs/user-guide/README.md` with T18 and T19
  - Files: admin-frontend/src/SharedDocumentScreen.tsx, admin-frontend/src/LinkVerificationSteps.tsx, admin-frontend/src/SharedDocumentScreen.test.tsx, admin-frontend/src/index.tsx, example-frontend/app/share/[token].tsx, example-frontend/app/_layout.tsx, example-frontend/e2e/document-sharing-recipient.spec.ts, example-frontend/e2e/helpers/devOutbox.ts, docs/user-guide/documents/open-a-shared-file.md, docs/user-guide/README.md
  - Criteria: signed out, a recipient opens `/share/<token>`, enters their email, then the code, sees the file's name, size, sender, note, expiry and downloads left, and downloads it; expired, revoked, used and locked links show a clear message and no form. Verified by `bun test admin-frontend/src/SharedDocumentScreen.test.tsx`, E4, E5.
  - Design: Shared document sketch in `## Design` (steps 1–3 and the five end states)
  - Seam: rendered component with the API mocked; the example route
  - E2E code read: specs get the code from `GET /comms/dev/outbox?to=<email>` with an admin token from `e2e/helpers/adminAuth.ts`, via a new `e2e/helpers/devOutbox.ts` (`latestCode(email): Promise<string>` → the 6 digits in the newest mail's text)
  - Interface: `<SharedDocumentScreen token apiBaseUrl />` (no session, no admin provider). `share` is added to the public pages list in `example-frontend/app/_layout.tsx`. The page sets `<meta name="referrer" content="no-referrer">` on web. Download on web fetches the bytes with the session header and saves through an object URL. testIDs `share-screen`, `share-email-input`, `share-send-code-button`, `share-sent-text`, `share-code-input`, `share-verify-button`, `share-file-name`, `share-download-button`, `share-status-expired|revoked|used|locked|notfound`, `share-error-text`.
  - Cases:
    - status `active` → email step; submit → `share-sent-text` "If that address matches, we sent a code. It expires in 10 minutes." (shown for any email)
    - verify 400 → `share-error-text` "That code didn't work"; 410 locked → `share-status-locked`
    - verified → file details and `share-download-button`; press → one download call with the session header
    - each end status renders its message and no inputs; unknown token → `share-status-notfound`
  - Blast radius: `_layout.tsx` auth gate → existing login and public-page specs pass; a signed-in user can also open `/share/<token>`
  - Docs: G4 (download half)
  - Test skills: terreno-frontend-tests

- [ ] **T21** — Recipient screen: verify the email and upload requested files
  - Depends on: T20
  - Files: admin-frontend/src/DocumentUploadRequestScreen.tsx, admin-frontend/src/DocumentUploadRequestScreen.test.tsx, admin-frontend/src/index.tsx, example-frontend/app/upload/[token].tsx, example-frontend/app/_layout.tsx, example-frontend/e2e/document-requests.spec.ts, docs/user-guide/documents/open-a-shared-file.md, docs/user-guide/documents/files.md
  - Criteria: signed out, a recipient opens `/upload/<token>`, verifies with the same steps as T20, sees the sender's note and how many files they may still send, picks files with `FilePickerButton`, and sees each listed as sent or failed. Verified by `bun test admin-frontend/src/DocumentUploadRequestScreen.test.tsx` and E6.
  - Design: Send files sketch in `## Design` (steps, files-left, per-file sent/failed, used)
  - Seam: rendered component with the API mocked; the example route
  - E2E code read: E6 uses `latestCode` from T20's `e2e/helpers/devOutbox.ts`
  - Interface: `<DocumentUploadRequestScreen token apiBaseUrl />`, reusing `LinkVerificationSteps`; `upload` added to the public pages list. testIDs `upload-screen`, `upload-pick-button`, `upload-file-row-<n>`, `upload-file-status-<n>`, `upload-files-left`, plus T20's status IDs with the `upload-` prefix.
  - Cases:
    - verified with `filesLeft: 2` → `upload-files-left` "You can send 2 more files"; after one 201 → "1 more file"
    - 400 content mismatch → that row shows "This file couldn't be sent: its content doesn't match its type"
    - 413 → "This file is too large"
    - 410 used → `upload-status-used` "This request is complete"
  - Blast radius: same `_layout.tsx` gate as T20
  - Docs: G4 (upload half), G5
  - Test skills: terreno-frontend-tests

- [ ] **T22** — Write the developer docs for secure sharing
  - Depends on: T19, T21
  - Files: docs/explanation/secure-document-sharing.md, docs/explanation/README.md, docs/how-to/share-documents-securely.md, docs/how-to/README.md, docs/reference/admin-backend.md, docs/regression/documents.md, docs/regression/README.md, changelog/unreleased/secure-document-sharing.md
  - Criteria: a developer can enable sharing in a new app from the how-to alone; the explanation states the threat model (what the code protects against and what it does not, prefetch safety, single-download semantics, why bytes stream through the API, PHI: no file name in email, and that `AuditApp({retentionDays})` must be unset or at least 2,190 days (6 years) in a HIPAA app because the audit log is the accounting of disclosures); the regression suite file holds DOCSHARE-new-1 and -2. Verified by `bun run check:regression-suites`, `bun run check:user-guide`, and the docs link check.
  - Seam: docs only
  - Cases: none (untestable: prose; the checks above cover format and links)
  - Blast radius: none
  - Test skills: update-docs

## Assumptions

- Storage tasks T1–T7 are the 2026-11-13 plan's T1–T7, moved here; that plan keeps its uploads router (T8–T12) and mail adapters (T13–T16), and its T8 now depends on this plan's T5. The old plan is annotated in the same commit.
- Sharing is opt-in per app (`DocumentStorageApp({sharing})`); with no `sharing`, nothing changes.
- Owner endpoints use `modelRouter` actions (repository rule). Byte routes stay plain plugin routes on `DocumentStorageApp`, the precedent its download and upload routes already set.
- Links are not organization-scoped, matching `DocumentStorageApp`, which scopes by user folder. `linkAudit.ts` copies `organizationId` onto audit rows from `getOrgContext()` when one is set (the generic recorder does not derive it).
- The verification code is generated and checked by the plugin, not by comms `VerificationProvider`: `ConsoleVerificationProvider` accepts any code outside production (`comms/src/adapters/console.ts:83`).
- Recipient screens are web-first. On native, `DocumentStorageBrowser` cannot download today, so the recipient routes render but download only on web.
- Owners see only their own links. Admins get no `DocumentLink` admin screen in this plan (it would show notes and recipient emails); they see every sharing event in the existing Audit Log (X14 adds a redacted admin screen).
- Supporting skills: terreno-backend-tests, terreno-frontend-tests, mongoose-schema-safety, terreno-backend-api, terreno-ui, verify-ui-changes, accessibility-testing, update-docs, generate-sdk.

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q3 | Should the S3 adapter and the `FileStorageService` move (T4, T6) be in this plan? | Yes | You asked for StorageAdapter here; both are independent and small | Drop T4 and T6 back to the 2026-11-13 plan; T5 depends on T2, T3 only | T4, T5, T6, T17 |
| Q6 | Should a share link also allow viewing in the browser (PDF/image preview) instead of only download? | Not now (X3) | Inline view needs a viewer and counts differently against single-download | Add a view route and a preview step | T10, T20 |

## Expansions (follow up later)

The request asked for more ideas for secure sharing; these are them, ranked.

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Notify the owner by email when a link is used or a file is received | Owners otherwise must check the Links view | S | T13, T15 |
| X2 | Auto-delete shared files and received files N days after a link ends (jobs cron, audit row) | HIPAA minimum necessary; files outlive their purpose | M | T11, `@terreno/jobs` |
| X3 | View-only preview (PDF/image in the browser, no download), optional watermark with recipient email | Q6 | M | T20 |
| X4 | Second factor: SMS code or a passphrase the owner gives out of band | The email code does not protect a compromised inbox | M | T12 |
| X5 | Recipient domain allowlist per app or org (e.g. only `@flourish.health` partners) | Prevents misdirected shares | S | T9 |
| X6 | Share several files or a folder in one link | Common ask once single files work | M | T10 |
| X7 | Expiry reminder to the recipient a day before a link ends | Unused request links | S | T13, `@terreno/jobs` |
| X8 | Virus/malware scan hook on recipient uploads (ClamAV or a cloud scanner) | Outside files come in through request links | M | T16 |
| X9 | Per-link access report export (PDF/CSV) for disclosure accounting | HIPAA accounting of disclosures | S | T14 |
| X10 | Recipient email verification by magic link instead of a code | Some users prefer one click; scanners make it risky | S | T12 |
| X11 | Client-side encryption so the server never sees plaintext | Highest assurance; breaks sniffing and scanning | L | — |
| X12 | Large files: direct signed uploads for request links (the 2026-11-13 uploads router) | 10 MB cap; bytes through API memory | M | 2026-11-13 T8 |
| X13 | Native recipient download (expo-file-system + share sheet) | Recipient screens are web-first | S | T20 |
| X14 | Read-only admin screen for `DocumentLink` with note and email redacted | Admins see links only through the Audit Log today | S | T9 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 | Where should secure sharing live: new `@terreno/secure-share` package, or the example app only? | "wire it into the existing documents support" | Built into `DocumentStorageApp` (admin-backend) and `DocumentStorageBrowser` (admin-frontend); no new package |
| D2 | What should the upload portal be? | Inbound requests: a user sends an upload link; the outside person verifies by code and uploads into the user's Documents | T15, T21, E6, G4 |
| D3 | Storage: small private port, or build the StorageAdapter plan? | "build storageadapter as part of this plan" | T1–T7 moved here from the 2026-11-13 plan; Documents runs on any adapter |
| D4 | Recipient flow: link then emailed 6-digit code, or a one-click magic confirm link (which mail scanners can trigger)? | Link, then code | T12, T20, T21 as written; magic link stays X10 |
| D5 | May an admin share another user's file? | Own folder only, admins included | T9 restricts every caller to `users/<callerId>/`; 404 case for an admin sharing another user's file |
| D6 | Should emails name the file or include the sender's note? | Approved as recommended: No: name the sender only; show file name and note after the code | As planned (was Q1) |
| D7 | Does a download that fails halfway still use up a single-download link? | Approved as recommended: Yes: the use is claimed before streaming | As planned (was Q2) |
| D8 | Default link lifetime and limits: 7 days (max 30), single download on, 10 files per request? | Approved as recommended: Yes | As planned (was Q4) |
| D9 | Who may create links: any signed-in user with Documents access, or admins only? | Approved as recommended: Anyone who can use Documents (`access: "authenticated"`) | As planned (was Q5) |

## Sign-off

Status: approved 2026-12-17
Cut: 2 rounds, 24 findings: 21 fixed, 2 moved to questions and answered (recipient flow → D4, admin sharing → D5), 1 rebutted (round 2 F11, split the tracer: the tracer is meant to cut through the whole share → verify → download seam in one roast). Round 2 fixes were not re-cut (two-round cap). Couldn't assess: whether a modelRouter action can carry its own rate-limit middleware (T12 mounts it with `router.use` on the `access/*` paths if not), and whether Playwright can read the admin-only dev outbox mid-flow (E4 signs in as admin in a second browser context).
