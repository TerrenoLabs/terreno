# Show what changed in a consent, and tell users a new version is out

Terreno's consent gate re-shows a form whenever a new version is published, but it shows only
the new text. A user can't tell what changed, and nobody tells them a new version exists until
they next open the app. This plan does two things. The gate shows a "What changed" panel: a
diff between the version the user last answered and the version they are signing now, so a
user who skipped several versions sees everything that changed since their own last answer.
Apps can turn the panel off. And publishing a new version now emits a consent-version event.
It runs a hook the consuming app provides with the new form and every user who now owes it, so
apps can send pushes in their own system. When the admin asks for it, it also sends Terreno's
built-in email and push through the `sendMail` / `sendPushToUser` functions the app passes in
(usually from `getCommsService()`).

## The idea

**Diff.** `GET /consents/pending` gains `previousVersion` on each form the user has answered
before: the user's own latest answer (agreed or declined, never a provisional signature) to an
earlier version of the same slug, with that version's number, the answer, its date, its
checkboxes, its `defaultLocale`, and its content per locale. The content comes from the
response's `contentSnapshot` (the text the user saw) when there is one, stored under the locale
the server actually served, and otherwise from the old form document. `ConsentApp({showChanges: false})` leaves the field out entirely. `@terreno/ui`
computes the diff on the device and `ConsentFormScreen` shows a collapsible panel above the
full form. The full text stays below the panel, so scroll-to-bottom still means the user has
read the whole form.

**Version event.** Every new active consent version (publish action, `syncConsents`, admin
create) is stored with `versionEvent: {status: "pending", notify}`. `notify` is opt-in:
`POST /consent-forms/:id/publish {notify: true}`, or `notify: true` on a `syncConsents`
definition. A dispatcher in `ConsentApp` claims pending events. It runs right after an
in-process publish or active admin create, once at register (catching versions `syncConsents`
created before `ConsentApp` was registered), and on a periodic sweep (`dispatchIntervalMs`,
default 60 s). The sweep is also exported, so apps on request-only CPU can run it from a cron. It lists the users who owe the form, in batches, and for each batch
calls `onConsentVersionPublished({form, previousForm, notify, users, batch})`. When `notify` is
true and `notifications` is set, it also sends each user an email (`sendMail`, when the user
has an email) and a push (`sendPushToUser`) with generic copy that never names the form.

Not built in: writing `NotificationsApp` inbox rows. An app that wants them calls
`getNotificationService().notify()` from its hook (X6).
Rejected: computing the diff on the server. The client already chooses the locale, and
sending the previous text keeps the API a plain data contract.

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | `previousVersion` on `/consents/pending` + `showChanges` flag (tracer) | none | api, example-frontend SDK | `bun test api/src/consentApp.test.ts` |
| T2 | `computeConsentDiff` block/word diff utility | none | ui | `bun test ui/src/consentDiff.test.ts` |
| T3 | `ConsentChangesPanel` component + story | T2 | ui, demo | `bun test ui/src/ConsentChangesPanel.test.tsx`, `bun run check:demo-coverage` |
| T4 | Panel in `ConsentFormScreen`, `showChanges` prop on screen and navigator | T3 | ui | `bun test ui/src/ConsentFormScreen.test.tsx ui/src/ConsentNavigator.test.tsx` |
| T5 | E2E: a returning user sees the changes, plus user guide page | T1, T4 | example-frontend, docs | `bunx playwright test e2e/consentChanges.spec.ts` |
| T6 | Record a pending version event on every new version, with opt-in `notify` | T1 | api | `bun test api/src/consentApp.test.ts api/src/syncConsents.test.ts` |
| T7 | `listConsentAudience` batched audience enumerator | none | api | `bun test api/src/consentAudience.test.ts` |
| T8 | Dispatcher: hook + built-in notifications + register sweep | T6, T7 | api | `bun test api/src/consentVersionDispatch.test.ts api/src/consentApp.test.ts` |
| T9 | "Notify affected users" option on admin publish | T6 | admin-frontend | `bun test admin-frontend/src/ConsentFormEditor.test.tsx` |
| T10 | Example backend wiring, admin e2e, how-to, changelog | T5, T8, T9 | example-backend, docs | `bun test example-backend/src/consentNotifications.test.ts` |

