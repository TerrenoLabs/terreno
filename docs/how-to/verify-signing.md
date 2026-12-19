# Verify a signed agreement offline

Every completed signing envelope exports an evidence file. The owner downloads it with
`POST /signing/:id/retrieve {kind: "evidence"}` (in the example app: Documents → Signing → Export
evidence). `verifyExport(export, trustedKeys)` checks it using only that file and the public keys
you pinned. It needs no database, storage or running app, and it keeps working after key rotation
as long as every key that ever sealed evidence stays pinned.

## Run it

```ts
import {readFile} from "node:fs/promises";
import {verifyExport} from "@terreno/api/signingVerifier";

const exported = JSON.parse(await readFile("evidence.json", "utf8"));
// trustedKeys: keyId -> PEM public key (ed25519). Pin these yourself; never read them from the
// export or from the server that produced it.
const result = await verifyExport(exported, trustedKeys);
if (!result.ok) {
  console.error(result.reason);
}
```

`verifyExport` never throws. It returns `{ok: true}` or `{ok: false, reason}`. The
`@terreno/api/signingVerifier` entry loads no server code. `verifySigningExport` from
`@terreno/api` is the same function for code that already runs in the backend, and
`verify(bundle, trustedKeys)` takes an already decoded bundle.

## What it checks, in order

1. The manifest seal, against the pinned key for its `keyId`.
2. The frozen record digest, then each signer seal and that each decision binds the same frozen digest.
3. Page hashes in the frozen record against the review images.
4. The hash-chained event log and its head.
5. Artifact digests: original, review, final, certificate, page images and marks.
6. Exact participants, spots and values: every required signer present once, every spot placed once
   by its assigned signer, valid date and text values.
7. The final pages, recomputed by compositing the approved marks onto the review pixels.

## Failure reasons

| Reason | Meaning |
| --- | --- |
| `untrusted-key` | A seal names a key that is not pinned |
| `seal-invalid` | Digest or signature does not match, or the pinned key differs |
| `frozen-digest-mismatch` / `decision-frozen-mismatch` | Frozen record changed, or a decision signed a different one (swapped assignments or disclosure) |
| `page-hash-mismatch` | Frozen page hashes differ from the review images |
| `event-order` / `event-modified` | Events reordered, dropped or edited |
| `artifact-missing` / `artifact-modified` / `artifact-swapped` | An artifact is absent, changed or exchanged with another |
| `certificate-forged` | Certificate text does not match the sealed digest |
| `missing-signer`, `duplicate-spot`, `missing-spot`, `unexpected-spot`, `invalid-field-value` | Decisions do not match required participants, spots and values |
| `final-pixels-mismatch` | A final page differs from review pixels plus approved marks |

## Digests and seals

Digests are lowercase hex SHA-256 over canonical JSON (sorted keys, no whitespace) of the object
without `digest`, `keyId` and `signature`. A seal is the signer port's base64 ed25519 signature over
the UTF-8 bytes of the digest.

## What the app seals

- A typed, date or text value is sealed as entered. A drawn mark is sealed as
  `sha256:<hex digest of the image the signer drew>`.
- A field's appearance is the image of its rectangle on the rendered final PDF. The final page
  images are the frozen review pixels with those appearances laid over them.
- The events are one `decision-accepted` per recipient in signing order, then `completed`.

## Recipient receipts

A verified recipient gets theirs with `POST /signing/:id/retrieve {kind: "receipt"}`.
`projectRecipientReceipt(bundle, participantId)` returns the recipient's own sealed decision and the
completion digests. It never includes audit events, IP addresses, user agents or other participants'
decisions.

## Reasons added with acceptance-time seals

- `original-hash-mismatch`: the frozen record names an original PDF hash other than the one the manifest seals.
- `decision-chain-mismatch`: a decision names an audit head that is not an event before its own acceptance.
- `decision-frozen-mismatch` also covers a decision that names a disclosure version other than the frozen one.
