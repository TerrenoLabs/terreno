---
title: See who opened your links, and revoke them
area: documents
audience: user
platforms: [web]
questions:
  - How do I see whether someone opened my shared link?
  - How do I stop a link from working?
  - What do Active, Used, Locked, Expired and Revoked mean?
screens: [example-frontend/app/(tabs)/documents.tsx]
added: secure-document-sharing
---

# See who opened your links, and revoke them

## What it does

The **Links** view lists every link you made with **Share** or **Request files**. Each
row shows the file (or **Request**), the recipient, a status, when the link expires, and how
many downloads or files it has used. Open a row to see its activity and to revoke it.

## How to use it

1. Open the **Documents** tab and tap **Links**.
2. Read the **Status** of each link:
   - **Active**: the link works.
   - **Used**: every download or file the link allows has been used.
   - **Expired**: the link ran past its expiry date.
   - **Locked**: too many wrong codes were entered, so the link stopped working.
   - **Revoked**: you turned the link off.
3. Tap a row to see its activity: **Opened**, **Code sent**, **Verified**, **Downloaded**,
   **File received**, **Revoked**, **Refused** and **Locked**, each with the time and the
   IP address it came from.
4. To stop a link, tap **Revoke**, then tap **Revoke link** to confirm.

## Intended use

Revoke a link as soon as you notice it went to the wrong address. A revoked link cannot be
turned back on; make a new link instead. **Opened** can come from an email scanner rather
than the recipient, so check **Downloaded** to know whether the file was taken.
