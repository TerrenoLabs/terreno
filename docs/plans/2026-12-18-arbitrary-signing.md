# Send a PDF for signatures and verify the completed agreement

Terreno previews local files and records consent to versioned text. A sender should be able to upload a PDF without preparing a template, assign signatures, dates, initials and text to each person and invite them by email. Each signer reviews the same pages, signs their own spots and can keep the completed copy. The sender can export evidence that a reviewer can check independently of the live app.

## The idea

Ship an opt-in SigningApp for Terreno and a Documents → Signing example. Support ordinary US business agreements with external email-code verification. Senders prepare fields only in responsive web browsers, including phone browsers. Recipients sign on web, native iOS and native Android without an app account. The release decision is per use case. [15 USC 7001](https://www.law.cornell.edu/uscode/text/15/7001) addresses electronic records, consumer disclosures and retention, and [7003](https://www.law.cornell.edu/uscode/text/15/7003) lists exceptions. Require host legal review of document eligibility, disclosure, identity strength and retention before production. Exclude regulated consumer notices, notarization and qualified signatures from this pilot.

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | One fixture through to receipt | none | API | smoke |
| T2 | Freeze printable pages | T1 | PDF worker | pixel fixtures |
| T3 | Seal assignments | T1 | domain | mutation tests |
| T4 | Verify recipient | T1 | access | replay tests |
| T5 | Commit signer decisions | T3 | domain | race tests |
| T6 | Publish completed PDF | T2,T5 | worker | render comparison |
| T7 | Export verifiable record | T1 | evidence | offline verification |
| T8 | Connect real services | T4,T6,T7 | example backend | E1 |
| T9 | Prepare and send | T8 | sender | E2 |
| T10 | Sign or decline | T8 | guest | E3 |
| T11 | Track and retrieve | T9,T10 | Documents | E4 |
| T12 | Sign on iOS and Android | T10 | native guest routes | E5, NATIVE-006 |

Tracer: a one-page fixture, one signer and an independently readable receipt.
E2E: four API/browser specs and a device flow run on both native platforms.
Regression: NATIVE-006 in docs/regression/ui-native.md.
User guide: add sending and signing pages.
Design: [local static proposals](../specs/arbitrary-signing/design/signing.html).
Out of scope: templates, identity vendors, custom field types.
Open risks: rendering fidelity, key custody, retention costs.
Elephant: Anyone controlling the invited mailbox could sign. A second email to that mailbox cannot establish the person's legal identity.

## E2E tests

Browser and HTTP paths below are under example-frontend/e2e/. Use Playwright, isolated contexts, visible waits and test IDs. Capture sensitive mail in a test-only in-memory provider. Use a replica set, real private test object store and ephemeral signing key. Run bun run frontend:e2e and bun run smoke:local.

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | signing-api.spec.ts | HTTP | Full send to verified export, cross-owner denial, worker restart, redacted mail, switch to drain mid-request and reject new sends while finishing and retrieving existing ones | T8 |
| E2 | signing-prepare.spec.ts | browser | Upload, reject, resume after reload with matching saved geometry, deny foreign page access, place each field type twice on rotated pages, reassign, remove, send and lock on narrow and wide screens | T9 |
| E3 | signing-guest.spec.ts | browser | Two tabs with different recipients or envelopes reject stale reads and writes, wrong code, renewed link, consent, all field types, own spots only, decline, double submit, pending and final copy on mobile viewport | T10 |
| E4 | signing-complete.spec.ts | browser | Two recipients finish in reverse order, sender sees progress, all get identical bytes, verify export, resend and void a separate sent request and re-upload as a fresh draft with no prior decisions | T11 |
| E5 | .maestro/flows/signing/device.yaml | native flow | On iOS and Android open seeded invitation, verify, kill and relaunch, request fresh link and verify again, review all fields, enter values, sign, reopen final copy, decline second invite, reject expired session and confirm editor absent | T12 |

Run E5 with an appId header and maestro --device <serial> test .maestro/flows/signing/device.yaml per docs/testing/e2e.md. T12 supplies a test-only harness that prepares envelopes via API, reads the fake mailbox and injects links and codes at runtime. Keep device flows out of web discovery. Record results on both platforms.

## Regression cases

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| NATIVE-006 | Real invitation handoff | Install associated build, sign out, send two invites from desktop web, open each from its phone mail app, sign one per OS and share the final PDF to Files | Correct recipient opens without login, both marks and dates match the web copy after OS save | iOS, Android | manual | arbitrary-signing |

## User guide

| ID | Page | Change | Audience | Written in |
| --- | --- | --- | --- | --- |
| G1 | docs/user-guide/documents/send-for-signature.md | new, include tracking, cancellation and evidence | user | T11 |
| G2 | docs/user-guide/documents/sign-a-pdf.md | new, include recovery and decline | user | T10 |
| G3 | docs/user-guide/documents/files.md | update section list and link G1 | user | T11 |
| G4 | docs/user-guide/documents/sign-a-pdf.md | update for native invitation, recovery and sharing | user | T12 |

## Design

Canvas: none — local design files. New screens in [signing.html](../specs/arbitrary-signing/design/signing.html). Keep Files, Consents, PDF and the Profile viewer intact. Use Terreno controls, named assignees in addition to color, focusable spots, keyboard nudges and a numeric placement alternative. The proposed labels are provisional.

| Artboard | States and flows | Tasks | Notes |
| --- | --- | --- | --- |
| #prepare (responsive web only) | empty, uploading, unsupported, placing and resizing each field type, review recipients, locked | T9 | stacked controls on phones |
| #sign | request code, invalid, verified, review, draw/type, confirm, declined, expired | T10,T12 | public route outside login and consent gates |
| #track | pending, failed mail, resend, void, finalizing, retrying | T11 | no premature download |
| #done | signed copy, receipt, sender export, access expired | T10,T11,T12 | fresh verification for guests |

## Contracts and assumptions

- Use api/src/signing/ with injected storage, renderer, signer, mail and job ports. Mongoose types under api/src/types/models/. No SyncDB replication, generic CRUD, admin document browser access or ConsentResponse writes. See [consent semantics](../explanation/consent-forms.md), [viewer limits](../reference/ui.md) and [sensitive mail](../reference/comms.md). The iframe offers no reliable placement geometry.
- Envelope has host scope, owner, revision, status, deadline, private object generations and SHA-256 digests, ordered page dimensions, participant IDs with name and normalized unique email, and spots with ID, participant, zero-based page and finite normalized top-left x,y,w,h on the displayed rotated crop. One or more signers including self, at least one required signature per participant, all fields nonoverlapping and in bounds. Send freezes canonical JSON (RFC 8785) of these inputs, disclosure text/version, base PDF hash and page hashes. No edits afterward. Correct by voiding and uploading again as a new draft.
- A spot is a required assigned field. Freeze type, label and rectangle. Signature and initials accept drawn or typed marks. Date accepts a valid signer-entered calendar date in YYYY-MM-DD using Luxon without timezone conversion. Text is single-line, up to 120 characters. Reject unsupported glyphs and overflow before acceptance. Preview server-rendered appearances via POST previewFields, bind the returned digest to the verified actor, frozen envelope and exact values at sign time. Seal every field ID, canonical value or mark digest and appearance hash. Render and independently verify all types. Keep the signer-entered date separate from the server signing timestamp.
- Use modelRouter actions under /signing with strict Zod bodies. Authenticated sender POST start returns a scoped upload target, POST /:id/{prepare,saveDraft,send,resend,void} requires ownership and revision. Owner GET /:id/draft returns saved revision, participants, spots and page metadata. POST retrieve serves authorized draft or verified guest page bytes with private no-store headers. GET mine and /:id/status return filtered summaries. Honor file upload policy server-side. Guest POST challenge and verify exchange an opaque invitation and code for a short-lived envelope/recipient session. POST review, sign, decline and retrieve derive scope from that session. Verify returns envelope ID and participant ID for tab-local state. Review returns the frozen digest, disclosure and intent copy, ordered page references and dimensions, own assignments and anonymous reserved rectangles. Compare expected envelope and recipient from each tab to session claims before any read or write. Reject mismatches and require re-verification. Owner retrieve may also export evidence. Never accept asserted actor, timestamp, hash of record or storage key as authority. Return 404 for inaccessible, 409 stale state, 422 invalid input, 429 throttled. No bearer tokens in paths, telemetry, persisted SDK caches or referrers.
- Draft → sent → finalizing → completed. Partial progress derives from signed participants. Decline by a pending signer, owner void or server deadline ends sent permanently. A transaction checks state, revision and deadline, updates participant and appends sequenced events and durable work together. Unique indexes on envelope/sequence, envelope/participant/decision slot and actor/request ID with payload hash. Retry conflicts against current state. Identical retries return original result, altered reuse conflicts. Last signer queues one finalization. Failures stay retryable with operator alert. Publish only after durable verified writes.
- Private encrypted create-only objects outside user file prefixes. Preserve original, visible review rendition, page images, exact mark appearances and final PDF. Never execute embedded content. Render in a networkless resource-limited worker, build static PDF pages from the same pixels sent for review, disclose loss of searchable text, links and interactivity before send. Reject encrypted, corrupt, already digitally signed, active or unsupported dynamic PDFs explicitly. Support scans and ordinary PDFs without fields. Start at 20 MiB, 100 pages, 20 signers, 200 spots with independent decoded pixel/time limits. Purge abandoned staging objects after 24 hours.
- Record server UTC, actor, verified address and method, trusted proxy IP when configured, user agent, revision, event type, request ID and previous event digest. Distinguish invitation attempts, provider acceptance, verification, review served, explicit electronic consent, signature intent, each spot and mark digest, decline, void, expiry and completion. Do not infer reading from serving pages. Seal each accepted decision against the frozen digest and prior event head with a host-managed asymmetric key. Sign the completion manifest covering event chain through completion, signer seals, every artifact digest and key IDs. Keep download history separate after sealing. Export exact canonical frozen bytes including assignments and disclosure, all hashed review page images, original, review, final, marks, events, manifest, signatures and human-readable certificate to owner only. Participants receive final and limited receipt without other parties' network details. Verify against independently pinned historical public keys. This is an application attestation, not a signer-owned certificate.
- Host supplies retention period, legal holds, trusted key registry, storage locking and disclosure. Preserve evidence and historical verification keys through retention even after account/source deletion. Expiry of access links is independent. Audit retrieval, enforce hold-aware disposal and retain a disposal record without document contents. Start disabled. Enable for test tenants only after E1–E5 and NATIVE-006, offline tamper tests and host review. Drain mode keeps routes registered and disables new sends while honoring outstanding requests and access to existing records.

## Tasks

Write failing cases first. Each row below is one task's test brief and acceptance contract. Files are relative to api/src/signing unless qualified. Each task owns adjacent Bun tests and matching module reference notes. Use model-router-actions for API actions, debug-with-mcp for live diagnostics, accessibility-testing for UI and update-docs when available. Run focused bun test --only-failures, package compile/typecheck and the listed specs. UI tasks capture the running flow in /opt/cursor/artifacts/. Dependencies follow the shared contracts, real service registration and generated SDK, then the integrated sender flow.

- [x] **T1** — Prove the contract

  Depends on: none
  Files: contracts.ts, signingApp.ts, api/src/types/models/signingTypes.ts, api/e2e/smoke.ts, api package export, docs/explanation/pdf-signing.md
  Seam: compiled plugin with test-only injected fixture adapters. Interface: register SigningApp and drive actions over HTTP. Cases: one fixture through upload to one marked page and receipt, unregistered routes absent, missing production adapters fail closed. Blast radius: existing consent and storage smokes stay green. Test skills: model-router-actions.

- [ ] **T2** — Produce the review copy

  Depends on: T1
  Files: renderer/, root catalog and api/package.json
  Seam: isolated worker. Interface: prepare(stagedGeneration). Cases: enforce caps before allocation, reject spoofed or unsafe PDFs, compare scan, mixed sizes, rotated and cropped fixtures against golden images, prevent replacement after hashing. Blast radius: review and finalizer use identical pixels. Test skills: Bun integration.

- [ ] **T3** — Seal a draft

  Depends on: T1
  Files: envelopes.ts, models/, dispatch.ts
  Seam: Mongo. Interface: start, saveDraft, send. Cases: disabled upload, foreign owner, stale revision, unknown field type, date-only signer, absent or intersecting spots and duplicate emails fail. Valid send snapshots exactly once and schedules one invitation per recipient. Blast radius: replacing or deleting staged upload cannot change sent bytes. Test skills: model-router-actions.

- [ ] **T4** — Authenticate one recipient

  Depends on: T1
  Files: access/, mail/
  Seam: guest session. Interface: challenge, verify, resend. Cases: random 256-bit invitation in URL fragment scrubbed immediately, store only digest in authorization records, inert GET, explicit POST sends six-digit code with keyed digest, five attempts and ten-minute TTL. Limit by IP and recipient. Rotate on resend, revoke old sessions, use scoped 15-minute HttpOnly Secure SameSite cookie and CSRF checks on web. T4 also provides a native exchange using a device-generated PKCE challenge at code request and verifier at redemption, issuing a 15-minute scoped bearer. For interrupted signing, POST recover accepts the original consumed invitation as a lookup only. Return a uniform response and rate-limit by IP and recipient. Send a fresh link only to the frozen pending mailbox before deadline, revoke previous credentials on successful redemption and require a new code. If the original link is lost, the owner can resend. Test wrong verifier, replay and revocation. Transactionally enqueue KMS-encrypted invite or code payload with a stable delivery ID per generation. Retry identical payload and provider idempotency key after a crash. Duplicate emails can carry the same valid secret. Suppress superseded or expired jobs, erase ciphertext on acknowledgement or expiry. Sensitive mail audit rows and logs contain no persisted secrets. Blast radius: forwarded URL alone fails, provider failure is visible and retryable. Test skills: model-router-actions.

- [ ] **T5** — Commit a participant decision

  Depends on: T3
  Files: decisions.ts, deadlines.ts
  Seam: transactional state machine. Interface: review, sign, decline, void, expire. Cases: require review digest, explicit disclosure acceptance and intent, bounded decoded PNG or typed name rendered with pinned font, exact own spot set. Reject impossible dates, text overflow, altered previews and missing fields. Race final two signers, duplicate clicks, decline, deadline and void. Assert one valid ordering and no orphan decisions. Blast radius: sender counts and worker queue agree with committed events. Test skills: replica-set Bun tests.

- [ ] **T6** — Stamp the final copy

  Depends on: T2,T5
  Files: completion/
  Seam: durable job. Interface: finalize(envelopeId). Cases: place each approved field appearance on the frozen page using displayed dimensions and inverted PDF y axis. Compare rendered bounds within one preview pixel and unchanged background outside marks. Crash after upload and retry without duplicate completion. Blast radius: no completed status or notification before seal. Test skills: worker integration.

- [ ] **T7** — Verify evidence independently

  Depends on: T1
  Files: evidence/, verifier/, docs/how-to/verify-signing.md
  Seam: deterministic evidence fixture and offline verifier. Interface: sealDecision, sealManifest, verify(bundle, trustedKeys). Cases: require exact equality of required participants and spots with accepted decisions and placements including all date, text and initials values. Independently composite approved marks onto the review pixels and compare decoded lossless final pages at canonical resolution. Reject even validly sealed fixtures with missing signers, duplicate spots or shifted marks. Recompute frozen digest and page hashes, verify each signer seal against them and reject swapped assignments or disclosures. Pass after key rotation and app shutdown. Fail with named reason for missing, swapped or modified artifacts, reordered events, forged certificate or untrusted key. Blast radius: recipient projection never contains raw audit data. Test skills: Bun fixture tests.

- [ ] **T8** — Run the complete API

  Depends on: T4,T6,T7
  Files: runtime/, example-backend/src signing registration and OpenAPI snapshots, example-frontend/store/apiSdk.ts, E1, docs/reference/api.md
  Seam: configured host. Interface: generated actions and authorized binary transfer. Cases: E1, crash after mail provider acceptance and retry without rotating credentials, hold and disposal, automatic completion mail and owner-triggered POST /:id/resend for completed participants only to their frozen address, no address override, throttled per participant and IP, single-use 24-hour retrieval invitation with fresh code, reject redirects and deny after disposal, old links revoked, no anonymous object URLs. Blast radius: existing SDK operations preserved. Run bun run sdk from example-frontend with signing enabled. Test skills: model-router-actions, debug-with-mcp.

- [ ] **T9** — Prepare an agreement

  Depends on: T8
  Files: ui/src/signing/Placement.tsx, example-frontend/components/SigningSection.tsx, example-frontend/app/(tabs)/documents.tsx and test, E2, docs/reference/ui.md
  Design: #prepare
  Seam: web-only owner tab, hidden and unreachable via native route parameters. Interface: Signing → Upload PDF → Review and send. Cases: E2 plus keyboard, zoom, upload-disabled, error and loading states. Blast radius: section deep links and local viewer unchanged. Test skills: accessibility-testing.

- [ ] **T10** — Collect signatures

  Depends on: T8
  Files: example-frontend/app/sign/, app root guest routing, ui/src/signing/Review.tsx, E3, G2 and guide index
  Design: #sign, #done
  Seam: fresh browser. Interface: invitation through SignatureCaptureField to Finish signing. Cases: E3 plus unsigned spots block finish, preview exact marks, clear and redraw, expired session recovery and copy download. Blast radius: no login redirect or access to other app data. Test skills: accessibility-testing.

- [ ] **T11** — Close the sender loop

  Depends on: T9,T10
  Files: example-frontend/components/SigningSection.tsx, E4, G1, G3 and guide index
  Design: #track, #done
  Seam: owner status. Interface: reopen request, resend, void, download and export. Cases: E4 plus failed delivery, worker retry and revoked access. Blast radius: completed recipients retain access through fresh verification, voided recipients cannot sign. Test skills: accessibility-testing, debug-with-mcp.

- [ ] **T12** — Sign inside iOS and Android

  Depends on: T10
  Files: example-frontend/app.json, app/sign/ native bindings, native guest client, E5 harness and flow, G4 (index entry already owned by T10), docs/regression/ui-native.md, docs/how-to/signing-links.md
  Design: #sign, #done on native
  Seam: installed app and real API. Interface: verified HTTPS universal links and Android App Links with browser fallback, guest route reusing T10 review components and generated actions. Document host association files and signing fingerprints. Use an opaque one-time invitation fragment, scrub on entry, and exchange code for an in-memory scoped native bearer via the T4 verify action. No persisted token, app login or sender editor. Cases: E5, NATIVE-006, cold and warm launch, interrupted session re-verification, zoom, finger draw, keyboard, accessible labels, temporary file cleanup after sharing. Blast radius: existing login and consent links unchanged. Test skills: accessibility-testing, debug-with-mcp.

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q5 | Related fields and date meaning? | Initials, short text and signer-entered dates | Covers common PDF blanks | Add automatic signing dates or other types | T3,T5–T7,T9,T10,T12 |
| Q3 | Signing sequence? | Parallel | No order specified | Ordered delivery and review versions | T3–T6,T11 |
| Q4 | Preserve searchable content? | Static visible copy plus original in export | Consistent placement | Add vector-preserving validation | T2,T6 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Templates and field detection | Repeated layouts | M | T9 |
| X2 | Checkboxes and conditional fields | Broader signing workflows | M | T3,T6 |
| X3 | Signer certificates and trusted timestamps | Stronger independent assurance | L | D1 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 | Agreement scope | Ordinary US business agreements | External email verification and host review |
| D2 | Platforms | Signing on web, iOS and Android. Responsive web editor only | Shared signing flow, device handoff and device tests |
| D3 | Editor fields | Signature, date and related fields | Typed field contracts and per-field evidence |

## Sign-off

Status: approved 2026-12-18
Cut: 3 rounds including the platform revision, 11 findings addressed in the draft.
