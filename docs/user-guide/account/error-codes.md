---
title: Error codes
area: account
audience: user
platforms: [web, ios, android]
questions:
  - What does the code under an error message mean?
  - What should I send support when something fails?
screens: [example-frontend/store/errorToast.ts]
added: one-shot-functions
---

# Error codes

## What it does

When a request fails, a red message appears at the bottom of the screen. Under the message is a
short line such as `permission-denied-owner · 3f2a9c1e-…`: the error code, then a request id.

## How to use it

1. Read the message. It says what went wrong.
2. If you need help, copy the whole line under the message, code and id.
3. Send it to support. The id lets them find your exact request.

## Intended use

The code names the kind of problem; the id points to one request. Neither contains your
personal data, so it is safe to share.
