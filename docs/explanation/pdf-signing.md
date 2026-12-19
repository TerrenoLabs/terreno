# PDF signing

`SigningApp` (`api/src/signing/signingApp.ts`) is an opt-in `@terreno/api` plugin. Nothing under
`/signing` exists unless a host registers it.

## Ports

The plugin does no I/O itself. A host passes `SigningPorts` (`contracts.ts`): `storage`,
`renderer`, `signer`, `mail`, `kms` and `jobs`. The `kms` port seals queued mail
(`encrypt`/`decrypt`) and keys code digests (`mac`). Constructing `SigningApp` with any port
missing throws, so a host cannot run without sealing, delivery or key custody. Tests use in-memory fixtures in
`api/src/signing/tests/fixturePorts.ts`; production adapters are a later task.

## Flow

Sender actions (authenticated, owner only): `start`, `prepare`, `saveDraft`, `draft`, `send`,
`status`, `resend`, `void`, `retrieve`. Drafts carry a `revision`; a stale revision is a 409. `send` freezes the
lowercased mailboxes and mails one invitation token per participant.

Validation: shape errors are 400; semantic draft errors are 422 (unknown field type, spot off the
page or on a missing page, overlapping spots on one page, unknown participant, duplicate emails
ignoring case). `send` also needs a prepared document and a signature spot for every participant
(a date-only signer is refused). `saveDraft`, `prepare` and `send` update conditionally on
`status: draft` and the revision, so concurrent sends produce one winner (200) and a 409. `send`
copies the staged PDF to a private `frozen/<id>` key and refuses (409) if the staged upload changed
since `prepare`, so replacing the upload afterwards cannot change what was sent. `start` returns 403
when the host passes `fileUploadsEnabled: false` (or a function returning false).

Guest actions (no login): `challenge` mails a six-digit code for an invitation, `verify` trades
invitation plus code for an httpOnly session cookie, `review` returns only the caller's spots
and a digest, and `sign` records marks for exactly those spots. Invitations and session secrets
are stored as SHA-256 digests and the code as an HMAC keyed by the `kms` port; codes expire after
10 minutes and lock after 5 misses.

Decisions (`decisions.ts`, `deadlines.ts`): `review`, `sign`, `decline`, `voidEnvelope` and `expire`
are single conditional updates, so racing signers, declines, voids and deadlines give one valid
ordering. `sign` needs the review digest, disclosure acceptance and intent (422 without), the exact
set of the participant's own spots, and valid marks (PNG at most 5 MB, typed names, real
`yyyy-MM-dd` dates, text up to 120 characters). A retry with the same `requestId` and marks returns
the first result; any other reuse is 409. The writer who records the last signature moves the
envelope to `finalizing` and queues one `finalize` job. Sent envelopes expire after 30 days.

When the last participant signs, the plugin seals the envelope digest through the `signer` port
and stores the result. `retrieve` with `kind: "receipt"` returns the receipt with
`Cache-Control: no-store`.

## Review copy

`prepare({envelopeId, storage, limits?})` in `api/src/signing/renderer/prepare.ts` freezes the
staged upload. It reads `staging/<envelopeId>` once and hashes those exact bytes, so replacing
the staged object afterwards changes nothing. Size, page and pixel caps (defaults 20 MiB, 100
pages, 20 million pixels per page) are checked before any page is rasterized. Encrypted, already
signed, scripted, launch, embedded-file and non-PDF inputs are rejected with a stable
`SigningRenderError.code`. Pages render with PDFium (`@hyzyla/pdfium`, WebAssembly) at one pixel
per PDF point on the displayed, rotated and cropped box, so the review and the final copy share
identical pixels. Outputs (`review/<envelopeId>/original.pdf` and `page-<n>.png`) are written
create-only, and only after every page rendered.

## Final copy

`finalize(envelopeId, {jobs, signer, storage})` in `api/src/signing/completion/finalize.ts` is the
durable `finalize` job. It stamps each approved mark onto the frozen page (spots are normalized to
the displayed page; the PDF y axis is inverted and page rotation and crop box are honoured) and
writes `final/<envelopeId>/final.pdf`. It then renders that PDF and takes each field's appearance
from its rectangle, seals one decision per recipient (`decisions.json`), stores the rest of the
evidence (`evidence.json`: the canonical frozen record, the appearance images, the final page
images, the event chain and the certificate) and seals `manifest.json` over every artifact digest.
All objects are create-only. Only then does it move the envelope from `finalizing` to `completed`
and queue exactly one `completed` job. A retry reuses objects an earlier attempt wrote, so a crash
after an upload never rewrites published bytes or seals a second set of decisions, and a duplicate
job on a completed envelope does nothing. Missing marks, a changed review page or a signer failure
leave the envelope `finalizing`.

