---
title: Sign or decline a PDF you were sent
area: documents
audience: user
platforms: [web, ios, android]
questions:
  - How do I sign a document someone emailed me?
  - What do I do if my signing link expired?
  - How do I decline to sign?
  - How do I get the signed copy?
screens: [example-frontend/app/sign/index.tsx]
added: arbitrary-signing
---

# Sign or decline a PDF you were sent

## What it does

You get an email with a signing link. You do not need an account. The link opens the
document, you confirm it is you with a code, add your marks and finish.

## How to use it

1. Open the link in your email.
2. Select **Email me a code**. A six-digit code arrives at the same address.
3. Enter the code and select **Verify**. The document opens with your spots marked on its
   pages. If it says the document could not be loaded, select **Try again**.
4. For each spot, type or draw your signature, or enter the date or text asked for. The page
   previews exactly what will be stamped. Select **Clear** to redo a spot.
5. Tick the disclosure, then select **Finish signing**. Every spot needs a mark first.
6. When everyone has signed, select **Download final copy**. Until then you see that your
   signature is recorded and the final copy will be emailed.

If your link or session expired, select **Email me a new link**. If the request is still
open, a fresh link goes to the address it was sent to. The page gives the same answer either
way. Open the new link and verify again with a new code.

To decline, select **Decline to sign**, then **Decline and close the request**. This closes
the request for everyone and cannot be undone. Ask the sender for a new request if you
change your mind.

### Sign in the iOS or Android app

Open the link in your email on your phone. If the app is installed, it opens on the document;
the steps above are the same. A link works once. If you closed the app or the session expired,
the old link shows **This link has expired**: select **Email me a new link**, open the new
email on your phone and verify with a new code.

Select **+** or **−** above the pages to zoom in or out. To draw your signature, select
**Draw** and sign with your finger.

When everyone has signed, select **Share signed copy** to send the PDF to Files, Mail or another
app through the share sheet. The app removes its temporary copy as soon as you close the sheet.

## Intended use

Your code is valid for ten minutes and five tries. On iOS and Android the link opens the app
when it is installed, and the browser otherwise. The app keeps you signed in for fifteen
minutes and forgets it when you close the app. After that, select **Email me a new link** and
verify again from the new email.