Tracer: `GET /consents/pending` → `previousVersion` built from the user's latest own response across the slug.
E2E: 2 specs (browser), `example-frontend/e2e/consentChanges.spec.ts` and `example-frontend/e2e/adminConsentPublishNotify.spec.ts`. Email/push delivery is proven at the integration layer in T8 and T10 with recording senders.
Regression: NATIVE-new-1 (panel on iOS/Android) → ui-native.md; CONSENT-new-1 (real email + push in staging) → new consents.md.
User guide: 2 new pages, `docs/user-guide/consents/review-changes.md` (user) and `docs/user-guide/admin/publish-consent-version.md` (admin).
Design: local design file `docs/specs/consent-changes-notify/design/changes-panel.html` (panel expanded, collapsed, text unchanged).
Out of scope: diffing in the admin, durable retry through `@terreno/jobs`, notifying on in-place PATCH edits, scheduled reminders (see Expansions).
Open risks: on Cloud Run with CPU only during requests, background dispatch and the timer stall between requests. The how-to tells such apps to set `dispatchIntervalMs: 0` and call the exported sweep from Cloud Scheduler (or pick X1). Listing the audience runs `resolveConsentForms` once per user, so a large user base makes dispatch slow. It runs in the background in batches, and nothing waits on it.
Elephant: Dispatch runs in the API process and has no retry. If the process dies mid-run, the event is reclaimed 15 minutes after its last heartbeat and resumes after its last finished batch (`versionEvent.afterUserId`, `nextBatchIndex`). Users in the batch that was in flight can get the email or push twice. The hook gets a stable `eventId` so it can dedupe.

## Contracts

### `GET /consents/pending` (additive)

Each form item may carry:

```ts
previousVersion?: {
  version: number;                       // version the user last answered
  agreed: boolean;                       // their answer
  respondedAt: string;                   // ISO date of that answer
  defaultLocale: string;                 // old form's defaultLocale
  content: Record<string, string>;       // locale → markdown; the snapshot overrides the old form's text for the served locale
  checkboxes: Array<{label: string; required: boolean}>; // old form's checkboxes
}
```

- Source: the user's latest `ConsentResponse` with `provisional != true`, whose form (loaded
  by `consentFormId` with soft-deleted forms included, `deleted: {$in: [true, false]}`, because
  `isDeletedPlugin` filters them by default) has the same `slug` and `formVersionSnapshot <
  form.version`. A response whose form document no longer exists at all can't be linked to a
  slug (`ConsentResponse` has no slug) and is ignored. "Latest" means highest `agreedAt`, even
  when an older answer was to a higher version.
