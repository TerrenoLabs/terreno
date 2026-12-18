# @terreno/admin-backend

Backend plugin that auto-generates admin CRUD endpoints for Mongoose models. Works with `@terreno/admin-frontend` to provide a complete admin panel solution.

Screens, sidebar, and host wiring: [How admin interfaces are shaped](../explanation/admin-interface.md)
and [Build admin screens](../how-to/build-admin-screens.md).

## Quick Start

``````typescript
import {AdminApp} from "@terreno/admin-backend";
import {User, Todo} from "./models";

const admin = new AdminApp({
  basePath: "/admin",
  models: [
    {
      model: User,
      routePath: "/users",
      displayName: "Users",
      listFields: ["email", "name", "admin"],
      defaultSort: "-created",
    },
    {
      model: Todo,
      routePath: "/todos",
      displayName: "Todos",
      listFields: ["title", "completed", "ownerId"],
    },
  ],
});

admin.register(app);
``````

This creates:
- `GET /admin/config` — Model metadata endpoint (`migrations.enabled` when `AdminApp` is given `migrations.dir`)
- `GET /admin/migrations/status` (`admin:access`) and `POST /admin/migrations/run?wetRun=` (`admin:runScripts`) as `modelRouter` collection actions when `migrations.dir` is set. CRUD on `/admin/migrations` is disabled (405), action permission denials are 405, and responses use `{data: ...}`. Both operations are documented under the `adminMigrations` OpenAPI tag.
- Poll/cancel those tasks at `GET`/`DELETE /admin/scripts/tasks/:id`
- Pass `migrations: {dir: "./migrations"}` on `AdminApp`
- Standard CRUD routes for each model at `{basePath}{routePath}`
- All routes protected with `Permissions.IsAdmin`, or fine-grained RBAC when `accessControl` is set

## AdminApp Options

``````typescript
interface AdminOptions {
  models?: AdminModelConfig[];
  basePath?: string;  // Default: "/admin"
  organizations?: boolean; // Default: false
}

interface AdminModelConfig {
  model: Model<any>;
  routePath: string;      // e.g., "/users"
  displayName: string;    // e.g., "Users"
  listFields: string[];   // Fields shown in table
  defaultSort?: string;   // Default: "-created"
}
``````

## Organization scoping

Organization-aware admin CRUD is opt-in so existing single-tenant apps remain
unchanged. Enable organizations in both access and admin wiring:

``````typescript
const access = createAccess({
  connection: mongoose.connection,
  organizations: true,
  statements,
  userModel: User,
});

new AdminApp({
  accessControl: access,
  organizations: true,
});
``````

When enabled, models whose schema contains `organizationId`:

- require organization context through `X-Organization-Id` (single-org
  `org-admin` callers may use context inference);
- AND `organizationId` into list and search queries;
- deny read, update, delete, and bulk update for records outside the current org;
- overwrite client-provided `organizationId` on create with the current org.

Models without `organizationId` and every admin app that omits `organizations`
keep their existing behavior. Organization directory, settings, and membership
requests use the shared `OrgsApp` routes mounted by
`TerrenoApp({organizations: true, accessControl: access})`.

## Generated Routes

For each model, creates standard modelRouter CRUD endpoints plus admin membership helpers:

- `GET {basePath}{routePath}` — List (paginated, sortable). Query params: `page`, `limit`, `sort`, `q` (partial search across string `searchFields`), plus `queryFields` from list/filter metadata. Envelope: `{data, limit, more, page, total}` (`page` is the raw query string when provided)
- `GET {basePath}{routePath}/search?q=` — Typeahead search. Envelope: `{data}` (limit 20; empty `q` returns `{data: []}`)
- `POST {basePath}{routePath}/bulk-patch` — Body `{ids: string[], patch: object}`. Success body `{updated}` plus `failures` when any id fails. Ids must pass `mongoose.isValidObjectId` (hex String `_id` values work; arbitrary UUID-like strings are rejected as `"Invalid id"`)
- `POST {basePath}{routePath}` — Create
- `GET {basePath}{routePath}/:id` — Read
- `PATCH {basePath}{routePath}/:id` — Update
- `DELETE {basePath}{routePath}/:id` — Delete

