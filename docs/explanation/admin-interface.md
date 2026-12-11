# How admin interfaces are shaped

Prefer existing admin packages over a new dashboard. `@terreno/admin-backend`
exposes `/admin/config` plus per-model CRUD. `@terreno/admin-frontend` renders that
config as a sidebar, home dashboard, tables, and forms. `@terreno/admin-spa` is the
same UI served from the API origin.

Consumer screens are thin routes. They wrap `AdminProvider` + `AdminShellLayout` and
let `AdminHome`, `AdminScreenRouter`, `AdminModelTable`, and `AdminModelForm` do the
work. Hand-write a route only when the generic table/form cannot express the
workflow (consent publish, comms message detail, password-on-create).

## Two hosts

| Host | When to use | Route prefix (`routeBase`) | API prefix (`apiBase`) | Fetch auth |
| --- | --- | --- | --- | --- |
| Embedded (`example-frontend/app/admin`) | Admin lives inside the product Expo app | `"/admin"` | `"/admin"` | `getAuthHeaders` → Bearer, plus `apiOrigin` = `baseUrl` from `@terreno/syncdb/config` so admin requests do not hit the Expo origin |
| Standalone (`@terreno/admin-spa`) | Same-origin console served by `AdminSpaServeApp` | `""` (SPA root; mount is `/console`) | `"/admin"` | `credentials="same-origin"`; omit `getAuthHeaders` and `apiOrigin` |

`apiBase` is the HTTP path for `/config` and CRUD. `routeBase` is the Expo Router
prefix the sidebar concatenates onto `/{model.name}` and `/{screen.name}`. Mixing
them puts nav on the wrong URL. Embedded hosts must also set `apiOrigin` (the
backend origin, e.g. `http://localhost:4000`) on `AdminProvider`. Every admin
request (model CRUD and RPC) is a native `fetch` through that provider, which uses
the origin to prefix `/admin/config`, `/admin/users`, and `/rbac/roles`. Do not put the
origin in `apiBase` — that would rewrite in-app navigation.

## Screen kinds

| Kind | Source of truth | Frontend |
| --- | --- | --- |
| Model changelist / form | `modelRouter({admin: ...})` or plugin `adminContribution()` | `AdminScreenRouter` → `AdminModelTable` / `AdminModelForm` (list filters live on `DataTable`, not a side drawer) |
| Custom screen | `AdminApp.customScreens` or plugin `customScreens` (`name` + `displayName`, optional `group` and `adminAccess`) | Matching `AdminProvider.widgets.screens[name]`, or a dedicated Expo route |
| Frontend-only screen | `AdminProvider.screens` entry (component + `name`, `displayName`, optional `group`) | Same entry; no backend change. Visible to every `admin:access` user |
| Platform tool | Built-in (`scripts`, `roles`, `version`, `configuration`, audit log, feature flags, jobs) | Sidebar **Platform** section; visibility from `/admin/config.platformTools` (jobs is lifted from `customScreens`) |
| Home widget | `AdminApp.home.slots` IDs | `AdminProvider.widgets.home` (built-ins already registered) |

`GET /admin/config` is caller-specific. Models and custom screens without read
access are omitted. The sidebar must not invent links the config did not return.

## Navigation chrome

`AdminShell` (via `AdminShellLayout`) always owns the sidebar. Do not add a second
app-level nav inside admin.

Order in the rail:

1. **Home** → `{routeBase}/`, then **Organizations** for operators. These links have no header.
2. **One section per group.** Models with `admin.group` and custom screens with `group` share a section when their group names match. Screens come first, then models. Sections are sorted by name.
3. **Models**: models with no group. It sorts last among the groups. A fresh app with no models shows a gray "No models" line here.
4. **Screens**: custom screens with no `group`, from the backend and from `AdminProvider.screens`. It shows "No screens" when there are none.
5. **Platform**: Scripts (`/__scripts`), Migrations (`/__migrations` when
   `migrations.enabled`), Roles, Version, Audit Log, Feature Flags, Jobs, Configuration.

