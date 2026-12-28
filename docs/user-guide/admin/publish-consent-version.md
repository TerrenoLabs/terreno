---
title: Publish a new consent version
area: admin
audience: admin
platforms: [web, ios, android]
questions:
  - How do I publish a new version of a consent form?
  - How do I tell users a consent form changed?
  - What does "Notify affected users" do?
screens:
  - "admin-frontend/src/ConsentFormEditor.tsx"
added: consent-changes-notify
---

# Publish a new consent version

## What it does

Publishing creates a new version of a consent form. Users who answered an earlier version
are asked to review and answer the new one. You can also choose to notify them.

## How to use it

1. Open the admin panel, choose **Consent Forms**, and open the form.
2. Tap **Publish New Version**.
3. Leave **Notify affected users** unchecked to publish quietly, or check it to notify.
4. Tap **Publish**. **New version published** confirms it. With the box checked, the message
   adds **Affected users will be notified.**

Tap **Cancel** to close the dialog without publishing.

## Intended use

The box is unchecked every time the dialog opens, so notifying is always a deliberate choice.
Users who need to answer the new version are those the form applies to who have not answered
it yet. Notification messages do not include the form's title or text. If the app has no
notification delivery set up, publishing still works and nobody is contacted.

## Related

- [Browse and edit records in the admin panel](manage-records.md)
