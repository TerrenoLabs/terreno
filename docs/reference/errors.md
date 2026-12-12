# Error codes

Generated from `api/src/errorCatalog.ts` by `bun run scripts/generateErrorDocs.ts`. Do not edit by hand.

Every error the framework throws carries one of these codes. `meta.hint` is sent outside
production, or in production with `TerrenoApp({exposeErrorHints: true})`.

## action-access-denied

- Status: 403
- Title: Action not permitted
- Hint: Add a permission that allows this user to the action's `permissions` list.

## action-body-validation-failed

- Status: 400
- Title: Invalid action body
- Hint: Send a body that matches the action's `body` schema; see `meta.fields`.

## action-query-validation-failed

- Status: 400
- Title: Invalid action query
- Hint: Send query parameters that match the action's `query` schema.

## array-item-not-found

- Status: 404
- Title: Array item not found
- Hint: Check the item id in the path exists in the array field.

## array-operation-field-not-array

- Status: 400
- Title: Field is not an array
- Hint: Use the array routes only on fields declared as arrays in the schema.

## array-update-not-allowed

- Status: 405
- Title: Array update not allowed
- Hint: Add a permission to `permissions.update` to allow array item updates.

## bulk-atomic-unsupported

- Status: 400
- Title: Atomic bulk not supported
- Hint: Pass `atomic: false`, or run MongoDB as a replica set so transactions work.

## bulk-commit-unknown

- Status: 500
- Title: Bulk commit outcome unknown
- Hint: Read the affected documents to learn whether the transaction committed, then retry.

## bulk-invalid-request

- Status: 400
- Title: Invalid bulk request
- Hint: Send `operations` as a non-empty array within the router's bulk limit.

## bulk-transaction-conflict

- Status: 409
- Title: Bulk transaction conflict
- Hint: Retry the bulk request; another write touched the same documents.

## create-error

- Status: 400
- Title: Create failed
- Hint: Check the body against the model schema; see `detail` for the cause.

## create-not-allowed

- Status: 405
- Title: Create not allowed
- Hint: Add a permission to `permissions.create` on the modelRouter.

## cursor-sort-unsupported

- Status: 400
- Title: Cursor does not support this sort
- Hint: Use a sort the cursor supports, or paginate with `page` instead.

## cursor-with-page

- Status: 400
- Title: Cursor and page cannot be combined
- Hint: Send either `cursor` or `page`, not both.

## delete-error

- Status: 400
- Title: Delete failed
- Hint: See `detail` for the cause.

## delete-not-allowed

- Status: 405
- Title: Delete not allowed
- Hint: Add a permission to `permissions.delete` on the modelRouter.

## document-not-found

- Status: 404
- Title: Document not found
- Hint: Check the id exists and that the user can see it.

## email-bound-to-another-account

- Status: 409
- Title: Email belongs to another account
- Hint: Sign in with the original provider, then link this one.

## email-not-verified

- Status: 403
- Title: Email not verified
- Hint: Verify the email address with the link that was sent, then retry.

## env-missing

- Status: 500
- Title: Required environment variable missing
- Hint: Set the listed variables before boot; `terreno doctor` lists them all.

## express-only-endpoints

- Status: 500
- Title: Endpoints callback needs Express
- Hint: Convert `endpoints` to collectionActions or instanceActions.

## express-only-hook

- Status: 500
- Title: Hook needs Express
- Hint: Use the HookContext fields instead of Express-only members.

## express-only-member

- Status: 500
- Title: Express-only member used
- Hint: Read the value from HookContext instead of the raw Express request.

## express-only-plugin

- Status: 500
- Title: Plugin needs Express
- Hint: Use a plugin that supports the fetch transport, or run on Express.

## find-exactly-one-multiple-documents

- Status: 500
- Title: More than one document matched
- Hint: Make the query unique or add a unique index.

## find-exactly-one-no-documents

- Status: 404
- Title: No document matched
- Hint: Check the query; use `findOneOrNone` if no match is fine.

## find-one-multiple-documents

- Status: 500
- Title: More than one document matched
- Hint: Make the query unique or add a unique index.

## get-error

- Status: 500
- Title: Read failed
- Hint: See `detail` for the cause.

## http-client-error

- Status: 502
- Title: Upstream request failed
- Hint: Check the upstream service and the request options.

## invalid-array-operation

- Status: 400
- Title: Invalid array operation
- Hint: Use the array push, update, and remove routes with a valid item id.

## invalid-config-value

- Status: 500
- Title: Invalid configuration value
- Hint: Fix the configuration value named in `detail`.

## invalid-cursor

- Status: 400
- Title: Invalid cursor
- Hint: Pass the `cursor` value from the previous list response unchanged.

## invalid-date-query-parameter

- Status: 400
- Title: Invalid date query parameter
- Hint: Send an ISO 8601 date string.

## invalid-json

- Status: 400
- Title: Malformed request body
- Hint: Send valid JSON with a JSON content type.

