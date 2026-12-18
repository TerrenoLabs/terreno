# Build admin screens

Use this when adding or changing admin UI. Read [How admin interfaces are
shaped](../explanation/admin-interface.md) first.

## 1. Choose the screen kind

| Need | Do this |
| --- | --- |
| CRUD table + form for a Mongoose model | Add `admin` on `modelRouter`. Stop. No new Expo screen. |
| Dashboard tile on Home | Add a home widget ID to `AdminApp.home.slots` and register `widgets.home`. |
| Show off a new screen fast, with no backend change and no product nav | One `AdminProvider.screens` entry. See section 4a. |
| Operator tool that only some admins may open | Backend `customScreens` with `adminAccess` + `widgets.screens` with the same `name`. See section 4b. |
| Workflow the generic form cannot do | Dedicated Expo route (see consent and comms). Keep the model table for search. |

Adding a model: [Add a model to the admin](admin-add-model.md). Home tiles:
[Customize the admin home](admin-custom-home.md). Field editors:
[Add a custom admin field widget](admin-custom-widget.md).

## 2. Wrap the admin tree once

Embedded app (`example-frontend`):

```tsx
// app/admin/_layout.tsx
const syncConflicts = useConflicts();

<AdminProvider
  apiBase="/admin"
  apiOrigin={baseUrl}
  getAuthHeaders={getAdminAuthHeaders}
  routeBase="/admin"
  syncConflicts={syncConflicts}
  syncDb={adminSyncDb}
  screens={ADMIN_HOST_SCREENS}
  widgets={{screens: {"sync-lab": SyncLabScreen}}}
>
  <AdminShellLayout
    apiBase="/admin"
    configurationPath="/admin/configuration"
    rolesPath="/roles"
    routeBase="/admin"
    versionConfigPath="/version-config"
  >
    <Stack screenOptions={{headerShown: false, contentStyle: {flex: 1}}} />
  </AdminShellLayout>
</AdminProvider>
```

The nested `app/admin/[model]/_layout.tsx` stack sets `headerShown: false` too. Without that,
Expo titles the screen `index` and draws a second back arrow above `AdminScreenPage`.

Render this tree inside `SyncDbProvider client={adminSyncDb}`. If product screens
also sync the same collection, make `adminSyncDb` a dedicated client with a unique
store name and `windowCollections` set; do not mix admin rows into the owner/tenant
product store. Start that client after `canOpenAdminPage` succeeds, block the admin
shell until `start()` resolves, and call `stop()` when the admin layout unmounts.

Gate entry with `canOpenAdminPage` from `@terreno/syncdb/app` (`admin:access`). Do not
rely on `user.admin` alone when RBAC is on. Import `baseUrl` from `@terreno/syncdb/config`
and pass it as `apiOrigin` so admin RPC (`GET /admin/config`, `/rbac/roles`, …)
hits the API instead of the Expo web origin.

Standalone SPA (`admin-spa`): `routeBase=""`, `apiBase="/admin"`, `credentials="same-origin"`,
and `getAuthHeaders` that return `{}` so the cookie session is sent without a Bearer header.
Omit `apiOrigin`. Each route wraps `AdminShellLayout` because the root layout is only
providers. Model tables render **Create** once, in the table chrome
(`testID="admin-create-button"`), because admin Expo stacks use `headerShown: false`.
Model forms render **Save** / **Delete** in the form chrome
(`testID="admin-save-button"` / `admin-delete-button`) for the same reason.
The navigator header only receives the screen title.

## 3. Keep generic model routes generic

```
app/admin/
  _layout.tsx          # Provider + shell (embedded host)
  index.tsx            # <AdminHome />
  [model]/index.tsx    # <AdminScreenRouter name={model} />
  [model]/create.tsx   # <AdminModelForm mode="create" />
  [model]/[id].tsx     # <AdminModelForm />
```

`AdminScreenRouter` resolves the URL segment as: `__scripts` → script list,
`__migrations` → migrations status (when `GET /admin/config` has
`migrations.enabled`), matching model name → table, matching custom-screen
name → `widgets.screens[name]`, else not-found. Do not copy `AdminModelTable`
into a new file per model.

Create paths are `[model]/create`, not `new`.

## 4a. Add a frontend-only screen (one place)

This is the quickest way to put a screen in front of people. It needs no backend entry and no
product navigation change, and it works in an app whose only frontend is the admin. Add one entry
to `screens` on `AdminProvider`:

```tsx
// app/admin/_layout.tsx
import {type AdminHostScreen} from "@terreno/admin-frontend";
import {FeatureDemoScreen} from "@/components/FeatureDemoScreen";

const ADMIN_HOST_SCREENS: AdminHostScreen[] = [
  {
    component: FeatureDemoScreen,
    description: "Preview of the new scheduling flow",
    displayName: "Scheduling preview",
    group: "Scheduling",
    name: "scheduling-preview",
  },
];

<AdminProvider /* ...existing props */ screens={ADMIN_HOST_SCREENS}>
```

The screen opens at `/admin/scheduling-preview`, joins the **Scheduling** sidebar section, and
shows as a card on the home Screens widget. Keep `ADMIN_HOST_SCREENS` at module scope so it is
one stable array. The example app's **Developer tools → Admin feature map** is built this way
(`example-frontend/components/AdminFeatureMapScreen.tsx`).

