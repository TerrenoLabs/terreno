# Secure document sharing

`DocumentStorageApp({sharing})` lets a signed-in user send one file to one outside person, or ask that person for files, without giving them an account. This page explains how it works and what it does and does not protect. To turn it on, follow [Share documents securely](../how-to/share-documents-securely.md). For options and routes, see [Document links](../reference/admin-backend.md#document-links).

## How a share works

1. The owner picks a file in their own folder and a recipient email. The API stores a `DocumentLink` and returns a URL, `${appBaseUrl}/share/<token>`. A request link is the same, at `/upload/<token>`.
2. The recipient opens the URL. The page does nothing but ask for their email.
3. The API emails a 6-digit code to the address on the link. It answers the same way for every address, so it never reveals who the recipient is.
4. The recipient enters the code and receives a session good for 30 minutes. The code lasts 10 minutes.
5. With the session, the recipient downloads the file (share) or uploads files (request). Bytes go through the API.

Every step is an audit row. Nothing about a link is stored in the clear: the token, code and session are kept as digests, and the storage key never leaves the server.

## Threat model

### What the code protects against

- **A guessed or leaked URL.** The token is 256 bits of randomness, but the URL alone gets nothing. The recipient must also read a code from the inbox on the link.
- **Code guessing.** Five wrong codes lock the link. At most 5 codes are sent per hour per link. All recipient routes share a per-IP budget (30 calls per 15 minutes by default, `accessRateLimit`).
- **Someone else's files.** Every link is confined to the owner's own `users/<id>/` folder, admins included. A key that climbs out of it answers 404.
- **Probing for links.** An unknown token, or another user's link, answers 404.
- **Secrets in logs.** Token, email, code and session travel in request bodies and one header, never in a URL, so request logs do not hold them. Request keys hold no email.
- **A file outliving its purpose.** Links expire (7 days by default, 30 at most), can be revoked, and are revoked when the file or its folder is deleted.
- **Hostile uploads on request links.** Outside uploads accept only types that have a byte check, and never SVG or HTML. Content must match its declared type.
- **Location leaking through photos.** A phone photo's EXIF can hold GPS coordinates and device details. Every stored JPEG, PNG and WebP has its metadata removed first (only a non-default orientation and the colour profile survive), and HEIC, which cannot be cleaned here, is refused so the phone converts it to JPEG.
- **Silent disclosure.** Creating a link and each download write an audit row first and fail closed: if the row cannot be written, the action is refused with 503.

### What it does not protect against

- **A compromised inbox.** Whoever reads the recipient's mailbox gets the link and the code. A second factor is not built (see X4 in the plan).
- **A recipient who forwards the file.** Once downloaded, the file is theirs.
- **Server-side plaintext.** Files are readable by the app and by anyone with storage access. There is no client-side encryption.
- **A malicious owner.** An owner may share any file in their folder. Use `canShare` to limit who can.
- **Malware in a file you share.** Only uploads from outside are type-checked, and nothing is virus-scanned.
- **Native recipients.** Recipient screens are web first.

## Prefetch safety

Mail scanners and link previewers open URLs before a person does. The link page therefore reads nothing at load beyond a status call, and **no GET ever uses a link up**. A use is only claimed by `POST /documents/links/download`, which needs a verified session, so a scanner that cannot read the inbox cannot reach it. A scanner may add an **Opened** row to a link's activity, never a **Downloaded** row. That is why verification uses a code and not a one-click magic link (D4).

## Single download

`maxDownloads` defaults to one on the owner's form and can be unset for unlimited, up to 100. The use is claimed with one atomic update **before** the first byte is sent, so two parallel downloads cannot both take the last use. If the download fails halfway the use stays spent (D7). The exception is a failure before streaming starts (file missing, audit row not written): that releases the claim.

## Why bytes stream through the API

The API streams the file instead of returning a signed storage URL. A signed URL is a bearer credential that works for anyone who holds it, for its whole lifetime, with no audit row and no way to enforce a single use or revoke it. Streaming lets the API re-check the link, claim the use, write the audit row and set `Cache-Control: no-store`, `nosniff` and `Content-Disposition: attachment` on every download. The price is a held connection per transfer and an upload size cap (`maxFileSize`, 25 MB by default; `sharing.maxUploadFileSize` for request links). Direct signed uploads for large files are a later expansion (X12).

## PHI: no file name in email

A mailbox can be read by people other than the recipient, and an email is stored by providers. The emails name the sender and the app only. The file name and the owner's note appear **after** the code is verified, on the recipient page. Custom `templates` receive no file name or note, so they cannot add one by accident. Keep it that way in your own templates.

## The audit log is the accounting of disclosures

Each link writes `created`, `emailed`, `opened`, `codeSent`, `codeRejected`, `verified`, `downloaded`, `fileReceived`, `refused`, `locked` and `revoked` rows to the audit log, with the recipient email and the link id but never a token, code or digest. Under HIPAA this log is the accounting of disclosures, which must be kept for six years.

A share never serves bytes the recipient was not shared: replacing the file under a shared key (an owner upload to the same path) revokes every active link to it, one `revoked` row each with reason `fileReplaced`, just as deleting it does with `fileDeleted`.

**In a HIPAA app, leave `AuditApp({retentionDays})` unset (keep forever) or set it to at least 2,190 days (6 years).** A shorter value expires the rows that prove who received what. Sharing does not check this for you.

## Related

- [Share documents securely](../how-to/share-documents-securely.md)
- [Document storage](../reference/admin-backend.md#document-storage)
- [Audit log](../how-to/audit-log.md)
- [Storage adapters](../reference/storage.md)
