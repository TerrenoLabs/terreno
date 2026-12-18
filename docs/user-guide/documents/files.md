---
title: Store and organize files
area: documents
audience: user
platforms: [web, ios, android]
questions:
  - How do I upload a file?
  - How do I upload a photo from my phone?
  - How big can an uploaded file be?
  - How do I create a folder?
  - How do I download or delete a file?
  - Where can I see the consent forms I agreed to?
screens: [example-frontend/app/(tabs)/documents.tsx]
added: user-guide-backfill
---

# Store and organize files

## What it does

The **Documents** tab holds your files in folders. Its **Consents** section lists the
consent forms you have agreed to.

## How to use it

1. Open the **Documents** tab. **Files** is selected at the top.
2. To add a file, tap the upload (paperclip) button and choose **Photo Library**, **Take
   Photo**, or **Document**.
3. To make a folder, tap **New folder**, enter a **Folder Name**, and tap **Create**.
4. Tap a folder to open it.
5. To remove a file, tap **Delete** on its row. On the web, tap **Download** on a file's
   row to save a copy.

To send a file to someone without an account, tap **Share** on its row. To ask someone for
files, tap **Request files**. What people send you arrives in the **requests** folder. Follow
each link in **Links**.

To review the consent forms you signed, tap **Consents** at the top.

## Intended use

Photos are shrunk to at most 2560 pixels on their longest side before they upload, and
their location and camera details are removed. Each file can be up to 25 MB unless your
administrator set a different limit; a larger file shows **File too large**. iPhone HEIC
photos picked on the phone are converted to JPEG. A HEIC file that is not converted, such as
one picked in a desktop browser that cannot open HEIC, is refused with "HEIC photos are not
supported. Upload a JPEG or PNG."

Use **Files** for your own documents. The upload button only shows when uploads are turned
on for your account, and **Download** is available on the web. Deleting a file removes it
for good.