Every user who can open the admin (`admin:access`) sees a frontend-only screen. The data it
loads is still protected by the API it calls.

## 4b. Add a backend-declared screen (per-screen access)

Use this when only some admins may see the screen. Backend (`name` is the URL segment and the
widget key):

```ts
new AdminApp({
  customScreens: [{
    adminAccess: {action: "syncLab", resource: "adminScreen"},
    description: "Stress-test the local-first sync layer",
    displayName: "SyncDB Load Lab",
    group: "Developer tools",
    name: "sync-lab",
  }],
});
```

Frontend: register only the component, `widgets.screens["sync-lab"]`, on `AdminProvider`. Do
not also list it in `screens`. `/admin/config` omits a screen the caller cannot open, and a
`screens` entry would put the link back. Built-in IDs (`comms`, `documents`, `ai-requests`,
`version-config`) are already in the registry. Do not re-map them.

## 4c. Make the screen look like every other admin page

The screen component receives `AdminScreenWidgetProps`. Wrap it in `AdminScreenPage`:

```tsx
import {AdminScreenPage, type AdminScreenWidgetProps} from "@terreno/admin-frontend";

export const OperationsScreen: React.FC<AdminScreenWidgetProps> = ({routeBase}) => (
  <AdminScreenPage backHref={routeBase} scroll title="Operations">
    {/* Cards and @terreno/ui components only */}
  </AdminScreenPage>
);
```

Rules every admin page follows:

1. **Title.** `title` matches the sidebar `displayName` exactly.
2. **Back arrow.** A top-level page goes back to Home (`backHref={routeBase}`). A detail page goes
   back to its parent list, for example `backHref={`${routeBase}/comms`}`.
3. **Canvas.** `AdminScreenPage` already sits on the admin canvas (`color="transparent"`,
   `maxWidth="100%"`, `padding={0}`). Put content in `Card`s so it reads in light and dark mode.
4. **No extra nav.** Do not draw tabs, a second sidebar, or links back to Home. The shell owns
   navigation.
5. **testIDs.** Give the root a testID: `{screen}-screen`, for example `admin-feature-map-screen`.
6. **Main action in the header.** Put the page's create (or add) action in the header row with
   `rightButton`, `rightButtonOnClick`, `rightButtonTestID`, and `rightButtonVariant="primary"`.
   Do not float a lone button above the content.

If the screen has extra URL segments (for example `/comms/:id`), add Expo files
for those paths. Otherwise `[model]/[id]` treats the id as a generic document.

## 5. Fetch data the admin way

- Every admin request goes through the `AdminProvider` fetch client. Admin
  components take no `api` prop.
- String-`_id` collections configured with `adminBroadcast` use windowed syncdb
  when the host passes `syncDb`.
- ObjectId and API-only models use fetch CRUD. Custom screens call
  `useAdminModelApi(routePath, modelName)` for list/read/create/update/delete.
- Bulk patch stays server-side at `{routePath}/bulk-patch` for every model.
- Custom admin RPC uses `useAdminRpc` + `useAdminRpcQuery` / `useAdminRpcMutation`.
  Do not add axios or a second request client.

## 6. Sidebar and grouping

Do not add sidebar links in app code. The shell builds the rail from `/admin/config` plus
`AdminProvider.screens`:

| You want the link in | Set |
| --- | --- |
| A feature section, such as "Billing" | `group: "Billing"` on the screen, or `admin.group` on the model. Screens and models with the same group share one section, screens first. |
| **Models** (no group) | Nothing. Use this only for a one-off model. |
| **Screens** (no group) | Nothing. Use this only for a one-off tool. |
| **Platform** | Nothing to set. It holds built-ins only: scripts, migrations, roles, version, audit log, feature flags, jobs, configuration. |

Name groups after the feature, not after the kind of thing ("AI Observability", not "AI screens").
Reuse an existing group name exactly. A one-letter difference makes a second section.

Every section collapses from its header, and the choice is remembered on the device. Pass
`configurationPath`, `rolesPath`, and `versionConfigPath` into `AdminShellLayout` so those
Platform links have destinations.

## 7. An admin-only app

The prebuilt `@terreno/admin-spa` cannot take your own screens. To ship an app that is only the
admin, with your custom screens, make an Expo app whose root layout is the admin:

1. Mount the providers (`SyncDbProvider`, `AdminProvider` with `screens`, `AdminShellLayout`) in
   `app/_layout.tsx` with `routeBase=""` and `apiBase="/admin"`.
2. Add the generic routes at the root: `app/index.tsx` (`AdminHome`), `app/[model]/index.tsx`
   (`AdminScreenRouter`), `app/[model]/create.tsx`, and `app/[model]/[id].tsx`.
3. Add a login route, and gate the shell with `canOpenAdminPage`.

Every frontend-only screen is then one `screens` entry. `admin-spa/app/` is the reference
layout for these routes.

## 8. Verify

Log in as an admin (`admin@example.com` / `testpassword123` in the example). Open
`/admin` (or `/console` for the SPA). Confirm:

1. Home loads with the expected widgets.
2. The new model or screen is in the correct sidebar section, and its page title matches the
   link.
3. The back arrow goes to Home (top-level) or the parent list (detail).
4. Table → create → edit round-trips, or the custom screen's primary action works.
5. A user without `admin:access` cannot open the page.

Follow `verify-ui-changes`. Save evidence under `/opt/cursor/artifacts/`.