- Served locale: a response's `contentSnapshot` was taken from `content.get(locale) ??
  content.get(defaultLocale)` (`consentApp.ts:915-917`), so it is keyed under
  `content.has(locale) ? locale : defaultLocale`, not the raw device locale (`en-US`).
- Left out when: the user has no such response or `showChanges: false`.
- Documented in the pending route's OpenAPI schema. `expectDocumentedResponse` covers it.

### `ConsentAppOptions` (additive)

| Option | Default | Meaning |
| --- | --- | --- |
| `showChanges` | `true` | Include `previousVersion` on pending forms |
| `onConsentVersionPublished` | — | `(event: ConsentVersionPublishedEvent) => void \| Promise<void>`, called once per audience batch for every new version |
| `notifications` | — | `{sendMail?: (message: {to, subject, text}) => Promise<unknown>; sendPushToUser?: (message: {userId, title, body, data?}) => Promise<unknown>; buildMessage?: (form) => {subject, text, pushTitle, pushBody}}`. Shapes match `getCommsService().sendMail` / `.sendPushToUser`. Sends only when the event's `notify` is true |
| `audienceBatchSize` | `500` | Users per hook call |
| `dispatchIntervalMs` | `60000` | Periodic sweep for pending or stale events; `0` turns the timer off (run `dispatchPendingConsentVersions()` from a cron instead) |

```ts
interface ConsentVersionPublishedEvent {
  eventId: string;                      // `${form._id}:${form.version}`, stable across reclaims
  form: ConsentFormDocument;            // the new active version
  previousForm: ConsentFormDocument | null; // highest earlier version of the slug, or null for v1
  notify: boolean;                      // admin/definition opted in
  users: ConsentAudienceUser[];         // this batch
  batch: {index: number; isLast: boolean};
}
interface ConsentAudienceUser {
  userId: string;
  email?: string;
  name?: string;
  lastRespondedVersion: number | null;  // their latest own answer to any version of this slug
  lastRespondedAt: Date | null;
}
```

A version with no audience still gets one call with `users: []` and `isLast: true`.

### `ConsentForm.versionEvent` (additive, no migration)

| Field | Type | Notes |
| --- | --- | --- |
| `versionEvent.status` | `"pending" \| "processing" \| "done"` | Unset on existing documents, which are never dispatched |
| `versionEvent.notify` | `Boolean` | Opt-in built-in notifications |
| `versionEvent.claimedAt` | `Date` | Set on claim and refreshed after every batch (heartbeat); a `processing` event whose `claimedAt` is older than 15 min may be reclaimed |
| `versionEvent.claimToken` | `String` | Random per claim; only its holder may refresh or complete the event. Never returned to clients |
| `versionEvent.afterUserId` | `String` | Last user of the last finished batch; a reclaimed event resumes after it |
| `versionEvent.nextBatchIndex` | `Number` | Index of the next batch to run |
| `versionEvent.completedAt` | `Date` | Set when every batch ran, or when the event was skipped because a newer version superseded it |

Every field has a `description`. Set by publish, `syncConsents` create/update, and admin
`POST /consent-forms` when the created form is `active`. Admin create triggers dispatch in its
`postCreate`.

### Publish and sync (additive)

- `POST /consent-forms/:id/publish` body `{notify?: boolean}`, default `false`. Any other key
  → 400. Non-boolean `notify` → 400.
- `ConsentFormDefinition.notify?: boolean`, default `false`. It applies only to the version that
  sync creates in that run. `notify` is not compared when sync checks whether a form changed, so
  changing only `notify` creates no new version.

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | `example-frontend/e2e/consentChanges.spec.ts` | browser | A user who agreed to v1 (browser locale `en-US`, example `auditTrail: true`) opens the app after v2 is published (with v1 skipped by a v3 in a second test) and sees `consent-form-changes-panel` with an added, a removed, and a changed block. Hide/show toggles the panel. Agreeing clears the gate | T5 |
| E2 | `example-frontend/e2e/adminConsentPublishNotify.spec.ts` | browser | An admin opens a consent form in the admin, presses Publish, checks "Notify affected users", confirms, and sees the success toast; `GET /consent-forms/:newId` (admin token) returns `versionEvent.notify: true`, and `expect.poll` (10 s timeout, no `waitForTimeout`) sees `versionEvent.status` reach `"done"` | T10 |

Email and push delivery reach real inboxes and devices only through the app's comms providers.
They are proven with recording `sendMail` / `sendPushToUser` functions in T8 and T10.

## Regression cases

Destination: NATIVE → docs/regression/ui-native.md
Destination: CONSENT → docs/regression/consents.md (new suite, `Last full run: never`)

| ID | Case | Steps | Expected | Platforms | Automated by | Added |
| --- | --- | --- | --- | --- | --- | --- |
| NATIVE-new-1 | Consent changes panel on a phone | Example app dev build on a device, signed in as `test@example.com` after agreeing to Terms v1; an admin publishes Terms v2 with one paragraph changed; reopen the app | The gate shows "What changed since you last agreed" above the form with "Changed" and struck-through old words; "Hide changes" collapses it; Agree stays disabled until scrolled to the bottom of the full form | iOS, Android | E1 (web part) | consent-changes-notify |
| CONSENT-new-1 | Consent update reaches a real inbox and phone | Staging app with real SendGrid and Expo push, a test member with an email and a registered device who agreed to a form; an admin publishes a new version with "Notify affected users" checked | Within 5 minutes the inbox has "A consent form was updated" and the phone shows "Consent form updated"; neither names the form | iOS, Android, email | manual | consent-changes-notify |

## User guide

| ID | Page | Change | Audience | Written in |
| --- | --- | --- | --- | --- |
| G1 | `docs/user-guide/consents/review-changes.md` | new | user | T5 |
| G2 | `docs/user-guide/admin/publish-consent-version.md` | new | admin | T9 |
| G3 | `docs/user-guide/consents/review-changes.md` | update: add "You may get an email or push saying a consent form was updated" | user | T10 |

T9 writes the G2 page only. T10 adds G2 to `docs/user-guide/README.md`, so only T5 and T10 edit
the index.

## Design

Canvas: none — local design files
Snapshot: docs/specs/consent-changes-notify/design/

| Artboard | States and flows | Tasks | Notes |
| --- | --- | --- | --- |
| changes-panel.html | expanded (default), collapsed, text unchanged, no panel | T3, T4 | Chosen in chat: panel on top of the full form (D1). No app screenshot was taken; the panel sits above the existing `MarkdownView` and changes nothing else |

## Tasks

- [x] **T1** — Add previousVersion to pending consents behind showChanges
  - Depends on: none
  - Files: api/src/consentPreviousVersion.ts, api/src/consentApp.ts, api/src/consentApp.test.ts, example-frontend/store/apiSdk.ts, docs/explanation/consent-forms.md, docs/reference/api.md
  - Criteria: pending forms carry `previousVersion` per the contract, with the snapshot keyed under the served locale. `showChanges: false` omits it. The OpenAPI schema documents it and the SDK is regenerated (`cd example-frontend && bun run sdk`). Docs explain the source rules and the flag.
  - Seam: `GET /consents/pending` (HTTP, supertest via `buildApp`)
  - Interface: `GET /consents/pending` → `{data: Array<ConsentForm & {previousVersion?: {version, agreed, respondedAt, defaultLocale, content, checkboxes}}>}`. Authenticated user only.
  - Cases:
    - slug `terms` v1 (content en "A", defaultLocale en) inactive, v2 (en "B") active. notAdmin agreed v1 (no snapshot) → v2 item has `previousVersion` `{version: 1, agreed: true, defaultLocale: "en", content: {en: "A"}, checkboxes: []}`. `respondedAt` equals the response's `agreedAt`.
    - v1, v2, v3 with v3 active. User answered v1 only → `previousVersion.version` 1 (skipped versions).
    - User answered v1 (agreed) then v2 (declined). v3 active → `version` 2, `agreed: false`.
    - User answered v2 on day 1, then v1 on day 2 (v1 re-shown by an admin). v3 active → `version` 1 (highest `agreedAt` wins).
    - Response locale `en-US`, `contentSnapshot` "A-seen", old content `{en: "A"}` → `content` `{en: "A-seen"}` (keyed under the served locale `en`, never `en-US`).
    - The response has `contentSnapshot` "A-seen" and locale `es`, and old form content is `{en: "A", es: "A-es"}` → `content` `{en: "A", es: "A-seen"}`.
    - The only response to v1 is provisional → no `previousVersion`.
    - First-time user → no `previousVersion`.
    - The old form v1 is soft-deleted (`deleted: true`) → `previousVersion` still present with v1's content
    - The old form doc is removed from the collection (`ConsentForm.collection.deleteOne`) → no `previousVersion`, no error
    - Another slug's responses never count.
    - `new ConsentApp({showChanges: false})` → the key is absent from every item.
    - No token → 401. The OpenAPI test `expectDocumentedResponse` passes with `previousVersion` present.
  - Blast radius: `/consents/pending` feeds `useConsentForms`/`ConsentNavigator`. The new field is additive, and existing pending tests must still pass unchanged.
  - Test skills: terreno-backend-tests

- [x] **T2** — Add computeConsentDiff block and word diff utility
  - Depends on: none
  - Files: ui/src/consentDiff.ts, ui/src/consentDiff.test.ts, ui/package.json, package.json, bun.lock
  - Criteria: a pure function turns two markdown strings and two checkbox lists into display blocks. It uses the `diff` (jsdiff) package through the root catalog.
  - Seam: exported function `computeConsentDiff`
  - Interface: `computeConsentDiff({previous: string, current: string, previousCheckboxes?: {label}[], currentCheckboxes?: {label}[]}) → {blocks: ConsentDiffBlock[], unchangedCount: number, hasTextChanges: boolean}`, where `ConsentDiffBlock = {kind: "added" | "removed", text: string} | {kind: "changed", parts: Array<{type: "same" | "added" | "removed", text: string}>} | {kind: "checkboxAdded" | "checkboxRemoved", text: string}`. Blocks are paragraphs split on blank lines. A removed block followed by an added block whose word overlap is at least 50% becomes one `changed` block.
  - Cases:
    - identical → `blocks: []`, `hasTextChanges: false`, `unchangedCount` = paragraph count
    - "P1\n\nP2" → "P1\n\nP2\n\nP3" → `[{kind: "added", text: "P3"}]`, `unchangedCount` 2
    - "P1\n\nP2" → "P1" → `[{kind: "removed", text: "P2"}]`
    - "Data kept 30 days." → "Data kept 90 days." → one `changed` block with parts `same "Data kept "`, `removed "30"`, `added "90"`, `same " days."`
    - an unrelated paragraph replaced → separate `removed` then `added`, not `changed`
    - CRLF vs LF and trailing whitespace differences → no change
    - checkboxes `["A"]` → `["A", "B"]` → includes `{kind: "checkboxAdded", text: "B"}`; `["A"]` → `[]` → `checkboxRemoved`
    - empty previous string → every current paragraph `added`
  - Blast radius: none
  - Test skills: terreno-frontend-tests

- [x] **T3** — Add ConsentChangesPanel component with demo story
  - Depends on: T2
  - Files: ui/src/ConsentChangesPanel.tsx, ui/src/ConsentChangesPanel.test.tsx, ui/src/useConsentForms.ts, ui/src/index.tsx, demo/stories/ConsentChangesPanel.stories.tsx, demo/story-config/ConsentChangesPanel.config.tsx, demo/demoConfig.tsx, docs/reference/ui.md
  - Design: changes-panel.html (expanded, collapsed, text unchanged)
  - Criteria: `ConsentFormPublic.previousVersion` is typed. The panel renders the diff with color and with non-color cues (an "Added", "Removed", "Changed" or "New checkbox" label per block, strikethrough on removed text, and accessibility labels). It is exported, storied, and documented.
  - Seam: rendered component `ConsentChangesPanel`
  - Interface: `<ConsentChangesPanel currentContent: string; currentCheckboxes; previousVersion: NonNullable<ConsentFormPublic["previousVersion"]>; previousContent: string; currentVersion: number; locale: string; testID?: string />` (default testID `consent-form-changes-panel`). Literal strings, with `{verb}` = "agreed" or "declined" from `previousVersion.agreed`:
    - expanded heading (testID `consent-form-changes-heading`): "What changed since you last {verb}"
    - collapsed heading: "This form changed since you last {verb}"
    - subline (testID `consent-form-changes-subline`): "Version {n}, {verb} {date} → version {m}", date in Luxon `DATE_MED` with `locale`. Collapsed subline appends " · {c} changes" ("1 change" when c = 1), where c = number of blocks
    - toggle (testID `consent-form-changes-toggle`): "Hide changes" / "Show changes"
    - block testID `consent-form-changes-block-{i}`, label testID `consent-form-changes-block-{i}-label` with text "Added", "Removed", "Changed", "New checkbox", "Removed checkbox"
    - unchanged count (testID `consent-form-changes-unchanged`): "{k} sections unchanged" ("1 section unchanged"); hidden when k = 0
    - no changes at all (testID `consent-form-changes-none`): "The text of this form has not changed."; no toggle
    - block text is plain text: leading `#`, list markers (`- `, `* `, `1. `), and `**`/`_` emphasis markers are stripped before display
  - Cases:
    - added + removed + changed → three blocks with labels "Added", "Removed", "Changed". The changed block shows "30" struck and "90" inserted.
    - press toggle → blocks hidden, heading reads "This form changed since you last agreed", subline ends "· 3 changes", toggle reads "Show changes". Press again → blocks shown.
    - `agreed: false` → heading "What changed since you last declined", subline "Version 2, declined Mar 3, 2026 → version 3"
    - identical text, checkbox added → only a "New checkbox" block
    - identical text and checkboxes → `consent-form-changes-none` shown, no toggle
    - `respondedAt` "2026-03-03T12:00:00Z", locale `en-US` → subline contains "Mar 3, 2026"
    - added block "## 7. Arbitration" → block text "7. Arbitration" (no `#`)
  - Blast radius: none (new component; the type change is additive)
  - Test skills: terreno-frontend-tests

