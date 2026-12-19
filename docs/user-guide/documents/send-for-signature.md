---
title: Send a PDF for signature and track it
area: documents
audience: user
platforms: [web]
questions:
  - How do I send a PDF for signature?
  - How do I see who has signed?
  - How do I resend a signing email?
  - How do I cancel a signature request?
  - How do I get the signed copy and the evidence?
screens: [example-frontend/components/SigningSection.tsx, example-frontend/components/SigningTrack.tsx]
added: arbitrary-signing
---

# Send a PDF for signature and track it

## What it does

You upload a PDF, add recipients and mark where each one signs. Each recipient gets an
email link and does not need an account. You follow the request until everyone has signed,
then download the signed copy.

## How to use it

1. Open the **Documents** tab on the web and select **Signing** at the top. Select
   **Upload PDF** and choose the file.
2. Select **Add recipient** and enter a name and email for each person.
3. Place a field for each spot a recipient must fill in.
4. Select **Save draft** to come back later, or **Review and send**. To finish a draft
   later, select **Resume** on its row.
5. Check the summary, then select **Send for signature**. Select **Keep editing** to go back.
6. To track it, select **Open** on the sent request. You see its **Status** and each recipient's
   name with **Signed** or **Pending** beside it.
7. To resend an email, select **Resend** next to a recipient who has not signed. They get a
   fresh signing link.
   If an invitation email could not be delivered, **Invitation email failed** appears next to
   that recipient; select **Resend** to try again. While the final copy is retried after a
   delay, the request shows that it is being retried.
8. To cancel, select **Void request**, then **Confirm void**. Select **Keep request** to
   leave it open.
9. When the request is completed, select **Download signed PDF**, **Download receipt** (who
   signed and when) or **Export evidence** (a file that proves the signing later).

## Intended use

A PDF can be at most 20 MiB. Resend and void work only while the request is open. A voided
request cannot be reopened and recipients can no longer sign it; send a new request if you
still need signatures.
