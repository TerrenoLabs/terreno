`mcpOAuth.clientIdMetadataDocuments`: which URL client ids the server accepts.

## Properties

### allowedClientIds

> **allowedClientIds**: `string`[]

Exact https URLs accepted as `client_id`, for example
`https://claude.ai/oauth/mcp-oauth-client-metadata`. No other URL is ever fetched.

***

### consentWhileEnabled?

> `optional` **consentWhileEnabled?**: `object`

Approval policy of the built-in consent page while `isEnabled` is true.

#### requireAdmin

> **requireAdmin**: `boolean`

Only admins may approve. Default `true`.

***

### fetch?

> `optional` **fetch?**: [`McpOAuthMetadataFetch`](../type-aliases/McpOAuthMetadataFetch.md)

Injected for tests. Defaults to the global `fetch`.

***

### isEnabled?

> `optional` **isEnabled?**: () => `boolean` \| `Promise`\<`boolean`\>

Runtime switch, read on every request. While it resolves `false`, URL client ids are refused
at authorize and at the token route (refresh included) as if unlisted, discovery omits
`client_id_metadata_document_supported`, and consent goes to `consentUrl`. While `true`, every
client consents on the built-in page. Needs Better Auth with `twoFactor`. A throw counts as
off and logs one `error` line. Absent means always on.

#### Returns

`boolean` \| `Promise`\<`boolean`\>