- [x] **T4** — Show the changes panel in ConsentFormScreen with a showChanges prop
  - Depends on: T3
  - Files: ui/src/ConsentFormScreen.tsx, ui/src/ConsentFormScreen.test.tsx, ui/src/ConsentNavigator.tsx, ui/src/ConsentNavigator.test.tsx, docs/reference/ui.md
  - Design: changes-panel.html (expanded default, no panel)
  - Criteria: the panel renders above the markdown, below the provisional notice, when `form.previousVersion` exists, `showChanges !== false`, and the previous content resolves for the locale the screen shows. Variables are applied to both texts before diffing. Scroll-to-bottom, checkboxes, and signature behave as before.
  - Seam: rendered `ConsentFormScreen` / `ConsentNavigator`
  - Interface: `ConsentFormScreen` prop `showChanges?: boolean` (default `true`). `ConsentNavigator` prop `showChanges?: boolean` passed through. The screen picks the current text as today (`content[locale] ?? content[defaultLocale]`, `ConsentFormScreen.tsx:86`) and notes which key it used. The previous text is `previousVersion.content[thatKey]`; when it is missing, there is no panel.
  - Cases:
    - form with `previousVersion` → `consent-form-changes-panel` present before the markdown
    - `showChanges={false}` → panel absent
    - no `previousVersion` → panel absent
    - locale `en-US`, current `{en: "B"}`, previous `{en: "A"}` → panel present (both fall back to `en`)
    - locale `es`, current `{en: "B", es: "B-es"}`, previous `{en: "A"}` → panel absent
    - `{{name}}` in both texts with `variables={{name: "Sam"}}` → no change reported for that paragraph
    - `requireScrollToBottom` with the panel shown → Agree stays disabled until scrolled (existing web scroll test pattern)
    - `ConsentNavigator showChanges={false}` → the screen it renders has no panel
  - Blast radius: every app using `ConsentNavigator` sees the panel by default when the server sends `previousVersion`. Existing ConsentFormScreen tests must pass unchanged.
  - Test skills: terreno-frontend-tests

