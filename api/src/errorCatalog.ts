// The catalog of error codes the framework throws. Each entry supplies the default status, title,
// and a hint that names what to change. Apps keep using their own codes: `APIError.code` stays a
// plain string, and a code outside this catalog serializes exactly as it is given.

export interface ErrorCatalogEntry {
  status: number;
  title: string;
  hint: string;
}

const ERROR_DOCS_URL = "https://terreno.dev/docs/reference/errors";

type Row = [status: number, title: string, hint: string];

const rows = {
  "action-access-denied": [
    403,
    "Action not permitted",
    "Add a permission that allows this user to the action's `permissions` list.",
  ],
  "action-body-validation-failed": [
    400,
    "Invalid action body",
    "Send a body that matches the action's `body` schema; see `meta.fields`.",
  ],
  "action-query-validation-failed": [
    400,
    "Invalid action query",
    "Send query parameters that match the action's `query` schema.",
  ],
  "array-item-not-found": [
    404,
    "Array item not found",
    "Check the item id in the path exists in the array field.",
  ],
  "array-operation-field-not-array": [
    400,
    "Field is not an array",
    "Use the array routes only on fields declared as arrays in the schema.",
  ],
  "array-update-not-allowed": [
    405,
    "Array update not allowed",
    "Add a permission to `permissions.update` to allow array item updates.",
  ],
  "bulk-atomic-unsupported": [
    400,
    "Atomic bulk not supported",
    "Pass `atomic: false`, or run MongoDB as a replica set so transactions work.",
  ],
  "bulk-commit-unknown": [
    500,
    "Bulk commit outcome unknown",
    "Read the affected documents to learn whether the transaction committed, then retry.",
  ],
  "bulk-invalid-request": [
    400,
    "Invalid bulk request",
    "Send `operations` as a non-empty array within the router's bulk limit.",
  ],
  "bulk-transaction-conflict": [
    409,
    "Bulk transaction conflict",
    "Retry the bulk request; another write touched the same documents.",
  ],
  "create-error": [
    400,
    "Create failed",
    "Check the body against the model schema; see `detail` for the cause.",
  ],
  "create-not-allowed": [
    405,
    "Create not allowed",
    "Add a permission to `permissions.create` on the modelRouter.",
  ],
  "cursor-sort-unsupported": [
    400,
    "Cursor does not support this sort",
    "Use a sort the cursor supports, or paginate with `page` instead.",
  ],
  "cursor-with-page": [
    400,
    "Cursor and page cannot be combined",
    "Send either `cursor` or `page`, not both.",
  ],
  "delete-error": [400, "Delete failed", "See `detail` for the cause."],
  "delete-not-allowed": [
    405,
    "Delete not allowed",
    "Add a permission to `permissions.delete` on the modelRouter.",
  ],
  "document-not-found": [
    404,
    "Document not found",
    "Check the id exists and that the user can see it.",
  ],
  "email-bound-to-another-account": [
    409,
    "Email belongs to another account",
    "Sign in with the original provider, then link this one.",
  ],
  "email-not-verified": [
    403,
    "Email not verified",
    "Verify the email address with the link that was sent, then retry.",
  ],
  "env-missing": [
    500,
    "Required environment variable missing",
    "Set the listed variables before boot; `terreno doctor` lists them all.",
  ],
  "express-only-endpoints": [
    500,
    "Endpoints callback needs Express",
    "Convert `endpoints` to collectionActions or instanceActions.",
  ],
  "express-only-hook": [
    500,
    "Hook needs Express",
    "Use the HookContext fields instead of Express-only members.",
  ],
  "express-only-member": [
    500,
    "Express-only member used",
    "Read the value from HookContext instead of the raw Express request.",
  ],
  "express-only-plugin": [
    500,
    "Plugin needs Express",
    "Use a plugin that supports the fetch transport, or run on Express.",
  ],
  "find-exactly-one-multiple-documents": [
    500,
    "More than one document matched",
    "Make the query unique or add a unique index.",
  ],
  "find-exactly-one-no-documents": [
    404,
    "No document matched",
    "Check the query; use `findOneOrNone` if no match is fine.",
  ],
  "find-one-multiple-documents": [
    500,
    "More than one document matched",
    "Make the query unique or add a unique index.",
  ],
  "get-error": [500, "Read failed", "See `detail` for the cause."],
  "http-client-error": [
    502,
    "Upstream request failed",
    "Check the upstream service and the request options.",
  ],
  "invalid-array-operation": [
    400,
    "Invalid array operation",
    "Use the array push, update, and remove routes with a valid item id.",
  ],
  "invalid-config-value": [
    500,
    "Invalid configuration value",
    "Fix the configuration value named in `detail`.",
  ],
  "invalid-cursor": [
    400,
    "Invalid cursor",
    "Pass the `cursor` value from the previous list response unchanged.",
  ],
  "invalid-date-query-parameter": [
    400,
    "Invalid date query parameter",
    "Send an ISO 8601 date string.",
  ],
  "invalid-json": [400, "Malformed request body", "Send valid JSON with a JSON content type."],
  "invalid-page": [400, "Invalid page", "Send `page` as a positive integer."],
  "invalid-request-body": [
    400,
    "Invalid request body",
    "Send a JSON object body that matches the model.",
  ],
  "invalid-sort": [400, "Invalid sort", "Sort by a field name, with `-` for descending."],
  "invalid-token": [401, "Invalid token", "Sign in again to get a fresh token."],
  "invalid-total-mode": [400, "Invalid total mode", "Use a supported value for `total`."],
  "legacy-auth-node-only": [
    500,
    "Legacy auth needs Node",
    "Use Better Auth, or run on the Express transport.",
  ],
  "legacy-password-reset-unavailable": [
    404,
    "Password reset unavailable",
    "Use the Better Auth reset flow, or enable `legacyAuth`.",
  ],
  "list-error": [500, "List failed", "See `detail` for the cause."],
  "malformed-array-operation-body": [
    400,
    "Malformed array operation body",
    "Send the item as a JSON object.",
  ],
  "mcp-action-touched-response": [
    500,
    "Action wrote the response directly",
    "Return a value from the action handler instead of writing to `res`.",
  ],
  "mcp-oauth-approver-not-allowed": [
    403,
    "Not allowed to approve",
    "Sign in as a user the MCP OAuth `isApprover` option accepts.",
  ],
  "mcp-oauth-builtin-consent": [
    400,
    "Built-in consent unavailable",
    "Configure the MCP OAuth consent screen or use the built-in one.",
  ],
  "mcp-oauth-client-revoked": [401, "MCP client revoked", "Register the client again."],
  "mcp-oauth-misconfigured": [
    500,
    "MCP OAuth misconfigured",
    "Check the MCP OAuth options: issuer, base URL, and user model.",
  ],
  "mcp-oauth-request-decided": [
    409,
    "Request already decided",
    "Start a new authorization request.",
  ],
  "mcp-oauth-request-expired": [410, "Request expired", "Start a new authorization request."],
  "mcp-request-log-misconfigured": [
    500,
    "MCP request log misconfigured",
    "Register the request log model before MCP admin tracking.",
  ],
  "mcp-server-misconfigured": [
    500,
    "MCP server misconfigured",
    "Check the `mcpServer` option: a non-empty `name`, and a non-empty `title` when set.",
  ],
  "method-disabled": [
    405,
    "Method disabled",
    "Add a permission to that method's `permissions` list to enable it.",
  ],
  "method-not-permitted": [
    405,
    "Method not permitted",
    "Add a permission that allows this user to that method's `permissions` list.",
  ],
  "model-not-strict": [
    500,
    "Model schema is not strict",
    'Set `strict: "throw"` and a description on every field.',
  ],
  "mongo-unreachable": [
    500,
    "MongoDB unreachable",
    "Check the connection string and that the server accepts connections.",
  ],
  "multipart-invalid": [
    400,
    "Invalid multipart body",
    "Send a well-formed multipart/form-data body.",
  ],
  "multipart-required": [
    415,
    "Multipart body required",
    "Send the request as multipart/form-data.",
  ],
  "payload-too-large": [
    413,
    "Payload too large",
    "Send a smaller body, or raise the size limit on the route.",
  ],
  "permission-denied": [
    403,
    "Permission denied",
    "Change the method's `permissions` list so a permission allows this user on this document.",
  ],
  "permission-denied-owner": [
    403,
    "Only the owner can do that",
    "`Permissions.IsOwner` needs the document's `ownerId` to equal the user's id; check the field is set.",
  ],
  "populate-error": [500, "Populate failed", "Check `populatePaths` names real `ref` fields."],
  "post-create-hook-error": [
    500,
    "postCreate hook failed",
    "See `detail`; the document was created before the hook threw.",
  ],
  "post-delete-hook-error": [
    500,
    "postDelete hook failed",
    "See `detail`; the document was deleted before the hook threw.",
  ],
  "post-update-hook-error": [
    500,
    "postUpdate hook failed",
    "See `detail`; the document was updated before the hook threw.",
  ],
  "pre-create-hook-error": [
    400,
    "preCreate hook failed",
    "See `detail`; fix the `preCreate` hook or the body it received.",
  ],
  "pre-delete-hook-error": [
    400,
    "preDelete hook failed",
    "See `detail`; fix the `preDelete` hook.",
  ],
  "pre-update-hook-error": [
    400,
    "preUpdate hook failed",
    "See `detail`; fix the `preUpdate` hook or the body it received.",
  ],
  "public-app-url-missing": [
    500,
    "Public app URL missing",
    "Set the public app URL so emailed links resolve.",
  ],
  "put-not-supported": [405, "PUT not supported", "Use PATCH to update a document."],
  "query-field-not-allowed": [
    400,
    "Query field not allowed",
    "Add the field to the modelRouter's `queryFields` option.",
  ],
  "query-filter-error": [
    400,
    "Query filter failed",
    "See `detail`; fix the `queryFilter` function.",
  ],
  "query-param-not-allowed": [
    400,
    "Query parameter not allowed",
    "Add the field to the modelRouter's `queryFields` option.",
  ],
  "rate-limit-exceeded": [
    429,
    "Too many requests",
    "Wait and retry, or raise the limits in `TerrenoApp({rateLimit})`.",
  ],
  "rate-limit-store-per-instance": [
    500,
    "Rate limit store is per instance",
    "Use the redis or mongo rate limit store when running several instances.",
  ],
  "raw-unavailable": [
    500,
    "Raw request unavailable",
    "`ctx.raw` exists only on Express; use the portable HookContext fields.",
  ],
  "realtime-node-only": [
    500,
    "Realtime needs Node",
    "Host RealtimeApp on a Node server; the fetch transport cannot hold sockets.",
  ],
  "response-handler-error": [
    500,
    "Response handler failed",
    "See `detail`; fix the `responseHandler` option.",
  ],
  "route-access-denied": [
    403,
    "Route not permitted",
    "Add a permission that allows this user to the route's `permissions`.",
  ],
  "route-body-validation-failed": [
    400,
    "Invalid request body",
    "Send a body that matches the route's `body` schema; see `meta.fields`.",
  ],
  "route-not-found": [404, "Route not found", "Check the method and path."],
  "route-query-validation-failed": [
    400,
    "Invalid query",
    "Send query parameters that match the route's `query` schema.",
  ],
  "serialization-error": [
    500,
    "Serialization failed",
    "See `detail`; fix the `serialize` transformer.",
  ],
  "slack-channel-id-invalid": [
    400,
    "Slack channel id invalid",
    "Use a channel id such as C0123456789.",
  ],
  "slack-channel-missing": [400, "Slack channel missing", "Pass a channel to post to."],
  "slack-channel-name-invalid": [
    400,
    "Slack channel name invalid",
    "Use a lowercase channel name without spaces.",
  ],
  "slack-initial-message-failed": [
    502,
    "Slack initial message failed",
    "Check the bot is in the channel and has `chat:write`.",
  ],
  "slack-message-empty": [400, "Slack message empty", "Pass non-empty message text."],
  "slack-message-missing": [400, "Slack message missing", "Pass a message to send."],
  "slack-token-missing": [
    500,
    "Slack token missing",
    "Set the Slack bot token in the environment.",
  ],
  "slack-transport-failed": [
    502,
    "Slack request failed",
    "Check connectivity to Slack and the bot token.",
  ],
  "slack-user-id-invalid": [400, "Slack user id invalid", "Use a user id such as U0123456789."],
  "sort-field-not-allowed": [
    400,
    "Sort field not allowed",
    "Add the field to the modelRouter's `sortFields`, or sort by an allowed field.",
  ],
  "stale-write-conflict": [409, "Stale write", "Re-read the document and apply the change again."],
  "sync-indexes-failed": [
    500,
    "Sync index creation failed",
    "Check MongoDB permissions to create indexes.",
  ],
  "sync-sdk-stale": [
    500,
    "Synced SDK is stale",
    "Run `bun run sync-sdk` to regenerate the synced collection hooks.",
  ],
  "sync-snapshot-index-failed": [
    500,
    "Sync snapshot index failed",
    "Check MongoDB permissions to create indexes.",
  ],
  "transform-error": [400, "Transform failed", "See `detail`; fix the `transformer` option."],
  unauthenticated: [
    401,
    "Authentication required",
    "Send a valid token, or add `Permissions.IsAny` if the route should be public.",
  ],
  "update-admin-error": [403, "Admins only", "Sign in as an admin to change that field."],
  "update-many-on-synced-model": [
    500,
    "updateMany is not supported on a synced model",
    "Loop over the documents and update each by `_id`, so the sync log records every change.",
  ],
  "update-not-allowed": [
    405,
    "Update not allowed",
    "Add a permission to `permissions.update` on the modelRouter.",
  ],
  "update-save-error": [400, "Update failed", "See `detail`; check the body against the schema."],
  "upsert-multiple-documents": [
    500,
    "More than one document matched",
    "Make the upsert filter unique or add a unique index.",
  ],
  "validation-failed": [400, "Validation failed", "Fix the fields listed in `meta.fields`."],
  "verify-email-to-use-account": [
    403,
    "Verify your email",
    "Open the verification link that was emailed, then retry.",
  ],
  "webhook-body-missing": [400, "Webhook body missing", "Send the raw body the sender signed."],
  "webhook-signature-invalid": [
    401,
    "Webhook signature invalid",
    "Check the signing secret matches the sender's.",
  ],
} satisfies Record<string, Row>;

export type ErrorCatalogCode = keyof typeof rows;

export const errorCatalog: Record<ErrorCatalogCode, ErrorCatalogEntry> = Object.fromEntries(
  Object.entries(rows).map(([code, [status, title, hint]]) => [code, {hint, status, title}])
) as Record<ErrorCatalogCode, ErrorCatalogEntry>;

/** Returns the code it is given; its type gives editors autocomplete over the catalog keys. */
export const catalogCode = (code: ErrorCatalogCode): ErrorCatalogCode => code;

export const getCatalogEntry = (code: string | undefined): ErrorCatalogEntry | undefined => {
  if (!code || !Object.hasOwn(errorCatalog, code)) {
    return undefined;
  }
  return errorCatalog[code as ErrorCatalogCode];
};

export const catalogDocsUrl = (code: string): string => `${ERROR_DOCS_URL}#${code}`;