## invalid-page

- Status: 400
- Title: Invalid page
- Hint: Send `page` as a positive integer.

## invalid-request-body

- Status: 400
- Title: Invalid request body
- Hint: Send a JSON object body that matches the model.

## invalid-sort

- Status: 400
- Title: Invalid sort
- Hint: Sort by a field name, with `-` for descending.

## invalid-token

- Status: 401
- Title: Invalid token
- Hint: Sign in again to get a fresh token.

## invalid-total-mode

- Status: 400
- Title: Invalid total mode
- Hint: Use a supported value for `total`.

## legacy-auth-node-only

- Status: 500
- Title: Legacy auth needs Node
- Hint: Use Better Auth, or run on the Express transport.

## legacy-password-reset-unavailable

- Status: 404
- Title: Password reset unavailable
- Hint: Use the Better Auth reset flow, or enable `legacyAuth`.

## list-error

- Status: 500
- Title: List failed
- Hint: See `detail` for the cause.

## malformed-array-operation-body

- Status: 400
- Title: Malformed array operation body
- Hint: Send the item as a JSON object.

## mcp-action-touched-response

- Status: 500
- Title: Action wrote the response directly
- Hint: Return a value from the action handler instead of writing to `res`.

## mcp-oauth-approver-not-allowed

- Status: 403
- Title: Not allowed to approve
- Hint: Sign in as a user the MCP OAuth `isApprover` option accepts.

## mcp-oauth-builtin-consent

- Status: 400
- Title: Built-in consent unavailable
- Hint: Configure the MCP OAuth consent screen or use the built-in one.

## mcp-oauth-client-revoked

- Status: 401
- Title: MCP client revoked
- Hint: Register the client again.

## mcp-oauth-misconfigured

- Status: 500
- Title: MCP OAuth misconfigured
- Hint: Check the MCP OAuth options: issuer, base URL, and user model.

## mcp-oauth-request-decided

- Status: 409
- Title: Request already decided
- Hint: Start a new authorization request.

## mcp-oauth-request-expired

- Status: 410
- Title: Request expired
- Hint: Start a new authorization request.

## mcp-request-log-misconfigured

- Status: 500
- Title: MCP request log misconfigured
- Hint: Register the request log model before MCP admin tracking.

## mcp-server-misconfigured

- Status: 500
- Title: MCP server misconfigured
- Hint: Check the `mcpServer` option: a non-empty `name`, and a non-empty `title` when set.

## method-disabled

- Status: 405
- Title: Method disabled
- Hint: Add a permission to that method's `permissions` list to enable it.

## method-not-permitted

- Status: 405
- Title: Method not permitted
- Hint: Add a permission that allows this user to that method's `permissions` list.

## model-not-strict

- Status: 500
- Title: Model schema is not strict
- Hint: Set `strict: "throw"` and a description on every field.

## mongo-unreachable

- Status: 500
- Title: MongoDB unreachable
- Hint: Check the connection string and that the server accepts connections.

## multipart-invalid

- Status: 400
- Title: Invalid multipart body
- Hint: Send a well-formed multipart/form-data body.

## multipart-required

- Status: 415
- Title: Multipart body required
- Hint: Send the request as multipart/form-data.

## payload-too-large

- Status: 413
- Title: Payload too large
- Hint: Send a smaller body, or raise the size limit on the route.

## permission-denied

- Status: 403
- Title: Permission denied
- Hint: Change the method's `permissions` list so a permission allows this user on this document.

## permission-denied-owner

- Status: 403
- Title: Only the owner can do that
- Hint: `Permissions.IsOwner` needs the document's `ownerId` to equal the user's id; check the field is set.

## populate-error

- Status: 500
- Title: Populate failed
- Hint: Check `populatePaths` names real `ref` fields.

## post-create-hook-error

- Status: 500
- Title: postCreate hook failed
- Hint: See `detail`; the document was created before the hook threw.

## post-delete-hook-error

- Status: 500
- Title: postDelete hook failed
- Hint: See `detail`; the document was deleted before the hook threw.

## post-update-hook-error

- Status: 500
- Title: postUpdate hook failed
- Hint: See `detail`; the document was updated before the hook threw.

## pre-create-hook-error

- Status: 400
- Title: preCreate hook failed
- Hint: See `detail`; fix the `preCreate` hook or the body it received.

## pre-delete-hook-error

- Status: 400
- Title: preDelete hook failed
- Hint: See `detail`; fix the `preDelete` hook.

## pre-update-hook-error

- Status: 400
- Title: preUpdate hook failed
- Hint: See `detail`; fix the `preUpdate` hook or the body it received.

## public-app-url-missing

- Status: 500
- Title: Public app URL missing
- Hint: Set the public app URL so emailed links resolve.

## put-not-supported

- Status: 405
- Title: PUT not supported
- Hint: Use PATCH to update a document.

## query-field-not-allowed

- Status: 400
- Title: Query field not allowed
- Hint: Add the field to the modelRouter's `queryFields` option.

