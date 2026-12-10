---
title: See what changed in a consent form
area: consents
audience: user
platforms: [web, ios, android]
questions:
  - What changed in the consent form I already agreed to?
  - Why am I being asked to agree to a form again?
  - How do I hide the list of changes on a consent form?
screens: ["example-frontend/app/consent-sign/[userId].tsx"]
added: consent-changes-notify
---

# See what changed in a consent form

## What it does

When a form you already answered is updated, the app asks you again. Above the form it
shows **What changed since you last agreed**, so you can read only what is new.

## How to use it

1. Open the app. If a form you answered earlier was updated, it opens before Todos.
2. Read the box at the top. It names the version you last answered and the new version.
   Each change is labeled **Added**, **Removed**, or **Changed**. Old words in a changed
   paragraph are struck through.
3. Tap **Hide changes** to collapse the list, or **Show changes** to open it again.
4. Scroll through the full form below, then tap **Agree**.

If the box says **The text of this form has not changed.**, only the form's settings were
updated.

## Updates by email or push

You may get an email or push saying a consent form was updated. It does not name the form.
Open the app to see what changed.

## Intended use

The box is a reading aid. The full form below it is what you agree to. If you skipped
several versions, the box compares against the last version you answered.

## Related

- [Sign in](../account/sign-in.md)