- [x] **T5** — Prove the changes panel end to end and document it for users
  - Depends on: T1, T4
  - Files: docs/regression/ui-native.md, example-frontend/e2e/consentChanges.spec.ts, example-frontend/e2e/helpers/consentForms.ts, example-frontend/e2e/fixtures/testUsers.ts, scripts/ci/e2eAffected/shards.ts, .circleci/continue-config.yml, docs/user-guide/consents/review-changes.md, docs/user-guide/README.md
  - Criteria: E1 passes. The spec owns its own `suiteUser`, is in a shard and in CircleCI, and adds a `publishConsentForm(request, adminToken, id, {notify?})` helper. Page G1 meets the guide-entry bar, and `bun run check:user-guide` passes.
  - Seam: browser (Playwright, `./fixtures/test`)
  - Interface: testIDs from T3/T4
  - Cases:
    - agreed to v1 via `agreeToConsentForm`, admin publishes v2 with one paragraph changed, one added, one removed → after `loginAs`, the panel shows three blocks with labels Added, Removed, Changed
    - toggle hides and shows blocks
    - v1 agreed, v2 and v3 published → the subline names version 1 and version 3
    - agree → gate clears to the todos screen
  - Blast radius: shared e2e users (uses its own), shard lists
  - Test skills: terreno-frontend-tests