Every section header is a small uppercase label with a chevron, and its links are indented beneath it. Headers are never styled like links. Each header collapses its section. The collapsed set is stored on the device (`terreno-admin-sidebar-collapsed`), and new sections start open. The current page's link is highlighted.

Give every new model or screen a `group` named after the feature it belongs to, such as "Billing" or "AI Observability". Leave it out only for a one-off tool. A long ungrouped **Models** or **Screens** list is the clutter that groups prevent.

Audit log and Feature Flags are models, but the shell lifts them into Platform so
operators do not hunt for them among business collections. The Platform Audit Log
row is `AuditEvent` when `AuditApp` is registered. `isAuditLogModel` also matches
legacy `AdminAuditLog`, `audit-log`, and `audit-events` names. Jobs is a custom
screen (`name: "jobs"`); the shell lifts it the same way.

Below the desktop floor (1024pt) the rail becomes a hamburger drawer. The main column is a body-style
canvas (`neutral-050`, or `neutral-900` in dark mode so `surface.base` cards stand out).
The colorful teal rail has no dark palette, so dark mode always uses the clinical rail.
Host apps must give React Navigation a theme that follows the Terreno color scheme
(the example app uses `buildNavigationTheme` with a transparent background inside the
admin `Stack`); otherwise its default light screen containers cover the canvas. `AdminScreenPage` defaults to
`color="transparent"`, `maxWidth="100%"`, and `padding={0}` so cards sit on that canvas.

Every page except Home has the same chrome, `AdminScreenPage`: a title that matches the
sidebar label and a back arrow. Top-level pages (model tables, Scripts, Version, custom
screens) go back to Home. Detail pages (model forms, `/comms/:id`, job detail, org members)
go back to their parent list. The arrow uses `router.push(backHref)` rather than
`router.back()` because sidebar clicks do not always leave history on web. On phones the rail
is a drawer, and the back arrow is the visible way out.
Nested model stacks (`app/admin/[model]/_layout.tsx` and `admin-spa/app/[model]/_layout.tsx`)
set `headerShown: false` so Expo does not title the screen `index` or add a second back arrow.
Page components do not draw their own navigator arrows.

## Where code goes

| Concern | Location |
| --- | --- |
| Which models appear | `modelRouter` `admin` block, or plugin `adminContribution()` |
| Extra non-CRUD pages | `AdminApp.customScreens` + `widgets.screens` with the **same** `name`. Optional `group` places the screen in that sidebar group (see the rail order above). |
| A screen to show off quickly, with no backend change | One `AdminProvider.screens` entry (component, `name`, `displayName`, `group`) |
| Home dashboard composition | `AdminApp.home.slots` |
| Field widgets | `admin.fieldOverrides.widget` + `widgets.fields` |
| Expo files | `app/admin/_layout.tsx` (shell once) or per-route shell in admin-spa |
| Dedicated extra segments (`/comms/:id`) | Explicit Expo files so `[model]/[id]` does not treat them as generic forms |
| Data fetching | REST remains membership/search/sort/pagination. String `_id` models with `adminBroadcast` overlay TinyBase and write through syncdb when the host passes a window client + fetch auth. Every admin request goes through the `AdminProvider` host-bound fetch client: ObjectId/API-only CRUD (`useAdminModelApi`) and framework RPC alike. Terreno 58 removed the RTK `api` prop and `useAdminApi`. |

## Related

- [Build admin screens](../how-to/build-admin-screens.md)
- [Add a model to the admin](../how-to/admin-add-model.md)
- [Customize the admin home](../how-to/admin-custom-home.md)
- [Add a custom admin field widget](../how-to/admin-custom-widget.md)
- [Admin plugin frontend widgets](admin-plugin-frontend.md)
- [admin-frontend reference](../reference/admin-frontend.md)
- [admin-config reference](../reference/admin-config.md)
