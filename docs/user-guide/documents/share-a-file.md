---
title: Share a file with someone outside the app
area: documents
audience: user
platforms: [web]
questions:
  - How do I share a file with someone who has no account?
  - How do I copy a link to a file I uploaded?
  - How long does a shared link last?
screens: [example-frontend/app/(tabs)/documents.tsx]
added: secure-document-sharing
---

# Share a file with someone outside the app

## What it does

**Share** makes a private link to one of your files. The person you send it to opens the
link, confirms their email address with a code, and then downloads the file. They do not
need an account.

## How to use it

1. Open the **Documents** tab. Your files are listed.
2. On the file's row, tap **Share**.
3. Enter the **Recipient email**. The link only works for this address.
4. Pick **Link expires**: 1 day, 7 days, or 30 days. 7 days is the default.
5. Leave **Single download** on if the file should be downloaded once, or turn it off to
   allow more downloads.
6. Leave **Email the link** on to have the link sent to the recipient, or turn it off to
   send it yourself. Add a **Note** if you want the recipient to see a message after they
   enter the code.
7. Tap **Create link**, then tap **Copy**.

## Intended use

The link is shown only once, so copy it before you close the window. Check the email
address before you tap **Create link**: the code goes to the address you typed, so a
mistyped address can send your file to the wrong person.
