---
category: Fixed
---

- `@terreno/api`: `GET /configuration/meta` reports the schema default of fields inside a nested
  section. The default was missing, so the admin Configuration screen filled an unset field with
  `false` or `""` and saved that over the default on the next save. In the example app, saving
  the form closed sign-up (`auth.signUpOpen`).