- [x] **T6** — Record a pending version event on every new consent version
  - Depends on: T1
  - Files: api/src/models/consentForm.ts, api/src/types/consentForm.ts, api/src/consentApp.ts, api/src/syncConsents.ts, api/src/consentApp.test.ts, api/src/syncConsents.test.ts, example-frontend/store/apiSdk.ts
  - Criteria: per the `versionEvent` and publish/sync contracts. The publish body is in OpenAPI and the SDK is regenerated (`cd example-frontend && bun run sdk`). Admin create of an active form sets `versionEvent` with `notify: false`. Existing documents are untouched.
  - Seam: `POST /consent-forms/:id/publish`, `POST /consent-forms`, exported `syncConsents`
  - Interface: see Contracts
  - Cases:
    - publish with no body → new doc `versionEvent` `{status: "pending", notify: false}`, `claimedAt` unset
    - publish `{notify: true}` → `notify: true`
    - publish `{notify: "yes"}` → 400. Publish `{foo: 1}` → 400. notAdmin publish → 403
    - the old version keeps no `versionEvent`
    - `syncConsents({terms: {..., notify: true}})` first run → v1 `{status: "pending", notify: true}`. Rerun with changed content and no `notify` → v2 `notify: false`. Rerun with only `notify` changed → `unchanged`, no new version
    - `dryRun` → no writes
    - admin `POST /consent-forms` `{active: true, ...}` → `versionEvent.status` pending. With `active: false` → no `versionEvent`
    - admin `POST /consent-forms` with a client-sent `versionEvent` → stripped (field is server-owned)
    - admin `GET /consent-forms/:id` returns `versionEvent` (read-only; hidden from the admin edit form)
  - Blast radius: T8 reads `versionEvent`. The admin form must not show it as editable, so check the admin config fields list and add it to the hidden fields if needed.
  - Test skills: terreno-backend-tests, mongoose-schema-safety

- [x] **T7** — Add listConsentAudience batched enumerator
  - Depends on: none
  - Files: api/src/consentAudience.ts, api/src/consentAudience.test.ts
  - Criteria: yields, in batches, every non-disabled, non-deleted user for whom `resolveConsentForms` includes the form and who has no own non-provisional response to this form's version. Each user carries their last own answer to any version of the slug.
  - Seam: exported async generator
  - Interface: `listConsentAudience({form, userModel, resolveConsentForms?, batchSize = 500}) → AsyncGenerator<ConsentAudienceUser[]>`. `userModel` is passed in (T8 supplies it). Reads users with a cursor sorted by `_id`. Logs counts only, never emails.
  - Cases:
    - 3 users, no resolver → one batch of 3, each `lastRespondedVersion: null`
    - batchSize 2 with 3 users → batches of 2 and 1
    - resolver `(user, forms) => user.admin ? [] : forms` → admin excluded
    - user agreed v1, form is v2 → included with `lastRespondedVersion: 1` and `lastRespondedAt` set
    - user already answered v2 → excluded. User with only a provisional v2 signature → included
    - `disabled: true` user → excluded
    - 0 users → yields nothing
  - Blast radius: none (read-only)
  - Test skills: terreno-backend-tests

