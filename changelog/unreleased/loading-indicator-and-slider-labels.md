---
category: Fixed
---

Every `@terreno/ui` loading indicator (`Spinner`, `Body`, `IconButton`, `Banner`, `SocialLoginButton`, `EmojiSelector`, `AccountSecurityScreen`, and the login `OutlinePill`) now has the accessible name "Loading", so axe no longer reports `aria-progressbar-name` on web. `Slider` now takes its `title` as its accessible name and passes `aria-valuemin`, `aria-valuemax`, and `aria-valuenow`, fixing axe `aria-input-field-name` (for titled sliders) and `aria-required-attr`.