## query-filter-error

- Status: 400
- Title: Query filter failed
- Hint: See `detail`; fix the `queryFilter` function.

## query-param-not-allowed

- Status: 400
- Title: Query parameter not allowed
- Hint: Add the field to the modelRouter's `queryFields` option.

## rate-limit-exceeded

- Status: 429
- Title: Too many requests
- Hint: Wait and retry, or raise the limits in `TerrenoApp({rateLimit})`.

## rate-limit-store-per-instance

- Status: 500
- Title: Rate limit store is per instance
- Hint: Use the redis or mongo rate limit store when running several instances.

## raw-unavailable

- Status: 500
- Title: Raw request unavailable
- Hint: `ctx.raw` exists only on Express; use the portable HookContext fields.

## realtime-node-only

- Status: 500
- Title: Realtime needs Node
- Hint: Host RealtimeApp on a Node server; the fetch transport cannot hold sockets.

## response-handler-error

- Status: 500
- Title: Response handler failed
- Hint: See `detail`; fix the `responseHandler` option.

## route-access-denied

- Status: 403
- Title: Route not permitted
- Hint: Add a permission that allows this user to the route's `permissions`.

## route-body-validation-failed

- Status: 400
- Title: Invalid request body
- Hint: Send a body that matches the route's `body` schema; see `meta.fields`.

## route-not-found

- Status: 404
- Title: Route not found
- Hint: Check the method and path.

## route-query-validation-failed

- Status: 400
- Title: Invalid query
- Hint: Send query parameters that match the route's `query` schema.

## serialization-error

- Status: 500
- Title: Serialization failed
- Hint: See `detail`; fix the `serialize` transformer.

## slack-channel-id-invalid

- Status: 400
- Title: Slack channel id invalid
- Hint: Use a channel id such as C0123456789.

## slack-channel-missing

- Status: 400
- Title: Slack channel missing
- Hint: Pass a channel to post to.

## slack-channel-name-invalid

- Status: 400
- Title: Slack channel name invalid
- Hint: Use a lowercase channel name without spaces.

## slack-initial-message-failed

- Status: 502
- Title: Slack initial message failed
- Hint: Check the bot is in the channel and has `chat:write`.

## slack-message-empty

- Status: 400
- Title: Slack message empty
- Hint: Pass non-empty message text.

## slack-message-missing

- Status: 400
- Title: Slack message missing
- Hint: Pass a message to send.

## slack-token-missing

- Status: 500
- Title: Slack token missing
- Hint: Set the Slack bot token in the environment.

## slack-transport-failed

- Status: 502
- Title: Slack request failed
- Hint: Check connectivity to Slack and the bot token.

## slack-user-id-invalid

- Status: 400
- Title: Slack user id invalid
- Hint: Use a user id such as U0123456789.

## sort-field-not-allowed

- Status: 400
- Title: Sort field not allowed
- Hint: Add the field to the modelRouter's `sortFields`, or sort by an allowed field.

## stale-write-conflict

- Status: 409
- Title: Stale write
- Hint: Re-read the document and apply the change again.

## sync-indexes-failed

- Status: 500
- Title: Sync index creation failed
- Hint: Check MongoDB permissions to create indexes.

## sync-sdk-stale

- Status: 500
- Title: Synced SDK is stale
- Hint: Run `bun run sync-sdk` to regenerate the synced collection hooks.

## sync-snapshot-index-failed

- Status: 500
- Title: Sync snapshot index failed
- Hint: Check MongoDB permissions to create indexes.

## transform-error

- Status: 400
- Title: Transform failed
- Hint: See `detail`; fix the `transformer` option.

## unauthenticated

- Status: 401
- Title: Authentication required
- Hint: Send a valid token, or add `Permissions.IsAny` if the route should be public.

## update-admin-error

- Status: 403
- Title: Admins only
- Hint: Sign in as an admin to change that field.

## update-many-on-synced-model

- Status: 500
- Title: updateMany is not supported on a synced model
- Hint: Loop over the documents and update each by `_id`, so the sync log records every change.

## update-not-allowed

- Status: 405
- Title: Update not allowed
- Hint: Add a permission to `permissions.update` on the modelRouter.

## update-save-error

- Status: 400
- Title: Update failed
- Hint: See `detail`; check the body against the schema.

## upsert-multiple-documents

- Status: 500
- Title: More than one document matched
- Hint: Make the upsert filter unique or add a unique index.

## validation-failed

- Status: 400
- Title: Validation failed
- Hint: Fix the fields listed in `meta.fields`.

## verify-email-to-use-account

- Status: 403
- Title: Verify your email
- Hint: Open the verification link that was emailed, then retry.

## webhook-body-missing

- Status: 400
- Title: Webhook body missing
- Hint: Send the raw body the sender signed.

## webhook-signature-invalid

- Status: 401
- Title: Webhook signature invalid
- Hint: Check the signing secret matches the sender's.