The frozen record is the canonical JSON of the envelope id, page sizes, page image hashes,
recipients and spots (`frozenRecord` in `decisions.ts`). Its SHA-256 is the digest every recipient
reviews and signs against, each decision seals and the manifest binds. Page hashes come from the
renderer port: `prepare` returns `sha256` per page for the image it stored. A renderer that returns
no hashes still completes, but its export carries no page images to compare.

## Recipient authentication

## Recipient authentication

Guests have no account. The invitation is a random 256-bit secret in the link fragment; only its
SHA-256 digest is stored. Opening the link sends nothing: the guest page POSTs `challenge`, which
mails a six-digit code (valid ten minutes, five attempts).

- **One-time link:** a successful `verify` redeems the link. A redeemed link gets 401 from
  `challenge` and `verify` and mails nothing; it only identifies the recipient to `recover`. A
  code redeems only the link it was requested through, and of several correct verifies racing,
  exactly one gets a session and the rest get 401.
- **Concurrent writes:** `verify` reserves each attempt and redeems the code with single atomic
  updates that bump the document version. A `challenge`, `resend` or `sign` that loaded the
  envelope before a guess and saves after it gets 409 instead of rewinding the attempt count;
  `recover` in that position still answers as usual and mails nothing.

- **Web:** `verify` sets the `signing_session` cookie (HttpOnly, SameSite=Strict, `Secure`, path
  `/signing`, 15 minutes). `Secure` is dropped only when `NODE_ENV` is `development` or `test`,
  which run over plain HTTP; staging, preview and unset environments get it. A cookie request with a foreign `Origin` gets 403 unless
  the host lists that exact origin in `allowedOrigins`. A web app served from another origin than
  the API (the example: web on `localhost:8082`, API on `localhost:4000`) must be listed, or every
  guest call after `verify` is refused.
- **Review pages:** `review` returns the recipient's spots and the page sizes. The recipient's
  client then loads every frozen page with `retrieve {page: n}` under the same session, and
  opens the review only when all of them arrived as PNG images. These are the same bytes the
  owner placed fields on and the digest covers. A failed page shows a retry, never a blank page,
  and `Review` refuses to finish while a page is not shown. The page route answers a caller with
  no matching session with the 404 an unknown envelope gets.
- **Closed envelopes:** a live session on an envelope that was voided, declined or expired gets
  409 (`code: "closed"`) from `review`, `sign` and `retrieve`, so the recipient is told the request
  ended instead of being asked to verify again. A repeated `decline` with the same request id
  still returns the original outcome. A caller with no session gets 401 as always.
- **Native:** `challenge` takes a device-generated `codeChallenge` (S256, base64url); `verify` then
  needs the matching `codeVerifier` and returns a 15-minute `bearer` instead of a cookie. A wrong
  verifier counts as a failed attempt.
- **Code digest:** the six-digit code is stored as an HMAC over the envelope id, participant id
  and code, under a key held by the `kms` port (`mac`). There is no per-code salt; the key never
  sits beside the digest, so a copied document cannot be searched offline.
- **Throttling:** challenge, recover and verify are limited per IP (30 in ten minutes by default;
  `maxAttemptsPerIp` on `SigningApp` changes it for hosts whose recipients share an address);
  challenge per recipient and recover per link, each in its own bucket, with 429. Recover throttles before it looks the link
  up, so a known and an unknown link get the same status. Limits are in memory per process.
- **Resend:** the owner's `POST /signing/:id/resend` rotates the link and revokes the old link,
  any pending code or recovery link and every session. The new link is unredeemed. The mailbox is the one frozen at send time.
- **Recover:** `POST /signing/recover` takes the current link, redeemed or not, as a lookup only,
  answers the same way for any input, and mails a fresh link to the frozen mailbox. A later
  recovery replaces an earlier pending fresh link. Existing sessions stay valid until the fresh
  link passes a code requested through that fresh link; then it becomes the current (redeemed)
  link, the old link stops matching anything and every earlier session is revoked.

