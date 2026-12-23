## Properties

### accessTokenTtlSeconds

> **accessTokenTtlSeconds**: `number`

***

### allowedRedirectHosts

> **allowedRedirectHosts**: `string`[]

***

### allowedRedirectSchemes

> **allowedRedirectSchemes**: `string`[] \| `undefined`

***

### authorizationCodeTtlSeconds

> **authorizationCodeTtlSeconds**: `number`

***

### authorizationRequestTtlSeconds

> **authorizationRequestTtlSeconds**: `number`

***

### clientIdMetadataDocuments

> **clientIdMetadataDocuments**: \{ `allowedClientIds`: `string`[]; `consentWhileEnabled?`: \{ `requireAdmin`: `boolean`; \}; `fetch`: [`McpOAuthMetadataFetch`](../type-aliases/McpOAuthMetadataFetch.md); `isEnabled?`: () => `boolean` \| `Promise`\<`boolean`\>; \} \| `undefined`

Allowlisted CIMD client ids and the fetch to load them, or undefined while off.

#### Union Members

##### Type Literal

\{ `allowedClientIds`: `string`[]; `consentWhileEnabled?`: \{ `requireAdmin`: `boolean`; \}; `fetch`: [`McpOAuthMetadataFetch`](../type-aliases/McpOAuthMetadataFetch.md); `isEnabled?`: () => `boolean` \| `Promise`\<`boolean`\>; \}

##### allowedClientIds

> **allowedClientIds**: `string`[]

##### consentWhileEnabled?

> `optional` **consentWhileEnabled?**: `object`

Defaults to `{requireAdmin: true}` when absent.

###### consentWhileEnabled.requireAdmin

> **requireAdmin**: `boolean`

##### fetch

> **fetch**: [`McpOAuthMetadataFetch`](../type-aliases/McpOAuthMetadataFetch.md)

##### isEnabled?

> `optional` **isEnabled?**: () => `boolean` \| `Promise`\<`boolean`\>

###### Returns

`boolean` \| `Promise`\<`boolean`\>

***

`undefined`

***

### consent

> **consent**: `object`

Approval policy, enforced on the consent endpoints, and where consent happens.

#### mode

> **mode**: `"url"` \| `"builtin"`

#### requireAdmin

> **requireAdmin**: `boolean`

#### requireTwoFactor

> **requireTwoFactor**: `boolean`

***

### consentUrl

> **consentUrl**: `string` \| `undefined`

The app's consent page. Undefined in builtin mode without one.

***

### dynamicClientRegistration

> **dynamicClientRegistration**: `boolean`

***

### grants

> **grants**: [`McpOAuthGrant`](McpOAuthGrant.md)[] \| `undefined`

Enforced grants, or undefined while `mcpOAuth.grants` is unset.

***

### isEnabled?

> `optional` **isEnabled?**: () => `boolean` \| `Promise`\<`boolean`\>

Runtime on/off switch from `mcpOAuth.isEnabled`; absent means always on.

#### Returns

`boolean` \| `Promise`\<`boolean`\>

***

### issuer

> **issuer**: `string`

***

### maxRegisteredClients

> **maxRegisteredClients**: `number`

***

### maxRegistrationsPerHour

> **maxRegistrationsPerHour**: `number`

***

### refreshTokenTtlSeconds

> **refreshTokenTtlSeconds**: `number`

***

### resource

> **resource**: `string`

***

### resourceMetadataUrl

> **resourceMetadataUrl**: `string`

URL of the RFC 9728 protected-resource metadata for [resource](#resource).

***

### scopesSupported

> **scopesSupported**: `string`[]
