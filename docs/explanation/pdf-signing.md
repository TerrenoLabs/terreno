# PDF signing

`SigningApp` (`api/src/signing/signingApp.ts`) is an opt-in `@terreno/api` plugin. Nothing under
`/signing` exists unless a host registers it.

## Ports

The plugin does no I/O itself. A host passes `SigningPorts` (`contracts.ts`): `storage`,
`renderer`, `signer`, `mail` and `jobs`. Constructing `SigningApp` with any port missing throws,
so a host cannot run without sealing or delivery. Tests use in-memory fixtures in
`api/src/signing/tests/fixturePorts.ts`; production adapters are a later task.

## Flow

Sender actions (authenticated, owner only): `start`, `prepare`, `saveDraft`, `draft`, `send`,
`status`, `retrieve`. Drafts carry a `revision`; a stale revision is a 409. `send` freezes the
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
and a digest, and `sign` records marks for exactly those spots. Secrets (invitation, code,
session) are stored as SHA-256 hashes; codes expire after 10 minutes and lock after 5 misses.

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
