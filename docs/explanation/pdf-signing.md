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
the displayed page; the PDF y axis is inverted and page rotation and crop box are honoured), writes
`final/<envelopeId>/final.pdf` and a sealed `manifest.json` create-only, then moves the envelope
from `finalizing` to `completed` and queues exactly one `completed` job. A retry reuses objects an
earlier attempt wrote, so a crash after the upload never rewrites the published bytes, and a
duplicate job on a completed envelope does nothing. Missing marks or a signer failure leave the
envelope `finalizing`.

## Not yet built

Evidence export, production adapters and the sender and
guest screens are later tasks in `docs/plans/2026-12-18-arbitrary-signing.md`.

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
  the host lists it in `allowedOrigins`.
- **Native:** `challenge` takes a device-generated `codeChallenge` (S256, base64url); `verify` then
  needs the matching `codeVerifier` and returns a 15-minute `bearer` instead of a cookie. A wrong
  verifier counts as a failed attempt.
- **Code digest:** the six-digit code is stored as an HMAC over the envelope id, participant id
  and code, under a key held by the `kms` port (`mac`). There is no per-code salt; the key never
  sits beside the digest, so a copied document cannot be searched offline.
- **Throttling:** challenge, recover and verify are limited per IP; challenge per recipient and
  recover per link, each in its own bucket, with 429. Recover throttles before it looks the link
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
- **Owner export:** `retrieve {kind: "evidence"}` returns the final PDF, original, manifest,
  receipt and one sealed decision per recipient as one JSON download. `finalize` seals the
  decisions (`final/<id>/decisions.json`) in signing order, each naming the digest before it,
  and the manifest's `decisionDigests` lists them.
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
