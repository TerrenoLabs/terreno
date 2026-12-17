---
title: Open a file someone shared with you
area: documents
audience: user
platforms: [web]
questions:
  - How do I open a link someone sent me?
  - Why do I need a code to download a file?
  - Why does the link say it was used, expired, revoked or locked?
  - How do I send files someone asked me for?
screens:
  - "example-frontend/app/share/[token].tsx"
  - "example-frontend/app/upload/[token].tsx"
added: secure-document-sharing
---

# Open a file someone shared with you

## What it does

A shared link opens the **Shared document** page. You do not need an account. You confirm
your email address with a code, then download the file.

## How to use it

1. Open the link you were sent.
2. Enter your email address and press **Send code**. Use the address the link was sent to.
3. Open the email with your code. It expires in 10 minutes. Enter it and press **Verify**.
4. Check the file's name, size, sender, note, expiry and downloads left, then press
   **Download**.

## Intended use

- The page says "If that address matches, we sent a code" for every address, so it never
  shows who the link is for. If no email arrives, check the address and your spam folder.
- A wrong code shows "That code didn't work". Too many wrong codes lock the link.
- A link may allow only one download. After you download, opening it again says it was used.
- Expired, turned-off (revoked), used and locked links show a message and no form. Ask the
  sender for a new link.
- A request link opens the **Send files** page instead. Verify your email the same way, read
  the sender's note and how many more files you can send, then press **Choose file**. Each
  file is listed as **Sent** or with why it failed, such as "This file is too large". A failed
  file does not count against your limit. When you are done the page says "This request is
  complete".