- **Mail outbox:** invitations, codes and recovery links are queued on the envelope in the same
  write as the state change, sealed by the `kms` port (`encrypt`/`decrypt`). Each entry has a stable
  `deliveryId` that the mail port must use as its idempotency key; a retry resends the identical
  payload under it. A new code, resend or recovery supersedes older queued mail, and a void, a
  passed `expiresAt` deadline, a signed recipient or an expired code suppresses it. Ciphertext is
  erased on acknowledgment, supersession or expiry; entries keep only ids and status.
  `deliverPending()` on `SigningApp` is the retry entry point for a job or timer. `challenge` shows
  a delivery failure (502); recover, resend and send never do. Recover also mails nothing after the
  `expiresAt` deadline.
- **Logs:** a failed delivery logs the delivery id, kind, attempt count and error class only,
  never the provider's message, which can echo the payload. Request logging redacts the
  `invitation`, `code` and `token` body fields.

## Completion, retrieval and retention

- **Completion:** the last signature flips the envelope to `finalizing`; the request then runs the
  `finalize` job (stamps `final/<id>/final.pdf`, seals `manifest.json`, marks `completed`) and
  queues one `retrieve` mail per participant in a single write. Every step is safe to repeat.
- **Retrieval link:** valid 24 hours, usable once. It is a normal invitation: `challenge` mails a
  fresh code, `verify` starts a session, and the link stops matching. The guest then calls
  `POST /signing/:id/retrieve {kind: "final"}` and gets the PDF as a private `attachment` with
  `Cache-Control: no-store`. Storage keys and object URLs are never returned and there is no redirect.
- **Resend:** after completion `POST /signing/:id/resend {participantId}` mails a new retrieval
  link to the address frozen at send (no address field is accepted; extra keys are a 400), revokes
  the older link and sessions, and is limited to five per participant (and per IP), then 429.
- **Owner export:** `retrieve {kind: "evidence"}` returns one JSON download with everything the
  manifest seals: `frozenCanonical`, `decisions`, `events`, `certificate`, `manifest`, and base64
  `original`, `review`, `final`, `reviewPages`, `finalPages` and `marks` (one appearance image per
  spot), plus `envelopeId` and the plain `receipt`. `verifySigningExport(export, trustedKeys)`
  checks it offline; see [verify-signing](../how-to/verify-signing.md).
- **Recipient receipt:** a verified recipient may `retrieve {kind: "receipt"}` for their own
  sealed decision and the completion digests. It carries nothing about other recipients, and a
  guest asking for `evidence` gets 404.
- **Deadlines:** `expireOverdue({now})` closes sent envelopes past their deadline (call it from a
  timer, next to `deliverPending`).
- **Upload:** `PUT /signing/:id/upload` (raw `application/pdf`, owner only, 25 MB) fills the
  staging key `start` returned; a raw body cannot go through a JSON action.
- **Retention:** `new SigningApp({retention: {periodDays, isHeld}})` plus
  `disposeExpired({now})` (call it from a timer). Past the period, objects are deleted through the
  storage port's `delete(key)`, marks, mail and participant contact data are erased, `disposedAt` is
  kept, and retrieval and resend answer 404. `isHeld(envelopeId)` returning true defers disposal.
  Retention requires a storage port with `delete`.
- **Drain:** `new SigningApp({drain: () => boolean})`. While it returns true `start` and `send`
  answer 503; guest signing, status and retrieval of envelopes already sent keep working. The
  example backend exposes non-production controls at `POST /signing/test/drain {enabled}` and
  `POST /signing/test/worker/restart` (redelivers queued mail, as a restarted worker would).

## Example backend

`example-backend/src/signing/` wires development adapters: create-only files under
`SIGNING_DATA_DIR` (default `.devdata/signing`), a sealing key derived from `SIGNING_KMS_SECRET`
(or supplied as `SIGNING_PRIVATE_KEY_PEM`), an in-memory test mailbox, and a worker that delivers
queued mail and expires overdue envelopes at startup and every 30 seconds. Documents, queued mail
(stored on the envelope in MongoDB) and evidence survive a restart, and the key is the same after
it, so old exports keep verifying. Allowed browser origins are the exact entries of
`SIGNING_ALLOWED_ORIGINS`, or the example's web origins when it is unset; wildcard entries are
dropped.

These adapters are for development and tests. With `NODE_ENV=production`, `SIGNING_ENABLED=true`
makes the backend refuse to start. The control routes under `/signing/test/` (mailbox, worker
pass, mail hold, drain) are mounted only with `SIGNING_TEST_ROUTES=true` outside production. The same switch raises the
per-IP guest allowance, because a test run sends every recipient's requests from one address.
