---
category: Fixed
---

`ConsentFormEditor` and `ConsentResponseViewer` (`@terreno/admin-frontend`) take an optional `backHref` for the header back arrow. Hosts that list consent records somewhere other than `{routeBase}/consent-forms` and `{routeBase}/consent-responses` (for example under a generic `[modelName]` admin route) pass their list route, so the arrow no longer opens a route the host doesn't have. The default is unchanged.
