> **syncBetterAuthUser**(`userModel`, `betterAuthUser`, `oauthProvider?`, `options?`): `Promise`\<[`SyncedBetterAuthUser`](../type-aliases/SyncedBetterAuthUser.md)\>

Create or link the app user for a Better Auth user. Resolves to the registered user document
(`TerrenoRegister`), so a caller reads and writes app fields and calls `save()` without a cast.

## Parameters

### userModel

[`TerrenoUserModel`](../type-aliases/TerrenoUserModel.md)

### betterAuthUser

[`BetterAuthUser`](../interfaces/BetterAuthUser.md)

### oauthProvider?

`string`

### options?

[`SyncBetterAuthUserOptions`](../interfaces/SyncBetterAuthUserOptions.md) = `{}`

## Returns

`Promise`\<[`SyncedBetterAuthUser`](../type-aliases/SyncedBetterAuthUser.md)\>
