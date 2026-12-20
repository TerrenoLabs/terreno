> **OwnerQueryFilter**(`user?`): \{ `ownerId`: `string` \| `undefined`; \} \| `null`

Filters list queries to documents the user owns. Reads only `id`, so the app's registered
user type (`TerrenoRegister`) passes through without having to match `User` exactly.

## Parameters

### user?

`Partial`\<`Pick`\<[`User`](../interfaces/User.md), `"id"`\>\>

## Returns

\{ `ownerId`: `string` \| `undefined`; \} \| `null`