## Scripts

`POST {basePath}/scripts/:name/run` creates a `BackgroundTask` and returns `{taskId}`. Poll
`GET {basePath}/scripts/tasks/:id`. Cancel `DELETE {basePath}/scripts/tasks/:id`.

When `JobsApp` is already registered, the run is enqueued as job `admin/script` (see
[Durable background jobs](../how-to/background-jobs.md#admin-scripts)). Call
`defineAdminScriptJob` on the worker process with the same script list. The CLI
(`runScriptCli`) does not enqueue.

## MCP screens

`mcpAdminModels(options?)` returns model configs for an MCP server's admin screens, in the `MCP` sidebar group:

| Route | Model | Allowed | Notes |
| --- | --- | --- | --- |
| `/mcp-service-tokens` | `McpServiceToken` | list, read, delete | Delete sets `revokedAt` |
| `/mcp-oauth-clients` | `McpOAuthClient` | list, read, delete | Delete removes the registration and revokes every token issued to it |
| `/mcp-oauth-connections` | `McpOAuthToken` | list, read, delete | One row per token pair; delete revokes the whole family (connection) and keeps the rows |
| `/mcp-request-log` | `McpRequestLog` | list, read | Needs `mcpRequestLog` on `TerrenoApp` |
| `/mcp-tools` | `McpToolSetting` | list, read, update | Only `enabled` is writable. Needs `mcpToolSettings` on `TerrenoApp` |

Options: `group` (default `"MCP"`); `requestLog: true` and `toolSettings: true` add those screens. Both default to `false`; set them to match `TerrenoApp`'s `mcpRequestLog` and `mcpToolSettings`. Hash fields are hidden. Each config sets `adminAccess.resource`; with `accessControl`, spread `mcpAdminStatements` into your `createAccess({statements})`.

`mcpAdminScripts()` adds `mcp-sign-out-everywhere` (`--user <id or email>`), which revokes every OAuth connection and service token the user holds. A dry run reports the counts. Email lookup uses the model registered as `User`.

```typescript
new AdminApp({
  models: [...appModels, ...mcpAdminModels({requestLog: true, toolSettings: true})],
  scripts: [...appScripts, ...mcpAdminScripts()],
});
```

## Config Endpoint

`GET {basePath}/config` returns metadata for all registered models:

``````typescript
{
  models: [
    {
      name: "User",
      routePath: "/admin/users",
      displayName: "Users",
      listFields: ["email", "name", "admin"],
      defaultSort: "-created",
      fields: {
        email: {
          type: "string",
          required: true,
          description: "User email address"
        },
        admin: {
          type: "boolean",
          required: false,
          default: false
        }
      },
      adminBroadcast: false
    }
  ]
}
``````

Field metadata includes:
- `type` — Field type (string, number, boolean, date, objectid, array, etc.)
- `required` — Whether field is required
- `description` — From schema (ensure all fields have descriptions!)
- `enum` — Enum values if applicable
- `default` — Default value
- `ref` / `itemRef` — Referenced admin config `name` for ObjectId refs. Framework
  compiled names such as `TerrenoOrganization` are returned as their stable public
  admin names (`Organization`) so frontend reference pickers resolve the matching model.
- `adminBroadcast` — Always present. `true` when the app `modelRouter` `sync` config set
  `adminBroadcast`, except organization-scoped models (forced to `false`)
- `organizationScoped` — `true` when `AdminApp({organizations: true})` manages a model with
  an `organizationId` path, except `AuditEvent` (platform log; rows may omit the field)
- `syncCollection` — Sync collection tag (app `routePath` without a leading slash, e.g. `todos`) when `adminBroadcast` is true; omitted otherwise

Field metadata is built from `describeModel()` via `modelDescriptionToAdminFields()` — not from a second OpenAPI property walk. Widget overrides (`fieldOverrides`) remain admin-backend configuration.

## Permissions

`admin:access` is the only permission that opens the admin page. `GET /admin/config` returns 403
without it. Script, configuration, RBAC, and per-model permissions never grant entry on their own.

Without `accessControl`, that same page gate uses `Permissions.IsAdmin` (`user.admin`).

`AdminApp.register` also installs each model's list/read permissions and `queryFilter` on
the sync admin window (`registerAdminBroadcastScope`). `GET /sync/entities` and
`{collection}|admin` deltas then use that contract, not product `IsOwner`. Organization-scoped
models are excluded because the current sync window protocol does not carry the selected
organization context; they stay on REST so `X-Organization-Id` and `OrgQueryFilter` cannot be
bypassed.

For writes, AdminApp registers an admin-window mutation scope (`registerAdminWindowMutationScope`).
Sync clients listed in `createSyncDb({windowCollections})` tag outbox rows with
`mutationMode: "adminWindow"`. The server does not trust the marker alone: it also requires
`adminBroadcast`, admin-window access (`admin:access` with RBAC, else `user.admin`), and the
registered scope. Successful admin-window sync mutations enforce the same create/update/delete
enabled flags, RBAC/`writeOwned` ownership, readonly/hidden stripping, User admin-flag/role gates,
and `onAdminAudit` post hooks as REST — via AdminApp executor callbacks on the shared sync write
pipeline (Mongoose validation, conflict/baseVersion checks, and ledger ordering unchanged).
Organization-scoped models do not register this scope and use REST mutations. Product clients
that omit the marker keep product sync permissions and hooks.

### Per-model permission methods

`admin.adminPermissions` holds optional `PermissionMethod` arrays per action (`list`, `read`,
`create`, `update`, `delete`). AdminApp ANDs them with the admin permissions above on every path
that uses that action: REST CRUD, search (`list`), bulk-patch (`update`), the `/admin/config`
capability flags and `_adminCapabilities`, and the admin-window sync read and write scopes. They
can only restrict. An empty array disables the action; for `list` the model also drops out of
`/admin/config`.

### Row scope

A model's `queryFilter` (or `admin.adminFilter`, which AdminApp turns into one) is its admin row
scope, the equivalent of Django's `get_queryset`. List and search add it to the query. Declared
`filters` only narrow results inside the scope: when a client filter names a field the scope also
sets, the scope's value is used. Every route
that resolves one document by id applies it too:

- `GET`, `PATCH`, and `DELETE {basePath}{routePath}/:id` (and the array-field routes) return 403
  when the document does not match the scope. The check runs in MongoDB with the same filter the
  list uses. A scope that returns `null` denies every by-id route; the list stays empty.
- `bulk-patch` lists out-of-scope ids under `failures` with `Forbidden` and patches the rest.
- Admin-window sync `update` and `delete` mutations nack with 403 for out-of-scope rows.
- `PATCH`, `bulk-patch`, and admin-window sync updates that write a field the scope constrains
  must leave the document inside the scope (the new state is checked in memory with
  `matchesQuery`). Otherwise they get 403 `Admin write outside row scope`. Creates are not checked
  against the scope, because hooks and defaults often fill the scoped field after validation.

With `accessControl`, each model can use a standard admin resource with three actions:

| Action | Access |
| --- | --- |
| `read` | List, search, and read any record |
| `write` | Create, update, bulk-update, and delete any record |
| `writeOwned` | Create records and update/delete records accepted by the ownership helper |

Declare an `admin<ModelName>` statement and optionally customize ownership:

```typescript
import {ADMIN_MODEL_ACCESS} from "@terreno/api";
import {adminOwnedBy, AdminApp} from "@terreno/admin-backend";

const statements = {
  adminForm: ADMIN_MODEL_ACCESS,
  adminScreen: ["formReports"],
} as const;

modelRouter("/forms", Form, {
  admin: {
    adminAccess: {isOwned: adminOwnedBy("staffId")},
    displayName: "Forms",
    listFields: ["title", "staffId"],
  },
  // ...
});

new AdminApp({
  accessControl,
  customScreens: [{
    adminAccess: {resource: "adminScreen", action: "formReports"},
    displayName: "Form reports",
    name: "form-reports",
  }],
});
```

`adminAccess.resource` overrides the default `admin<ModelName>` name. Framework
models compiled as `Terreno*` still use the pre-namespace `admin<ModelName>`
resource (`adminAuditEvent`, `adminAnnouncement`, `adminMcpServiceToken`) and
the same `/admin/<PublicName>` UI key (`/admin/AuditEvent`). Use
`adminAccess.authorize({action, instance, user})` when a model or screen needs a completely
custom decision. The callback replaces the standard read/write/write-owned decision, while
`admin:access` still protects the admin shell. Every action is authorized without an instance
first (router and `/admin/config` probes). Return `true` for `read` / `update` / `delete` when
`instance` is missing if some records may be allowed; the loaded record is authorized next.
`create` is also checked again with the request body.

`writeOwned` can create any new record; `isOwned` is only applied to update and delete.

The config endpoint is caller-specific: models and custom screens without read access are omitted,
writable controls are disabled, and `platformTools` reports visibility for Scripts, Roles, Version,
and Configuration. Built-in tools use the existing editable permissions:

- Scripts: `admin:runScripts` or `admin:viewBackgroundTasks`
- Migrations apply/dry-run: `admin:runScripts` (status listing uses `admin:access`)
- Roles: `rbac:read`
- Version and Configuration: `configuration:read`
- Audit Log and Feature Flags: their model's admin `read` permission

Read and list responses include `_adminCapabilities.update` and
`_adminCapabilities.delete` for each record. This keeps `writeOwned` forms and row controls
read-only for records the current user does not own. Script metadata separately exposes run and
history permissions so a history-only role never receives an enabled Run control.

When `AuditApp` is registered, successful admin POST/PATCH/DELETE persist append-only
`AuditEvent` rows with `source: "admin"`. `onAdminAudit` is an extra best-effort sink; it is
not required for the framework log. Failures in either sink do not change the mutation HTTP
status. `AuditEvent` itself is never audited.

Admin create, update, bulk-patch, and admin-window sync bodies drop `readonlyFields`,
`hiddenFields`, `excludeFields`, and system fields, including dotted paths into them
(`address.city` for a readonly `address`). With `accessControl`, writes to the user model (`"User"`, or the `userModel` passed to
`createAccess` under any name) also drop
`organizationIds` and `roles` in any key form (`roles.0`). A `roles` array in the body is
assigned after the write through `access.roles.assign`, which requires `rbac:assignRoles`.
Admin update, bulk-patch, delete, and admin-window sync writes to another user also require the
actor to hold every permission the target user holds (the RoleManager target-privilege rule).
A delegate with `user:update` gets 403 `Cannot modify a user with permissions you do not hold` for
a superadmin target; bulk-patch reports that target under `failures` and patches the rest. When a
permission source is down and the target's grants from it are unknown, the check answers 503
`Permission source unavailable` instead of comparing against a partial set. Legacy
`admin: true` actors and writes to the actor's own record are not checked.

Changing another user's `email`, `disabled`, `betterAuthId`, `githubId`, or `emailVerified`
through admin `PATCH`, bulk-patch, or admin-window sync also needs `user:updateIdentity`. Without it
the write gets 403 `Missing user:updateIdentity permission`, and bulk-patch lists the target under
`failures` with that title. Values equal to the stored ones do not count, so the edit form can
still save other fields. Existing deployments must add `updateIdentity` to the stored `admin` role.
See [RBAC user identity writes](api.md#rbac-user-identity-writes).

**Important:** Only expose models that should be editable via admin panel. Avoid sensitive internal models.

## Document storage

`DocumentStorageApp` mounts a file browser over any `StorageAdapter` (GCS by default) at `basePath` (default `/documents`): list, upload, download, create folder, and delete.

| Option | Default | Notes |
| --- | --- | --- |
| `adapter` | GCS adapter | Any `StorageAdapter` from `@terreno/api` (S3, local disk, memory, your own). When set, `bucketName` and `GCS_BUCKET` are ignored. A `StorageNotFoundError` on list returns an empty listing |
| `bucketName` | `GCS_BUCKET` | Used only without `adapter`. 503 `Storage not configured` when neither is set |
| `folderPrefix` | `""` | Root inside the bucket. A non-empty value without a trailing `/` gets one, so `pr-5` and `pr-5/` both scope to `pr-5/` |
| `access` | `"admin"` | `"authenticated"` also admits signed-in non-admins, confined to `{folderPrefix}users/<userId>/`. Admins always see the whole `folderPrefix` |
| `uploadRateLimit` | off | `{max, windowMs, store?, keyBy?}` on `POST basePath/` only. Keys by IP by default. See [Rate limiting](../how-to/rate-limiting.md#limit-one-route) |
| `allowedMimeTypes`, `maxFileSize` | images, PDF, text, Office; 25 MB | Upload filter. A file over `maxFileSize` answers 413 `File too large` |
| `fileUploadsEnabled` | `true` | `false` or `(req) => boolean` rejects uploads; list, download, delete stay on |

Every upload also has its bytes checked against its declared type (`checkUploadBytes`): images and PDF by signature, text and CSV as UTF-8, JSON must parse, docx/xlsx must be a ZIP with an entry named `[Content_Types].xml` in the first 2 KB (a marker inside entry data does not count), doc/xls must be OLE. A mismatch answers 400 `File content does not match its type` and stores nothing. Owners may still list a type with no check in `allowedMimeTypes`; request links refuse those, plus SVG and HTML.

Photos can hold GPS coordinates, device details, and captions, so every stored upload (owner and request link) has its image metadata removed first:

- **JPEG:** drops EXIF and XMP (APP1), IPTC, MPF and every other APPn, and comments. Keeps JFIF, the ICC profile and Adobe's colour-transform segment. A non-default EXIF orientation is written back as a minimal EXIF holding only Orientation, so the photo stays upright. Bytes after the end-of-image marker (MPF previews, gain maps, motion-photo video) are dropped.
- **PNG:** drops `eXIf`, `tEXt`, `iTXt`, `zTXt` and `tIME`, and anything after `IEND`.
- **WebP:** drops `EXIF` and `XMP ` chunks, clears their VP8X flags, and rewrites the RIFF size.
- **GIF:** stored as is. Cameras and phones never write GIF, so it has no camera EXIF; an editor can still add a comment or XMP extension, which is kept.

An image whose structure cannot be walked answers 400 `Image could not be read` and stores nothing. HEIC and HEIF (declared `image/heic` / `image/heif`, or HEIC bytes under another type) answer 400 `HEIC photos are not supported. Upload a JPEG or PNG.`, even when listed in `allowedMimeTypes`: clients convert them to JPEG on the device. The reported `size` is the stored size.

```typescript
new DocumentStorageApp({
  access: "authenticated",
  basePath: "/documents",
  bucketName: process.env.GCS_BUCKET ?? "",
  uploadRateLimit: {max: 1, store: "mongo", windowMs: 60_000},
});
```

Pair it with `DocumentStorageBrowser` from `@terreno/admin-frontend`. Pass `backButton={false}` when the browser is embedded outside admin. Upload failures (including 429) show inline.

Example-backend deploys set `GCS_BUCKET` to the example documents bucket. PR previews also set `GCS_FOLDER_PREFIX` to `pr-<number>/`. Unset `GCS_BUCKET` is the only path that returns 503 `Storage not configured`. A bucket GCS reports as missing lists as an empty folder.

## Document links

`sharing` on `DocumentStorageApp` mounts share and request links. Guide: [Share documents securely](../how-to/share-documents-securely.md). Design and threat model: [Secure document sharing](../explanation/secure-document-sharing.md).

| `sharing` option | Default | Notes |
| --- | --- | --- |
| `appBaseUrl` | required | Public web origin. Share URLs are `${appBaseUrl}/share/<token>`, request URLs `${appBaseUrl}/upload/<token>` |
| `codeSecret` | required | HMAC key for verification codes |
| `sendMail` | required | `(mail: {to, subject, text, html?}) => Promise<void>`; throw to report a failure |
| `appName` | `"Terreno"` | Shown in emails |
| `canShare` | everyone with Documents access | `(req) => boolean`; false answers 403 on create |
| `accessRateLimit` | 30 per 15 min per IP | One bucket across `access/status`, `access/start`, `access/verify` |
| `templates` | plain text | `{shareLink, requestLink, code}`; none receives a file name or note |
| `maxUploadFileSize` | `maxFileSize` | Largest file in bytes accepted on `POST {basePath}/links/upload`, enforced on its own (it may be larger or smaller than `maxFileSize`). Over it answers 413 `File too large` |

Needs `AuditApp`. Without `sharing`, none of these routes exist.

**Owner routes** (signed in; each user sees only their own links, another user's answers 404):

| Route | Notes |
| --- | --- |
| `POST /document-links/share` | Body `{key, recipientEmail, expiresInHours?, maxDownloads?, note?, sendEmail?}`. `key` is relative to the caller's own folder `users/<id>/`; an admin may also send it as their Documents view shows it (`users/<adminId>/note.txt`). Files outside the caller's own folder, including an admin's files at the prefix root, answer 404. With `sharing` on, the list response (`GET basePath/`) carries `shareablePrefix` (`users/<adminId>/` for an admin, `""` otherwise), and `DocumentStorageBrowser` shows **Share** only on files under it. Hours 1 to 720 (default 168), downloads 1 to 100 or `null` for unlimited, note up to 1000 characters. Returns 201 `{link, url}`; `link.emailError` is set when the email failed |
| `POST /document-links/request` | Body `{recipientEmail, expiresInHours?, maxFiles?, note?, sendEmail?}`. `maxFiles` 1 to 20 (default 10). Files land in `users/<id>/requests/<date>-<id>/` |
| `GET /document-links` | The caller's links, newest first. Never holds a digest or storage key |
| `GET /document-links/:id` | One link |
| `GET /document-links/:id/activity` | Audit activity for the link, newest first |
| `POST /document-links/:id/revoke` | Stops the link at once |

Deleting a file or folder through the browser revokes the links that point at it.

**Recipient routes** (no sign-in; the token, email and code go in the body, the session in an `Authorization: DocumentLink <session>` header):

| Route | Notes |
| --- | --- |
| `POST /document-links/access/status` | `{token}` returns `{kind, status}` and records **Opened** |
| `POST /document-links/access/start` | `{token, email}` always 202. Sends a code only for the link's address |
| `POST /document-links/access/verify` | `{token, email, code}` returns link details and a 30-minute session. A request link's details are `{senderName, note, expiresAt, filesLeft, maxFileSize}`, where `maxFileSize` is the upload limit in bytes. Five wrong codes lock the link |
| `POST {basePath}/links/download` | Streams the file. Claims one use before the first byte |
| `POST {basePath}/links/upload` | Multipart `file`. Claims one file slot. Only types with a byte check; never SVG or HTML |

Link status is `active`, `expired`, `revoked`, `used` or `locked`. Audit rows use the actions `created`, `emailed`, `opened`, `codeSent`, `codeRejected`, `verified`, `downloaded`, `fileReceived`, `refused`, `locked` and `revoked`. In a HIPAA app keep them at least 2,190 days (`AuditApp({retentionDays})` unset or at least that).

Deleting a shared file revokes its links with `after.reason` `fileDeleted`; an owner upload that replaces a shared key revokes them with `fileReplaced`. Recipient upload and download routes have their own per-IP budget (`sharing.accessRateLimit`, 30 per 15 minutes by default), separate from the access routes and independent of app-wide rate limiting.

## Best Practices

- Add `description` to all model fields — flows through to admin UI
- Use `listFields` to control which columns appear in table views
- Set `defaultSort` to control initial ordering (usually `"-created"`)
- Keep `routePath` simple and pluralized (`"/users"`, `"/todos"`)

## Integration

Works seamlessly with `@terreno/admin-frontend`. The frontend uses the `/admin/config` endpoint to:
- Discover available models
- Generate forms with proper field types
- Render references as clickable links
- Validate required fields
