---
category: Changed
---

The built-in plugin routes (consent, orgs, notifications, RBAC, audit queue, configuration,
version check, browser logs, account security, auth recovery, webhooks) are declared with
`defineRoutes` and mounted through the fetch core, with unchanged paths and bodies.
`WebhooksApp.fetchRoutes` and `VersionCheckPlugin.fetchRoutes` serve through `toFetch`; webhook
signature checks read the unparsed body (`rawBody: true` on a route spec, `ctx.rawBody`).
`defineRoutes` specs also accept `unwrapResponse`.
`toFetch(app)` builds an unbuilt app and serves every built-in plugin, auth recovery, and the
dev browser-logs route, including the consent form and response routes and the org member
security routes. `defineRoutes` specs accept `omitRequestId`, which covers error bodies too. `addAuthRoutes` returns the
auth recovery route table.
