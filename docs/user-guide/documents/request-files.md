---
title: Ask someone to send you files
area: documents
audience: user
platforms: [web, ios, android]
questions:
  - How do I let someone upload files to me?
  - How do I request documents from a family member?
  - How many files can someone send me?
  - Can someone send me a photo from their phone?
  - How big can a requested file be?
screens: [example-frontend/app/(tabs)/documents.tsx]
added: secure-document-sharing
---

# Ask someone to send you files

## What it does

**Request files** makes a private upload link. The person you send it to confirms their
email address with a code and then uploads files straight into your **Documents**. They do
not need an account.

## How to use it

1. Open the **Documents** tab. **Files** is selected at the top.
2. Tap **Request files** at the top of the list.
3. Enter **From (email)**. The link only works for this address.
4. Pick **Link expires**: 1 day, 7 days, or 30 days. 7 days is the default.
5. Set **Most files**, from 1 to 20. The default is 10.
6. Leave **Email the link** on to have the link sent for you, or turn it off to send it
   yourself. Add a **Note** if you want the sender to see a message after they enter the
   code.
7. Tap **Create link**, then tap **Copy**.

## What the sender sees

After they enter the code, the sender taps **Choose file** and picks **Photo Library**,
**Take Photo**, or **Document**. On a phone, **Take Photo** opens the camera. The page
shows how large each file can be, such as **Up to 25 MB per file**. A file over that limit
is marked **This file is too large** and is not sent. Photos are shrunk before they upload,
and their location and camera details are removed before they reach your **Documents**.
HEIC photos picked on a phone arrive as JPEG; a HEIC file the browser cannot convert is
refused with "HEIC photos are not supported. Upload a JPEG or PNG."

## Intended use

The link is shown only once, so copy it before you close the window. Check the email
address before you tap **Create link**: the code goes to the address you typed.
