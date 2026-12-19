---
title: Sign or decline a PDF you were sent
area: documents
audience: user
platforms: [web]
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
3. Enter the code and select **Verify**.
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

## Intended use

Your code is valid for ten minutes and five tries. Signing from a phone works in the
browser. Native app signing is a later change.