- [x] **T8** — Dispatch version events to the hook and built-in notifications
  - Depends on: T6, T7
  - Files: api/src/consentVersionDispatch.ts, api/src/consentVersionDispatch.test.ts, api/src/consentApp.ts, api/src/consentApp.test.ts, api/src/index.ts, docs/explanation/consent-forms.md, docs/reference/api.md
  - Criteria: `ConsentApp` accepts `onConsentVersionPublished`, `notifications`, and `audienceBatchSize`. `register` gains the third `terrenoApp` parameter (today it takes `(app, openApi)`, `consentApp.ts:429`) and reads `terrenoApp.getUserModel()`, falling back to `mongoose.model("User")` as `consentStatus.ts:79` does. Active admin create triggers dispatch from `postCreate`, like publish. `claimedAt` is refreshed after every batch. A timer (`dispatchIntervalMs`, `unref`'d) runs the sweep; `0` disables it. `dispatchPendingConsentVersions()` is exported. Publish triggers dispatch in the background after the response. Register runs one sweep. A claim is atomic, so two concurrent dispatchers never run the same event. Errors in the hook or in either sender are logged and never fail publish.
  - Seam: exported `dispatchPendingConsentVersions({resolveConsentForms?, onConsentVersionPublished?, notifications?, audienceBatchSize?, userModel})` → `Promise<{dispatched: string[]; skipped: string[]}>` (form ids)
  - Interface: Contracts → `ConsentVersionPublishedEvent`. Built-in default message never contains the form title or text (titles can reveal treatment): `{subject: "A consent form was updated", text: "We've updated a consent form. Open the app to review what changed.", pushTitle: "Consent form updated", pushBody: "Open the app to review what changed."}`. `notifications.buildMessage(form)` overrides it. `sendMail` is called with `{to: user.email, subject, text}` only for users with an email. `sendPushToUser` is called with `{userId, title: pushTitle, body: pushBody, data: {consentFormId, version}}` (no slug: slugs can name treatment too).
  - Cases:
    - pending v2 with 3 owing users, batch 2 → hook called twice. Batch `{index: 0, isLast: false}` with 2 users, then `{index: 1, isLast: true}` with 1. `previousForm` is v1. Event ends `done` with `completedAt`
    - no audience → one call with `users: []`, `isLast: true`
    - event `eventId` equals `"<v2 _id>:2"` on every batch
    - `notify: false` + recording `sendMail`/`sendPushToUser` → hook called, neither sender called
    - `notify: true` + recording senders, 2 owing users (one without email) → `sendMail` called once with `{to, subject: "A consent form was updated", text}`; `sendPushToUser` called twice with `title: "Consent form updated"`; no call's strings or `data` contain the form title "Psychotherapy Consent" or slug "psychotherapy-consent"
    - `buildMessage` returns custom copy → senders receive it
    - `sendMail` rejects for user 1 → user 2 still gets mail, error logged with userId only (no email)
    - `notify: true`, `notifications` unset → hook only
    - pending v2 superseded by active v3 → v2 marked `done` without hook calls and listed in `skipped`. v3 is dispatched
    - two concurrent `dispatchPendingConsentVersions()` calls → hook called once per batch in total
    - `processing` with `claimedAt` 20 min ago → reclaimed. 5 min ago → left alone
    - after each batch, `claimedAt` is later than before (heartbeat)
    - with `dispatchIntervalMs: 50`, a stale `processing` event (claimedAt 20 min ago) is dispatched without a publish or restart (`expect.poll`)
    - `dispatchIntervalMs: 0` → no timer is created
    - admin `POST /consent-forms {active: true}` with an applicable user → hook called after the response (no restart)
    - hook throws on batch 0 → batch 1 still runs, an error is logged, status `done`
    - `POST /consent-forms/:id/publish {notify: true}` responds 200 before the hook resolves (the hook awaits a deferred promise and the test checks the response arrived first). After the promise settles, rows exist
    - `ConsentApp` registered after `syncConsents` created a pending v1 → the register sweep dispatches it
    - an existing form with no `versionEvent` → never dispatched
  - Blast radius: `ConsentForm.versionEvent` (T6 writes it, the admin read shows it); publish and admin-create responses must not wait on dispatch. No other collections are written.
  - Test skills: terreno-backend-tests

- [x] **T9** — Offer "Notify affected users" when an admin publishes a version
  - Depends on: T6
  - Files: admin-frontend/src/ConsentFormEditor.tsx, admin-frontend/src/ConsentFormEditor.test.tsx, docs/reference/admin-frontend.md, docs/user-guide/admin/publish-consent-version.md
  - Criteria: Publish opens a confirm modal with a "Notify affected users" checkbox, unchecked by default. Confirming posts `{notify: <checked>}`. Page G2 is written (T10 indexes it).
  - Seam: rendered `ConsentFormEditor` with mocked admin RPC
  - Interface: testIDs `consent-form-publish-modal`, `consent-form-publish-notify-checkbox`, the modal's primary button. Request `POST {route}/{id}/publish` with body `{notify: boolean}`.
  - Cases:
    - click Publish → modal visible, checkbox unchecked
    - confirm unchecked → body `{notify: false}`, toast "New version published"
    - check then confirm → body `{notify: true}`, toast "New version published. Affected users will be notified."
    - cancel → no request
    - RPC error → existing "Failed to publish consent form" toast
  - Blast radius: existing editor tests that click Publish need the modal step
  - Test skills: terreno-frontend-tests

- [x] **T10** — Wire consent notifications into the example backend and document them
  - Depends on: T5, T8, T9
  - Files: docs/regression/consents.md, example-frontend/e2e/adminConsentPublishNotify.spec.ts, example-frontend/e2e/helpers/consentForms.ts, scripts/ci/e2eAffected/shards.ts, .circleci/continue-config.yml, docs/user-guide/consents/review-changes.md, docs/user-guide/README.md, example-backend/src/server.ts, example-backend/src/consentDefinitions.ts, example-backend/src/consentNotifications.ts, example-backend/src/consentNotifications.test.ts, docs/how-to/notify-users-of-consent-changes.md, changelog/unreleased/consent-changes-notify.md
  - Criteria: the example registers `notifications: {sendMail: getCommsService().sendMail, sendPushToUser: getCommsService().sendPushToUser}` (console providers in dev) and an `onConsentVersionPublished` hook that returns early unless `event.notify`, then logs form slug, version, batch index, and user count (no emails). The how-to and the option's TSDoc say: the hook runs for every new version; check `event.notify` before contacting users. E2 passes. G3 updates the user page, and G2 is added to the index. The how-to shows both the hook (with a push-in-your-own-system example) and the built-in path, and states that batches can repeat. A `changelog/unreleased/consent-changes-notify.md` entry passes `bun run check:changelog`.
  - Seam: the example backend's ConsentApp config, exercised over HTTP
  - Interface: the exported `consentVersionPublished` hook in `consentNotifications.ts`
  - Cases:
    - seeded non-admin user agreed v1. Admin publishes `{notify: true}` with recording senders swapped in through the exported config factory → one mail to that user's email with subject "A consent form was updated" and one push. Nothing for the admin (the resolver excludes admins)
    - publish without notify → no sends, and the hook logs nothing (it gates on `notify`)
    - E2 browser flow (see E2E tests)
  - Blast radius: example startup (`syncConsents` before register). The register sweep must not notify, because the definitions omit `notify`.
  - Test skills: terreno-backend-tests

## Assumptions

- "Last responded" means the user's own latest answer, agreed or declined. Provisional
  signatures are someone else's and are excluded.
- The diff covers the form's text and its checkbox labels. Button text, title, and settings
  changes are not shown.
- Diffing happens on the client with `diff` (jsdiff), added through the root catalog. It is
  mature, and well past the 7-day dependency floor.
- Built-in delivery uses the injected `sendMail` / `sendPushToUser` (D3). Comms' own
  `beforeSend` hooks (including `notificationsBeforeSend`, if the app composes it) still apply
  to these sends.
- The default notification copy names no form and holds no form text, because a consent title
  can reveal treatment. Apps that want titles opt in with `buildMessage`.
- `versionEvent` on existing documents stays unset, so deploying never notifies anyone about
  old versions.
- An in-place PATCH of an active form's content does not create an event (see X3).

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q2 | Should a brand-new form (v1) emit the event, or only later versions? | Emit for v1 too, with `previousForm: null` | A v1 is new consent every user now owes | Later versions only: T6 skips `versionEvent` when no earlier version of the slug exists | T6, T8 |
| Q3 | Default `audienceBatchSize`? | 500 | It keeps memory flat and the number of hook calls modest | Any number; changes only T8 constants | T8 |
| Q4 | Should the panel diff checkbox labels as well as the text? | Yes | A new required checkbox is a material change | Text only: drop the checkbox kinds from T2/T3 | T2, T3 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Durable dispatch through `@terreno/jobs` (retry, per-batch idempotency key) | Dispatch is in-process with no retry | M | T8 |
| X2 | Show the same diff in the admin response viewer and the user's consent history | Admins may want to see what a user agreed to versus what they agreed to before | M | T2, T3 |
| X3 | Treat an admin PATCH that edits active content, or reactivates an old version (`active: true`), as a new version (or block it) | Today PATCH can silently change signed text, and reactivation emits no event | S | T6 |
| X4 | Reminder notifications for users who still owe a form after N days | Natural follow-on to push-out | M | T8 |
| X6 | Write `NotificationsApp` inbox rows as a third built-in channel | Considered during research; not in the chosen option | S | T8 |
| X5 | Per-user notification for users the resolver would include in future (new sign-ups) | Out of the publish moment | S | T7 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 | How should the consent screen show what changed? | Changes panel on top of the full form, collapsible, expanded by default | T3/T4 design; scroll-to-bottom keeps meaning "read the whole form" |
| D2 | Should notifications fire automatically on a new version? | Opt-in per publish (`publish {notify: true}`, definition `notify: true`) | T6 contract defaults `notify` to false; T9 checkbox unchecked by default |
| D3 | How much delivery should Terreno ship? | Hook plus built-in email/push via injected `sendMail` / `sendPushToUser` | T8 ships both |
| D4 | Which users should the hook receive? | Everyone the form applies to who hasn't answered this version, tagged with their last answered version, in batches | T7 audience rule |
| D5 | Does the hook fire on every new version, or only when `notify` is opted in? | Every version; `event.notify` carries the opt-in, built-in sends follow it | T8 as written; T10 example hook gates on `notify` |
| D6 | In-process dispatch with a sweep, or durable dispatch through `@terreno/jobs` now? | In-process + 60 s sweep + exported sweep for cron; jobs stays X1 | T8 as written; how-to covers Cloud Scheduler |

## Sign-off

Status: Complete (PR #1811)
Cut: 2 rounds, 22 findings: 20 fixed, 2 moved to questions (Q1, Q5), both answered at sign-off (D5, D6)
