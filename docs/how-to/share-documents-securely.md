# Share documents securely

Turn on share and request links for the Documents browser. Time: about 15 minutes in an app that already has `DocumentStorageApp`. Background: [Secure document sharing](../explanation/secure-document-sharing.md).

## Before you start

- `DocumentStorageApp` with `access: "authenticated"` (links are confined to each user's `users/<id>/` folder).
- `AuditApp` registered. Sharing writes audit rows and refuses to run when they cannot be written.
- A way to send mail, for example `CommsApp` from `@terreno/comms`.
- In a HIPAA app, `AuditApp` with no `retentionDays`, or `retentionDays` of at least 2190.

## 1. Add the options

```typescript
import {AuditApp, TerrenoApp} from "@terreno/api";
import {DocumentStorageApp} from "@terreno/admin-backend";

new TerrenoApp({userModel: User})
  .register(
    new DocumentStorageApp({
      access: "authenticated",
      basePath: "/documents",
      sharing: {
        appBaseUrl: process.env.APP_BASE_URL ?? "",
        appName: "My App",
        codeSecret: process.env.DOCUMENT_LINK_SECRET ?? "",
        sendMail: async (mail) => {
          const result = await getCommsService().sendMail(mail, {sensitive: true});
          if (!result.accepted) {
            throw new Error("Mail was not accepted");
          }
        },
      },
    })
  )
  .register(new AuditApp());
```

`appBaseUrl` and `codeSecret` are required; the constructor throws without them. Use a long random `codeSecret` and keep it out of source control. Changing it invalidates codes in flight, nothing else.

`sendMail` must throw when the mail is not accepted. A failed link email does not undo the link: the owner still gets the URL and a warning.

## 2. Regenerate the SDK

The new routes are modelRouter actions on `/document-links`. In the frontend run `bun run sdk`.

## 3. Add the recipient screens

Recipients are not signed in. Mount the **Shared document** screen at `/share/[token]` and the upload screen at `/upload/[token]`, and let both through your sign-in redirect. The example app does this in `example-frontend/app/_layout.tsx`. `DocumentStorageBrowser` shows **Share** and **Request files** when you pass `allowSharing` (leave it off when the backend has no `sharing`), and the **Links** view is `DocumentLinksList`; it needs an `AdminProvider` like the rest of Documents.

## 4. Check it

1. Sign in, open **Documents**, upload a PDF, press **Share**, enter your own address and press **Create link**.
2. Open the emailed link in a private window, enter the address, then the code from the second email.
3. Press **Download**. In **Documents → Links** the link shows one **Downloaded** row and is now **used**.

Without a mail provider, use the dev outbox in the example backend (`example-backend/src/api/commsDev.ts`).

## Options you will tune

| Need | Option |
| --- | --- |
| Only some users may create links | `sharing.canShare(req)`; false answers 403 |
| Stricter or looser recipient limits | `sharing.accessRateLimit: {max, windowMs}` |
| Your own email wording | `sharing.templates` (`shareLink`, `requestLink`, `code`) |
| Trust the real client IP | `trustProxy: 1` on Cloud Run, so the per-IP budget is per person |

Full list: [Document links](../reference/admin-backend.md#document-links).

Template values such as `senderName` come from the sharer's account and reach your template unescaped. A template that builds `html` must HTML-escape every value it inserts; the default templates send plain text only.

## Troubleshooting

- **503 on create or download:** the audit row could not be written. Register `AuditApp` and check Mongo.
- **Link page says it is not found:** `appBaseUrl` does not match the web origin, or the token was cut by a mail client.
- **Recipient never gets a code:** the address differs from the link's. The page answers the same either way.
- **429:** the per-IP budget. Raise `accessRateLimit` only if many recipients share an office address.
