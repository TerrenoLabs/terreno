## Properties

### accessTokenTtlSeconds?

> `optional` **accessTokenTtlSeconds?**: `number`

Access token lifetime. Default: 3600 (one hour).

***

### allowedRedirectHosts?

> `optional` **allowedRedirectHosts?**: `string`[]

Restrict the hostnames a registering client may put https redirect URIs on, for example
`["claude.ai", "chatgpt.com"]`. Default: any host. `*.example.com` matches any subdomain.
When set, loopback hosts (`localhost`) must be listed too, and app-scheme redirects are
refused unless `allowedRedirectSchemes` is also set.

***

### allowedRedirectSchemes?

> `optional` **allowedRedirectSchemes?**: `string`[]

Restrict the app schemes a registering client may redirect to, for example `["cursor"]`.
Default: any scheme except ones that run code or leave the app (`javascript:`, `data:`,
`file:` and the like).

***

### authorizationCodeTtlSeconds?

> `optional` **authorizationCodeTtlSeconds?**: `number`

How long an issued authorization code can be exchanged. Default: 60.

***

### authorizationRequestTtlSeconds?

> `optional` **authorizationRequestTtlSeconds?**: `number`

How long a pending authorization request waits for a consent decision. Default: 600.

***

### clientIdMetadataDocuments?

> `optional` **clientIdMetadataDocuments?**: [`McpOAuthClientIdMetadataDocumentsOption`](McpOAuthClientIdMetadataDocumentsOption.md)

Accept Client ID Metadata Documents (CIMD) for these exact https client ids, as Claude.ai's
"Use Claude's published identity" sends. `/oauth/authorize` fetches an allowlisted id's
document (no redirects, 5 s timeout, 16 KiB cap, cached 10 minutes) and stores it as a public
`McpOAuthClient`. Off when absent or empty.

***

### consent?

> `optional` **consent?**: [`McpOAuthConsentOption`](McpOAuthConsentOption.md)

Who may approve a connection. Unset, any signed-in user may.

***

### consentUrl?

> `optional` **consentUrl?**: `string`

App page that hosts the consent screen. `/oauth/authorize` redirects the browser here with
`?request=<id>` added. The page reads the request with `GET /oauth/authorize/:request` and
posts the user's decision to `/oauth/authorize/:request/approve` or `/deny`. Required unless
`consent.mode` is `"builtin"`.

***

### dynamicClientRegistration?

> `optional` **dynamicClientRegistration?**: `boolean`

Mount RFC 7591 dynamic client registration at `POST /oauth/register` and advertise it in the
metadata. Default: true, because clients such as Cursor register themselves and cannot be
given a pre-made `client_id`. Registration only makes public PKCE clients (no secret), allows
https, loopback http and app-scheme redirects, caps new registrations at 20 an hour and 500
in total, and the consent screen names where the user is sent back to. Registering grants no
access: the user still approves on the consent screen. Set `false` to serve only clients you
create as `McpOAuthClient` documents; `/oauth/register` then returns 404.

***

### enabled

> **enabled**: `boolean`

Turns the authorization server on. Every other field is ignored while false.

***

### grants?

> `optional` **grants?**: [`McpOAuthGrantPreset`](../type-aliases/McpOAuthGrantPreset.md) \| [`McpOAuthGrant`](McpOAuthGrant.md)[]

Enforced grants a client can request and the user can approve: the `"readOnly"` or
`"readWrite"` preset, or your own list. Sets `scopesSupported` to the grants' scopes. While
unset, the default `mcp` scope is accepted and not enforced.

***

### isEnabled?

> `optional` **isEnabled?**: () => `boolean` \| `Promise`\<`boolean`\>

Runtime switch, read on every request. While it resolves `false`, discovery and every
`/oauth/*` route answer 404 and OAuth access tokens are refused on `/mcp`; service tokens are
unaffected. Absent means always on. A throw counts as off and logs one `error` line.

#### Returns

`boolean` \| `Promise`\<`boolean`\>

***

### issuer

> **issuer**: `string`

Public origin of this API, for example `https://api.example.com`. It is the RFC 8414
`issuer`, and every endpoint URL in the metadata is built from it. It must be an origin with
no path, because the well-known documents are served from the root of this app.

***

### maxRegisteredClients?

> `optional` **maxRegisteredClients?**: `number`

Most dynamically registered clients held at once. Default: 500. Unused ones are pruned.

***

### maxRegistrationsPerHour?

> `optional` **maxRegistrationsPerHour?**: `number`

Most new dynamically registered clients per hour. Default: 20.

***

### refreshTokenTtlSeconds?

> `optional` **refreshTokenTtlSeconds?**: `number`

Refresh token lifetime. Default: 30 days.

***

### resource?

> `optional` **resource?**: `string`

RFC 8707 resource identifier for `/mcp`. Default: `${issuer}/mcp`.

***

### scopesSupported?

> `optional` **scopesSupported?**: `string`[]

Scopes advertised and accepted, without enforcement. Default: `["mcp"]`. Cannot be combined
with `grants`, which derives the scopes from its grants.
